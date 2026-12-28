// Cache API book storage for Cloud mode (skipped cleanly in local OPFS mode and jsdom).
const DEFAULT_CACHE = 'bookbridge-books-v1';
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 30;
const inflightPrefetch = new Set();

function canUseCache() {
  try {
    if (typeof caches === 'undefined') return false;
    if (typeof parent !== 'undefined' && parent && parent.__BOOKBRIDGE_LOCAL_FETCH__) return false;
    return true;
  } catch {
    return typeof caches !== 'undefined';
  }
}

export async function readCachedBook(url, cacheName = DEFAULT_CACHE) {
  if (!url || !canUseCache()) return null;
  try {
    const cache = await caches.open(cacheName || DEFAULT_CACHE);
    const hit = await cache.match(url);
    return hit && hit.ok ? hit : null;
  } catch {
    return null;
  }
}

export async function writeCachedBook(url, response, { cacheName = DEFAULT_CACHE, maxBytes = DEFAULT_MAX_BYTES, maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
  if (!url || !response?.ok || response.status !== 200 || !canUseCache()) return false;
  try {
    const declared = Number(response.headers?.get?.('content-length') || 0);
    if (declared > 0 && declared > maxBytes) return false;
    const copy = response.clone();
    const cache = await caches.open(cacheName || DEFAULT_CACHE);
    await cache.put(url, copy);
    const keys = await cache.keys();
    if (keys.length > maxEntries) {
      await Promise.all(keys.slice(0, keys.length - maxEntries).map((req) => cache.delete(req)));
    }
    return true;
  } catch {
    return false;
  }
}

export async function fetchBookCached(url, opts = {}) {
  const hit = await readCachedBook(url, opts.cacheName);
  if (hit) return hit;
  const resp = await fetch(url, { credentials: 'same-origin' });
  if (resp.ok && resp.status === 200) {
    void writeCachedBook(url, resp, opts);
  }
  return resp;
}

export async function prefetchBookToCache(url, opts = {}) {
  if (!url || !canUseCache() || inflightPrefetch.has(url)) return;
  inflightPrefetch.add(url);
  try {
    if (await readCachedBook(url, opts.cacheName)) return;
    const resp = await fetch(url, { credentials: 'same-origin' });
    if (resp.ok && resp.status === 200) {
      await writeCachedBook(url, resp, opts);
    }
  } catch {
    // Ignore background prefetch failures (e.g. offline/aborted navigation).
  } finally {
    inflightPrefetch.delete(url);
  }
}

export async function evictCachedBook(bookId, cacheName = DEFAULT_CACHE) {
  if (!bookId || typeof caches === 'undefined') return;
  try {
    const cache = await caches.open(cacheName || DEFAULT_CACHE);
    const enc = encodeURIComponent(bookId);
    await Promise.all([
      cache.delete(`/api/source?id=${enc}&inline=1`),
      cache.delete(`/api/reader/book?id=${enc}&kind=source`),
      cache.delete(`/api/download?id=${enc}&inline=1`),
    ]);
  } catch {
    // Ignore cache eviction errors.
  }
}
