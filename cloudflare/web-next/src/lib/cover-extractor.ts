// Client-side cover extraction for EPUB, FB2, PDF, CBZ, DjVu, and catalog image fallback.
// Normalizes covers to 240x360 WebP/PNG matching ui.library.cover in config.json.

import { catalogFetch } from "../adapters/catalog/proxy-fetch";
import { BOOKBRIDGE_CONFIG } from "../generated/ssot";
import {
  decodeXmlBlob,
  dirOf,
  findZipEntry,
  getJSZip,
  openEpubPackage,
  safeDecodeUri,
  type JSZipInstance,
} from "./format-converter";

const COVER_CFG = BOOKBRIDGE_CONFIG.ui.library.cover;
const COVER_CLIENT_CFG = BOOKBRIDGE_CONFIG.ui.library.cover_client;
const IMAGE_EXT_RE = /\.(jpe?g|png|webp|gif|avif|bmp)$/i;

function resolveZipRelativePath(href: string, baseDir: string): string | null {
  if (!href) return null;
  const trimmed = href.trim().replaceAll("\\", "/");
  if (!trimmed || /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return null;
  const clean = safeDecodeUri(trimmed.split("#")[0].split("?")[0]).replace(/^\/+/, "");
  if (!clean) return null;
  const parts = (baseDir ? `${baseDir}/${clean}` : clean).split("/");
  const stack: string[] = [];
  for (const seg of parts) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return stack.join("/") || null;
}

function inferImageMime(path: string, fallback = "image/jpeg"): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".avif")) return "image/avif";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  return fallback;
}

function attrLocal(el: Element, name: string): string | null {
  const direct = el.getAttribute(name);
  if (direct !== null) return direct;
  const want = name.toLowerCase();
  for (const attr of Array.from(el.attributes)) {
    const local = (attr.localName || attr.name.split(":").pop() || "").toLowerCase();
    if (local === want) return attr.value;
  }
  return null;
}

