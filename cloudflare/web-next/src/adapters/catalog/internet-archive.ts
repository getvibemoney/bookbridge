import { BOOKBRIDGE_CONFIG } from "../../generated/ssot";
import { matchesSearchField, toIso2, toIso3 } from "./languages";
import { catalogFetch } from "./proxy-fetch";
import {
  attachPageMeta,
  type CatalogAdapter,
  type CatalogBookEntry,
  type CatalogResolvedBook,
  type CatalogSearchOptions,
} from "./types";

interface IaDoc {
  identifier?: string;
  title?: string | string[];
  creator?: string | string[];
  language?: string | string[];
  format?: string[];
  description?: string | string[];
  isbn?: string | string[];
  year?: string | number;
}

interface ArchiveFileMeta {
  name?: string;
  format?: string;
  size?: string;
}

function firstStr(v: string | string[] | undefined): string {
  if (!v) return "";
  return (Array.isArray(v) ? v[0] : v) || "";
}

function detectFormat(formats: string[] | undefined, preferred?: string): string {
  const lower = (formats || []).map((f) => f.toLowerCase());
  const isPlainText = (f: string) =>
    f === "txt" || f.includes("plain text") || f.includes("djvutxt") || (f.includes("text") && !f.includes("pdf"));
  if (preferred && preferred !== "all") {
    if (preferred === "djvu" && lower.some((f) => f.includes("djvu") && !f.includes("djvutxt"))) return "djvu";
    if (preferred === "pdf" && lower.some((f) => f.includes("pdf"))) return "pdf";
    if (preferred === "epub" && lower.some((f) => f.includes("epub"))) return "epub";
    if (preferred === "txt" && lower.some(isPlainText)) return "txt";
  }
  if (lower.some((f) => f.includes("epub"))) return "epub";
  if (lower.some((f) => f.includes("pdf"))) return "pdf";
  if (lower.some((f) => f.includes("djvu") && !f.includes("djvutxt"))) return "djvu";
  if (lower.some(isPlainText)) return "txt";
  return "pdf";
}

export class InternetArchiveAdapter implements CatalogAdapter {
  private readonly cfg = BOOKBRIDGE_CONFIG.catalog.adapters.find((a) => a.id === "internet_archive")!;
  readonly id = this.cfg.id;
  readonly label = this.cfg.label;
  readonly badge = this.cfg.badge;
  readonly description = this.cfg.description;
  readonly protocol = "archive" as const;
  readonly enabledByDefault = this.cfg.enabled_by_default;
  readonly supportsSearch = this.cfg.supports_search;
  readonly languages = this.cfg.languages;

