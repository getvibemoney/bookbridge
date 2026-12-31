import { BOOKBRIDGE_CONFIG } from "../generated/ssot";
import type { BookRecord } from "../adapters/storage/types";
import { openOfflineDb, STORE_QUEUE, type OfflineOp } from "./offline-db";
import { sha256BlobHex } from "./format-converter";

export const BOOK_CACHE_NAME = BOOKBRIDGE_CONFIG.ui.reader.cache.name;
export const sourcePath = (id: string) => "/api/source?id=" + encodeURIComponent(id);
export function bookPaths(id: string) {
  const enc = encodeURIComponent(id);
  return [sourcePath(id) + "&inline=1", "/api/reader/book?id=" + enc + "&kind=source", "/api/download?id=" + enc + "&inline=1"];
}

export async function cachedBookIds() {
  const keys = await (await caches.open(BOOK_CACHE_NAME)).keys();
  return new Set(keys.flatMap(key => {
    const url = new URL(key.url);
    const id = url.searchParams.get("id");
    return id && url.origin === location.origin && bookPaths(id).includes(url.pathname + url.search) ? [id] : [];
  }));
}

async function hasPending(owner: string, id: string) {
  const db = await openOfflineDb();
  try {
    return await new Promise<boolean>((resolve, reject) => {
      const req = db.transaction(STORE_QUEUE).objectStore(STORE_QUEUE).getAll();
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(req.result.some((op: OfflineOp) => {
        const data = op.body as { id?: string; book_id?: string };
        const key = data?.id || data?.book_id;
        return (!op.userId || op.userId === owner) && (!key || key === id);
      }));
    });
  } finally { db.close(); }
}

export async function evictVerifiedCopy(owner: string, book: BookRecord, active: () => boolean) {
  if (!navigator.onLine || !active() || !book.sha256 || await hasPending(owner, book.id)) return false;
  const resp = await fetch(sourcePath(book.id), {
    credentials: "same-origin", cache: "no-store", headers: { "x-reader-owner": owner },
  });
  if (resp.status !== 200 || await sha256BlobHex(await resp.blob()) !== book.sha256) return false;
  const cache = await caches.open(BOOK_CACHE_NAME);
  if (await hasPending(owner, book.id) || !active()) return false;
  await Promise.all(bookPaths(book.id).map(path => cache.delete(path)));
  return true;
}