function extractImageHrefsFromMarkup(markup: string): string[] {
  const refs: string[] = [];
  const push = (v: string | null | undefined) => {
    const clean = (v || "").trim();
    if (clean && !clean.startsWith("data:") && !refs.includes(clean)) refs.push(clean);
  };
  try {
    const htmlDoc = new DOMParser().parseFromString(markup, "text/html");
    for (const img of Array.from(htmlDoc.querySelectorAll("img"))) {
      push(img.getAttribute("src"));
    }
    for (const svgImg of Array.from(htmlDoc.querySelectorAll("image"))) {
      push(attrLocal(svgImg, "href"));
    }
  } catch {
    // Regex fallback below handles malformed XHTML.
  }
  const regex = /<(?:img|image)\b[^>]*(?:src|xlink:href|href)\s*=\s*["']([^"']+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(markup)) !== null) push(m[1]);
  return refs;
}

async function resolveEpubCandidateToBlob(
  zip: JSZipInstance,
  memberPath: string,
  mediaTypeHint: string,
  depth = 0,
): Promise<Blob | null> {
  if (depth > 2) return null;
  const hit = findZipEntry(zip, memberPath);
  if (!hit) return null;
  const lowerPath = hit.path.toLowerCase();
  const mt = (mediaTypeHint || "").toLowerCase();
  const isHtml =
    mt.includes("html") ||
    mt.includes("xhtml") ||
    lowerPath.endsWith(".xhtml") ||
    lowerPath.endsWith(".html") ||
    lowerPath.endsWith(".htm");
  const isSvg = mt === "image/svg+xml" || lowerPath.endsWith(".svg");

  if (isHtml || isSvg) {
    const markup = await hit.entry.async("string");
    const hrefs = extractImageHrefsFromMarkup(markup);
    const base = dirOf(hit.path);
    for (const href of hrefs) {
      const target = resolveZipRelativePath(href, base);
      if (!target) continue;
      const nested = await resolveEpubCandidateToBlob(zip, target, inferImageMime(target), depth + 1);
      if (nested) return nested;
    }
    if (isSvg) {
      const bytes = await hit.entry.async("uint8array");
      if (bytes.byteLength > 0 && bytes.byteLength <= COVER_CFG.max_image_bytes) {
        return new Blob([bytes.buffer as ArrayBuffer], { type: "image/svg+xml" });
      }
    }
    return null;
  }

  const bytes = await hit.entry.async("uint8array");
  if (!bytes.byteLength || bytes.byteLength > COVER_CFG.max_image_bytes) return null;
  const mime = mt.startsWith("image/") ? mt : inferImageMime(hit.path);
  return new Blob([bytes.buffer as ArrayBuffer], { type: mime });
}

async function extractEpubCover(file: Blob): Promise<Blob | null> {
  try {
    const pkg = await openEpubPackage(file);
    if (!pkg) return null;
    const { zip, opfDir, opfDoc } = pkg;

    const items = Array.from(opfDoc.getElementsByTagNameNS("*", "item"));
    const byId = new Map<string, Element>();
    const byIdLower = new Map<string, Element>();
    const byHrefLower = new Map<string, Element>();
    const byBaseLower = new Map<string, Element>();
    for (const item of items) {
      const id = (item.getAttribute("id") || "").trim();
      const href = (item.getAttribute("href") || "").trim();
      if (id) {
        byId.set(id, item);
        byIdLower.set(id.toLowerCase(), item);
      }
      if (href) {
        const cleanHref = safeDecodeUri(href.replaceAll("\\", "/")).toLowerCase();
        byHrefLower.set(cleanHref, item);
        const base = cleanHref.split("/").pop() || "";
        if (base && !byBaseLower.has(base)) byBaseLower.set(base, item);
      }
    }

    const candidates: Array<{ path: string; mime: string }> = [];
    const seen = new Set<string>();
    const pushItem = (el: Element | undefined) => {
      if (!el) return;
      const href = el.getAttribute("href");
      if (!href) return;
      const resolved = resolveZipRelativePath(href, opfDir);
      if (!resolved) return;
      const key = resolved.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      candidates.push({ path: resolved, mime: el.getAttribute("media-type") || inferImageMime(resolved, "") });
    };
    const pushHref = (href: string | null | undefined, mime = "") => {
      if (!href) return;
      const resolved = resolveZipRelativePath(href, opfDir);
      if (!resolved) return;
      const key = resolved.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      candidates.push({ path: resolved, mime: mime || inferImageMime(resolved, "") });
    };

    // 1. EPUB3: properties="cover-image"
    for (const it of items) {
      if ((it.getAttribute("properties") || "").split(/\s+/).includes("cover-image")) {
        pushItem(it);
      }
    }

    // 2. EPUB2 & variants: <meta name="cover" content="..."> or <meta property="cover">...</meta>
    const metas = Array.from(opfDoc.getElementsByTagNameNS("*", "meta"));
    for (const m of metas) {
      const name = (m.getAttribute("name") || "").trim().toLowerCase();
      const prop = (m.getAttribute("property") || "").trim().toLowerCase();
      let ref = "";
      if (name === "cover") ref = (m.getAttribute("content") || "").trim();
      else if (prop === "cover" || prop === "cover-image") ref = (m.textContent || m.getAttribute("content") || "").trim();
      if (!ref) continue;
      const refLower = safeDecodeUri(ref.replaceAll("\\", "/")).toLowerCase();
      const refBase = refLower.split("/").pop() || "";
      const matched =
        byId.get(ref) || byIdLower.get(refLower) || byHrefLower.get(refLower) || byBaseLower.get(refBase);
      if (matched) pushItem(matched);
      else pushHref(ref);
    }

    // 3. EPUB2 <guide><reference type="cover" href="..."/>
    const guideRefs = Array.from(opfDoc.getElementsByTagNameNS("*", "reference"));
    for (const ref of guideRefs) {
      const type = (ref.getAttribute("type") || "").toLowerCase();
      if (type === "cover" || type.includes("cover")) {
        pushHref(ref.getAttribute("href"));
      }
    }

    // 4. Manifest image items whose id or href mentions cover/oblozhka/titlepage
    const coverNamedImages = items.filter((it) => {
      const mt = (it.getAttribute("media-type") || "").toLowerCase();
      const id = (it.getAttribute("id") || "").toLowerCase();
      const href = (it.getAttribute("href") || "").toLowerCase();
      return (
        (mt.startsWith("image/") || IMAGE_EXT_RE.test(href)) &&
        (/(?:cover|oblozh|облож)/.test(id) || /(?:cover|oblozh|облож)/.test(href))
      );
    });
    for (const it of coverNamedImages) pushItem(it);

    // 5. First two spine documents (covers in Calibre/LitRes/FB2-converted EPUBs often live in titlepage/cover xhtml)
    const itemrefs = Array.from(opfDoc.getElementsByTagNameNS("*", "itemref")).slice(0, 2);
    for (const ref of itemrefs) {
      const idref = (ref.getAttribute("idref") || "").trim();
      if (idref) pushItem(byId.get(idref) || byIdLower.get(idref.toLowerCase()));
    }

    // 6. Last-resort ZIP scan for any image filename containing "cover"
    for (const name of Object.keys(zip.files || {})) {
      if (name.startsWith("__MACOSX/") || name.endsWith("/")) continue;
      if (IMAGE_EXT_RE.test(name) && /(?:cover|oblozh)/i.test(name)) {
        const key = name.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          candidates.push({ path: name, mime: inferImageMime(name) });
        }
      }
    }

    for (const cand of candidates) {
      const raw = await resolveEpubCandidateToBlob(zip, cand.path, cand.mime);
      if (!raw) continue;
      const normalized = await normalizeCoverBlob(raw);
      if (normalized) return normalized;
    }
    return null;
  } catch {
    return null;
  }
}

