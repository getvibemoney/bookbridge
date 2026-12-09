import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { getStarterCatalogBooks } from "../adapters/catalog/registry";
import type { CatalogBookEntry } from "../adapters/catalog/types";
import { BOOKBRIDGE_CONFIG } from "../generated/ssot";
import {
  ACCEPTED_FILE_EXTENSIONS,
  FORMAT_FILTERS,
  activeSheetSignal,
  activeTabSignal,
  continueReadingSignal,
  filterChipSignal,
  filteredBooksSignal,
  formatFilterSignal,
  loadingBooksSignal,
  migratableLocalBooksSignal,
  migrateLocalBooksToCloud,
  migratingSignal,
  modeSignal,
  openBookInReader,
  refreshBooks,
  searchQuerySignal,
  showTrashSignal,
  syncStatusSignal,
  uploadingSignal,
  uploadFilesToLibrary,
  userSignal,
  viewModeSignal,
  type FilterChip,
} from "../state/store";
import { BookCover } from "./BookCover";
import { CatalogBookSheet } from "./CatalogView";
import { IconMore, IconPlus, IconSearch, IconUser } from "./Icons";
import { LibrarySheets } from "./LibrarySheets";

export function LibraryView(): JSX.Element {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [starterBook, setStarterBook] = useState<CatalogBookEntry | null>(null);
  const starterClassics = getStarterCatalogBooks();

  const books = filteredBooksSignal.value;
  const continueList = continueReadingSignal.value;
  const viewMode = viewModeSignal.value;
  const trashMode = showTrashSignal.value;
  const mode = modeSignal.value;
  const user = userSignal.value;
  const syncStatus = syncStatusSignal.value;
  const loading = loadingBooksSignal.value;
  const uploading = uploadingSignal.value;
  const migratableCount = migratableLocalBooksSignal.value;
  const migrating = migratingSignal.value;

  const chips = BOOKBRIDGE_CONFIG.ui.library.filters;

  const triggerFilePicker = () => {
    fileInputRef.current?.click();
  };

  useEffect(() => {
    let dragDepth = 0;
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types || []).includes("Files");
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

  const userInitials = user?.name
    ? user.name
        .trim()
        .split(/\s+/)
        .slice(0, 2)
        .map((w) => w[0]?.toUpperCase() || "")
        .join("")
    : "";

  return (
    <div class="pb-24 lg:pb-10">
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

      {/* Sticky Compact Apple Books Header (< 90px) */}
      <header
        class="sticky top-0 z-20 glass-bar px-4 lg:px-8 pt-[max(0.65rem,env(safe-area-inset-top,0px))] pb-2.5 border-b flex items-center justify-between gap-2"
        style={{ borderColor: "var(--color-border)" }}
      >
        <div class="flex items-center gap-1.5 sm:gap-2 min-w-0">
          <h1 id="libraryTitle" class="m-0 text-[19px] sm:text-2xl font-bold tracking-tight leading-none whitespace-nowrap">
            {trashMode ? "Корзина" : "Библиотека"}
          </h1>
          <span
            id="syncPill"
            data-state={syncStatus.state}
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
            <span class="bb-show-compact">{mode === "cloud" ? "Облако" : "Офлайн"}</span>
          </span>
        </div>

        <div class="flex items-center gap-1 sm:gap-1.5 shrink-0">
          <button
            id="libraryAdd"
            type="button"
            class="bb-circle-btn bb-circle-btn-primary"
            title="Добавить книгу"
            aria-label="Добавить книгу"
            onClick={() => {
              activeSheetSignal.value = { type: "add" };
            }}
          >
            <IconPlus />
          </button>
          <button
            id="libraryMenuBtn"
            type="button"
            class="bb-circle-btn bb-circle-btn-subtle"
            title="Вид и сортировка"
            aria-label="Вид и сортировка"
            onClick={() => {
              activeSheetSignal.value = { type: "menu" };
            }}
          >
            <IconMore />
          </button>
          <a
            id="accountLink"
            href="/cabinet"
            class="bb-circle-btn text-xs font-bold no-underline"
            title={user ? `${user.name} (${user.email})` : "Войти в облако"}
            aria-label={user ? "Кабинет" : "Войти в облако"}
          >
            {userInitials || <IconUser />}
          </a>
        </div>
      </header>

      <div class="max-w-6xl mx-auto px-4 lg:px-8 pt-3 space-y-4">
        {/* Clean 1-row iOS Search + Horizontal Filter Chips */}
        <div class="space-y-2.5">
          <div class="relative flex items-center">
            <span class="absolute left-3 pointer-events-none" style={{ color: "var(--color-muted)" }}>
              <IconSearch />
            </span>
            <input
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

          {!trashMode ? (
            <div class="space-y-1.5">
              <div class="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5" role="tablist" aria-label="Фильтр книг">
                {chips.map((chip) => {
                  const active = filterChipSignal.value === chip.id;
                  return (
                    <button
                      key={chip.id}
                      type="button"
                      role="tab"
                      class="bb-chip"
                      aria-pressed={active}
                      onClick={() => {
                        filterChipSignal.value = chip.id as FilterChip;
                      }}
                    >
                      {chip.label}
                    </button>
                  );
                })}
              </div>
              <div id="libraryFormatFilters" class="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5" role="group" aria-label="Фильтр по формату">
                <button
                  type="button"
                  class="bb-chip"
                  data-format-filter="all"
                  aria-pressed={formatFilterSignal.value === "all"}
                  onClick={() => {
                    formatFilterSignal.value = "all";
                  }}
                >
                  Все форматы
                </button>
                {FORMAT_FILTERS.map((fmt) => (
                  <button
                    key={fmt.id}
                    type="button"
                    class="bb-chip"
                    data-format-filter={fmt.id}
                    aria-pressed={formatFilterSignal.value === fmt.id}
                    onClick={() => {
                      formatFilterSignal.value = fmt.id;
                    }}
                  >
                    {fmt.label}
                  </button>
                ))}
              </div>
            </div>
          ) : (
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
        </div>

        {/* Non-blocking Local-First Info or Cloud Migration Banner */}
        {mode === "local" && !trashMode && (
          <div
            id="localBanner"
            class="p-3.5 rounded-[var(--radius-lg)] border flex items-center justify-between gap-3"
            style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
          >
            <div class="min-w-0">
              <div class="text-xs font-bold">Локальная PWA · 100% бесплатно и офлайн</div>
              <div class="text-xs mt-0.5 leading-snug" style={{ color: "var(--color-muted)" }}>
                Книги и заметки хранятся в OPFS вашего браузера. Подключите облако, когда нужна синхронизация.
              </div>
            </div>
            <a href="/cabinet" class="bb-pill-btn bb-pill-btn-soft shrink-0 no-underline">
              Облако
            </a>
          </div>
        )}

        {mode === "cloud" && migratableCount > 0 && (
          <div
            class="p-3.5 rounded-[var(--radius-lg)] border flex flex-wrap items-center justify-between gap-3"
            style={{ background: "var(--color-surface)", borderColor: "var(--color-primary)" }}
          >
            <div class="min-w-0">
              <div class="text-xs font-bold">
                Найдены локальные книги ({migratableCount})
              </div>
              <div class="text-xs mt-0.5" style={{ color: "var(--color-muted)" }}>
                {migrating || "Перенесите книги из локального хранилища браузера в ваш облачный аккаунт R2."}
              </div>
            </div>
            <button
              type="button"
              disabled={Boolean(migrating)}
              class="bb-pill-btn bb-pill-btn-primary shrink-0"
              onClick={() => void migrateLocalBooksToCloud()}
            >
              {migrating ? "Перенос…" : "Перенести в облако"}
            </button>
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

        {/* Continue Reading Carousel */}
        {continueList.length > 0 && !searchQuerySignal.value.trim() && (
          <section id="libraryContinue" class="space-y-2.5">
            <div class="flex items-center justify-between">
              <h2 class="m-0 text-base font-bold tracking-tight">Сейчас читаете</h2>
              <span class="text-xs" style={{ color: "var(--color-muted)" }}>
                {continueList.length}
              </span>
            </div>
            <div class="flex gap-3 overflow-x-auto no-scrollbar pb-1 snap-x">
              {continueList.map((book) => (
                <button
                  key={book.id}
                  type="button"
                  class="bb-book-card bb-cover-btn shrink-0 w-28 sm:w-32 snap-start"
                  onClick={() => void openBookInReader(book)}
                >
                  <BookCover book={book} compact />
                  <span class="text-xs font-semibold line-clamp-2 mt-1.5 leading-tight">{book.title}</span>
                  <span class="text-[11px] truncate mt-0.5" style={{ color: "var(--color-muted)" }}>
                    {Math.round((book.progress || 0) * 100)}%
                  </span>
                </button>
              ))}
            </div>
          </section>
        )}

        {/* Shelf Grid / List */}
        <section class="space-y-3">
          <div class="flex items-center justify-between">
            <h2 class="m-0 text-base font-bold tracking-tight">
              {trashMode ? "Удалённые книги" : "Все книги"}
              {!loading && books.length > 0 ? ` · ${books.length}` : ""}
            </h2>
            <button
              type="button"
              class="bb-link-btn"
              onClick={() => {
                activeTabSignal.value = "catalog";
              }}
            >
              Каталог →
            </button>
          </div>

          {loading ? (
            <div class="py-14 text-center text-sm" style={{ color: "var(--color-muted)" }}>
              Загружаю библиотеку…
            </div>
          ) : books.length === 0 ? (
            <div class="space-y-5">
              <div
                class="rounded-[var(--radius-lg)] border p-8 text-center space-y-3"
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
                    : "Добавляйте книги в любом популярном формате — всё открывается и сохраняется офлайн на вашем устройстве."}
                </p>
                {!trashMode && (
                  <div id="formatShowcase" class="flex flex-wrap justify-center gap-1.5 max-w-lg mx-auto">
                    {FORMAT_FILTERS.map((fmt) => (
                      <span
                        key={fmt.id}
                        class="px-2 py-0.5 rounded-full text-[11px] font-semibold"
                        style={{
                          background: "color-mix(in srgb, var(--color-muted) 12%, transparent)",
                          color: "var(--color-muted)",
                        }}
                      >
                        {fmt.label}
                      </span>
                    ))}
                  </div>
                )}
                {!trashMode && (
                  <div class="pt-1 flex flex-wrap justify-center gap-2">
                    <button type="button" class="bb-pill-btn bb-pill-btn-primary" onClick={triggerFilePicker}>
                      + Добавить книгу
                    </button>
                    <button
                      type="button"
                      class="bb-pill-btn"
                      onClick={() => {
                        activeTabSignal.value = "catalog";
                      }}
                    >
                      Открыть каталог
                    </button>
                  </div>
                )}
              </div>

              {!trashMode && !searchQuerySignal.value.trim() && (
                <section id="starterShelf" class="space-y-2.5">
                  <div class="flex items-center justify-between">
                    <h3 class="m-0 text-sm font-bold tracking-tight">Стартовая классика · начать в 2 клика</h3>
                    <button
                      type="button"
                      class="bb-link-btn"
                      onClick={() => {
                        activeTabSignal.value = "catalog";
                      }}
                    >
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
          ) : viewMode === "tiles" ? (
            <div
              id="libraryList"
              class="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 gap-x-3.5 gap-y-5"
            >
              {books.map((book) => (
                <article key={book.id} class="bb-book-card relative min-w-0">
                  <button
                    type="button"
                    class="bb-cover-btn"
                    onClick={() => void openBookInReader(book)}
                  >
                    <BookCover book={book} />
                    <div class="mt-2 pr-9 min-w-0">
                      <div class="text-xs sm:text-sm font-semibold leading-snug line-clamp-2 break-words" style={{ color: "var(--color-ink)" }}>
                        {book.title || book.name}
                      </div>
                      <div class="text-[11px] truncate mt-0.5" style={{ color: "var(--color-muted)" }}>
                        {book.author || book.format.toUpperCase()}
                      </div>
                    </div>
                  </button>
                  <button
                    type="button"
                    class="bb-circle-btn bb-circle-btn-ghost absolute right-[-6px] bottom-[-6px]"
                    aria-label={`Управление: ${book.title}`}
                    onClick={() => {
                      activeSheetSignal.value = { type: "book", book };
                    }}
                  >
                    <IconMore class="w-4 h-4" />
                  </button>
                </article>
              ))}
            </div>
          ) : (
            <div
              id="libraryList"
              class="rounded-[var(--radius-lg)] border overflow-hidden divide-y"
              style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
            >
              {books.map((book) => {
                const pct = Math.round((book.progress || 0) * 100);
                return (
                  <div key={book.id} class="flex items-center">
                    <button
                      type="button"
                      class="bb-list-row-btn flex-1 min-w-0"
                      onClick={() => void openBookInReader(book)}
                    >
                      <div class="w-10 shrink-0">
                        <BookCover book={book} mini />
                      </div>
                      <div class="min-w-0 flex-1">
                        <div class="text-sm font-semibold truncate">{book.title || book.name}</div>
                        <div class="text-xs truncate mt-0.5" style={{ color: "var(--color-muted)" }}>
                          {[book.author, book.format.toUpperCase(), pct > 0 ? `${pct}%` : ""].filter(Boolean).join(" · ")}
                        </div>
                      </div>
                    </button>
                    <button
                      type="button"
                      class="bb-circle-btn bb-circle-btn-ghost mr-1"
                      aria-label={`Управление: ${book.title}`}
                      onClick={() => {
                        activeSheetSignal.value = { type: "book", book };
                      }}
                    >
                      <IconMore class="w-4 h-4" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Subtle AGPL-3.0 Source Link for Mobile/Tablet (Sidebar has it on Desktop) */}
        <footer class="bb-mobile-only pt-4 pb-2 text-center text-xs" style={{ color: "var(--color-muted)" }}>
          <span>BookBridge · </span>
          <a
            href="https://github.com/getvibemoney/bookbridge"
            target="_blank"
            rel="noopener noreferrer"
            style={{ color: "var(--color-primary-text)" }}
          >
            AGPL-3.0 · Открытый исходный код
          </a>
        </footer>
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

      <LibrarySheets onPickFile={triggerFilePicker} />
      <CatalogBookSheet entry={starterBook} onClose={() => setStarterBook(null)} />
    </div>
  );
}
