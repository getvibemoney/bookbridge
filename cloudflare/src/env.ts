import type { UserSyncDO } from "./do/user-sync";

export interface AppEnv
  extends Omit<
    Env,
    | "BETTER_AUTH_URL"
    | "EMAIL_FROM"
    | "ALLOW_SIGNUP"
    | "REQUIRE_EMAIL_VERIFICATION"
    | "TURNSTILE_HOSTNAMES"
    | "TURNSTILE_SITEKEY"
    | "MAX_USER_STORAGE_BYTES"
    | "USER_SYNC"
    | "EMAIL"
  > {
  USER_SYNC: DurableObjectNamespace<UserSyncDO>;
  EMAIL?: {
    send(message: {
      from: { email: string; name: string };
      to: string;
      subject: string;
      text: string;
      html: string;
    }): Promise<unknown>;
  };
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
  EMAIL_FROM?: string;
  ALLOW_SIGNUP?: string;
  REQUIRE_EMAIL_VERIFICATION?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  TURNSTILE_SITEKEY?: string;
  TURNSTILE_SECRET?: string;
  TURNSTILE_HOSTNAMES?: string;
  MAX_USER_STORAGE_BYTES?: string;
  ADMIN_EMAILS?: string;
}
