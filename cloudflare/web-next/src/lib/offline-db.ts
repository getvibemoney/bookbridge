export const STORE_MARKS = "reader_marks";
const DB_NAME = "bookbridge-cloud-sync";
export const STORE_QUEUE = "offline_queue";

export interface OfflineOp {
  id: number;
  path: string;
  body: unknown;
  ts: number;
  userId?: string;
}

export function readCurrentUserId(): string | undefined {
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

export function openOfflineDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_MARKS)) db.createObjectStore(STORE_MARKS);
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
