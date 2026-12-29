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
  userId?: string;
}

function readCurrentUserId(): string | undefined {
  if (typeof localStorage === "undefined") return undefined;
  try {
    const raw = localStorage.getItem("bookbridge.lastUser");
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as { id?: unknown };
    return typeof parsed?.id === "string" && parsed.id ? parsed.id : undefined;
  } catch {
    return undefined;
  }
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

export async function enqueueOfflineOp(path: string, body: unknown, userId?: string, clientTs?: number): Promise<void> {
  const db = await openOfflineDb();
  const ownerId = userId || readCurrentUserId();
  const ts = typeof clientTs === "number" && Number.isFinite(clientTs) && clientTs > 0 ? Math.floor(clientTs) : Date.now();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_QUEUE, "readwrite");
      const entry: Omit<OfflineOp, "id"> = ownerId ? { path, body, ts, userId: ownerId } : { path, body, ts };
      tx.objectStore(STORE_QUEUE).add(entry);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("Failed to persist offline operation."));
      tx.onabort = () => reject(tx.error || new Error("Offline queue transaction aborted."));
    });
  } finally {
    db.close();
  }
}

function offlineOpScopeKey(item: OfflineOp): string {
  const b = item.body;
  if (b && typeof b === "object") {
    const rec = b as Record<string, unknown>;
    if (typeof rec.id === "string" && rec.id) return `book:${rec.id}`;
    if (typeof rec.bookId === "string" && rec.bookId) return `book:${rec.bookId}`;
  }
  return `path:${item.path}`;
}

export async function flushOfflineQueue(userId?: string): Promise<number> {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return 0;
  const activeUserId = userId || readCurrentUserId();
  let db: IDBDatabase;
  try {
    db = await openOfflineDb();
  } catch {
    return 0;
  }
  try {
    const items = await new Promise<OfflineOp[]>((resolve) => {
      const tx = db.transaction(STORE_QUEUE, "readonly");
      const req = tx.objectStore(STORE_QUEUE).getAll();
      req.onsuccess = () => resolve((req.result as OfflineOp[]) || []);
      req.onerror = () => resolve([]);
    });
    const deleteOp = (id: number) =>
      new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_QUEUE, "readwrite");
        tx.objectStore(STORE_QUEUE).delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    let flushed = 0;
    const blockedScopes = new Set<string>();
    for (const item of items) {
      if (activeUserId && item.userId && item.userId !== activeUserId) {
        continue;
      }
      if (activeUserId && !item.userId) {
        // Legacy unscoped item: do not deliver across accounts when scoped identity is required.
        continue;
      }
      const scopeKey = offlineOpScopeKey(item);
      if (blockedScopes.has(scopeKey)) {
        continue;
      }
      try {
        const headers: Record<string, string> = {
          "content-type": "application/json",
          "x-offline-replay": "1",
        };
        if (typeof item.ts === "number" && Number.isFinite(item.ts) && item.ts > 0) {
          headers["x-client-timestamp"] = String(Math.floor(item.ts));
        }
        const resp = await fetch(item.path, {
          method: "POST",
          credentials: "same-origin",
          headers,
          body: JSON.stringify(item.body),
        });
        if (!resp.ok) {
          if (resp.status === 404 || resp.status === 410) {
            // Target resource permanently deleted on server: discard dead item so other books keep syncing.
            await deleteOp(item.id);
            continue;
          }
          if (resp.status === 401 || resp.status === 403 || resp.status === 429 || resp.status >= 500) {
            // Auth, rate-limit, or server outage affects all writes: stop this flush and keep queue intact.
            break;
          }
          // Per-book client/conflict error (e.g. 409/400/422): preserve unresolved op without blocking other books.
          blockedScopes.add(scopeKey);
          continue;
        }
        await deleteOp(item.id);
        flushed++;
      } catch {
        break;
      }
    }
    return flushed;
  } finally {
    db.close();
  }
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
      await flushOfflineQueue(userId);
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
    await flushOfflineQueue(userId);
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
