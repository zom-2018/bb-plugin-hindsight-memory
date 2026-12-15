import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { BANK, createLoader, dispatchCtx, queuedUs, runHook, startMockApi, type MockApi } from "./helpers";

// Rows of one grouped dispatch reach the agent as ONE message, so the memory
// blocks of all its rows share one ceiling. The hook sees the whole group
// before the rows are queued, so it is where the plugin learns the group.

const loader = createLoader();
let mock: MockApi;

beforeEach(async () => {
  mock = await startMockApi();
});
afterEach(async () => {
  await loader.disposeAll();
  await mock.close();
});

const note = (i: number, chars = 590) => ({ id: `n${i}`, text: `Запись ${i}: ${"я".repeat(chars - 12)}`, type: "world", metadata: { project_id: "project-1" } });
const EIGHT = Array.from({ length: 8 }, (_, i) => note(i));
const recallAlways = (results = EIGHT) => mock.reply(() => ({ body: { results, trace: {} } }));

function load(settings: Record<string, string | number | boolean> = {}, update: (a: any) => Promise<unknown> = async () => ({})) {
  return loader.load(
    { apiUrl: mock.url, bankId: BANK, autoRecall: true, ...settings },
    { threads: { queuedMessages: { update, list: async () => [] } } } as never,
  );
}

const ids = (n: number, prefix = "g") => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);
const logs = (harness: FakePluginHarness) => harness.logEntries.map((e) => e.message);
const updates = (harness: FakePluginHarness) => harness.sdk.callsTo("threads.queuedMessages.update") as Array<[any]>;
const blockOf = (call: [any]) => call[0].input[1].text as string;
const shownIndexes = (block: string) => [...block.matchAll(/Запись (\d+):/g)].map((m) => Number(m[1]));

/** The dispatch hook sees the whole group, then bb queues every row on us. */
async function holdGroup(harness: FakePluginHarness, rowIds: string[]) {
  const claimed = rowIds.map((id) => queuedUs(id, { waitingOn: null }));
  const held = await runHook(harness, dispatchCtx({ queuedMessages: claimed }));
  expect(held).toMatchObject({ action: "wait" });
  return claimed;
}
async function queueRows(harness: FakePluginHarness, rowIds: string[]) {
  for (const id of rowIds) await harness.emitThreadEvent("message.queued", { entry: queuedUs(id) });
}

describe("auto-recall: one ceiling for a grouped dispatch", () => {
  it("lets a single row use the full ceiling", async () => {
    recallAlways();
    const harness = await load();
    await holdGroup(harness, ["g1"]);

    await queueRows(harness, ["g1"]);

    expect(blockOf(updates(harness)[0]).length).toBeGreaterThan(2500);
    expect(blockOf(updates(harness)[0]).length).toBeLessThanOrEqual(3000);
  });

  it("splits the ceiling between the rows of a pair", async () => {
    recallAlways();
    const harness = await load();
    await holdGroup(harness, ids(2));

    await queueRows(harness, ids(2));

    const blocks = updates(harness).map(blockOf);
    expect(blocks).toHaveLength(2);
    for (const b of blocks) {
      expect(b.length).toBeLessThanOrEqual(1800);
      expect(shownIndexes(b).length).toBeGreaterThan(0);
    }
    expect(blocks.join("").length).toBeLessThanOrEqual(3600);
  });

  it("gives each of three rows a third and keeps the total within the ceiling", async () => {
    recallAlways();
    const harness = await load();
    await holdGroup(harness, ids(3));

    await queueRows(harness, ids(3));

    const blocks = updates(harness).map(blockOf);
    expect(blocks).toHaveLength(3);
    for (const b of blocks) expect(b.length).toBeLessThanOrEqual(1200);
    expect(blocks.join("").length).toBeLessThanOrEqual(3600);
  });

  it("gives the rows of a group different notes", async () => {
    recallAlways();
    const harness = await load();
    await holdGroup(harness, ids(3));

    await queueRows(harness, ids(3));

    const picked = updates(harness).flatMap((c) => shownIndexes(blockOf(c)));
    expect(new Set(picked).size).toBe(picked.length);
  });

  it("serves only the first three rows of a bigger group and does not even recall for the rest", async () => {
    recallAlways();
    const harness = await load();
    await holdGroup(harness, ids(5));

    await queueRows(harness, ids(5));

    expect(mock.requests).toHaveLength(3);
    expect(updates(harness).map(([a]) => a.queuedMessageId)).toEqual(["g1", "g2", "g3"]);
    expect(updates(harness).map(blockOf).join("").length).toBeLessThanOrEqual(3600);
    expect(logs(harness).filter((m) => m.startsWith("auto-recall: skipped") && m.includes("group-limit"))).toHaveLength(2);
  });

  it("still releases the rows that got no block: the group dispatches", async () => {
    recallAlways();
    const harness = await load();
    const claimed = await holdGroup(harness, ids(5));
    await queueRows(harness, ids(5));

    expect(harness.recheckCount).toBe(5);
    expect(await runHook(harness, dispatchCtx({ queuedMessages: claimed }))).toEqual({ action: "proceed" });
  });

  it("follows the order of the group, not the order the rows come back", async () => {
    recallAlways();
    const harness = await load();
    await holdGroup(harness, ids(5));

    await queueRows(harness, ["g5", "g4", "g3", "g2", "g1"]);

    expect(updates(harness).map(([a]) => a.queuedMessageId).sort()).toEqual(["g1", "g2", "g3"]);
  });

  it("keeps ordinary queued rows outside the group at the full ceiling", async () => {
    recallAlways();
    const harness = await load();
    await holdGroup(harness, ids(3));
    await runHook(harness, dispatchCtx({ queuedMessages: [queuedUs("solo", { waitingOn: null })] }));

    await queueRows(harness, ["solo"]);

    expect(blockOf(updates(harness)[0]).length).toBeGreaterThan(2500);
  });

  it("falls back to the single-row ceiling when the group is unknown", async () => {
    recallAlways();
    const harness = await load();

    await queueRows(harness, ["g1"]); // the plugin never saw the hook for this row

    expect(blockOf(updates(harness)[0]).length).toBeGreaterThan(2500);
  });

  it("logs the group size on a block and the reason for a skipped row", async () => {
    recallAlways();
    const harness = await load();
    await holdGroup(harness, ids(4));

    await queueRows(harness, ids(4));

    expect(logs(harness).find((m) => m.startsWith("auto-recall: memory added"))).toMatch(/group=4/);
    expect(logs(harness).find((m) => m.includes("group-limit"))).toMatch(/row=g4 .*group=4/);
  });
});