  private mapDocs(docs: IaDoc[], preferredFormat?: string): CatalogBookEntry[] {
    const out: CatalogBookEntry[] = [];
    for (const d of docs) {
      const id = d.identifier?.trim();
      const title = firstStr(d.title).trim();
      if (!id || !title) continue;
      const author = firstStr(d.creator).trim();
      const rawLang = firstStr(d.language).toLowerCase();
      const lang = toIso2(rawLang) || undefined;
      const yearNum = d.year ? Number(String(d.year).slice(0, 4)) : undefined;
      const format = detectFormat(d.format, preferredFormat);
      const rawIsbn = firstStr(d.isbn).replace(/[^0-9Xx]/g, "");

      out.push({
        id: `ia:${id}:${format}`,
        adapterId: this.id,
        title,
        author,
        lang,
        format,
        summary: firstStr(d.description).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 400) || undefined,
        coverUrl: `https://archive.org/services/img/${encodeURIComponent(id)}`,
        iaId: id,
        isbn: rawIsbn.length >= 10 ? rawIsbn : undefined,
        year: Number.isFinite(yearNum) ? yearNum : undefined,
        detailUrl: `https://archive.org/details/${encodeURIComponent(id)}`,
        sourceLabel: this.label,
        license: "Public Domain / Open Archive",
      });
    }
    return out;
  }

  async browseFeatured(opts?: CatalogSearchOptions): Promise<CatalogBookEntry[]> {
    return this.search("classic literature", opts);
  }

  async search(query: string, opts?: CatalogSearchOptions): Promise<CatalogBookEntry[]> {
    const page = Math.max(1, opts?.page ?? 1);
    const pageSize = Math.max(10, opts?.pageSize ?? BOOKBRIDGE_CONFIG.catalog.federated.page_size ?? 40);
    const raw = (query.trim() || "classic").replace(/["():]/g, " ").replace(/\s+/g, " ").trim();
    const fieldExpr =
      opts?.searchField === "title"
        ? `title:(${raw})`
        : opts?.searchField === "author"
          ? `creator:(${raw})`
          : `(title:(${raw})^3 OR creator:(${raw})^2 OR (${raw}))`;
    const terms = [fieldExpr, "mediatype:texts", "-access-restricted-item:true"];
    const iso3 = toIso3(opts?.lang);
    if (iso3) {
      terms.push(`language:${iso3}`);
    }
    if (opts?.format && opts.format !== "all") {
      if (opts.format === "djvu") terms.push("format:DjVu");
      else if (opts.format === "epub") terms.push("format:EPUB");
      else if (opts.format === "pdf") terms.push("format:PDF");
      else if (opts.format === "txt") terms.push('(format:"DjVuTXT" OR format:"Text")');
    }
    const params = new URLSearchParams({
      q: terms.join(" AND "),
      "fl[]": "identifier",
      rows: String(pageSize),
      page: String(page),
      output: "json",
    });
    for (const field of ["title", "creator", "language", "format", "description", "isbn", "year"]) {
      params.append("fl[]", field);
    }
    const resp = await catalogFetch(`https://archive.org/advancedsearch.php?${params.toString()}`, {
      signal: opts?.signal,
    });
    const data = (await resp.json()) as { response?: { numFound?: number; start?: number; docs?: IaDoc[] } };
    const rawDocs = data.response?.docs || [];
    const numFound = typeof data.response?.numFound === "number" ? data.response.numFound : rawDocs.length;
    const start = typeof data.response?.start === "number" ? data.response.start : (page - 1) * pageSize;
    const hasMore = rawDocs.length > 0 && start + rawDocs.length < numFound;
    const mapped = this.mapDocs(rawDocs, opts?.format);
    const filtered = mapped.filter((entry) => matchesSearchField(entry, raw, opts?.searchField));
    const finalEntries = filtered.length ? filtered : mapped;
    return attachPageMeta(finalEntries, { hasMore, rawCount: rawDocs.length, total: numFound });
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
    if (!entry.iaId) throw new Error("У записи Internet Archive отсутствует идентификатор.");
    const metaResp = await catalogFetch(`https://archive.org/metadata/${encodeURIComponent(entry.iaId)}/files`, {
      signal,
    });
    const meta = (await metaResp.json()) as { result?: ArchiveFileMeta[] };
    const files = meta.result || [];
    const want = (entry.format || "epub").toLowerCase();
    const pickByExt = (ext: string) =>
      files.find((f) => f.name?.toLowerCase().endsWith(`.${ext}`) && !f.name?.toLowerCase().includes("_bw."));
    const chosen =
      pickByExt(want) ||
      pickByExt("epub") ||
      pickByExt("pdf") ||
      pickByExt("djvu") ||
      pickByExt("txt");
    if (!chosen?.name) {
      throw new Error("В Internet Archive не найден открытый файл (EPUB/PDF/DjVu/TXT).");
    }
    const ext = chosen.name.split(".").pop()?.toLowerCase() || want;
    const sizeNum = chosen.size ? Number(chosen.size) : undefined;
    return {
      title: entry.title,
      author: entry.author,
      format: ext === "djv" ? "djvu" : ext,
      downloadUrl: `https://archive.org/download/${encodeURIComponent(entry.iaId)}/${encodeURIComponent(chosen.name)}`,
      coverUrl: entry.coverUrl,
      sizeBytes: Number.isFinite(sizeNum) && (sizeNum ?? 0) > 0 ? sizeNum : undefined,
    };
  }
}
