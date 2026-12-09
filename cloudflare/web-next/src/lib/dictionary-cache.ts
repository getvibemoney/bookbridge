// Client-side IndexedDB cache for dictionary IPA lookups & contextual translations.

const CACHE_DB = "bookbridge-lookup-cache-v1";
const STORE_DICT = "dictionary";
const STORE_TRANS = "translations";

export interface DictionaryEntry {
  word: string;
  phonetic: string;
  partOfSpeech: string;
  definition: string;
  example: string;
}

function hashText(str: string): string {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

let dbPromise: Promise<IDBDatabase | null> | null = null;
function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(CACHE_DB, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_DICT)) db.createObjectStore(STORE_DICT);
          if (!db.objectStoreNames.contains(STORE_TRANS)) db.createObjectStore(STORE_TRANS);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
  return dbPromise;
}

async function idbRead<T>(store: string, key: string): Promise<T | null> {
  const db = await openCacheDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(store, "readonly");
      const req = tx.objectStore(store).get(key);
      req.onsuccess = () => resolve((req.result as T) || null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbWrite(store: string, key: string, value: unknown): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;
  try {
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).put(value, key);
  } catch {
    // Ignore IDB quota / private mode issues.
  }
}

export async function lookupDictionary(rawWord: string, lang = "en"): Promise<DictionaryEntry | null> {
  const clean = rawWord
    .trim()
    .toLowerCase()
    .replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
  if (!clean || /\s/.test(clean) || clean.length > 48) return null;

  const langCode = (lang || "en").split(/[-_]/)[0].toLowerCase() || "en";
  if (langCode !== "en") return null;

  const cacheKey = `${langCode}:${clean}`;
  const cached = await idbRead<DictionaryEntry>(STORE_DICT, cacheKey);
  if (cached) return cached;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return null;

  try {
    const resp = await fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(clean)}`, {
      signal: AbortSignal.timeout(4000),
    });
    if (!resp.ok) return null;
    const data = (await resp.json().catch(() => null)) as Array<{
      word?: string;
      phonetic?: string;
      phonetics?: Array<{ text?: string }>;
      meanings?: Array<{
        partOfSpeech?: string;
        definitions?: Array<{ definition?: string; example?: string }>;
      }>;
    }> | null;
    const first = Array.isArray(data) ? data[0] : null;
    if (!first) return null;
    const phonetic = first.phonetic || first.phonetics?.find((p) => p?.text)?.text || "";
    const meaning = first.meanings?.[0];
    const def = meaning?.definitions?.[0];
    if (!phonetic && !def?.definition) return null;
    const entry: DictionaryEntry = {
      word: first.word || clean,
      phonetic,
      partOfSpeech: meaning?.partOfSpeech || "",
      definition: def?.definition || "",
      example: def?.example || "",
    };
    await idbWrite(STORE_DICT, cacheKey, entry);
    return entry;
  } catch {
    return null;
  }
}

export async function translateCached(
  text: string,
  source: string,
  target: string,
  probeFn: (payload: { text: string; source?: string; target?: string }) => Promise<{ translation: string; model: string }>,
): Promise<{ translation: string; model: string; cached: boolean }> {
  const clean = text.trim();
  const cacheKey = `${source}:${target}:${hashText(clean)}`;
  const hit = await idbRead<{ translation: string; model: string }>(STORE_TRANS, cacheKey);
  if (hit?.translation) {
    return { translation: hit.translation, model: hit.model || "Кэш", cached: true };
  }
  const res = await probeFn({ text: clean, source, target });
  if (res.translation?.trim()) {
    await idbWrite(STORE_TRANS, cacheKey, {
      translation: res.translation.trim(),
      model: res.model || "",
      ts: Date.now(),
    });
  }
  return { translation: res.translation, model: res.model, cached: false };
}
