import { cachedBookIds } from "../lib/book-copies";
import { computed, effect, signal } from "@preact/signals";
import type { ProviderStreamStatus } from "../adapters/catalog/federated-search";
import { downloadCatalogBook } from "../adapters/catalog/proxy-fetch";
import { getCatalogAdapter } from "../adapters/catalog/registry";
import type { CatalogBookEntry, CatalogResolvedBook, CatalogSearchField } from "../adapters/catalog/types";
import { CloudR2SyncAdapter } from "../adapters/storage/cloud-r2-adapter";
import { LocalOpfsAdapter } from "../adapters/storage/local-opfs-adapter";
import type {
  AiConfigState,
  AppearanceState,
  BookEditionGroup,
  BookRecord,
  ShelfRecord,
  StorageAdapter,
  StorageUsage,
} from "../adapters/storage/types";
import { APPEARANCE_TOKENS, BOOKBRIDGE_CONFIG } from "../generated/ssot";
import { invalidateLocalCoverCache } from "../components/BookCover";
import { buildAutoTopicShelves, classifyBookTopic } from "../lib/auto-topics";
import { createCloudSync, type CloudSyncHandle } from "../lib/cloud-sync";
import { backfillBookCoverOnOpen, scheduleMissingCoversBackfill, setCoverBackfillPauseCheck } from "../lib/cover-backfill";
import {
  FORMAT_FILTERS,
  INPUT_FORMATS,
  isNativeReadableFormat,
  matchesFormatFilter,
  selectEngineId,
} from "../lib/formats";

export type AppTab = "library" | "trainer" | "settings";
export type LibrarySubTab = "books" | "catalog";
export type ViewMode = "tiles" | "list" | "compact";
export type SortBy = "recent" | "added" | "title" | "author" | "progress";
export type FilterChip = "all" | "reading" | "unread" | "finished" | "translations";
export type ActiveSheet =
  | null
  | { type: "add" }
  | { type: "menu" }
  | { type: "filters" }
  | { type: "book"; book: BookRecord; editions?: BookRecord[] };
export interface ToastAction {
  label: string;
  run: () => void | Promise<void>;
}

export { FORMAT_FILTERS };

export const ACCEPTED_FILE_EXTENSIONS = INPUT_FORMATS.map((f) => `.${f}`).join(",");

export interface UserInfo {
  id: string;
  name: string;
  email: string;
  role?: string;
}

export const localAdapter = new LocalOpfsAdapter();
let cloudAdapter: CloudR2SyncAdapter | null = null;
let syncHandle: CloudSyncHandle | null = null;
let toastTimer = 0;

export const adapterSignal = signal<StorageAdapter>(localAdapter);
export const userSignal = signal<UserInfo | null>(null);
export const modeSignal = signal<"local" | "cloud">("local");
function localStatus() {
  return { state: "local" as const, label: navigator.onLine === false ? BOOKBRIDGE_CONFIG.ui.reader.labels.offline_notice : "На устройстве" };
}
export const syncStatusSignal = signal<{ state: "local" | "online" | "offline" | "reconnecting"; label: string }>(localStatus());
function refreshLocalStatus() {
  if (modeSignal.value === "local") syncStatusSignal.value = localStatus();
}
window.addEventListener("online", refreshLocalStatus);
window.addEventListener("offline", refreshLocalStatus);
const LIBRARY_SEARCH_SESSION_KEY = "bookbridge.library.search";
const CATALOG_SESSION_KEY = "bookbridge.catalog.session";

function readSessionValue(key: string): string {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage.getItem(key) || "" : "";
  } catch {
    return "";
  }
}

function readCatalogSession(): {
  queryInput?: string;
  activeQuery?: string;
  sourceId?: string;
  langFilter?: string;
  formatFilter?: string;
  searchField?: CatalogSearchField;
  selectedFeedId?: string;
  entries?: CatalogBookEntry[];
  statuses?: ProviderStreamStatus[];
  page?: number;
  hasMore?: boolean;
  cacheKey?: string;
} {
  try {
    const raw = readSessionValue(CATALOG_SESSION_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as ReturnType<typeof readCatalogSession>) : {};
  } catch {
    return {};
  }
}

const initialCatalogSession = readCatalogSession();

export const activeTabSignal = signal<AppTab>("library");
export const librarySubTabSignal = signal<LibrarySubTab>("books");
export const readingBookSignal = signal<BookRecord | null>(null);
export const readingTargetSignal = signal<{ type: string; value: string | number } | null>(null);
export const booksSignal = signal<BookRecord[]>([]);
export const loadingBooksSignal = signal<boolean>(true);
export const uploadingSignal = signal<string>("");
export const importingCatalogIdSignal = signal<string>("");
export const searchQuerySignal = signal<string>(readSessionValue(LIBRARY_SEARCH_SESSION_KEY));
export const catalogQueryInputSignal = signal<string>(initialCatalogSession.queryInput || "");
export const catalogActiveQuerySignal = signal<string>(initialCatalogSession.activeQuery || "");
export const catalogSourceIdSignal = signal<string>(initialCatalogSession.sourceId || "all");
export const catalogLangFilterSignal = signal<string>(initialCatalogSession.langFilter || "all");
export const catalogFormatFilterSignal = signal<string>(initialCatalogSession.formatFilter || "all");
export const catalogSearchFieldSignal = signal<CatalogSearchField>(initialCatalogSession.searchField || "all");
export const catalogSelectedFeedIdSignal = signal<string>(initialCatalogSession.selectedFeedId || "");
export const catalogResultsCacheSignal = signal<{
  key: string;
  entries: CatalogBookEntry[];
  statuses: ProviderStreamStatus[];
  page: number;
  hasMore: boolean;
} | null>(
  initialCatalogSession.cacheKey && Array.isArray(initialCatalogSession.entries)
    ? {
        key: initialCatalogSession.cacheKey,
        entries: initialCatalogSession.entries,
        statuses: Array.isArray(initialCatalogSession.statuses) ? initialCatalogSession.statuses : [],
        page: initialCatalogSession.page || 1,
        hasMore: Boolean(initialCatalogSession.hasMore),
      }
    : null,
);

