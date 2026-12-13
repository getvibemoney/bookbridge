import { formatMime, inferFormatFromResponse } from "../../lib/formats";
import type { CatalogResolvedBook } from "./types";

const LOCAL_HOST_RE = /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\]|::1|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)$/i;

export function encodeBasicAuth(username?: string, password?: string): string | undefined {
  if (!username && !password) return undefined;
  const raw = `${username || ""}:${password || ""}`;
  const bytes = new TextEncoder().encode(raw);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return `Basic ${btoa(bin)}`;
}

export function isLocalNetworkHttpUrl(u: URL): boolean {
  return u.protocol === "http:" && LOCAL_HOST_RE.test(u.hostname);
}

export async function catalogFetch(
  targetUrl: string,
  opts?: { opdsAuth?: string; signal?: AbortSignal },
): Promise<Response> {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    throw new Error("Некорректный адрес каталога.");
  }

  if (isLocalNetworkHttpUrl(parsed)) {
    const headers: Record<string, string> = {};
    if (opts?.opdsAuth) headers.authorization = opts.opdsAuth;
    const resp = await fetch(parsed.toString(), { headers, signal: opts?.signal });
    if (!resp.ok) {
      throw new Error(`Локальный OPDS-сервер вернул HTTP ${resp.status}.`);
    }
    return resp;
  }

  if (parsed.protocol !== "https:") {
    throw new Error("Для внешних библиотек требуется HTTPS-адрес.");
  }

  const proxyUrl = `/api/catalog/proxy?url=${encodeURIComponent(parsed.toString())}`;
  const headers: Record<string, string> = {};
  if (opts?.opdsAuth) headers["x-opds-authorization"] = opts.opdsAuth;
  const resp = await fetch(proxyUrl, {
    credentials: "same-origin",
    headers,
    signal: opts?.signal,
  });
  if (!resp.ok) {
    let msg = `Каталог вернул ошибку (${resp.status})`;
    try {
      const ct = resp.headers.get("content-type") || "";
      if (ct.includes("application/json")) {
        const j = (await resp.json()) as { error?: string };
        if (j?.error) msg = j.error;
      }
    } catch {
      // Ignore parse error.
    }
    throw new Error(msg);
  }
  return resp;
}

function safeFilename(title: string, ext: string): string {
  const base = (title || "book")
    .replace(/[\\/:*?"<>|\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 90);
  const cleanBase = base || "book";
  return cleanBase.toLowerCase().endsWith(`.${ext}`) ? cleanBase : `${cleanBase}.${ext}`;
}

export async function downloadCatalogBook(
  resolved: CatalogResolvedBook,
  signal?: AbortSignal,
): Promise<File> {
  const resp = await catalogFetch(resolved.downloadUrl, {
    opdsAuth: resolved.opdsAuth,
    signal,
  });
  const blob = await resp.blob();
  if (!blob.size) {
    throw new Error("Источник вернул пустой файл книги.");
  }
  const fmt = inferFormatFromResponse(
    resp.headers.get("content-type") || "",
    resp.headers.get("content-disposition") || "",
    resolved.downloadUrl,
    resolved.format,
  );
  const filename = resolved.filename || safeFilename(resolved.title, fmt);
  return new File([blob], filename, { type: formatMime(fmt, blob.type || "application/octet-stream") });
}
