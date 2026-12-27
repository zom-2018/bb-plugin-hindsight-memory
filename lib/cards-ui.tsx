// The memory cards under the messages of a thread. What happened and where a card stands is
// decided on the server (lib/cards.ts); here it is only drawn.
import { useRealtime, useRealtimeConnectionState, useRpc, useSettings } from "@get-bb/plugin-sdk/app";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { cardsContract, MemoryCard } from "./cards-contract";

const POLL_MS = 10_000;
const NONE: readonly MemoryCard[] = [];

/** One list per thread, shared by all its messages: many are on screen, one asks. */
class ThreadCards {
  cards = NONE;
  private busy = false;
  private again = false;
  private readonly listeners = new Set<() => void>();

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  async load(ask: () => Promise<{ cards: MemoryCard[] }>) {
    if (this.busy) { this.again = true; return; }
    this.busy = true;
    try {
      do {
        this.again = false;
        this.cards = (await ask()).cards;
        for (const listener of this.listeners) listener();
      } while (this.again);
    } catch {
      // The plugin is reloading or bb is away: the next signal or reconnect asks again.
    } finally {
      this.busy = false;
    }
  }
}
const threads = new Map<string, ThreadCards>();

function storeOf(threadId: string): ThreadCards {
  let store = threads.get(threadId);
  if (!store) threads.set(threadId, (store = new ThreadCards()));
  return store;
}

/** bb draws a plugin's part above a message. The card belongs after it, so it goes to the end of the message's row. */
function BelowMessage({ children }: { children: ReactNode }) {
  const mark = useRef<HTMLSpanElement>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const row = mark.current?.closest("[data-timeline-row-id]");
    if (!row) return;
    const el = document.createElement("div");
    row.append(el);
    setHost(el);
    return () => el.remove();
  }, []);
  return (
    <>
      <span ref={mark} hidden />
      {host ? createPortal(children, host) : null}
    </>
  );
}

/** Long text shows its first lines and opens on click. */
function Clamped({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 280 || text.split("\n").length > 4;
  return (
    <div className="min-w-0">
      <div className={`whitespace-pre-wrap break-words ${long && !open ? "line-clamp-3" : ""}`}>{text}</div>
      {long ? (
        <button type="button" aria-expanded={open} className="cursor-pointer text-xs text-muted-foreground underline-offset-2 hover:underline" onClick={() => setOpen(!open)}>
          {open ? "Свернуть" : "Показать полностью"}
        </button>
      ) : null}
    </div>
  );
}

function resultLabel({ write, status, items }: MemoryCard): string {
  if (status === "failed") return write ? "Не сохранено: память не ответила или вернула ошибку" : "Память не ответила";
  if (status === "pending") return "Отправлено, память выделяет факты…";
  if (items.length === 0) return write ? "Память не нашла здесь ничего нового" : "Ничего подходящего не нашлось";
  return `${write ? "Сохранено" : "Получено"}: ${items.length}`;
}

/** Closed until clicked: the line says what happened and how much came back. */
function CardView({ card }: { card: MemoryCard }) {
  const [open, setOpen] = useState(false);
  const failed = card.status === "failed" ? "text-destructive" : "text-muted-foreground";
  return (
    <section aria-label={card.title} data-memory-card={card.write ? "write" : "read"} className="my-1.5 w-full rounded-lg border bg-card text-sm text-foreground">
      <button type="button" aria-expanded={open} className="flex w-full cursor-pointer items-baseline gap-x-2 rounded-lg px-3 py-2 text-left" onClick={() => setOpen(!open)}>
        <span aria-hidden className={`text-xs text-muted-foreground transition-transform motion-reduce:transition-none ${open ? "rotate-90" : ""}`}>›</span>
        <span className="min-w-0 truncate font-medium">{card.title}</span>
        <span role="status" className={`min-w-0 truncate text-xs ${failed}`}>{resultLabel(card)}</span>
        <time className="ml-auto shrink-0 text-xs text-muted-foreground" dateTime={new Date(card.at).toISOString()}>
          {new Date(card.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
        </time>
      </button>
      {open ? (
        <div className="flex flex-col gap-2 px-3 pb-2.5">
          {card.note ? <div className="text-xs text-muted-foreground">{card.note}</div> : null}
          <div>
            <div className="text-xs text-muted-foreground">{card.write ? "Отправлено" : "Запрос"}</div>
            <Clamped text={card.request} />
          </div>
          {card.items.length > 0 ? (
            <div>
              <div className="text-xs text-muted-foreground">{card.write ? "Сохранено" : "Получено"}</div>
              <ul className="mt-1 flex list-disc flex-col gap-1.5 pl-4">
                {card.items.map((text, i) => <li key={i}><Clamped text={text} /></li>)}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/** Hidden cards are still recorded: switched on again, they show what happened meanwhile. */
export function MemoryCards(props: { threadId: string; messageSeq: number }) {
  const { values, isLoading } = useSettings();
  return isLoading || values?.showCards === false ? null : <ThreadMemoryCards {...props} />;
}

function ThreadMemoryCards({ threadId, messageSeq }: { threadId: string; messageSeq: number }) {
  const rpc = useRpc<typeof cardsContract>();
  const connection = useRealtimeConnectionState();
  const store = storeOf(threadId);
  const cards = useSyncExternalStore(store.subscribe, () => store.cards);
  const ask = useRef(() => {});
  ask.current = () => void store.load(() => rpc.call("memoryCards", { threadId }));

  useRealtime("memory-card", (payload) => {
    if (payload && typeof payload === "object" && "threadId" in payload && payload.threadId === threadId) ask.current();
  });
  // Also asks when a new message comes: a card made before it finds its place only then.
  useEffect(() => { ask.current(); }, [threadId, messageSeq, connection]);

  const own = cards.filter((c) => c.anchorSeq === messageSeq);
  const waiting = own.some((c) => c.status === "pending");
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => ask.current(), POLL_MS);
    return () => clearInterval(timer);
  }, [waiting]);

  if (own.length === 0) return null;
  return <BelowMessage>{own.map((card) => <CardView key={card.id} card={card} />)}</BelowMessage>;
}
