import { BOOKBRIDGE_CONFIG } from "../generated/config";
import { clientIp, fail } from "../core/http";
import { ALLOWED_BOOK_MIMES, BOOK_EXT_RE, DISPOSITION_BOOK_EXT_RE } from "../core/formats";

const ALLOWED_PORTS = new Set(["", "443", "8443"]);
const BLOCKED_HOSTS = new Set([
  "localhost",
  "metadata",
  "metadata.google.internal",
  "instance-data",
]);
const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".lan"];

const ALLOWED_CONTENT_TYPES = new Set([
  "application/atom+xml",
  "application/rss+xml",
  "application/xml",
  "text/xml",
  "text/html",
  "text/markdown",
  "application/xhtml+xml",
  "application/opensearchdescription+xml",
  "application/opds+json",
  "application/opds-publication+json",
  "application/webpub+json",
  "application/json",
  "application/problem+json",
  "text/plain",
  ...ALLOWED_BOOK_MIMES,
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
]);

const BASIC_AUTH_RE = /^Basic [A-Za-z0-9+/=]{1,512}$/;

const RATE_WINDOW_MS = 60_000;
const RATE_MAX_KEYS = 2000;
const EDGE_CACHE_MAX_BYTES = 2 * 1024 * 1024;
const ipHits = new Map<string, number[]>();

type RateBucket = "meta" | "media";

function classifyTargetBucket(targetUrl: URL): RateBucket {
  const p = targetUrl.pathname.toLowerCase();
  if (/\.(?:epub|pdf|fb2|djvu|djv|mobi|azw3|cbz|cbr|zip|txt|docx)$/i.test(p) || p.includes("/download/")) {
    return "media";
  }
  return "meta";
}

function checkRateLimit(ip: string, bucket: RateBucket, baseLimit: number): boolean {
  const limit = bucket === "meta" ? Math.max(baseLimit * 3, 180) : baseLimit;
  const key = `${ip}:${bucket}`;
  const now = Date.now();
  const cutoff = now - RATE_WINDOW_MS;
  const prev = ipHits.get(key);
  const recent = prev ? prev.filter((t) => t > cutoff) : [];
  if (recent.length >= limit) {
    ipHits.set(key, recent);
    return false;
  }
  recent.push(now);
  if (ipHits.size >= RATE_MAX_KEYS && !ipHits.has(key)) {
    const oldest = ipHits.keys().next().value;
    if (oldest !== undefined) ipHits.delete(oldest);
  }
  ipHits.set(key, recent);
  return true;
}

function isBlockedIpv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const octets = m.slice(1).map((n) => Number(n));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (b === 0 && (c === 0 || c === 2))) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function isBlockedIpv6(host: string): boolean {
  const h = host.toLowerCase();
  // Only allow public global unicast 2000::/3, excluding 2001:db8::/32 (docs) and 2002::/16 (6to4).
  if (!/^[23][0-9a-f]{0,3}:/.test(h)) return true;
  if (h.startsWith("2001:db8:") || h.startsWith("2001:0db8:") || h.startsWith("2002:")) return true;
  return false;
}

export function validateExternalCatalogUrl(
  rawUrl: string,
): { ok: true; url: URL } | { ok: false; status: number; error: string } {
  if (!rawUrl || rawUrl.length > 2048) {
    return { ok: false, status: 400, error: "Invalid external URL." };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, status: 400, error: "Malformed external URL." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, status: 400, error: "Only HTTPS URLs are allowed." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, status: 400, error: "Embedded URL credentials are not allowed." };
  }
  if (!ALLOWED_PORTS.has(parsed.port)) {
    return { ok: false, status: 403, error: "Target port is not permitted." };
  }

  const rawHost = parsed.hostname.toLowerCase().replace(/\.$/, "");
  const isBracketedV6 = parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]");
  const host = isBracketedV6 ? rawHost.slice(1, -1) : rawHost;
  if (!host) {
    return { ok: false, status: 403, error: "Target host is blocked." };
  }

  if (isBracketedV6 || host.includes(":")) {
    if (isBlockedIpv6(host)) {
      return { ok: false, status: 403, error: "Private or reserved IPv6 targets are blocked." };
    }
    return { ok: true, url: parsed };
  }

  if (
    BLOCKED_HOSTS.has(host) ||
    BLOCKED_SUFFIXES.some((s) => host.endsWith(s)) ||
    !host.includes(".") ||
    /^\d+$/.test(host)
  ) {
    return { ok: false, status: 403, error: "Local or internal hostnames are blocked." };
  }

  if (isBlockedIpv4(host)) {
    return { ok: false, status: 403, error: "Private or loopback IPv4 targets are blocked." };
  }

  return { ok: true, url: parsed };
}

