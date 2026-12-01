// Automatic recall and retain, built on bb's official extension points.
//
// Auto-recall. bb has no hook that rewrites a prompt. `message.dispatch` can
// only proceed, wait or reject, so the plugin waits, edits the queued row, and
// asks core to ask again:
//   dispatch hook: wait -> message.queued -> recall -> queuedMessages.update
//   (agent-only block) -> recheck -> dispatch hook: proceed.
// Every failure ends in `proceed` without memory. The message is never lost.
// The block is part of the message and stays in the thread's context, so it has
// a size ceiling and a note is not added twice within a thread (lib/shown.ts).
//
// Auto-retain. A turn is what the user said (the opening message, or the rows of
// one grouped dispatch), the steers that joined it, and the final answer.
// `message.dispatch` and `message.dispatched` collect the user's text,
// `thread.idle` pairs it with the assistant's answer and saves the turn.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Breaker, isServerDown } from "./breaker";
import { withClient, type HindsightConnection } from "./hindsight-client";
import { KeyedLimiter } from "./limit";
import { errorFields, kv } from "./log";
import { MAX_BLOCK_CHARS, formatMemoryBlock, hasMemoryBlock, visibleText } from "./prompt";
import { buildReflectQuery, formatReflectBlock } from "./reflect";
import { projectsOf, provenanceMetadata, sourceOf, type FactsStore } from "./provenance";
import { findSecretLike } from "./secret-guard";
import { ShownNotes, noteKey } from "./shown";

const AUTO_RECALL_TIMEOUT_MS = 8000;
// Hindsight answers recalls one after another. Measured on a live bank: 20 rows
// queued at once, the first 7 got memory, 12 lost it to the 8 s timeout. At most
// MAX_CONCURRENT_RECALLS are on the way per thread; the others wait for a slot
// up to SLOT_WAIT_MS. A held message waits at most SLOT_WAIT_MS + the recall timeout.
const MAX_CONCURRENT_RECALLS = 6;
const SLOT_WAIT_MS = 8000;
const MIN_QUERY_CHARS = 8;
const MAX_QUERY_CHARS = 500;
const CONTEXT_ANSWER_CHARS = 300;
// A one-line observation ("Merge остановлен.") means little alone. It gets the text of
// its longest source fact; without one it must score clearly higher.
const SHORT_NOTE_CHARS = 60;
const NOTE_CONTEXT_CHARS = 200;
const AUTO_RECALL_MAX_TOKENS = 1024;
const AUTO_RECALL_MAX_RESULTS = 8;
const SOURCE_FACTS_TOKENS = 2048;
const MAX_USER_CHARS = 4000;
const MAX_STEERS = 5;
const MAX_STEER_CHARS = 1500;
const MAX_ASSISTANT_CHARS = 6000;
const MAX_TRACKED = 1000;
const MAX_UPDATE_RETRIES = 1;
// Two failed recalls in a row (no answer, timeout or 5xx) and messages go on
// without memory for a minute. In the log a hung server held 13 queued
// messages of one thread for the whole 8 s each.
const BREAKER_FAILURES = 2;
// Auto-reflect is an LLM call on the server: measured 62-180 s and more. Node's
// fetch stops waiting for headers at 300 s. A reflect did not slow recalls
// running at the same time (median 1.19 s against 1.20 s), but two at most run at once.
const AUTO_REFLECT_TIMEOUT_MS = 290_000;
const MAX_CONCURRENT_REFLECTS = 2;
// The first message waits for its reflect this long, counted from the start of
// the reflect, as the upstream integration does (15 s there). On the fast reflect
// server live reflects took 18.7-33 s, once 62 s; with ranking fixed on the
// server, 20-31 s. The user chose 60 s. Later it goes to the next message.
const FIRST_MESSAGE_WAIT_MS = 60_000;
const BREAKER_COOLDOWN_MS = 60_000;
// The rows of one grouped dispatch reach the agent as one message. Their blocks
// share this ceiling (a little above the single-message one: every block repeats
// the header). A row gets at least MIN_GROUP_ROW_CHARS, so a group serves at
// most GROUP_BLOCK_CHARS / MIN_GROUP_ROW_CHARS rows and the rest get no block.
const GROUP_BLOCK_CHARS = 3600;
const MIN_GROUP_ROW_CHARS = 1200;

