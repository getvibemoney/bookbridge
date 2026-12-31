import { translatorKeyError } from "../../../../shared/translator";
import { parseReaderMark } from "../../lib/reader-mark";
// Local-First StorageAdapter backed by OPFS (binary files) + IndexedDB (metadata, state, annotations, FSRS).
// Works 100% free and offline without any server account.

import { APPEARANCE_TOKENS, BOOKBRIDGE_CONFIG } from "../../generated/ssot";
import { extractCoverBlob } from "../../lib/cover-extractor";
import { exportAnnotationsMarkdown, exportAnnotationsW3C } from "../../lib/export-protocols";
import { convertToPreparedEpub, extractMetadata, randomHex32, sha256BlobHex } from "../../lib/format-converter";
import {
  FORMAT_MIME as MIME_BY_FORMAT,
  PREPARED_EPUB_FORMATS as PREPARED_FORMATS,
  VALID_BOOK_FORMATS as LOCAL_FORMATS,
  formatMime,
  isNativeFoliateFormat,
  isNativeReadableFormat,
} from "../../lib/formats";
import { STORES, idbDelete, idbGet, idbGetAll, idbPut, idbUpdate } from "./local-db";
import { handleLocalTrainerRequest } from "./local-trainer";
import { opfsFiles } from "./opfs-files";
import type {
  AiConfigState,
  ApiRequestOptions,
  AppearanceState,
  BookRecord,
  StorageAdapter,
  StorageUsage,
} from "./types";

interface StoredAnnotation {
  id: string;
  book_id: string;
  anchor: { scope: string; start: string | number; end: string | number; quote: string };
  color: string;
  note: string;
  created: number;
  deleted: boolean;
}

interface StoredBookmark {
  id: string;
  book_id: string;
  location: { type: string; value: string | number };
  label: string;
  created: number;
}

interface StoredReaderState {
  settings: Record<string, unknown>;
  overrides: string[];
  writer: string | null;
  seq: number;
  writerSeqs?: Record<string, number>;
}

interface StoredLocationReceipt {
  seq: number;
  location: BookRecord["location"];
}

function origBlobKey(bookId: string): string {
  return `orig-${bookId}`;
}

function prepBlobKey(bookId: string): string {
  return `prep-${bookId}.epub`;
}

function coverBlobKey(bookId: string): string {
  return `cover-${bookId}`;
}

function readerDefaults(engine: "pdf" | "epub" | "djvu"): Record<string, unknown> {
  const r = BOOKBRIDGE_CONFIG.ui.reader;
  if (engine === "epub") {
    return {
      paper: r.paper.default,
      font_size: r.epub.font_default,
      zoom: 1,
    };
  }
  const fitMap = r.navigation.pdf_fit_by_mode as Record<string, string>;
  return {
    paper: r.paper.default_fixed,
    scale: fitMap[r.default_mode] || "page-fit",
  };
}

