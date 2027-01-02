import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { BANK, createLoader, dispatchCtx, finishTurn, idleThread, queuedUs, runHook, startMockApi, textBlock, updateOk, type MockApi } from "./helpers";

const loader = createLoader();
let mock: MockApi;
beforeEach(async () => { mock = await startMockApi(); });
afterEach(async () => { await loader.disposeAll(); await mock.close(); });

const LONG = "и подробности, которых хватает, чтобы заметку можно было понять без остального разговора";
type Note = { id: string; text: string; project?: string; reranker?: number };

/** Recall returns the notes, each model picks the notes that contain its words (null: it fails, a string: its answer as is). */
function serve(notes: Note[], votes: Record<string, string[] | string | null>) {
  mock.reply((r) => {
    if (r.path.endsWith("/chat/completions")) {
      const words = votes[r.body.model];
      if (!words) return { status: 429 };
      if (typeof words === "string") return { body: { choices: [{ message: { content: words } }] } };
      const lines = (r.body.messages[0].content as string).split("\n").filter((l) => /^\d+\. \[/.test(l));
      const show = lines.filter((l) => words.some((w) => l.includes(w))).map((l) => Number.parseInt(l, 10));
      return { body: { choices: [{ message: { content: JSON.stringify({ show }) } }] } };
    }
    if (r.path.endsWith("/memories/recall")) {
      return { body: { trace: {}, source_facts: {}, results: notes.map((n) => ({
        id: n.id, text: n.text, type: "world", scores: { final: n.reranker ?? 0.5, reranker: n.reranker ?? 0.5 }, metadata: { project_id: n.project ?? "project-1" },
      })) } };
    }
    return { body: {} };
  });
}
const load = () => loader.load(
  { apiUrl: mock.url, bankId: BANK, autoRecall: true, judgeApiUrl: `${mock.url}/v1`, judgeApiKey: "k", judgeModels: "one, two" },
  { threads: updateOk } as never,
);
let row = 0;
async function send(harness: FakePluginHarness, text: string) {
  await runHook(harness, dispatchCtx({ thread: idleThread(), input: { blocks: [textBlock(text)], text } }));
  await harness.emitThreadEvent("message.queued", { entry: queuedUs(`j-${row++}`, { content: [textBlock(text)] }) });
}
const blocks = (harness: FakePluginHarness) =>
  (harness.sdk.callsTo("threads.queuedMessages.update") as Array<[any]>).map(([c]) => c.input.at(-1).text as string);
const asked = () => mock.requests.filter((r) => r.path.endsWith("/chat/completions"));

describe("auto-recall with a list judge", () => {
  it("shows a note both models chose whole, a disputed one as a line, and the rest not at all", async () => {
    serve([
      { id: "a", text: `Общая заметка ${LONG} ${LONG} ${LONG} ${LONG} конец-общей` },
      { id: "b", text: `Спорная заметка ${LONG} ${LONG} ${LONG} ${LONG} конец-спорной` },
      { id: "c", text: `Лишняя заметка ${LONG}`, reranker: 0.99 },
    ], { one: ["Общая"], two: ["Спорная", "Общая"] });
    const harness = await load();
    await send(harness, "Проверь настройку резервного копирования ещё раз");
    const [block] = blocks(harness);
    expect(block).toContain("конец-общей");
    expect(block).toContain("Спорная заметка");
    expect(block).not.toContain("конец-спорной");
    expect(block).not.toContain("Лишняя");
    expect(block.indexOf("Общая")).toBeLessThan(block.indexOf("Спорная"));
  });

  it("offers notes of other projects and gives the end of the last answer, but no fragments", async () => {
    serve([{ id: "a", text: `Чужая заметка ${LONG}`, project: "proj-other", reranker: 0.01 }, { id: "b", text: "Merge остановлен." }], { one: ["Чужая"], two: ["Чужая"] });
    const harness = await load();
    await finishTurn(harness, "Поправил расписание резервной копии");
    await send(harness, "перепроверь");
    expect(blocks(harness)[0]).toContain("Чужая заметка");
    const prompt = asked()[0].body.messages[0].content;
    expect(prompt).toContain("Поправил расписание резервной копии");
    expect(prompt).not.toContain("Merge остановлен.");
  });

  it("goes by the one model that answers, and by the scores when none does", async () => {
    const notes = [{ id: "a", text: `Нужная заметка ${LONG}` }, { id: "b", text: `Чужая заметка ${LONG}`, project: "proj-other" }];
    serve(notes, { one: ["Нужная"], two: null });
    const first = await load();
    await send(first, "Проверь настройку резервного копирования");
    expect(blocks(first)[0]).toContain("Нужная заметка");

    serve(notes, { one: null, two: null });
    const second = await load();
    await send(second, "Проверь настройку резервного копирования");
    expect(blocks(second)[0]).toContain("Нужная заметка");
    expect(blocks(second)[0]).not.toContain("Чужая заметка");
  });

  it("asks to name the task before picking, and does not take the numbers of the task for notes", async () => {
    serve([{ id: "a", text: `Нулевая заметка ${LONG}` }, { id: "b", text: `Первая заметка ${LONG}`, reranker: 0.4 }], { one: '{"task":"добавить пункты 1 и [1]","show":[0]}', two: '{"task":"то же","show":[0]}' });
    const harness = await load();
    await send(harness, "Проверь настройку резервного копирования");
    expect(blocks(harness)[0]).toContain("Нулевая заметка");
    expect(blocks(harness)[0]).not.toContain("Первая заметка");
    expect(asked()[0].body.messages[0].content).toContain('{"task":"...","show":[номера]}');
  });

  it("counts a vote for one note written without the brackets", async () => {
    serve([{ id: "a", text: `Нужная заметка ${LONG}` }], { one: '{"show":0}', two: [] });
    const harness = await load();
    await send(harness, "Проверь настройку резервного копирования");
    expect(blocks(harness)[0]).toContain("Нужная заметка");
  });

  it("gives a note in full later when it was only a line before, and never twice", async () => {
    const notes = [{ id: "a", text: `Заметка ${LONG} ${LONG} ${LONG} ${LONG} конец` }];
    const harness = await load();
    serve(notes, { one: ["Заметка"], two: [] });
    await send(harness, "Первый вопрос про резервное копирование");
    await send(harness, "Второй вопрос про резервное копирование");
    serve(notes, { one: ["Заметка"], two: ["Заметка"] });
    await send(harness, "Третий вопрос про резервное копирование");
    await send(harness, "Четвёртый вопрос про резервное копирование");
    expect(blocks(harness).map((b) => b.includes("конец"))).toEqual([false, true]);
  });

  it("falls back to judgeFallbackApiUrl/judgeFallbackModel when all primary models return 429 and pauses 429 primary", async () => {
    const notes = [
      { id: "a", text: `Нужная заметка ${LONG} конец-нужной`, project: "proj-other", reranker: 0.2 },
      { id: "b", text: `Лишняя заметка ${LONG}`, reranker: 0.99 },
    ];
    serve(notes, { one: null, two: null, "local-gufo": ["Нужная"] });
    const harness = await loader.load(
      {
        apiUrl: mock.url,
        bankId: BANK,
        autoRecall: true,
        judgeApiUrl: `${mock.url}/v1`,
        judgeApiKey: "k",
        judgeModels: "one, two",
        judgeFallbackApiUrl: `${mock.url}/fallback/v1`,
        judgeFallbackModel: "local-gufo",
      },
      { threads: updateOk } as never,
    );
    await send(harness, "Проверь настройку резервного копирования");
    expect(blocks(harness)[0]).toContain("конец-нужной");
    expect(blocks(harness)[0]).not.toContain("Лишняя");
    const firstCalls = asked().map((r) => `${r.path}:${r.body.model}`);
    expect(firstCalls).toContain("/fallback/v1/chat/completions:local-gufo");

    // On the next message, rate-limited primary models are paused so only fallback is called.
    const beforeSecond = asked().length;
    await send(harness, "Ещё один вопрос про резервное копирование");
    const secondCalls = asked().slice(beforeSecond).map((r) => r.body.model);
    expect(secondCalls).toEqual(["local-gufo"]);
  });

  it("accepts quoted numeric indices like {\"show\":[\"0\",\"1\"]} from small local fallback models", async () => {
    const notes = [
      { id: "a", text: `Первая заметка ${LONG} конец-первой`, project: "proj-other", reranker: 0.2 },
      { id: "b", text: `Вторая заметка ${LONG} конец-второй`, reranker: 0.9 },
    ];
    serve(notes, { one: null, "gemma4-e2b": '```json\n{"task":"check","show":["0"]}\n```' });
    const harness = await loader.load(
      {
        apiUrl: mock.url,
        bankId: BANK,
        autoRecall: true,
        judgeApiUrl: `${mock.url}/v1`,
        judgeApiKey: "k",
        judgeModels: "one",
        judgeFallbackApiUrl: `${mock.url}/fallback/v1`,
        judgeFallbackModel: "gemma4-e2b",
      },
      { threads: updateOk } as never,
    );
    await send(harness, "Проверь настройку резервного копирования");
    expect(blocks(harness)[0]).toContain("конец-первой");
    expect(blocks(harness)[0]).not.toContain("конец-второй");
  });
});
