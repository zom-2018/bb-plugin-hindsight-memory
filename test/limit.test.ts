import { describe, expect, it, vi } from "vitest";
import { KeyedLimiter } from "../lib/limit";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const WAIT = 1000;

describe("KeyedLimiter", () => {
  it("lets up to `max` holders of one key in at once", async () => {
    const limiter = new KeyedLimiter(2);

    const a = await limiter.acquire("t", WAIT);
    const b = await limiter.acquire("t", WAIT);

    expect(a).toBeTypeOf("function");
    expect(b).toBeTypeOf("function");
  });

  it("makes the next one wait until a slot is released", async () => {
    const limiter = new KeyedLimiter(1);
    const first = (await limiter.acquire("t", WAIT))!;
    let got = false;
    const second = limiter.acquire("t", WAIT).then((r) => {
      got = true;
      return r;
    });

    await sleep(20);
    expect(got).toBe(false);
    first();

    expect(await second).toBeTypeOf("function");
  });

  it("serves waiters in the order they arrived", async () => {
    const limiter = new KeyedLimiter(1);
    const holder = (await limiter.acquire("t", WAIT))!;
    const order: number[] = [];
    const waiting = [1, 2, 3].map((n) =>
      limiter.acquire("t", WAIT).then((release) => {
        order.push(n);
        release!();
      }),
    );

    holder();
    await Promise.all(waiting);

    expect(order).toEqual([1, 2, 3]);
  });

  it("keeps keys apart", async () => {
    const limiter = new KeyedLimiter(1);
    await limiter.acquire("a", WAIT);

    const other = await limiter.acquire("b", 20);

    expect(other).toBeTypeOf("function");
  });

  it("gives up after maxWaitMs and returns null, without taking a slot", async () => {
    const limiter = new KeyedLimiter(1);
    const holder = (await limiter.acquire("t", WAIT))!;

    const started = Date.now();
    const none = await limiter.acquire("t", 40);

    expect(none).toBeNull();
    expect(Date.now() - started).toBeGreaterThanOrEqual(35);
    holder();
    expect(await limiter.acquire("t", 20)).toBeTypeOf("function"); // the slot is free again
  });

  it("does not hand a slot to a waiter that already gave up", async () => {
    const limiter = new KeyedLimiter(1);
    const holder = (await limiter.acquire("t", WAIT))!;
    const gaveUp = limiter.acquire("t", 20);
    const patient = limiter.acquire("t", WAIT);
    expect(await gaveUp).toBeNull();

    holder();

    expect(await patient).toBeTypeOf("function");
  });

  it("treats a second release of the same slot as nothing", async () => {
    const limiter = new KeyedLimiter(2);
    const first = (await limiter.acquire("t", WAIT))!;
    await limiter.acquire("t", WAIT); // the other holder keeps the key alive
    first();
    first();

    const c = await limiter.acquire("t", 20);
    const d = await limiter.acquire("t", 20); // would succeed if the double release freed a second slot

    expect(c).toBeTypeOf("function");
    expect(d).toBeNull();
  });

  it("keeps the slot with the waiter it was handed to: a newcomer cannot jump in", async () => {
    const limiter = new KeyedLimiter(1);
    const holder = (await limiter.acquire("t", WAIT))!;
    const waiter = limiter.acquire("t", WAIT);

    holder();
    const handedOver = await waiter;
    const newcomer = await limiter.acquire("t", 20);

    expect(handedOver).toBeTypeOf("function");
    expect(newcomer).toBeNull();
  });

  it("leaves no timer behind once a waiter got its slot", async () => {
    vi.useFakeTimers();
    try {
      const limiter = new KeyedLimiter(1);
      const holder = (await limiter.acquire("t", WAIT))!;
      const waiter = limiter.acquire("t", WAIT);
      expect(vi.getTimerCount()).toBe(1);

      holder();
      await waiter;

      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("forgets a key once nobody holds or waits for it", async () => {
    const limiter = new KeyedLimiter(2);
    const a = (await limiter.acquire("t1", WAIT))!;
    const b = (await limiter.acquire("t2", WAIT))!;
    expect(limiter.size).toBe(2);

    a();
    b();

    expect(limiter.size).toBe(0);
  });

  it("forgets a key after its only waiter gave up and the holder left", async () => {
    const limiter = new KeyedLimiter(1);
    const holder = (await limiter.acquire("t", WAIT))!;
    await limiter.acquire("t", 10);

    holder();

    expect(limiter.size).toBe(0);
  });
});
