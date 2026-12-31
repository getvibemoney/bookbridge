import { OfflineCopies } from "./OfflineCopies";
import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import {
  computeKoreaderPartialMd5,
  getKoSyncConfig,
  koSyncAdapter,
  saveKoSyncConfig,
  type KoSyncConfig,
} from "../adapters/sync/kosync-adapter";
import { redactConfigSecrets } from "../adapters/sync/url-validation";
import {
  getByocSyncConfig,
  saveByocSyncConfig,
  webDavS3Adapter,
  type ByocSyncConfig,
} from "../adapters/sync/webdav-s3-adapter";
import { BOOKBRIDGE_CONFIG } from "../generated/ssot";
import { formatFileSize } from "../lib/format-size";
import { openAllAnnotationsModal } from "../lib/annotations-bridge";
import { CustomPluginsModal } from "../plugins/CustomPluginsModal";
import {
  adapterSignal,
  aiConfigSignal,
  appearanceSignal,
  applyAppearanceTokens,
  booksSignal,
  migratableLocalBooksSignal,
  migrateLocalBooksToCloud,
  migratingSignal,
  modeSignal,
  refreshBooks,
  resolveThemeTokens,
  showToast,
  signOutCloud,
  storageUsageSignal,
  trainerRevisionSignal,
  userSignal,
} from "../state/store";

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
  const quick = BOOKBRIDGE_CONFIG.ui.reader.addons.find(a => a.id === "selection")!.quick_translate;
  const [quickTranslate, setQuickTranslate] = useState(() => {
    try {
      const saved = localStorage.getItem(quick.storage_key);
      return saved === null ? quick.default : saved === "true";
    } catch {
      return quick.default;
    }
  });
  const toggleQuickTranslate = (enabled: boolean) => {
    try {
      localStorage.setItem(quick.storage_key, String(enabled));
      setQuickTranslate(enabled);
    } catch {
      showToast(quick.save_error);
    }
  };
  const footnotesAddon = BOOKBRIDGE_CONFIG.ui.reader.addons.find((a) => a.id === "footnotes");
  const defaultFootnoteDrawer = footnotesAddon && "drawer_default" in footnotesAddon ? Boolean(footnotesAddon.drawer_default) : true;
  const [footnoteDrawer, setFootnoteDrawer] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem("bookbridge.footnote-drawer");
      if (saved === "off" || saved === "false" || saved === "0") return false;
      if (saved === "on" || saved === "true" || saved === "1") return true;
    } catch {
      /* ignore */
    }
    return defaultFootnoteDrawer;
  });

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

  const ankiInputRef = useRef<HTMLInputElement>(null);
  const [customPluginsOpen, setCustomPluginsOpen] = useState(false);

  const [kosync, setKosync] = useState<KoSyncConfig>({
    enabled: false,
    serverUrl: "",
    username: "",
    password: "",
    deviceName: "BookBridge Web",
  });
  const [kosyncStatus, setKosyncStatus] = useState("");

  const [byoc, setByoc] = useState<ByocSyncConfig>({
    enabled: false,
    kind: "webdav",
    endpointUrl: "",
    username: "",
    secret: "",
    remoteFolder: "BookBridge",
  });
  const [byocStatus, setByocStatus] = useState("");

  useEffect(() => {
    const syncFootnote = () => {
      try {
        const saved = localStorage.getItem("bookbridge.footnote-drawer");
        if (saved === "off" || saved === "false" || saved === "0") setFootnoteDrawer(false);
        else if (saved === "on" || saved === "true" || saved === "1") setFootnoteDrawer(true);
      } catch {
        /* ignore */
      }
    };
    const onMsg = (ev: MessageEvent) => {
      if (ev.origin === location.origin && ev.data?.kind === "bb-footnote-pref" && typeof ev.data.enabled === "boolean") {
        setFootnoteDrawer(ev.data.enabled);
      }
    };
    window.addEventListener("storage", syncFootnote);
    window.addEventListener("message", onMsg);
    return () => {
      window.removeEventListener("storage", syncFootnote);
      window.removeEventListener("message", onMsg);
    };
  }, []);

  const toggleFootnoteDrawer = (enabled: boolean) => {
    setFootnoteDrawer(enabled);
    try {
      localStorage.setItem("bookbridge.footnote-drawer", enabled ? "on" : "off");
      window.dispatchEvent(new CustomEvent("bb-footnote-pref", { detail: { enabled } }));
      const frame = document.querySelector<HTMLIFrameElement>("iframe[data-reader-host='true']");
      frame?.contentWindow?.postMessage({ kind: "bb-footnote-pref", enabled }, location.origin);
    } catch {
      /* ignore */
    }
  };

  useEffect(() => {
    void getKoSyncConfig().then(setKosync);
    void getByocSyncConfig().then(setByoc);
  }, []);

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

  const applyThemeImmediate = async (nextThemeId: string) => {
    setThemeId(nextThemeId);
    const effectiveTheme =
      nextThemeId === "auto"
        ? window.matchMedia?.("(prefers-color-scheme: dark)").matches
          ? "night"
          : "paper"
        : nextThemeId;
    applyAppearanceTokens(resolveThemeTokens(effectiveTheme));
    try {
      const baseOverrides = { ...(appearance?.overrides || {}) } as Record<string, unknown>;
      delete baseOverrides.font_size;
      delete baseOverrides.paper;
      const next = await adapterSignal.value.saveAppearance({
        ...baseOverrides,
        theme: nextThemeId,
        font: fontId,
      });
      appearanceSignal.value = next;
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const applyFontImmediate = async (nextFontId: string) => {
    setFontId(nextFontId);
    try {
      const baseOverrides = { ...(appearance?.overrides || {}) } as Record<string, unknown>;
      delete baseOverrides.font_size;
      delete baseOverrides.paper;
      const next = await adapterSignal.value.saveAppearance({
        ...baseOverrides,
        theme: themeId,
        font: nextFontId,
      });
      appearanceSignal.value = next;
      showToast("Шрифт книги сохранён.");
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

  const downloadBlob = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.style.display = "none";
    document.body.append(a);
    a.click();
    window.setTimeout(() => {
      URL.revokeObjectURL(url);
      a.remove();
    }, 1500);
  };

  const downloadApiExport = async (endpoint: string, fallbackName: string) => {
    try {
      const adapter = adapterSignal.value;
      const resp = adapter.handleApiRequest
        ? await adapter.handleApiRequest(endpoint, { method: "GET" })
        : await fetch(endpoint, { credentials: "same-origin" });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      const disp = resp.headers.get("content-disposition") || "";
      const m = /filename="?([^";]+)"?/i.exec(disp);
      downloadBlob(blob, m ? decodeURIComponent(m[1]) : fallbackName);
      showToast("Экспорт готов.");
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const exportSafeConfigSnapshot = () => {
    const snapshot = redactConfigSecrets({
      exportedAt: new Date().toISOString(),
      mode,
      appearance: appearance?.values || {},
      ai: ai
        ? {
            provider: ai.provider,
            baseUrl: ai.baseUrl,
            model: ai.model,
            sourceLang: ai.sourceLang,
            targetLang: ai.targetLang,
            hasApiKey: ai.hasApiKey,
          }
        : {},
      kosync: {
        enabled: kosync.enabled,
        serverUrl: kosync.serverUrl,
        username: kosync.username,
        deviceName: kosync.deviceName,
      },
      byoc: {
        enabled: byoc.enabled,
        kind: byoc.kind,
        endpointUrl: byoc.endpointUrl,
        username: byoc.username,
        remoteFolder: byoc.remoteFolder,
      },
    });
    downloadBlob(
      new Blob([JSON.stringify(snapshot, null, 2)], { type: "application/json; charset=utf-8" }),
      "bookbridge-config-safe.json",
    );
    showToast("Конфигурация экспортирована без секретов.");
  };

  const importAnkiFile = async (file: File) => {
    try {
      const tsv = await file.text();
      const res = await adapterSignal.value.apiJson<{ imported: number; updated: number }>("/api/trainer/import", {
        tsv,
      });
      trainerRevisionSignal.value += 1;
      showToast(`Импорт Anki TSV: добавлено ${res.imported}, обновлено ${res.updated}.`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const saveAndTestKosync = async (testOnly: boolean) => {
    setKosyncStatus("Проверка…");
    try {
      const saved = await saveKoSyncConfig(kosync);
      setKosync(saved);
      if (testOnly || saved.enabled) {
        const res = await koSyncAdapter.testConnection(saved);
        setKosyncStatus(`Подключено (HTTP ${res.status})`);
      } else {
        setKosyncStatus("Настройки KOSync сохранены (выключено).");
      }
    } catch (err) {
      setKosyncStatus(err instanceof Error ? err.message : String(err));
    }
  };

  const syncFirstBookKosync = async () => {
    const firstBook = booksSignal.value.find((b) => !b.trashed);
    if (!firstBook) {
      setKosyncStatus("Нет книг для синхронизации.");
      return;
    }
    setKosyncStatus("Синхронизация прогресса…");
    try {
      const saved = await saveKoSyncConfig({ ...kosync, enabled: true });
      setKosync(saved);
      const blob = await adapterSignal.value.getOriginalBlob(firstBook.id);
      const docHash = blob ? await computeKoreaderPartialMd5(blob) : firstBook.sha256.slice(0, 32);
      await koSyncAdapter.pushProgress(saved, {
        document: docHash,
        progress: JSON.stringify(firstBook.location || { page: firstBook.position }),
        percentage: firstBook.progress || 0,
      });
      setKosyncStatus(`Прогресс «${firstBook.title}» отправлен (MD5 ${docHash.slice(0, 8)}…).`);
    } catch (err) {
      setKosyncStatus(err instanceof Error ? err.message : String(err));
    }
  };

  const saveAndTestByoc = async (action: "save" | "test" | "push") => {
    setByocStatus("Выполняю…");
    try {
      const saved = await saveByocSyncConfig(byoc);
      setByoc(saved);
      if (action === "test") {
        const res = await webDavS3Adapter.testConnection(saved);
        setByocStatus(`Соединение успешно (HTTP ${res.status}).`);
      } else if (action === "push") {
        const enabledCfg = await saveByocSyncConfig({ ...saved, enabled: true });
        setByoc(enabledCfg);
        const annResp = await adapterSignal.value.apiJson<{ marks?: unknown[] }>("/api/reader/annotations");
        const pushed = await webDavS3Adapter.pushMetadataSnapshot(enabledCfg, {
          books: booksSignal.value,
          annotations: annResp.marks || [],
        });
        setByocStatus(`Снимок загружен (${pushed.bytes} байт).`);
      } else {
        setByocStatus("Настройки BYOC сохранены.");
      }
    } catch (err) {
      setByocStatus(err instanceof Error ? err.message : String(err));
    }
  };

  const langEntries = Object.entries(BOOKBRIDGE_CONFIG.languages);

  return (
    <div class="pb-[calc(6.5rem+env(safe-area-inset-bottom,0px))] lg:pb-10">
      <header
        class="sticky top-0 z-20 glass-bar px-4 lg:px-8 pt-[max(0.65rem,env(safe-area-inset-top,0px))] pb-2.5 border-b flex items-center justify-between gap-2"
        style={{ borderColor: "var(--color-border)" }}
      >
        <h1 class="m-0 text-[20px] sm:text-2xl font-bold tracking-tight leading-none whitespace-nowrap shrink-0">Настройки</h1>
        <span class="text-xs font-medium truncate text-right min-w-0" style={{ color: "var(--color-muted)" }}>
          {usage.label}
        </span>
      </header>

      <div class="max-w-3xl mx-auto px-4 lg:px-8 pt-4 space-y-5">
        {/* Profile, Account & Storage (single Profile location — no duplicates in header) */}
        <section
          id="settingsProfileCard"
          class="p-4 sm:p-5 rounded-[var(--radius-lg)] border space-y-3"
          style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
        >
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-3 min-w-0">
              <div
                class="w-11 h-11 rounded-full flex items-center justify-center text-sm font-bold shrink-0"
                style={{ background: "var(--color-primary)", color: "var(--color-on-primary)" }}
                aria-hidden="true"
              >
                {user?.name
                  ? user.name
                      .trim()
                      .split(/\s+/)
                      .slice(0, 2)
                      .map((w) => w[0]?.toUpperCase() || "")
                      .join("")
                  : "Г"}
              </div>
              <div class="min-w-0">
                <h2 class="m-0 text-base font-bold truncate">
                  {mode === "cloud" && user ? user.name : "Профиль и хранилище"}
                </h2>
                {mode === "cloud" && user && (
                  <div class="text-xs truncate" style={{ color: "var(--color-muted)" }}>
                    {user.email}
                  </div>
                )}
              </div>
            </div>
            <span
              class="px-2.5 py-0.5 rounded-full text-[11px] font-semibold shrink-0"
              style={{
                background: mode === "cloud" ? "color-mix(in srgb, var(--color-success) 12%, transparent)" : "var(--color-primary-soft)",
                color: mode === "cloud" ? "var(--color-success)" : "var(--color-primary-text)",
              }}
            >
              {mode === "cloud" ? "Облако" : "На устройстве"}
            </span>
          </div>

          {mode === "cloud" && user ? (
            <>
              <OfflineCopies owner={user.id} />
              <div class="space-y-1">
                <div
                  class="h-2 rounded-full overflow-hidden border"
                  style={{ background: "var(--color-surface-subtle)", borderColor: "var(--color-border)" }}
                >
                  <div class="h-full" style={{ width: `${pct}%`, background: "var(--color-primary)" }} />
                </div>
                <div class="text-xs" style={{ color: "var(--color-muted)" }}>
                  Использовано {formatFileSize(usage.usedBytes, { empty: "0 МБ", minUnit: "MB" })} из {formatFileSize(usage.quotaBytes, { empty: "0 МБ", minUnit: "MB" })} ({pct}%)
                </div>
              </div>
              {migratableLocalBooksSignal.value > 0 && (
                <div
                  class="p-3 rounded-[var(--radius-md)] border flex flex-wrap items-center justify-between gap-2"
                  style={{ background: "var(--color-background)", borderColor: "var(--color-border)" }}
                >
                  <div class="text-xs" style={{ color: "var(--color-muted)" }}>
                    {migratingSignal.value || `Локальных книг на устройстве: ${migratableLocalBooksSignal.value}`}
                  </div>
                  <button
                    type="button"
                    disabled={Boolean(migratingSignal.value)}
                    class="bb-pill-btn bb-pill-btn-primary text-xs shrink-0"
                    onClick={() => void migrateLocalBooksToCloud()}
                  >
                    {migratingSignal.value ? "Перенос…" : "Перенести в облако"}
                  </button>
                </div>
              )}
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
                Занято локально: {formatFileSize(usage.usedBytes, { empty: "0 МБ", minUnit: "MB" })}
              </div>
              <div class="pt-1 flex flex-wrap gap-2">
                <a href="/cabinet" class="bb-pill-btn bb-pill-btn-primary no-underline">
                  Войти или создать аккаунт
                </a>
              </div>
            </>
          )}
        </section>

        {/* Appearance — single 1-tap theme switcher outside the reader */}
        <section
          id="settingsAppearanceCard"
          class="p-4 sm:p-5 rounded-[var(--radius-lg)] border space-y-3"
          style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
        >
          <h2 class="m-0 text-base font-bold">Оформление чтения и темы</h2>
          <div id="settingsThemePicker" class="flex flex-wrap gap-1.5" role="group" aria-label="Выбор темы">
            {themes.map((t) => (
              <button
                key={t.id}
                type="button"
                class="bb-chip"
                data-settings-theme={t.id}
                aria-pressed={themeId === t.id}
                onClick={() => void applyThemeImmediate(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>
          <label class="block space-y-1 max-w-sm">
            <span class="text-xs font-semibold" style={{ color: "var(--color-muted)" }}>
              Шрифт книги
            </span>
            <select
              id="prefFont"
              class="bb-field-select"
              value={fontId}
              onChange={(e) => void applyFontImmediate((e.target as HTMLSelectElement).value)}
            >
              {fonts.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.label}
                </option>
              ))}
            </select>
          </label>
          <ReaderToggle id="prefQuickTranslate" title={quick.label} hint={quick.hint}
            checked={quickTranslate} onChange={toggleQuickTranslate} />
          <ReaderToggle id="prefFootnoteDrawer" title={footnotesAddon!.labels.toggle}
            hint={footnotesAddon!.labels.drawer_hint} checked={footnoteDrawer} onChange={toggleFootnoteDrawer} />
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
                    placeholder={BOOKBRIDGE_CONFIG.translation.cloud.compatible_model}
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

        {/* Open Interoperability Exports & Imports (Zero Lock-In) */}
        <section
          class="p-4 sm:p-5 rounded-[var(--radius-lg)] border space-y-3"
          style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
        >
          <h2 class="m-0 text-base font-bold">Экспорт и открытые форматы</h2>
          <p class="m-0 text-xs leading-relaxed" style={{ color: "var(--color-muted)" }}>
            Ваши заметки и карточки принадлежат только вам: выгружайте их в W3C Web Annotation JSON-LD, Markdown (Obsidian / Logseq / Notion) и Anki TSV.
          </p>
          <input
            ref={ankiInputRef}
            id="ankiImportInput"
            type="file"
            accept=".tsv,.txt,text/tab-separated-values,text/plain"
            class="hidden"
            onChange={(e) => {
              const input = e.target as HTMLInputElement;
              const f = input.files?.[0];
              input.value = "";
              if (f) void importAnkiFile(f);
            }}
          />
          <div class="flex flex-wrap gap-2">
            <button
              type="button"
              id="exportW3cBtn"
              class="bb-pill-btn"
              onClick={() => void downloadApiExport("/api/reader/annotations/export?format=w3c", "bookbridge-annotations.jsonld")}
            >
              Заметки W3C JSON-LD
            </button>
            <button
              type="button"
              id="exportMarkdownBtn"
              class="bb-pill-btn"
              onClick={() => void downloadApiExport("/api/reader/annotations/export?format=markdown", "bookbridge-annotations.md")}
            >
              Markdown (Obsidian)
            </button>
            <button
              type="button"
              id="exportAnkiBtn"
              class="bb-pill-btn"
              onClick={() => void downloadApiExport("/api/trainer/export?format=anki", "bookbridge-anki.tsv")}
            >
              Колода Anki TSV
            </button>
            <button
              type="button"
              id="importAnkiBtn"
              class="bb-pill-btn"
              onClick={() => ankiInputRef.current?.click()}
            >
              Импорт Anki TSV
            </button>
            <button
              type="button"
              id="exportSafeConfigBtn"
              class="bb-pill-btn"
              onClick={exportSafeConfigSnapshot}
            >
              Конфиг без секретов
            </button>
          </div>
        </section>

        {/* Open Sync Protocols: KOReader Sync (KOSync) & WebDAV / S3 (BYOC) */}
        <section
          class="p-4 sm:p-5 rounded-[var(--radius-lg)] border space-y-4"
          style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
        >
          <h2 class="m-0 text-base font-bold">Открытая синхронизация (KOSync · WebDAV / S3)</h2>
          <p class="m-0 text-xs leading-relaxed" style={{ color: "var(--color-muted)" }}>
            Необязательные адаптеры для e-ink ридеров KOReader (Kindle/Kobo/Onyx) и вашего собственного облака Nextcloud / Synology / S3. Только HTTPS.
          </p>

          <details class="rounded-[var(--radius-md)] border p-3 space-y-2.5" style={{ borderColor: "var(--color-border)" }}>
            <summary class="text-sm font-semibold cursor-pointer">KOReader Sync (KOSync)</summary>
            <label class="flex items-center gap-2 text-xs cursor-pointer pt-1">
              <input
                id="kosyncEnabled"
                type="checkbox"
                checked={kosync.enabled}
                onChange={(e) => setKosync({ ...kosync, enabled: (e.target as HTMLInputElement).checked })}
              />
              <span>Включить синхронизацию прогресса KOSync</span>
            </label>
            <div class="grid sm:grid-cols-2 gap-2.5">
              <input
                id="kosyncUrl"
                type="url"
                class="bb-field-input"
                placeholder="https://kosync.example.com"
                value={kosync.serverUrl}
                onInput={(e) => setKosync({ ...kosync, serverUrl: (e.target as HTMLInputElement).value })}
              />
              <input
                id="kosyncUser"
                type="text"
                class="bb-field-input"
                placeholder="Имя пользователя"
                value={kosync.username}
                onInput={(e) => setKosync({ ...kosync, username: (e.target as HTMLInputElement).value })}
              />
              <input
                id="kosyncPass"
                type="password"
                class="bb-field-input"
                placeholder="Пароль KOSync"
                value={kosync.password || ""}
                onInput={(e) => setKosync({ ...kosync, password: (e.target as HTMLInputElement).value })}
              />
              <input
                id="kosyncDevice"
                type="text"
                class="bb-field-input"
                placeholder="Название устройства"
                value={kosync.deviceName}
                onInput={(e) => setKosync({ ...kosync, deviceName: (e.target as HTMLInputElement).value })}
              />
            </div>
            <div class="flex flex-wrap gap-2">
              <button type="button" id="kosyncTestBtn" class="bb-pill-btn" onClick={() => void saveAndTestKosync(true)}>
                Проверить KOSync
              </button>
              <button type="button" id="kosyncSyncBtn" class="bb-pill-btn bb-pill-btn-soft" onClick={() => void syncFirstBookKosync()}>
                Отправить прогресс
              </button>
            </div>
            {kosyncStatus && (
              <p class="m-0 text-xs" style={{ color: "var(--color-muted)" }}>
                {kosyncStatus}
              </p>
            )}
          </details>

          <details class="rounded-[var(--radius-md)] border p-3 space-y-2.5" style={{ borderColor: "var(--color-border)" }}>
            <summary class="text-sm font-semibold cursor-pointer">WebDAV / S3 (BYOC хранилище)</summary>
            <label class="flex items-center gap-2 text-xs cursor-pointer pt-1">
              <input
                id="byocEnabled"
                type="checkbox"
                checked={byoc.enabled}
                onChange={(e) => setByoc({ ...byoc, enabled: (e.target as HTMLInputElement).checked })}
              />
              <span>Включить синхронизацию библиотеки в свой WebDAV / S3</span>
            </label>
            <div class="grid sm:grid-cols-2 gap-2.5">
              <select
                id="byocKind"
                class="bb-field-select"
                value={byoc.kind}
                onChange={(e) => setByoc({ ...byoc, kind: (e.target as HTMLSelectElement).value as "webdav" | "s3" })}
              >
                <option value="webdav">WebDAV (Nextcloud / Synology / Hetzner)</option>
                <option value="s3">S3-совместимый HTTPS-бакет</option>
              </select>
              <input
                id="byocFolder"
                type="text"
                class="bb-field-input"
                placeholder="Папка (BookBridge)"
                value={byoc.remoteFolder}
                onInput={(e) => setByoc({ ...byoc, remoteFolder: (e.target as HTMLInputElement).value })}
              />
              <input
                id="byocUrl"
                type="url"
                class="bb-field-input sm:col-span-2"
                placeholder="https://cloud.example.com/remote.php/dav/files/user"
                value={byoc.endpointUrl}
                onInput={(e) => setByoc({ ...byoc, endpointUrl: (e.target as HTMLInputElement).value })}
              />
              <input
                id="byocUser"
                type="text"
                class="bb-field-input"
                placeholder="Логин / Access Key"
                value={byoc.username}
                onInput={(e) => setByoc({ ...byoc, username: (e.target as HTMLInputElement).value })}
              />
              <input
                id="byocSecret"
                type="password"
                class="bb-field-input"
                placeholder="Пароль / Токен (не экспортируется)"
                value={byoc.secret || ""}
                onInput={(e) => setByoc({ ...byoc, secret: (e.target as HTMLInputElement).value })}
              />
            </div>
            <div class="flex flex-wrap gap-2">
              <button type="button" id="byocTestBtn" class="bb-pill-btn" onClick={() => void saveAndTestByoc("test")}>
                Проверить WebDAV/S3
              </button>
              <button type="button" id="byocPushBtn" class="bb-pill-btn bb-pill-btn-soft" onClick={() => void saveAndTestByoc("push")}>
                Синхронизировать снимок
              </button>
            </div>
            {byocStatus && (
              <p class="m-0 text-xs" style={{ color: "var(--color-muted)" }}>
                {byocStatus}
              </p>
            )}
          </details>
        </section>

        {/* Extensions & Notes & Open Source AGPL-3.0 */}
        <section
          class="p-4 sm:p-5 rounded-[var(--radius-lg)] border space-y-3"
          style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
        >
          <h2 class="m-0 text-base font-bold">Заметки, плагины и исходный код</h2>
          <div class="flex flex-wrap gap-2">
            <button
              type="button"
              id="openAllAnnotations"
              class="bb-pill-btn"
              onClick={() => void openAllAnnotationsModal().catch((e) => showToast(e instanceof Error ? e.message : String(e)))}
            >
              Все заметки и пометки
            </button>
            <button
              type="button"
              id="openCustomPluginsBtn"
              class="bb-pill-btn"
              onClick={() => setCustomPluginsOpen(true)}
            >
              Пользовательские плагины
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
      <CustomPluginsModal open={customPluginsOpen} onClose={() => setCustomPluginsOpen(false)} />
    </div>
  );
}

function ReaderToggle(props: {
  id: string;
  title: string;
  hint: string;
  checked: boolean;
  onChange: (enabled: boolean) => void;
}) {
  return (
    <label class="flex items-center justify-between gap-3 pt-3 mt-1 border-t cursor-pointer" style={{ borderColor: "var(--color-border)" }}>
      <div class="min-w-0">
        <div class="text-sm font-semibold">{props.title}</div>
        <div class="text-xs" style={{ color: "var(--color-muted)" }}>{props.hint}</div>
      </div>
      <input id={props.id} type="checkbox" checked={props.checked}
        onChange={e => props.onChange(e.currentTarget.checked)} />
    </label>
  );
}
