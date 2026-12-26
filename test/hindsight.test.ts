import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { BANK, configureAgent, createLoader, isErrorResult, startMockApi, textOf, type MockApi } from "./helpers";

const loader = createLoader();
const load = loader.load;

function toolNames(harness: FakePluginHarness): string[] {
  return harness.registrations.agentTools.map((tool) => tool.name).sort();
}

let mock: MockApi;

beforeEach(async () => {
  mock = await startMockApi();
});

afterEach(async () => {
  await loader.disposeAll();
  await mock.close();
});

describe("tool registration", () => {
  it("registers only hindsight_recall by default", async () => {
    const harness = await load({ apiUrl: mock.url, bankId: BANK });
    expect(toolNames(harness)).toEqual(["hindsight_recall"]);
  });

  it("adds hindsight_reflect when enableReflect is true", async () => {
    const harness = await load({ apiUrl: mock.url, bankId: BANK, enableReflect: true });
    expect(toolNames(harness)).toEqual(["hindsight_recall", "hindsight_reflect"]);
  });

  it("adds hindsight_retain when allowRetain is true", async () => {
    const harness = await load({ apiUrl: mock.url, bankId: BANK, allowRetain: true });
    expect(toolNames(harness)).toEqual(["hindsight_recall", "hindsight_retain"]);
  });
});

describe("memory tool secret boundary", () => {
  const seed = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
  const password = "Пароль для входа в веб-версию: `NotARealPassword12345`.";

  it.each(["hindsight_recall", "hindsight_reflect"])("does not send a 2FA seed via %s", async (tool) => {
    const harness = await load({ apiUrl: mock.url, bankId: BANK, enableReflect: true });
    const result = await harness.behavior.callAgentTool(tool, { query: `2FA: ${seed}` });

    expect(isErrorResult(result)).toBe(true);
    expect(mock.requests).toEqual([]);
    expect(textOf(result)).not.toContain(seed);
  });

  it("does not return a password in recall or reflect", async () => {
    mock.reply((r) => ({ body: r.path.endsWith("/reflect")
      ? { text: password }
      : { results: [{ id: "1", text: password }, { id: "2", text: "Дамп готов" }], trace: {} } }));
    const harness = await load({ apiUrl: mock.url, bankId: BANK, enableReflect: true });

    const recall = await harness.behavior.callAgentTool("hindsight_recall", { query: "backup" });
    const reflect = await harness.behavior.callAgentTool("hindsight_reflect", { query: "backup" });

    expect(textOf(recall)).toBe("- [memory] Дамп готов");
    expect(isErrorResult(reflect)).toBe(true);
    expect(textOf(reflect)).not.toContain("NotARealPassword12345");
  });
});

