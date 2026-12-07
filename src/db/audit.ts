import { uuidv7 } from "../lib/crypto";
import { taipeiIso } from "../lib/time";

export interface AuditEntry {
  actorType: "member" | "staff" | "system" | "app";
  actorId?: string | null;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  result: "success" | "denied" | "error";
  appId?: string | null;
  requestId?: string | null;
  /** Small, non-sensitive context only. Never tokens, secrets, names, emails or Amway values. */
  detail?: Record<string, string | number | boolean> | null;
}

export function auditStatement(db: D1Database, e: AuditEntry, now: Date): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO audit_log (id, occurred_at, actor_type, actor_id, action, target_type, target_id, result, app_id, request_id, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      uuidv7(now.getTime()),
      taipeiIso(now),
      e.actorType,
      e.actorId ?? null,
      e.action,
      e.targetType ?? null,
      e.targetId ?? null,
      e.result,
      e.appId ?? null,
      e.requestId ?? null,
      e.detail ? JSON.stringify(e.detail) : null,
    );
}

export async function writeAudit(db: D1Database, e: AuditEntry, now: Date): Promise<void> {
  await auditStatement(db, e, now).run();
}

/**
 * 單純「查看清單」的稽核瘦身（杜杜龍 2026-11-27）：同一人、同一款 App、同一個動作、同一種結果，一小時內已經記過就不再記。
 * App 每開一次畫面就查一次清單，以前一天記上千筆，把真正重要的操作（改資料、停權）淹沒了。
 * 2026-12-07 健康檢查：被拒絕的「查看」也一樣（一般會員的 App 每次開畫面都被拒絕一次，佔了稽核量的一成），
 * 並改成一道指令完成「查有沒有記過＋沒有才寫入」，少一次資料庫來回。修改資料類的動作不可用這個，仍要每次都記。
 */
export async function auditOnce(db: D1Database, e: AuditEntry, now: Date, seconds = 3600): Promise<void> {
  const since = taipeiIso(new Date(now.getTime() - seconds * 1000));
  await db
    .prepare(
      `INSERT INTO audit_log (id, occurred_at, actor_type, actor_id, action, target_type, target_id, result, app_id, request_id, detail)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM audit_log WHERE actor_id IS ? AND action = ? AND result = ? AND app_id IS ? AND occurred_at > ?)`,
    )
    .bind(
      uuidv7(now.getTime()),
      taipeiIso(now),
      e.actorType,
      e.actorId ?? null,
      e.action,
      e.targetType ?? null,
      e.targetId ?? null,
      e.result,
      e.appId ?? null,
      e.requestId ?? null,
      e.detail ? JSON.stringify(e.detail) : null,
      e.actorId ?? null,
      e.action,
      e.result,
      e.appId ?? null,
      since,
    )
    .run();
}
