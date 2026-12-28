// Local-First FSRS Trainer backend implemented over IndexedDB for offline PWA mode.

import { BOOKBRIDGE_CONFIG } from "../../generated/ssot";
import { exportAnkiTsv, parseAnkiTsv } from "../../lib/export-protocols";
import { reviewCard, type RatingName } from "../../lib/fsrs";
import { randomHex32 } from "../../lib/format-converter";
import { STORES, idbDelete, idbGet, idbGetAll, idbPut } from "./local-db";
import type { BookRecord } from "./types";

export interface LocalTrainerCard {
  id: string;
  term: string;
  key: string;
  translation: string;
  context: string;
  book_id: string | null;
  book_title?: string;
  position: unknown;
  lang: string;
  target: string;
  state: number;
  step: number | null;
  stability: number | null;
  difficulty: number | null;
  due: number; // unix seconds
  last_review: number | null;
  introduced: number | null;
  reps: number;
  lapses: number;
  created: number; // unix seconds
  updated: number;
  deleted: boolean;
}

const RATINGS: readonly RatingName[] = ["again", "hard", "good", "easy"];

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

function toPublicCard(card: LocalTrainerCard, mode?: string) {
  const t = BOOKBRIDGE_CONFIG.trainer;
  const cloze = makeCloze(card.context || "", card.term, t.cloze_blank);
  const effectiveMode = mode
    ? mode === "recognition" || (mode === "typing" && card.translation) || (mode === "cloze" && cloze)
      ? mode
      : "recognition"
    : undefined;
  return {
    id: card.id,
    term: card.term,
    translation: card.translation,
    context: card.context,
    book_id: card.book_id,
    book_title: card.book_title || "",
    position: card.position,
    lang: card.lang,
    target: card.target,
    new: card.last_review === null,
    due: card.due,
    reps: card.reps,
    lapses: card.lapses,
    ...(effectiveMode ? { mode: effectiveMode } : {}),
    ...(cloze ? { cloze } : {}),
  };
}

async function allCards(): Promise<LocalTrainerCard[]> {
  const rows = await idbGetAll<LocalTrainerCard>(STORES.TRAINER_CARDS);
  return rows.filter((c) => !c.deleted);
}

async function computeCounts(nowSec: number) {
  const cards = await allCards();
  let due = 0;
  let newCount = 0;
  let learned = 0;
  for (const c of cards) {
    if (c.last_review === null) newCount++;
    else if (c.due <= nowSec) due++;
    if (c.state === 2 && (c.stability ?? 0) >= 21) learned++;
  }
  return { due, new: newCount, learned };
}