function parseJsonBody(init?: RequestInit): Record<string, unknown> | null {
  if (!init?.body || typeof init.body !== "string") return null;
  try {
    const parsed = JSON.parse(init.body) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function jsonResp(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function sliceBlobWithRange(blob: Blob, requestHeaders: HeadersInit | undefined, contentType: string, filename: string): Response {
  const hdrs = new Headers(requestHeaders);
  const range = hdrs.get("range");
  const total = blob.size;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
    if (match) {
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
      if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start <= end && end < total) {
        const sliced = blob.slice(start, end + 1, contentType);
        return new Response(sliced, {
          status: 206,
          headers: {
            "content-type": contentType,
            "content-length": String(sliced.size),
            "content-range": `bytes ${start}-${end}/${total}`,
            "accept-ranges": "bytes",
            "content-disposition": `inline; filename="${encodeURIComponent(filename)}"`,
          },
        });
      }
    }
  }
  return new Response(blob, {
    status: 200,
    headers: {
      "content-type": contentType,
      "content-length": String(total),
      "accept-ranges": "bytes",
      "content-disposition": `inline; filename="${encodeURIComponent(filename)}"`,
    },
  });
}

export class LocalOpfsAdapter implements StorageAdapter {
  readonly mode = "local" as const;

  private origBlobCache = new Map<string, Blob>();

  private cacheOrigBlob(id: string, blob: Blob) {
    if (this.origBlobCache.has(id)) this.origBlobCache.delete(id);
    this.origBlobCache.set(id, blob);
    if (this.origBlobCache.size > BOOKBRIDGE_CONFIG.ui.library.local_blob_cache_entries) {
      const oldest = this.origBlobCache.keys().next().value;
      if (oldest !== undefined) this.origBlobCache.delete(oldest);
    }
  }

  async listRawBooks(): Promise<BookRecord[]> {
    return idbGetAll<BookRecord>(STORES.BOOKS);
  }

  async listBooks(opts?: { trash?: boolean; query?: string }): Promise<BookRecord[]> {
    const showTrash = Boolean(opts?.trash);
    const q = (opts?.query || "").trim().toLowerCase();
    const all = await this.listRawBooks();
    return all
      .filter((b) => Boolean(b.trashed) === showTrash)
      .filter((b) => !q || `${b.title} ${b.author} ${b.name}`.toLowerCase().includes(q))
      .sort((a, b) => (b.opened || b.added) - (a.opened || a.added));
  }

  async getBook(id: string): Promise<BookRecord | null> {
    return (await idbGet<BookRecord>(STORES.BOOKS, id)) ?? null;
  }

  async addFile(file: File, opts?: { title?: string; author?: string; coverUrl?: string }): Promise<BookRecord> {
    const name = file.name || "book";
    const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
    if (!LOCAL_FORMATS.has(ext)) {
      throw new Error(`Формат .${ext || "?"} не поддерживается. Доступны: ${BOOKBRIDGE_CONFIG.formats.input.map((f) => f.toUpperCase()).join(", ")}.`);
    }

    const [sha256, meta] = await Promise.all([sha256BlobHex(file), extractMetadata(file, ext)]);
    const nowSec = Math.floor(Date.now() / 1000);
    const baseFallback = name.replace(/\.[^.]+$/, "");
    const resolvedTitle =
      (meta.title && meta.title !== baseFallback ? meta.title : opts?.title || meta.title) || baseFallback;
    const resolvedAuthor = meta.author || opts?.author || "";

    const existing = (await this.listRawBooks()).find((b) => b.sha256 === sha256);
    if (existing) {
      let hasCover = Boolean(existing.hasCover) || Boolean(await opfsFiles.getFile(coverBlobKey(existing.id)));
      if (!hasCover) {
        const coverBlob = await extractCoverBlob(file, ext, opts?.coverUrl).catch(() => null);
        if (coverBlob) {
          await opfsFiles.putFile(coverBlobKey(existing.id), coverBlob);
          hasCover = true;
        }
      }
      const hasOrig = await opfsFiles.getFile(origBlobKey(existing.id));
      if (!hasOrig || hasOrig.size === 0 || (file.size > 0 && hasOrig.size !== file.size)) {
        await opfsFiles.putFile(origBlobKey(existing.id), file);
        this.cacheOrigBlob(existing.id, file);
      }
      // A repair restores the bytes, preserving edits and progress from any newer tab.
      const restored = await idbUpdate<BookRecord>(STORES.BOOKS, existing.id, current => current && ({
        ...current,
        trashed: false,
        sizeBytes: file.size || current.sizeBytes,
        hasCover: current.hasCover || hasCover,
        opened: nowSec,
      }));
      if (!restored) throw new Error("Книга удалена во время восстановления.");
      if (PREPARED_FORMATS.has(ext)) {
        const hasPrep = await opfsFiles.getFile(prepBlobKey(existing.id));
        if (!hasPrep || hasPrep.size === 0) {
          const epubBlob = await convertToPreparedEpub(file, ext, { title: restored.title, author: restored.author });
          if (epubBlob) await opfsFiles.putFile(prepBlobKey(existing.id), epubBlob);
        }
      }
      return restored;
    }

    const id = randomHex32();
    const coverBlob = await extractCoverBlob(file, ext, opts?.coverUrl).catch(() => null);
    let hasCover = false;
    if (coverBlob) {
      await opfsFiles.putFile(coverBlobKey(id), coverBlob);
      hasCover = true;
    }

    const record: BookRecord = {
      id,
      sha256,
      title: resolvedTitle,
      author: resolvedAuthor,
      name,
      format: ext,
      pages: meta.pages ?? null,
      characters: meta.characters ?? null,
      added: nowSec,
      opened: nowSec,
      position: 0,
      progress: 0,
      location: null,
      trashed: false,
      origin: "source",
      outputs: [],
      sizeBytes: file.size,
      uploaded: true,
      hasCover,
    };

    await opfsFiles.putFile(origBlobKey(id), file);
    this.cacheOrigBlob(id, file);
    if (PREPARED_FORMATS.has(ext)) {
      const epubBlob = await convertToPreparedEpub(file, ext, {
        title: resolvedTitle,
        author: resolvedAuthor,
      });
      if (epubBlob) {
        await opfsFiles.putFile(prepBlobKey(id), epubBlob);
      }
    }
    await idbPut(STORES.BOOKS, record);
    return record;
  }

  async updateDetails(id: string, title: string, author: string): Promise<BookRecord> {
    const next = await idbUpdate<BookRecord>(STORES.BOOKS, id, (book) => {
      if (!book) return undefined;
      return {
        ...book,
        title: title.trim() || book.title,
        author: author.trim(),
      };
    });
    if (!next) throw new Error("Книга не найдена.");
    return next;
  }

  async setTrashed(id: string, trashed: boolean): Promise<BookRecord> {
    const next = await idbUpdate<BookRecord>(STORES.BOOKS, id, (book) => {
      if (!book) return undefined;
      return { ...book, trashed };
    });
    if (!next) throw new Error("Книга не найдена.");
    return next;
  }

  async deletePermanently(id: string): Promise<void> {
    this.origBlobCache.delete(id);
    const [allAnnotations, allBookmarks] = await Promise.all([
      idbGetAll<StoredAnnotation>(STORES.ANNOTATIONS),
      idbGetAll<StoredBookmark>(STORES.BOOKMARKS),
    ]);
    await Promise.all([
      idbDelete(STORES.BOOKS, id),
      opfsFiles.deleteFile(origBlobKey(id)),
      opfsFiles.deleteFile(prepBlobKey(id)),
      opfsFiles.deleteFile(coverBlobKey(id)),
      idbDelete(STORES.READER_STATE, `source:${id}:epub`).catch(() => {}),
      idbDelete(STORES.READER_STATE, `source:${id}:pdf`).catch(() => {}),
      idbDelete(STORES.READER_STATE, `source:${id}:djvu`).catch(() => {}),
      idbDelete(STORES.READER_INDEXES, `source:${id}`).catch(() => {}),
      idbDelete(STORES.KV, `loc_writers:${id}`).catch(() => {}),
      ...allAnnotations.filter((a) => a.book_id === id).map((a) => idbDelete(STORES.ANNOTATIONS, a.id)),
      ...allBookmarks.filter((b) => b.book_id === id).map((b) => idbDelete(STORES.BOOKMARKS, b.id)),
    ]);
  }

  async getOriginalBlob(id: string): Promise<Blob | null> {
    const cached = this.origBlobCache.get(id);
    if (cached && cached.size > 0) return cached;
    const blob = await opfsFiles.getFile(origBlobKey(id));
    if (blob && blob.size > 0) this.cacheOrigBlob(id, blob);
    return blob;
  }

  async getCoverBlob(id: string): Promise<Blob | null> {
    return opfsFiles.getFile(coverBlobKey(id));
  }

  async saveCover(id: string, blob: Blob): Promise<boolean> {
    if (!(await this.getBook(id))) return false;
    await opfsFiles.putFile(coverBlobKey(id), blob);
    const updated = await idbUpdate<BookRecord>(STORES.BOOKS, id, (cur) => (cur ? { ...cur, hasCover: true } : undefined));
    if (!updated) {
      await opfsFiles.deleteFile(coverBlobKey(id)).catch(() => {});
      return false;
    }
    return true;
  }

  async getPreparedEpubBlob(id: string): Promise<Blob | null> {
    return opfsFiles.getFile(prepBlobKey(id));
  }

  async ensureReadable(book: BookRecord): Promise<boolean> {
    if (isNativeReadableFormat(book.format)) {
      return Boolean(await this.getOriginalBlob(book.id));
    }
    if (PREPARED_FORMATS.has(book.format)) {
      const prep = await this.getPreparedEpubBlob(book.id);
      if (prep) return true;
      const orig = await this.getOriginalBlob(book.id);
      if (!orig) return false;
      const epubBlob = await convertToPreparedEpub(orig, book.format, {
        title: book.title,
        author: book.author,
      });
      if (!epubBlob) return false;
      await opfsFiles.putFile(prepBlobKey(book.id), epubBlob);
      return true;
    }
    return false;
  }

  async savePosition(id: string, page: number, pages?: number): Promise<void> {
    await idbUpdate<BookRecord>(STORES.BOOKS, id, (book) => {
      if (!book) return undefined;
      const effectivePages = pages && Number.isInteger(pages) && pages > 0 ? pages : book.pages;
      const progress =
        effectivePages && effectivePages > 1 ? Math.min(1, Math.max(0, page / (effectivePages - 1))) : book.progress;
      return {
        ...book,
        pages: effectivePages ?? null,
        position: page,
        progress,
        location: { type: "pdf_page", value: page },
        opened: Math.floor(Date.now() / 1000),
      };
    });
  }

  async saveProgress(id: string, progress: number): Promise<void> {
    await idbUpdate<BookRecord>(STORES.BOOKS, id, (book) => {
      if (!book) return undefined;
      return {
        ...book,
        progress: Math.min(1, Math.max(0, progress)),
        opened: Math.floor(Date.now() / 1000),
      };
    });
  }

  async getAppearance(): Promise<AppearanceState> {
    const addon = BOOKBRIDGE_CONFIG.ui.reader.addons.find((a) => a.id === "appearance")!;
    const saved = (await idbGet<Record<string, unknown>>(STORES.KV, "appearance")) ?? {};
    return {
      values: { ...addon.defaults, ...saved },
      overrides: saved,
      tokens: APPEARANCE_TOKENS,
    };
  }

  async saveAppearance(overrides: Record<string, unknown>, merge = false): Promise<AppearanceState> {
    await idbUpdate<Record<string, unknown>>(STORES.KV, "appearance", (prevRaw) => {
      const prev = prevRaw ?? {};
      if (merge) {
        const next: Record<string, unknown> = { ...prev };
        for (const [k, v] of Object.entries(overrides)) {
          if (v === null) delete next[k];
          else next[k] = v;
        }
        return next;
      }
      const next: Record<string, unknown> = { ...overrides };
      if (!("font_size" in next) && typeof prev.font_size === "number") next.font_size = prev.font_size;
      if (!("paper" in next) && typeof prev.paper === "string") next.paper = prev.paper;
      return next;
    });
    return this.getAppearance();
  }

  async getAiConfig(): Promise<AiConfigState> {
    const saved = (await idbGet<Partial<AiConfigState> & { apiKey?: string }>(STORES.KV, "ai_config")) ?? {};
    return {
      provider: "openai_compatible",
      baseUrl: saved.baseUrl || "",
      model: saved.model || "",
      hasApiKey: Boolean(saved.apiKey),
      sourceLang: saved.sourceLang || BOOKBRIDGE_CONFIG.translation.source,
      targetLang: saved.targetLang || BOOKBRIDGE_CONFIG.translation.target,
      languages: BOOKBRIDGE_CONFIG.languages,
    };
  }

  async saveAiConfig(payload: {
    provider: "workers_ai" | "openai_compatible";
    baseUrl: string;
    model: string;
    sourceLang: string;
    targetLang: string;
    apiKey?: string;
  }): Promise<AiConfigState> {
    const prev = (await idbGet<{ apiKey?: string; baseUrl?: string }>(STORES.KV, "ai_config")) ?? {};
    const error = translatorKeyError(payload.provider, payload.baseUrl, prev.baseUrl, Boolean(prev.apiKey), payload.apiKey);
    if (error) throw new Error(error);
    const apiKey = payload.apiKey !== undefined ? payload.apiKey : prev.apiKey || "";
    await idbPut(
      STORES.KV,
      {
        provider: payload.provider,
        baseUrl: payload.baseUrl,
        model: payload.model,
        sourceLang: payload.sourceLang,
        targetLang: payload.targetLang,
        apiKey,
      },
      "ai_config",
    );
    return this.getAiConfig();
  }

  async probeTranslation(payload: {
    text: string;
    source?: string;
    target?: string;
  }): Promise<{ translation: string; model: string; seconds: number }> {
    const saved = (await idbGet<{
      provider?: string;
      baseUrl?: string;
      model?: string;
      apiKey?: string;
      sourceLang?: string;
      targetLang?: string;
    }>(STORES.KV, "ai_config")) ?? {};

    if (saved.provider === "openai_compatible" && saved.baseUrl && saved.apiKey) {
      const started = performance.now();
      const source = payload.source || saved.sourceLang || BOOKBRIDGE_CONFIG.translation.source;
      const target = payload.target || saved.targetLang || BOOKBRIDGE_CONFIG.translation.target;
      const endpoint = `${saved.baseUrl.replace(/\/+$/, "")}/chat/completions`;
      const resp = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${saved.apiKey}`,
        },
        body: JSON.stringify({
          model: saved.model || BOOKBRIDGE_CONFIG.translation.cloud.compatible_model,
          temperature: 0.1,
          messages: [
            {
              role: "system",
              content: `Translate from ${source} to ${target}. Reply only with the translation.`,
            },
            { role: "user", content: payload.text },
          ],
        }),
      });
      if (!resp.ok) throw new Error(`Ошибка внешнего API (${resp.status})`);
      const data = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
      const translation = data.choices?.[0]?.message?.content?.trim() || "";
      return {
        translation,
        model: saved.model || BOOKBRIDGE_CONFIG.translation.cloud.compatible_model,
        seconds: Number(((performance.now() - started) / 1000).toFixed(2)),
      };
    }

    throw new Error("В локальном режиме укажите свой API-ключ в Настройках или войдите в Облако для Workers AI.");
  }

  async getStorageUsage(): Promise<StorageUsage> {
    const est = await opfsFiles.estimateUsage();
    const books = await this.listRawBooks();
    const sumBytes = books.reduce((acc, b) => acc + (b.sizeBytes || 0), 0);
    return {
      kind: est.kind,
      usedBytes: Math.max(sumBytes, est.usedBytes),
      quotaBytes: est.quotaBytes,
      label: est.kind === "opfs" ? "Локально (OPFS)" : "Локально (IndexedDB)",
    };
  }

  async apiJson<T = unknown>(path: string, body?: unknown, opts: ApiRequestOptions = {}): Promise<T> {
    const method = opts.method || (body === undefined ? "GET" : "POST");
    const resp = await this.handleApiRequest(path, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const ct = resp.headers.get("content-type") || "";
    const data = ct.includes("application/json") ? await resp.json() : await resp.text();
    if (!resp.ok) {
      const msg = typeof data === "object" && data && "error" in data ? String((data as { error: unknown }).error) : `HTTP ${resp.status}`;
      throw new Error(msg);
    }
    return data as T;
  }

  async handleApiRequest(pathWithQuery: string, init?: RequestInit): Promise<Response> {
    const url = new URL(pathWithQuery, window.location.origin);
    const pathname = url.pathname;
    const method = (init?.method || "GET").toUpperCase();
    const body = parseJsonBody(init);

    try {
      // 1. Reader binary book & original source
      if (pathname === "/api/source" && (method === "GET" || method === "HEAD")) {
        const id = url.searchParams.get("id") || "";
        const book = await this.getBook(id);
        const blob = book ? await this.getOriginalBlob(id) : null;
        if (!book || !blob) return jsonResp({ error: "Файл не найден." }, 404);
        const ct = MIME_BY_FORMAT[book.format] || "application/octet-stream";
        return sliceBlobWithRange(blob, init?.headers, ct, book.name);
      }

      if (pathname === "/api/library/cover" && (method === "GET" || method === "HEAD")) {
        const id = url.searchParams.get("id") || "";
        const cover = id ? await this.getCoverBlob(id) : null;
        if (!cover) return new Response(null, { status: 204 });
        return new Response(method === "HEAD" ? null : cover, {
          status: 200,
          headers: {
            "content-type": cover.type || "image/webp",
            "content-length": String(cover.size),
          },
        });
      }

      if (pathname === "/api/reader/book" && (method === "GET" || method === "HEAD")) {
        const id = url.searchParams.get("id") || "";
        const book = await this.getBook(id);
        if (!book) return jsonResp({ error: "Книга не найдена." }, 404);
        const prepared = book.format === "epub" ? null : await this.getPreparedEpubBlob(id);
        const isNativeFoliate = isNativeFoliateFormat(book.format);
        const blob = prepared || (isNativeFoliate ? await this.getOriginalBlob(id) : null);
        if (!blob) return jsonResp({ error: "Подготовленный EPUB недоступен." }, 404);
        const contentType = prepared ? MIME_BY_FORMAT.epub : formatMime(book.format, MIME_BY_FORMAT.epub);
        return new Response(method === "HEAD" ? null : blob, {
          status: 200,
          headers: {
            "content-type": contentType,
            "content-length": String(blob.size),
          },
        });
      }

      // 2. Library routes
      if (pathname === "/api/library" && method === "GET") {
        const trash = url.searchParams.get("trash") === "1";
        const q = url.searchParams.get("q") || "";
        return jsonResp({ books: await this.listBooks({ trash, query: q }) });
      }

      if (pathname === "/api/library/book" && method === "GET") {
        const id = url.searchParams.get("id") || "";
        const book = await this.getBook(id);
        if (!book) return jsonResp({ error: "Книга не найдена." }, 404);
        return jsonResp(book);
      }

      if (pathname === "/api/library/position" && method === "POST") {
        const id = typeof body?.id === "string" ? body.id : "";
        const page = typeof body?.page === "number" ? body.page : 0;
        const pages = typeof body?.pages === "number" ? body.pages : undefined;
        await this.savePosition(id, page, pages);
        return jsonResp(await this.getBook(id));
      }

      if (pathname === "/api/library/progress" && method === "POST") {
        const id = typeof body?.id === "string" ? body.id : "";
        const progress = typeof body?.progress === "number" ? body.progress : 0;
        await this.saveProgress(id, progress);
        return jsonResp({ id, progress });
      }

      if (pathname === "/api/library/location" && method === "POST") {
        const id = typeof body?.id === "string" ? body.id : "";
        const loc = (body?.location ?? null) as BookRecord["location"];
        const current = await this.getBook(id);
        if (!current) return jsonResp({ error: "Книга не найдена." }, 404);

        const writer = typeof body?.writer === "string" ? body.writer : null;
        const seq = typeof body?.seq === "number" && Number.isInteger(body.seq) ? body.seq : null;
        if (writer && seq !== null) {
          const receiptsKey = `loc_writers:${id}`;
          const receipts = (await idbGet<Record<string, StoredLocationReceipt>>(STORES.KV, receiptsKey)) ?? {};
          const prev = receipts[writer];
          if (prev && seq === prev.seq && JSON.stringify(prev.location) !== JSON.stringify(loc)) {
            return jsonResp({ error: "Конфликт номера записи позиции." }, 409);
          }
          if (prev && seq <= prev.seq) {
            return jsonResp({
              ...current,
              write: {
                writer,
                seq: prev.seq,
                location: prev.location,
                applied: false,
              },
            });
          }
          receipts[writer] = { seq, location: loc };
          await idbPut(STORES.KV, receipts, receiptsKey);
        }

        const updated = await idbUpdate<BookRecord>(STORES.BOOKS, id, (book) => {
          if (!book) return undefined;
          return {
            ...book,
            location: loc,
            opened: Math.floor(Date.now() / 1000),
          };
        });
        if (!updated) return jsonResp({ error: "Книга не найдена." }, 404);
        if (writer && seq !== null) {
          return jsonResp({
            ...updated,
            write: {
              writer,
              seq,
              location: loc,
              applied: true,
            },
          });
        }
        return jsonResp(updated);
      }

      if (pathname === "/api/library_archive/book" && method === "GET") {
        const id = url.searchParams.get("id") || "";
        const book = await this.getBook(id);
        if (!book) return jsonResp({ error: "Книга не найдена." }, 404);
        return jsonResp({ rows: [{ id: "original", name: book.name, format: book.format, sha256: book.sha256 }] });
      }

      // 3. Reader preferences, state, appearance, index
      if (pathname === "/api/reader/preferences") {
        const r = BOOKBRIDGE_CONFIG.ui.reader;
        const saved = (await idbGet<{ mode?: string; spread?: string }>(STORES.KV, "reader_prefs")) ?? {};
        let mode = saved.mode && r.modes.some((m) => m.id === saved.mode) ? saved.mode : r.default_mode;
        let spread = saved.spread && r.spreads.some((s) => s.id === saved.spread) ? saved.spread : r.default_spread;
        if (method === "POST") {
          if (typeof body?.mode === "string" && r.modes.some((m) => m.id === body.mode)) mode = body.mode;
          if (typeof body?.spread === "string" && r.spreads.some((s) => s.id === body.spread)) spread = body.spread;
          await idbPut(STORES.KV, { mode, spread }, "reader_prefs");
        }
        return jsonResp({
          sheets: BOOKBRIDGE_CONFIG.ui.sheets,
          reader: r,
          mode,
          spread,
          selection_limit: BOOKBRIDGE_CONFIG.ui.quick_translation.max_chars,
          location_protocol: 1,
        });
      }

      if (pathname === "/api/reader/state") {
        const kind = (method === "GET" ? url.searchParams.get("kind") : String(body?.kind || "source")) || "source";
        const bookId = (method === "GET" ? url.searchParams.get("id") : String(body?.id || "")) || "";
        const rawEngine = (method === "GET" ? url.searchParams.get("engine") : String(body?.engine || "epub")) || "epub";
        const engine = (rawEngine === "foliate" ? "epub" : rawEngine) as "pdf" | "epub" | "djvu";
        const key = `${kind}:${bookId}:${engine}`;
        const defaults = { ...readerDefaults(engine) };
        const savedApp = (await idbGet<Record<string, unknown>>(STORES.KV, "appearance")) ?? {};
        const r = BOOKBRIDGE_CONFIG.ui.reader;
        if (engine === "epub") {
          if (
            typeof savedApp.font_size === "number" &&
            Number.isInteger(savedApp.font_size) &&
            savedApp.font_size >= r.epub.font_min &&
            savedApp.font_size <= r.epub.font_max
          ) {
            defaults.font_size = savedApp.font_size;
          }
          if (typeof savedApp.paper === "string" && r.paper.formats.some((p) => p.id === savedApp.paper)) {
            defaults.paper = savedApp.paper;
          }
        } else if (typeof savedApp.paper === "string") {
          const fixedFormats = r.paper.formats.filter((p) => !("ratio" in p && p.ratio));
          if (fixedFormats.some((p) => p.id === savedApp.paper)) defaults.paper = savedApp.paper;
        }
        if (method === "GET") {
          const existing = await idbGet<StoredReaderState>(STORES.READER_STATE, key);
          return jsonResp({
            settings: { ...defaults, ...(existing?.settings || {}) },
            overrides: existing?.overrides || [],
            writer: existing?.writer ?? null,
            seq: existing?.seq ?? 0,
            warning: false,
          });
        }
        if (method === "POST") {
          const changes = (body?.changes && typeof body.changes === "object" ? body.changes : {}) as Record<string, unknown>;
          const writer = typeof body?.writer === "string" ? body.writer : null;
          const incomingSeq = typeof body?.seq === "number" && Number.isInteger(body.seq) ? body.seq : null;
          let finalState: StoredReaderState | undefined;
          await idbUpdate<StoredReaderState>(STORES.READER_STATE, key, (existing) => {
            const seq = incomingSeq !== null ? incomingSeq : (existing?.seq || 0) + 1;
            if (writer && existing) {
              const prevSeq = existing.writerSeqs?.[writer] ?? (existing.writer === writer ? existing.seq : 0);
              if (seq <= prevSeq) {
                finalState = existing;
                return undefined;
              }
            }
            const nextOverrides: Record<string, unknown> = { ...(existing?.settings || {}) };
            for (const [k, v] of Object.entries(changes)) {
              if (v === null) delete nextOverrides[k];
              else nextOverrides[k] = v;
            }
            const nextWriterSeqs: Record<string, number> = { ...(existing?.writerSeqs || {}) };
            if (writer) nextWriterSeqs[writer] = seq;
            const nextState: StoredReaderState = {
              settings: nextOverrides,
              overrides: Object.keys(nextOverrides),
              writer,
              seq,
              writerSeqs: nextWriterSeqs,
            };
            finalState = nextState;
            return nextState;
          });
          const state = finalState ?? { settings: {}, overrides: [], writer, seq: incomingSeq ?? 0 };
          return jsonResp({
            settings: { ...defaults, ...(state.settings || {}) },
            overrides: state.overrides || [],
            writer: state.writer ?? null,
            seq: state.seq ?? 0,
            warning: false,
          });
        }
      }

      if (pathname === "/api/reader/appearance") {
        if (method === "GET") return jsonResp(await this.getAppearance());
        if (method === "POST") {
          const overrides = (body?.overrides && typeof body.overrides === "object" ? body.overrides : {}) as Record<string, unknown>;
          return jsonResp(await this.saveAppearance(overrides, body?.merge === true));
        }
      }

      if (pathname === "/api/reader/index") {
        const kind = (method === "GET" ? url.searchParams.get("kind") : String(body?.kind || "source")) || "source";
        const id = (method === "GET" ? url.searchParams.get("id") : String(body?.id || "")) || "";
        const book = await this.getBook(id);
        if (!book) return jsonResp({ error: "Книга не найдена." }, 404);
        const cacheKey = `${kind}:${id}`;
        if (method === "GET") {
          const cached = await idbGet<{ key: string; locations: unknown[] }>(STORES.READER_INDEXES, cacheKey);
          if (cached && cached.key === book.sha256) {
            return jsonResp({ key: book.sha256, locations: cached.locations });
          }
          return jsonResp({ key: book.sha256, locations: null });
        }
        if (method === "POST") {
          const locations = Array.isArray(body?.locations) ? body.locations : [];
          await idbPut(STORES.READER_INDEXES, { key: book.sha256, locations }, cacheKey);
          return jsonResp({ key: book.sha256, locations });
        }
      }

      if (pathname === "/api/reader/footnotes" && method === "GET") {
        return jsonResp({ footnotes: [] });
      }
      if (pathname === "/api/reader_fonts/list" && method === "GET") {
        const fonts = (await idbGet<Array<{ id: string; name: string; family: string; format: string }>>(STORES.KV, "reader_fonts")) ?? [];
        return jsonResp({ fonts });
      }
      if (pathname === "/api/reader_fonts/upload" && method === "POST") {
        const rawName = decodeURIComponent(new Headers(init?.headers).get("x-filename") || "font.woff2");
        const ext = (rawName.split(".").pop() || "woff2").toLowerCase();
        if (!["woff2", "ttf", "otf"].includes(ext)) {
          return jsonResp({ error: "Supported font formats: woff2, ttf, otf." }, 400);
        }
        const blob =
          init?.body instanceof Blob
            ? init.body
            : init?.body instanceof ArrayBuffer || ArrayBuffer.isView(init?.body)
              ? new Blob([init.body as ArrayBuffer])
              : null;
        if (!blob || blob.size <= 0) return jsonResp({ error: "Пустой файл шрифта." }, 400);
        const id = randomHex32();
        const family = rawName.replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9 _-]/g, "").trim() || `Font-${id.slice(0, 6)}`;
        await opfsFiles.putFile(`font-${id}.${ext}`, blob);
        const list = (await idbGet<Array<{ id: string; name: string; family: string; format: string }>>(STORES.KV, "reader_fonts")) ?? [];
        const entry = { id, name: rawName, family, format: ext };
        const nextList = [...list, entry];
        await idbPut(STORES.KV, nextList, "reader_fonts");
        return jsonResp({ font: entry, fonts: nextList }, 201);
      }
      if (pathname === "/api/reader_fonts/file" && method === "GET") {
        const fid = url.searchParams.get("id") || "";
        const list = (await idbGet<Array<{ id: string; name: string; family: string; format: string }>>(STORES.KV, "reader_fonts")) ?? [];
        const found = list.find((f) => f.id === fid);
        const blob = found ? await opfsFiles.getFile(`font-${found.id}.${found.format}`) : null;
        if (!found || !blob) return jsonResp({ error: "Шрифт не найден." }, 404);
        return new Response(blob, { status: 200, headers: { "content-type": `font/${found.format}` } });
      }
      if (pathname === "/api/reader_fonts/remove" && method === "POST") {
        const fid = typeof body?.id === "string" ? body.id : "";
        const list = (await idbGet<Array<{ id: string; name: string; family: string; format: string }>>(STORES.KV, "reader_fonts")) ?? [];
        const found = list.find((f) => f.id === fid);
        if (found) await opfsFiles.deleteFile(`font-${found.id}.${found.format}`).catch(() => {});
        const nextList = list.filter((f) => f.id !== fid);
        await idbPut(STORES.KV, nextList, "reader_fonts");
        return jsonResp({ fonts: nextList });
      }

      // 4. Bookmarks
      if (pathname === "/api/reader/bookmarks" && method === "GET") {
        const id = url.searchParams.get("id") || "";
        const all = await idbGetAll<StoredBookmark>(STORES.BOOKMARKS);
        if (!id) {
          const active = new Set((await this.listBooks()).filter(book => !book.trashed).map(book => book.id));
          return jsonResp({ marks: all.filter(m => active.has(m.book_id)) });
        }
        return jsonResp({ book_id: id, marks: all.filter((m) => m.book_id === id) });
      }
      if (pathname === "/api/reader/bookmarks" && method === "POST") {
        const id = typeof body?.id === "string" ? body.id : "";
        const location = body?.location as StoredBookmark["location"];
        const label = typeof body?.label === "string" ? body.label : "";
        const bm: StoredBookmark = {
          id: randomHex32(),
          book_id: id,
          location,
          label,
          created: Math.floor(Date.now() / 1000),
        };
        await idbPut(STORES.BOOKMARKS, bm);
        const all = await idbGetAll<StoredBookmark>(STORES.BOOKMARKS);
        return jsonResp({ book_id: id, marks: all.filter((m) => m.book_id === id) });
      }
      if (pathname === "/api/reader/bookmarks/remove" && method === "POST") {
        const id = typeof body?.id === "string" ? body.id : "";
        const markId = typeof body?.mark_id === "string" ? body.mark_id : "";
        await idbDelete(STORES.BOOKMARKS, markId);
        const all = await idbGetAll<StoredBookmark>(STORES.BOOKMARKS);
        return jsonResp({ book_id: id, marks: all.filter((m) => m.book_id === id) });
      }

      // 5. Annotations
      if (pathname === "/api/reader/annotations" && method === "GET") {
        const bookId = url.searchParams.get("id");
        const all = await idbGetAll<StoredAnnotation>(STORES.ANNOTATIONS);
        const books = await idbGetAll<BookRecord>(STORES.BOOKS);
        const titles = new Map(books.map((b) => [b.id, b.title]));
        const marks = all
          .filter((a) => !a.deleted && (!bookId || a.book_id === bookId))
          .map((a) => ({ ...a, book_title: titles.get(a.book_id) || "" }));
        return jsonResp({ book_id: bookId || null, marks });
      }
      if (pathname === "/api/reader/annotations" && method === "POST") {
        const ui = BOOKBRIDGE_CONFIG.ui;
        const options = ui.reader.addons.find((a) => a.id === "selection")?.annotations;
        const markData = parseReaderMark(body, options, ui.quick_translation.max_chars);
        if (!markData) return jsonResp({ error: ui.reader.labels.error }, 400);
        const { bookId, color, note, anchor } = markData;
        const all = await idbGetAll<StoredAnnotation>(STORES.ANNOTATIONS);
        const existing = all.find(
          (a) =>
            !a.deleted &&
            a.book_id === bookId &&
            a.anchor.scope === anchor.scope &&
            a.anchor.start === anchor.start &&
            a.anchor.end === anchor.end &&
            a.anchor.quote === anchor.quote,
        );
        const mark: StoredAnnotation = existing
          ? { ...existing, color, note }
          : {
              id: randomHex32(),
              book_id: bookId,
              anchor,
              color,
              note,
              created: Math.floor(Date.now() / 1000),
              deleted: false,
            };
        await idbPut(STORES.ANNOTATIONS, mark);
        const nextAll = await idbGetAll<StoredAnnotation>(STORES.ANNOTATIONS);
        return jsonResp({
          book_id: bookId,
          marks: nextAll.filter((a) => !a.deleted && a.book_id === bookId),
        });
      }
      if (pathname === "/api/reader/annotations/remove" && method === "POST") {
        const bookId = typeof body?.id === "string" ? body.id : "";
        const markId = typeof body?.mark_id === "string" ? body.mark_id : "";
        const existing = await idbGet<StoredAnnotation>(STORES.ANNOTATIONS, markId);
        if (existing?.book_id === bookId) await idbPut(STORES.ANNOTATIONS, { ...existing, deleted: true });
        const nextAll = await idbGetAll<StoredAnnotation>(STORES.ANNOTATIONS);
        return jsonResp({
          book_id: bookId,
          marks: nextAll.filter((a) => !a.deleted && a.book_id === bookId),
        });
      }
      if (pathname === "/api/reader/annotations/restore" && method === "POST") {
        const bookId = typeof body?.id === "string" ? body.id : "";
        const markId = typeof body?.mark_id === "string" ? body.mark_id : "";
        const existing = await idbGet<StoredAnnotation>(STORES.ANNOTATIONS, markId);
        if (existing?.book_id === bookId) await idbPut(STORES.ANNOTATIONS, { ...existing, deleted: false });
        const nextAll = await idbGetAll<StoredAnnotation>(STORES.ANNOTATIONS);
        return jsonResp({
          book_id: bookId,
          marks: nextAll.filter((a) => !a.deleted && a.book_id === bookId),
        });
      }
      if (pathname === "/api/reader/annotations/export" && method === "GET") {
        const bookId = url.searchParams.get("id");
        const fmt = (url.searchParams.get("format") || "json").toLowerCase();
        const [all, books] = await Promise.all([
          idbGetAll<StoredAnnotation>(STORES.ANNOTATIONS),
          idbGetAll<BookRecord>(STORES.BOOKS),
        ]);
        const bookTitles = new Map(books.map((b) => [b.id, b.title]));
        const marks = all
          .filter((a) => !a.deleted && (!bookId || a.book_id === bookId))
          .map((a) => ({ ...a, book_title: bookTitles.get(a.book_id) || "" }));
        if (fmt === "w3c" || fmt === "jsonld") {
          return new Response(exportAnnotationsW3C(marks, books), {
            headers: {
              "content-type": "application/ld+json; charset=utf-8",
              "content-disposition": 'attachment; filename="bookbridge-annotations.jsonld"',
            },
          });
        }
        if (fmt === "markdown" || fmt === "md") {
          return new Response(exportAnnotationsMarkdown(marks, books), {
            headers: {
              "content-type": "text/markdown; charset=utf-8",
              "content-disposition": 'attachment; filename="bookbridge-annotations.md"',
            },
          });
        }
        return new Response(JSON.stringify({ type: "bookbridge.annotations", version: 1, books, marks }, null, 2), {
          headers: {
            "content-type": "application/json; charset=utf-8",
            "content-disposition": 'attachment; filename="BookBridge-notes.json"',
          },
        });
      }

      // 6. Probe translation & batch bilingual translation
      if (pathname === "/api/ai/config" && method === "GET") {
        return jsonResp(await this.getAiConfig());
      }
      if (pathname === "/api/probe" && method === "POST") {
        const text = typeof body?.text === "string" ? body.text : "";
        const res = await this.probeTranslation({
          text,
          source: typeof body?.source === "string" ? body.source : undefined,
          target: typeof body?.target === "string" ? body.target : undefined,
        });
        return jsonResp(res);
      }

      if (pathname === "/api/probe/batch" && method === "POST") {
        const rawItems = Array.isArray(body?.items) ? body.items : [];
        const items = rawItems
          .map((it) => (typeof it === "string" ? it.trim().slice(0, 1500) : ""))
          .filter(Boolean)
          .slice(0, 12);
        if (!items.length) return jsonResp({ translations: [], unavailable: true, error: "Пустой список абзацев." });
        const source = typeof body?.source === "string" ? body.source : undefined;
        const target = typeof body?.target === "string" ? body.target : undefined;
        try {
          const translations: string[] = [];
          let model = "";
          for (const item of items) {
            const res = await this.probeTranslation({ text: item, source, target });
            translations.push(res.translation);
            if (!model) model = res.model;
          }
          return jsonResp({ translations, model });
        } catch (err) {
          return jsonResp({
            translations: [],
            unavailable: true,
            error: err instanceof Error ? err.message : "Перевод недоступен.",
          });
        }
      }

      // 7. Trainer routes
      if (pathname.startsWith("/api/trainer/")) {
        const out = await handleLocalTrainerRequest(pathname, url, method, body, async (text) => {
          try {
            const res = await this.probeTranslation({ text });
            return { translation: res.translation, model: res.model };
          } catch (err) {
            return { translation: "", error: err instanceof Error ? err.message : "Перевод недоступен" };
          }
        });
        return out instanceof Response ? out : jsonResp(out);
      }

      return jsonResp({ error: `Not found: ${pathname}` }, 404);
    } catch (err) {
      const status = typeof (err as { status?: number })?.status === "number" ? (err as { status: number }).status : 400;
      return jsonResp({ error: err instanceof Error ? err.message : String(err) }, status);
    }
  }
}
