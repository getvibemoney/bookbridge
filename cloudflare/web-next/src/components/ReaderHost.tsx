import type { JSX } from "preact";
import { useEffect, useRef } from "preact/hooks";
import type { BookRecord } from "../adapters/storage/types";
import { BOOKBRIDGE_CONFIG } from "../generated/ssot";
import { openAllAnnotationsModal, openSelectionPanelModal } from "../lib/annotations-bridge";
import {
  activeTabSignal,
  adapterSignal,
  readingBookSignal,
  refreshBooks,
  showToast,
} from "../state/store";

declare global {
  interface Window {
    __BOOKBRIDGE_LOCAL_FETCH__?: ((url: string, init?: RequestInit) => Promise<Response>) | null;
  }
}

export function ReaderHost({ book }: { book: BookRecord }): JSX.Element {
  const frameRef = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    document.body.dataset.view = "read";
    document.body.dataset.readerFrame = "true";
    return () => {
      document.body.dataset.view = "documents";
      delete document.body.dataset.readerFrame;
    };
  }, []);

  useEffect(() => {
    const adapter = adapterSignal.value;
    window.__BOOKBRIDGE_LOCAL_FETCH__ = adapter.handleApiRequest
      ? (url, init) => adapter.handleApiRequest!(url, init)
      : null;

    const frame = frameRef.current;
    if (!frame) return;

    const targetFmt = book.format === "pdf" ? "pdf" : "epub";
    const engine = BOOKBRIDGE_CONFIG.ui.reader.engines.find(
      (e) => e.enabled && (e.formats as readonly string[]).includes(targetFmt),
    );
    if (!engine) return;

    frame.dataset.readerConfig = JSON.stringify(BOOKBRIDGE_CONFIG.ui.reader);
    frame.dataset.readerHost = "true";
    frame.dataset.readerTitle = book.title || book.name;
    frame.dataset.readerMeta = [book.author, book.format.toUpperCase()].filter(Boolean).join(" · ");

    const page = (book.position || 0) + 1;
    frame.src = `/reader/index.html?kind=source&id=${encodeURIComponent(book.id)}&page=${page}&engine=${encodeURIComponent(engine.id)}&book=${encodeURIComponent(book.id)}`;

    let posTimer = 0;
    let progTimer = 0;
    const delay = BOOKBRIDGE_CONFIG.ui.library.position_delay_ms ?? 350;

    const onMessage = (event: MessageEvent) => {
      if (event.origin !== location.origin) return;
      if (!frame.contentWindow || event.source !== frame.contentWindow) return;
      const d = event.data as { type?: string; id?: string; page?: number; value?: number; action?: string; text?: string };
      const ev = (window as unknown as { BookBridge?: { events?: Record<string, string> } }).BookBridge?.events;
      if (!d || !ev) return;

      if (d.type === ev.position) {
        if (d.id !== book.id || !Number.isInteger(d.page) || (d.page ?? -1) < 0) return;
        const nextPage = d.page!;
        window.clearTimeout(posTimer);
        posTimer = window.setTimeout(() => {
          adapter.savePosition(book.id, nextPage).catch((err) => console.warn(err));
        }, delay);
        return;
      }

      if (d.type === ev.progress) {
        if (!Number.isFinite(d.value)) return;
        const val = d.value!;
        window.clearTimeout(progTimer);
        progTimer = window.setTimeout(() => {
          adapter.saveProgress(book.id, val).catch((err) => console.warn(err));
        }, delay);
        return;
      }

      if (d.type === ev.host) {
        if (d.action === "back" || d.action === "library") {
          readingBookSignal.value = null;
          void refreshBooks();
        } else if (d.action === "notes") {
          openAllAnnotationsModal().catch((e) => showToast(e instanceof Error ? e.message : String(e)));
        } else if (d.action === "settings") {
          readingBookSignal.value = null;
          activeTabSignal.value = "settings";
          void refreshBooks();
        }
        return;
      }

      if (d.type === ev.selection && typeof d.text === "string" && d.text.trim()) {
        void openSelectionPanelModal(d.text.trim(), frame);
      }
    };

    window.addEventListener("message", onMessage);
    return () => {
      window.clearTimeout(posTimer);
      window.clearTimeout(progTimer);
      window.removeEventListener("message", onMessage);
      window.__BOOKBRIDGE_LOCAL_FETCH__ = null;
    };
  }, [book.id, book.format, adapterSignal.value.mode]);

  return (
    <section
      id="readView"
      data-cloud-panel="read"
      class="fixed inset-0 z-40 h-[100dvh] w-full overflow-hidden"
      style={{ background: "var(--color-surface)" }}
      aria-label={book.title || book.name}
    >
      <iframe
        ref={frameRef}
        id="readerFrame"
        class="block h-full w-full border-0"
        title={book.title || book.name}
        allowFullScreen
        onLoad={() => {
          frameRef.current?.focus();
        }}
      />
    </section>
  );
}
