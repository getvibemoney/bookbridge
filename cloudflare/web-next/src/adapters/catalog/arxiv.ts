import { BOOKBRIDGE_CONFIG } from "../../generated/ssot";
import { isNonLatinScriptQuery } from "./languages";
import { catalogFetch } from "./proxy-fetch";
import {
  attachPageMeta,
  type CatalogAdapter,
  type CatalogBookEntry,
  type CatalogResolvedBook,
  type CatalogSearchOptions,
} from "./types";

function parseArxivAtom(xmlText: string, sourceLabel: string, adapterId: string): { entries: CatalogBookEntry[]; totalResults: number } {
  const doc = new DOMParser().parseFromString(xmlText, "application/xml");
  const totalNode = doc.getElementsByTagNameNS("*", "totalResults")[0];
  const totalResults = Number(totalNode?.textContent?.trim() || "0") || 0;
  const out: CatalogBookEntry[] = [];
  for (const entry of Array.from(doc.getElementsByTagNameNS("*", "entry"))) {
    const rawId = entry.getElementsByTagNameNS("*", "id")[0]?.textContent?.trim() || "";
    const title = (entry.getElementsByTagNameNS("*", "title")[0]?.textContent || "").replace(/\s+/g, " ").trim();
    if (!rawId || !title) continue;

    const authors = Array.from(entry.getElementsByTagNameNS("*", "author"))
      .map((a) => a.getElementsByTagNameNS("*", "name")[0]?.textContent?.trim() || "")
      .filter(Boolean);
    const summary = (entry.getElementsByTagNameNS("*", "summary")[0]?.textContent || "")
      .replace(/\s+/g, " ")
      .trim();
    const published = entry.getElementsByTagNameNS("*", "published")[0]?.textContent?.trim() || "";
    const year = published ? Number(published.slice(0, 4)) : undefined;

    const links = Array.from(entry.getElementsByTagNameNS("*", "link"));
    const pdfLink =
      links.find((l) => l.getAttribute("title") === "pdf")?.getAttribute("href") ||
      rawId.replace("/abs/", "/pdf/") + ".pdf";
    const downloadUrl = pdfLink.replace(/^http:\/\//i, "https://");

    out.push({
      id: `arxiv:${rawId.split("/abs/").pop() || rawId}`,
      adapterId,
      title,
      author: authors.slice(0, 3).join(", "),
      lang: "en",
      format: "pdf",
      summary: summary.slice(0, 420),
      downloadUrl,
      detailUrl: rawId.replace(/^http:\/\//i, "https://"),
      year: Number.isFinite(year) ? year : undefined,
      sourceLabel,
      license: "arXiv Open Access",
    });
  }
  return { entries: out, totalResults };
}

function buildArxivSearchQuery(query: string, field?: string): string {
  const prefix = field === "title" ? "ti:" : field === "author" ? "au:" : "all:";
  const tokens = query
    .replace(/["():]/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length <= 1) {
    return `${prefix}${encodeURIComponent(tokens[0] || query)}`;
  }
  return tokens.map((tok) => `${prefix}${encodeURIComponent(tok)}`).join("+AND+");
}

export class ArxivAdapter implements CatalogAdapter {
  private readonly cfg = BOOKBRIDGE_CONFIG.catalog.adapters.find((a) => a.id === "arxiv")!;
  readonly id = this.cfg.id;
  readonly label = this.cfg.label;
  readonly badge = this.cfg.badge;
  readonly description = this.cfg.description;
  readonly protocol = "arxiv" as const;
  readonly enabledByDefault = this.cfg.enabled_by_default;
  readonly supportsSearch = this.cfg.supports_search;
  readonly languages = this.cfg.languages;

  async browseFeatured(opts?: CatalogSearchOptions): Promise<CatalogBookEntry[]> {
    if (opts?.lang && opts.lang !== "all" && opts.lang !== "en") return attachPageMeta([], { hasMore: false, rawCount: 0 });
    if (opts?.format && opts.format !== "all" && opts.format !== "pdf") return attachPageMeta([], { hasMore: false, rawCount: 0 });
    const page = Math.max(1, opts?.page ?? 1);
    const pageSize = Math.max(10, opts?.pageSize ?? BOOKBRIDGE_CONFIG.catalog.federated.page_size ?? 40);
    const start = (page - 1) * pageSize;
    const url = `https://export.arxiv.org/api/query?search_query=cat:cs.CL+OR+cat:math.HO&start=${start}&max_results=${pageSize}&sortBy=submittedDate&sortOrder=descending`;
    const resp = await catalogFetch(url, { signal: opts?.signal });
    const { entries, totalResults } = parseArxivAtom(await resp.text(), this.label, this.id);
    const hasMore = entries.length > 0 && (totalResults ? start + entries.length < totalResults : entries.length >= pageSize);
    return attachPageMeta(entries, { hasMore, rawCount: entries.length, total: totalResults });
  }

  async search(query: string, opts?: CatalogSearchOptions): Promise<CatalogBookEntry[]> {
    if (opts?.lang && opts.lang !== "all" && opts.lang !== "en") return attachPageMeta([], { hasMore: false, rawCount: 0 });
    if (opts?.format && opts.format !== "all" && opts.format !== "pdf") return attachPageMeta([], { hasMore: false, rawCount: 0 });
    const q = query.trim();
    if (!q) return this.browseFeatured(opts);
    if ((!opts?.lang || opts.lang === "all") && isNonLatinScriptQuery(q)) return attachPageMeta([], { hasMore: false, rawCount: 0 });
    const page = Math.max(1, opts?.page ?? 1);
    const pageSize = Math.max(10, opts?.pageSize ?? BOOKBRIDGE_CONFIG.catalog.federated.page_size ?? 40);
    const start = (page - 1) * pageSize;
    const expr = buildArxivSearchQuery(q, opts?.searchField);
    const url = `https://export.arxiv.org/api/query?search_query=${expr}&start=${start}&max_results=${pageSize}&sortBy=relevance`;
    const resp = await catalogFetch(url, { signal: opts?.signal });
    const { entries, totalResults } = parseArxivAtom(await resp.text(), this.label, this.id);
    const hasMore = entries.length > 0 && (totalResults ? start + entries.length < totalResults : entries.length >= pageSize);
    return attachPageMeta(entries, { hasMore, rawCount: entries.length, total: totalResults });
  }

  async resolveBook(entry: CatalogBookEntry): Promise<CatalogResolvedBook> {
    if (!entry.downloadUrl) throw new Error("У публикации arXiv отсутствует ссылка на PDF.");
    return {
      title: entry.title,
      author: entry.author,
      format: "pdf",
      downloadUrl: entry.downloadUrl,
      coverUrl: entry.coverUrl,
    };
  }
}
