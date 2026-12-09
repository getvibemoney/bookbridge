// Strict HTTPS URL validator & secret redactor for open sync adapters (KOSync, WebDAV/S3).

const BLOCKED_HOSTS = new Set(["localhost", "metadata", "metadata.google.internal", "instance-data"]);
const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".lan"];
const SECRET_KEY_RE = /(pass(?:word)?|secret|token|api_?key|auth(?:orization)?|credential|x_auth_key)/i;

function isPrivateIpv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const octets = m.slice(1).map((n) => Number(n));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

function isBlockedIpv6(host: string): boolean {
  const h = host.toLowerCase();
  if (!/^[23][0-9a-f]{0,3}:/.test(h)) return true;
  if (h.startsWith("2001:db8:") || h.startsWith("2001:0db8:") || h.startsWith("2002:")) return true;
  return false;
}

export function validateHttpsSyncUrl(raw: string): { ok: true; url: URL; normalized: string } | { ok: false; error: string } {
  const trimmed = (raw || "").trim();
  if (!trimmed || trimmed.length > 2048) {
    return { ok: false, error: "Укажите корректный HTTPS-адрес сервера." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Некорректный формат URL." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, error: "Разрешены только защищённые HTTPS-адреса (https://)." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Не указывайте логин или пароль прямо в URL." };
  }
  const rawHost = parsed.hostname.toLowerCase().replace(/\.$/, "");
  const isBracketed = parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]");
  const host = isBracketed ? rawHost.slice(1, -1) : rawHost;
  if (!host) {
    return { ok: false, error: "Отсутствует имя хоста." };
  }
  if (isBracketed || host.includes(":")) {
    if (isBlockedIpv6(host)) {
      return { ok: false, error: "Приватные или локальные IPv6-адреса запрещены." };
    }
    return { ok: true, url: parsed, normalized: parsed.toString().replace(/\/+$/, "") };
  }
  if (
    BLOCKED_HOSTS.has(host) ||
    BLOCKED_SUFFIXES.some((s) => host.endsWith(s)) ||
    !host.includes(".") ||
    /^\d+$/.test(host) ||
    isPrivateIpv4(host)
  ) {
    return { ok: false, error: "Локальные, внутренние или приватные IP-адреса запрещены." };
  }
  return { ok: true, url: parsed, normalized: parsed.toString().replace(/\/+$/, "") };
}

export function redactConfigSecrets<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => redactConfigSecrets(item)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(k)) continue;
      out[k] = redactConfigSecrets(v);
    }
    return out as T;
  }
  return value;
}
