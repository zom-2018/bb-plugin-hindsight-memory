import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { BANK, USER_TEXT, createLoader, queuedUs, startMockApi, textBlock, type MockApi } from "./helpers";

// A row waits for our recall. While the recall runs, bb can change the row
// (a recheck started by a sibling row re-queues it), and then the `update`
// with the old `expectedUpdatedAt` is refused with 409. These tests cover how
// the plugin follows the row: newest version first, one retry, then fail open.

const loader = createLoader();
let mock: MockApi;

beforeEach(async () => {
  mock = await startMockApi();
});
afterEach(async () => {
  await loader.disposeAll();
  await mock.close();
});

const STALE = () => new Error("HTTP 409: Queued message changed since editing began");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const logs = (harness: FakePluginHarness) => harness.logEntries.map((e) => e.message);
const NOTE = { id: "m1", text: "Дампы Hindsight лежат в /opt/hindsight/backups", type: "world", metadata: { project_id: "project-1" } };

function recallReply(delayMs = 0) {
  mock.reply(() => ({ body: { results: [NOTE], trace: {} }, delayMs }));
}

interface Stubs {
  update: (args: any) => Promise<unknown>;
  list?: (args: any) => Promise<unknown>;
}

async function load(stubs: Stubs) {
  return loader.load(
    { apiUrl: mock.url, bankId: BANK, autoRecall: true },
    { threads: { queuedMessages: { update: stubs.update, list: stubs.list ?? (async () => []) } } } as never,
  );
}

const updates = (harness: FakePluginHarness) => harness.sdk.callsTo("threads.queuedMessages.update") as Array<[any]>;
const rejectOnce = () => {
  let calls = 0;
  return async () => {
    if (calls++ === 0) throw STALE();
    return {};
  };
};
const fresh = (updatedAt: number, extra: Parameters<typeof queuedUs>[1] = {}) => queuedUs("q1", { updatedAt, ...extra });

