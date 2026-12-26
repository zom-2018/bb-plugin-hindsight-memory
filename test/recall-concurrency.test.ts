import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakePluginHost, type FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { DEFAULT_THRESHOLDS, registerAuto } from "../lib/auto";
import { Cards } from "../lib/cards";
import { FactsStore } from "../lib/provenance";
import { BANK, createLoader, queuedUs, startMockApi, textBlock, updateOk, type MockApi } from "./helpers";

// Hindsight answers recalls one after another. A burst of rows (a long queue)
// makes the last ones wait on the server until the 8 s timeout, and the work
// is wasted. Per thread, at most 6 recalls are on the way. Rows beyond that
// wait for a slot, for a bounded time, and then go on without memory.

const loader = createLoader();
let mock: MockApi;
const harnesses: FakePluginHarness[] = [];

beforeEach(async () => {
  mock = await startMockApi();
});
afterEach(async () => {
  await loader.disposeAll();
  for (const h of harnesses.splice(0)) await h.lifecycle.dispose();
  await mock.close();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const logs = (h: FakePluginHarness) => h.logEntries.map((e) => e.message);
const updates = (h: FakePluginHarness) => h.sdk.callsTo("threads.queuedMessages.update") as Array<[any]>;

/** Every query gets its own note, so dedup never hides a row's block. */
function recallDistinct(delayMs: number) {
  mock.reply((r) => {
    const n = String(r.body.query).match(/message (\d+)/)?.[1] ?? "0";
    return { body: { results: [{ id: `n${n}`, text: `Заметка ${n}`, type: "world", metadata: { project_id: "project-1" } }], trace: {} }, delayMs };
  });
}

const row = (i: number, threadId = "thread-1", extra: Parameters<typeof queuedUs>[1] = {}) =>
  queuedUs(`r${i}`, {
    threadId,
    content: [textBlock(`Queued message ${i} about the Vega cluster`)],
    ...extra,
  });

const queueAll = (h: FakePluginHarness, rows: Array<ReturnType<typeof row>>) =>
  Promise.all(rows.map((entry) => h.emitThreadEvent("message.queued", { entry })));

function viaPlugin() {
  return loader.load({ apiUrl: mock.url, bankId: BANK, autoRecall: true }, { threads: updateOk } as never);
}

/** The auto module on its own, so the limits can be made small and fast. */
async function viaAuto(
  limits: { perThread?: number; slotWaitMs?: number },
  cfg: { autoRecall: boolean } = { autoRecall: true },
  update: (a: any) => Promise<unknown> = async () => ({}),
) {
  const { bb, harness } = createFakePluginHost({
    pluginId: "hindsight-memory",
    sdk: { threads: { queuedMessages: { update, list: async () => [] } } } as never,
  });
  harnesses.push(harness);
  const facts = new FactsStore();
  facts.update("thread-1", { projectId: "project-1" });
  registerAuto(bb, {
    cfg: () => ({ autoRecall: cfg.autoRecall, autoRetain: false, showSources: false, bankId: BANK, ...DEFAULT_THRESHOLDS }),
    conn: () => ({ apiUrl: mock.url, bankId: BANK, apiKey: "", timeoutMs: 60000 }),
    cards: new Cards(bb, () => ({ apiUrl: mock.url, bankId: BANK, apiKey: "", timeoutMs: 60000 })),
    facts,
    limits,
  });
  return { harness, cfg };
}

describe("auto-recall: at most 6 recalls at once per thread", () => {
  it("never has more than 6 requests on the way, and uses all 6", async () => {
    recallDistinct(60);
    const harness = await viaPlugin();

    await queueAll(harness, Array.from({ length: 12 }, (_, i) => row(i + 1)));

    expect(mock.requests).toHaveLength(12);
    expect(mock.peakInFlight()).toBe(6);
  });

  it("gives every row of the burst its block", async () => {
    recallDistinct(30);
    const harness = await viaPlugin();

    await queueAll(harness, Array.from({ length: 12 }, (_, i) => row(i + 1)));

    expect(updates(harness)).toHaveLength(12);
    expect(harness.recheckCount).toBe(12);
    expect(logs(harness).filter((m) => m.startsWith("auto-recall: failed"))).toEqual([]);
  });

  it("does not hold back a row of another thread", async () => {
    recallDistinct(120);
    const harness = await viaPlugin();
    const busy = Array.from({ length: 6 }, (_, i) => row(i + 1, "thread-1"));
    const other = row(7, "thread-2");

    await queueAll(harness, [...busy, other]);

    expect(mock.peakInFlight()).toBe(7);
  });

  it("measures the recall timeout from the moment the request is sent, not from the wait for a slot", async () => {
    recallDistinct(80);
    const { harness } = await viaAuto({ perThread: 1, slotWaitMs: 5000 });

    await queueAll(harness, [row(1), row(2)]);

    expect(updates(harness)).toHaveLength(2);
    const second = logs(harness).find((m) => m.includes("row=r2") && m.startsWith("auto-recall: memory added"))!;
    expect(Number(second.match(/wait_ms=(\d+)/)![1])).toBeGreaterThanOrEqual(60);
    expect(Number(second.match(/recall_ms=(\d+)/)![1])).toBeLessThan(200);
  });

  it("frees the slot when the recall fails, so the rows behind it still run", async () => {
    // A 4xx: a 5xx would open the breaker (test/breaker.test.ts) and skip the rest.
    mock.reply(() => ({ status: 404, body: { detail: "Bank not found" }, delayMs: 20 }));
    const harness = await viaPlugin();

    await queueAll(harness, Array.from({ length: 10 }, (_, i) => row(i + 1)));

    expect(mock.requests.length).toBeGreaterThanOrEqual(10); // the client may retry, every row was tried
    expect(logs(harness).filter((m) => m.startsWith("auto-recall: failed"))).toHaveLength(10);
    expect(harness.recheckCount).toBe(10);
    expect(mock.peakInFlight()).toBeLessThanOrEqual(6);
  });

  it("frees the slot when the recall gets a 5xx", async () => {
    mock.reply(() => ({ status: 500, text: "boom", delayMs: 20 }));
    const { harness } = await viaAuto({ perThread: 1, slotWaitMs: 5000 });

    await queueAll(harness, [row(1), row(2)]);

    expect(mock.requests.length).toBeGreaterThanOrEqual(2); // the client retries a 503, not a 500
    expect(logs(harness).filter((m) => m.startsWith("auto-recall: failed"))).toHaveLength(2);
    expect(harness.recheckCount).toBe(2);
  });

  it("frees the slot when the row update fails", async () => {
    recallDistinct(10);
    const { harness } = await viaAuto({ perThread: 1, slotWaitMs: 5000 }, undefined, async () => {
      throw new Error("boom");
    });

    await queueAll(harness, [row(1), row(2), row(3)]);

    expect(mock.requests).toHaveLength(3);
  });

  it("does not take a slot for a row the group limit skips", async () => {
    recallDistinct(10);
    const { harness } = await viaAuto({ perThread: 1, slotWaitMs: 30 });
    const claimed = ["g1", "g2", "g3", "g4", "g5"].map((id) => queuedUs(id, { waitingOn: null }));
    const { dispatchCtx, runHook } = await import("./helpers");
    await runHook(harness, dispatchCtx({ queuedMessages: claimed }));

    await queueAll(harness, ["g1", "g2", "g3", "g4", "g5"].map((id, i) => row(i + 1, "thread-1", { id })));

    const skipped = logs(harness).filter((m) => m.includes("reason=group-limit"));
    expect(skipped).toHaveLength(2);
    expect(logs(harness).some((m) => m.includes("reason=busy"))).toBe(false);
  });
});

describe("auto-recall: bounded wait for a slot", () => {
  it("lets a row go on without memory when no slot frees up in time", async () => {
    recallDistinct(300);
    const { harness } = await viaAuto({ perThread: 1, slotWaitMs: 40 });

    const started = Date.now();
    await queueAll(harness, [row(1), row(2)]);

    expect(mock.requests).toHaveLength(1);
    expect(updates(harness)).toHaveLength(1);
    expect(harness.recheckCount).toBe(2); // the skipped row is released, it is not lost
    const busy = logs(harness).find((m) => m.includes("reason=busy"))!;
    expect(busy).toMatch(/auto-recall: skipped thread=thread-1 row=r2 reason=busy wait_ms=\d+/);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("does not skip a row that gets its slot in time", async () => {
    recallDistinct(30);
    const { harness } = await viaAuto({ perThread: 1, slotWaitMs: 2000 });

    await queueAll(harness, [row(1), row(2), row(3)]);

    expect(updates(harness)).toHaveLength(3);
    expect(logs(harness).some((m) => m.includes("reason=busy"))).toBe(false);
  });

  it("logs how long a row waited for its slot", async () => {
    recallDistinct(40);
    const { harness } = await viaAuto({ perThread: 1, slotWaitMs: 2000 });

    await queueAll(harness, [row(1), row(2)]);

    const lines = logs(harness).filter((m) => m.startsWith("auto-recall: memory added"));
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line).toMatch(/wait_ms=\d+/);
  });

  it("holds a message for slot wait plus recall at most: 8 s + 8 s, the same 16 s the hook asks core to recheck after", async () => {
    const { harness } = await viaAuto({});
    const held = await (await import("./helpers")).runHook(harness, (await import("./helpers")).dispatchCtx());

    expect(held).toMatchObject({ action: "wait" });
    const at = (held as { recheckAt: number }).recheckAt;
    expect(at - Date.now()).toBeGreaterThan(15000);
    expect(at - Date.now()).toBeLessThanOrEqual(16000);
  });
});

describe("auto-recall: a row that waits for a slot", () => {
  it("does not recall when auto-recall was switched off meanwhile", async () => {
    recallDistinct(150);
    const harness = await viaPlugin();

    const burst = queueAll(harness, Array.from({ length: 8 }, (_, i) => row(i + 1)));
    await sleep(40);
    await harness.setSettings({ autoRecall: false });
    await burst;

    expect(mock.requests).toHaveLength(6); // the six on the way finish, the two waiting do not start
    expect(logs(harness).filter((m) => m.includes("reason=disabled"))).toHaveLength(2);
  });

  it("updates the newest version of the row if bb re-queued it while it waited", async () => {
    recallDistinct(120);
    const { harness } = await viaAuto({ perThread: 1, slotWaitMs: 5000 });

    const first = harness.emitThreadEvent("message.queued", { entry: row(1) });
    const second = harness.emitThreadEvent("message.queued", { entry: row(2) });
    await sleep(30);
    await harness.emitThreadEvent("message.queued", { entry: row(2, "thread-1", { updatedAt: 9 }) });
    await Promise.all([first, second]);

    const call = updates(harness).find(([a]) => a.queuedMessageId === "r2")!;
    expect(call[0].expectedUpdatedAt).toBe(9);
    expect(mock.requests).toHaveLength(2); // the re-queue did not start a third recall
  });

  it("notes taken by an earlier row of the burst are not given again to a later one", async () => {
    mock.reply(() => ({ body: { results: [{ id: "same", text: "Одна и та же заметка", type: "world", metadata: { project_id: "project-1" } }], trace: {} }, delayMs: 30 }));
    const harness = await viaPlugin();

    await queueAll(harness, Array.from({ length: 8 }, (_, i) => row(i + 1)));

    expect(updates(harness)).toHaveLength(1);
    expect(logs(harness).filter((m) => m.startsWith("auto-recall: no new memory"))).toHaveLength(7);
  });
});
