// Shared bridge to BookBridge's annotation-manager.mjs and selection-panel.mjs
// so both Local OPFS and Cloud R2 adapters work identically.

import { BOOKBRIDGE_CONFIG } from "../generated/ssot";
import {
  adapterSignal,
  aiConfigSignal,
  openBookInReader,
  readingBookSignal,
  showToast,
} from "../state/store";

interface AnnotationManager {
  open(): Promise<void>;
}

interface SelectionPanel {
  open(text: string): void;
}

let cachedMode: string | null = null;
let managerPromise: Promise<AnnotationManager> | null = null;
let panelPromise: Promise<SelectionPanel> | null = null;
let panelInstance: SelectionPanel | null = null;
let selectionSeq = 0;

function selectionAddon() {
  return BOOKBRIDGE_CONFIG.ui.reader.addons.find((a) => a.id === "selection");
}

function resetIfModeChanged() {
  const mode = adapterSignal.value.mode;
  if (cachedMode && cachedMode !== mode) {
    managerPromise = null;
    panelPromise = null;
    panelInstance = null;
  }
  cachedMode = mode;
}

export async function openAllAnnotationsModal(): Promise<void> {
  resetIfModeChanged();
  const addon = selectionAddon();
  if (!addon?.enabled || !addon.annotations?.enabled) return;

  if (!managerPromise) {
    const modPath = "/reader/annotation-manager.mjs";
    managerPromise = import(/* @vite-ignore */ modPath)
      .then((m) =>
        m.createAnnotationManager({
          document,
          request: (path: string, body?: unknown) => adapterSignal.value.apiJson(path, body),
          labels: addon.labels,
          options: addon.annotations,
          onChange: (data: { book_id?: string }) => {
            const frame = document.getElementById("readerFrame") as HTMLIFrameElement | null;
            if (readingBookSignal.value?.id === data?.book_id && frame?.contentWindow) {
              const evName = (window as unknown as { BookBridge?: { events?: { annotations?: string } } }).BookBridge
                ?.events?.annotations;
              if (evName) frame.contentWindow.dispatchEvent(new CustomEvent(evName));
            }
          },
          openBook: (b: { id: string }) => {
            void adapterSignal.value.getBook(b.id).then((book) => {
              if (book) void openBookInReader(book);
            });
          },
          getConfig: () => ({
            labels: selectionAddon()?.labels,
            options: selectionAddon()?.annotations,
          }),
        }),
      )
      .catch((err) => {
        managerPromise = null;
        throw err;
      });
  }

  const mgr = await managerPromise;
  await mgr.open();
}

export async function openSelectionPanelModal(text: string, frame: HTMLIFrameElement): Promise<void> {
  resetIfModeChanged();
  const addon = selectionAddon();
  const currentBook = readingBookSignal.value;
  if (!addon?.enabled || !currentBook) return;

  const seq = ++selectionSeq;
  try {
    if (!panelPromise) {
      const modPath = "/reader/selection-panel.mjs";
      panelPromise = import(/* @vite-ignore */ modPath)
        .then((m) => {
          panelInstance = m.createSelectionPanel({
            request: (payload: { text: string; source?: string; target?: string }) =>
              adapterSignal.value.probeTranslation(payload),
            getConfig: () => {
              const ai = aiConfigSignal.value;
              return {
                enabled: Boolean(selectionAddon()?.enabled),
                labels: selectionAddon()?.labels || {},
                limit: BOOKBRIDGE_CONFIG.ui.quick_translation.max_chars || 800,
                documentId: readingBookSignal.value?.id,
                provider: ai?.provider || "workers_ai",
                model: ai?.model || BOOKBRIDGE_CONFIG.translation.cloud.translator,
                providerLabel:
                  adapterSignal.value.mode === "local"
                    ? ai?.provider === "openai_compatible"
                      ? "BYOK OpenAI (Локально)"
                      : "Локальный режим"
                    : ai?.provider === "openai_compatible"
                      ? "BYOK OpenAI"
                      : "Workers AI",
                source: ai?.sourceLang || BOOKBRIDGE_CONFIG.translation.source || "en",
                target: ai?.targetLang || BOOKBRIDGE_CONFIG.translation.target || "ru",
              };
            },
          });
          return panelInstance!;
        })
        .catch((err) => {
          panelPromise = null;
          throw err;
        });
    }
    const panel = await panelPromise;
    if (seq !== selectionSeq || document.getElementById("readerFrame") !== frame) return;
    panel.open(text);
  } catch (err) {
    if (seq === selectionSeq) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  }
}