effect(() => {
  const q = searchQuerySignal.value;
  try {
    if (typeof sessionStorage !== "undefined") {
      if (q) sessionStorage.setItem(LIBRARY_SEARCH_SESSION_KEY, q);
      else sessionStorage.removeItem(LIBRARY_SEARCH_SESSION_KEY);
    }
  } catch {
    // Ignore storage quota errors.
  }
});

effect(() => {
  const cache = catalogResultsCacheSignal.value;
  const tooLarge = (cache?.entries?.length || 0) > 120;
  const payload = {
    queryInput: catalogQueryInputSignal.value,
    activeQuery: catalogActiveQuerySignal.value,
    sourceId: catalogSourceIdSignal.value,
    langFilter: catalogLangFilterSignal.value,
    formatFilter: catalogFormatFilterSignal.value,
    searchField: catalogSearchFieldSignal.value,
    selectedFeedId: catalogSelectedFeedIdSignal.value,
    cacheKey: tooLarge ? "" : cache?.key || "",
    entries: tooLarge ? [] : cache?.entries || [],
    statuses: tooLarge ? [] : cache?.statuses || [],
    page: tooLarge ? 1 : cache?.page || 1,
    hasMore: tooLarge ? false : cache?.hasMore || false,
  };
  try {
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.setItem(CATALOG_SESSION_KEY, JSON.stringify(payload));
    }
  } catch {
    // Ignore storage quota errors (retry without cached entries if oversized).
    try {
      sessionStorage.setItem(
        CATALOG_SESSION_KEY,
        JSON.stringify({ ...payload, cacheKey: "", entries: [], statuses: [] }),
      );
    } catch {
      // Ignore.
    }
  }
});
export const filterChipSignal = signal<FilterChip>("all");
export const formatFilterSignal = signal<string>("all");
export const shelvesSignal = signal<ShelfRecord[]>([]);
export const activeShelfIdSignal = signal<string>("");
export const activeTopicIdSignal = signal<string>("");
export const autoTopicsSignal = computed(() => buildAutoTopicShelves(booksSignal.value));
export const showTrashSignal = signal<boolean>(false);
const savedView = typeof localStorage !== "undefined" ? localStorage.getItem("bookbridge.view") : "";
export const viewModeSignal = signal<ViewMode>(
  savedView === "tiles" || savedView === "compact" ? savedView : "list",
);
export const sortBySignal = signal<SortBy>(
  (["recent", "added", "title", "author", "progress"].includes(localStorage.getItem("bookbridge.sort") || "")
    ? (localStorage.getItem("bookbridge.sort") as SortBy)
    : "recent"),
);
export const storageUsageSignal = signal<StorageUsage>({
  kind: "opfs",
  usedBytes: 0,
  quotaBytes: 512 * 1024 * 1024,
  label: "Локально (OPFS)",
});
export const migratableLocalBooksSignal = signal<number>(0);
export const migrationDismissedSignal = signal<boolean>(false);
export const migratingSignal = signal<string>("");
export const appearanceSignal = signal<AppearanceState | null>(null);
export const aiConfigSignal = signal<AiConfigState | null>(null);
export const toastSignal = signal<string>("");
export const toastActionSignal = signal<ToastAction | null>(null);
export const quickDarkSignal = signal<boolean>(false);
export const activeSheetSignal = signal<ActiveSheet>(null);
export const annotationsModalSignal = signal<{ openBook?: (book: BookRecord) => void } | null>(null);
export const trainerRevisionSignal = signal<number>(0);

export const filteredBooksSignal = computed(() => {
  const query = searchQuerySignal.value.trim().toLowerCase();
  const chip = filterChipSignal.value;
  const fmtFilter = formatFilterSignal.value;
  const sort = sortBySignal.value;
  const trash = showTrashSignal.value;
  const finishedAt = BOOKBRIDGE_CONFIG.ui.library.finished_at ?? 0.98;

  let list = booksSignal.value.filter((b) => Boolean(b.trashed) === trash);

  if (query) {
    list = list.filter((b) => `${b.title} ${b.author} ${b.name}`.toLowerCase().includes(query));
  }

  if (!trash) {
    if (chip === "reading") list = list.filter((b) => b.progress > 0 && b.progress < finishedAt);
    else if (chip === "unread") list = list.filter((b) => b.progress <= 0);
    else if (chip === "finished") list = list.filter((b) => b.progress >= finishedAt);
    else if (chip === "translations") list = list.filter((b) => b.origin === "output" || (b.outputs?.length || 0) > 0);
  }

  if (fmtFilter !== "all") {
    list = list.filter((b) => matchesFormatFilter(b.format, fmtFilter));
  }

  const shelfId = activeShelfIdSignal.value;
  if (shelfId && !trash) {
    const shelf = shelvesSignal.value.find((s) => s.id === shelfId);
    if (shelf) {
      const idSet = new Set(shelf.bookIds);
      list = list.filter((b) => idSet.has(b.id));
    }
  }

  const topicId = activeTopicIdSignal.value;
  if (topicId && !trash) {
    list = list.filter((b) => classifyBookTopic(b) === topicId);
  }

  return [...list].sort((a, b) => {
    if (sort === "added") return b.added - a.added;
    if (sort === "title") return (a.title || a.name).localeCompare(b.title || b.name, "ru");
    if (sort === "author") return (a.author || "яяя").localeCompare(b.author || "яяя", "ru");
    if (sort === "progress") return b.progress - a.progress;
    return (b.opened || b.added) - (a.opened || a.added);
  });
});

