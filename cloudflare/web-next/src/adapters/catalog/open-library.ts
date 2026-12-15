import { BOOKBRIDGE_CONFIG } from "../../generated/ssot";
import { matchesSearchField, toIso2, toIso3 } from "./languages";
import { catalogFetch } from "./proxy-fetch";
import type { CatalogAdapter, CatalogBookEntry, CatalogResolvedBook, CatalogSearchOptions } from "./types";

interface OpenLibraryDoc {
  key?: string;
  title?: string;
  author_name?: string[];
  cover_i?: number;
  ia?: string[];
  language?: string[];
  first_publish_year?: number;
  ebook_access?: string;
}

interface ArchiveFileMeta {
  name?: string;
  format?: string;
  size?: string;
}

export class OpenLibraryAdapter implements CatalogAdapter {
  private readonly cfg = BOOKBRIDGE_CONFIG.catalog.adapters.find((a) => a.id === "open_library")!;
  readonly id = this.cfg.id;
  readonly label = this.cfg.label;
  readonly badge = this.cfg.badge;
  readonly description = this.cfg.description;
  readonly protocol = "openlibrary" as const;
  readonly enabledByDefault = this.cfg.enabled_by_default;
  readonly supportsSearch = this.cfg.supports_search;
  readonly languages = this.cfg.languages;

  private mapDocs(docs: OpenLibraryDoc[]): CatalogBookEntry[] {
    const out: CatalogBookEntry[] = [];
    for (const d of docs) {
      const iaId = d.ia?.find((id) => Boolean(id) && !id.startsWith("bwb_")) || d.ia?.[0];
      if (!d.title || !iaId) continue;
      const coverUrl = d.cover_i
        ? `https://covers.openlibrary.org/b/id/${d.cover_i}-M.jpg?default=false`
        : iaId
          ? `https://archive.org/services/img/${encodeURIComponent(iaId)}`
          : undefined;
      out.push({
        id: `ol:${d.key || iaId}`,
        adapterId: this.id,
        title: d.title.trim(),
        author: d.author_name?.[0] || "",
        lang: toIso2(d.language?.[0]),
        format: "epub",
        summary: d.first_publish_year ? `Первая публикация: ${d.first_publish_year}` : undefined,
        coverUrl,
        iaId,
        detailUrl: d.key ? `https://openlibrary.org${d.key}` : undefined,
        sourceLabel: this.label,
        license: "Public Domain (Internet Archive)",
      });
    }
    return out;
  }

  async browseFeatured(opts?: CatalogSearchOptions): Promise<CatalogBookEntry[]> {
    return this.search("classic literature", opts);
  }

  async search(query: string, opts?: CatalogSearchOptions): Promise<CatalogBookEntry[]> {
    const q = query.trim() || "classic";
    const page = Math.max(1, opts?.page ?? 1);
    const pageSize = Math.max(10, opts?.pageSize ?? BOOKBRIDGE_CONFIG.catalog.federated.page_size ?? 40);
    const timeoutMs = BOOKBRIDGE_CONFIG.catalog.federated.adapter_timeout_ms ?? 12_000;
    const fieldParam = opts?.searchField === "title" ? "title" : opts?.searchField === "author" ? "author" : "q";
    const runQuery = async (strictPublic: boolean) => {
      const params = new URLSearchParams({
        [fieldParam]: q,
        has_fulltext: "true",
        limit: String(pageSize),
        page: String(page),
        fields: "key,title,author_name,cover_i,ia,language,first_publish_year,ebook_access",
      });
      if (strictPublic) params.set("ebook_access", "public");
      const iso3 = toIso3(opts?.lang);
      if (iso3) params.set("language", iso3);
      const timer = AbortSignal.timeout(timeoutMs);
      const sig = opts?.signal && typeof AbortSignal.any === "function" ? AbortSignal.any([opts.signal, timer]) : opts?.signal || timer;
      const resp = await catalogFetch(`https://openlibrary.org/search.json?${params.toString()}`, {
        signal: sig,
      });
      const data = (await resp.json()) as { docs?: OpenLibraryDoc[] };
      return this.mapDocs(data.docs || []);
    };
    let results = await runQuery(true);
    if (results.length === 0) results = await runQuery(false);
    const filtered = results.filter((entry) => matchesSearchField(entry, q, opts?.searchField));
    return filtered.length ? filtered : results;
  }

  async resolveBook(entry: CatalogBookEntry, signal?: AbortSignal): Promise<CatalogResolvedBook> {
    if (entry.downloadUrl) {
      return {
        title: entry.title,
        author: entry.author,
        format: entry.format || "epub",
        downloadUrl: entry.downloadUrl,
        coverUrl: entry.coverUrl,
      };
    }
    if (!entry.iaId) {
      throw new Error("У издания Open Library отсутствует идентификатор Internet Archive.");
    }
    const metaResp = await catalogFetch(`https://archive.org/metadata/${encodeURIComponent(entry.iaId)}/files`, {
      signal,
    });
    const meta = (await metaResp.json()) as { result?: ArchiveFileMeta[] };
    const files = meta.result || [];
    const epubFile = files.find((f) => f.name?.toLowerCase().endsWith(".epub"));
    const pdfFile = files.find((f) => f.name?.toLowerCase().endsWith(".pdf") && !f.name?.toLowerCase().includes("_bw"));
    const chosen = epubFile || pdfFile;
    if (!chosen?.name) {
      throw new Error("В Internet Archive не найдено открытого EPUB или PDF файла для этой книги.");
    }
    const ext = chosen.name.toLowerCase().endsWith(".pdf") ? "pdf" : "epub";
    const sizeNum = chosen.size ? Number(chosen.size) : undefined;
    return {
      title: entry.title,
      author: entry.author,
      format: ext,
      downloadUrl: `https://archive.org/download/${encodeURIComponent(entry.iaId)}/${encodeURIComponent(chosen.name)}`,
      coverUrl: entry.coverUrl,
      sizeBytes: Number.isFinite(sizeNum) && (sizeNum ?? 0) > 0 ? sizeNum : undefined,
    };
  }
}
