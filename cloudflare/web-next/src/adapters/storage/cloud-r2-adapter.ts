// Cloud StorageAdapter backed by Cloudflare Workers (D1 + R2 + Durable Object WebSocket + Workers AI).

import { BOOKBRIDGE_CONFIG } from "../../generated/ssot";
import { enqueueOfflineOp } from "../../lib/cloud-sync";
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

export class CloudR2SyncAdapter implements StorageAdapter {
  readonly mode = "cloud" as const;
  private usedBytes = 0;
  private quotaBytes = 2 * 1024 * 1024 * 1024;
  private onAuthExpired?: () => void;

  constructor(opts?: { usedBytes?: number; quotaBytes?: number; onAuthExpired?: () => void }) {
    if (opts?.usedBytes !== undefined) this.usedBytes = opts.usedBytes;
    if (opts?.quotaBytes !== undefined) this.quotaBytes = opts.quotaBytes;
    this.onAuthExpired = opts?.onAuthExpired;
  }

  setQuota(usedBytes: number, quotaBytes: number) {
    this.usedBytes = usedBytes;
    this.quotaBytes = quotaBytes;
  }

  async apiJson<T = unknown>(path: string, body?: unknown, opts: ApiRequestOptions = {}): Promise<T> {
    const method = opts.method || (body === undefined ? "GET" : "POST");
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

    if (path === "/api/library/location" || path === "/api/library/position" || path === "/api/library/progress") {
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
      if (
        method === "POST" &&
        (path === "/api/library/position" || path === "/api/library/progress" || path === "/api/library/location")
      ) {
        await enqueueOfflineOp(path, body);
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
    const parts: Array<{ partNumber: number; etag: string }> = [];
    try {
      let partNumber = 1;
      for (let offset = 0; offset < blob.size; offset += partSize) {
        const chunk = blob.slice(offset, Math.min(blob.size, offset + partSize));
        const res = await this.apiJson<{ partNumber: number; etag: string }>(
          `/api/books/${encodeURIComponent(bookId)}/file/multipart/part?uploadId=${encodeURIComponent(started.uploadId)}&partNumber=${partNumber}`,
          chunk,
          { method: "PUT", contentType: "application/octet-stream" },
        );
        parts.push(res);
        partNumber++;
      }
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

    const created = await this.apiJson<{ id: string }>("/api/books", {
      sha256,
      name,
      title: resolvedTitle,
      author: resolvedAuthor,
      format: ext,
      ...(meta.characters ? { characters: meta.characters } : {}),
    });

    await this.uploadBookBlob(created.id, file);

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
    return this.apiJson<BookRecord>("/api/library/trash", { id, trashed });
  }

  async deletePermanently(id: string): Promise<void> {
    await this.apiJson(`/api/books/${encodeURIComponent(id)}`, undefined, { method: "DELETE" });
    await this.refreshQuota().catch(() => {});
  }

  async getOriginalBlob(id: string): Promise<Blob | null> {
    const resp = await fetch(`/api/source?id=${encodeURIComponent(id)}`, { credentials: "same-origin" });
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

  async countMigratableLocalBooks(local: LocalOpfsAdapter): Promise<BookRecord[]> {
    const [localBooks, cloudBooks] = await Promise.all([
      local.listRawBooks(),
      this.listBooks({ trash: false }),
    ]);
    const cloudHashes = new Set(cloudBooks.map((b) => b.sha256));
    return localBooks.filter((b) => !b.trashed && !cloudHashes.has(b.sha256));
  }

  async migrateFromLocal(
    local: LocalOpfsAdapter,
    onProgress?: (done: number, total: number, title: string) => void,
  ): Promise<number> {
    const pending = await this.countMigratableLocalBooks(local);
    let done = 0;
    for (const book of pending) {
      onProgress?.(done, pending.length, book.title || book.name);
      const blob = await local.getOriginalBlob(book.id);
      if (!blob) {
        done++;
        continue;
      }
      const created = await this.apiJson<{ id: string }>("/api/books", {
        sha256: book.sha256,
        name: book.name,
        title: book.title,
        author: book.author,
        format: book.format,
        ...(book.characters ? { characters: book.characters } : {}),
      });
      await this.uploadBookBlob(created.id, blob);
      const prep = await local.getPreparedEpubBlob(book.id);
      if (prep) {
        await this.apiJson(`/api/books/${encodeURIComponent(created.id)}/prepared-epub`, prep, {
          method: "PUT",
          contentType: "application/epub+zip",
        });
      }
      const cover = await local.getCoverBlob(book.id);
      if (cover) {
        await this.apiJson(`/api/books/${encodeURIComponent(created.id)}/cover`, cover, {
          method: "PUT",
          contentType: cover.type || "image/png",
        }).catch(() => {});
      }
      if (book.location) {
        await this.apiJson("/api/library/location", { id: created.id, location: book.location }).catch(() => {});
      } else if (book.position > 0) {
        await this.apiJson("/api/library/position", { id: created.id, page: book.position }).catch(() => {});
      }
      if (book.progress > 0) {
        await this.apiJson("/api/library/progress", { id: created.id, progress: book.progress }).catch(() => {});
      }
      done++;
    }
    await this.refreshQuota().catch(() => {});
    return done;
  }
}
