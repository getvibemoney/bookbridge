import type { AppEnv } from "../env";
import { APPEARANCE_TOKENS, BOOKBRIDGE_CONFIG } from "../generated/config";
import {
  asObject,
  fail,
  HEX32_RE,
  json,
  newId,
  nowMs,
  num,
  safeDecode,
  str,
} from "../core/http";
import { recordSyncEvent } from "../core/sync-log";
import { MAX_FONT_BYTES, getEffectiveQuotaBytes, getUserStorageUsed, streamR2Object } from "../adapters/storage-r2";
import { toPublicBook } from "./books";

const LOCATION_PROTOCOL = 1;

function readerDefaults(engine: "pdf" | "epub" | "djvu") {
  const r = BOOKBRIDGE_CONFIG.ui.reader;
  if (engine === "epub") {
    return {
      paper: r.paper.default,
      font_size: r.epub.font_default,
      zoom: 1,
    };
  }
  return {
    paper: r.paper.default_fixed,
    scale: r.navigation.pdf_fit_by_mode[r.default_mode as keyof typeof r.navigation.pdf_fit_by_mode],
  };
}

function validateReaderStateValues(engine: "pdf" | "epub" | "djvu", values: Record<string, unknown>) {
  const r = BOOKBRIDGE_CONFIG.ui.reader;
  const allowedKeys = engine === "epub" ? new Set(["font_size", "paper", "zoom"]) : new Set(["scale", "paper"]);
  for (const k of Object.keys(values)) {
    if (!allowedKeys.has(k)) throw new Error("Неизвестная настройка вида.");
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) {
    if (v === null) continue;
    if (k === "paper") {
      const ok =
        typeof v === "string" &&
        r.paper.formats.some((p) => p.id === v && (engine === "epub" || !("ratio" in p)));
      if (!ok) throw new Error("Неверный формат листа.");
      out.paper = v;
    } else if (k === "zoom") {
      if (typeof v !== "number" || !Number.isFinite(v) || v < r.zoom.min || v > r.zoom.max) {
        throw new Error("Масштаб вне границ.");
      }
      out.zoom = v;
    } else if (k === "font_size") {
      if (typeof v !== "number" || !Number.isInteger(v) || v < r.epub.font_min || v > r.epub.font_max) {
        throw new Error("Размер шрифта вне границ.");
      }
      out.font_size = v;
    } else if (k === "scale") {
      const ok =
        v === "page-fit" ||
        v === "page-width" ||
        (typeof v === "number" &&
          Number.isFinite(v) &&
          v >= r.navigation.pdf_zoom_min &&
          v <= r.navigation.pdf_zoom_max);
      if (!ok) throw new Error("Масштаб PDF вне границ.");
      out.scale = v;
    }
  }
  return out;
}

function appearanceAddon() {
  return BOOKBRIDGE_CONFIG.ui.reader.addons.find((a) => a.id === "appearance")!;
}

export async function getMergedAppearance(db: D1Database, userId: string) {
  const addon = appearanceAddon() as unknown as {
    defaults: Record<string, unknown>;
    themes: Array<{ id: string }>;
    fonts: Array<{ id: string }>;
    spacings: Array<{ id: string }>;
    margins: Array<{ id: string }>;
    aligns: Array<{ id: string }>;
  };
  const row = await db
    .prepare("SELECT data_json AS dataJson FROM reader_appearance WHERE user_id = ?")
    .bind(userId)
    .first<{ dataJson: string }>();
  let stored: Record<string, unknown> = {};
  if (row?.dataJson) {
    try {
      const parsed = JSON.parse(row.dataJson) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        stored = parsed as Record<string, unknown>;
      }
    } catch {
      stored = {};
    }
  }

  const fontRows = await db
    .prepare("SELECT id FROM reader_fonts WHERE user_id = ? AND deleted_at IS NULL")
    .bind(userId)
    .all<{ id: string }>();
  const customFonts = new Set((fontRows.results ?? []).map((f) => f.id));

  const r = BOOKBRIDGE_CONFIG.ui.reader;
  const validOverrides: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(stored)) {
    if ((k === "hyphens" || k === "anchors") && typeof v === "boolean") {
      validOverrides[k] = v;
    } else if (k === "theme" && typeof v === "string" && addon.themes.some((x) => x.id === v)) {
      validOverrides[k] = v;
    } else if (
      k === "font" &&
      typeof v === "string" &&
      (addon.fonts.some((x) => x.id === v) || customFonts.has(v))
    ) {
      validOverrides[k] = v;
    } else if (k === "spacing" && typeof v === "string" && addon.spacings.some((x) => x.id === v)) {
      validOverrides[k] = v;
    } else if (k === "margin" && typeof v === "string" && addon.margins.some((x) => x.id === v)) {
      validOverrides[k] = v;
    } else if (k === "align" && typeof v === "string" && addon.aligns.some((x) => x.id === v)) {
      validOverrides[k] = v;
    } else if (
      k === "font_size" &&
      typeof v === "number" &&
      Number.isInteger(v) &&
      v >= r.epub.font_min &&
      v <= r.epub.font_max
    ) {
      validOverrides[k] = v;
    } else if (k === "paper" && typeof v === "string" && r.paper.formats.some((p) => p.id === v)) {
      validOverrides[k] = v;
    }
  }
  return {
    values: { ...addon.defaults, ...validOverrides },
    overrides: validOverrides,
    tokens: APPEARANCE_TOKENS,
  };
}