describe("auto-recall follows a row that changed while the recall ran", () => {
  it("updates the newest version of the row it was told about", async () => {
    recallReply(80);
    const harness = await load({ update: async () => ({}) });

    const first = harness.emitThreadEvent("message.queued", { entry: queuedUs("q1") });
    await sleep(20);
    await harness.emitThreadEvent("message.queued", { entry: fresh(9) });
    await first;

    expect(mock.requests).toHaveLength(1); // still one recall
    expect(updates(harness)).toHaveLength(1);
    expect(updates(harness)[0][0]).toMatchObject({ queuedMessageId: "q1", expectedUpdatedAt: 9 });
  });

  it("keeps the newer version when an older event arrives late", async () => {
    recallReply(80);
    const harness = await load({ update: async () => ({}) });

    const first = harness.emitThreadEvent("message.queued", { entry: queuedUs("q1") });
    await sleep(20);
    await harness.emitThreadEvent("message.queued", { entry: fresh(9) });
    await harness.emitThreadEvent("message.queued", { entry: fresh(8) });
    await first;

    expect(updates(harness)[0][0]).toMatchObject({ expectedUpdatedAt: 9 });
  });

  it("retries once with the fresh row after a stale refusal", async () => {
    recallReply();
    const edited = [textBlock(`${USER_TEXT} (правка)`)];
    const harness = await load({ update: rejectOnce(), list: async () => [fresh(11, { content: edited })] });

    const { errors } = await harness.emitThreadEvent("message.queued", { entry: queuedUs("q1") });

    expect(errors).toEqual([]);
    expect(updates(harness)).toHaveLength(2);
    const [, second] = updates(harness);
    expect(second[0]).toMatchObject({ queuedMessageId: "q1", expectedUpdatedAt: 11 });
    expect(second[0].input[0].text).toBe(`${USER_TEXT} (правка)`);
    expect(second[0].input[1]).toMatchObject({ visibility: "agent-only" });
    expect(second[0].input[1].text).toContain(NOTE.text);
    expect(harness.recheckCount).toBe(1);
    const added = logs(harness).find((m) => m.startsWith("auto-recall: memory added"))!;
    expect(added).toMatch(/retries=1/);
    expect(logs(harness).some((m) => m.startsWith("auto-recall: failed"))).toBe(false);
  });

  it("asks bb for the row again after the refusal, for the thread of that row", async () => {
    recallReply();
    const listed: unknown[] = [];
    const harness = await load({
      update: rejectOnce(),
      list: async (args) => {
        listed.push(args);
        return [fresh(11)];
      },
    });

    await harness.emitThreadEvent("message.queued", { entry: queuedUs("q1") });

    expect(listed).toEqual([expect.objectContaining({ threadId: "thread-1" })]);
  });

  it("retries only once, then fails open", async () => {
    recallReply();
    let version = 10;
    const harness = await load({
      update: async () => {
        throw STALE();
      },
      list: async () => [fresh(++version)],
    });

    const { errors } = await harness.emitThreadEvent("message.queued", { entry: queuedUs("q1") });

    expect(errors).toEqual([]);
    expect(updates(harness)).toHaveLength(2);
    expect(logs(harness).some((m) => m.startsWith("auto-recall: failed") && m.includes("HTTP 409"))).toBe(true);
    expect(harness.recheckCount).toBe(1);
  });

  it("does not retry when the row is the same version: the refusal was not about staleness", async () => {
    recallReply();
    const harness = await load({
      update: async () => {
        throw new Error("HTTP 409: Queued message is already being sent");
      },
      list: async () => [fresh(7)],
    });

    await harness.emitThreadEvent("message.queued", { entry: queuedUs("q1") });

    expect(updates(harness)).toHaveLength(1);
    expect(logs(harness).some((m) => m.startsWith("auto-recall: failed"))).toBe(true);
  });

  it("does not retry when the row is gone", async () => {
    recallReply();
    const harness = await load({ update: rejectOnce(), list: async () => [] });

    await harness.emitThreadEvent("message.queued", { entry: queuedUs("q1") });

    expect(updates(harness)).toHaveLength(1);
  });

  it("does not retry when the row no longer waits for this plugin", async () => {
    recallReply();
    const harness = await load({
      update: rejectOnce(),
      list: async () => [fresh(11, { waitingOn: { kind: "thread-busy" } as never })],
    });

    await harness.emitThreadEvent("message.queued", { entry: queuedUs("q1") });

    expect(updates(harness)).toHaveLength(1);
  });

  it("does not retry when the row waits for another plugin", async () => {
    recallReply();
    const other = { kind: "plugin", pluginId: "some-other-plugin", reason: "x" } as never;
    const harness = await load({ update: rejectOnce(), list: async () => [fresh(11, { waitingOn: other })] });

    await harness.emitThreadEvent("message.queued", { entry: queuedUs("q1") });

    expect(updates(harness)).toHaveLength(1);
  });

  it("does not add a second block to a row that already carries one", async () => {
    recallReply();
    const withBlock = [textBlock(USER_TEXT), textBlock("<hindsight-memory bank=\"x\">…</hindsight-memory>", "agent-only")];
    const harness = await load({ update: rejectOnce(), list: async () => [fresh(11, { content: withBlock })] });

    await harness.emitThreadEvent("message.queued", { entry: queuedUs("q1") });

    expect(updates(harness)).toHaveLength(1);
  });

  it("fails open when asking for the row fails too", async () => {
    recallReply();
    const harness = await load({
      update: rejectOnce(),
      list: async () => {
        throw new Error("list down");
      },
    });

    const { errors } = await harness.emitThreadEvent("message.queued", { entry: queuedUs("q1") });

    expect(errors).toEqual([]);
    expect(updates(harness)).toHaveLength(1);
    expect(harness.recheckCount).toBe(1);
    expect(logs(harness).some((m) => m.startsWith("auto-recall: failed"))).toBe(true);
  });

  it("does not count the notes as given when the retry fails too", async () => {
    recallReply();
    let version = 10;
    const harness = await load({
      update: async () => {
        throw STALE();
      },
      list: async () => [fresh(++version)],
    });
    await harness.emitThreadEvent("message.queued", { entry: queuedUs("q1") });

    // The note never reached the agent, so a later row of the same thread still gets it.
    harness.sdk.stub("threads.queuedMessages.update", async () => ({}));
    await harness.emitThreadEvent("message.queued", { entry: queuedUs("q2") });
    expect(updates(harness).filter(([a]) => a.queuedMessageId === "q2")).toHaveLength(1);
  });

  it("counts the notes as given once the retry succeeds", async () => {
    recallReply();
    const harness = await load({ update: rejectOnce(), list: async () => [fresh(11)] });
    await harness.emitThreadEvent("message.queued", { entry: queuedUs("q1") });

    await harness.emitThreadEvent("message.queued", { entry: queuedUs("q2") });

    expect(updates(harness).filter(([a]) => a.queuedMessageId === "q2")).toHaveLength(0);
    expect(logs(harness).some((m) => m.startsWith("auto-recall: no new memory"))).toBe(true);
  });

  it("keeps the log free of message and memory text on the retry path", async () => {
    recallReply();
    const harness = await load({ update: rejectOnce(), list: async () => [fresh(11)] });

    await harness.emitThreadEvent("message.queued", { entry: queuedUs("q1") });

    const all = logs(harness).join("\n");
    expect(all).not.toContain(USER_TEXT);
    expect(all).not.toContain(NOTE.text);
  });
});
