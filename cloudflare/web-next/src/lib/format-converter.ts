// Client-side format metadata & FB2/TXT/DOCX -> EPUB assembly (using bundled JSZip).
// Originals remain untouched; prepared EPUB is cached separately for epub-reader.mjs.

export const CLOUD_FORMATS = new Set(["epub", "pdf", "fb2", "txt", "docx", "mobi", "azw3", "cbz"]);

export interface BookMetadata {
  title: string;
  author: string;
  pages?: number | null;
  characters?: number | null;
}

declare global {
  interface Window {
    JSZip?: {
      new (): JSZipInstance;
      loadAsync(data: Blob | ArrayBuffer | Uint8Array): Promise<JSZipInstance>;
    };
  }
}

interface JSZipEntry {
  async(type: "string"): Promise<string>;
  async(type: "uint8array"): Promise<Uint8Array>;
}

interface JSZipInstance {
  file(name: string): JSZipEntry | null;
  file(name: string, data: string, opts?: { compression?: string }): void;
  files?: Record<string, unknown>;
  generateAsync(opts: { type: "blob"; mimeType: string }): Promise<Blob>;
}

let jszipPromise: Promise<NonNullable<Window["JSZip"]>> | null = null;

export async function getJSZip(): Promise<NonNullable<Window["JSZip"]>> {
  if (window.JSZip) return window.JSZip;
  if (!jszipPromise) {
    jszipPromise = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "/reader/jszip/dist/jszip.min.js";
      s.onload = () => (window.JSZip ? resolve(window.JSZip) : reject(new Error("JSZip unavailable")));
      s.onerror = () => {
        jszipPromise = null;
        reject(new Error("Failed to load JSZip"));
      };
      document.head.append(s);
    });
  }
  return jszipPromise;
}