function normEditionText(s: string): string {
  return (s || "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^a-zа-я0-9]+/g, " ")
    .trim();
}

const FORMAT_RANK: Record<string, number> = {
  epub: 0,
  fb2: 1,
  pdf: 2,
  djvu: 3,
  txt: 4,
  docx: 5,
};

/**
 * Groups books that belong to the same logical work (via explicit workKey or
 * matching normalized title+author across DIFFERENT formats) into a single
 * unified multi-format library entry so every format can be opened or downloaded.
 */
export const groupedBooksSignal = computed<BookEditionGroup[]>(() => {
  const list = filteredBooksSignal.value;
  if (showTrashSignal.value) {
    return list.map((b) => ({ key: b.id, primary: b, editions: [b] }));
  }

  return groupEditions(list);
});

export function groupEditions(list: BookRecord[]): BookEditionGroup[] {
  const groups: BookEditionGroup[] = [];
  const byWorkKey = new Map<string, BookEditionGroup>();
  const byTitleAuthor = new Map<string, BookEditionGroup>();

  for (const book of list) {
    const wk = (book.workKey || "").trim();
    if (wk) {
      const existing = byWorkKey.get(wk);
      if (existing) {
        existing.editions.push(book);
        continue;
      }
      const grp: BookEditionGroup = { key: `wk:${wk}`, primary: book, editions: [book] };
      byWorkKey.set(wk, grp);
      groups.push(grp);
      continue;
    }

    const nt = normEditionText(book.title || book.name.replace(/\.[^.]+$/, ""));
    const na = normEditionText(book.author || "");
    const taKey = nt && na ? `${nt}::${na}` : "";
    const existingTa = taKey ? byTitleAuthor.get(taKey) : undefined;
    if (existingTa && !existingTa.editions.some((e) => e.format.toLowerCase() === book.format.toLowerCase())) {
      existingTa.editions.push(book);
      continue;
    }

    const grp: BookEditionGroup = { key: book.id, primary: book, editions: [book] };
    if (taKey && !existingTa) byTitleAuthor.set(taKey, grp);
    groups.push(grp);
  }

  for (const grp of groups) {
    if (grp.editions.length <= 1) continue;
    grp.editions.sort((a, b) => {
      const ra = FORMAT_RANK[a.format.toLowerCase()] ?? 99;
      const rb = FORMAT_RANK[b.format.toLowerCase()] ?? 99;
      if (ra !== rb) return ra - rb;
      return (b.sizeBytes || 0) - (a.sizeBytes || 0);
    });
    // Pick best primary edition: highest reading progress, else EPUB with cover, else first sorted format
    let best = grp.editions[0];
    for (const ed of grp.editions) {
      if ((ed.progress || 0) > (best.progress || 0)) {
        best = ed;
      } else if ((ed.progress || 0) === (best.progress || 0)) {
        const edScore = (ed.format.toLowerCase() === "epub" ? 2 : 0) + (ed.hasCover ? 1 : 0);
        const bestScore = (best.format.toLowerCase() === "epub" ? 2 : 0) + (best.hasCover ? 1 : 0);
        if (edScore > bestScore) best = ed;
      }
    }
    grp.primary = best;
  }

  return groups;
}

export async function refreshShelves() {
  if (modeSignal.value !== "cloud") {
    shelvesSignal.value = [];
    activeShelfIdSignal.value = "";
    return;
  }
  try {
    const res = await adapterSignal.value.apiJson<{ shelves: ShelfRecord[] }>("/api/shelves");
    shelvesSignal.value = Array.isArray(res?.shelves) ? res.shelves : [];
    const uid = userSignal.value?.id;
    if (uid) writeJsonStorage(`bookbridge.shelvesCache:${uid}`, shelvesSignal.value);
    if (activeShelfIdSignal.value && !shelvesSignal.value.some((s) => s.id === activeShelfIdSignal.value)) {
      activeShelfIdSignal.value = "";
    }
  } catch {
    // Keep existing shelves if offline or server predates migration.
  }
}

export async function createShelf(name: string): Promise<ShelfRecord | null> {
  const clean = name.trim();
  if (!clean || modeSignal.value !== "cloud") return null;
  await adapterSignal.value.apiJson("/api/shelves", { name: clean });
  await refreshShelves();
  return shelvesSignal.value.find((s) => s.name === clean) ?? null;
}

export async function toggleBookOnShelf(shelfId: string, bookIds: string[], currentlyInShelf: boolean) {
  if (modeSignal.value !== "cloud" || !bookIds.length) return;
  if (currentlyInShelf) {
    for (const bid of bookIds) {
      await adapterSignal.value.apiJson(
        `/api/shelves/${encodeURIComponent(shelfId)}/books/${encodeURIComponent(bid)}`,
        undefined,
        { method: "DELETE" },
      );
    }
  } else {
    await adapterSignal.value.apiJson(`/api/shelves/${encodeURIComponent(shelfId)}/books`, { bookIds });
  }
  await refreshShelves();
}

export const continueReadingSignal = computed(() => {
  if (showTrashSignal.value) return [];
  const finishedAt = BOOKBRIDGE_CONFIG.ui.library.finished_at ?? 0.98;
  return booksSignal.value
    .filter((b) => !b.trashed && b.progress > 0 && b.progress < finishedAt)
    .sort((a, b) => (b.opened || b.added) - (a.opened || a.added))
    .slice(0, BOOKBRIDGE_CONFIG.ui.library.continue_count || 6);
});

export function showToast(msg: string, action?: ToastAction | null) {
  toastSignal.value = msg;
  toastActionSignal.value = action ?? null;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastSignal.value = "";
    toastActionSignal.value = null;
  }, action ? 5200 : BOOKBRIDGE_CONFIG.ui.toast_ms || 3600);
}

