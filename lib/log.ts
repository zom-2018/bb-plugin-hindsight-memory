// Log line helpers. A log line names an action and its outcome with ids,
// counts and timings. It never carries message text, memory text, queries,
// server response bodies or credentials.
import { HindsightError } from "./hindsight-client";

export type LogFields = Record<string, string | number | boolean | null | undefined>;

const MAX_ERROR_CHARS = 160;

/** `a=1 b=x`, skipping unset fields. Values with spaces are quoted. */
export function kv(fields: LogFields): string {
  return Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${k}=${typeof v === "string" && /\s/.test(v) ? JSON.stringify(v) : String(v)}`)
    .join(" ");
}

/**
 * Why a call failed, as log fields. An HTTP failure logs the status only: the
 * body can echo the request. Our own errors have fixed texts, so they are safe.
 */
export function errorFields(err: unknown): LogFields {
  if (err instanceof HindsightError) {
    return err.status !== undefined ? { status: err.status } : { error: err.message };
  }
  const message = err instanceof Error ? err.message : "unknown error";
  return { error: message.replace(/\s+/g, " ").slice(0, MAX_ERROR_CHARS) };
}

/** Scheme and host of a URL, without credentials or path. */
export function originOf(url: string): string {
  if (!url) return "unset";
  try {
    return new URL(url).origin;
  } catch {
    return "invalid";
  }
}
