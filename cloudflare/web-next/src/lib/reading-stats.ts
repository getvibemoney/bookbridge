// Honest, anti-inflation daily/weekly/monthly reading progress & gamification tracker.
// Rules (per independent audit):
// - Counts unique reading units (normalized EPUB ~1500B locations / PDF pages), NOT font-dependent screen counts.
// - Minimum dwell >= 4s per unit, ignores hidden tabs, caps idle gap at 90s, rejects single-jump scrubbing (0 pages & 0 finished).
// - Strictly scoped per userId so Account B never sees Account A's stats.
// - Uses SSOT finished_at threshold from config.json (0.98) matching the Library "Прочитанные" filter.

import { signal } from "@preact/signals";
import type { BookRecord } from "../adapters/storage/types";
import { BOOKBRIDGE_CONFIG } from "../generated/ssot";

const STORAGE_KEY_PREFIX = "bookbridge.readingStats.v1:";
const MIN_DWELL_MS = 4000;
const MAX_IDLE_MS = 90_000;
const MAX_FINISH_JUMP = 0.15;

function getFinishedThreshold(): number {
  return BOOKBRIDGE_CONFIG.ui.library.finished_at ?? 0.98;
}

function resolveUserScope(userId?: string | null): string {
  if (typeof userId === "string" && userId.trim()) return userId.trim();
  if (typeof localStorage !== "undefined") {
    try {
      const mode = localStorage.getItem("bookbridge.lastMode");
      if (mode === "cloud") {
        const raw = localStorage.getItem("bookbridge.lastUser");
        if (raw) {
          const parsed = JSON.parse(raw) as { id?: unknown };
          if (typeof parsed?.id === "string" && parsed.id.trim()) return parsed.id.trim();
        }
      }
    } catch {
      // Fall back to local scope.
    }
  }
  return "local";
}

function storageKeyFor(userId?: string | null): string {
  return `${STORAGE_KEY_PREFIX}${resolveUserScope(userId)}`;
}

export interface DailyReadingBucket {
  units: number;
  seconds: number;
  bookIds: string[];
  finishedIds: string[];
}

interface StoredStats {
  days: Record<string, DailyReadingBucket>;
  finishedBooks: Record<string, string>; // bookId -> dayIso
}

export type StatsPeriod = "today" | "week" | "month";

export interface ReadingStatsSummary {
  pagesRead: number;
  booksFinished: number;
  minutesRead: number;
  streakDays: number;
}

export const readingStatsRevisionSignal = signal<number>(0);

