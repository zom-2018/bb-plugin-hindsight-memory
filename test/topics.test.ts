import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import {
  BANK, createLoader, dispatchCtx, finishTurn, idleThread, isErrorResult, queuedUs, runHook, startMockApi, textBlock, updateOk,
  type MockApi, type ToolResult,
} from "./helpers";

const loader = createLoader();
let mock: MockApi;

beforeEach(async () => { mock = await startMockApi(); });
afterEach(async () => { await loader.disposeAll(); await mock.close(); });

type Note = { id: string; text: string; reranker: number; final?: number; project?: string; thread?: string; tags?: string[]; focused?: boolean };
type Answer = { choice: string; confidence: number };

/** The bank names its topics, the decision model picks one, recall returns the notes. */
function serve(notes: Note[], answer: Answer | number, extra: Record<string, unknown> = {}, useless: string[] | null = []) {
  mock.reply((r) => {
    if (r.path.endsWith("/config")) {
      return { body: { bank_id: BANK, overrides: {}, config: { entity_labels: [{ key: "topic", values: [{ value: "bb-plugins", description: "Плагины BB" }, { value: "miata", description: "Машина" }] }] } } };
    }
    if (r.path === "/v1/systemone" && !r.body.questions.topic) {
      if (!useless) return { status: 500 };
      const verdict = (q: any) => ({ type: "choice", choice: useless.some((u) => q.instructions.includes(u)) ? "no" : "helps", confidence: 0.9 });
      return { body: { answers: Object.fromEntries(Object.entries(r.body.questions).map(([key, q]) => [key, verdict(q)])) } };
    }
    if (r.path === "/v1/systemone") return typeof answer === "number" ? { status: answer } : { body: { answers: { topic: { type: "choice", ...answer } } } };
    if (r.path.endsWith("/memories/recall")) {
      return { body: { trace: {}, source_facts: {}, results: notes.filter((n) => Boolean(n.focused) === Boolean(r.body.tag_groups)).map((n) => ({
        id: n.id, text: `${n.text}: подробности, которых хватает для длинной заметки о работе`, type: "world", tags: n.tags ?? [],
        scores: { final: n.final ?? n.reranker, reranker: n.reranker }, metadata: { project_id: n.project ?? "project-1", ...(n.thread ? { thread_id: n.thread } : {}) },
      })) } };
    }
    return { body: extra };
  });
}

const load = (settings: Record<string, string | number | boolean> = {}) =>
  loader.load({ apiUrl: mock.url, bankId: BANK, autoRecall: true, topicApiUrl: mock.url, allowRetain: true, ...settings }, { threads: updateOk } as never);

let row = 0;
async function send(harness: FakePluginHarness, text: string) {
  await runHook(harness, dispatchCtx({ thread: idleThread(), input: { blocks: [textBlock(text)], text } }));
  await harness.emitThreadEvent("message.queued", { entry: queuedUs(`q-${row++}`, { content: [textBlock(text)] }) });
}
const blocks = (harness: FakePluginHarness) =>
  (harness.sdk.callsTo("threads.queuedMessages.update") as Array<[any]>).map(([c]) => c.input.at(-1).text as string);
const recalls = () => mock.requests.filter((r) => r.path.endsWith("/memories/recall"));
const MESSAGE = "Почини плагин памяти в BB, он не показывает заметки по теме";

