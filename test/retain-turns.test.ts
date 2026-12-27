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
  textBlock,
  untimed, updateOk,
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

const retainOk = () => mock.reply(() => ({ body: { success: true, bank_id: BANK, items_count: 1, async: true } }));
const load = (settings: Record<string, string | number | boolean> = {}) =>
  loader.load({ apiUrl: mock.url, bankId: BANK, autoRetain: true, ...settings }, { threads: updateOk } as never);

const withText = (text: string) => ({ input: { blocks: [textBlock(text)], text } });
const running = () => idleThread({ status: "active" });
const STEER = "Ещё проверь права на каталог";
const REPORT = "Отчёт: скачивание 180 Мбит/с, отдача 120 Мбит/с. " + "Причина всплесков задержки найдена в фоновых сканах. ".repeat(5).trimEnd();
const savedContent = () => untimed(mock.requests[0].body.items[0].content);

function startTurn(harness: FakePluginHarness, text = USER_TEXT, thread = idleThread()) {
  return runHook(harness, dispatchCtx({ thread, ...withText(text) }));
}
const row = (id: string, text: string, extra: Record<string, unknown> = {}) =>
  queuedUs(id, { content: [textBlock(text)], waitingOn: null, initiator: "user", ...extra } as never);

describe("auto-retain: a background report inside the turn", () => {
  const agent = (text: string) => ({ type: "agentMessage", id: text.slice(0, 5), text });
  const user = (text: string) => ({ type: "userMessage", id: text.slice(0, 5), content: [{ type: "text", text }] });
  const NOTE = "<background-task-notification>\n  <task-id>b1</task-id>";
  const REMARK = "Это запоздалое уведомление, выводы не меняются.";
  const loadWith = (items: object[]) => {
    const events = [{ type: "turn/started", data: {} }, ...items.map((item) => ({ type: "item/completed", data: { item } }))].map((e, seq) => ({ ...e, seq }));
    return loader.load({ apiUrl: mock.url, bankId: BANK, autoRetain: true }, { threads: { ...updateOk, events: { list: async () => [...events].reverse() } } } as never);
  };

  it("saves the answer the report came after, not only the remark on the report", async () => {
    retainOk();
    const harness = await loadWith([agent("Смотрю журнал"), agent(REPORT), user(NOTE), agent(REMARK)]);
    await startTurn(harness);
    await finishTurn(harness, REMARK);

    expect(savedContent()).toBe(`User: ${USER_TEXT}\n\nAssistant: ${REPORT}\n\n${REMARK}`);
  });

  it("puts the time on every message: the server reads old messages again together with a new turn", async () => {
    retainOk();
    const harness = await loadWith([agent("готово")]);
    await startTurn(harness);
    await finishTurn(harness, "готово");
    expect(mock.requests[0].body.items[0].content).toMatch(/^User \(\d{4}-\d\d-\d\d \d\d:\d\d UTC\): [^]*\n\nAssistant \(\d{4}-\d\d-\d\d \d\d:\d\d UTC\): готово$/);
  });

  it("takes only the last text when a message of the user came before it", async () => {
    retainOk();
    const harness = await loadWith([agent("Смотрю журнал"), user(STEER), agent("готово")]);
    await startTurn(harness);
    await finishTurn(harness, "готово");

    expect(savedContent()).toBe(`User: ${USER_TEXT}\n\nAssistant: готово`);
  });
});