export function localDayIso(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function loadStats(userId?: string | null): StoredStats {
  if (typeof localStorage === "undefined") return { days: {}, finishedBooks: {} };
  try {
    const raw = localStorage.getItem(storageKeyFor(userId));
    if (!raw) return { days: {}, finishedBooks: {} };
    const parsed = JSON.parse(raw) as Partial<StoredStats>;
    return {
      days: parsed.days && typeof parsed.days === "object" ? parsed.days : {},
      finishedBooks: parsed.finishedBooks && typeof parsed.finishedBooks === "object" ? parsed.finishedBooks : {},
    };
  } catch {
    return { days: {}, finishedBooks: {} };
  }
}

function saveStats(stats: StoredStats, userId?: string | null) {
  if (typeof localStorage === "undefined") return;
  try {
    const dayKeys = Object.keys(stats.days).sort();
    if (dayKeys.length > 180) {
      for (const old of dayKeys.slice(0, dayKeys.length - 180)) {
        delete stats.days[old];
      }
    }
    localStorage.setItem(storageKeyFor(userId), JSON.stringify(stats));
    readingStatsRevisionSignal.value += 1;
  } catch {
    // Ignore storage quota restrictions.
  }
}

function ensureBucket(stats: StoredStats, dayIso: string): DailyReadingBucket {
  if (!stats.days[dayIso]) {
    stats.days[dayIso] = { units: 0, seconds: 0, bookIds: [], finishedIds: [] };
  }
  return stats.days[dayIso];
}

interface SessionTrack {
  bookId: string;
  userId?: string | null;
  lastProgress: number;
  lastPage: number;
  lastTickAt: number;
  seenUnits: Set<number>;
}

let activeSession: SessionTrack | null = null;

export function beginReadingSession(book: Pick<BookRecord, "id" | "progress" | "position">, userId?: string | null) {
  activeSession = {
    bookId: book.id,
    userId: userId ?? null,
    lastProgress: book.progress || 0,
    lastPage: book.position || 0,
    lastTickAt: Date.now(),
    seenUnits: new Set(),
  };
}

export function endReadingSession() {
  activeSession = null;
}

export function recordReadingTick(
  book: Pick<BookRecord, "id" | "pages" | "characters" | "sizeBytes" | "format">,
  opts: { progress?: number; page?: number; totalPages?: number; userId?: string | null; syncCloud?: boolean },
) {
  if (typeof document !== "undefined" && document.hidden) return;
  const now = Date.now();
  const userId = opts.userId !== undefined ? opts.userId : activeSession?.userId;
  if (!activeSession || activeSession.bookId !== book.id) {
    activeSession = {
      bookId: book.id,
      userId: userId ?? null,
      lastProgress: opts.progress ?? 0,
      lastPage: opts.page ?? 0,
      lastTickAt: now,
      seenUnits: new Set(),
    };
    return;
  }

  const elapsedMs = now - activeSession.lastTickAt;
  if (elapsedMs < MIN_DWELL_MS) return;

  const creditedSec = Math.min(Math.round(elapsedMs / 1000), Math.round(MAX_IDLE_MS / 1000));
  activeSession.lastTickAt = now;

  // Estimate stable total normalized units (~1500 chars / page for reflowable, real pages for PDF/DjVu).
  const estTotalUnits =
    opts.totalPages && opts.totalPages > 1
      ? opts.totalPages
      : book.pages && book.pages > 1
        ? book.pages
        : book.characters && book.characters > 1500
          ? Math.max(10, Math.round(book.characters / 1500))
          : Math.max(20, Math.round((book.sizeBytes || 120_000) / 3000));

  let unitsDelta = 0;
  let wasScrubJump = false;
  const prevProgress = activeSession.lastProgress;
  if (typeof opts.page === "number" && Number.isInteger(opts.page) && opts.page >= 0) {
    const diff = Math.abs(opts.page - activeSession.lastPage);
    if (diff > 3) {
      wasScrubJump = true;
    } else if (diff >= 1 && !activeSession.seenUnits.has(opts.page)) {
      activeSession.seenUnits.add(opts.page);
      unitsDelta = 1;
    }
    activeSession.lastPage = opts.page;
  } else if (typeof opts.progress === "number" && Number.isFinite(opts.progress)) {
    const curUnit = Math.floor(opts.progress * estTotalUnits);
    const prevUnit = Math.floor(prevProgress * estTotalUnits);
    const diff = Math.abs(curUnit - prevUnit);
    if (diff > 3 || Math.abs(opts.progress - prevProgress) > MAX_FINISH_JUMP) {
      wasScrubJump = true;
    } else if (diff >= 1 && !activeSession.seenUnits.has(curUnit)) {
      activeSession.seenUnits.add(curUnit);
      unitsDelta = Math.min(diff, 2);
    }
    activeSession.lastProgress = opts.progress;
  }

  const finishedThreshold = getFinishedThreshold();
  const reachedFinish =
    typeof opts.progress === "number" &&
    opts.progress >= finishedThreshold &&
    !wasScrubJump &&
    (unitsDelta > 0 || (prevProgress > 0 && opts.progress - prevProgress <= MAX_FINISH_JUMP));

  // Reject pure scrubber jumps with zero natural reading units.
  if (wasScrubJump && unitsDelta === 0) return;
  if (unitsDelta === 0 && creditedSec < 5 && !reachedFinish) return;

  const stats = loadStats(userId);
  const day = localDayIso(new Date(now));
  const bucket = ensureBucket(stats, day);
  bucket.units += unitsDelta;
  bucket.seconds += creditedSec;
  if (!bucket.bookIds.includes(book.id)) bucket.bookIds.push(book.id);

  let newlyFinished = false;
  if (reachedFinish && !stats.finishedBooks[book.id]) {
    stats.finishedBooks[book.id] = day;
    if (!bucket.finishedIds.includes(book.id)) bucket.finishedIds.push(book.id);
    newlyFinished = true;
  }
  saveStats(stats, userId);

  if (opts.syncCloud && typeof fetch === "function" && (unitsDelta > 0 || newlyFinished)) {
    void fetch("/api/reading-stats", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        dayIso: day,
        bookId: book.id,
        pagesDelta: unitsDelta,
        secondsDelta: creditedSec,
        finished: newlyFinished,
      }),
    }).catch(() => {});
  }
}

export function computeReadingStats(
  period: StatsPeriod,
  books: BookRecord[],
  now = new Date(),
  userId?: string | null,
): ReadingStatsSummary {
  const stats = loadStats(userId);
  const finishedThreshold = getFinishedThreshold();
  const windowDays = period === "today" ? 1 : period === "week" ? 7 : 30;
  const allowedDays = new Set<string>();
  for (let i = 0; i < windowDays; i++) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    allowedDays.add(localDayIso(d));
  }

  let pagesRead = 0;
  let secondsRead = 0;
  const finishedSet = new Set<string>();

  for (const dayIso of allowedDays) {
    const b = stats.days[dayIso];
    if (!b) continue;
    pagesRead += b.units || 0;
    secondsRead += b.seconds || 0;
    for (const fid of b.finishedIds || []) finishedSet.add(fid);
  }

  const cutoffSec = Math.floor(now.getTime() / 1000) - windowDays * 86400;
  for (const b of books) {
    if (b.trashed) continue;
    if ((b.progress || 0) >= finishedThreshold) {
      const recordedDay = stats.finishedBooks[b.id];
      if (recordedDay) {
        if (allowedDays.has(recordedDay)) finishedSet.add(b.id);
      } else if ((b.opened || 0) >= cutoffSec) {
        finishedSet.add(b.id);
      }
    }
  }

  let streakDays = 0;
  const todayIso = localDayIso(now);
  const startOffset = (stats.days[todayIso]?.units || 0) > 0 || (stats.days[todayIso]?.seconds || 0) >= 30 ? 0 : 1;
  for (let i = startOffset; i < 365; i++) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    const b = stats.days[localDayIso(d)];
    if (b && ((b.units || 0) > 0 || (b.seconds || 0) >= 30)) {
      streakDays++;
    } else {
      break;
    }
  }

  return {
    pagesRead,
    booksFinished: finishedSet.size,
    minutesRead: Math.round(secondsRead / 60),
    streakDays,
  };
}
