import { BOOKBRIDGE_CONFIG } from "../../generated/ssot";
import { INPUT_FORMATS, normalizeFormat } from "../../lib/formats";
import type {
  CatalogAdapter,
  CatalogBookEntry,
  CatalogFormatVariant,
  CatalogSearchOptions,
} from "./types";

export interface ProviderStreamStatus {
  id: string;
  label: string;
  state: "pending" | "done" | "error";
  count: number;
  error?: string;
}

export interface FederatedStreamUpdate {
  entries: CatalogBookEntry[];
  statuses: ProviderStreamStatus[];
  done: boolean;
  page: number;
  hasMore: boolean;
}

function formatRank(format: string): number {
  const norm = normalizeFormat(format);
  const idx = INPUT_FORMATS.indexOf(norm);
  if (idx < 0) return 0;
  // Prefer structured ebook/document formats derived from config order without hardcoding.
  return norm === "epub" ? INPUT_FORMATS.length + 2 : norm === "fb2" ? INPUT_FORMATS.length + 1 : INPUT_FORMATS.length - idx;
}

const ADAPTER_RANK = new Map<string, number>(
  BOOKBRIDGE_CONFIG.catalog.adapters.map((a, idx) => [
    a.id,
    "rank" in a && typeof a.rank === "number" ? a.rank : idx + 1,
  ]),
);

export function normalizeIsbn(isbn?: string): string {
  if (!isbn) return "";
  const cleaned = isbn.replace(/[^0-9Xx]/g, "").toUpperCase();
  return cleaned.length === 10 || cleaned.length === 13 ? cleaned : "";
}

export function normalizeBookKey(title: string, author: string): string {
  const cleanTitle = (title || "")
    .toLowerCase()
    .replace(/\[[^\]]*\]|\([^)]*\)/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  const cleanAuthor = (author || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(/\s+/)
    .slice(-1)[0] || "";
  return `${cleanTitle}::${cleanAuthor}`;
}

function entryScore(e: CatalogBookEntry): number {
  let score = formatRank(e.format);
  const rank = ADAPTER_RANK.get(e.adapterId) || 99;
  score += Math.max(0, 10 - rank);
  if (e.coverUrl) score += 10;
  if (e.summary && e.summary.length > 20) score += 4;
  if (e.downloadUrl) score += 3;
  if (e.year) score += 1;
  return score;
}

export function deduplicateCatalogEntries(entries: CatalogBookEntry[]): CatalogBookEntry[] {
  const byKey = new Map<string, CatalogBookEntry>();
  const isbnToKey = new Map<string, string>();

  for (const item of entries) {
    const isbn = normalizeIsbn(item.isbn);
    const titleKey = normalizeBookKey(item.title, item.author);
    const existingKey = (isbn && isbnToKey.get(isbn)) || (byKey.has(titleKey) ? titleKey : null);
    const key = existingKey || titleKey;
    if (isbn) isbnToKey.set(isbn, key);

    const variant: CatalogFormatVariant = {
      format: item.format.toLowerCase(),
      adapterId: item.adapterId,
      sourceLabel: item.sourceLabel || item.adapterId,
      entry: item,
    };

    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        ...item,
        variants: item.variants?.length ? item.variants : [variant],
        sources: item.sources?.length ? item.sources : [item.sourceLabel || item.adapterId],
      });
      continue;
    }

    const variants = [...(existing.variants || [])];
    if (!variants.some((v) => v.format === variant.format && v.adapterId === variant.adapterId)) {
      variants.push(variant);
    }
    const sources = [...new Set([...(existing.sources || []), item.sourceLabel || item.adapterId])];

    const preferNew = entryScore(item) > entryScore(existing);
    const primary = preferNew ? item : existing;
    byKey.set(key, {
      ...primary,
      id: existing.id,
      coverUrl: primary.coverUrl || existing.coverUrl || item.coverUrl,
      summary: primary.summary || existing.summary || item.summary,
      isbn: primary.isbn || existing.isbn || item.isbn,
      year: primary.year || existing.year || item.year,
      variants,
      sources,
    });
  }

  return [...byKey.values()];
}

function withTimeoutSignal(outer?: AbortSignal, timeoutMs = 12_000): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("Превышено время ожидания источника")), timeoutMs);
  const onOuterAbort = () => controller.abort(outer?.reason);
  if (outer) {
    if (outer.aborted) controller.abort(outer.reason);
    else outer.addEventListener("abort", onOuterAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      outer?.removeEventListener("abort", onOuterAbort);
    },
  };
}

export async function streamFederatedSearch(
  adapters: readonly CatalogAdapter[],
  query: string,
  opts: CatalogSearchOptions & { timeoutMs?: number; existingEntries?: CatalogBookEntry[] },
  onUpdate: (update: FederatedStreamUpdate) => void,
): Promise<void> {
  const page = Math.max(1, opts.page ?? 1);
  const pageSize = Math.max(10, opts.pageSize ?? BOOKBRIDGE_CONFIG.catalog.federated.page_size ?? 40);
  const baseEntries = opts.existingEntries || [];
  if (adapters.length === 0) {
    onUpdate({ entries: baseEntries, statuses: [], done: true, page, hasMore: false });
    return;
  }

  const timeoutMs = opts.timeoutMs ?? BOOKBRIDGE_CONFIG.catalog.federated.adapter_timeout_ms;
  const statuses: ProviderStreamStatus[] = adapters.map((a) => ({
    id: a.id,
    label: a.label,
    state: "pending",
    count: 0,
  }));
  const rawCollected: CatalogBookEntry[] = [...baseEntries];
  const prevCount = deduplicateCatalogEntries(baseEntries).length;
  let finished = 0;
  let maybeMore = false;
  const moreThreshold = Math.min(12, Math.floor(pageSize * 0.4));

  onUpdate({ entries: baseEntries, statuses: [...statuses], done: false, page, hasMore: false });

  await Promise.all(
    adapters.map(async (adapter, idx) => {
      const { signal, cleanup } = withTimeoutSignal(opts.signal, timeoutMs);
      try {
        const rows = query.trim()
          ? await adapter.search(query, { ...opts, page, pageSize, signal })
          : await adapter.browseFeatured({ ...opts, page, pageSize, signal });
        if (opts.signal?.aborted) return;
        rawCollected.push(...rows);
        if (rows.length >= moreThreshold) maybeMore = true;
        statuses[idx] = {
          id: adapter.id,
          label: adapter.label,
          state: "done",
          count: rows.length,
        };
      } catch (err) {
        if (opts.signal?.aborted) return;
        statuses[idx] = {
          id: adapter.id,
          label: adapter.label,
          state: "error",
          count: 0,
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        cleanup();
        finished++;
        if (!opts.signal?.aborted) {
          const deduped = deduplicateCatalogEntries(rawCollected);
          const done = finished === adapters.length;
          const gained = deduped.length > prevCount;
          onUpdate({
            entries: deduped,
            statuses: [...statuses],
            done,
            page,
            hasMore: maybeMore && (!done || gained || page === 1),
          });
        }
      }
    }),
  );
}
