import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createFakePluginHost,
  makeMessageDispatchHookContext,
  makePluginAgentConfigurationContext,
  makeQueueEntry,
  makeThreadResponse,
  type CreateFakePluginHostOptions,
  type FakePluginHarness,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../server";

export interface Recorded {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: any;
}
export interface Reply {
  status?: number;
  body?: unknown;
  text?: string;
  delayMs?: number;
}
export interface MockApi {
  url: string;
  requests: Recorded[];
  /** Requests being answered right now, and the most there ever were at once. */
  inFlight: () => number;
  peakInFlight: () => number;
  reply: (fn: (r: Recorded) => Reply) => void;
  close: () => Promise<void>;
}

export const BANK = "test-bank";

// Local HTTP stand-in for the Hindsight API. Tests never touch a live server.
export async function startMockApi(): Promise<MockApi> {
  const requests: Recorded[] = [];
  let responder: (r: Recorded) => Reply = () => ({ status: 200, body: {} });
  let inFlight = 0;
  let peak = 0;
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", async () => {
      const rec: Recorded = {
        method: req.method ?? "",
        path: req.url ?? "",
        headers: req.headers,
        body: raw ? JSON.parse(raw) : undefined,
      };
      requests.push(rec);
      inFlight++;
      peak = Math.max(peak, inFlight);
      try {
        const out = responder(rec);
        if (out.delayMs) await new Promise((r) => setTimeout(r, out.delayMs));
        if (res.destroyed) return;
        res.writeHead(out.status ?? 200, { "content-type": "application/json" });
        res.end(out.text ?? JSON.stringify(out.body ?? {}));
      } finally {
        inFlight--;
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    inFlight: () => inFlight,
    peakInFlight: () => peak,
    reply: (fn) => {
      responder = fn;
    },
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

export type ToolResult = string | { content: Array<{ type: string; text?: string }>; isError?: boolean };

export function textOf(result: ToolResult): string {
  if (typeof result === "string") return result;
  return result.content.map((part) => part.text ?? "").join("");
}

export function isErrorResult(result: ToolResult): boolean {
  return typeof result !== "string" && result.isError === true;
}

/** Loads the plugin on a fake host and disposes every host it created. */
export function createLoader() {
  const harnesses: FakePluginHarness[] = [];
  return {
    async load(
      settings: Record<string, string | number | boolean>,
      sdk?: CreateFakePluginHostOptions["sdk"],
    ): Promise<FakePluginHarness> {
      const { bb, harness } = createFakePluginHost({ pluginId: "hindsight-memory", settings, sdk });
      harnesses.push(harness);
      await plugin(bb);
      if (settings.autoRecall) await configureAgent(harness, { thread: { id: "thread-1" }, project: { id: "project-1" } });
      return harness;
    },
    async disposeAll() {
      for (const harness of harnesses.splice(0)) await harness.lifecycle.dispose();
    },
  };
}

export function configureAgent(harness: FakePluginHarness, context: Parameters<typeof makePluginAgentConfigurationContext>[0]) {
  return harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext(context));
}

export const PLUGIN = "hindsight-memory";
export const USER_TEXT = "Помоги настроить резервное копирование базы Hindsight";
export const waitOnUs = { kind: "plugin" as const, pluginId: PLUGIN, reason: "Загружаю память Hindsight" };

export const textBlock = (text: string, visibility?: "agent-only") => ({
  type: "text" as const,
  text,
  mentions: [],
  ...(visibility ? { visibility } : {}),
});

export function dispatchCtx(overrides: Parameters<typeof makeMessageDispatchHookContext>[0] = {}) {
  const text = USER_TEXT;
  return makeMessageDispatchHookContext({
    initiator: "user",
    attempt: "start-turn",
    input: { blocks: [textBlock(text)], text },
    ...overrides,
  });
}

export function runHook(harness: FakePluginHarness, ctx: ReturnType<typeof dispatchCtx>) {
  const handler = harness.registrations.hooks["message.dispatch"];
  if (!handler) throw new Error("message.dispatch hook not registered");
  return handler(ctx);
}

export function queuedUs(id = "q1", extra: Parameters<typeof makeQueueEntry>[0] = {}) {
  return makeQueueEntry({
    id,
    threadId: "thread-1",
    updatedAt: 7,
    content: [textBlock(USER_TEXT)],
    waitingOn: waitOnUs,
    ...extra,
  });
}

/** What one auto-retain request saved, as "User: ..." and "Assistant: ..." blocks. */
export const said = (request: { body: any }): string =>
  request.body.messages.map((m: { role: string; content: string }) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`).join("\n\n");

export const updateOk = { queuedMessages: { update: async () => ({}) } };


export const idleThread = (overrides: Parameters<typeof makeThreadResponse>[0] = {}) =>
  makeThreadResponse({ id: "thread-1", status: "idle", providerId: "pi-bolt", title: "Backup talk", ...overrides });

export async function finishTurn(harness: FakePluginHarness, assistant: string | null, thread = idleThread()) {
  return harness.emitThreadEvent("thread.idle", { thread, lastAssistantText: assistant });
}

