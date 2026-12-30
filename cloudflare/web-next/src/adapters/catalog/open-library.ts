import { BOOKBRIDGE_CONFIG } from "../../generated/ssot";
import { matchesSearchField, toIso2, toIso3 } from "./languages";
import { catalogFetch } from "./proxy-fetch";
import {
  attachPageMeta,
  type CatalogAdapter,
  type CatalogBookEntry,
  type CatalogFormatVariant,
  type CatalogResolvedBook,
  type CatalogSearchOptions,
} from "./types";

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

const RESTRICTED_ACCESS = new Set(["borrowable", "printdisabled", "no_ebook"]);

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

  private iaFilesCache = new Map<string, ArchiveFileMeta[]>();

  private async fetchIaFiles(iaId: string, signal?: AbortSignal): Promise<ArchiveFileMeta[]> {
    const cached = this.iaFilesCache.get(iaId);
    if (cached) return cached;
    const metaResp = await catalogFetch(`https://archive.org/metadata/${encodeURIComponent(iaId)}/files`, { signal });
    const meta = (await metaResp.json()) as { result?: ArchiveFileMeta[]; files?: ArchiveFileMeta[] };
    const files = Array.isArray(meta.result) ? meta.result : Array.isArray(meta.files) ? meta.files : [];
    this.iaFilesCache.set(iaId, files);
    return files;
  }

  private pickFormatsFromFiles(iaId: string, files: ArchiveFileMeta[]): Array<{ format: string; downloadUrl: string; sizeBytes?: number }> {
    const out: Array<{ format: string; downloadUrl: string; sizeBytes?: number }> = [];
    const pick = (ext: string) =>
      files.find((f) => {
        const n = (f.name || "").toLowerCase();
        return n.endsWith(`.${ext}`) && !n.includes("_bw.");
      });
    for (const ext of ["epub", "pdf", "djvu"]) {
      const f = pick(ext);
      if (f?.name) {
        const sz = f.size ? Number(f.size) : undefined;
        out.push({
          format: ext,
          downloadUrl: `https://archive.org/download/${encodeURIComponent(iaId)}/${encodeURIComponent(f.name)}`,
          sizeBytes: Number.isFinite(sz) && (sz ?? 0) > 0 ? sz : undefined,
        });
      }
    }
    return out;
  }

  private mapDocs(docs: OpenLibraryDoc[]): CatalogBookEntry[] {
    const out: CatalogBookEntry[] = [];
    for (const d of docs) {
      if (d.ebook_access && RESTRICTED_ACCESS.has(d.ebook_access.toLowerCase())) continue;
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
        lang: toIso2(d.language?.[0]) || undefined,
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

  private async enrichFormatsForFilter(
    entries: CatalogBookEntry[],
    wantedFormat: string,
    signal?: AbortSignal,
  ): Promise<{ rows: CatalogBookEntry[]; partialError?: string }> {
    const want = wantedFormat.toLowerCase();
    const out: CatalogBookEntry[] = [];
    const concurrency = Math.min(BOOKBRIDGE_CONFIG.catalog.federated.metadata_concurrency, entries.length);
    let failure: unknown;
    let cursor = 0;
    const resolvedList: Array<CatalogBookEntry | null> = new Array(entries.length).fill(null);

    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (cursor < entries.length) {
          const idx = cursor++;
          const entry = entries[idx];
          if (!entry.iaId) continue;
          try {
            const files = await this.fetchIaFiles(entry.iaId, signal);
            const available = this.pickFormatsFromFiles(entry.iaId, files);
            if (!available.length) continue;
            const preferred = available.find((f) => f.format === want);
            if (!preferred) continue;
            const primary: CatalogBookEntry = {
              ...entry,
              format: preferred.format,
              downloadUrl: preferred.downloadUrl,
              sizeBytes: preferred.sizeBytes,
            };
            const variants: CatalogFormatVariant[] = available.map((f) => ({
              format: f.format,
              adapterId: this.id,
              sourceLabel: this.label,
              entry: {
                ...entry,
                format: f.format,
                downloadUrl: f.downloadUrl,
                sizeBytes: f.sizeBytes,
              },
            }));
            resolvedList[idx] = { ...primary, variants };
          } catch (error) {
            if (signal?.aborted) throw error;
            failure = error;
          }
        }
      }),
    );

    for (const item of resolvedList) {
      if (item) out.push(item);
    }
    if (!out.length && failure) throw failure;
    return { rows: out, partialError: failure ? String(failure) : undefined };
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
    const params = new URLSearchParams({
      [fieldParam]: q,
      has_fulltext: "true",
      ebook_access: "public",
      limit: String(pageSize),
      page: String(page),
      fields: "key,title,author_name,cover_i,ia,language,first_publish_year,ebook_access",
    });
    const iso3 = toIso3(opts?.lang);
    if (iso3) params.set("language", iso3);
    const timer = AbortSignal.timeout(timeoutMs);
    const sig =
      opts?.signal && typeof AbortSignal.any === "function" ? AbortSignal.any([opts.signal, timer]) : opts?.signal || timer;
    const resp = await catalogFetch(`https://openlibrary.org/search.json?${params.toString()}`, {
      signal: sig,
    });
    const data = (await resp.json()) as { numFound?: number; docs?: OpenLibraryDoc[] };
    const rawDocs = data.docs || [];
    const numFound = typeof data.numFound === "number" ? data.numFound : rawDocs.length;
    const hasMore = rawDocs.length > 0 && (page - 1) * pageSize + rawDocs.length < numFound;

    let results = this.mapDocs(rawDocs);
    const filtered = results.filter((entry) => matchesSearchField(entry, q, opts?.searchField));
    results = filtered.length ? filtered : results;

    if (opts?.format && opts.format !== "all") {
      const { rows, partialError } = await this.enrichFormatsForFilter(results, opts.format, sig);
      return attachPageMeta(rows, { hasMore, rawCount: rawDocs.length, total: numFound, partialError });
    }

    return attachPageMeta(results, { hasMore, rawCount: rawDocs.length, total: numFound });
  }

  async resolveBook(entry: CatalogBookEntry, signal?: AbortSignal): Promise<CatalogResolvedBook> {
    if (entry.downloadUrl) {
      return {
        title: entry.title,
        author: entry.author,
        format: entry.format || "epub",
        downloadUrl: entry.downloadUrl,
        coverUrl: entry.coverUrl,
        sizeBytes: entry.sizeBytes,
      };
    }
    if (!entry.iaId) {
      throw new Error("У издания Open Library отсутствует идентификатор Internet Archive.");
    }
    const files = await this.fetchIaFiles(entry.iaId, signal);
    const epubFile = files.find((f) => f.name?.toLowerCase().endsWith(".epub"));
    const pdfFile = files.find((f) => f.name?.toLowerCase().endsWith(".pdf") && !f.name?.toLowerCase().includes("_bw"));
    const chosen = entry.format === "pdf" ? pdfFile || epubFile : epubFile || pdfFile;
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
