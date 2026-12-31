import { BOOKBRIDGE_CONFIG } from "../generated/ssot";
import { openOfflineDb, STORE_MARKS, STORE_QUEUE, type OfflineOp } from "./offline-db";
import { parseReaderMark } from "./reader-mark";

const ui = BOOKBRIDGE_CONFIG.ui;
type Kind = "annotations" | "bookmarks";
type Data = Record<string, unknown>;
type Mark = Data & { id: string; book_id: string; created: number };
type Snapshot = { marks: Mark[]; revision: number; removed?: Mark };
type Edit = OfflineOp & { mark: Mark; body: Data & { id: string; mark_id: string } };
type Change = { fresh?: Mark[]; ack?: number; path?: string; body?: Data; revision?: number; fork?: string };

export function markPath(path: string): Kind | undefined {
  return /^\/api\/reader\/(annotations|bookmarks)(?:\/remove|\/restore)?(?:\?|$)/.exec(path)?.[1] as Kind | undefined;
}

function normalize(kind: Kind, body: Data): Data {
  if (kind === "bookmarks") {
    const label = typeof body.label === "string" ? body.label.trim() : "";
    const l = body.location as Data;
    if (!l || !label || label.length > ui.reader.bookmark_label_max_chars) throw Error(ui.reader.labels.error);
    return { location: { type: l.type, value: l.value }, label };
  }
  const options = ui.reader.addons.find(a => a.id === "selection")?.annotations;
  const parsed = parseReaderMark(body, options, ui.quick_translation.max_chars);
  if (parsed) return { anchor: parsed.anchor, color: parsed.color, note: parsed.note };
  if (body.mark_id && body.anchor && options?.enabled && options.colors.some(c => c.id === body.color) &&
      typeof body.note === "string" && body.note.length <= options.note_max_chars) return { anchor: body.anchor, color: body.color, note: body.note };
  throw Error(ui.reader.labels.error);
}

const uid = () => crypto.randomUUID().replaceAll("-", "");
function journal(kind: Kind, userId: string, path: string, body: Data, marks: Mark[], snapshot: Snapshot): Omit<Edit, "id"> {
  const id = String(body.id || "");
  const remove = path.endsWith("/remove");
  const restore = path.endsWith("/restore");
  const values = remove || restore ? {} : normalize(kind, body);
  const field = kind === "annotations" ? "anchor" : "location";
  const current = marks.find(m => m.book_id === id && (body.mark_id
    ? m.id === body.mark_id
    : JSON.stringify(m[field]) === JSON.stringify(values[field])));
  const previous = restore ? snapshot.removed : current;
  if (!id || ((remove || restore) && (!previous || previous.id !== body.mark_id || previous.book_id !== id))) throw Error(ui.reader.labels.error);
  if (remove) snapshot.removed = previous;
  const ts = Date.now();
  const mark = { id: uid(), book_id: id, created: Math.floor(ts / 1000), ...previous, ...values };
  const prior = previous && { color: previous.color, note: previous.note, label: previous.label };
  return { userId, ts, path, mark, body: { id, mark_id: mark.id, operation_id: uid(), prior, ...values } };
}

function remap(op: Edit, ack: Edit, fork: string, kind: Kind) {
  if (op.id <= ack.id || op.userId !== ack.userId || markPath(op.path) !== kind ||
      op.body.id !== ack.body.id || op.body.mark_id !== ack.body.mark_id) return false;
  op.body.mark_id = fork;
  op.mark.id = fork;
  return true;
}

