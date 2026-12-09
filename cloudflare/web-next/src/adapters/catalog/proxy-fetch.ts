import { BOOKBRIDGE_CONFIG } from "../../generated/ssot";
import type { CatalogResolvedBook } from "./types";

const LOCAL_HOST_RE = /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\]|::1|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)$/i;
const VALID_BOOK_FORMATS = new Set<string>(BOOKBRIDGE_CONFIG.formats.input);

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

function inferFormatFromHeadersAndUrl(resp: Response, resolved: CatalogResolvedBook): string {
  const ct = (resp.headers.get("content-type") || "").toLowerCase();
  if (ct.includes("epub")) return "epub";
  if (ct.includes("pdf")) return "pdf";
  if (ct.includes("fictionbook") || ct.includes("fb2")) return "fb2";
  if (ct.includes("wordprocessingml")) return "docx";
  if (ct.includes("mobipocket")) return "mobi";
  if (ct.includes("amazon.ebook")) return "azw3";
  if (ct.includes("djvu")) return "djvu";
  if (ct.includes("comicbook+zip")) return "cbz";
  if (ct.includes("text/markdown")) return "md";
  if (ct.includes("text/html")) return "html";
  if (ct.includes("text/plain")) return "txt";

  const disp = resp.headers.get("content-disposition") || "";
  const dispExt = /\.([a-z0-9]{2,5})["';\s]*$/i.exec(disp)?.[1]?.toLowerCase();
  if (dispExt && VALID_BOOK_FORMATS.has(dispExt)) return dispExt;

  const urlExt = /\.([a-z0-9]{2,5})(?:$|\?)/i.exec(resolved.downloadUrl)?.[1]?.toLowerCase();
  if (urlExt && VALID_BOOK_FORMATS.has(urlExt)) return urlExt;

  const fallback = (resolved.format || "epub").toLowerCase();
  return VALID_BOOK_FORMATS.has(fallback) ? fallback : "epub";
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
  const fmt = inferFormatFromHeadersAndUrl(resp, resolved);
  const filename = resolved.filename || safeFilename(resolved.title, fmt);
  const mimeMap: Record<string, string> = {
    epub: "application/epub+zip",
    pdf: "application/pdf",
    fb2: "application/xml",
    txt: "text/plain; charset=utf-8",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    mobi: "application/x-mobipocket-ebook",
    azw3: "application/vnd.amazon.ebook",
    djvu: "image/vnd.djvu",
    djv: "image/vnd.djvu",
    html: "text/html; charset=utf-8",
    htm: "text/html; charset=utf-8",
    md: "text/markdown; charset=utf-8",
    cbz: "application/vnd.comicbook+zip",
  };
  return new File([blob], filename, { type: mimeMap[fmt] || blob.type || "application/octet-stream" });
}
