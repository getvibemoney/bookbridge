import { BOOKBRIDGE_CONFIG } from "../../generated/ssot";
import { detectQueryScriptLanguages, matchesSearchField } from "./languages";
import { catalogFetch } from "./proxy-fetch";
import type { CatalogAdapter, CatalogBookEntry, CatalogResolvedBook, CatalogSearchOptions } from "./types";

interface GutendexAuthor {
  name?: string;
}

interface GutendexBook {
  id: number;
  title: string;
  authors?: GutendexAuthor[];
  languages?: string[];
  formats?: Record<string, string>;
  summaries?: string[];
}

interface GutendexResponse {
  results?: GutendexBook[];
}

function formatAuthor(authors?: GutendexAuthor[]): string {
  const raw = authors?.[0]?.name?.trim() || "";
  if (!raw) return "";
  const parts = raw.split(",").map((s) => s.trim());
  if (parts.length === 2 && parts[0] && parts[1]) return `${parts[1]} ${parts[0]}`;
  return raw;
}

function pickEpubUrl(formats?: Record<string, string>): string | undefined {
  if (!formats) return undefined;
  return formats["application/epub+zip"];
}

function combinedSignal(outer?: AbortSignal, timeoutMs = 12_000): AbortSignal {
  const timer = AbortSignal.timeout(timeoutMs);
  if (!outer) return timer;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([outer, timer]);
  return outer;
}

export class GutendexAdapter implements CatalogAdapter {
  private readonly cfg = BOOKBRIDGE_CONFIG.catalog.adapters.find((a) => a.id === "gutendex")!;
  readonly id = this.cfg.id;
  readonly label = this.cfg.label;
  readonly badge = this.cfg.badge;
  readonly description = this.cfg.description;
  readonly protocol = "gutendex" as const;
  readonly enabledByDefault = this.cfg.enabled_by_default;
  readonly supportsSearch = this.cfg.supports_search;
  readonly languages = this.cfg.languages;

  private mapBooks(books: GutendexBook[]): CatalogBookEntry[] {
    const out: CatalogBookEntry[] = [];
    for (const b of books) {
      const downloadUrl = pickEpubUrl(b.formats);
      if (!b.title || !downloadUrl) continue;
      out.push({
        id: `gutendex:${b.id}`,
        adapterId: this.id,
        title: b.title.trim(),
        author: formatAuthor(b.authors),
        lang: b.languages?.[0] || "en",
        format: "epub",
        summary: b.summaries?.[0] || undefined,
        coverUrl: b.formats?.["image/jpeg"] || undefined,
        downloadUrl,
        detailUrl: `https://www.gutenberg.org/ebooks/${b.id}`,
        sourceLabel: this.label,
        license: "Public Domain (Gutenberg)",
      });
    }
    return out;
  }

  private async searchGutenbergHtml(query: string, opts?: CatalogSearchOptions): Promise<CatalogBookEntry[]> {
    const page = Math.max(1, opts?.page ?? 1);
    const startIndex = (page - 1) * 25 + 1;
    const resp = await catalogFetch(
      `https://www.gutenberg.org/ebooks/search/?query=${encodeURIComponent(query)}&start_index=${startIndex}`,
      { signal: opts?.signal },
    );
    const doc = new DOMParser().parseFromString(await resp.text(), "text/html");
    const detected = detectQueryScriptLanguages(query);
    const inferredLang = opts?.lang && opts.lang !== "all" ? opts.lang : detected[0] || "en";
    const out: CatalogBookEntry[] = [];
    for (const li of Array.from(doc.querySelectorAll("li.booklink"))) {
      const href = li.querySelector("a.link")?.getAttribute("href") || "";
      const idMatch = /^\/ebooks\/(\d+)/.exec(href);
      if (!idMatch) continue;
      const gid = idMatch[1];
      const title = li.querySelector(".title")?.textContent?.trim() || "";
      if (!title) continue;
      const author = li.querySelector(".subtitle")?.textContent?.trim() || "";
      const thumb = li.querySelector("img.cover-thumb")?.getAttribute("src");
      out.push({
        id: `gutendex:${gid}`,
        adapterId: this.id,
        title,
        author,
        lang: inferredLang,
        format: "epub",
        coverUrl: thumb ? `https://www.gutenberg.org/cache/epub/${gid}/pg${gid}.cover.medium.jpg` : undefined,
        downloadUrl: `https://www.gutenberg.org/ebooks/${gid}.epub3.images`,
        detailUrl: `https://www.gutenberg.org/ebooks/${gid}`,
        sourceLabel: this.label,
        license: "Public Domain (Gutenberg)",
      });
    }
    const filtered = out.filter((item) => matchesSearchField(item, query, opts?.searchField));
    return filtered.length ? filtered : out;
  }

