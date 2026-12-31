import { removeJournalMark, saveJournalMark } from "./mark-journal";
import type { AppEnv } from "../env";
import { BOOKBRIDGE_CONFIG } from "../generated/config";
import {
  asObject,
  fail,
  json,
  LIST_LIMIT,
  newId,
  nowMs,
  optStr,
  safeDecode,
  str,
} from "../core/http";
import { recordSyncEvent } from "../core/sync-log";

interface BookmarkRow {
  id: string;
  book_id: string;
  location_json: string;
  label: string;
  created_at: number;
  updated_at: number;
}

async function listNativeBookmarks(db: D1Database, userId: string, bookId: string | null) {
  const rows = await db
    .prepare(
      `SELECT m.id, m.book_id, m.location_json, m.label, m.created_at
       FROM bookmarks m JOIN books b ON b.id = m.book_id AND b.user_id = m.user_id
       WHERE m.user_id = ? AND (? IS NULL OR m.book_id = ?) AND m.deleted_at IS NULL AND b.deleted_at IS NULL
       ORDER BY m.created_at ASC, m.id ASC`,
    )
    .bind(userId, bookId, bookId)
    .all<BookmarkRow>();

  const marks = [];
  for (const r of rows.results ?? []) {
    try {
      marks.push({
        id: r.id,
        book_id: r.book_id,
        location: JSON.parse(r.location_json),
        label: r.label,
        created: Math.floor(r.created_at / 1000),
      });
    } catch {
      // Skip invalid location rows.
    }
  }
  return { book_id: bookId, marks };
}

