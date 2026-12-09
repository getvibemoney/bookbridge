import { BOOKBRIDGE_CONFIG } from "../../generated/ssot";
import { randomHex32 } from "../../lib/format-converter";
import { STORES, idbGet, idbPut } from "../storage/local-db";
import { catalogFetch, encodeBasicAuth } from "./proxy-fetch";
import type {
  CatalogAdapter,
  CatalogBookEntry,
  CatalogResolvedBook,
  CatalogSearchOptions,
  CustomOpdsFeed,
} from "./types";

const OPDS_FEEDS_KEY = "opds_feeds";

const ACQ_FORMAT_BY_MIME: Record<string, string> = {
  "application/epub+zip": "epub",
  "application/pdf": "pdf",
  "application/fb2+xml": "fb2",
  "application/x-fictionbook+xml": "fb2",
  "application/fb2": "fb2",
  "text/plain": "txt",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/x-mobipocket-ebook": "mobi",
  "application/vnd.amazon.ebook": "azw3",
  "application/vnd.comicbook+zip": "cbz",
  "image/vnd.djvu": "djvu",
  "image/x-djvu": "djvu",
  "text/html": "html",
  "text/markdown": "md",
};

function formatFromHref(href: string, mime?: string): string {
  if (mime) {
    const clean = mime.split(";")[0].trim().toLowerCase();
    if (ACQ_FORMAT_BY_MIME[clean]) return ACQ_FORMAT_BY_MIME[clean];
  }
  const m = /\.([a-z0-9]{2,5})(?:$|\?)/i.exec(href);
  const ext = m?.[1]?.toLowerCase() || "";
  if (["epub", "pdf", "fb2", "txt", "docx", "mobi", "azw3", "cbz", "djvu", "djv", "html", "htm", "md"].includes(ext)) return ext;
  return "epub";
}

function resolveRelUrl(href: string, baseUrl: string): string {
  try {
    return new URL(href, baseUrl).toString();
  } catch {
    return href;
  }
}

export async function listOpdsFeeds(): Promise<CustomOpdsFeed[]> {
  const stored = await idbGet<CustomOpdsFeed[]>(STORES.KV, OPDS_FEEDS_KEY);
  return Array.isArray(stored) ? stored : [];
}

export async function saveOpdsFeed(input: {
  label: string;
  url: string;
  username?: string;
  password?: string;
}): Promise<CustomOpdsFeed> {
  const feeds = await listOpdsFeeds();
  const feed: CustomOpdsFeed = {
    id: randomHex32(),
    label: input.label.trim() || new URL(input.url).hostname,
    url: input.url.trim(),
    username: input.username?.trim() || undefined,
    password: input.password || undefined,
    addedAt: Math.floor(Date.now() / 1000),
  };
  await idbPut(STORES.KV, [feed, ...feeds], OPDS_FEEDS_KEY);
  return feed;
}

export async function removeOpdsFeed(id: string): Promise<CustomOpdsFeed[]> {
  const feeds = await listOpdsFeeds();
  const next = feeds.filter((f) => f.id !== id);
  await idbPut(STORES.KV, next, OPDS_FEEDS_KEY);
  return next;
}

