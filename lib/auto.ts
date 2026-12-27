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
// `thread.idle` pairs it with the assistant's answer and appends the turn to the
// thread's session on the server (Hindsight 1.4.1 or newer), every message with its
// own time: facts from a thread of several days get the right day.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Breaker, isServerDown } from "./breaker";
import { callBank, withClient, type HindsightConnection } from "./hindsight-client";
import { KeyedLimiter } from "./limit";
import { errorFields, kv } from "./log";
import { MAX_BLOCK_CHARS, formatMemoryBlock, hasMemoryBlock, visibleText } from "./prompt";
import { MAX_BRIEF_NOTES, MIN_BRIEF_NOTE_CHARS, formatBriefBlock } from "./reflect";
import { noteScope, provenanceMetadata, sourceOf, type FactsStore } from "./provenance";
import type { Cards, Head } from "./cards";
import { findSecretLike } from "./secret-guard";
import { ShownNotes, noteKey } from "./shown";
import { MAX_LISTED, MIN_NOTE_CHARS, type ListJudge } from "./judge";
import { FOCUS_KINDS, hasTopic, type TopicModel } from "./topics";

const AUTO_RECALL_TIMEOUT_MS = 8000;
// Hindsight answers recalls one after another. Measured on a live bank: 20 rows
// queued at once, the first 7 got memory, 12 lost it to the 8 s timeout. At most
// MAX_CONCURRENT_RECALLS are on the way per thread; the others wait for a slot
// up to SLOT_WAIT_MS. A held message waits at most SLOT_WAIT_MS + the recall timeout.
const MAX_CONCURRENT_RECALLS = 6;
const SLOT_WAIT_MS = 8000;
// Notes of the message's topic rank as if the reranker scored them this much higher. A first guess, not measured.
const TOPIC_BOOST = 0.15;
// Some note is always the best of its search. With no decision model to judge it, its own score must reach this.
const MIN_UNJUDGED = 0.3;
// What the automations plugin puts before the prompt; it says nothing about the subject.
const AUTOMATION_PREFIX = /^\[bb automation [^\]]*\]\s*/;
const MIN_QUERY_CHARS = 8;
const MAX_QUERY_CHARS = 500;
const CONTEXT_ANSWER_CHARS = 300;
// A one-line observation ("Merge остановлен.") means little alone. It gets the text of
// its longest source fact; without one it must score clearly higher.
const SHORT_NOTE_CHARS = 60;
const NOTE_CONTEXT_CHARS = 200;
// max_tokens cuts the ranked list before our own filters see it, and those drop most of it (other projects,
// this very thread). At 1024 nearly half of the notes that would have passed never came back. The block has its own limit.
const AUTO_RECALL_MAX_TOKENS = 8000;
const AUTO_RECALL_MAX_RESULTS = 8;
const MAX_JUDGED = 16;
// A note whose source facts did not fit counts as foreign and is dropped.
const SOURCE_FACTS_TOKENS = 16_000;
const MAX_USER_CHARS = 4000;
const MAX_STEERS = 5;
const MAX_STEER_CHARS = 1500;
// One retain chunk of the server (HINDSIGHT_API_RETAIN_CHUNK_SIZE); at 6000, 63 reports a week lost their end.
const MAX_ASSISTANT_CHARS = 10_000;
const BACKGROUND_NOTE = "<background-task-notification>";
const MAX_TURN_PAGES = 5;
const MAX_TRACKED = 1000;
const MAX_UPDATE_RETRIES = 1;
// Two failed recalls in a row (no answer, timeout or 5xx) and messages go on
// without memory for a minute. In the log a hung server held 13 queued
// messages of one thread for the whole 8 s each.
const BREAKER_FAILURES = 2;
const BREAKER_COOLDOWN_MS = 60_000;
// The rows of one grouped dispatch reach the agent as one message. Their blocks
// share this ceiling (a little above the single-message one: every block repeats
// the header). A row gets at least MIN_GROUP_ROW_CHARS, so a group serves at
// most GROUP_BLOCK_CHARS / MIN_GROUP_ROW_CHARS rows and the rest get no block.
const GROUP_BLOCK_CHARS = 3600;
const MIN_GROUP_ROW_CHARS = 1200;