describe("auto-retain: steer inside a running turn", () => {
  it("saves a direct steer after the opening message, before the answer", async () => {
    retainOk();
    const harness = await load();
    await startTurn(harness);
    await runHook(harness, dispatchCtx({ thread: running(), attempt: "join-turn", ...withText(STEER) }));

    await finishTurn(harness, "готово");

    expect(savedContent()).toBe(`User: ${USER_TEXT}\n\nUser (steer): ${STEER}\n\nAssistant: готово`);
  });

  it("does not save a steer when no turn of ours is running", async () => {
    retainOk();
    const harness = await load();
    await runHook(harness, dispatchCtx({ thread: running(), attempt: "join-turn", ...withText(STEER) }));

    await finishTurn(harness, "готово");

    expect(mock.requests).toHaveLength(0);
  });

  it("counts a repeated hook call for the same steer once", async () => {
    retainOk();
    const harness = await load();
    await startTurn(harness);
    for (let i = 0; i < 3; i++) {
      await runHook(harness, dispatchCtx({ thread: running(), attempt: "join-turn", ...withText(STEER) }));
    }

    await finishTurn(harness, "готово");

    expect(savedContent().match(/User \(steer\):/g)).toHaveLength(1);
  });

  it("keeps the opening message when a steer went through the queue first", async () => {
    retainOk();
    const harness = await load();
    await startTurn(harness);
    const queued = row("s1", STEER);
    await runHook(harness, dispatchCtx({ thread: running(), attempt: "join-turn", ...withText(STEER), queuedMessages: [queued] }));
    await harness.emitThreadEvent("message.dispatched", { entry: queued });

    await finishTurn(harness, "готово");

    expect(savedContent()).toBe(`User: ${USER_TEXT}\n\nUser (steer): ${STEER}\n\nAssistant: готово`);
  });

  it("ignores a queued steer that belongs to no turn of ours", async () => {
    retainOk();
    const harness = await load();
    const queued = row("s1", STEER);
    await runHook(harness, dispatchCtx({ thread: running(), attempt: "join-turn", ...withText(STEER), queuedMessages: [queued] }));
    await harness.emitThreadEvent("message.dispatched", { entry: queued });

    await finishTurn(harness, "готово");

    expect(mock.requests).toHaveLength(0);
  });

  it("does not save a steer written by an agent", async () => {
    retainOk();
    const harness = await load();
    await startTurn(harness);
    await runHook(
      harness,
      dispatchCtx({ thread: running(), attempt: "join-turn", initiator: "agent", ...withText("служебный пинг от агента") }),
    );
    const queued = row("s2", "служебный пинг из очереди", { initiator: "agent" });
    await runHook(harness, dispatchCtx({ thread: running(), attempt: "join-turn", queuedMessages: [queued] }));
    await harness.emitThreadEvent("message.dispatched", { entry: queued });

    await finishTurn(harness, "готово");

    expect(savedContent()).toBe(`User: ${USER_TEXT}\n\nAssistant: готово`);
  });

  it("keeps at most five steers and cuts each to 1500 characters", async () => {
    retainOk();
    const harness = await load();
    await startTurn(harness);
    for (let i = 0; i < 7; i++) {
      await runHook(harness, dispatchCtx({ thread: running(), attempt: "join-turn", ...withText(`шаг ${i} ${"я".repeat(3000)}`) }));
    }

    await finishTurn(harness, "готово");

    const content = savedContent();
    expect(content.match(/User \(steer\):/g)).toHaveLength(5);
    expect(content).not.toContain("шаг 5");
    const steer = content.split("\n\n").find((p) => p.startsWith("User (steer): шаг 0"))!;
    expect(steer.length).toBe("User (steer): ".length + 1500);
  });

  it("starts the next turn clean: steers of the earlier turn do not carry over", async () => {
    retainOk();
    const harness = await load();
    await startTurn(harness, "первый вопрос про бэкап");
    await runHook(harness, dispatchCtx({ thread: running(), attempt: "join-turn", ...withText(STEER) }));
    await startTurn(harness, "второй вопрос про рестор");

    await finishTurn(harness, "ответ");

    expect(savedContent()).toBe("User: второй вопрос про рестор\n\nAssistant: ответ");
  });

  it("checks the steer text for secrets too", async () => {
    retainOk();
    const harness = await load();
    await startTurn(harness);
    await runHook(harness, dispatchCtx({ thread: running(), attempt: "join-turn", ...withText(`ключ sk-${"a".repeat(32)}`) }));

    await finishTurn(harness, "готово");

    expect(mock.requests).toHaveLength(0);
  });
});

