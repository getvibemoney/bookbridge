// Real-time WebSocket sync + cursor delta catch-up + IndexedDB offline queue.

const DB_NAME = "bookbridge-cloud-sync";
const STORE_QUEUE = "offline_queue";

export interface SyncChanges {
  books?: unknown[];
  readingStates?: unknown[];
  annotations?: unknown[];
  bookmarks?: unknown[];
  trainerCards?: unknown[];
  readerStates?: unknown[];
  appearanceChanged?: boolean;
  settingsKeys?: string[];
}

interface OfflineOp {
  id: number;
  path: string;
  body: unknown;
  ts: number;
}

function openOfflineDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_QUEUE)) {
        db.createObjectStore(STORE_QUEUE, { keyPath: "id", autoIncrement: true });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function enqueueOfflineOp(path: string, body: unknown): Promise<void> {
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_QUEUE, "readwrite");
      tx.objectStore(STORE_QUEUE).add({ path, body, ts: Date.now() });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Private browsing or blocked IDB.
  }
}

export async function flushOfflineQueue(): Promise<number> {
  if (!navigator.onLine) return 0;
  let db: IDBDatabase;
  try {
    db = await openOfflineDb();
  } catch {
    return 0;
  }
  const items = await new Promise<OfflineOp[]>((resolve) => {
    const tx = db.transaction(STORE_QUEUE, "readonly");
    const req = tx.objectStore(STORE_QUEUE).getAll();
    req.onsuccess = () => resolve((req.result as OfflineOp[]) || []);
    req.onerror = () => resolve([]);
  });
  let flushed = 0;
  for (const item of items) {
    try {
      const resp = await fetch(item.path, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(item.body),
      });
      if (!resp.ok && resp.status >= 500) break;
      await new Promise<void>((resolve) => {
        const tx = db.transaction(STORE_QUEUE, "readwrite");
        tx.objectStore(STORE_QUEUE).delete(item.id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
      flushed++;
    } catch {
      break;
    }
  }
  return flushed;
}

export interface CloudSyncHandle {
  pullDelta(): Promise<void>;
  destroy(): void;
}

export function createCloudSync({
  userId,
  initialSeq = 0,
  onStatus,
  onDelta,
}: {
  userId: string;
  initialSeq?: number;
  onStatus?: (state: "online" | "offline" | "reconnecting", label: string) => void;
  onDelta?: (changes: SyncChanges, events: unknown[]) => void | Promise<void>;
}): CloudSyncHandle {
  const storageKey = `bookbridge.syncSeq:${userId}`;
  let lastSeq = Math.max(initialSeq, Number(localStorage.getItem(storageKey) || "0") || 0);
  let ws: WebSocket | null = null;
  let pingTimer = 0;
  let retryTimer = 0;
  let retries = 0;
  let stopped = false;
  let catchingUp = false;

  function setStatus(state: "online" | "offline" | "reconnecting", text: string) {
    onStatus?.(state, text);
  }

  function saveSeq(seq: number) {
    if (seq > lastSeq) {
      lastSeq = seq;
      try {
        localStorage.setItem(storageKey, String(seq));
      } catch {
        // Ignore storage restrictions.
      }
    }
  }

  async function pullDelta() {
    if (stopped || catchingUp || !navigator.onLine) return;
    catchingUp = true;
    try {
      let more = true;
      while (more && !stopped) {
        const resp = await fetch(`/api/sync/delta?afterSeq=${lastSeq}`, {
          credentials: "same-origin",
        });
        if (!resp.ok) break;
        const data = (await resp.json()) as {
          cursor?: number;
          headSeq?: number;
          events?: unknown[];
          changes?: SyncChanges;
          hasMore?: boolean;
        };
        const prev = lastSeq;
        saveSeq(data.cursor || data.headSeq || lastSeq);
        if ((data.events?.length || 0) > 0 || lastSeq > prev) {
          await onDelta?.(data.changes || {}, data.events || []);
        }
        more = Boolean(data.hasMore);
      }
      setStatus("online", "Синхронизировано");
    } catch {
      setStatus(navigator.onLine ? "reconnecting" : "offline", navigator.onLine ? "Переподключение…" : "Офлайн");
    } finally {
      catchingUp = false;
    }
  }

  function scheduleReconnect() {
    window.clearTimeout(retryTimer);
    const delay = Math.min(30_000, 1000 * Math.pow(2, Math.min(retries++, 5)));
    setStatus(navigator.onLine ? "reconnecting" : "offline", navigator.onLine ? "Переподключение…" : "Офлайн");
    retryTimer = window.setTimeout(connect, delay);
  }

  function connect() {
    if (stopped || !navigator.onLine) {
      setStatus("offline", "Офлайн");
      return;
    }
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    try {
      ws = new WebSocket(`${proto}//${location.host}/api/sync/ws`);
    } catch {
      scheduleReconnect();
      return;
    }
    ws.onopen = async () => {
      retries = 0;
      setStatus("online", "Синхронизировано");
      window.clearInterval(pingTimer);
      pingTimer = window.setInterval(() => {
        if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ping" }));
      }, 25000);
      await flushOfflineQueue();
      await pullDelta();
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as { type?: string; seq?: number };
        if (msg.type === "sync" && (msg.seq ?? 0) > lastSeq) {
          void pullDelta();
        }
      } catch {
        // Ignore non-JSON frames.
      }
    };
    ws.onclose = () => {
      window.clearInterval(pingTimer);
      if (!stopped) scheduleReconnect();
    };
    ws.onerror = () => {
      try {
        ws?.close();
      } catch {
        // Ignore.
      }
    };
  }

  const onOnline = async () => {
    await flushOfflineQueue();
    connect();
  };
  const onOffline = () => setStatus("offline", "Офлайн");
  const onVis = () => {
    if (document.visibilityState === "visible" && navigator.onLine) {
      void pullDelta();
    }
  };

  window.addEventListener("online", onOnline);
  window.addEventListener("offline", onOffline);
  document.addEventListener("visibilitychange", onVis);

  connect();

  return {
    pullDelta,
    destroy() {
      stopped = true;
      window.clearInterval(pingTimer);
      window.clearTimeout(retryTimer);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      document.removeEventListener("visibilitychange", onVis);
      try {
        ws?.close();
      } catch {
        // Ignore.
      }
    },
  };
}
