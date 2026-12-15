import type { AppEnv } from "../env";
import { BOOKBRIDGE_CONFIG } from "../generated/config";
import { parseByteRange } from "../core/http";

export const MULTIPART_PART_BYTES = BOOKBRIDGE_CONFIG.ui.library.upload.multipart_part_bytes;
export const MAX_SINGLE_PART_BYTES = BOOKBRIDGE_CONFIG.ui.library.upload.multipart_max_part_bytes;
export const MAX_FONT_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_USER_STORAGE_BYTES = 2 * 1024 * 1024 * 1024;

export function storageQuotaBytes(env: AppEnv, userOverride?: number | null): number {
  if (typeof userOverride === "number" && Number.isFinite(userOverride) && userOverride > 0) {
    return userOverride;
  }
  const raw = Number(env.MAX_USER_STORAGE_BYTES ?? "");
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_USER_STORAGE_BYTES;
}

export async function getEffectiveQuotaBytes(env: AppEnv, userId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT storage_quota_bytes AS quota FROM user WHERE id = ?")
    .bind(userId)
    .first<{ quota: number | null }>();
  return storageQuotaBytes(env, row?.quota ?? null);
}

export async function getUserStorageUsed(
  env: AppEnv,
  userId: string,
  excludeBookId?: string,
): Promise<number> {
  const booksRow = excludeBookId
    ? await env.DB.prepare(
        "SELECT COALESCE(SUM(size_bytes), 0) AS used FROM books WHERE user_id = ? AND uploaded = 1 AND deleted_at IS NULL AND id != ?",
      )
        .bind(userId, excludeBookId)
        .first<{ used: number }>()
    : await env.DB.prepare(
        "SELECT COALESCE(SUM(size_bytes), 0) AS used FROM books WHERE user_id = ? AND uploaded = 1 AND deleted_at IS NULL",
      )
        .bind(userId)
        .first<{ used: number }>();

  const fontsRow = await env.DB.prepare(
    "SELECT COALESCE(SUM(size_bytes), 0) AS used FROM reader_fonts WHERE user_id = ? AND deleted_at IS NULL",
  )
    .bind(userId)
    .first<{ used: number }>();

  return (booksRow?.used ?? 0) + (fontsRow?.used ?? 0);
}

export interface StreamPutResult {
  ok: true;
  key: string;
  size: number;
  sha256: string;
}

export interface StreamPutError {
  ok: false;
  status: number;
  error: string;
}

export async function putBookStreamWithExpectedHash(
  env: AppEnv,
  userId: string,
  bookId: string,
  expectedSha256: string,
  contentType: string,
  request: Request,
): Promise<StreamPutResult | StreamPutError> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (!Number.isInteger(declared) || declared <= 0) {
    return { ok: false, status: 400, error: "Valid Content-Length header is required." };
  }
  if (!request.body) {
    return { ok: false, status: 400, error: "Request body is required." };
  }

  const quota = await getEffectiveQuotaBytes(env, userId);
  const used = await getUserStorageUsed(env, userId, bookId);
  if (used + declared > quota) {
    return { ok: false, status: 413, error: "Storage quota exceeded." };
  }

  const key = `${userId}/${expectedSha256}`;
  try {
    const fixed = new FixedLengthStream(declared);
    await Promise.all([
      request.body.pipeTo(fixed.writable),
      env.BOOKS.put(key, fixed.readable, {
        sha256: expectedSha256,
        httpMetadata: { contentType },
      }),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("checksum") || msg.includes("sha") || msg.includes("digest") || msg.includes("10037")) {
      return { ok: false, status: 409, error: "File content does not match the registered sha256." };
    }
    if (msg.includes("fixedlengthstream") || msg.includes("length")) {
      return { ok: false, status: 400, error: "Stream length did not match Content-Length." };
    }
    throw err;
  }

  return { ok: true, key, size: declared, sha256: expectedSha256 };
}

export async function putUploadStream(
  env: AppEnv,
  userId: string,
  key: string,
  contentType: string,
  request: Request,
): Promise<StreamPutResult | StreamPutError> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (!Number.isInteger(declared) || declared <= 0) {
    return { ok: false, status: 400, error: "Valid Content-Length header is required." };
  }
  if (!request.body) {
    return { ok: false, status: 400, error: "Request body is required." };
  }

  const quota = await getEffectiveQuotaBytes(env, userId);
  const used = await getUserStorageUsed(env, userId);
  if (used + declared > quota) {
    return { ok: false, status: 413, error: "Storage quota exceeded." };
  }

  const [hashStream, r2Stream] = request.body.tee();
  const digestStream = new crypto.DigestStream("SHA-256");
  const fixed = new FixedLengthStream(declared);

  try {
    const [, , digestBuf] = await Promise.all([
      r2Stream.pipeTo(fixed.writable),
      env.BOOKS.put(key, fixed.readable, { httpMetadata: { contentType } }),
      hashStream.pipeTo(digestStream).then(() => digestStream.digest),
    ]);
    const sha256 = [...new Uint8Array(digestBuf)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    return { ok: true, key, size: declared, sha256 };
  } catch (err) {
    await env.BOOKS.delete(key).catch(() => {});
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("fixedlengthstream") || msg.includes("length")) {
      return { ok: false, status: 400, error: "Stream length did not match Content-Length." };
    }
    throw err;
  }
}

