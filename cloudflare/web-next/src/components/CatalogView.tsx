import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import { listOpdsFeeds, removeOpdsFeed, saveOpdsFeed } from "../adapters/catalog/opds-universal";
import {
  getAllCatalogAdapters,
  getCatalogAdapter,
  getEnabledAdapterIds,
  getStarterCatalogBooks,
  setAdapterEnabled,
} from "../adapters/catalog/registry";
import type { CatalogBookEntry, CustomOpdsFeed } from "../adapters/catalog/types";
import { activeTabSignal, importCatalogBook, importingCatalogIdSignal, showToast } from "../state/store";
import { BookCover } from "./BookCover";
import { BottomSheet } from "./BottomSheet";
import { IconCheck, IconPlus, IconSearch } from "./Icons";

const LANG_FILTERS = [
  { id: "all", label: "Все языки" },
  { id: "ru", label: "Русский" },
  { id: "en", label: "English" },
  { id: "de", label: "Deutsch" },
  { id: "fr", label: "Français" },
  { id: "es", label: "Español" },
] as const;

export function CatalogBookSheet({
  entry,
  onClose,
}: {
  entry: CatalogBookEntry | null;
  onClose: () => void;
}): JSX.Element | null {
  const importingId = importingCatalogIdSignal.value;
  if (!entry) return null;
  const busy = importingId === entry.id;

  const runImport = async (openImmediately: boolean) => {
    const book = await importCatalogBook(entry, openImmediately);
    if (book) onClose();
  };

  return (
    <BottomSheet open title="Книга из каталога" onClose={onClose}>
      <div class="flex gap-4 items-start">
        <div class="w-24 shrink-0">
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
            compact
          />
        </div>
        <div class="min-w-0 flex-1 space-y-1.5">
          <h3 class="m-0 text-base font-bold leading-snug break-words">{entry.title}</h3>
          {entry.author && (
            <div class="text-sm" style={{ color: "var(--color-muted)" }}>
              {entry.author}
            </div>
          )}
          <div class="flex flex-wrap gap-1.5 pt-0.5">
            <span
              class="px-2 py-0.5 rounded-full text-[11px] font-semibold uppercase"
              style={{ background: "var(--color-primary-soft)", color: "var(--color-primary-text)" }}
            >
              {entry.format}
            </span>
            {entry.lang && (
              <span
                class="px-2 py-0.5 rounded-full text-[11px] font-semibold uppercase"
                style={{
                  background: "color-mix(in srgb, var(--color-muted) 12%, transparent)",
                  color: "var(--color-muted)",
                }}
              >
                {entry.lang}
              </span>
            )}
            {entry.sourceLabel && (
              <span
                class="px-2 py-0.5 rounded-full text-[11px] font-semibold"
                style={{
                  background: "color-mix(in srgb, var(--color-muted) 12%, transparent)",
                  color: "var(--color-muted)",
                }}
              >
                {entry.sourceLabel}
              </span>
            )}
          </div>
        </div>
      </div>

      {entry.summary && (
        <p class="m-0 text-xs leading-relaxed line-clamp-5" style={{ color: "var(--color-muted)" }}>
          {entry.summary}
        </p>
      )}

      {entry.license && (
        <div class="text-[11px]" style={{ color: "var(--color-muted)" }}>
          Лицензия: {entry.license}
        </div>
      )}

      <div class="space-y-2 pt-1">
        <button
          id="catalogImportRead"
          type="button"
          disabled={Boolean(importingId)}
          class="bb-pill-btn bb-pill-btn-primary w-full"
          onClick={() => void runImport(true)}
        >
          {busy ? "Загружаю книгу…" : "Добавить и читать"}
        </button>
        <button
          id="catalogImportShelf"
          type="button"
          disabled={Boolean(importingId)}
          class="bb-pill-btn w-full"
          onClick={() => void runImport(false)}
        >
          Добавить на полку
        </button>
      </div>
    </BottomSheet>
  );
}