function escapeXml(value: string): string {
  return String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function stripExtension(name: string): string {
  return String(name || "book").replace(/\.[^.]+$/, "") || "Book";
}

export async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function randomHex32(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function extractMetadata(file: File | Blob & { name?: string }, format: string): Promise<BookMetadata> {
  const fileName = "name" in file && typeof file.name === "string" ? file.name : "book";
  const fallbackTitle = stripExtension(fileName);

  if (format === "epub") {
    try {
      const JSZip = await getJSZip();
      const zip = await JSZip.loadAsync(file);
      const containerXml = await zip.file("META-INF/container.xml")?.async("string");
      if (containerXml) {
        const doc = new DOMParser().parseFromString(containerXml, "application/xml");
        const opfPath = doc.querySelector("rootfile")?.getAttribute("full-path");
        const opfXml = opfPath ? await zip.file(opfPath)?.async("string") : null;
        if (opfXml) {
          const opf = new DOMParser().parseFromString(opfXml, "application/xml");
          const title = opf.getElementsByTagNameNS("*", "title")[0]?.textContent?.trim();
          const author = opf.getElementsByTagNameNS("*", "creator")[0]?.textContent?.trim();
          return { title: title || fallbackTitle, author: author || "" };
        }
      }
    } catch {
      // Fallback to filename.
    }
  }

  if (format === "fb2") {
    try {
      const text = await file.text();
      const xml = new DOMParser().parseFromString(text, "application/xml");
      const title = xml.querySelector("title-info > book-title")?.textContent?.trim();
      const first = xml.querySelector("title-info > author > first-name")?.textContent?.trim() || "";
      const last = xml.querySelector("title-info > author > last-name")?.textContent?.trim() || "";
      const author = [first, last].filter(Boolean).join(" ");
      return { title: title || fallbackTitle, author };
    } catch {
      // Fallback.
    }
  }

  if (format === "docx") {
    try {
      const JSZip = await getJSZip();
      const zip = await JSZip.loadAsync(file);
      const coreXml = await zip.file("docProps/core.xml")?.async("string");
      if (coreXml) {
        const core = new DOMParser().parseFromString(coreXml, "application/xml");
        const title = core.getElementsByTagNameNS("*", "title")[0]?.textContent?.trim();
        const author = core.getElementsByTagNameNS("*", "creator")[0]?.textContent?.trim();
        return { title: title || fallbackTitle, author: author || "" };
      }
    } catch {
      // Fallback.
    }
  }

  if (format === "txt") {
    try {
      const text = await file.text();
      return { title: fallbackTitle, author: "", characters: text.length };
    } catch {
      return { title: fallbackTitle, author: "" };
    }
  }

  if (format === "mobi" || format === "azw3") {
    try {
      const head = new Uint8Array(await file.slice(0, 64).arrayBuffer());
      const rawTitle = new TextDecoder("latin1").decode(head.subarray(0, 32)).replace(/\0+$/, "").trim();
      return { title: rawTitle || fallbackTitle, author: "" };
    } catch {
      return { title: fallbackTitle, author: "" };
    }
  }

  if (format === "cbz") {
    try {
      const JSZip = await getJSZip();
      const zip = await JSZip.loadAsync(file);
      const pages = Object.keys(zip.files || {}).filter((n) => /\.(jpe?g|png|webp|gif|avif)$/i.test(n)).length;
      return { title: fallbackTitle, author: "", pages: pages || null };
    } catch {
      return { title: fallbackTitle, author: "" };
    }
  }

  return { title: fallbackTitle, author: "" };
}

export async function buildEpubBlob({
  title,
  author,
  chapters,
  lang = "ru",
}: {
  title: string;
  author: string;
  chapters: Array<{ title: string; html: string }>;
  lang?: string;
}): Promise<Blob> {
  const JSZip = await getJSZip();
  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
  zip.file(
    "META-INF/container.xml",
    `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
  );

  const safeChapters = chapters.length ? chapters : [{ title, html: "<p></p>" }];
  const manifestItems = safeChapters
    .map((_, i) => `<item id="c${i}" href="chapter${i}.xhtml" media-type="application/xhtml+xml"/>`)
    .join("");
  const spineItems = safeChapters.map((_, i) => `<itemref idref="c${i}"/>`).join("");
  const uid = `urn:uuid:${crypto.randomUUID()}`;
  const modified = new Date().toISOString().replace(/\.\d+Z$/, "Z");

  zip.file(
    "OEBPS/content.opf",
    `<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">${uid}</dc:identifier><dc:title>${escapeXml(title)}</dc:title>${author ? `<dc:creator>${escapeXml(author)}</dc:creator>` : ""}<dc:language>${escapeXml(lang)}</dc:language><meta property="dcterms:modified">${modified}</meta></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>${manifestItems}</manifest><spine>${spineItems}</spine></package>`,
  );

  const navLinks = safeChapters
    .map((ch, i) => `<li><a href="chapter${i}.xhtml">${escapeXml(ch.title || `Глава ${i + 1}`)}</a></li>`)
    .join("");
  zip.file(
    "OEBPS/nav.xhtml",
    `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/ops"><head><title>${escapeXml(title)}</title></head><body><nav epub:type="toc"><ol>${navLinks}</ol></nav></body></html>`,
  );

  for (const [i, ch] of safeChapters.entries()) {
    zip.file(
      `OEBPS/chapter${i}.xhtml`,
      `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>${escapeXml(ch.title || title)}</title></head><body>${ch.html}</body></html>`,
    );
  }

  return zip.generateAsync({ type: "blob", mimeType: "application/epub+zip" });
}

export async function convertToPreparedEpub(
  file: Blob,
  format: string,
  metadata: BookMetadata,
): Promise<Blob | null> {
  if (format === "txt") {
    const text = await file.text();
    const paras = text
      .split(/\r?\n\s*\r?\n+/)
      .map((p) => p.trim())
      .filter(Boolean);
    const headingRe = /^(?:chapter|part|глава|часть)\s+(?:\d+|[IVXLCDM]+)\b/i;
    const chapters: Array<{ title: string; html: string }> = [];
    let currentTitle = metadata.title;
    let buf: string[] = [];
    for (const p of paras) {
      if (p.length <= 120 && headingRe.test(p) && buf.length > 0) {
        chapters.push({ title: currentTitle, html: buf.join("\n") });
        currentTitle = p.split(/\r?\n/)[0].trim();
        buf = [`<h2>${escapeXml(currentTitle)}</h2>`];
      } else if (p.length <= 120 && headingRe.test(p) && buf.length === 0) {
        currentTitle = p.split(/\r?\n/)[0].trim();
        buf.push(`<h2>${escapeXml(currentTitle)}</h2>`);
      } else {
        buf.push(`<p>${escapeXml(p).replaceAll("\n", "<br/>")}</p>`);
      }
    }
    if (buf.length > 0 || chapters.length === 0) {
      chapters.push({ title: currentTitle, html: buf.join("\n") || "<p></p>" });
    }
    return buildEpubBlob({
      title: metadata.title,
      author: metadata.author,
      chapters,
    });
  }

  if (format === "fb2") {
    const raw = await file.text();
    const xml = new DOMParser().parseFromString(raw, "application/xml");
    const sections = [...xml.querySelectorAll("body:not([name]) > section")];
    const chapters = (sections.length ? sections : [...xml.querySelectorAll("body")]).map((sec, idx) => {
      const heading = sec.querySelector(":scope > title")?.textContent?.trim() || `Раздел ${idx + 1}`;
      const ps = [...sec.querySelectorAll("p, v, subtitle")];
      const body = ps.map((p) => `<p>${escapeXml(p.textContent?.trim() || "")}</p>`).join("\n");
      return { title: heading, html: `<h2>${escapeXml(heading)}</h2>\n${body || "<p></p>"}` };
    });
    return buildEpubBlob({ title: metadata.title, author: metadata.author, chapters });
  }

  if (format === "docx") {
    const JSZip = await getJSZip();
    const zip = await JSZip.loadAsync(file);
    const docXml = await zip.file("word/document.xml")?.async("string");
    if (!docXml) throw new Error("Не найден word/document.xml");
    const xml = new DOMParser().parseFromString(docXml, "application/xml");
    const paras = [...xml.getElementsByTagNameNS("*", "p")];
    const chapters: Array<{ title: string; html: string }> = [];
    let currentTitle = metadata.title;
    let buf: string[] = [];
    for (const p of paras) {
      const text = [...p.getElementsByTagNameNS("*", "t")].map((t) => t.textContent || "").join("").trim();
      if (!text) continue;
      const pStyle = p.getElementsByTagNameNS("*", "pStyle")[0];
      const styleVal = (pStyle?.getAttribute("w:val") || pStyle?.getAttribute("val") || "").toLowerCase();
      const m = /(?:heading|заголовок)[\s_-]*([1-6])/.exec(styleVal);
      if (m) {
        const level = Number(m[1]);
        if (level <= 2 && buf.length > 0) {
          chapters.push({ title: currentTitle, html: buf.join("\n") });
          currentTitle = text;
          buf = [];
        } else if (level <= 2 && buf.length === 0) {
          currentTitle = text;
        }
        buf.push(`<h${level}>${escapeXml(text)}</h${level}>`);
      } else {
        buf.push(`<p>${escapeXml(text)}</p>`);
      }
    }
    if (buf.length > 0 || chapters.length === 0) {
      chapters.push({ title: currentTitle, html: buf.join("\n") || "<p></p>" });
    }
    return buildEpubBlob({
      title: metadata.title,
      author: metadata.author,
      chapters,
    });
  }

  return null;
}
