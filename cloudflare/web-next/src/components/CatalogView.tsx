import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { adapterPageHasMore, deduplicateCatalogEntries, streamFederatedSearch, type ProviderStreamStatus } from "../adapters/catalog/federated-search";
import { listOpdsFeeds, removeOpdsFeed, saveOpdsFeed } from "../adapters/catalog/opds-universal";
import { CATALOG_LANGUAGES } from "../adapters/catalog/languages";
import { loadCatalogBookRamPreview, type RamPreviewResult } from "../adapters/catalog/ram-preview";
import {
  getAllCatalogAdapters,
  getCatalogAdapter,
  getEnabledAdapterIds,
  getStarterCatalogBooks,
  setAdapterEnabled,
} from "../adapters/catalog/registry";
import type { CatalogBookEntry, CatalogSearchField, CustomOpdsFeed } from "../adapters/catalog/types";
import { BOOKBRIDGE_CONFIG } from "../generated/ssot";
import { formatFileSize } from "../lib/format-size";
import { matchesFormatFilter } from "../lib/formats";
import {
  FORMAT_FILTERS,
  activeTabSignal,
  catalogActiveQuerySignal,
  catalogFormatFilterSignal,
  catalogLangFilterSignal,
  catalogQueryInputSignal,
  catalogResultsCacheSignal,
  catalogSearchFieldSignal,
  catalogSelectedFeedIdSignal,
  catalogSourceIdSignal,
  importCatalogBook,
  importingCatalogIdSignal,
  librarySubTabSignal,
  setViewMode,
  showToast,
  viewModeSignal,
  type ViewMode,
} from "../state/store";
import { BookCover } from "./BookCover";
import { BottomSheet } from "./BottomSheet";
import { IconCheck, IconChevronLeft, IconChevronRight, IconPlus, IconSearch } from "./Icons";

const LANG_FILTERS = [
  { id: "all", label: "Все языки" },
  ...CATALOG_LANGUAGES.slice(0, 8).map((l) => ({ id: l.code, label: l.name })),
] as const;

const SEARCH_FIELDS: ReadonlyArray<{ id: CatalogSearchField; label: string }> = [
  { id: "all", label: "Везде" },
  { id: "title", label: "Название" },
  { id: "author", label: "Автор" },
];

function catalogCoverBook(entry: CatalogBookEntry) {
  return {
    id: entry.id,
    sha256: entry.id,
    title: entry.title,
    author: entry.author,
    name: entry.title,
    format: entry.format,
    progress: 0,
    hasCover: false,
  };
}

