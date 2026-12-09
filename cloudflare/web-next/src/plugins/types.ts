// Universal Plugin SDK contract & strict manifest validation.

import { validateHttpsSyncUrl } from "../adapters/sync/url-validation";

export type PluginPermission = "network:https" | "library:import" | "storage:scoped" | "ui:panel";

export const ALLOWED_PLUGIN_PERMISSIONS: ReadonlySet<PluginPermission> = new Set([
  "network:https",
  "library:import",
  "storage:scoped",
  "ui:panel",
]);

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  apiVersion: number;
  description: string;
  author: string;
  license: string;
  entrypoint: string;
  permissions: readonly PluginPermission[];
  warning?: string;
  homepage?: string;
}

export interface InstalledPluginRecord {
  manifest: PluginManifest;
  manifestUrl: string;
  enabled: boolean;
  consentedAt: number;
  installedAt: number;
}

export interface PluginContext {
  readonly manifest: Readonly<PluginManifest>;
  storage: {
    get<T = unknown>(key: string): Promise<T | null>;
    set(key: string, value: unknown): Promise<void>;
    remove(key: string): Promise<void>;
    keys(): Promise<string[]>;
  };
  importBook(file: File, meta?: { title?: string; author?: string }): Promise<{ id: string; title: string }>;
  fetchExternal(url: string, init?: RequestInit & { allowPrivateHost?: boolean }): Promise<Response>;
  notify(message: string): void;
}

export interface BookBridgePluginModule {
  mount(container: HTMLElement, ctx: PluginContext): void | (() => void) | Promise<void | (() => void)>;
}

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{2,48}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export function resolvePluginEntrypoint(rawEntrypoint: string, manifestUrl?: string): string {
  const trimmed = (rawEntrypoint || "").trim();
  if (!trimmed) throw new Error("Не указан entrypoint плагина.");
  if (/^(javascript|data|vbscript|file):/i.test(trimmed)) {
    throw new Error("Небезопасная схема entrypoint.");
  }
  const base =
    manifestUrl && typeof window !== "undefined"
      ? new URL(manifestUrl, window.location.origin)
      : typeof window !== "undefined"
        ? new URL(window.location.origin)
        : new URL("https://book.33startups.com");
  const resolved = new URL(trimmed, base);
  if (typeof window !== "undefined" && resolved.origin === window.location.origin) {
    if (!resolved.pathname.startsWith("/community-plugins/") || !resolved.pathname.endsWith(".mjs")) {
      throw new Error("Локальный entrypoint допустим только внутри /community-plugins/*.mjs.");
    }
    return resolved.pathname + resolved.search;
  }
  const check = validateHttpsSyncUrl(resolved.toString());
  if (!check.ok) throw new Error(`Entrypoint плагина: ${check.error}`);
  return check.url.toString();
}

export function validatePluginManifest(raw: unknown, manifestUrl?: string): PluginManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Манифест плагина должен быть JSON-объектом.");
  }
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  if (!PLUGIN_ID_RE.test(id)) {
    throw new Error("Некорректный id плагина (допустимы a-z, 0-9, дефис, 3–49 символов).");
  }
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  if (!name || name.length > 80) throw new Error("Некорректное название плагина.");
  const version = typeof obj.version === "string" ? obj.version.trim() : "";
  if (!SEMVER_RE.test(version)) throw new Error("Версия плагина должна быть в формате SemVer (например 1.0.0).");
  if (obj.apiVersion !== 1) throw new Error("Неподдерживаемая apiVersion (ожидается 1).");
  const description = typeof obj.description === "string" ? obj.description.trim().slice(0, 400) : "";
  const author = typeof obj.author === "string" ? obj.author.trim().slice(0, 100) : "Community";
  const license = typeof obj.license === "string" ? obj.license.trim().slice(0, 40) : "AGPL-3.0";

  if (!Array.isArray(obj.permissions) || obj.permissions.length === 0) {
    throw new Error("Плагин должен явно объявить permissions.");
  }
  const perms: PluginPermission[] = [];
  for (const p of obj.permissions) {
    if (typeof p !== "string" || !ALLOWED_PLUGIN_PERMISSIONS.has(p as PluginPermission)) {
      throw new Error(`Запрещённое или неизвестное разрешение плагина: ${String(p)}`);
    }
    if (!perms.includes(p as PluginPermission)) perms.push(p as PluginPermission);
  }

  const entrypoint = resolvePluginEntrypoint(String(obj.entrypoint || ""), manifestUrl);
  const warning = typeof obj.warning === "string" ? obj.warning.trim().slice(0, 400) : undefined;
  const homepage =
    typeof obj.homepage === "string" && obj.homepage.startsWith("https://") ? obj.homepage.trim() : undefined;

  return {
    id,
    name,
    version,
    apiVersion: 1,
    description,
    author,
    license,
    entrypoint,
    permissions: perms,
    ...(warning ? { warning } : {}),
    ...(homepage ? { homepage } : {}),
  };
}
