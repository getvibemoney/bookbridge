import type { ComponentChildren, JSX } from "preact";
import { useEffect } from "preact/hooks";
import { IconClose } from "./Icons";

interface BottomSheetProps {
  open: boolean;
  title: string;
  tall?: boolean;
  onClose: () => void;
  children: ComponentChildren;
}

export function BottomSheet({ open, title, tall = false, onClose, children }: BottomSheetProps): JSX.Element | null {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      class="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4"
      style={{ background: "var(--color-backdrop)" }}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        class={`bb-sheet-anim w-full ${tall ? "sm:max-w-2xl max-h-[92dvh] min-h-[72dvh]" : "sm:max-w-md max-h-[86dvh]"} rounded-t-[var(--radius-lg)] sm:rounded-[var(--radius-lg)] overflow-hidden shadow-2xl flex flex-col`}
        style={{ background: "var(--color-background)", color: "var(--color-ink)" }}
      >
        <div
          class="flex flex-col items-center pt-2 px-4 pb-3 border-b"
          style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
        >
          <div class="bb-show-compact w-9 h-1 rounded-full opacity-25 mb-2" style={{ background: "var(--color-muted)" }} />
          <div class="w-full flex items-center justify-between gap-2">
            <h2 class="m-0 text-base font-bold tracking-tight truncate">{title}</h2>
            <button
              type="button"
              class="bb-circle-btn bb-circle-btn-subtle"
              aria-label="Закрыть"
              onClick={onClose}
            >
              <IconClose />
            </button>
          </div>
        </div>
        <div class="min-h-0 flex-1 overflow-y-auto no-scrollbar p-4 pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))] space-y-4">
          {children}
        </div>
      </div>
    </div>
  );
}
