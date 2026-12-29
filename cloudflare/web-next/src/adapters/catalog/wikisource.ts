import { BOOKBRIDGE_CONFIG } from "../../generated/ssot";
import { buildEpubBlob } from "../../lib/format-converter";
import { detectQueryScriptLanguages, matchesSearchField } from "./languages";
import { catalogFetch } from "./proxy-fetch";
import {
  attachPageMeta,
  type CatalogAdapter,
  type CatalogBookEntry,
  type CatalogResolvedBook,
  type CatalogSearchOptions,
} from "./types";

interface WikisourceSearchHit {
  pageid: number;
  title: string;
  snippet?: string;
}

interface WikisourceParseResp {
  parse?: {
    title?: string;
    text?: { "*"?: string };
    links?: Array<{ ns?: number; "*"?: string }>;
  };
}

function escapeXml(value: string): string {
  return String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function stripHtml(raw: string): string {
  return raw.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
}

const WIKI_SKIP_NS_RE = /^(?:Talk|Обсуждение|Diskussion|Discussion|Discusión|Category|Категория|Kategorie|Catégorie|Categoría|Template|Шаблон|Vorlage|Modèle|Plantilla|Index|Индекс|Page|Страница|Seite|Página|Wikisource|Викитека|Author|Автор|Auteur|Portal|Портал|Help|Справка|User|Участник|File|Файл|MediaWiki):/i;

function splitTitleAndAuthor(rawTitle: string): { title: string; author: string } {
  const withoutEdition = rawTitle.includes("/") ? rawTitle.split("/")[0].trim() : rawTitle.trim();
  const editionSuffix = rawTitle.includes("/") ? rawTitle.split("/").slice(1).join("/").trim() : "";
  const m = /^(.+?)\s*\(([^()]+)\)\s*$/.exec(withoutEdition);
  if (m && m[1] && m[2]) {
    const title = editionSuffix ? `${m[1].trim()} (${editionSuffix})` : m[1].trim();
    return { title, author: m[2].trim() };
  }
  return { title: rawTitle.trim(), author: "" };
}

function extractCleanChapterHtml(rawHtml: string, fallbackHeading: string): {
  html: string;
  paragraphCount: number;
} {
  const doc = new DOMParser().parseFromString(rawHtml, "text/html");
  const root = doc.querySelector(".mw-parser-output") || doc.body;
  for (const sel of [
    "table",
    ".mw-editsection",
    ".noprint",
    ".headertemplate",
    ".ws-header",
    ".ws-footer",
    ".navbox",
    ".toc",
    ".catlinks",
    "style",
    "script",
    "sup.reference",
    ".mw-empty-elt",
  ]) {
    for (const el of Array.from(root.querySelectorAll(sel))) el.remove();
  }

  const blocks: string[] = [];
  let paragraphCount = 0;
  for (const node of Array.from(root.querySelectorAll("h1, h2, h3, h4, p, blockquote"))) {
    // Skip nested blocks inside already-processed blocks.
    if (node.parentElement?.closest("p, blockquote")) continue;
    const text = (node.textContent || "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const tag = node.tagName.toLowerCase();
    if (tag.startsWith("h")) {
      blocks.push(`<${tag}>${escapeXml(text)}</${tag}>`);
    } else if (tag === "blockquote") {
      blocks.push(`<blockquote><p>${escapeXml(text)}</p></blockquote>`);
      paragraphCount++;
    } else {
      blocks.push(`<p>${escapeXml(text)}</p>`);
      paragraphCount++;
    }
  }

  const heading = `<h2>${escapeXml(fallbackHeading)}</h2>`;
  return {
    html: blocks.length ? `${heading}\n${blocks.join("\n")}` : `${heading}\n<p></p>`,
    paragraphCount,
  };
}

async function fetchWikiParse(
  lang: string,
  page: string,
  signal?: AbortSignal,
): Promise<{ title: string; html: string; links: string[] }> {
  const url =
    `https://${lang}.wikisource.org/w/api.php?action=parse&page=${encodeURIComponent(page)}` +
    `&prop=text|links&redirects=1&format=json`;
  const resp = await catalogFetch(url, { signal });
  const data = (await resp.json()) as WikisourceParseResp;
  const parsed = data.parse;
  if (!parsed?.text?.["*"]) {
    throw new Error(`Страница «${page}» не найдена в Викитеке.`);
  }
  const links = (parsed.links || [])
    .filter((l) => (l.ns === 0 || l.ns === undefined) && typeof l["*"] === "string")
    .map((l) => l["*"]!);
  return {
    title: parsed.title || page,
    html: parsed.text["*"],
    links,
  };
}

export class WikisourceAdapter implements CatalogAdapter {
  private readonly cfg = BOOKBRIDGE_CONFIG.catalog.adapters.find((a) => a.id === "wikisource")!;
  readonly id = this.cfg.id;
  readonly label = this.cfg.label;
  readonly badge = this.cfg.badge;
  readonly description = this.cfg.description;
  readonly protocol = "wikisource" as const;
  readonly enabledByDefault = this.cfg.enabled_by_default;
  readonly supportsSearch = this.cfg.supports_search;
  readonly languages = this.cfg.languages;

  async browseFeatured(opts?: CatalogSearchOptions): Promise<CatalogBookEntry[]> {
    if ((opts?.page ?? 1) > 1) return attachPageMeta([], { hasMore: false, rawCount: 0 });
    const lang = opts?.lang && opts.lang !== "all" ? opts.lang : "all";
    const starters = BOOKBRIDGE_CONFIG.catalog.starter_books.filter(
      (b) => b.adapter_id === "wikisource" && (lang === "all" || b.lang === lang),
    );
    const entries: CatalogBookEntry[] = starters.map((b) => ({
      id: b.id,
      adapterId: this.id,
      title: b.title,
      author: b.author,
      lang: b.lang,
      format: b.format,
      summary: b.summary,
      wikiPage: "wiki_page" in b ? b.wiki_page : b.title,
      detailUrl: `https://${b.lang}.wikisource.org/wiki/${encodeURIComponent(("wiki_page" in b ? b.wiki_page : b.title).replace(/\s+/g, "_"))}`,
      sourceLabel: this.label,
      license: "CC BY-SA / Public Domain",
    }));

    if (lang === "en" || lang === "all") {
      entries.push({
        id: "ws-en-dubliners",
        adapterId: this.id,
        title: "Dubliners",
        author: "James Joyce",
        lang: "en",
        format: "epub",
        summary: "Fifteen short stories depicting middle-class life in early 20th-century Dublin.",
        wikiPage: "Dubliners",
        detailUrl: "https://en.wikisource.org/wiki/Dubliners",
        sourceLabel: this.label,
        license: "Public Domain (Wikisource)",
      });
    }
    return attachPageMeta(entries, { hasMore: false, rawCount: entries.length });
  }

  async search(query: string, opts?: CatalogSearchOptions): Promise<CatalogBookEntry[]> {
    const q = query.trim();
    if (!q) return this.browseFeatured(opts);
    const page = Math.max(1, opts?.page ?? 1);
    const pageSize = Math.max(10, opts?.pageSize ?? BOOKBRIDGE_CONFIG.catalog.federated.page_size ?? 40);
    const srlimit = Math.min(50, pageSize);
    const sroffset = (page - 1) * srlimit;
    const detected = detectQueryScriptLanguages(q);
    const supported = BOOKBRIDGE_CONFIG.languages as Record<string, string>;
    const lang =
      opts?.lang && opts.lang !== "all" && opts.lang in supported
        ? opts.lang
        : detected.find((c) => c in supported) || "en";
    const quotedTitle = q.includes(" ") ? `intitle:"${q.replace(/"/g, " ")}"` : `intitle:${q}`;
    const srsearch = opts?.searchField === "title" ? quotedTitle : q;
    const runQuery = async (term: string) => {
      const apiUrl = `https://${lang}.wikisource.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(term)}&srnamespace=0&srlimit=${srlimit}&sroffset=${sroffset}&format=json`;
      const resp = await catalogFetch(apiUrl, { signal: opts?.signal });
      const data = (await resp.json()) as { continue?: unknown; query?: { searchinfo?: { totalhits?: number }; search?: WikisourceSearchHit[] } };
      return {
        hits: data.query?.search || [],
        hasMore: Boolean(data.continue),
        total: data.query?.searchinfo?.totalhits,
      };
    };
    let res = await runQuery(srsearch);
    if (!res.hits.length && srsearch !== q) res = await runQuery(q);

    const mapped = res.hits
      .filter((h) => !WIKI_SKIP_NS_RE.test(h.title))
      .map((h) => {
        const parsed = splitTitleAndAuthor(h.title);
        return {
          id: `ws:${lang}:${h.pageid}`,
          adapterId: this.id,
          title: parsed.title,
          author: parsed.author,
          lang,
          format: "epub",
          summary: h.snippet ? stripHtml(h.snippet) : undefined,
          wikiPage: h.title,
          detailUrl: `https://${lang}.wikisource.org/wiki/${encodeURIComponent(h.title.replace(/\s+/g, "_"))}`,
          sourceLabel: this.label,
          license: "Public Domain (Wikisource)",
        };
      });
    const fieldFiltered = mapped.filter((entry) => matchesSearchField(entry, q, opts?.searchField));
    return attachPageMeta(fieldFiltered.length ? fieldFiltered : mapped, {
      hasMore: res.hasMore && res.hits.length > 0,
      rawCount: res.hits.length,
      total: res.total,
    });
  }

  async resolveBook(entry: CatalogBookEntry): Promise<CatalogResolvedBook> {
    return {
      title: entry.title,
      author: entry.author,
      format: "epub",
      downloadUrl: entry.detailUrl || `https://${entry.lang || "ru"}.wikisource.org/`,
      coverUrl: entry.coverUrl,
    };
  }

  async buildFile(entry: CatalogBookEntry, signal?: AbortSignal): Promise<File> {
    const supported = BOOKBRIDGE_CONFIG.languages as Record<string, string>;
    const lang = entry.lang && entry.lang in supported ? entry.lang : "ru";
    const rootPage = entry.wikiPage || entry.title;
    let parsed = await fetchWikiParse(lang, rootPage, signal);
    let extracted = extractCleanChapterHtml(parsed.html, entry.title);
    const chapters: Array<{ title: string; html: string }> = [];

    // Follow modern edition / chapter subpages if root page is a table of contents
    if (extracted.paragraphCount < 5) {
      const subPrefix = `${parsed.title}/`;
      const subLinks = parsed.links.filter((l) => l.startsWith(subPrefix));
      const edition = subLinks.find((l) => /\(СО\)|modern/i.test(l)) || subLinks.find((l) => !/(глава|chapter|часть|part)\s/i.test(l));

      if (edition) {
        const edParsed = await fetchWikiParse(lang, edition, signal);
        const edExtracted = extractCleanChapterHtml(edParsed.html, entry.title);
        if (edExtracted.paragraphCount >= 5) {
          parsed = edParsed;
          extracted = edExtracted;
        } else {
          const edChapters = edParsed.links.filter((l) => l.startsWith(`${edParsed.title}/`));
          if (edChapters.length) subLinks.splice(0, subLinks.length, ...edChapters);
        }
      }

      if (extracted.paragraphCount < 5 && subLinks.length > 0) {
        const maxChapters = BOOKBRIDGE_CONFIG.catalog.federated.max_wikisource_chapters ?? 200;
        const toFetch = subLinks.slice(0, maxChapters);
        let failedChapters = 0;
        for (let i = 0; i < toFetch.length; i += 4) {
          const batch = toFetch.slice(i, i + 4);
          const pages = await Promise.all(
            batch.map((p) =>
              fetchWikiParse(lang, p, signal).catch(() => {
                failedChapters++;
                return null;
              }),
            ),
          );
          for (const p of pages) {
            if (!p) continue;
            const chTitle = p.title.split("/").pop() || p.title;
            const ch = extractCleanChapterHtml(p.html, chTitle);
            if (ch.paragraphCount > 0) chapters.push({ title: chTitle, html: ch.html });
          }
        }
        if (failedChapters > 0 && chapters.length === 0) {
          throw new Error(`Не удалось загрузить главы книги из Викитеки (${failedChapters} ошибок). Повторите попытку позже.`);
        }
        if (failedChapters > 0 || subLinks.length > maxChapters) {
          const skippedCount = failedChapters + Math.max(0, subLinks.length - maxChapters);
          chapters.push({
            title: "Примечание о загрузке",
            html: `<h2>Примечание о загрузке</h2><p>Не все разделы Викитеки удалось загрузить за один проход (пропущено: ${skippedCount}). Полная версия доступна на странице источника.</p>`,
          });
        }
      }
    }

    if (chapters.length === 0) {
      chapters.push({ title: entry.title, html: extracted.html });
    }

    const epubBlob = await buildEpubBlob({
      title: entry.title,
      author: entry.author,
      chapters,
      lang,
    });
    const safeBase = entry.title.replace(/[\\/:*?"<>|\r\n]+/g, " ").trim().slice(0, 80) || "wikisource-book";
    return new File([epubBlob], `${safeBase}.epub`, { type: "application/epub+zip" });
  }
}
