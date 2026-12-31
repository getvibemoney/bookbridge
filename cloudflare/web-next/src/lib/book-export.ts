import { readingCopy } from "./reading-copy";
import type { BookRecord, StorageAdapter } from "../adapters/storage/types";
import { getJSZip, sha256BlobHex } from "./format-converter";

type Marks = { marks: Array<{ anchor?: { quote?: string }; note?: string; label?: string }>; book_id: string };

export async function exportBook(adapter: StorageAdapter, book: BookRecord, includeBook: boolean) {
  const read = async (kind: string) => {
    const result = await adapter.apiJson<Marks>("/api/reader/" + kind + "?id=" + encodeURIComponent(book.id));
    if (result.book_id !== book.id || !Array.isArray(result.marks)) throw Error("Не удалось проверить пометки книги");
    return result.marks;
  };
  const [annotations, bookmarks] = await Promise.all([read("annotations"), read("bookmarks")]);
  const text = [
    book.title, book.author, "Цитаты и заметки",
    ...annotations.map(m => [m.anchor?.quote, m.note].filter(Boolean).join("\n")),
    "Закладки", ...bookmarks.map(m => m.label),
  ].join("\n\n");
  const JSZip = await getJSZip();
  const zip = new JSZip();
  zip.file("notes.txt", text);
  zip.file("marks.json", JSON.stringify({ book_id: book.id, sha256: book.sha256, annotations, bookmarks }, null, 2));
  if (includeBook) {
    const blob = await adapter.getOriginalBlob(book.id);
    if (!blob || !book.sha256 || await sha256BlobHex(blob) !== book.sha256) throw Error("Не удалось проверить оригинал");
    const name = book.name.split(/[\\/]/).pop()?.replace(/[:*?"<>|]/g, "_");
    zip.file("original/" + (name && !/^\.+$/.test(name) ? name : "book"), await blob.arrayBuffer(), { compression: "STORE" });
    if (book.format && ["epub","fb2","txt"].includes(book.format)) {
      try {
        const copy = await readingCopy(blob,book);
        if (copy) zip.file(copy.name,await copy.data.arrayBuffer());
        else zip.file("reading.txt","Дополнительная вёрстка неприменима. Исходник находится в original/.");
      } catch {
        zip.file("reading.txt","Не удалось подготовить копию для чтения. Исходник сохранён в original/.");
      }
    }
  }
  return zip.generateAsync({ type: "blob", mimeType: "application/zip" });
}