export function parseOpds12Atom(
  xmlText: string,
  baseUrl: string,
  feedMeta: { adapterId: string; feedId?: string; feedLabel?: string; opdsAuth?: string },
): { entries: CatalogBookEntry[]; searchTemplate?: string } {
  const doc = new DOMParser().parseFromString(xmlText, "application/xml");
  const topLinks = Array.from(doc.documentElement?.children || []).filter((el) => el.localName === "link");
  const searchLink = topLinks.find((l) => l.getAttribute("rel") === "search")?.getAttribute("href");
  const searchTemplate = searchLink ? resolveRelUrl(searchLink, baseUrl) : undefined;

  const entries: CatalogBookEntry[] = [];
  for (const entry of Array.from(doc.getElementsByTagNameNS("*", "entry"))) {
    const title = entry.getElementsByTagNameNS("*", "title")[0]?.textContent?.trim() || "";
    const author =
      entry.getElementsByTagNameNS("*", "author")[0]?.getElementsByTagNameNS("*", "name")[0]?.textContent?.trim() ||
      "";
    const summary =
      entry.getElementsByTagNameNS("*", "summary")[0]?.textContent?.trim() ||
      entry.getElementsByTagNameNS("*", "content")[0]?.textContent?.trim() ||
      "";
    const links = Array.from(entry.getElementsByTagNameNS("*", "link"));
    const acqLink = links.find((l) => {
      const rel = (l.getAttribute("rel") || "").toLowerCase();
      const mime = (l.getAttribute("type") || "").split(";")[0].trim().toLowerCase();
      return (rel.includes("acquisition") || rel === "enclosure") && Boolean(ACQ_FORMAT_BY_MIME[mime] || /\.(epub|pdf|fb2|txt|docx|mobi|azw3|cbz|djvu|djv|html?|md)(\?|$)/i.test(l.getAttribute("href") || ""));
    });
    const href = acqLink?.getAttribute("href");
    if (!title || !href) continue;

    const imgLink = links.find((l) => {
      const rel = (l.getAttribute("rel") || "").toLowerCase();
      return rel.includes("image") || rel.includes("thumbnail");
    });
    const coverHref = imgLink?.getAttribute("href");
    const mime = acqLink?.getAttribute("type") || "";
    const downloadUrl = resolveRelUrl(href, baseUrl);
    const idRaw = entry.getElementsByTagNameNS("*", "id")[0]?.textContent?.trim() || downloadUrl;

    entries.push({
      id: `opds12:${idRaw}`,
      adapterId: feedMeta.adapterId,
      title,
      author,
      format: formatFromHref(downloadUrl, mime),
      summary: summary || undefined,
      coverUrl: coverHref ? resolveRelUrl(coverHref, baseUrl) : undefined,
      downloadUrl,
      sourceLabel: feedMeta.feedLabel || "OPDS 1.2",
      opdsFeedId: feedMeta.feedId,
      opdsAuth: feedMeta.opdsAuth,
    });
  }
  return { entries, searchTemplate };
}

interface Opds2Link {
  href?: string;
  type?: string;
  rel?: string | string[];
}

interface Opds2Publication {
  metadata?: {
    identifier?: string;
    title?: string | Record<string, string>;
    author?: string | { name?: string } | Array<string | { name?: string }>;
    language?: string | string[];
    description?: string;
  };
  links?: Opds2Link[];
  images?: Opds2Link[];
}

interface Opds2Feed {
  publications?: Opds2Publication[];
  links?: Opds2Link[];
}

function readOpds2Title(t: string | Record<string, string> | undefined): string {
  if (!t) return "";
  if (typeof t === "string") return t.trim();
  return Object.values(t)[0]?.trim() || "";
}

function readOpds2Author(a: NonNullable<Opds2Publication["metadata"]>["author"]): string {
  if (!a) return "";
  if (typeof a === "string") return a.trim();
  const first = Array.isArray(a) ? a[0] : a;
  if (!first) return "";
  return typeof first === "string" ? first.trim() : first.name?.trim() || "";
}

export function parseOpds20Json(
  feed: Opds2Feed,
  baseUrl: string,
  feedMeta: { adapterId: string; feedId?: string; feedLabel?: string; opdsAuth?: string },
): { entries: CatalogBookEntry[]; searchTemplate?: string } {
  const searchLink = feed.links?.find((l) => l.rel === "search" || (Array.isArray(l.rel) && l.rel.includes("search")))?.href;
  const searchTemplate = searchLink ? resolveRelUrl(searchLink, baseUrl) : undefined;
  const entries: CatalogBookEntry[] = [];

  for (const pub of feed.publications || []) {
    const title = readOpds2Title(pub.metadata?.title);
    const acq = (pub.links || []).find((l) => {
      const rels = Array.isArray(l.rel) ? l.rel : l.rel ? [l.rel] : [];
      const isAcq = rels.some((r) => r.includes("acquisition") || r === "enclosure");
      const mime = (l.type || "").split(";")[0].trim().toLowerCase();
      return isAcq && Boolean(ACQ_FORMAT_BY_MIME[mime] || /\.(epub|pdf|fb2|txt|docx|mobi|azw3|cbz|djvu|djv|html?|md)(\?|$)/i.test(l.href || ""));
    });
    if (!title || !acq?.href) continue;
    const downloadUrl = resolveRelUrl(acq.href, baseUrl);
    const coverHref = pub.images?.[0]?.href || (pub.links || []).find((l) => l.rel === "http://opds-spec.org/image")?.href;
    const lang = Array.isArray(pub.metadata?.language) ? pub.metadata?.language[0] : pub.metadata?.language;

    entries.push({
      id: `opds20:${pub.metadata?.identifier || downloadUrl}`,
      adapterId: feedMeta.adapterId,
      title,
      author: readOpds2Author(pub.metadata?.author),
      lang: lang?.slice(0, 2),
      format: formatFromHref(downloadUrl, acq.type),
      summary: pub.metadata?.description,
      coverUrl: coverHref ? resolveRelUrl(coverHref, baseUrl) : undefined,
      downloadUrl,
      sourceLabel: feedMeta.feedLabel || "OPDS 2.0",
      opdsFeedId: feedMeta.feedId,
      opdsAuth: feedMeta.opdsAuth,
    });
  }
  return { entries, searchTemplate };
}

