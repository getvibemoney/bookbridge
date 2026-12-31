import { exportBook } from "../lib/book-export";
import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { BookRecord } from "../adapters/storage/types";
import { BOOKBRIDGE_CONFIG } from "../generated/ssot";
import { openAllAnnotationsModal } from "../lib/annotations-bridge";
import { formatReadingTime, readingTimeForBooks } from "../lib/reading-stats";
import { formatFileSize } from "../lib/format-size";
import {
  FORMAT_FILTERS,
  activeSheetSignal,
  adapterSignal,
  createShelf,
  filterChipSignal,
  formatFilterSignal,
  modeSignal,
  openBookInReader,
  openCatalogTab,
  refreshBooks,
  setSortBy,
  setViewMode,
  shelvesSignal,
  showToast,
  showTrashSignal,
  sortBySignal,
  toggleBookOnShelf,
  userSignal,
  viewModeSignal,
  type FilterChip,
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
      <BottomSheet open title="Как загружать книги" onClose={close}>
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
              <div class="font-semibold text-sm">Из файлов или браузера</div>
              <div class="text-xs mt-0.5" style={{ color: "var(--color-muted)" }}>
                Сохранение в {modeSignal.value === "cloud" ? "облако BookBridge" : "OPFS вашего устройства (офлайн)"}
              </div>
            </div>
            <span class="text-sm font-semibold" style={{ color: "var(--color-primary-text)" }}>
              Выбрать
            </span>
          </button>
          <button
            type="button"
            class="bb-sheet-row-btn"
            onClick={() => {
              close();
              openCatalogTab();
            }}
          >
            <div>
              <div class="font-semibold text-sm">Открытый каталог и OPDS</div>
              <div class="text-xs mt-0.5" style={{ color: "var(--color-muted)" }}>
                Project Gutenberg, Standard Ebooks, Викитека, arXiv, Internet Archive
              </div>
            </div>
            <span class="text-sm font-semibold" style={{ color: "var(--color-primary-text)" }}>
              Каталог →
            </span>
          </button>
          <a
            href="/cabinet"
            class="bb-sheet-row-btn no-underline"
          >
            <div>
              <div class="font-semibold text-sm">Из облака BookBridge</div>
              <div class="text-xs mt-0.5" style={{ color: "var(--color-muted)" }}>
                Синхронизация книг и заметок между устройствами
              </div>
            </div>
            <span class="text-sm font-semibold" style={{ color: "var(--color-primary-text)" }}>
              Кабинет →
            </span>
          </a>
        </div>
        <div class="pt-1 space-y-1">
          <div class="text-xs font-medium" style={{ color: "var(--color-muted)" }}>
            Поддерживаемые форматы:
          </div>
          <div class="text-sm font-bold tracking-wide">
            {FORMAT_FILTERS.map((f) => `.${f.id}`).join(" · ")}
          </div>
        </div>
      </BottomSheet>
    );
  }

  if (sheet.type === "menu" || sheet.type === "filters") {
    const view = viewModeSignal.value;
    const sort = sortBySignal.value;
    const trash = showTrashSignal.value;
    const sorts = BOOKBRIDGE_CONFIG.ui.library.sorts;
    const chips = BOOKBRIDGE_CONFIG.ui.library.filters;

    return (
      <BottomSheet open title="Фильтры и вид" onClose={close}>
        {!trash && (
          <>
            <div class="space-y-2">
              <div class="text-xs font-semibold px-1" style={{ color: "var(--color-muted)" }}>
                Статус чтения
              </div>
              <div class="flex flex-wrap gap-1.5" role="group" aria-label="Статус чтения">
                {chips.map((chip) => (
                  <button
                    key={chip.id}
                    type="button"
                    class="bb-chip"
                    aria-pressed={filterChipSignal.value === chip.id}
                    onClick={() => {
                      filterChipSignal.value = chip.id as FilterChip;
                    }}
                  >
                    {chip.label}
                  </button>
                ))}
              </div>
            </div>

            <div class="space-y-2">
              <div class="text-xs font-semibold px-1" style={{ color: "var(--color-muted)" }}>
                Формат книг
              </div>
              <div id="libraryFormatFilters" class="flex flex-wrap gap-1.5" role="group" aria-label="Фильтр по формату">
                <button
                  type="button"
                  class="bb-chip"
                  data-format-filter="all"
                  aria-pressed={formatFilterSignal.value === "all"}
                  onClick={() => {
                    formatFilterSignal.value = "all";
                  }}
                >
                  Все форматы
                </button>
                {FORMAT_FILTERS.map((fmt) => (
                  <button
                    key={fmt.id}
                    type="button"
                    class="bb-chip"
                    data-format-filter={fmt.id}
                    aria-pressed={formatFilterSignal.value === fmt.id}
                    onClick={() => {
                      formatFilterSignal.value = fmt.id;
                    }}
                  >
                    {fmt.label}
                  </button>
                ))}
              </div>
            </div>
          </>
        )}

        <div class="space-y-2">
          <div class="text-xs font-semibold px-1" style={{ color: "var(--color-muted)" }}>
            Вид полки
          </div>
          <div
            class="grid grid-cols-3 gap-1 p-1 rounded-[var(--radius-md)]"
            style={{ background: "color-mix(in srgb, var(--color-muted) 12%, transparent)" }}
          >
            {(["list", "tiles", "compact"] as const).map((v) => (
              <button
                key={v}
                type="button"
                class="bb-seg-btn"
                data-library-view={v}
                style={{
                  background: view === v ? "var(--color-surface)" : "transparent",
                  color: view === v ? "var(--color-ink)" : "var(--color-muted)",
                  boxShadow: view === v ? "var(--shadow-paper)" : "none",
                }}
                onClick={() => setViewMode(v)}
              >
                {v === "tiles" ? "Плитка" : v === "compact" ? "Компакт" : "Список"}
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

  return <ManageBookSheet book={sheet.book} editions={sheet.editions || [sheet.book]} onClose={close} />;
}

function ManageBookSheet({
  book,
  editions,
  onClose,
}: {
  book: BookRecord;
  editions: BookRecord[];
  onClose: () => void;
}): JSX.Element {
  const [title, setTitle] = useState(book.title || "");
  const [author, setAuthor] = useState(book.author || "");
  const [newShelfName, setNewShelfName] = useState("");
  const [busy, setBusy] = useState(false);
  const shelves = shelvesSignal.value;
  const isCloud = modeSignal.value === "cloud";
  const allEditionIds = editions.map((e) => e.id);
  const readingSeconds = readingTimeForBooks(allEditionIds, isCloud ? userSignal.value?.id : "local");

  useEffect(() => {
    setTitle(book.title || "");
    setAuthor(book.author || "");
  }, [book.id, book.title, book.author]);

  const saveMeta = async (e: Event) => {
    e.preventDefault();
    if (!title.trim()) return;
    setBusy(true);
    try {
      for (const ed of editions) {
        await adapterSignal.value.updateDetails(ed.id, title.trim(), author.trim());
      }
      await refreshBooks();
      showToast("Данные книги обновлены.");
      onClose();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  async function handleArchive(target: BookRecord, full: boolean) {
    setBusy(true);
    const adapter = adapterSignal.value;
    try {
      const blob = await exportBook(adapter, target, full);
      if (adapterSignal.value === adapter) downloadBlob(blob, target.title + (full ? "-book.zip" : "-notes.zip"));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally { setBusy(false); }
  }

  const handleDownloadEdition = async (target: BookRecord) => {
    try {
      const blob = await adapterSignal.value.getOriginalBlob(target.id);
      if (!blob) {
        showToast("Файл книги не найден.");
        return;
      }
      downloadBlob(blob, target.name || `${target.title}.${target.format}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleOpenEdition = async (target: BookRecord) => {
    onClose();
    await openBookInReader(target);
  };

  const handleAddShelf = async (e: Event) => {
    e.preventDefault();
    const name = newShelfName.trim();
    if (!name) return;
    setBusy(true);
    try {
      const created = await createShelf(name);
      if (created) {
        await toggleBookOnShelf(created.id, allEditionIds, false);
        setNewShelfName("");
        showToast(`Добавлено на полку «${created.name}»`);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleTrashToggle = async () => {
    setBusy(true);
    try {
      const nextTrashed = !book.trashed;
      await adapterSignal.value.setTrashed(book.id, nextTrashed);
      await refreshBooks();
      onClose();
      if (nextTrashed) {
        showToast("Удалена 1 книга", {
          label: "Вернуть",
          run: async () => {
            await adapterSignal.value.setTrashed(book.id, false);
            await refreshBooks();
          },
        });
      } else {
        showToast("Книга восстановлена.");
      }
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

  const sizeLabel = formatFileSize(book.sizeBytes);
  const pct = Math.round(Math.min(1, Math.max(0, book.progress || 0)) * 100);

  return (
    <BottomSheet open title="Управление книгой" onClose={onClose}>
      <div class="flex items-center justify-between gap-2">
        <span class="text-sm" style={{ color: "var(--color-muted)" }}>Время чтения на устройстве</span>
        <strong class="text-base tabular-nums">{formatReadingTime(readingSeconds)}</strong>
      </div>
      {editions.length <= 1 && (
        <div
          class="rounded-[var(--radius-lg)] border p-3 grid grid-cols-2 sm:grid-cols-4 gap-2.5"
          style={{ background: "var(--color-background)", borderColor: "var(--color-border)" }}
        >
          <div class="min-w-0">
            <div class="text-[11px]" style={{ color: "var(--color-muted)" }}>
              Формат
            </div>
            <div class="text-sm font-bold uppercase mt-0.5">{book.format}</div>
          </div>
          <div class="min-w-0">
            <div class="text-[11px]" style={{ color: "var(--color-muted)" }}>
              Размер
            </div>
            <div class="text-sm font-bold tabular-nums mt-0.5" data-book-size="">
              {sizeLabel || "—"}
            </div>
          </div>
          {book.pages ? (
            <div class="min-w-0">
              <div class="text-[11px]" style={{ color: "var(--color-muted)" }}>
                Страниц
              </div>
              <div class="text-sm font-bold tabular-nums mt-0.5">{book.pages}</div>
            </div>
          ) : null}
          <div class="min-w-0">
            <div class="text-[11px]" style={{ color: "var(--color-muted)" }}>
              Прогресс
            </div>
            <div class="text-sm font-bold tabular-nums mt-0.5">{pct}%</div>
          </div>
        </div>
      )}

      {/* Available Formats — Open or Download any format of this book */}
      <div class="space-y-2">
        <div class="text-xs font-semibold px-1" style={{ color: "var(--color-muted)" }}>
          {editions.length > 1 ? `Доступные форматы (${editions.length})` : "Действия с файлом"}
        </div>
        <div
          class="rounded-[var(--radius-lg)] border overflow-hidden divide-y"
          style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
        >
          {editions.map((ed) => {
            const edSize = formatFileSize(ed.sizeBytes);
            const edPct = Math.round(Math.min(1, Math.max(0, ed.progress || 0)) * 100);
            return (
              <div key={ed.id} class="p-3 flex flex-wrap items-center justify-between gap-2">
                <div class="min-w-0 flex-1">
                  <div class="text-sm font-bold uppercase flex items-center gap-2 flex-wrap">
                    <span>{ed.format}</span>
                    {edSize ? (
                      <span class="text-xs font-normal normal-case tabular-nums" style={{ color: "var(--color-muted)" }}>
                        {edSize}
                      </span>
                    ) : null}
                    {edPct > 0 ? (
                      <span class="text-xs font-semibold normal-case tabular-nums" style={{ color: "var(--color-primary-text)" }}>
                        {edPct}%
                      </span>
                    ) : null}
                  </div>
                  <div class="text-[11px] truncate" style={{ color: "var(--color-muted)" }}>
                    {ed.name}
                  </div>
                </div>
                <div class="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    class="bb-pill-btn bb-pill-btn-primary !px-3.5 text-xs"
                    disabled={busy}
                    onClick={() => void handleOpenEdition(ed)}
                  >
                    Открыть
                  </button>
                  <button
                    type="button"
                    class="bb-pill-btn !px-3.5 text-xs"
                    disabled={busy}
                    onClick={() => void handleDownloadEdition(ed)}
                  >
                    Оригинал
                  </button>
                </div>
                <div class="flex w-full flex-wrap gap-2">
                  <button type="button" class="bb-pill-btn text-xs" disabled={busy} onClick={() => void handleArchive(ed, false)}>Пометки ZIP</button>
                  <button type="button" class="bb-pill-btn text-xs" disabled={busy} onClick={() => void handleArchive(ed, true)}>Книга с пометками ZIP</button>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {isCloud && (
        <div class="space-y-2">
          <div class="text-xs font-semibold px-1" style={{ color: "var(--color-muted)" }}>
            Полки
          </div>
          {shelves.length > 0 && (
            <div class="flex flex-wrap gap-1.5">
              {shelves.map((sh) => {
                const onShelf = allEditionIds.some((bid) => sh.bookIds.includes(bid));
                return (
                  <button
                    key={sh.id}
                    type="button"
                    class="bb-chip"
                    aria-pressed={onShelf}
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        await toggleBookOnShelf(sh.id, allEditionIds, onShelf);
                      } catch (err) {
                        showToast(err instanceof Error ? err.message : String(err));
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    {sh.name}
                  </button>
                );
              })}
            </div>
          )}
          <form class="flex gap-1.5" onSubmit={handleAddShelf}>
            <input
              type="text"
              class="bb-field-input flex-1 !py-1.5 text-xs"
              placeholder="Новая полка…"
              value={newShelfName}
              onInput={(e) => setNewShelfName((e.target as HTMLInputElement).value)}
            />
            <button type="submit" disabled={busy || !newShelfName.trim()} class="bb-pill-btn text-xs shrink-0">
              + Создать
            </button>
          </form>
        </div>
      )}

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
        <button type="button" class="bb-sheet-row-btn" onClick={handleTrashToggle} disabled={busy}>
          <span class="text-sm font-medium">
            {book.trashed
              ? "Восстановить из корзины"
              : editions.length > 1
                ? `Убрать в корзину (${book.format.toUpperCase()})`
                : "Убрать в корзину"}
          </span>
        </button>
        <button
          type="button"
          class="bb-sheet-row-btn"
          style={{ color: "var(--color-danger)" }}
          onClick={handleDeletePerm}
          disabled={busy}
        >
          <span class="text-sm font-semibold">
            {editions.length > 1 ? `Удалить навсегда (${book.format.toUpperCase()})` : "Удалить навсегда"}
          </span>
        </button>
      </div>
    </BottomSheet>
  );
}
