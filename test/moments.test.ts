import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BANK, configureAgent, createLoader, startMockApi, type MockApi } from "./helpers";

const loader = createLoader();
let mock: MockApi;
beforeEach(async () => { mock = await startMockApi(); });
afterEach(async () => { await loader.disposeAll(); await mock.close(); });

const load = (settings: Record<string, string | number | boolean> = {}) =>
  loader.load({ apiUrl: mock.url, bankId: BANK, activeRecall: true, ...settings });

const recall = (notes: Array<{ text: string; reranker: number; tags?: string[] }>) =>
  mock.reply((r) => r.path.endsWith("/memories/recall")
    ? { body: { trace: {}, results: notes.map((n, i) => ({ id: `n${i}`, type: "world", scores: { reranker: n.reranker }, ...n })) } }
    : { body: {} });

describe("moments of the Pi helper", () => {
  it("gives the rules and the run cards", async () => {
    mock.reply((r) => ({ body: r.path.includes("/memories/list") ? { total: 2, limit: 200, offset: 0, items: [
      { id: "1", text: "gog: команда", tags: ["card:howto", "tool:gog"], metadata: { machine: "nuc" } },
      { id: "2", text: "PASSWORD=Qwerty12345!", tags: ["card:howto", "tool:bad"], metadata: {} },
    ] } : {} }));
    const harness = await load();
    await configureAgent(harness, { thread: { id: "t" }, host: { name: "Mac" } } as never);
    const rules = await harness.behavior.callRpc("helperRules", { threadId: "t" }) as any;
    expect(rules.cards).toEqual([{ tool: "gog", machine: "nuc", text: "gog: команда" }]);
    expect(rules).toMatchObject({ enabled: true, machine: "Mac" });
    const risky = (cmd: string) => rules.risky.some((p: { pattern: string }) => new RegExp(p.pattern, "i").test(cmd));
    expect(["rsync -a --delete /a/ /", "git push --force", "docker volume rm x", "rm -rf ~/src"].map(risky)).toEqual([true, true, true, true]);
    expect(["git push", "rsync -a a b", "rm file.txt", "git status"].map(risky)).toEqual([false, false, false, false]);
  });

  it("leaves out the card of a tool in the threads of a plugin named in skipCards", async () => {
    mock.reply((r) => ({ body: r.path.includes("/memories/list") ? { total: 2, limit: 200, offset: 0, items: ["gog", "ripwire"].map((tool) =>
      ({ id: tool, text: `${tool}: команда`, tags: ["card:howto", `tool:${tool}`], metadata: {} })) } : {} }));
    const get = async ({ threadId }: { threadId: string }) => {
      if (threadId === "lost") throw new Error("no such thread");
      return { originPluginId: threadId === "of-factory" ? "factory" : null };
    };
    const harness = await loader.load({ apiUrl: mock.url, bankId: BANK, activeRecall: true, skipCards: "other:gog, factory:ripwire" }, { threads: { get } } as never);
    const tools = async (threadId: string) =>
      ((await harness.behavior.callRpc("helperRules", { threadId })) as any).cards.map((c: { tool: string }) => c.tool);
    expect(await tools("of-factory")).toEqual(["gog"]);
    expect(await tools("of-owner")).toEqual(["gog", "ripwire"]);
    expect(await tools("lost")).toEqual(["gog", "ripwire"]);
  });

  it("after a failure keeps typed notes and strong notes that name the tool", async () => {
    recall([
      { text: "gog без пароля зависает", reranker: 0.5, tags: ["kind:lesson"] },
      { text: "gog читает почту через GOG_HOME", reranker: 0.8 },
      { text: "gog упоминается вскользь", reranker: 0.4 },
      { text: "совсем о другом", reranker: 0.9 },
    ]);
    const harness = await load();
    const { text } = await harness.behavior.callRpc("recallMoment", { threadId: "t", moment: "failed", tool: "gog", query: "gog gmail: keyring error" }) as any;
    expect(text).toContain("зависает");
    expect(text).toContain("GOG_HOME");
    expect(text).not.toContain("вскользь");
    expect(text).not.toContain("о другом");
  });

  it("before a risky action keeps only lessons and preferences", async () => {
    recall([{ text: "rsync --delete стёр файлы", reranker: 0.7, tags: ["kind:lesson"] }, { text: "rsync копирует", reranker: 0.95, tags: ["kind:reference"] }]);
    const harness = await load();
    const { text } = await harness.behavior.callRpc("recallMoment", { threadId: "t", moment: "risky", tool: "rsync", query: "rsync -a --delete" }) as any;
    expect(text).toContain("стёр файлы");
    expect(text).not.toContain("копирует");
    expect(mock.requests.find((r) => r.path.includes("/recall"))?.body.tag_groups).toEqual([{ tags: ["kind:lesson", "kind:preference"], match: "any_strict" }]);
  });

  it("keeps a lesson the reranker scored low when the decision model says it helps", async () => {
    mock.reply((r) => r.path.endsWith("/v1/systemone")
      ? { body: { answers: { n0: { choice: "helps", confidence: 0.65 }, n1: { choice: "no", confidence: 0.9 } } } }
      : { body: { trace: {}, results: ["rsync стёр диск", "чужое правило"].map((text, i) => ({ id: `n${i}`, type: "world", text, scores: { reranker: 0.1 }, tags: ["kind:lesson"] })) } });
    const harness = await load({ topicApiUrl: mock.url });
    const { text } = await harness.behavior.callRpc("recallMoment", { threadId: "t", moment: "risky", tool: "rsync", query: "rsync -a /src/ host:/dst" }) as any;
    expect(text).toContain("rsync стёр диск");
    expect(text).not.toContain("чужое правило");
  });

  it("after compaction lists the thread's own decisions and state without a search", async () => {
    mock.reply((r) => ({ body: r.path.includes("/memories/list") ? { total: 3, limit: 1, offset: 0, items: [
      { id: "1", text: "Решено хранить карточки целиком", tags: ["kind:decision"] },
      { id: "2", text: "Справка о размере файла", tags: ["kind:reference"] },
    ] } : {} }));
    const harness = await load();
    const { text } = await harness.behavior.callRpc("recallMoment", { threadId: "thr_x", moment: "compact" }) as any;
    expect(text).toContain("Решено хранить");
    expect(text).not.toContain("Справка о размере");
    expect(mock.requests.some((r) => r.path.includes("document_id=thr_x"))).toBe(true);
    expect(mock.requests.some((r) => decodeURIComponent(r.path).includes("document_id=state:thr_x"))).toBe(true);
  });

  it("stays silent when switched off, on a secret and when the server fails", async () => {
    const ask = (h: Awaited<ReturnType<typeof load>>, query: string) =>
      h.behavior.callRpc("recallMoment", { threadId: "t", moment: "failed", tool: "gog", query });
    expect(await ask(await load({ activeRecall: false }), "gog gmail")).toEqual({ text: null });
    const harness = await load();
    expect(await ask(harness, "gog password=Qwerty12345!")).toEqual({ text: null });
    expect(mock.requests).toEqual([]);
    mock.reply(() => ({ status: 500 }));
    expect(await ask(harness, "gog gmail")).toEqual({ text: null });
  });
});
