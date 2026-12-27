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

const USER_AGENT = "bb-plugin-hindsight-memory/0.10.0";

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
      throw new HindsightError(`Hindsight API ответил ${err.statusCode}.`, err.statusCode);
    }
    throw new HindsightError("Hindsight API недоступен: соединение не установлено или прервано.");
  }
}

/** A call to the bank that the client above does not have: sessions and the list of operations. */
export async function callBank<T>(conn: HindsightConnection, path: string, body?: object): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${conn.apiUrl.replace(/\/+$/, "")}/v1/default/banks/${encodeURIComponent(conn.bankId)}/${path}`, {
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      headers: { "content-type": "application/json", "user-agent": USER_AGENT, ...(conn.apiKey ? { authorization: `Bearer ${conn.apiKey}` } : {}) },
      signal: AbortSignal.timeout(conn.timeoutMs),
    });
  } catch (err) {
    throw new HindsightError((err as Error).name === "TimeoutError" ? `timeout after ${conn.timeoutMs} ms` : "Hindsight API недоступен: соединение не установлено или прервано.");
  }
  if (!response.ok) throw new HindsightError(`Hindsight API ответил ${response.status}.`, response.status);
  return (await response.json()) as T;
}
