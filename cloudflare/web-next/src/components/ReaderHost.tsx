import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { BookRecord } from "../adapters/storage/types";
import { BOOKBRIDGE_CONFIG } from "../generated/ssot";
import { openAllAnnotationsModal } from "../lib/annotations-bridge";
import { SelectionPopover, type SelectionPayload } from "./SelectionPopover";
import {
  activeTabSignal,
  adapterSignal,
  readingBookSignal,
  recordLocalReadingWrite,
  refreshBooks,
  showToast,
} from "../state/store";

const FALLBACK_EVENTS: Record<string, string> = {
  position: "bookbridge:position",
  host: "bookbridge:host",
  progress: "bookbridge:progress",
  selection: "bookbridge:selection",
  navigate: "bookbridge:navigate",
  annotations: "bookbridge:annotations-changed",
  appearance: "bookbridge:appearance",
};

declare global {
  interface Window {
    __BOOKBRIDGE_LOCAL_FETCH__?: ((url: string, init?: RequestInit) => Promise<Response>) | null;
  }
}

function selectEngineId(format: string): string | null {
  const fmt = format.toLowerCase();
  const normFmt = fmt === "djv" ? "djvu" : fmt === "htm" ? "html" : fmt;
  const engines = BOOKBRIDGE_CONFIG.ui.reader.engines;
  const direct = engines.find((e) => e.enabled && (e.formats as readonly string[]).includes(normFmt));
  if (direct && !("reflowable" in direct && direct.reflowable)) return direct.id;
  const foliate = engines.find((e) => e.id === "foliate" && e.enabled);
  if (foliate) return foliate.id;
  return direct?.id || engines.find((e) => e.enabled && (e.formats as readonly string[]).includes("epub"))?.id || null;
}

export function ReaderHost({ book }: { book: BookRecord }): JSX.Element {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [selectionPayload, setSelectionPayload] = useState<SelectionPayload | null>(null);

  useEffect(() => {
    document.body.dataset.view = "read";
    document.body.dataset.readerFrame = "true";
    let pushed = false;
    try {
      if (!window.history.state?.bbReader) {
        window.history.pushState({ bbReader: book.id }, "");
        pushed = true;
      }
    } catch {
      // Ignore restricted history state.
    }
    const onPopState = () => {
      if (readingBookSignal.value) {
        readingBookSignal.value = null;
        void refreshBooks({ silent: true });
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("popstate", onPopState);
      if (pushed && window.history.state?.bbReader === book.id) {
        try {
          window.history.replaceState(null, "");
        } catch {
          // Ignore.
        }
      }
      document.body.dataset.view = "documents";
      delete document.body.dataset.readerFrame;
    };
  }, [book.id]);

  useEffect(() => {
    setSelectionPayload(null);
    const adapter = adapterSignal.value;
    window.__BOOKBRIDGE_LOCAL_FETCH__ = adapter.handleApiRequest
      ? (url, init) => adapter.handleApiRequest!(url, init)
      : null;

    const frame = frameRef.current;
    if (!frame) return;

    const engineId = selectEngineId(book.format);
    if (!engineId) return;

    frame.dataset.readerConfig = JSON.stringify(BOOKBRIDGE_CONFIG.ui.reader);
    frame.dataset.readerHost = "true";
    frame.dataset.readerTitle = book.title || book.name;
    frame.dataset.readerMeta = [book.author, book.format.toUpperCase()].filter(Boolean).join(" · ");

    const page = (book.position || 0) + 1;
    frame.src = `/reader/index.html?kind=source&id=${encodeURIComponent(book.id)}&page=${page}&engine=${encodeURIComponent(engineId)}&book=${encodeURIComponent(book.id)}&format=${encodeURIComponent(book.format)}`;

    let posTimer = 0;
    let progTimer = 0;
    const delay = BOOKBRIDGE_CONFIG.ui.library.position_delay_ms ?? 350;

    const onMessage = (event: MessageEvent) => {
      if (event.origin !== location.origin) return;
      // On WebKit / iOS Safari, postMessage from a same-origin iframe can arrive with event.source === window.
      const validSource = (frame.contentWindow && event.source === frame.contentWindow) || event.source === window;
      if (!validSource) return;
      const d = event.data as {
        type?: string;
        id?: string;
        page?: number;
        value?: number;
        action?: string;
        text?: string;
        context?: string;
        anchor?: SelectionPayload["anchor"];
        position?: SelectionPayload["position"];
        lang?: string;
        mode?: "tap" | "select";
      };
      const ev = (window as unknown as { BookBridge?: { events?: Record<string, string> } }).BookBridge?.events ?? FALLBACK_EVENTS;
      if (!d) return;

      if (d.type === ev.position) {
        if (d.id !== book.id || !Number.isInteger(d.page) || (d.page ?? -1) < 0) return;
        setSelectionPayload(null);
        recordLocalReadingWrite(book.id);
        const nextPage = d.page!;
        window.clearTimeout(posTimer);
        posTimer = window.setTimeout(() => {
          recordLocalReadingWrite(book.id);
          adapter.savePosition(book.id, nextPage).catch((err) => console.warn(err));
        }, delay);
        return;
      }

      if (d.type === ev.progress) {
        if (!Number.isFinite(d.value)) return;
        recordLocalReadingWrite(book.id);
        const val = d.value!;
        window.clearTimeout(progTimer);
        progTimer = window.setTimeout(() => {
          recordLocalReadingWrite(book.id);
          adapter.saveProgress(book.id, val).catch((err) => console.warn(err));
        }, delay);
        return;
      }

      if (d.type === ev.host) {
        if (d.action === "back" || d.action === "library") {
          readingBookSignal.value = null;
          void refreshBooks({ silent: true });
        } else if (d.action === "notes") {
          openAllAnnotationsModal().catch((e) => showToast(e instanceof Error ? e.message : String(e)));
        } else if (d.action === "settings") {
          readingBookSignal.value = null;
          activeTabSignal.value = "settings";
          void refreshBooks({ silent: true });
        }
        return;
      }

      if (d.type === ev.selection && typeof d.text === "string" && d.text.trim()) {
        setSelectionPayload({
          text: d.text.trim(),
          context: d.context,
          anchor: d.anchor ?? null,
          position: d.position ?? null,
          lang: d.lang,
          mode: d.mode,
        });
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
      {selectionPayload && (
        <SelectionPopover
          bookId={book.id}
          payload={selectionPayload}
          readerFrame={frameRef.current}
          onClose={() => setSelectionPayload(null)}
        />
      )}
    </section>
  );
}
