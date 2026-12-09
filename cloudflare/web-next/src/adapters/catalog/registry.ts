import { BOOKBRIDGE_CONFIG } from "../../generated/ssot";
import { STORES, idbGet, idbPut } from "../storage/local-db";
import { ArxivAdapter } from "./arxiv";
import { GutendexAdapter } from "./gutendex";
import { InternetArchiveAdapter } from "./internet-archive";
import { OpenLibraryAdapter } from "./open-library";
import { OpdsUniversalAdapter } from "./opds-universal";
import { StandardEbooksAdapter } from "./standard-ebooks";
import type { CatalogAdapter, CatalogBookEntry } from "./types";
import { WikisourceAdapter } from "./wikisource";

const ENABLED_ADAPTERS_KEY = "catalog_enabled_adapters";

const ADAPTERS: readonly CatalogAdapter[] = [
  new StandardEbooksAdapter(),
  new GutendexAdapter(),
  new WikisourceAdapter(),
  new OpenLibraryAdapter(),
  new InternetArchiveAdapter(),
  new ArxivAdapter(),
  new OpdsUniversalAdapter(),
];

export function getAllCatalogAdapters(): readonly CatalogAdapter[] {
  return ADAPTERS;
}

export function getCatalogAdapter(id: string): CatalogAdapter | undefined {
  return ADAPTERS.find((a) => a.id === id);
}

export async function getEnabledAdapterIds(): Promise<Set<string>> {
  const saved = await idbGet<Record<string, boolean>>(STORES.KV, ENABLED_ADAPTERS_KEY);
  const out = new Set<string>();
  for (const a of ADAPTERS) {
    const enabled = saved && typeof saved[a.id] === "boolean" ? saved[a.id] : a.enabledByDefault;
    if (enabled) out.add(a.id);
  }
  return out;
}

export async function setAdapterEnabled(id: string, enabled: boolean): Promise<Set<string>> {
  const saved = (await idbGet<Record<string, boolean>>(STORES.KV, ENABLED_ADAPTERS_KEY)) ?? {};
  const next = { ...saved, [id]: enabled };
  await idbPut(STORES.KV, next, ENABLED_ADAPTERS_KEY);
  return getEnabledAdapterIds();
}

export function getStarterCatalogBooks(): CatalogBookEntry[] {
  return BOOKBRIDGE_CONFIG.catalog.starter_books.map((b) => {
    const adapter = getCatalogAdapter(b.adapter_id);
    return {
      id: b.id,
      adapterId: b.adapter_id,
      title: b.title,
      author: b.author,
      lang: b.lang,
      format: b.format,
      summary: b.summary,
      coverUrl: "cover_url" in b ? b.cover_url : undefined,
      downloadUrl: "download_url" in b ? b.download_url : undefined,
      wikiPage: "wiki_page" in b ? b.wiki_page : undefined,
      sourceLabel: adapter?.label || b.adapter_id,
      license: "Public Domain",
    };
  });
}
