import type { AppEnv } from "../env";
import { BOOKBRIDGE_CONFIG } from "../generated/config";
import { reviewCard, type RatingName } from "../adapters/fsrs";
import { translateText } from "../adapters/translate";
import {
  asObject,
  fail,
  json,
  LIST_LIMIT,
  newId,
  nowMs,
  nowSec,
  num,
  optStr,
  str,
} from "../core/http";
import { recordSyncEvent } from "../core/sync-log";
import { exportAnkiTsv, parseAnkiTsv } from "../../web-next/src/lib/export-protocols";

const RATINGS: readonly RatingName[] = ["again", "hard", "good", "easy"];

interface TrainerRow {
  id: string;
  term: string;
  key: string;
  translation: string;
  context: string;
  search: string;
  book_id: string | null;
  position: string;
  lang: string;
  target: string;
  state: number;
  step: number | null;
  stability: number | null;
  difficulty: number | null;
  due_at: number | null;
  last_review_at: number | null;
  introduced: number | null;
  reps: number;
  lapses: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  book_title?: string | null;
}

function normalizeTermKey(term: string): string {
  return term
    .toLowerCase()
    .replaceAll("’", "'")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function normalizeAnswer(text: string): string {
  return text
    .toLowerCase()
    .replaceAll("ё", "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function diceSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const bigrams = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    bigrams.set(bg, (bigrams.get(bg) ?? 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const c = bigrams.get(bg) ?? 0;
    if (c > 0) {
      hits++;
      bigrams.set(bg, c - 1);
    }
  }
  return (2 * hits) / (a.length - 1 + (b.length - 1));
}

function makeCloze(context: string, term: string, blank: string): string | null {
  if (!context || !term) return null;
  const escaped = term
    .trim()
    .split(/\s+/)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("\\s+");
  const re = new RegExp(`(?<!\\w)${escaped}(?!\\w)`, "gi");
  if (!re.test(context)) return null;
  return context.replace(re, blank);
}

function dayStartSec(now: number): number {
  const d = new Date(now * 1000);
  d.setUTCHours(BOOKBRIDGE_CONFIG.trainer.day_start_hour, 0, 0, 0);
  let ts = Math.floor(d.getTime() / 1000);
  if (now < ts) ts -= 86400;
  return ts;
}

function toPublicCard(row: TrainerRow, mode?: string) {
  const t = BOOKBRIDGE_CONFIG.trainer;
  let position: unknown = null;
  if (row.position) {
    try {
      position = JSON.parse(row.position);
    } catch {
      position = null;
    }
  }
  const cloze = makeCloze(row.context || "", row.term, t.cloze_blank);
  const effectiveMode = mode
    ? mode === "recognition" || (mode === "typing" && row.translation) || (mode === "cloze" && cloze)
      ? mode
      : "recognition"
    : undefined;
  return {
    id: row.id,
    term: row.term,
    translation: row.translation || "",
    context: row.context || "",
    book_id: row.book_id ?? null,
    book_title: row.book_title ?? "",
    position,
    lang: row.lang || BOOKBRIDGE_CONFIG.translation.source,
    target: row.target || BOOKBRIDGE_CONFIG.translation.target,
    state: row.state,
    step: row.step,
    stability: row.stability,
    difficulty: row.difficulty,
    due: row.due_at ?? Math.floor(row.created_at / 1000),
    last_review: row.last_review_at,
    new: row.last_review_at === null,
    learned: row.state === 2 && (row.stability ?? 0) >= t.learned_stability_days,
    cloze,
    ...(effectiveMode ? { mode: effectiveMode } : {}),
  };
}

async function computeCounts(db: D1Database, userId: string, now: number) {
  const t = BOOKBRIDGE_CONFIG.trainer;
  const start = dayStartSec(now);
  const row = await db
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN last_review_at IS NULL THEN 1 ELSE 0 END) AS fresh,
         SUM(CASE WHEN last_review_at IS NOT NULL AND due_at <= ? THEN 1 ELSE 0 END) AS due,
         SUM(CASE WHEN state = 2 AND stability >= ? THEN 1 ELSE 0 END) AS learned,
         SUM(CASE WHEN introduced >= ? THEN 1 ELSE 0 END) AS introduced
       FROM trainer_cards WHERE user_id = ? AND deleted_at IS NULL`,
    )
    .bind(now, t.learned_stability_days, start, userId)
    .first<{ total: number; fresh: number | null; due: number | null; learned: number | null; introduced: number | null }>();

  const rev = await db
    .prepare("SELECT COUNT(*) AS cnt FROM trainer_reviews WHERE user_id = ? AND reviewed_at >= ?")
    .bind(userId, start)
    .first<{ cnt: number }>();

  const fresh = row?.fresh ?? 0;
  const introduced = row?.introduced ?? 0;
  return {
    total: row?.total ?? 0,
    due: row?.due ?? 0,
    new: Math.min(fresh, Math.max(0, t.new_per_day - introduced)),
    new_total: fresh,
    learned: row?.learned ?? 0,
    reviewed_today: rev?.cnt ?? 0,
  };
}

async function getCardRow(db: D1Database, userId: string, id: string): Promise<TrainerRow | null> {
  return db
    .prepare(
      `SELECT c.*, b.title AS book_title
       FROM trainer_cards c
       LEFT JOIN books b ON b.user_id = c.user_id AND b.id = c.book_id AND b.deleted_at IS NULL
       WHERE c.user_id = ? AND c.id = ? AND c.deleted_at IS NULL`,
    )
    .bind(userId, id)
    .first<TrainerRow>();
}

async function getUserLangPair(db: D1Database, userId: string) {
  const cfg = await db
    .prepare("SELECT source_lang AS sourceLang, target_lang AS targetLang FROM user_ai_config WHERE user_id = ?")
    .bind(userId)
    .first<{ sourceLang: string; targetLang: string }>();
  return {
    source: cfg?.sourceLang || BOOKBRIDGE_CONFIG.translation.source,
    target: cfg?.targetLang || BOOKBRIDGE_CONFIG.translation.target,
  };
}

async function saveCardInternal(
  env: AppEnv,
  ctx: ExecutionContext | null,
  userId: string,
  params: {
    id?: string | null;
    term: string;
    translation?: string;
    context?: string;
    bookId?: string | null;
    position?: unknown;
    lang?: string;
    target?: string;
    state?: number;
    step?: number;
    stability?: number | null;
    difficulty?: number | null;
    dueAt?: number | null;
    lastReviewAt?: number | null;
  },
) {
  const db = env.DB;
  const tsMs = nowMs();
  const tsSec = Math.floor(tsMs / 1000);
  const pair = await getUserLangPair(db, userId);
  const lang = params.lang || pair.source;
  const target = params.target || pair.target;
  const term = params.term.replace(/\s+/g, " ").trim();
  const key = normalizeTermKey(term);
  if (!key) throw new Error("В слове или выражении нет букв.");
  const translation = (params.translation ?? "").replace(/\s+/g, " ").trim();
  const context = (params.context ?? "").replace(/\s+/g, " ").trim();
  const bookId = params.bookId || null;
  const posStr = params.position ? (typeof params.position === "string" ? params.position : JSON.stringify(params.position)) : "";
  const search = `${term} ${translation} ${context}`.toLowerCase();

  if (params.id) {
    await db
      .prepare(
        `INSERT INTO trainer_cards (
           id, user_id, term, key, translation, context, search, book_id, position, lang, target,
           state, step, stability, difficulty, due_at, last_review_at, created_at, updated_at, deleted_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(user_id, id) DO UPDATE SET
           term = excluded.term, key = excluded.key, translation = excluded.translation,
           context = excluded.context, search = excluded.search, book_id = excluded.book_id,
           position = excluded.position, lang = excluded.lang, target = excluded.target,
           state = excluded.state, step = excluded.step, stability = excluded.stability,
           difficulty = excluded.difficulty, due_at = excluded.due_at,
           last_review_at = excluded.last_review_at, updated_at = excluded.updated_at, deleted_at = NULL`,
      )
      .bind(
        params.id,
        userId,
        term,
        key,
        translation,
        context,
        search,
        bookId,
        posStr,
        lang,
        target,
        params.state ?? 1,
        params.step ?? 0,
        params.stability ?? null,
        params.difficulty ?? null,
        params.dueAt ?? tsSec,
        params.lastReviewAt ?? null,
        tsMs,
        tsMs,
      )
      .run();
    await recordSyncEvent(env, ctx, userId, "trainer_card", params.id, bookId, tsMs);
    const cardRow = await getCardRow(db, userId, params.id);
    return { id: params.id, created: true, card: cardRow ? toPublicCard(cardRow) : null };
  }

  const existing = await db
    .prepare(
      "SELECT id, term, translation, context, book_id, position FROM trainer_cards WHERE user_id = ? AND key = ? AND lang = ? AND target = ? AND deleted_at IS NULL",
    )
    .bind(userId, key, lang, target)
    .first<{ id: string; term: string; translation: string; context: string; book_id: string | null; position: string }>();

  if (existing) {
    const nextTrans = existing.translation || translation;
    const nextCtx = context || existing.context;
    const nextBook = context ? bookId : existing.book_id;
    const nextPos = context ? posStr : existing.position;
    const nextSearch = `${existing.term} ${nextTrans} ${nextCtx}`.toLowerCase();
    await db
      .prepare(
        "UPDATE trainer_cards SET translation = ?, context = ?, book_id = ?, position = ?, search = ?, updated_at = ? WHERE user_id = ? AND id = ?",
      )
      .bind(nextTrans, nextCtx, nextBook, nextPos, nextSearch, tsMs, userId, existing.id)
      .run();
    await recordSyncEvent(env, ctx, userId, "trainer_card", existing.id, nextBook, tsMs);
    const cardRow = await getCardRow(db, userId, existing.id);
    return { id: existing.id, created: false, card: cardRow ? toPublicCard(cardRow) : null };
  }

  const id = newId();
  await db
    .prepare(
      `INSERT INTO trainer_cards (
         id, user_id, term, key, translation, context, search, book_id, position, lang, target,
         state, step, due_at, created_at, updated_at, deleted_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, NULL)`,
    )
    .bind(id, userId, term, key, translation, context, search, bookId, posStr, lang, target, tsSec, tsMs, tsMs)
    .run();
  await recordSyncEvent(env, ctx, userId, "trainer_card", id, bookId, tsMs);
  const cardRow = await getCardRow(db, userId, id);
  return { id, created: true, card: cardRow ? toPublicCard(cardRow) : null };
}

export async function handleTrainerRoutes(
  request: Request,
  env: AppEnv,
  ctx: ExecutionContext | null,
  userId: string,
  url: URL,
): Promise<Response | null> {
  const path = url.pathname;
  const method = request.method;
  const db = env.DB;
  const t = BOOKBRIDGE_CONFIG.trainer;
  const tsMs = nowMs();
  const tsSec = nowSec();

  if (path === "/api/trainer/overview" && method === "GET") {
    return json({ counts: await computeCounts(db, userId, tsSec) });
  }

  if (path === "/api/trainer/session" && method === "GET") {
    const mode = url.searchParams.get("mode") || t.default_mode;
    const counts = await computeCounts(db, userId, tsSec);
    const dueRows = await db
      .prepare(
        `SELECT c.*, b.title AS book_title
         FROM trainer_cards c
         LEFT JOIN books b ON b.user_id = c.user_id AND b.id = c.book_id AND b.deleted_at IS NULL
         WHERE c.user_id = ? AND c.deleted_at IS NULL AND c.last_review_at IS NOT NULL AND c.due_at <= ?
         ORDER BY c.due_at ASC, c.created_at ASC LIMIT ?`,
      )
      .bind(userId, tsSec, t.session_size)
      .all<TrainerRow>();

    const rows = [...(dueRows.results ?? [])];
    const room = Math.min(t.session_size - rows.length, counts.new);
    if (room > 0) {
      const freshRows = await db
        .prepare(
          `SELECT c.*, b.title AS book_title
           FROM trainer_cards c
           LEFT JOIN books b ON b.user_id = c.user_id AND b.id = c.book_id AND b.deleted_at IS NULL
           WHERE c.user_id = ? AND c.deleted_at IS NULL AND c.last_review_at IS NULL
           ORDER BY c.created_at ASC, c.id ASC LIMIT ?`,
        )
        .bind(userId, room)
        .all<TrainerRow>();
      rows.push(...(freshRows.results ?? []));
    }

    return json({
      mode,
      cards: rows.map((r) => toPublicCard(r, mode)),
      counts,
      requeue_s: t.requeue_s,
    });
  }

  // -- GET /api/trainer/cards (both native pagination and ?since= sync) ---
  if (path === "/api/trainer/cards" && method === "GET") {
    const sinceRaw = Number(url.searchParams.get("since") ?? "");
    const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.trunc(sinceRaw) : null;
    if (since !== null) {
      const cursorUpdated = Number(url.searchParams.get("cursorUpdated") ?? "");
      const cursorId = url.searchParams.get("cursorId") ?? "";
      const limitRaw = Number(url.searchParams.get("limit") ?? "200");
      const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(1, Math.trunc(limitRaw)), LIST_LIMIT) : 200;
      const hasCursor = Number.isFinite(cursorUpdated) && Boolean(cursorId);
      const sql = `SELECT id, term, translation, context, book_id AS bookId, position, lang, target, state, step, stability, difficulty, due_at AS dueAt, last_review_at AS lastReviewAt, created_at AS createdAt, updated_at AS updatedAt, deleted_at AS deletedAt
        FROM trainer_cards WHERE user_id = ? AND (updated_at >= ? OR deleted_at >= ?) ${hasCursor ? "AND (updated_at > ? OR (updated_at = ? AND id > ?))" : ""}
        ORDER BY updated_at ASC, id ASC LIMIT ?`;
      const args: unknown[] = [userId, since, since];
      if (hasCursor) args.push(cursorUpdated, cursorUpdated, cursorId);
      args.push(limit);
      const rows = await db.prepare(sql).bind(...args).all();
      const items = rows.results ?? [];
      const last = items.length === limit ? items[items.length - 1] : null;
      return json({
        cards: items,
        nextCursor: last ? { cursorUpdated: last.updatedAt, cursorId: last.id } : null,
      });
    }

    const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
    const offset = Math.max(0, Number.parseInt(url.searchParams.get("offset") ?? "0", 10) || 0);
    const limit = Math.min(
      500,
      Math.max(1, Number.parseInt(url.searchParams.get("limit") ?? String(t.list_page_size), 10) || t.list_page_size),
    );
    const whereExtra = q ? " AND c.search LIKE ?" : "";
    const countRow = await db
      .prepare(`SELECT COUNT(*) AS cnt FROM trainer_cards c WHERE c.user_id = ? AND c.deleted_at IS NULL${whereExtra}`)
      .bind(...(q ? [userId, `%${q}%`] : [userId]))
      .first<{ cnt: number }>();
    const rows = await db
      .prepare(
        `SELECT c.*, b.title AS book_title
         FROM trainer_cards c
         LEFT JOIN books b ON b.user_id = c.user_id AND b.id = c.book_id AND b.deleted_at IS NULL
         WHERE c.user_id = ? AND c.deleted_at IS NULL${whereExtra}
         ORDER BY c.created_at DESC, c.id ASC LIMIT ? OFFSET ?`,
      )
      .bind(...(q ? [userId, `%${q}%`, limit, offset] : [userId, limit, offset]))
      .all<TrainerRow>();

    return json({
      cards: (rows.results ?? []).map((r) => toPublicCard(r)),
      total: countRow?.cnt ?? 0,
      offset,
    });
  }

  // -- POST /api/trainer/cards (works for both sync API & trainer.mjs) ----
  if (path === "/api/trainer/cards" && method === "POST") {
    const body = await asObject(request);
    const term = str(body?.term, 500);
    if (!term) return fail("term is required.");
    try {
      const res = await saveCardInternal(env, ctx, userId, {
        id: str(body?.id, 200),
        term,
        translation: optStr(body?.translation, 2000),
        context: optStr(body?.context, 5000),
        bookId: str(body?.bookId ?? body?.book_id, 200),
        position: body?.position,
        lang: str(body?.lang, 16) ?? undefined,
        target: str(body?.target, 16) ?? undefined,
        state: num(body?.state) ?? undefined,
        step: num(body?.step) ?? undefined,
        stability: num(body?.stability),
        difficulty: num(body?.difficulty),
        dueAt: num(body?.dueAt),
        lastReviewAt: num(body?.lastReviewAt),
      });
      return json({ id: res.id, card: res.card, created: res.created }, 201);
    } catch (e) {
      return fail(e instanceof Error ? e.message : "Failed to save card.", 400);
    }
  }

  if (path === "/api/trainer/cards/update" && method === "POST") {
    const body = await asObject(request);
    const id = str(body?.id, 200);
    const term = str(body?.term, 500);
    if (!id || !term) return fail("Укажите карточку и слово.");
    const existing = await getCardRow(db, userId, id);
    if (!existing) return fail("Карточка не найдена.", 404);
    const translation = optStr(body?.translation, 2000).trim();
    const context = optStr(body?.context, 5000).trim();
    const key = normalizeTermKey(term);
    if (!key) return fail("В слове или выражении нет букв.");
    const search = `${term} ${translation} ${context}`.toLowerCase();
    await db
      .prepare(
        "UPDATE trainer_cards SET term = ?, key = ?, translation = ?, context = ?, search = ?, updated_at = ? WHERE user_id = ? AND id = ?",
      )
      .bind(term.trim(), key, translation, context, search, tsMs, userId, id)
      .run();
    await recordSyncEvent(env, ctx, userId, "trainer_card", id, existing.book_id, tsMs);
    const updated = await getCardRow(db, userId, id);
    return json({ card: updated ? toPublicCard(updated) : null });
  }

  if (path === "/api/trainer/cards/delete" && method === "POST") {
    const body = await asObject(request);
    const id = str(body?.id, 200);
    if (!id) return fail("Укажите карточку.");
    const existing = await getCardRow(db, userId, id);
    if (!existing) return fail("Карточка не найдена.", 404);
    await db
      .prepare("UPDATE trainer_cards SET deleted_at = ?, updated_at = ? WHERE user_id = ? AND id = ?")
      .bind(tsMs, tsMs, userId, id)
      .run();
    await recordSyncEvent(env, ctx, userId, "trainer_card", id, existing.book_id, tsMs);
    return json({ deleted: id, counts: await computeCounts(db, userId, tsSec) });
  }

  if (path === "/api/trainer/review" && method === "POST") {
    const body = await asObject(request);
    const id = str(body?.id, 200);
    const rating = body?.rating as RatingName;
    const mode = str(body?.mode, 32) ?? "recognition";
    if (!id || !RATINGS.includes(rating)) return fail("Укажите карточку и оценку.");
    const row = await getCardRow(db, userId, id);
    if (!row) return fail("Карточка не найдена.", 404);

    const out = reviewCard(
      {
        state: row.state || 1,
        step: row.step,
        stability: row.stability,
        difficulty: row.difficulty,
        due: row.due_at ?? tsSec,
        last_review: row.last_review_at,
      },
      rating,
      tsSec,
      t,
    );

    await db.batch([
      db
        .prepare(
          `UPDATE trainer_cards
           SET state = ?, step = ?, stability = ?, difficulty = ?, due_at = ?, last_review_at = ?,
               introduced = COALESCE(introduced, ?), reps = reps + 1, lapses = lapses + ?, updated_at = ?
           WHERE user_id = ? AND id = ?`,
        )
        .bind(
          out.state,
          out.step,
          out.stability,
          out.difficulty,
          out.due,
          out.last_review,
          tsSec,
          out.lapsed ? 1 : 0,
          tsMs,
          userId,
          id,
        ),
      db
        .prepare("INSERT INTO trainer_reviews (user_id, card_id, rating, reviewed_at, mode) VALUES (?, ?, ?, ?, ?)")
        .bind(userId, id, RATINGS.indexOf(rating) + 1, tsSec, mode),
    ]);

    await recordSyncEvent(env, ctx, userId, "trainer_card", id, row.book_id, tsMs);
    const updated = await getCardRow(db, userId, id);
    return json({
      card: updated ? toPublicCard(updated, mode) : null,
      counts: await computeCounts(db, userId, tsSec),
    });
  }

  // Raw review log sync endpoint (compatibility with PR #13)
  if (path === "/api/trainer/reviews" && method === "POST") {
    const body = await asObject(request);
    const cardId = str(body?.cardId, 200);
    const rating = num(body?.rating);
    if (!cardId || rating === null || !Number.isInteger(rating)) {
      return fail("cardId and integer rating are required.");
    }
    const card = await db
      .prepare("SELECT id FROM trainer_cards WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
      .bind(userId, cardId)
      .first();
    if (!card) return fail("Card not found.", 404);
    const result = await db
      .prepare("INSERT INTO trainer_reviews (user_id, card_id, rating, reviewed_at, mode) VALUES (?, ?, ?, ?, ?)")
      .bind(userId, cardId, rating, tsSec, optStr(body?.mode, 50))
      .run();
    return json({ id: result.meta.last_row_id }, 201);
  }

  if (path === "/api/trainer/check" && method === "POST") {
    const body = await asObject(request);
    const id = str(body?.id, 200);
    const mode = body?.mode;
    const answer = typeof body?.answer === "string" ? body.answer : null;
    if (!id || (mode !== "typing" && mode !== "cloze") || answer === null) {
      return fail("Укажите карточку, режим и ответ.");
    }
    const row = await getCardRow(db, userId, id);
    if (!row) return fail("Карточка не найдена.", 404);
    const expected = mode === "typing" ? row.translation : row.term;
    if (!expected) return fail("У карточки нет перевода. Добавьте его в списке карточек.");
    const given = normalizeAnswer(answer.slice(0, 2000));
    const variants = [expected, ...expected.split(/\s*[;,/]\s*/)]
      .map(normalizeAnswer)
      .filter(Boolean);
    const best = given ? Math.max(0, ...variants.map((v) => diceSimilarity(given, v))) : 0;
    return json({
      correct: best >= t.typing_similarity,
      exact: best === 1,
      expected,
    });
  }

  if (path === "/api/trainer/translate" && method === "POST") {
    const body = await asObject(request);
    const text = str(body?.text, 2000);
    if (!text) return fail("Укажите текст для перевода.");
    const pair = await getUserLangPair(db, userId);
    try {
      const res = await translateText(env, userId, {
        text,
        source: str(body?.lang, 16) ?? pair.source,
        target: str(body?.target, 16) ?? pair.target,
      });
      return json({ translation: res.translation, model: res.model });
    } catch (e) {
      return fail(e instanceof Error ? e.message : "Переводчик недоступен.", 502);
    }
  }

  if (path === "/api/trainer/capture" && method === "POST") {
    const body = await asObject(request);
    const term = str(body?.term, 500);
    const bookId = str(body?.book_id, 200);
    if (!term || !bookId) return fail("Укажите слово и книгу.");
    const pair = await getUserLangPair(db, userId);
    const providedTranslation = optStr(body?.translation, 2000).trim();
    const existing = await db
      .prepare(
        "SELECT translation FROM trainer_cards WHERE user_id = ? AND key = ? AND lang = ? AND target = ? AND deleted_at IS NULL",
      )
      .bind(userId, normalizeTermKey(term), pair.source, pair.target)
      .first<{ translation: string }>();

    let translation = providedTranslation || existing?.translation || "";
    let error = "";
    if (!translation) {
      try {
        const res = await translateText(env, userId, { text: term, source: pair.source, target: pair.target });
        translation = res.translation;
      } catch (e) {
        error = e instanceof Error ? e.message : "Переводчик недоступен.";
      }
    }
    const saved = await saveCardInternal(env, ctx, userId, {
      term,
      translation,
      context: optStr(body?.context, 2000),
      bookId,
      position: body?.position,
      lang: pair.source,
      target: pair.target,
    });
    return json({
      card: saved.card,
      created: saved.created,
      translated: Boolean(saved.card?.translation),
      error: saved.card?.translation ? "" : error || "Перевод не получен.",
    });
  }

  if (path === "/api/trainer/add" && method === "POST") {
    const body = await asObject(request);
    const bookId = str(body?.book_id, 200);
    const items = Array.isArray(body?.items) ? body.items : null;
    if (!bookId || !items || items.length === 0 || items.length > t.suggest.max_limit) {
      return fail("Выберите слова для добавления.");
    }
    let created = 0;
    for (const item of items) {
      if (typeof item !== "object" || item === null) continue;
      const obj = item as Record<string, unknown>;
      const term = str(obj.term, 500);
      if (!term) continue;
      const res = await saveCardInternal(env, ctx, userId, {
        term,
        context: optStr(obj.context, 2000),
        bookId,
      });
      if (res.created) created++;
    }
    return json({
      created,
      updated: items.length - created,
      counts: await computeCounts(db, userId, tsSec),
    });
  }

  if (path === "/api/trainer/export" && method === "GET") {
    const fmt = url.searchParams.get("format") || "";
    if (fmt !== "csv" && fmt !== "anki") return fail("Формат экспорта: csv или anki.");
    const rows = await db
      .prepare(
        `SELECT c.*, b.title AS book_title
         FROM trainer_cards c
         LEFT JOIN books b ON b.user_id = c.user_id AND b.id = c.book_id AND b.deleted_at IS NULL
         WHERE c.user_id = ? AND c.deleted_at IS NULL
         ORDER BY c.created_at ASC, c.id ASC`,
      )
      .bind(userId)
      .all<TrainerRow>();
    const cards = (rows.results ?? []).map((r) => toPublicCard(r));
    const clean = (v: string) => String(v || "").replace(/[\t\r\n]+/g, " ");
    const fieldVal = (c: ReturnType<typeof toPublicCard>, f: string) =>
      f === "book" ? c.book_title : String((c as Record<string, unknown>)[f] ?? "");

    if (fmt === "csv") {
      const exp = t.export;
      const escCsv = (v: string) => {
        const s = clean(v);
        const safe = /^[=+\-@]/.test(s) ? "'" + s : s;
        return /[",]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
      };
      const lines = [
        exp.columns.map((c) => escCsv(c.label)).join(","),
        ...cards.map((c) => exp.columns.map((col) => escCsv(fieldVal(c, col.id))).join(",")),
      ];
      const data = (exp.csv_bom ? "\uFEFF" : "") + lines.join("\r\n") + "\r\n";
      return new Response(data, {
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="${exp.csv_filename}"`,
          "cache-control": "private, no-store",
        },
      });
    }

    const exp = t.export;
    const data = exportAnkiTsv(
      cards.map((c) => ({
        term: c.term,
        translation: c.translation,
        ipa: "",
        context: c.context,
        book: c.book_title,
        lang: c.lang,
        target: c.target,
      })),
      exp.anki_tag,
    );
    return new Response(data, {
      headers: {
        "content-type": "text/tab-separated-values; charset=utf-8",
        "content-disposition": `attachment; filename="${exp.anki_filename}"`,
        "cache-control": "private, no-store",
      },
    });
  }

  if (path === "/api/trainer/import" && method === "POST") {
    const contentType = request.headers.get("content-type") || "";
    let tsv = "";
    if (contentType.includes("application/json")) {
      const body = await asObject(request);
      tsv = typeof body?.tsv === "string" ? body.tsv : "";
    } else {
      tsv = await request.text();
    }
    if (!tsv.trim() || tsv.length > 2 * 1024 * 1024) {
      return fail("Передайте непустой файл Anki TSV (до 2 МБ).");
    }
    const parsed = parseAnkiTsv(tsv);
    if (!parsed.length) {
      return fail("В файле Anki TSV не найдено ни одной карточки.");
    }
    let imported = 0;
    let updated = 0;
    for (const row of parsed) {
      try {
        const res = await saveCardInternal(env, ctx, userId, {
          term: row.term,
          translation: row.translation,
          context: row.context || (row.ipa ? `[${row.ipa}]` : ""),
        });
        if (res.created) imported++;
        else updated++;
      } catch {
        // Skip invalid rows.
      }
    }
    return json({
      imported,
      updated,
      skipped: parsed.length - imported - updated,
      counts: await computeCounts(db, userId, tsSec),
    });
  }

  if (path === "/api/trainer/suggest" && method === "POST") {
    const body = await asObject(request);
    const bookId = str(body?.book_id, 200);
    if (!bookId) return fail("Укажите книгу.");
    const book = await db
      .prepare("SELECT id, format, r2_key AS r2Key FROM books WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
      .bind(userId, bookId)
      .first<{ id: string; format: string; r2Key: string | null }>();
    if (!book) return fail("Книга не найдена.", 404);

    const rawLimit = num(body?.limit);
    const limit =
      rawLimit !== null && Number.isFinite(rawLimit)
        ? Math.min(Math.max(1, Math.trunc(rawLimit)), t.suggest.max_limit)
        : t.suggest.default_limit;

    const existingRows = await db
      .prepare("SELECT key FROM trainer_cards WHERE user_id = ? AND deleted_at IS NULL")
      .bind(userId)
      .all<{ key: string }>();
    const existingKeys = new Set((existingRows.results ?? []).map((r) => r.key.toLowerCase()));

    const snippets: string[] = [];
    const annRows = await db
      .prepare(
        "SELECT anchor_json AS anchorJson, note FROM annotations WHERE user_id = ? AND book_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 200",
      )
      .bind(userId, bookId)
      .all<{ anchorJson: string; note: string }>();
    for (const row of annRows.results ?? []) {
      try {
        const parsed = JSON.parse(row.anchorJson) as { text?: unknown };
        if (typeof parsed?.text === "string" && parsed.text.trim()) snippets.push(parsed.text.trim());
      } catch {
        // Ignore malformed anchor JSON.
      }
      if (row.note?.trim()) snippets.push(row.note.trim());
    }

    if (book.r2Key && (book.format === "txt" || book.format === "fb2")) {
      const obj = await env.BOOKS.get(book.r2Key, { range: { offset: 0, length: 204_800 } });
      if (obj) {
        let raw = await obj.text();
        if (book.format === "fb2") {
          raw = raw.replace(/<[^>]+>/g, " ");
        }
        for (const chunk of raw.split(/[\n.!?]+/)) {
          const cleanChunk = chunk.replace(/\s+/g, " ").trim();
          if (cleanChunk.length >= 4) snippets.push(cleanChunk.slice(0, 280));
          if (snippets.length >= 2500) break;
        }
      }
    }

    const candidates = new Map<string, { term: string; context: string; count: number }>();
    const WORD_RE = /\p{L}[\p{L}'’-]{2,31}/gu;
    for (const snippet of snippets) {
      for (const m of snippet.matchAll(WORD_RE)) {
        const term = m[0];
        const key = term.toLowerCase();
        if (existingKeys.has(key) || key.length < 3) continue;
        const prev = candidates.get(key);
        if (prev) {
          prev.count += 1;
        } else {
          candidates.set(key, { term, context: snippet.slice(0, 240), count: 1 });
        }
      }
    }

    const suggestions = [...candidates.values()]
      .sort((a, b) => b.count - a.count || a.term.localeCompare(b.term))
      .slice(0, limit)
      .map((s) => ({ term: s.term, context: s.context, kind: "word", count: s.count }));

    return json({ suggestions });
  }

  return null;
}
