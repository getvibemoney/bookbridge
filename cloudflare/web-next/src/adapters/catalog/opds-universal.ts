import { BOOKBRIDGE_CONFIG } from "../../generated/ssot";
import { randomHex32 } from "../../lib/format-converter";
import { formatFromHrefOrMime, isSupportedBookHrefOrMime } from "../../lib/formats";
import { STORES, idbGet, idbPut } from "../storage/local-db";
import { matchesSearchField } from "./languages";
import { catalogFetch, encodeBasicAuth } from "./proxy-fetch";
import {
  attachPageMeta,
  type CatalogAdapter,
  type CatalogBookEntry,
  type CatalogResolvedBook,
  type CatalogSearchOptions,
  type CustomOpdsFeed,
} from "./types";

const OPDS_FEEDS_KEY = "opds_feeds";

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
): { entries: CatalogBookEntry[]; searchTemplate?: string; nextUrl?: string } {
  const doc = new DOMParser().parseFromString(xmlText, "application/xml");
  const topLinks = Array.from(doc.documentElement?.children || []).filter((el) => el.localName === "link");
  const searchLink = topLinks.find((l) => l.getAttribute("rel") === "search")?.getAttribute("href");
  const searchTemplate = searchLink ? resolveRelUrl(searchLink, baseUrl) : undefined;
  const nextLink = topLinks
    .find((l) => (l.getAttribute("rel") || "").toLowerCase().split(/\s+/).includes("next"))
    ?.getAttribute("href");
  const nextUrl = nextLink ? resolveRelUrl(nextLink, baseUrl) : undefined;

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
      return (
        (rel.includes("acquisition") || rel === "enclosure") &&
        isSupportedBookHrefOrMime(l.getAttribute("href") || "", l.getAttribute("type") || undefined)
      );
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
      format: formatFromHrefOrMime(downloadUrl, mime),
      summary: summary || undefined,
      coverUrl: coverHref ? resolveRelUrl(coverHref, baseUrl) : undefined,
      downloadUrl,
      sourceLabel: feedMeta.feedLabel || "OPDS 1.2",
      opdsFeedId: feedMeta.feedId,
      opdsAuth: feedMeta.opdsAuth,
    });
  }
  return { entries, searchTemplate, nextUrl };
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
): { entries: CatalogBookEntry[]; searchTemplate?: string; nextUrl?: string } {
  const searchLink = feed.links?.find((l) => l.rel === "search" || (Array.isArray(l.rel) && l.rel.includes("search")))?.href;
  const searchTemplate = searchLink ? resolveRelUrl(searchLink, baseUrl) : undefined;
  const nextLink = feed.links?.find((l) => l.rel === "next" || (Array.isArray(l.rel) && l.rel.includes("next")))?.href;
  const nextUrl = nextLink ? resolveRelUrl(nextLink, baseUrl) : undefined;
  const entries: CatalogBookEntry[] = [];

  for (const pub of feed.publications || []) {
    const title = readOpds2Title(pub.metadata?.title);
    const acq = (pub.links || []).find((l) => {
      const rels = Array.isArray(l.rel) ? l.rel : l.rel ? [l.rel] : [];
      const isAcq = rels.some((r) => r.includes("acquisition") || r === "enclosure");
      return isAcq && isSupportedBookHrefOrMime(l.href || "", l.type);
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
      format: formatFromHrefOrMime(downloadUrl, acq.type),
      summary: pub.metadata?.description,
      coverUrl: coverHref ? resolveRelUrl(coverHref, baseUrl) : undefined,
      downloadUrl,
      sourceLabel: feedMeta.feedLabel || "OPDS 2.0",
      opdsFeedId: feedMeta.feedId,
      opdsAuth: feedMeta.opdsAuth,
    });
  }
  return { entries, searchTemplate, nextUrl };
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

  private pageCursors = new Map<string, Map<number, { url: string; serverFiltered: boolean }>>();

  private cursorMapFor(key: string): Map<number, { url: string; serverFiltered: boolean }> {
    let m = this.pageCursors.get(key);
    if (!m) {
      m = new Map<number, { url: string; serverFiltered: boolean }>();
      this.pageCursors.set(key, m);
    }
    return m;
  }

  private async pickFeeds(feedId?: string): Promise<CustomOpdsFeed[]> {
    const feeds = await listOpdsFeeds();
    if (!feeds.length) return [];
    if (feedId) {
      const found = feeds.find((f) => f.id === feedId);
      return found ? [found] : [];
    }
    return feeds;
  }

  private async loadFeed(
    feed: CustomOpdsFeed,
    targetUrl: string,
    signal?: AbortSignal,
  ): Promise<{ entries: CatalogBookEntry[]; searchTemplate?: string; nextUrl?: string }> {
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

  private async loadFeedPage(
    feed: CustomOpdsFeed,
    mode: "browse" | "search",
    query: string,
    opts?: CatalogSearchOptions,
  ): Promise<{ entries: CatalogBookEntry[]; hasMore: boolean }> {
    const page = Math.max(1, opts?.page ?? 1);
    const q = query.trim();
    const cursorKey = `${feed.id}::${mode}::${q.toLowerCase()}::${opts?.searchField || "all"}`;
    const cursors = this.cursorMapFor(cursorKey);

    let loaded: { entries: CatalogBookEntry[]; searchTemplate?: string; nextUrl?: string };
    let usedSearchTemplate = false;

    if (page === 1) {
      cursors.clear();
      const initial = await this.loadFeed(feed, feed.url, opts?.signal);
      if (mode === "search" && q && initial.searchTemplate && (initial.searchTemplate.includes("{searchTerms}") || initial.searchTemplate.includes("{query}"))) {
        usedSearchTemplate = true;
        const url = initial.searchTemplate
          .replace("{searchTerms}", encodeURIComponent(q))
          .replace("{query}", encodeURIComponent(q));
        loaded = await this.loadFeed(feed, url, opts?.signal);
      } else {
        loaded = initial;
      }
    } else {
      const nextCursor = cursors.get(page);
      if (!nextCursor) return { entries: [], hasMore: false };
      usedSearchTemplate = nextCursor.serverFiltered;
      loaded = await this.loadFeed(feed, nextCursor.url, opts?.signal);
    }

    if (loaded.nextUrl) {
      cursors.set(page + 1, { url: loaded.nextUrl, serverFiltered: usedSearchTemplate });
    }

    let entries = loaded.entries;
    if (mode === "search" && q) {
      if (usedSearchTemplate) {
        const filtered = entries.filter((entry) => matchesSearchField(entry, q, opts?.searchField));
        entries = filtered.length ? filtered : entries;
      } else {
        const ql = q.toLowerCase();
        entries = entries.filter((e) => {
          if (opts?.searchField === "author") return e.author.toLowerCase().includes(ql);
          if (opts?.searchField === "title") return e.title.toLowerCase().includes(ql);
          return `${e.title} ${e.author}`.toLowerCase().includes(ql);
        });
      }
    }

    return { entries, hasMore: Boolean(loaded.nextUrl) };
  }

  async browseFeatured(opts?: CatalogSearchOptions): Promise<CatalogBookEntry[]> {
    const feeds = await this.pickFeeds(opts?.feedId);
    if (!feeds.length) return attachPageMeta([], { hasMore: false, rawCount: 0 });
    const settled = await Promise.allSettled(feeds.map((f) => this.loadFeedPage(f, "browse", "", opts)));
    const entries: CatalogBookEntry[] = [];
    let anyMore = false;
    let firstErr: unknown = null;
    for (const r of settled) {
      if (r.status === "fulfilled") {
        entries.push(...r.value.entries);
        if (r.value.hasMore) anyMore = true;
      } else if (!firstErr) {
        firstErr = r.reason;
      }
    }
    if (!entries.length && firstErr && feeds.length === 1) throw firstErr;
    return attachPageMeta(entries, { hasMore: anyMore, rawCount: entries.length });
  }

  async search(query: string, opts?: CatalogSearchOptions): Promise<CatalogBookEntry[]> {
    const feeds = await this.pickFeeds(opts?.feedId);
    if (!feeds.length) return attachPageMeta([], { hasMore: false, rawCount: 0 });
    const settled = await Promise.allSettled(feeds.map((f) => this.loadFeedPage(f, "search", query, opts)));
    const entries: CatalogBookEntry[] = [];
    let anyMore = false;
    let firstErr: unknown = null;
    for (const r of settled) {
      if (r.status === "fulfilled") {
        entries.push(...r.value.entries);
        if (r.value.hasMore) anyMore = true;
      } else if (!firstErr) {
        firstErr = r.reason;
      }
    }
    if (!entries.length && firstErr && feeds.length === 1) throw firstErr;
    return attachPageMeta(entries, { hasMore: anyMore, rawCount: entries.length });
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
