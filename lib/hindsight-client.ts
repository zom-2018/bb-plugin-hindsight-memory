// Wrapper around the official Hindsight TypeScript client
// (@vectorize-io/hindsight-client). It adds one thing the client lacks: a
// per-call timeout. Every failure becomes a HindsightError whose message is
// safe to show to an agent: it never carries the API key or request bodies.
import { HindsightClient, HindsightError as SdkError } from "@vectorize-io/hindsight-client";

export interface HindsightConnection {
  apiUrl: string;
  bankId: string;
  apiKey: string;
  timeoutMs: number;
}

export class HindsightError extends Error {
  constructor(
    message: string,
    /** HTTP status, set only when the server answered. */
    readonly status?: number,
  ) {
    super(message);
  }
}

const MAX_ERROR_BODY = 300;
const USER_AGENT = "bb-plugin-hindsight-memory/0.7.1";

function redact(text: string, secret: string): string {
  return secret ? text.split(secret).join("***") : text;
}

function describeSdkError(err: SdkError, apiKey: string): string {
  const detail = typeof err.details === "string" ? err.details : JSON.stringify(err.details ?? err.message);
  return redact(detail ?? "", apiKey).slice(0, MAX_ERROR_BODY);
}

/** Runs one client call under the connection's timeout and maps every failure. */
export async function withClient<T>(
  conn: HindsightConnection,
  call: (client: HindsightClient, signal: AbortSignal) => Promise<T>,
  /** Aborts the call early, such as a tool call the user cancelled. */
  cancel?: AbortSignal,
): Promise<T> {
  if (!conn.apiUrl) {
    throw new HindsightError("apiUrl не задан: укажите адрес Hindsight API в настройках плагина.");
  }
  const client = new HindsightClient({
    baseUrl: conn.apiUrl.replace(/\/+$/, ""),
    apiKey: conn.apiKey || undefined,
    userAgent: USER_AGENT,
  });
  const timeout = AbortSignal.timeout(conn.timeoutMs);
  const signal = cancel ? AbortSignal.any([timeout, cancel]) : timeout;
  try {
    return await call(client, signal);
  } catch (err) {
    if (timeout.aborted) throw new HindsightError(`timeout after ${conn.timeoutMs} ms`);
    if (cancel?.aborted) throw new HindsightError("запрос отменён");
    if (err instanceof SdkError && err.statusCode !== undefined) {
      throw new HindsightError(
        `Hindsight API ответил ${err.statusCode}: ${describeSdkError(err, conn.apiKey)}`,
        err.statusCode,
      );
    }
    throw new HindsightError("Hindsight API недоступен: соединение не установлено или прервано.");
  }
}
