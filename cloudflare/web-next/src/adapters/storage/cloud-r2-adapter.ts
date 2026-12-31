import { BOOK_CACHE_NAME, bookPaths, sourcePath, cachedBookIds } from "../../lib/book-copies";
// Cloud StorageAdapter backed by Cloudflare Workers (D1 + R2 + Durable Object WebSocket + Workers AI).

import { BOOKBRIDGE_CONFIG } from "../../generated/ssot";
import { markPath, readerMarks } from "../../lib/offline-marks";
import { enqueueOfflineOp, flushOfflineQueue } from "../../lib/cloud-sync";
import { extractCoverBlob } from "../../lib/cover-extractor";
import { CLOUD_FORMATS, convertToPreparedEpub, extractMetadata, sha256BlobHex } from "../../lib/format-converter";
import { isNativeReadableFormat, isPreparedEpubFormat } from "../../lib/formats";
import type { LocalOpfsAdapter } from "./local-opfs-adapter";
import type {
  AiConfigState,
  ApiRequestOptions,
  AppearanceState,
  BookRecord,
  StorageAdapter,
  StorageUsage,
} from "./types";


const COVER_CACHE_NAME = "bookbridge-covers-v1";
const MIGRATED_HASHES_PREFIX = "bookbridge.migratedHashes:";
const MIGRATION_PENDING_PREFIX = "bookbridge.migrationPending:";

interface PendingMigrationState {
  startedAt?: number;
  preparedEpub?: boolean;
  location?: boolean;
  position?: boolean;
  progress?: boolean;
  annotations?: string[];
  bookmarks?: string[];
}

export interface MigrationResult {
  migrated: number;
  skippedMissing: number;
  skippedDeleted: number;
  failed: Array<{ title: string; error: string }>;
}