export async function streamR2Object(
  env: AppEnv,
  key: string,
  request: Request,
  options: { contentType: string; filename: string; inline?: boolean },
): Promise<Response | null> {
  const rangeHeader = request.headers.get("range");
  const safeName = options.filename.replace(/["\r\n\\]/g, "_");
  const encodedName = encodeURIComponent(options.filename);
  const disposition = `${options.inline ? "inline" : "attachment"}; filename="${safeName}"; filename*=UTF-8''${encodedName}`;

  const baseHeaders: Record<string, string> = {
    "content-type": options.contentType,
    "accept-ranges": "bytes",
    "content-disposition": disposition,
    "x-content-type-options": "nosniff",
    "content-security-policy": "sandbox; default-src 'none'",
    "cache-control": "private, max-age=3600",
    "vary": "Cookie, Authorization",
  };

  if (rangeHeader) {
    // Fast-path explicit GET byte ranges (e.g. PDF.js chunk requests) in 1 R2 round-trip instead of head+get.
    const explicit = request.method === "GET" ? /^bytes=(\d+)-(\d+)$/i.exec(rangeHeader.trim()) : null;
    if (explicit) {
      const offset = Number(explicit[1]);
      const reqEnd = Number(explicit[2]);
      if (Number.isSafeInteger(offset) && Number.isSafeInteger(reqEnd) && offset <= reqEnd) {
        try {
          const obj = await env.BOOKS.get(key, {
            range: { offset, length: reqEnd - offset + 1 },
          });
          if (!obj) return null;
          if (offset < obj.size) {
            const actualEnd = Math.min(reqEnd, obj.size - 1);
            return new Response(obj.body, {
              status: 206,
              headers: {
                ...baseHeaders,
                ...(obj.httpEtag ? { etag: obj.httpEtag } : {}),
                "content-length": String(actualEnd - offset + 1),
                "content-range": `bytes ${offset}-${actualEnd}/${obj.size}`,
              },
            });
          }
        } catch {
          // Fall back to standard head()+range validation below if R2 rejects out-of-bounds offset.
        }
      }
    }
    const head = await env.BOOKS.head(key);
    if (!head) return null;
    const range = parseByteRange(rangeHeader, head.size);
    if (range === "invalid") {
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, "content-range": `bytes */${head.size}`, "content-length": "0" },
      });
    }
    if (range) {
      const obj = await env.BOOKS.get(key, {
        range: { offset: range.offset, length: range.length },
      });
      if (!obj) return null;
      return new Response(request.method === "HEAD" ? null : obj.body, {
        status: 206,
        headers: {
          ...baseHeaders,
          "content-length": String(range.length),
          "content-range": `bytes ${range.offset}-${range.end}/${head.size}`,
        },
      });
    }
  }

  if (request.method === "HEAD") {
    const head = await env.BOOKS.head(key);
    if (!head) return null;
    return new Response(null, {
      status: 200,
      headers: { ...baseHeaders, "content-length": String(head.size) },
    });
  }

  const obj = await env.BOOKS.get(key);
  if (!obj) return null;
  return new Response(obj.body, {
    status: 200,
    headers: { ...baseHeaders, "content-length": String(obj.size) },
  });
}

export async function deleteR2ObjectIfUnreferenced(
  env: AppEnv,
  userId: string,
  r2Key: string,
): Promise<void> {
  if (!r2Key) return;
  const stillUsed = await env.DB.prepare(
    "SELECT 1 FROM books WHERE user_id = ? AND r2_key = ? AND deleted_at IS NULL AND uploaded = 1 LIMIT 1",
  )
    .bind(userId, r2Key)
    .first();
  if (!stillUsed) {
    await env.BOOKS.delete(r2Key);
  }
}

export async function deleteUserR2Prefix(env: AppEnv, userId: string): Promise<number> {
  let deleted = 0;
  let cursor: string | undefined;
  const prefix = `${userId}/`;
  while (true) {
    const list = await env.BOOKS.list({ prefix, cursor, limit: 500 });
    const keys = list.objects.map((o) => o.key);
    if (keys.length > 0) {
      await env.BOOKS.delete(keys);
      deleted += keys.length;
    }
    if (!list.truncated) break;
    cursor = list.cursor;
  }
  return deleted;
}
