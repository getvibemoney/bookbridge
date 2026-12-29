import type { AppEnv } from "../env";
import { BOOKBRIDGE_CONFIG } from "../generated/config";
import {
  asObject,
  fail,
  HEX32_RE,
  json,
  LIST_LIMIT,
  newId,
  nowMs,
  num,
  optStr,
  safeDecode,
  SHA256_RE,
  str,
} from "../core/http";
import { recordSyncEvent } from "../core/sync-log";
import {
  deleteR2ObjectIfUnreferenced,
  getUserStorageUsed,
  MAX_SINGLE_PART_BYTES,
  MULTIPART_PART_BYTES,
  putBookStreamWithExpectedHash,
  putUploadStream,
  getEffectiveQuotaBytes,
  streamR2Object,
} from "../adapters/storage-r2";
import { FORMAT_MIME, getFormatMime, isNativeFoliate } from "../core/formats";

export { FORMAT_MIME };

interface BookRow {
  id: string;
  user_id: string;
  sha256: string;
  title: string;
  author: string;
  name: string;
  format: string;
  pages: number | null;
  characters: number | null;
  r2_key: string | null;
  size_bytes: number | null;
  uploaded: number;
  trashed_at: number | null;
  deleted_at: number | null;
  cover_r2_key: string | null;
  origin: string;
  source_book_id: string | null;
  work_key?: string | null;
  opened_at: number | null;
  position: number;
  created_at: number;
  updated_at: number;
  location?: string | null;
  progress?: number | null;
}

export function toPublicBook(row: BookRow) {
  let parsedLocation: unknown = null;
  if (row.location) {
    try {
      parsedLocation = JSON.parse(row.location);
    } catch {
      parsedLocation = null;
    }
  }
  const pages = row.pages ?? null;
  const position = row.position ?? 0;
  const progress =
    typeof row.progress === "number" && Number.isFinite(row.progress)
      ? row.progress
      : pages && pages > 1
        ? position / (pages - 1)
        : 0;
  return {
    id: row.id,
    sha256: row.sha256,
    title: row.title || row.name.replace(/\.[^.]+$/, ""),
    author: row.author || "",
    name: row.name,
    format: row.format,
    pages,
    characters: row.characters ?? null,
    added: Math.floor(row.created_at / 1000),
    opened: Math.floor((row.opened_at ?? row.updated_at ?? row.created_at) / 1000),
    openedAtMs: row.opened_at ?? row.updated_at ?? row.created_at,
    position,
    progress,
    location: parsedLocation,
    trashed: row.trashed_at !== null && row.trashed_at !== undefined,
    origin: row.origin || "source",
    workKey: row.work_key || "",
    outputs: [],
    sizeBytes: row.size_bytes ?? 0,
    uploaded: row.uploaded === 1,
    hasCover: Boolean(row.cover_r2_key),
  };
}

export async function listBooksForUser(
  db: D1Database,
  userId: string,
  opts?: { trash?: boolean; query?: string },
) {
  const q = (opts?.query ?? "").trim().toLowerCase();
  const trashedCond = opts?.trash ? "b.trashed_at IS NOT NULL" : "b.trashed_at IS NULL";
  const rows = q
    ? await db
        .prepare(
          `SELECT b.*, r.location AS location, r.progress AS progress
           FROM books b
           LEFT JOIN reading_state r ON r.user_id = b.user_id AND r.book_id = b.id
           WHERE b.user_id = ? AND b.deleted_at IS NULL AND b.uploaded = 1 AND ${trashedCond}
             AND (b.search LIKE ? OR lower(b.title) LIKE ? OR lower(b.author) LIKE ? OR lower(b.name) LIKE ?)
           ORDER BY COALESCE(b.opened_at, b.updated_at) DESC, b.created_at DESC, b.id ASC LIMIT 2000`,
        )
        .bind(userId, `%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`)
        .all<BookRow>()
    : await db
        .prepare(
          `SELECT b.*, r.location AS location, r.progress AS progress
           FROM books b
           LEFT JOIN reading_state r ON r.user_id = b.user_id AND r.book_id = b.id
           WHERE b.user_id = ? AND b.deleted_at IS NULL AND b.uploaded = 1 AND ${trashedCond}
           ORDER BY COALESCE(b.opened_at, b.updated_at) DESC, b.created_at DESC, b.id ASC LIMIT 2000`,
        )
        .bind(userId)
        .all<BookRow>();
  return (rows.results ?? []).map(toPublicBook);
}

