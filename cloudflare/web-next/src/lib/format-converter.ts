import { BOOKBRIDGE_CONFIG } from "../generated/ssot";

// Client-side format metadata & FB2/TXT/DOCX/HTML/Markdown -> EPUB assembly (using bundled JSZip).
// Originals remain untouched; prepared EPUB is cached separately for reader engines.

export const CLOUD_FORMATS = new Set<string>(BOOKBRIDGE_CONFIG.formats.input);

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

export interface JSZipEntry {
  dir?: boolean;
  async(type: "string"): Promise<string>;
  async(type: "uint8array"): Promise<Uint8Array>;
}

export interface JSZipInstance {
  file(name: string): JSZipEntry | null;
  file(name: string, data: string | ArrayBuffer, opts?: { compression?: string }): void;
  files?: Record<string, JSZipEntry>;
  generateAsync(opts: { type: "blob"; mimeType: string; compression?: string }): Promise<Blob>;
}

export function safeDecodeUri(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function dirOf(path: string): string {
  const norm = path.replaceAll("\\", "/");
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(0, idx) : "";
}

export function findZipEntry(zip: JSZipInstance, rawPath: string): { path: string; entry: JSZipEntry } | null {
  const cleaned = rawPath.replaceAll("\\", "/").replace(/^(?:\.\/|\/)+/, "");
  if (!cleaned) return null;
  for (const candidate of [cleaned, `./${cleaned}`, safeDecodeUri(cleaned)]) {
    const found = zip.file(candidate);
    if (found && !found.dir) return { path: candidate.replace(/^\.\//, ""), entry: found };
  }
  const targetLower = safeDecodeUri(cleaned).toLowerCase();
  for (const [name, entry] of Object.entries(zip.files || {})) {
    if (!entry || entry.dir || name.endsWith("/")) continue;
    const norm = safeDecodeUri(name.replaceAll("\\", "/").replace(/^(?:\.\/|\/)+/, "")).toLowerCase();
    if (norm === targetLower) return { path: name, entry };
  }
  return null;
}

export async function openEpubPackage(
  file: Blob,
): Promise<{ zip: JSZipInstance; opfPath: string; opfDir: string; opfDoc: Document } | null> {
  const JSZip = await getJSZip();
  const zip = await JSZip.loadAsync(file);
  let opfPath: string | null = null;
  const containerHit = findZipEntry(zip, "META-INF/container.xml");
  if (containerHit) {
    const containerXml = await containerHit.entry.async("string");
    const containerDoc = new DOMParser().parseFromString(containerXml, "application/xml");
    const rootfile =
      containerDoc.getElementsByTagNameNS("*", "rootfile")[0] || containerDoc.querySelector("rootfile");
    opfPath = rootfile?.getAttribute("full-path")?.trim() || null;
  }
  if (!opfPath) {
    opfPath = Object.keys(zip.files || {}).find((n) => n.toLowerCase().endsWith(".opf")) || null;
  }
  if (!opfPath) return null;
  const opfHit = findZipEntry(zip, opfPath);
  if (!opfHit) return null;
  const opfXml = await opfHit.entry.async("string");
  const opfDoc = new DOMParser().parseFromString(opfXml, "application/xml");
  return { zip, opfPath: opfHit.path, opfDir: dirOf(opfHit.path), opfDoc };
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

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function createIncrementalSha256() {
  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const tail = new Uint8Array(64);
  let tailLen = 0;
  let totalBytes = 0;

  const compress = (block: Uint8Array, offset: number) => {
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] = ((block[j] << 24) | (block[j + 1] << 16) | (block[j + 2] << 8) | block[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  };

  return {
    update(chunk: Uint8Array) {
      totalBytes += chunk.byteLength;
      let pos = 0;
      if (tailLen > 0) {
        const take = Math.min(64 - tailLen, chunk.byteLength);
        tail.set(chunk.subarray(0, take), tailLen);
        tailLen += take;
        pos += take;
        if (tailLen === 64) {
          compress(tail, 0);
          tailLen = 0;
        }
      }
      while (pos + 64 <= chunk.byteLength) {
        compress(chunk, pos);
        pos += 64;
      }
      if (pos < chunk.byteLength) {
        tail.set(chunk.subarray(pos), 0);
        tailLen = chunk.byteLength - pos;
      }
    },
    hex(): string {
      const bitHi = Math.floor((totalBytes * 8) / 0x100000000) >>> 0;
      const bitLo = (totalBytes * 8) >>> 0;
      tail[tailLen++] = 0x80;
      if (tailLen > 56) {
        tail.fill(0, tailLen, 64);
        compress(tail, 0);
        tailLen = 0;
      }
      tail.fill(0, tailLen, 56);
      const dv = new DataView(tail.buffer);
      dv.setUint32(56, bitHi, false);
      dv.setUint32(60, bitLo, false);
      compress(tail, 0);
      return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
    },
  };
}

// Streams SHA-256 in configured slices for large files so >100 MB PDFs/DjVus never OOM mobile browsers.
export async function sha256BlobHex(blob: Blob): Promise<string> {
  const uploadCfg = BOOKBRIDGE_CONFIG.ui.library.upload;
  if (blob.size <= uploadCfg.hash_stream_threshold_bytes) {
    return sha256Hex(await blob.arrayBuffer());
  }
  const hasher = createIncrementalSha256();
  const chunkSize = uploadCfg.hash_chunk_bytes;
  for (let offset = 0; offset < blob.size; offset += chunkSize) {
    const slice = await blob.slice(offset, Math.min(blob.size, offset + chunkSize)).arrayBuffer();
    hasher.update(new Uint8Array(slice));
  }
  return hasher.hex();
}

export async function decodeXmlBlob(blob: Blob): Promise<string> {
  const headBuf = await blob.slice(0, Math.min(blob.size, 512)).arrayBuffer();
  const headBytes = new Uint8Array(headBuf);
  let encoding = "utf-8";
  if (headBytes.length >= 2 && headBytes[0] === 0xff && headBytes[1] === 0xfe) {
    encoding = "utf-16le";
  } else if (headBytes.length >= 2 && headBytes[0] === 0xfe && headBytes[1] === 0xff) {
    encoding = "utf-16be";
  } else {
    const ascii = new TextDecoder("latin1").decode(headBytes);
    const encMatch = /<\?xml[^>]*encoding=["']([^"']+)["']/i.exec(ascii);
    if (encMatch?.[1]) {
      encoding = encMatch[1].trim().toLowerCase();
    }
  }
  const fullBuf = await blob.arrayBuffer();
  try {
    return new TextDecoder(encoding).decode(fullBuf);
  } catch {
    return new TextDecoder("utf-8").decode(fullBuf);
  }
}

export function randomHex32(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function extractMetadata(file: File | Blob & { name?: string }, format: string): Promise<BookMetadata> {
  const fileName = "name" in file && typeof file.name === "string" ? file.name : "book";
  const fallbackTitle = stripExtension(fileName);

  if (format === "epub") {
    try {
      const pkg = await openEpubPackage(file);
      if (pkg) {
        const title = pkg.opfDoc.getElementsByTagNameNS("*", "title")[0]?.textContent?.trim();
        const author = pkg.opfDoc.getElementsByTagNameNS("*", "creator")[0]?.textContent?.trim();
        return { title: title || fallbackTitle, author: author || "" };
      }
    } catch {
      // Fallback to filename.
    }
  }

  if (format === "fb2") {
    try {
      const text = await decodeXmlBlob(file);
      const xml = new DOMParser().parseFromString(text, "application/xml");
      const title = xml.getElementsByTagNameNS("*", "book-title")[0]?.textContent?.trim();
      const titleInfo = xml.getElementsByTagNameNS("*", "title-info")[0];
      const authorEl = titleInfo?.getElementsByTagNameNS("*", "author")[0];
      const first = authorEl?.getElementsByTagNameNS("*", "first-name")[0]?.textContent?.trim() || "";
      const last = authorEl?.getElementsByTagNameNS("*", "last-name")[0]?.textContent?.trim() || "";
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

  if (format === "html" || format === "htm") {
    try {
      const raw = await file.text();
      const doc = new DOMParser().parseFromString(raw, "text/html");
      const title =
        doc.querySelector("title")?.textContent?.trim() ||
        doc.querySelector("h1")?.textContent?.trim();
      const author = doc.querySelector('meta[name="author" i]')?.getAttribute("content")?.trim() || "";
      return { title: title || fallbackTitle, author, characters: raw.length };
    } catch {
      return { title: fallbackTitle, author: "" };
    }
  }

  if (format === "md") {
    try {
      const raw = await file.text();
      const heading = /^#\s+(.+)$/m.exec(raw)?.[1]?.trim();
      return { title: heading || fallbackTitle, author: "", characters: raw.length };
    } catch {
      return { title: fallbackTitle, author: "" };
    }
  }

  if (format === "djvu" || format === "djv") {
    return { title: fallbackTitle, author: "" };
  }

  return { title: fallbackTitle, author: "" };
}

function detectSampleLang(sample: string, explicit?: string | null): string {
  const clean = (explicit || "").trim().toLowerCase().split(/[-_]/)[0];
  if (/^[a-z]{2,3}$/.test(clean)) return clean;
  const text = String(sample || "").slice(0, 4000);
  const cyr = (text.match(/[\u0400-\u04FF]/g) || []).length;
  const lat = (text.match(/[A-Za-z]/g) || []).length;
  const cjk = (text.match(/[\u4E00-\u9FFF\u3040-\u30FF]/g) || []).length;
  if (cjk > cyr && cjk > lat && cjk >= 10) return "zh";
  if (lat > cyr * 1.4 && lat >= 12) return "en";
  if (cyr >= 6) return "ru";
  return lat > 0 ? "en" : "ru";
}

// Only join repeated, similarly sized hard wraps followed by a lowercase word.
// Leave lists, indents, short lines, ambiguous hyphens and verse alone.
function formatLines(lines: string[]) {
  const { min_columns, tolerance, min_wraps } = BOOKBRIDGE_CONFIG.ui.reader.prose;
  const widths = lines.slice(0, -1).map(line => line.trimEnd().length).sort((a,b) => a-b);
  const median = widths[Math.floor(widths.length / 2)];
  const continuation = lines.map((line,i) => {
    const prev = lines[i-1]?.trimEnd();
    return prev && prev.length >= min_columns && Math.abs(prev.length - median) <= tolerance
      && /^\p{Ll}/u.test(line) && !/^[\s\d*•—–-]|[.!?…:\-]$/u.test(prev);
  });
  const flow = continuation.filter(Boolean).length >= min_wraps;
  return lines.map((line,i) => (i ? (flow && continuation[i] ? " " : "<br/>") : "") + escapeXml(line)).join("");
}

const appearance = BOOKBRIDGE_CONFIG.ui.reader.addons.find(a => a.id === "appearance")!;
const spacing = appearance.spacings.find(s => s.id === appearance.defaults.spacing)!;
export function setEpubType(zip: JSZipInstance) {
  // The first entry must stay uncompressed for EPUB readers.
  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
}

export function packageEpub(zip: JSZipInstance) {
  return zip.generateAsync({ type: "blob", mimeType: "application/epub+zip", compression: "DEFLATE" });
}

export const proseCss = [
  "body { line-height: " + spacing.line_height + "; margin: 0; }",
  "p { hyphens:auto; -webkit-hyphens:auto; overflow-wrap:break-word; text-wrap:pretty; }",
].join("\n");

const PREPARED_EPUB_CSS = [
  "html { orphans: 2; widows: 2; }",
  proseCss,
  "p { margin: 0 0 0.8em; }",
  "h1, h2, h3, h4, h5, h6 { line-height: 1.25; break-after: avoid; page-break-after: avoid; margin: 1.3em 0 0.55em; }",
  "img, svg { max-width: 100%; max-height: 94vh; height: auto; display: block; margin: 0.75em auto; break-inside: avoid; page-break-inside: avoid; }",
  "figure, blockquote, pre { break-inside: avoid; page-break-inside: avoid; }",
  "blockquote { margin: 1em 1.5em; font-style: italic; }",
  "hr { border: 0; height: 1px; background: currentColor; opacity: 0.22; width: 35%; margin: 1.5em auto; }",
  "pre { padding: 0.7em 0.9em; border-radius: 6px; overflow-wrap: anywhere; white-space: pre-wrap; }",
].join("\n");

export async function buildEpubBlob({
  title,
  author,
  chapters,
  lang,
}: {
  title: string;
  author: string;
  chapters: Array<{ title: string; html: string }>;
  lang?: string;
}): Promise<Blob> {
  const JSZip = await getJSZip();
  const zip = new JSZip();
  setEpubType(zip);
  zip.file(
    "META-INF/container.xml",
    `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
  );

  const safeChapters = chapters.length ? chapters : [{ title, html: "<p></p>" }];
  const sampleText = safeChapters
    .slice(0, 2)
    .map((c) => c.html.replace(/<[^>]+>/g, " "))
    .join(" ");
  const resolvedLang = detectSampleLang(sampleText, lang);
  const manifestItems = safeChapters
    .map((_, i) => `<item id="c${i}" href="chapter${i}.xhtml" media-type="application/xhtml+xml"/>`)
    .join("");
  const spineItems = safeChapters.map((_, i) => `<itemref idref="c${i}"/>`).join("");
  const uid = `urn:uuid:${crypto.randomUUID()}`;
  const modified = new Date().toISOString().replace(/\.\d+Z$/, "Z");

  zip.file("OEBPS/style.css", PREPARED_EPUB_CSS);
  zip.file(
    "OEBPS/content.opf",
    `<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">${uid}</dc:identifier><dc:title>${escapeXml(title)}</dc:title>${author ? `<dc:creator>${escapeXml(author)}</dc:creator>` : ""}<dc:language>${escapeXml(resolvedLang)}</dc:language><meta property="dcterms:modified">${modified}</meta></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="css" href="style.css" media-type="text/css"/>${manifestItems}</manifest><spine>${spineItems}</spine></package>`,
  );

  const navLinks = safeChapters
    .map((ch, i) => `<li><a href="chapter${i}.xhtml">${escapeXml(ch.title || `Глава ${i + 1}`)}</a></li>`)
    .join("");
  zip.file(
    "OEBPS/nav.xhtml",
    `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/ops" xml:lang="${escapeXml(resolvedLang)}" lang="${escapeXml(resolvedLang)}"><head><title>${escapeXml(title)}</title></head><body><nav epub:type="toc"><ol>${navLinks}</ol></nav></body></html>`,
  );

  for (const [i, ch] of safeChapters.entries()) {
    zip.file(
      `OEBPS/chapter${i}.xhtml`,
      `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${escapeXml(resolvedLang)}" lang="${escapeXml(resolvedLang)}"><head><title>${escapeXml(ch.title || title)}</title><link rel="stylesheet" type="text/css" href="style.css"/></head><body>${ch.html}</body></html>`,
    );
  }

  return packageEpub(zip);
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
      const lines = p.split(/\r?\n/);
      const first = lines[0].trim();
      if (first.length <= 120 && headingRe.test(first)) {
        if (buf.length) chapters.push({ title: currentTitle, html: buf.join("\n") });
        currentTitle = first;
        buf = ["<h2>" + escapeXml(first) + "</h2>"];
        lines.shift();
      }
      if (lines.length) buf.push("<p>" + formatLines(lines) + "</p>");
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
    const raw = await decodeXmlBlob(file);
    const xml = new DOMParser().parseFromString(raw, "application/xml");
    const fb2Lang = xml.querySelector("title-info > lang")?.textContent?.trim();
    const sections = [...xml.querySelectorAll("body:not([name]) > section")];
    const chapters = (sections.length ? sections : [...xml.querySelectorAll("body")]).map((sec, idx) => {
      const heading = sec.querySelector(":scope > title")?.textContent?.trim() || `Раздел ${idx + 1}`;
      const ps = [...sec.querySelectorAll("p, v, subtitle")];
      const body = ps.map((p) => `<p>${escapeXml(p.textContent?.trim() || "")}</p>`).join("\n");
      return { title: heading, html: `<h2>${escapeXml(heading)}</h2>\n${body || "<p></p>"}` };
    });
    return buildEpubBlob({ title: metadata.title, author: metadata.author, chapters, lang: fb2Lang });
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
    const renderRunHtml = (r: Element): string => {
      const txt = [...r.getElementsByTagNameNS("*", "t")].map((t) => t.textContent || "").join("");
      if (!txt) return "";
      const rPr = r.getElementsByTagNameNS("*", "rPr")[0];
      const isFlagOn = (name: string) => {
        const el = rPr?.getElementsByTagNameNS("*", name)[0];
        if (!el) return false;
        const val = (el.getAttribute("w:val") || el.getAttribute("val") || "").toLowerCase();
        return val !== "0" && val !== "false";
      };
      let out = escapeXml(txt);
      if (isFlagOn("i")) out = `<em>${out}</em>`;
      if (isFlagOn("b")) out = `<strong>${out}</strong>`;
      return out;
    };
    for (const p of paras) {
      const runs = [...p.getElementsByTagNameNS("*", "r")];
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
        const rich = runs.map(renderRunHtml).join("").trim();
        buf.push(`<p>${rich || escapeXml(text)}</p>`);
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

  if (format === "html" || format === "htm") {
    const raw = await file.text();
    const doc = new DOMParser().parseFromString(raw, "text/html");
    const htmlLang = doc.documentElement?.getAttribute("lang") || doc.documentElement?.getAttribute("xml:lang");
    for (const bad of Array.from(doc.querySelectorAll("script,style,iframe,object,embed,form,base,link,meta"))) {
      bad.remove();
    }
    for (const el of Array.from(doc.querySelectorAll("*"))) {
      for (const attr of Array.from(el.attributes)) {
        if (/^on/i.test(attr.name) || attr.name === "srcdoc" || attr.name === "srcset") {
          el.removeAttribute(attr.name);
        }
      }
    }
    const serialized = new XMLSerializer().serializeToString(doc.body);
    const inner = serialized.replace(/^<body[^>]*>/i, "").replace(/<\/body>$/i, "").trim();
    return buildEpubBlob({
      title: metadata.title,
      author: metadata.author,
      chapters: [{ title: metadata.title, html: inner || "<p></p>" }],
      lang: htmlLang || undefined,
    });
  }

  if (format === "md") {
    const raw = await file.text();
    const chapters = markdownToChapters(raw, metadata.title);
    return buildEpubBlob({
      title: metadata.title,
      author: metadata.author,
      chapters,
    });
  }

  return null;
}

function inlineMdToXhtml(src: string): string {
  const escaped = escapeXml(src);
  return escaped
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/__([^_]+)__/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>")
    .replace(/_([^_]+)_/g, "<em>$1</em>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>');
}

function markdownToChapters(raw: string, fallbackTitle: string): Array<{ title: string; html: string }> {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const chapters: Array<{ title: string; html: string }> = [];
  let currentTitle = fallbackTitle;
  let blocks: string[] = [];
  let para: string[] = [];
  let listItems: string[] = [];
  let inCode = false;
  let codeLines: string[] = [];

  const flushPara = () => {
    if (!para.length) return;
    blocks.push(`<p>${inlineMdToXhtml(para.join(" "))}</p>`);
    para = [];
  };
  const flushList = () => {
    if (!listItems.length) return;
    blocks.push(`<ul>${listItems.map((it) => `<li>${inlineMdToXhtml(it)}</li>`).join("")}</ul>`);
    listItems = [];
  };

  for (const line of lines) {
    if (/^```/.test(line.trim())) {
      flushPara();
      flushList();
      if (inCode) {
        blocks.push(`<pre><code>${escapeXml(codeLines.join("\n"))}</code></pre>`);
        codeLines = [];
        inCode = false;
      } else {
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) {
      flushPara();
      flushList();
      continue;
    }
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flushPara();
      flushList();
      blocks.push("<hr/>");
      continue;
    }
    const hMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (hMatch) {
      flushPara();
      flushList();
      const level = hMatch[1].length;
      const headingText = hMatch[2].replace(/\s+#*$/, "").trim();
      if (level <= 2 && blocks.length > 0) {
        chapters.push({ title: currentTitle, html: blocks.join("\n") });
        blocks = [];
      }
      if (level <= 2) currentTitle = headingText;
      blocks.push(`<h${level}>${inlineMdToXhtml(headingText)}</h${level}>`);
      continue;
    }
    const liMatch = /^(?:[-*+]|\d+\.)\s+(.+)$/.exec(trimmed);
    if (liMatch) {
      flushPara();
      listItems.push(liMatch[1]);
      continue;
    }
    if (trimmed.startsWith(">")) {
      flushPara();
      flushList();
      blocks.push(`<blockquote><p>${inlineMdToXhtml(trimmed.replace(/^>\s*/, ""))}</p></blockquote>`);
      continue;
    }
    flushList();
    para.push(trimmed);
  }
  if (inCode && codeLines.length) {
    blocks.push(`<pre><code>${escapeXml(codeLines.join("\n"))}</code></pre>`);
  }
  flushPara();
  flushList();
  if (blocks.length > 0 || chapters.length === 0) {
    chapters.push({ title: currentTitle, html: blocks.join("\n") || "<p></p>" });
  }
  return chapters;
}