describe("hindsight_recall", () => {
  it("POSTs the query to the bank recall endpoint with default budget and max_tokens (official client wire format)", async () => {
    mock.reply(() => ({
      body: { results: [{ id: "1", text: "Список покупок: молоко", type: "world", mentioned_at: "2026-12-26T06:46:23.554104+00:00" }], trace: {} },
    }));
    const harness = await load({ apiUrl: mock.url, bankId: BANK });

    const result = await harness.behavior.callAgentTool("hindsight_recall", { query: "список покупок" });

    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0].method).toBe("POST");
    expect(mock.requests[0].path).toBe(`/v1/default/banks/${BANK}/memories/recall`);
    expect(mock.requests[0].body).toEqual({ query: "список покупок", budget: "mid", max_tokens: 4096, include: { entities: null } });
    expect(isErrorResult(result)).toBe(false);
    expect(textOf(result)).toContain("[world 2026-12-26 06:46] Список покупок: молоко");
  });

  it("sends types and tags when given", async () => {
    mock.reply(() => ({ body: { results: [], trace: {} } }));
    const harness = await load({ apiUrl: mock.url, bankId: BANK });

    await harness.behavior.callAgentTool("hindsight_recall", {
      query: "q",
      types: ["observation"],
      tags: ["repo:x"],
    });

    expect(mock.requests[0].body).toMatchObject({ types: ["observation"], tags: ["repo:x"] });
  });

  it("asks the server not to send entities: nothing reads them", async () => {
    mock.reply(() => ({ body: { results: [], trace: {} } }));
    const harness = await load({ apiUrl: mock.url, bankId: BANK });

    await harness.behavior.callAgentTool("hindsight_recall", { query: "q" });

    expect(mock.requests[0].body.include.entities).toBeNull();
  });

  it("sends no Authorization header when apiKey is empty", async () => {
    mock.reply(() => ({ body: { results: [], trace: {} } }));
    const harness = await load({ apiUrl: mock.url, bankId: BANK });

    await harness.behavior.callAgentTool("hindsight_recall", { query: "q" });

    expect(mock.requests[0].headers.authorization).toBeUndefined();
  });

  it("sends a Bearer token when apiKey is set", async () => {
    mock.reply(() => ({ body: { results: [], trace: {} } }));
    const harness = await load({ apiUrl: mock.url, bankId: BANK, apiKey: "test-key-123" });

    await harness.behavior.callAgentTool("hindsight_recall", { query: "q" });

    expect(mock.requests[0].headers.authorization).toBe("Bearer test-key-123");
  });

  it("caps the output at 20 results", async () => {
    const results = Array.from({ length: 25 }, (_, i) => ({ id: String(i), text: `fact ${i}`, type: "world" }));
    mock.reply(() => ({ body: { results, trace: {} } }));
    const harness = await load({ apiUrl: mock.url, bankId: BANK });

    const result = await harness.behavior.callAgentTool("hindsight_recall", { query: "q" });

    const lines = textOf(result).split("\n").filter((line) => line.startsWith("- "));
    expect(lines).toHaveLength(20);
  });

  it("returns the HTTP status but not the response body", async () => {
    const apiKey = "test-key-500-secret";
    mock.reply(() => ({ status: 500, text: "x".repeat(900) }));
    const harness = await load({ apiUrl: mock.url, bankId: BANK, apiKey });

    const result = await harness.behavior.callAgentTool("hindsight_recall", { query: "q" });

    expect(isErrorResult(result)).toBe(true);
    const text = textOf(result);
    expect(text).toContain("500");
    expect(text).toBe("Hindsight API ответил 500.");
    expect(text).not.toContain(apiKey);
  });

  it("returns isError on timeout", async () => {
    mock.reply(() => ({ delayMs: 400, body: { results: [], trace: {} } }));
    const harness = await load({ apiUrl: mock.url, bankId: BANK, timeoutMs: 50 });

    const result = await harness.behavior.callAgentTool("hindsight_recall", { query: "q" });

    expect(isErrorResult(result)).toBe(true);
    expect(textOf(result)).toContain("timeout after 50 ms");
  });

  it("returns isError when the API is unreachable", async () => {
    const dead = await startMockApi();
    const deadUrl = dead.url;
    await dead.close();
    const harness = await load({ apiUrl: deadUrl, bankId: BANK });

    const result = await harness.behavior.callAgentTool("hindsight_recall", { query: "q" });

    expect(isErrorResult(result)).toBe(true);
  });

  it("returns isError with a settings hint when apiUrl is empty", async () => {
    const harness = await load({ apiUrl: "", bankId: BANK });

    const result = await harness.behavior.callAgentTool("hindsight_recall", { query: "q" });

    expect(isErrorResult(result)).toBe(true);
    expect(textOf(result)).toContain("apiUrl");
    expect(mock.requests).toHaveLength(0);
  });
});

