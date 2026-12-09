import type { SyncPushEvent } from "../do/user-sync";
import type { AppEnv } from "../env";
import { createD1Adapter } from "../adapters/db";
import { createDurableObjectRealtimeAdapter } from "../adapters/realtime";

const MAX_SYNC_LOG_PER_USER = 5000;

export async function recordSyncEvent(
  env: AppEnv,
  ctx: ExecutionContext | null,
  userId: string,
  entity: string,
  entityId: string,
  bookId: string | null = null,
  ts: number = Date.now(),
): Promise<number> {
  const db = createD1Adapter(env.DB);
  const realtime = createDurableObjectRealtimeAdapter(env.USER_SYNC);

  const row = await db
    .prepare(
      `INSERT INTO user_sync_cursor (user_id, last_seq) VALUES (?, 1)
       ON CONFLICT(user_id) DO UPDATE SET last_seq = last_seq + 1
       RETURNING last_seq`,
    )
    .bind(userId)
    .first<{ last_seq: number }>();

  const seq = row?.last_seq ?? 1;

  await db.batch([
    db
      .prepare(
        `INSERT INTO sync_events (user_id, seq, entity, entity_id, book_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(userId, seq, entity, entityId, bookId, ts),
    db
      .prepare(`DELETE FROM sync_events WHERE user_id = ? AND seq < ?`)
      .bind(userId, Math.max(0, seq - MAX_SYNC_LOG_PER_USER)),
  ]);

  const push: SyncPushEvent = { seq, entity, entityId, bookId, ts };
  const notifyTask = realtime
    .notifyUser(userId, push)
    .catch((err: unknown) => console.warn("UserSyncDO notify failed", err));

  if (ctx) ctx.waitUntil(notifyTask);
  else await notifyTask;

  return seq;
}