  async browseFeatured(opts?: CatalogSearchOptions): Promise<CatalogBookEntry[]> {
    const page = Math.max(1, opts?.page ?? 1);
    const params = new URLSearchParams();
    if (opts?.lang && opts.lang !== "all") params.set("languages", opts.lang);
    if (page > 1) params.set("page", String(page));
    const qs = params.toString();
    const url = `https://gutendex.com/books/${qs ? `?${qs}` : ""}`;
    const fastTimeout =
      ("gutendex_fallback_timeout_ms" in BOOKBRIDGE_CONFIG.catalog.federated
        ? Number(BOOKBRIDGE_CONFIG.catalog.federated.gutendex_fallback_timeout_ms)
        : 4500) || 4500;
    try {
      const resp = await catalogFetch(url, { signal: combinedSignal(opts?.signal, fastTimeout) });
      const data = (await resp.json()) as GutendexResponse;
      return this.mapBooks(data.results || []);
    } catch (err) {
      if (page > 1) return [];
      if (err instanceof Error && /\b404\b/.test(err.message)) return [];
      return BOOKBRIDGE_CONFIG.catalog.starter_books
        .filter((b) => b.adapter_id === "gutendex" && (!opts?.lang || opts.lang === "all" || b.lang === opts.lang))
        .map((b) => ({
          id: b.id,
          adapterId: this.id,
          title: b.title,
          author: b.author,
          lang: b.lang,
          format: b.format,
          summary: b.summary,
          coverUrl: "cover_url" in b ? b.cover_url : undefined,
          downloadUrl: "download_url" in b ? b.download_url : undefined,
          sourceLabel: this.label,
          license: "Public Domain (Gutenberg)",
        }));
    }
  }

  async search(query: string, opts?: CatalogSearchOptions): Promise<CatalogBookEntry[]> {
    const q = query.trim();
    if (!q) return this.browseFeatured(opts);
    const page = Math.max(1, opts?.page ?? 1);
    const params = new URLSearchParams({ search: q.toLowerCase() });
    if (opts?.lang && opts.lang !== "all") params.set("languages", opts.lang);
    if (page > 1) params.set("page", String(page));
    const fastTimeout =
      ("gutendex_fallback_timeout_ms" in BOOKBRIDGE_CONFIG.catalog.federated
        ? Number(BOOKBRIDGE_CONFIG.catalog.federated.gutendex_fallback_timeout_ms)
        : 4500) || 4500;
    try {
      const resp = await catalogFetch(`https://gutendex.com/books/?${params.toString()}`, {
        signal: combinedSignal(opts?.signal, fastTimeout),
      });
      const data = (await resp.json()) as GutendexResponse;
      const mapped = this.mapBooks(data.results || []);
      const filtered = mapped.filter((item) => matchesSearchField(item, q, opts?.searchField));
      return filtered.length ? filtered : mapped;
    } catch (err) {
      if (opts?.signal?.aborted) throw err;
      if (page > 1 && err instanceof Error && /\b404\b/.test(err.message)) return [];
      return this.searchGutenbergHtml(q, opts);
    }
  }

  async resolveBook(entry: CatalogBookEntry): Promise<CatalogResolvedBook> {
    if (!entry.downloadUrl) throw new Error("У книги нет ссылки на EPUB.");
    return {
      title: entry.title,
      author: entry.author,
      format: "epub",
      downloadUrl: entry.downloadUrl,
      coverUrl: entry.coverUrl,
    };
  }
}
