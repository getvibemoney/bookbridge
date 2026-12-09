// BYOC (Bring Your Own Cloud) StorageAdapter for WebDAV (Nextcloud/Synology/Hetzner) and S3-compatible HTTPS buckets.
// Strict HTTPS URL validation; secrets stay local in IndexedDB and are never exported in config snapshots.

import { STORES, idbGet, idbPut } from "../storage/local-db";
import type { BookRecord } from "../storage/types";
import { validateHttpsSyncUrl } from "./url-validation";

export type ByocKind = "webdav" | "s3";

export interface ByocSyncConfig {
  enabled: boolean;
  kind: ByocKind;
  endpointUrl: string;
  username: string;
  secret?: string;
  remoteFolder: string;
}

const KV_KEY = "sync_byoc";

export async function getByocSyncConfig(): Promise<ByocSyncConfig> {
  const saved = await idbGet<Partial<ByocSyncConfig>>(STORES.KV, KV_KEY).catch(() => null);
  return {
    enabled: Boolean(saved?.enabled),
    kind: saved?.kind === "s3" ? "s3" : "webdav",
    endpointUrl: saved?.endpointUrl || "",
    username: saved?.username || "",
    secret: saved?.secret || "",
    remoteFolder: saved?.remoteFolder || "BookBridge",
  };
}

export async function saveByocSyncConfig(next: ByocSyncConfig): Promise<ByocSyncConfig> {
  if (next.enabled || next.endpointUrl.trim()) {
    const check = validateHttpsSyncUrl(next.endpointUrl);
    if (!check.ok) throw new Error(check.error);
    next = {
      ...next,
      endpointUrl: check.normalized,
      remoteFolder: (next.remoteFolder || "BookBridge").replace(/^\/+|\/+$/g, "").replace(/\.\./g, ""),
    };
  }
  await idbPut(STORES.KV, next, KV_KEY);
  return next;
}

export class WebDavS3SyncAdapter {
  private buildBaseUrl(cfg: ByocSyncConfig): string {
    const check = validateHttpsSyncUrl(cfg.endpointUrl);
    if (!check.ok) throw new Error(check.error);
    const folder = (cfg.remoteFolder || "BookBridge").replace(/^\/+|\/+$/g, "").replace(/\.\./g, "");
    return folder ? `${check.normalized}/${encodeURIComponent(folder).replace(/%2F/g, "/")}` : check.normalized;
  }

  private headers(cfg: ByocSyncConfig, extra?: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = { ...(extra || {}) };
    if (cfg.kind === "webdav" && cfg.username.trim()) {
      const token = btoa(unescape(encodeURIComponent(`${cfg.username.trim()}:${cfg.secret || ""}`)));
      out.authorization = `Basic ${token}`;
    } else if (cfg.kind === "s3" && cfg.secret) {
      out.authorization = `Bearer ${cfg.secret}`;
    }
    return out;
  }

  async testConnection(cfg: ByocSyncConfig): Promise<{ ok: boolean; status: number }> {
    const base = this.buildBaseUrl(cfg);
    if (cfg.kind === "webdav") {
      const resp = await fetch(base, {
        method: "PROPFIND",
        headers: this.headers(cfg, { depth: "0" }),
        credentials: "omit",
        signal: AbortSignal.timeout(15_000),
      });
      if (resp.status === 404) {
        const mk = await fetch(base, {
          method: "MKCOL",
          headers: this.headers(cfg),
          credentials: "omit",
          signal: AbortSignal.timeout(15_000),
        });
        if (!mk.ok && mk.status !== 405) throw new Error(`WebDAV MKCOL ошибка: HTTP ${mk.status}`);
        return { ok: true, status: mk.status };
      }
      if (!resp.ok && resp.status !== 207) {
        throw new Error(`WebDAV ответил ошибкой HTTP ${resp.status}`);
      }
      return { ok: true, status: resp.status };
    }

    const resp = await fetch(`${base}/bookbridge-sync.json`, {
      method: "HEAD",
      headers: this.headers(cfg),
      credentials: "omit",
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok && resp.status !== 404) {
      throw new Error(`S3 endpoint ответил ошибкой HTTP ${resp.status}`);
    }
    return { ok: true, status: resp.status };
  }

  async pushMetadataSnapshot(
    cfg: ByocSyncConfig,
    payload: { books: BookRecord[]; annotations: unknown[] },
  ): Promise<{ bytes: number; url: string }> {
    if (!cfg.enabled) throw new Error("Синхронизация WebDAV/S3 выключена.");
    const base = this.buildBaseUrl(cfg);
    const targetUrl = `${base}/bookbridge-sync.json`;
    const body = JSON.stringify(
      {
        schema: "bookbridge.byoc.v1",
        updatedAt: new Date().toISOString(),
        books: payload.books.map((b) => ({
          id: b.id,
          sha256: b.sha256,
          title: b.title,
          author: b.author,
          format: b.format,
          progress: b.progress,
          position: b.position,
          location: b.location,
        })),
        annotations: payload.annotations,
      },
      null,
      2,
    );
    const resp = await fetch(targetUrl, {
      method: "PUT",
      headers: this.headers(cfg, { "content-type": "application/json; charset=utf-8" }),
      credentials: "omit",
      signal: AbortSignal.timeout(20_000),
      body,
    });
    if (!resp.ok) {
      throw new Error(`Не удалось загрузить снимок в BYOC: HTTP ${resp.status}`);
    }
    return { bytes: body.length, url: targetUrl };
  }

  async pullMetadataSnapshot(
    cfg: ByocSyncConfig,
  ): Promise<{ books: Partial<BookRecord>[]; annotations: unknown[] } | null> {
    if (!cfg.enabled) return null;
    const base = this.buildBaseUrl(cfg);
    const resp = await fetch(`${base}/bookbridge-sync.json`, {
      method: "GET",
      headers: this.headers(cfg),
      credentials: "omit",
      signal: AbortSignal.timeout(20_000),
    });
    if (resp.status === 404) return null;
    if (!resp.ok) {
      throw new Error(`Ошибка чтения BYOC-снимка: HTTP ${resp.status}`);
    }
    return (await resp.json()) as { books: Partial<BookRecord>[]; annotations: unknown[] };
  }
}

export const webDavS3Adapter = new WebDavS3SyncAdapter();
