// KOReader Sync (KOSync) open protocol adapter:
// - Standard KOReader partialMD5 document fingerprint
// - HTTPS-only server sync for progress & device attribution

import { STORES, idbGet, idbPut } from "../storage/local-db";
import { validateHttpsSyncUrl } from "./url-validation";

export interface KoSyncConfig {
  enabled: boolean;
  serverUrl: string;
  username: string;
  password?: string;
  deviceName: string;
}

export interface KoSyncProgress {
  document: string;
  progress: string;
  percentage: number;
  device: string;
  device_id?: string;
  timestamp?: number;
}

const KV_KEY = "sync_kosync";

// Compact RFC 1321 MD5 for KOReader partialMD5 & KOSync auth key.
const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];
const MD5_K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0);

export function md5Hex(input: string | Uint8Array): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const origLen = bytes.length;
  const paddedLen = ((origLen + 8) >> 6) * 64 + 64;
  const msg = new Uint8Array(paddedLen);
  msg.set(bytes);
  msg[origLen] = 0x80;
  const bitLen = origLen * 8;
  const view = new DataView(msg.buffer);
  view.setUint32(paddedLen - 8, bitLen >>> 0, true);
  view.setUint32(paddedLen - 4, Math.floor(bitLen / 0x100000000) >>> 0, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  for (let off = 0; off < paddedLen; off += 64) {
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let i = 0; i < 64; i++) {
      let f = 0;
      let g = 0;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const word = view.getUint32(off + g * 4, true);
      const sum = (a + f + MD5_K[i] + word) >>> 0;
      const rot = MD5_S[i];
      const nextB = (b + (((sum << rot) | (sum >>> (32 - rot))) >>> 0)) >>> 0;
      a = d;
      d = c;
      c = b;
      b = nextB;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  const out = new Uint8Array(16);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, a0, true);
  outView.setUint32(4, b0, true);
  outView.setUint32(8, c0, true);
  outView.setUint32(12, d0, true);
  return Array.from(out, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * KOReader partialMD5 algorithm:
 * Reads 1024-byte chunks at offsets 1024 << (2 * i) for i = -1..10 (offset 0, 1024, 4096, ..., 1048576).
 */
export async function computeKoreaderPartialMd5(blob: Blob): Promise<string> {
  const stepSize = 1024;
  const parts: Uint8Array[] = [];
  for (let i = -1; i <= 10; i++) {
    const offset = i < 0 ? 0 : stepSize << (2 * i);
    if (offset >= blob.size) break;
    const chunk = new Uint8Array(await blob.slice(offset, offset + stepSize).arrayBuffer());
    parts.push(chunk);
  }
  const totalLen = parts.reduce((acc, p) => acc + p.length, 0);
  const combined = new Uint8Array(totalLen);
  let pos = 0;
  for (const p of parts) {
    combined.set(p, pos);
    pos += p.length;
  }
  return md5Hex(combined);
}

export async function getKoSyncConfig(): Promise<KoSyncConfig> {
  const saved = await idbGet<Partial<KoSyncConfig>>(STORES.KV, KV_KEY).catch(() => null);
  return {
    enabled: Boolean(saved?.enabled),
    serverUrl: saved?.serverUrl || "",
    username: saved?.username || "",
    password: saved?.password || "",
    deviceName: saved?.deviceName || "BookBridge Web",
  };
}

export async function saveKoSyncConfig(next: KoSyncConfig): Promise<KoSyncConfig> {
  if (next.enabled || next.serverUrl.trim()) {
    const check = validateHttpsSyncUrl(next.serverUrl);
    if (!check.ok) throw new Error(check.error);
    next = { ...next, serverUrl: check.normalized };
  }
  await idbPut(STORES.KV, next, KV_KEY);
  return next;
}

export class KoSyncAdapter {
  private authHeaders(cfg: KoSyncConfig): Record<string, string> {
    return {
      accept: "application/vnd.koreader.v1+json",
      "content-type": "application/json",
      "x-auth-user": cfg.username.trim(),
      "x-auth-key": md5Hex(cfg.password || ""),
    };
  }

  private assertValid(cfg: KoSyncConfig): string {
    const check = validateHttpsSyncUrl(cfg.serverUrl);
    if (!check.ok) throw new Error(check.error);
    if (!cfg.username.trim()) throw new Error("Укажите имя пользователя KOSync.");
    if (!cfg.password) throw new Error("Укажите пароль KOSync.");
    return check.normalized;
  }

  async testConnection(cfg: KoSyncConfig): Promise<{ authorized: boolean; status: number }> {
    const base = this.assertValid(cfg);
    const resp = await fetch(`${base}/users/auth`, {
      method: "GET",
      headers: this.authHeaders(cfg),
      credentials: "omit",
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) {
      throw new Error(`KOSync ответил ошибкой HTTP ${resp.status}`);
    }
    return { authorized: true, status: resp.status };
  }

  async pushProgress(
    cfg: KoSyncConfig,
    payload: { document: string; progress: string; percentage: number },
  ): Promise<void> {
    if (!cfg.enabled) return;
    const base = this.assertValid(cfg);
    const resp = await fetch(`${base}/syncs/progress`, {
      method: "PUT",
      headers: this.authHeaders(cfg),
      credentials: "omit",
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        document: payload.document,
        progress: payload.progress,
        percentage: Math.max(0, Math.min(1, payload.percentage)),
        device: cfg.deviceName || "BookBridge Web",
        device_id: "bookbridge-web",
      }),
    });
    if (!resp.ok) {
      throw new Error(`KOSync push failed: HTTP ${resp.status}`);
    }
  }

  async pullProgress(cfg: KoSyncConfig, documentHash: string): Promise<KoSyncProgress | null> {
    if (!cfg.enabled) return null;
    const base = this.assertValid(cfg);
    const resp = await fetch(`${base}/syncs/progress/${encodeURIComponent(documentHash)}`, {
      method: "GET",
      headers: this.authHeaders(cfg),
      credentials: "omit",
      signal: AbortSignal.timeout(15_000),
    });
    if (resp.status === 404) return null;
    if (!resp.ok) {
      throw new Error(`KOSync pull failed: HTTP ${resp.status}`);
    }
    return (await resp.json()) as KoSyncProgress;
  }
}

export const koSyncAdapter = new KoSyncAdapter();
