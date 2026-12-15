import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import {
  BANK,
  USER_TEXT,
  createLoader,
  dispatchCtx,
  finishTurn,
  idleThread,
  queuedUs,
  runHook,
  startMockApi,
  updateOk,
  type MockApi,
} from "./helpers";

const loader = createLoader();
let mock: MockApi;

beforeEach(async () => {
  mock = await startMockApi();
});
afterEach(async () => {
  await loader.disposeAll();
  await mock.close();
});

const API_KEY = "test-key-never-log-me";
const MEMORY_TEXT = "Дампы Hindsight лежат в /opt/hindsight/backups";
const ANSWER_TEXT = "Создал расписание pg_dump на 03:00.";

const memoryReply = () =>
  mock.reply(() => ({ body: { results: [{ id: "m1", text: MEMORY_TEXT, type: "world", metadata: { project_id: "project-1" } }], trace: {} } }));
const retainOk = () => mock.reply(() => ({ body: { success: true, bank_id: BANK, items_count: 1, async: true } }));

function load(settings: Record<string, string | number | boolean> = {}, threads = updateOk) {
  return loader.load({ apiUrl: mock.url, bankId: BANK, ...settings }, { threads } as never);
}

const lines = (h: FakePluginHarness, level?: string) =>
  h.logEntries.filter((e) => !level || e.level === level).map((e) => e.message);
const find = (h: FakePluginHarness, needle: string, level?: string) =>
  h.logEntries.find((e) => e.message.includes(needle) && (!level || e.level === level));

describe("startup and settings", () => {
  it("logs the effective setup once, with the API origin only and no key", async () => {
    const harness = await load({ apiKey: API_KEY, autoRecall: true });

    const entry = find(harness, "loaded", "info");
    expect(entry?.message).toContain(`bank=${BANK}`);
    expect(entry?.message).toContain(`api=${mock.url}`);
    expect(entry?.message).toContain("autoRecall=true");
    expect(entry?.message).toContain("autoRetain=false");
    expect(lines(harness).join("\n")).not.toContain(API_KEY);
  });

  it("logs a settings change, naming the key but never a secret value", async () => {
    const harness = await load();

    await harness.setSettings({ autoRecall: true, autoRetain: true, bankId: "other-bank", apiKey: API_KEY });

    const entry = find(harness, "settings changed", "info");
    expect(entry?.message).toContain("autoRecall=true");
    expect(entry?.message).toContain("autoRetain=true");
    expect(entry?.message).toContain("bankId=other-bank");
    expect(entry?.message).toContain("apiKey=set");
    expect(lines(harness).join("\n")).not.toContain(API_KEY);
  });
});

describe("auto-recall logs", () => {
  it("logs holding a message", async () => {
    const harness = await load({ autoRecall: true });

    await runHook(harness, dispatchCtx({ thread: idleThread() }));

    expect(find(harness, "auto-recall: hold", "info")?.message).toContain("thread=thread-1");
  });

  it("logs the result of a successful recall with counts and timing", async () => {
    memoryReply();
    const harness = await load({ autoRecall: true });

    await harness.emitThreadEvent("message.queued", { entry: queuedUs() });

    const msg = find(harness, "auto-recall: memory added", "info")?.message ?? "";
    expect(msg).toContain("thread=thread-1");
    expect(msg).toContain("row=q1");
    expect(msg).toContain("results=1");
    expect(msg).toMatch(/recall_ms=\d+/);
    expect(msg).toMatch(/block_chars=\d+/);
  });

  it("logs an empty recall as info", async () => {
    mock.reply(() => ({ body: { results: [], trace: {} } }));
    const harness = await load({ autoRecall: true });

    await harness.emitThreadEvent("message.queued", { entry: queuedUs() });

    expect(find(harness, "auto-recall: no memory found", "info")?.message).toContain("row=q1");
  });

  it("logs a Hindsight failure as a warning with the thread and the status", async () => {
    mock.reply(() => ({ status: 500, text: "boom" }));
    const harness = await load({ autoRecall: true });

    await harness.emitThreadEvent("message.queued", { entry: queuedUs() });

    const msg = find(harness, "auto-recall: failed", "warn")?.message ?? "";
    expect(msg).toContain("thread=thread-1");
    expect(msg).toContain("500");
  });

  it("logs a rejected row update as a warning", async () => {
    memoryReply();
    const harness = await load(
      { autoRecall: true },
      {
        queuedMessages: {
          update: async () => {
            throw new Error("stale");
          },
        },
      } as never,
    );

    await harness.emitThreadEvent("message.queued", { entry: queuedUs() });

    expect(find(harness, "auto-recall: failed", "warn")?.message).toContain("stale");
  });

  it("logs the release of waiting rows when switched off", async () => {
    const harness = await load({ autoRecall: true });

    await harness.setSettings({ autoRecall: false });

    expect(find(harness, "auto-recall: released waiting rows", "info")).toBeDefined();
  });
});