/**
 * Returns sha256 hashes of all cloud books that either already have their file uploaded
 * OR were explicitly trashed/deleted by the user (so local migration repairs orphan
 * uploaded=0 rows without re-offering or resurrecting intentionally deleted books).
 */
export async function listKnownCloudBookHashes(db: D1Database, userId: string): Promise<string[]> {
  const rows = await db
    .prepare(
      `SELECT DISTINCT sha256 FROM books
       WHERE user_id = ? AND (uploaded = 1 OR trashed_at IS NOT NULL OR deleted_at IS NOT NULL)`,
    )
    .bind(userId)
    .all<{ sha256: string }>();
  return (rows.results ?? []).map((r) => r.sha256);
}

function isMissingWorkKeyError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.toLowerCase().includes("work_key") && msg.toLowerCase().includes("no such column");
}

async function queryBookWithState(
  db: D1Database,
  userId: string,
  bookId: string,
): Promise<BookRow | null> {
  return db
    .prepare(
      `SELECT b.*, r.location AS location, r.progress AS progress
       FROM books b
       LEFT JOIN reading_state r ON r.user_id = b.user_id AND r.book_id = b.id
       WHERE b.user_id = ? AND b.id = ? AND b.deleted_at IS NULL`,
    )
    .bind(userId, bookId)
    .first<BookRow>();
}

