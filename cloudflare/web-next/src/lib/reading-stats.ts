// Keep daily summaries under the existing user-scoped key. Never invent a per-title
// split for legacy days on which more than one book was opened.
import { signal } from "@preact/signals";
import type { BookEditionGroup, BookRecord } from "../adapters/storage/types";
import { BOOKBRIDGE_CONFIG } from "../generated/ssot";

const { library, reader } = BOOKBRIDGE_CONFIG.ui;
const rules = library.reading_stats;
const STORAGE_KEY_PREFIX = "bookbridge.readingStats.v1:";
export const readingStatsRevisionSignal = signal(0);
export type StatsPeriod = "today" | "week" | "month" | "all";

export interface DailyReadingBucket {
  units: number;
  seconds: number;
  bookIds: string[];
  finishedIds: string[];
  byBook?: Record<string, number>;
}

interface StoredStats {
  days: Record<string, DailyReadingBucket>;
  finishedBooks: Record<string, string>;
  countedUntil?: number;
  unverifiedFinish?: Record<string, true>;
}

export function localDayIso(date = new Date()): string {
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return [date.getFullYear(), m, d].join("-");
}

function loadStats(userId: string): StoredStats {
  const raw = localStorage.getItem(STORAGE_KEY_PREFIX + userId);
  const stats = raw ? JSON.parse(raw) : { days: {}, finishedBooks: {} };
  if (!stats?.days || !stats?.finishedBooks) throw Error("Не удалось прочитать статистику.");
  return stats;
}

function snapshot(userId?: string | null): StoredStats {
  try {
    if (userId) return loadStats(userId);
  } catch (e) {
    console.warn("Статистика недоступна", (e as Error).name);
  }
  return { days: {}, finishedBooks: {} };
}

function titleTimes(bucket: DailyReadingBucket): Record<string, number> {
  if (bucket.byBook) return bucket.byBook;
  return bucket.bookIds.length === 1 ? { [bucket.bookIds[0]]: bucket.seconds } : {};
}

export function readingTimeForBooks(ids: string[], userId?: string | null) {
  let seconds = 0;
  const books = new Set(ids);
  for (const bucket of Object.values(snapshot(userId).days)) {
    const times = titleTimes(bucket);
    for (const id of books) if (Object.hasOwn(times, id)) seconds += times[id];
  }
  return seconds;
}

export function formatReadingTime(seconds: number): string {
  if (!seconds) return "0 мин";
  if (seconds < 60) return "< 1 мин";
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return [hours && hours + " ч", minutes % 60 && minutes % 60 + " мин"].filter(Boolean).join(" ");
}

type ReadingBook = Pick<BookRecord, "id" | "pages" | "characters" | "sizeBytes" | "format">;
interface Session {
  id: string;
  userId: string;
  progress: number;
  page: number;
  since: number;
  seen: Set<number>;
  lastPageCredit?: number;
}

let session: Session | null = null;

function credit(s: Session, until: number, units = 0, finish = false) {
  const from = s.since;
  s.since = until;
  if (until - from < rules.min_dwell_ms) return;
  try {
    const stats = loadStats(s.userId);
    // A second visible tab may already have reported part of this interval.
    const countedUntil = stats.countedUntil ?? 0;
    let cursor = countedUntil <= until ? Math.max(from, countedUntil) : from;
    const end = Math.min(until, from + rules.max_idle_ms);
    if (cursor >= end) return;
    while (cursor < end) {
      const at = new Date(cursor);
      const dayIso = localDayIso(at);
      const stop = Math.min(end, at.setHours(24, 0, 0, 0));
      const bucket = stats.days[dayIso] ??= { units: 0, seconds: 0, bookIds: [], finishedIds: [] };
      bucket.byBook ??= titleTimes(bucket);
      const seconds = (stop - cursor) / 1000;
      bucket.byBook[s.id] = (Object.hasOwn(bucket.byBook, s.id) ? bucket.byBook[s.id] : 0) + seconds;
      bucket.seconds += seconds;
      if (!bucket.bookIds.includes(s.id)) bucket.bookIds.push(s.id);
      const pagesDelta = stop === end ? units : 0;
      bucket.units += pagesDelta;
      const finished = stop === end && finish && !Object.hasOwn(stats.finishedBooks, s.id);
      if (finished) {
        stats.finishedBooks[s.id] = dayIso;
        bucket.finishedIds.push(s.id);
      }
      if (s.userId !== "local" && navigator.onLine && s.userId === currentSessionOwner()) {
        void fetch("/api/reading-stats", {
          method: "POST", credentials: "same-origin", keepalive: true,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ dayIso, bookId: s.id, pagesDelta, secondsDelta: Math.floor(seconds), finished }),
        }).catch(() => {});
      }
      cursor = stop;
    }
    stats.countedUntil = end;
    persist(stats, s.userId);
  } catch (e) {
    console.warn("Статистика не сохранена", (e as Error).name);
  }
}

function persist(stats: StoredStats, userId: string) {
  localStorage.setItem(STORAGE_KEY_PREFIX + userId, JSON.stringify(stats));
  readingStatsRevisionSignal.value++;
}

