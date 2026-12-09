import { BOOKBRIDGE_CONFIG } from "../../generated/ssot";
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

const LANG_MAP_ISO3: Record<string, string> = {
  en: "eng",
  ru: "rus",
  de: "ger",
  fr: "fre",
  es: "spa",
};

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
      const coverUrl = d.cover_i ? `https://covers.openlibrary.org/b/id/${d.cover_i}-M.jpg` : undefined;
      out.push({
        id: `ol:${d.key || iaId}`,
        adapterId: this.id,
        title: d.title.trim(),
        author: d.author_name?.[0] || "",
        lang: d.language?.[0]?.slice(0, 2) || "en",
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
    const params = new URLSearchParams({
      q,
      ebook_access: "public",
      has_fulltext: "true",
      limit: "16",
      fields: "key,title,author_name,cover_i,ia,language,first_publish_year,ebook_access",
    });
    if (opts?.lang && opts.lang !== "all" && LANG_MAP_ISO3[opts.lang]) {
      params.set("language", LANG_MAP_ISO3[opts.lang]);
    }
    const resp = await catalogFetch(`https://openlibrary.org/search.json?${params.toString()}`, {
      signal: opts?.signal,
    });
    const data = (await resp.json()) as { docs?: OpenLibraryDoc[] };
    return this.mapDocs(data.docs || []);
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
    return {
      title: entry.title,
      author: entry.author,
      format: ext,
      downloadUrl: `https://archive.org/download/${encodeURIComponent(entry.iaId)}/${encodeURIComponent(chosen.name)}`,
      coverUrl: entry.coverUrl,
    };
  }
}
