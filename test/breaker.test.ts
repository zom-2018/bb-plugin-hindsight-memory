import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakePluginHost, type FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { DEFAULT_THRESHOLDS, registerAuto } from "../lib/auto";
import { Cards } from "../lib/cards";
import { FactsStore } from "../lib/provenance";
import { BANK, dispatchCtx, queuedUs, runHook, startMockApi, textBlock, type MockApi } from "./helpers";

// A hung or failing Hindsight server costs every held message the whole recall
// timeout (8 s). After a few failures in a row auto-recall stops holding messages
// for a while, then tries again with the next one.

let mock: MockApi;
const harnesses: FakePluginHarness[] = [];

beforeEach(async () => {
  mock = await startMockApi();
});
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.lifecycle.dispose();
  await mock.close();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const logs = (h: FakePluginHarness) => h.logEntries.map((e) => e.message);
const updates = (h: FakePluginHarness) => h.sdk.callsTo("threads.queuedMessages.update");
const row = (i: number) => queuedUs(`r${i}`, { content: [textBlock(`Queued message ${i} about the Vega cluster`)] });
const note = { body: { results: [{ id: "m1", text: "Vega runs on three nodes", type: "world", metadata: { project_id: "project-1" } }], trace: {} } };

function load(opts: { apiUrl?: string; perThread?: number; cooldownMs?: number } = {}) {
  const { bb, harness } = createFakePluginHost({
    pluginId: "hindsight-memory",
    sdk: { threads: { queuedMessages: { update: async () => ({}), list: async () => [] } } } as never,
  });
  harnesses.push(harness);
  const facts = new FactsStore();
  facts.update("thread-1", { projectId: "project-1" });
  registerAuto(bb, {
    cfg: () => ({ autoRecall: true, autoRetain: false, showSources: false, bankId: BANK, ...DEFAULT_THRESHOLDS }),
    conn: () => ({ apiUrl: opts.apiUrl ?? mock.url, bankId: BANK, apiKey: "", timeoutMs: 60000 }),
    cards: new Cards(bb, () => ({ apiUrl: opts.apiUrl ?? mock.url, bankId: BANK, apiKey: "", timeoutMs: 60000 })),
    facts,
    limits: { perThread: opts.perThread, breakerCooldownMs: opts.cooldownMs ?? 60_000 },
  });
  return harness;
}

describe("auto-recall breaker", () => {
  it("stops holding messages after two server errors in a row", async () => {
    mock.reply(() => ({ status: 500, text: "boom" }));
    const harness = load();

    await harness.emitThreadEvent("message.queued", { entry: row(1) });
    expect(await runHook(harness, dispatchCtx())).toMatchObject({ action: "wait" });
    await harness.emitThreadEvent("message.queued", { entry: row(2) });

    expect(await runHook(harness, dispatchCtx())).toEqual({ action: "proceed" });
    expect(logs(harness).filter((m) => m.startsWith("auto-recall: server down"))).toHaveLength(1);
  });

  it("counts a server that cannot be reached", async () => {
    const harness = load({ apiUrl: "http://127.0.0.1:9" });

    await harness.emitThreadEvent("message.queued", { entry: row(1) });
    await harness.emitThreadEvent("message.queued", { entry: row(2) });

    expect(await runHook(harness, dispatchCtx())).toEqual({ action: "proceed" });
  });

  it("does not count a 4xx answer: the server is up", async () => {
    mock.reply(() => ({ status: 404, body: { detail: "Bank not found" } }));
    const harness = load();

    await harness.emitThreadEvent("message.queued", { entry: row(1) });
    await harness.emitThreadEvent("message.queued", { entry: row(2) });
    await harness.emitThreadEvent("message.queued", { entry: row(3) });

    expect(await runHook(harness, dispatchCtx())).toMatchObject({ action: "wait" });
  });

  it("starts counting again after a 4xx answer: the server is up", async () => {
    let n = 0;
    mock.reply(() => (++n === 2 ? { status: 404, body: { detail: "Bank not found" } } : { status: 500, text: "boom" }));
    const harness = load();

    for (const i of [1, 2, 3]) await harness.emitThreadEvent("message.queued", { entry: row(i) });

    expect(await runHook(harness, dispatchCtx())).toMatchObject({ action: "wait" });
  });

  it("starts counting again after a recall that worked", async () => {
    let n = 0;
    mock.reply(() => (++n === 2 ? note : { status: 500, text: "boom" }));
    const harness = load();

    for (const i of [1, 2, 3]) await harness.emitThreadEvent("message.queued", { entry: row(i) });

    expect(await runHook(harness, dispatchCtx())).toMatchObject({ action: "wait" });
  });

  it("rows already waiting for a slot go on without a recall once it opens", async () => {
    mock.reply(() => ({ status: 500, text: "boom", delayMs: 20 }));
    const harness = load({ perThread: 1 });

    await Promise.all([1, 2, 3, 4, 5].map((i) => harness.emitThreadEvent("message.queued", { entry: row(i) })));

    expect(mock.requests).toHaveLength(2);
    expect(harness.recheckCount).toBe(5);
    expect(updates(harness)).toHaveLength(0);
  });

  it("tries again after the pause, and a recall that works closes it", async () => {
    mock.reply(() => ({ status: 500, text: "boom" }));
    const harness = load({ cooldownMs: 50 });
    await harness.emitThreadEvent("message.queued", { entry: row(1) });
    await harness.emitThreadEvent("message.queued", { entry: row(2) });
    expect(await runHook(harness, dispatchCtx())).toEqual({ action: "proceed" });

    await sleep(70);
    mock.reply(() => note);
    expect(await runHook(harness, dispatchCtx())).toMatchObject({ action: "wait" });
    await harness.emitThreadEvent("message.queued", { entry: queuedUs("r3") });

    expect(updates(harness)).toHaveLength(1);
    expect(logs(harness).filter((m) => m.startsWith("auto-recall: server back"))).toHaveLength(1);
  });
});
