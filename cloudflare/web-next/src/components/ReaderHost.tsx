import { markPath } from "../lib/offline-marks";
import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { BookRecord } from "../adapters/storage/types";
import { BOOKBRIDGE_CONFIG } from "../generated/ssot";
import { openAllAnnotationsModal } from "../lib/annotations-bridge";
import { selectEngineId } from "../lib/formats";
import { beginReadingSession, endReadingSession, recordReadingTick } from "../lib/reading-stats";
import { SelectionPopover, type SelectionPayload } from "./SelectionPopover";
import {
  activeTabSignal,
  adapterSignal,
  hasRecentLocalWrite,
  modeSignal,
  patchLocalBookProgress,
  readingBookSignal,
  readingTargetSignal,
  recordLocalReadingWrite,
  refreshBooks,
  showToast,
  userSignal,
} from "../state/store";

const FALLBACK_EVENTS: Record<string, string> = {
  position: "bookbridge:position",
  host: "bookbridge:host",
  progress: "bookbridge:progress",
  selection: "bookbridge:selection",
  navigate: "bookbridge:navigate",
  annotations: "bookbridge:annotations-changed",
  appearance: "bookbridge:appearance",
  theme: "bookbridge:theme",
};

declare global {
  interface Window {
    __BOOKBRIDGE_LOCAL_FETCH__?: ((url: string, init?: RequestInit) => Promise<Response>) | null;
    __BOOKBRIDGE_MARKS__?: { accepts: typeof markPath; request(path: string, body?: unknown): Promise<unknown> };
    __BOOKBRIDGE_ACTIVE_BOOK__?: BookRecord | null;
  }
}