function isAllowedResponseType(mime: string, finalUrl: URL, disposition: string | null): boolean {
  if (ALLOWED_CONTENT_TYPES.has(mime)) return true;
  if (mime === "application/octet-stream" || mime === "binary/octet-stream") {
    if (BOOK_EXT_RE.test(finalUrl.pathname + finalUrl.search)) return true;
    if (disposition && DISPOSITION_BOOK_EXT_RE.test(disposition)) return true;
  }
  return false;
}

function sanitizeDisposition(raw: string | null): string | null {
  if (!raw) return null;
  const m = /filename\*?=(?:UTF-8'')?["']?([^"';\r\n]+)["']?/i.exec(raw);
  if (!m) return null;
  const clean = m[1].replace(/[\\/"\r\n]/g, "_").slice(0, 180);
  if (!clean) return null;
  return `inline; filename="${clean}"; filename*=UTF-8''${encodeURIComponent(clean)}`;
}

function limitStream(body: ReadableStream<Uint8Array>, maxBytes: number): ReadableStream<Uint8Array> {
  let seen = 0;
  const ts = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen += chunk.byteLength;
      if (seen > maxBytes) {
        controller.error(new Error("Payload exceeded maximum allowed size."));
        return;
      }
      controller.enqueue(chunk);
    },
  });
  return body.pipeThrough(ts);
}

