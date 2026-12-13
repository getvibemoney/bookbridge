import { BOOKBRIDGE_CONFIG } from "../generated/ssot";

export interface FormatRegistryEntry {
  readonly mime: string;
  readonly extra_mimes: readonly string[];
  readonly group: string;
  readonly label: string;
  readonly engine: string;
  readonly native_foliate: boolean;
  readonly prepared_epub: boolean;
  readonly starter_supported: boolean;
}

export const FORMAT_REGISTRY: Record<string, FormatRegistryEntry> = BOOKBRIDGE_CONFIG.formats.registry;
export const INPUT_FORMATS: readonly string[] = BOOKBRIDGE_CONFIG.formats.input;
export const VALID_BOOK_FORMATS = new Set<string>(INPUT_FORMATS);

export const FORMAT_MIME: Record<string, string> = Object.fromEntries(
  Object.entries(FORMAT_REGISTRY).map(([ext, entry]) => [ext, entry.mime]),
);

export const NATIVE_FOLIATE_FORMATS = new Set<string>(
  Object.entries(FORMAT_REGISTRY)
    .filter(([, entry]) => entry.native_foliate)
    .map(([ext]) => ext),
);

export const PREPARED_EPUB_FORMATS = new Set<string>(
  Object.entries(FORMAT_REGISTRY)
    .filter(([, entry]) => entry.prepared_epub)
    .map(([ext]) => ext),
);

const MIME_TO_FORMAT = new Map<string, string>();
for (const [ext, entry] of Object.entries(FORMAT_REGISTRY)) {
  const base = entry.mime.split(";")[0].trim().toLowerCase();
  if (base !== "application/xml" && !MIME_TO_FORMAT.has(base)) MIME_TO_FORMAT.set(base, ext);
  for (const extra of entry.extra_mimes) {
    const clean = extra.split(";")[0].trim().toLowerCase();
    if (clean !== "application/xml" && !MIME_TO_FORMAT.has(clean)) MIME_TO_FORMAT.set(clean, ext);
  }
}

export const FORMAT_FILTERS: ReadonlyArray<{ id: string; label: string }> = (() => {
  const seen = new Set<string>();
  const out: Array<{ id: string; label: string }> = [];
  for (const ext of INPUT_FORMATS) {
    const entry = FORMAT_REGISTRY[ext];
    if (!entry || seen.has(entry.group)) continue;
    seen.add(entry.group);
    out.push({ id: entry.group, label: entry.label });
  }
  return out;
})();

export const BOOK_LINK_EXT_RE = new RegExp(
  `\\.(?:${INPUT_FORMATS.map((e) => e.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?:\\?|$)`,
  "i",
);

export function normalizeFormat(fmt: string | null | undefined): string {
  return (fmt || "").trim().toLowerCase().replace(/^\./, "");
}

export function formatMime(fmt: string | null | undefined, fallback = "application/octet-stream"): string {
  return FORMAT_MIME[normalizeFormat(fmt)] || fallback;
}

export function formatLabel(fmt: string | null | undefined): string {
  const norm = normalizeFormat(fmt);
  return FORMAT_REGISTRY[norm]?.label || norm.toUpperCase();
}

export function isNativeFoliateFormat(fmt: string | null | undefined): boolean {
  return NATIVE_FOLIATE_FORMATS.has(normalizeFormat(fmt));
}

export function isPreparedEpubFormat(fmt: string | null | undefined): boolean {
  return PREPARED_EPUB_FORMATS.has(normalizeFormat(fmt));
}

export function isNativeReadableFormat(fmt: string | null | undefined): boolean {
  const norm = normalizeFormat(fmt);
  const entry = FORMAT_REGISTRY[norm];
  if (!entry) return false;
  return !entry.prepared_epub;
}

export function matchesFormatFilter(fmt: string | null | undefined, filterId: string): boolean {
  if (filterId === "all") return true;
  const norm = normalizeFormat(fmt);
  const entry = FORMAT_REGISTRY[norm];
  return Boolean(entry && (entry.group === filterId || norm === filterId));
}

export function formatFromMime(mime: string | null | undefined): string | null {
  if (!mime) return null;
  const clean = mime.split(";")[0].trim().toLowerCase();
  const exact = MIME_TO_FORMAT.get(clean);
  if (exact) return exact;
  if (clean.includes("epub")) return "epub";
  if (clean.includes("pdf")) return "pdf";
  if (clean.includes("fictionbook") || clean.includes("fb2")) return "fb2";
  if (clean.includes("wordprocessingml")) return "docx";
  if (clean.includes("mobipocket")) return "mobi";
  if (clean.includes("amazon.ebook")) return "azw3";
  if (clean.includes("djvu")) return "djvu";
  if (clean.includes("comicbook+zip")) return "cbz";
  if (clean.includes("markdown")) return "md";
  if (clean.includes("text/html")) return "html";
  if (clean.includes("text/plain")) return "txt";
  return null;
}

export function formatFromHrefOrMime(href: string, mime?: string): string {
  const byMime = formatFromMime(mime);
  if (byMime) return byMime;
  const match = /\.([a-z0-9]{2,5})(?:$|\?)/i.exec(href || "");
  const ext = normalizeFormat(match?.[1]);
  return VALID_BOOK_FORMATS.has(ext) ? ext : "epub";
}

export function isSupportedBookHrefOrMime(href: string, mime?: string): boolean {
  if (formatFromMime(mime)) return true;
  return BOOK_LINK_EXT_RE.test(href || "");
}

export function selectEngineId(format: string): string | null {
  const norm = normalizeFormat(format);
  const engines = BOOKBRIDGE_CONFIG.ui.reader.engines;
  const regEngine = FORMAT_REGISTRY[norm]?.engine;
  if (regEngine) {
    const exact = engines.find((e) => e.enabled && e.id === regEngine);
    if (exact) return exact.id;
  }
  const direct = engines.find((e) => e.enabled && (e.formats as readonly string[]).includes(norm));
  if (direct && !("reflowable" in direct && direct.reflowable)) return direct.id;
  const preferredReflow =
    ("default_reflow_engine" in BOOKBRIDGE_CONFIG.ui.reader
      ? String(BOOKBRIDGE_CONFIG.ui.reader.default_reflow_engine || "")
      : "") || "foliate";
  const reflow = engines.find((e) => e.id === preferredReflow && e.enabled);
  if (reflow) return reflow.id;
  return direct?.id || engines.find((e) => e.enabled && (e.formats as readonly string[]).includes("epub"))?.id || null;
}

export function inferFormatFromResponse(
  mime: string,
  disposition: string,
  url: string,
  fallbackFormat = "epub",
): string {
  const byMime = formatFromMime(mime);
  if (byMime) return byMime;

  const dispExt = normalizeFormat(/\.([a-z0-9]{2,5})["';\s]*$/i.exec(disposition)?.[1]);
  if (VALID_BOOK_FORMATS.has(dispExt)) return dispExt;

  const urlExt = normalizeFormat(/\.([a-z0-9]{2,5})(?:$|\?)/i.exec(url)?.[1]);
  if (VALID_BOOK_FORMATS.has(urlExt)) return urlExt;

  const fb = normalizeFormat(fallbackFormat);
  return VALID_BOOK_FORMATS.has(fb) ? fb : "epub";
}
