import type { AppEnv } from "../env";

export const MAX_TEXT_BYTES = 256 * 1024;
export const LIST_LIMIT = 1000;
export const SHA256_RE = /^[a-f0-9]{64}$/;
export const HEX32_RE = /^[a-f0-9]{32}$/;

export const nowMs = () => Date.now();
export const nowSec = () => Math.floor(Date.now() / 1000);
export const newId = () => crypto.randomUUID().replaceAll("-", "");

export const json = (data: unknown, status = 200, extraHeaders: Record<string, string> = {}) =>
  Response.json(data, {
    status,
    headers: {
      "cache-control": "private, no-store",
      "vary": "Cookie, Authorization",
      "x-content-type-options": "nosniff",
      "strict-transport-security": "max-age=31536000; includeSubDomains",
      ...extraHeaders,
    },
  });

export const fail = (message: string, status = 400) => json({ error: message }, status);

export function htmlResponse(html: string, csp: string, frameAncestorsDeny = true): Response {
  const headers: Record<string, string> = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "private, no-store",
    "vary": "Cookie, Authorization",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "strict-transport-security": "max-age=31536000; includeSubDomains",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
    "content-security-policy": csp,
  };
  if (frameAncestorsDeny) headers["x-frame-options"] = "DENY";
  else headers["x-frame-options"] = "SAMEORIGIN";
  return new Response(html, { headers });
}

export async function asObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const value: unknown = await request.json();
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export const str = (v: unknown, max = 10_000): string | null =>
  typeof v === "string" && v.length > 0 && v.length <= max ? v : null;

export const optStr = (v: unknown, max = 10_000): string =>
  typeof v === "string" ? v.slice(0, max) : "";

export const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

export function safeDecode(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

export function clientIp(request: Request): string {
  return (
    request.headers.get("cf-connecting-ip")?.trim() ||
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "127.0.0.1"
  );
}

export function isLocalUrl(urlString: string | undefined): boolean {
  if (!urlString) return true;
  try {
    const host = new URL(urlString).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "::1";
  } catch {
    return false;
  }
}

export function csrfGuard(request: Request, env: AppEnv, usedBearerToken: boolean): Response | null {
  if (usedBearerToken || request.method === "GET" || request.method === "HEAD") return null;
  const secFetchSite = request.headers.get("sec-fetch-site");
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return fail("Cross-site request rejected.", 403);
  }
  const origin = request.headers.get("origin");
  if (origin) {
    let expected = "";
    try {
      expected = new URL(env.BETTER_AUTH_URL).origin;
    } catch {
      expected = "";
    }
    const reqOrigin = new URL(request.url).origin;
    if (origin !== reqOrigin && (!expected || origin !== expected)) {
      return fail("Cross-origin request rejected.", 403);
    }
  }
  return null;
}

export interface ByteRange {
  offset: number;
  length: number;
  end: number;
}

export function parseByteRange(header: string | null, totalSize: number): ByteRange | "invalid" | null {
  if (!header) return null;
  const match = header.match(/^bytes=(\d*)-(\d*)$/);
  if (!match || (!match[1] && !match[2])) return "invalid";
  let start = 0;
  let end = totalSize - 1;
  if (match[1]) {
    start = Number(match[1]);
    if (match[2]) end = Math.min(Number(match[2]), totalSize - 1);
  } else {
    const suffix = Number(match[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return "invalid";
    start = Math.max(0, totalSize - suffix);
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= totalSize || start > end) {
    return "invalid";
  }
  return { offset: start, length: end - start + 1, end };
}