/**
 * Tunable floors, read on every call. The defaults were measured on a
 * live bank: noise scored 0.01-0.25 by the reranker, useful notes 0.3-1.0;
 * progress lines of follow-up turns were 59-218 chars, reports 465+.
 */
export interface Thresholds {
  /** Reranker floor for a note. */
  minReranker: number;
  /** Floor for a note from another project. */
  minRerankerOtherProject: number;
  /** Floor for a one-line observation with no source text to explain it. */
  minRerankerShortNote: number;
  /** A message shorter than this is searched with the thread title and the end of the last answer. */
  shortQueryChars: number;
  /** The answer of a turn no user started is saved only from this length on. */
  minFollowUpChars: number;
}

export const DEFAULT_THRESHOLDS: Thresholds = {
  minReranker: 0.3,
  minRerankerOtherProject: 0.6,
  minRerankerShortNote: 0.5,
  shortQueryChars: 40,
  minFollowUpChars: 240,
};

export interface AutoDeps {
  /** Live settings: read on every call, so a toggle works without a reload. */
  cfg(): {
    autoRecall: boolean;
    autoRetain: boolean;
    autoReflect?: boolean;
    /** Another Hindsight API for auto-reflect only, such as one with a faster reflect model. Empty: apiUrl. */
    autoReflectApiUrl?: string;
    showSources: boolean;
    bankId: string;
  } & Thresholds;
  conn(): HindsightConnection;
  /** What bb told us about each thread: shared with the tools. */
  facts: FactsStore;
  /** Limits on recalls per thread. Tests make them small; the plugin uses the defaults. */
  limits?: { perThread?: number; slotWaitMs?: number; breakerCooldownMs?: number; firstMessageWaitMs?: number };
}

/** The turn that is running: what the user said and where it runs, frozen when it starts. */
interface Turn {
  /** Text of the messages that started the turn: one, or the rows of a grouped dispatch. */
  opening: string[];
  /** Text of messages that joined the running turn. */
  steers: string[];
  machine?: string;
  projectId?: string;
  model?: string;
  reasoning?: string;
}

type DispatchKind = "start-turn" | "join-turn";

const PROCEED = { action: "proceed" } as const;

function track<V>(map: Map<string, V>, key: string, value: V) {
  map.delete(key); // re-insert so the oldest key is evicted first
  map.set(key, value);
  if (map.size > MAX_TRACKED) map.delete(map.keys().next().value as string);
}

function addText(list: string[], text: string) {
  if (text && !list.includes(text)) list.push(text);
}

