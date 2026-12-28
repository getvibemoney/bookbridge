import type { JSX } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { BOOKBRIDGE_CONFIG } from "../generated/ssot";
import { adapterSignal, openBookInReader, refreshBooks, showToast, trainerRevisionSignal } from "../state/store";

interface TrainerMountHandle {
  show?: () => Promise<void>;
}

export function TrainerView(): JSX.Element {
  const mountRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<TrainerMountHandle | null>(null);
  const mode = adapterSignal.value.mode;
  const revision = trainerRevisionSignal.value;

  const downloadViaAdapter = async (endpoint: string, fallbackName: string) => {
    try {
      const adapter = adapterSignal.value;
      const resp = adapter.handleApiRequest
        ? await adapter.handleApiRequest(endpoint, { method: "GET" })
        : await fetch(endpoint, { credentials: "same-origin" });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = fallbackName;
      a.style.display = "none";
      document.body.append(a);
      a.click();
      window.setTimeout(() => {
        URL.revokeObjectURL(url);
        a.remove();
      }, 1500);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    let active = true;
    const el = mountRef.current;
    if (!el) return;
    el.replaceChildren();

    const ctx = {
      api: (path: string, body?: unknown, opts?: { method?: string }) =>
        adapterSignal.value.apiJson(path, body, opts),
      download: downloadViaAdapter,
      node: (tag: string, text?: string, cls?: string) => {
        const n = document.createElement(tag);
        if (text !== undefined) n.textContent = text;
        if (cls) n.className = cls;
        return n;
      },
      toast: showToast,
      copy: (key: string, vars?: Record<string, unknown>) =>
        (window as unknown as { BookBridge?: { message?: (k: string, v?: Record<string, unknown>) => string } })
          .BookBridge?.message?.(key, vars) ?? key,
      icon:
        (window as unknown as { BookBridge?: { icon?: (el: HTMLElement, name: string, label?: string) => HTMLElement } })
          .BookBridge?.icon ||
        ((node: HTMLElement, _: string, title?: string) => {
          if (title) node.title = title;
          return node;
        }),
      dialog: (window as unknown as { BookBridge?: { dialog?: unknown } }).BookBridge?.dialog,
      config: () => BOOKBRIDGE_CONFIG,
      openBook: (b: { id: string; position?: { type: string; value: string | number } | null }) => {
        void adapterSignal.value.getBook(b.id).then((book) => {
          if (book) void openBookInReader(book, b.position ?? null);
        });
      },
      refreshLibrary: () => refreshBooks(),
      slot: (id: string) => document.querySelector(`[data-plugin-slot="${id}"]`),
    };

    const trainerModPath = "/plugins/trainer.mjs";
    import(/* @vite-ignore */ trainerModPath)
      .then((m) => m.mount(el, ctx) as TrainerMountHandle)
      .then((handle) => {
        handleRef.current = handle;
        if (active) return handle?.show?.();
      })
      .catch((err) => {
        if (active) showToast(err instanceof Error ? err.message : String(err));
      });

    return () => {
      active = false;
      handleRef.current = null;
    };
  }, [mode]);

  useEffect(() => {
    if (revision > 0) {
      void handleRef.current?.show?.();
    }
  }, [revision]);

  return (
    <div class="pb-[calc(6.5rem+env(safe-area-inset-bottom,0px))] lg:pb-10">
      <header
        class="sticky top-0 z-20 glass-bar px-4 lg:px-8 pt-[max(0.65rem,env(safe-area-inset-top,0px))] pb-2.5 border-b flex items-center justify-between gap-2"
        style={{ borderColor: "var(--color-border)" }}
      >
        <h1 class="m-0 text-[20px] sm:text-2xl font-bold tracking-tight leading-none whitespace-nowrap shrink-0">Тренажёр</h1>
        <span class="text-xs font-medium truncate text-right min-w-0" style={{ color: "var(--color-muted)" }}>
          Умное повторение · {mode === "cloud" ? "Облако" : "На устройстве"}
        </span>
      </header>
      <div class="max-w-4xl mx-auto px-4 lg:px-8 pt-4 space-y-4">
        <div class="flex flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => void downloadViaAdapter("/api/trainer/export?format=anki", "bookbridge-anki.tsv")}
            class="bb-pill-btn text-xs cursor-pointer"
          >
            Экспорт Anki TSV
          </button>
          <label class="bb-pill-btn text-xs cursor-pointer">
            <span>Импорт Anki TSV</span>
            <input
              type="file"
              accept=".tsv,.txt,text/tab-separated-values,text/plain"
              class="hidden"
              onChange={(e) => {
                const input = e.target as HTMLInputElement;
                const file = input.files?.[0];
                input.value = "";
                if (!file) return;
                void file.text().then(async (tsv) => {
                  try {
                    const res = await adapterSignal.value.apiJson<{ imported: number; updated: number }>(
                      "/api/trainer/import",
                      { tsv },
                    );
                    trainerRevisionSignal.value += 1;
                    showToast(`Импорт Anki TSV: +${res.imported}, обновлено ${res.updated}`);
                  } catch (err) {
                    showToast(err instanceof Error ? err.message : String(err));
                  }
                });
              }}
            />
          </label>
        </div>
        <div id="trainerMount" ref={mountRef} />
      </div>
    </div>
  );
}
