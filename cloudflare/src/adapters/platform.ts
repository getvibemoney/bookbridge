// Unified Port & Adapters registry for BookBridge server runtimes (Cloudflare Workers or Node.js VPS).

import type { AppEnv } from "../env";
import { createR2BlobAdapter, type BlobStorageAdapter } from "./blob-storage";
import { createD1Adapter, type DbAdapter } from "./db";
import { createCloudflareMailAdapter, type MailAdapter } from "./mail";
import { createDurableObjectRealtimeAdapter, type RealtimeAdapter } from "./realtime";
import { createCloudflareTranslateAdapter, type TranslateAdapter } from "./translate";

export interface PlatformAdapters {
  runtime: "cloudflare" | "vps";
  db: DbAdapter;
  blobs: BlobStorageAdapter;
  realtime: RealtimeAdapter;
  mail: MailAdapter;
  translate: TranslateAdapter;
}

export function createCloudflareAdapters(env: AppEnv): PlatformAdapters {
  return {
    runtime: "cloudflare",
    db: createD1Adapter(env.DB),
    blobs: createR2BlobAdapter(env.BOOKS),
    realtime: createDurableObjectRealtimeAdapter(env.USER_SYNC),
    mail: createCloudflareMailAdapter(env),
    translate: createCloudflareTranslateAdapter(env),
  };
}
