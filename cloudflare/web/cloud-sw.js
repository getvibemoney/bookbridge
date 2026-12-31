// BookBridge Cloud Service Worker — caches static shell & reader assets; never caches /api/, /cabinet, or user files.

const CACHE_NAME = "bookbridge-cloud-{{CACHE_VERSION}}";
const SHELL_CACHE_PREFIX = "bookbridge-cloud-";
const USER_CACHES = ["bookbridge-books-v1", "bookbridge-covers-v1"];
const PRECACHE = {{PRECACHE_JSON}};

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE)).then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith(SHELL_CACHE_PREFIX) && k !== CACHE_NAME)
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "clear-user-cache") {
    event.waitUntil(
      Promise.all(USER_CACHES.map((k) => caches.delete(k))),
    );
  }
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/cdn-cgi/")) return;
  if (url.pathname.startsWith("/api/") || url.pathname === "/cabinet" || url.pathname === "/reset-password") {
    return;
  }

  // Network-first for HTML documents and /; cache-first fallback offline.
  if (request.mode === "navigate" || url.pathname === "/") {
    event.respondWith(
      fetch(request)
        .then((resp) => {
          if (resp.ok) {
            const copy = resp.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
          }
          return resp;
        })
        .catch(() => caches.match(request, { ignoreSearch: true }).then((hit) => hit || caches.match("/"))),
    );
    return;
  }

  // Static shell, Preact chunks, reader assets & plugins: cache-first with background fill.
  event.respondWith(
    caches.match(request, { ignoreSearch: url.pathname === "/reader/index.html" }).then(
      (cached) =>
        cached ||
        fetch(request).then((resp) => {
          if (
            resp.ok &&
            (url.pathname.startsWith("/cloud/") ||
              url.pathname.startsWith("/reader/") ||
              url.pathname.startsWith("/plugins/") ||
              url.pathname.endsWith(".css") ||
              url.pathname.endsWith(".mjs") ||
              url.pathname.endsWith(".js") ||
              url.pathname.endsWith(".svg"))
          ) {
            const copy = resp.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
          }
          return resp;
        }),
    ),
  );
});