export async function handleLocalTrainerRequest(
  pathname: string,
  url: URL,
  method: string,
  body: Record<string, unknown> | null,
  translateFn: (text: string) => Promise<{ translation: string; model?: string; error?: string }>,
): Promise<unknown> {
  const nowSec = Math.floor(Date.now() / 1000);
  const tCfg = BOOKBRIDGE_CONFIG.trainer;

  if (pathname === "/api/trainer/overview" && method === "GET") {
    return { counts: await computeCounts(nowSec) };
  }

  if (pathname === "/api/trainer/session" && method === "GET") {
    const mode = url.searchParams.get("mode") || tCfg.default_mode;
    const cards = await allCards();
    const dueCards = cards
      .filter((c) => c.last_review !== null && c.due <= nowSec)
      .sort((a, b) => a.due - b.due);
    const newCards = cards
      .filter((c) => c.last_review === null)
      .sort((a, b) => a.created - b.created)
      .slice(0, tCfg.new_per_day);
    const queue = [...dueCards, ...newCards].slice(0, tCfg.session_size);
    const books = await idbGetAll<BookRecord>(STORES.BOOKS);
    const bookTitles = new Map(books.map((b) => [b.id, b.title]));
    return {
      counts: await computeCounts(nowSec),
      requeue_s: tCfg.requeue_s,
      cards: queue.map((c) => toPublicCard({ ...c, book_title: c.book_id ? bookTitles.get(c.book_id) || "" : "" }, mode)),
    };
  }

  if (pathname === "/api/trainer/check" && method === "POST") {
    const id = typeof body?.id === "string" ? body.id : "";
    const answer = typeof body?.answer === "string" ? body.answer : "";
    const mode = typeof body?.mode === "string" ? body.mode : "typing";
    const card = await idbGet<LocalTrainerCard>(STORES.TRAINER_CARDS, id);
    if (!card || card.deleted) throw Object.assign(new Error("Карточка не найдена."), { status: 404 });
    const expected = mode === "cloze" ? card.term : card.translation;
    const nAns = normalizeAnswer(answer);
    const nExp = normalizeAnswer(expected);
    const exact = Boolean(nAns && nAns === nExp);
    const score = exact ? 1 : diceSimilarity(nAns, nExp);
    const correct = exact || score >= tCfg.typing_similarity;
    return { correct, exact, score, expected };
  }

  if (pathname === "/api/trainer/review" && method === "POST") {
    const id = typeof body?.id === "string" ? body.id : "";
    const rating = (typeof body?.rating === "string" ? body.rating : "good") as RatingName;
    if (!RATINGS.includes(rating)) throw Object.assign(new Error("Неверная оценка."), { status: 400 });
    const card = await idbGet<LocalTrainerCard>(STORES.TRAINER_CARDS, id);
    if (!card || card.deleted) throw Object.assign(new Error("Карточка не найдена."), { status: 404 });

    const out = reviewCard(
      {
        state: card.state,
        step: card.step,
        stability: card.stability,
        difficulty: card.difficulty,
        due: card.due,
        last_review: card.last_review,
      },
      rating,
      nowSec,
      tCfg,
    );
    const updated: LocalTrainerCard = {
      ...card,
      state: out.state,
      step: out.step,
      stability: out.stability,
      difficulty: out.difficulty,
      due: out.due,
      last_review: out.last_review,
      introduced: card.introduced ?? nowSec,
      reps: card.reps + 1,
      lapses: card.lapses + (out.lapsed ? 1 : 0),
      updated: nowSec,
    };
    await idbPut(STORES.TRAINER_CARDS, updated);
    return {
      card: toPublicCard(updated),
      counts: await computeCounts(nowSec),
    };
  }

  if (pathname === "/api/trainer/cards" && method === "GET") {
    const q = (url.searchParams.get("q") || "").trim().toLowerCase();
    const offset = Math.max(0, Number(url.searchParams.get("offset") || "0") || 0);
    const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit") || tCfg.list_page_size) || 40));
    const books = await idbGetAll<BookRecord>(STORES.BOOKS);
    const bookTitles = new Map(books.map((b) => [b.id, b.title]));
    let list = (await allCards()).sort((a, b) => b.updated - a.updated);
    if (q) {
      list = list.filter(
        (c) =>
          c.term.toLowerCase().includes(q) ||
          c.translation.toLowerCase().includes(q) ||
          c.context.toLowerCase().includes(q),
      );
    }
    const slice = list.slice(offset, offset + limit).map((c) =>
      toPublicCard({ ...c, book_title: c.book_id ? bookTitles.get(c.book_id) || "" : "" }),
    );
    return { cards: slice, total: list.length };
  }

  if (pathname === "/api/trainer/cards" && method === "POST") {
    const term = typeof body?.term === "string" ? body.term.trim() : "";
    if (!term) throw Object.assign(new Error("Укажите слово."), { status: 400 });
    const card: LocalTrainerCard = {
      id: randomHex32(),
      term,
      key: normalizeTermKey(term),
      translation: typeof body?.translation === "string" ? body.translation.trim() : "",
      context: typeof body?.context === "string" ? body.context.trim() : "",
      book_id: typeof body?.bookId === "string" ? body.bookId : typeof body?.book_id === "string" ? body.book_id : null,
      position: body?.position ?? null,
      lang: typeof body?.lang === "string" ? body.lang : BOOKBRIDGE_CONFIG.translation.source,
      target: typeof body?.target === "string" ? body.target : BOOKBRIDGE_CONFIG.translation.target,
      state: 1,
      step: 0,
      stability: null,
      difficulty: null,
      due: nowSec,
      last_review: null,
      introduced: null,
      reps: 0,
      lapses: 0,
      created: nowSec,
      updated: nowSec,
      deleted: false,
    };
    await idbPut(STORES.TRAINER_CARDS, card);
    return { card: toPublicCard(card), counts: await computeCounts(nowSec) };
  }

  if (pathname === "/api/trainer/cards/update" && method === "POST") {
    const id = typeof body?.id === "string" ? body.id : "";
    const card = await idbGet<LocalTrainerCard>(STORES.TRAINER_CARDS, id);
    if (!card || card.deleted) throw Object.assign(new Error("Карточка не найдена."), { status: 404 });
    const term = typeof body?.term === "string" && body.term.trim() ? body.term.trim() : card.term;
    const updated: LocalTrainerCard = {
      ...card,
      term,
      key: normalizeTermKey(term),
      translation: typeof body?.translation === "string" ? body.translation.trim() : card.translation,
      context: typeof body?.context === "string" ? body.context.trim() : card.context,
      updated: nowSec,
    };
    await idbPut(STORES.TRAINER_CARDS, updated);
    return { card: toPublicCard(updated) };
  }

  if (pathname === "/api/trainer/cards/delete" && method === "POST") {
    const id = typeof body?.id === "string" ? body.id : "";
    await idbDelete(STORES.TRAINER_CARDS, id);
    return { ok: true, counts: await computeCounts(nowSec) };
  }

  if (pathname === "/api/trainer/capture" && method === "POST") {
    const term = typeof body?.term === "string" ? body.term.trim() : "";
    if (!term) throw Object.assign(new Error("Укажите слово."), { status: 400 });
    const context = typeof body?.context === "string" ? body.context.trim() : "";
    const bookId = typeof body?.book_id === "string" ? body.book_id : null;
    const providedTranslation = typeof body?.translation === "string" ? body.translation.trim() : "";
    const key = normalizeTermKey(term);
    const existing = (await allCards()).find((c) => c.key === key);
    let translation = providedTranslation || existing?.translation || "";
    let errorMsg = "";
    if (!translation) {
      const tr = await translateFn(term);
      translation = tr.translation;
      if (tr.error) errorMsg = tr.error;
    }
    const book = bookId ? await idbGet<BookRecord>(STORES.BOOKS, bookId) : null;
    const card: LocalTrainerCard = existing
      ? {
          ...existing,
          context: context || existing.context,
          translation: translation || existing.translation,
          book_id: existing.book_id || bookId,
          book_title: existing.book_title || book?.title || "",
          updated: nowSec,
        }
      : {
          id: randomHex32(),
          term,
          key,
          translation,
          context,
          book_id: bookId,
          book_title: book?.title || "",
          position: body?.position ?? null,
          lang: BOOKBRIDGE_CONFIG.translation.source,
          target: BOOKBRIDGE_CONFIG.translation.target,
          state: 1,
          step: 0,
          stability: null,
          difficulty: null,
          due: nowSec,
          last_review: null,
          introduced: null,
          reps: 0,
          lapses: 0,
          created: nowSec,
          updated: nowSec,
          deleted: false,
        };
    await idbPut(STORES.TRAINER_CARDS, card);
    return {
      card: toPublicCard(card),
      translated: Boolean(translation),
      ...(errorMsg ? { error: errorMsg } : {}),
    };
  }

  if (pathname === "/api/trainer/translate" && method === "POST") {
    const text = typeof body?.text === "string" ? body.text.trim() : "";
    const res = await translateFn(text);
    if (!res.translation && res.error) {
      throw Object.assign(new Error(res.error), { status: 400 });
    }
    return { translation: res.translation };
  }

  if (pathname === "/api/trainer/suggest" && method === "POST") {
    return { suggestions: [] };
  }

  if (pathname === "/api/trainer/add" && method === "POST") {
    const items = Array.isArray(body?.items) ? body.items : [];
    const bookId = typeof body?.book_id === "string" ? body.book_id : null;
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const row = item as { term?: unknown; context?: unknown };
      const term = typeof row.term === "string" ? row.term.trim() : "";
      if (!term) continue;
      await idbPut(STORES.TRAINER_CARDS, {
        id: randomHex32(),
        term,
        key: normalizeTermKey(term),
        translation: "",
        context: typeof row.context === "string" ? row.context.trim() : "",
        book_id: bookId,
        position: null,
        lang: BOOKBRIDGE_CONFIG.translation.source,
        target: BOOKBRIDGE_CONFIG.translation.target,
        state: 1,
        step: 0,
        stability: null,
        difficulty: null,
        due: nowSec,
        last_review: null,
        introduced: null,
        reps: 0,
        lapses: 0,
        created: nowSec,
        updated: nowSec,
        deleted: false,
      } satisfies LocalTrainerCard);
    }
    return { counts: await computeCounts(nowSec), added: items.length };
  }

  if (pathname === "/api/trainer/export" && method === "GET") {
    const format = url.searchParams.get("format") || "csv";
    const [cards, books] = await Promise.all([allCards(), idbGetAll<BookRecord>(STORES.BOOKS)]);
    const bookTitles = new Map(books.map((b) => [b.id, b.title]));
    const esc = (v: string) => {
      const s = String(v || "");
      const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
      return `"${safe.replaceAll('"', '""')}"`;
    };
    if (format === "anki") {
      const data = exportAnkiTsv(
        cards.map((c) => ({
          term: c.term,
          translation: c.translation,
          ipa: "",
          context: c.context,
          book: (c.book_id ? bookTitles.get(c.book_id) : "") || c.book_title || "",
          lang: c.lang,
          target: c.target,
        })),
        tCfg.export.anki_tag,
      );
      return new Response(data, {
        headers: {
          "content-type": "text/tab-separated-values; charset=utf-8",
          "content-disposition": `attachment; filename="${tCfg.export.anki_filename}"`,
        },
      });
    }
    const header = "term,translation,context,lang,target";
    const rows = cards.map((c) => [c.term, c.translation, c.context, c.lang, c.target].map(esc).join(","));
    return new Response("\uFEFF" + [header, ...rows].join("\n"), {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": 'attachment; filename="bookbridge-cards.csv"',
      },
    });
  }

  if (pathname === "/api/trainer/import" && method === "POST") {
    const tsv = typeof body?.tsv === "string" ? body.tsv : "";
    if (!tsv.trim()) throw Object.assign(new Error("Передайте непустой файл Anki TSV."), { status: 400 });
    const parsed = parseAnkiTsv(tsv);
    if (!parsed.length) throw Object.assign(new Error("В файле Anki TSV не найдено карточек."), { status: 400 });
    const existingList = await allCards();
    const byKey = new Map(existingList.map((c) => [c.key, c]));
    let imported = 0;
    let updated = 0;
    for (const row of parsed) {
      const key = normalizeTermKey(row.term);
      if (!key) continue;
      const existing = byKey.get(key);
      if (existing) {
        const nextCard: LocalTrainerCard = {
          ...existing,
          translation: row.translation || existing.translation,
          context: row.context || existing.context,
          updated: nowSec,
        };
        await idbPut(STORES.TRAINER_CARDS, nextCard);
        byKey.set(key, nextCard);
        updated++;
      } else {
        const nextCard: LocalTrainerCard = {
          id: randomHex32(),
          term: row.term,
          key,
          translation: row.translation,
          context: row.context || (row.ipa ? `[${row.ipa}]` : ""),
          book_id: null,
          book_title: row.book || "",
          position: null,
          lang: BOOKBRIDGE_CONFIG.translation.source,
          target: BOOKBRIDGE_CONFIG.translation.target,
          state: 1,
          step: 0,
          stability: null,
          difficulty: null,
          due: nowSec,
          last_review: null,
          introduced: null,
          reps: 0,
          lapses: 0,
          created: nowSec,
          updated: nowSec,
          deleted: false,
        };
        await idbPut(STORES.TRAINER_CARDS, nextCard);
        byKey.set(key, nextCard);
        imported++;
      }
    }
    return {
      imported,
      updated,
      skipped: parsed.length - imported - updated,
      counts: await computeCounts(nowSec),
    };
  }

  throw Object.assign(new Error(`Неизвестный локальный маршрут тренажёра: ${pathname}`), { status: 404 });
}
