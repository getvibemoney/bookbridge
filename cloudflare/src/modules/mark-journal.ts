import { HEX32_RE } from "../core/http";

type MarkKind = "annotations" | "bookmarks";
type Data = Record<string, unknown>;

function values(kind: MarkKind, data: Data): string[] {
  return kind === "annotations" ? [String(data.color), String(data.note)] : [String(data.label)];
}

// Only touch the version the editor saw. If another device changed it first,
// store this edit as a sibling using the operation ID, stable across retries.
export async function saveJournalMark(db: D1Database, kind: MarkKind, user: string, book: string,
  edit: Data, position: string, now: number): Promise<string | null> {
  const id = String(edit.mark_id);
  const operation = String(edit.operation_id);
  if (!HEX32_RE.test(id) || !HEX32_RE.test(operation)) return null;
  const ann = kind === "annotations";
  const point = ann ? "anchor_json" : "location_json";
  const columns = ann ? "color, note" : "label";
  const args = ann ? "?, ?" : "?";
  const compare = ann ? "color = ? AND note = ?" : "label = ?";
  const changes = ann ? "color = ?, note = ?" : "label = ?";
  const prior = edit.prior as Data | undefined;
  const key = [user, operation, kind, book];
  const scope = "user_id = ? AND operation_id = ? AND kind = ? AND book_id = ?";
  const target = prior
    ? `CASE WHEN EXISTS (SELECT 1 FROM ${kind} WHERE user_id = ? AND book_id = ? AND id = ?
       AND ${point} = ? AND deleted_at IS NULL AND ${compare}) THEN ? ELSE ? END`
    : "?";
  const choose = prior ? [user, book, id, position, ...values(kind, prior), id, operation] : [id];
  // D1 commits this batch atomically. Replays read the original receipt, even
  // if a later edit changed the content or the target is now in the trash.
  const [, , , result] = await db.batch<{mark_id: string}>([
    db.prepare(`INSERT INTO mark_receipts (user_id, operation_id, kind, book_id, mark_id)
      VALUES (?, ?, ?, ?, ${target}) ON CONFLICT(user_id, operation_id) DO NOTHING`).bind(...key, ...choose),
    db.prepare(`INSERT INTO ${kind} (id, user_id, book_id, ${point}, ${columns}, created_at, updated_at)
      SELECT mark_id, user_id, book_id, ?, ${args}, ?, ? FROM mark_receipts WHERE ${scope} AND committed = 0
      ON CONFLICT(user_id, id) ${prior ? "DO UPDATE SET " + changes + ", updated_at = ? WHERE id = ? AND book_id = ?" : "DO NOTHING"}`)
      .bind(position, ...values(kind, edit), now, now, ...key, ...(prior ? [...values(kind, edit), now, id, book] : [])),
    db.prepare(`UPDATE mark_receipts SET committed = 1 WHERE ${scope} AND committed = 0 AND EXISTS (
      SELECT 1 FROM ${kind} m WHERE m.user_id = mark_receipts.user_id AND m.book_id = mark_receipts.book_id
      AND m.id = mark_receipts.mark_id AND m.${point} = ? AND ${compare} AND m.deleted_at IS NULL)`)
      .bind(...key, position, ...values(kind, edit)),
    db.prepare(`SELECT mark_id FROM mark_receipts WHERE ${scope} AND committed = 1`).bind(...key),
  ]);
  return result.results[0]?.mark_id || null;
}

export async function removeJournalMark(db: D1Database, kind: MarkKind, user: string,
  book: string, mark: string, now: number, prior: unknown) {
  const check = kind === "annotations" ? "color = ? AND note = ?" : "label = ?";
  const conditional = prior && typeof prior === "object";
  const result = await db.prepare(
    `UPDATE ${kind} SET deleted_at = ?, updated_at = ? WHERE user_id = ? AND book_id = ? AND id = ? AND deleted_at IS NULL${conditional ? " AND " + check : ""}`,
  ).bind(now, now, user, book, mark, ...(conditional ? values(kind, prior as Data) : [])).run();
  // A previous response may have been lost. Never retry a stale delete over another editor's work.
  return result.meta.changes || conditional;
}
