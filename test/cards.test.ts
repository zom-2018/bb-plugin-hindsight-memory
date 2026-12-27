import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { BANK, createLoader, dispatchCtx, finishTurn, idleThread, queuedUs, runHook, startMockApi, updateOk, USER_TEXT, type MockApi } from "./helpers";

const loader = createLoader();
let mock: MockApi;
/** The messages of the thread as bb lists them. */
let outline: Array<{ messageSeq: number; role: "user" | "assistant" }>;
beforeEach(async () => { mock = await startMockApi(); outline = [{ messageSeq: 10, role: "user" }, { messageSeq: 20, role: "assistant" }]; });
afterEach(async () => { await loader.disposeAll(); await mock.close(); });

const load = (settings: Record<string, string | number | boolean> = {}) =>
  loader.load({ apiUrl: mock.url, bankId: BANK, allowRetain: true, ...settings }, {
    threads: { ...updateOk, conversationOutline: async () => ({ items: outline.map((o) => ({ ...o, id: `m${o.messageSeq}`, preview: "", attachmentSummary: null })), maxSeq: outline.at(-1)!.messageSeq }) },
  } as never);
const cards = async (harness: FakePluginHarness) =>
  ((await harness.behavior.callRpc("memoryCards", { threadId: "thread-1" })) as { cards: any[] }).cards;
const tool = (harness: FakePluginHarness, name: string, args: object) =>
  harness.behavior.callAgentTool(name, args, { threadId: "thread-1", projectId: "project-1" });
const recalled = (texts: string[], status = 200) => mock.reply(() => ({ status, body: { trace: {}, results: texts.map((text, i) => ({
  id: `n${i}`, text, type: "world", scores: { reranker: 0.9 }, metadata: { project_id: "project-1" },
})) } }));
const NOTE = "Резервная копия базы Hindsight делается каждую ночь через pg_dump в папку backups";

async function send(harness: FakePluginHarness) {
  await runHook(harness, dispatchCtx({ thread: idleThread() }));
  await harness.emitThreadEvent("message.queued", { entry: queuedUs() });
  outline.push({ messageSeq: 30, role: "user" });
}

describe("memory cards", () => {
  it("shows what auto-recall asked and got under the message it was for", async () => {
    recalled([NOTE]);
    const harness = await load({ autoRecall: true });
    await send(harness);
    expect(await cards(harness)).toMatchObject([{ anchorSeq: 30, write: false, status: "done", request: USER_TEXT, items: [NOTE] }]);
  });

  it("also shows a search that found nothing and one that failed", async () => {
    recalled([]);
    const harness = await load({ autoRecall: true });
    await send(harness);
    recalled([], 500);
    await tool(harness, "hindsight_recall", { query: "где бэкап" });
    expect(await cards(harness)).toMatchObject([
      { status: "done", items: [] },
      { status: "failed", request: "где бэкап", items: [], anchorSeq: 30 },
    ]);
  });

  it("puts an agent's search under the message that started the turn, also when no user started it", async () => {
    recalled([NOTE]);
    const harness = await load();
    await harness.emitThreadEvent("thread.active", { thread: idleThread() } as never); // woken by a background task
    outline.push({ messageSeq: 25, role: "assistant" }); // said on the way, folded away when the turn ends
    await tool(harness, "hindsight_recall", { query: "где бэкап" });
    outline.push({ messageSeq: 30, role: "user" });
    await tool(harness, "hindsight_recall", { query: "где копия" });
    expect((await cards(harness)).map((c) => c.anchorSeq)).toEqual([20, 30]);
  });

  it("shows the note the agent saved, then the facts the server took from it", async () => {
    let state = "pending";
    const list = { items: [] as object[] };
    mock.reply((r) => r.method === "POST" ? { body: { success: true, bank_id: BANK, items_count: 1, async: true, operation_id: "op-1" } }
      : { body: r.path.includes("/operations/op-1") ? { operation_id: "op-1", status: state } : { ...list, total: 2, limit: 100, offset: 0 } });
    const harness = await load();
    await tool(harness, "hindsight_retain", { content: NOTE, kind: "reference" });
    expect(await cards(harness)).toMatchObject([{ write: true, status: "pending", request: NOTE, items: [] }]);
    const id = mock.requests[0].body.items[0].metadata.card_id;
    list.items = [{ id: "a", text: "Копия каждую ночь", metadata: { card_id: id } }, { id: "b", text: "Чужой факт", metadata: { card_id: "x" } }];
    state = "completed";
    expect(await cards(harness)).toMatchObject([{ status: "done", items: ["Копия каждую ночь"] }]);
  });

  it("puts the saved turn under its answer, and finds the server's own save of it", async () => {
    let facts: object[] = [];
    const operations = [{ operation_id: "old", document_id: "thread-1", status: "completed", created_at: "2026-01-01T00:00:00Z" }] as object[];
    mock.reply((r) => ({ body: r.path.includes("/memories/list") ? { items: facts, total: 2, limit: 100, offset: 0 }
      : r.path.includes("/operations") ? { operations } : { thoughts: [], checking: false } }));
    const harness = await load({ autoRetain: true });
    await runHook(harness, dispatchCtx({ thread: idleThread() }));
    outline.push({ messageSeq: 30, role: "user" }, { messageSeq: 40, role: "assistant" });
    await finishTurn(harness, "Копия настроена, проверил восстановление на пустой базе.");
    const [card] = await cards(harness);
    expect(card).toMatchObject({ anchorSeq: 40, write: true, status: "pending" }); // the save of an earlier turn is not this one
    expect(card.request).toContain("Копия настроена");
    // The server took an earlier turn apart again and gave its facts this card's id too.
    facts = ["Копия базы настроена, восстановление проверено", "Правила классификации записей изменены владельцем"].map((text, i) => ({ id: `${i}`, text, metadata: { card_id: card.id } }));
    operations.unshift(
      { operation_id: "next", document_id: "thread-1", status: "pending", created_at: new Date(Date.now() + 5000).toISOString() },
      { operation_id: "other", document_id: "thread-2", status: "failed", created_at: new Date().toISOString() },
      { operation_id: "own", document_id: "thread-1", status: "completed", created_at: new Date().toISOString() },
    );
    const [done] = await cards(harness);
    expect(done).toMatchObject({ status: "done", items: ["Копия базы настроена, восстановление проверено"] });
    expect(done.note).toContain("Ещё фактов: 1");
  });
});
