// IndexedDB wrapper for Local-First BookBridge metadata, reading state,
// annotations, bookmarks, FSRS trainer cards, and fallback binary blobs.

const DB_NAME = "bookbridge-local-v1";
const DB_VERSION = 1;

export const STORES = {
  BOOKS: "books",
  BLOBS: "blobs",
  READER_STATE: "reader_state",
  READER_INDEXES: "reader_indexes",
  ANNOTATIONS: "annotations",
  BOOKMARKS: "bookmarks",
  TRAINER_CARDS: "trainer_cards",
  KV: "kv",
} as const;

let dbPromise: Promise<IDBDatabase> | null = null;

export function openLocalDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORES.BOOKS)) {
          const s = db.createObjectStore(STORES.BOOKS, { keyPath: "id" });
          s.createIndex("sha256", "sha256", { unique: false });
        }
        if (!db.objectStoreNames.contains(STORES.BLOBS)) {
          db.createObjectStore(STORES.BLOBS);
        }
        if (!db.objectStoreNames.contains(STORES.READER_STATE)) {
          db.createObjectStore(STORES.READER_STATE);
        }
        if (!db.objectStoreNames.contains(STORES.READER_INDEXES)) {
          db.createObjectStore(STORES.READER_INDEXES);
        }
        if (!db.objectStoreNames.contains(STORES.ANNOTATIONS)) {
          const s = db.createObjectStore(STORES.ANNOTATIONS, { keyPath: "id" });
          s.createIndex("book_id", "book_id", { unique: false });
        }
        if (!db.objectStoreNames.contains(STORES.BOOKMARKS)) {
          const s = db.createObjectStore(STORES.BOOKMARKS, { keyPath: "id" });
          s.createIndex("book_id", "book_id", { unique: false });
        }
        if (!db.objectStoreNames.contains(STORES.TRAINER_CARDS)) {
          const s = db.createObjectStore(STORES.TRAINER_CARDS, { keyPath: "id" });
          s.createIndex("key", "key", { unique: false });
        }
        if (!db.objectStoreNames.contains(STORES.KV)) {
          db.createObjectStore(STORES.KV);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        dbPromise = null;
        reject(req.error);
      };
    });
  }
  return dbPromise;
}

export async function idbGet<T>(storeName: string, key: IDBValidKey): Promise<T | undefined> {
  const db = await openLocalDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error);
  });
}

export async function idbGetAll<T>(storeName: string): Promise<T[]> {
  const db = await openLocalDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve((req.result as T[]) || []);
    req.onerror = () => reject(req.error);
  });
}

export async function idbPut<T>(storeName: string, value: T, key?: IDBValidKey): Promise<void> {
  const db = await openLocalDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    const store = tx.objectStore(storeName);
    if (key !== undefined) store.put(value, key);
    else store.put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
  });
}

export async function idbDelete(storeName: string, key: IDBValidKey): Promise<void> {
  const db = await openLocalDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
  });
}

export async function idbUpdate<T>(
  storeName: string,
  key: IDBValidKey,
  updater: (current: T | undefined) => T | undefined,
): Promise<T | undefined> {
  const db = await openLocalDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    const store = tx.objectStore(storeName);
    let result: T | undefined;
    const req = store.get(key);
    req.onsuccess = () => {
      try {
        result = updater(req.result as T | undefined);
        if (result !== undefined) {
          if (store.keyPath === null) store.put(result, key);
          else store.put(result);
        }
      } catch (err) {
        tx.abort();
        reject(err);
      }
    };
    req.onerror = () => reject(req.error);
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
  });
}
