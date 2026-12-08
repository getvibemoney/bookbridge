import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { drizzle } from "drizzle-orm/d1";
import { emailOTP } from "better-auth/plugins";
import type { AppEnv } from "../env";
import * as schema from "../db/schema";
import { deleteUserR2Prefix } from "../adapters/storage-r2";
import { isLocalUrl } from "../core/http";
import { sha256Hex } from "../core/crypto";
import { sendDeleteAccountMail, sendOtpMail, sendResetPasswordMail } from "./email";

const SESSION_TTL_SEC = 60 * 60 * 24 * 30;
const SESSION_UPDATE_AGE_SEC = 60 * 60 * 24;

export function createAuth(env: AppEnv) {
  const db = drizzle(env.DB);
  return betterAuth({
    appName: "BookBridge",
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    database: drizzleAdapter(db, {
      provider: "sqlite",
      schema,
    }),
    socialProviders:
      env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
        ? {
            google: {
              clientId: env.GOOGLE_CLIENT_ID,
              clientSecret: env.GOOGLE_CLIENT_SECRET,
              prompt: "select_account",
            },
          }
        : undefined,
    account: {
      accountLinking: { enabled: true, trustedProviders: ["google"] },
    },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 12,
      maxPasswordLength: 128,
      requireEmailVerification: env.REQUIRE_EMAIL_VERIFICATION === "true",
      disableSignUp: env.ALLOW_SIGNUP !== "true",
      sendResetPassword: async ({ user, url }) => {
        await sendResetPasswordMail(env, { to: user.email, url });
      },
    },
    emailVerification: {
      sendOnSignUp: true,
      autoSignInAfterVerification: true,
    },
    advanced: {
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },
    user: {
      deleteUser: {
        enabled: true,
        beforeDelete: async (user) => {
          // Guarantee all user files in R2 are deleted before cascade deletes D1 rows.
          await deleteUserR2Prefix(env, user.id);
        },
        sendDeleteAccountVerification: async ({ user, url }) => {
          await sendDeleteAccountMail(env, { to: user.email, url });
        },
      },
    },
    plugins: [
      emailOTP({
        sendVerificationOTP: async ({ email, otp, type }) => {
          await sendOtpMail(env, { email, otp, type });
        },
        overrideDefaultEmailVerification: true,
        sendVerificationOnSignUp: true,
        disableSignUp: env.ALLOW_SIGNUP !== "true",
        expiresIn: 600,
        otpLength: 6,
        allowedAttempts: 5,
        storeOTP: "hashed",
        rateLimit: { window: 60, max: 10 },
        changeEmail: { enabled: true },
      }),
    ],
    rateLimit: {
      enabled: true,
      storage: "database",
      window: 60,
      max: 100,
      customRules: {
        "/sign-up/email": { window: 60, max: 20 },
        "/sign-in/email": { window: 60, max: 30 },
        "/email-otp/send-verification-otp": { window: 60, max: 15 },
        "/sign-in/email-otp": { window: 60, max: 20 },
        "/email-otp/request-password-reset": { window: 60, max: 10 },
        "/request-password-reset": { window: 60, max: 10 },
      },
    },
    session: {
      expiresIn: SESSION_TTL_SEC,
      updateAge: SESSION_UPDATE_AGE_SEC,
    },
    trustedOrigins: isLocalUrl(env.BETTER_AUTH_URL)
      ? [env.BETTER_AUTH_URL, "http://127.0.0.1:8787", "http://localhost:8787", "http://book.33startups.com"]
      : [env.BETTER_AUTH_URL],
  });
}

export type Auth = ReturnType<typeof createAuth>;

const cache = new WeakMap<AppEnv, Auth>();
export function getAuth(env: AppEnv): Auth {
  let auth = cache.get(env);
  if (!auth) {
    auth = createAuth(env);
    cache.set(env, auth);
  }
  return auth;
}

export type UserRole = "user" | "admin";

export interface AuthContext {
  userId: string;
  role: UserRole;
  banned: boolean;
  storageQuotaBytes: number | null;
  usedBearer: boolean;
}

async function enrichAuthContext(env: AppEnv, userId: string, usedBearer: boolean): Promise<AuthContext | null> {
  const row = await env.DB.prepare(
    "SELECT email, role, banned, storage_quota_bytes AS storageQuotaBytes FROM user WHERE id = ?",
  )
    .bind(userId)
    .first<{ email: string; role: string; banned: number; storageQuotaBytes: number | null }>();
  if (!row) return null;

  let role: UserRole = row.role === "admin" ? "admin" : "user";
  const adminEmails = (env.ADMIN_EMAILS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (role !== "admin" && adminEmails.includes(row.email.toLowerCase())) {
    role = "admin";
    await env.DB.prepare("UPDATE user SET role = 'admin' WHERE id = ?")
      .bind(userId)
      .run()
      .catch(() => {});
  }

  return {
    userId,
    role,
    banned: row.banned === 1,
    storageQuotaBytes: row.storageQuotaBytes ?? null,
    usedBearer,
  };
}

export async function resolveAuthUser(
  env: AppEnv,
  ctx: ExecutionContext | null,
  request: Request,
): Promise<AuthContext | null> {
  const authHeader = request.headers.get("authorization");
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const rawToken = authHeader.slice(7).trim();
    if (rawToken.startsWith("bb_live_") && rawToken.length <= 128) {
      const hash = await sha256Hex(rawToken);
      const now = Date.now();
      const row = await env.DB.prepare(
        `SELECT id, user_id AS userId FROM api_tokens
         WHERE token_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
      )
        .bind(hash, now)
        .first<{ id: string; userId: string }>();
      if (row) {
        const touch = env.DB.prepare("UPDATE api_tokens SET last_used_at = ? WHERE id = ?")
          .bind(now, row.id)
          .run()
          .catch(() => {});
        if (ctx) ctx.waitUntil(touch);
        return enrichAuthContext(env, row.userId, true);
      }
      return null;
    }
  }

  const session = await getAuth(env).api.getSession({ headers: request.headers });
  if (!session?.user?.id) return null;
  return enrichAuthContext(env, session.user.id, false);
}