// A confirmed snapshot and its outstanding operations form a single view.
// Acknowledgement and queue deletion commit together, even if the tab closes.
async function view(kind: Kind, userId: string, book: string | null, change: Change = {}) {
  const db = await openOfflineDb();
  try {
    const key = [userId, kind];
    const tx = db.transaction([STORE_MARKS, STORE_QUEUE], "readwrite");
    const cache = tx.objectStore(STORE_MARKS);
    const queue = tx.objectStore(STORE_QUEUE);
    const snapshotRequest = cache.get(key);
    const pendingRequest = queue.getAll();
    return await new Promise<{ marks: Mark[]; book_id: string | null; revision: number; queued: boolean }>((resolve, reject) => {
      let result: Parameters<typeof resolve>[0];
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error || Error(ui.reader.labels.error));
      pendingRequest.onsuccess = () => {
        try {
          const state: Snapshot = snapshotRequest.result || { marks: [], revision: 0 };
          const pending = (pendingRequest.result as Edit[]).filter(op => op.userId === userId && markPath(op.path) === kind);
          if (change.fresh && (change.ack ? pending.some(op => op.id === change.ack) : change.revision === state.revision)) {
            state.marks = book ? [...state.marks.filter(m => m.book_id !== book), ...change.fresh] : change.fresh;
            state.revision++;
            if (change.ack) {
              const ack = pending.find(op => op.id === change.ack)!;
              if (change.fork) {
                for (const op of pending) if (remap(op, ack, change.fork, kind)) queue.put(op);
                if (state.removed?.id === ack.body.mark_id) state.removed.id = change.fork;
              }
              queue.delete(change.ack);
            }
            cache.put(state, key);
          }
          const visible = new Map(state.marks.map(m => [m.id, m]));
          const apply = (op: Omit<Edit, "id">) => {
            if (op.path.endsWith("/remove")) visible.delete(op.mark.id);
            else visible.set(op.mark.id, op.mark);
          };
          for (const item of pending) if (item.id !== change.ack) apply(item);
          if (change.path && change.body) {
            const op = journal(kind, userId, change.path, change.body, [...visible.values()], state);
            queue.add(op);
            cache.put(state, key);
            apply(op);
          }
          const marks = [...visible.values()].filter(m => !book || m.book_id === book);
          result = { book_id: book, marks, queued: !!change.body || pending.some(op => !book || op.body.id === book), revision: state.revision };
        } catch (err) {
          tx.abort();
          reject(err);
        }
      };
    });
  } finally { db.close(); }
}

function validate(data: { marks?: Mark[]; book_id?: string | null }, book: string | null) {
  if (!Array.isArray(data?.marks) || data.book_id !== book ||
    data.marks.some(m => !m?.id || !m.book_id || (book && m.book_id !== book))) throw Error(ui.reader.labels.error);
  return data.marks;
}

export async function acknowledgeMarks(item: OfflineOp, kind: Kind, data: { marks: Mark[]; book_id: string | null; saved_id?: string; operation_id?: string }, batch: OfflineOp[]) {
  const edit = item as Edit;
  const isSave = !/\/(remove|restore)$/.test(item.path);
  const book = isSave && edit.body.id.startsWith("ext:") ? null : edit.body.id;
  const fresh = validate(data, book);
  const receipt = data.operation_id === edit.body.operation_id ? data.saved_id : undefined;
  const fork = receipt === edit.body.operation_id ? receipt : undefined;
  if (isSave && !fork && receipt !== edit.body.mark_id) throw Error(ui.reader.labels.error);
  await view(kind, edit.userId!, book, { fresh, ack: item.id, fork });
  if (fork) for (const op of batch) remap(op as Edit, edit, fork, kind);
}

export async function readerMarks(kind: Kind, userId: string, path: string, body: unknown,
  flush: (owner: string) => Promise<number>, expired?: () => void) {
  if (body !== undefined) {
    const edit = body as Data;
    const book = String(edit.id || "");
    const saved = await view(kind, userId, book, { path, body: edit });
    if (!navigator.onLine) return saved;
    await flush(userId);
    return view(kind, userId, book);
  }
  const book = new URL(path, location.origin).searchParams.get("id");
  const cached = await view(kind, userId, book);
  if (!navigator.onLine) return cached;
  let response: Response;
  try {
    response = await fetch(path, { method: "GET", credentials: "same-origin", headers: { "x-reader-owner": userId } });
  } catch { return cached; }
  if (response.status === 401) expired?.();
  if (response.status >= 500) return cached;
  if (!response.ok) throw Error(ui.reader.labels.error);
  const fresh = validate(await response.json(), book);
  return view(kind, userId, book, { fresh, revision: cached.revision });
}
