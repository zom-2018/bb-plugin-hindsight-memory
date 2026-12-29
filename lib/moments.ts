// Moments bb cannot see: a tool about to run, a failed run, a risky command, a compaction.
// The Pi helper (pi/hindsight-moments.ts) catches them inside the agent and asks here.
// All rules live on this side; the helper only follows them.
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { Cards } from "./cards";
import { withClient, type HindsightConnection } from "./hindsight-client";
import { errorFields, kv } from "./log";
import { formatMemoryBlock } from "./prompt";
import { findSecretLike } from "./secret-guard";
import { hasKind, type TopicModel } from "./topics";

const TIMEOUT_MS = 4000;
const CARDS_TTL_MS = 60_000;
const MAX_CARDS = 200;
const MAX_CARD_CHARS = 1500;
const MAX_NOTES = 3;
const MAX_JUDGED = 12;
const MAX_THREAD_NOTES = 12;
const MAX_BLOCK_CHARS = 2000;
// The score a note needs while the decision model is away.
const MIN_UNJUDGED = 0.4;
// A note with no kind (everything saved before 26 Dec 2026) must name the tool and score at least this share of the best.
const MIN_UNTYPED = 0.5;

/** Failures of these are ordinary work, not a wrong way to run a tool. */
const ORDINARY = [
  "grep", "rg", "ls", "cat", "cd", "find", "test", "[", "diff", "head", "tail", "sed", "awk", "echo", "printf", "which", "command", "type",
  "true", "false", "sleep", "kill", "pkill", "pgrep", "mkdir", "cp", "mv", "rm", "touch", "wc", "sort", "uniq", "cut", "tr", "tee", "xargs", "date", "jq", "for", "while", "if", "set",
  "export", "source", "exit", "return", "read", "wait", "trap", "local", "unset", "pwd", "ps", "df", "du", "stat", "id", "readlink", "ln", "chmod", "node", "python", "python3", "vitest", "pytest", "tsc", "npm", "npx", "pnpm", "cargo", "make",
  "git", "curl", "ssh", "bash", "sh", "zsh",
];

const RISKY = [
  { name: "rsync --delete", tool: "rsync", pattern: "\\brsync\\b[^\\n;|&]*\\s--del(ete)?\\b" },
  { name: "rm -r", tool: "rm", pattern: "\\brm\\s+(-[a-z]*\\s+)*-[a-z]*r[a-z]*\\s+(?!/tmp/|\"?\\$?\\{?TMP)" },
  { name: "git push --force", tool: "git", pattern: "\\bgit\\b[^\\n;|&]*\\bpush\\b[^\\n;|&]*\\s(--force(-with-lease)?|-f)\\b" },
  { name: "git reset --hard", tool: "git", pattern: "\\bgit\\b[^\\n;|&]*\\b(reset\\s+--hard|clean\\s+-[a-z]*f)" },
  { name: "docker volumes", tool: "docker", pattern: "\\bdocker\\b[^\\n;|&]*(\\bvolume\\s+(rm|prune)|\\bsystem\\s+prune|\\bdown\\b[^\\n;|&]*\\s(-v|--volumes)\\b)" },
  { name: "sql delete", tool: "psql", pattern: "\\b(drop\\s+(table|database|schema)|truncate\\s+table|delete\\s+from)\\b" },
  { name: "disk", tool: "dd", pattern: "\\b(mkfs\\S*|dd\\s+[^\\n]*of=/dev/|wipefs|fstrim)\\b" },
  { name: "rollout", tool: "kubectl", pattern: "\\b(kubectl\\s+(delete|apply|rollout)|helm\\s+(upgrade|uninstall|rollback)|terraform\\s+(apply|destroy))\\b" },
];

export const momentsContract = defineRpcContract({
  helperRules: {
    input: z.object({ threadId: z.string().max(100) }).strict(),
    output: z.object({
      enabled: z.boolean(),
      /** Name of the thread's machine in bb, the one run cards carry. Not always the machine's own host name. */
      machine: z.string().nullable(),
      cards: z.array(z.object({ tool: z.string(), machine: z.string().nullable(), text: z.string() })),
      ordinary: z.array(z.string()),
      risky: z.array(z.object({ name: z.string(), tool: z.string(), pattern: z.string() })),
    }),
  },
  recallMoment: {
    input: z.object({
      threadId: z.string().min(1).max(100),
      /** `card`: the helper shows the run card it has from the rules; nothing is searched, the thread only shows it. */
      moment: z.enum(["failed", "risky", "compact", "card"]),
      tool: z.string().max(100).optional(),
      query: z.string().max(4000).optional(),
    }).strict(),
    output: z.object({ text: z.string().nullable() }),
  },
});

const TITLES = {
  failed: "Память после ошибки команды",
  risky: "Память перед рискованной командой",
  compact: "Память после сжатия контекста",
  card: "Карточка запуска из памяти",
};

type Card = { tool: string; machine: string | null; text: string };

