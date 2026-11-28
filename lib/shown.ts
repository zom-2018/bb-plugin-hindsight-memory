// Which recalled notes a thread has already been given, so auto-recall does not
// paste the same note into every message. A note added to a message stays in
// the thread's context, so repeating it only spends the window.
//
// The memory is a sliding window of the last blocks, not the whole thread:
// bb may compact a long thread and drop old blocks from the context, and a note
// that is gone from the context should be allowed back.
import { createHash } from "node:crypto";

const WINDOW_BLOCKS = 10;
const MAX_THREADS = 1000;

/** Same id with changed text is a different note: consolidation rewrites observations in place. */
export function noteKey(note: { id?: string | null; text: string }): string {
  return `${note.id ?? ""}|${createHash("sha256").update(note.text).digest("hex").slice(0, 16)}`;
}

export type ShownBlock = Set<string>;

export class ShownNotes {
  private readonly threads = new Map<string, ShownBlock[]>();

  has(threadId: string, key: string): boolean {
    return (this.threads.get(threadId) ?? []).some((block) => block.has(key));
  }

  /**
   * Record the notes of one block that is being added to a message of the
   * thread. Call it before the update, so a row recalled at the same time does
   * not pick the same notes, and `drop` the returned handle if the update fails.
   */
  add(threadId: string, keys: readonly string[]): ShownBlock {
    const block: ShownBlock = new Set(keys);
    const blocks = this.threads.get(threadId) ?? [];
    blocks.push(block);
    if (blocks.length > WINDOW_BLOCKS) blocks.shift();
    this.threads.delete(threadId); // re-insert so the oldest thread is evicted first
    this.threads.set(threadId, blocks);
    if (this.threads.size > MAX_THREADS) {
      this.threads.delete(this.threads.keys().next().value as string);
    }
    return block;
  }

  /** The block never reached the agent: its notes may be shown again. */
  drop(threadId: string, block: ShownBlock): void {
    const blocks = this.threads.get(threadId);
    const at = blocks?.indexOf(block) ?? -1;
    if (blocks && at >= 0) blocks.splice(at, 1);
  }
}
