import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { BANK, configureAgent, createLoader, queuedUs, startMockApi, updateOk, type MockApi } from "./helpers";

const loader = createLoader();
let mock: MockApi;

beforeEach(async () => {
  mock = await startMockApi();
});
afterEach(async () => {
  await loader.disposeAll();
  await mock.close();
});

const note = (i: number, chars = 590, id = `n${i}`) => ({
  id,
  text: `Запись ${i}: ${"я".repeat(chars - 12)}`,
  type: "world",
  metadata: { project_id: "project-1" },
});

/** Each recall request gets the next list; the last list repeats. */
function recallSequence(lists: Array<Array<ReturnType<typeof note>>>) {
  let n = 0;
  mock.reply(() => ({ body: { results: lists[Math.min(n++, lists.length - 1)], trace: {} } }));
}

function load(settings: Record<string, string | number | boolean> = {}, threads: unknown = updateOk) {
  return loader.load({ apiUrl: mock.url, bankId: BANK, autoRecall: true, ...settings }, { threads } as never);
}

const queueRow = async (harness: FakePluginHarness, id: string, threadId = "thread-1") => {
  if (threadId !== "thread-1") await configureAgent(harness, { thread: { id: threadId }, project: { id: "project-1" } });
  return harness.emitThreadEvent("message.queued", { entry: queuedUs(id, { threadId }) });
};

const blocks = (harness: FakePluginHarness) =>
  (harness.sdk.callsTo("threads.queuedMessages.update") as Array<[any]>).map(([args]) => args.input[1].text as string);

const shownIndexes = (block: string) => [...block.matchAll(/Запись (\d+):/g)].map((m) => Number(m[1]));
const logs = (harness: FakePluginHarness) => harness.logEntries.map((e) => e.message);

describe("auto-recall: the block has a ceiling", () => {
  it("keeps the whole block within 3000 characters and says how many notes were left out", async () => {
    recallSequence([Array.from({ length: 8 }, (_, i) => note(i))]);
    const harness = await load();

    await queueRow(harness, "q1");

    const [block] = blocks(harness);
    expect(block.length).toBeLessThanOrEqual(3000);
    const shown = shownIndexes(block);
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.length).toBeLessThan(8);
    expect(shown).toEqual(shown.map((_, i) => i)); // the best-ranked notes stay
    expect(block).toMatch(new RegExp(`- … ${8 - shown.length} more notes left out`));
    expect(block.match(/<\/hindsight-memory>/g)).toHaveLength(1);
    expect(block.trimEnd().endsWith("</hindsight-memory>")).toBe(true);
  });

  it("adds no left-out line when everything fits", async () => {
    recallSequence([[note(0, 100), note(1, 100)]]);
    const harness = await load();

    await queueRow(harness, "q1");

    expect(blocks(harness)[0]).not.toContain("left out");
  });

  it("logs how many notes were shown, repeated and left out", async () => {
    recallSequence([Array.from({ length: 8 }, (_, i) => note(i))]);
    const harness = await load();

    await queueRow(harness, "q1");

    const line = logs(harness).find((m) => m.startsWith("auto-recall: memory added"))!;
    expect(line).toMatch(/results=\d+ dropped=0 repeats=0 omitted=\d+/);
  });

  it("counts the source labels against the ceiling", async () => {
    const meta = { harness: "x".repeat(64), machine: "y".repeat(64), project_id: "p".repeat(64), thread_id: "t".repeat(64) };
    mock.reply(() => ({
      body: { results: Array.from({ length: 8 }, (_, i) => ({ ...note(i), metadata: meta })), trace: {} },
    }));
    const harness = await load({ showSources: true });
    await configureAgent(harness, { thread: { id: "thread-1" }, project: { id: meta.project_id } });

    await queueRow(harness, "q1");

    expect(blocks(harness)[0].length).toBeLessThanOrEqual(3000);
  });
});

