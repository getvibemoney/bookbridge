import type { JSX } from "preact";
import { activeTabSignal } from "../state/store";

const OPEN_LIBRARIES = [
  {
    name: "Standard Ebooks",
    badge: "EPUB3 · CC0",
    desc: "Эталонная англоязычная классика с безупречной типографикой и метаданными.",
  },
  {
    name: "Project Gutenberg (Gutendex)",
    badge: "70 000+ книг",
    desc: "Крупнейший открытый архив мировой литературы на EN, RU, DE, FR и ES.",
  },
  {
    name: "Викитека (Wikimedia)",
    badge: "RU / EN",
    desc: "Русская и мировая классика в общественном достоянии (Пушкин, Достоевский, Чехов, Толстой).",
  },
  {
    name: "Open Library & OPDS 1.2 / 2.0",
    badge: "Calibre / Kavita",
    desc: "Поиск открытых изданий и подключение вашей личной библиотеки по протоколу OPDS.",
  },
];

export function CatalogView(): JSX.Element {
  return (
    <div class="pb-24 lg:pb-10">
      <header
        class="sticky top-0 z-20 glass-bar px-4 lg:px-8 pt-[max(0.65rem,env(safe-area-inset-top,0px))] pb-2.5 border-b flex items-center justify-between gap-2"
        style={{ borderColor: "var(--color-border)" }}
      >
        <div>
          <h1 class="m-0 text-[22px] sm:text-2xl font-bold tracking-tight leading-none">Каталог</h1>
        </div>
        <button
          type="button"
          class="bb-pill-btn bb-pill-btn-soft"
          onClick={() => {
            activeTabSignal.value = "library";
          }}
        >
          К полке
        </button>
      </header>

      <div class="max-w-4xl mx-auto px-4 lg:px-8 pt-4 space-y-4">
        <div
          class="p-4 rounded-[var(--radius-lg)] border space-y-2"
          style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
        >
          <div class="text-xs font-bold uppercase tracking-wider" style={{ color: "var(--color-primary-text)" }}>
            Открытые библиотеки · Фаза 2
          </div>
          <h2 class="m-0 text-base font-bold">Добавление книг в 2 клика без DRM</h2>
          <p class="m-0 text-sm leading-relaxed" style={{ color: "var(--color-muted)" }}>
            В следующей фазе здесь появятся прямой поиск и мгновенный импорт классики из открытых каталогов и личных OPDS-серверов. Уже сейчас вы можете загружать любые EPUB, PDF, FB2, TXT и DOCX с устройства.
          </p>
        </div>

        <div class="grid sm:grid-cols-2 gap-3">
          {OPEN_LIBRARIES.map((lib) => (
            <article
              key={lib.name}
              class="p-4 rounded-[var(--radius-lg)] border space-y-1.5"
              style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
            >
              <div class="flex items-center justify-between gap-2">
                <strong class="text-sm font-bold">{lib.name}</strong>
                <span
                  class="px-2 py-0.5 rounded-full text-[11px] font-semibold shrink-0"
                  style={{
                    background: "color-mix(in srgb, var(--color-muted) 12%, transparent)",
                    color: "var(--color-muted)",
                  }}
                >
                  {lib.badge}
                </span>
              </div>
              <p class="m-0 text-xs leading-relaxed" style={{ color: "var(--color-muted)" }}>
                {lib.desc}
              </p>
            </article>
          ))}
        </div>
      </div>
    </div>
  );
}
