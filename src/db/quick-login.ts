// 同一部裝置只登入一次（杜杜龍 2026-12-15，ADR 0065）：一次性登入通行證、會員的通行金鑰。
import { hashSecret, randomToken, uuidv7 } from "../lib/crypto";
import { epochSeconds, taipeiIso } from "../lib/time";
import { auditStatement } from "./audit";

export type TransferPurpose = "install" | "switch";
/** install：裝到主畫面的 App 第一次打開時用（24 小時內）；switch：換瀏覽器或換裝置當場用（10 分鐘內）。 */
export const TRANSFER_TTL: Readonly<Record<TransferPurpose, number>> = { install: 24 * 3600, switch: 600 };
/** 一位會員同時有效的通行證上限（超過就先清掉最舊的）。 */
const TRANSFER_KEEP = 20;

/** 發一張通行證（只存雜湊；明碼只回給呼叫的 App 一次）。 */
export async function createTransfer(db: D1Database, v: { memberId: string; appId: string; purpose: TransferPurpose; requestId: string }, now: Date): Promise<{ code: string; expiresIn: number }> {
  const code = randomToken(32);
  const t = epochSeconds(now);
  const ttl = TRANSFER_TTL[v.purpose];
  await db.batch([
    db.prepare("DELETE FROM login_transfers WHERE expires_epoch < ? OR (used_epoch IS NOT NULL AND used_epoch < ?)").bind(t, t - 86400),
    db
      .prepare(
        `DELETE FROM login_transfers WHERE member_id = ?1 AND used_epoch IS NULL AND code_hash NOT IN
           (SELECT code_hash FROM login_transfers WHERE member_id = ?1 AND used_epoch IS NULL ORDER BY expires_epoch DESC LIMIT ${TRANSFER_KEEP - 1})`,
      )
      .bind(v.memberId),
    db.prepare("INSERT INTO login_transfers (code_hash, member_id, app_id, purpose, expires_epoch, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(await hashSecret(code), v.memberId, v.appId, v.purpose, t + ttl, taipeiIso(now)),
    auditStatement(db, { actorType: "member", actorId: v.memberId, action: "login_transfer.create", targetType: "member", targetId: v.memberId, appId: v.appId, result: "success", requestId: v.requestId, detail: { purpose: v.purpose } }, now),
  ]);
  return { code, expiresIn: ttl };
}

/** 用掉一張通行證：同一張只會成功一次；過期、用過、不是這款 App 的都回 null。 */
export async function redeemTransfer(db: D1Database, code: unknown, appId: string, now: Date): Promise<{ memberId: string } | null> {
  if (typeof code !== "string" || !/^[A-Za-z0-9_-]{20,100}$/.test(code)) return null;
  const hash = await hashSecret(code);
  const t = epochSeconds(now);
  const res = await db.prepare("UPDATE login_transfers SET used_epoch = ? WHERE code_hash = ? AND app_id = ? AND used_epoch IS NULL AND expires_epoch > ?").bind(t, hash, appId, t).run();
  if ((res.meta?.changes ?? 0) !== 1) return null;
  const row = await db.prepare("SELECT member_id FROM login_transfers WHERE code_hash = ?").bind(hash).first<{ member_id: string }>();
  return row ? { memberId: row.member_id } : null;
}

// ---------- 會員的通行金鑰 ----------
export const MEMBER_PASSKEY_MAX = 20;
export interface MemberPasskeyRow {
  id: string;
  member_id: string;
  credential_id: string;
  public_key: string;
  alg: number;
  sign_count: number;
  name: string;
  app_id: string | null;
  created_at: string;
  last_used_at: string | null;
}

export async function listMemberPasskeys(db: D1Database, memberId: string): Promise<MemberPasskeyRow[]> {
  return (await db.prepare("SELECT * FROM member_passkeys WHERE member_id = ? ORDER BY created_at").bind(memberId).all<MemberPasskeyRow>()).results ?? [];
}
export async function memberPasskeyByCredential(db: D1Database, credentialId: string): Promise<MemberPasskeyRow | null> {
  return db.prepare("SELECT * FROM member_passkeys WHERE credential_id = ?").bind(credentialId).first<MemberPasskeyRow>();
}
export async function addMemberPasskey(db: D1Database, v: { memberId: string; credentialId: string; publicKey: string; alg: number; signCount: number; name: string; appId: string | null; requestId: string }, now: Date): Promise<string> {
  const id = uuidv7(now.getTime());
  await db.batch([
    db
      .prepare("INSERT INTO member_passkeys (id, member_id, credential_id, public_key, alg, sign_count, name, app_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, v.memberId, v.credentialId, v.publicKey, v.alg, v.signCount, v.name.slice(0, 40), v.appId, taipeiIso(now)),
    auditStatement(db, { actorType: "member", actorId: v.memberId, action: "member_passkey.add", targetType: "passkey", targetId: id, appId: v.appId, result: "success", requestId: v.requestId }, now),
  ]);
  return id;
}
export async function deleteMemberPasskey(db: D1Database, memberId: string, id: string): Promise<boolean> {
  return ((await db.prepare("DELETE FROM member_passkeys WHERE id = ? AND member_id = ?").bind(id, memberId).run()).meta?.changes ?? 0) > 0;
}
export async function touchMemberPasskey(db: D1Database, id: string, signCount: number, now: Date): Promise<void> {
  await db.prepare("UPDATE member_passkeys SET sign_count = ?, last_used_at = ? WHERE id = ?").bind(signCount, taipeiIso(now), id).run();
}