function readPendingMigrations(userId?: string): Record<string, PendingMigrationState> {
  if (!userId || typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(`${MIGRATION_PENDING_PREFIX}${userId}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, PendingMigrationState>)
      : {};
  } catch {
    return {};
  }
}

function writePendingMigrations(userId: string | undefined, map: Record<string, PendingMigrationState>) {
  if (!userId || typeof localStorage === "undefined") throw new Error("Недоступен журнал переноса книг.");
  const key = `${MIGRATION_PENDING_PREFIX}${userId}`;
  if (Object.keys(map).length) localStorage.setItem(key, JSON.stringify(map));
  else localStorage.removeItem(key);
}

function readLastUserId(): string | undefined {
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

function readMigratedHashes(userId?: string): Set<string> {
  if (!userId || typeof localStorage === "undefined") return new Set();
  try {
    const raw = localStorage.getItem(`${MIGRATED_HASHES_PREFIX}${userId}`);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? new Set(parsed.filter((v): v is string => typeof v === "string")) : new Set();
  } catch {
    return new Set();
  }
}

function recordMigratedHash(userId: string | undefined, sha256: string) {
  if (!userId || !sha256 || typeof localStorage === "undefined") return;
  try {
    const set = readMigratedHashes(userId);
    set.add(sha256);
    localStorage.setItem(`${MIGRATED_HASHES_PREFIX}${userId}`, JSON.stringify([...set].slice(-2000)));
  } catch {
    // Ignore storage quota errors.
  }
}

async function evictCloudBookCaches(bookId: string): Promise<void> {
  if (!bookId || typeof caches === "undefined") return;
  const enc = encodeURIComponent(bookId);
  await Promise.all([
    caches
      .open(BOOK_CACHE_NAME)
      .then((c) =>
        Promise.all(bookPaths(bookId).map(url => c.delete(url))),
      )
      .catch(() => {}),
    caches
      .open(COVER_CACHE_NAME)
      .then((c) => c.delete(`/api/library/cover?id=${enc}`))
      .catch(() => {}),
  ]);
}

export class CloudR2SyncAdapter implements StorageAdapter {
  readonly mode = "cloud" as const;
  private userId?: string;
  private usedBytes = 0;
  private quotaBytes = 2 * 1024 * 1024 * 1024;
  private onAuthExpired?: () => void;

  constructor(opts?: { userId?: string; usedBytes?: number; quotaBytes?: number; onAuthExpired?: () => void }) {
    if (opts?.userId) this.userId = opts.userId;
    if (opts?.usedBytes !== undefined) this.usedBytes = opts.usedBytes;
    if (opts?.quotaBytes !== undefined) this.quotaBytes = opts.quotaBytes;
    this.onAuthExpired = opts?.onAuthExpired;
  }

  setQuota(usedBytes: number, quotaBytes: number) {
    this.usedBytes = usedBytes;
    this.quotaBytes = quotaBytes;
  }

  async apiJson<T = unknown>(path: string, body?: unknown, opts: ApiRequestOptions & { migrationTs?: number } = {}): Promise<T> {
    const method = opts.method || (body === undefined ? "GET" : "POST");
    const kind = markPath(path);
    if (kind && this.userId && opts.migrationTs === undefined && (method === "POST" || method === "GET")) {
      return readerMarks(kind, this.userId, path, body, flushOfflineQueue, this.onAuthExpired) as Promise<T>;
    }
    const init: RequestInit = {
      method,
      credentials: "same-origin",
      headers: {},
    };
    if (body !== undefined && !(body instanceof Blob) && !(body instanceof ArrayBuffer)) {
      (init.headers as Record<string, string>)["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    } else if (body !== undefined) {
      if (opts.contentType) (init.headers as Record<string, string>)["content-type"] = opts.contentType;
      init.body = body;
    }

    const clientTs = opts.migrationTs ?? Date.now();
    const readingState = path === "/api/library/location" || path === "/api/library/position" || path === "/api/library/progress";
    if (readingState) {
      if (method === "POST") {
        (init.headers as Record<string, string>)["x-client-timestamp"] = String(clientTs);
      }
      if (body && typeof body === "object" && "id" in body && typeof (body as { id?: unknown }).id === "string") {
        // Record local write timestamp dynamically via global event/window if running in main window.
        try {
          const w = window as unknown as { __bbRecordLocalWrite?: (id: string) => void };
          w.__bbRecordLocalWrite?.((body as { id: string }).id);
        } catch {
          // Ignore.
        }
      }
    }
    let resp: Response;
    try {
      resp = await fetch(path, init);
    } catch (err) {
      // Migration already journals unfinished steps. Never add its writes to the replay queue.
      if (method === "POST" && readingState && opts.migrationTs === undefined) {
        await enqueueOfflineOp(path, body, this.userId || readLastUserId(), clientTs);
        return { ok: true, queued: true } as T;
      }
      throw err;
    }

    if (resp.status === 401 && path !== "/api/me") {
      this.onAuthExpired?.();
      throw new Error("Требуется авторизация.");
    }

    const ct = resp.headers.get("content-type") || "";
    const data = ct.includes("application/json") ? await resp.json().catch(() => ({})) : await resp.text();
    if (!resp.ok) {
      const msg =
        typeof data === "object" && data && "error" in data
          ? String((data as { error: unknown }).error)
          : `Ошибка запроса (${resp.status})`;
      throw new Error(msg);
    }
    return data as T;
  }

  async listBooks(opts?: { trash?: boolean; query?: string }): Promise<BookRecord[]> {
    const params = new URLSearchParams();
    if (opts?.trash) params.set("trash", "1");
    if (opts?.query) params.set("q", opts.query);
    const qs = params.toString();
    const res = await this.apiJson<{ books: BookRecord[] }>(`/api/library${qs ? `?${qs}` : ""}`);
    return res.books || [];
  }

  async getBook(id: string): Promise<BookRecord | null> {
    try {
      return await this.apiJson<BookRecord>(`/api/library/book?id=${encodeURIComponent(id)}`);
    } catch {
      return null;
    }
  }

  private async uploadBookBlob(bookId: string, blob: Blob): Promise<void> {
    const uploadCfg = BOOKBRIDGE_CONFIG.ui.library.upload;
    if (blob.size <= uploadCfg.single_max_bytes) {
      await this.apiJson(`/api/books/${encodeURIComponent(bookId)}/file`, blob, {
        method: "PUT",
        contentType: blob.type || "application/octet-stream",
      });
      return;
    }

    const started = await this.apiJson<{ uploadId: string; partSize: number }>(
      `/api/books/${encodeURIComponent(bookId)}/file/multipart/start`,
      { size: blob.size },
    );
    const partSize = Math.max(
      uploadCfg.multipart_min_part_bytes,
      started.partSize || uploadCfg.multipart_part_bytes,
    );
    const partTasks: Array<{ partNumber: number; offset: number; end: number }> = [];
    let partNumber = 1;
    for (let offset = 0; offset < blob.size; offset += partSize) {
      partTasks.push({ partNumber: partNumber++, offset, end: Math.min(blob.size, offset + partSize) });
    }
    const parts: Array<{ partNumber: number; etag: string }> = new Array(partTasks.length);
    try {
      let cursor = 0;
      const concurrency = Math.min(3, partTasks.length);
      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          while (cursor < partTasks.length) {
            const idx = cursor++;
            const task = partTasks[idx];
            const chunk = blob.slice(task.offset, task.end);
            const res = await this.apiJson<{ partNumber: number; etag: string }>(
              `/api/books/${encodeURIComponent(bookId)}/file/multipart/part?uploadId=${encodeURIComponent(started.uploadId)}&partNumber=${task.partNumber}`,
              chunk,
              { method: "PUT", contentType: "application/octet-stream" },
            );
            parts[idx] = res;
          }
        }),
      );
      await this.apiJson(`/api/books/${encodeURIComponent(bookId)}/file/multipart/complete`, {
        uploadId: started.uploadId,
        parts,
      });
    } catch (err) {
      await this.apiJson(
        `/api/books/${encodeURIComponent(bookId)}/file/multipart?uploadId=${encodeURIComponent(started.uploadId)}`,
        undefined,
        { method: "DELETE" },
      ).catch(() => {});
      throw err;
    }
  }

  async addFile(file: File, opts?: { title?: string; author?: string; coverUrl?: string }): Promise<BookRecord> {
    const name = file.name || "book";
    const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
    if (!CLOUD_FORMATS.has(ext)) {
      throw new Error(`Формат .${ext || "?"} не поддерживается в облаке.`);
    }

    const [sha256, meta] = await Promise.all([sha256BlobHex(file), extractMetadata(file, ext)]);
    const baseFallback = name.replace(/\.[^.]+$/, "");
    const resolvedTitle =
      (meta.title && meta.title !== baseFallback ? meta.title : opts?.title || meta.title) || baseFallback;
    const resolvedAuthor = meta.author || opts?.author || "";

    const created = await this.apiJson<{ id: string; uploaded?: boolean }>("/api/books", {
      sha256,
      name,
      title: resolvedTitle,
      author: resolvedAuthor,
      format: ext,
      ...(meta.pages ? { pages: meta.pages } : {}),
      ...(meta.characters ? { characters: meta.characters } : {}),
    });

    if (!created.uploaded) {
      await this.uploadBookBlob(created.id, file);
    }

    if (isPreparedEpubFormat(ext)) {
      const epubBlob = await convertToPreparedEpub(file, ext, {
        title: resolvedTitle,
        author: resolvedAuthor,
      });
      if (epubBlob) {
        await this.apiJson(`/api/books/${encodeURIComponent(created.id)}/prepared-epub`, epubBlob, {
          method: "PUT",
          contentType: "application/epub+zip",
        });
      }
    }

    const coverBlob = await extractCoverBlob(file, ext, opts?.coverUrl).catch(() => null);
    if (coverBlob) {
      await this.apiJson(`/api/books/${encodeURIComponent(created.id)}/cover`, coverBlob, {
        method: "PUT",
        contentType: coverBlob.type || "image/png",
      }).catch(() => {});
    }

    await this.refreshQuota().catch(() => {});
    return this.apiJson<BookRecord>(`/api/library/book?id=${encodeURIComponent(created.id)}`);
  }

  async updateDetails(id: string, title: string, author: string): Promise<BookRecord> {
    return this.apiJson<BookRecord>("/api/library/details", { id, title, author });
  }

  async setTrashed(id: string, trashed: boolean): Promise<BookRecord> {
    const res = await this.apiJson<BookRecord>("/api/library/trash", { id, trashed });
    if (trashed) await evictCloudBookCaches(id);
    return res;
  }

  async deletePermanently(id: string): Promise<void> {
    await this.apiJson(`/api/books/${encodeURIComponent(id)}`, undefined, { method: "DELETE" });
    await evictCloudBookCaches(id);
    await this.refreshQuota().catch(() => {});
  }

  async getOriginalBlob(id: string): Promise<Blob | null> {
    if (navigator.onLine === false) {
      const hit = await (await caches.open(BOOK_CACHE_NAME)).match(bookPaths(id)[0]);
      return hit?.status === 200 ? hit.blob() : null;
    }
    const resp = await fetch(sourcePath(id), { credentials: "same-origin" });
    if (!resp.ok) return null;
    return resp.blob();
  }

  async saveCover(id: string, blob: Blob): Promise<boolean> {
    try {
      await this.apiJson(`/api/books/${encodeURIComponent(id)}/cover`, blob, {
        method: "PUT",
        contentType: blob.type || "image/png",
      });
      return true;
    } catch {
      return false;
    }
  }

  async ensureReadable(book: BookRecord): Promise<boolean> {
    if (isNativeReadableFormat(book.format)) return true;
    if (!isPreparedEpubFormat(book.format)) return false;
    if (!navigator.onLine) return (await cachedBookIds()).has(book.id);
    const head = await fetch(`/api/reader/book?id=${encodeURIComponent(book.id)}`, {
      method: "HEAD",
      credentials: "same-origin",
    });
    if (head.ok) return true;

    const srcResp = await fetch(`/api/source?id=${encodeURIComponent(book.id)}`, { credentials: "same-origin" });
    if (!srcResp.ok) throw new Error("Не удалось загрузить исходный файл книги.");
    const srcBlob = await srcResp.blob();
    const epubBlob = await convertToPreparedEpub(srcBlob, book.format, {
      title: book.title,
      author: book.author,
    });
    if (!epubBlob) throw new Error("Не удалось подготовить формат для чтения.");
    await this.apiJson(`/api/books/${encodeURIComponent(book.id)}/prepared-epub`, epubBlob, {
      method: "PUT",
      contentType: "application/epub+zip",
    });
    return true;
  }

  async savePosition(id: string, page: number, pages?: number): Promise<void> {
    await this.apiJson("/api/library/position", pages && pages > 0 ? { id, page, pages } : { id, page });
  }

  async saveProgress(id: string, progress: number): Promise<void> {
    await this.apiJson("/api/library/progress", { id, progress });
  }

  async getAppearance(): Promise<AppearanceState> {
    return this.apiJson<AppearanceState>("/api/reader/appearance");
  }

  async saveAppearance(overrides: Record<string, unknown>): Promise<AppearanceState> {
    return this.apiJson<AppearanceState>("/api/reader/appearance", { overrides });
  }

  async getAiConfig(): Promise<AiConfigState> {
    return this.apiJson<AiConfigState>("/api/ai/config");
  }

  async saveAiConfig(payload: {
    provider: "workers_ai" | "openai_compatible";
    baseUrl: string;
    model: string;
    sourceLang: string;
    targetLang: string;
    apiKey?: string;
  }): Promise<AiConfigState> {
    return this.apiJson<AiConfigState>("/api/ai/config", payload, { method: "PUT" });
  }

  async probeTranslation(payload: {
    text: string;
    source?: string;
    target?: string;
  }): Promise<{ translation: string; model: string; seconds: number }> {
    return this.apiJson("/api/probe", payload);
  }

  async refreshQuota(): Promise<StorageUsage> {
    const status = await this.apiJson<{ storage: { usedBytes: number; quotaBytes: number } }>("/api/cloud/status");
    this.usedBytes = status.storage.usedBytes;
    this.quotaBytes = status.storage.quotaBytes;
    return this.getStorageUsage();
  }

  async getStorageUsage(): Promise<StorageUsage> {
    return {
      kind: "cloud",
      usedBytes: this.usedBytes,
      quotaBytes: this.quotaBytes,
      label: "Облако BookBridge",
    };
  }

  async listKnownHashes(): Promise<Set<string>> {
    try {
      const res = await this.apiJson<{ hashes?: string[] }>("/api/library/hashes");
      if (Array.isArray(res?.hashes)) return new Set(res.hashes);
    } catch {
      // Fall back to active+trashed list if server predates /api/library/hashes.
    }
    const [active, trashed] = await Promise.all([
      this.listBooks({ trash: false }).catch(() => []),
      this.listBooks({ trash: true }).catch(() => []),
    ]);
    return new Set([...active.filter((b) => b.uploaded !== false), ...trashed].map((b) => b.sha256));
  }

  async countMigratableLocalBooks(
    local: LocalOpfsAdapter,
    opts?: { userId?: string; knownCloudHashes?: Set<string> },
  ): Promise<BookRecord[]> {
    const uid = opts?.userId || this.userId || readLastUserId();
    const [localBooks, cloudHashes] = await Promise.all([
      local.listRawBooks(),
      opts?.knownCloudHashes ? Promise.resolve(opts.knownCloudHashes) : this.listKnownHashes(),
    ]);
    const localDone = readMigratedHashes(uid);
    const pendingMap = readPendingMigrations(uid);
    const candidates = localBooks.filter(
      (b) => !b.trashed && !localDone.has(b.sha256) && (!cloudHashes.has(b.sha256) || Boolean(pendingMap[b.sha256])),
    );
    if (!candidates.length) return [];
    // Verify the binary file actually exists in OPFS/IDB so evicted ghost rows never produce fake migration banners.
    const verified = await Promise.all(
      candidates.map(async (b) => {
        const blob = await local.getOriginalBlob(b.id).catch(() => null);
        return blob && blob.size > 0 ? b : null;
      }),
    );
    return verified.filter((b): b is BookRecord => b !== null);
  }

  async migrateFromLocal(
    local: LocalOpfsAdapter,
    onProgress?: (done: number, total: number, title: string) => void,
    opts?: { userId?: string; knownCloudHashes?: Set<string> },
  ): Promise<MigrationResult> {
    const uid = opts?.userId || this.userId || readLastUserId();
    const pending = await this.countMigratableLocalBooks(local, { ...opts, userId: uid });
    const result: MigrationResult = { migrated: 0, skippedMissing: 0, skippedDeleted: 0, failed: [] };
    if (!pending.length) return result;

    const pendingMap = readPendingMigrations(uid);
    let completed = 0;
    let cursor = 0;
    const concurrency = Math.min(3, pending.length);

    const migrateOne = async (book: BookRecord) => {
      const label = book.title || book.name;
      onProgress?.(completed, pending.length, label);
      const stepState: PendingMigrationState = {
        ...(pendingMap[book.sha256] || {}),
        startedAt: pendingMap[book.sha256]?.startedAt ?? Date.now(),
        annotations: [...(pendingMap[book.sha256]?.annotations || [])],
        bookmarks: [...(pendingMap[book.sha256]?.bookmarks || [])],
      };
      try {
        const [blob, prep, cover, annRes, bmRes] = await Promise.all([
          local.getOriginalBlob(book.id),
          local.getPreparedEpubBlob(book.id),
          local.getCoverBlob(book.id).catch(() => null),
          typeof local.apiJson === "function"
            ? local.apiJson<{ marks?: Array<{ id: string; anchor: unknown; color: string; note: string; deleted?: boolean }> }>(
                `/api/reader/annotations?id=${encodeURIComponent(book.id)}`,
              )
            : Promise.resolve({ marks: [] }),
          typeof local.apiJson === "function"
            ? local.apiJson<{ marks?: Array<{ id: string; location: unknown; label: string }> }>(
                `/api/reader/bookmarks?id=${encodeURIComponent(book.id)}`,
              )
            : Promise.resolve({ marks: [] }),
        ]);
        if (!blob || blob.size === 0) {
          result.skippedMissing++;
          return;
        }
        const created = await this.apiJson<{ id: string; uploaded?: boolean; skippedDeleted?: boolean }>("/api/books", {
          sha256: book.sha256,
          name: book.name,
          title: book.title,
          author: book.author,
          format: book.format,
          ...(book.pages ? { pages: book.pages } : {}),
          ...(book.characters ? { characters: book.characters } : {}),
          ...(book.workKey ? { workKey: book.workKey } : {}),
          restore: false,
        });
        if (created.skippedDeleted) {
          delete pendingMap[book.sha256];
          writePendingMigrations(uid, pendingMap);
          recordMigratedHash(uid, book.sha256);
          result.skippedDeleted++;
          return;
        }
        // Journal before upload: the server may commit the bytes even if its response is lost.
        pendingMap[book.sha256] = stepState;
        writePendingMigrations(uid, pendingMap);
        if (!created.uploaded) await this.uploadBookBlob(created.id, blob);

        const criticalTasks: Array<{ name: string; run: () => Promise<void> }> = [];
        const optionalTasks: Array<Promise<unknown>> = [];
        if (prep && !stepState.preparedEpub) {
          criticalTasks.push({
            name: "prepared-epub",
            run: async () => {
              await this.apiJson(`/api/books/${encodeURIComponent(created.id)}/prepared-epub`, prep, {
                method: "PUT",
                contentType: "application/epub+zip",
              });
              stepState.preparedEpub = true;
            },
          });
        }
        if (cover) {
          optionalTasks.push(
            this.apiJson(`/api/books/${encodeURIComponent(created.id)}/cover`, cover, {
              method: "PUT",
              contentType: cover.type || "image/png",
            }),
          );
        }
        // Location and progress share a row. Keep their order and the original timestamp across retries.
        let readingWrites = Promise.resolve();
        const transfer = (name: "location" | "position" | "progress", values: Record<string, unknown>) => {
          if (stepState[name]) return;
          criticalTasks.push({
            name,
            run: () => {
              readingWrites = readingWrites.then(async () => {
                await this.apiJson(`/api/library/${name}`, { id: created.id, ...values }, { migrationTs: stepState.startedAt });
                stepState[name] = true;
              });
              return readingWrites;
            },
          });
        };
        if (book.location) transfer("location", { location: book.location });
        else if (book.position > 0) {
          transfer("position", { page: book.position, ...(book.pages && book.pages > 0 ? { pages: book.pages } : {}) });
        }
        if (book.progress > 0) transfer("progress", { progress: book.progress });
        const doneAnns = new Set(stepState.annotations || []);
        for (const ann of annRes.marks || []) {
          if (ann.deleted || doneAnns.has(ann.id)) continue;
          criticalTasks.push({
            name: "annotations",
            run: async () => {
              await this.apiJson("/api/reader/annotations", {
                id: created.id,
                anchor: ann.anchor,
                color: ann.color,
                note: ann.note,
              }, { migrationTs: stepState.startedAt });
              doneAnns.add(ann.id);
              stepState.annotations = [...doneAnns];
            },
          });
        }
        const doneBms = new Set(stepState.bookmarks || []);
        for (const bm of bmRes.marks || []) {
          if (doneBms.has(bm.id)) continue;
          criticalTasks.push({
            name: "bookmarks",
            run: async () => {
              await this.apiJson("/api/reader/bookmarks", {
                id: created.id,
                location: bm.location,
                label: bm.label,
              }, { migrationTs: stepState.startedAt });
              doneBms.add(bm.id);
              stepState.bookmarks = [...doneBms];
            },
          });
        }

        const [criticalSettled] = await Promise.all([
          Promise.allSettled(criticalTasks.map((t) => t.run())),
          optionalTasks.length ? Promise.allSettled(optionalTasks) : Promise.resolve([]),
        ]);
        const failedCritical = criticalSettled
          .map((s, idx) =>
            s.status === "rejected"
              ? `${criticalTasks[idx].name}: ${s.reason instanceof Error ? s.reason.message : String(s.reason)}`
              : null,
          )
          .filter((v): v is string => v !== null);
        if (failedCritical.length > 0) {
          pendingMap[book.sha256] = stepState;
          writePendingMigrations(uid, pendingMap);
          result.failed.push({ title: label, error: failedCritical[0] });
          return;
        }

        delete pendingMap[book.sha256];
        writePendingMigrations(uid, pendingMap);
        recordMigratedHash(uid, book.sha256);
        result.migrated++;
      } catch (err) {
        result.failed.push({
          title: label,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        completed++;
        onProgress?.(completed, pending.length, label);
      }
    };

    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (cursor < pending.length) {
          const book = pending[cursor++];
          await migrateOne(book);
        }
      }),
    );

    await this.refreshQuota().catch(() => {});
    return result;
  }
}