async function effectiveReaderDefaults(db: D1Database, userId: string, engine: "pdf" | "epub" | "djvu"): Promise<Record<string, unknown>> {
  const base: Record<string, unknown> = { ...readerDefaults(engine) };
  const app = await getMergedAppearance(db, userId);
  const vals = app.overrides;
  if (engine === "epub") {
    if (typeof vals.font_size === "number") base.font_size = vals.font_size;
    if (typeof vals.paper === "string") base.paper = vals.paper;
  } else if (typeof vals.paper === "string") {
    const fixedFormats = BOOKBRIDGE_CONFIG.ui.reader.paper.formats.filter((p) => !("ratio" in p && p.ratio));
    if (fixedFormats.some((p) => p.id === vals.paper)) base.paper = vals.paper;
  }
  return base;
}

export async function getReaderPreferences(db: D1Database, userId: string) {
  const r = BOOKBRIDGE_CONFIG.ui.reader;
  const saved = await db
    .prepare("SELECT value_json AS valueJson FROM user_settings WHERE user_id = ? AND key = 'reader_prefs'")
    .bind(userId)
    .first<{ valueJson: string }>();
  let mode = r.default_mode as string;
  let spread = r.default_spread as string;
  if (saved?.valueJson) {
    try {
      const parsed = JSON.parse(saved.valueJson) as { mode?: string; spread?: string };
      if (parsed.mode && r.modes.some((m) => m.id === parsed.mode)) mode = parsed.mode;
      if (parsed.spread && r.spreads.some((s) => s.id === parsed.spread)) spread = parsed.spread;
    } catch {
      // Keep configured defaults.
    }
  }
  return {
    sheets: BOOKBRIDGE_CONFIG.ui.sheets,
    reader: r,
    mode,
    spread,
    selection_limit: BOOKBRIDGE_CONFIG.ui.quick_translation.max_chars,
    location_protocol: LOCATION_PROTOCOL,
  };
}

export async function listReaderFonts(db: D1Database, userId: string) {
  const rows = await db
    .prepare(
      "SELECT id, name, family, format, size_bytes AS sizeBytes FROM reader_fonts WHERE user_id = ? AND deleted_at IS NULL ORDER BY created_at ASC",
    )
    .bind(userId)
    .all();
  return rows.results ?? [];
}

function resolveEffectiveClientTs(request: Request, serverTs: number): { effectiveTs: number; isOfflineReplay: boolean } {
  const rawClientTs = Number(request.headers.get("x-client-timestamp") ?? "");
  const effectiveTs =
    Number.isFinite(rawClientTs) && rawClientTs > 0 ? Math.min(Math.floor(rawClientTs), serverTs) : serverTs;
  const isOfflineReplay = request.headers.get("x-offline-replay") === "1";
  return { effectiveTs, isOfflineReplay };
}

function stmtChanges(res: unknown): number {
  const r = res as { meta?: { changes?: number }; changes?: number } | null | undefined;
  if (typeof r?.meta?.changes === "number") return r.meta.changes;
  if (typeof r?.changes === "number") return r.changes;
  return 1;
}

async function applyOrderedLocation(
  env: AppEnv,
  ctx: ExecutionContext | null,
  userId: string,
  bookId: string,
  writer: string,
  seq: number,
  locationStr: string | null,
  progress: number,
  compareProgress = true,
  effectiveTs?: number,
  isOfflineReplay = false,
) {
  const db = env.DB;
  const ts = nowMs();
  const writeTs = typeof effectiveTs === "number" && Number.isFinite(effectiveTs) && effectiveTs > 0 ? Math.min(Math.floor(effectiveTs), ts) : ts;

  const receipt = await db
    .prepare(
      "SELECT seq, location, progress FROM location_writers WHERE user_id = ? AND book_id = ? AND writer = ?",
    )
    .bind(userId, bookId, writer)
    .first<{ seq: number; location: string | null; progress: number }>();

  if (
    receipt &&
    seq === receipt.seq &&
    (receipt.location !== locationStr || (compareProgress && receipt.progress !== progress))
  ) {
    return { conflict: true as const };
  }

  const applied = !receipt || seq > receipt.seq;
  if (!applied) {
    return {
      conflict: false as const,
      applied: false,
      acceptedSeq: receipt.seq,
      acceptedLocation: receipt.location,
      acceptedProgress: receipt.progress,
    };
  }

  const readingStateUpsertSql = isOfflineReplay
    ? `INSERT INTO reading_state (user_id, book_id, location, progress, writer, seq, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, book_id) DO UPDATE SET
         location = excluded.location, progress = excluded.progress,
         writer = excluded.writer, seq = excluded.seq, updated_at = excluded.updated_at
       WHERE excluded.updated_at > reading_state.updated_at`
    : `INSERT INTO reading_state (user_id, book_id, location, progress, writer, seq, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, book_id) DO UPDATE SET
         location = excluded.location, progress = excluded.progress,
         writer = excluded.writer, seq = excluded.seq, updated_at = excluded.updated_at
       WHERE excluded.updated_at >= reading_state.updated_at`;
  const batchRes = await db.batch([
    db
      .prepare(
        `INSERT INTO location_writers (user_id, book_id, writer, seq, location, progress, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, book_id, writer) DO UPDATE SET
           seq = excluded.seq, location = excluded.location, progress = excluded.progress, updated_at = excluded.updated_at
         WHERE excluded.seq > location_writers.seq`,
      )
      .bind(userId, bookId, writer, seq, locationStr, progress, writeTs),
    db
      .prepare(readingStateUpsertSql)
      .bind(userId, bookId, locationStr, progress, writer, seq, writeTs),
    db
      .prepare("UPDATE books SET opened_at = MAX(COALESCE(opened_at, 0), ?), updated_at = MAX(updated_at, ?) WHERE user_id = ? AND id = ?")
      .bind(writeTs, writeTs, userId, bookId),
  ]);

  const stateWritten = stmtChanges(batchRes[1]) > 0;
  if (stateWritten) {
    await recordSyncEvent(env, ctx, userId, "reading_state", bookId, bookId, ts);
  }
  return {
    conflict: false as const,
    applied: stateWritten,
    acceptedSeq: seq,
    acceptedLocation: locationStr,
    acceptedProgress: progress,
  };
}

