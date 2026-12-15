import { definePluginApp, useRealtime, useRealtimeConnectionState, useSdk } from "@get-bb/plugin-sdk/app";
import { useEffect, useState } from "react";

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

  return (
    <div role="status" className={missing ? "border-b px-3 py-2 text-sm" : undefined}>
      {missing ? "Hindsight не добавил память в первое сообщение. Тред запущен без неё." : null}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_threadHeaderRow({
    id: "startup-memory-warning",
    component: ({ threadId }) => <StartupWarning key={threadId} threadId={threadId} />,
  });
});