export function registerMoments(bb: BbPluginApi, deps: { cfg(): { activeRecall: boolean; bankId: string; skipCards: string }; conn(): HindsightConnection; machine(threadId: string): string | undefined; cards: Cards; topics: TopicModel }) {
  let cached: { at: number; bankId: string; cards: Card[] } | null = null;
  const conn = () => ({ ...deps.conn(), timeoutMs: TIMEOUT_MS });

  async function cards(): Promise<Card[]> {
    const { bankId } = deps.cfg();
    if (cached?.bankId === bankId && Date.now() - cached.at < CARDS_TTL_MS) return cached.cards;
    const data = await withClient(conn(), (client, signal) =>
      client.listMemories(bankId, { tags: ["card:howto"], tagsMatch: "any_strict", limit: MAX_CARDS, signal }));
    const found: Card[] = [];
    for (const item of data.items as Array<{ text?: string; tags?: string[]; metadata?: Record<string, string> | null }>) {
      const tool = item.tags?.find((t) => t.startsWith("tool:"))?.slice(5);
      if (tool && item.text && !findSecretLike(item.text)) found.push({ tool, machine: item.metadata?.machine ?? null, text: item.text.slice(0, MAX_CARD_CHARS) });
    }
    cached = { at: Date.now(), bankId, cards: found };
    return found;
  }

  /** A plugin that tells its threads the exact commands of a tool gains nothing from a card that stops the first of them. */
  async function cardsFor(threadId: string): Promise<Card[]> {
    const skip = deps.cfg().skipCards.split(",").map((pair) => pair.trim()).filter(Boolean);
    const all = await cards();
    if (skip.length === 0) return all;
    const plugin = await bb.sdk.threads.get({ threadId }).then((thread) => thread.originPluginId, () => null);
    return all.filter((c) => !skip.includes(`${plugin}:${c.tool}`));
  }

  type Note = { text: string; type?: string | null; mentioned_at?: string | null; tags?: string[] | null };

  /** What this thread settled before its context was cut: read by document, so no search and no model. */
  async function ownNotes(bankId: string, threadId: string): Promise<Note[]> {
    const pages = await withClient(conn(), (client, signal) =>
      Promise.all([`state:${threadId}`, threadId].map((documentId) => client.listMemories(bankId, { documentId, limit: 100, signal }))));
    const notes = pages.flatMap((page) => page.items as Note[]).filter((n) => hasKind(n, ["state", "decision", "preference", "lesson", "howto"]));
    return [...new Map(notes.map((n) => [n.text, n])).values()].slice(0, MAX_THREAD_NOTES);
  }

  async function search(bankId: string, moment: "failed" | "risky", tool: string, query: string): Promise<Note[]> {
    const kinds = moment === "failed" ? ["howto", "lesson"] : ["lesson", "preference"];
    // The server filters by kind: among the few dozen notes of a plain search there is hardly ever a typed one.
    const typed = { tagGroups: [{ tags: kinds.map((kind) => `kind:${kind}`), match: "any_strict" as const }] };
    const pages = await withClient(conn(), (client, signal) =>
      Promise.all((moment === "failed" ? [typed, {}] : [typed]).map((filter) =>
        client.recall(bankId, query.slice(0, 500), { budget: "low", maxTokens: 4096, includeEntities: false, ...filter, signal }))));
    const results = [...new Map(pages.flatMap((page) => page.results ?? []).map((n) => [n.id, n])).values()];
    const names = (text: string) => tool !== "" && text.toLowerCase().includes(tool.toLowerCase());
    const best = Math.max(0, ...results.map((n) => n.scores?.reranker ?? 0));
    const byName = (n: (typeof results)[number]) => moment === "failed" && (n.scores?.reranker ?? 0) >= MIN_UNTYPED * best && names(n.text);
    const found = results.filter((n) => hasKind(n, kinds) || byName(n)).slice(0, MAX_JUDGED);
    // The reranker gave the one lesson about an rsync that wiped a disk 0.1 for an rsync command, so its score decides
    // only while the decision model is away.
    const helpful = (await deps.topics.helpful(TITLES[moment], query, found)) ?? found.filter((n) => (n.scores?.reranker ?? 0) >= MIN_UNJUDGED);
    return helpful.slice(0, MAX_NOTES);
  }

  bb.rpc.register(momentsContract, {
    async helperRules({ threadId }) {
      const rules = { enabled: deps.cfg().activeRecall, machine: deps.machine(threadId) ?? null, ordinary: ORDINARY, risky: RISKY };
      if (!rules.enabled) return { ...rules, cards: [] };
      try {
        return { ...rules, cards: await cardsFor(threadId) };
      } catch (err) {
        bb.log.warn(`moments: no run cards ${kv(errorFields(err))}`);
        return { ...rules, cards: [] };
      }
    },
    async recallMoment({ threadId, moment, tool = "", query = "" }) {
      const { activeRecall, bankId } = deps.cfg();
      if (!activeRecall || findSecretLike(query)) return { text: null };
      const started = Date.now();
      const who = { thread: threadId, moment };
      const card = { title: TITLES[moment], request: query || tool || "Решения и состояние этого треда" };
      if (moment === "card") {
        const all = (await cards().catch(() => [])).filter((c) => c.tool === tool);
        const here = all.filter((c) => c.machine === deps.machine(threadId)); // the same choice as in the helper
        await deps.cards.read(threadId, "here", { ...card, items: (here.length > 0 ? here : all).map((c) => c.text) });
        return { text: null };
      }
      try {
        const found = moment === "compact" ? await ownNotes(bankId, threadId) : await search(bankId, moment, tool, query);
        const notes = found.filter((n) => !findSecretLike(n.text));
        void deps.cards.read(threadId, "here", { ...card, items: notes.map((n) => n.text) });
        bb.log.info(`moments: recalled ${kv({ ...who, results: notes.length, ms: Date.now() - started })}`);
        return { text: notes.length > 0 ? formatMemoryBlock(notes, bankId, MAX_BLOCK_CHARS, moment).text : null };
      } catch (err) {
        void deps.cards.read(threadId, "here", { ...card, status: "failed" });
        bb.log.warn(`moments: failed ${kv({ ...who, ms: Date.now() - started, ...errorFields(err) })}`);
        return { text: null };
      }
    },
  });
}
