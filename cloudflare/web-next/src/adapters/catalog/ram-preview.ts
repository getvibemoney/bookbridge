import { BOOKBRIDGE_CONFIG } from "../../generated/ssot";
import { getJSZip } from "../../lib/format-converter";
import { downloadCatalogBook } from "./proxy-fetch";
import { getCatalogAdapter } from "./registry";
import type { CatalogBookEntry, CatalogResolvedBook } from "./types";

export interface RamPreviewPage {
  type: "text" | "image";
  content: string;
  label: string;
}

export interface RamPreviewResult {
  file: File;
  pages: RamPreviewPage[];
  totalDetectedPages?: number;
}

function paginateText(rawText: string, maxTotal: number, pageChars: number): RamPreviewPage[] {
  const clean = rawText.replace(/\s+/g, " ").trim().slice(0, maxTotal);
  if (!clean) return [];
  const pages: RamPreviewPage[] = [];
  let offset = 0;
  while (offset < clean.length && pages.length < 4) {
    let end = Math.min(clean.length, offset + pageChars);
    if (end < clean.length) {
      const space = clean.lastIndexOf(" ", end);
      if (space > offset + pageChars * 0.5) end = space;
    }
    const slice = clean.slice(offset, end).trim();
    if (slice) {
      pages.push({
        type: "text",
        content: slice,
        label: `Фрагмент ${pages.length + 1}`,
      });
    }
    offset = end;
  }
  return pages;
}

async function previewEpubInRam(file: File, maxTotal: number, pageChars: number): Promise<RamPreviewPage[]> {
  const JSZip = await getJSZip();
  const zip = await JSZip.loadAsync(file);
  const names = Object.keys(zip.files || {})
    .filter((n) => /\.(x?html?|xml)$/i.test(n) && !/container\.xml|content\.opf|nav\.xhtml|toc\.ncx/i.test(n))
    .sort();
  let collected = "";
  for (const name of names.slice(0, 6)) {
    const raw = await zip.file(name)?.async("string");
    if (!raw) continue;
    const spaced = raw.replace(/<\/(?:p|div|h[1-6]|li|blockquote|tr|section)>/gi, "$& ").replace(/<br\s*\/?>/gi, " ");
    const doc = new DOMParser().parseFromString(spaced, "text/html");
    const text = (doc.body?.textContent || "").replace(/\s+/g, " ").trim();
    if (text.length > 40) collected += (collected ? "\n\n" : "") + text;
    if (collected.length >= maxTotal) break;
  }
  return paginateText(collected, maxTotal, pageChars);
}

async function previewPdfInRam(file: File, maxPages: number): Promise<{ pages: RamPreviewPage[]; total: number }> {
  const pdfjsPath = "/reader/pdfjs/legacy/build/pdf.mjs";
  const pdfjs = (await import(/* @vite-ignore */ pdfjsPath)) as {
    GlobalWorkerOptions: { workerSrc: string };
    getDocument: (src: { data: Uint8Array; disableFontFace?: boolean; isEvalSupported?: boolean; enableXfa?: boolean }) => {
      promise: Promise<{
        numPages: number;
        getPage: (n: number) => Promise<{
          getViewport: (o: { scale: number }) => { width: number; height: number };
          render: (o: { canvasContext: CanvasRenderingContext2D; viewport: unknown }) => { promise: Promise<void> };
        }>;
        destroy: () => Promise<void>;
      }>;
    };
  };
  pdfjs.GlobalWorkerOptions.workerSrc = "/reader/pdfjs/legacy/build/pdf.worker.mjs";
  const bytes = new Uint8Array(await file.arrayBuffer());
  const doc = await pdfjs.getDocument({ data: bytes, disableFontFace: false, isEvalSupported: false, enableXfa: false }).promise;
  try {
    const count = Math.min(doc.numPages, maxPages);
    const pages: RamPreviewPage[] = [];
    for (let i = 1; i <= count; i++) {
      const page = await doc.getPage(i);
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(1.5, 480 / Math.max(1, base.width));
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: ctx, viewport }).promise;
        pages.push({
          type: "image",
          content: canvas.toDataURL("image/png"),
          label: `Страница ${i} из ${doc.numPages}`,
        });
      }
      canvas.width = canvas.height = 0;
    }
    return { pages, total: doc.numPages };
  } finally {
    await doc.destroy().catch(() => {});
  }
}

