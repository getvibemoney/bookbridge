import { translatorKeyError } from "../../shared/translator";
import type { AppEnv } from "../env";
import { BOOKBRIDGE_CONFIG } from "../generated/config";
import { encryptSecret, generatePatToken } from "../core/crypto";
import { recordSyncEvent } from "../core/sync-log";
import { translateText } from "../adapters/translate";
import { getEffectiveQuotaBytes, getUserStorageUsed } from "../adapters/storage-r2";
import { listBooksForUser, listKnownCloudBookHashes } from "./books";
import { listShelvesWithBooks } from "./shelves";
import { getMergedAppearance, getReaderPreferences, listReaderFonts } from "./reader";
import {
  asObject,
  fail,
  json,
  MAX_TEXT_BYTES,
  newId,
  nowMs,
  num,
  optStr,
  safeDecode,
  str,
} from "../core/http";

export async function getUserAiConfig(db: D1Database, userId: string) {
  const row = await db
    .prepare(
      "SELECT provider, base_url AS baseUrl, model, api_key_enc AS apiKeyEnc, source_lang AS sourceLang, target_lang AS targetLang FROM user_ai_config WHERE user_id = ?",
    )
    .bind(userId)
    .first<{
      provider: string;
      baseUrl: string;
      model: string;
      apiKeyEnc: string;
      sourceLang: string;
      targetLang: string;
    }>();
  return {
    provider: row?.provider || "workers_ai",
    baseUrl: row?.baseUrl || "",
    model: row?.model || "",
    hasApiKey: Boolean(row?.apiKeyEnc),
    sourceLang: row?.sourceLang || BOOKBRIDGE_CONFIG.translation.source,
    targetLang: row?.targetLang || BOOKBRIDGE_CONFIG.translation.target,
    languages: BOOKBRIDGE_CONFIG.languages,
  };
}

/**
 * Single-round-trip startup payload replacing 7 sequential/burst API requests
 * (/api/auth/get-session + /api/me + /api/cloud/status + /api/library + /api/shelves +
 * /api/reader/appearance + /api/ai/config + /api/reader/preferences + /api/reader_fonts/list).
 */
export async function buildBootstrapPayload(env: AppEnv, userId: string) {
  const db = env.DB;
  const [user, books, cloudHashes, shelves, used, quota, cursorRow, appearance, aiConfig, readerPreferences, customFonts] =
    await Promise.all([
      db
        .prepare(
          "SELECT id, name, email, email_verified AS emailVerified, image, role, storage_quota_bytes AS storageQuotaBytes, created_at AS createdAt, updated_at AS updatedAt FROM user WHERE id = ?",
        )
        .bind(userId)
        .first(),
      listBooksForUser(db, userId, { trash: false }),
      listKnownCloudBookHashes(db, userId),
      listShelvesWithBooks(db, userId),
      getUserStorageUsed(env, userId),
      getEffectiveQuotaBytes(env, userId),
      db
        .prepare("SELECT last_seq AS lastSeq FROM user_sync_cursor WHERE user_id = ?")
        .bind(userId)
        .first<{ lastSeq: number }>(),
      getMergedAppearance(db, userId),
      getUserAiConfig(db, userId),
      getReaderPreferences(db, userId),
      listReaderFonts(db, userId),
    ]);
  return {
    authenticated: true as const,
    user: user ?? null,
    books,
    cloudHashes,
    shelves,
    storage: { usedBytes: used, quotaBytes: quota },
    syncCursor: cursorRow?.lastSeq ?? 0,
    appearance,
    aiConfig,
    readerPreferences,
    customFonts,
  };
}

