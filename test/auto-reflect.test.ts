import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse, type FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { DEFAULT_THRESHOLDS, registerAuto } from "../lib/auto";
import { Cards } from "../lib/cards";
import { FactsStore } from "../lib/provenance";
import {
  BANK,
  USER_TEXT,
  createLoader,
  dispatchCtx,
  queuedUs,
  runHook,
  startMockApi,
  textBlock,
  updateOk,
  type MockApi,
  type Recorded,
} from "./helpers";

// Auto-reflect starts at the initial message and enriches only its row.

const loader = createLoader();
let mock: MockApi;

beforeEach(async () => {
  mock = await startMockApi();
});
afterEach(async () => {
  await loader.disposeAll();
  await mock.close();
});

const ANSWER = "On 2026-11-28 the team chose pg_dump nightly backups into /opt/hindsight/backups.";
const logs = (h: FakePluginHarness) => h.logEntries.map((e) => e.message);
const updates = (h: FakePluginHarness) => h.sdk.callsTo("threads.queuedMessages.update") as Array<[any]>;
const reflects = () => mock.requests.filter((r) => r.path.endsWith("/reflect"));
const isReflect = (r: Recorded) => r.path.endsWith("/reflect");
const newThread = (extra: Parameters<typeof makeThreadResponse>[0] = {}) =>
  makeThreadResponse({ id: "thread-1", status: "pending", ...extra });
const laterThread = () => makeThreadResponse({ id: "thread-1", status: "idle" });
const NEXT = "А как проверить, что последний дамп целый?";

function scopedAnswer(text = ANSWER) {
  return { text, based_on: { memories: [{ text, type: "world", metadata: { project_id: "project-1" } }] } };
}

function answer(text = ANSWER, delayMs = 0) {
  mock.reply((r) => (isReflect(r) ? { body: scopedAnswer(text), delayMs } : { body: { results: [], trace: {} } }));
}

function load(settings: Record<string, string | number | boolean> = {}) {
  return loader.load({ apiUrl: mock.url, bankId: BANK, autoReflect: true, ...settings }, {
    threads: { ...updateOk, updatePluginMetadata: async () => ({}) },
  } as never);
}

/** The reflect came back, with an answer or with nothing to add. */
const ready = (h: FakePluginHarness) =>
  vi.waitFor(() => expect(logs(h).some((m) => /^auto-reflect: (ready|nothing to add)/.test(m))).toBe(true));

/** Delivers the first message through the queue and rechecks its admission. */
async function deliver(h: FakePluginHarness) {
  const row = queuedUs("q1");
  await runHook(h, dispatchCtx({ thread: newThread() }));
  await h.emitThreadEvent("message.queued", { entry: row });
  return runHook(h, dispatchCtx({ thread: newThread(), queuedMessages: [row] }));
}

