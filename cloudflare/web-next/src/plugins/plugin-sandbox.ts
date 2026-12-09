// Isolated PluginContext sandbox:
// - Scoped versioned IndexedDB storage (survives disable/enable)
// - No access to cookies, BookBridge auth tokens, or user BYOK API keys
// - Strict network timeout (15s), credentials: "omit", and same-origin /api/* blocking

import { validateHttpsSyncUrl } from "../adapters/sync/url-validation";
import { adapterSignal, refreshBooks, showToast } from "../state/store";
import { readPluginStateBucket, writePluginStateBucket } from "./plugin-store";
import type { PluginContext, PluginManifest } from "./types";

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_STATE_KEYS = 200;

export function createPluginContext(manifest: PluginManifest): PluginContext {
  const hasPerm = (perm: PluginManifest["permissions"][number]) => manifest.permissions.includes(perm);
  const frozenManifest = Object.freeze({
    ...manifest,
    permissions: Object.freeze([...manifest.permissions]),
  });

  return {
    manifest: frozenManifest,
    storage: {
      async get<T = unknown>(key: string): Promise<T | null> {
        if (!hasPerm("storage:scoped")) throw new Error("Плагин не имеет разрешения storage:scoped.");
        const bucket = await readPluginStateBucket(manifest.id, manifest.version);
        return Object.hasOwn(bucket, key) ? (bucket[key] as T) : null;
      },
      async set(key: string, value: unknown): Promise<void> {
        if (!hasPerm("storage:scoped")) throw new Error("Плагин не имеет разрешения storage:scoped.");
        const cleanKey = String(key || "").slice(0, 120);
        if (!cleanKey) throw new Error("Пустой ключ хранилища.");
        const bucket = await readPluginStateBucket(manifest.id, manifest.version);
        if (!Object.hasOwn(bucket, cleanKey) && Object.keys(bucket).length >= MAX_STATE_KEYS) {
          throw new Error("Превышен лимит ключей состояния плагина.");
        }
        const safeValue = JSON.parse(JSON.stringify(value));
        await writePluginStateBucket(manifest.id, manifest.version, { ...bucket, [cleanKey]: safeValue });
      },
      async remove(key: string): Promise<void> {
        if (!hasPerm("storage:scoped")) throw new Error("Плагин не имеет разрешения storage:scoped.");
        const bucket = await readPluginStateBucket(manifest.id, manifest.version);
        if (!Object.hasOwn(bucket, key)) return;
        const next = { ...bucket };
        delete next[key];
        await writePluginStateBucket(manifest.id, manifest.version, next);
      },
      async keys(): Promise<string[]> {
        if (!hasPerm("storage:scoped")) return [];
        const bucket = await readPluginStateBucket(manifest.id, manifest.version);
        return Object.keys(bucket);
      },
    },
    async importBook(file: File, meta?: { title?: string; author?: string }) {
      if (!hasPerm("library:import")) throw new Error("Плагин не имеет разрешения library:import.");
      if (!(file instanceof File)) throw new Error("Ожидается объект File.");
      const added = await adapterSignal.value.addFile(file, meta);
      await refreshBooks({ silent: true });
      return { id: added.id, title: added.title };
    },
    async fetchExternal(rawUrl: string, init?: RequestInit & { allowPrivateHost?: boolean }): Promise<Response> {
      if (!hasPerm("network:https")) throw new Error("Плагин не имеет разрешения network:https.");
      const parsed = new URL(rawUrl, typeof window !== "undefined" ? window.location.origin : "https://book.33startups.com");

      // Never allow a community plugin to touch BookBridge's authenticated backend API or leak session cookies.
      if (typeof window !== "undefined" && parsed.origin === window.location.origin) {
        if (parsed.pathname.startsWith("/api/") || parsed.pathname === "/cabinet") {
          throw new Error("Изоляция безопасности: доступ к внутренним API BookBridge запрещён для плагинов.");
        }
      }

      if (!init?.allowPrivateHost) {
        const check = validateHttpsSyncUrl(parsed.toString());
        if (!check.ok) throw new Error(check.error);
      } else if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error("Поддерживаются только HTTP/HTTPS протоколы.");
      }

      const headers = new Headers(init?.headers || {});
      headers.delete("cookie");
      headers.delete("x-turnstile-token");

      return fetch(parsed.toString(), {
        method: init?.method || "GET",
        headers,
        body: init?.body,
        credentials: "omit",
        signal: init?.signal || AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    },
    notify(message: string) {
      showToast(String(message || "").slice(0, 200));
    },
  };
}