describe("hindsight_reflect", () => {
  it("POSTs to the reflect endpoint with budget low by default", async () => {
    mock.reply(() => ({ body: { text: "Ответ из памяти", based_on: { memories: [] } } }));
    const harness = await load({ apiUrl: mock.url, bankId: BANK, enableReflect: true });

    const result = await harness.behavior.callAgentTool("hindsight_reflect", { query: "что я решил" });

    expect(mock.requests[0].method).toBe("POST");
    expect(mock.requests[0].path).toBe(`/v1/default/banks/${BANK}/reflect`);
    expect(mock.requests[0].body).toEqual({ query: "что я решил", budget: "low" });
    expect(textOf(result)).toBe("Ответ из памяти");
  });

  it("stops waiting when the tool call is cancelled", async () => {
    mock.reply(() => ({ body: { text: "Поздний ответ" }, delayMs: 2000 }));
    const harness = await load({ apiUrl: mock.url, bankId: BANK, enableReflect: true });
    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), 50);
    const started = Date.now();

    const result = await harness.behavior.callAgentTool("hindsight_reflect", { query: "что я решил" }, { signal: cancel.signal });

    expect(Date.now() - started).toBeLessThan(1000);
    expect(isErrorResult(result)).toBe(true);
    expect(textOf(result)).toContain("отменён");
  });

  it("waits longer than timeoutMs: reflect is an LLM call and takes minutes", async () => {
    mock.reply(() => ({ body: { text: "Поздний ответ" }, delayMs: 300 }));
    const harness = await load({ apiUrl: mock.url, bankId: BANK, enableReflect: true, timeoutMs: 100 });

    const result = await harness.behavior.callAgentTool("hindsight_reflect", { query: "что я решил" });

    expect(isErrorResult(result)).toBe(false);
    expect(textOf(result)).toBe("Поздний ответ");
  });
});

describe("hindsight_retain", () => {
  it("POSTs one item with bb source tag, shared scope and thread/project ids before any configure call", async () => {
    mock.reply(() => ({ body: { success: true, bank_id: BANK, items_count: 1, async: true } }));
    const harness = await load({ apiUrl: mock.url, bankId: BANK, allowRetain: true });

    const result = await harness.behavior.callAgentTool("hindsight_retain", {
      content: "Заметка: купить кофе",
      context: "bb",
      tags: ["topic:shopping"],
    });

    expect(mock.requests[0].method).toBe("POST");
    expect(mock.requests[0].path).toBe(`/v1/default/banks/${BANK}/memories`);
    expect(mock.requests[0].body).toEqual({
      items: [
        {
          content: "Заметка: купить кофе",
          context: "bb",
          tags: ["topic:shopping", "source:bb"],
          document_id: expect.stringMatching(/^note:/),
          metadata: { harness: "unknown", thread_id: "thread-test", project_id: "project-test", card_id: expect.any(String) },
          observation_scopes: "shared",
          strategy: "conversation",
        },
      ],
      async: true,
    });
    expect(isErrorResult(result)).toBe(false);
    expect(textOf(result)).toBe(`Принято в банк ${BANK}: факты извлекаются в фоне.`);
  });

  it("keeps a note that only names a credential, not its value", async () => {
    mock.reply(() => ({ body: { success: true, bank_id: BANK, items_count: 1, async: true } }));
    const harness = await load({ apiUrl: mock.url, bankId: BANK, allowRetain: true });

    const result = await harness.behavior.callAgentTool("hindsight_retain", {
      content: "Доступ к X хранится в Env Catalog как TWITTER_AUTH_TOKEN и TWITTER_CT0; cookie auth_token берётся из браузера.",
    });

    expect(isErrorResult(result)).toBe(false);
    expect(mock.requests).toHaveLength(1);
  });

  it.each([
    ["OpenAI-style key", `sk-${"a".repeat(32)}`],
    ["GitHub token", `ghp_${"b".repeat(36)}`],
    ["AWS access key id", `AKIA${"C".repeat(16)}`],
    ["private key block", "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----"],
    ["bearer header", "Authorization: Bearer abcdefghijklmnop"],
    [
      "browser cookie export",
      '[ { "domain": ".x.com", "httpOnly": true, "name": "auth_token", "path": "/", "value": "0f3c9a1b7e2d4c6a8b0e1f2a3b4c5d6e7f8a9b0c" } ]',
    ],
    ["Cookie header", "Cookie: session=0f3c9a1b7e2d4c6a8b0e; ct0=abcdef0123456789abcdef"],
    ["JWT", `token eyJhbGciOiJIUzI1NiJ9.${"eyJzdWIiOiIxIn0"}.${"a".repeat(30)}`],
  ])("refuses %s without sending a request", async (_label, sample) => {
    const harness = await load({ apiUrl: mock.url, bankId: BANK, allowRetain: true });

    const result = await harness.behavior.callAgentTool("hindsight_retain", { content: `note ${sample}` });

    expect(isErrorResult(result)).toBe(true);
    expect(textOf(result)).not.toContain(sample);
    expect(mock.requests).toHaveLength(0);
  });

  it("returns isError on HTTP 503 without throwing", async () => {
    mock.reply(() => ({ status: 503, text: "unavailable" }));
    const harness = await load({ apiUrl: mock.url, bankId: BANK, allowRetain: true });

    const result = await harness.behavior.callAgentTool("hindsight_retain", { content: "обычная заметка" });

    expect(isErrorResult(result)).toBe(true);
    expect(textOf(result)).toContain("503");
  });
});

