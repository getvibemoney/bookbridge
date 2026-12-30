export type CatalogProtocol = "atom" | "gutendex" | "wikisource" | "openlibrary" | "archive" | "arxiv" | "opds";
export type CatalogSearchField = "all" | "title" | "author";

export interface CatalogFormatVariant {
  format: string;
  adapterId: string;
  sourceLabel: string;
  entry: CatalogBookEntry;
}

export interface CatalogBookEntry {
  id: string;
  adapterId: string;
  title: string;
  author: string;
  lang?: string;
  format: string;
  summary?: string;
  coverUrl?: string;
  downloadUrl?: string;
  detailUrl?: string;
  sourceLabel?: string;
  license?: string;
  isbn?: string;
  year?: number;
  sizeBytes?: number;
  opdsFeedId?: string;
  opdsAuth?: string;
  iaId?: string;
  wikiPage?: string;
  variants?: CatalogFormatVariant[];
  sources?: string[];
}

export interface CatalogSearchOptions {
  lang?: string;
  format?: string;
  searchField?: CatalogSearchField;
  feedId?: string;
  page?: number;
  pageSize?: number;
  signal?: AbortSignal;
}

export interface CatalogResolvedBook {
  title: string;
  author: string;
  format: string;
  downloadUrl: string;
  coverUrl?: string;
  sizeBytes?: number;
  opdsAuth?: string;
  filename?: string;
}

export interface CatalogAdapter {
  readonly id: string;
  readonly label: string;
  readonly badge: string;
  readonly description: string;
  readonly protocol: CatalogProtocol;
  readonly enabledByDefault: boolean;
  readonly supportsSearch: boolean;
  readonly languages: readonly string[];
  browseFeatured(opts?: CatalogSearchOptions): Promise<CatalogBookEntry[]>;
  search(query: string, opts?: CatalogSearchOptions): Promise<CatalogBookEntry[]>;
  resolveBook(entry: CatalogBookEntry, signal?: AbortSignal): Promise<CatalogResolvedBook>;
  buildFile?(entry: CatalogBookEntry, signal?: AbortSignal): Promise<File>;
}

export interface CatalogPageMeta {
  hasMore: boolean;
  partialError?: string;
  rawCount?: number;
  total?: number;
}

const PAGE_META = new WeakMap<CatalogBookEntry[], CatalogPageMeta>();

export function attachPageMeta(entries: CatalogBookEntry[], meta: CatalogPageMeta): CatalogBookEntry[] {
  PAGE_META.set(entries, meta);
  return entries;
}

export function readPageMeta(entries: CatalogBookEntry[]): CatalogPageMeta | undefined {
  return PAGE_META.get(entries);
}

export interface CustomOpdsFeed {
  id: string;
  label: string;
  url: string;
  username?: string;
  password?: string;
  addedAt: number;
}
