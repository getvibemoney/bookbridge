// Client-side cover extraction for EPUB, FB2, PDF, and catalog image fallback.
// Normalizes covers to 240x360 WebP/PNG matching ui.library.cover in config.json.

import { catalogFetch } from "../adapters/catalog/proxy-fetch";
import { BOOKBRIDGE_CONFIG } from "../generated/ssot";
import { getJSZip } from "./format-converter";

const MAX_UPLOAD_COVER_BYTES = 2 * 1024 * 1024;

function resolveZipRelativePath(href: string, baseDir: string): string | null {
  if (!href || href.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(href)) return null;
  const raw = decodeURIComponent(href.split("#")[0].split("?")[0]);
  const parts = (baseDir ? `${baseDir}/${raw}` : raw).split("/");
  const stack: string[] = [];
  for (const seg of parts) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return stack.join("/");
}

function attrLocal(el: Element, name: string): string | null {
  const direct = el.getAttribute(name);
  if (direct !== null) return direct;
  for (const attr of Array.from(el.attributes)) {
    const local = attr.localName || attr.name.split(":").pop() || "";
    if (local === name) return attr.value;
  }
  return null;
}

async function extractEpubCover(file: Blob): Promise<Blob | null> {
  try {
    const JSZip = await getJSZip();
    const zip = await JSZip.loadAsync(file);
    const containerXml = await zip.file("META-INF/container.xml")?.async("string");
    if (!containerXml) return null;
    const containerDoc = new DOMParser().parseFromString(containerXml, "application/xml");
    const opfPath = containerDoc.querySelector("rootfile")?.getAttribute("full-path");
    if (!opfPath) return null;
    const opfXml = await zip.file(opfPath)?.async("string");
    if (!opfXml) return null;

    const opfDoc = new DOMParser().parseFromString(opfXml, "application/xml");
    const items = Array.from(opfDoc.getElementsByTagNameNS("*", "item"));
    const byId = new Map<string, Element>();
    for (const item of items) {
      const id = item.getAttribute("id");
      if (id) byId.set(id, item);
    }

    let targetItem: Element | undefined;
    // 1. EPUB3: properties="cover-image"
    targetItem = items.find((it) =>
      (it.getAttribute("properties") || "").split(/\s+/).includes("cover-image"),
    );

    // 2. EPUB2: <meta name="cover" content="itemId">
    if (!targetItem) {
      const metas = Array.from(opfDoc.getElementsByTagNameNS("*", "meta"));
      for (const m of metas) {
        if (m.getAttribute("name")?.toLowerCase() === "cover") {
          const id = m.getAttribute("content");
          if (id && byId.has(id)) {
            targetItem = byId.get(id);
            break;
          }
        }
      }
    }

    // 3. Fallback: image item with "cover" in id or href
    if (!targetItem) {
      targetItem = items.find((it) => {
        const mt = (it.getAttribute("media-type") || "").toLowerCase();
        const id = (it.getAttribute("id") || "").toLowerCase();
        const href = (it.getAttribute("href") || "").toLowerCase();
        return mt.startsWith("image/") && (id.includes("cover") || href.includes("cover"));
      });
    }

    if (!targetItem) return null;
    const href = targetItem.getAttribute("href");
    if (!href) return null;
    const opfDir = opfPath.includes("/") ? opfPath.slice(0, opfPath.lastIndexOf("/")) : "";
    const memberPath = resolveZipRelativePath(href, opfDir);
    if (!memberPath) return null;
    const entry = zip.file(memberPath) || zip.file(`./${memberPath}`);
    if (!entry) return null;
    const bytes = await entry.async("uint8array");
    if (!bytes.byteLength || bytes.byteLength > BOOKBRIDGE_CONFIG.ui.library.cover.max_image_bytes) {
      return null;
    }
    const mediaType = targetItem.getAttribute("media-type") || "image/jpeg";
    return new Blob([bytes.buffer as ArrayBuffer], { type: mediaType });
  } catch {
    return null;
  }
}

