import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { getStarterCatalogBooks } from "../adapters/catalog/registry";
import type { CatalogBookEntry } from "../adapters/catalog/types";
import { BOOKBRIDGE_CONFIG } from "../generated/ssot";
import { openAllAnnotationsModal } from "../lib/annotations-bridge";
import { formatFileSize } from "../lib/format-size";
import { computeReadingStats, readingStatsRevisionSignal, type StatsPeriod } from "../lib/reading-stats";
import {
  ACCEPTED_FILE_EXTENSIONS,
  FORMAT_FILTERS,
  activeShelfIdSignal,
  activeSheetSignal,
  activeTopicIdSignal,
  autoTopicsSignal,
  booksSignal,
  continueReadingSignal,
  dismissMigrationBanner,
  filterChipSignal,
  formatFilterSignal,
  groupedBooksSignal,
  librarySubTabSignal,
  loadingBooksSignal,
  migratableLocalBooksSignal,
  migrateLocalBooksToCloud,
  migratingSignal,
  migrationDismissedSignal,
  modeSignal,
  openBookInReader,
  openCatalogTab,
  readingBookSignal,
  refreshBooks,
  searchQuerySignal,
  shelvesSignal,
  showToast,
  showTrashSignal,
  sortBySignal,
  syncStatusSignal,
  uploadingSignal,
  uploadFilesToLibrary,
  userSignal,
  viewModeSignal,
} from "../state/store";
import { BookCover } from "./BookCover";
import { CatalogBookSheet, CatalogView } from "./CatalogView";
import {
  IconChevronRight,
  IconClose,
  IconFilterSort,
  IconMore,
  IconNotes,
  IconPlus,
  IconSearch,
} from "./Icons";
import { LibrarySheets } from "./LibrarySheets";

