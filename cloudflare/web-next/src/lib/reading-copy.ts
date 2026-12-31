import { BOOKBRIDGE_CONFIG } from "../generated/ssot";
import type { BookRecord } from "../adapters/storage/types";
import { convertToPreparedEpub, openEpubPackage, packageEpub, proseCss, setEpubType } from "./format-converter";

const limit = BOOKBRIDGE_CONFIG.ui.reader.cache.max_book_bytes;
const css = [
  proseCss,
  "p { line-height:inherit; }",
  `body > p + p:not([class],[align],[style]) { text-indent:${BOOKBRIDGE_CONFIG.ui.reader.prose.indent_em}em; }`,
].join("\n");

function xml(text: string) {
  if (/<!ENTITY|<\?xml[^>]+encoding\s*=\s*["'](?!utf-8["'])/i.test(text)) throw Error("Кодировка или структура XML не поддерживается");
  const doc = new DOMParser().parseFromString(text,"application/xml");
  if (doc.querySelector("parsererror")) throw Error("Повреждён XML книги");
  return doc;
}

// Export is additive. Never replace the source, the prepared cache or the user's annotation coordinates.
export async function readingCopy(blob: Blob, book: BookRecord) {
  if (blob.size > limit) return;
  if (book.format === "txt") {
    const data = await convertToPreparedEpub(blob,"txt",book);
    if (data) return {name:"reading.epub",data};
  }
  if (book.format === "fb2") {
    const source = new TextDecoder("utf-8",{fatal:true}).decode(await blob.arrayBuffer());
    const doc = xml(source);
    const root = doc.documentElement;
    if (root.localName !== "FictionBook" || root.getElementsByTagNameNS("*","stylesheet").length) return;
    const style = doc.createElementNS(root.namespaceURI,"stylesheet");
    style.setAttribute("type","text/css");
    style.textContent = css;
    root.insertBefore(style,root.firstChild);
    return {name:"reading.fb2",data:new Blob([new XMLSerializer().serializeToString(doc)])};
  }
  if (book.format !== "epub") return;
  const pkg = await openEpubPackage(blob);
  if (!pkg) return;
  const {zip,opfDoc} = pkg;
  if (zip.file("META-INF/encryption.xml") || zip.file("META-INF/signatures.xml")
    || /pre-paginated/.test(new XMLSerializer().serializeToString(opfDoc))) return;
  let changed = false, budget = limit;
  for (const [name,entry] of Object.entries(zip.files || {})) {
    if (entry.dir || !/\.x?html$/i.test(name)) continue;
    const bytes = await entry.async("uint8array");
    budget -= bytes.length;
    if (budget < 0) return;
    const source = new TextDecoder("utf-8",{fatal:true}).decode(bytes);
    const doc = xml(source);
    if (!doc.querySelector("body p") || doc.querySelector("nav,style#bookbridge-prose")) continue;
    const head = doc.querySelector("head");
    if (!head) return;
    const style = doc.createElementNS(head.namespaceURI,"style");
    style.id = "bookbridge-prose";
    style.setAttribute("type","text/css");
    style.textContent = css;
    head.append(style);
    zip.file(name,new XMLSerializer().serializeToString(doc));
    changed = true;
  }
  if (!changed || Object.keys(zip.files || {})[0] !== "mimetype") return;
  setEpubType(zip);
  return {name:"reading.epub",data:await packageEpub(zip)};
}
