import { BOOKBRIDGE_CONFIG } from "../../generated/ssot";
import { INPUT_FORMATS, normalizeFormat } from "../../lib/formats";
import {
  readPageMeta,
  type CatalogAdapter,
  type CatalogBookEntry,
  type CatalogFormatVariant,
  type CatalogSearchOptions,
} from "./types";

export interface ProviderStreamStatus {
  id: string;
  label: string;
  state: "pending" | "done" | "error";
  count: number;
  hasMore?: boolean;
  nextPage?: number;
  error?: string;
}

export interface FederatedStreamUpdate {
  entries: CatalogBookEntry[];
  statuses: ProviderStreamStatus[];
  done: boolean;
  page: number;
  hasMore: boolean;
  exhaustedAdapterIds: string[];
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

const STRIP_PAREN_RE =
  /\(\s*(?:1[5-9]\d{2}|20\d{2}|epub|pdf|fb2|djvu|txt|illustrated|unabridged|edition|ed\.|со|дореф\.?)\s*\)|\[\s*(?:epub|pdf|fb2|djvu|txt|\d+\/\d+)\s*\]/giu;

function normalizeText(s: string): string {
  return (s || "")
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .normalize("NFC")
    .toLowerCase();
}

export function normalizeBookKey(title: string, author: string): string {
  const cleanTitle = normalizeText(title)
    .replace(STRIP_PAREN_RE, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  const rawAuthor = normalizeText(author).trim();
  let surname = "";
  if (rawAuthor && !/^\d{3,4}$/.test(rawAuthor)) {
    if (rawAuthor.includes(",")) {
      const beforeComma = rawAuthor.split(",")[0].replace(/[^\p{L}\p{N}]+/gu, " ").trim();
      surname = beforeComma.split(/\s+/).slice(-1)[0] || "";
    } else {
      const cleaned = rawAuthor.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
      surname = cleaned.split(/\s+/).slice(-1)[0] || "";
    }
  }
  return `${cleanTitle}::${surname}`;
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
    let existingKey: string | null = null;
    if (isbn && isbnToKey.has(isbn)) {
      existingKey = isbnToKey.get(isbn)!;
    } else if (byKey.has(titleKey)) {
      const candidate = byKey.get(titleKey)!;
      const existingIsbn = normalizeIsbn(candidate.isbn);
      // Never collapse two entries with distinct valid ISBNs into one work.
      if (!isbn || !existingIsbn || isbn === existingIsbn) {
        existingKey = titleKey;
      }
    }
    const key = existingKey || (isbn && byKey.has(titleKey) ? `${titleKey}::isbn:${isbn}` : titleKey);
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
    const incomingVariants = item.variants?.length ? item.variants : [variant];
    for (const v of incomingVariants) {
      const isSame = variants.some(
        (cur) =>
          cur.format === v.format &&
          cur.adapterId === v.adapterId &&
          (cur.entry.id === v.entry.id ||
            (cur.entry.downloadUrl && v.entry.downloadUrl && cur.entry.downloadUrl === v.entry.downloadUrl)),
      );
      if (!isSame) variants.push(v);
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

export function adapterPageHasMore(rows: CatalogBookEntry[]): boolean {
  const meta = readPageMeta(rows);
  if (meta) return meta.hasMore;
  return rows.length > 0;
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
  opts: CatalogSearchOptions & {
    timeoutMs?: number;
    previousStatuses?: readonly ProviderStreamStatus[];
    existingEntries?: CatalogBookEntry[];
    exhaustedAdapterIds?: readonly string[];
  },
  onUpdate: (update: FederatedStreamUpdate) => void,
): Promise<void> {
  const page = Math.max(1, opts.page ?? 1);
  const pageSize = Math.max(10, opts.pageSize ?? BOOKBRIDGE_CONFIG.catalog.federated.page_size ?? 40);
  const baseEntries = opts.existingEntries || [];
  const previouslyExhausted = new Set(page > 1 ? opts.exhaustedAdapterIds || [] : []);
  const activeAdapters = adapters.filter((a) => !previouslyExhausted.has(a.id));

  if (activeAdapters.length === 0) {
    onUpdate({
      entries: baseEntries,
      statuses: adapters.map((a) => ({ id: a.id, label: a.label, state: "done", count: 0, hasMore: false })),
      done: true,
      page,
      hasMore: false,
      exhaustedAdapterIds: [...previouslyExhausted],
    });
    return;
  }

  const timeoutMs = opts.timeoutMs ?? BOOKBRIDGE_CONFIG.catalog.federated.adapter_timeout_ms;
  const statuses: ProviderStreamStatus[] = adapters.map((a) =>
    previouslyExhausted.has(a.id)
      ? { id: a.id, label: a.label, state: "done", count: 0, hasMore: false }
      : { id: a.id, label: a.label, state: "pending", count: 0 },
  );
  const rawCollected: CatalogBookEntry[] = [...baseEntries];
  let finished = 0;
  let anyHasMore = false;
  const exhaustedSet = new Set(previouslyExhausted);

  onUpdate({
    entries: baseEntries,
    statuses: [...statuses],
    done: false,
    page,
    hasMore: false,
    exhaustedAdapterIds: [...exhaustedSet],
  });

  await Promise.all(
    activeAdapters.map(async (adapter) => {
      const idx = adapters.findIndex((a) => a.id === adapter.id);
      const cursor = opts.previousStatuses?.find(s => s.id === adapter.id)?.nextPage ?? page;
      const { signal, cleanup } = withTimeoutSignal(opts.signal, timeoutMs);
      try {
        const rows = query.trim()
          ? await adapter.search(query, { ...opts, page: cursor, pageSize, signal })
          : await adapter.browseFeatured({ ...opts, page: cursor, pageSize, signal });
        if (opts.signal?.aborted) return;
        rawCollected.push(...rows);
        const partialError = readPageMeta(rows)?.partialError;
        const providerMore = Boolean(partialError) || adapterPageHasMore(rows);
        if (providerMore) anyHasMore = true;
        else exhaustedSet.add(adapter.id);
        statuses[idx] = {
          id: adapter.id,
          label: adapter.label,
          state: partialError ? "error" : "done",
          error: partialError,
          nextPage: partialError ? cursor : cursor + 1,
          count: rows.length,
          hasMore: providerMore,
        };
      } catch (err) {
        if (opts.signal?.aborted) return;
        statuses[idx] = {
          id: adapter.id,
          label: adapter.label,
          state: "error",
          nextPage: cursor,
          count: 0,
          hasMore: false,
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        cleanup();
        finished++;
        if (!opts.signal?.aborted) {
          const deduped = deduplicateCatalogEntries(rawCollected);
          const done = finished === activeAdapters.length;
          onUpdate({
            entries: deduped,
            statuses: [...statuses],
            done,
            page,
            hasMore: anyHasMore || statuses.some(s => s.state === "error"),
            exhaustedAdapterIds: [...exhaustedSet],
          });
        }
      }
    }),
  );
}
