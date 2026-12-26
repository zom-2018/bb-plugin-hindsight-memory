// The topic of a message, named by a small decision model.
//
// The topics and their descriptions live in one place, the bank's `entity_labels`: the server
// tags every new fact with `topic:<name>` and `kind:<name>`, and the same list is offered to the
// model here. A wrong or missing topic never hides a note, it only leaves the search as it was.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Breaker } from "./breaker";
import { withClient, type HindsightConnection } from "./hindsight-client";
import { errorFields, kv } from "./log";

export const KINDS = ["profile", "preference", "decision", "state", "reference", "howto", "lesson"] as const;
/** What a thread needs when it starts on a topic: where work stopped and the rules in force. */
export const FOCUS_KINDS = ["state", "decision", "preference", "reference"] as const;

const ASK_TIMEOUT_MS = 2000; // 0.4 s measured with 35 topics
const LIST_TTL_MS = 600_000;
const PAUSE_MS = 60_000;
const MAX_TEXT_CHARS = 2000;
// Measured on 45 hand-labelled messages: 21 of the 26 answers from 0.7 on were right, below that 12 of 19.
const MIN_CONFIDENCE = 0.7;
const OTHER = "other";
const INSTRUCTIONS =
  "Это сообщение владельца его личному AI-ассистенту. О каком предмете оно? Выбери одну, самую подходящую тему. Если по тексту нельзя понять предмет, выбери other.";

type Tagged = { tags?: readonly string[] | null; source_fact_ids?: readonly string[] | null };

/** Topics of a note: its own tags and those of the facts an observation was built from. */
export function hasTopic(note: Tagged, sourceFacts: Record<string, unknown> | null | undefined, topic: string | null): boolean {
  if (!topic) return false;
  const tag = `topic:${topic}`;
  if (note.tags?.includes(tag)) return true;
  return (note.source_fact_ids ?? []).some((id) => (sourceFacts?.[id] as Tagged | undefined)?.tags?.includes(tag));
}

export function hasKind(note: Tagged, kinds: readonly string[]): boolean {
  return kinds.some((kind) => note.tags?.includes(`kind:${kind}`));
}

export class TopicModel {
  private list: { at: number; bankId: string; topics: Record<string, string> } | null = null;
  private readonly breaker = new Breaker(2, PAUSE_MS);

  constructor(
    private readonly log: BbPluginApi["log"],
    private readonly url: () => string,
    private readonly conn: () => HindsightConnection,
  ) {}

  private async topics(): Promise<Record<string, string>> {
    const conn = this.conn();
    if (this.list?.bankId === conn.bankId && Date.now() - this.list.at < LIST_TTL_MS) return this.list.topics;
    const { config } = await withClient({ ...conn, timeoutMs: ASK_TIMEOUT_MS }, (client, signal) => client.getBankConfig(conn.bankId, { signal }));
    const groups = (config.entity_labels ?? []) as Array<{ key?: string; values?: Array<{ value: string; description?: string }> }>;
    const topics = Object.fromEntries((groups.find((g) => g.key === "topic")?.values ?? []).map((v) => [v.value, v.description || v.value]));
    this.list = { at: Date.now(), bankId: conn.bankId, topics };
    return topics;
  }

  /** The topic, or null when the model is unsure, off or unavailable. Never throws. */
  async ask(text: string): Promise<string | null> {
    const url = this.url().trim().replace(/\/+$/, "");
    if (!url || this.breaker.isOpen()) return null;
    try {
      const topics = await this.topics();
      if (Object.keys(topics).length === 0) return null;
      const response = await fetch(`${url}/v1/systemone`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          state: text.slice(0, MAX_TEXT_CHARS),
          questions: { topic: { type: "choice", instructions: INSTRUCTIONS, criteria: { ...topics, [OTHER]: "Непонятно, о каком предмете речь" } } },
        }),
        signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`status ${response.status}`);
      const body = (await response.json()) as { answers?: { topic?: { choice?: string; confidence?: number } } };
      this.breaker.success();
      const { choice, confidence = 0 } = body.answers?.topic ?? {};
      return choice && choice !== OTHER && choice in topics && confidence >= MIN_CONFIDENCE ? choice : null;
    } catch (err) {
      if (this.breaker.failure()) this.log.warn(`topic model: down, searching without topics ${kv({ pause_ms: PAUSE_MS, ...errorFields(err) })}`);
      return null;
    }
  }
}
