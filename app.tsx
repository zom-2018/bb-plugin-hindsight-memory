import { definePluginApp, useRealtime, useRealtimeConnectionState, useSdk } from "@get-bb/plugin-sdk/app";
import { useEffect, useState } from "react";
import { MemoryCards } from "./lib/cards-ui";

function StartupWarning({ threadId }: { threadId: string }) {
  const sdk = useSdk();
  const connection = useRealtimeConnectionState();
  const [missing, setMissing] = useState(false);

  useRealtime("startup-memory-missing", (payload) => {
    if (payload && typeof payload === "object" && "threadId" in payload && payload.threadId === threadId) setMissing(true);
  });

  useEffect(() => {
    let mounted = true;
    void sdk.threads.getPluginMetadata({ threadId }).then((metadata) => {
      if (mounted && metadata.startupMemoryMissing === true) setMissing(true);
    }, () => {});
    return () => { mounted = false; };
  }, [sdk, threadId, connection]);

  const dismiss = () => {
    setMissing(false);
    // Not saved: show it again, or it would silently return on the next open.
    sdk.threads.updatePluginMetadata({ threadId, set: { startupMemoryMissing: false } }).catch(() => setMissing(true));
  };

  return (
    <div className={missing ? "flex items-center gap-2 border-b px-3 py-2 text-sm" : undefined}>
      <span role="status" className="min-w-0 flex-1">
        {missing ? "Hindsight не добавил память в первое сообщение. Тред запущен без неё." : null}
      </span>
      {missing ? (
        <button
          type="button"
          aria-label="Закрыть предупреждение"
          title="Закрыть"
          className="shrink-0 cursor-pointer rounded px-2 text-base text-muted-foreground hover:text-foreground"
          onClick={dismiss}
        >
          ×
        </button>
      ) : null}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_threadHeaderRow({
    id: "startup-memory-warning",
    component: ({ threadId }) => <StartupWarning key={threadId} threadId={threadId} />,
  });
  app.slots.experimental_messageMetadata({
    id: "memory-cards",
    component: ({ message }) => <MemoryCards threadId={message.threadId} messageSeq={message.messageSeq} />,
  });
});