describe("auto-retain: messages from the queue", () => {
  it("saves every row of a grouped dispatch, in queue order, as the opening of one turn", async () => {
    retainOk();
    const harness = await load();
    const rows = [row("r1", "первое сообщение группы"), row("r2", "второе сообщение группы"), row("r3", "третье сообщение группы")];
    await runHook(
      harness,
      dispatchCtx({ thread: idleThread(), ...withText("первое\n\nвторое\n\nтретье"), queuedMessages: rows }),
    );
    for (const entry of rows) await harness.emitThreadEvent("message.dispatched", { entry });

    await finishTurn(harness, "ответ на группу");

    expect(mock.requests).toHaveLength(1);
    expect(savedContent()).toBe(
      "User: первое сообщение группы\n\nвторое сообщение группы\n\nтретье сообщение группы\n\nAssistant: ответ на группу",
    );
  });

  it("gives each queued message its own turn and its own saved pair", async () => {
    retainOk();
    const harness = await load();
    for (const [id, text, answer] of [
      ["r1", "вопрос номер один", "ответ один"],
      ["r2", "вопрос номер два", "ответ два"],
    ]) {
      const queued = row(id, text);
      await runHook(harness, dispatchCtx({ thread: idleThread(), ...withText(text), queuedMessages: [queued] }));
      await harness.emitThreadEvent("message.dispatched", { entry: queued });
      await finishTurn(harness, answer);
    }

    expect(mock.requests.map((r) => untimed(r.body.items[0].content))).toEqual([
      "User: вопрос номер один\n\nAssistant: ответ один",
      "User: вопрос номер два\n\nAssistant: ответ два",
    ]);
  });

  it("does not leave the text of a message that was only held by auto-recall", async () => {
    retainOk();
    const harness = await load({ autoRecall: true });
    const held = await runHook(harness, dispatchCtx({ thread: idleThread() }));
    expect(held).toMatchObject({ action: "wait" });

    await finishTurn(harness, "ответ неизвестно на что");

    expect(mock.requests).toHaveLength(0);
  });

  it("saves the message that auto-recall held once it is dispatched, without the memory block", async () => {
    mock.reply((r) =>
      r.path.endsWith("/memories/recall")
        ? { body: { results: [{ id: "m1", text: "заметка из памяти", type: "world", metadata: { project_id: "project-1" } }], trace: {} } }
        : { body: { success: true, bank_id: BANK, items_count: 1, async: true } },
    );
    const harness = await load({ autoRecall: true });
    await runHook(harness, dispatchCtx({ thread: idleThread() }));
    await harness.emitThreadEvent("message.queued", { entry: queuedUs("q1") });
    const enriched = row("q1", USER_TEXT, {
      content: [textBlock(USER_TEXT), textBlock("<hindsight-memory>заметка из памяти</hindsight-memory>", "agent-only")],
    });
    expect(await runHook(harness, dispatchCtx({ thread: idleThread(), queuedMessages: [enriched] }))).toEqual({ action: "proceed" });
    await harness.emitThreadEvent("message.dispatched", { entry: enriched });

    await finishTurn(harness, "готово");

    const saves = mock.requests.filter((r) => r.path.endsWith("/memories"));
    expect(saves).toHaveLength(1);
    expect(untimed(saves[0].body.items[0].content)).toBe(`User: ${USER_TEXT}\n\nAssistant: готово`);
  });
});

