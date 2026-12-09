// Versioned IndexedDB persistence for installed custom plugins & their scoped state.
// Disabling/re-enabling a plugin preserves its versioned data cleanly.

import { STORES, idbGet, idbPut } from "../adapters/storage/local-db";
import type { InstalledPluginRecord, PluginManifest } from "./types";

const REGISTRY_KEY = "bb_plugins_registry";

function dataKey(pluginId: string, version: string): string {
  const major = version.split(".")[0] || "1";
  return `bb_plugin_data:${pluginId}:v${major}`;
}

export async function listInstalledPlugins(): Promise<InstalledPluginRecord[]> {
  const list = await idbGet<InstalledPluginRecord[]>(STORES.KV, REGISTRY_KEY).catch(() => null);
  return Array.isArray(list) ? list : [];
}

async function saveRegistry(records: InstalledPluginRecord[]): Promise<void> {
  await idbPut(STORES.KV, records, REGISTRY_KEY);
}

export async function installOrUpdatePlugin(
  manifest: PluginManifest,
  manifestUrl: string,
  enabled = true,
): Promise<InstalledPluginRecord[]> {
  const list = await listInstalledPlugins();
  const now = Date.now();
  const idx = list.findIndex((r) => r.manifest.id === manifest.id);
  const rec: InstalledPluginRecord = {
    manifest,
    manifestUrl,
    enabled,
    consentedAt: now,
    installedAt: idx >= 0 ? list[idx].installedAt : now,
  };
  const next = idx >= 0 ? list.map((r, i) => (i === idx ? rec : r)) : [...list, rec];
  await saveRegistry(next);
  return next;
}

export async function setPluginEnabled(pluginId: string, enabled: boolean): Promise<InstalledPluginRecord[]> {
  const list = await listInstalledPlugins();
  const next = list.map((r) => (r.manifest.id === pluginId ? { ...r, enabled } : r));
  await saveRegistry(next);
  return next;
}

export async function uninstallPlugin(pluginId: string): Promise<InstalledPluginRecord[]> {
  const list = await listInstalledPlugins();
  const next = list.filter((r) => r.manifest.id !== pluginId);
  await saveRegistry(next);
  return next;
}

export async function readPluginStateBucket(pluginId: string, version: string): Promise<Record<string, unknown>> {
  const data = await idbGet<Record<string, unknown>>(STORES.KV, dataKey(pluginId, version)).catch(() => null);
  return data && typeof data === "object" && !Array.isArray(data) ? data : {};
}

export async function writePluginStateBucket(
  pluginId: string,
  version: string,
  bucket: Record<string, unknown>,
): Promise<void> {
  await idbPut(STORES.KV, bucket, dataKey(pluginId, version));
}