export function LibraryView(): JSX.Element {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [starterBook, setStarterBook] = useState<CatalogBookEntry | null>(null);
  const [statsPeriod, setStatsPeriod] = useState<StatsPeriod>("today");
  const starterClassics = getStarterCatalogBooks();

  const subTab = librarySubTabSignal.value;
  const groups = groupedBooksSignal.value;
  const allBooks = booksSignal.value;
  const shelves = shelvesSignal.value;
  const activeShelfId = activeShelfIdSignal.value;
  const autoTopics = autoTopicsSignal.value;
  const activeTopicId = activeTopicIdSignal.value;
  const continueList = continueReadingSignal.value;
  const viewMode = viewModeSignal.value;
  const trashMode = showTrashSignal.value;
  const mode = modeSignal.value;
  const syncStatus = syncStatusSignal.value;
  const loading = loadingBooksSignal.value;
  const uploading = uploadingSignal.value;
  const migratableCount = migratableLocalBooksSignal.value;
  const migrationDismissed = migrationDismissedSignal.value;
  const migrating = migratingSignal.value;
  void readingStatsRevisionSignal.value;
  const readingStats = computeReadingStats(statsPeriod, allBooks, new Date(), mode === "cloud" ? userSignal.value?.id : "local");

  const hasActiveFilter =
    filterChipSignal.value !== "all" ||
    formatFilterSignal.value !== "all" ||
    Boolean(activeShelfId) ||
    Boolean(activeTopicId) ||
    sortBySignal.value !== "recent" ||
    trashMode;

  const activeShelfName = activeShelfId ? shelves.find((s) => s.id === activeShelfId)?.name || "" : "";
  const activeTopicName = activeTopicId ? autoTopics.find((t) => t.id === activeTopicId)?.label || "" : "";

  const activeFormatLabel =
    formatFilterSignal.value === "all"
      ? ""
      : FORMAT_FILTERS.find((f) => f.id === formatFilterSignal.value)?.label || formatFilterSignal.value.toUpperCase();
  const activeChipLabel =
    filterChipSignal.value === "all"
      ? ""
      : BOOKBRIDGE_CONFIG.ui.library.filters.find((c) => c.id === filterChipSignal.value)?.label || "";

  const triggerFilePicker = () => {
    fileInputRef.current?.click();
  };

  useEffect(() => {
    let dragDepth = 0;
    const hasFiles = (e: DragEvent) => !readingBookSignal.value && Array.from(e.dataTransfer?.types || []).includes("Files");
    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth++;
      setDragging(true);
    };
    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
    };
    const onDragLeave = () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) setDragging(false);
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth = 0;
      setDragging(false);
      const files = [...(e.dataTransfer?.files || [])];
      if (files.length) void uploadFilesToLibrary(files);
    };
    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, []);

  return (
    <div class="pb-[calc(9.5rem+env(safe-area-inset-bottom,0px))] lg:pb-24">
      <input
        ref={fileInputRef}
        id="libraryFiles"
        type="file"
        multiple
        accept={ACCEPTED_FILE_EXTENSIONS}
        class="hidden"
        onChange={(e) => {
          const input = e.target as HTMLInputElement;
          const files = [...(input.files || [])];
          input.value = "";
          if (files.length) void uploadFilesToLibrary(files);
        }}
      />

      {/* Serene Header: title + sync status only (Theme & Profile moved to Settings, + moved to bottom-right FAB) */}
      <header
        class="sticky top-0 z-20 glass-bar px-4 lg:px-8 pt-[max(0.6rem,env(safe-area-inset-top,0px))] pb-2.5 border-b flex items-center justify-between gap-2"
        style={{ borderColor: "var(--color-border)" }}
      >
        <div class="flex items-center gap-1.5 sm:gap-2 min-w-0">
          <h1 id="libraryTitle" class="m-0 text-[18px] sm:text-2xl font-bold tracking-tight leading-none truncate">
            {trashMode ? "Корзина" : subTab === "catalog" ? "Каталог" : "Библиотека"}
          </h1>
          <span
            id="syncPill"
            data-state={syncStatus.state}
            title={syncStatus.label}
            aria-label={syncStatus.label}
            class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold whitespace-nowrap shrink-0"
            style={{
              background:
                mode === "cloud"
                  ? "color-mix(in srgb, var(--color-success) 12%, transparent)"
                  : "var(--color-primary-soft)",
              color: mode === "cloud" ? "var(--color-success)" : "var(--color-primary-text)",
            }}
          >
            <span
              class="w-1.5 h-1.5 rounded-full"
              style={{ background: mode === "cloud" ? "var(--color-success)" : "var(--color-primary)" }}
            />
            <span class="bb-hide-compact">{syncStatus.label}</span>
            <span class="bb-hide-xs">{mode === "cloud" ? "Облако" : "Офлайн"}</span>
          </span>
        </div>
      </header>

      <div class="max-w-6xl mx-auto px-4 lg:px-8 pt-3 pb-24 lg:pb-16 space-y-3">
        {/* Reading Progress & Gamification Strip (Сегодня / Неделя / Месяц) */}
        {subTab === "books" && allBooks.some((b) => !b.trashed) && !searchQuerySignal.value.trim() && !trashMode && (
          <section
            id="readingStatsBar"
            aria-label="Прогресс чтения"
            class="rounded-[var(--radius-lg)] border px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5"
            style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
          >
            <div class="flex items-center gap-4 min-w-0 flex-wrap">
              <div class="min-w-0">
                <div class="text-base sm:text-lg font-bold leading-none tabular-nums" style={{ color: "var(--color-ink)" }}>
                  {readingStats.pagesRead}
                </div>
                <div class="text-[11px] mt-0.5" style={{ color: "var(--color-muted)" }}>
                  страниц
                </div>
              </div>
              <div class="w-px h-6 shrink-0" style={{ background: "var(--color-border)" }} aria-hidden="true" />
              <div class="min-w-0">
                <div class="text-base sm:text-lg font-bold leading-none tabular-nums" style={{ color: "var(--color-ink)" }}>
                  {readingStats.booksFinished}
                </div>
                <div class="text-[11px] mt-0.5" style={{ color: "var(--color-muted)" }}>
                  прочитано книг
                </div>
              </div>
              {readingStats.streakDays > 0 && (
                <>
                  <div class="w-px h-6 shrink-0" style={{ background: "var(--color-border)" }} aria-hidden="true" />
                  <div class="min-w-0">
                    <div class="text-base sm:text-lg font-bold leading-none tabular-nums" style={{ color: "var(--color-primary-text)" }}>
                      {readingStats.streakDays} дн.
                    </div>
                    <div class="text-[11px] mt-0.5" style={{ color: "var(--color-muted)" }}>
                      серия
                    </div>
                  </div>
                </>
              )}
            </div>
            <div
              class="inline-flex items-center p-0.5 rounded-full gap-0.5 shrink-0"
              role="group"
              aria-label="Период статистики"
              style={{ background: "color-mix(in srgb, var(--color-muted) 11%, transparent)" }}
            >
              {(
                [
                  ["today", "День"],
                  ["week", "Неделя"],
                  ["month", "Месяц"],
                ] as const
              ).map(([pid, plabel]) => (
                <button
                  key={pid}
                  type="button"
                  data-stats-period={pid}
                  aria-pressed={statsPeriod === pid}
                  class="px-2.5 min-h-[32px] rounded-full border-0 text-xs font-semibold cursor-pointer"
                  style={{
                    background: statsPeriod === pid ? "var(--color-surface)" : "transparent",
                    color: statsPeriod === pid ? "var(--color-ink)" : "var(--color-muted)",
                    boxShadow: statsPeriod === pid ? "var(--shadow-paper)" : "none",
                  }}
                  onClick={() => setStatsPeriod(pid)}
                >
                  {plabel}
                </button>
              ))}
            </div>
          </section>
        )}

        {/* Prominent 2x+ Swipeable Hero "Вы недавно читали" Carousel */}
        {subTab === "books" && continueList.length > 0 && !searchQuerySignal.value.trim() && !trashMode && (
          <section id="libraryContinue" aria-label="Недавно читали" class="space-y-2">
            <div class="flex items-center justify-between px-0.5">
              <div class="text-[11px] font-bold uppercase tracking-wider" style={{ color: "var(--color-muted)" }}>
                Продолжить чтение
              </div>
              {continueList.length > 1 && (
                <span class="text-[11px] font-medium" style={{ color: "var(--color-muted)" }}>
                  {continueList.length} книги · листайте →
                </span>
              )}
            </div>
            <div class="flex gap-3 overflow-x-auto snap-x snap-mandatory no-scrollbar pb-1">
              {continueList.map((heroBook) => {
                const heroPct = Math.round((heroBook.progress || 0) * 100);
                return (
                  <article
                    key={heroBook.id}
                    class={`${continueList.length > 1 ? "w-[88%] sm:w-[420px]" : "w-full"} shrink-0 snap-start rounded-[var(--radius-lg)] border p-4 flex items-center gap-4`}
                    style={{
                      background:
                        "linear-gradient(135deg, color-mix(in srgb, var(--color-primary) 11%, var(--color-surface)), var(--color-surface))",
                      borderColor: "var(--color-border)",
                    }}
                  >
                    <button
                      type="button"
                      class="bb-cover-btn w-[96px] sm:w-[116px] lg:w-[128px] shrink-0"
                      aria-label={`Продолжить: ${heroBook.title}`}
                      onClick={() => void openBookInReader(heroBook)}
                    >
                      <BookCover book={heroBook} />
                    </button>
                    <div class="min-w-0 flex-1 space-y-2">
                      <div class="text-base sm:text-lg font-bold leading-snug line-clamp-2 break-words" style={{ color: "var(--color-ink)" }}>
                        {heroBook.title || heroBook.name}
                      </div>
                      {heroBook.author && (
                        <div class="text-xs sm:text-sm truncate" style={{ color: "var(--color-muted)" }}>
                          {heroBook.author}
                        </div>
                      )}
                      <div class="space-y-1.5 pt-1">
                        <div class="flex items-center justify-between gap-2 text-xs font-semibold tabular-nums" style={{ color: "var(--color-muted)" }}>
                          <span>{heroPct}% · {heroBook.format.toUpperCase()}</span>
                        </div>
                        <div class="h-1.5 rounded-full overflow-hidden" style={{ background: "color-mix(in srgb, var(--color-muted) 20%, transparent)" }}>
                          <div
                            class="h-full rounded-full"
                            style={{ width: `${heroPct}%`, background: "var(--color-primary)" }}
                          />
                        </div>
                      </div>
                      <button
                        type="button"
                        class="bb-pill-btn bb-pill-btn-primary !min-h-[38px] text-xs px-4 mt-1"
                        onClick={() => void openBookInReader(heroBook)}
                      >
                        <span>Продолжить</span>
                        <IconChevronRight class="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          </section>
        )}

        {/* Single Clean Control Row: [↓≡ Filter]  [Книги | Каталог]  [🔍 Search] */}
        <div class={subTab === "catalog" ? "flex items-center justify-center" : "flex items-center justify-between gap-2"}>
          {subTab === "books" && (
            <div class="flex items-center gap-1 shrink-0">
              <button
                id="libraryFilterBtn"
                type="button"
                class="bb-circle-btn bb-circle-btn-subtle relative"
                title="Фильтры и сортировка"
                aria-label="Фильтры и сортировка"
                onClick={() => {
                  activeSheetSignal.value = { type: "filters" };
                }}
              >
                <IconFilterSort />
                {hasActiveFilter && (
                  <span
                    class="w-2 h-2 rounded-full absolute top-2 right-2"
                    style={{ background: "var(--color-primary)" }}
                  />
                )}
              </button>
              {!trashMode && !shelves.some((s) => s.count > 0) && (
                <button
                  id="libraryQuotesQuickBtn"
                  type="button"
                  class="bb-circle-btn bb-circle-btn-subtle"
                  title="Цитаты и заметки"
                  aria-label="Цитаты и заметки"
                  onClick={() => {
                    openAllAnnotationsModal().catch((e) => showToast(e instanceof Error ? e.message : String(e)));
                  }}
                >
                  <IconNotes class="w-[18px] h-[18px]" />
                </button>
              )}
            </div>
          )}

          <div class="bb-subtabs" role="tablist" aria-label="Раздел библиотеки">
            <button
              id="subTabBooks"
              type="button"
              role="tab"
              aria-selected={subTab === "books"}
              class="bb-subtab-btn"
              onClick={() => {
                librarySubTabSignal.value = "books";
              }}
            >
              Книги
            </button>
            <button
              id="subTabCatalog"
              type="button"
              role="tab"
              aria-selected={subTab === "catalog"}
              class="bb-subtab-btn"
              onClick={() => {
                librarySubTabSignal.value = "catalog";
              }}
            >
              Каталог
            </button>
          </div>

          {subTab === "books" && (
            <button
              id="librarySearchToggle"
              type="button"
              class="bb-circle-btn bb-circle-btn-subtle"
              title="Поиск"
              aria-label="Поиск"
              aria-expanded={searchOpen || Boolean(searchQuerySignal.value)}
              onClick={() => {
                setSearchOpen((v) => {
                  const next = !v;
                  if (next) setTimeout(() => searchInputRef.current?.focus(), 40);
                  else searchQuerySignal.value = "";
                  return next;
                });
              }}
            >
              <IconSearch class="w-5 h-5" />
            </button>
          )}
        </div>

        {/* Expandable 1-line Library Search Input */}
        {subTab === "books" && (searchOpen || Boolean(searchQuerySignal.value)) && (
          <div class="relative flex items-center">
            <span class="absolute left-3 pointer-events-none" style={{ color: "var(--color-muted)" }}>
              <IconSearch />
            </span>
            <input
              ref={searchInputRef}
              id="librarySearch"
              type="search"
              class="bb-search-input"
              placeholder="Поиск по названию или автору…"
              aria-label="Поиск по библиотеке"
              value={searchQuerySignal.value}
              onInput={(e) => {
                searchQuerySignal.value = (e.target as HTMLInputElement).value;
              }}
            />
          </div>
        )}

        {/* Personal Shelves + Auto-Topic Shelves (clearly separated) */}
        {subTab === "books" && !trashMode && shelves.some((s) => s.count > 0) && (
          <div class="flex items-center gap-1.5 overflow-x-auto pb-1 no-scrollbar" role="region" aria-label="Мои полки и цитаты">
            <button
              id="libraryQuotesQuickBtn"
              type="button"
              class="bb-chip shrink-0"
              onClick={() => {
                openAllAnnotationsModal().catch((e) => showToast(e instanceof Error ? e.message : String(e)));
              }}
            >
              Цитаты и заметки
            </button>
            <button
              type="button"
              class="bb-chip shrink-0"
              aria-pressed={!activeShelfId && !activeTopicId}
              onClick={() => {
                activeShelfIdSignal.value = "";
                activeTopicIdSignal.value = "";
              }}
            >
              Мои полки · все
            </button>
            {shelves
              .filter((s) => s.count > 0)
              .map((shelf) => (
                <button
                  key={shelf.id}
                  type="button"
                  class="bb-chip shrink-0"
                  aria-pressed={activeShelfId === shelf.id}
                  onClick={() => {
                    activeTopicIdSignal.value = "";
                    activeShelfIdSignal.value = activeShelfId === shelf.id ? "" : shelf.id;
                  }}
                >
                  {shelf.name} ({shelf.count})
                </button>
              ))}
          </div>
        )}

        {/* Deterministic Zero-AI Auto-Topic Shelves */}
        {subTab === "books" && !trashMode && autoTopics.length >= 2 && (
          <div id="autoTopicShelves" class="flex items-center gap-1.5 overflow-x-auto pb-1 no-scrollbar" role="region" aria-label="Авто-полки по темам">
            <span class="text-[11px] font-semibold shrink-0 px-1" style={{ color: "var(--color-muted)" }}>
              По темам:
            </span>
            <button
              type="button"
              class="bb-chip shrink-0"
              aria-pressed={!activeTopicId && !activeShelfId}
              onClick={() => {
                activeTopicIdSignal.value = "";
              }}
            >
              Все темы
            </button>
            {autoTopics.map((topic) => (
              <button
                key={topic.id}
                type="button"
                class="bb-chip shrink-0"
                data-auto-topic={topic.id}
                aria-pressed={activeTopicId === topic.id}
                onClick={() => {
                  activeShelfIdSignal.value = "";
                  activeTopicIdSignal.value = activeTopicId === topic.id ? "" : topic.id;
                }}
              >
                {topic.label} ({topic.count})
              </button>
            ))}
          </div>
        )}

        {/* Active Filter Pill (only visible when a filter is active) */}
        {subTab === "books" && (activeChipLabel || activeFormatLabel || activeShelfName || activeTopicName) && !trashMode && (
          <div class="flex flex-wrap items-center gap-1.5">
            {activeChipLabel && (
              <button
                type="button"
                class="bb-chip"
                aria-pressed="true"
                onClick={() => {
                  filterChipSignal.value = "all";
                }}
              >
                {activeChipLabel} <IconClose class="w-3.5 h-3.5 ml-1" />
              </button>
            )}
            {activeFormatLabel && (
              <button
                type="button"
                class="bb-chip"
                aria-pressed="true"
                onClick={() => {
                  formatFilterSignal.value = "all";
                }}
              >
                {activeFormatLabel} <IconClose class="w-3.5 h-3.5 ml-1" />
              </button>
            )}
            {activeShelfName && (
              <button
                type="button"
                class="bb-chip"
                aria-pressed="true"
                onClick={() => {
                  activeShelfIdSignal.value = "";
                }}
              >
                Полка: {activeShelfName} <IconClose class="w-3.5 h-3.5 ml-1" />
              </button>
            )}
            {activeTopicName && (
              <button
                type="button"
                class="bb-chip"
                aria-pressed="true"
                onClick={() => {
                  activeTopicIdSignal.value = "";
                }}
              >
                Тема: {activeTopicName} <IconClose class="w-3.5 h-3.5 ml-1" />
              </button>
            )}
          </div>
        )}

        {subTab === "catalog" ? (
          <CatalogView embedded />
        ) : (
          <>
            {trashMode && (
              <div
                class="flex items-center justify-between gap-3 p-3 rounded-[var(--radius-md)] border"
                style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
              >
                <span class="text-xs" style={{ color: "var(--color-muted)" }}>
                  Книги в корзине. Можно восстановить или удалить навсегда.
                </span>
                <button
                  type="button"
                  class="bb-link-btn shrink-0"
                  onClick={() => {
                    showTrashSignal.value = false;
                    void refreshBooks();
                  }}
                >
                  Все книги
                </button>
              </div>
            )}

            {mode === "cloud" && migratableCount > 0 && !migrationDismissed && (
              <div
                id="migrationBanner"
                class="p-3.5 rounded-[var(--radius-lg)] border flex flex-wrap items-center justify-between gap-3"
                style={{ background: "var(--color-surface)", borderColor: "var(--color-primary)" }}
              >
                <div class="min-w-0 flex-1">
                  <div class="text-xs font-bold">Найдены локальные книги ({migratableCount})</div>
                  <div class="text-xs mt-0.5" style={{ color: "var(--color-muted)" }}>
                    {migrating || "Перенесите книги с этого устройства в ваше облако BookBridge."}
                  </div>
                </div>
                <div class="flex items-center gap-1.5 shrink-0">
                  {!migrating && (
                    <button
                      id="dismissMigrationBtn"
                      type="button"
                      class="bb-pill-btn text-xs"
                      onClick={() => dismissMigrationBanner()}
                    >
                      Скрыть
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={Boolean(migrating)}
                    class="bb-pill-btn bb-pill-btn-primary shrink-0"
                    onClick={() => void migrateLocalBooksToCloud()}
                  >
                    {migrating ? "Перенос…" : "Перенести в облако"}
                  </button>
                </div>
              </div>
            )}

            {uploading && (
              <div
                role="status"
                class="p-3 rounded-[var(--radius-md)] text-xs font-semibold"
                style={{ background: "var(--color-primary-soft)", color: "var(--color-primary-text)" }}
              >
                {uploading}
              </div>
            )}

            {/* Books List / Tiles */}
            <section class="space-y-3">
              {loading ? (
                <div class="py-14 text-center text-sm" style={{ color: "var(--color-muted)" }}>
                  Загружаю библиотеку…
                </div>
              ) : groups.length === 0 ? (
                <div class="space-y-5">
                  <div
                    class="rounded-[var(--radius-lg)] border p-7 text-center space-y-3"
                    style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
                  >
                    <div class="text-base font-bold">
                      {trashMode
                        ? "Корзина пуста"
                        : searchQuerySignal.value.trim()
                          ? "Ничего не нашлось"
                          : "Полка пока пуста"}
                    </div>
                    <p class="text-sm max-w-md mx-auto m-0" style={{ color: "var(--color-muted)" }}>
                      {trashMode
                        ? "Удалённые книги появятся здесь; их можно восстановить в любой момент."
                        : "Добавляйте книги в любом формате — всё открывается и сохраняется офлайн на устройстве."}
                    </p>
                    {!trashMode && (
                      <div class="pt-1 flex flex-wrap justify-center gap-2">
                        <button type="button" class="bb-pill-btn bb-pill-btn-primary" onClick={triggerFilePicker}>
                          + Добавить книгу
                        </button>
                        <button type="button" class="bb-pill-btn" onClick={openCatalogTab}>
                          Открыть каталог
                        </button>
                      </div>
                    )}
                  </div>

                  {!trashMode && !searchQuerySignal.value.trim() && (
                    <section id="starterShelf" class="space-y-2.5">
                      <div class="flex items-center justify-between">
                        <h3 class="m-0 text-sm font-bold tracking-tight">Стартовая классика · начать в 2 клика</h3>
                        <button type="button" class="bb-link-btn" onClick={openCatalogTab}>
                          Все источники →
                        </button>
                      </div>
                      <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-6 gap-x-3.5 gap-y-4">
                        {starterClassics.map((entry) => (
                          <article key={entry.id} class="bb-book-card min-w-0">
                            <button
                              type="button"
                              class="bb-cover-btn"
                              data-starter-book={entry.id}
                              onClick={() => setStarterBook(entry)}
                            >
                              <BookCover
                                book={{
                                  id: entry.id,
                                  sha256: entry.id,
                                  title: entry.title,
                                  author: entry.author,
                                  name: entry.title,
                                  format: entry.format,
                                  progress: 0,
                                  hasCover: false,
                                }}
                                imageUrl={entry.coverUrl}
                              />
                              <div class="mt-1.5 min-w-0">
                                <div class="text-xs font-semibold leading-snug line-clamp-2 break-words" style={{ color: "var(--color-ink)" }}>
                                  {entry.title}
                                </div>
                                <div class="text-[11px] truncate mt-0.5" style={{ color: "var(--color-muted)" }}>
                                  {entry.author}
                                </div>
                              </div>
                            </button>
                          </article>
                        ))}
                      </div>
                    </section>
                  )}
                </div>
              ) : viewMode === "tiles" || viewMode === "compact" ? (
                <div
                  id="libraryList"
                  class={
                    viewMode === "compact"
                      ? "grid grid-cols-3 sm:grid-cols-5 md:grid-cols-6 lg:grid-cols-8 gap-x-2.5 gap-y-3.5"
                      : "grid grid-cols-2 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 gap-x-3.5 gap-y-5"
                  }
                >
                  {groups.map((group) => {
                    const book = group.primary;
                    const formatsLabel = [...new Set(group.editions.map((e) => e.format.toUpperCase()))].join(" / ");
                    return (
                      <article key={group.key} class="bb-book-card min-w-0 flex flex-col">
                        <button
                          type="button"
                          class="bb-cover-btn"
                          onClick={() => void openBookInReader(book)}
                        >
                          <BookCover book={book} compact={viewMode === "compact"} />
                        </button>
                        <div class={viewMode === "compact" ? "mt-1 flex items-start gap-0.5 min-w-0" : "mt-2 flex items-start gap-1 min-w-0"}>
                          <button
                            type="button"
                            class="bb-cover-btn flex-1 min-w-0"
                            onClick={() => void openBookInReader(book)}
                          >
                            {viewMode === "compact" ? (
                              <div class="min-w-0 text-[11px] font-medium line-clamp-2 break-words" style={{ color: "var(--color-ink)" }}>
                                {book.title || book.name}
                              </div>
                            ) : (
                              <div class="min-w-0">
                                <div class="text-xs sm:text-sm font-semibold leading-snug line-clamp-2 break-words" style={{ color: "var(--color-ink)" }}>
                                  {book.title || book.name}
                                </div>
                                {book.author && (
                                  <div class="text-[11px] truncate mt-0.5" style={{ color: "var(--color-muted)" }}>
                                    {book.author}
                                  </div>
                                )}
                                <div class="text-[11px] font-medium truncate mt-0.5 tabular-nums flex items-center gap-1" style={{ color: "var(--color-muted)" }}>
                                  <span
                                    class={group.editions.length > 1 ? "font-bold" : ""}
                                    style={group.editions.length > 1 ? { color: "var(--color-primary-text)" } : undefined}
                                  >
                                    {formatsLabel}
                                  </span>
                                  {group.editions.length === 1 && book.progress ? (
                                    <span>· {Math.round(book.progress * 100)}%</span>
                                  ) : null}
                                </div>
                              </div>
                            )}
                          </button>
                          <button
                            type="button"
                            class="bb-circle-btn bb-circle-btn-ghost shrink-0 -mr-2 -mt-1.5"
                            aria-label={`Управление: ${book.title}`}
                            onClick={() => {
                              activeSheetSignal.value = { type: "book", book, editions: group.editions };
                            }}
                          >
                            <IconMore class="w-4 h-4" />
                          </button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              ) : (
                <div
                  id="libraryList"
                  class="rounded-[var(--radius-lg)] border overflow-hidden divide-y"
                  style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
                >
                  {groups.map((group) => {
                    const book = group.primary;
                    const pct = Math.round((book.progress || 0) * 100);
                    const multi = group.editions.length > 1;
                    return (
                      <div key={group.key} class="flex items-center">
                        <button
                          type="button"
                          class="bb-list-row-btn flex-1 min-w-0"
                          onClick={() => void openBookInReader(book)}
                        >
                          <div class="w-12 shrink-0">
                            <BookCover book={book} mini />
                          </div>
                          <div class="min-w-0 flex-1 space-y-1">
                            <div class="text-sm font-semibold leading-snug line-clamp-2 break-words">
                              {book.title || book.name}
                            </div>
                            <div class="text-xs italic tabular-nums flex flex-wrap items-center gap-x-1.5 gap-y-1 min-w-0" style={{ color: "var(--color-muted)" }}>
                              {book.author ? <span class="truncate max-w-full">{multi ? book.author : `${book.author} ·`}</span> : null}
                              {multi ? (
                                group.editions.map((ed) => (
                                  <span
                                    key={ed.id}
                                    class="not-italic inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold uppercase shrink-0"
                                    style={{
                                      background: "var(--color-primary-soft)",
                                      color: "var(--color-primary-text)",
                                    }}
                                  >
                                    {ed.format}
                                  </span>
                                ))
                              ) : (
                                <span class="truncate">
                                  {[book.format.toUpperCase(), formatFileSize(book.sizeBytes)].filter(Boolean).join(" · ")}
                                </span>
                              )}
                            </div>
                            <div class="h-1 rounded-full overflow-hidden" style={{ background: "color-mix(in srgb, var(--color-muted) 16%, transparent)" }}>
                              <div class="h-full rounded-full" style={{ width: `${pct}%`, background: "var(--color-primary)" }} />
                            </div>
                          </div>
                        </button>
                        <button
                          type="button"
                          class="bb-circle-btn bb-circle-btn-ghost mr-1 shrink-0"
                          aria-label={`Управление: ${book.title}`}
                          onClick={() => {
                            activeSheetSignal.value = { type: "book", book, editions: group.editions };
                          }}
                        >
                          <IconMore class="w-4 h-4" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Bottom "Как загружать книги" Pill (Target Image 2) */}
              {!trashMode && (
                <div class="pt-2 flex justify-center">
                  <button
                    id="howToLoadBooksBtn"
                    type="button"
                    class="bb-pill-btn bb-pill-btn-soft"
                    onClick={() => {
                      activeSheetSignal.value = { type: "add" };
                    }}
                  >
                    Как загружать книги
                  </button>
                </div>
              )}
            </section>
          </>
        )}
      </div>

      {/* Desktop-only Drag & Drop Overlay (never takes space on phone) */}
      {dragging && (
        <div
          class="fixed inset-0 z-50 flex items-center justify-center p-6 pointer-events-none"
          style={{ background: "var(--color-backdrop)" }}
        >
          <div
            class="w-full max-w-md rounded-[var(--radius-lg)] border-2 border-dashed p-8 text-center shadow-2xl"
            style={{
              background: "var(--color-surface)",
              borderColor: "var(--color-primary)",
              color: "var(--color-ink)",
            }}
          >
            <div class="text-base font-bold">Отпустите файлы, чтобы добавить в библиотеку</div>
            <div class="text-xs mt-1" style={{ color: "var(--color-muted)" }}>
              {FORMAT_FILTERS.map((f) => f.label).join(" · ")}
            </div>
          </div>
        </div>
      )}

      {/* Messenger-style Floating Action Button (+) bottom-right — single Add trigger, zero duplicates */}
      {subTab === "books" && !trashMode && (
        <button
          id="libraryAdd"
          type="button"
          class="bb-fab"
          title="Добавить книгу"
          aria-label="Добавить книгу"
          onClick={() => {
            activeSheetSignal.value = { type: "add" };
          }}
        >
          <IconPlus class="w-6 h-6" />
        </button>
      )}

      <LibrarySheets onPickFile={triggerFilePicker} />
      <CatalogBookSheet entry={starterBook} onClose={() => setStarterBook(null)} />
    </div>
  );
}
