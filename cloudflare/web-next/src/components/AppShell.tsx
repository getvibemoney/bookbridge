import type { JSX } from "preact";
import { BOOKBRIDGE_CONFIG } from "../generated/ssot";
import {
  activeTabSignal,
  modeSignal,
  readingBookSignal,
  storageUsageSignal,
  syncStatusSignal,
  toastSignal,
  userSignal,
  type AppTab,
} from "../state/store";
import { CatalogView } from "./CatalogView";
import { IconCatalog, IconLibrary, IconSettings, IconTrainer } from "./Icons";
import { LibraryView } from "./LibraryView";
import { ReaderHost } from "./ReaderHost";
import { SettingsView } from "./SettingsView";
import { TrainerView } from "./TrainerView";

const NAV_ITEMS: Array<{ id: AppTab; label: string; Icon: (props: { class?: string }) => JSX.Element }> = [
  { id: "library", label: "Библиотека", Icon: IconLibrary },
  { id: "catalog", label: "Каталог", Icon: IconCatalog },
  { id: "trainer", label: "Тренажёр", Icon: IconTrainer },
  { id: "settings", label: "Настройки", Icon: IconSettings },
];

export function AppShell(): JSX.Element {
  const readingBook = readingBookSignal.value;
  const activeTab = activeTabSignal.value;
  const mode = modeSignal.value;
  const syncStatus = syncStatusSignal.value;
  const usage = storageUsageSignal.value;
  const user = userSignal.value;
  const toast = toastSignal.value;

  if (readingBook) {
    return (
      <>
        <ReaderHost book={readingBook} />
        {toast && (
          <div
            id="toast"
            role="status"
            aria-live="polite"
            class="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 px-4 py-2.5 rounded-full text-xs font-semibold shadow-lg max-w-[90vw] truncate"
            style={{ background: "var(--color-ink)", color: "var(--color-surface)" }}
          >
            {toast}
          </div>
        )}
      </>
    );
  }

  return (
    <div class="min-h-[100dvh] flex flex-col lg:flex-row">
      {/* Desktop macOS Sidebar (>= 64rem / lg) */}
      <aside
        class="bb-sidebar lg:w-60 lg:shrink-0 lg:flex-col lg:sticky lg:top-0 lg:h-[100dvh] border-r p-3 gap-2"
        style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
        aria-label="Главная навигация"
      >
        <a href="/" class="flex items-center gap-2.5 px-2.5 py-2 mb-1 no-underline" style={{ color: "var(--color-ink)" }}>
          <img src="/icon.svg" alt="" width={28} height={28} class="shrink-0" />
          <span class="font-bold text-base tracking-tight">{BOOKBRIDGE_CONFIG.app.name}</span>
        </a>

        <nav class="flex-1 space-y-1">
          {NAV_ITEMS.map(({ id, label, Icon }) => {
            const current = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                class="bb-sidebar-btn"
                aria-current={current ? "page" : undefined}
                onClick={() => {
                  activeTabSignal.value = id;
                }}
              >
                <Icon class="w-5 h-5 shrink-0" />
                <span>{label}</span>
              </button>
            );
          })}
        </nav>

        <div class="pt-3 mt-2 border-t space-y-2.5 text-xs" style={{ borderColor: "var(--color-border)" }}>
          <div class="p-3 rounded-[var(--radius-md)] space-y-1.5" style={{ background: "var(--color-background)" }}>
            <div class="font-semibold flex items-center gap-1.5">
              <span
                class="w-2 h-2 rounded-full shrink-0"
                style={{ background: mode === "cloud" ? "var(--color-success)" : "var(--color-primary)" }}
              />
              <span class="truncate">{syncStatus.label}</span>
            </div>
            <div style={{ color: "var(--color-muted)" }}>
              {user ? user.email : usage.label}
            </div>
            <a
              href="/cabinet"
              class="inline-block font-semibold no-underline pt-0.5"
              style={{ color: "var(--color-primary-text)" }}
            >
              {user ? "Кабинет →" : "Подключить облако →"}
            </a>
          </div>

          <div class="px-2 flex items-center justify-between" style={{ color: "var(--color-muted)" }}>
            <span>Лицензия</span>
            <a
              href="https://github.com/getvibemoney/bookbridge"
              target="_blank"
              rel="noopener noreferrer"
              class="font-semibold no-underline"
              style={{ color: "var(--color-primary-text)" }}
            >
              AGPL-3.0 · Код ↗
            </a>
          </div>
        </div>
      </aside>

      {/* Main Active Screen */}
      <main class="flex-1 min-w-0">
        {activeTab === "library" && <LibraryView />}
        {activeTab === "catalog" && <CatalogView />}
        {activeTab === "trainer" && <TrainerView />}
        {activeTab === "settings" && <SettingsView />}
      </main>

      {/* Mobile & Tablet Bottom Tab Bar (< 64rem / lg) */}
      <nav
        id="bottomTabBar"
        class="bb-bottom-bar glass-bar fixed bottom-0 inset-x-0 z-30 border-t grid-cols-4 gap-1 px-2 pt-1 pb-[max(0.35rem,env(safe-area-inset-bottom,0px))]"
        style={{ borderColor: "var(--color-border)" }}
        aria-label="Главная навигация"
      >
        {NAV_ITEMS.map(({ id, label, Icon }) => {
          const current = activeTab === id;
          return (
            <button
              key={id}
              type="button"
              class="bb-tab-btn"
              aria-current={current ? "page" : undefined}
              onClick={() => {
                activeTabSignal.value = id;
              }}
            >
              <Icon class="w-5 h-5" />
              <span class="truncate max-w-full">{label}</span>
            </button>
          );
        })}
      </nav>

      {/* Toast */}
      {toast && (
        <div
          id="toast"
          role="status"
          aria-live="polite"
          class="fixed bottom-20 lg:bottom-6 left-1/2 -translate-x-1/2 z-50 px-4 py-2.5 rounded-full text-xs font-semibold shadow-lg max-w-[90vw] truncate"
          style={{ background: "var(--color-ink)", color: "var(--color-surface)" }}
        >
          {toast}
        </div>
      )}
    </div>
  );
}
