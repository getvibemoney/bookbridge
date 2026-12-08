import type { AppEnv } from "../env";
import { sha256Hex } from "../core/crypto";
import { asObject, clientIp, fail, json, newId, nowMs, num, optStr, safeDecode, str } from "../core/http";
import type { AuthContext } from "./auth";

const MIN_QUOTA_BYTES = 1024 * 1024; // 1 MiB
const MAX_QUOTA_BYTES = 100 * 1024 * 1024 * 1024; // 100 GiB

async function logAudit(
  env: AppEnv,
  request: Request,
  actorUserId: string,
  targetUserId: string | null,
  action: string,
  detail: Record<string, unknown>,
): Promise<void> {
  const ipHash = (await sha256Hex(clientIp(request))).slice(0, 16);
  await env.DB.prepare(
    `INSERT INTO audit_logs (id, actor_user_id, target_user_id, action, detail_json, ip_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(newId(), actorUserId, targetUserId, action, JSON.stringify(detail), ipHash, nowMs())
    .run();
}

export async function handleAdminRoutes(
  request: Request,
  env: AppEnv,
  _ctx: ExecutionContext | null,
  authCtx: AuthContext,
  url: URL,
): Promise<Response | null> {
  const path = url.pathname;
  if (!path.startsWith("/api/admin/") && path !== "/api/admin") return null;

  if (authCtx.role !== "admin") {
    return fail("Недостаточно прав.", 403);
  }

  const method = request.method;
  const db = env.DB;
  const ts = nowMs();

  if (path === "/api/admin/overview" && method === "GET") {
    const [usersRow, adminsRow, sessionsRow, booksRow, auditRows] = await Promise.all([
      db.prepare("SELECT COUNT(*) AS cnt FROM user").first<{ cnt: number }>(),
      db.prepare("SELECT COUNT(*) AS cnt FROM user WHERE role = 'admin'").first<{ cnt: number }>(),
      db.prepare("SELECT COUNT(*) AS cnt FROM session WHERE expires_at > ?").bind(ts).first<{ cnt: number }>(),
      db
        .prepare(
          "SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS bytes FROM books WHERE deleted_at IS NULL",
        )
        .first<{ cnt: number; bytes: number }>(),
      db
        .prepare(
          `SELECT id, actor_user_id AS actorUserId, target_user_id AS targetUserId, action, detail_json AS detailJson, ip_hash AS ipHash, created_at AS createdAt
           FROM audit_logs ORDER BY created_at DESC LIMIT 20`,
        )
        .all(),
    ]);

    return json({
      counts: {
        users: usersRow?.cnt ?? 0,
        admins: adminsRow?.cnt ?? 0,
        activeSessions: sessionsRow?.cnt ?? 0,
        books: booksRow?.cnt ?? 0,
        storageBytes: booksRow?.bytes ?? 0,
      },
      recentAudit: auditRows.results ?? [],
    });
  }

  if (path === "/api/admin/users" && method === "GET") {
    const limitRaw = Number(url.searchParams.get("limit") ?? "50");
    const offsetRaw = Number(url.searchParams.get("offset") ?? "0");
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(1, Math.trunc(limitRaw)), 200) : 50;
    const offset = Number.isFinite(offsetRaw) && offsetRaw >= 0 ? Math.trunc(offsetRaw) : 0;
    const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();

    const rows = q
      ? await db
          .prepare(
            `SELECT u.id, u.name, u.email, u.email_verified AS emailVerified, u.role, u.banned, u.ban_reason AS banReason,
                    u.storage_quota_bytes AS storageQuotaBytes, u.created_at AS createdAt,
                    (SELECT COUNT(*) FROM books b WHERE b.user_id = u.id AND b.deleted_at IS NULL) AS bookCount,
                    (SELECT COALESCE(SUM(b.size_bytes), 0) FROM books b WHERE b.user_id = u.id AND b.deleted_at IS NULL AND b.uploaded = 1) AS storageUsedBytes
             FROM user u
             WHERE LOWER(u.email) LIKE ? OR LOWER(u.name) LIKE ?
             ORDER BY u.created_at DESC LIMIT ? OFFSET ?`,
          )
          .bind(`%${q}%`, `%${q}%`, limit, offset)
          .all()
      : await db
          .prepare(
            `SELECT u.id, u.name, u.email, u.email_verified AS emailVerified, u.role, u.banned, u.ban_reason AS banReason,
                    u.storage_quota_bytes AS storageQuotaBytes, u.created_at AS createdAt,
                    (SELECT COUNT(*) FROM books b WHERE b.user_id = u.id AND b.deleted_at IS NULL) AS bookCount,
                    (SELECT COALESCE(SUM(b.size_bytes), 0) FROM books b WHERE b.user_id = u.id AND b.deleted_at IS NULL AND b.uploaded = 1) AS storageUsedBytes
             FROM user u
             ORDER BY u.created_at DESC LIMIT ? OFFSET ?`,
          )
          .bind(limit, offset)
          .all();

    return json({ users: rows.results ?? [], limit, offset });
  }

  if (path === "/api/admin/audit" && method === "GET") {
    const limitRaw = Number(url.searchParams.get("limit") ?? "50");
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(1, Math.trunc(limitRaw)), 200) : 50;
    const rows = await db
      .prepare(
        `SELECT id, actor_user_id AS actorUserId, target_user_id AS targetUserId, action, detail_json AS detailJson, ip_hash AS ipHash, created_at AS createdAt
         FROM audit_logs ORDER BY created_at DESC LIMIT ?`,
      )
      .bind(limit)
      .all();
    return json({ audit: rows.results ?? [] });
  }

  const roleMatch = path.match(/^\/api\/admin\/users\/([^/]+)\/role$/);
  if (roleMatch && method === "POST") {
    const targetId = safeDecode(roleMatch[1]);
    const body = await asObject(request);
    const nextRole = body?.role;
    if (!targetId || (nextRole !== "user" && nextRole !== "admin")) {
      return fail("Укажите корректного пользователя и роль ('user' или 'admin').");
    }
    const target = await db
      .prepare("SELECT id, role FROM user WHERE id = ?")
      .bind(targetId)
      .first<{ id: string; role: string }>();
    if (!target) return fail("Пользователь не найден.", 404);

    if (target.role === "admin" && nextRole === "user") {
      const admins = await db.prepare("SELECT COUNT(*) AS cnt FROM user WHERE role = 'admin'").first<{ cnt: number }>();
      if ((admins?.cnt ?? 0) <= 1) {
        return fail("Нельзя понизить последнего администратора.", 400);
      }
    }

    await db.prepare("UPDATE user SET role = ?, updated_at = ? WHERE id = ?").bind(nextRole, ts, targetId).run();
    await logAudit(env, request, authCtx.userId, targetId, "user.role.change", {
      previousRole: target.role,
      nextRole,
    });
    return json({ ok: true, id: targetId, role: nextRole });
  }

  const banMatch = path.match(/^\/api\/admin\/users\/([^/]+)\/ban$/);
  if (banMatch && method === "POST") {
    const targetId = safeDecode(banMatch[1]);
    const body = await asObject(request);
    if (!targetId || typeof body?.banned !== "boolean") {
      return fail("Укажите пользователя и статус блокировки.");
    }
    if (targetId === authCtx.userId && body.banned) {
      return fail("Нельзя заблокировать собственного администратора.", 400);
    }
    const target = await db.prepare("SELECT id FROM user WHERE id = ?").bind(targetId).first();
    if (!target) return fail("Пользователь не найден.", 404);

    const reason = body.banned ? optStr(body?.reason, 300).trim() || "Заблокирован администратором" : null;
    const stmts = [
      db
        .prepare("UPDATE user SET banned = ?, ban_reason = ?, updated_at = ? WHERE id = ?")
        .bind(body.banned ? 1 : 0, reason, ts, targetId),
    ];
    if (body.banned) {
      stmts.push(db.prepare("DELETE FROM session WHERE user_id = ?").bind(targetId));
      stmts.push(
        db
          .prepare("UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
          .bind(ts, targetId),
      );
    }
    await db.batch(stmts);
    await logAudit(env, request, authCtx.userId, targetId, body.banned ? "user.ban" : "user.unban", {
      reason,
    });
    return json({ ok: true, id: targetId, banned: body.banned, reason });
  }

  const quotaMatch = path.match(/^\/api\/admin\/users\/([^/]+)\/quota$/);
  if (quotaMatch && method === "POST") {
    const targetId = safeDecode(quotaMatch[1]);
    const body = await asObject(request);
    const rawQuota = body?.quotaBytes;
    if (!targetId) return fail("Укажите пользователя.");
    let quotaBytes: number | null = null;
    if (rawQuota !== null && rawQuota !== undefined) {
      const q = num(rawQuota);
      if (q === null || !Number.isInteger(q) || q < MIN_QUOTA_BYTES || q > MAX_QUOTA_BYTES) {
        return fail("Квота должна быть от 1 МиБ до 100 ГиБ или null.");
      }
      quotaBytes = q;
    }
    const target = await db.prepare("SELECT id FROM user WHERE id = ?").bind(targetId).first();
    if (!target) return fail("Пользователь не найден.", 404);

    await db
      .prepare("UPDATE user SET storage_quota_bytes = ?, updated_at = ? WHERE id = ?")
      .bind(quotaBytes, ts, targetId)
      .run();
    await logAudit(env, request, authCtx.userId, targetId, "user.quota.change", { quotaBytes });
    return json({ ok: true, id: targetId, storageQuotaBytes: quotaBytes });
  }

  return fail("Маршрут администратора не найден.", 404);
}
