import type { AppEnv } from "./env";
import { createCloudflareAdapters } from "./adapters/platform";
import { csrfGuard, fail, json } from "./core/http";
import { verifyTurnstile } from "./core/turnstile";
import { getAuth, resolveAuthUser } from "./modules/auth";
import { handleAdminRoutes } from "./modules/admin";
import { CABINET_CSP, cabinetConfig, cabinetPage } from "./modules/cabinet";
import { handleWorkspaceAssets } from "./modules/workspace";
import { handleCatalogRoutes } from "./modules/catalog";
import { handleBooksRoutes } from "./modules/books";
import { handleShelvesRoutes } from "./modules/shelves";
import { handleReaderRoutes } from "./modules/reader";
import { handleAnnotationsRoutes } from "./modules/annotations";
import { handleBookmarksRoutes } from "./modules/bookmarks";
import { handleTrainerRoutes } from "./modules/trainer";
import { buildBootstrapPayload, handleSyncAndCloudRoutes } from "./modules/sync";

export { UserSyncDO } from "./do/user-sync";

const TURNSTILE_AUTH_ACTIONS: Record<string, string> = {
  "/api/auth/sign-up/email": "signup",
  "/api/auth/sign-in/email": "login",
  "/api/auth/email-otp/send-verification-otp": "otp",
  "/api/auth/email-otp/request-password-reset": "reset",
  "/api/auth/request-password-reset": "reset",
};

async function handle(request: Request, env: AppEnv, ctx: ExecutionContext | null): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (path === "/api/health" && method === "GET") {
    try {
      const platform = createCloudflareAdapters(env);
      await platform.db.prepare("SELECT 1").first();
      return json({
        ok: true,
        service: "bookbridge-cloudflare",
        runtime: platform.runtime,
        db: true,
        r2: Boolean(env.BOOKS),
        ai: Boolean(env.AI),
      });
    } catch {
      return json({ ok: false, service: "bookbridge-cloudflare", db: false }, 503);
    }
  }

  if ((path === "/cabinet" || path === "/reset-password") && (method === "GET" || method === "HEAD")) {
    let signedIn = false;
    if (path === "/cabinet" && method === "GET") {
      try {
        const authCtx = await resolveAuthUser(env, ctx, request);
        signedIn = Boolean(authCtx && !authCtx.banned);
      } catch {
        signedIn = false;
      }
    }
    return new Response(method === "HEAD" ? null : cabinetPage(signedIn), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "private, no-store",
        "vary": "Cookie, Authorization",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer",
        "strict-transport-security": "max-age=31536000; includeSubDomains",
        "permissions-policy": "camera=(), microphone=(), geolocation=()",
        "content-security-policy": CABINET_CSP,
      },
    });
  }

  if (path === "/api/cabinet/config" && method === "GET") {
    return json(cabinetConfig(env));
  }

  if (path === "/api/auth" || path.startsWith("/api/auth/")) {
    const action = method === "POST" ? TURNSTILE_AUTH_ACTIONS[path] : undefined;
    if (action && env.TURNSTILE_SECRET?.trim()) {
      const token = request.headers.get("x-turnstile-token");
      const check = await verifyTurnstile(env, token, request, action);
      if (!check.ok) {
        return fail("Проверка защиты от ботов не пройдена. Обновите страницу и повторите.", 403);
      }
    }
    const resp = await getAuth(env).handler(request);
    // Strict anti-enumeration: normalize sign-in and password reset errors so unknown emails cannot be probed.
    if (method === "POST" && path === "/api/auth/sign-in/email" && (resp.status === 400 || resp.status === 401)) {
      try {
        const body = (await resp.clone().json()) as { code?: string };
        if (body?.code === "USER_NOT_FOUND" || body?.code === "INVALID_PASSWORD" || body?.code === "INVALID_EMAIL_OR_PASSWORD") {
          return json({ code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" }, 401);
        }
      } catch {
        // Return original response if non-JSON.
      }
    }
    if (
      method === "POST" &&
      (path === "/api/auth/email-otp/request-password-reset" || path === "/api/auth/request-password-reset") &&
      (resp.status === 400 || resp.status === 404)
    ) {
      return json({ status: true }, 200);
    }
    return resp;
  }

  const assetResp = await handleWorkspaceAssets(request, env, url);
  if (assetResp) return assetResp;

  const catalogResp = await handleCatalogRoutes(request, url);
  if (catalogResp) return catalogResp;

  if (path === "/api/bootstrap" && method === "GET") {
    const authCtx = await resolveAuthUser(env, ctx, request);
    if (!authCtx) return json({ authenticated: false });
    if (authCtx.banned) return fail("Аккаунт заблокирован.", 403);
    return json(await buildBootstrapPayload(env, authCtx.userId));
  }

  const authCtx = await resolveAuthUser(env, ctx, request);
  if (!authCtx) return fail("Authentication required.", 401);
  if (authCtx.banned) return fail("Аккаунт заблокирован.", 403);

  const csrf = csrfGuard(request, env, authCtx.usedBearer);
  if (csrf) return csrf;

  const adminResp = await handleAdminRoutes(request, env, ctx, authCtx, url);
  if (adminResp) return adminResp;

  const { userId } = authCtx;
  const replayOwner = request.headers.get("x-reader-owner");
  if (replayOwner !== null && replayOwner !== userId) return fail("Account changed.", 403);

  if (path === "/api/me" && method === "GET") {
    const row = await env.DB.prepare(
      "SELECT id, name, email, email_verified AS emailVerified, image, role, storage_quota_bytes AS storageQuotaBytes, created_at AS createdAt, updated_at AS updatedAt FROM user WHERE id = ?",
    )
      .bind(userId)
      .first();
    return json({ user: row ?? null });
  }

  const handlers = [
    handleBooksRoutes,
    handleShelvesRoutes,
    handleReaderRoutes,
    handleAnnotationsRoutes,
    handleBookmarksRoutes,
    handleTrainerRoutes,
    handleSyncAndCloudRoutes,
  ];
  for (const fn of handlers) {
    const res = await fn(request, env, ctx, userId, url);
    if (res) return res;
  }

  return fail("Not found.", 404);
}

export default {
  async fetch(request: Request, env: AppEnv, ctx: ExecutionContext): Promise<Response> {
    try {
      return await handle(request, env, ctx);
    } catch (error) {
      console.error("unhandled request error", error);
      return fail("Internal error.", 500);
    }
  },
};
