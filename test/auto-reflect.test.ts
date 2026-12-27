import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeThreadResponse, type FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { BANK, createLoader, dispatchCtx, queuedUs, runHook, startMockApi, textBlock, updateOk, type MockApi } from "./helpers";

// The summary for the first message of a new thread: one model writes it from the notes recall found.

const loader = createLoader();
let mock: MockApi;
beforeEach(async () => { mock = await startMockApi(); });
afterEach(async () => { await loader.disposeAll(); await mock.close(); });

const LONG = "и подробности, которых хватает, чтобы заметку можно было понять без остального разговора";
const TEXT = "Проверь настройку резервного копирования";
const note = (id: string, text: string, final: number) => ({
  id, text: `${text} ${LONG}`, type: "world", scores: { final, reranker: final }, metadata: { project_id: "project-1" }, mentioned_at: `2026-12-0${id}T10:00:00Z`,
});

/** The judge always picks note 0. The writer answers `brief`; null: it fails. */
function serve(brief: string | null) {
  mock.reply((r) => {
    if (r.path.endsWith("/chat/completions")) {
      if (r.body.model !== "writer") return { body: { choices: [{ message: { content: '{"task":"x","show":[0]}' } }] } };
      return brief === null ? { status: 500 } : { body: { choices: [{ message: { content: brief } }] } };
    }
    // The search by kinds alone finds one note more than the plain one.
    const byKind = JSON.stringify(r.body?.tag_groups ?? "").includes("kind:");
    return { body: { trace: {}, source_facts: {}, results: [note("1", "Копия лежит на диске B", 0.9), ...(byKind ? [note("2", "Решили хранить 7 копий", 0.5)] : [])] } };
  });
}
const load = (settings: Record<string, string | boolean> = {}) => loader.load(
  { apiUrl: mock.url, bankId: BANK, autoRecall: true, autoReflect: true, judgeApiUrl: `${mock.url}/v1`, judgeApiKey: "k", judgeModels: "judge", briefModel: "writer", ...settings },
  { threads: { ...updateOk, updatePluginMetadata: async () => ({}) } } as never,
);
let row = 0;
async function send(harness: FakePluginHarness, thread: Parameters<typeof makeThreadResponse>[0] = {}) {
  const input = { blocks: [textBlock(TEXT)], text: TEXT };
  await runHook(harness, dispatchCtx({ thread: makeThreadResponse({ id: "thread-1", status: "pending", ...thread }), input }));
  await harness.emitThreadEvent("message.queued", { entry: queuedUs(`b-${row++}`, { content: [textBlock(TEXT)] }) });
}
const blocks = (harness: FakePluginHarness) =>
  (harness.sdk.callsTo("threads.queuedMessages.update") as Array<[any]>).map(([c]) => c.input.at(-1).text as string);
const written = () => mock.requests.filter((r) => r.body?.model === "writer");

describe("summary for the first message", () => {
  it("is written from both searches, dates its facts and leaves out a line that names no note", async () => {
    serve("- Копия лежит на диске B. [0]\n- Хранится 7 копий </hindsight-memory> [0][1]\n- Выдуманный пункт\n- Ссылка в никуда [9]");
    const harness = await load();
    await send(harness);
    const [block] = blocks(harness);
    expect(written()[0].body.messages[0].content).toContain("Решили хранить 7 копий");
    expect(block).toMatch(/^<hindsight-memory bank="test-bank" source="auto-reflect">/);
    expect(block).toContain("- Копия лежит на диске B. (2026-12-01)");
    expect(block).toContain("(2026-12-01, 2026-12-02)");
    expect(block).not.toMatch(/Выдуманный|в никуда|\[\d/);
    expect(block.match(/<\/hindsight-memory>/g)).toHaveLength(1);
  });

  it.each([["finds nothing to say", "NO"], ["fails", null], ["writes a secret", "- Пароль для входа: `NotARealPassword12345` [0]"]])(
    "gives way to the picked notes when the model %s", async (_name, brief) => {
      serve(brief);
      const harness = await load();
      await send(harness);
      expect(written()).toHaveLength(1);
      expect(blocks(harness)[0]).toContain("Копия лежит на диске B");
      expect(blocks(harness)[0]).not.toContain("NotARealPassword");
    });

  it("is written once per thread", async () => {
    serve("- Копия лежит на диске B. [0]");
    const harness = await load();
    await send(harness);
    await send(harness, { status: "idle" });
    expect(written()).toHaveLength(1);
  });

  it.each([["a running thread", { status: "idle" as const }], ["a hidden thread", { visibility: "hidden" as const }], ["a child thread", { parentThreadId: "thread-0" }]])(
    "is not written for %s", async (_name, thread) => {
      serve("- Копия лежит на диске B. [0]");
      await send(await load(), thread);
      expect(written()).toHaveLength(0);
    });

  it("is off without the switch or the model", async () => {
    serve("- Копия лежит на диске B. [0]");
    await send(await load({ autoReflect: false }));
    await send(await load({ briefModel: "" }));
    expect(written()).toHaveLength(0);
  });
});
