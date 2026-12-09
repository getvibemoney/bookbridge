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
}

const FORMAT_RANK: Record<string, number> = {
  epub: 5,
  fb2: 4,
  pdf: 3,
  djvu: 2,
  txt: 1,
};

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
  let score = FORMAT_RANK[e.format.toLowerCase()] || 0;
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
  opts: CatalogSearchOptions & { timeoutMs?: number },
  onUpdate: (update: FederatedStreamUpdate) => void,
): Promise<void> {
  if (adapters.length === 0) {
    onUpdate({ entries: [], statuses: [], done: true });
    return;
  }

  const timeoutMs = opts.timeoutMs ?? 12_000;
  const statuses: ProviderStreamStatus[] = adapters.map((a) => ({
    id: a.id,
    label: a.label,
    state: "pending",
    count: 0,
  }));
  const rawCollected: CatalogBookEntry[] = [];
  let finished = 0;

  onUpdate({ entries: [], statuses: [...statuses], done: false });

  await Promise.all(
    adapters.map(async (adapter, idx) => {
      const { signal, cleanup } = withTimeoutSignal(opts.signal, timeoutMs);
      try {
        const rows = query.trim()
          ? await adapter.search(query, { ...opts, signal })
          : await adapter.browseFeatured({ ...opts, signal });
        if (opts.signal?.aborted) return;
        rawCollected.push(...rows);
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
          onUpdate({
            entries: deduplicateCatalogEntries(rawCollected),
            statuses: [...statuses],
            done: finished === adapters.length,
          });
        }
      }
    }),
  );
}