async function previewDjvuInRam(file: File): Promise<{ pages: RamPreviewPage[]; total: number }> {
  const w = window as unknown as {
    DjVu?: {
      Document: new (buf: ArrayBuffer) => {
        getPagesQuantity: () => number;
        getPage: (n: number) => Promise<{ getImageData: () => ImageData }>;
      };
    };
  };
  if (!w.DjVu) {
    await new Promise<void>((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "/reader/djvujs/djvu.js";
      s.onload = () => resolve();
      s.onerror = () => reject(new Error("Не удалось загрузить DjVu.js"));
      document.head.append(s);
    });
  }
  if (!w.DjVu) return { pages: [], total: 0 };
  const doc = new w.DjVu.Document(await file.arrayBuffer());
  const total = Math.max(1, doc.getPagesQuantity());
  const page = await doc.getPage(1);
  const imgData = page.getImageData();
  const off = document.createElement("canvas");
  off.width = imgData.width;
  off.height = imgData.height;
  off.getContext("2d")?.putImageData(imgData, 0, 0);
  const ratio = Math.min(1, 520 / Math.max(1, imgData.width));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(imgData.width * ratio));
  canvas.height = Math.max(1, Math.round(imgData.height * ratio));
  canvas.getContext("2d")?.drawImage(off, 0, 0, canvas.width, canvas.height);
  const url = canvas.toDataURL("image/png");
  off.width = off.height = canvas.width = canvas.height = 0;
  return {
    pages: [{ type: "image", content: url, label: `Страница 1 из ${total}` }],
    total,
  };
}

export async function loadCatalogBookRamPreview(
  entry: CatalogBookEntry,
  signal?: AbortSignal,
): Promise<RamPreviewResult> {
  const adapter = getCatalogAdapter(entry.adapterId);
  let file: File;
  if (adapter?.buildFile) {
    file = await adapter.buildFile(entry, signal);
  } else {
    const resolved: CatalogResolvedBook = adapter
      ? await adapter.resolveBook(entry, signal)
      : {
          title: entry.title,
          author: entry.author,
          format: entry.format || "epub",
          downloadUrl: entry.downloadUrl || "",
          coverUrl: entry.coverUrl,
          opdsAuth: entry.opdsAuth,
        };
    if (!resolved.downloadUrl) {
      throw new Error("У книги отсутствует ссылка для предпросмотра.");
    }
    file = await downloadCatalogBook(resolved, signal);
  }

  const cfg = BOOKBRIDGE_CONFIG.catalog.federated;
  const ext = (file.name.split(".").pop() || entry.format || "epub").toLowerCase();

  if (ext === "epub") {
    const pages = await previewEpubInRam(file, cfg.preview_max_chars, cfg.preview_page_chars);
    return { file, pages };
  }
  if (ext === "pdf") {
    const { pages, total } = await previewPdfInRam(file, cfg.preview_max_pdf_pages);
    return { file, pages, totalDetectedPages: total };
  }
  if (ext === "djvu" || ext === "djv") {
    const { pages, total } = await previewDjvuInRam(file);
    return { file, pages, totalDetectedPages: total };
  }
  if (ext === "fb2" || ext === "html" || ext === "htm") {
    const raw = await file.text();
    const doc = new DOMParser().parseFromString(raw, ext === "fb2" ? "application/xml" : "text/html");
    const text = (doc.querySelector("body")?.textContent || doc.documentElement?.textContent || "").trim();
    return { file, pages: paginateText(text, cfg.preview_max_chars, cfg.preview_page_chars) };
  }
  if (ext === "txt" || ext === "md") {
    const text = await file.text();
    return { file, pages: paginateText(text, cfg.preview_max_chars, cfg.preview_page_chars) };
  }

  return {
    file,
    pages: [
      {
        type: "text",
        content: `Файл ${file.name} (${Math.max(1, Math.round(file.size / 1024))} КБ) загружен в оперативную память и готов к добавлению на полку.`,
        label: "Готово в RAM",
      },
    ],
  };
}