function decodeBase64ToBlob(rawBase64: string, contentType: string): Blob | null {
  const cleanB64 = rawBase64.replace(/\s+/g, "");
  if (!cleanB64) return null;
  const binStr = atob(cleanB64);
  const bytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
  if (!bytes.byteLength || bytes.byteLength > COVER_CFG.max_image_bytes) return null;
  return new Blob([bytes], { type: contentType || "image/jpeg" });
}

function extractFb2BinaryRegex(raw: string, binaryId: string): Blob | null {
  const escaped = binaryId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`<binary\\b([^>]*\\bid\\s*=\\s*["']${escaped}["'][^>]*)>([\\s\\S]*?)<\\/binary>`, "i");
  const match = re.exec(raw);
  if (!match) return null;
  const attrs = match[1] || "";
  const ctMatch = /\bcontent-type\s*=\s*["']([^"']+)["']/i.exec(attrs);
  return decodeBase64ToBlob(match[2] || "", ctMatch?.[1] || "image/jpeg");
}

async function extractFb2Cover(file: Blob): Promise<Blob | null> {
  try {
    const raw = await decodeXmlBlob(file);

    // 1. Fast regex path (works even for >32 MB FB2 or files with minor XML entity glitches).
    const coverBlock = /<coverpage\b[^>]*>([\s\S]*?)<\/coverpage>/i.exec(raw)?.[1];
    if (coverBlock) {
      const hrefMatch = /\b(?:[a-z0-9_-]+:)?href\s*=\s*["']#?([^"']+)["']/i.exec(coverBlock);
      const binaryId = hrefMatch?.[1]?.trim();
      if (binaryId) {
        const blob = extractFb2BinaryRegex(raw, binaryId);
        if (blob) return blob;
      }
    }

    // 2. DOMParser fallback.
    try {
      const xml = new DOMParser().parseFromString(raw, "application/xml");
      const coverPage = xml.getElementsByTagNameNS("*", "coverpage")[0];
      const imgEl =
        coverPage?.getElementsByTagNameNS("*", "image")[0] ||
        coverPage?.getElementsByTagNameNS("*", "img")[0];
      const href = (imgEl ? attrLocal(imgEl, "href") : "") || "";
      const binaryId = href.replace(/^#/, "").trim();
      const binaries = Array.from(xml.getElementsByTagNameNS("*", "binary"));
      if (binaryId) {
        const match =
          binaries.find((b) => (b.getAttribute("id") || "").trim() === binaryId) ||
          binaries.find((b) => (b.getAttribute("id") || "").trim().toLowerCase() === binaryId.toLowerCase());
        if (match?.textContent) {
          const blob = decodeBase64ToBlob(match.textContent, match.getAttribute("content-type") || "image/jpeg");
          if (blob) return blob;
        }
      }
      const coverNamed = binaries.find((b) => /cover/i.test(b.getAttribute("id") || ""));
      if (coverNamed?.textContent) {
        const blob = decodeBase64ToBlob(coverNamed.textContent, coverNamed.getAttribute("content-type") || "image/jpeg");
        if (blob) return blob;
      }
    } catch {
      // Ignore XML parser errors after regex attempt.
    }

    // 3. Fallback: any <binary id="...cover..."> via regex.
    const namedBinary = /<binary\b([^>]*\bid\s*=\s*["'][^"']*cover[^"']*["'][^>]*)>([\s\S]*?)<\/binary>/i.exec(raw);
    if (namedBinary) {
      const ctMatch = /\bcontent-type\s*=\s*["']([^"']+)["']/i.exec(namedBinary[1] || "");
      return decodeBase64ToBlob(namedBinary[2] || "", ctMatch?.[1] || "image/jpeg");
    }
    return null;
  } catch {
    return null;
  }
}

interface PdfJsModule {
  GlobalWorkerOptions: { workerSrc: string };
  PDFDataRangeTransport?: new (length: number, initialData: Uint8Array | null) => {
    requestDataRange: (begin: number, end: number) => void;
    onDataRange: (begin: number, chunk: Uint8Array) => void;
    abort: () => void;
  };
  getDocument: (src: Record<string, unknown>) => {
    promise: Promise<{
      numPages: number;
      getPage: (n: number) => Promise<{
        getViewport: (o: { scale: number }) => { width: number; height: number };
        render: (o: { canvasContext: CanvasRenderingContext2D; viewport: unknown }) => { promise: Promise<void> };
      }>;
      destroy: () => Promise<void>;
    }>;
  };
}

async function renderPdfCover(file: Blob): Promise<Blob | null> {
  let doc: Awaited<ReturnType<PdfJsModule["getDocument"]>["promise"]> | null = null;
  try {
    const pdfjsPath = "/reader/pdfjs/legacy/build/pdf.mjs";
    const pdfjs = (await import(/* @vite-ignore */ pdfjsPath)) as unknown as PdfJsModule;
    pdfjs.GlobalWorkerOptions.workerSrc = "/reader/pdfjs/legacy/build/pdf.worker.mjs";

    const commonOpts: Record<string, unknown> = {
      disableFontFace: false,
      isEvalSupported: false,
      enableXfa: false,
      cMapUrl: "/reader/pdfjs/cmaps/",
      cMapPacked: true,
      standardFontDataUrl: "/reader/pdfjs/standard_fonts/",
      wasmUrl: "/reader/pdfjs/wasm/",
    };

    let sourceOpts: Record<string, unknown>;
    if (file.size > COVER_CLIENT_CFG.pdf_range_threshold_bytes && typeof pdfjs.PDFDataRangeTransport === "function") {
      const RangeTransport = pdfjs.PDFDataRangeTransport;
      const transport = new RangeTransport(file.size, null);
      transport.requestDataRange = (begin: number, end: number) => {
        file
          .slice(begin, Math.min(file.size, end))
          .arrayBuffer()
          .then((buf) => transport.onDataRange(begin, new Uint8Array(buf)))
          .catch(() => {});
      };
      sourceOpts = {
        ...commonOpts,
        length: file.size,
        range: transport,
        rangeChunkSize: BOOKBRIDGE_CONFIG.ui.reader.navigation.pdf_range_chunk_bytes,
        disableAutoFetch: true,
        disableStream: true,
      };
    } else {
      const bytes = new Uint8Array(await file.arrayBuffer());
      sourceOpts = { ...commonOpts, data: bytes };
    }

    const task = pdfjs.getDocument(sourceOpts);
    doc = await Promise.race([
      task.promise,
      new Promise<never>((_, rej) =>
        window.setTimeout(() => rej(new Error("PDF cover timeout")), COVER_CLIENT_CFG.pdf_timeout_ms),
      ),
    ]);
    if (!doc || doc.numPages < 1) return null;
    const page = await doc.getPage(1);
    const base = page.getViewport({ scale: 1 });
    if (!(base.width > 0 && base.height > 0)) return null;
    const cfg = BOOKBRIDGE_CONFIG.ui.library.cover;
    const scale = Math.min(cfg.width / base.width, cfg.height / base.height);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    const blob = await canvasToThumbBlob(canvas);
    canvas.width = 0;
    canvas.height = 0;
    return blob;
  } catch {
    return null;
  } finally {
    try {
      await doc?.destroy();
    } catch {
      // Ignore PDF.js cleanup errors.
    }
  }
}

async function canvasToThumbBlob(canvas: HTMLCanvasElement): Promise<Blob | null> {
  const tryEncode = (type: string, quality?: number) =>
    new Promise<Blob | null>((resolve) => canvas.toBlob((b) => resolve(b), type, quality));
  let blob = await tryEncode("image/webp", 0.84);
  if (!blob || !["image/webp", "image/png", "image/jpeg"].includes(blob.type)) {
    blob = await tryEncode("image/png");
  }
  if (!blob || blob.size <= 0 || blob.size > COVER_CLIENT_CFG.max_upload_bytes) return null;
  return blob;
}

async function normalizeCoverBlob(raw: Blob): Promise<Blob | null> {
  if (!raw || raw.size <= 0 || raw.size > COVER_CFG.max_image_bytes) {
    return null;
  }
  const cfg = COVER_CFG;
  const isSvg = raw.type.toLowerCase().includes("svg");
  try {
    let source: CanvasImageSource;
    let srcW = 0;
    let srcH = 0;
    let cleanup: (() => void) | undefined;

    if (!isSvg && typeof createImageBitmap === "function") {
      try {
        const bmp = await createImageBitmap(raw);
        source = bmp;
        srcW = bmp.width;
        srcH = bmp.height;
        cleanup = () => bmp.close();
      } catch {
        // Fall through to HTMLImageElement.
      }
    }

    if (!srcW || !srcH) {
      const objUrl = URL.createObjectURL(raw);
      try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = () => reject(new Error("Image decode failed"));
          el.src = objUrl;
        });
        source = img;
        srcW = img.naturalWidth || (isSvg ? cfg.width : 0);
        srcH = img.naturalHeight || (isSvg ? cfg.height : 0);
      } finally {
        URL.revokeObjectURL(objUrl);
      }
    }

    // Reject 1x1 / 2x2 transparent tracking pixels & broken placeholder GIFs.
    if (!(srcW >= COVER_CLIENT_CFG.min_dimension_px && srcH >= COVER_CLIENT_CFG.min_dimension_px)) {
      cleanup?.();
      return null;
    }

    const ratio = Math.min(1, cfg.width / srcW, cfg.height / srcH);
    const outW = Math.max(1, Math.round(srcW * ratio));
    const outH = Math.max(1, Math.round(srcH * ratio));
    const canvas = document.createElement("canvas");
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      cleanup?.();
      return null;
    }
    ctx.drawImage(source!, 0, 0, outW, outH);
    cleanup?.();
    const out = await canvasToThumbBlob(canvas);
    canvas.width = 0;
    canvas.height = 0;
    return out;
  } catch {
    return null;
  }
}

