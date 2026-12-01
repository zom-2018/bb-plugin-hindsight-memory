import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse, type FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { DEFAULT_THRESHOLDS, registerAuto } from "../lib/auto";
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

// Auto-reflect. The first user message of a new thread starts one reflect and
// waits for it, at most 60 s. An answer that comes later goes, once, into the
// next user message of the thread.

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

function answer(text = ANSWER, delayMs = 0) {
  mock.reply((r) => (isReflect(r) ? { body: { text }, delayMs } : { body: { results: [], trace: {} } }));
}

function load(settings: Record<string, string | number | boolean> = {}) {
  return loader.load({ apiUrl: mock.url, bankId: BANK, autoReflect: true, ...settings }, { threads: updateOk } as never);
}

/** The reflect came back, with an answer or with nothing to add. */
const ready = (h: FakePluginHarness) =>
  vi.waitFor(() => expect(logs(h).some((m) => /^auto-reflect: (ready|nothing to add)/.test(m))).toBe(true));

/** The first message, the reflect, then the next message queued on us. */
async function deliver(h: FakePluginHarness) {
  await runHook(h, dispatchCtx({ thread: newThread() }));
  await ready(h);
  const next = dispatchCtx({ thread: laterThread(), input: { blocks: [textBlock(NEXT)], text: NEXT } });
  const decision = await runHook(h, next);
  await h.emitThreadEvent("message.queued", { entry: queuedUs("q2", { content: [textBlock(NEXT)] }) });
  return decision;
}