function currentSessionOwner() {
  if (localStorage.getItem("bookbridge.lastMode") !== "cloud") return;
  return JSON.parse(localStorage.getItem("bookbridge.lastUser") || "null")?.id;
}

// Legacy progress is the only available completion indicator for untracked
// titles. Exclude explicit jumps observed by this tracker, even on reopen.
function updateFinish(s: Session, now: number, confirmed: boolean) {
  try {
    const stats = loadStats(s.userId);
    if (Object.hasOwn(stats.finishedBooks, s.id)) return;
    if (confirmed) {
      const day = localDayIso(new Date(now));
      stats.finishedBooks[s.id] = day;
      stats.days[day]?.finishedIds.push(s.id);
    } else {
      stats.unverifiedFinish ??= {};
      stats.unverifiedFinish[s.id] = true;
    }
    persist(stats, s.userId);
  } catch (e) {
    console.warn("Статистика не сохранена", (e as Error).name);
  }
}

function pause() {
  if (!session || !session.since) return;
  credit(session, Date.now());
  session.since = 0;
}

function resume() {
  if (session && !document.hidden && !session.since) session.since = Date.now();
}

function updateVisibility() {
  if (document.hidden) pause();
  else resume();
}

export function beginReadingSession(book: Pick<BookRecord, "id" | "progress" | "position">, userId?: string | null) {
  endReadingSession();
  if (!userId) return;
  session = { id: book.id, userId, progress: book.progress, page: book.position, since: 0, seen: new Set() };
  document.addEventListener("visibilitychange", updateVisibility);
  window.addEventListener("pagehide", pause);
  window.addEventListener("pageshow", resume);
  resume();
}

export function endReadingSession() {
  if (!session) return;
  pause();
  session = null;
  document.removeEventListener("visibilitychange", updateVisibility);
  window.removeEventListener("pagehide", pause);
  window.removeEventListener("pageshow", resume);
}

export function recordReadingTick(
  book: ReadingBook,
  opts: { progress?: number; page?: number; totalPages?: number; userId?: string | null; syncCloud?: boolean },
) {
  const s = session;
  if (!s || s.id !== book.id || opts.userId !== s.userId || !s.since || document.hidden) return;
  const now = Date.now();
  const previous = s.progress;
  const progress = opts.progress;
  const page = opts.page;
  const total = opts.totalPages || book.pages || Math.ceil((book.characters || 0) / reader.navigation.location_chars);
  let unit = 0;
  let diff = 0;
  if (typeof page === "number" && Number.isInteger(page) && page >= 0) {
    unit = page;
    diff = Math.abs(page - s.page);
    s.page = page;
  } else if (typeof progress === "number" && Number.isFinite(progress)) {
    unit = Math.floor(progress * total);
    diff = Math.abs(unit - Math.floor(previous * total));
    s.progress = progress;
  } else return;

  const crossed = previous < library.finished_at && s.progress >= library.finished_at;
  const jump = diff > rules.max_unit_jump || Math.abs(s.progress - previous) > rules.max_finish_jump;
  const tooSoon = now - s.since < rules.min_dwell_ms;
  if (crossed && (jump || tooSoon)) updateFinish(s, now, !jump && s.lastPageCredit === s.since);
  if (jump) {
    s.lastPageCredit = undefined;
    s.since = now;
    return;
  }
  if (tooSoon) return;
  const units = diff && !s.seen.has(unit) ? 1 : 0;
  if (units) s.seen.add(unit);
  s.lastPageCredit = units && page !== undefined ? now : undefined;
  credit(s, now, units, crossed);
}

export function computeReadingStats(
  period: StatsPeriod,
  groups: BookEditionGroup[],
  now = new Date(),
  userId?: string | null,
) {
  const stats = snapshot(userId);
  const today = localDayIso(now);
  const days = period === "today" ? 1 : period === "week" ? 7 : 30;
  const iso = (offset: number) => localDayIso(new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset));
  const start = period === "all" ? "" : iso(days - 1);
  const includes = (day: string) => day >= start && day <= today;
  const works = new Map<string, string>();
  for (const group of groups) for (const edition of group.editions) works.set(edition.id, group.key);
  const finished = new Set<string>();
  let pagesRead = 0;
  let secondsRead = 0;
  for (const [day, bucket] of Object.entries(stats.days)) {
    if (!includes(day)) continue;
    pagesRead += bucket.units;
    secondsRead += bucket.seconds;
  }
  for (const [id, day] of Object.entries(stats.finishedBooks)) {
    if (includes(day)) finished.add(works.get(id) ?? id);
  }
  // Older files only have a progress marker, without a reliable date of completion.
  if (period === "all") {
    for (const { key, editions } of groups) {
      if (editions.some(b => b.progress >= library.finished_at && b.opened > 0 && !stats.unverifiedFinish?.[b.id] && !Object.hasOwn(stats.finishedBooks, b.id))) finished.add(key);
    }
  }
  const active = (day: string) => {
    const bucket = stats.days[day];
    return bucket && (bucket.units > 0 || bucket.seconds >= rules.streak_seconds);
  };
  let streakDays = 0;
  const offset = active(today) ? 0 : 1;
  while (active(iso(offset + streakDays))) streakDays++;
  return { pagesRead, booksFinished: finished.size, secondsRead, streakDays };
}