export function CatalogBookSheet({
  entry,
  onClose,
}: {
  entry: CatalogBookEntry | null;
  onClose: () => void;
}): JSX.Element | null {
  const importingId = importingCatalogIdSignal.value;
  const variants = entry?.variants?.length ? entry.variants : entry ? [{ format: entry.format, adapterId: entry.adapterId, sourceLabel: entry.sourceLabel || entry.adapterId, entry }] : [];
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [previewState, setPreviewState] = useState<{
    loading: boolean;
    error: string;
    result: RamPreviewResult | null;
    pageIdx: number;
  }>({ loading: false, error: "", result: null, pageIdx: 0 });
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    abortRef.current?.abort();
    setSelectedIdx(0);
    setPreviewState({ loading: false, error: "", result: null, pageIdx: 0 });
    return () => abortRef.current?.abort();
  }, [entry?.id]);

  if (!entry) return null;
  const activeVariant = variants[selectedIdx] || variants[0];
  const activeEntry = activeVariant?.entry || entry;
  const busy = importingId === activeEntry.id;

  const startRamPreview = async () => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setPreviewState({ loading: true, error: "", result: null, pageIdx: 0 });
    try {
      const res = await loadCatalogBookRamPreview(activeEntry, ctrl.signal);
      if (ctrl.signal.aborted) return;
      setPreviewState({ loading: false, error: "", result: res, pageIdx: 0 });
    } catch (err) {
      if (ctrl.signal.aborted) return;
      setPreviewState({
        loading: false,
        error: err instanceof Error ? err.message : String(err),
        result: null,
        pageIdx: 0,
      });
    }
  };

  const runImport = async (openImmediately: boolean) => {
    const book = await importCatalogBook(activeEntry, openImmediately, previewState.result?.file);
    if (book) onClose();
  };

  const previewPages = previewState.result?.pages || [];
  const activePreviewPage = previewPages[previewState.pageIdx];

  return (
    <BottomSheet open tall title="Книга из каталога" onClose={onClose}>
      <div class="flex gap-4 items-start">
        <div class="w-24 shrink-0">
          <BookCover
            book={catalogCoverBook(activeEntry)}
            imageUrl={activeEntry.coverUrl || entry.coverUrl}
            compact
          />
        </div>
        <div class="min-w-0 flex-1 space-y-1.5">
          <h3 class="m-0 text-base font-bold leading-snug break-words">{activeEntry.title}</h3>
          {activeEntry.author && (
            <div class="text-sm" style={{ color: "var(--color-muted)" }}>
              {activeEntry.author}
            </div>
          )}
          <div class="flex flex-wrap gap-1.5 pt-0.5">
            <span
              class="px-2 py-0.5 rounded-full text-[11px] font-semibold uppercase"
              style={{ background: "var(--color-primary-soft)", color: "var(--color-primary-text)" }}
            >
              {activeEntry.format}
            </span>
            {activeEntry.lang && (
              <span
                class="px-2 py-0.5 rounded-full text-[11px] font-semibold uppercase"
                style={{
                  background: "color-mix(in srgb, var(--color-muted) 12%, transparent)",
                  color: "var(--color-muted)",
                }}
              >
                {activeEntry.lang}
              </span>
            )}
            {activeEntry.year && (
              <span
                class="px-2 py-0.5 rounded-full text-[11px] font-semibold"
                style={{
                  background: "color-mix(in srgb, var(--color-muted) 12%, transparent)",
                  color: "var(--color-muted)",
                }}
              >
                {activeEntry.year}
              </span>
            )}
            {formatFileSize(activeEntry.sizeBytes || previewState.result?.file.size) && (
              <span
                class="px-2 py-0.5 rounded-full text-[11px] font-semibold tabular-nums"
                style={{
                  background: "color-mix(in srgb, var(--color-muted) 12%, transparent)",
                  color: "var(--color-muted)",
                }}
              >
                {formatFileSize(activeEntry.sizeBytes || previewState.result?.file.size)}
              </span>
            )}
            {(entry.sources?.length ? entry.sources : [activeEntry.sourceLabel]).filter(Boolean).map((src) => (
              <span
                key={src}
                class="px-2 py-0.5 rounded-full text-[11px] font-semibold"
                style={{
                  background: "color-mix(in srgb, var(--color-muted) 12%, transparent)",
                  color: "var(--color-muted)",
                }}
              >
                {src}
              </span>
            ))}
          </div>
        </div>
      </div>

      {variants.length > 1 && (
        <div class="space-y-1.5">
          <div class="text-xs font-semibold" style={{ color: "var(--color-muted)" }}>
            Доступные форматы и источники
          </div>
          <div class="flex flex-wrap gap-1.5">
            {variants.map((v, idx) => (
              <button
                key={`${v.adapterId}-${v.format}-${idx}`}
                type="button"
                class="bb-chip"
                aria-pressed={selectedIdx === idx}
                onClick={() => {
                  setSelectedIdx(idx);
                  setPreviewState({ loading: false, error: "", result: null, pageIdx: 0 });
                }}
              >
                {v.format.toUpperCase()} · {v.sourceLabel}
              </button>
            ))}
          </div>
        </div>
      )}

      {activeEntry.summary && (
        <p class="m-0 text-xs leading-relaxed line-clamp-5" style={{ color: "var(--color-muted)" }}>
          {activeEntry.summary}
        </p>
      )}

      {activeEntry.license && (
        <div class="text-[11px]" style={{ color: "var(--color-muted)" }}>
          Лицензия: {activeEntry.license}
        </div>
      )}

      {/* In-RAM Quick Preview before saving to shelf */}
      <div
        id="catalogRamPreviewBox"
        class="rounded-[var(--radius-md)] border p-3 space-y-2.5"
        style={{ background: "var(--color-background)", borderColor: "var(--color-border)" }}
      >
        <div class="flex items-center justify-between gap-2">
          <span class="text-xs font-semibold">Быстрый просмотр фрагмента</span>
          <button
            id="catalogRamPreviewBtn"
            type="button"
            disabled={previewState.loading || Boolean(importingId)}
            class="bb-link-btn"
            onClick={() => void startRamPreview()}
          >
            {previewState.loading ? "Загружаю…" : previewState.result ? "Обновить" : "Открыть фрагмент"}
          </button>
        </div>

        {previewState.error && (
          <div class="text-xs" style={{ color: "var(--color-danger)" }}>
            {previewState.error}
          </div>
        )}

        {activePreviewPage && (
          <div class="space-y-2">
            {activePreviewPage.type === "image" ? (
              <img
                src={activePreviewPage.content}
                alt={activePreviewPage.label}
                class="w-full max-h-[54dvh] object-contain rounded-[var(--radius-sm)] border mx-auto block"
                style={{ borderColor: "var(--color-border)", background: "var(--color-surface)" }}
              />
            ) : (
              <div
                class="p-3 rounded-[var(--radius-sm)] border text-xs leading-relaxed max-h-[54dvh] overflow-y-auto"
                style={{
                  borderColor: "var(--color-border)",
                  background: "var(--color-surface)",
                  fontFamily: "var(--font-family-book)",
                }}
              >
                {activePreviewPage.content}
              </div>
            )}
            <div class="flex items-center justify-between gap-2 text-[11px]" style={{ color: "var(--color-muted)" }}>
              <span>{activePreviewPage.label}</span>
              {previewPages.length > 1 && (
                <div class="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={previewState.pageIdx <= 0}
                    class="bb-link-btn inline-flex items-center gap-1"
                    onClick={() => setPreviewState((s) => ({ ...s, pageIdx: Math.max(0, s.pageIdx - 1) }))}
                  >
                    <IconChevronLeft class="w-3.5 h-3.5" /> Назад
                  </button>
                  <span>
                    {previewState.pageIdx + 1} / {previewPages.length}
                  </span>
                  <button
                    type="button"
                    disabled={previewState.pageIdx >= previewPages.length - 1}
                    class="bb-link-btn inline-flex items-center gap-1"
                    onClick={() =>
                      setPreviewState((s) => ({ ...s, pageIdx: Math.min(previewPages.length - 1, s.pageIdx + 1) }))
                    }
                  >
                    Вперёд <IconChevronRight class="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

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
          {previewState.result ? "Сохранить на полку (из RAM в 1 клик)" : "Добавить на полку"}
        </button>
      </div>
    </BottomSheet>
  );
}

export function CatalogView({ embedded = false }: { embedded?: boolean } = {}): JSX.Element {
  const allAdapters = getAllCatalogAdapters();
  const [enabledIds, setEnabledIds] = useState<Set<string>>(
    () => new Set(allAdapters.filter((a) => a.enabledByDefault).map((a) => a.id)),
  );
  const sourceId = catalogSourceIdSignal.value;
  const langFilter = catalogLangFilterSignal.value;
  const formatFilter = catalogFormatFilterSignal.value;
  const searchField = catalogSearchFieldSignal.value;
  const queryInput = catalogQueryInputSignal.value;
  const activeQuery = catalogActiveQuerySignal.value;
  const selectedFeedId = catalogSelectedFeedIdSignal.value;
  const viewMode = viewModeSignal.value;

  const setSourceId = (v: string) => { catalogSourceIdSignal.value = v; };
  const setLangFilter = (v: string) => { catalogLangFilterSignal.value = v; };
  const setFormatFilter = (v: string) => { catalogFormatFilterSignal.value = v; };
  const setSearchField = (v: CatalogSearchField) => { catalogSearchFieldSignal.value = v; };
  const setQueryInput = (v: string) => { catalogQueryInputSignal.value = v; };
  const setActiveQuery = (v: string) => { catalogActiveQuerySignal.value = v; };
  const setSelectedFeedId = (v: string) => { catalogSelectedFeedIdSignal.value = v; };

  const [opdsFeeds, setOpdsFeeds] = useState<CustomOpdsFeed[]>([]);
  const cacheKey = JSON.stringify([
    sourceId,
    langFilter,
    formatFilter,
    searchField,
    activeQuery.trim(),
    sourceId === "opds" ? selectedFeedId : "",
    [...enabledIds].sort(),
    opdsFeeds.length,
  ]);
  const initialCache = catalogResultsCacheSignal.peek();
  const initialHit = initialCache?.key === cacheKey ? initialCache : null;

  const [entries, setEntries] = useState<CatalogBookEntry[]>(() => initialHit?.entries ?? getStarterCatalogBooks());
  const [streamStatuses, setStreamStatuses] = useState<ProviderStreamStatus[]>(() => initialHit?.statuses ?? []);
  const [page, setPage] = useState<number>(() => initialHit?.page ?? 1);
  const [hasMore, setHasMore] = useState<boolean>(() => initialHit?.hasMore ?? false);
  const [streaming, setStreaming] = useState<boolean>(false);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(false);
  const exhaustedRef = useRef<string[]>([]);
  const [errorMsg, setErrorMsg] = useState<string>("");
  const [selectedBook, setSelectedBook] = useState<CatalogBookEntry | null>(null);
  const [sourcesOpen, setSourcesOpen] = useState<boolean>(false);
  const [filtersOpen, setFiltersOpen] = useState<boolean>(!embedded);
  const [sortBy, setSortBy] = useState<string>(BOOKBRIDGE_CONFIG.catalog.sorts[0]?.id || "relevance");
  const sentinelRef = useRef<HTMLDivElement>(null);

  const [opdsLabel, setOpdsLabel] = useState<string>("");
  const [opdsUrl, setOpdsUrl] = useState<string>("");
  const [opdsUser, setOpdsUser] = useState<string>("");
  const [opdsPass, setOpdsPass] = useState<string>("");
  const loadAbortRef = useRef<AbortController | null>(null);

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

  const pageSize = BOOKBRIDGE_CONFIG.catalog.federated.page_size ?? 40;

  const runFetch = async (targetPage: number, append: boolean, controller: AbortController, baseEntries: CatalogBookEntry[]) => {
    setErrorMsg("");
    setStreaming(true);
    if (append) setLoadingMore(true);
    else {
      exhaustedRef.current = [];
      setLoading(true);
    }

    const commitCache = (nextEntries: CatalogBookEntry[], nextStatuses: ProviderStreamStatus[], nextHasMore: boolean) => {
      catalogResultsCacheSignal.value = {
        key: cacheKey,
        entries: nextEntries,
        statuses: nextStatuses,
        page: targetPage,
        hasMore: nextHasMore,
      };
    };

    try {
      if (sourceId === "all") {
        const starters = getStarterCatalogBooks().filter(
          (b) =>
            enabledIds.has(b.adapterId) &&
            (langFilter === "all" || b.lang === langFilter) &&
            (formatFilter === "all" || matchesFormatFilter(b.format, formatFilter)),
        );
        if (!activeQuery.trim()) {
          setStreamStatuses([]);
          setEntries(starters);
          setPage(1);
          setHasMore(false);
          setStreaming(false);
          setLoading(false);
          setLoadingMore(false);
          commitCache(starters, [], false);
          return;
        }
        const searchTargets = allAdapters.filter(
          (a) => enabledIds.has(a.id) && (a.id !== "opds" || opdsFeeds.length > 0),
        );
        await streamFederatedSearch(
          searchTargets,
          activeQuery,
          {
            lang: langFilter,
            format: formatFilter,
            searchField,
            // In "all" mode, query every subscribed OPDS feed; keep single-feed filtering strictly for OPDS mode.
            feedId: undefined,
            page: targetPage,
            pageSize,
            existingEntries: append ? baseEntries : [],
            exhaustedAdapterIds: append ? exhaustedRef.current : [],
            signal: controller.signal,
            timeoutMs: BOOKBRIDGE_CONFIG.catalog.federated.adapter_timeout_ms,
          },
          (update) => {
            if (controller.signal.aborted) return;
            setStreamStatuses(update.statuses);
            setEntries(update.entries);
            setPage(update.page);
            setHasMore(update.hasMore);
            exhaustedRef.current = update.exhaustedAdapterIds;
            if (update.entries.length > 0) setLoading(false);
            if (update.done) {
              setStreaming(false);
              setLoading(false);
              setLoadingMore(false);
              commitCache(update.entries, update.statuses, update.hasMore);
              if (update.entries.length === 0) {
                const firstErr = update.statuses.find((s) => s.state === "error")?.error;
                if (firstErr) setErrorMsg(firstErr);
              }
            }
          },
        );
        return;
      }

      const adapter = getCatalogAdapter(sourceId);
      if (!adapter) return;
      if (adapter.id === "opds" && opdsFeeds.length === 0) {
        setStreamStatuses([]);
        setEntries([]);
        setPage(1);
        setHasMore(false);
        setStreaming(false);
        setLoading(false);
        setLoadingMore(false);
        return;
      }

      setStreamStatuses([{ id: adapter.id, label: adapter.label, state: "pending", count: 0 }]);
      const opts = {
        lang: langFilter,
        format: formatFilter,
        searchField,
        feedId: adapter.id === "opds" ? selectedFeedId || undefined : undefined,
        page: targetPage,
        pageSize,
        signal: controller.signal,
      };
      const items = activeQuery.trim()
        ? await adapter.search(activeQuery, opts)
        : await adapter.browseFeatured(opts);
      if (controller.signal.aborted) return;
      const merged = append ? deduplicateCatalogEntries([...baseEntries, ...items]) : items;
      const nextHasMore = adapterPageHasMore(items);
      const nextStatuses: ProviderStreamStatus[] = [
        { id: adapter.id, label: adapter.label, state: "done", count: items.length, hasMore: nextHasMore },
      ];
      setEntries(merged);
      setPage(targetPage);
      setHasMore(nextHasMore);
      setStreamStatuses(nextStatuses);
      commitCache(merged, nextStatuses, nextHasMore);
    } catch (err) {
      if (controller.signal.aborted) return;
      if (!append) setEntries([]);
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(msg);
      setStreamStatuses((prev) =>
        prev.length
          ? prev.map((s) => (s.id === sourceId ? { ...s, state: "error", error: msg } : s))
          : [{ id: sourceId, label: sourceId, state: "error", count: 0, error: msg }],
      );
    } finally {
      if (!controller.signal.aborted) {
        setStreaming(false);
        setLoading(false);
        setLoadingMore(false);
      }
    }
  };

  useEffect(() => {
    const cached = catalogResultsCacheSignal.peek();
    if (cached && cached.key === cacheKey) {
      setEntries(cached.entries);
      setStreamStatuses(cached.statuses);
      setPage(cached.page);
      setHasMore(cached.hasMore);
      setStreaming(false);
      setLoading(false);
      setLoadingMore(false);
      return;
    }
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    void runFetch(1, false, controller, []);
    return () => controller.abort();
  }, [cacheKey]);

  const handleLoadMore = () => {
    if (loading || loadingMore || streaming || !hasMore) return;
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    void runFetch(page + 1, true, controller, entries);
  };

  // Automatic infinite pagination while scrolling (or when user sorts results).
  useEffect(() => {
    if (!hasMore || loading || loadingMore || streaming) return;
    const node = sentinelRef.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (items) => {
        if (items.some((i) => i.isIntersecting)) handleLoadMore();
      },
      { rootMargin: "400px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasMore, loading, loadingMore, streaming, page, entries.length]);

  useEffect(() => {
    if (sortBy !== "relevance" && hasMore && !loading && !loadingMore && !streaming && entries.length < pageSize * 2) {
      handleLoadMore();
    }
  }, [sortBy, hasMore, loading, loadingMore, streaming, entries.length]);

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
      setSourceId("all");
    }
  };

  const enabledAdapters = allAdapters.filter((a) => enabledIds.has(a.id));
  const filteredEntries = entries.filter((item) => {
    if (langFilter !== "all" && item.lang && item.lang.toLowerCase() !== langFilter) return false;
    if (formatFilter === "all") return true;
    const formats = item.variants?.length ? item.variants.map((v) => v.format.toLowerCase()) : [item.format.toLowerCase()];
    return formats.some((f) => matchesFormatFilter(f, formatFilter));
  });
  const visibleEntries =
    sortBy === "relevance"
      ? filteredEntries
      : [...filteredEntries].sort((a, b) => {
          if (sortBy === "title") return a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
          if (sortBy === "author") return (a.author || "").localeCompare(b.author || "", undefined, { sensitivity: "base" });
          if (sortBy === "year") return (b.year || 0) - (a.year || 0);
          return 0;
        });

  const activeFilterCount =
    (sourceId !== "all" ? 1 : 0) +
    (langFilter !== "all" ? 1 : 0) +
    (formatFilter !== "all" ? 1 : 0) +
    (searchField !== "all" ? 1 : 0);

  return (
    <div class={embedded ? "space-y-2.5 pb-[calc(6.5rem+env(safe-area-inset-bottom,0px))] lg:pb-8" : "pb-[calc(6.5rem+env(safe-area-inset-bottom,0px))] lg:pb-10"}>
      {!embedded && (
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
                librarySubTabSignal.value = "books";
              }}
            >
              К полке
            </button>
          </div>
        </header>
      )}

      <div class={embedded ? "space-y-3" : "max-w-6xl mx-auto px-4 lg:px-8 pt-3 space-y-3"}>
        {typeof navigator !== "undefined" && navigator.onLine === false && (
          <div
            class="px-3 py-2 rounded-[var(--radius-md)] text-xs font-medium"
            style={{ background: "var(--color-primary-soft)", color: "var(--color-primary-text)" }}
          >
            Вы офлайн: показана встроенная классика; живой поиск заработает при подключении к сети.
          </div>
        )}
        {/* 1-row Federated Search Bar + Compact Source/Filter Buttons */}
        <form class="flex flex-wrap sm:flex-nowrap gap-2 items-center" onSubmit={onSubmitSearch}>
          <div class="flex flex-1 min-w-[220px] gap-2 items-center">
            <div class="relative flex-1 flex items-center min-w-0">
              <span class="absolute left-3 pointer-events-none" style={{ color: "var(--color-muted)" }}>
                <IconSearch />
              </span>
              <input
                id="catalogSearch"
                type="search"
                class="bb-search-input"
                placeholder="Поиск по открытым библиотекам…"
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
          </div>
          {embedded && (
            <div class="flex items-center gap-2 shrink-0 w-full sm:w-auto">
              <button
                id="catalogSourcesBtn"
                type="button"
                class="bb-pill-btn bb-pill-btn-soft shrink-0"
                onClick={() => setSourcesOpen(true)}
              >
                Источники ({enabledAdapters.length})
              </button>
              <button
                id="catalogFiltersToggle"
                type="button"
                class="bb-pill-btn shrink-0"
                aria-expanded={filtersOpen}
                onClick={() => setFiltersOpen((v) => !v)}
              >
                Фильтры{activeFilterCount > 0 ? ` (${activeFilterCount})` : ""}
              </button>
              <select
                id="catalogSort"
                aria-label="Сортировка каталога"
                class="bb-chip !text-base sm:!text-sm !min-h-[44px] sm:!min-h-[36px] flex-1 sm:flex-initial min-w-0"
                value={sortBy}
                onChange={(e) => setSortBy((e.target as HTMLSelectElement).value)}
              >
                {BOOKBRIDGE_CONFIG.catalog.sorts.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label}
                  </option>
                ))}
              </select>
            </div>
          )}
        </form>

        {/* Scope, Sort (desktop/non-embedded) & View Controls — hidden on narrow mobile unless filtersOpen to prevent stacked control crowding */}
        <div class={`${embedded && !filtersOpen ? "hidden sm:flex" : "flex"} items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5`}>
          <div class="flex items-center gap-1.5 shrink-0" role="group" aria-label="Поле поиска">
            {SEARCH_FIELDS.map((sf) => (
              <button
                key={sf.id}
                type="button"
                class="bb-chip"
                data-search-field={sf.id}
                aria-pressed={searchField === sf.id}
                onClick={() => setSearchField(sf.id)}
              >
                {sf.label}
              </button>
            ))}
          </div>
          <span class="w-px h-5 shrink-0 mx-0.5" style={{ background: "var(--color-border)" }} aria-hidden="true" />
          <div class="flex items-center gap-1.5 shrink-0" role="group" aria-label="Сортировка и вид каталога">
            {!embedded && (
              <select
                id="catalogSort"
                aria-label="Сортировка каталога"
                class="bb-chip !text-base sm:!text-sm"
                value={sortBy}
                onChange={(e) => setSortBy((e.target as HTMLSelectElement).value)}
              >
                {BOOKBRIDGE_CONFIG.catalog.sorts.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label}
                  </option>
                ))}
              </select>
            )}
            {BOOKBRIDGE_CONFIG.catalog.views.map((v) => (
              <button
                key={v.id}
                type="button"
                class="bb-chip"
                data-catalog-view={v.id}
                aria-pressed={viewMode === v.id}
                onClick={() => setViewMode(v.id as ViewMode)}
              >
                {v.label}
              </button>
            ))}
          </div>
        </div>

        {/* Source Chips — visible on desktop or when filtersOpen on mobile */}
        <div class={`${embedded && !filtersOpen ? "hidden sm:flex" : "flex"} items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5`} role="tablist" aria-label="Библиотеки">
          <button
            type="button"
            role="tab"
            data-catalog-source="all"
            class="bb-chip"
            aria-pressed={sourceId === "all"}
            onClick={() => setSourceId("all")}
          >
            Все источники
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

        {/* Collapsible Format & Language Filter Chips */}
        {filtersOpen && (
          <div class="space-y-1.5">
            <div id="catalogFormatFilters" class="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5" role="group" aria-label="Формат книг">
              <button
                type="button"
                class="bb-chip"
                data-catalog-format="all"
                aria-pressed={formatFilter === "all"}
                onClick={() => setFormatFilter("all")}
              >
                Все форматы
              </button>
              {FORMAT_FILTERS.map((fmt) => (
                <button
                  key={fmt.id}
                  type="button"
                  class="bb-chip"
                  data-catalog-format={fmt.id}
                  aria-pressed={formatFilter === fmt.id}
                  onClick={() => setFormatFilter(fmt.id)}
                >
                  {fmt.label}
                </button>
              ))}
            </div>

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
              <select
                aria-label="Все 32 языка каталога"
                class="bb-chip shrink-0 !text-base sm:!text-sm"
                value={langFilter}
                onChange={(e) => setLangFilter((e.target as HTMLSelectElement).value)}
              >
                <option value="all">Все ({CATALOG_LANGUAGES.length})</option>
                {CATALOG_LANGUAGES.map((l) => (
                  <option key={l.code} value={l.code}>
                    {l.name}
                  </option>
                ))}
              </select>
            </div>
          </div>
        )}

        {/* Progressive Federated Streaming Status Pills */}
        {streamStatuses.length > 0 && (
          <div id="catalogStreamStatus" class="flex flex-wrap items-center gap-1.5 text-[11px]">
            {streamStatuses.map((s) => (
              <span
                key={s.id}
                data-stream-provider={s.id}
                data-stream-state={s.state}
                class="px-2 py-0.5 rounded-full font-semibold"
                style={{
                  background:
                    s.state === "done"
                      ? "color-mix(in srgb, var(--color-success) 12%, transparent)"
                      : s.state === "error"
                        ? "color-mix(in srgb, var(--color-danger) 12%, transparent)"
                        : "var(--color-primary-soft)",
                  color:
                    s.state === "done"
                      ? "var(--color-success)"
                      : s.state === "error"
                        ? "var(--color-danger)"
                        : "var(--color-primary-text)",
                }}
              >
                {s.label}: {s.state === "pending" ? "…" : s.state === "done" ? `${s.count}` : "ошибка"}
              </span>
            ))}
          </div>
        )}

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
        {loading && visibleEntries.length === 0 ? (
          <div class="py-12 text-center text-sm" style={{ color: "var(--color-muted)" }}>
            Ищу в открытых библиотеках…
          </div>
        ) : errorMsg && visibleEntries.length === 0 ? (
          <div
            class="p-5 rounded-[var(--radius-lg)] border text-center space-y-2"
            style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
          >
            <div class="text-sm font-bold">Не удалось загрузить каталог</div>
            <p class="m-0 text-xs" style={{ color: "var(--color-muted)" }}>
              {errorMsg}
            </p>
          </div>
        ) : visibleEntries.length === 0 ? (
          <div
            class="p-6 rounded-[var(--radius-lg)] border text-center space-y-2"
            style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
          >
            <div class="text-sm font-bold">
              {hasMore ? "На этой странице нет совпадений с фильтром" : "Ничего не найдено"}
            </div>
            <p class="m-0 text-xs" style={{ color: "var(--color-muted)" }}>
              {hasMore
                ? "В источниках есть следующие страницы результатов — нажмите «Загрузить ещё»."
                : "Попробуйте другой запрос, формат, язык или источник."}
            </p>
          </div>
        ) : (
          <>
            {viewMode === "compact" ? (
              <div
                id="catalogResults"
                class="grid grid-cols-3 sm:grid-cols-5 md:grid-cols-6 lg:grid-cols-8 gap-x-2.5 gap-y-3.5"
              >
                {visibleEntries.map((entry) => (
                  <article key={entry.id} class="bb-book-card min-w-0">
                    <button
                      type="button"
                      class="bb-cover-btn"
                      data-catalog-entry={entry.id}
                      title={entry.title}
                      onClick={() => setSelectedBook(entry)}
                    >
                      <BookCover book={catalogCoverBook(entry)} imageUrl={entry.coverUrl} compact />
                      <div class="mt-1 min-w-0 text-[11px] font-medium truncate" style={{ color: "var(--color-ink)" }}>
                        {entry.title}
                      </div>
                    </button>
                  </article>
                ))}
              </div>
            ) : viewMode === "tiles" ? (
              <div
                id="catalogResults"
                class="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 gap-x-3.5 gap-y-5"
              >
                {visibleEntries.map((entry) => {
                  const formatBadge = entry.variants?.length
                    ? [...new Set(entry.variants.map((v) => v.format.toUpperCase()))].join(" · ")
                    : entry.format.toUpperCase();
                  return (
                    <article key={entry.id} class="bb-book-card min-w-0">
                      <button
                        type="button"
                        class="bb-cover-btn"
                        data-catalog-entry={entry.id}
                        onClick={() => setSelectedBook(entry)}
                      >
                        <BookCover book={catalogCoverBook(entry)} imageUrl={entry.coverUrl} />
                        <div class="mt-2 min-w-0">
                          <div class="text-xs sm:text-sm font-semibold leading-snug line-clamp-2 break-words" style={{ color: "var(--color-ink)" }}>
                            {entry.title}
                          </div>
                          <div class="text-[11px] truncate mt-0.5" style={{ color: "var(--color-muted)" }}>
                            {entry.author || entry.sourceLabel || formatBadge}
                          </div>
                          <div class="text-[11px] font-semibold uppercase truncate mt-0.5" style={{ color: "var(--color-primary-text)" }}>
                            {formatBadge}
                            {entry.sources && entry.sources.length > 1 ? ` · ${entry.sources.length} ист.` : ""}
                          </div>
                        </div>
                      </button>
                    </article>
                  );
                })}
              </div>
            ) : (
              <div
                id="catalogResults"
                class="rounded-[var(--radius-lg)] border overflow-hidden divide-y"
                style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
              >
                {visibleEntries.map((entry) => {
                  const formatBadge = entry.variants?.length
                    ? [...new Set(entry.variants.map((v) => v.format.toUpperCase()))].join(" · ")
                    : entry.format.toUpperCase();
                  const meta = [
                    entry.author,
                    formatBadge,
                    formatFileSize(entry.sizeBytes),
                    entry.sources?.length ? entry.sources.join(", ") : entry.sourceLabel,
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      class="bb-list-row-btn w-full text-left"
                      data-catalog-entry={entry.id}
                      onClick={() => setSelectedBook(entry)}
                    >
                      <div class="w-12 shrink-0">
                        <BookCover book={catalogCoverBook(entry)} imageUrl={entry.coverUrl} mini />
                      </div>
                      <div class="min-w-0 flex-1 space-y-1">
                        <div class="text-sm font-semibold leading-snug line-clamp-2 break-words" style={{ color: "var(--color-ink)" }}>
                          {entry.title}
                        </div>
                        <div class="text-xs truncate italic tabular-nums" style={{ color: "var(--color-muted)" }}>
                          {meta}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </>
        )}

        <div id="catalogLoadSentinel" ref={sentinelRef} class="h-1" aria-hidden="true" />
        {hasMore && (
          <div class="pt-3 flex justify-center">
            <button
              id="catalogLoadMore"
              type="button"
              disabled={loading || loadingMore || streaming}
              class="bb-pill-btn bb-pill-btn-soft"
              onClick={handleLoadMore}
            >
              {loadingMore || streaming ? "Загружаю ещё…" : "Загрузить ещё"}
            </button>
          </div>
        )}
      </div>

      {/* 2-click Book Detail, RAM Quick Preview & Import Sheet */}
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