describe("auto-recall by topic", () => {
  it("puts notes of the message's topic first and lets them come from another project", async () => {
    serve([
      { id: "a", text: "Заметка проекта", reranker: 0.8 },
      { id: "b", text: "Чужая по теме", reranker: 0.72, project: "proj-other", tags: ["topic:bb-plugins"] },
      { id: "c", text: "Чужая не по теме", reranker: 0.99, project: "proj-other", tags: ["topic:miata"] },
    ], { choice: "bb-plugins", confidence: 0.9 });
    const harness = await load();
    await send(harness, MESSAGE);
    const [block] = blocks(harness);
    expect(block.indexOf("Чужая по теме")).toBeGreaterThan(0);
    expect(block.indexOf("Чужая по теме")).toBeLessThan(block.indexOf("Заметка проекта"));
    expect(block).not.toContain("Чужая не по теме");
  });

  it("puts a newer note before an older one with a slightly better match: the server's final score knows the dates", async () => {
    serve([
      { id: "new", text: "Файл восстановлен", reranker: 0.85, final: 0.95 },
      { id: "old", text: "Файла нет", reranker: 0.9, final: 0.75 },
    ], { choice: "bb-plugins", confidence: 0.9 });
    const harness = await load();
    await send(harness, MESSAGE);
    const [block] = blocks(harness);
    expect(block.indexOf("Файл восстановлен")).toBeGreaterThan(0);
    expect(block.indexOf("Файл восстановлен")).toBeLessThan(block.indexOf("Файла нет"));
  });

  it("leaves out notes the decision model finds useless for the message, whatever their score", async () => {
    serve([{ id: "a", text: "По делу", reranker: 0.5 }, { id: "b", text: "Мимо", reranker: 0.99 }], { choice: "bb-plugins", confidence: 0.9 }, {}, ["Мимо"]);
    const harness = await load();
    await send(harness, MESSAGE);
    expect(blocks(harness)[0]).toContain("По делу");
    expect(blocks(harness)[0]).not.toContain("Мимо");
  });

  it("lets the decision model keep a note when every score of the search is low", async () => {
    serve([{ id: "a", text: "По делу", reranker: 0.02 }, { id: "b", text: "Мимо", reranker: 0.018 }, { id: "c", text: "Далеко", reranker: 0.001 }], { choice: "bb-plugins", confidence: 0.9 }, {}, ["Мимо"]);
    const harness = await load();
    await send(harness, MESSAGE);
    expect(blocks(harness)[0]).toContain("По делу");
    expect(blocks(harness)[0]).not.toContain("Мимо");
    expect(blocks(harness)[0]).not.toContain("Далеко");
  });

  it("keeps every note when the decision model does not judge", async () => {
    serve([{ id: "b", text: "Мимо", reranker: 0.99 }], { choice: "bb-plugins", confidence: 0.9 }, {}, null);
    const harness = await load();
    await send(harness, MESSAGE);
    expect(blocks(harness)[0]).toContain("Мимо");
  });

  it("drops a weak note that only the topic search found, also from the own project", async () => {
    serve([{ id: "x", text: "Чужая не по теме", reranker: 0.99, project: "proj-other" }, { id: "w", text: "Слабая по теме", reranker: 0.5, tags: ["topic:bb-plugins", "kind:state"], focused: true }], { choice: "bb-plugins", confidence: 0.9 });
    const harness = await load();
    await send(harness, MESSAGE);
    expect(blocks(harness)).toEqual([]);
  });

  it("never repeats the thread's own notes, even when they look like another project's", async () => {
    serve([{ id: "own", text: "Своя заметка", reranker: 0.9, project: "proj-other", thread: "thread-1", tags: ["topic:bb-plugins"] }], { choice: "bb-plugins", confidence: 0.9 });
    const harness = await load();
    await send(harness, MESSAGE);
    expect(blocks(harness)).toEqual([]);
  });

  it("searches state, decisions, preferences and reference of the topic at thread start and on a change, not in between", async () => {
    serve([{ id: "s", text: "Остановились на тестах", reranker: 0.75, tags: ["topic:bb-plugins", "kind:state"], focused: true }], { choice: "bb-plugins", confidence: 0.9 });
    const harness = await load();
    await send(harness, MESSAGE);
    await send(harness, `${MESSAGE} ещё раз`);
    const focused = () => recalls().filter((r) => r.body.tag_groups);
    expect(blocks(harness)[0]).toContain("Остановились на тестах");
    expect(focused()).toHaveLength(1);
    expect(focused()[0].body.tag_groups[0].tags).toEqual(["topic:bb-plugins"]);
    expect(focused()[0].body.tag_groups[1].tags).toContain("kind:state");
    serve([], { choice: "miata", confidence: 0.9 });
    await send(harness, "Какой наддув лучше поставить на мою Miata весной");
    expect(focused()).toHaveLength(2);
  });

  it.each([["unsure", { choice: "bb-plugins", confidence: 0.4 }], ["down", 500]] as const)("searches as before when the topic model is %s", async (_name, answer) => {
    serve([
      { id: "a", text: "Заметка проекта", reranker: 0.6 },
      { id: "b", text: "Чужая по теме", reranker: 0.9, project: "proj-other", tags: ["topic:bb-plugins"] },
    ], answer);
    const harness = await load();
    await send(harness, MESSAGE);
    expect(blocks(harness)[0]).toContain("Заметка проекта");
    expect(blocks(harness)[0]).not.toContain("Чужая по теме");
    expect(recalls()).toHaveLength(1);
  });
});

