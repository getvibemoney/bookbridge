import { BOOKBRIDGE_CONFIG } from "../../generated/ssot";
import type { CatalogSearchField } from "./types";

export interface CatalogLanguageOption {
  readonly code: string;
  readonly name: string;
  readonly iso3: string;
}

const ISO3_MAP: Record<string, string> = BOOKBRIDGE_CONFIG.language_iso3;

const POPULAR_PRIORITY = ["ru", "en", "de", "fr", "es", "it", "pt", "zh", "ja", "ko", "ar", "uk", "pl", "tr", "nl"];

export const CATALOG_LANGUAGES: readonly CatalogLanguageOption[] = (() => {
  const langs = BOOKBRIDGE_CONFIG.languages as Record<string, string>;
  const orderedKeys = [
    ...POPULAR_PRIORITY.filter((k) => k in langs),
    ...Object.keys(langs).filter((k) => !POPULAR_PRIORITY.includes(k)),
  ];
  return orderedKeys.map((code) => ({
    code,
    name: langs[code] || code,
    iso3: ISO3_MAP[code] || code,
  }));
})();

export function toIso3(lang2?: string | null): string | undefined {
  if (!lang2 || lang2 === "all") return undefined;
  const clean = lang2.trim().toLowerCase().slice(0, 2);
  return ISO3_MAP[clean];
}

const LANG_NAME_ALIASES: Record<string, string> = {
  english: "en",
  russian: "ru",
  german: "de",
  deutsch: "de",
  french: "fr",
  français: "fr",
  francais: "fr",
  spanish: "es",
  español: "es",
  espanol: "es",
  italian: "it",
  portuguese: "pt",
  chinese: "zh",
  japanese: "ja",
  korean: "ko",
  arabic: "ar",
  ukrainian: "uk",
  polish: "pl",
  turkish: "tr",
  dutch: "nl",
  swedish: "sv",
  czech: "cs",
  greek: "el",
  hebrew: "he",
  hindi: "hi",
  bengali: "bn",
  belarusian: "be",
  bulgarian: "bg",
  finnish: "fi",
  norwegian: "no",
  danish: "da",
  romanian: "ro",
  hungarian: "hu",
  persian: "fa",
  farsi: "fa",
  thai: "th",
  vietnamese: "vi",
  indonesian: "id",
  latin: "la",
  ger: "de",
  fre: "fr",
  dut: "nl",
  chi: "zh",
  cze: "cs",
  gre: "el",
  per: "fa",
  rum: "ro",
  ben: "bn",
  bel: "be",
};

const ISO3_TO_ISO2: Record<string, string> = (() => {
  const map: Record<string, string> = {};
  for (const [iso2, iso3] of Object.entries(ISO3_MAP)) {
    if (iso3) map[iso3.toLowerCase()] = iso2;
  }
  return map;
})();

export function toIso2(rawLang?: string | null): string {
  if (!rawLang) return "en";
  const clean = rawLang.trim().toLowerCase();
  if (!clean || clean === "und" || clean === "mul" || clean === "zxx" || clean === "unknown") return "";
  const primary = clean.split(/[-_\s;/,]+/)[0] || clean;
  if (primary.length === 2 && primary in BOOKBRIDGE_CONFIG.languages) return primary;
  if (primary in ISO3_TO_ISO2) return ISO3_TO_ISO2[primary];
  if (clean in LANG_NAME_ALIASES) return LANG_NAME_ALIASES[clean];
  if (primary in LANG_NAME_ALIASES) return LANG_NAME_ALIASES[primary];
  if (primary.length === 2 && /^[a-z]{2}$/.test(primary)) return primary;
  return "";
}

export function detectQueryScriptLanguages(query: string): string[] {
  const q = (query || "").trim();
  if (!q) return [];
  if (/[\u0400-\u04FF]/.test(q)) {
    if (/[іїєґІЇЄҐ]/.test(q)) return ["uk", "ru"];
    return ["ru", "uk", "bg"];
  }
  if (/[\u3040-\u30FF]/.test(q)) return ["ja"];
  if (/[\u4E00-\u9FFF]/.test(q)) return ["zh", "ja"];
  if (/[\uAC00-\uD7AF]/.test(q)) return ["ko"];
  if (/[\u0600-\u06FF]/.test(q)) return ["ar", "fa"];
  if (/[\u0370-\u03FF]/.test(q)) return ["el"];
  if (/[\u0590-\u05FF]/.test(q)) return ["he"];
  if (/[\u0900-\u097F]/.test(q)) return ["hi"];
  if (/[\u0980-\u09FF]/.test(q)) return ["bn"];
  if (/[\u0E00-\u0E7F]/.test(q)) return ["th"];
  return [];
}

export function isNonLatinScriptQuery(query: string): boolean {
  return detectQueryScriptLanguages(query).length > 0;
}

export function matchesSearchField(
  entry: { title: string; author: string },
  query: string,
  field?: CatalogSearchField,
): boolean {
  if (!field || field === "all") return true;
  const tokens = (query || "")
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.replace(/[^\p{L}\p{N}]+/gu, ""))
    .filter((t) => t.length >= 2);
  if (!tokens.length) return true;
  const haystack = (field === "author" ? entry.author : entry.title || "").toLowerCase();
  if (!haystack) return false;
  return tokens.some((tok) => haystack.includes(tok));
}
