import type { AppEnv } from "../env";
import { asObject, fail, json, newId, nowMs, num, optStr, safeDecode, str } from "../core/http";
import { recordSyncEvent } from "../core/sync-log";

interface ShelfRow {
  id: string;
  name: string;
  description: string;
  position: number;
  created_at: number;
  updated_at: number;
}

interface ShelfBookRow {
  shelf_id: string;
  book_id: string;
  position: number;
}

export async function listShelvesWithBooks(db: D1Database, userId: string) {
  let shelvesRes: D1Result<ShelfRow>;
  let linksRes: D1Result<ShelfBookRow>;
  try {
    [shelvesRes, linksRes] = await Promise.all([
      db
        .prepare(
          `SELECT id, name, description, position, created_at, updated_at
           FROM shelves
           WHERE user_id = ? AND deleted_at IS NULL
           ORDER BY position ASC, created_at ASC, id ASC`,
        )
        .bind(userId)
        .all<ShelfRow>(),
      db
        .prepare(
          `SELECT sb.shelf_id, sb.book_id, sb.position
           FROM shelf_books sb
           JOIN books b ON b.user_id = sb.user_id AND b.id = sb.book_id AND b.deleted_at IS NULL AND b.trashed_at IS NULL AND b.uploaded = 1
           WHERE sb.user_id = ?
           ORDER BY sb.position ASC, sb.created_at ASC`,
        )
        .bind(userId)
        .all<ShelfBookRow>(),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
    if (msg.includes("no such table")) return [];
    throw err;
  }

  const byShelf = new Map<string, string[]>();
  for (const row of linksRes.results ?? []) {
    const arr = byShelf.get(row.shelf_id);
    if (arr) arr.push(row.book_id);
    else byShelf.set(row.shelf_id, [row.book_id]);
  }

  return (shelvesRes.results ?? []).map((s) => {
    const bookIds = byShelf.get(s.id) ?? [];
    return {
      id: s.id,
      name: s.name,
      description: s.description,
      position: s.position,
      bookIds,
      count: bookIds.length,
      createdAt: s.created_at,
      updatedAt: s.updated_at,
    };
  });
}

export async function handleShelvesRoutes(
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

  if (path === "/api/shelves" && method === "GET") {
    return json({ shelves: await listShelvesWithBooks(db, userId) });
  }

  if (path === "/api/shelves" && method === "POST") {
    const body = await asObject(request);
    const name = str(body?.name, 200)?.trim();
    if (!name) return fail("Укажите название полки.");
    const requestedId = str(body?.id, 120);
    if (requestedId && !/^[A-Za-z0-9_-]{1,120}$/.test(requestedId)) {
      return fail("Некорректный идентификатор полки.");
    }
    const id = requestedId ?? newId();
    const description = optStr(body?.description, 1000).trim();
    const pos = num(body?.position);
    const position = pos !== null && Number.isInteger(pos) && pos >= 0 ? pos : 0;

    await db
      .prepare(
        `INSERT INTO shelves (id, user_id, name, description, position, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(user_id, id) DO UPDATE SET
           name = excluded.name,
           description = excluded.description,
           position = excluded.position,
           updated_at = excluded.updated_at,
           deleted_at = NULL`,
      )
      .bind(id, userId, name, description, position, ts, ts)
      .run();

    await recordSyncEvent(env, ctx, userId, "settings", `shelf:${id}`, null, ts);
    return json({ id, name, description, position }, 201);
  }

  const shelfBooksMatch = path.match(/^\/api\/shelves\/([^/]+)\/books$/);
  if (shelfBooksMatch && method === "POST") {
    const shelfId = safeDecode(shelfBooksMatch[1]);
    if (!shelfId) return fail("Malformed shelf id.", 400);
    const shelf = await db
      .prepare("SELECT id FROM shelves WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
      .bind(userId, shelfId)
      .first();
    if (!shelf) return fail("Полка не найдена.", 404);

    const body = await asObject(request);
    const rawIds = Array.isArray(body?.bookIds)
      ? body.bookIds
      : typeof body?.bookId === "string"
        ? [body.bookId]
        : [];
    const bookIds = [...new Set(rawIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim()))].slice(0, 200);
    if (!bookIds.length) return fail("Укажите хотя бы одну книгу.");

    const validIds = new Set<string>();
    for (let i = 0; i < bookIds.length; i += 80) {
      const slice = bookIds.slice(i, i + 80);
      const placeholders = slice.map(() => "?").join(",");
      const validRes = await db
        .prepare(`SELECT id FROM books WHERE user_id = ? AND deleted_at IS NULL AND id IN (${placeholders})`)
        .bind(userId, ...slice)
        .all<{ id: string }>();
      for (const r of validRes.results ?? []) validIds.add(r.id);
    }

    const stmts: D1PreparedStatement[] = [];
    let idx = 0;
    for (const bid of bookIds) {
      if (!validIds.has(bid)) continue;
      stmts.push(
        db
          .prepare(
            `INSERT INTO shelf_books (user_id, shelf_id, book_id, position, created_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(user_id, shelf_id, book_id) DO NOTHING`,
          )
          .bind(userId, shelfId, bid, idx++, ts),
      );
    }
    if (stmts.length) {
      await db.batch(stmts);
      await db
        .prepare("UPDATE shelves SET updated_at = ? WHERE user_id = ? AND id = ?")
        .bind(ts, userId, shelfId)
        .run();
      await recordSyncEvent(env, ctx, userId, "settings", `shelf:${shelfId}`, null, ts);
    }
    return json({ ok: true, added: stmts.length });
  }

  const shelfBookDel = path.match(/^\/api\/shelves\/([^/]+)\/books\/([^/]+)$/);
  if (shelfBookDel && method === "DELETE") {
    const shelfId = safeDecode(shelfBookDel[1]);
    const bookId = safeDecode(shelfBookDel[2]);
    if (!shelfId || !bookId) return fail("Malformed shelf/book id.", 400);
    await db
      .prepare("DELETE FROM shelf_books WHERE user_id = ? AND shelf_id = ? AND book_id = ?")
      .bind(userId, shelfId, bookId)
      .run();
    await recordSyncEvent(env, ctx, userId, "settings", `shelf:${shelfId}`, null, ts);
    return json({ ok: true });
  }

  const shelfItem = path.match(/^\/api\/shelves\/([^/]+)$/);
  if (shelfItem && method === "DELETE") {
    const shelfId = safeDecode(shelfItem[1]);
    if (!shelfId) return fail("Malformed shelf id.", 400);
    const res = await db
      .prepare("UPDATE shelves SET deleted_at = ?, updated_at = ? WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
      .bind(ts, ts, userId, shelfId)
      .run();
    if (!res.meta.changes) return fail("Полка не найдена.", 404);
    await db.prepare("DELETE FROM shelf_books WHERE user_id = ? AND shelf_id = ?").bind(userId, shelfId).run();
    await recordSyncEvent(env, ctx, userId, "settings", `shelf:${shelfId}`, null, ts);
    return json({ ok: true });
  }

  return null;
}