async function extractFb2Cover(file: Blob): Promise<Blob | null> {
  try {
    if (file.size > BOOKBRIDGE_CONFIG.ui.library.cover.max_source_bytes) return null;
    const raw = await file.text();
    const xml = new DOMParser().parseFromString(raw, "application/xml");
    const coverPage = xml.getElementsByTagNameNS("*", "coverpage")[0];
    if (!coverPage) return null;
    const imgEl =
      coverPage.getElementsByTagNameNS("*", "image")[0] ||
      coverPage.getElementsByTagNameNS("*", "img")[0];
    if (!imgEl) return null;
    const href = attrLocal(imgEl, "href") || "";
    if (!href.startsWith("#")) return null;
    const binaryId = href.slice(1).trim();
    if (!binaryId) return null;

    const binaries = Array.from(xml.getElementsByTagNameNS("*", "binary"));
    const match = binaries.find((b) => b.getAttribute("id") === binaryId);
    if (!match?.textContent) return null;
    const cleanB64 = match.textContent.replace(/\s+/g, "");
    if (!cleanB64) return null;
    const binStr = atob(cleanB64);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
    const ct = match.getAttribute("content-type") || "image/jpeg";
    return new Blob([bytes], { type: ct });
  } catch {
    return null;
  }
}

async function renderPdfCover(file: Blob): Promise<Blob | null> {
  let doc: { numPages: number; getPage: (n: number) => Promise<{ getViewport: (o: { scale: number }) => { width: number; height: number }; render: (o: { canvasContext: CanvasRenderingContext2D; viewport: unknown }) => { promise: Promise<void> } }>; destroy: () => Promise<void> } | null = null;
  try {
    const pdfjsPath = "/reader/pdfjs/legacy/build/pdf.mjs";
    const pdfjs = (await import(/* @vite-ignore */ pdfjsPath)) as {
      GlobalWorkerOptions: { workerSrc: string };
      getDocument: (src: {
        data: Uint8Array;
        disableFontFace?: boolean;
        isEvalSupported?: boolean;
        enableXfa?: boolean;
      }) => { promise: Promise<NonNullable<typeof doc>> };
    };
    pdfjs.GlobalWorkerOptions.workerSrc = "/reader/pdfjs/legacy/build/pdf.worker.mjs";
    const bytes = new Uint8Array(await file.arrayBuffer());
    const task = pdfjs.getDocument({
      data: bytes,
      disableFontFace: false,
      isEvalSupported: false,
      enableXfa: false,
    });
    doc = await Promise.race([
      task.promise,
      new Promise<never>((_, rej) => window.setTimeout(() => rej(new Error("PDF cover timeout")), 10_000)),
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
  if (!blob || blob.size <= 0 || blob.size > MAX_UPLOAD_COVER_BYTES) return null;
  return blob;
}

async function normalizeCoverBlob(raw: Blob): Promise<Blob | null> {
  if (!raw || raw.size <= 0 || raw.size > BOOKBRIDGE_CONFIG.ui.library.cover.max_image_bytes) {
    return null;
  }
  const cfg = BOOKBRIDGE_CONFIG.ui.library.cover;
  try {
    let source: CanvasImageSource;
    let srcW = 0;
    let srcH = 0;
    let cleanup: (() => void) | undefined;

    if (typeof createImageBitmap === "function") {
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
        srcW = img.naturalWidth;
        srcH = img.naturalHeight;
      } finally {
        URL.revokeObjectURL(objUrl);
      }
    }

    if (!(srcW > 0 && srcH > 0)) {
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
      .filter((name) => /\.(jpe?g|png|webp|gif|avif)$/i.test(name) && !name.startsWith("__MACOSX/"))
      .sort(new Intl.Collator([], { numeric: true }).compare);
    if (!images.length) return null;
    const entry = zip.file(images[0]);
    if (!entry) return null;
    const bytes = await entry.async("uint8array");
    if (!bytes.byteLength || bytes.byteLength > BOOKBRIDGE_CONFIG.ui.library.cover.max_image_bytes) return null;
    const ext = images[0].split(".").pop()?.toLowerCase() || "jpeg";
    const mime = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
    return new Blob([bytes.buffer as ArrayBuffer], { type: mime });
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
    raw = await extractEpubCover(file);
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