async function extractCbzCover(file: Blob): Promise<Blob | null> {
  try {
    const JSZip = await getJSZip();
    const zip = await JSZip.loadAsync(file);
    const images = Object.keys(zip.files || {})
      .filter((name) => IMAGE_EXT_RE.test(name) && !name.startsWith("__MACOSX/"))
      .sort(new Intl.Collator([], { numeric: true }).compare);
    if (!images.length) return null;
    const entry = zip.file(images[0]);
    if (!entry) return null;
    const bytes = await entry.async("uint8array");
    if (!bytes.byteLength || bytes.byteLength > COVER_CFG.max_image_bytes) return null;
    return new Blob([bytes.buffer as ArrayBuffer], { type: inferImageMime(images[0]) });
  } catch {
    return null;
  }
}

export async function extractCoverBlob(
  file: Blob,
  format: string,
  fallbackCoverUrl?: string,
): Promise<Blob | null> {
  const fmt = format.toLowerCase();
  let raw: Blob | null = null;
  if (fmt === "epub") {
    const normalized = await extractEpubCover(file);
    if (normalized) return normalized;
  } else if (fmt === "fb2") {
    raw = await extractFb2Cover(file);
  } else if (fmt === "cbz") {
    raw = await extractCbzCover(file);
  } else if (fmt === "pdf") {
    const rendered = await renderPdfCover(file);
    if (rendered) return rendered;
  } else if (fmt === "djvu" || fmt === "djv") {
    const rendered = await renderDjvuCover(file);
    if (rendered) return rendered;
  }

  if (raw) {
    const normalized = await normalizeCoverBlob(raw);
    if (normalized) return normalized;
  }

  if (fallbackCoverUrl) {
    try {
      const resp = await catalogFetch(fallbackCoverUrl);
      const extBlob = await resp.blob();
      const normalized = await normalizeCoverBlob(extBlob);
      if (normalized) return normalized;
    } catch {
      // Non-fatal: typographic 3D cover remains.
    }
  }
  return null;
}

