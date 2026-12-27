// Memory cards: every read from the bank and every write to it, shown in the thread.
//
// bb has no call that adds a row to a timeline, so a card is a record of ours that the app draws
// under a message (app.tsx). Here is what happened and which message it belongs to. Cards never
// reach the model. They hold only text that already passed the secret guard on its way.
import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { cardsContract, type MemoryCard } from "./cards-contract";
import { callBank, withClient, type HindsightConnection } from "./hindsight-client";
import { errorFields, kv } from "./log";

const MAX_CARDS = 200; // shortcut: only the newest cards of a thread are shown, page them when a thread needs more
const MAX_STORED_CHARS = 16_000; // a whole turn, to tell its facts from those of earlier turns
const MAX_REQUEST_CHARS = 4000;
// The server takes a grown thread's last chunk apart again, so a turn's card also gets facts of earlier turns.
// Measured on 27 facts of 4 turns: own facts share 0.53-1.0 of their words with the turn, the others 0-0.35.
const MIN_SHARED_WORDS = 0.45;
const MAX_ITEM_CHARS = 2000;
const MAX_ITEMS = 50;
const KEEP_MS = 90 * 86_400_000;
const ASK_TIMEOUT_MS = 4000;
const SAVE_STARTS_MS = 5000; // the server may start a save before its card is written
const CHANNEL = "memory-card";

type Message = { messageSeq: number; role: "user" | "assistant" };
/** The messages of a thread at one moment. */
export interface Head { items: readonly Message[]; maxSeq: number }
/** `next-user`: the message about to be sent. `here`: the one the agent is working on. `answer`: the last answer. */
type Place = "next-user" | "here" | "answer";
type Shown = Pick<MemoryCard, "title" | "request"> & Partial<Pick<MemoryCard, "items" | "note" | "status">>;
type Row = { id: string; thread_id: string; at: number; after_seq: number; anchor_seq: number | null; data: string };
type Data = Omit<MemoryCard, "id" | "at" | "anchorSeq"> & { operationId?: string; documentId?: string };

const last = (head: Head, role: Message["role"], upTo = Infinity) =>
  head.items.filter((m) => m.role === role && m.messageSeq <= upTo).at(-1)?.messageSeq ?? 0;

const wordsOf = (text: string) => new Set((text.toLowerCase().match(/[a-zа-яё0-9]{5,}/g) ?? []).map((w) => w.slice(0, 5)));

/** Whether a fact was taken from this text, by the words of its first part (before "| When: ..."). */
export function isFrom(fact: string, text: string): boolean {
  const words = [...wordsOf(fact.split(" | ")[0])];
  const own = wordsOf(text);
  return words.length === 0 || words.filter((w) => own.has(w)).length / words.length >= MIN_SHARED_WORDS;
}

export class Cards {
  private readonly db;
  /** thread -> its newest event when the running turn began. Answers after it are folded away later. */
  private readonly turnStart = new Map<string, number>();

  constructor(private readonly bb: BbPluginApi, private readonly conn: () => HindsightConnection) {
    this.db = bb.storage.database();
    bb.storage.migrate(this.db, [
      `CREATE TABLE cards (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, at INTEGER NOT NULL, after_seq INTEGER NOT NULL, anchor_seq INTEGER, data TEXT NOT NULL);
       CREATE INDEX cards_thread ON cards (thread_id, at)`,
    ]);
    this.db.prepare("DELETE FROM cards WHERE at < ?").run(Date.now() - KEEP_MS);
    bb.events.on("thread.active", async ({ thread }) => {
      const head = await this.head(thread.id);
      if (head) this.turnStart.set(thread.id, head.maxSeq);
    });
    bb.events.on("thread.idle", ({ thread }) => void this.turnStart.delete(thread.id));
    bb.rpc.register(cardsContract, { memoryCards: async ({ threadId }) => ({ cards: await this.list(threadId) }) });
  }

  /** Ask before the work starts when the card is for the next message: by the end it may be there already. */
  async head(threadId: string): Promise<Head | null> {
    try {
      return await this.bb.sdk.threads.conversationOutline({ threadId });
    } catch (err) {
      this.bb.log.debug(`cards: no outline ${kv({ thread: threadId, ...errorFields(err) })}`);
      return null;
    }
  }

  private anchor(threadId: string, place: Place, head: Head): number | null {
    if (place === "next-user") return null;
    if (place === "answer") return last(head, "assistant") || last(head, "user") || null;
    return Math.max(last(head, "user"), last(head, "assistant", this.turnStart.get(threadId) ?? 0)) || null;
  }

  async read(threadId: string, place: Place, shown: Shown, before?: Promise<Head | null>): Promise<void> {
    await this.add(randomUUID(), threadId, place, { write: false, items: [], note: "", status: "done", ...shown }, before);
  }