function configureFor(harness: FakePluginHarness, threadId: string, providerId: string) {
  return configureAgent(harness, { thread: { id: threadId }, provider: { id: providerId } });
}

describe("agent configuration", () => {
  it("selects every registered tool", async () => {
    const harness = await load({ apiUrl: mock.url, bankId: BANK, enableReflect: true, allowRetain: true });

    const cfg = await configureFor(harness, "t1", "pi-bolt");

    expect(cfg.tools.map((t) => t.name).sort()).toEqual(["hindsight_recall", "hindsight_reflect", "hindsight_retain"]);
  });

  it("tells the agent to recall at the start of a task and names only enabled tools", async () => {
    const harness = await load({ apiUrl: mock.url, bankId: BANK });

    const cfg = await configureFor(harness, "t1", "pi-bolt");

    expect(cfg.instructions).toContain("hindsight_recall");
    expect(cfg.instructions).not.toContain("hindsight_reflect");
    expect(cfg.instructions).not.toContain("hindsight_retain");
  });

  it("mentions reflect and retain, and the no-secrets rule, when they are enabled", async () => {
    const harness = await load({ apiUrl: mock.url, bankId: BANK, enableReflect: true, allowRetain: true });

    const cfg = await configureFor(harness, "t1", "pi-bolt");

    expect(cfg.instructions).toContain("hindsight_reflect");
    expect(cfg.instructions).toContain("hindsight_retain");
    expect(cfg.instructions).toMatch(/never store secrets/i);
  });

  it("writes the provider seen by configure into retain metadata, per thread", async () => {
    mock.reply(() => ({ body: { success: true, bank_id: BANK, items_count: 1 } }));
    const harness = await load({ apiUrl: mock.url, bankId: BANK, allowRetain: true });
    await configureFor(harness, "thread-pi", "pi-bolt");
    await configureFor(harness, "thread-claude", "claude-code");

    await harness.behavior.callAgentTool("hindsight_retain", { content: "a" }, { threadId: "thread-pi" });
    await harness.behavior.callAgentTool("hindsight_retain", { content: "b" }, { threadId: "thread-claude" });

    expect(mock.requests.map((r) => r.body.items[0].metadata.harness)).toEqual(["pi-bolt", "claude-code"]);
  });

  it("falls back to unknown for a thread configure never saw", async () => {
    mock.reply(() => ({ body: { success: true, bank_id: BANK, items_count: 1 } }));
    const harness = await load({ apiUrl: mock.url, bankId: BANK, allowRetain: true });
    await configureFor(harness, "thread-pi", "pi-bolt");

    await harness.behavior.callAgentTool("hindsight_retain", { content: "a" }, { threadId: "other-thread" });

    expect(mock.requests[0].body.items[0].metadata.harness).toBe("unknown");
  });

  it("keeps the thread-to-provider map bounded", async () => {
    mock.reply(() => ({ body: { success: true, bank_id: BANK, items_count: 1 } }));
    const harness = await load({ apiUrl: mock.url, bankId: BANK, allowRetain: true });
    for (let i = 0; i <= 1000; i++) await configureFor(harness, `t${i}`, "pi-bolt");

    await harness.behavior.callAgentTool("hindsight_retain", { content: "a" }, { threadId: "t0" });
    await harness.behavior.callAgentTool("hindsight_retain", { content: "b" }, { threadId: "t1000" });

    expect(mock.requests.map((r) => r.body.items[0].metadata.harness)).toEqual(["unknown", "pi-bolt"]);
  });
});
