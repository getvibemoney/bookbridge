import { useEffect, useState } from "preact/hooks";
import { booksSignal, showToast, userSignal } from "../state/store";
import { cachedBookIds, evictVerifiedCopy } from "../lib/book-copies";
import type { BookRecord } from "../adapters/storage/types";

export function OfflineCopies({ owner }: { owner: string }) {
  const [ids, setIds] = useState(new Set<string>());
  const [busy, setBusy] = useState(false);
  const books = booksSignal.value.filter(b => ids.has(b.id));
  const refresh = () => cachedBookIds().then(setIds).catch(() => setIds(new Set()));
  useEffect(() => { void refresh(); }, [owner]);
  if (!books.length) return null;

  async function clear(list: BookRecord[]) {
    if (!confirm("Удалить копии с устройства? Сначала проверим оригиналы в облаке. Для этого файлы загрузятся повторно. Книги с несохранёнными изменениями останутся.")) return;
    setBusy(true);
    let skipped = 0;
    try {
      for (const book of list) {
        const active = () => userSignal.value?.id === owner;
        if (!active()) return;
        if (!await evictVerifiedCopy(owner, book, active).catch(() => false)) skipped++;
      }
      showToast(skipped ? "Не удалось подтвердить сохранение. Оставлено копий — " + skipped : "Локальные копии удалены");
    } finally { await refresh(); setBusy(false); }
  }

  return <details class="space-y-2">
    <summary class="bb-sheet-row-btn">Офлайн-копии · {books.length}</summary>
    {books.map(b => <button type="button" key={b.id} class="bb-sheet-row-btn" disabled={busy} onClick={() => void clear([b])}>
      <span class="truncate">{b.title}</span><span>Убрать</span>
    </button>)}
    <button type="button" class="bb-pill-btn w-full" disabled={busy} onClick={() => void clear(books)}>
      {busy ? "Проверяем облако…" : "Очистить кэш книг"}
    </button>
  </details>;
}
