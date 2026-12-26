import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import {
  BANK,
  createLoader,
  dispatchCtx,
  finishTurn,
  idleThread,
  queuedUs,
  runHook,
  startMockApi,
  textBlock,
  updateOk,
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

const load = (settings: Record<string, string | number | boolean> = {}) =>
  loader.load({ apiUrl: mock.url, bankId: BANK, autoRecall: true, ...settings }, { threads: updateOk } as never);

type Note = { id: string; text: string; reranker?: number; project?: string | null; thread?: string; sources?: string[] };

const provenance = (project: string, thread?: string) => ({ project_id: project, ...(thread ? { thread_id: thread } : {}) });

function reply(notes: Note[], sourceProjects: Record<string, string> = {}, sourceThreads: Record<string, string> = {}) {
  mock.reply((r) =>
    r.path.endsWith("/memories/recall")
      ? {
          body: {
            results: notes.map((n) => ({
              id: n.id,
              text: `${n.text}: подробности о настройке резервного копирования базы`,
              type: n.sources ? "observation" : "world",
              ...(n.reranker === undefined ? {} : { scores: { final: n.reranker, reranker: n.reranker } }),
              ...(n.sources || n.project === null ? {} : { metadata: provenance(n.project ?? "project-1", n.thread) }),
              ...(n.sources ? { source_fact_ids: n.sources } : {}),
            })),
            source_facts: Object.fromEntries(
              Object.entries(sourceProjects).map(([id, project]) => [id, { id, text: "src", metadata: provenance(project, sourceThreads[id]) }]),
            ),
            trace: {},
          },
        }
      : { body: {} },
  );
}

/** Runs one user message through the hook and the queue, as bb does. */
async function send(harness: FakePluginHarness, text: string, thread = idleThread()) {
  await runHook(harness, dispatchCtx({ thread, input: { blocks: [textBlock(text)], text } }));
  await harness.emitThreadEvent("message.queued", {
    entry: queuedUs("q-" + text.length + "-" + mock.requests.length, { content: [textBlock(text)] }),
  });
}

const recallBody = () => mock.requests.filter((r) => r.path.endsWith("/memories/recall")).at(-1)!.body;
const block = (harness: FakePluginHarness) => {
  const calls = harness.sdk.callsTo("threads.queuedMessages.update") as Array<[any]>;
  return calls.length === 0 ? null : (calls.at(-1)![0].input.at(-1).text as string);
};

describe("auto-recall: secrets and provenance", () => {
  it("does not search when a user supplies a 2FA seed", async () => {
    reply([]);
    const harness = await load();
    const text = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP\nнастрой вход, пожалуйста";

    const decision = await runHook(harness, dispatchCtx({ input: { blocks: [textBlock(text)], text } }));
    await send(harness, text);

    expect(decision).toEqual({ action: "proceed" });
    expect(mock.requests).toEqual([]);
  });

  it("keeps notes of the project, summaries of its facts and unscoped notes that score high; drops foreign notes and secrets", async () => {
    reply([
      { id: "local", text: "Дамп проверяют через pg_restore", project: "project-1" },
      { id: "foreign", text: "Дамп чужого проекта", project: "proj-other", reranker: 0.99 },
      { id: "unknown", text: "Дамп без происхождения", project: null, reranker: 0.99 },
      { id: "past", text: "Ветка не слита. Позже ветка слита", sources: ["old", "now"], reranker: 0.99 },
      { id: "secret", text: "Пароль для входа: `NotARealPassword12345`.", project: "project-1" },
    ], { old: "project-1", now: "project-1" });
    const harness = await load();

    await send(harness, "Помоги настроить резервное копирование базы Hindsight");

    const shown = block(harness)!;
    for (const good of ["Дамп проверяют через pg_restore", "Дамп без происхождения", "Ветка не слита"]) {
      expect(shown).toContain(good);
    }
    for (const bad of ["Дамп чужого проекта", "NotARealPassword12345"]) {
      expect(shown).not.toContain(bad);
    }
  });
});

describe("auto-recall: short messages get the thread's context", () => {
  it("adds the thread title and the end of the last answer to a short message", async () => {
    reply([]);
    const harness = await load();
    await finishTurn(harness, "Замер Wi-Fi идёт в фоне, приём NucBox 190 Мбит/с", idleThread({ title: "Диагностика Wi-Fi" }));

    await send(harness, "я выключил уже", idleThread({ title: "Диагностика Wi-Fi" }));

    expect(recallBody().query).toBe("Диагностика Wi-Fi\nЗамер Wi-Fi идёт в фоне, приём NucBox 190 Мбит/с\nя выключил уже");
  });

  it("keeps a long message as it is", async () => {
    reply([]);
    const harness = await load();
    await finishTurn(harness, "прошлый ответ", idleThread({ title: "Диагностика Wi-Fi" }));
    const text = "Удали ap0 сейчас, стенд не нужен, и проверь задержку под нагрузкой";

    await send(harness, text, idleThread({ title: "Диагностика Wi-Fi" }));

    expect(recallBody().query).toBe(text);
  });

  it("keeps the user text whole and cuts the context when the query would pass 500 characters", async () => {
    reply([]);
    const harness = await load();
    await finishTurn(harness, "ы".repeat(2000), idleThread({ title: "т".repeat(300) }));

    await send(harness, "Продолжай", idleThread({ title: "т".repeat(300) }));

    const query = recallBody().query as string;
    expect(query.length).toBe(500);
    expect(query.endsWith("\nПродолжай")).toBe(true);
  });

  it("asks for source facts even when sources are not shown, to know each note's project", async () => {
    reply([]);
    const harness = await load();

    await send(harness, "Помоги настроить резервное копирование базы Hindsight");

    expect(recallBody()).toMatchObject({ include: { source_facts: {} } });
  });
});

describe("auto-recall: relevance floor and project", () => {
  const text = "Помоги настроить резервное копирование базы Hindsight";

  it("drops notes scored far below the best note of the same search", async () => {
    reply([
      { id: "a", text: "Дампы лежат в /opt/hindsight/backups", reranker: 0.9 },
      { id: "b", text: "Merge остановлен.", reranker: 0.12 },
    ]);
    const harness = await load();

    await send(harness, text);

    expect(block(harness)).toContain("Дампы лежат в /opt/hindsight/backups");
    expect(block(harness)).not.toContain("Merge остановлен.");
  });

  it("without a decision model drops even the best note when its own score is low", async () => {
    reply([{ id: "a", text: "Merge остановлен.", reranker: 0.12 }]);
    const harness = await load();

    await send(harness, text);

    expect(block(harness)).toBeNull();
  });

  it("keeps a note that has no reranker score", async () => {
    reply([{ id: "a", text: "Заметка без оценки" }]);
    const harness = await load();

    await send(harness, text);

    expect(block(harness)).toContain("Заметка без оценки");
  });

  it("never admits a foreign note based on score, nor an unscoped one below half of the best", async () => {
    reply([
      { id: "same", text: "Своя заметка 0.4", reranker: 0.4, project: "project-1" },
      { id: "weak", text: "Чужая заметка 0.4", reranker: 0.4, project: "proj-other" },
      { id: "strong", text: "Чужая заметка 0.7", reranker: 0.7, project: "proj-other" },
      { id: "nobody", text: "Ничья заметка 0.3", project: null, reranker: 0.3 },
    ]);
    const harness = await load();

    await send(harness, text);

    const shown = block(harness)!;
    expect(shown).toContain("Своя заметка 0.4");
    expect(shown).not.toContain("Чужая заметка 0.7");
    expect(shown).not.toContain("Ничья заметка 0.3");
    expect(shown).not.toContain("Чужая заметка 0.4");
  });

  it("reads an observation's project from its source facts", async () => {
    reply(
      [
        { id: "o-mixed", text: "Наблюдение и своё, и чужое", reranker: 0.4, sources: ["f1", "f2"] },
        { id: "o-other", text: "Наблюдение только чужое", reranker: 0.4, sources: ["f3"] },
        { id: "o-same", text: "Наблюдение только своё", reranker: 0.4, sources: ["f2"] },
        { id: "o-all", text: "Наблюдение из двух своих фактов", reranker: 0.4, sources: ["f2", "f4"] },
        { id: "o-gap", text: "Наблюдение с неизвестным источником", reranker: 0.4, sources: ["f2", "f9"] },
      ],
      { f1: "proj-other", f2: "project-1", f3: "proj-other", f4: "project-1" },
    );
    const harness = await load();

    await send(harness, text);

    expect(block(harness)).toContain("Наблюдение только своё");
    expect(block(harness)).toContain("Наблюдение из двух своих фактов");
    expect(block(harness)).not.toContain("Наблюдение с неизвестным источником");
    expect(block(harness)).not.toContain("Наблюдение и своё, и чужое");
    expect(block(harness)).not.toContain("Наблюдение только чужое");
  });

  it("adds no block and logs the drop when every note is below the floor", async () => {
    reply([{ id: "b", text: "Merge остановлен.", reranker: 0.1 }]);
    const harness = await load();

    await send(harness, text);

    expect(block(harness)).toBeNull();
    const line = harness.logEntries.map((e) => e.message).find((m) => m.startsWith("auto-recall: no new memory"))!;
    expect(line).toMatch(/useless=1/);
  });
});

describe("auto-recall: a one-line observation gets its context", () => {
  const text = "Помоги настроить резервное копирование базы Hindsight";
  function replyWith(results: unknown[], facts: Record<string, string>) {
    mock.reply((r) =>
      r.path.endsWith("/memories/recall")
        ? { body: { results, source_facts: Object.fromEntries(Object.entries(facts).map(([id, t]) => [id, { id, text: t, metadata: { project_id: "project-1" } }])), trace: {} } }
        : { body: {} },
    );
  }

  it("adds the source fact to a short observation", async () => {
    replyWith(
      [{ id: "o1", text: "Merge остановлен.", type: "observation", source_fact_ids: ["f2"], scores: { final: 0.9, reranker: 0.9 } }],
      { f2: "MR !24 в readyline остаётся Draft, auto-merge выключен до ревью владельца" },
    );
    const harness = await load();

    await send(harness, text);

    expect(block(harness)).toContain("- [observation] Merge остановлен. (контекст: MR !24 в readyline остаётся Draft, auto-merge выключен до ревью владельца)");
  });

  it("leaves a long observation as it is", async () => {
    const long = "Бэкап базы Hindsight делается ручным pg_dump в /opt/hindsight/backups раз в сутки";
    replyWith([{ id: "o1", text: long, type: "observation", source_fact_ids: ["f1"], scores: { final: 0.9, reranker: 0.9 } }], { f1: "другой текст" });
    const harness = await load();

    await send(harness, text);

    expect(block(harness)).toContain(`- [observation] ${long}\n`);
  });

  it("asks a short observation with no source text for half of the best score", async () => {
    replyWith(
      [
        { id: "o1", text: "Port-forward'ы погашены.", type: "observation", metadata: { project_id: "project-1" }, scores: { final: 0.25, reranker: 0.25 } },
        { id: "o2", text: "Бэкап делает pg_dump.", type: "observation", metadata: { project_id: "project-1" }, scores: { final: 0.55, reranker: 0.55 } },
      ],
      {},
    );
    const harness = await load();

    await send(harness, text);

    expect(block(harness)).not.toContain("Port-forward'ы погашены.");
    expect(block(harness)).toContain("Бэкап делает pg_dump.");
  });
});


describe("auto-recall and auto-retain thresholds are settings", () => {
  const text = "Помоги настроить резервное копирование базы Hindsight";

  it("applies a new reranker floor at once, without a reload", async () => {
    reply([
      { id: "a", text: "Дампы лежат в /opt/hindsight/backups", reranker: 0.9 },
      { id: "b", text: "Merge остановлен.", reranker: 0.4 },
    ]);
    const harness = await load();
    await harness.setSettings({ minReranker: 0.5 });

    await send(harness, text);

    expect(block(harness)).toContain("Дампы лежат");
    expect(block(harness)).not.toContain("Merge остановлен.");
  });

  it("uses the floor for a bare one-line observation from the settings", async () => {
    mock.reply((r) =>
      r.path.endsWith("/memories/recall")
        ? { body: { results: [{ id: "o1", text: "Port-forward'ы погашены.", type: "observation", metadata: { project_id: "project-1" }, scores: { final: 0.4, reranker: 0.4 } }], trace: {} } }
        : { body: {} },
    );
    const harness = await load({ minRerankerShortNote: 0.35 });

    await send(harness, text);

    expect(block(harness)).toContain("Port-forward'ы погашены.");
  });

  it("uses the floor for a note with no project from the settings", async () => {
    reply([{ id: "n", text: "Ничья заметка 0.6", project: null, reranker: 0.6 }]);
    const harness = await load({ minRerankerNoProject: 0.5 });

    await send(harness, text);

    expect(block(harness)).toContain("Ничья заметка 0.6");
  });

  it("uses the short-query length from the settings", async () => {
    reply([]);
    const harness = await load({ shortQueryChars: 10 });
    await finishTurn(harness, "прошлый ответ", idleThread({ title: "Диагностика Wi-Fi" }));

    await send(harness, "я выключил уже", idleThread({ title: "Диагностика Wi-Fi" }));

    expect(recallBody().query).toBe("я выключил уже");
  });

  it("uses the minimum follow-up answer length from the settings", async () => {
    mock.reply(() => ({ body: { success: true, bank_id: BANK, items_count: 1, async: true } }));
    const harness = await load({ autoRecall: false, autoRetain: true, minFollowUpChars: 10 });
    await harness.emitThreadEvent("thread.active", { thread: idleThread({ status: "active" }) });

    await finishTurn(harness, "Замер идёт в фоне, около 8 минут.");

    expect(mock.requests).toHaveLength(1);
  });
});

describe("auto-recall: a short message takes notes of its own project only", () => {
  const notes: Note[] = [
    { id: "same", text: "Своя заметка проекта", reranker: 0.9, project: "project-1" },
    { id: "other", text: "Чужая заметка 0.99", reranker: 0.99, project: "proj-other" },
    { id: "none", text: "Ничья заметка 0.99", project: null, reranker: 0.99 },
  ];

  it("drops notes of another project and with no project, however high they score", async () => {
    reply(notes);
    const harness = await load();

    await send(harness, "не открывается");

    const shown = block(harness)!;
    expect(shown).toContain("Своя заметка проекта");
    expect(shown).not.toContain("Чужая заметка 0.99");
    expect(shown).not.toContain("Ничья заметка 0.99");
  });

  it("a long message also takes a note with no project that scores high, never one of another project", async () => {
    reply(notes);
    const harness = await load();

    await send(harness, "Помоги настроить резервное копирование базы Hindsight");

    expect(block(harness)).not.toContain("Чужая заметка 0.99");
    expect(block(harness)).toContain("Ничья заметка 0.99");
  });
});

describe("auto-recall: notes the thread itself produced are left out", () => {
  const text = "Помоги настроить резервное копирование базы Hindsight";

  it("drops a fact of this thread and keeps one of another thread of the project", async () => {
    reply([
      { id: "mine", text: "Заметка этого треда", reranker: 0.9, thread: "thread-1" },
      { id: "sibling", text: "Заметка соседнего треда", reranker: 0.9, thread: "thread-2" },
    ]);
    const harness = await load();

    await send(harness, text);

    expect(block(harness)).toContain("Заметка соседнего треда");
    expect(block(harness)).not.toContain("Заметка этого треда");
  });

  it("drops a summary built only from this thread, keeps one that also draws on another thread", async () => {
    reply(
      [
        { id: "o-mine", text: "Сводка только этого треда", reranker: 0.9, sources: ["a", "b"] },
        { id: "o-both", text: "Сводка двух тредов", reranker: 0.9, sources: ["a", "c"] },
      ],
      { a: "project-1", b: "project-1", c: "project-1" },
      { a: "thread-1", b: "thread-1", c: "thread-2" },
    );
    const harness = await load();

    await send(harness, text);

    expect(block(harness)).toContain("Сводка двух тредов");
    expect(block(harness)).not.toContain("Сводка только этого треда");
  });
});