export function openCatalogTab() {
  activeTabSignal.value = "library";
  librarySubTabSignal.value = "catalog";
}

export async function toggleQuickTheme() {
  const nextDark = !quickDarkSignal.value;
  quickDarkSignal.value = nextDark;
  const targetTheme = nextDark ? "night" : "paper";
  applyAppearanceTokens(resolveThemeTokens(targetTheme));
  try {
    const saved = await adapterSignal.value.saveAppearance({ theme: targetTheme });
    appearanceSignal.value = saved;
    (window as unknown as { __BOOKBRIDGE_APPEARANCE__?: AppearanceState }).__BOOKBRIDGE_APPEARANCE__ = saved;
  } catch {
    // Keep visual theme applied locally even if remote save is unavailable offline.
  }
}

export function setViewMode(next: ViewMode) {
  viewModeSignal.value = next;
  try {
    localStorage.setItem("bookbridge.view", next);
  } catch {
    // Ignore storage quota.
  }
}

export function setSortBy(next: SortBy) {
  sortBySignal.value = next;
  try {
    localStorage.setItem("bookbridge.sort", next);
  } catch {
    // Ignore storage quota.
  }
}

export function applyAppearanceTokens(tokens: Record<string, string> | undefined) {
  if (!tokens) return;
  const root = document.documentElement.style;
  for (const [k, v] of Object.entries(tokens)) {
    if (typeof v === "string") root.setProperty(`--${k}`, v);
  }
  const bg = tokens["color-background"] || tokens["color-surface"];
  if (bg && typeof document !== "undefined") {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", bg);
  }
}

export function resolveThemeTokens(themeId: string): Record<string, string> | undefined {
  if (themeId === "auto") {
    const dark = window.matchMedia?.("(prefers-color-scheme: dark)").matches;
    const addon = BOOKBRIDGE_CONFIG.ui.reader.addons.find((a) => a.id === "appearance");
    const targetId = dark ? addon?.auto_themes?.dark || "night" : addon?.auto_themes?.light || "paper";
    return APPEARANCE_TOKENS[targetId];
  }
  return APPEARANCE_TOKENS[themeId];
}

const localWriteTimestamps = new Map<string, number>();
const LOCAL_WRITE_GRACE_MS = BOOKBRIDGE_CONFIG.ui.library.sync_echo_grace_ms;

export function recordLocalReadingWrite(bookId: string) {
  if (bookId) localWriteTimestamps.set(bookId, Date.now());
}
export function hasRecentLocalWrite(bookId: string, windowMs = 15_000): boolean {
  const ts = localWriteTimestamps.get(bookId);
  return typeof ts === "number" && Date.now() - ts < windowMs;
}
export function patchLocalBookProgress(bookId: string, patch: Partial<Pick<BookRecord, "position" | "pages" | "progress">>) {
  const nowSec = Math.floor(Date.now() / 1000);
  booksSignal.value = booksSignal.value.map((b) => (b.id === bookId ? { ...b, ...patch, opened: nowSec } : b));
}
if (typeof window !== "undefined") {
  (window as unknown as { __bbRecordLocalWrite?: (id: string) => void }).__bbRecordLocalWrite = recordLocalReadingWrite;
}

function readCachedBooks(cacheKey: string): BookRecord[] | null {
  try {
    const raw = localStorage.getItem(cacheKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as BookRecord[]) : null;
  } catch {
    return null;
  }
}

function writeCachedBooks(cacheKey: string, books: BookRecord[]) {
  try {
    localStorage.setItem(cacheKey, JSON.stringify(books.slice(0, 250)));
  } catch {
    // Ignore quota errors.
  }
}

export async function refreshBooks(opts?: { silent?: boolean }) {
  const showLoader = !opts?.silent && booksSignal.value.length === 0;
  if (showLoader) loadingBooksSignal.value = true;
  try {
    const [books, usage] = await Promise.all([
      adapterSignal.value.listBooks({ trash: showTrashSignal.value }),
      adapterSignal.value.getStorageUsage(),
    ]);
    booksSignal.value = books;
    storageUsageSignal.value = usage;
    if (modeSignal.value === "cloud") {
      void refreshShelves();
    }
    if (!showTrashSignal.value) {
      const uid = userSignal.value?.id || "local";
      writeCachedBooks(`bookbridge.booksCache:${uid}`, books);
      scheduleMissingCoversBackfill(books, adapterSignal.value, (bookId) => {
        invalidateLocalCoverCache(bookId);
        booksSignal.value = booksSignal.value.map((b) => (b.id === bookId ? { ...b, hasCover: true } : b));
      });
    }
  } finally {
    loadingBooksSignal.value = false;
  }
}

function reportImport(added: BookRecord[], duplicates: BookRecord[], error = "") {
  const labels = BOOKBRIDGE_CONFIG.ui.library;
  const result: string[] = [];
  if (added.length === 1) result.push(labels.add_one.replace("{title}", () => added[0].title));
  if (added.length > 1) result.push(labels.add_done.replace("{count}", String(added.length)));
  if (duplicates.length) result.push(labels.add_duplicates.replace("{names}", () =>
    duplicates.length === 1 ? duplicates[0].title : String(duplicates.length)));
  if (error) result.push(error);
  showToast(result.join(". "));
}