describe("auto-retain: a turn no user message started", () => {
  const becameActive = (harness: FakePluginHarness) => harness.emitThreadEvent("thread.active", { thread: running() });

  it("saves the answer of a turn the agent started itself, after a background task", async () => {
    retainOk();
    const harness = await load();
    await becameActive(harness);

    await finishTurn(harness, REPORT);

    expect(savedContent()).toBe(`Assistant: ${REPORT}`);
    expect(mock.requests[0].body.items[0].document_id).toBe("thread-1");
    expect(mock.requests[0].body.items[0].update_mode).toBe("append");
  });

  it("saves the answer to a message from an agent or the system, without that message", async () => {
    retainOk();
    const harness = await load();
    await runHook(harness, dispatchCtx({ thread: idleThread(), initiator: "agent", ...withText("[BB workflow finished · wfr_1]") }));
    await becameActive(harness);

    await finishTurn(harness, REPORT);

    expect(mock.requests).toHaveLength(1);
    expect(savedContent()).toBe(`Assistant: ${REPORT}`);
  });

  it("saves the user turn and the turn that followed it as two items", async () => {
    retainOk();
    const harness = await load();
    await startTurn(harness);
    await becameActive(harness);
    await finishTurn(harness, "Замер идёт в фоне");
    await becameActive(harness);
    await finishTurn(harness, REPORT);

    expect(mock.requests.map((r) => untimed(r.body.items[0].content))).toEqual([
      `User: ${USER_TEXT}\n\nAssistant: Замер идёт в фоне`,
      `Assistant: ${REPORT}`,
    ]);
  });

  it("does not save on an idle that no turn start came before", async () => {
    retainOk();
    const harness = await load();

    await finishTurn(harness, "старый ответ");

    expect(mock.requests).toHaveLength(0);
  });

  it("marks the follow-up in the log", async () => {
    retainOk();
    const harness = await load();
    await becameActive(harness);

    await finishTurn(harness, REPORT);

    const line = harness.logEntries.map((e) => e.message).find((m) => m.startsWith("auto-retain: saved"))!;
    expect(line).toMatch(/follow_up=true/);
    expect(line).toMatch(/user_chars=0/);
  });

  it("skips a short answer of a turn no user started, such as a progress line", async () => {
    retainOk();
    const harness = await load();
    await becameActive(harness);

    await finishTurn(harness, "Замер идёт в фоне, около 8 минут.");

    expect(mock.requests).toHaveLength(0);
    const line = harness.logEntries.map((e) => e.message).find((m) => m.startsWith("auto-retain: skipped"))!;
    expect(line).toMatch(/reason=short-follow-up/);
  });
});

describe("auto-retain: a child thread keeps its answers, not the parent's brief", () => {
  const child = () => idleThread({ parentThreadId: "thread-0" });

  it("saves the answer without the brief", async () => {
    retainOk();
    const harness = await load();
    await startTurn(harness, USER_TEXT, child());

    await finishTurn(harness, REPORT, child());

    expect(savedContent()).toBe(`Assistant: ${REPORT}`);
  });

  it("skips a short answer, such as a progress line", async () => {
    retainOk();
    const harness = await load();
    await startTurn(harness, USER_TEXT, child());

    await finishTurn(harness, "готово", child());

    expect(mock.requests).toHaveLength(0);
  });
});

describe("auto-retain: long answers", () => {
  it("keeps the first 10000 characters of the answer", async () => {
    retainOk();
    const harness = await load();
    await startTurn(harness);

    await finishTurn(harness, "слово ".repeat(2400));

    expect(savedContent()).toBe(`User: ${USER_TEXT}\n\nAssistant: ${"слово ".repeat(2400).trim().slice(0, 10000)}`);
  });
});

describe("auto-retain: log", () => {
  it("reports how many steers went into the saved turn", async () => {
    retainOk();
    const harness = await load();
    await startTurn(harness);
    await runHook(harness, dispatchCtx({ thread: running(), attempt: "join-turn", ...withText(STEER) }));

    await finishTurn(harness, "готово");

    const line = harness.logEntries.map((e) => e.message).find((m) => m.startsWith("auto-retain: saved"))!;
    expect(line).toMatch(/steers=1/);
    expect(line).not.toContain(STEER);
  });
});