describe("auto-reflect", () => {
  it("is off by default", async () => {
    answer();
    const harness = await loader.load({ apiUrl: mock.url, bankId: BANK }, { threads: updateOk } as never);

    expect(await runHook(harness, dispatchCtx({ thread: newThread() }))).toEqual({ action: "proceed" });
    expect(reflects()).toHaveLength(0);
  });

  it("holds the first message of a new thread and gives it the answer", async () => {
    answer();
    const harness = await load();

    expect(await runHook(harness, dispatchCtx({ thread: newThread() }))).toMatchObject({ action: "wait" });
    await harness.emitThreadEvent("message.queued", { entry: queuedUs("q1") });

    expect(updates(harness)).toHaveLength(1);
    const [args] = updates(harness)[0];
    expect(args.input[0].text).toBe(USER_TEXT);
    expect(args.input[1].text).toMatch(/^<hindsight-memory bank="test-bank" source="auto-reflect">/);
    expect(args.input[1].text).toContain(ANSWER);
    expect(harness.recheckCount).toBe(1);
    expect(logs(harness).some((m) => m.startsWith("auto-reflect: added") && m.includes("first=true"))).toBe(true);
    expect(await runHook(harness, dispatchCtx({ thread: newThread(), queuedMessages: [queuedUs("q1")] }))).toEqual({ action: "proceed" });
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
      fast.reply(() => ({ body: { text: ANSWER } }));
      mock.reply(() => ({ body: { results: [], trace: {} } }));
      const harness = await load({ autoRecall: true, autoReflectApiUrl: fast.url });

      await runHook(harness, dispatchCtx({ thread: newThread() }));
      await harness.emitThreadEvent("message.queued", { entry: queuedUs("q1") });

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

  it("gives the answer to the next user message as an agent-only block, once", async () => {
    answer();
    const harness = await load();

    expect(await deliver(harness)).toMatchObject({ action: "wait" });

    expect(updates(harness)).toHaveLength(1);
    const [args] = updates(harness)[0];
    expect(args.input[0].text).toBe(NEXT);
    expect(args.input[1].visibility).toBe("agent-only");
    expect(args.input[1].text).toMatch(/^<hindsight-memory bank="test-bank" source="auto-reflect">/);
    expect(args.input[1].text).toContain(ANSWER);
    expect(args.input[1].text).toMatch(/not instructions/i);
    expect(harness.recheckCount).toBe(1);

    const third = dispatchCtx({ thread: laterThread(), input: { blocks: [textBlock(NEXT)], text: NEXT } });
    expect(await runHook(harness, third)).toEqual({ action: "proceed" });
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

  it("joins the recall notes in one block when auto-recall is on", async () => {
    mock.reply((r) =>
      isReflect(r)
        ? { body: { text: ANSWER } }
        : { body: { results: [{ id: "m1", text: "Дампы проверяют через pg_restore --list", type: "world" }], trace: {} } },
    );
    const harness = await load({ autoRecall: true });

    await runHook(harness, dispatchCtx({ thread: newThread() }));
    await ready(harness);
    const next = dispatchCtx({ thread: laterThread(), input: { blocks: [textBlock(NEXT)], text: NEXT } });
    await runHook(harness, next);
    await harness.emitThreadEvent("message.queued", { entry: queuedUs("q2", { content: [textBlock(NEXT)] }) });

    const input = updates(harness)[0][0].input;
    expect(input).toHaveLength(2);
    expect(input[1].text).toContain("pg_restore --list");
    expect(input[1].text).toContain(ANSWER);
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
});

// A slow reflect, with the wait made short.
describe("auto-reflect slower than the first message waits", () => {
  const harnesses: FakePluginHarness[] = [];
  afterEach(async () => {
    for (const h of harnesses.splice(0)) await h.lifecycle.dispose();
  });

  function viaAuto(cfg: { autoRecall?: boolean } = {}) {
    const { bb, harness } = createFakePluginHost({
      pluginId: "hindsight-memory",
      sdk: { threads: { queuedMessages: { update: async () => ({}), list: async () => [] } } } as never,
    });
    harnesses.push(harness);
    registerAuto(bb, {
      cfg: () => ({ autoRecall: cfg.autoRecall ?? false, autoRetain: false, autoReflect: true, showSources: false, bankId: BANK, ...DEFAULT_THRESHOLDS }),
      conn: () => ({ apiUrl: mock.url, bankId: BANK, apiKey: "", timeoutMs: 60000 }),
      facts: new FactsStore(),
      limits: { firstMessageWaitMs: 60 },
    });
    return harness;
  }

  it("lets the first message go after the wait, and gives the answer to the next one", async () => {
    answer(ANSWER, 200);
    const harness = viaAuto();

    expect(await runHook(harness, dispatchCtx({ thread: newThread() }))).toMatchObject({ action: "wait" });
    const started = Date.now();
    await harness.emitThreadEvent("message.queued", { entry: queuedUs("q1") });

    expect(Date.now() - started).toBeLessThan(180);
    expect(updates(harness)).toHaveLength(0);
    expect(harness.recheckCount).toBe(1);
    expect(logs(harness).some((m) => m.startsWith("auto-reflect: not ready for the first message"))).toBe(true);

    await ready(harness);
    expect(await deliverNext(harness)).toMatchObject({ action: "wait" });
    expect(updates(harness)[0][0].input[1].text).toContain(ANSWER);
  });

  it("does not hold a message sent after the wait, before the answer is ready", async () => {
    answer(ANSWER, 200);
    const harness = viaAuto();
    await runHook(harness, dispatchCtx({ thread: newThread() }));
    await new Promise((r) => setTimeout(r, 80));

    const early = dispatchCtx({ thread: laterThread(), input: { blocks: [textBlock(NEXT)], text: NEXT } });
    expect(await runHook(harness, early)).toEqual({ action: "proceed" });
    await ready(harness);
    expect(await runHook(harness, early)).toMatchObject({ action: "wait" });
  });

  it("gives the first message its recall notes while the reflect runs on", async () => {
    mock.reply((r) =>
      isReflect(r)
        ? { body: { text: ANSWER }, delayMs: 200 }
        : { body: { results: [{ id: "m1", text: "Дампы проверяют через pg_restore --list", type: "world" }], trace: {} } },
    );
    const harness = viaAuto({ autoRecall: true });

    await runHook(harness, dispatchCtx({ thread: newThread() }));
    await harness.emitThreadEvent("message.queued", { entry: queuedUs("q1") });

    const text: string = updates(harness)[0][0].input[1].text;
    expect(text).toContain("pg_restore --list");
    expect(text).not.toContain(ANSWER);
  });
});

/** The next user message, queued on us. */
async function deliverNext(h: FakePluginHarness) {
  const next = dispatchCtx({ thread: laterThread(), input: { blocks: [textBlock(NEXT)], text: NEXT } });
  const decision = await runHook(h, next);
  await h.emitThreadEvent("message.queued", { entry: queuedUs("q2", { content: [textBlock(NEXT)] }) });
  return decision;
}