export async function uploadFilesToLibrary(files: File[]) {
  if (!files.length) return;
  const adapter = adapterSignal.value;
  const known = new Set(booksSignal.value.filter(b => !b.trashed).map(b => b.id));
  const added: BookRecord[] = [], duplicates: BookRecord[] = [];
  let lastError = "";
  try {
    for (const [idx, file] of files.entries()) {
      if (adapter !== adapterSignal.value) return;
      uploadingSignal.value = `Добавляю ${idx + 1} из ${files.length}: ${file.name}`;
      try {
        const book = await adapter.addFile(file);
        (known.has(book.id) ? duplicates : added).push(book);
        known.add(book.id);
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
  } finally {
    uploadingSignal.value = "";
  }
  if (adapter !== adapterSignal.value) return;
  await refreshBooks();
  if (adapter === adapterSignal.value) reportImport(added,duplicates,lastError);
}

export async function importCatalogBook(
  entry: CatalogBookEntry,
  openImmediately = false,
  prefetchedFile?: File,
): Promise<BookRecord | null> {
  if (importingCatalogIdSignal.value) return null;
  importingCatalogIdSignal.value = entry.id;
  uploadingSignal.value = `Загружаю «${entry.title}»…`;
  try {
    const adapter = getCatalogAdapter(entry.adapterId);
    let file: File;
    let bookMeta = { title: entry.title, author: entry.author, coverUrl: entry.coverUrl };
    if (prefetchedFile) {
      file = prefetchedFile;
    } else if (adapter?.buildFile) {
      file = await adapter.buildFile(entry);
    } else {
      const resolved: CatalogResolvedBook = adapter
        ? await adapter.resolveBook(entry)
        : {
            title: entry.title,
            author: entry.author,
            format: entry.format || "epub",
            downloadUrl: entry.downloadUrl || "",
            coverUrl: entry.coverUrl,
            opdsAuth: entry.opdsAuth,
          };
      if (!resolved.downloadUrl) {
        throw new Error("У книги отсутствует ссылка для скачивания.");
      }
      file = await downloadCatalogBook(resolved);
      bookMeta = { title: resolved.title, author: resolved.author, coverUrl: resolved.coverUrl };
    }
    const book = await adapterSignal.value.addFile(file, bookMeta);
    const duplicate = booksSignal.value.some(b => !b.trashed && b.id === book.id);
    await refreshBooks();
    reportImport(duplicate ? [] : [book],duplicate ? [book] : []);
    if (openImmediately) {
      activeTabSignal.value = "library";
      librarySubTabSignal.value = "books";
      await openBookInReader(book);
    }
    return book;
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err));
    return null;
  } finally {
    importingCatalogIdSignal.value = "";
    uploadingSignal.value = "";
  }
}

export async function openBookInReader(
  book: BookRecord,
  targetPosition?: { type: string; value: string | number } | null,
) {
  try {
    if (adapterSignal.value.mode === "cloud" && navigator.onLine === false &&
        !(await cachedBookIds().catch(() => new Set<string>())).has(book.id)) {
      showToast(BOOKBRIDGE_CONFIG.ui.reader.labels.offline_unavailable);
      return;
    }
    let targetBook = book;
    if (adapterSignal.value.mode === "local" || !isNativeReadableFormat(book.format)) {
      targetBook = (await adapterSignal.value.getBook(book.id)) || book;
      const readable = await adapterSignal.value.ensureReadable(targetBook);
      if (!readable) {
        showToast(`Формат .${targetBook.format} доступен для скачивания, но не открывается в читалке.`);
        return;
      }
    }
    const engineId = selectEngineId(targetBook.format);
    if (!engineId) {
      showToast("Движок чтения для этого формата недоступен.");
      return;
    }
    toastSignal.value = "";
    toastActionSignal.value = null;
    readingTargetSignal.value = targetPosition ?? null;
    readingBookSignal.value = targetBook;
    backfillBookCoverOnOpen(targetBook, adapterSignal.value, (bookId) => {
      invalidateLocalCoverCache(bookId);
      booksSignal.value = booksSignal.value.map((b) => (b.id === bookId ? { ...b, hasCover: true } : b));
    });
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err));
  }
}

export function dismissMigrationBanner() {
  migrationDismissedSignal.value = true;
  const uid = userSignal.value?.id;
  if (uid && typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(`bookbridge.migrationDismissed:${uid}`, "1");
    } catch {
      // Ignore storage errors.
    }
  }
}

let lastKnownCloudHashes: Set<string> | undefined;

export async function migrateLocalBooksToCloud() {
  if (!cloudAdapter || modeSignal.value !== "cloud") return;
  const uid = userSignal.value?.id;
  try {
    migratingSignal.value = "Подготовка переноса…";
    const res = await cloudAdapter.migrateFromLocal(
      localAdapter,
      (done, total, title) => {
        migratingSignal.value = `Перенос ${Math.min(done + 1, total)} из ${total}: ${title}`;
      },
      { userId: uid, knownCloudHashes: lastKnownCloudHashes },
    );
    migratingSignal.value = "";
    lastKnownCloudHashes = undefined;
    const [, remaining] = await Promise.all([
      refreshBooks(),
      cloudAdapter.countMigratableLocalBooks(localAdapter, { userId: uid }).catch(() => []),
    ]);
    migratableLocalBooksSignal.value = remaining.length;
    if (res.failed.length > 0 && res.migrated === 0) {
      showToast(`Не удалось перенести (${res.failed.length}): ${res.failed[0].error}`);
    } else if (res.failed.length > 0) {
      showToast(`Перенесено: ${res.migrated}. Ошибок: ${res.failed.length}`);
    } else if (res.migrated > 0) {
      showToast(`Перенесено в облако: ${res.migrated}`);
    } else if (res.skippedDeleted > 0) {
      showToast("Локальные книги уже удалялись в облаке — список обновлён.");
    } else {
      showToast("Все доступные локальные книги уже в облаке.");
    }
  } catch (err) {
    migratingSignal.value = "";
    showToast(err instanceof Error ? err.message : String(err));
  }
}