export function CatalogView(): JSX.Element {
  const allAdapters = getAllCatalogAdapters();
  const [enabledIds, setEnabledIds] = useState<Set<string>>(
    () => new Set(allAdapters.filter((a) => a.enabledByDefault).map((a) => a.id)),
  );
  const [sourceId, setSourceId] = useState<string>("featured");
  const [langFilter, setLangFilter] = useState<string>("all");
  const [queryInput, setQueryInput] = useState<string>("");
  const [activeQuery, setActiveQuery] = useState<string>("");
  const [entries, setEntries] = useState<CatalogBookEntry[]>(() => getStarterCatalogBooks());
  const [loading, setLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>("");
  const [selectedBook, setSelectedBook] = useState<CatalogBookEntry | null>(null);
  const [sourcesOpen, setSourcesOpen] = useState<boolean>(false);

  const [opdsFeeds, setOpdsFeeds] = useState<CustomOpdsFeed[]>([]);
  const [selectedFeedId, setSelectedFeedId] = useState<string>("");
  const [opdsLabel, setOpdsLabel] = useState<string>("");
  const [opdsUrl, setOpdsUrl] = useState<string>("");
  const [opdsUser, setOpdsUser] = useState<string>("");
  const [opdsPass, setOpdsPass] = useState<string>("");

  const refreshOpdsFeeds = async () => {
    const list = await listOpdsFeeds();
    setOpdsFeeds(list);
    if (list.length > 0 && (!selectedFeedId || !list.some((f) => f.id === selectedFeedId))) {
      setSelectedFeedId(list[0].id);
    } else if (list.length === 0) {
      setSelectedFeedId("");
    }
    return list;
  };

  useEffect(() => {
    void getEnabledAdapterIds().then(setEnabledIds).catch(() => {});
    void refreshOpdsFeeds().catch(() => {});
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      setErrorMsg("");
      if (sourceId === "featured") {
        const starters = getStarterCatalogBooks().filter(
          (b) => enabledIds.has(b.adapterId) && (langFilter === "all" || b.lang === langFilter),
        );
        if (!activeQuery.trim()) {
          setEntries(starters);
          setLoading(false);
          return;
        }
        // Search across enabled network adapters (excluding OPDS unless feeds exist)
        setLoading(true);
        const searchTargets = allAdapters.filter(
          (a) => enabledIds.has(a.id) && (a.id !== "opds" || opdsFeeds.length > 0),
        );
        const settled = await Promise.allSettled(
          searchTargets.map((a) =>
            a.search(activeQuery, {
              lang: langFilter,
              feedId: selectedFeedId || undefined,
              signal: controller.signal,
            }),
          ),
        );
        if (controller.signal.aborted) return;
        const merged: CatalogBookEntry[] = [];
        const errors: string[] = [];
        for (const res of settled) {
          if (res.status === "fulfilled") merged.push(...res.value);
          else errors.push(res.reason instanceof Error ? res.reason.message : String(res.reason));
        }
        setEntries(merged);
        if (!merged.length && errors.length) setErrorMsg(errors[0]);
        setLoading(false);
        return;
      }

      const adapter = getCatalogAdapter(sourceId);
      if (!adapter) return;
      if (adapter.id === "opds" && opdsFeeds.length === 0) {
        setEntries([]);
        setLoading(false);
        return;
      }

      setLoading(true);
      try {
        const opts = {
          lang: langFilter,
          feedId: selectedFeedId || undefined,
          signal: controller.signal,
        };
        const items = activeQuery.trim()
          ? await adapter.search(activeQuery, opts)
          : await adapter.browseFeatured(opts);
        if (controller.signal.aborted) return;
        setEntries(items);
      } catch (err) {
        if (controller.signal.aborted) return;
        setEntries([]);
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };

    void load();
    return () => controller.abort();
  }, [sourceId, langFilter, activeQuery, enabledIds, selectedFeedId, opdsFeeds.length]);

  const onSubmitSearch = (e: Event) => {
    e.preventDefault();
    setActiveQuery(queryInput.trim());
  };

  const handleAddOpdsFeed = async (e: Event) => {
    e.preventDefault();
    const raw = opdsUrl.trim();
    if (!raw) return;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        showToast("Укажите корректный URL (https:// или локальный http://).");
        return;
      }
      const created = await saveOpdsFeed({
        label: opdsLabel.trim() || parsed.hostname,
        url: parsed.toString(),
        username: opdsUser.trim() || undefined,
        password: opdsPass || undefined,
      });
      setOpdsLabel("");
      setOpdsUrl("");
      setOpdsUser("");
      setOpdsPass("");
      await refreshOpdsFeeds();
      setSelectedFeedId(created.id);
      setSourceId("opds");
      setSourcesOpen(false);
      showToast(`Подключён OPDS-каталог «${created.label}»`);
    } catch {
      showToast("Некорректный адрес OPDS-ленты.");
    }
  };

  const toggleAdapter = async (id: string) => {
    const next = await setAdapterEnabled(id, !enabledIds.has(id));
    setEnabledIds(next);
    if (sourceId === id && !next.has(id)) {
      setSourceId("featured");
    }
  };

  const enabledAdapters = allAdapters.filter((a) => enabledIds.has(a.id));

  return (
    <div class="pb-24 lg:pb-10">
      <header
        class="sticky top-0 z-20 glass-bar px-4 lg:px-8 pt-[max(0.65rem,env(safe-area-inset-top,0px))] pb-2.5 border-b flex items-center justify-between gap-2"
        style={{ borderColor: "var(--color-border)" }}
      >
        <div class="min-w-0">
          <h1 class="m-0 text-[22px] sm:text-2xl font-bold tracking-tight leading-none">Каталог</h1>
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          <button
            id="catalogSourcesBtn"
            type="button"
            class="bb-pill-btn bb-pill-btn-soft"
            onClick={() => setSourcesOpen(true)}
          >
            Источники
          </button>
          <button
            type="button"
            class="bb-pill-btn"
            onClick={() => {
              activeTabSignal.value = "library";
            }}
          >
            К полке
          </button>
        </div>
      </header>

      <div class="max-w-6xl mx-auto px-4 lg:px-8 pt-3 space-y-3.5">
        {/* 1-row Search Bar */}
        <form class="flex gap-2" onSubmit={onSubmitSearch}>
          <div class="relative flex-1 flex items-center min-w-0">
            <span class="absolute left-3 pointer-events-none" style={{ color: "var(--color-muted)" }}>
              <IconSearch />
            </span>
            <input
              id="catalogSearch"
              type="search"
              class="bb-search-input"
              placeholder="Поиск классики по названию или автору…"
              aria-label="Поиск по каталогу"
              value={queryInput}
              onInput={(e) => {
                const v = (e.target as HTMLInputElement).value;
                setQueryInput(v);
                if (!v.trim()) setActiveQuery("");
              }}
            />
          </div>
          <button id="catalogSearchSubmit" type="submit" class="bb-pill-btn bb-pill-btn-primary shrink-0">
            Найти
          </button>
        </form>

        {/* Source Chips */}
        <div class="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5" role="tablist" aria-label="Библиотеки">
          <button
            type="button"
            role="tab"
            data-catalog-source="featured"
            class="bb-chip"
            aria-pressed={sourceId === "featured"}
            onClick={() => setSourceId("featured")}
          >
            Стартовая классика
          </button>
          {enabledAdapters.map((a) => (
            <button
              key={a.id}
              type="button"
              role="tab"
              data-catalog-source={a.id}
              class="bb-chip"
              aria-pressed={sourceId === a.id}
              onClick={() => setSourceId(a.id)}
            >
              {a.label}
            </button>
          ))}
        </div>

        {/* Language Filter Chips */}
        <div class="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5" role="group" aria-label="Язык книг">
          {LANG_FILTERS.map((l) => (
            <button
              key={l.id}
              type="button"
              class="bb-chip"
              aria-pressed={langFilter === l.id}
              onClick={() => setLangFilter(l.id)}
            >
              {l.label}
            </button>
          ))}
        </div>

        {/* Custom OPDS Feed Switcher / Setup */}
        {sourceId === "opds" && (
          <div
            class="p-3.5 rounded-[var(--radius-lg)] border space-y-2.5"
            style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
          >
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="text-xs font-bold">Личные OPDS 1.2 / 2.0 библиотеки</div>
              <button
                id="catalogAddOpdsBtn"
                type="button"
                class="bb-pill-btn bb-pill-btn-soft"
                onClick={() => setSourcesOpen(true)}
              >
                <IconPlus class="w-4 h-4" />
                <span>Подключить OPDS</span>
              </button>
            </div>
            {opdsFeeds.length > 0 ? (
              <div class="flex flex-wrap gap-1.5">
                {opdsFeeds.map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    class="bb-chip"
                    aria-pressed={selectedFeedId === f.id}
                    onClick={() => setSelectedFeedId(f.id)}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            ) : (
              <p class="m-0 text-xs leading-relaxed" style={{ color: "var(--color-muted)" }}>
                Подключите ваш Calibre, Calibre-Web, Kavita или Komga сервер по URL OPDS-ленты. Данные доступа хранятся только локально в браузере.
              </p>
            )}
          </div>
        )}

        {/* Loading / Error / Empty / Results */}
        {loading ? (
          <div class="py-12 text-center text-sm" style={{ color: "var(--color-muted)" }}>
            Загружаю каталог…
          </div>
        ) : errorMsg ? (
          <div
            class="p-5 rounded-[var(--radius-lg)] border text-center space-y-2"
            style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
          >
            <div class="text-sm font-bold">Не удалось загрузить каталог</div>
            <p class="m-0 text-xs" style={{ color: "var(--color-muted)" }}>
              {errorMsg}
            </p>
          </div>
        ) : entries.length === 0 ? (
          <div
            class="p-6 rounded-[var(--radius-lg)] border text-center space-y-2"
            style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
          >
            <div class="text-sm font-bold">Ничего не найдено</div>
            <p class="m-0 text-xs" style={{ color: "var(--color-muted)" }}>
              Попробуйте другой запрос, язык или библиотеку.
            </p>
          </div>
        ) : (
          <div
            id="catalogResults"
            class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-x-3.5 gap-y-5"
          >
            {entries.map((entry) => (
              <article key={entry.id} class="bb-book-card min-w-0">
                <button
                  type="button"
                  class="bb-cover-btn"
                  data-catalog-entry={entry.id}
                  onClick={() => setSelectedBook(entry)}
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
                  <div class="mt-2 min-w-0">
                    <div class="text-xs sm:text-sm font-semibold leading-snug line-clamp-2 break-words" style={{ color: "var(--color-ink)" }}>
                      {entry.title}
                    </div>
                    <div class="text-[11px] truncate mt-0.5" style={{ color: "var(--color-muted)" }}>
                      {entry.author || entry.sourceLabel || entry.format.toUpperCase()}
                    </div>
                  </div>
                </button>
              </article>
            ))}
          </div>
        )}
      </div>

      {/* 2-click Book Detail & Import Sheet */}
      <CatalogBookSheet entry={selectedBook} onClose={() => setSelectedBook(null)} />

      {/* Sources & Personal OPDS Management Sheet */}
      <BottomSheet open={sourcesOpen} title="Источники и OPDS" onClose={() => setSourcesOpen(false)}>
        <div class="space-y-2">
          <div class="text-xs font-semibold px-1" style={{ color: "var(--color-muted)" }}>
            Встроенные открытые библиотеки
          </div>
          <div
            class="rounded-[var(--radius-lg)] border overflow-hidden divide-y"
            style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
          >
            {allAdapters.map((a) => {
              const active = enabledIds.has(a.id);
              return (
                <button
                  key={a.id}
                  type="button"
                  class="bb-sheet-row-btn"
                  aria-pressed={active}
                  onClick={() => void toggleAdapter(a.id)}
                >
                  <div class="min-w-0">
                    <div class="text-sm font-semibold">{a.label}</div>
                    <div class="text-xs mt-0.5 line-clamp-2" style={{ color: "var(--color-muted)" }}>
                      {a.description}
                    </div>
                  </div>
                  <span
                    class="w-6 h-6 rounded-full flex items-center justify-center shrink-0"
                    style={{
                      background: active ? "var(--color-primary)" : "color-mix(in srgb, var(--color-muted) 18%, transparent)",
                      color: active ? "var(--color-on-primary)" : "transparent",
                    }}
                  >
                    <IconCheck class="w-3.5 h-3.5" />
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div class="space-y-2">
          <div class="text-xs font-semibold px-1" style={{ color: "var(--color-muted)" }}>
            Подключить свой OPDS 1.2 / 2.0 сервер
          </div>
          <form
            id="opdsAddForm"
            class="p-3.5 rounded-[var(--radius-lg)] border space-y-2.5"
            style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
            onSubmit={handleAddOpdsFeed}
          >
            <input
              id="opdsFeedUrl"
              type="url"
              required
              class="bb-field-input"
              placeholder="https://books.example.com/opds"
              aria-label="URL OPDS-ленты"
              value={opdsUrl}
              onInput={(e) => setOpdsUrl((e.target as HTMLInputElement).value)}
            />
            <input
              id="opdsFeedLabel"
              type="text"
              class="bb-field-input"
              placeholder="Название (например, Calibre дома)"
              aria-label="Название OPDS-каталога"
              value={opdsLabel}
              onInput={(e) => setOpdsLabel((e.target as HTMLInputElement).value)}
            />
            <div class="grid grid-cols-2 gap-2">
              <input
                id="opdsFeedUser"
                type="text"
                class="bb-field-input"
                placeholder="Логин (необязательно)"
                aria-label="Логин OPDS"
                value={opdsUser}
                onInput={(e) => setOpdsUser((e.target as HTMLInputElement).value)}
              />
              <input
                id="opdsFeedPass"
                type="password"
                class="bb-field-input"
                placeholder="Пароль"
                aria-label="Пароль OPDS"
                value={opdsPass}
                onInput={(e) => setOpdsPass((e.target as HTMLInputElement).value)}
              />
            </div>
            <button id="opdsAddSubmit" type="submit" class="bb-pill-btn bb-pill-btn-primary w-full">
              Подключить OPDS
            </button>
          </form>

          {opdsFeeds.length > 0 && (
            <div
              class="rounded-[var(--radius-lg)] border overflow-hidden divide-y"
              style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
            >
              {opdsFeeds.map((f) => (
                <div key={f.id} class="flex items-center justify-between gap-2 px-4 py-2.5">
                  <div class="min-w-0">
                    <div class="text-sm font-semibold truncate">{f.label}</div>
                    <div class="text-xs truncate" style={{ color: "var(--color-muted)" }}>
                      {f.url}
                    </div>
                  </div>
                  <button
                    type="button"
                    class="bb-link-btn shrink-0"
                    style={{ color: "var(--color-danger)" }}
                    onClick={() => void removeOpdsFeed(f.id).then(() => refreshOpdsFeeds())}
                  >
                    Удалить
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </BottomSheet>
    </div>
  );
}
