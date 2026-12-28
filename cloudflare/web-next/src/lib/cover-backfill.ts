// Background lazy cover extraction & persistence for already-uploaded books missing covers.
import type { BookRecord, StorageAdapter } from "../adapters/storage/types";
import { BOOKBRIDGE_CONFIG } from "../generated/ssot";
import { extractCoverBlob } from "./cover-extractor";

const STORAGE_KEY = "bookbridge.coverBackfill.v2";
const COVER_CLIENT_CFG = BOOKBRIDGE_CONFIG.ui.library.cover_client;
const COVERABLE_FORMATS = new Set<string>(COVER_CLIENT_CFG.formats);
const AUTO_BACKFILL_MAX_BYTES = COVER_CLIENT_CFG.auto_backfill_max_bytes;

let running = false;
let scheduleTimer = 0;
const queuedIds = new Set<string>();
const queue: BookRecord[] = [];
let pauseCheck: (() => boolean) | null = null;

export function setCoverBackfillPauseCheck(fn: () => boolean) {
  pauseCheck = fn;
}

function readAttempted(): Set<string> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? new Set(parsed.filter((v): v is string => typeof v === "string")) : new Set();
  } catch {
    return new Set();
  }
}

function markAttempted(id: string) {
  try {
    const set = readAttempted();
    set.add(id);
    const items = [...set].slice(-500);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  } catch {
    // Ignore storage errors.
  }
}

async function waitWhilePaused(): Promise<void> {
  while (pauseCheck?.()) {
    await new Promise((r) => setTimeout(r, 1500));
  }
}

async function processBook(
  book: BookRecord,
  adapter: StorageAdapter,
  onSaved: (bookId: string) => void,
): Promise<void> {
  if (!adapter.saveCover) return;
  await waitWhilePaused();
  try {
    const orig = await adapter.getOriginalBlob(book.id);
    if (!orig) return;
    const cover = await extractCoverBlob(orig, book.format);
    if (!cover) {
      markAttempted(book.id);
      return;
    }
    const ok = await adapter.saveCover(book.id, cover);
    if (ok) {
      markAttempted(book.id);
      onSaved(book.id);
    }
  } catch {
    // Keep non-fatal; retry next session if transient network error.
  }
}

export function scheduleMissingCoversBackfill(
  books: BookRecord[],
  adapter: StorageAdapter,
  onSaved: (bookId: string) => void,
): void {
  if (!adapter.saveCover) return;
  const attempted = readAttempted();
  for (const book of books) {
    if (book.hasCover || book.trashed) continue;
    if (!COVERABLE_FORMATS.has(book.format.toLowerCase())) continue;
    if ((book.sizeBytes || 0) > AUTO_BACKFILL_MAX_BYTES) continue;
    if (attempted.has(book.id) || queuedIds.has(book.id)) continue;
    queuedIds.add(book.id);
    queue.push(book);
  }
  if (running || queue.length === 0 || scheduleTimer) return;
  scheduleTimer = window.setTimeout(() => {
    scheduleTimer = 0;
    if (running || queue.length === 0) return;
    running = true;
    void (async () => {
      try {
        while (queue.length > 0) {
          const next = queue.shift()!;
          await processBook(next, adapter, onSaved);
        }
      } finally {
        running = false;
      }
    })();
  }, 3500);
}

export function backfillBookCoverOnOpen(
  book: BookRecord,
  adapter: StorageAdapter,
  onSaved: (bookId: string) => void,
): void {
  if (book.hasCover || !adapter.saveCover) return;
  if (!COVERABLE_FORMATS.has(book.format.toLowerCase())) return;
  if ((book.sizeBytes || 0) > AUTO_BACKFILL_MAX_BYTES) return;
  if (readAttempted().has(book.id) || queuedIds.has(book.id)) return;
  queuedIds.add(book.id);
  // Defer cover extraction well after reader open settles so it never downloads the book twice concurrently.
  window.setTimeout(() => {
    void processBook(book, adapter, onSaved);
  }, 8000);
}