export class OpdsUniversalAdapter implements CatalogAdapter {
  private readonly cfg = BOOKBRIDGE_CONFIG.catalog.adapters.find((a) => a.id === "opds")!;
  readonly id = this.cfg.id;
  readonly label = this.cfg.label;
  readonly badge = this.cfg.badge;
  readonly description = this.cfg.description;
  readonly protocol = "opds" as const;
  readonly enabledByDefault = this.cfg.enabled_by_default;
  readonly supportsSearch = this.cfg.supports_search;
  readonly languages = this.cfg.languages;

  private async pickFeed(feedId?: string): Promise<CustomOpdsFeed | null> {
    const feeds = await listOpdsFeeds();
    if (!feeds.length) return null;
    if (feedId) return feeds.find((f) => f.id === feedId) || feeds[0];
    return feeds[0];
  }

  private async loadFeed(
    feed: CustomOpdsFeed,
    targetUrl: string,
    signal?: AbortSignal,
  ): Promise<{ entries: CatalogBookEntry[]; searchTemplate?: string }> {
    const opdsAuth = encodeBasicAuth(feed.username, feed.password);
    const resp = await catalogFetch(targetUrl, { opdsAuth, signal });
    const ct = (resp.headers.get("content-type") || "").toLowerCase();
    const raw = await resp.text();
    const meta = {
      adapterId: this.id,
      feedId: feed.id,
      feedLabel: feed.label,
      opdsAuth,
    };

    if (ct.includes("json") || raw.trimStart().startsWith("{")) {
      const data = JSON.parse(raw) as Opds2Feed;
      return parseOpds20Json(data, targetUrl, meta);
    }
    return parseOpds12Atom(raw, targetUrl, meta);
  }

  async browseFeatured(opts?: CatalogSearchOptions): Promise<CatalogBookEntry[]> {
    const feed = await this.pickFeed(opts?.feedId);
    if (!feed) return [];
    const { entries } = await this.loadFeed(feed, feed.url, opts?.signal);
    return entries;
  }

  async search(query: string, opts?: CatalogSearchOptions): Promise<CatalogBookEntry[]> {
    const feed = await this.pickFeed(opts?.feedId);
    if (!feed) return [];
    const q = query.trim();
    const initial = await this.loadFeed(feed, feed.url, opts?.signal);
    if (!q) return initial.entries;
    if (initial.searchTemplate && (initial.searchTemplate.includes("{searchTerms}") || initial.searchTemplate.includes("{query}"))) {
      const url = initial.searchTemplate
        .replace("{searchTerms}", encodeURIComponent(q))
        .replace("{query}", encodeURIComponent(q));
      const found = await this.loadFeed(feed, url, opts?.signal);
      return found.entries;
    }
    const ql = q.toLowerCase();
    return initial.entries.filter((e) => `${e.title} ${e.author}`.toLowerCase().includes(ql));
  }

  async resolveBook(entry: CatalogBookEntry): Promise<CatalogResolvedBook> {
    if (!entry.downloadUrl) throw new Error("В OPDS-записи отсутствует ссылка на скачивание.");
    return {
      title: entry.title,
      author: entry.author,
      format: entry.format || "epub",
      downloadUrl: entry.downloadUrl,
      coverUrl: entry.coverUrl,
      opdsAuth: entry.opdsAuth,
    };
  }
}