  /** Runs a retain with the card's id in the facts' metadata, so the facts can be found once the server has them. */
  async write<T extends { operation_id?: string | null }>(
    threadId: string, place: Place, shown: Shown, document: string | undefined, retain: (metadata: { card_id: string }, documentId: string) => Promise<T>,
  ): Promise<T> {
    const id = randomUUID();
    const documentId = document ?? `note:${id}`; // a note of its own, named so that its facts can be listed
    const add = (data: Partial<Data>) => this.add(id, threadId, place, { write: true, items: [], note: "", status: "pending", ...shown, ...data });
    try {
      const value = await retain({ card_id: id }, documentId);
      await add({ operationId: value.operation_id ?? undefined, documentId });
      return value;
    } catch (err) {
      await add({ status: "failed" });
      throw err;
    }
  }

  /** A card is a by-product: a failure here must not fail the recall or the retain. */
  private async add(id: string, threadId: string, place: Place, data: Data, before?: Promise<Head | null>) {
    try {
      const head = (await (before ?? this.head(threadId))) ?? { items: [], maxSeq: 0 };
      const cut = { ...data, request: data.request.slice(0, MAX_STORED_CHARS), items: data.items.slice(0, MAX_ITEMS).map((t) => t.slice(0, MAX_ITEM_CHARS)) };
      this.db.prepare("INSERT INTO cards (id, thread_id, at, after_seq, anchor_seq, data) VALUES (?, ?, ?, ?, ?, ?)")
        .run(id, threadId, Date.now(), head.maxSeq, this.anchor(threadId, place, head), JSON.stringify(cut));
      this.bb.realtime.publish(CHANNEL, { threadId });
    } catch (err) {
      this.bb.log.warn(`cards: not saved ${kv({ thread: threadId, ...errorFields(err) })}`);
    }
  }

  private async list(threadId: string): Promise<MemoryCard[]> {
    const rows = (this.db.prepare("SELECT * FROM cards WHERE thread_id = ? ORDER BY at DESC, rowid DESC LIMIT ?").all(threadId, MAX_CARDS) as Row[]).reverse();
    const head = rows.some((r) => r.anchor_seq === null) ? await this.head(threadId) : null;
    return Promise.all(rows.map(async (row) => {
      if (row.anchor_seq === null && head) {
        row.anchor_seq = head.items.find((m) => m.role === "user" && m.messageSeq > row.after_seq)?.messageSeq ?? null;
        if (row.anchor_seq !== null) this.db.prepare("UPDATE cards SET anchor_seq = ? WHERE id = ?").run(row.anchor_seq, row.id);
      }
      const { operationId, documentId, ...data } = await this.settle(row);
      return { id: row.id, at: row.at, anchorSeq: row.anchor_seq, ...data, request: data.request.slice(0, MAX_REQUEST_CHARS) };
    }));
  }

  /** How the server's own save of a session turn went: the first save of its document after the card. */
  private async sessionSave(conn: HindsightConnection, documentId: string | undefined, at: number): Promise<string | undefined> {
    const { operations } = await callBank<{ operations: Array<{ document_id: string | null; status: string; created_at: string }> }>(conn, "operations?type=batch_retain&limit=100");
    const later = operations.filter((o) => Date.parse(o.created_at) > at - SAVE_STARTS_MS); // newest first
    // All 100 are newer than the card: its save is further back, so it is long over.
    return later.length === 100 ? "completed" : later.filter((o) => o.document_id === documentId).at(-1)?.status;
  }

  /** The server takes the facts out of a saved text later. Once it is done, the card keeps them. */
  private async settle(row: Row): Promise<Data> {
    const data = JSON.parse(row.data) as Data;
    if (data.status !== "pending") return data;
    try {
      const conn = { ...this.conn(), timeoutMs: ASK_TIMEOUT_MS };
      const status = data.operationId
        ? (await callBank<{ status?: string }>(conn, `operations/${encodeURIComponent(data.operationId)}`)).status
        : await this.sessionSave(conn, data.documentId, row.at);
      if (status === "failed" || status === "cancelled" || status === "not_found") data.status = "failed";
      if (status === "completed") {
        const facts = await withClient(conn, (client, signal) =>
          client.listMemories(conn.bankId, { documentId: data.documentId, timeField: "created_at", startDate: new Date(row.at - 60_000).toISOString(), limit: 200, signal }));
        const all = (facts.items as Array<{ text: string; metadata?: { card_id?: string } | null }>)
          .filter((f) => f.metadata?.card_id === row.id).map((f) => f.text.slice(0, MAX_ITEM_CHARS));
        data.items = data.documentId === row.thread_id ? all.filter((fact) => isFrom(fact, data.request)) : all;
        if (all.length > data.items.length) data.note = `Ещё фактов: ${all.length - data.items.length}. Похоже, они из прошлых реплик: сервер перечитал их вместе с этой`;
        data.status = "done";
      }
      if (data.status !== "pending") this.db.prepare("UPDATE cards SET data = ? WHERE id = ?").run(JSON.stringify(data), row.id);
    } catch (err) {
      this.bb.log.debug(`cards: facts not read ${kv({ thread: row.thread_id, ...errorFields(err) })}`);
    }
    return data;
  }
}
