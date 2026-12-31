// Real-time WebSocket sync + cursor delta catch-up + IndexedDB offline queue.

import { openOfflineDb, readCurrentUserId, STORE_QUEUE, type OfflineOp } from "./offline-db";
import { acknowledgeMarks, markPath } from "./offline-marks";
export { enqueueOfflineOp } from "./offline-db";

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

function offlineOpScopeKey(item: OfflineOp): string {
  const b = item.body;
  if (b && typeof b === "object") {
    const rec = b as Record<string, unknown>;
    if (typeof rec.id === "string" && rec.id) return `book:${rec.id}`;
    if (typeof rec.bookId === "string" && rec.bookId) return `book:${rec.bookId}`;
  }
  return `path:${item.path}`;
}

const inFlight = new Map<string, Promise<number>>();
export async function flushOfflineQueue(userId?: string): Promise<number> {
  const owner = userId || readCurrentUserId() || "";
  const previous = inFlight.get(owner);
  const run = async () => typeof navigator !== "undefined" && navigator.locks
    ? navigator.locks.request("bookbridge:sync:" + owner, () => drainQueue(owner))
    : drainQueue(owner);
  const next = (previous || Promise.resolve()).then(run, run);
  inFlight.set(owner, next);
  try { return await next; } finally { if (inFlight.get(owner) === next) inFlight.delete(owner); }
}

async function drainQueue(userId: string): Promise<number> {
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
      if (item.userId && item.userId !== activeUserId) {
        continue;
      }
      if (activeUserId && !item.userId) {
        // Legacy unscoped item: do not deliver across accounts when scoped identity is required.
        continue;
      }
      const kind = markPath(item.path);
      if (kind && (!activeUserId || item.userId !== activeUserId)) continue;
      const scopeKey = (kind || "") + offlineOpScopeKey(item);
      if (blockedScopes.has(scopeKey)) {
        continue;
      }
      try {
        const headers: Record<string, string> = {
          "content-type": "application/json",
          "x-offline-replay": "1",
        };
        if (activeUserId) headers["x-reader-owner"] = activeUserId;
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
          if (!kind && (resp.status === 404 || resp.status === 410)) {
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
        if (kind) await acknowledgeMarks(item, kind, await resp.json(), items);
        else await deleteOp(item.id);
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
      await flushOfflineQueue(userId);
      let more = true;
      while (more && !stopped) {
        const resp = await fetch(`/api/sync/delta?afterSeq=${lastSeq}`, {
          credentials: "same-origin",
        });
        if (!resp.ok) throw Error("Sync failed");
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
      window.clearInterval(pingTimer);
      pingTimer = window.setInterval(() => {
        if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ping" }));
      }, 25000);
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
