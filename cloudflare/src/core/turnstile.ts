import type { AppEnv } from "../env";
import { clientIp, isLocalUrl } from "./http";

export interface TurnstileResult {
  ok: boolean;
  skipped?: boolean;
}

/**
 * Canonical server-side Turnstile verification (per turnstile-spin skill).
 * Fails closed when TURNSTILE_SECRET is configured; skips only in local dev
 * when TURNSTILE_SECRET is unset.
 */
export async function verifyTurnstile(
  env: AppEnv,
  token: string | null | undefined,
  request: Request,
  expectedAction: string,
): Promise<TurnstileResult> {
  const secret = env.TURNSTILE_SECRET?.trim();
  if (!secret) {
    if (isLocalUrl(env.BETTER_AUTH_URL)) return { ok: true, skipped: true };
    return { ok: false };
  }

  const hostnames = new Set(
    (env.TURNSTILE_HOSTNAMES ?? "")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  );
  if (typeof token !== "string" || token.length === 0 || token.length > 2048 || hostnames.size === 0) {
    return { ok: false };
  }

  let result: { success?: boolean; action?: string; hostname?: string };
  try {
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(10_000),
      body: new URLSearchParams({
        secret,
        response: token,
        remoteip: clientIp(request),
      }),
    });
    if (!r.ok) return { ok: false };
    result = (await r.json()) as { success?: boolean; action?: string; hostname?: string };
  } catch {
    return { ok: false };
  }

  const returnedHost = (result.hostname ?? "").toLowerCase();
  if (!result.success || result.action !== expectedAction || !hostnames.has(returnedHost)) {
    return { ok: false };
  }
  return { ok: true };
}