export async function handleBookmarksRoutes(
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
  const owner = request.headers.get("x-reader-owner");
  if (path.startsWith("/api/reader/bookmarks") && owner !== null && owner !== userId) return fail("Account changed.", 403);

  // -- REST sync: GET /api/bookmarks --------------------------------------
  if (path === "/api/bookmarks" && method === "GET") {
    const bookId = url.searchParams.get("bookId");
    const sinceRaw = Number(url.searchParams.get("since") ?? "");
    const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.trunc(sinceRaw) : null;
    const cursorUpdated = Number(url.searchParams.get("cursorUpdated") ?? "");
    const cursorId = url.searchParams.get("cursorId") ?? "";
    const limitRaw = Number(url.searchParams.get("limit") ?? "200");
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(1, Math.trunc(limitRaw)), LIST_LIMIT) : 200;

    const cols =
      "id, book_id AS bookId, location_json AS locationJson, label, created_at AS createdAt, updated_at AS updatedAt, deleted_at AS deletedAt";
    let rows: D1Result<Record<string, unknown>>;
    if (since !== null) {
      const hasCursor = Number.isFinite(cursorUpdated) && Boolean(cursorId);
      const sql = `SELECT ${cols} FROM bookmarks WHERE user_id = ? ${bookId ? "AND book_id = ?" : ""} AND (updated_at >= ? OR deleted_at >= ?) ${hasCursor ? "AND (updated_at > ? OR (updated_at = ? AND id > ?))" : ""} ORDER BY updated_at ASC, id ASC LIMIT ?`;
      const args: unknown[] = [userId, ...(bookId ? [bookId] : []), since, since];
      if (hasCursor) args.push(cursorUpdated, cursorUpdated, cursorId);
      args.push(limit);
      rows = await db.prepare(sql).bind(...args).all();
    } else {
      const sql = `SELECT ${cols} FROM bookmarks WHERE user_id = ? ${bookId ? "AND book_id = ?" : ""} AND deleted_at IS NULL ORDER BY created_at ASC, id ASC LIMIT ?`;
      rows = await db.prepare(sql).bind(...(bookId ? [userId, bookId, limit] : [userId, limit])).all();
    }
    const items = rows.results ?? [];
    const last = items.length === limit ? items[items.length - 1] : null;
    return json({
      bookmarks: items,
      nextCursor: last ? { cursorUpdated: last.updatedAt, cursorId: last.id } : null,
    });
  }

  // -- REST sync: POST /api/bookmarks/batch -------------------------------
  if (path === "/api/bookmarks/batch" && method === "POST") {
    const body = await asObject(request);
    const items = Array.isArray(body?.items) ? body.items : null;
    if (!items || items.length === 0 || items.length > 100) {
      return fail("items array (1..100) is required.");
    }
    const bookIds = [
      ...new Set(
        items
          .map((x) => (x && typeof x === "object" ? str((x as Record<string, unknown>).bookId, 200) : null))
          .filter((x): x is string => Boolean(x)),
      ),
    ];
    const validBooks = new Set<string>();
    for (let i = 0; i < bookIds.length; i += 80) {
      const slice = bookIds.slice(i, i + 80);
      const ph = slice.map(() => "?").join(",");
      const found = await db
        .prepare(`SELECT id FROM books WHERE user_id = ? AND deleted_at IS NULL AND id IN (${ph})`)
        .bind(userId, ...slice)
        .all<{ id: string }>();
      for (const r of found.results ?? []) validBooks.add(r.id);
    }
    const stmts: D1PreparedStatement[] = [];
    let skipped = 0;
    for (const raw of items) {
      if (!raw || typeof raw !== "object") {
        skipped++;
        continue;
      }
      const rec = raw as Record<string, unknown>;
      const id = str(rec.id, 200) ?? newId();
      const bookId = str(rec.bookId, 200);
      const locationJson = str(rec.locationJson, 50_000);
      if (!bookId || !locationJson || !validBooks.has(bookId)) {
        skipped++;
        continue;
      }
      const createdRaw = typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) && rec.createdAt > 0
        ? Math.trunc(rec.createdAt)
        : ts;
      stmts.push(
        db
          .prepare(
            `INSERT INTO bookmarks (id, user_id, book_id, location_json, label, created_at, updated_at, deleted_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
             ON CONFLICT(user_id, id) DO UPDATE SET
               book_id = excluded.book_id, location_json = excluded.location_json,
               label = excluded.label, updated_at = excluded.updated_at, deleted_at = NULL`,
          )
          .bind(id, userId, bookId, locationJson, optStr(rec.label, 500), createdRaw, ts),
      );
    }
    if (stmts.length) {
      await db.batch(stmts);
      await recordSyncEvent(env, ctx, userId, "bookmark", "batch", null, ts);
    }
    return json({ ok: true, imported: stmts.length, skipped }, 201);
  }

  // -- REST sync: POST /api/bookmarks -------------------------------------
  if (path === "/api/bookmarks" && method === "POST") {
    const body = await asObject(request);
    const id = str(body?.id, 200) ?? newId();
    const bookId = str(body?.bookId, 200);
    const locationJson = str(body?.locationJson, 50_000);
    if (!bookId || !locationJson) return fail("bookId and locationJson are required.");
    const book = await db
      .prepare("SELECT id FROM books WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
      .bind(userId, bookId)
      .first();
    if (!book) return fail("Book not found.", 404);
    await db
      .prepare(
        `INSERT INTO bookmarks (id, user_id, book_id, location_json, label, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(user_id, id) DO UPDATE SET
           book_id = excluded.book_id, location_json = excluded.location_json,
           label = excluded.label, updated_at = excluded.updated_at, deleted_at = NULL`,
      )
      .bind(id, userId, bookId, locationJson, optStr(body?.label, 500), ts, ts)
      .run();
    await recordSyncEvent(env, ctx, userId, "bookmark", id, bookId, ts);
    return json({ id }, 201);
  }

  // -- REST sync: DELETE /api/bookmarks/:id -------------------------------
  const bmItem = path.match(/^\/api\/bookmarks\/([^/]+)$/);
  if (bmItem && method === "DELETE") {
    const id = safeDecode(bmItem[1]);
    if (!id) return fail("Malformed id.", 400);
    const existing = await db
      .prepare("SELECT book_id AS bookId FROM bookmarks WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
      .bind(userId, id)
      .first<{ bookId: string }>();
    if (!existing) return fail("Not found.", 404);
    await db
      .prepare("UPDATE bookmarks SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?")
      .bind(ts, ts, id, userId)
      .run();
    await recordSyncEvent(env, ctx, userId, "bookmark", id, existing.bookId, ts);
    return json({ ok: true });
  }

  // -- Native BookBridge reader bookmarks ---------------------------------
  if (path === "/api/reader/bookmarks" && method === "GET") {
    const bookId = url.searchParams.get("id");
    if (!bookId) return json(await listNativeBookmarks(db, userId, null));
    const book = await db
      .prepare("SELECT id FROM books WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
      .bind(userId, bookId)
      .first();
    if (!book) return fail("Книга не найдена.", 404);
    return json(await listNativeBookmarks(db, userId, bookId));
  }

  if (path === "/api/reader/bookmarks" && method === "POST") {
    const body = await asObject(request);
    const bookId = str(body?.id, 200);
    const loc = body?.location;
    const rawLabel = typeof body?.label === "string" ? body.label.trim() : "";
    const maxChars = BOOKBRIDGE_CONFIG.ui.reader.bookmark_label_max_chars;
    if (!bookId || typeof loc !== "object" || loc === null || Array.isArray(loc) || !rawLabel || rawLabel.length > maxChars) {
      return fail("Укажите книгу, положение и название закладки.");
    }
    const book = await db
      .prepare("SELECT id FROM books WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
      .bind(userId, bookId)
      .first();
    if (!book) return fail("Книга не найдена.", 404);

    const l = loc as Record<string, unknown>;
    const locJson = JSON.stringify({ type: l.type, value: l.value });
    let id: string;
    if (body?.operation_id) {
      const saved = await saveJournalMark(db, "bookmarks", userId, bookId, { ...body, label: rawLabel }, locJson, ts);
      if (!saved) return fail("Mark identity conflict.", 409);
      id = saved;
    } else {
      const existing = await db
        .prepare("SELECT id FROM bookmarks WHERE user_id = ? AND book_id = ? AND location_json = ?")
        .bind(userId, bookId, locJson)
        .first<{ id: string }>();

      id = existing?.id ?? newId();
      if (existing) {
        await db
          .prepare("UPDATE bookmarks SET label = ?, updated_at = ?, deleted_at = NULL WHERE user_id = ? AND id = ?")
          .bind(rawLabel, ts, userId, id)
          .run();
      } else {
        await db
          .prepare(
            "INSERT INTO bookmarks (id, user_id, book_id, location_json, label, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)",
          )
          .bind(id, userId, bookId, locJson, rawLabel, ts, ts)
          .run();
      }
    }

    await recordSyncEvent(env, ctx, userId, "bookmark", id, bookId, ts);
    return json({ ...await listNativeBookmarks(db, userId, bookId), saved_id: id, operation_id: body?.operation_id });
  }

  if (path === "/api/reader/bookmarks/remove" && method === "POST") {
    const body = await asObject(request);
    const bookId = str(body?.id, 200);
    const markId = str(body?.mark_id, 200);
    if (!bookId || !markId) return fail("Запрос должен содержать книгу и закладку.");
    const removed = await removeJournalMark(db, "bookmarks", userId, bookId, markId, ts, body?.prior);
    if (!removed) return fail("Пометка не найдена.", 404);
    await recordSyncEvent(env, ctx, userId, "bookmark", markId, bookId, ts);
    return json(await listNativeBookmarks(db, userId, bookId));
  }

  return null;
}