async function ensureDjVuGlobal(): Promise<{
  Document: new (buf: ArrayBuffer) => {
    getPage: (n: number) => Promise<{ getImageData: () => ImageData }>;
  };
} | null> {
  const w = window as unknown as {
    DjVu?: {
      Document: new (buf: ArrayBuffer) => {
        getPage: (n: number) => Promise<{ getImageData: () => ImageData }>;
      };
    };
  };
  if (w.DjVu) return w.DjVu;
  await new Promise<void>((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "/reader/djvujs/djvu.js";
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("Failed to load djvu.js"));
    document.head.append(s);
  }).catch(() => {});
  return w.DjVu || null;
}

async function renderDjvuCover(file: Blob): Promise<Blob | null> {
  try {
    const DjVu = await ensureDjVuGlobal();
    if (!DjVu) return null;
    const buf = await file.arrayBuffer();
    const doc = new DjVu.Document(buf);
    const page = await doc.getPage(1);
    const imgData = page.getImageData();
    if (!imgData?.width || !imgData?.height) return null;
    const cfg = BOOKBRIDGE_CONFIG.ui.library.cover;
    const ratio = Math.min(1, cfg.width / imgData.width, cfg.height / imgData.height);
    const outW = Math.max(1, Math.round(imgData.width * ratio));
    const outH = Math.max(1, Math.round(imgData.height * ratio));
    const off = document.createElement("canvas");
    off.width = imgData.width;
    off.height = imgData.height;
    off.getContext("2d")?.putImageData(imgData, 0, 0);
    const canvas = document.createElement("canvas");
    canvas.width = outW;
    canvas.height = outH;
    canvas.getContext("2d")?.drawImage(off, 0, 0, outW, outH);
    const blob = await canvasToThumbBlob(canvas);
    off.width = off.height = canvas.width = canvas.height = 0;
    return blob;
  } catch {
    return null;
  }
}