export async function handleSyncAndCloudRoutes(
  request: Request,
  env: AppEnv,
  ctx: ExecutionContext | null,
  userId: string,
  url: URL,
): Promise<Response | null> {
  const path = url.pathname;
  const method = request.method;
  const db = env.DB;
  const ts = nowMs();

  // -- WebSocket push hub -------------------------------------------------
  if (path === "/api/sync/ws" && method === "GET") {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return fail("Expected WebSocket upgrade.", 426);
    }
    return env.USER_SYNC.getByName(userId).fetch(request);
  }

  // -- Unified delta sync feed (cursor-based, D1 = single SSOT) -----------
  if (path === "/api/sync/delta" && method === "GET") {
    const afterSeqRaw = Number(url.searchParams.get("afterSeq") ?? "0");
    const afterSeq = Number.isFinite(afterSeqRaw) && afterSeqRaw >= 0 ? Math.trunc(afterSeqRaw) : 0;
    const limitRaw = Number(url.searchParams.get("limit") ?? "200");
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(1, Math.trunc(limitRaw)), 500) : 200;

    const cursorRow = await db
      .prepare("SELECT last_seq AS lastSeq FROM user_sync_cursor WHERE user_id = ?")
      .bind(userId)
      .first<{ lastSeq: number }>();
    const headSeq = cursorRow?.lastSeq ?? 0;

    const evRows = await db
      .prepare(
        `SELECT seq, entity, entity_id AS entityId, book_id AS bookId, updated_at AS updatedAt
         FROM sync_events WHERE user_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
      )
      .bind(userId, afterSeq, limit + 1)
      .all<{ seq: number; entity: string; entityId: string; bookId: string | null; updatedAt: number }>();

    const allEvents = evRows.results ?? [];
    const hasMore = allEvents.length > limit;
    const events = hasMore ? allEvents.slice(0, limit) : allEvents;
    const nextSeq = events.length ? events[events.length - 1].seq : headSeq;

    // Collect distinct affected IDs by entity so the client receives ready-to-apply rows
    const byEntity = new Map<string, Set<string>>();
    for (const ev of events) {
      if (!byEntity.has(ev.entity)) byEntity.set(ev.entity, new Set());
      byEntity.get(ev.entity)!.add(ev.entityId);
    }

    const fetchByIds = async (sqlPrefix: string, ids: Set<string> | undefined) => {
      if (!ids || ids.size === 0) return [];
      const arr = [...ids].slice(0, 200);
      const out: Record<string, unknown>[] = [];
      for (let i = 0; i < arr.length; i += 80) {
        const slice = arr.slice(i, i + 80);
        const placeholders = slice.map(() => "?").join(",");
        const res = await db.prepare(`${sqlPrefix} (${placeholders})`).bind(userId, ...slice).all();
        if (res.results?.length) out.push(...(res.results as Record<string, unknown>[]));
      }
      return out;
    };

    const [books, readingStates, annotations, bookmarks, trainerCards, readerStates] = await Promise.all([
      fetchByIds(
        `SELECT id, sha256, title, author, name, format, pages, characters, size_bytes AS sizeBytes, uploaded, trashed_at AS trashedAt, deleted_at AS deletedAt, opened_at AS openedAt, position, updated_at AS updatedAt FROM books WHERE user_id = ? AND id IN`,
        byEntity.get("book"),
      ),
      fetchByIds(
        `SELECT book_id AS bookId, location, progress, writer, seq, updated_at AS updatedAt FROM reading_state WHERE user_id = ? AND book_id IN`,
        byEntity.get("reading_state"),
      ),
      fetchByIds(
        `SELECT id, book_id AS bookId, anchor_json AS anchorJson, color, note, created_at AS createdAt, updated_at AS updatedAt, deleted_at AS deletedAt FROM annotations WHERE user_id = ? AND id IN`,
        byEntity.get("annotation"),
      ),
      fetchByIds(
        `SELECT id, book_id AS bookId, location_json AS locationJson, label, created_at AS createdAt, updated_at AS updatedAt, deleted_at AS deletedAt FROM bookmarks WHERE user_id = ? AND id IN`,
        byEntity.get("bookmark"),
      ),
      fetchByIds(
        `SELECT id, term, translation, context, book_id AS bookId, position, lang, target, state, step, stability, difficulty, due_at AS dueAt, last_review_at AS lastReviewAt, updated_at AS updatedAt, deleted_at AS deletedAt FROM trainer_cards WHERE user_id = ? AND id IN`,
        byEntity.get("trainer_card"),
      ),
      fetchByIds(
        `SELECT kind, book_id AS bookId, engine, data_json AS dataJson, writer, seq, updated_at AS updatedAt FROM reader_state WHERE user_id = ? AND book_id IN`,
        byEntity.get("reader_state"),
      ),
    ]);

    return json({
      cursor: nextSeq,
      headSeq,
      hasMore,
      events,
      changes: {
        books,
        readingStates,
        annotations,
        bookmarks,
        trainerCards,
        readerStates,
        appearanceChanged: byEntity.has("appearance"),
        settingsKeys: [...(byEntity.get("settings") ?? [])],
      },
    });
  }

  // -- Storage quota & AI/translation config ------------------------------
  if (path === "/api/cloud/status" && method === "GET") {
    const [used, quota] = await Promise.all([
      getUserStorageUsed(env, userId),
      getEffectiveQuotaBytes(env, userId),
    ]);
    const cursorRow = await db
      .prepare("SELECT last_seq AS lastSeq FROM user_sync_cursor WHERE user_id = ?")
      .bind(userId)
      .first<{ lastSeq: number }>();
    return json({
      storage: { usedBytes: used, quotaBytes: quota },
      syncCursor: cursorRow?.lastSeq ?? 0,
      config: {
        app: BOOKBRIDGE_CONFIG.app,
        formats: BOOKBRIDGE_CONFIG.formats,
        translation: BOOKBRIDGE_CONFIG.translation,
        trainer: BOOKBRIDGE_CONFIG.trainer,
        ui: BOOKBRIDGE_CONFIG.ui,
      },
    });
  }

  if (path === "/api/ai/config") {
    if (method === "GET") {
      return json(await getUserAiConfig(db, userId));
    }
    if (method === "PUT") {
      const body = await asObject(request);
      const provider = body?.provider === "openai_compatible" ? "openai_compatible" : "workers_ai";
      const baseUrl = optStr(body?.baseUrl, 500).trim();
      const model = optStr(body?.model, 120).trim();
      const sourceLang = str(body?.sourceLang, 16) ?? BOOKBRIDGE_CONFIG.translation.source;
      const targetLang = str(body?.targetLang, 16) ?? BOOKBRIDGE_CONFIG.translation.target;
      const rawKey = typeof body?.apiKey === "string" ? body.apiKey.trim() : undefined;

      if (provider === "openai_compatible" && baseUrl && !baseUrl.startsWith("https://")) {
        return fail("Custom API URL must start with https://.");
      }

      const existing = await db
        .prepare("SELECT base_url AS baseUrl, api_key_enc AS apiKeyEnc FROM user_ai_config WHERE user_id = ?")
        .bind(userId)
        .first<{ baseUrl: string; apiKeyEnc: string }>();
      const error = translatorKeyError(provider, baseUrl, existing?.baseUrl, Boolean(existing?.apiKeyEnc), rawKey);
      if (error) return fail(error);

      let keyEnc = existing?.apiKeyEnc ?? "";
      if (rawKey !== undefined) {
        keyEnc = rawKey ? await encryptSecret(env.BETTER_AUTH_SECRET, rawKey) : "";
      }

      await db
        .prepare(
          `INSERT INTO user_ai_config (user_id, provider, base_url, model, api_key_enc, source_lang, target_lang, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id) DO UPDATE SET
             provider = excluded.provider, base_url = excluded.base_url, model = excluded.model,
             api_key_enc = excluded.api_key_enc, source_lang = excluded.source_lang,
             target_lang = excluded.target_lang, updated_at = excluded.updated_at`,
        )
        .bind(userId, provider, baseUrl, model, keyEnc, sourceLang, targetLang, ts)
        .run();

      await recordSyncEvent(env, ctx, userId, "settings", "ai_config", null, ts);
      return json({ ok: true, provider, baseUrl, model, hasApiKey: Boolean(keyEnc), sourceLang, targetLang });
    }
  }

  // -- Selection translation endpoint (/api/probe & /api/probe/batch) ----
  if (path === "/api/probe" && method === "POST") {
    const body = await asObject(request);
    const text = str(body?.text, BOOKBRIDGE_CONFIG.ui.quick_translation.max_chars);
    if (!text) return fail("Укажите текст для перевода.");
    const aiCfg = await db
      .prepare("SELECT source_lang AS s, target_lang AS t FROM user_ai_config WHERE user_id = ?")
      .bind(userId)
      .first<{ s: string; t: string }>();
    const source = str(body?.source, 16) ?? aiCfg?.s ?? BOOKBRIDGE_CONFIG.translation.source;
    const target = str(body?.target, 16) ?? aiCfg?.t ?? BOOKBRIDGE_CONFIG.translation.target;
    try {
      return json(await translateText(env, userId, { text, source, target }));
    } catch (e) {
      return fail(e instanceof Error ? e.message : "Переводчик недоступен.", 502);
    }
  }

  if (path === "/api/probe/batch" && method === "POST") {
    const body = await asObject(request);
    const rawItems = Array.isArray(body?.items) ? body.items : null;
    if (!rawItems || rawItems.length === 0 || rawItems.length > 12) {
      return fail("Передайте от 1 до 12 абзацев для перевода.");
    }
    const items = rawItems
      .map((item) => (typeof item === "string" ? item.trim().slice(0, 1500) : ""))
      .filter(Boolean);
    if (items.length === 0) return fail("Список абзацев пуст.");
    const totalChars = items.reduce((acc, s) => acc + s.length, 0);
    if (totalChars > 6000) return fail("Суммарный объём абзацев превышает 6000 знаков.");

    const aiCfg = await db
      .prepare("SELECT source_lang AS s, target_lang AS t FROM user_ai_config WHERE user_id = ?")
      .bind(userId)
      .first<{ s: string; t: string }>();
    const source = str(body?.source, 16) ?? aiCfg?.s ?? BOOKBRIDGE_CONFIG.translation.source;
    const target = str(body?.target, 16) ?? aiCfg?.t ?? BOOKBRIDGE_CONFIG.translation.target;

    const translations: string[] = new Array(items.length).fill("");
    let usedModel = "";
    const concurrency = 4;
    let cursor = 0;
    try {
      const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (cursor < items.length) {
          const idx = cursor++;
          const res = await translateText(env, userId, { text: items[idx], source, target });
          translations[idx] = res.translation;
          if (!usedModel) usedModel = res.model;
        }
      });
      await Promise.all(workers);
      return json({ translations, model: usedModel });
    } catch (e) {
      return fail(e instanceof Error ? e.message : "Переводчик недоступен.", 502);
    }
  }

  // -- Personal Access Tokens (for desktop BookBridge & CLI sync) ---------
  if (path === "/api/tokens" && method === "GET") {
    const rows = await db
      .prepare(
        `SELECT id, name, prefix, last_used_at AS lastUsedAt, expires_at AS expiresAt, created_at AS createdAt
         FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC`,
      )
      .bind(userId)
      .all();
    return json({ tokens: rows.results ?? [] });
  }
  if (path === "/api/tokens" && method === "POST") {
    const body = await asObject(request);
    const name = str(body?.name, 80)?.trim();
    if (!name) return fail("Token name is required.");
    const { raw, hash, prefix } = await generatePatToken();
    const id = newId();
    await db
      .prepare(
        "INSERT INTO api_tokens (id, user_id, name, token_hash, prefix, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind(id, userId, name, hash, prefix, ts)
      .run();
    return json({ id, name, prefix, token: raw, createdAt: ts }, 201);
  }
  const tokenMatch = path.match(/^\/api\/tokens\/([^/]+)$/);
  if (tokenMatch && method === "DELETE") {
    const id = safeDecode(tokenMatch[1]);
    if (!id) return fail("Malformed token id.", 400);
    const res = await db
      .prepare("UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND id = ? AND revoked_at IS NULL")
      .bind(ts, userId, id)
      .run();
    if (!res.meta.changes) return fail("Token not found.", 404);
    return json({ ok: true });
  }

  // -- Race-safe settings documents ---------------------------------------
  const settings = path.match(/^\/api\/settings\/([^/]+)$/);
  if (settings) {
    const key = safeDecode(settings[1]);
    if (key === null || key.length > 200) return fail("Malformed settings key.", 400);
    if (method === "GET") {
      const row = await db
        .prepare("SELECT key, value_json AS valueJson, revision, updated_at AS updatedAt FROM user_settings WHERE user_id = ? AND key = ?")
        .bind(userId, key)
        .first();
      return json({ setting: row ?? null });
    }
    if (method === "PUT") {
      const body = await asObject(request);
      const valueJson = str(body?.valueJson, MAX_TEXT_BYTES);
      const baseRevision = num(body?.baseRevision);
      if (!valueJson) return fail(`valueJson is required (max ${MAX_TEXT_BYTES} chars).`);
      if (baseRevision === null || !Number.isInteger(baseRevision) || baseRevision < 0) {
        return fail("baseRevision is required and must be a non-negative integer.");
      }

      if (baseRevision === 0) {
        const res = await db
          .prepare("INSERT OR IGNORE INTO user_settings (user_id, key, value_json, revision, updated_at) VALUES (?, ?, ?, 1, ?)")
          .bind(userId, key, valueJson, ts)
          .run();
        if (!res.meta.changes) {
          const cur = await db
            .prepare("SELECT revision FROM user_settings WHERE user_id = ? AND key = ?")
            .bind(userId, key)
            .first<{ revision: number }>();
          return json({ error: "Settings were changed elsewhere.", currentRevision: cur?.revision ?? 1 }, 409);
        }
        await recordSyncEvent(env, ctx, userId, "settings", key, null, ts);
        return json({ key, revision: 1 });
      }

      const res = await db
        .prepare(
          "UPDATE user_settings SET value_json = ?, revision = revision + 1, updated_at = ? WHERE user_id = ? AND key = ? AND revision = ?",
        )
        .bind(valueJson, ts, userId, key, baseRevision)
        .run();
      if (!res.meta.changes) {
        const cur = await db
          .prepare("SELECT revision FROM user_settings WHERE user_id = ? AND key = ?")
          .bind(userId, key)
          .first<{ revision: number }>();
        return json({ error: "Settings were changed elsewhere.", currentRevision: cur?.revision ?? 0 }, 409);
      }
      await recordSyncEvent(env, ctx, userId, "settings", key, null, ts);
      return json({ key, revision: baseRevision + 1 });
    }
    return fail("Method not allowed.", 405);
  }

  return null;
}
