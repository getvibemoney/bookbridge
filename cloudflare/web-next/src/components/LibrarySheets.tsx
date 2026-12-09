import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { BookRecord } from "../adapters/storage/types";
import { BOOKBRIDGE_CONFIG } from "../generated/ssot";
import { openAllAnnotationsModal } from "../lib/annotations-bridge";
import {
  FORMAT_FILTERS,
  activeSheetSignal,
  activeTabSignal,
  adapterSignal,
  modeSignal,
  refreshBooks,
  setSortBy,
  setViewMode,
  showToast,
  showTrashSignal,
  sortBySignal,
  viewModeSignal,
  type SortBy,
} from "../state/store";
import { BottomSheet } from "./BottomSheet";
import { IconCheck } from "./Icons";

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.append(a);
  a.click();
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
    a.remove();
  }, 1500);
}

export function LibrarySheets({ onPickFile }: { onPickFile: () => void }): JSX.Element | null {
  const sheet = activeSheetSignal.value;
  const close = () => {
    activeSheetSignal.value = null;
  };

  if (!sheet) return null;

  if (sheet.type === "add") {
    return (
      <BottomSheet open title="Добавить книгу" onClose={close}>
        <div
          class="rounded-[var(--radius-lg)] border overflow-hidden divide-y"
          style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
        >
          <button
            type="button"
            class="bb-sheet-row-btn"
            onClick={() => {
              close();
              onPickFile();
            }}
          >
            <div>
              <div class="font-semibold text-sm">Выбрать файл на устройстве</div>
              <div class="text-xs mt-0.5" style={{ color: "var(--color-muted)" }}>
                {FORMAT_FILTERS.map((f) => f.label).join(", ")} — сохранение в {modeSignal.value === "cloud" ? "облако" : "OPFS браузера"}
              </div>
            </div>
            <span class="text-sm font-semibold" style={{ color: "var(--color-primary-text)" }}>
              Открыть
            </span>
          </button>
          <button
            type="button"
            class="bb-sheet-row-btn"
            onClick={() => {
              close();
              activeTabSignal.value = "catalog";
            }}
          >
            <div>
              <div class="font-semibold text-sm">Открытые библиотеки (Каталог)</div>
              <div class="text-xs mt-0.5" style={{ color: "var(--color-muted)" }}>
                Классика и OPDS-ленты в общественном достоянии
              </div>
            </div>
            <span class="text-sm font-semibold" style={{ color: "var(--color-primary-text)" }}>
              Каталог →
            </span>
          </button>
        </div>
      </BottomSheet>
    );
  }

  if (sheet.type === "menu") {
    const view = viewModeSignal.value;
    const sort = sortBySignal.value;
    const trash = showTrashSignal.value;
    const sorts = BOOKBRIDGE_CONFIG.ui.library.sorts;

    return (
      <BottomSheet open title="Вид и сортировка" onClose={close}>
        <div class="space-y-2">
          <div class="text-xs font-semibold px-1" style={{ color: "var(--color-muted)" }}>
            Вид полки
          </div>
          <div
            class="grid grid-cols-2 gap-1 p-1 rounded-[var(--radius-md)]"
            style={{ background: "color-mix(in srgb, var(--color-muted) 12%, transparent)" }}
          >
            {(["tiles", "list"] as const).map((v) => (
              <button
                key={v}
                type="button"
                class="bb-seg-btn"
                style={{
                  background: view === v ? "var(--color-surface)" : "transparent",
                  color: view === v ? "var(--color-ink)" : "var(--color-muted)",
                  boxShadow: view === v ? "var(--shadow-paper)" : "none",
                }}
                onClick={() => setViewMode(v)}
              >
                {v === "tiles" ? "Плитка" : "Список"}
              </button>
            ))}
          </div>
        </div>

        <div class="space-y-2">
          <div class="text-xs font-semibold px-1" style={{ color: "var(--color-muted)" }}>
            Сортировка
          </div>
          <div
            class="rounded-[var(--radius-lg)] border overflow-hidden divide-y"
            style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
          >
            {sorts.map((row) => (
              <button
                key={row.id}
                type="button"
                class="bb-sheet-row-btn"
                aria-pressed={sort === row.id}
                onClick={() => {
                  setSortBy(row.id as SortBy);
                  close();
                }}
              >
                <span class="text-sm font-medium">{row.label}</span>
                {sort === row.id && (
                  <span style={{ color: "var(--color-primary-text)" }}>
                    <IconCheck />
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>

        <div
          class="rounded-[var(--radius-lg)] border overflow-hidden divide-y"
          style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
        >
          <button
            type="button"
            class="bb-sheet-row-btn"
            onClick={async () => {
              showTrashSignal.value = !trash;
              close();
              await refreshBooks();
            }}
          >
            <span class="text-sm font-medium">{trash ? "Вернуться к книгам" : "Открыть корзину"}</span>
            <span class="text-xs font-semibold" style={{ color: "var(--color-primary-text)" }}>
              {trash ? "Полка" : "Корзина"}
            </span>
          </button>
          <button
            type="button"
            class="bb-sheet-row-btn"
            onClick={() => {
              close();
              openAllAnnotationsModal().catch((e) => showToast(e instanceof Error ? e.message : String(e)));
            }}
          >
            <span class="text-sm font-medium">Все заметки и пометки</span>
            <span class="text-xs font-semibold" style={{ color: "var(--color-primary-text)" }}>
              Открыть
            </span>
          </button>
        </div>
      </BottomSheet>
    );
  }

  return <ManageBookSheet book={sheet.book} onClose={close} />;
}

function ManageBookSheet({ book, onClose }: { book: BookRecord; onClose: () => void }): JSX.Element {
  const [title, setTitle] = useState(book.title || "");
  const [author, setAuthor] = useState(book.author || "");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setTitle(book.title || "");
    setAuthor(book.author || "");
  }, [book.id, book.title, book.author]);

  const saveMeta = async (e: Event) => {
    e.preventDefault();
    if (!title.trim()) return;
    setBusy(true);
    try {
      await adapterSignal.value.updateDetails(book.id, title.trim(), author.trim());
      await refreshBooks();
      showToast("Данные книги обновлены.");
      onClose();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDownload = async () => {
    try {
      const blob = await adapterSignal.value.getOriginalBlob(book.id);
      if (!blob) {
        showToast("Файл книги не найден.");
        return;
      }
      downloadBlob(blob, book.name || `${book.title}.${book.format}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleTrashToggle = async () => {
    setBusy(true);
    try {
      await adapterSignal.value.setTrashed(book.id, !book.trashed);
      await refreshBooks();
      showToast(book.trashed ? "Книга восстановлена." : "Книга перемещена в корзину.");
      onClose();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeletePerm = async () => {
    setBusy(true);
    try {
      await adapterSignal.value.deletePermanently(book.id);
      await refreshBooks();
      showToast("Книга удалена навсегда.");
      onClose();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheet open title="Управление книгой" onClose={onClose}>
      <form class="space-y-3" onSubmit={saveMeta}>
        <label class="block space-y-1">
          <span class="text-xs font-semibold" style={{ color: "var(--color-muted)" }}>
            Название
          </span>
          <input
            type="text"
            class="bb-field-input"
            value={title}
            onInput={(e) => setTitle((e.target as HTMLInputElement).value)}
            required
          />
        </label>
        <label class="block space-y-1">
          <span class="text-xs font-semibold" style={{ color: "var(--color-muted)" }}>
            Автор
          </span>
          <input
            type="text"
            class="bb-field-input"
            value={author}
            onInput={(e) => setAuthor((e.target as HTMLInputElement).value)}
          />
        </label>
        <button type="submit" disabled={busy} class="bb-pill-btn bb-pill-btn-primary w-full">
          Сохранить
        </button>
      </form>

      <div
        class="rounded-[var(--radius-lg)] border overflow-hidden divide-y"
        style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
      >
        <button type="button" class="bb-sheet-row-btn" onClick={handleDownload} disabled={busy}>
          <span class="text-sm font-medium">Скачать оригинал ({book.format.toUpperCase()})</span>
        </button>
        <button type="button" class="bb-sheet-row-btn" onClick={handleTrashToggle} disabled={busy}>
          <span class="text-sm font-medium">{book.trashed ? "Восстановить из корзины" : "Убрать в корзину"}</span>
        </button>
        <button
          type="button"
          class="bb-sheet-row-btn"
          style={{ color: "var(--color-danger)" }}
          onClick={handleDeletePerm}
          disabled={busy}
        >
          <span class="text-sm font-semibold">Удалить навсегда</span>
        </button>
      </div>
    </BottomSheet>
  );
}