export async function handleBooksRoutes(
  request: Request,
  env: AppEnv,
  ctx: ExecutionContext | null,
  userId: string,
  url: URL,
): Promise<Response | null> {
  const path = url.pathname;
  const method = request.method;
  const db = env.DB;
  const ts = nowMs();

  // -- REST sync: POST /api/books -----------------------------------------
  if (path === "/api/books" && method === "POST") {
    const body = await asObject(request);
    const sha256 = str(body?.sha256, 64);
    const name = str(body?.name, 500);
    if (!body || !sha256 || !SHA256_RE.test(sha256) || !name) {
      return fail("A valid sha256 and name are required.");
    }
    const requestedId = str(body.id, 200);
    if (requestedId && !/^[A-Za-z0-9_-]{1,200}$/.test(requestedId)) {
      return fail("Malformed book id.");
    }
    const byId = requestedId
      ? await db
          .prepare("SELECT id, sha256 FROM books WHERE user_id = ? AND id = ?")
          .bind(userId, requestedId)
          .first<{ id: string; sha256: string }>()
      : null;
    if (byId && byId.sha256 !== sha256) {
      return fail("Book id is already used by different content.", 409);
    }

    const existingByHash = await db
      .prepare("SELECT id, r2_key, uploaded, trashed_at, deleted_at FROM books WHERE user_id = ? AND sha256 = ?")
      .bind(userId, sha256)
      .first<{ id: string; r2_key: string | null; uploaded: number; trashed_at: number | null; deleted_at: number | null }>();

    const allowRestore = body.restore !== false;
    if (
      existingByHash &&
      !allowRestore &&
      (existingByHash.trashed_at !== null || existingByHash.deleted_at !== null)
    ) {
      return json(
        {
          id: existingByHash.id,
          sha256,
          r2Key: existingByHash.r2_key ?? `${userId}/${sha256}`,
          uploaded: existingByHash.uploaded === 1,
          skippedDeleted: true,
        },
        200,
      );
    }

    const bookId = existingByHash?.id ?? requestedId ?? newId();
    const r2Key = existingByHash?.r2_key ?? `${userId}/${sha256}`;
    const title = optStr(body.title, 500) || name.replace(/\.[^.]+$/, "");
    const author = optStr(body.author, 500);
    const format = optStr(body.format, 20).toLowerCase() || name.split(".").pop()?.toLowerCase() || "";
    const workKey = optStr(body.workKey, 200).trim();
    const search = `${title} ${author} ${name}`.toLowerCase();

    try {
      await db
        .prepare(
          `INSERT INTO books (id, user_id, sha256, title, author, name, format, pages, characters, work_key, r2_key, size_bytes, uploaded, search, created_at, updated_at, deleted_at, trashed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, NULL, NULL)
           ON CONFLICT(user_id, sha256) DO UPDATE SET
             title = excluded.title, author = excluded.author, name = excluded.name,
             format = excluded.format, pages = COALESCE(excluded.pages, books.pages),
             characters = COALESCE(excluded.characters, books.characters),
             work_key = CASE WHEN excluded.work_key != '' THEN excluded.work_key ELSE books.work_key END,
             search = excluded.search, trashed_at = NULL, deleted_at = NULL, updated_at = excluded.updated_at`,
        )
        .bind(
          bookId,
          userId,
          sha256,
          title,
          author,
          name,
          format,
          num(body.pages),
          num(body.characters),
          workKey,
          r2Key,
          search,
          ts,
          ts,
        )
        .run();
    } catch (err) {
      if (!isMissingWorkKeyError(err)) throw err;
      await db
        .prepare(
          `INSERT INTO books (id, user_id, sha256, title, author, name, format, pages, characters, r2_key, size_bytes, uploaded, search, created_at, updated_at, deleted_at, trashed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, NULL, NULL)
           ON CONFLICT(user_id, sha256) DO UPDATE SET
             title = excluded.title, author = excluded.author, name = excluded.name,
             format = excluded.format, pages = COALESCE(excluded.pages, books.pages),
             characters = COALESCE(excluded.characters, books.characters),
             search = excluded.search, trashed_at = NULL, deleted_at = NULL, updated_at = excluded.updated_at`,
        )
        .bind(
          bookId,
          userId,
          sha256,
          title,
          author,
          name,
          format,
          num(body.pages),
          num(body.characters),
          r2Key,
          search,
          ts,
          ts,
        )
        .run();
    }

    await recordSyncEvent(env, ctx, userId, "book", bookId, bookId, ts);
    return json(
      {
        id: bookId,
        sha256,
        r2Key,
        uploaded: existingByHash?.uploaded === 1 && existingByHash.deleted_at === null,
      },
      201,
    );
  }

  // -- REST sync: GET /api/books ------------------------------------------
  if (path === "/api/books" && method === "GET") {
    const sinceRaw = Number(url.searchParams.get("since") ?? "");
    const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.trunc(sinceRaw) : null;
    const cursorUpdated = Number(url.searchParams.get("cursorUpdated") ?? "");
    const cursorId = url.searchParams.get("cursorId") ?? "";
    const limitRaw = Number(url.searchParams.get("limit") ?? "200");
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(1, Math.trunc(limitRaw)), LIST_LIMIT) : 200;

    let rows: D1Result<Record<string, unknown>>;
    if (since !== null) {
      if (Number.isFinite(cursorUpdated) && cursorId) {
        rows = await db
          .prepare(
            `SELECT id, sha256, title, author, name, format, pages, characters,
                    r2_key AS r2Key, size_bytes AS sizeBytes, uploaded,
                    trashed_at AS trashedAt, deleted_at AS deletedAt,
                    opened_at AS openedAt, position, created_at AS createdAt, updated_at AS updatedAt
             FROM books
             WHERE user_id = ? AND updated_at >= ? AND (updated_at > ? OR (updated_at = ? AND id > ?))
             ORDER BY updated_at ASC, id ASC LIMIT ?`,
          )
          .bind(userId, since, cursorUpdated, cursorUpdated, cursorId, limit)
          .all();
      } else {
        rows = await db
          .prepare(
            `SELECT id, sha256, title, author, name, format, pages, characters,
                    r2_key AS r2Key, size_bytes AS sizeBytes, uploaded,
                    trashed_at AS trashedAt, deleted_at AS deletedAt,
                    opened_at AS openedAt, position, created_at AS createdAt, updated_at AS updatedAt
             FROM books WHERE user_id = ? AND updated_at >= ?
             ORDER BY updated_at ASC, id ASC LIMIT ?`,
          )
          .bind(userId, since, limit)
          .all();
      }
    } else {
      rows = await db
        .prepare(
          `SELECT id, sha256, title, author, name, format, pages, characters,
                  r2_key AS r2Key, size_bytes AS sizeBytes, uploaded,
                  trashed_at AS trashedAt, opened_at AS openedAt, position,
                  created_at AS createdAt, updated_at AS updatedAt
           FROM books WHERE user_id = ? AND deleted_at IS NULL
           ORDER BY updated_at DESC, id ASC LIMIT ?`,
        )
        .bind(userId, limit)
        .all();
    }
    const items = rows.results ?? [];
    const last = items.length === limit ? items[items.length - 1] : null;
    return json({
      books: items,
      nextCursor: last ? { cursorUpdated: last.updatedAt, cursorId: last.id } : null,
    });
  }

  // -- REST sync: PUT/GET /api/books/:id/file & DELETE /api/books/:id ------
  const bookMatch = path.match(/^\/api\/books\/([^/]+)$/);
  if (bookMatch && method === "DELETE") {
    const bookId = safeDecode(bookMatch[1]);
    if (!bookId) return fail("Malformed book id.", 400);
    const book = await db
      .prepare("SELECT id, r2_key, cover_r2_key FROM books WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
      .bind(userId, bookId)
      .first<{ id: string; r2_key: string | null; cover_r2_key: string | null }>();
    if (!book) return fail("Book not found.", 404);

    await db.batch([
      db
        .prepare("UPDATE books SET deleted_at = ?, updated_at = ?, uploaded = 0, size_bytes = 0 WHERE user_id = ? AND id = ?")
        .bind(ts, ts, userId, bookId),
      db.prepare("DELETE FROM reading_state WHERE user_id = ? AND book_id = ?").bind(userId, bookId),
      db.prepare("DELETE FROM location_writers WHERE user_id = ? AND book_id = ?").bind(userId, bookId),
      db.prepare("DELETE FROM reader_state WHERE user_id = ? AND book_id = ?").bind(userId, bookId),
      db.prepare("DELETE FROM reader_indexes WHERE user_id = ? AND book_id = ?").bind(userId, bookId),
    ]);

    if (book.r2_key) await deleteR2ObjectIfUnreferenced(env, userId, book.r2_key);
    if (book.cover_r2_key) await env.BOOKS.delete(book.cover_r2_key).catch(() => {});
    await env.BOOKS.delete(`${userId}/prepared-${bookId}.epub`).catch(() => {});

    await recordSyncEvent(env, ctx, userId, "book", bookId, bookId, ts);
    return json({ ok: true });
  }

  const bookFileMatch = path.match(/^\/api\/books\/([^/]+)\/file$/);
  if (bookFileMatch) {
    const bookId = safeDecode(bookFileMatch[1]);
    if (!bookId) return fail("Malformed book id.", 400);
    const book = await db
      .prepare("SELECT id, sha256, name, format, r2_key, uploaded FROM books WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
      .bind(userId, bookId)
      .first<{ id: string; sha256: string; name: string; format: string; r2_key: string | null; uploaded: number }>();
    if (!book) return fail("Book not found.", 404);

    if (method === "PUT") {
      const contentType = FORMAT_MIME[book.format] ?? "application/octet-stream";
      const putRes = await putBookStreamWithExpectedHash(env, userId, book.id, book.sha256, contentType, request);
      if (!putRes.ok) return fail(putRes.error, putRes.status);

      await db
        .prepare("UPDATE books SET r2_key = ?, size_bytes = ?, uploaded = 1, updated_at = ? WHERE user_id = ? AND id = ?")
        .bind(putRes.key, putRes.size, ts, userId, book.id)
        .run();

      // Re-check quota post-commit to close parallel-upload races.
      const [used, quota] = await Promise.all([
        getUserStorageUsed(env, userId),
        getEffectiveQuotaBytes(env, userId),
      ]);
      if (used > quota) {
        await db
          .prepare("UPDATE books SET uploaded = 0, size_bytes = 0 WHERE user_id = ? AND id = ?")
          .bind(userId, book.id)
          .run();
        await deleteR2ObjectIfUnreferenced(env, userId, putRes.key);
        return fail("Storage quota exceeded.", 413);
      }

      await recordSyncEvent(env, ctx, userId, "book", book.id, book.id, ts);
      return json({ key: putRes.key, size: putRes.size });
    }

    if (method === "GET" || method === "HEAD") {
      const key = book.r2_key ?? `${userId}/${book.sha256}`;
      const resp = await streamR2Object(env, key, request, {
        contentType: FORMAT_MIME[book.format] ?? "application/octet-stream",
        filename: book.name,
        inline: url.searchParams.get("inline") === "1",
      });
      return resp ?? fail("File not found.", 404);
    }
    return fail("Method not allowed.", 405);
  }

  // -- R2 Multipart upload for large books (>80 MiB, avoids 100 MiB single-request Worker limit) --
  const mpStartMatch = path.match(/^\/api\/books\/([^/]+)\/file\/multipart\/start$/);
  if (mpStartMatch && method === "POST") {
    const bookId = safeDecode(mpStartMatch[1]);
    if (!bookId) return fail("Malformed book id.", 400);
    const body = await asObject(request);
    const totalSize = num(body?.size);
    if (totalSize === null || !Number.isInteger(totalSize) || totalSize <= 0) {
      return fail("Valid positive integer size is required.", 400);
    }
    const book = await db
      .prepare("SELECT id, sha256, format FROM books WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
      .bind(userId, bookId)
      .first<{ id: string; sha256: string; format: string }>();
    if (!book) return fail("Book not found.", 404);
    const [used, quota] = await Promise.all([
      getUserStorageUsed(env, userId, book.id),
      getEffectiveQuotaBytes(env, userId),
    ]);
    if (used + totalSize > quota) {
      return fail("Storage quota exceeded.", 413);
    }
    const key = `${userId}/${book.sha256}`;
    const contentType = FORMAT_MIME[book.format] ?? "application/octet-stream";
    const mp = await env.BOOKS.createMultipartUpload(key, { httpMetadata: { contentType } });
    return json({ uploadId: mp.uploadId, key, partSize: MULTIPART_PART_BYTES }, 201);
  }

  const mpPartMatch = path.match(/^\/api\/books\/([^/]+)\/file\/multipart\/part$/);
  if (mpPartMatch && method === "PUT") {
    const bookId = safeDecode(mpPartMatch[1]);
    if (!bookId) return fail("Malformed book id.", 400);
    const uploadId = url.searchParams.get("uploadId") ?? "";
    const partNumber = Number(url.searchParams.get("partNumber") ?? "");
    if (!uploadId || !Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10_000) {
      return fail("Valid uploadId and partNumber are required.", 400);
    }
    const declared = Number(request.headers.get("content-length") ?? "");
    if (!Number.isInteger(declared) || declared <= 0 || declared > MAX_SINGLE_PART_BYTES || !request.body) {
      return fail("Valid part Content-Length and body are required.", 400);
    }
    const book = await db
      .prepare("SELECT id, sha256 FROM books WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
      .bind(userId, bookId)
      .first<{ id: string; sha256: string }>();
    if (!book) return fail("Book not found.", 404);
    const key = `${userId}/${book.sha256}`;
    const mp = env.BOOKS.resumeMultipartUpload(key, uploadId);
    const fixed = new FixedLengthStream(declared);
    const [, uploaded] = await Promise.all([
      request.body.pipeTo(fixed.writable),
      mp.uploadPart(partNumber, fixed.readable),
    ]);
    return json({ partNumber: uploaded.partNumber, etag: uploaded.etag });
  }

  const mpCompleteMatch = path.match(/^\/api\/books\/([^/]+)\/file\/multipart\/complete$/);
  if (mpCompleteMatch && method === "POST") {
    const bookId = safeDecode(mpCompleteMatch[1]);
    if (!bookId) return fail("Malformed book id.", 400);
    const body = await asObject(request);
    const uploadId = str(body?.uploadId, 500);
    const rawParts = Array.isArray(body?.parts) ? body.parts : [];
    if (!uploadId || !rawParts.length) {
      return fail("uploadId and parts are required.", 400);
    }
    const parts: R2UploadedPart[] = [];
    for (const p of rawParts) {
      if (!p || typeof p !== "object") return fail("Malformed multipart entry.", 400);
      const pn = Number((p as { partNumber?: unknown }).partNumber);
      const etag = typeof (p as { etag?: unknown }).etag === "string" ? (p as { etag: string }).etag : "";
      if (!Number.isInteger(pn) || pn < 1 || !etag) return fail("Malformed multipart entry.", 400);
      parts.push({ partNumber: pn, etag });
    }
    const book = await db
      .prepare("SELECT id, sha256 FROM books WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
      .bind(userId, bookId)
      .first<{ id: string; sha256: string }>();
    if (!book) return fail("Book not found.", 404);
    const key = `${userId}/${book.sha256}`;
    const mp = env.BOOKS.resumeMultipartUpload(key, uploadId);
    const completed = await mp.complete(parts);
    const finalSize = completed.size;

    await db
      .prepare("UPDATE books SET r2_key = ?, size_bytes = ?, uploaded = 1, updated_at = ? WHERE user_id = ? AND id = ?")
      .bind(key, finalSize, ts, userId, book.id)
      .run();

    const [used, quota] = await Promise.all([
      getUserStorageUsed(env, userId),
      getEffectiveQuotaBytes(env, userId),
    ]);
    if (used > quota) {
      await db
        .prepare("UPDATE books SET uploaded = 0, size_bytes = 0 WHERE user_id = ? AND id = ?")
        .bind(userId, book.id)
        .run();
      await deleteR2ObjectIfUnreferenced(env, userId, key);
      return fail("Storage quota exceeded.", 413);
    }

    await recordSyncEvent(env, ctx, userId, "book", book.id, book.id, ts);
    return json({ key, size: finalSize });
  }

  const mpAbortMatch = path.match(/^\/api\/books\/([^/]+)\/file\/multipart$/);
  if (mpAbortMatch && method === "DELETE") {
    const bookId = safeDecode(mpAbortMatch[1]);
    const uploadId = url.searchParams.get("uploadId") ?? "";
    if (!bookId || !uploadId) return fail("Malformed multipart abort request.", 400);
    const book = await db
      .prepare("SELECT id, sha256 FROM books WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
      .bind(userId, bookId)
      .first<{ id: string; sha256: string }>();
    if (!book) return fail("Book not found.", 404);
    const key = `${userId}/${book.sha256}`;
    await env.BOOKS.resumeMultipartUpload(key, uploadId).abort().catch(() => {});
    return json({ ok: true });
  }

  // -- Prepared EPUB cache for FB2/TXT/DOCX (keeps original byte-identical) -
  const prepMatch = path.match(/^\/api\/books\/([^/]+)\/prepared-epub$/);
  if (prepMatch && method === "PUT") {
    const bookId = safeDecode(prepMatch[1]);
    if (!bookId) return fail("Malformed book id.", 400);
    const book = await db
      .prepare("SELECT id FROM books WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
      .bind(userId, bookId)
      .first();
    if (!book) return fail("Book not found.", 404);
    const key = `${userId}/prepared-${bookId}.epub`;
    const putRes = await putUploadStream(env, userId, key, FORMAT_MIME.epub, request);
    if (!putRes.ok) return fail(putRes.error, putRes.status);
    return json({ ok: true, key, size: putRes.size });
  }

  // -- Cover upload & retrieval -------------------------------------------
  const coverMatch = path.match(/^\/api\/books\/([^/]+)\/cover$/);
  if (coverMatch && method === "PUT") {
    const bookId = safeDecode(coverMatch[1]);
    if (!bookId) return fail("Malformed book id.", 400);
    const book = await db
      .prepare("SELECT id FROM books WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
      .bind(userId, bookId)
      .first();
    if (!book) return fail("Book not found.", 404);
    const ct = request.headers.get("content-type") || "image/png";
    if (!["image/png", "image/jpeg", "image/webp"].includes(ct.split(";")[0].trim())) {
      return fail("Cover must be PNG, JPEG or WebP.", 400);
    }
    const maxCoverBytes = BOOKBRIDGE_CONFIG.ui.library.cover_client.max_upload_bytes;
    if (!request.body) {
      return fail("Cover must be non-empty and within the configured size limit.", 400);
    }
    const lenHeader = request.headers.get("content-length");
    const key = `${userId}/cover-${bookId}`;
    if (lenHeader !== null) {
      const len = Number(lenHeader);
      if (!Number.isInteger(len) || len <= 0 || len > maxCoverBytes) {
        return fail("Cover exceeds maximum allowed size.", 400);
      }
      const fixed = new FixedLengthStream(len);
      await Promise.all([
        request.body.pipeTo(fixed.writable),
        env.BOOKS.put(key, fixed.readable, { httpMetadata: { contentType: ct } }),
      ]);
    } else {
      const buf = await request.arrayBuffer();
      if (buf.byteLength <= 0 || buf.byteLength > maxCoverBytes) {
        return fail("Cover exceeds maximum allowed size.", 400);
      }
      await env.BOOKS.put(key, buf, { httpMetadata: { contentType: ct } });
    }
    await db
      .prepare("UPDATE books SET cover_r2_key = ?, updated_at = ? WHERE user_id = ? AND id = ?")
      .bind(key, ts, userId, bookId)
      .run();
    await recordSyncEvent(env, ctx, userId, "book", bookId, bookId, ts);
    return json({ ok: true, key });
  }

  if (path === "/api/library/cover" && (method === "GET" || method === "HEAD")) {
    const bookId = url.searchParams.get("id");
    if (!bookId) return fail("Missing book id.", 400);
    const book = await db
      .prepare("SELECT cover_r2_key FROM books WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
      .bind(userId, bookId)
      .first<{ cover_r2_key: string | null }>();
    if (!book || !book.cover_r2_key) return new Response(null, { status: 204 });
    const obj = await env.BOOKS.get(book.cover_r2_key);
    if (!obj) return new Response(null, { status: 204 });
    const etag = obj.httpEtag;
    const headers: Record<string, string> = {
      "content-type": obj.httpMetadata?.contentType || "image/png",
      "cache-control": "private, max-age=86400, stale-while-revalidate=604800",
      "etag": etag,
      "vary": "Cookie, Authorization",
      "x-content-type-options": "nosniff",
    };
    const inm = request.headers.get("if-none-match");
    if (inm && etag && (inm === etag || inm === `*`)) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(method === "HEAD" ? null : obj.body, {
      status: 200,
      headers,
    });
  }

  // -- Native BookBridge Library compat routes ----------------------------
  if (path === "/api/library" && method === "GET") {
    const q = url.searchParams.get("q") ?? "";
    const trashParam = url.searchParams.get("trash") ?? "0";
    if (trashParam !== "0" && trashParam !== "1") return fail("Некорректный фильтр корзины.", 400);
    return json({ books: await listBooksForUser(db, userId, { trash: trashParam === "1", query: q }) });
  }

  if (path === "/api/library/hashes" && method === "GET") {
    return json({ hashes: await listKnownCloudBookHashes(db, userId) });
  }

  if (path === "/api/library/book" && method === "GET") {
    const bookId = url.searchParams.get("id");
    if (!bookId) return fail("Книга не найдена.", 404);
    const row = await queryBookWithState(db, userId, bookId);
    if (!row) return fail("Книга не найдена.", 404);
    return json(toPublicBook(row));
  }

  if (path === "/api/file" && method === "GET") {
    const bookId = url.searchParams.get("id");
    if (!bookId) return fail("Файл не найден.", 404);
    const row = await queryBookWithState(db, userId, bookId);
    if (!row) return fail("Файл не найден.", 404);
    return json({
      id: row.id,
      name: row.name,
      format: row.format,
      pages: row.pages,
      characters: row.characters,
      state: "ready",
    });
  }

  if (path === "/api/upload" && method === "POST") {
    const rawName = safeDecode(request.headers.get("x-filename") ?? "document") ?? "document";
    const name = rawName.split(/[\\/]/).pop() || "document";
    const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
    const allowed: readonly string[] = BOOKBRIDGE_CONFIG.formats.input;
    if (!allowed.includes(ext)) {
      return fail(`Поддерживаются форматы: ${allowed.join(", ")}.`, 400);
    }

    const tempId = newId();
    const tempKey = `${userId}/${tempId}`;
    const putRes = await putUploadStream(
      env,
      userId,
      tempKey,
      FORMAT_MIME[ext] ?? "application/octet-stream",
      request,
    );
    if (!putRes.ok) return fail(putRes.error, putRes.status);

    const existing = await db
      .prepare("SELECT id, r2_key FROM books WHERE user_id = ? AND sha256 = ?")
      .bind(userId, putRes.sha256)
      .first<{ id: string; r2_key: string | null }>();

    if (existing) {
      await env.BOOKS.delete(tempKey).catch(() => {});
      await db
        .prepare(
          "UPDATE books SET deleted_at = NULL, trashed_at = NULL, uploaded = 1, size_bytes = ?, updated_at = ? WHERE user_id = ? AND id = ?",
        )
        .bind(putRes.size, ts, userId, existing.id)
        .run();
      await recordSyncEvent(env, ctx, userId, "book", existing.id, existing.id, ts);
      return json({ id: existing.id, name, sha256: putRes.sha256 });
    }

    const title = name.replace(/\.[^.]+$/, "");
    await db
      .prepare(
        `INSERT INTO books (id, user_id, sha256, title, author, name, format, r2_key, size_bytes, uploaded, search, created_at, updated_at)
         VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, 1, ?, ?, ?)`,
      )
      .bind(tempId, userId, putRes.sha256, title, name, ext, tempKey, putRes.size, `${title} ${name}`.toLowerCase(), ts, ts)
      .run();

    const [used, quota] = await Promise.all([
      getUserStorageUsed(env, userId),
      getEffectiveQuotaBytes(env, userId),
    ]);
    if (used > quota) {
      await db.prepare("DELETE FROM books WHERE user_id = ? AND id = ?").bind(userId, tempId).run();
      await env.BOOKS.delete(tempKey).catch(() => {});
      return fail("Storage quota exceeded.", 413);
    }

    await recordSyncEvent(env, ctx, userId, "book", tempId, tempId, ts);
    return json({ id: tempId, name, sha256: putRes.sha256 });
  }

  if (path === "/api/library/add" && method === "POST") {
    const body = await asObject(request);
    const id = str(body?.id, 200);
    if (!id) return fail("Укажите книгу.");
    const row = await queryBookWithState(db, userId, id);
    if (!row) return fail("Книга не найдена.", 404);
    return json(toPublicBook(row));
  }

  if (path === "/api/library/details" && method === "POST") {
    const body = await asObject(request);
    const id = str(body?.id, 200);
    const title = str(body?.title, 500)?.trim();
    const author = optStr(body?.author, 500).trim();
    if (!id || !title) return fail("Проверьте название и автора книги.");
    const row = await queryBookWithState(db, userId, id);
    if (!row) return fail("Книга не найдена.", 404);

    const pages = num(body?.pages);
    const characters = num(body?.characters);
    const workKey = typeof body?.workKey === "string" ? body.workKey.trim().slice(0, 200) : null;
    const search = `${title} ${author} ${row.name}`.toLowerCase();
    try {
      await db
        .prepare(
          `UPDATE books SET title = ?, author = ?, search = ?,
           pages = COALESCE(?, pages), characters = COALESCE(?, characters),
           work_key = COALESCE(?, work_key), updated_at = ?
           WHERE user_id = ? AND id = ?`,
        )
        .bind(title, author, search, pages, characters, workKey, ts, userId, id)
        .run();
    } catch (err) {
      if (!isMissingWorkKeyError(err)) throw err;
      await db
        .prepare(
          `UPDATE books SET title = ?, author = ?, search = ?,
           pages = COALESCE(?, pages), characters = COALESCE(?, characters), updated_at = ?
           WHERE user_id = ? AND id = ?`,
        )
        .bind(title, author, search, pages, characters, ts, userId, id)
        .run();
    }

    await recordSyncEvent(env, ctx, userId, "book", id, id, ts);
    const updated = await queryBookWithState(db, userId, id);
    return json(toPublicBook(updated!));
  }

  if (path === "/api/library/trash" && method === "POST") {
    const body = await asObject(request);
    const id = str(body?.id, 200);
    if (!id || typeof body?.trashed !== "boolean") return fail("Укажите книгу и состояние корзины.");
    const row = await queryBookWithState(db, userId, id);
    if (!row) return fail("Книга не найдена.", 404);
    await db
      .prepare("UPDATE books SET trashed_at = ?, updated_at = ? WHERE user_id = ? AND id = ?")
      .bind(body.trashed ? ts : null, ts, userId, id)
      .run();
    await recordSyncEvent(env, ctx, userId, "book", id, id, ts);
    const updated = await queryBookWithState(db, userId, id);
    return json(toPublicBook(updated!));
  }

  if ((path === "/api/source" || path === "/api/reader/book") && (method === "GET" || method === "HEAD")) {
    const id = url.searchParams.get("id");
    if (!id) return fail("Книга не найдена.", 404);
    const book = await queryBookWithState(db, userId, id);
    if (!book) return fail("Книга не найдена.", 404);

    if (path === "/api/reader/book" && book.format !== "epub") {
      const preparedKey = `${userId}/prepared-${book.id}.epub`;
      const prepResp = await streamR2Object(env, preparedKey, request, {
        contentType: FORMAT_MIME.epub,
        filename: `${book.id}.epub`,
        inline: true,
      });
      if (prepResp) return prepResp;
      if (!isNativeFoliate(book.format)) {
        return fail("Prepared EPUB is not available for this format yet.", 404);
      }
    }

    const key = book.r2_key ?? `${userId}/${book.sha256}`;
    const resp = await streamR2Object(env, key, request, {
      contentType: getFormatMime(book.format, path === "/api/reader/book" ? FORMAT_MIME.epub : "application/octet-stream"),
      filename: book.name,
      inline: path === "/api/reader/book" || url.searchParams.get("inline") === "1",
    });
    return resp ?? fail("File not found.", 404);
  }

  if (path === "/api/library_archive/book" && method === "GET") {
    const id = url.searchParams.get("id");
    if (!id) return fail("Книга не найдена.", 404);
    const book = await queryBookWithState(db, userId, id);
    if (!book) return fail("Книга не найдена.", 404);
    return json({
      rows: [{ id: "original", name: book.name, format: book.format, sha256: book.sha256 }],
    });
  }

  return null;
}

export function isValidHex32(v: string): boolean {
  return HEX32_RE.test(v);
}
