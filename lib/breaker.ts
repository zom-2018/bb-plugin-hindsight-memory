// Stops auto-recall from holding messages while the Hindsight server is down
// or hung: without it every message waits the whole recall timeout. After
// `failures` failed recalls in a row it opens for `cooldownMs`. The next recall
// after the pause is a probe: a success closes it, a failure opens it again.
import { HindsightError } from "./hindsight-client";

/** No answer, a timeout or a 5xx. A 4xx means the server is up and answered. */
export function isServerDown(err: unknown): boolean {
  if (!(err instanceof HindsightError)) return false;
  return err.status === undefined || err.status >= 500;
}

export class Breaker {
  private failed = 0;
  private openUntil = 0;

  constructor(
    private readonly failures: number,
    private readonly cooldownMs: number,
  ) {}

  isOpen(now = Date.now()): boolean {
    return now < this.openUntil;
  }

  /** The server answered (a result or a 4xx). True when this closed an open breaker. */
  success(): boolean {
    const wasDown = this.failed >= this.failures;
    this.failed = 0;
    this.openUntil = 0;
    return wasDown;
  }

  /** True when this failure opened a closed breaker. A late failure does not extend the pause. */
  failure(now = Date.now()): boolean {
    if (this.isOpen(now)) return false;
    this.failed++;
    if (this.failed < this.failures) return false;
    const opened = this.failed === this.failures;
    this.openUntil = now + this.cooldownMs;
    return opened;
  }
}
