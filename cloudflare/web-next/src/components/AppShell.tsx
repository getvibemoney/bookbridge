import type { JSX } from "preact";
import { BOOKBRIDGE_CONFIG } from "../generated/ssot";
import {
  activeSheetSignal,
  activeTabSignal,
  librarySubTabSignal,
  showTrashSignal,
  modeSignal,
  readingBookSignal,
  storageUsageSignal,
  syncStatusSignal,
  toastActionSignal,
  toastSignal,
  userSignal,
  type AppTab,
} from "../state/store";
import { IconLibrary, IconPlus, IconSettings, IconTrainer } from "./Icons";
import { LibraryView } from "./LibraryView";
import { ReaderHost } from "./ReaderHost";
import { SettingsView } from "./SettingsView";
import { TrainerView } from "./TrainerView";

const NAV_ITEMS: Array<{ id: AppTab; label: string; Icon: (props: { class?: string }) => JSX.Element }> = [
  { id: "library", label: "Библиотека", Icon: IconLibrary },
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
  const toastAction = toastActionSignal.value;

  const canAdd = activeTab === "library" && librarySubTabSignal.value === "books" && !showTrashSignal.value;

  const toastBanner = toast && (
    <div
      id="toast"
      role="status"
      aria-live="polite"
      class={
        readingBook
          ? "fixed top-[calc(0.65rem+env(safe-area-inset-top,0px))] left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-full text-xs font-semibold shadow-lg max-w-[min(22rem,70vw)] flex items-center gap-3 pointer-events-none"
          : "fixed bottom-[calc(5.25rem+env(safe-area-inset-bottom,0px))] lg:bottom-6 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-full text-xs font-semibold shadow-lg max-w-[92vw] flex items-center gap-3"
      }
      style={{ background: "var(--color-ink)", color: "var(--color-surface)" }}
    >
      <span class="truncate">{toast}</span>
      {toastAction && (
        <button
          id="toastActionBtn"
          type="button"
          class="font-bold underline shrink-0 cursor-pointer border-0 bg-transparent p-0 text-xs pointer-events-auto"
          style={{ color: "var(--color-primary-soft)" }}
          onClick={() => {
            const act = toastAction.run;
            toastSignal.value = "";
            toastActionSignal.value = null;
            void act();
          }}
        >
          {toastAction.label}
        </button>
      )}
    </div>
  );

  return (
    <>
      <div class={readingBook ? "hidden" : "h-dvh flex flex-col lg:flex-row"} aria-hidden={Boolean(readingBook)}>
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
            <button
              type="button"
              class="bb-link-btn px-0 pt-0.5 text-xs"
              onClick={() => {
                activeTabSignal.value = "settings";
              }}
            >
              {user ? "Профиль и настройки →" : "Подключить облако →"}
            </button>
          </div>
        </div>
      </aside>

      {/* Main Active Screen */}
      <main key={activeTab} class={`flex-1 min-w-0 min-h-0 overflow-y-auto ${canAdd ? "bb-with-fab" : ""}`}>
        {activeTab === "library" && <LibraryView />}
        {activeTab === "trainer" && <TrainerView />}
        {activeTab === "settings" && <SettingsView />}
      </main>

      <div class="bb-library-dock">
        <nav
          id="bottomTabBar"
          class="bb-bottom-bar glass-bar flex-1 min-w-0 border rounded-full grid-cols-3 gap-1 p-1 shadow-lg"
          style={{ borderColor: "var(--color-border)" }}
          aria-label="Главная навигация"
        >
          {NAV_ITEMS.map(({ id, label, Icon }) => {
            const current = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                data-tab={id}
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
        {canAdd && (
          <button
            id="libraryAdd"
            type="button"
            class="bb-fab"
            title="Добавить книгу"
            aria-label="Добавить книгу"
            onClick={() => {
              activeSheetSignal.value = { type: "add" };
            }}
          >
            <IconPlus class="w-6 h-6" />
          </button>
        )}
      </div>
    </div>
    {readingBook && <ReaderHost book={readingBook} />}
    {/* Toast */}
    {toastBanner}
    </>
  );
}
