import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { validateHttpsSyncUrl } from "../adapters/sync/url-validation";
import { showToast } from "../state/store";
import { createPluginContext } from "./plugin-sandbox";
import {
  installOrUpdatePlugin,
  listInstalledPlugins,
  setPluginEnabled,
  uninstallPlugin,
} from "./plugin-store";
import {
  validatePluginManifest,
  type BookBridgePluginModule,
  type InstalledPluginRecord,
  type PluginManifest,
} from "./types";

interface RegistryItem {
  id: string;
  name: string;
  description: string;
  manifestUrl: string;
}

function resolveManifestFetchUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Укажите URL манифеста или каталога плагинов.");
  const resolved = new URL(trimmed, window.location.origin);
  if (resolved.origin === window.location.origin) {
    if (!resolved.pathname.startsWith("/community-plugins/") || !resolved.pathname.endsWith(".json")) {
      throw new Error("Локальные манифесты допустимы только в /community-plugins/*.json.");
    }
    return resolved.pathname + resolved.search;
  }
  const check = validateHttpsSyncUrl(resolved.toString());
  if (!check.ok) throw new Error(check.error);
  return check.url.toString();
}

export function CustomPluginsModal({ open, onClose }: { open: boolean; onClose: () => void }): JSX.Element | null {
  const [installed, setInstalled] = useState<InstalledPluginRecord[]>([]);
  const [manifestInput, setManifestInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [pendingConsent, setPendingConsent] = useState<{ manifest: PluginManifest; manifestUrl: string } | null>(null);
  const [consentChecked, setConsentChecked] = useState(false);
  const [registryItems, setRegistryItems] = useState<RegistryItem[]>([]);
  const [activePlugin, setActivePlugin] = useState<InstalledPluginRecord | null>(null);
  const mountRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setError("");
    void listInstalledPlugins().then(setInstalled);
  }, [open]);

  useEffect(() => {
    if (!open || !activePlugin || !activePlugin.enabled || !mountRef.current) return;
    let alive = true;
    let cleanup: void | (() => void);
    const el = mountRef.current;
    el.innerHTML = "<p class='text-xs opacity-70'>Загружаю модуль плагина…</p>";
    const ctx = createPluginContext(activePlugin.manifest);

    import(/* @vite-ignore */ activePlugin.manifest.entrypoint)
      .then((mod: BookBridgePluginModule) => {
        if (!alive) return;
        el.replaceChildren();
        return mod.mount(el, ctx);
      })
      .then((disposer) => {
        if (alive && typeof disposer === "function") cleanup = disposer;
      })
      .catch((err) => {
        if (alive) {
          el.textContent = `Ошибка плагина: ${err instanceof Error ? err.message : String(err)}`;
        }
      });

    return () => {
      alive = false;
      try {
        cleanup?.();
      } catch {
        // Ignore cleanup errors.
      }
      el.replaceChildren();
    };
  }, [open, activePlugin]);

  if (!open) return null;

  const inspectUrl = async (rawUrl: string) => {
    setError("");
    setLoading(true);
    try {
      const url = resolveManifestFetchUrl(rawUrl);
      const resp = await fetch(url, { credentials: "omit", signal: AbortSignal.timeout(15_000) });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = (await resp.json()) as { plugins?: RegistryItem[] } | Record<string, unknown>;
      if (json && typeof json === "object" && Array.isArray((json as { plugins?: unknown }).plugins)) {
        const rows = ((json as { plugins: RegistryItem[] }).plugins || []).filter(
          (p) => p && typeof p.manifestUrl === "string" && typeof p.name === "string",
        );
        setRegistryItems(rows);
        if (!rows.length) setError("Внешний реестр не содержит плагинов.");
      } else {
        const manifest = validatePluginManifest(json, url);
        setConsentChecked(false);
        setPendingConsent({ manifest, manifestUrl: url });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const confirmConsent = async () => {
    if (!pendingConsent || !consentChecked) return;
    const next = await installOrUpdatePlugin(pendingConsent.manifest, pendingConsent.manifestUrl, true);
    setInstalled(next);
    const added = next.find((r) => r.manifest.id === pendingConsent.manifest.id) || null;
    setPendingConsent(null);
    setConsentChecked(false);
    setManifestInput("");
    if (added) setActivePlugin(added);
    showToast(`Плагин «${pendingConsent.manifest.name}» подключён.`);
  };

  return (
    <div
      id="customPluginsModal"
      role="dialog"
      aria-modal="true"
      aria-label="Пользовательские плагины"
      class="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4"
      style={{ background: "var(--color-backdrop)" }}
    >
      <div
        class="w-full sm:max-w-2xl max-h-[90dvh] overflow-y-auto rounded-t-[var(--radius-lg)] sm:rounded-[var(--radius-lg)] border p-4 sm:p-6 space-y-4 shadow-2xl"
        style={{ background: "var(--color-surface)", borderColor: "var(--color-border)", color: "var(--color-ink)" }}
      >
        <div class="flex items-center justify-between gap-2">
          <div>
            <h2 class="m-0 text-lg font-bold">Пользовательские плагины</h2>
            <p class="m-0 text-xs mt-0.5" style={{ color: "var(--color-muted)" }}>
              Изолированная среда расширений: нет доступа к cookie, сессии и вашим API-ключам.
            </p>
          </div>
          <button
            type="button"
            id="closeCustomPluginsBtn"
            class="bb-circle-btn bb-circle-btn-subtle"
            aria-label="Закрыть"
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        {/* Manifest / External Registry URL Loader */}
        <div class="space-y-2">
          <div class="flex flex-wrap gap-2">
            <input
              id="customPluginUrlInput"
              type="url"
              class="bb-field-input flex-1 min-w-[14rem]"
              placeholder="HTTPS-ссылка на manifest.json или реестр"
              value={manifestInput}
              onInput={(e) => setManifestInput((e.target as HTMLInputElement).value)}
            />
            <button
              type="button"
              id="loadCustomPluginBtn"
              disabled={loading || !manifestInput.trim()}
              class="bb-pill-btn bb-pill-btn-primary"
              onClick={() => void inspectUrl(manifestInput)}
            >
              {loading ? "Загрузка…" : "Проверить"}
            </button>
          </div>
          {error && (
            <p class="m-0 text-xs font-medium" style={{ color: "var(--color-danger)" }}>
              {error}
            </p>
          )}
        </div>

        {/* External Registry Results (only shown if user explicitly loaded a registry JSON) */}
        {registryItems.length > 0 && !pendingConsent && (
          <div class="space-y-2 border-t pt-3" style={{ borderColor: "var(--color-border)" }}>
            <div class="text-xs font-bold" style={{ color: "var(--color-muted)" }}>
              Плагины из загруженного реестра
            </div>
            {registryItems.map((item) => (
              <div
                key={item.id}
                class="p-3 rounded-[var(--radius-md)] border flex items-center justify-between gap-3"
                style={{ borderColor: "var(--color-border)", background: "var(--color-background)" }}
              >
                <div class="min-w-0">
                  <div class="text-sm font-semibold">{item.name}</div>
                  <div class="text-xs" style={{ color: "var(--color-muted)" }}>
                    {item.description}
                  </div>
                </div>
                <button
                  type="button"
                  class="bb-pill-btn bb-pill-btn-soft shrink-0"
                  onClick={() => void inspectUrl(item.manifestUrl)}
                >
                  Установить
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Mandatory Opt-In Consent Screen */}
        {pendingConsent && (
          <div
            id="pluginOptInScreen"
            class="p-4 rounded-[var(--radius-lg)] border space-y-3"
            style={{ background: "var(--color-background)", borderColor: "var(--color-primary)" }}
          >
            <div class="flex items-start justify-between gap-2">
              <div>
                <div class="text-sm font-bold">{pendingConsent.manifest.name}</div>
                <div class="text-xs" style={{ color: "var(--color-muted)" }}>
                  ID: {pendingConsent.manifest.id} · v{pendingConsent.manifest.version} · {pendingConsent.manifest.author} · {pendingConsent.manifest.license}
                </div>
              </div>
              <button
                type="button"
                class="bb-link-btn"
                onClick={() => setPendingConsent(null)}
              >
                Отмена
              </button>
            </div>
            <p class="m-0 text-xs leading-relaxed">{pendingConsent.manifest.description}</p>
            {pendingConsent.manifest.warning && (
              <p class="m-0 text-xs font-semibold" style={{ color: "var(--color-danger)" }}>
                {pendingConsent.manifest.warning}
              </p>
            )}
            <div class="text-xs space-y-1">
              <div class="font-semibold">Запрашиваемые разрешения:</div>
              <div class="flex flex-wrap gap-1.5">
                {pendingConsent.manifest.permissions.map((perm) => (
                  <span
                    key={perm}
                    class="px-2 py-0.5 rounded-full text-[11px] font-mono"
                    style={{ background: "var(--color-surface)", border: "1px solid var(--color-border)" }}
                  >
                    {perm}
                  </span>
                ))}
              </div>
            </div>
            <label class="flex items-start gap-2 text-xs cursor-pointer">
              <input
                id="pluginConsentCheckbox"
                type="checkbox"
                checked={consentChecked}
                onChange={(e) => setConsentChecked((e.target as HTMLInputElement).checked)}
              />
              <span>
                Я даю явное согласие (Opt-In) на включение этого стороннего плагина на моём устройстве. Сервер BookBridge не проксирует и не логирует его трафик.
              </span>
            </label>
            <button
              type="button"
              id="pluginConfirmEnableBtn"
              disabled={!consentChecked}
              class="bb-pill-btn bb-pill-btn-primary"
              onClick={() => void confirmConsent()}
            >
              Подтвердить и включить
            </button>
          </div>
        )}

        {/* Installed Plugins List */}
        <div class="space-y-2 border-t pt-3" style={{ borderColor: "var(--color-border)" }}>
          <div class="text-xs font-bold" style={{ color: "var(--color-muted)" }}>
            Установленные пользовательские плагины ({installed.length})
          </div>
          {installed.length === 0 ? (
            <p class="m-0 text-xs" style={{ color: "var(--color-muted)" }}>
              Нет установленных пользовательских плагинов.
            </p>
          ) : (
            <div class="space-y-2">
              {installed.map((rec) => (
                <div
                  key={rec.manifest.id}
                  data-plugin-id={rec.manifest.id}
                  class="p-3 rounded-[var(--radius-md)] border flex flex-wrap items-center justify-between gap-2"
                  style={{ borderColor: "var(--color-border)", background: "var(--color-background)" }}
                >
                  <div class="min-w-0 flex-1">
                    <div class="text-sm font-semibold">{rec.manifest.name}</div>
                    <div class="text-xs truncate" style={{ color: "var(--color-muted)" }}>
                      v{rec.manifest.version} · {rec.enabled ? "Включён" : "Отключён"}
                    </div>
                  </div>
                  <div class="flex items-center gap-1.5">
                    {rec.enabled && (
                      <button
                        type="button"
                        class="bb-pill-btn bb-pill-btn-soft"
                        onClick={() => setActivePlugin(rec)}
                      >
                        Открыть
                      </button>
                    )}
                    <button
                      type="button"
                      class="bb-pill-btn"
                      onClick={() =>
                        void setPluginEnabled(rec.manifest.id, !rec.enabled).then((list) => {
                          setInstalled(list);
                          if (activePlugin?.manifest.id === rec.manifest.id && rec.enabled) {
                            setActivePlugin(null);
                          }
                        })
                      }
                    >
                      {rec.enabled ? "Выключить" : "Включить"}
                    </button>
                    <button
                      type="button"
                      class="bb-pill-btn"
                      style={{ color: "var(--color-danger)" }}
                      onClick={() =>
                        void uninstallPlugin(rec.manifest.id).then((list) => {
                          setInstalled(list);
                          if (activePlugin?.manifest.id === rec.manifest.id) setActivePlugin(null);
                        })
                      }
                    >
                      Удалить
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Active Isolated Plugin Mount */}
        {activePlugin && activePlugin.enabled && (
          <div
            id="activePluginPanel"
            class="p-4 rounded-[var(--radius-lg)] border space-y-2"
            style={{ borderColor: "var(--color-border)", background: "var(--color-background)" }}
          >
            <div class="flex items-center justify-between gap-2">
              <strong class="text-sm">{activePlugin.manifest.name}</strong>
              <button type="button" class="bb-link-btn" onClick={() => setActivePlugin(null)}>
                Свернуть
              </button>
            </div>
            <div ref={mountRef} />
          </div>
        )}
      </div>
    </div>
  );
}
