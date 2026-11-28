// A counting semaphore per key. Auto-recall uses it to keep the number of
// recalls on the way for one thread small: Hindsight answers them one after
// another, so a burst of rows would make the last ones wait on the server until
// their timeout, and the server would still do the work.
//
// A slot is taken with `acquire` and given back with the function it returns.
// A caller that waits longer than `maxWaitMs` gets `null` and takes no slot.

type Release = () => void;

interface Slots {
  active: number;
  waiters: Array<(release: Release) => void>;
}

export class KeyedLimiter {
  private readonly keys = new Map<string, Slots>();

  constructor(private readonly max: number) {}

  /** Keys that are held or waited for right now. Zero when the limiter is idle. */
  get size(): number {
    return this.keys.size;
  }

  acquire(key: string, maxWaitMs: number): Promise<Release | null> {
    let slots = this.keys.get(key);
    if (!slots) {
      slots = { active: 0, waiters: [] };
      this.keys.set(key, slots);
    }
    if (slots.active < this.max) {
      slots.active++;
      return Promise.resolve(this.releaser(key));
    }
    const queue = slots.waiters;
    return new Promise((resolve) => {
      const waiter = (release: Release) => {
        clearTimeout(timer);
        resolve(release);
      };
      const timer = setTimeout(() => {
        const at = queue.indexOf(waiter);
        if (at >= 0) queue.splice(at, 1);
        this.prune(key);
        resolve(null);
      }, maxWaitMs);
      queue.push(waiter);
    });
  }

  // Giving a slot back hands it straight to the longest waiter, so the count of
  // holders stays the same and a newcomer cannot jump the queue.
  private releaser(key: string): Release {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const slots = this.keys.get(key);
      if (!slots) return;
      const next = slots.waiters.shift();
      if (next) {
        next(this.releaser(key));
        return;
      }
      slots.active--;
      this.prune(key);
    };
  }

  private prune(key: string): void {
    const slots = this.keys.get(key);
    if (slots && slots.active === 0 && slots.waiters.length === 0) this.keys.delete(key);
  }
}