export function registerAuto(bb: BbPluginApi, deps: AutoDeps) {
  type QueuedRow = Parameters<Parameters<typeof bb.events.on<"message.queued">>[1]>[0]["entry"];
  const settled = new Map<string, true>(); // queued rows we are done with, enriched or not
  const inflight = new Set<string>();
  // Newest version of a row that was re-queued while its recall was running.
  const newest = new Map<string, QueuedRow>();
  const shown = new ShownNotes();
  const limiter = new KeyedLimiter(deps.limits?.perThread ?? MAX_CONCURRENT_RECALLS);
  const slotWaitMs = deps.limits?.slotWaitMs ?? SLOT_WAIT_MS;
  const breakerCooldownMs = deps.limits?.breakerCooldownMs ?? BREAKER_COOLDOWN_MS;
  const breaker = new Breaker(BREAKER_FAILURES, breakerCooldownMs);
  const reflected = new Map<string, true>(); // threads whose first message started a reflect
  const reflectBlocks = new Map<string, string>(); // thread -> auto-reflect block for its next message
  // thread -> the reflect still running and when its first message stops waiting for it
  const pendingReflects = new Map<string, { done: Promise<void>; deadline: number }>();
  const firstMessageWaitMs = deps.limits?.firstMessageWaitMs ?? FIRST_MESSAGE_WAIT_MS;
  let reflectsRunning = 0;
  const turns = new Map<string, Turn>(); // thread -> the turn now running
  const rowKind = new Map<string, DispatchKind>(); // queued row -> how its dispatch will reach the provider
  const groupOf = new Map<string, readonly string[]>(); // queued row -> ids of its grouped dispatch, in queue order
  const titles = new Map<string, string>(); // thread -> title
  const lastAnswers = new Map<string, string>(); // thread -> last assistant answer

  const recheck = () =>
    bb.experimental_hooks
      .recheck("message.dispatch")
      .catch((err) => bb.log.warn(`recheck failed: ${kv(errorFields(err))}`));

  function beginTurn(threadId: string, row?: { model?: string | null; reasoningLevel?: string | null }): Turn {
    const f = deps.facts.get(threadId);
    const turn: Turn = {
      opening: [],
      steers: [],
      machine: f?.machine,
      projectId: f?.projectId,
      model: row?.model ?? f?.model ?? f?.sessionModel,
      reasoning: row?.reasoningLevel ?? f?.reasoning,
    };
    track(turns, threadId, turn);
    return turn;
  }

  type DispatchContext = Parameters<Parameters<typeof bb.experimental_hooks.on<"message.dispatch">>[1]>[0];

  // What auto-retain learns from a dispatch that goes ahead. A message that only
  // waits for something is not a turn yet, so it is not noted.
  function observeDispatch(ctx: DispatchContext) {
    const threadId = ctx.thread.id;
    for (const row of ctx.queuedMessages) track(rowKind, row.id, ctx.attempt);
    // A queued row adds its own text in `message.dispatched`. Only a message
    // that never was a row is read here.
    const text = ctx.queuedMessages.length === 0 && ctx.initiator === "user" ? visibleText(ctx.input.blocks) : "";
    if (ctx.attempt === "start-turn") {
      // A message that arrives while a turn runs belongs to a later turn. Its
      // row dispatches later and `message.dispatched` notes it then.
      if (ctx.thread.status === "active") return;
      addText(beginTurn(threadId).opening, text);
      return;
    }
    // A steer joins the running turn. Without a turn of ours there is nothing to join.
    const turn = turns.get(threadId);
    if (turn) addText(turn.steers, text);
  }

  function holdForRecall(ctx: DispatchContext) {
    if (ctx.initiator !== "user" || ctx.attempt !== "start-turn") return null;
    if (breaker.isOpen()) return null;
    if (visibleText(ctx.input.blocks).length < MIN_QUERY_CHARS) return null;
    const rows = ctx.queuedMessages;
    if (rows.length > 0 && rows.every((r) => settled.has(r.id) || hasMemoryBlock(r.content))) return null;
    // The hook sees the whole group before its rows are queued on us.
    if (rows.length > 1) {
      const group = rows.map((r) => r.id);
      for (const id of group) track(groupOf, id, group);
    }
    bb.log.info(`auto-recall: hold ${kv({ thread: ctx.thread.id })}`);
    return {
      action: "wait",
      reason: "Загружаю память Hindsight…",
      // Safety net: core asks again even if our handler never finishes.
      recheckAt: Date.now() + slotWaitMs + AUTO_RECALL_TIMEOUT_MS,
    } as const;
  }

  // The first user message of a new thread starts one reflect. The message waits
  // for it up to FIRST_MESSAGE_WAIT_MS; a later answer waits for the next message.
  function startReflect(ctx: DispatchContext) {
    const thread = ctx.thread;
    if (ctx.initiator !== "user" || ctx.attempt !== "start-turn") return;
    if (thread.status !== "pending" || thread.visibility === "hidden" || reflected.has(thread.id)) return;
    const goal = visibleText(ctx.input.blocks);
    if (goal.length < MIN_QUERY_CHARS) return;
    track(reflected, thread.id, true);
    const who = { thread: thread.id };
    // The goal goes to the server's LLM, like a retained turn.
    const leak = findSecretLike(goal);
    if (leak) {
      bb.log.warn(`auto-reflect: skipped ${kv({ ...who, reason: "secret", kind: leak })}`);
      return;
    }
    if (breaker.isOpen() || reflectsRunning >= MAX_CONCURRENT_REFLECTS) {
      bb.log.info(`auto-reflect: skipped ${kv({ ...who, reason: breaker.isOpen() ? "server-down" : "busy" })}`);
      return;
    }
    reflectsRunning++;
    const started = Date.now();
    const { bankId } = deps.cfg();
    bb.log.info(`auto-reflect: started ${kv({ ...who, goal_chars: goal.length })}`);
    const apiUrl = deps.cfg().autoReflectApiUrl?.trim() || deps.conn().apiUrl;
    const done = withClient({ ...deps.conn(), apiUrl, timeoutMs: AUTO_REFLECT_TIMEOUT_MS }, (client, signal) =>
      client.reflect(bankId, buildReflectQuery(goal), { budget: "low", signal }),
    )
      .then((data) => {
        const block = formatReflectBlock(data.text ?? "", bankId);
        const fields = { ...who, answer_chars: data.text?.trim().length ?? 0, ms: Date.now() - started };
        if (!block) {
          bb.log.info(`auto-reflect: nothing to add ${kv(fields)}`);
          return;
        }
        if (!deps.cfg().autoReflect) return; // switched off while it ran
        track(reflectBlocks, thread.id, block);
        bb.log.info(`auto-reflect: ready ${kv(fields)}`);
      })
      .catch((err) => bb.log.warn(`auto-reflect: failed ${kv({ ...who, ms: Date.now() - started, ...errorFields(err) })}`))
      .finally(() => {
        reflectsRunning--;
        pendingReflects.delete(thread.id);
      });
    pendingReflects.set(thread.id, { done, deadline: started + firstMessageWaitMs });
  }

  /** The first message still waits for this thread's reflect. */
  function waitingReflect(threadId: string) {
    const pending = pendingReflects.get(threadId);
    return pending && Date.now() < pending.deadline ? pending : null;
  }

  /** Holds a user message while its thread's reflect runs (first message) or its answer waits (a later one). */
  function holdForReflect(ctx: DispatchContext) {
    const pending = waitingReflect(ctx.thread.id);
    if (!deps.cfg().autoReflect || (!pending && !reflectBlocks.has(ctx.thread.id))) return null;
    if (ctx.initiator !== "user" || ctx.attempt !== "start-turn") return null;
    const rows = ctx.queuedMessages;
    if (rows.length > 0 && rows.every((r) => settled.has(r.id) || hasMemoryBlock(r.content))) return null;
    bb.log.info(`auto-reflect: hold ${kv({ thread: ctx.thread.id })}`);
    return {
      action: "wait",
      reason: "Загружаю память Hindsight…",
      // Safety net: the reflect wait, then the recall.
      recheckAt: Math.max(Date.now(), pending?.deadline ?? 0) + slotWaitMs + AUTO_RECALL_TIMEOUT_MS,
    } as const;
  }

  bb.experimental_hooks.on("message.dispatch", (ctx) => {
    const cfg = deps.cfg();
    if (ctx.thread.title) track(titles, ctx.thread.id, ctx.thread.title);
    // Where the thread runs and which model starts this turn. A steer joins a
    // running turn, so it does not change the model of the turn.
    deps.facts.update(ctx.thread.id, {
      harness: ctx.thread.providerId,
      machine: ctx.host?.name,
      projectId: ctx.project?.id,
      ...(ctx.attempt === "start-turn"
        ? { model: ctx.requestedExecution.model, reasoning: ctx.requestedExecution.reasoningLevel }
        : {}),
    });
    if (cfg.autoReflect) startReflect(ctx);
    // Both run: the recall hold notes the rows of a group. The reflect hold wins, its safety net waits longer.
    const recallHold = cfg.autoRecall ? holdForRecall(ctx) : null;
    const hold = holdForReflect(ctx) ?? recallHold;
    if (hold) return hold;
    if (cfg.autoRetain) observeDispatch(ctx);
    return PROCEED;
  });

  const waitsForUs = (row: QueuedRow) => row.waitingOn?.kind === "plugin" && row.waitingOn.pluginId === bb.pluginId;

  /**
   * Adds the memory block to the queued row. The row can change while the
   * recall runs: a recheck started by a sibling row re-queues every row that
   * waits for us, and bb then refuses an update made against the old version.
   * So the update goes against the newest version we know. After a refusal the
   * row is read again and the update is retried, once, when the row changed
   * and still waits for us and has no block yet. Anything else fails open.
   * Returns how many retries were needed.
   */
  async function addBlock(entry: QueuedRow, block: string): Promise<number> {
    const latest = newest.get(entry.id);
    let row = latest && latest.updatedAt > entry.updatedAt ? latest : entry;
    for (let retries = 0; ; retries++) {
      try {
        await bb.sdk.threads.queuedMessages.update({
          threadId: row.threadId,
          queuedMessageId: row.id,
          expectedUpdatedAt: row.updatedAt,
          input: [...row.content, { type: "text", text: block, mentions: [], visibility: "agent-only" }],
        });
        return retries;
      } catch (err) {
        if (retries >= MAX_UPDATE_RETRIES) throw err;
        let rows: readonly QueuedRow[];
        try {
          rows = await bb.sdk.threads.queuedMessages.list({ threadId: row.threadId });
        } catch {
          throw err; // the first refusal is the reason worth logging
        }
        const current = rows.find((r) => r.id === row.id);
        if (!current || !waitsForUs(current) || hasMemoryBlock(current.content) || current.updatedAt === row.updatedAt) {
          throw err;
        }
        row = current;
      }
    }
  }

  /** Ceiling for the block of this row, or null when its group has no room left for it. */
  function blockCeiling(rowId: string): { maxChars: number | null; group: number } {
    const group = groupOf.get(rowId);
    if (!group || group.length < 2) return { maxChars: MAX_BLOCK_CHARS, group: 1 };
    const slots = Math.min(group.length, Math.floor(GROUP_BLOCK_CHARS / MIN_GROUP_ROW_CHARS));
    if (group.indexOf(rowId) >= slots) return { maxChars: null, group: group.length };
    return { maxChars: Math.floor(GROUP_BLOCK_CHARS / slots), group: group.length };
  }

  // The timeout of the request starts here, after the slot was taken, so a row
  // that waited for its turn still gets the full time for its own recall.
  // Source facts come back always: they name the project of each observation.
  function recallOnce(bankId: string, query: string) {
    const conn = { ...deps.conn(), timeoutMs: AUTO_RECALL_TIMEOUT_MS };
    return withClient(conn, (client, signal) =>
      client.recall(bankId, query, {
        budget: "low",
        maxTokens: AUTO_RECALL_MAX_TOKENS,
        includeSourceFacts: true,
        maxSourceFactsTokens: SOURCE_FACTS_TOKENS,
        includeEntities: false,
        signal,
      }),
    );
  }

  function queryFor(threadId: string, text: string): string {
    if (text.length >= deps.cfg().shortQueryChars) return text.slice(0, MAX_QUERY_CHARS);
    const answer = lastAnswers.get(threadId)?.slice(-CONTEXT_ANSWER_CHARS) ?? "";
    const context = [titles.get(threadId), answer].filter(Boolean).join("\n");
    if (!context) return text;
    return `${context.slice(0, MAX_QUERY_CHARS - text.length - 1)}\n${text}`;
  }

  type Recalled = Awaited<ReturnType<typeof recallOnce>>;
  // A short message ("не открывается") is searched mostly by the thread's own
  // context, and the reranker then scores notes of other projects up to 0.99.
  // Measured on 19 short messages: notes of the thread's project were on topic,
  // all others were noise. So a short message keeps notes of its own project only.
  function relevant(
    r: NonNullable<Recalled["results"]>[number],
    sourceFacts: Recalled["source_facts"],
    projectId: string | undefined,
    short: boolean,
  ) {
    const projects = projectsOf(r, sourceFacts);
    if (short && projectId !== undefined && !projects.has(projectId)) return false;
    const score = r.scores?.reranker;
    if (score === null || score === undefined) return true;
    const foreign = projectId !== undefined && projects.size > 0 && !projects.has(projectId);
    const bare = r.text.length < SHORT_NOTE_CHARS && !noteContext(r, sourceFacts);
    const c = deps.cfg();
    return score >= Math.max(foreign ? c.minRerankerOtherProject : c.minReranker, bare ? c.minRerankerShortNote : 0);
  }

  /** Text of the longest source fact of a short note, when it adds something. */
  function noteContext(r: NonNullable<Recalled["results"]>[number], sourceFacts: Recalled["source_facts"]): string {
    if (r.text.length >= SHORT_NOTE_CHARS) return "";
    let best = "";
    for (const id of r.source_fact_ids ?? []) {
      const t = (sourceFacts?.[id] as { text?: string } | undefined)?.text?.trim() ?? "";
      if (t.length > best.length) best = t;
    }
    return best.length > r.text.length ? best.replace(/\s+/g, " ").slice(0, NOTE_CONTEXT_CHARS) : "";
  }

  /** The recall part of a row's block, or null when it has none. Logs why not. */
  async function recallBlock(entry: QueuedRow) {
    const text = visibleText(entry.content);
    if (text.length < MIN_QUERY_CHARS) return null;
    const query = queryFor(entry.threadId, text);
    const { maxChars, group } = blockCeiling(entry.id);
    if (maxChars === null) {
      bb.log.info(`auto-recall: skipped ${kv({ thread: entry.threadId, row: entry.id, reason: "group-limit", group })}`);
      return null;
    }
    const who = { thread: entry.threadId, row: entry.id };
    const started = Date.now();
    const release = await limiter.acquire(entry.threadId, slotWaitMs);
    const waitMs = Date.now() - started;
    if (!release) {
      bb.log.info(`auto-recall: skipped ${kv({ ...who, reason: "busy", wait_ms: waitMs })}`);
      return null;
    }
    let data: Awaited<ReturnType<typeof recallOnce>>;
    let recallMs: number;
    const { bankId, showSources } = deps.cfg();
    try {
      // Switched off while this row waited for its slot: do not start a new recall.
      if (!deps.cfg().autoRecall) {
        bb.log.info(`auto-recall: skipped ${kv({ ...who, reason: "disabled", wait_ms: waitMs })}`);
        return null;
      }
      // The server went down while this row waited for its slot.
      if (breaker.isOpen()) {
        bb.log.info(`auto-recall: skipped ${kv({ ...who, reason: "server-down", wait_ms: waitMs })}`);
        return null;
      }
      const recallStarted = Date.now();
      try {
        data = await recallOnce(bankId, query);
      } catch (err) {
        if (!isServerDown(err)) {
          if (breaker.success()) bb.log.info("auto-recall: server back");
        } else if (breaker.failure()) {
          bb.log.warn(`auto-recall: server down, messages go on without memory ${kv({ pause_ms: breakerCooldownMs, ...errorFields(err) })}`);
        }
        throw err;
      }
      if (breaker.success()) bb.log.info("auto-recall: server back");
      recallMs = Date.now() - recallStarted;
    } finally {
      release();
    }
    const projectId = deps.facts.get(entry.threadId)?.projectId;
    const found = data.results ?? [];
    const all = found.filter((r) => relevant(r, data.source_facts, projectId, text.length < deps.cfg().shortQueryChars));
    const dropped = found.length - all.length;
    const unseen = all.filter((r) => !shown.has(entry.threadId, noteKey(r)));
    const repeats = all.length - unseen.length;
    const candidates = unseen.slice(0, AUTO_RECALL_MAX_RESULTS);
    if (candidates.length === 0) {
      const what = all.length === 0 ? "no memory found" : "no new memory";
      bb.log.info(`auto-recall: ${what} ${kv({ ...who, query_chars: query.length, results: all.length, dropped, repeats, wait_ms: waitMs, recall_ms: recallMs })}`);
      return null;
    }
    const block = formatMemoryBlock(
      candidates.map((r) => {
        const context = noteContext(r, data.source_facts);
        return {
          ...r,
          text: context ? `${r.text} (контекст: ${context})` : r.text,
          source: showSources ? sourceOf(r, data.source_facts) : null,
        };
      }),
      bankId,
      maxChars,
    );
    // Only notes that are in the block count as given. The ones the ceiling cut may come next time.
    // Counted before the update: a row recalled at the same moment must not pick them too.
    const given = shown.add(entry.threadId, candidates.slice(0, block.shown).map(noteKey));
    return {
      text: block.text,
      given,
      logAdded: (retries: number) =>
        bb.log.info(
          `auto-recall: memory added ${kv({ ...who, ...(group > 1 ? { group } : {}), query_chars: query.length, results: block.shown, dropped, repeats, omitted: candidates.length - block.shown, block_chars: block.text.length, retries, wait_ms: waitMs, recall_ms: recallMs, total_ms: Date.now() - started })}`,
        ),
    };
  }

  /** Adds the recall notes and a waiting auto-reflect answer to the row, as one agent-only block. */
  async function enrich(entry: QueuedRow) {
    const started = Date.now();
    // The recall runs while the first message waits for its reflect.
    const recalling = deps.cfg().autoRecall
      ? recallBlock(entry).then(
          (block) => ({ block }),
          (err: unknown) => ({ block: null, err }),
        )
      : null;
    const pending = waitingReflect(entry.threadId);
    if (pending) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((r) => {
        timer = setTimeout(r, Math.max(0, pending.deadline - Date.now()));
      });
      await Promise.race([pending.done, timeout]);
      clearTimeout(timer);
    }
    const reflect = reflectBlocks.get(entry.threadId) ?? null;
    reflectBlocks.delete(entry.threadId);
    if (pending && !reflect && pendingReflects.has(entry.threadId)) {
      bb.log.info(`auto-reflect: not ready for the first message ${kv({ thread: entry.threadId, row: entry.id, wait_ms: Date.now() - started })}`);
    }
    const recalled = recalling ? await recalling : null;
    if (recalled && "err" in recalled) {
      if (!reflect) throw recalled.err;
      bb.log.warn(`auto-recall: failed ${kv({ thread: entry.threadId, row: entry.id, ...errorFields(recalled.err) })}`);
    }
    const recall = recalled?.block ?? null;
    const text = [recall?.text, reflect].filter(Boolean).join("\n\n");
    if (!text) return;
    let retries: number;
    try {
      retries = await addBlock(entry, text);
    } catch (err) {
      if (recall) shown.drop(entry.threadId, recall.given);
      if (reflect) track(reflectBlocks, entry.threadId, reflect); // the next message may take it
      throw err;
    }
    recall?.logAdded(retries);
    if (reflect) {
      bb.log.info(`auto-reflect: added ${kv({ thread: entry.threadId, row: entry.id, ...(pending ? { first: true } : {}), block_chars: reflect.length, retries, wait_ms: Date.now() - started })}`);
    }
  }

  bb.events.on("message.queued", async ({ entry }) => {
    if (!deps.cfg().autoRecall && !reflectBlocks.has(entry.threadId) && !waitingReflect(entry.threadId)) return;
    if (entry.waitingOn?.kind !== "plugin" || entry.waitingOn.pluginId !== bb.pluginId) return;
    if (settled.has(entry.id)) return;
    if (inflight.has(entry.id)) {
      // A re-queue while the recall runs: remember the newest version for the update.
      const known = newest.get(entry.id);
      if (!known || entry.updatedAt > known.updatedAt) track(newest, entry.id, entry);
      return;
    }
    inflight.add(entry.id);
    const started = Date.now();
    try {
      await enrich(entry);
    } catch (err) {
      bb.log.warn(
        `auto-recall: failed ${kv({ thread: entry.threadId, row: entry.id, ms: Date.now() - started, ...errorFields(err) })}`,
      );
    } finally {
      inflight.delete(entry.id);
      newest.delete(entry.id);
      track(settled, entry.id, true);
      await recheck();
    }
  });

  bb.events.on("message.dispatched", ({ entry }) => {
    if (!deps.cfg().autoRetain) return;
    const kind = rowKind.get(entry.id) ?? "start-turn"; // a row the hook never saw (Send now, restart) opens a turn
    rowKind.delete(entry.id);
    const text = entry.initiator === "user" ? visibleText(entry.content) : "";
    if (kind === "join-turn") {
      const turn = turns.get(entry.threadId);
      if (turn) addText(turn.steers, text);
      return;
    }
    // The hook began the turn for this dispatch. Rows of a grouped dispatch all land in it.
    const turn = turns.get(entry.threadId) ?? beginTurn(entry.threadId, entry);
    if (entry.model) turn.model = entry.model;
    if (entry.reasoningLevel) turn.reasoning = entry.reasoningLevel;
    addText(turn.opening, text);
  });

  // A turn no user message started (the agent woke on a background task, a
  // workflow or an agent message) still ends with an answer worth keeping.
  // Its start is noted here, so an idle with no start before it saves nothing.
  bb.events.on("thread.active", ({ thread }) => {
    if (!deps.cfg().autoRetain) return;
    if (!turns.has(thread.id)) beginTurn(thread.id);
  });

  bb.events.on("thread.idle", async ({ thread, lastAssistantText }) => {
    if (lastAssistantText?.trim()) track(lastAnswers, thread.id, lastAssistantText.trim());
    if (thread.title) track(titles, thread.id, thread.title);
    if (!deps.cfg().autoRetain) return;
    const turn = turns.get(thread.id);
    turns.delete(thread.id);
    const answer = lastAssistantText?.trim();
    const who = { thread: thread.id };
    if (!turn) {
      bb.log.debug(`auto-retain: no pending turn ${kv(who)}`);
      return;
    }
    const followUp = turn.opening.length === 0;
    if (thread.visibility === "hidden" || !answer) {
      bb.log.info(`auto-retain: skipped ${kv({ ...who, reason: thread.visibility === "hidden" ? "hidden" : "no-answer" })}`);
      return;
    }
    if (followUp && answer.length < deps.cfg().minFollowUpChars) {
      bb.log.info(`auto-retain: skipped ${kv({ ...who, reason: "short-follow-up", answer_chars: answer.length })}`);
      return;
    }
    const userPart = turn.opening.join("\n\n").slice(0, MAX_USER_CHARS);
    const steers = turn.steers.slice(0, MAX_STEERS).map((s) => s.slice(0, MAX_STEER_CHARS));
    const answerPart = answer.slice(0, MAX_ASSISTANT_CHARS);
    const content = [
      ...(followUp ? [] : [`User: ${userPart}`]),
      ...steers.map((s) => `User (steer): ${s}`),
      `Assistant: ${answerPart}`,
    ].join("\n\n");
    const leak = findSecretLike(content);
    if (leak) {
      bb.log.warn(`auto-retain: skipped ${kv({ ...who, reason: "secret", kind: leak })}`);
      return;
    }
    const started = Date.now();
    const metadata = provenanceMetadata({
      harness: thread.providerId,
      machine: turn.machine,
      projectId: turn.projectId ?? thread.projectId,
      threadId: thread.id,
      model: turn.model,
      reasoning: turn.reasoning,
    });
    try {
      await withClient(deps.conn(), (client, signal) =>
        client.retain(deps.cfg().bankId, content, {
          documentId: thread.id,
          updateMode: "append",
          context: "bb thread",
          tags: ["source:bb", "auto"],
          metadata,
          // One shared pool of observations: the origin stays on the raw facts.
          observationScopes: "shared",
          // The bank's dialogue extraction rules: fewest facts, final outcome only.
          strategy: "conversation",
          async: true,
          signal,
        }),
      );
      bb.log.info(
        `auto-retain: saved ${kv({ ...who, harness: thread.providerId, ...(followUp ? { follow_up: true } : {}), chars: content.length, user_chars: userPart.length, steers: steers.length, answer_chars: answerPart.length, ms: Date.now() - started })}`,
      );
    } catch (err) {
      bb.log.warn(`auto-retain: failed ${kv({ ...who, ms: Date.now() - started, ...errorFields(err) })}`);
    }
  });

  // Rows waiting on us would stay queued after the switch-off: ask core again.
  return {
    releaseWaitingRows: () => {
      bb.log.info("auto-recall: released waiting rows");
      return recheck();
    },
  };
}