describe("auto-retain logs", () => {
  async function turn(harness: FakePluginHarness, answer: string | null, visibility?: "hidden") {
    await runHook(harness, dispatchCtx({ thread: idleThread({ visibility }) }));
    await finishTurn(harness, answer, idleThread({ visibility }));
  }

  it("logs a saved turn with sizes, harness and timing", async () => {
    retainOk();
    const harness = await load({ autoRetain: true });

    await turn(harness, ANSWER_TEXT);

    const msg = find(harness, "auto-retain: saved", "info")?.message ?? "";
    expect(msg).toContain("thread=thread-1");
    expect(msg).toContain("harness=pi-bolt");
    expect(msg).toMatch(/chars=\d+/);
    expect(msg).toMatch(/ms=\d+/);
  });

  it("logs the reason for each skip", async () => {
    retainOk();
    const harness = await load({ autoRetain: true });

    await turn(harness, ANSWER_TEXT, "hidden");
    await turn(harness, null);

    expect(find(harness, "auto-retain: skipped", "info")?.message).toContain("reason=hidden");
    expect(lines(harness).filter((m) => m.includes("reason=no-answer"))).toHaveLength(1);
  });

  it("logs a secret-looking turn as a warning without the secret", async () => {
    retainOk();
    const secret = `sk-${"a".repeat(32)}`;
    const harness = await load({ autoRetain: true });

    await turn(harness, `ключ ${secret}`);

    expect(find(harness, "auto-retain: skipped", "warn")?.message).toContain("api-key");
    expect(lines(harness).join("\n")).not.toContain(secret);
  });

  it("logs a Hindsight failure as a warning", async () => {
    mock.reply(() => ({ status: 503, text: "down" }));
    const harness = await load({ autoRetain: true });

    await turn(harness, ANSWER_TEXT);

    const msg = find(harness, "auto-retain: failed", "warn")?.message ?? "";
    expect(msg).toContain("thread=thread-1");
    expect(msg).toContain("503");
  });

  it("stays quiet at info and above for an idle thread with no pending turn", async () => {
    retainOk();
    const harness = await load({ autoRetain: true });

    await finishTurn(harness, ANSWER_TEXT);

    expect(harness.logEntries.filter((e) => e.level !== "debug" && e.message.startsWith("auto-retain"))).toEqual([]);
  });
});

describe("tool logs", () => {
  it("logs a recall with result count and timing, not the query or the memories", async () => {
    memoryReply();
    const harness = await load();

    await harness.behavior.callAgentTool("hindsight_recall", { query: USER_TEXT }, { threadId: "t9" });

    const msg = find(harness, "tool hindsight_recall: ok", "info")?.message ?? "";
    expect(msg).toContain("thread=t9");
    expect(msg).toContain("results=1");
    expect(msg).toMatch(/ms=\d+/);
  });

  it("logs a failed tool call as a warning", async () => {
    mock.reply(() => ({ status: 500, text: "boom" }));
    const harness = await load();

    await harness.behavior.callAgentTool("hindsight_recall", { query: USER_TEXT }, { threadId: "t9" });

    expect(find(harness, "tool hindsight_recall: failed", "warn")?.message).toContain("500");
  });

  it("logs a saved note and a refusal, never the text", async () => {
    retainOk();
    const secret = `ghp_${"b".repeat(36)}`;
    const harness = await load({ allowRetain: true });

    await harness.behavior.callAgentTool("hindsight_retain", { content: "обычная заметка" }, { threadId: "t9" });
    await harness.behavior.callAgentTool("hindsight_retain", { content: `токен ${secret}` }, { threadId: "t9" });

    expect(find(harness, "tool hindsight_retain: ok", "info")?.message).toContain("items_count=1");
    expect(find(harness, "tool hindsight_retain: refused", "warn")?.message).toContain("github-token");
    expect(lines(harness).join("\n")).not.toContain(secret);
    expect(lines(harness).join("\n")).not.toContain("обычная заметка");
  });
});

describe("privacy of the log", () => {
  it("never contains user text, memory text, the answer or the API key over a full flow", async () => {
    mock.reply((r) =>
      r.path.endsWith("/memories/recall")
        ? { body: { results: [{ id: "m1", text: MEMORY_TEXT, type: "world", metadata: { project_id: "project-1" } }], trace: {} } }
        : { body: { success: true, bank_id: BANK, items_count: 1, async: true } },
    );
    const harness = await load({ apiKey: API_KEY, autoRecall: true, autoRetain: true, allowRetain: true });

    // Real flow: the hook holds the message, the row is enriched, the hook lets
    // the row through, core dispatches it, the turn ends.
    await runHook(harness, dispatchCtx({ thread: idleThread() }));
    await harness.emitThreadEvent("message.queued", { entry: queuedUs() });
    const row = queuedUs("q1", { waitingOn: null, initiator: "user" });
    await runHook(harness, dispatchCtx({ thread: idleThread(), queuedMessages: [row] }));
    await harness.emitThreadEvent("message.dispatched", { entry: row });
    await finishTurn(harness, ANSWER_TEXT);
    await harness.behavior.callAgentTool("hindsight_recall", { query: USER_TEXT }, { threadId: "t9" });
    await harness.behavior.callAgentTool("hindsight_retain", { content: ANSWER_TEXT }, { threadId: "t9" });

    expect(find(harness, "auto-recall: memory added")).toBeDefined();
    expect(find(harness, "auto-retain: saved")).toBeDefined();
    expect(find(harness, "tool hindsight_retain: ok")).toBeDefined();
    const all = lines(harness).join("\n");
    for (const forbidden of [USER_TEXT, MEMORY_TEXT, ANSWER_TEXT, API_KEY]) {
      expect(all).not.toContain(forbidden);
    }
    expect(all.length).toBeGreaterThan(0);
  });
});