describe("auto-recall: rows recalled at the same time", () => {
  it("does not give two rows of a thread the same note while the first update is still running", async () => {
    recallAlways(EIGHT.slice(0, 2));
    const harness = await load({}, () => new Promise((r) => setTimeout(() => r({}), 60)));

    await Promise.all([
      harness.emitThreadEvent("message.queued", { entry: queuedUs("a") }),
      harness.emitThreadEvent("message.queued", { entry: queuedUs("b") }),
    ]);

    expect(updates(harness)).toHaveLength(1);
    expect(logs(harness).some((m) => m.startsWith("auto-recall: no new memory"))).toBe(true);
  });

  it("gives back the notes of the block that failed, not of a later block that succeeded", async () => {
    mock.reply((r) => {
      const q = String(r.body.query);
      const results = q.includes("alpha") ? [EIGHT[0]] : q.includes("beta") ? [EIGHT[1]] : [EIGHT[0], EIGHT[1]];
      return { body: { results, trace: {} } };
    });
    const harness = await load({}, async (args) => {
      if (args.queuedMessageId === "a") {
        await new Promise((r) => setTimeout(r, 40));
        throw new Error("boom");
      }
      return {};
    });
    const text = (t: string) => [{ type: "text" as const, text: t, mentions: [] }];

    await Promise.all([
      harness.emitThreadEvent("message.queued", { entry: queuedUs("a", { content: text("alpha question about backups") }) }),
      harness.emitThreadEvent("message.queued", { entry: queuedUs("b", { content: text("beta question about restore") }) }),
    ]);
    await harness.emitThreadEvent("message.queued", { entry: queuedUs("c", { content: text("gamma question about both") }) });

    const third = updates(harness).find(([a]) => a.queuedMessageId === "c")!;
    expect(shownIndexes(blockOf(third))).toEqual([0]); // note 0 came back, note 1 is still counted as given
  });

  it("gives the notes back when that first update fails", async () => {
    recallAlways(EIGHT.slice(0, 2));
    let calls = 0;
    const harness = await load({}, async () => {
      if (calls++ === 0) throw new Error("boom");
      return {};
    });

    await harness.emitThreadEvent("message.queued", { entry: queuedUs("a") });
    await harness.emitThreadEvent("message.queued", { entry: queuedUs("b") });

    expect(updates(harness)).toHaveLength(2);
  });
});