/**
 * Tunable floors, read on every call. A note's reranker score counts as a share of the best score of
 * its own search: rerankers put scores of different queries on different scales (Hindsight's docs say
 * so), and bge-reranker-v2-m3 gives most useful notes under 0.2. Measured on 45 real messages with it:
 * 7 useful of 29 notes given, against 1 of 5 with absolute floors.
 * Progress lines of follow-up turns were 59-218 chars, reports 465+.
 */
export interface Thresholds {
  /** Floor for a note, as a share of the best score. */
  minReranker: number;
  /** Floor for a one-line observation with no source text to explain it. */
  minRerankerShortNote: number;
  /** Floor for a note that names no project (wiki, imports, other clients). Above 1 keeps them out. */
  minRerankerNoProject: number;
  /** Floor for a note outside the project when it is on the message's topic. */
  minRerankerSameTopic: number;
  /** A message shorter than this is searched with the thread title and the end of the last answer. */
  shortQueryChars: number;
  /** The answer of a turn no user started is saved only from this length on. */
  minFollowUpChars: number;
}

export const DEFAULT_THRESHOLDS: Thresholds = {
  minReranker: 0.2,
  minRerankerShortNote: 0.5, // a guess, too few such notes to measure
  minRerankerNoProject: 0.5,
  minRerankerSameTopic: 0.7, // a guess, few notes carry a topic yet
  shortQueryChars: 40,
  minFollowUpChars: 240,
};

export interface AutoDeps {
  /** Live settings: read on every call, so a toggle works without a reload. */
  cfg(): {
    autoRecall: boolean;
    autoRetain: boolean;
    /** The first message of a thread gets a summary instead of single notes. Part of auto-recall. */
    autoReflect?: boolean;
    showSources: boolean;
    /** Plugin ids, comma separated: turns of threads they started are not saved. */
    skipRetainPlugins?: string;
    bankId: string;
  } & Thresholds;
  conn(): HindsightConnection;
  /** What bb told us about each thread: shared with the tools. */
  facts: FactsStore;
  /** Names the topic of a message. Without it the search knows no topics. */
  topics?: TopicModel;
  /** Picks the notes to show from the whole list. Without it, or while it is down, the floors above and `topics` do. */
  judge?: ListJudge;
  /** Shows each read and write in the thread. */
  cards: Cards;
  /** Limits on recalls per thread. Tests make them small; the plugin uses the defaults. */
  limits?: { perThread?: number; slotWaitMs?: number; breakerCooldownMs?: number };
}

/** The turn that is running: what the user said and where it runs, frozen when it starts. */
interface Turn {
  startedAt: number;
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
const RECALL_CARD = { title: "Память к твоему сообщению" };
const REFLECT_CARD = { title: "Сводка из памяти к началу треда" };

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
  const starting = new Map<string, true>(); // new threads whose first message waits for its summary
  const turns = new Map<string, Turn>(); // thread -> the turn now running
  const rowKind = new Map<string, DispatchKind>(); // queued row -> how its dispatch will reach the provider
  const groupOf = new Map<string, readonly string[]>(); // queued row -> ids of its grouped dispatch, in queue order
  const titles = new Map<string, string>(); // thread -> title
  const lastTopic = new Map<string, string>(); // thread -> topic of its last message with a sure one
  const lastAnswers = new Map<string, string>(); // thread -> last assistant answer

  const recheck = () =>
    bb.experimental_hooks
      .recheck("message.dispatch")
      .catch((err) => bb.log.warn(`recheck failed: ${kv(errorFields(err))}`));

