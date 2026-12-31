import { removeJournalMark, saveJournalMark } from "./mark-journal";
import { parseReaderMark } from "../../web-next/src/lib/reader-mark";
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
import { exportAnnotationsMarkdown, exportAnnotationsW3C } from "../../web-next/src/lib/export-protocols";

interface AnnRow {
  id: string;
  book_id: string;
  anchor_json: string;
  color: string;
  note: string;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  book_title?: string | null;
}

async function listNativeAnnotations(db: D1Database, userId: string, bookId: string | null) {
  const rows = bookId
    ? await db
        .prepare(
          `SELECT a.id, a.book_id, a.anchor_json, a.color, a.note, a.created_at, b.title AS book_title
           FROM annotations a
           LEFT JOIN books b ON b.user_id = a.user_id AND b.id = a.book_id
           WHERE a.user_id = ? AND a.book_id = ? AND a.deleted_at IS NULL AND (b.id IS NULL OR b.deleted_at IS NULL)
           ORDER BY a.created_at ASC, a.id ASC`,
        )
        .bind(userId, bookId)
        .all<AnnRow>()
    : await db
        .prepare(
          `SELECT a.id, a.book_id, a.anchor_json, a.color, a.note, a.created_at, b.title AS book_title
           FROM annotations a
           LEFT JOIN books b ON b.user_id = a.user_id AND b.id = a.book_id
           WHERE a.user_id = ? AND a.deleted_at IS NULL AND (b.id IS NULL OR b.deleted_at IS NULL)
           ORDER BY a.created_at DESC, a.id ASC`,
        )
        .bind(userId)
        .all<AnnRow>();

  const marks = [];
  for (const r of rows.results ?? []) {
    try {
      const parsedAnchor = JSON.parse(r.anchor_json) as Record<string, unknown>;
      const fallbackTitle = typeof parsedAnchor?.bookTitle === "string" ? parsedAnchor.bookTitle : "";
      marks.push({
        id: r.id,
        book_id: r.book_id,
        anchor: parsedAnchor,
        color: r.color,
        note: r.note,
        created: Math.floor(r.created_at / 1000),
        book_title: r.book_title ?? fallbackTitle,
      });
    } catch {
      // Skip corrupted anchor rows.
    }
  }
  return { book_id: bookId, marks };
}