const LAST_MODE_KEY = "bookbridge.lastMode";
const LAST_USER_KEY = "bookbridge.lastUser";
const APPEARANCE_CACHE_KEY = "bookbridge.appearanceCache";
const READER_PREFS_CACHE_KEY = "bookbridge.reader.preferences.v1";

function readJsonStorage<T>(key: string): T | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeJsonStorage(key: string, value: unknown) {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(key, JSON.stringify(value));
    }
  } catch {
    // Ignore storage quota errors.
  }
}

function applyAppearanceState(appearance: AppearanceState | null) {
  if (!appearance) return;
  appearanceSignal.value = appearance;
  (window as unknown as { __BOOKBRIDGE_APPEARANCE__?: AppearanceState }).__BOOKBRIDGE_APPEARANCE__ = appearance;
  writeJsonStorage(APPEARANCE_CACHE_KEY, appearance);
  const themeId = String(appearance.values?.theme || "paper");
  if (themeId !== "auto") {
    applyAppearanceTokens(resolveThemeTokens(themeId));
    quickDarkSignal.value = themeId === "night" || themeId === "dusk" || themeId === "night-red";
  } else {
    quickDarkSignal.value = Boolean(window.matchMedia?.("(prefers-color-scheme: dark)").matches);
  }
}

function publishReaderBootCache(prefs: unknown, customFonts: unknown[]) {
  const w = window as unknown as {
    __BOOKBRIDGE_PREFERENCES__?: unknown;
    __BOOKBRIDGE_CUSTOM_FONTS__?: unknown[];
  };
  if (prefs) {
    w.__BOOKBRIDGE_PREFERENCES__ = prefs;
    if (modeSignal.value === "cloud" && userSignal.value?.id) {
      writeJsonStorage(READER_PREFS_CACHE_KEY + ":" + userSignal.value.id, prefs);
    }
  }
  w.__BOOKBRIDGE_CUSTOM_FONTS__ = customFonts;
}

setCoverBackfillPauseCheck(() => Boolean(readingBookSignal.value || migratingSignal.value));

export function clearClientUserCaches(uid?: string) {
  try {
    localStorage.removeItem(LAST_MODE_KEY);
    localStorage.removeItem(LAST_USER_KEY);
    localStorage.removeItem(APPEARANCE_CACHE_KEY);
    localStorage.removeItem(READER_PREFS_CACHE_KEY);
    if (uid) {
      localStorage.removeItem(READER_PREFS_CACHE_KEY + ":" + uid);
      localStorage.removeItem(`bookbridge.booksCache:${uid}`);
      localStorage.removeItem(`bookbridge.shelvesCache:${uid}`);
    }
  } catch {
    // Ignore storage errors.
  }
  const w = window as unknown as {
    __BOOKBRIDGE_APPEARANCE__?: AppearanceState;
    __BOOKBRIDGE_PREFERENCES__?: unknown;
    __BOOKBRIDGE_CUSTOM_FONTS__?: unknown[];
  };
  delete w.__BOOKBRIDGE_APPEARANCE__;
  delete w.__BOOKBRIDGE_PREFERENCES__;
  delete w.__BOOKBRIDGE_CUSTOM_FONTS__;
}