  function beginTurn(threadId: string, row?: { model?: string | null; reasoningLevel?: string | null }): Turn {
    const f = deps.facts.get(threadId);
    const turn: Turn = {
      startedAt: Date.now(),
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
    // A child thread starts from its parent's brief.
    if (deps.cfg().autoReflect && ctx.thread.status === "pending" && ctx.thread.visibility !== "hidden" && !ctx.thread.parentThreadId) track(starting, ctx.thread.id, true);
    bb.log.info(`auto-recall: hold ${kv({ thread: ctx.thread.id })}`);
    return {
      action: "wait",
      reason: "Загружаю память Hindsight…",
      // Safety net: core asks again even if our handler never finishes.
      recheckAt: Date.now() + slotWaitMs + AUTO_RECALL_TIMEOUT_MS,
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
    const text = visibleText(ctx.input.blocks);
    const hold = cfg.autoRecall && !findSecretLike(text) ? holdForRecall(ctx) : null;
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
  // With a topic, or null for any, it searches only the notes a thread needs when it starts.
  function recallOnce(bankId: string, query: string, topic?: string | null) {
    const conn = { ...deps.conn(), timeoutMs: AUTO_RECALL_TIMEOUT_MS };
    return withClient(conn, (client, signal) =>
      client.recall(bankId, query, {
        budget: "mid",
        maxTokens: AUTO_RECALL_MAX_TOKENS,
        includeSourceFacts: true,
        maxSourceFactsTokens: SOURCE_FACTS_TOKENS,
        includeEntities: false,
        ...(topic !== undefined
          ? { tagGroups: [
              ...(topic ? [{ tags: [`topic:${topic}`], match: "any_strict" as const }] : []),
              { tags: FOCUS_KINDS.map((kind) => `kind:${kind}`), match: "any_strict" as const },
            ] }
          : {}),
        signal,
      }),
    );
  }

  /** The topic of a message and, when the thread starts on it or turns to it, what is known about it. */
  async function recallTopic(bankId: string, threadId: string, text: string, query: string) {
    const topic = (await deps.topics?.ask(text)) ?? null;
    if (!topic) return { topic, data: null };
    const known = lastTopic.get(threadId) === topic;
    track(lastTopic, threadId, topic);
    return { topic, data: known ? null : await recallOnce(bankId, query, topic).catch(() => null) };
  }

  /** The plain search with the topic's notes added to it. Only the plain one may fail the recall. */
  async function recallBoth(bankId: string, threadId: string, text: string, query: string) {
    const [plain, { topic, data }] = await Promise.all([recallOnce(bankId, query), recallTopic(bankId, threadId, text, query)]);
    const seen = new Set((plain.results ?? []).map((r) => r.id));
    const extra = (data?.results ?? []).filter((r) => !seen.has(r.id));
    // Both searches ask the same question, so their scores share one scale.
    const best = Math.max(0, ...[...(plain.results ?? []), ...extra].map((r) => r.scores?.reranker ?? 0)) || 1;
    const top = Math.max(0, ...[...(plain.results ?? []), ...extra].map((r) => r.scores?.final ?? 0)) || 1;
    const share = <R extends (typeof extra)[number]>(r: R): R =>
      (r.scores?.reranker == null ? r : { ...r, scores: { ...r.scores, reranker: r.scores.reranker / best, ...(r.scores.final == null ? {} : { final: r.scores.final / top }) } });
    const results = [...(plain.results ?? []).map(share), ...extra.map(share).filter((r) => (r.scores?.reranker ?? 0) >= deps.cfg().minRerankerSameTopic)];
    return { topic, best, data: { ...plain, results, source_facts: { ...data?.source_facts, ...plain.source_facts } } };
  }

  function queryFor(threadId: string, text: string): string {
    if (text.length >= deps.cfg().shortQueryChars) return text.slice(0, MAX_QUERY_CHARS);
    const answer = lastAnswers.get(threadId) ?? "";
    const title = titles.get(threadId) ?? "";
    const context = [findSecretLike(title) ? "" : title, findSecretLike(answer) ? "" : answer.slice(-CONTEXT_ANSWER_CHARS)]
      .filter(Boolean).join("\n");
    if (!context) return text;
    return `${context.slice(0, MAX_QUERY_CHARS - text.length - 1)}\n${text}`;
  }

  type Recalled = Awaited<ReturnType<typeof recallOnce>>;
  function relevant(
    r: NonNullable<Recalled["results"]>[number],
    sourceFacts: Recalled["source_facts"],
    projectId: string | undefined,
    threadId: string,
    short: boolean,
    topic: string | null,
  ) {
    const scope = noteScope(r, sourceFacts, projectId, threadId);
    // The thread already holds its own notes: 43% of the notes added in a live fortnight were such repeats.
    if (scope === "thread" || findSecretLike(r.text)) return false;
    const score = r.scores?.reranker;
    if (scope !== "project" && hasTopic(r, sourceFacts, topic)) return (score ?? 0) >= deps.cfg().minRerankerSameTopic;
    if (scope === "foreign") return false;
    // A short message is searched with the thread's context, and that query drew only noise from outside the project.
    if (scope === "unscoped" && short) return false;
    if (score == null) return scope === "project";
    const bare = r.text.length < SHORT_NOTE_CHARS && !noteContext(r, sourceFacts);
    const c = deps.cfg();
    return score >= Math.max(c.minReranker, bare ? c.minRerankerShortNote : 0, scope === "unscoped" ? c.minRerankerNoProject : 0);
  }

  const SCOPE_NAMES = { project: "этот проект", unscoped: "без проекта", foreign: "другой проект", thread: "" } as const;
  const briefKey = (r: { id?: string | null; text: string }) => `line|${noteKey(r)}`;

  /** The judge sees notes of every project: it can tell whether they are about the same thing. Null when it is off or down. */
  async function judgeList(threadId: string, text: string, data: Recalled, topic: string | null) {
    if (!deps.judge?.isOn()) return null;
    const projectId = deps.facts.get(threadId)?.projectId;
    const scopeOf = (r: NonNullable<Recalled["results"]>[number]) => noteScope(r, data.source_facts, projectId, threadId);
    const all = topicFirst(
      (data.results ?? []).filter((r) => r.text.length >= MIN_NOTE_CHARS && scopeOf(r) !== "thread" && !findSecretLike(r.text)),
      data.source_facts,
      topic,
    );
    const judged = all.filter((r) => !shown.has(threadId, noteKey(r))).slice(0, MAX_LISTED);
    const clean = (value = "") => (findSecretLike(value) ? "" : value);
    const verdict = await deps.judge.pick(
      threadId,
      { title: clean(titles.get(threadId)), last: clean(lastAnswers.get(threadId)), message: text },
      judged.map((r) => ({ text: r.text, scope: SCOPE_NAMES[scopeOf(r)], saved: r.mentioned_at })),
    );
    if (!verdict) return null;
    const lines = verdict.disputed.map((i) => judged[i]!).filter((r) => !shown.has(threadId, briefKey(r)));
    return {
      all,
      judged,
      picked: [...verdict.agreed.map((i) => ({ ...judged[i]!, brief: false })), ...lines.map((r) => ({ ...r, brief: true }))],
    };
  }

  /** The block for the first message of a thread, or null: then the picked notes go out as for any other message. */
  async function briefFor(threadId: string, bankId: string, text: string, plain: Recalled, focus: Recalled | null, maxChars: number) {
    const started = Date.now();
    const projectId = deps.facts.get(threadId)?.projectId;
    const sources = { ...focus?.source_facts, ...plain.source_facts };
    const known = new Map([...(focus?.results ?? []), ...(plain.results ?? [])].map((r) => [r.id, r]));
    const notes = [...known.values()]
      .map((r) => ({ text: r.text, saved: r.mentioned_at, final: r.scores?.final ?? 0, of: noteScope(r, sources, projectId, threadId) }))
      .filter((n) => n.text.length >= MIN_BRIEF_NOTE_CHARS && n.of !== "thread" && !findSecretLike(n.text))
      .sort((a, b) => b.final - a.final)
      .slice(0, MAX_BRIEF_NOTES)
      .map((n) => ({ ...n, scope: SCOPE_NAMES[n.of] }));
    const points = await deps.judge?.brief(threadId, text, notes);
    if (!points) return null;
    bb.log.info(`auto-reflect: ${points.length > 0 ? "ready" : "nothing to add"} ${kv({ thread: threadId, notes: notes.length, points: points.length, ms: Date.now() - started })}`);
    return points.length > 0 ? { points, notes: notes.length, block: formatBriefBlock(points, bankId, maxChars) } : null;
  }

  function topicFirst(notes: NonNullable<Recalled["results"]>, sourceFacts: Recalled["source_facts"], topic: string | null) {
    if (!topic) return notes;
    // The final score, unlike the reranker's, also counts how new a note is.
    const rank = (r: (typeof notes)[number]) => (r.scores?.final ?? r.scores?.reranker ?? 0) + (hasTopic(r, sourceFacts, topic) ? TOPIC_BOOST : 0);
    return [...notes].sort((a, b) => rank(b) - rank(a));
  }

  /** Text of the longest source fact of a short note, when it adds something. */
  function noteContext(r: NonNullable<Recalled["results"]>[number], sourceFacts: Recalled["source_facts"]): string {
    if (r.text.length >= SHORT_NOTE_CHARS) return "";
    let best = "";
    for (const id of r.source_fact_ids ?? []) {
      const t = (sourceFacts?.[id] as { text?: string } | undefined)?.text?.trim() ?? "";
      if (t.length > best.length && !findSecretLike(t)) best = t;
    }
    return best.length > r.text.length ? best.replace(/\s+/g, " ").slice(0, NOTE_CONTEXT_CHARS) : "";
  }

  /** The way without the list judge: floors for the score, then the decision model on each note alone. */
  async function judgeOneByOne(threadId: string, text: string, data: Recalled, topic: string | null, best: number) {
    const projectId = deps.facts.get(threadId)?.projectId;
    const short = text.length < deps.cfg().shortQueryChars;
    const all = topicFirst((data.results ?? []).filter((r) => relevant(r, data.source_facts, projectId, threadId, short, topic)), data.source_facts, topic);
    const judged = all.filter((r) => !shown.has(threadId, noteKey(r))).slice(0, MAX_JUDGED);
    const title = titles.get(threadId) ?? "";
    const helpful = (await deps.topics?.helpful(findSecretLike(title) ? "" : title, text, judged)) ?? judged.filter((r) => (r.scores?.reranker ?? 1) * best >= MIN_UNJUDGED);
    return { all, judged, picked: helpful.map((r) => ({ ...r, brief: false })) };
  }

  /** The recall part of a row's block, or null when it has none. Logs why not. */
  async function recallBlock(entry: QueuedRow, head: Promise<Head | null>, first: boolean) {
    const text = visibleText(entry.content).replace(AUTOMATION_PREFIX, "");
    if (text.length < MIN_QUERY_CHARS) return null;
    const query = queryFor(entry.threadId, text);
    if (findSecretLike(query)) return null;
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
    let topic: string | null;
    let best: number;
    let recallMs: number;
    let focus: Recalled | null = null;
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
        // A third of the notes the summaries cite came only from the search by kinds.
        [{ topic, best, data }, focus] = await Promise.all([
          recallBoth(bankId, entry.threadId, text, query),
          first ? recallOnce(bankId, query, null).catch(() => null) : null,
        ]);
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
    const found = data.results ?? [];
    const [brief, listed] = await Promise.all([
      first ? briefFor(entry.threadId, bankId, text, data, focus, maxChars) : null,
      judgeList(entry.threadId, text, data, topic),
    ]);
    if (brief) {
      return {
        text: brief.block,
        given: null,
        logAdded: (retries: number) => {
          void deps.cards.read(entry.threadId, "next-user", { ...REFLECT_CARD, request: query, items: brief.points, note: `Просмотрено записей: ${brief.notes}` }, head);
          bb.log.info(`auto-reflect: added ${kv({ ...who, block_chars: brief.block.length, retries, recall_ms: recallMs, total_ms: Date.now() - started })}`);
        },
      };
    }
    const list = listed ?? (await judgeOneByOne(entry.threadId, text, data, topic, best));
    const { all, judged, picked } = list;
    const dropped = found.length - all.length;
    const repeats = all.filter((r) => shown.has(entry.threadId, noteKey(r))).length;
    const useless = judged.length - picked.length;
    const candidates = picked.slice(0, AUTO_RECALL_MAX_RESULTS);
    const note = [topic ? `Тема: ${topic}` : "", useless > 0 ? `Не по делу, агенту не отдано: ${useless}` : ""].filter(Boolean).join(". ");
    const card = { ...RECALL_CARD, request: query, note };
    if (candidates.length === 0) {
      void deps.cards.read(entry.threadId, "next-user", all.length > 0 && useless === 0 ? { ...card, note: "Найденное уже есть в этом треде" } : card, head);
      const what = all.length === 0 ? "no memory found" : "no new memory";
      bb.log.info(`auto-recall: ${what} ${kv({ ...who, ...(topic ? { topic } : {}), query_chars: query.length, results: all.length, dropped, ...(useless > 0 ? { useless } : {}), repeats, wait_ms: waitMs, recall_ms: recallMs })}`);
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
    const given = shown.add(entry.threadId, candidates.slice(0, block.shown).map((r) => (r.brief ? briefKey(r) : noteKey(r))));
    return {
      text: block.text,
      given,
      logAdded: (retries: number) => {
        void deps.cards.read(entry.threadId, "next-user", { ...card, items: candidates.slice(0, block.shown).map((r) => r.text) }, head);
        bb.log.info(
          `auto-recall: memory added ${kv({ ...who, ...(topic ? { topic } : {}), ...(group > 1 ? { group } : {}), query_chars: query.length, results: block.shown, dropped, ...(useless > 0 ? { useless } : {}), repeats, omitted: candidates.length - block.shown, block_chars: block.text.length, retries, wait_ms: waitMs, recall_ms: recallMs, total_ms: Date.now() - started })}`,
        );
      },
    };
  }

  async function warnNoStartupMemory(threadId: string) {
    try {
      await bb.sdk.threads.updatePluginMetadata({ threadId, set: { startupMemoryMissing: true } });
    } finally {
      bb.realtime.publish("startup-memory-missing", { threadId });
    }
  }

  async function enrich(entry: QueuedRow) {
    const started = Date.now();
    if (findSecretLike(visibleText(entry.content)) || !deps.cfg().autoRecall) return;
    const first = starting.delete(entry.threadId);
    const head = deps.cards.head(entry.threadId); // before the message goes out: the cards belong to it
    const recall = await recallBlock(entry, head, first).catch((err: unknown) => {
      void deps.cards.read(entry.threadId, "next-user", { ...RECALL_CARD, request: visibleText(entry.content), status: "failed" }, head);
      bb.log.warn(`auto-recall: failed ${kv({ thread: entry.threadId, row: entry.id, ms: Date.now() - started, ...errorFields(err) })}`);
      return null;
    });
    if (!recall) {
      if (first) await warnNoStartupMemory(entry.threadId);
      return;
    }
    let retries: number;
    try {
      retries = await addBlock(entry, recall.text);
    } catch (err) {
      if (recall.given) shown.drop(entry.threadId, recall.given);
      if (first) await warnNoStartupMemory(entry.threadId);
      throw err;
    }
    recall.logAdded(retries);
  }

  bb.events.on("message.queued", async ({ entry }) => {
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

  /**
   * The answers that end the last turn, oldest first. A background task that
   * reports before the turn is over joins that turn, and the agent's remark on
   * it becomes the "last assistant text" bb hands out: the real answer is the
   * message before the report.
   */
  async function finalAnswers(threadId: string, lastText: string): Promise<string[]> {
    const answers = [lastText];
    let past = false; // the last text itself was read
    let wanted = false; // a report was read, the answer before it is next
    let beforeSeq: number | undefined;
    try {
      for (let page = 0; page < MAX_TURN_PAGES; page++) {
        const events = await bb.sdk.threads.events.list({ threadId, order: "desc", limit: "100", types: ["item/completed", "turn/started"], ...(beforeSeq === undefined ? {} : { beforeSeq: String(beforeSeq) }) });
        for (const event of events) {
          if (event.type === "turn/started") return answers;
          if (event.type !== "item/completed") continue;
          const item = event.data.item;
          if (item.type === "agentMessage" && item.text.trim()) {
            if (wanted) answers.unshift(item.text.trim());
            past = true;
            wanted = false;
          } else if (item.type === "userMessage" && past && !wanted) {
            if (!item.content.some((c) => c.type === "text" && c.text.trimStart().startsWith(BACKGROUND_NOTE))) return answers;
            wanted = true;
          }
        }
        if (events.length < 100) return answers;
        beforeSeq = events[events.length - 1].seq;
      }
    } catch (err) {
      bb.log.debug(`auto-retain: no events ${kv({ thread: threadId, ...errorFields(err) })}`);
    }
    return answers;
  }

  bb.events.on("thread.idle", async ({ thread, lastAssistantText }) => {
    if (thread.title) track(titles, thread.id, thread.title);
    const turn = turns.get(thread.id);
    turns.delete(thread.id);
    const lastText = lastAssistantText?.trim();
    if (lastText) track(lastAnswers, thread.id, lastText);
    const answers = lastText ? await finalAnswers(thread.id, lastText) : [];
    // The longest one is the answer the next short message is about. A newer turn may have ended meanwhile.
    if (answers.length > 1 && lastAnswers.get(thread.id) === lastText) track(lastAnswers, thread.id, answers.reduce((a, b) => (b.length > a.length ? b : a)));
    if (!deps.cfg().autoRetain) return;
    const answer = answers.map((a) => a.slice(0, Math.floor(MAX_ASSISTANT_CHARS / answers.length))).join("\n\n");
    const who = { thread: thread.id };
    if (!turn) {
      bb.log.debug(`auto-retain: no pending turn ${kv(who)}`);
      return;
    }
    const skip = (deps.cfg().skipRetainPlugins ?? "").split(",").map((id) => id.trim());
    if (thread.originPluginId && skip.includes(thread.originPluginId)) {
      bb.log.info(`auto-retain: skipped ${kv({ ...who, reason: "plugin-thread", plugin: thread.originPluginId })}`);
      return;
    }
    // A child thread's opening is the brief its parent wrote: only the answer is worth keeping.
    const followUp = Boolean(thread.parentThreadId) || turn.opening.length === 0;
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
    const at = new Date(turn.startedAt).toISOString();
    // The id makes a repeated append harmless: the server skips a message it already has.
    const message = (id: string, role: "user" | "assistant", content: string, timestamp = at) => ({ id: `${turn.startedAt}:${id}`, role, content, timestamp });
    const messages = [
      ...(followUp ? [] : [message("user", "user", userPart)]),
      ...steers.map((s, i) => message(`steer${i}`, "user", s)),
      message("answer", "assistant", answer, new Date().toISOString()),
    ];
    const content = messages.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`).join("\n\n");
    const leak = findSecretLike([...turn.opening, ...turn.steers, ...answers].join("\n"));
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
      await deps.cards.write(thread.id, "answer", { title: "Ход треда сохранён в память", request: content }, thread.id, (card) =>
        callBank<object>(deps.conn(), `sessions/${encodeURIComponent(thread.id)}`, {
          messages,
          turn_end: true,
          session: {
            document_id: thread.id,
            context: "bb thread",
            tags: ["source:bb", "auto"],
            metadata: { ...metadata, ...card },
            // One shared pool of observations: the origin stays on the raw facts.
            observation_scopes: "shared",
            // The bank's dialogue extraction rules: fewest facts, final outcome only.
            strategy: "conversation",
            thoughts: false,
            drop_saved_turns: true, // the text stays in the document
          },
        }),
      );
      bb.log.info(
        `auto-retain: saved ${kv({ ...who, harness: thread.providerId, ...(followUp ? { follow_up: true } : {}), chars: content.length, user_chars: userPart.length, steers: steers.length, answer_chars: answer.length, ...(answers.length > 1 ? { answers: answers.length } : {}), ms: Date.now() - started })}`,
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