describe("auto-retain", () => {
  it("does not save turns of threads started by the listed plugins", async () => {
    serve([], 500);
    const harness = await load({ autoRecall: false, autoRetain: true, skipRetainPlugins: "taskboard, other" });
    for (const [id, originPluginId] of [["t-factory", "taskboard"], ["t-own", null]] as const) {
      const thread = idleThread({ id, originPluginId } as never);
      await runHook(harness, dispatchCtx({ thread, input: { blocks: [textBlock(MESSAGE)], text: MESSAGE } }));
      await finishTurn(harness, "Готово, исправил", thread);
    }
    const saved = mock.requests.filter((r) => r.method === "POST" && r.path.endsWith("/memories"));
    expect(saved.map((r) => r.body.items[0].document_id)).toEqual(["t-own"]);
  });
});

describe("hindsight_retain with a kind", () => {
  const retain = (harness: FakePluginHarness, args: Record<string, unknown>) =>
    harness.behavior.callAgentTool("hindsight_retain", args as never, { threadId: "thread-1", projectId: "project-1" } as never) as Promise<ToolResult>;
  const saved = () => mock.requests.filter((r) => r.method === "POST" && r.path.endsWith("/memories")).map((r) => r.body.items[0]);

  it("replaces one run card per tool and one state per thread, and appends other notes", async () => {
    serve([], 500);
    const harness = await load();
    await retain(harness, { kind: "howto", tool: "gog", content: "gog gmail search --readonly. Переменные: GOG_HOME" });
    await retain(harness, { kind: "state", content: "Остановились на тестах" });
    await retain(harness, { kind: "lesson", content: "Не запускать rsync в корень" });
    const [card, state, lesson] = saved();
    expect(card).toMatchObject({ document_id: "howto:Test host:gog", update_mode: "replace", strategy: "card" });
    expect(card.tags).toEqual(expect.arrayContaining(["kind:howto", "card:howto", "tool:gog"]));
    expect(state).toMatchObject({ document_id: "state:thread-1", update_mode: "replace" });
    expect(lesson.document_id).toMatch(/^note:/);
    expect(lesson.tags).toContain("kind:lesson");
  });

  it("refuses a run card with no tool or with the value of a secret variable", async () => {
    serve([], 500);
    const harness = await load();
    expect(isErrorResult(await retain(harness, { kind: "howto", content: "gog gmail" }))).toBe(true);
    expect(isErrorResult(await retain(harness, { kind: "howto", tool: "gog", content: "MY_API_TOKEN=abc123def456 gog gmail" }))).toBe(true);
    expect(isErrorResult(await retain(harness, { kind: "howto", tool: "gog", content: "MY_API_TOKEN=$MY_API_TOKEN gog gmail" }))).toBe(false);
    expect(saved()).toHaveLength(1);
  });
});