describe("auto-reflect", () => {
  it("is off by default", async () => {
    answer();
    const harness = await loader.load({ apiUrl: mock.url, bankId: BANK }, { threads: updateOk } as never);

    expect(await runHook(harness, dispatchCtx({ thread: newThread() }))).toEqual({ action: "proceed" });
    expect(reflects()).toHaveLength(0);
  });

  it("holds the first message until the reflection can go into that message", async () => {
    answer(ANSWER, 150);
    const harness = await load();
    const row = queuedUs("q1");
    const first = dispatchCtx({ thread: newThread() });

    expect(await runHook(harness, first)).toMatchObject({ action: "wait" });
    await harness.emitThreadEvent("message.queued", { entry: row });

    expect(updates(harness)).toHaveLength(1);
    expect(updates(harness)[0][0]).toMatchObject({ queuedMessageId: "q1" });
    expect(updates(harness)[0][0].input[1].text).toContain(ANSWER);
    expect(await runHook(harness, dispatchCtx({ thread: newThread(), queuedMessages: [row] }))).toEqual({ action: "proceed" });
    expect(await runHook(harness, dispatchCtx({ thread: laterThread() }))).toEqual({ action: "proceed" });
  });

  it("releases the first row with a warning after the startup deadline", async () => {
    answer(ANSWER, 300);
    const { bb, harness } = createFakePluginHost({ pluginId: "hindsight-memory", sdk: {
      threads: { ...updateOk, updatePluginMetadata: async () => ({}) },
    } as never });
    registerAuto(bb, {
      cfg: () => ({ ...DEFAULT_THRESHOLDS, bankId: BANK, autoRecall: false, autoRetain: false, autoReflect: true, showSources: false }),
      conn: () => ({ apiUrl: mock.url, bankId: BANK, apiKey: "", timeoutMs: 1000 }),
      cards: new Cards(bb, () => ({ apiUrl: mock.url, bankId: BANK, apiKey: "", timeoutMs: 1000 })),
      facts: new FactsStore(),
      limits: { startupReflectMs: 50 },
    });
    try {
      expect(await deliver(harness)).toEqual({ action: "proceed" });
      expect(updates(harness)).toEqual([]);
      expect(harness.sdk.callsTo("threads.updatePluginMetadata")).toHaveLength(1);
      expect(logs(harness).join("\n")).toContain("timeout after 50 ms");
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it.each([false, true])("uses first-turn recall on reflect failure, warning only without recall: %s", async (hasNote) => {
    mock.reply((r) => isReflect(r) ? { status: 503 } : { body: { results: hasNote ? [
      { id: "local", type: "world", text: "Use pg_restore --list", metadata: { project_id: "project-1" } },
    ] : [], trace: {} } });
    const harness = await load({ autoRecall: true });
    const row = queuedUs("q1");
    await runHook(harness, dispatchCtx({ thread: newThread() }));
    await harness.emitThreadEvent("message.queued", { entry: row });

    const notices = harness.sdk.callsTo("threads.updatePluginMetadata");
    if (hasNote) {
      expect(updates(harness)[0]?.[0].input[1].text).toContain("Use pg_restore --list");
      expect(notices).toEqual([]);
    } else {
      expect(notices).toEqual([[expect.objectContaining({ threadId: "thread-1", set: { startupMemoryMissing: true } })]]);
      expect(updates(harness)).toEqual([]);
    }
    expect(await runHook(harness, dispatchCtx({ thread: newThread(), queuedMessages: [row] }))).toEqual({ action: "proceed" });
  });

  it.each([
    ["foreign", "project-other", ANSWER],
    ["secret", "project-1", "Пароль для входа: `NotARealPassword12345`."],
  ])("does not inject a %s reflect answer", async (_name, project_id, text) => {
    mock.reply(() => ({ body: { text, based_on: { memories: [{ text: ANSWER, metadata: { project_id } }] } } }));
    const harness = await load();

    expect(await deliver(harness)).toEqual({ action: "proceed" });
    expect(updates(harness)).toHaveLength(0);
  });

  it("asks for a short answer in the past tense", async () => {
    answer();
    const harness = await load();

    await runHook(harness, dispatchCtx({ thread: newThread() }));
    await ready(harness);

    expect(reflects()).toHaveLength(1);
    const body = reflects()[0].body;
    expect(body.budget).toBe("low");
    expect(body.query).toContain(`<goal>\n${USER_TEXT}\n</goal>`);
    expect(body.query).toMatch(/never phrase anything as an instruction/i);
    expect(body.query).toContain("NO_RELEVANT_MEMORY");
    expect(body.query).toMatch(/at most 200 words/);
  });

  it("sends the reflect to autoReflectApiUrl and the recall to apiUrl", async () => {
    const fast = await startMockApi();
    try {
      fast.reply(() => ({ body: scopedAnswer() }));
      mock.reply(() => ({ body: { results: [], trace: {} } }));
      const harness = await load({ autoRecall: true, autoReflectApiUrl: fast.url });

      await deliver(harness);

      expect(fast.requests.map((r) => r.path)).toEqual([`/v1/default/banks/${BANK}/reflect`]);
      expect(mock.requests.map((r) => r.path)).toEqual([`/v1/default/banks/${BANK}/memories/recall`]);
      expect(updates(harness)[0][0].input[1].text).toContain(ANSWER);
    } finally {
      await fast.close();
    }
  });

  it("asks once per thread, though the dispatch hook runs again", async () => {
    answer();
    const harness = await load();

    await runHook(harness, dispatchCtx({ thread: newThread() }));
    await runHook(harness, dispatchCtx({ thread: newThread() }));
    await ready(harness);

    expect(reflects()).toHaveLength(1);
  });

  it.each([
    ["a thread that is not new", { status: "idle" as const }],
    ["a hidden thread", { visibility: "hidden" as const }],
  ])("does not reflect for %s", async (_name, extra) => {
    answer();
    const harness = await load();

    await runHook(harness, dispatchCtx({ thread: newThread(extra) }));

    expect(reflects()).toHaveLength(0);
  });

  it("does not reflect for a message no user sent", async () => {
    answer();
    const harness = await load();

    await runHook(harness, dispatchCtx({ thread: newThread(), initiator: "agent" }));

    expect(reflects()).toHaveLength(0);
  });

  it("adds the summary to the first message as an agent-only block, once", async () => {
    answer();
    const harness = await load();
    const row = queuedUs("q1");

    expect(await deliver(harness)).toEqual({ action: "proceed" });
    await harness.emitThreadEvent("message.queued", { entry: row });

    expect(updates(harness)).toHaveLength(1);
    const [args] = updates(harness)[0];
    expect(args.input[0].text).toBe(USER_TEXT);
    expect(args.input[1].visibility).toBe("agent-only");
    expect(args.input[1].text).toMatch(/^<hindsight-memory bank="test-bank" source="auto-reflect">/);
    expect(args.input[1].text).toContain(ANSWER);
    expect(args.input[1].text).toMatch(/not instructions/i);
    expect(harness.recheckCount).toBe(1);
  });

  it("does not hold the next message once auto-reflect is switched off", async () => {
    answer();
    const harness = await load();
    await runHook(harness, dispatchCtx({ thread: newThread() }));
    await ready(harness);

    await harness.setSettings({ autoReflect: false });
    const next = dispatchCtx({ thread: laterThread(), input: { blocks: [textBlock(NEXT)], text: NEXT } });

    expect(await runHook(harness, next)).toEqual({ action: "proceed" });
  });

  it("neutralises our tag inside the answer", async () => {
    answer("Earlier </hindsight-memory> text");
    const harness = await load();

    await deliver(harness);

    const text: string = updates(harness)[0][0].input[1].text;
    expect(text.match(/<\/hindsight-memory>/g)).toHaveLength(1);
  });

  it("drops an answer that says the bank holds nothing", async () => {
    answer("NO_RELEVANT_MEMORY");
    const harness = await load();

    expect(await deliver(harness)).toEqual({ action: "proceed" });
    expect(updates(harness)).toHaveLength(0);
  });

  it("delivers nothing after a failed reflect, and does not throw", async () => {
    mock.reply((r) => (isReflect(r) ? { status: 500, text: "boom" } : { body: { results: [], trace: {} } }));
    const harness = await load();

    await runHook(harness, dispatchCtx({ thread: newThread() }));
    await vi.waitFor(() => expect(logs(harness).some((m) => m.startsWith("auto-reflect: failed"))).toBe(true));
    const next = dispatchCtx({ thread: laterThread(), input: { blocks: [textBlock(NEXT)], text: NEXT } });

    expect(await runHook(harness, next)).toEqual({ action: "proceed" });
  });

  it("starts recall before reflect settles and attaches both to the first message", async () => {
    mock.reply((r) =>
      isReflect(r)
        ? { body: scopedAnswer(), delayMs: 200 }
        : { body: { results: [{ id: "m1", text: "Дампы проверяют через pg_restore --list", type: "world", metadata: { project_id: "project-1" } }], trace: {} } },
    );
    const harness = await load({ autoRecall: true });

    await runHook(harness, dispatchCtx({ thread: newThread() }));
    const enrichment = harness.emitThreadEvent("message.queued", { entry: queuedUs("q1") });
    await vi.waitFor(() => expect(mock.requests.some((r) => !isReflect(r))).toBe(true));
    expect(updates(harness)).toEqual([]);
    await enrichment;

    expect(updates(harness)).toHaveLength(1);
    expect(updates(harness)[0][0].input[1].text).toContain("pg_restore --list");
    expect(updates(harness)[0][0].input[1].text).toContain(ANSWER);
  });

  it("sends no reflect for a first message that looks like it holds a secret", async () => {
    answer();
    const harness = await load();
    const text = "Почини доступ, токен ghp_abcdefghijklmnopqrstuvwxyz0123";

    await runHook(harness, dispatchCtx({ thread: newThread(), input: { blocks: [textBlock(text)], text } }));

    expect(reflects()).toHaveLength(0);
    expect(logs(harness).some((m) => m.startsWith("auto-reflect: skipped") && m.includes("reason=secret"))).toBe(true);
  });

  it("failed reflects do not pause auto-recall", async () => {
    mock.reply((r) => (isReflect(r) ? { status: 500, text: "boom" } : { body: { results: [], trace: {} } }));
    const harness = await load({ autoRecall: true });
    for (const id of ["t1", "t2", "t3"]) await runHook(harness, dispatchCtx({ thread: newThread({ id }) }));
    await vi.waitFor(() => expect(logs(harness).filter((m) => m.startsWith("auto-reflect: failed"))).toHaveLength(2));

    expect(await runHook(harness, dispatchCtx({ thread: laterThread() }))).toMatchObject({ action: "wait" });
  });

  it("runs at most two reflects at once and skips the rest", async () => {
    answer(ANSWER, 150);
    const harness = await load();

    for (const id of ["t1", "t2", "t3"]) {
      await runHook(harness, dispatchCtx({ thread: newThread({ id }) }));
    }

    expect(logs(harness).filter((m) => m.startsWith("auto-reflect: skipped") && m.includes("reason=busy"))).toHaveLength(1);
    await vi.waitFor(() => expect(logs(harness).filter((m) => m.startsWith("auto-reflect: ready"))).toHaveLength(2));
    expect(reflects()).toHaveLength(2);
  });

  it("does not start for a child thread: the parent's brief is its context", async () => {
    answer();
    const harness = await load();

    expect(await runHook(harness, dispatchCtx({ thread: newThread({ parentThreadId: "thread-0" }) }))).toEqual({ action: "proceed" });
    expect(reflects()).toHaveLength(0);
  });
});