export async function signOutCloud() {
  const prevUid = userSignal.value?.id;
  syncHandle?.destroy();
  syncHandle = null;
  cloudAdapter = null;
  lastKnownCloudHashes = undefined;
  userSignal.value = null;
  modeSignal.value = "local";
  adapterSignal.value = localAdapter;
  booksSignal.value = [];
  shelvesSignal.value = [];
  activeShelfIdSignal.value = "";
  appearanceSignal.value = null;
  aiConfigSignal.value = null;
  syncStatusSignal.value = localStatus();
  migratableLocalBooksSignal.value = 0;
  migrationDismissedSignal.value = false;
  readingBookSignal.value = null;
  clearClientUserCaches(prevUid);
  try {
    await fetch("/api/auth/sign-out", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
  } catch {
    // Ignore network failure on sign-out.
  }
  if (navigator.serviceWorker?.controller) {
    navigator.serviceWorker.controller.postMessage({ type: "clear-user-cache" });
  }
  await bootstrapAppearanceAndAi();
  await refreshBooks();
  showToast("Вы переключились в локальный режим.");
}

async function bootstrapAppearanceAndAi() {
  const [appearance, ai, prefs] = await Promise.all([
    adapterSignal.value.getAppearance().catch(() => null),
    adapterSignal.value.getAiConfig().catch(() => null),
    adapterSignal.value.apiJson("/api/reader/preferences").catch(() => null),
  ]);
  applyAppearanceState(appearance);
  if (ai) aiConfigSignal.value = ai;
  if (prefs) publishReaderBootCache(prefs, []);
}

interface BootstrapResponse {
  authenticated?: boolean;
  user?: UserInfo | null;
  books?: BookRecord[];
  cloudHashes?: string[];
  shelves?: ShelfRecord[];
  storage?: { usedBytes: number; quotaBytes: number };
  syncCursor?: number;
  appearance?: AppearanceState | null;
  aiConfig?: AiConfigState | null;
  readerPreferences?: unknown;
  customFonts?: unknown[];
}

export async function bootstrapApp() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }

  // Hydrate cached appearance & matching shelf (cloud OR local) immediately at frame 0 to prevent local->cloud flash.
  const cachedAppearance = readJsonStorage<AppearanceState>(APPEARANCE_CACHE_KEY);
  if (cachedAppearance) applyAppearanceState(cachedAppearance);

  const lastMode = typeof localStorage !== "undefined" ? localStorage.getItem(LAST_MODE_KEY) : null;
  const lastUser = lastMode === "cloud" ? readJsonStorage<UserInfo>(LAST_USER_KEY) : null;
  let hydratedCloud = false;

  if (lastUser?.id) {
    userSignal.value = lastUser;
    modeSignal.value = "cloud";
    const cloudCached = readCachedBooks(`bookbridge.booksCache:${lastUser.id}`);
    const shelvesCached = readJsonStorage<ShelfRecord[]>(`bookbridge.shelvesCache:${lastUser.id}`);
    if (Array.isArray(shelvesCached)) shelvesSignal.value = shelvesCached;
    if (cloudCached) {
      booksSignal.value = cloudCached;
      loadingBooksSignal.value = false;
      hydratedCloud = true;
    }
    syncStatusSignal.value = {
      state: navigator.onLine === false ? "offline" : "online",
      label: navigator.onLine === false ? BOOKBRIDGE_CONFIG.ui.reader.labels.offline_notice : "Облако",
    };
  } else {
    const localCached = readCachedBooks("bookbridge.booksCache:local");
    if (localCached?.length && booksSignal.value.length === 0) {
      booksSignal.value = localCached;
      loadingBooksSignal.value = false;
    }
  }

  // Single round-trip startup via /api/bootstrap (falls back to /api/auth/get-session if older backend).
  let boot: BootstrapResponse | null = null;
  let bootStatus: "ok" | "unauth" | "banned" | "error" = "error";
  let usedLegacyAuth = false;
  if (navigator.onLine !== false) {
    try {
      const bootResp = await fetch("/api/bootstrap", { credentials: "same-origin" });
      if (bootResp.ok) {
        boot = (await bootResp.json().catch(() => null)) as BootstrapResponse | null;
        if (boot && boot.authenticated === false) {
          bootStatus = "unauth";
        } else if (boot?.authenticated && boot.user?.id) {
          bootStatus = "ok";
        } else {
          bootStatus = "error";
        }
      } else if (bootResp.status === 401) {
        bootStatus = "unauth";
      } else if (bootResp.status === 403) {
        bootStatus = "banned";
      } else if (bootResp.status === 404) {
        usedLegacyAuth = true;
        const sessResp = await fetch("/api/auth/get-session", { credentials: "same-origin" });
        if (sessResp.ok) {
          const sessData = (await sessResp.json().catch(() => null)) as { user?: UserInfo } | null;
          if (sessData?.user?.id) {
            boot = { authenticated: true, user: sessData.user };
            bootStatus = "ok";
          } else {
            boot = { authenticated: false };
            bootStatus = "unauth";
          }
        } else if (sessResp.status === 401) {
          bootStatus = "unauth";
        }
      }
    } catch {
      boot = null;
      bootStatus = "error";
    }
  }

  // Offline or transient server error while previously signed into cloud: stay read-cached in cloud mode instead of kicking user out.
  if (bootStatus === "error" && hydratedCloud && lastUser?.id) {
    cloudAdapter = new CloudR2SyncAdapter({
      userId: lastUser.id,
      onAuthExpired: () => {
        location.assign("/cabinet");
      },
    });
    adapterSignal.value = cloudAdapter;
    syncStatusSignal.value = { state: "offline", label: "Офлайн" };
    publishReaderBootCache(readJsonStorage(READER_PREFS_CACHE_KEY + ":" + lastUser.id), []);
    startReaderSync(lastUser.id, 0);
    return;
  }

  if (bootStatus === "banned") {
    clearClientUserCaches(lastUser?.id);
    showToast("Аккаунт заблокирован. Обратитесь в поддержку или войдите в другой аккаунт.");
  }

  const sessionUser = bootStatus === "ok" && boot?.authenticated && boot.user?.id ? boot.user : null;

  if (!sessionUser) {
    if (bootStatus === "unauth" || bootStatus === "banned") {
      clearClientUserCaches(lastUser?.id);
    }
    lastKnownCloudHashes = undefined;
    userSignal.value = null;
    modeSignal.value = "local";
    adapterSignal.value = localAdapter;
    shelvesSignal.value = [];
    activeShelfIdSignal.value = "";
    syncStatusSignal.value = localStatus();
    const localCached = readCachedBooks("bookbridge.booksCache:local");
    if (hydratedCloud) {
      booksSignal.value = localCached || [];
    }
    await Promise.all([bootstrapAppearanceAndAi(), refreshBooks({ silent: Boolean(localCached?.length) })]);
    return;
  }

  // If session switched externally from Account A to Account B, wipe Account A state cleanly before hydrating B.
  if (lastUser?.id && lastUser.id !== sessionUser.id) {
    clearClientUserCaches(lastUser.id);
    shelvesSignal.value = [];
    activeShelfIdSignal.value = "";
    appearanceSignal.value = null;
    aiConfigSignal.value = null;
  }

  userSignal.value = sessionUser;
  modeSignal.value = "cloud";
  try {
    localStorage.setItem(LAST_MODE_KEY, "cloud");
    writeJsonStorage(LAST_USER_KEY, sessionUser);
    migrationDismissedSignal.value = localStorage.getItem(`bookbridge.migrationDismissed:${sessionUser.id}`) === "1";
  } catch {
    // Ignore.
  }

  cloudAdapter = new CloudR2SyncAdapter({
    userId: sessionUser.id,
    usedBytes: boot?.storage?.usedBytes,
    quotaBytes: boot?.storage?.quotaBytes,
    onAuthExpired: () => {
      location.assign("/cabinet");
    },
  });
  adapterSignal.value = cloudAdapter;
  syncStatusSignal.value = { state: "online", label: "Облако" };

  let syncCursor = boot?.syncCursor || 0;
  let knownCloudHashes: Set<string> | undefined = Array.isArray(boot?.cloudHashes)
    ? new Set(boot.cloudHashes)
    : undefined;
  lastKnownCloudHashes = knownCloudHashes;

  if (!usedLegacyAuth && boot && Array.isArray(boot.books)) {
    booksSignal.value = boot.books;
    loadingBooksSignal.value = false;
    writeCachedBooks(`bookbridge.booksCache:${sessionUser.id}`, boot.books);
    shelvesSignal.value = Array.isArray(boot.shelves) ? boot.shelves : [];
    writeJsonStorage(`bookbridge.shelvesCache:${sessionUser.id}`, shelvesSignal.value);
    if (boot.storage) {
      cloudAdapter.setQuota(boot.storage.usedBytes, boot.storage.quotaBytes);
      storageUsageSignal.value = await cloudAdapter.getStorageUsage();
    }
    applyAppearanceState(boot.appearance ?? null);
    aiConfigSignal.value = boot.aiConfig ?? null;
    publishReaderBootCache(boot.readerPreferences, Array.isArray(boot.customFonts) ? boot.customFonts : []);
    scheduleMissingCoversBackfill(boot.books, cloudAdapter, (bookId) => {
      invalidateLocalCoverCache(bookId);
      booksSignal.value = booksSignal.value.map((b) => (b.id === bookId ? { ...b, hasCover: true } : b));
    });
  } else {
    const cloudCached = readCachedBooks(`bookbridge.booksCache:${sessionUser.id}`);
    if (cloudCached?.length) {
      booksSignal.value = cloudCached;
      loadingBooksSignal.value = false;
    }
    const [meRes, statusRes] = await Promise.all([
      fetch("/api/me", { credentials: "same-origin" })
        .then((r) => (r.ok ? (r.json() as Promise<{ user?: UserInfo }>) : null))
        .catch(() => null),
      cloudAdapter
        .apiJson<{ storage: { usedBytes: number; quotaBytes: number }; syncCursor: number }>("/api/cloud/status")
        .catch(() => null),
      refreshBooks({ silent: Boolean(cloudCached?.length) }),
      bootstrapAppearanceAndAi(),
    ]);
    if (meRes?.user) {
      userSignal.value = meRes.user;
      writeJsonStorage(LAST_USER_KEY, meRes.user);
    }
    if (statusRes) {
      cloudAdapter.setQuota(statusRes.storage.usedBytes, statusRes.storage.quotaBytes);
      storageUsageSignal.value = await cloudAdapter.getStorageUsage();
      syncCursor = statusRes.syncCursor || 0;
    }
    knownCloudHashes = new Set(booksSignal.value.filter((b) => b.uploaded !== false).map((b) => b.sha256));
    lastKnownCloudHashes = knownCloudHashes;
  }

  cloudAdapter
    .countMigratableLocalBooks(localAdapter, { userId: sessionUser.id, knownCloudHashes })
    .then((pending) => {
      migratableLocalBooksSignal.value = pending.length;
    })
    .catch(() => {});

  startReaderSync(sessionUser.id, syncCursor);
}