describe("auto-recall: no repeats inside a thread", () => {
  it("does not add the same notes to the next message of the thread", async () => {
    recallSequence([[note(0, 100), note(1, 100)]]);
    const harness = await load();

    await queueRow(harness, "q1");
    await queueRow(harness, "q2");

    expect(harness.sdk.callsTo("threads.queuedMessages.update")).toHaveLength(1);
    expect(mock.requests).toHaveLength(2); // the recall itself still runs
    expect(harness.recheckCount).toBe(2); // and the second row is released
    expect(logs(harness).some((m) => m.startsWith("auto-recall: no new memory") && m.includes("repeats=2"))).toBe(true);
  });

  it("adds only the notes that are new", async () => {
    recallSequence([[note(0, 100)], [note(0, 100), note(1, 100)]]);
    const harness = await load();

    await queueRow(harness, "q1");
    await queueRow(harness, "q2");

    const [, second] = blocks(harness);
    expect(shownIndexes(second)).toEqual([1]);
  });

  it("keeps threads apart", async () => {
    recallSequence([[note(0, 100)]]);
    const harness = await load();

    await queueRow(harness, "q1", "thread-1");
    await queueRow(harness, "q2", "thread-2");

    expect(harness.sdk.callsTo("threads.queuedMessages.update")).toHaveLength(2);
  });

  it("shows again a note whose text changed under the same id", async () => {
    recallSequence([[note(0, 100)], [{ ...note(0, 100), text: "Запись 0: новый текст" }]]);
    const harness = await load();

    await queueRow(harness, "q1");
    await queueRow(harness, "q2");

    expect(blocks(harness)).toHaveLength(2);
    expect(blocks(harness)[1]).toContain("новый текст");
  });

  it("treats a note left out by the ceiling as not shown yet", async () => {
    recallSequence([Array.from({ length: 8 }, (_, i) => note(i))]);
    const harness = await load();

    await queueRow(harness, "q1");
    await queueRow(harness, "q2");

    const [first, second] = blocks(harness).map(shownIndexes);
    expect(second.some((i) => first.includes(i))).toBe(false);
    expect(second[0]).toBe(first.length);
  });

  it("does not count a note as shown when the row update failed", async () => {
    recallSequence([[note(0, 100)]]);
    let calls = 0;
    const harness = await load(
      {},
      {
        queuedMessages: {
          update: async () => {
            if (calls++ === 0) throw new Error("stale");
            return {};
          },
        },
      },
    );

    await queueRow(harness, "q1");
    await queueRow(harness, "q2");

    expect(harness.sdk.callsTo("threads.queuedMessages.update")).toHaveLength(2);
  });

  it("forgets a note after ten later blocks: context may have been compacted by then", async () => {
    const lists = [[note(0, 100)], ...Array.from({ length: 10 }, (_, i) => [note(100 + i, 100)]), [note(0, 100)]];
    recallSequence(lists);
    const harness = await load();

    for (let i = 0; i < lists.length; i++) await queueRow(harness, `q${i}`);

    const all = blocks(harness);
    expect(all).toHaveLength(12);
    expect(shownIndexes(all[11])).toEqual([0]);
  });

  it("still suppresses a note nine blocks later", async () => {
    const lists = [[note(0, 100)], ...Array.from({ length: 9 }, (_, i) => [note(100 + i, 100)]), [note(0, 100)]];
    recallSequence(lists);
    const harness = await load();

    for (let i = 0; i < lists.length; i++) await queueRow(harness, `q${i}`);

    expect(blocks(harness)).toHaveLength(10);
  });

  it("fills the block up to the limit with the notes that are new", async () => {
    const all = Array.from({ length: 10 }, (_, i) => note(i, 100));
    recallSequence([all.slice(0, 3), all]);
    const harness = await load();

    await queueRow(harness, "q1");
    await queueRow(harness, "q2");

    expect(shownIndexes(blocks(harness)[1])).toEqual([3, 4, 5, 6, 7, 8, 9]);
  });
});
