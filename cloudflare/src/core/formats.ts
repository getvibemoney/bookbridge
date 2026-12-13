import { BOOKBRIDGE_CONFIG } from "../generated/config";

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

export const ALLOWED_BOOK_MIMES = new Set<string>(
  Object.values(FORMAT_REGISTRY).flatMap((entry) => [
    entry.mime.split(";")[0].trim().toLowerCase(),
    ...entry.extra_mimes.map((m) => m.split(";")[0].trim().toLowerCase()),
  ]),
);

const escapedExts = [...INPUT_FORMATS, "epub3\\.images", "epub\\.images"].map((ext) =>
  ext.includes("\\") ? ext : ext.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
);

export const BOOK_EXT_RE = new RegExp(`\\.(?:${escapedExts.join("|")})(?:$|\\?)`, "i");
export const DISPOSITION_BOOK_EXT_RE = new RegExp(`\\.(?:${escapedExts.join("|")})["';\\s]*$`, "i");

export function normalizeFormat(fmt: string | null | undefined): string {
  return (fmt || "").trim().toLowerCase().replace(/^\./, "");
}

export function isNativeFoliate(fmt: string | null | undefined): boolean {
  return NATIVE_FOLIATE_FORMATS.has(normalizeFormat(fmt));
}

export function isPreparedEpubFormat(fmt: string | null | undefined): boolean {
  return PREPARED_EPUB_FORMATS.has(normalizeFormat(fmt));
}

export function getFormatMime(fmt: string | null | undefined, fallback = "application/octet-stream"): string {
  return FORMAT_MIME[normalizeFormat(fmt)] ?? fallback;
}
