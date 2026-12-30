import { BOOKBRIDGE_CONFIG } from "../../generated/ssot";
import { isNonLatinScriptQuery, matchesSearchField } from "./languages";
import { catalogFetch } from "./proxy-fetch";
import {
  attachPageMeta,
  type CatalogAdapter,
  type CatalogBookEntry,
  type CatalogResolvedBook,
  type CatalogSearchOptions,
} from "./types";

const BASE = "https://standardebooks.org";

function epubUrlFromSlug(slugPath: string): string {
  const clean = slugPath.replace(/^\/+|\/+$/g, "");
  const parts = clean.replace(/^ebooks\//, "").split("/").filter(Boolean);
  const fileBase = parts.join("_");
  return `${BASE}/${clean}/downloads/${fileBase}.epub?source=feed`;
}

export class StandardEbooksAdapter implements CatalogAdapter {
  private readonly cfg = BOOKBRIDGE_CONFIG.catalog.adapters.find((a) => a.id === "standard_ebooks")!;
  readonly id = this.cfg.id;
  readonly label = this.cfg.label;
  readonly badge = this.cfg.badge;
  readonly description = this.cfg.description;
  readonly protocol = "atom" as const;
  readonly enabledByDefault = this.cfg.enabled_by_default;
  readonly supportsSearch = this.cfg.supports_search;
  readonly languages = this.cfg.languages;

  async browseFeatured(opts?: CatalogSearchOptions): Promise<CatalogBookEntry[]> {
    if ((opts?.page ?? 1) > 1) return attachPageMeta([], { hasMore: false, rawCount: 0 });
    if (opts?.lang && opts.lang !== "all" && opts.lang !== "en") return attachPageMeta([], { hasMore: false, rawCount: 0 });
    const resp = await catalogFetch(`${BASE}/feeds/atom/new-releases`, { signal: opts?.signal });
    const xmlText = await resp.text();
    const doc = new DOMParser().parseFromString(xmlText, "application/xml");
    const entries = Array.from(doc.getElementsByTagNameNS("*", "entry"));

    const results: CatalogBookEntry[] = [];
    for (const entry of entries) {
      const id = entry.getElementsByTagNameNS("*", "id")[0]?.textContent?.trim() || "";
      const title = entry.getElementsByTagNameNS("*", "title")[0]?.textContent?.trim() || "";
      const author =
        entry.getElementsByTagNameNS("*", "author")[0]?.getElementsByTagNameNS("*", "name")[0]?.textContent?.trim() ||
        "";
      const summary = entry.getElementsByTagNameNS("*", "summary")[0]?.textContent?.trim() || "";
      const thumbEl = entry.getElementsByTagNameNS("*", "thumbnail")[0];
      const coverUrl = thumbEl?.getAttribute("url") || undefined;

      const links = Array.from(entry.getElementsByTagNameNS("*", "link"));
      const epubLink =
        links.find(
          (l) =>
            l.getAttribute("rel") === "enclosure" &&
            l.getAttribute("type") === "application/epub+zip" &&
            !(l.getAttribute("href") || "").includes("_advanced"),
        ) || links.find((l) => l.getAttribute("type") === "application/epub+zip");

      const downloadUrl = epubLink?.getAttribute("href") || (id ? epubUrlFromSlug(new URL(id).pathname) : "");
      if (!title || !downloadUrl) continue;

      results.push({
        id: `se:${id || title}`,
        adapterId: this.id,
        title,
        author,
        lang: "en",
        format: "epub",
        summary,
        coverUrl,
        downloadUrl,
        detailUrl: id || undefined,
        sourceLabel: this.label,
        license: "CC0 / Public Domain",
      });
    }
    return attachPageMeta(results, { hasMore: false, rawCount: results.length });
  }

  async search(query: string, opts?: CatalogSearchOptions): Promise<CatalogBookEntry[]> {
    const q = query.trim();
    if (!q) return this.browseFeatured(opts);
    if (opts?.lang && opts.lang !== "all" && opts.lang !== "en") return attachPageMeta([], { hasMore: false, rawCount: 0 });
    if ((!opts?.lang || opts.lang === "all") && isNonLatinScriptQuery(q)) return attachPageMeta([], { hasMore: false, rawCount: 0 });
    const page = Math.max(1, opts?.page ?? 1);
    const pageParam = page > 1 ? `&page=${page}` : "";
    const resp = await fetch(`${BASE}/ebooks?query=${encodeURIComponent(q)}${pageParam}`, {
      signal: opts?.signal, credentials: "omit", referrerPolicy: "no-referrer", redirect: "error",
    });
    if (!resp.ok) throw new Error(this.label + " HTTP " + resp.status);
    const htmlText = await resp.text();
    const doc = new DOMParser().parseFromString(htmlText, "text/html");
    const items = Array.from(doc.querySelectorAll("ol.ebooks-list > li[about]"));

    const results: CatalogBookEntry[] = [];
    for (const li of items) {
      const slug = li.getAttribute("about") || "";
      const title =
        li.querySelector('p a[property="schema:url"] span[property="schema:name"]')?.textContent?.trim() ||
        li.querySelector("p a")?.textContent?.trim() ||
        "";
      const author =
        li.querySelector('p.author span[property="schema:name"]')?.textContent?.trim() ||
        li.querySelector("p.author")?.textContent?.trim() ||
        "";
      const rawImg = li.querySelector("img")?.getAttribute("src") || "";
      const coverUrl = rawImg ? new URL(rawImg, BASE).toString() : undefined;
      if (!slug || !title) continue;

      results.push({
        id: `se:${slug}`,
        adapterId: this.id,
        title,
        author,
        lang: "en",
        format: "epub",
        coverUrl,
        downloadUrl: epubUrlFromSlug(slug),
        detailUrl: `${BASE}${slug}`,
        sourceLabel: this.label,
        license: "CC0 / Public Domain",
      });
    }
    const filtered = results.filter((entry) => matchesSearchField(entry, q, opts?.searchField));
    const hasNext = Boolean(doc.querySelector('nav a[rel="next"], a[rel="next"]'));
    return attachPageMeta(filtered.length ? filtered : results, { hasMore: hasNext, rawCount: results.length });
  }

  async resolveBook(entry: CatalogBookEntry, signal?: AbortSignal): Promise<CatalogResolvedBook> {
    let downloadUrl = entry.downloadUrl || "";
    if (!downloadUrl && entry.detailUrl) {
      const resp = await catalogFetch(entry.detailUrl, { signal });
      const doc = new DOMParser().parseFromString(await resp.text(), "text/html");
      const epubAnchor = Array.from(doc.querySelectorAll('a[href*=".epub"]')).find(
        (a) => !(a.getAttribute("href") || "").includes("kepub") && !(a.getAttribute("href") || "").includes("_advanced"),
      );
      const href = epubAnchor?.getAttribute("href");
      if (href) downloadUrl = new URL(href, BASE).toString();
    }
    if (!downloadUrl) {
      throw new Error("Не удалось найти EPUB-файл в Standard Ebooks.");
    }
    // Standard Ebooks download URLs serve an XHTML interstitial with <meta http-equiv="refresh" content="0; url=...?download-token=...">
    const probe = await catalogFetch(downloadUrl, { signal });
    const ct = (probe.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("html") || ct.includes("xhtml")) {
      const html = await probe.text();
      const doc = new DOMParser().parseFromString(html, "text/html");
      const refresh = doc.querySelector('meta[http-equiv="refresh" i]')?.getAttribute("content") || "";
      const urlMatch = /url=([^;\s]+)/i.exec(refresh);
      const directAnchor = Array.from(doc.querySelectorAll('a[href*="download-token"]'))[0]?.getAttribute("href");
      const resolvedPath = urlMatch?.[1] || directAnchor;
      if (resolvedPath) {
        downloadUrl = new URL(resolvedPath, BASE).toString();
      }
    } else {
      await probe.body?.cancel().catch(() => {});
    }
    return {
      title: entry.title,
      author: entry.author,
      format: "epub",
      downloadUrl,
      coverUrl: entry.coverUrl,
    };
  }
}