export function ReaderHost({ book }: { book: BookRecord }): JSX.Element {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const lastProgressRef = useRef<number | null>(null);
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
    lastProgressRef.current = null;
    const statsUserId = modeSignal.value === "cloud" ? userSignal.value?.id : "local";
    beginReadingSession(book, statsUserId);
    const adapter = adapterSignal.value;
    const localFetchFn = adapter.handleApiRequest
      ? (url: string, init?: RequestInit) => adapter.handleApiRequest!(url, init)
      : null;
    window.__BOOKBRIDGE_LOCAL_FETCH__ = localFetchFn;
    const marks = {
      accepts: markPath,
      async request(path: string, body?: unknown) {
        if (adapter !== adapterSignal.value || !markPath(path)) throw new Error(BOOKBRIDGE_CONFIG.ui.reader.labels.error);
        return adapter.apiJson(path, body);
      },
    };
    if (!localFetchFn) window.__BOOKBRIDGE_MARKS__ = marks;
    window.__BOOKBRIDGE_ACTIVE_BOOK__ = hasRecentLocalWrite(book.id) ? null : book;

    const frame = frameRef.current;
    if (!frame) return;

    const engineId = selectEngineId(book.format);
    if (!engineId) return;

    // Seed reader boot theme synchronously before iframe load so even cold-open has zero light flash in dark/sepia themes.
    try {
      const rootCs = getComputedStyle(document.documentElement);
      const surf = rootCs.getPropertyValue("--color-surface").trim();
      const bg = rootCs.getPropertyValue("--color-background").trim();
      const ink = rootCs.getPropertyValue("--color-ink").trim();
      const isDark = document.documentElement.dataset.dark === "true" || rootCs.colorScheme === "dark";
      const readViewEl = document.getElementById("readView");
      if (readViewEl && surf) readViewEl.style.background = surf;
      if (surf) {
        sessionStorage.setItem(
          "bookbridge.readerBootTheme",
          JSON.stringify({ theme: isDark ? "night" : "paper", surface: surf, desk: bg || surf, ink, dark: isDark }),
        );
      }
    } catch {
      // Ignore storage errors.
    }

    frame.dataset.readerConfig = JSON.stringify(BOOKBRIDGE_CONFIG.ui.reader);
    frame.dataset.readerHost = "true";
    frame.dataset.readerTitle = book.title || book.name;
    frame.dataset.readerMeta = [book.author, book.format.toUpperCase()].filter(Boolean).join(" · ");

    const targetPos = readingTargetSignal.value;
    readingTargetSignal.value = null;
    const targetPage =
      targetPos?.type === "pdf_page" && typeof targetPos.value === "number" && targetPos.value >= 0
        ? targetPos.value + 1
        : (book.position || 0) + 1;
    const cfiParam =
      targetPos?.type === "epub_cfi" && typeof targetPos.value === "string" && /^epubcfi\(.+\)$/.test(targetPos.value)
        ? `&cfi=${encodeURIComponent(targetPos.value)}`
        : "";
    frame.src = `/reader/index.html?kind=source&id=${encodeURIComponent(book.id)}&page=${targetPage}&engine=${encodeURIComponent(engineId)}&book=${encodeURIComponent(book.id)}&format=${encodeURIComponent(book.format)}${cfiParam}`;

    let posTimer = 0;
    let progTimer = 0;
    let pendingPos: { page: number; totalPages?: number } | null = null;
    let pendingProg: number | null = null;
    const delay = BOOKBRIDGE_CONFIG.ui.library.position_delay_ms ?? 350;

    const flushPendingWrites = () => {
      if (posTimer) {
        window.clearTimeout(posTimer);
        posTimer = 0;
      }
      if (progTimer) {
        window.clearTimeout(progTimer);
        progTimer = 0;
      }
      if (pendingPos) {
        const toSend = pendingPos;
        pendingPos = null;
        recordLocalReadingWrite(book.id);
        adapter.savePosition(book.id, toSend.page, toSend.totalPages).catch((err) => console.warn(err));
      }
      if (pendingProg !== null) {
        const toSend = pendingProg;
        pendingProg = null;
        recordLocalReadingWrite(book.id);
        adapter.saveProgress(book.id, toSend).catch((err) => console.warn(err));
      }
    };

    const onMessage = (event: MessageEvent) => {
      if (event.origin !== location.origin) return;
      // On WebKit / iOS Safari, postMessage from a same-origin iframe can arrive with event.source === window.
      const validSource = (frame.contentWindow && event.source === frame.contentWindow) || event.source === window;
      if (!validSource) return;
      const d = event.data as {
        type?: string;
        id?: string;
        page?: number;
        total?: number;
        value?: number;
        action?: string;
        clear?: boolean;
        color?: string;
        text?: string;
        context?: string;
        anchor?: SelectionPayload["anchor"];
        position?: SelectionPayload["position"];
        lang?: string;
        mode?: "tap" | "select";
      };
      const ev = (window as unknown as { BookBridge?: { events?: Record<string, string> } }).BookBridge?.events ?? FALLBACK_EVENTS;
      if (!d) return;

      if (d.type === (ev.theme || "bookbridge:theme") && typeof d.color === "string" && d.color.trim()) {
        const meta = document.querySelector('meta[name="theme-color"]');
        if (meta) meta.setAttribute("content", d.color.trim());
        const readView = document.getElementById("readView");
        if (readView) readView.style.background = d.color.trim();
        return;
      }

      if (d.type === ev.position) {
        if (d.id !== book.id || !Number.isInteger(d.page) || (d.page ?? -1) < 0) return;
        setSelectionPayload(null);
        recordLocalReadingWrite(book.id);
        const nextPage = d.page!;
        const totalPages = Number.isInteger(d.total) && (d.total ?? 0) > 0 ? d.total : undefined;
        patchLocalBookProgress(book.id, { position: nextPage, ...(totalPages ? { pages: totalPages } : {}) });
        recordReadingTick(book, {
          page: nextPage,
          totalPages,
          userId: statsUserId,
          syncCloud: modeSignal.value === "cloud",
        });
        pendingPos = { page: nextPage, totalPages };
        window.clearTimeout(posTimer);
        posTimer = window.setTimeout(() => {
          posTimer = 0;
          const toSend = pendingPos;
          pendingPos = null;
          if (!toSend) return;
          recordLocalReadingWrite(book.id);
          adapter.savePosition(book.id, toSend.page, toSend.totalPages).catch((err) => console.warn(err));
        }, delay);
        return;
      }

      if (d.type === ev.progress) {
        if (!Number.isFinite(d.value)) return;
        const val = d.value!;
        if (lastProgressRef.current !== null && Math.abs(val - lastProgressRef.current) > 1e-6) {
          setSelectionPayload(null);
        }
        lastProgressRef.current = val;
        recordLocalReadingWrite(book.id);
        patchLocalBookProgress(book.id, { progress: val });
        recordReadingTick(book, {
          progress: val,
          userId: statsUserId,
          syncCloud: modeSignal.value === "cloud",
        });
        pendingProg = val;
        window.clearTimeout(progTimer);
        progTimer = window.setTimeout(() => {
          progTimer = 0;
          const toSend = pendingProg;
          pendingProg = null;
          if (toSend === null) return;
          recordLocalReadingWrite(book.id);
          adapter.saveProgress(book.id, toSend).catch((err) => console.warn(err));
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
        } else if (d.action === "auth-expired") {
          showToast("Сессия истекла — позиция сохранена на устройстве. Войдите снова для синхронизации.", {
            label: "Войти",
            run: () => location.assign("/cabinet"),
          });
        }
        return;
      }

      if (d.type === ev.selection) {
        if (d.clear || typeof d.text !== "string" || !d.text.trim()) {
          setSelectionPayload(null);
          return;
        }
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
    window.addEventListener("pagehide", flushPendingWrites);
    return () => {
      flushPendingWrites();
      if (window.__BOOKBRIDGE_MARKS__ === marks) delete window.__BOOKBRIDGE_MARKS__;
      endReadingSession();
      window.removeEventListener("message", onMessage);
      window.removeEventListener("pagehide", flushPendingWrites);
      const appSurface = getComputedStyle(document.documentElement).getPropertyValue("--color-background").trim();
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta && appSurface) meta.setAttribute("content", appSurface);
      if (window.__BOOKBRIDGE_ACTIVE_BOOK__?.id === book.id) {
        window.__BOOKBRIDGE_ACTIVE_BOOK__ = null;
      }
      // Keep local fetch bridge alive briefly during iframe pagehide so final position flush lands in IndexedDB instead of leaking to Cloud Worker.
      if (localFetchFn) {
        window.setTimeout(() => {
          if (window.__BOOKBRIDGE_LOCAL_FETCH__ === localFetchFn) {
            window.__BOOKBRIDGE_LOCAL_FETCH__ = null;
          }
        }, 1500);
      }
    };
  }, [book.id, book.format, adapterSignal.value.mode]);

  const lastInsetsRef = useRef("");
  const safeRafRef = useRef(0);
  const syncSafeAreas = () => {
    const doc = frameRef.current?.contentDocument;
    if (!doc?.documentElement) return;
    const probe = document.createElement("div");
    probe.style.cssText =
      "position:fixed;visibility:hidden;pointer-events:none;width:0;height:0;padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px);";
    document.body.append(probe);
    const cs = getComputedStyle(probe);
    const top = cs.paddingTop || "0px";
    const right = cs.paddingRight || "0px";
    const bottom = cs.paddingBottom || "0px";
    const left = cs.paddingLeft || "0px";
    probe.remove();
    const key = `${top}|${right}|${bottom}|${left}`;
    if (key === lastInsetsRef.current) return;
    lastInsetsRef.current = key;
    const s = doc.documentElement.style;
    s.setProperty("--safe-top", top);
    s.setProperty("--safe-right", right);
    s.setProperty("--safe-bottom", bottom);
    s.setProperty("--safe-left", left);
  };

  useEffect(() => {
    lastInsetsRef.current = "";
    const onResize = () => {
      if (safeRafRef.current) return;
      safeRafRef.current = window.requestAnimationFrame(() => {
        safeRafRef.current = 0;
        syncSafeAreas();
      });
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("orientationchange", onResize);
    window.visualViewport?.addEventListener("resize", onResize);
    return () => {
      if (safeRafRef.current) window.cancelAnimationFrame(safeRafRef.current);
      safeRafRef.current = 0;
      window.removeEventListener("resize", onResize);
      window.removeEventListener("orientationchange", onResize);
      window.visualViewport?.removeEventListener("resize", onResize);
    };
  }, [book.id]);

  const closeSelection = () => {
    setSelectionPayload(null);
    const ev = (window as unknown as { BookBridge?: { events?: Record<string, string> } }).BookBridge?.events ?? FALLBACK_EVENTS;
    frameRef.current?.contentWindow?.postMessage({ type: ev.selection, clear: true }, location.origin);
  };

  return (
    <section
      id="readView"
      data-cloud-panel="read"
      class="fixed inset-0 z-40 h-full w-full overflow-hidden"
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
          syncSafeAreas();
          frameRef.current?.focus();
        }}
      />
      {selectionPayload && (
        <SelectionPopover
          bookId={book.id}
          payload={selectionPayload}
          onClose={closeSelection}
        />
      )}
    </section>
  );
}
