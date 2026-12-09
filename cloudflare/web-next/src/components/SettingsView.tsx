import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import { BOOKBRIDGE_CONFIG } from "../generated/ssot";
import { openAllAnnotationsModal } from "../lib/annotations-bridge";
import {
  adapterSignal,
  aiConfigSignal,
  appearanceSignal,
  applyAppearanceTokens,
  modeSignal,
  refreshBooks,
  resolveThemeTokens,
  showToast,
  signOutCloud,
  storageUsageSignal,
  userSignal,
} from "../state/store";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 МБ";
  const mb = bytes / (1024 * 1024);
  if (mb < 1024) return `${mb.toFixed(1)} МБ`;
  return `${(mb / 1024).toFixed(2)} ГБ`;
}

export function SettingsView(): JSX.Element {
  const mode = modeSignal.value;
  const user = userSignal.value;
  const usage = storageUsageSignal.value;
  const appearance = appearanceSignal.value;
  const ai = aiConfigSignal.value;

  const addon = BOOKBRIDGE_CONFIG.ui.reader.addons.find((a) => a.id === "appearance");
  const themes = addon?.themes || [{ id: "auto", label: "Авто" }];
  const fonts = addon?.fonts || [{ id: "book", label: "Как в книге" }];

  const [themeId, setThemeId] = useState(String(appearance?.values?.theme || "auto"));
  const [fontId, setFontId] = useState(String(appearance?.values?.font || "book"));

  const [provider, setProvider] = useState<"workers_ai" | "openai_compatible">(
    ai?.provider || (mode === "cloud" ? "workers_ai" : "openai_compatible"),
  );
  const [baseUrl, setBaseUrl] = useState(ai?.baseUrl || "");
  const [model, setModel] = useState(ai?.model || "");
  const [apiKey, setApiKey] = useState("");
  const [sourceLang, setSourceLang] = useState(ai?.sourceLang || BOOKBRIDGE_CONFIG.translation.source);
  const [targetLang, setTargetLang] = useState(ai?.targetLang || BOOKBRIDGE_CONFIG.translation.target);
  const [aiStatus, setAiStatus] = useState("");
  const [probeText, setProbeText] = useState("");
  const [probeResult, setProbeResult] = useState("");

  useEffect(() => {
    if (appearance?.values) {
      setThemeId(String(appearance.values.theme || "auto"));
      setFontId(String(appearance.values.font || "book"));
    }
  }, [appearance]);

  useEffect(() => {
    if (ai) {
      setProvider(mode === "local" ? "openai_compatible" : ai.provider);
      setBaseUrl(ai.baseUrl);
      setModel(ai.model);
      setSourceLang(ai.sourceLang);
      setTargetLang(ai.targetLang);
    }
  }, [ai, mode]);

  const pct = usage.quotaBytes > 0 ? Math.min(100, Math.round((usage.usedBytes / usage.quotaBytes) * 100)) : 0;

  const saveAppearance = async () => {
    try {
      const next = await adapterSignal.value.saveAppearance({
        ...(appearance?.overrides || {}),
        theme: themeId,
        font: fontId,
      });
      appearanceSignal.value = next;
      if (themeId !== "auto") {
        applyAppearanceTokens(resolveThemeTokens(themeId));
      }
      showToast("Оформление сохранено.");
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const saveAi = async (e: Event) => {
    e.preventDefault();
    setAiStatus("Сохранение…");
    try {
      const saved = await adapterSignal.value.saveAiConfig({
        provider,
        baseUrl: baseUrl.trim(),
        model: model.trim(),
        sourceLang,
        targetLang,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      });
      aiConfigSignal.value = saved;
      setApiKey("");
      setAiStatus("Настройки переводчика сохранены.");
      showToast("Переводчик обновлён.");
    } catch (err) {
      setAiStatus(err instanceof Error ? err.message : String(err));
    }
  };

  const runProbe = async () => {
    const text = probeText.trim() || "Hello world";
    setProbeResult("Перевод…");
    try {
      const res = await adapterSignal.value.probeTranslation({
        text,
        source: sourceLang,
        target: targetLang,
      });
      setProbeResult(`${res.translation} (${res.model}, ${res.seconds} с)`);
    } catch (err) {
      setProbeResult(err instanceof Error ? err.message : String(err));
    }
  };

  const langEntries = Object.entries(BOOKBRIDGE_CONFIG.languages);

  return (
    <div class="pb-24 lg:pb-10">
      <header
        class="sticky top-0 z-20 glass-bar px-4 lg:px-8 pt-[max(0.65rem,env(safe-area-inset-top,0px))] pb-2.5 border-b flex items-center justify-between gap-2"
        style={{ borderColor: "var(--color-border)" }}
      >
        <h1 class="m-0 text-[22px] sm:text-2xl font-bold tracking-tight leading-none">Настройки</h1>
        <span class="text-xs font-medium" style={{ color: "var(--color-muted)" }}>
          {usage.label}
        </span>
      </header>

      <div class="max-w-3xl mx-auto px-4 lg:px-8 pt-4 space-y-5">
        {/* Account & Storage */}
        <section
          class="p-4 sm:p-5 rounded-[var(--radius-lg)] border space-y-3"
          style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
        >
          <div class="flex items-center justify-between gap-2">
            <h2 class="m-0 text-base font-bold">Хранилище и аккаунт</h2>
            <span
              class="px-2.5 py-0.5 rounded-full text-[11px] font-semibold"
              style={{
                background: mode === "cloud" ? "color-mix(in srgb, var(--color-success) 12%, transparent)" : "var(--color-primary-soft)",
                color: mode === "cloud" ? "var(--color-success)" : "var(--color-primary-text)",
              }}
            >
              {mode === "cloud" ? "Cloud R2" : "Local-First Free"}
            </span>
          </div>

          {mode === "cloud" && user ? (
            <>
              <p class="m-0 text-sm" style={{ color: "var(--color-muted)" }}>
                {user.name} ({user.email})
              </p>
              <div class="space-y-1">
                <div
                  class="h-2 rounded-full overflow-hidden border"
                  style={{ background: "var(--color-surface-subtle)", borderColor: "var(--color-border)" }}
                >
                  <div class="h-full" style={{ width: `${pct}%`, background: "var(--color-primary)" }} />
                </div>
                <div class="text-xs" style={{ color: "var(--color-muted)" }}>
                  Использовано {formatBytes(usage.usedBytes)} из {formatBytes(usage.quotaBytes)} ({pct}%)
                </div>
              </div>
              <div class="flex flex-wrap gap-2 pt-1">
                <button
                  type="button"
                  class="bb-pill-btn"
                  onClick={() => void refreshBooks().then(() => showToast("Библиотека обновлена."))}
                >
                  Синхронизировать
                </button>
                <a href="/cabinet" class="bb-pill-btn no-underline">
                  Кабинет и API-токены
                </a>
                <button
                  type="button"
                  id="signOutBtn"
                  class="bb-pill-btn"
                  style={{ color: "var(--color-danger)" }}
                  onClick={() => void signOutCloud()}
                >
                  Выйти
                </button>
              </div>
            </>
          ) : (
            <>
              <p class="m-0 text-sm leading-relaxed" style={{ color: "var(--color-muted)" }}>
                Бесплатный автономный режим: книги и заметки сохраняются локально ({usage.kind === "opfs" ? "OPFS" : "IndexedDB"}). Для синхронизации между устройствами и облачного AI войдите в кабинет.
              </p>
              <div class="text-xs" style={{ color: "var(--color-muted)" }}>
                Занято локально: {formatBytes(usage.usedBytes)}
              </div>
              <div class="pt-1 flex flex-wrap gap-2">
                <a href="/cabinet" class="bb-pill-btn bb-pill-btn-primary no-underline">
                  Войти или создать аккаунт
                </a>
              </div>
            </>
          )}
        </section>

        {/* Appearance */}
        <section
          class="p-4 sm:p-5 rounded-[var(--radius-lg)] border space-y-3"
          style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
        >
          <h2 class="m-0 text-base font-bold">Оформление чтения и темы</h2>
          <div class="grid sm:grid-cols-2 gap-3">
            <label class="block space-y-1">
              <span class="text-xs font-semibold" style={{ color: "var(--color-muted)" }}>
                Тема
              </span>
              <select
                id="prefTheme"
                class="bb-field-select"
                value={themeId}
                onChange={(e) => setThemeId((e.target as HTMLSelectElement).value)}
              >
                {themes.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>
            </label>
            <label class="block space-y-1">
              <span class="text-xs font-semibold" style={{ color: "var(--color-muted)" }}>
                Шрифт книги
              </span>
              <select
                id="prefFont"
                class="bb-field-select"
                value={fontId}
                onChange={(e) => setFontId((e.target as HTMLSelectElement).value)}
              >
                {fonts.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <button type="button" id="saveAppearanceBtn" class="bb-pill-btn" onClick={() => void saveAppearance()}>
            Применить тему
          </button>
        </section>

        {/* Translation */}
        <section
          class="p-4 sm:p-5 rounded-[var(--radius-lg)] border space-y-3"
          style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
        >
          <h2 class="m-0 text-base font-bold">Перевод фрагментов и тренажёра</h2>
          <form class="space-y-3" onSubmit={saveAi}>
            <label class="block space-y-1">
              <span class="text-xs font-semibold" style={{ color: "var(--color-muted)" }}>
                Движок перевода
              </span>
              <select
                id="aiProvider"
                class="bb-field-select"
                value={provider}
                onChange={(e) => setProvider((e.target as HTMLSelectElement).value as "workers_ai" | "openai_compatible")}
              >
                {mode === "cloud" && (
                  <option value="workers_ai">Cloudflare Workers AI (встроенный)</option>
                )}
                <option value="openai_compatible">Свой OpenAI-совместимый API (BYOK)</option>
              </select>
            </label>

            {provider === "openai_compatible" && (
              <div class="space-y-2.5">
                <label class="block space-y-1">
                  <span class="text-xs font-semibold" style={{ color: "var(--color-muted)" }}>
                    Base URL (https://...)
                  </span>
                  <input
                    id="aiBaseUrl"
                    type="url"
                    class="bb-field-input"
                    placeholder="https://api.openai.com/v1"
                    value={baseUrl}
                    onInput={(e) => setBaseUrl((e.target as HTMLInputElement).value)}
                  />
                </label>
                <label class="block space-y-1">
                  <span class="text-xs font-semibold" style={{ color: "var(--color-muted)" }}>
                    Модель
                  </span>
                  <input
                    id="aiModel"
                    type="text"
                    class="bb-field-input"
                    placeholder="gpt-4o-mini"
                    value={model}
                    onInput={(e) => setModel((e.target as HTMLInputElement).value)}
                  />
                </label>
                <label class="block space-y-1">
                  <span class="text-xs font-semibold" style={{ color: "var(--color-muted)" }}>
                    API-ключ {mode === "cloud" ? "(шифруется в облаке)" : "(хранится локально в браузере)"}
                  </span>
                  <input
                    id="aiApiKey"
                    type="password"
                    class="bb-field-input"
                    autocomplete="off"
                    placeholder={ai?.hasApiKey ? "Ключ сохранён (оставьте пустым)" : "Введите API-ключ"}
                    value={apiKey}
                    onInput={(e) => setApiKey((e.target as HTMLInputElement).value)}
                  />
                </label>
              </div>
            )}

            <div class="grid grid-cols-2 gap-3">
              <label class="block space-y-1">
                <span class="text-xs font-semibold" style={{ color: "var(--color-muted)" }}>
                  Язык оригинала
                </span>
                <select
                  id="aiSourceLang"
                  class="bb-field-select"
                  value={sourceLang}
                  onChange={(e) => setSourceLang((e.target as HTMLSelectElement).value)}
                >
                  {langEntries.map(([code, label]) => (
                    <option key={code} value={code}>
                      {label} · {code}
                    </option>
                  ))}
                </select>
              </label>
              <label class="block space-y-1">
                <span class="text-xs font-semibold" style={{ color: "var(--color-muted)" }}>
                  Язык перевода
                </span>
                <select
                  id="aiTargetLang"
                  class="bb-field-select"
                  value={targetLang}
                  onChange={(e) => setTargetLang((e.target as HTMLSelectElement).value)}
                >
                  {langEntries.map(([code, label]) => (
                    <option key={code} value={code}>
                      {label} · {code}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div class="flex flex-wrap items-center gap-2">
              <button type="submit" id="saveAiConfig" class="bb-pill-btn bb-pill-btn-primary">
                Сохранить переводчик
              </button>
              {aiStatus && (
                <span class="text-xs" style={{ color: "var(--color-muted)" }}>
                  {aiStatus}
                </span>
              )}
            </div>
          </form>

          <div class="pt-2 border-t space-y-2" style={{ borderColor: "var(--color-border)" }}>
            <div class="flex flex-wrap gap-2">
              <input
                id="aiProbeText"
                type="text"
                class="bb-field-input flex-1 min-w-[12rem]"
                placeholder="Пробная фраза для проверки перевода"
                value={probeText}
                onInput={(e) => setProbeText((e.target as HTMLInputElement).value)}
              />
              <button type="button" id="runAiProbe" class="bb-pill-btn" onClick={() => void runProbe()}>
                Проверить
              </button>
            </div>
            {probeResult && (
              <p class="m-0 text-xs" style={{ color: "var(--color-muted)" }}>
                {probeResult}
              </p>
            )}
          </div>
        </section>

        {/* Notes & Open Source AGPL-3.0 */}
        <section
          class="p-4 sm:p-5 rounded-[var(--radius-lg)] border space-y-3"
          style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
        >
          <h2 class="m-0 text-base font-bold">Заметки и исходный код</h2>
          <div class="flex flex-wrap gap-2">
            <button
              type="button"
              id="openAllAnnotations"
              class="bb-pill-btn"
              onClick={() => void openAllAnnotationsModal().catch((e) => showToast(e instanceof Error ? e.message : String(e)))}
            >
              Все заметки и пометки
            </button>
            <a
              href="https://github.com/getvibemoney/bookbridge"
              target="_blank"
              rel="noopener noreferrer"
              class="bb-pill-btn no-underline"
            >
              Исходный код · AGPL-3.0 ↗
            </a>
          </div>
          <p class="m-0 text-xs leading-relaxed" style={{ color: "var(--color-muted)" }}>
            BookBridge распространяется под свободной лицензией GNU AGPL-3.0. Вы всегда владеете своими книгами, пометками и словарём.
          </p>
        </section>
      </div>
    </div>
  );
}
