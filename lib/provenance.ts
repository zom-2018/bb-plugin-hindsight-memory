// Where a note came from: agent, machine, project, thread, model.
//
// Retain writes these fields into Hindsight `metadata`. The server stores them
// on the raw fact only; an observation keeps no metadata of its own, but a
// recall with `include.source_facts` returns the raw facts it was built from.
// `sourceOf` reads them back and renders a short label for the agent.
//
// Values come from other clients and from bb, so every value is cleaned before
// it reaches an agent: a short identifier alphabet, no markup, no spaces.

const MAX_THREADS = 1000;
const MAX_VALUE_CHARS = 64;
const MAX_LISTED_SOURCES = 2;

/** What bb told us about a thread. Each field is set only when bb gave a value. */
export interface ThreadFacts {
  harness?: string;
  machine?: string;
  projectId?: string;
  /** Model and reasoning level of the latest turn that started. */
  model?: string;
  reasoning?: string;
  /** Model of the provider session: a fallback when a turn names none. */
  sessionModel?: string;
}

/** `undefined` leaves a field alone, `null` or "" clears it. */
export type FactsPatch = { [K in keyof ThreadFacts]?: string | null };

export class FactsStore {
  private readonly threads = new Map<string, ThreadFacts>();

  get(threadId: string): ThreadFacts | undefined {
    return this.threads.get(threadId);
  }

  update(threadId: string, patch: FactsPatch): void {
    const next: ThreadFacts = { ...this.threads.get(threadId) };
    for (const key of Object.keys(patch) as Array<keyof ThreadFacts>) {
      const value = patch[key];
      if (value === undefined) continue;
      if (value === null || value === "") delete next[key];
      else next[key] = value;
    }
    this.threads.delete(threadId); // re-insert so the oldest thread is evicted first
    this.threads.set(threadId, next);
    if (this.threads.size > MAX_THREADS) {
      this.threads.delete(this.threads.keys().next().value as string);
    }
  }
}

export interface ProvenanceInput {
  harness?: string | null;
  machine?: string | null;
  projectId?: string | null;
  threadId: string;
  model?: string | null;
  reasoning?: string | null;
}

/** Hindsight `metadata` for one retained item: strings only, unset fields left out. */
export function provenanceMetadata(input: ProvenanceInput): Record<string, string> {
  const fields: Array<[string, string | null | undefined]> = [
    ["harness", input.harness],
    ["machine", input.machine],
    ["project_id", input.projectId],
    ["thread_id", input.threadId],
    ["model", input.model],
    ["reasoning", input.reasoning],
  ];
  const out: Record<string, string> = {};
  for (const [key, value] of fields) {
    if (value) out[key] = value.slice(0, 200);
  }
  return out;
}

function clean(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[^\p{L}\p{N}._:@/+-]+/gu, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, MAX_VALUE_CHARS);
}

/** `harness@machine | project | thread | model/reasoning`: only the parts that exist. */
export function sourceLabel(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== "object") return null;
  const m = metadata as Record<string, unknown>;
  const harness = clean(m.harness);
  const machine = clean(m.machine);
  const who = harness && machine ? `${harness}@${machine}` : harness || machine;
  const model = [clean(m.model), clean(m.reasoning)].filter(Boolean).join("/");
  const parts = [who, clean(m.project_id), clean(m.thread_id), model].filter(Boolean);
  return parts.length > 0 ? parts.join(" | ") : null;
}

interface SourceResult {
  metadata?: unknown;
  source_fact_ids?: readonly string[] | null;
}

function field(metadata: unknown, key: "project_id" | "thread_id"): string {
  return metadata && typeof metadata === "object" ? clean((metadata as Record<string, unknown>)[key]) : "";
}

export type NoteScope = "thread" | "project" | "unscoped" | "foreign";

/**
 * Where a note stands for auto-recall, read from every raw fact behind it: a
 * raw fact is its own source, an observation has the facts it was built from.
 * `thread`: all of them came from this thread, which already holds them.
 * `project`: all came from this project. `unscoped`: none names a project
 * (wiki, imports, other clients). Anything else is `foreign`, and so is a
 * note with a source fact the server did not return: it cannot be checked.
 */
export function noteScope(
  result: SourceResult,
  sourceFacts: Record<string, { metadata?: unknown }> | null | undefined,
  projectId: string | undefined,
  threadId: string,
): NoteScope {
  if (!projectId) return "foreign";
  const own = field(result.metadata, "project_id");
  if (own && own !== projectId) return "foreign";
  const ids = result.source_fact_ids ?? [];
  const facts = ids.length === 0 ? [result] : ids.map((id) => sourceFacts?.[id]);
  if (facts.some((fact) => !fact)) return "foreign";
  const projects = facts.map((fact) => field(fact?.metadata, "project_id"));
  if (projects.every((p) => p === projectId)) {
    return facts.every((fact) => field(fact?.metadata, "thread_id") === clean(threadId)) ? "thread" : "project";
  }
  return !own && projects.every((p) => p === "") ? "unscoped" : "foreign";
}

/**
 * Label for one recall result. A raw fact uses its own metadata. An observation
 * has none, so it uses the metadata of the raw facts it was built from.
 * Identical labels merge. The list is capped, the rest is counted.
 */
export function sourceOf(
  result: SourceResult,
  sourceFacts: Record<string, { metadata?: unknown }> | null | undefined,
): string | null {
  const own = sourceLabel(result.metadata);
  if (own) return own;
  const labels: string[] = [];
  for (const id of result.source_fact_ids ?? []) {
    const label = sourceLabel(sourceFacts?.[id]?.metadata);
    if (label && !labels.includes(label)) labels.push(label);
  }
  if (labels.length === 0) return null;
  const shown = labels.slice(0, MAX_LISTED_SOURCES);
  if (labels.length > shown.length) shown.push(`+${labels.length - shown.length} more`);
  return shown.join("; ");
}