export async function handleCatalogRoutes(request: Request, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/catalog/proxy") return null;

  if (request.method !== "GET" && request.method !== "HEAD") {
    return fail("Method not allowed.", 405);
  }

  const proxyCfg = BOOKBRIDGE_CONFIG.catalog.proxy;
  const targetRaw = url.searchParams.get("url") ?? "";
  const initialCheck = validateExternalCatalogUrl(targetRaw);
  if (!initialCheck.ok) {
    return fail(initialCheck.error, initialCheck.status);
  }

  const opdsAuth = request.headers.get("x-opds-authorization")?.trim() || "";
  if (opdsAuth && !BASIC_AUTH_RE.test(opdsAuth)) {
    return fail("Invalid OPDS authorization header.", 400);
  }

  const bucket = classifyTargetBucket(initialCheck.url);
  const ip = clientIp(request);
  if (!checkRateLimit(ip, bucket, proxyCfg.rate_limit_per_min)) {
    return fail("Too many catalog requests. Please wait a minute.", 429);
  }

  const canEdgeCache = request.method === "GET" && !opdsAuth && bucket === "meta" && typeof caches !== "undefined" && "default" in caches;
  const edgeCacheKey = canEdgeCache
    ? new Request(`https://bookbridge-catalog-cache.invalid/proxy?url=${encodeURIComponent(initialCheck.url.toString())}`, {
        method: "GET",
      })
    : null;
  if (edgeCacheKey) {
    try {
      const hit = await (caches as unknown as { default: Cache }).default.match(edgeCacheKey);
      if (hit) return hit;
    } catch {
      // Ignore cache lookup failure in local/test runtimes.
    }
  }

  const initialOrigin = initialCheck.url.origin;
  let currentUrl = initialCheck.url;
  let upstream: Response | null = null;

  for (let hop = 0; hop <= proxyCfg.max_redirects; hop++) {
    const reqHeaders = new Headers({
      "user-agent": "Mozilla/5.0 (compatible; BookBridge/2.0; +https://book.33startups.com)",
      accept:
        "text/html, application/xhtml+xml, application/atom+xml, application/opds+json, application/json, application/xml, application/epub+zip, application/pdf, image/*, */*;q=0.8",
      "accept-language": "en-US,en;q=0.9,ru;q=0.8",
    });
    if (opdsAuth && currentUrl.origin === initialOrigin) {
      reqHeaders.set("authorization", opdsAuth);
    }

    const headerCtrl = new AbortController();
    const headerTimer = setTimeout(() => headerCtrl.abort(), proxyCfg.timeout_ms);
    try {
      upstream = await fetch(currentUrl.toString(), {
        method: request.method,
        headers: reqHeaders,
        redirect: "manual",
        signal: headerCtrl.signal,
      });
    } catch {
      return fail("External catalog request failed or timed out.", 502);
    } finally {
      clearTimeout(headerTimer);
    }

    if (upstream.status >= 300 && upstream.status < 400) {
      const location = upstream.headers.get("location");
      await upstream.body?.cancel().catch(() => {});
      if (!location) {
        return fail("Upstream redirect missing Location header.", 502);
      }
      if (hop === proxyCfg.max_redirects) {
        return fail("Too many upstream redirects.", 502);
      }
      let resolved: string;
      try {
        resolved = new URL(location, currentUrl).toString();
      } catch {
        return fail("Malformed redirect URL.", 400);
      }
      const nextCheck = validateExternalCatalogUrl(resolved);
      if (!nextCheck.ok) {
        return fail(nextCheck.error, nextCheck.status);
      }
      currentUrl = nextCheck.url;
      continue;
    }
    break;
  }

  if (!upstream) {
    return fail("Upstream catalog returned no response.", 502);
  }

  const declaredLength = Number(upstream.headers.get("content-length") ?? "");
  const maxBytes = typeof proxyCfg.max_bytes === "number" && proxyCfg.max_bytes > 0 ? proxyCfg.max_bytes : 0;
  if (maxBytes > 0 && Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await upstream.body?.cancel().catch(() => {});
    return fail(`External file exceeds ${(maxBytes / (1024 * 1024)).toFixed(0)} MiB limit.`, 413);
  }

  const rawType = upstream.headers.get("content-type") || "application/octet-stream";
  const mime = rawType.split(";")[0].trim().toLowerCase();
  const disp = upstream.headers.get("content-disposition");
  if (upstream.ok && !isAllowedResponseType(mime, currentUrl, disp)) {
    await upstream.body?.cancel().catch(() => {});
    return fail(`Unsupported upstream media type: ${mime}`, 415);
  }

  const headers = new Headers();
  headers.set("content-type", rawType);
  if (Number.isFinite(declaredLength) && declaredLength >= 0) {
    headers.set("content-length", String(declaredLength));
  }
  const safeDisp = sanitizeDisposition(disp);
  if (safeDisp) headers.set("content-disposition", safeDisp);
  headers.set("x-content-type-options", "nosniff");
  headers.set("content-security-policy", "sandbox; default-src 'none'");
  headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
  headers.set("cache-control", opdsAuth ? "private, no-store" : "public, max-age=300");

  const body =
    request.method === "HEAD" || !upstream.body
      ? null
      : maxBytes > 0
        ? limitStream(upstream.body, maxBytes)
        : upstream.body;

  const response = new Response(body, {
    status: upstream.status,
    headers,
  });
  if (
    edgeCacheKey &&
    upstream.status === 200 &&
    (!Number.isFinite(declaredLength) || declaredLength <= EDGE_CACHE_MAX_BYTES) &&
    !mime.startsWith("application/epub") &&
    mime !== "application/pdf"
  ) {
    try {
      await (caches as unknown as { default: Cache }).default.put(edgeCacheKey, response.clone());
    } catch {
      // Ignore cache write errors.
    }
  }
  return response;
}