export async function handleReaderRoutes(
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

  // -- REST sync: GET /api/reading-state/:bookId ---------------------------
  const stateGet = path.match(/^\/api\/reading-state\/([^/]+)$/);
  if (stateGet && method === "GET") {
    const bookId = safeDecode(stateGet[1]);
    if (!bookId) return fail("Malformed book id.", 400);
    const row = await db
      .prepare(
        `SELECT book_id AS bookId, location, progress, writer, seq, updated_at AS updatedAt
         FROM reading_state WHERE user_id = ? AND book_id = ?`,
      )
      .bind(userId, bookId)
      .first();
    return json({ state: row ?? null });
  }

  // -- REST sync: POST /api/reading-state/batch ---------------------------
  if (path === "/api/reading-state/batch" && method === "POST") {
    const body = await asObject(request);
    const items = Array.isArray(body?.items) ? body.items : null;
    if (!items || items.length === 0 || items.length > 100) {
      return fail("items array (1..100) is required.");
    }
    const writer = str(body?.writer, 200) ?? "bookmate-import";
    const bookIds = [
      ...new Set(
        items
          .map((x) => (x && typeof x === "object" ? str((x as Record<string, unknown>).bookId, 200) : null))
          .filter((x): x is string => Boolean(x)),
      ),
    ];
    const validBooks = new Set<string>();
    const existingState = new Set<string>();
    for (let i = 0; i < bookIds.length; i += 80) {
      const slice = bookIds.slice(i, i + 80);
      const ph = slice.map(() => "?").join(",");
      const [found, existing] = await Promise.all([
        db
          .prepare(`SELECT id FROM books WHERE user_id = ? AND deleted_at IS NULL AND id IN (${ph})`)
          .bind(userId, ...slice)
          .all<{ id: string }>(),
        db
          .prepare(`SELECT book_id AS bookId FROM reading_state WHERE user_id = ? AND writer != ? AND book_id IN (${ph})`)
          .bind(userId, writer, ...slice)
          .all<{ bookId: string }>(),
      ]);
      for (const r of found.results ?? []) validBooks.add(r.id);
      for (const r of existing.results ?? []) existingState.add(r.bookId);
    }

    const stmts: D1PreparedStatement[] = [];
    let imported = 0;
    let skipped = 0;
    for (const raw of items) {
      if (!raw || typeof raw !== "object") {
        skipped++;
        continue;
      }
      const rec = raw as Record<string, unknown>;
      const bookId = str(rec.bookId, 200);
      const progress = num(rec.progress);
      if (!bookId || !validBooks.has(bookId) || existingState.has(bookId) || progress === null || progress < 0 || progress > 1) {
        skipped++;
        continue;
      }
      const location = typeof rec.location === "string" && rec.location ? rec.location.slice(0, 50_000) : null;
      const openedAtRaw = num(rec.openedAt);
      const openedAt = openedAtRaw && openedAtRaw > 0 ? Math.trunc(openedAtRaw) : null;
      stmts.push(
        db
          .prepare(
            `INSERT INTO reading_state (user_id, book_id, location, progress, writer, seq, updated_at)
             VALUES (?, ?, ?, ?, ?, 1, ?)
             ON CONFLICT(user_id, book_id) DO UPDATE SET
               location = COALESCE(excluded.location, reading_state.location),
               progress = excluded.progress,
               updated_at = excluded.updated_at
             WHERE reading_state.writer = ?`,
          )
          .bind(userId, bookId, location, progress, writer, ts, writer),
      );
      if (openedAt) {
        stmts.push(
          db
            .prepare("UPDATE books SET opened_at = COALESCE(opened_at, ?) WHERE user_id = ? AND id = ?")
            .bind(openedAt, userId, bookId),
        );
      }
      imported++;
    }
    if (stmts.length) {
      await db.batch(stmts);
      await recordSyncEvent(env, ctx, userId, "reading_state", "batch", null, ts);
    }
    return json({ ok: true, imported, skipped });
  }

  // -- REST sync: PUT /api/reading-state ----------------------------------
  if (path === "/api/reading-state" && method === "PUT") {
    const body = await asObject(request);
    const bookId = str(body?.bookId, 200);
    const writer = str(body?.writer, 200);
    const seq = num(body?.seq);
    const progress = num(body?.progress);
    if (
      !bookId ||
      !writer ||
      seq === null ||
      !Number.isInteger(seq) ||
      seq < 1 ||
      progress === null ||
      progress < 0 ||
      progress > 1
    ) {
      return fail("bookId, writer, positive integer seq and progress in [0,1] are required.");
    }
    const book = await db
      .prepare("SELECT id FROM books WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
      .bind(userId, bookId)
      .first();
    if (!book) return fail("Book not found.", 404);
    const location = typeof body?.location === "string" ? body.location.slice(0, 50_000) : null;
    const { effectiveTs, isOfflineReplay } = resolveEffectiveClientTs(request, ts);

    const res = await applyOrderedLocation(env, ctx, userId, bookId, writer, seq, location, progress, true, effectiveTs, isOfflineReplay);
    if (res.conflict) return fail("This seq was already used by this writer with different content.", 409);
    return json({ ok: true, applied: res.applied, seq: res.acceptedSeq });
  }

  // -- Native BookBridge: /api/library/location ---------------------------
  if (path === "/api/library/location" && method === "POST") {
    const body = await asObject(request);
    const bookId = str(body?.id, 200);
    if (!bookId || typeof body?.location !== "object" || body.location === null) {
      return fail("Укажите книгу и положение.");
    }
    const book = await db
      .prepare("SELECT b.*, r.location AS location, r.progress AS progress, r.seq AS seq FROM books b LEFT JOIN reading_state r ON r.user_id = b.user_id AND r.book_id = b.id WHERE b.user_id = ? AND b.id = ? AND b.deleted_at IS NULL")
      .bind(userId, bookId)
      .first<Record<string, unknown>>();
    if (!book) return fail("Книга не найдена.", 404);

    const locStr = JSON.stringify(body.location);
    const ordered = body.writer !== undefined || body.seq !== undefined;
    const writer = ordered ? (str(body.writer, 200) ?? "default") : `auto-${newId()}`;
    const seq = num(body.seq);
    if (ordered && (seq === null || !Number.isInteger(seq) || seq < 1)) {
      return fail("Неверный номер записи позиции.");
    }
    const effectiveSeq = ordered ? seq! : 1;
    const currentProgress = typeof book.progress === "number" ? book.progress : 0;
    const { effectiveTs, isOfflineReplay } = resolveEffectiveClientTs(request, ts);
    const res = await applyOrderedLocation(env, ctx, userId, bookId, writer, effectiveSeq, locStr, currentProgress, false, effectiveTs, isOfflineReplay);
    if (res.conflict) return fail("Этот номер записи позиции уже использован с другим содержимым.", 409);
    if (
      res.applied &&
      (body.location as { type?: unknown; value?: unknown }).type === "pdf_page" &&
      Number.isInteger((body.location as { value?: unknown }).value) &&
      ((body.location as { value: number }).value >= 0)
    ) {
      await db
        .prepare("UPDATE books SET position = ? WHERE user_id = ? AND id = ?")
        .bind((body.location as { value: number }).value, userId, bookId)
        .run();
    }

    const updated = await db
      .prepare("SELECT b.*, r.location AS location, r.progress AS progress FROM books b LEFT JOIN reading_state r ON r.user_id = b.user_id AND r.book_id = b.id WHERE b.user_id = ? AND b.id = ?")
      .bind(userId, bookId)
      .first();
    const pub = toPublicBook(updated as never);
    let acceptedLoc: unknown = null;
    try {
      acceptedLoc = res.acceptedLocation ? JSON.parse(res.acceptedLocation) : body.location;
    } catch {
      acceptedLoc = body.location;
    }
    if (ordered) {
      return json({
        ...pub,
        write: {
          writer,
          seq: res.acceptedSeq,
          location: acceptedLoc,
          applied: res.applied,
        },
      });
    }
    return json(pub);
  }

  // -- Native BookBridge: /api/library/position & /api/library/progress ---
  if (path === "/api/library/position" && method === "POST") {
    const body = await asObject(request);
    const bookId = str(body?.id, 200);
    const page = num(body?.page);
    const reportedPages = num(body?.pages);
    if (!bookId || page === null || !Number.isInteger(page) || page < 0) {
      return fail("Страница должна быть неотрицательным целым числом.");
    }
    const book = await db
      .prepare("SELECT pages FROM books WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
      .bind(userId, bookId)
      .first<{ pages: number | null }>();
    if (!book) return fail("Книга не найдена.", 404);
    const validReported =
      reportedPages !== null && Number.isInteger(reportedPages) && reportedPages > 0 ? reportedPages : null;
    const effectivePages = validReported ?? book.pages ?? null;
    const pages = effectivePages && effectivePages > 1 ? effectivePages : 0;
    const progress = pages ? Math.min(1, Math.max(0, page / (pages - 1))) : 0;

    const { effectiveTs, isOfflineReplay } = resolveEffectiveClientTs(request, ts);

    const existingState = await db
      .prepare("SELECT updated_at AS updatedAt FROM reading_state WHERE user_id = ? AND book_id = ?")
      .bind(userId, bookId)
      .first<{ updatedAt: number }>();

    const canWrite = !existingState || (isOfflineReplay ? effectiveTs > existingState.updatedAt : effectiveTs >= existingState.updatedAt);
    if (canWrite) {
      const pdfStateUpsertSql = isOfflineReplay
        ? `INSERT INTO reading_state (user_id, book_id, location, progress, writer, seq, updated_at)
           VALUES (?, ?, ?, ?, 'pdf', 1, ?)
           ON CONFLICT(user_id, book_id) DO UPDATE SET
             location = excluded.location, progress = excluded.progress, updated_at = excluded.updated_at
           WHERE excluded.updated_at > reading_state.updated_at`
        : `INSERT INTO reading_state (user_id, book_id, location, progress, writer, seq, updated_at)
           VALUES (?, ?, ?, ?, 'pdf', 1, ?)
           ON CONFLICT(user_id, book_id) DO UPDATE SET
             location = excluded.location, progress = excluded.progress, updated_at = excluded.updated_at
           WHERE excluded.updated_at >= reading_state.updated_at`;
      const batchRes = await db.batch([
        db
          .prepare(
            "UPDATE books SET position = ?, pages = COALESCE(?, pages), opened_at = MAX(COALESCE(opened_at, 0), ?), updated_at = MAX(updated_at, ?) WHERE user_id = ? AND id = ?",
          )
          .bind(page, validReported, effectiveTs, effectiveTs, userId, bookId),
        db
          .prepare(pdfStateUpsertSql)
          .bind(userId, bookId, JSON.stringify({ type: "pdf_page", value: page }), progress, effectiveTs),
      ]);
      if (stmtChanges(batchRes[1]) > 0) {
        await recordSyncEvent(env, ctx, userId, "reading_state", bookId, bookId, ts);
      }
    }

    const updated = await db
      .prepare("SELECT b.*, r.location AS location, r.progress AS progress FROM books b LEFT JOIN reading_state r ON r.user_id = b.user_id AND r.book_id = b.id WHERE b.user_id = ? AND b.id = ?")
      .bind(userId, bookId)
      .first();
    return json(toPublicBook(updated as never));
  }

  if (path === "/api/library/progress" && method === "POST") {
    const body = await asObject(request);
    const bookId = str(body?.id, 200);
    const progress = num(body?.progress);
    if (!bookId || progress === null || progress < 0 || progress > 1) {
      return fail("Прогресс должен быть числом от 0 до 1.");
    }
    const book = await db
      .prepare("SELECT id FROM books WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
      .bind(userId, bookId)
      .first();
    if (!book) return fail("Книга не найдена.", 404);
    const { effectiveTs, isOfflineReplay } = resolveEffectiveClientTs(request, ts);
    const progUpsertSql = isOfflineReplay
      ? `INSERT INTO reading_state (user_id, book_id, location, progress, writer, seq, updated_at)
         VALUES (?, ?, NULL, ?, 'progress', 1, ?)
         ON CONFLICT(user_id, book_id) DO UPDATE SET
           progress = excluded.progress, updated_at = MAX(reading_state.updated_at, excluded.updated_at)
         WHERE excluded.updated_at > reading_state.updated_at`
      : `INSERT INTO reading_state (user_id, book_id, location, progress, writer, seq, updated_at)
         VALUES (?, ?, NULL, ?, 'progress', 1, ?)
         ON CONFLICT(user_id, book_id) DO UPDATE SET
           progress = excluded.progress, updated_at = MAX(reading_state.updated_at, excluded.updated_at)
         WHERE excluded.updated_at >= reading_state.updated_at`;

    const runRes = await db
      .prepare(progUpsertSql)
      .bind(userId, bookId, progress, effectiveTs)
      .run();
    if (stmtChanges(runRes) > 0) {
      await recordSyncEvent(env, ctx, userId, "reading_state", bookId, bookId, ts);
    }
    return json({ id: bookId, progress });
  }

  // -- /api/reading-stats (backed by reading_activity + books.finished_at from migration 0005) -
  if (path === "/api/reading-stats") {
    if (method === "GET") {
      try {
        const rows = await db
          .prepare(
            `SELECT day_iso AS dayIso, units_read AS unitsRead, seconds_read AS secondsRead,
                    books_touched_json AS booksTouchedJson, updated_at AS updatedAt
             FROM reading_activity WHERE user_id = ? ORDER BY day_iso DESC LIMIT 180`,
          )
          .bind(userId)
          .all<{ dayIso: string; unitsRead: number; secondsRead: number; booksTouchedJson: string; updatedAt: number }>();
        const items = (rows.results ?? []).map((r) => {
          let bookIds: string[] = [];
          try {
            const parsed = JSON.parse(r.booksTouchedJson);
            if (Array.isArray(parsed)) bookIds = parsed.filter((x): x is string => typeof x === "string");
          } catch {
            bookIds = [];
          }
          return {
            dayIso: r.dayIso,
            unitsRead: r.unitsRead,
            secondsRead: r.secondsRead,
            bookIds,
            updatedAt: r.updatedAt,
          };
        });
        return json({ items });
      } catch {
        // Table may not exist yet before migration 0005 is applied.
        return json({ items: [] });
      }
    }
    if (method === "POST") {
      const body = await asObject(request);
      const dayIso = str(body?.dayIso, 16);
      const bookId = str(body?.bookId, 200);
      const unitsDelta = num(body?.pagesDelta) ?? num(body?.unitsDelta) ?? 0;
      const secondsDelta = num(body?.secondsDelta) ?? 0;
      const finished = body?.finished === true;
      if (!dayIso || !/^\d{4}-\d{2}-\d{2}$/.test(dayIso) || !bookId) {
        return fail("dayIso (YYYY-MM-DD) and bookId are required.");
      }
      if (unitsDelta < 0 || unitsDelta > 500 || secondsDelta < 0 || secondsDelta > 86_400) {
        return fail("Invalid reading activity deltas.");
      }
      try {
        const cur = await db
          .prepare("SELECT books_touched_json AS booksTouchedJson FROM reading_activity WHERE user_id = ? AND day_iso = ?")
          .bind(userId, dayIso)
          .first<{ booksTouchedJson: string }>();
        let touched: string[] = [];
        if (cur?.booksTouchedJson) {
          try {
            const parsed = JSON.parse(cur.booksTouchedJson);
            if (Array.isArray(parsed)) touched = parsed.filter((x): x is string => typeof x === "string");
          } catch {
            touched = [];
          }
        }
        if (!touched.includes(bookId)) touched.push(bookId);
        const stmts: D1PreparedStatement[] = [
          db
            .prepare(
              `INSERT INTO reading_activity (user_id, day_iso, units_read, seconds_read, books_touched_json, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(user_id, day_iso) DO UPDATE SET
                 units_read = reading_activity.units_read + excluded.units_read,
                 seconds_read = reading_activity.seconds_read + excluded.seconds_read,
                 books_touched_json = excluded.books_touched_json,
                 updated_at = MAX(reading_activity.updated_at, excluded.updated_at)`,
            )
            .bind(userId, dayIso, Math.floor(unitsDelta), Math.floor(secondsDelta), JSON.stringify(touched), ts),
        ];
        if (finished) {
          stmts.push(
            db
              .prepare("UPDATE books SET finished_at = COALESCE(finished_at, ?), updated_at = MAX(updated_at, ?) WHERE user_id = ? AND id = ?")
              .bind(ts, ts, userId, bookId),
          );
        }
        await db.batch(stmts);
        return json({ ok: true });
      } catch {
        return json({ ok: false, skipped: true });
      }
    }
  }

  // -- /api/reader/preferences --------------------------------------------
  if (path === "/api/reader/preferences") {
    const r = BOOKBRIDGE_CONFIG.ui.reader;
    if (method === "GET") {
      return json(await getReaderPreferences(db, userId));
    }
    if (method === "POST") {
      const body = await asObject(request);
      const nextMode = str(body?.mode, 32);
      const nextSpread = str(body?.spread, 32);
      if (
        !nextMode ||
        !nextSpread ||
        !r.modes.some((m) => m.id === nextMode) ||
        !r.spreads.some((s) => s.id === nextSpread)
      ) {
        return fail("Неизвестный режим или разворот чтения.");
      }
      await db
        .prepare(
          `INSERT INTO user_settings (user_id, key, value_json, revision, updated_at)
           VALUES (?, 'reader_prefs', ?, 1, ?)
           ON CONFLICT(user_id, key) DO UPDATE SET
             value_json = excluded.value_json, revision = user_settings.revision + 1, updated_at = excluded.updated_at`,
        )
        .bind(userId, JSON.stringify({ mode: nextMode, spread: nextSpread }), ts)
        .run();
      await recordSyncEvent(env, ctx, userId, "settings", "reader_prefs", null, ts);
      return json({
        sheets: BOOKBRIDGE_CONFIG.ui.sheets,
        reader: r,
        mode: nextMode,
        spread: nextSpread,
        selection_limit: BOOKBRIDGE_CONFIG.ui.quick_translation.max_chars,
        location_protocol: LOCATION_PROTOCOL,
      });
    }
  }

  // -- /api/reader/state --------------------------------------------------
  if (path === "/api/reader/state") {
    if (method === "GET") {
      const kind = url.searchParams.get("kind") || "source";
      const bookId = url.searchParams.get("id");
      const rawEngine = url.searchParams.get("engine");
      const engine = rawEngine === "foliate" ? "epub" : rawEngine;
      if (!bookId || (engine !== "pdf" && engine !== "epub" && engine !== "djvu") || (kind !== "source" && kind !== "output")) {
        return fail("Неверные параметры состояния читалки.");
      }
      const row = await db
        .prepare(
          "SELECT data_json AS dataJson, writer, seq FROM reader_state WHERE user_id = ? AND kind = ? AND book_id = ? AND engine = ?",
        )
        .bind(userId, kind, bookId, engine)
        .first<{ dataJson: string; writer: string | null; seq: number }>();
      let values: Record<string, unknown> = {};
      let warning = false;
      if (row?.dataJson) {
        try {
          values = validateReaderStateValues(engine, JSON.parse(row.dataJson) as Record<string, unknown>);
        } catch {
          values = {};
          warning = true;
        }
      }
      const effDefaults = await effectiveReaderDefaults(db, userId, engine);
      return json({
        settings: { ...effDefaults, ...values },
        overrides: Object.keys(values),
        writer: row?.writer ?? null,
        seq: row?.seq ?? 0,
        warning,
      });
    }
    if (method === "POST") {
      const body = await asObject(request);
      const kind = str(body?.kind, 20);
      const bookId = str(body?.id, 200);
      const engine = body?.engine === "foliate" ? "epub" : body?.engine;
      const writer = str(body?.writer, 64);
      const seq = num(body?.seq);
      const changes = body?.changes;
      if (
        (kind !== "source" && kind !== "output") ||
        !bookId ||
        (engine !== "pdf" && engine !== "epub" && engine !== "djvu") ||
        !writer ||
        !HEX32_RE.test(writer) ||
        seq === null ||
        !Number.isInteger(seq) ||
        seq < 1 ||
        typeof changes !== "object" ||
        changes === null ||
        Array.isArray(changes)
      ) {
        return fail("Неверные поля настроек книги.");
      }
      let nextValidated: Record<string, unknown>;
      try {
        validateReaderStateValues(engine, changes as Record<string, unknown>);
      } catch (e) {
        return fail(e instanceof Error ? e.message : "Настройка вида вне границ.");
      }

      const row = await db
        .prepare(
          "SELECT data_json AS dataJson, writer, seq FROM reader_state WHERE user_id = ? AND kind = ? AND book_id = ? AND engine = ?",
        )
        .bind(userId, kind, bookId, engine)
        .first<{ dataJson: string; writer: string | null; seq: number }>();

      if (row && row.writer === writer && seq <= row.seq) {
        let cur: Record<string, unknown> = {};
        try {
          cur = validateReaderStateValues(engine, JSON.parse(row.dataJson) as Record<string, unknown>);
        } catch {
          cur = {};
        }
        const effDefaults = await effectiveReaderDefaults(db, userId, engine);
        return json({
          settings: { ...effDefaults, ...cur },
          overrides: Object.keys(cur),
          writer: row.writer,
          seq: row.seq,
          warning: false,
        });
      }

      let base: Record<string, unknown> = {};
      if (row?.dataJson) {
        try {
          base = validateReaderStateValues(engine, JSON.parse(row.dataJson) as Record<string, unknown>);
        } catch {
          base = {};
        }
      }
      const merged = { ...base, ...(changes as Record<string, unknown>) };
      try {
        nextValidated = validateReaderStateValues(engine, merged);
      } catch (e) {
        return fail(e instanceof Error ? e.message : "Настройка вида вне границ.");
      }

      await db
        .prepare(
          `INSERT INTO reader_state (user_id, kind, book_id, engine, data_json, writer, seq, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id, kind, book_id, engine) DO UPDATE SET
             data_json = excluded.data_json, writer = excluded.writer, seq = excluded.seq, updated_at = excluded.updated_at`,
        )
        .bind(userId, kind, bookId, engine, JSON.stringify(nextValidated), writer, seq, ts)
        .run();
      await recordSyncEvent(env, ctx, userId, "reader_state", bookId, bookId, ts);

      const effDefaults = await effectiveReaderDefaults(db, userId, engine);
      return json({
        settings: { ...effDefaults, ...nextValidated },
        overrides: Object.keys(nextValidated),
        writer,
        seq,
        warning: false,
      });
    }
  }

  // -- /api/reader/appearance ---------------------------------------------
  if (path === "/api/reader/appearance") {
    if (method === "GET") {
      return json(await getMergedAppearance(db, userId));
    }
    if (method === "POST") {
      const body = await asObject(request);
      if (!body || typeof body.overrides !== "object" || body.overrides === null || Array.isArray(body.overrides)) {
        return fail("Неверные поля оформления.");
      }
      const incoming = body.overrides as Record<string, unknown>;
      const curRow = await db
        .prepare("SELECT data_json AS dataJson FROM reader_appearance WHERE user_id = ?")
        .bind(userId)
        .first<{ dataJson: string }>();
      let prev: Record<string, unknown> = {};
      if (curRow?.dataJson) {
        try {
          const parsed = JSON.parse(curRow.dataJson) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) prev = parsed as Record<string, unknown>;
        } catch {
          prev = {};
        }
      }
      let nextData: Record<string, unknown>;
      if (body.merge === true) {
        nextData = { ...prev };
        for (const [k, v] of Object.entries(incoming)) {
          if (v === null) delete nextData[k];
          else nextData[k] = v;
        }
      } else {
        // Preserve global layout defaults (font_size, paper) when older clients/tabs post appearance-only overrides.
        nextData = { ...incoming };
        if (Object.keys(incoming).length > 0 || body.resetAll !== true) {
          if (!("font_size" in nextData) && typeof prev.font_size === "number") nextData.font_size = prev.font_size;
          if (!("paper" in nextData) && typeof prev.paper === "string") nextData.paper = prev.paper;
        }
      }
      await db
        .prepare(
          `INSERT INTO reader_appearance (user_id, data_json, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(user_id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at`,
        )
        .bind(userId, JSON.stringify(nextData), ts)
        .run();
      await recordSyncEvent(env, ctx, userId, "appearance", "global", null, ts);
      return json(await getMergedAppearance(db, userId));
    }
  }

  // -- /api/reader/index (EPUB locations cache) ---------------------------
  if (path === "/api/reader/index") {
    if (method === "GET") {
      const kind = url.searchParams.get("kind") || "source";
      const bookId = url.searchParams.get("id");
      if (!bookId) return fail("Missing id", 400);
      const book = await db
        .prepare("SELECT sha256 FROM books WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
        .bind(userId, bookId)
        .first<{ sha256: string }>();
      if (!book) return fail("Книга не найдена.", 404);
      const cacheKey = book.sha256;
      const row = await db
        .prepare("SELECT cache_key AS cacheKey, locations_json AS locationsJson FROM reader_indexes WHERE user_id = ? AND kind = ? AND book_id = ?")
        .bind(userId, kind, bookId)
        .first<{ cacheKey: string; locationsJson: string }>();
      if (!row || row.cacheKey !== cacheKey) {
        return json({ key: cacheKey, locations: null });
      }
      try {
        return json({ key: cacheKey, locations: JSON.parse(row.locationsJson) });
      } catch {
        return json({ key: cacheKey, locations: null });
      }
    }
    if (method === "POST") {
      const body = await asObject(request);
      const kind = str(body?.kind, 20) ?? "source";
      const bookId = str(body?.id, 200);
      const key = str(body?.key, 64);
      const locations = body?.locations;
      if (!bookId || !key || !Array.isArray(locations)) return fail("Неверные поля индекса.");
      const raw = JSON.stringify(locations);
      if (raw.length > BOOKBRIDGE_CONFIG.ui.reader.navigation.index_cache_max_bytes) {
        return fail("Индекс превышает размер кэша.", 413);
      }
      await db
        .prepare(
          `INSERT INTO reader_indexes (user_id, kind, book_id, cache_key, locations_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id, kind, book_id) DO UPDATE SET
             cache_key = excluded.cache_key, locations_json = excluded.locations_json, updated_at = excluded.updated_at`,
        )
        .bind(userId, kind, bookId, key, raw, ts)
        .run();
      return json({ key, locations });
    }
  }

  // -- /api/reader/footnotes (fallback empty; EPUB inline footnotes work locally in DOM) --
  if (path === "/api/reader/footnotes" && method === "GET") {
    return json({ footnotes: [] });
  }

  // -- /api/reader_fonts/* ------------------------------------------------
  if (path === "/api/reader_fonts/list" && method === "GET") {
    return json({ fonts: await listReaderFonts(db, userId) });
  }

  if (path === "/api/reader_fonts/upload" && method === "POST") {
    const len = Number(request.headers.get("content-length") ?? "");
    if (!Number.isInteger(len) || len <= 0 || len > MAX_FONT_BYTES || !request.body) {
      return fail("Font must be between 1 byte and 20 MiB.", 400);
    }
    const used = await getUserStorageUsed(env, userId);
    if (used + len > (await getEffectiveQuotaBytes(env, userId))) return fail("Storage quota exceeded.", 413);
    const id = newId();
    const rawName = safeDecode(request.headers.get("x-filename") ?? `font-${id.slice(0, 6)}.woff2`) ?? "font.woff2";
    const ext = (rawName.split(".").pop() || "woff2").toLowerCase();
    if (!["woff2", "ttf", "otf"].includes(ext)) return fail("Supported font formats: woff2, ttf, otf.");
    const key = `${userId}/font-${id}.${ext}`;
    const fixed = new FixedLengthStream(len);
    await Promise.all([
      request.body.pipeTo(fixed.writable),
      env.BOOKS.put(key, fixed.readable, { httpMetadata: { contentType: `font/${ext}` } }),
    ]);
    const family = rawName.replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9 _-]/g, "").trim() || `Font-${id.slice(0, 6)}`;
    await db
      .prepare(
        "INSERT INTO reader_fonts (id, user_id, name, family, format, r2_key, size_bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(id, userId, rawName, family, ext, key, len, ts)
      .run();
    return json({ font: { id, name: rawName, family, format: ext }, fonts: (await db.prepare("SELECT id, name, family, format FROM reader_fonts WHERE user_id = ? AND deleted_at IS NULL ORDER BY created_at ASC").bind(userId).all()).results ?? [] }, 201);
  }

  if (path === "/api/reader_fonts/file" && method === "GET") {
    const id = url.searchParams.get("id");
    if (!id) return fail("Font not found.", 404);
    const font = await db
      .prepare("SELECT r2_key, format, name FROM reader_fonts WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
      .bind(userId, id)
      .first<{ r2_key: string; format: string; name: string }>();
    if (!font) return fail("Font not found.", 404);
    const resp = await streamR2Object(env, font.r2_key, request, {
      contentType: `font/${font.format}`,
      filename: font.name,
      inline: true,
    });
    return resp ?? fail("Font file not found.", 404);
  }

  if (path === "/api/reader_fonts/remove" && method === "POST") {
    const body = await asObject(request);
    const id = str(body?.id, 200);
    if (!id) return fail("Font id is required.");
    const font = await db
      .prepare("SELECT r2_key FROM reader_fonts WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
      .bind(userId, id)
      .first<{ r2_key: string }>();
    if (!font) return fail("Font not found.", 404);
    await db
      .prepare("UPDATE reader_fonts SET deleted_at = ? WHERE user_id = ? AND id = ?")
      .bind(ts, userId, id)
      .run();
    await env.BOOKS.delete(font.r2_key).catch(() => {});
    const fonts = await db
      .prepare("SELECT id, name, family, format FROM reader_fonts WHERE user_id = ? AND deleted_at IS NULL ORDER BY created_at ASC")
      .bind(userId)
      .all();
    return json({ fonts: fonts.results ?? [] });
  }

  return null;
}
