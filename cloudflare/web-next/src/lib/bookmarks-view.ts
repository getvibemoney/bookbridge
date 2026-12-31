import { adapterSignal, booksSignal, openBookInReader, showToast } from "../state/store";

type Bookmark = {
  book_id: string;
  label: string;
  created: number;
  location: { type: string; value: string | number };
};

interface DialogFactory {
  dialog(options: { title: string; className: string }): { dialog: HTMLDialogElement; content: HTMLElement };
}

export async function openBookmarks() {
  const bridge = (window as unknown as { BookBridge: DialogFactory }).BookBridge;
  const { dialog, content } = bridge.dialog({ title: "Закладки", className: "reader-dialog reader-bookmarks" });
  const adapter = adapterSignal.value;
  document.body.append(dialog);
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  dialog.showModal();
  const status = document.createElement("p");
  status.role = "status";
  status.textContent = "Загружаю закладки…";
  content.append(status);
  try {
    const { marks } = await adapter.apiJson<{ marks: Bookmark[] }>("/api/reader/bookmarks");
    if (!dialog.open || adapter !== adapterSignal.value) return dialog.close();
    const books = new Map(booksSignal.value.filter(b => !b.trashed).map(b => [b.id, b]));
    const list = document.createDocumentFragment();
    for (const mark of marks.sort((a, b) => b.created - a.created)) {
      const book = books.get(mark.book_id);
      if (!book || !mark.location) continue;
      const row = document.createElement("div");
      row.className = "reader-bookmark-row";
      const jump = document.createElement("button");
      jump.type = "button";
      jump.textContent = [book.title || book.name, mark.label].filter(Boolean).join(" · ");
      jump.onclick = () => {
        dialog.close();
        if (adapter === adapterSignal.value) void openBookInReader(book, mark.location);
      };
      row.append(jump);
      list.append(row);
    }
    if (list.childElementCount) content.replaceChildren(list);
    else status.textContent = navigator.onLine ? "Пока нет закладок" : "На устройстве пока нет закладок";
  } catch (error) {
    dialog.close();
    showToast(error instanceof Error ? error.message : "Не удалось открыть закладки");
  }
}