function startReaderSync(userId: string, syncCursor: number) {
  syncHandle?.destroy();
  syncHandle = createCloudSync({
    userId,
    initialSeq: syncCursor,
    onStatus: (state, label) => {
      syncStatusSignal.value = { state, label };
    },
    onDelta: async (changes) => {
      if (changes.books?.length || changes.readingStates?.length) {
        await refreshBooks({ silent: true }).catch(() => {});
      }
      const frame = document.getElementById("readerFrame") as HTMLIFrameElement | null;
      const ev = (window as unknown as { BookBridge?: { events?: Record<string, string> } }).BookBridge?.events;
      const openBook = readingBookSignal.value;
      if (frame?.contentWindow && ev && openBook && changes.readingStates?.length) {
        const lastLocal = localWriteTimestamps.get(openBook.id) || 0;
        const isSelfEcho = Date.now() - lastLocal < LOCAL_WRITE_GRACE_MS;
        if (!isSelfEcho) {
          const stateRow = (changes.readingStates as Array<{ bookId?: string; location?: string | null }>).find(
            (r) => r.bookId === openBook.id && typeof r.location === "string" && r.location,
          );
          if (stateRow?.location) {
            try {
              const parsedLoc = JSON.parse(stateRow.location) as { type?: string; value?: unknown };
              if (parsedLoc?.type && parsedLoc.value !== undefined && ev.navigate) {
                frame.contentWindow.dispatchEvent(new CustomEvent(ev.navigate, { detail: { location: parsedLoc } }));
              }
            } catch {
              // Ignore malformed location JSON.
            }
          }
        }
      }
      if (changes.appearanceChanged) {
        const appearance = await cloudAdapter?.getAppearance().catch(() => null);
        if (appearance) {
          applyAppearanceState(appearance);
          if (frame?.contentWindow && ev?.appearance) {
            frame.contentWindow.dispatchEvent(
              new CustomEvent(ev.appearance, { detail: { remote: true, values: appearance.values, reflow: true } }),
            );
          }
        }
      }
      if (frame?.contentWindow && ev?.annotations && (changes.annotations?.length || changes.bookmarks?.length)) {
        frame.contentWindow.dispatchEvent(new CustomEvent(ev.annotations));
      }
      if (changes.trainerCards?.length) {
        trainerRevisionSignal.value += 1;
      }
    },
  });
}