export async function handleAnnotationsRoutes(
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
  if (path.startsWith("/api/reader/annotations") && owner !== null && owner !== userId) return fail("Account changed.", 403);

  // -- REST sync: GET /api/annotations ------------------------------------
  if (path === "/api/annotations" && method === "GET") {
    const bookId = url.searchParams.get("bookId");
    const sinceRaw = Number(url.searchParams.get("since") ?? "");
    const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.trunc(sinceRaw) : null;
    const cursorUpdated = Number(url.searchParams.get("cursorUpdated") ?? "");
    const cursorId = url.searchParams.get("cursorId") ?? "";
    const limitRaw = Number(url.searchParams.get("limit") ?? "200");
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(1, Math.trunc(limitRaw)), LIST_LIMIT) : 200;

    const cols =
      "id, book_id AS bookId, anchor_json AS anchorJson, color, note, created_at AS createdAt, updated_at AS updatedAt, deleted_at AS deletedAt";
    let rows: D1Result<Record<string, unknown>>;
    if (since !== null) {
      const hasCursor = Number.isFinite(cursorUpdated) && Boolean(cursorId);
      const sql = `SELECT ${cols} FROM annotations WHERE user_id = ? ${bookId ? "AND book_id = ?" : ""} AND (updated_at >= ? OR deleted_at >= ?) ${hasCursor ? "AND (updated_at > ? OR (updated_at = ? AND id > ?))" : ""} ORDER BY updated_at ASC, id ASC LIMIT ?`;
      const args: unknown[] = [userId, ...(bookId ? [bookId] : []), since, since];
      if (hasCursor) args.push(cursorUpdated, cursorUpdated, cursorId);
      args.push(limit);
      rows = await db.prepare(sql).bind(...args).all();
    } else {
      const sql = `SELECT ${cols} FROM annotations WHERE user_id = ? ${bookId ? "AND book_id = ?" : ""} AND deleted_at IS NULL ORDER BY created_at ASC, id ASC LIMIT ?`;
      rows = await db.prepare(sql).bind(...(bookId ? [userId, bookId, limit] : [userId, limit])).all();
    }
    const items = rows.results ?? [];
    const last = items.length === limit ? items[items.length - 1] : null;
    return json({
      annotations: items,
      nextCursor: last ? { cursorUpdated: last.updatedAt, cursorId: last.id } : null,
    });
  }

  // -- REST sync: POST /api/annotations/batch -----------------------------
  if (path === "/api/annotations/batch" && method === "POST") {
    const body = await asObject(request);
    const items = Array.isArray(body?.items) ? body.items : null;
    if (!items || items.length === 0 || items.length > 250) {
      return fail("items array (1..250) is required.");
    }
    const localBookIds = [
      ...new Set(
        items
          .map((x) => (x && typeof x === "object" ? str((x as Record<string, unknown>).bookId, 200) : null))
          .filter((x): x is string => typeof x === "string" && x.length > 0 && !x.startsWith("ext:")),
      ),
    ];
    const validBooks = new Set<string>();
    for (let i = 0; i < localBookIds.length; i += 80) {
      const slice = localBookIds.slice(i, i + 80);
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
      const anchorJson = str(rec.anchorJson, 50_000);
      if (!bookId || !anchorJson) {
        skipped++;
        continue;
      }
      if (!bookId.startsWith("ext:") && !validBooks.has(bookId)) {
        skipped++;
        continue;
      }
      const createdRaw = typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) && rec.createdAt > 0
        ? Math.trunc(rec.createdAt)
        : ts;
      stmts.push(
        db
          .prepare(
            `INSERT INTO annotations (id, user_id, book_id, anchor_json, color, note, created_at, updated_at, deleted_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
             ON CONFLICT(user_id, id) DO UPDATE SET
               book_id = excluded.book_id, anchor_json = excluded.anchor_json,
               color = excluded.color, note = excluded.note,
               updated_at = excluded.updated_at, deleted_at = NULL`,
          )
          .bind(id, userId, bookId, anchorJson, optStr(rec.color, 50), optStr(rec.note, 10_000), createdRaw, ts),
      );
    }
    if (stmts.length) {
      await db.batch(stmts);
      await recordSyncEvent(env, ctx, userId, "annotation", "batch", null, ts);
    }
    return json({ ok: true, imported: stmts.length, skipped }, 201);
  }

  // -- REST sync: POST /api/annotations -----------------------------------
  if (path === "/api/annotations" && method === "POST") {
    const body = await asObject(request);
    const id = str(body?.id, 200) ?? newId();
    const bookId = str(body?.bookId, 200);
    const anchorJson = str(body?.anchorJson, 50_000);
    if (!bookId || !anchorJson) return fail("bookId and anchorJson are required.");
    if (!bookId.startsWith("ext:")) {
      const book = await db
        .prepare("SELECT id FROM books WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
        .bind(userId, bookId)
        .first();
      if (!book) return fail("Book not found.", 404);
    }
    await db
      .prepare(
        `INSERT INTO annotations (id, user_id, book_id, anchor_json, color, note, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(user_id, id) DO UPDATE SET
           book_id = excluded.book_id, anchor_json = excluded.anchor_json,
           color = excluded.color, note = excluded.note,
           updated_at = excluded.updated_at, deleted_at = NULL`,
      )
      .bind(id, userId, bookId, anchorJson, optStr(body?.color, 50), optStr(body?.note, 10_000), ts, ts)
      .run();
    await recordSyncEvent(env, ctx, userId, "annotation", id, bookId, ts);
    return json({ id }, 201);
  }

  // -- REST sync: DELETE /api/annotations/:id -----------------------------
  const annItem = path.match(/^\/api\/annotations\/([^/]+)$/);
  if (annItem && method === "DELETE") {
    const id = safeDecode(annItem[1]);
    if (!id) return fail("Malformed id.", 400);
    const existing = await db
      .prepare("SELECT book_id AS bookId FROM annotations WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
      .bind(userId, id)
      .first<{ bookId: string }>();
    if (!existing) return fail("Not found.", 404);
    await db
      .prepare("UPDATE annotations SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?")
      .bind(ts, ts, id, userId)
      .run();
    await recordSyncEvent(env, ctx, userId, "annotation", id, existing.bookId, ts);
    return json({ ok: true });
  }

  // -- Native BookBridge reader annotations -------------------------------
  if (path === "/api/reader/annotations" && method === "GET") {
    const bookId = url.searchParams.get("id");
    if (bookId) {
      const book = await db
        .prepare("SELECT id FROM books WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
        .bind(userId, bookId)
        .first();
      if (!book) return fail("Книга не найдена.", 404);
    }
    return json(await listNativeAnnotations(db, userId, bookId));
  }

  if (path === "/api/reader/annotations" && method === "POST") {
    const body = await asObject(request);
    const ui = BOOKBRIDGE_CONFIG.ui;
    const options = ui.reader.addons.find((a) => a.id === "selection")?.annotations;
    const markData = parseReaderMark(body, options, ui.quick_translation.max_chars);

    let bookId: string;
    let color: string;
    let note: string;
    let normalizedAnchor: string;

    if (markData) {
      bookId = markData.bookId;
      color = markData.color;
      note = markData.note;
      normalizedAnchor = JSON.stringify(markData.anchor);
    } else {
      // Allow editing imported archive/fallback annotations (start=0, end=0 or ext:* book)
      const rawBookId = str(body?.id, 200);
      const rawColor = str(body?.color, 50);
      const rawNote = typeof body?.note === "string" ? body.note : "";
      const rawAnchor = body?.anchor;
      const validColor = Boolean(rawColor && options?.colors.some((c) => c.id === rawColor));
      const anchorObj =
        rawAnchor && typeof rawAnchor === "object" && !Array.isArray(rawAnchor)
          ? (rawAnchor as Record<string, unknown>)
          : null;
      const quoteStr = typeof anchorObj?.quote === "string" ? anchorObj.quote.trim() : "";
      if (
        !rawBookId ||
        !validColor ||
        !options?.enabled ||
        rawNote.length > options.note_max_chars ||
        !anchorObj ||
        !quoteStr ||
        quoteStr.length > ui.quick_translation.max_chars
      ) {
        return fail(ui.reader.labels.error);
      }
      bookId = rawBookId;
      color = rawColor!;
      note = rawNote;
      normalizedAnchor = JSON.stringify(anchorObj);
    }

    if (!bookId.startsWith("ext:")) {
      const book = await db
        .prepare("SELECT id FROM books WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
        .bind(userId, bookId)
        .first();
      if (!book) return fail("Книга не найдена.", 404);
    }

    let id: string;
    if (body?.operation_id) {
      const saved = await saveJournalMark(db, "annotations", userId, bookId, { ...body, color, note }, normalizedAnchor, ts);
      if (!saved) return fail("Mark identity conflict.", 409);
      id = saved;
    } else {
      const existing = await db
        .prepare("SELECT id FROM annotations WHERE user_id = ? AND book_id = ? AND anchor_json = ?")
        .bind(userId, bookId, normalizedAnchor)
        .first<{ id: string }>();

      id = existing?.id ?? newId();
      if (existing) {
        await db
          .prepare("UPDATE annotations SET color = ?, note = ?, updated_at = ?, deleted_at = NULL WHERE user_id = ? AND id = ?")
          .bind(color, note, ts, userId, id)
          .run();
      } else {
        await db
          .prepare(
            "INSERT INTO annotations (id, user_id, book_id, anchor_json, color, note, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
          )
          .bind(id, userId, bookId, normalizedAnchor, color, note, ts, ts)
          .run();
      }
    }

    await recordSyncEvent(env, ctx, userId, "annotation", id, bookId, ts);
    return json({ ...await listNativeAnnotations(db, userId, bookId.startsWith("ext:") ? null : bookId), saved_id: id, operation_id: body?.operation_id });
  }

  if (path === "/api/reader/annotations/remove" && method === "POST") {
    const body = await asObject(request);
    const bookId = str(body?.id, 200);
    const markId = str(body?.mark_id, 200);
    if (!bookId || !markId) return fail("Укажите книгу и пометку.");
    const removed = await removeJournalMark(db, "annotations", userId, bookId, markId, ts, body?.prior);
    if (!removed) return fail("Пометка не найдена.", 404);
    await recordSyncEvent(env, ctx, userId, "annotation", markId, bookId, ts);
    return json(await listNativeAnnotations(db, userId, bookId));
  }

  if (path === "/api/reader/annotations/restore" && method === "POST") {
    const body = await asObject(request);
    const bookId = str(body?.id, 200);
    const markId = str(body?.mark_id, 200);
    if (!bookId || !markId) return fail("Укажите книгу и пометку.");
    const res = await db
      .prepare("UPDATE annotations SET deleted_at = NULL, updated_at = ? WHERE user_id = ? AND book_id = ? AND id = ?")
      .bind(ts, userId, bookId, markId)
      .run();
    if (!res.meta.changes) return fail("Пометка не найдена.", 404);
    await recordSyncEvent(env, ctx, userId, "annotation", markId, bookId, ts);
    return json(await listNativeAnnotations(db, userId, bookId));
  }

  if (path === "/api/reader/annotations/export" && method === "GET") {
    const bookId = url.searchParams.get("id");
    const fmt = (url.searchParams.get("format") || "json").toLowerCase();
    const result = await listNativeAnnotations(db, userId, bookId || null);
    const bookIds = [...new Set(result.marks.map((m) => m.book_id))].sort();
    const books: Array<{ file_id: string; title: string; author?: string; sha256: string; format: string }> = [];
    for (const id of bookIds) {
      if (id.startsWith("ext:")) {
        const sample = result.marks.find((m) => m.book_id === id);
        books.push({
          file_id: id,
          title: sample?.book_title || id,
          author: typeof sample?.anchor?.bookAuthor === "string" ? sample.anchor.bookAuthor : "",
          sha256: "",
          format: "bookmate-archive",
        });
        continue;
      }
      const b = await db
        .prepare("SELECT id AS file_id, title, author, sha256, format FROM books WHERE user_id = ? AND id = ?")
        .bind(userId, id)
        .first<{ file_id: string; title: string; author: string; sha256: string; format: string }>();
      if (b) books.push(b);
    }
    if (fmt === "w3c" || fmt === "jsonld") {
      const payload = exportAnnotationsW3C(result.marks, books);
      return new Response(payload, {
        headers: {
          "content-type": "application/ld+json; charset=utf-8",
          "content-disposition": 'attachment; filename="bookbridge-annotations.jsonld"',
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff",
        },
      });
    }
    if (fmt === "markdown" || fmt === "md") {
      const payload = exportAnnotationsMarkdown(result.marks, books);
      return new Response(payload, {
        headers: {
          "content-type": "text/markdown; charset=utf-8",
          "content-disposition": 'attachment; filename="bookbridge-annotations.md"',
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff",
        },
      });
    }
    const selAddon = BOOKBRIDGE_CONFIG.ui.reader.addons.find((a) => a.id === "selection") as unknown as {
      annotations: { export_filename: string };
    };
    const filename = selAddon.annotations.export_filename;
    const payload = JSON.stringify({
      type: "bookbridge.annotations",
      version: 1,
      books,
      marks: result.marks,
    });
    return new Response(payload, {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="${filename}"`,
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    });
  }

  return null;
}
