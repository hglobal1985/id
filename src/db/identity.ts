// Data access for members, sign-in sessions, login flows, OIDC clients, codes and refresh tokens.
import { hashSecret, randomToken, uuidv7 } from "../lib/crypto";
import { epochSeconds, taipeiIso } from "../lib/time";
import { auditStatement } from "./audit";
import { ensureMemberNumber, rememberRandomNumber } from "./member-numbers";
import type { Provider, ProviderIdentity } from "../auth/providers";

/**
 * 登入「永不過期」（杜杜龍 2026-11-27）：會員中心網站、所有 App 與共用登入，只要沒有按登出、沒有被停權或「登出所有裝置」，就一直保持登入。
 * 資料庫裡用 100 年當作「不過期」；瀏覽器 Cookie 最多只保留約 400 天，所以每次使用時重新發一次（見 COOKIE_KEEP_SECONDS）。
 * Access Token 仍然是 15 分鐘（用 Refresh Token 自動換發，會員感覺不到）。
 */
export const NEVER_EXPIRES_SECONDS = 100 * 365 * 24 * 3600;
/** 瀏覽器 Cookie 的保存時間：瀏覽器上限約 400 天；每次使用都重新設定，等於不過期。 */
export const COOKIE_KEEP_SECONDS = 400 * 24 * 3600;

export const LIFETIME = {
  session: NEVER_EXPIRES_SECONDS,
  loginFlow: 10 * 60,
  authorizationCode: 60,
  accessToken: 15 * 60,
  idToken: 15 * 60,
  refreshToken: NEVER_EXPIRES_SECONDS,
} as const;

export interface MemberRow {
  id: string;
  google_sub: string;
  google_email: string | null;
  google_email_verified: number;
  google_picture_url: string | null;
  display_name: string | null;
  registration_country: string;
  status: "active" | "disabled" | "deleted";
  created_at: string;
  updated_at: string;
  last_login_at: string | null;
  avatar_url: string | null;
  avatar_source: "none" | "google" | "upload";
  amway_enabled: number;
  search_indexable: number;
  /** 1 once the member has changed the member number themselves. */
  number_customized: number;
  /** 安麗會員消費者勾了「不知道編號」（ADR 0063）。 */
  number_unknown: number;
}

/** The picture URL when it is an https address (Google serves profile pictures from googleusercontent.com). */
export function httpsOrNull(url: string | undefined | null): string | null {
  return url && /^https:\/\/[^\s]{1,500}$/.test(url) ? url : null;
}

export interface GoogleIdentity {
  sub: string;
  email?: string;
  emailVerified: boolean;
  name?: string;
  picture?: string;
}

/** 比對用的信箱寫法（去空白、小寫）。 */
export function emailNorm(email: string | undefined | null): string | null {
  const e = email?.trim().toLowerCase();
  return e && e.includes("@") && e.length <= 254 ? e : null;
}

/** members.google_sub 放的值：Google 是 sub 本身；其他登入方式建立的會員放「line:<userId>」這類代號（那一欄不能空、不能重複）。 */
function primaryKeyOf(g: ProviderIdentity): string {
  return g.provider === "google" ? g.sub : `${g.provider}:${g.sub}`;
}

function identityInsert(db: D1Database, g: ProviderIdentity, memberId: string, ts: string): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO member_identities (provider, subject, member_id, email, email_verified, private_email, linked_at, last_login_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (provider, subject) DO NOTHING`,
    )
    .bind(g.provider, g.sub, memberId, emailNorm(g.email), g.emailVerified ? 1 : 0, g.privateEmail ? 1 : 0, ts, ts);
}

/** 這個登入方式的帳號掛在哪位會員底下（沒有就是 null）。舊資料保險：Google 也查 members.google_sub，查到就補一列。 */
export async function memberOfIdentity(db: D1Database, g: ProviderIdentity, ts: string): Promise<MemberRow | null> {
  const linked = await db
    .prepare("SELECT m.* FROM member_identities i JOIN members m ON m.id = i.member_id WHERE i.provider = ? AND i.subject = ?")
    .bind(g.provider, g.sub)
    .first<MemberRow>();
  if (linked) return linked;
  if (g.provider !== "google") return null;
  const legacy = await db.prepare("SELECT * FROM members WHERE google_sub = ?").bind(g.sub).first<MemberRow>();
  if (legacy) await identityInsert(db, g, legacy.id, ts).run();
  return legacy ?? null;
}

/**
 * 自動連結（杜杜龍 2026-12-20）：新的登入方式給的是「已驗證的真實信箱」，而且剛好只有一位會員的已驗證登入信箱相同，
 * 就是同一個人。Apple 代轉信箱、沒有信箱、沒驗證、或同信箱有兩位以上會員，都不自動連結。
 */
async function memberByVerifiedEmail(db: D1Database, g: ProviderIdentity): Promise<MemberRow | null> {
  const email = emailNorm(g.email);
  if (!email || !g.emailVerified || g.privateEmail || email.endsWith("@privaterelay.appleid.com")) return null;
  const rows = await db
    .prepare(
      `SELECT m.* FROM members m WHERE m.status != 'deleted' AND (
         (lower(m.google_email) = ?1 AND m.google_email_verified = 1)
         OR m.id IN (SELECT member_id FROM member_identities WHERE email = ?1 AND email_verified = 1 AND private_email = 0)
       ) LIMIT 2`,
    )
    .bind(email)
    .all<MemberRow>();
  const found = rows.results ?? [];
  return found.length === 1 ? (found[0] ?? null) : null;
}

/** 每次登入：更新這個登入方式的信箱與時間；是會員最初那個登入方式時，連同會員主檔的信箱、大頭貼一起更新。 */
async function touchSignIn(db: D1Database, member: MemberRow, g: ProviderIdentity, ts: string): Promise<void> {
  const primary = member.google_sub === primaryKeyOf(g);
  const realEmail = g.privateEmail ? null : (g.email ?? null);
  await db.batch([
    db
      .prepare("UPDATE member_identities SET email = ?, email_verified = ?, private_email = ?, last_login_at = ? WHERE provider = ? AND subject = ?")
      .bind(emailNorm(g.email), g.emailVerified ? 1 : 0, g.privateEmail ? 1 : 0, ts, g.provider, g.sub),
    primary && (g.provider === "google" || realEmail || g.picture)
      ? db
          .prepare(
            `UPDATE members SET google_email = COALESCE(?, google_email), google_email_verified = CASE WHEN ? IS NULL THEN google_email_verified ELSE ? END,
               google_picture_url = COALESCE(?, google_picture_url),
               avatar_url = CASE WHEN avatar_source = 'google' AND ? IS NOT NULL THEN ? ELSE avatar_url END, last_login_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .bind(realEmail, realEmail, g.emailVerified ? 1 : 0, g.picture ?? null, httpsOrNull(g.picture), httpsOrNull(g.picture), ts, ts, member.id)
      : db.prepare("UPDATE members SET last_login_at = ?, updated_at = ? WHERE id = ?").bind(ts, ts, member.id),
  ]);
}

/** 把一個登入方式加到會員底下。已經屬於別的會員回 in_use（不搬，那是管理員合併的工作）。 */
export async function linkIdentity(db: D1Database, memberId: string, g: ProviderIdentity, now: Date, requestId: string, how: "member" | "auto"): Promise<"linked" | "already" | "in_use"> {
  const ts = taipeiIso(now);
  const owner = await memberOfIdentity(db, g, ts);
  if (owner) return owner.id === memberId ? "already" : "in_use";
  const realEmail = g.privateEmail || !g.emailVerified ? null : emailNorm(g.email);
  const res = await identityInsert(db, g, memberId, ts).run();
  if (!res.meta.changes) return (await memberOfIdentity(db, g, ts))?.id === memberId ? "already" : "in_use";
  await db.batch([
    // 會員原本沒有登入信箱（例如只用 LINE 且沒給信箱）：補上這次的真實信箱。
    db.prepare("UPDATE members SET google_email = ?, google_email_verified = 1, updated_at = ? WHERE id = ? AND google_email IS NULL AND ? IS NOT NULL").bind(realEmail, ts, memberId, realEmail),
    auditStatement(db, { actorType: how === "auto" ? "system" : "member", actorId: memberId, action: "member.identity.link", targetType: "member", targetId: memberId, result: "success", requestId, detail: { provider: g.provider, how } }, now),
  ]);
  return "linked";
}

export interface IdentityRow {
  provider: Provider;
  subject: string;
  email: string | null;
  private_email: number;
  linked_at: string;
}

export async function listIdentities(db: D1Database, memberId: string): Promise<IdentityRow[]> {
  const r = await db.prepare("SELECT provider, subject, email, private_email, linked_at FROM member_identities WHERE member_id = ? ORDER BY linked_at, provider").bind(memberId).all<IdentityRow>();
  return r.results ?? [];
}

/** 取消連結一種登入方式。只剩一種時不能取消（last_identity）；沒有這種登入方式回 not_found。 */
export async function unlinkProvider(db: D1Database, memberId: string, provider: Provider, now: Date, requestId: string): Promise<"unlinked" | "last_identity" | "not_found"> {
  const all = await listIdentities(db, memberId);
  const mine = all.filter((i) => i.provider === provider);
  if (!mine.length) return "not_found";
  const rest = all.filter((i) => i.provider !== provider);
  const keep = rest[0];
  if (!keep) return "last_identity";
  const ts = taipeiIso(now);
  await db.batch([
    db.prepare("DELETE FROM member_identities WHERE member_id = ? AND provider = ?").bind(memberId, provider),
    // 會員主檔記的是被取消的那個登入方式：改記剩下的其中一個（那一欄不能空）。
    db
      .prepare("UPDATE members SET google_sub = ?, updated_at = ? WHERE id = ? AND google_sub IN (" + mine.map(() => "?").join(",") + ")")
      .bind(keep.provider === "google" ? keep.subject : `${keep.provider}:${keep.subject}`, ts, memberId, ...mine.map((i) => (provider === "google" ? i.subject : `${provider}:${i.subject}`))),
    auditStatement(db, { actorType: "member", actorId: memberId, action: "member.identity.unlink", targetType: "member", targetId: memberId, result: "success", requestId, detail: { provider } }, now),
  ]);
  return "unlinked";
}

/**
 * 登入（或註冊）：找出這個登入方式掛在哪位會員底下；沒有的話先試自動連結（同一個已驗證信箱），再沒有才建立新會員。
 * linked = 這次是自動連結到原本的帳號。
 */
export async function signInWithIdentity(db: D1Database, g: ProviderIdentity, country: string, now: Date, requestId: string): Promise<{ member: MemberRow; created: boolean; linked: boolean }> {
  const ts = taipeiIso(now);
  const existing = await memberOfIdentity(db, g, ts);
  if (existing) {
    await touchSignIn(db, existing, g, ts);
    return { member: { ...existing, last_login_at: ts }, created: false, linked: false };
  }
  const same = await memberByVerifiedEmail(db, g);
  if (same && (await linkIdentity(db, same.id, g, now, requestId, "auto")) !== "in_use") {
    await touchSignIn(db, same, g, ts);
    return { member: { ...same, last_login_at: ts }, created: false, linked: true };
  }
  const id = uuidv7(now.getTime());
  const cc = /^[A-Z]{2}$/.test(country) && country !== "XX" && country !== "T1" ? country : "TW";
  const realEmail = g.privateEmail ? null : (g.email ?? null);
  const res = await db
    .prepare(
      `INSERT INTO members (id, google_sub, google_email, google_email_verified, google_picture_url, display_name,
         registration_country, status, created_at, updated_at, last_login_at, avatar_url, avatar_source)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)
       ON CONFLICT (google_sub) DO NOTHING`,
    )
    .bind(id, primaryKeyOf(g), realEmail, realEmail && g.emailVerified ? 1 : 0, g.picture ?? null, g.name?.slice(0, 100) ?? null, cc, ts, ts, ts, httpsOrNull(g.picture), httpsOrNull(g.picture) ? "google" : "none")
    .run();
  if (!res.meta.changes) {
    // Lost a race with a concurrent first sign-in for the same account.
    const row = await db.prepare("SELECT * FROM members WHERE google_sub = ?").bind(primaryKeyOf(g)).first<MemberRow>();
    if (!row) throw new Error("member upsert failed");
    await identityInsert(db, g, row.id, ts).run();
    return { member: row, created: false, linked: false };
  }
  await db.batch([
    identityInsert(db, g, id, ts),
    auditStatement(db, { actorType: "member", actorId: id, action: "member.create", targetType: "member", targetId: id, result: "success", requestId, detail: { provider: g.provider } }, now),
  ]);
  // Every member has a member number from the start (random, from the sign-up country).
  await ensureMemberNumber(db, id, cc, now, requestId);
  // 新會員預設就是 Amway 會員（杜杜龍 2026-12-03）：Amway 欄位直接顯示；不是會員的人自己勾「非Amway會員」。先記下隨機編號，之後取消會回到同一組。
  await rememberRandomNumber(db, id);
  await db.prepare("UPDATE members SET amway_enabled = 1 WHERE id = ?").bind(id).run();
  const member = await db.prepare("SELECT * FROM members WHERE id = ?").bind(id).first<MemberRow>();
  if (!member) throw new Error("member upsert failed");
  return { member, created: true, linked: false };
}

/** Google 登入（舊名稱，行為同 signInWithIdentity）。 */
export async function upsertMemberByGoogle(db: D1Database, g: GoogleIdentity, country: string, now: Date, requestId: string): Promise<{ member: MemberRow; created: boolean; linked: boolean }> {
  return signInWithIdentity(db, { ...g, provider: "google" }, country, now, requestId);
}

export async function getMember(db: D1Database, id: string): Promise<MemberRow | null> {
  return db.prepare("SELECT * FROM members WHERE id = ?").bind(id).first<MemberRow>();
}

// ---------- sessions ----------

export interface SessionRow {
  id: string;
  member_id: string;
  auth_time_epoch: number;
  expires_epoch: number;
  revoked_epoch: number | null;
  /** 最後一次用 passkey 確認的時間（沒有就是 null／undefined）。 */
  stepup_epoch?: number | null;
}

/**
 * 建立會員中心網站的登入。`carried`＝不是本人剛剛在這裡登入，是從 App 帶過來的（共用登入）：auth_time 記 0，
 * 所以金鑰這類危險操作一定要用 passkey 確認，不會因為「剛從 App 打開」就放行（ADR 0071）。一般使用完全一樣，也不會過期。
 */
export async function createSession(db: D1Database, memberId: string, now: Date, opts: { carried?: boolean } = {}): Promise<{ token: string; session: SessionRow }> {
  const token = randomToken();
  const session: SessionRow = {
    id: uuidv7(now.getTime()),
    member_id: memberId,
    auth_time_epoch: opts.carried ? 0 : epochSeconds(now),
    expires_epoch: epochSeconds(now) + LIFETIME.session,
    revoked_epoch: null,
  };
  await db
    .prepare(
      `INSERT INTO login_sessions (id, token_hash, member_id, auth_time_epoch, expires_epoch, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(session.id, await hashSecret(token), memberId, session.auth_time_epoch, session.expires_epoch, taipeiIso(now))
    .run();
  return { token, session };
}

/** Active session for a cookie token, or null (expired, revoked, unknown, or member not active). */
export async function findActiveSessionByToken(db: D1Database, token: string, now: Date): Promise<SessionRow | null> {
  const row = await db
    .prepare(
      `SELECT s.id, s.member_id, s.auth_time_epoch, s.expires_epoch, s.revoked_epoch
       FROM login_sessions s JOIN members m ON m.id = s.member_id
       WHERE s.token_hash = ? AND s.revoked_epoch IS NULL AND s.expires_epoch > ? AND m.status = 'active'`,
    )
    .bind(await hashSecret(token), epochSeconds(now))
    .first<SessionRow>();
  return row ?? null;
}

/** True when the session exists, is not revoked or expired, and its member is active. Fail closed. */
export async function isSessionActive(db: D1Database, sessionId: string, memberId: string, now: Date): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS ok FROM login_sessions s JOIN members m ON m.id = s.member_id
       WHERE s.id = ? AND s.member_id = ? AND s.revoked_epoch IS NULL AND s.expires_epoch > ? AND m.status = 'active'`,
    )
    .bind(sessionId, memberId, epochSeconds(now))
    .first<{ ok: number }>();
  return row?.ok === 1;
}

/** Revokes a sign-in session and every refresh token issued under it (all apps: linked logout). */
export async function revokeSession(db: D1Database, sessionId: string, now: Date): Promise<void> {
  const t = epochSeconds(now);
  await db.batch([
    db.prepare("UPDATE login_sessions SET revoked_epoch = ? WHERE id = ? AND revoked_epoch IS NULL").bind(t, sessionId),
    db.prepare("UPDATE oauth_refresh_tokens SET revoked_epoch = ? WHERE session_id = ? AND revoked_epoch IS NULL").bind(t, sessionId),
  ]);
}

// ---------- login flows ----------

export interface LoginFlowRow {
  id: string;
  browser_hash: string;
  state_hash: string | null;
  nonce: string | null;
  code_verifier: string | null;
  return_to: string;
  expires_epoch: number;
  used_epoch: number | null;
}

export async function createLoginFlow(db: D1Database, returnTo: string, now: Date): Promise<{ flowId: string; browserToken: string }> {
  const flowId = randomToken(16);
  const browserToken = randomToken();
  await db
    .prepare(`INSERT INTO login_flows (id, browser_hash, return_to, expires_epoch, created_at) VALUES (?, ?, ?, ?, ?)`)
    .bind(flowId, await hashSecret(browserToken), returnTo, epochSeconds(now) + LIFETIME.loginFlow, taipeiIso(now))
    .run();
  return { flowId, browserToken };
}

export async function getOpenLoginFlow(db: D1Database, flowId: string, now: Date): Promise<LoginFlowRow | null> {
  return db
    .prepare("SELECT * FROM login_flows WHERE id = ? AND used_epoch IS NULL AND expires_epoch > ?")
    .bind(flowId, epochSeconds(now))
    .first<LoginFlowRow>();
}

export async function startLoginFlow(db: D1Database, flowId: string, state: string, nonce: string, codeVerifier: string): Promise<void> {
  await db
    .prepare("UPDATE login_flows SET state_hash = ?, nonce = ?, code_verifier = ? WHERE id = ? AND used_epoch IS NULL")
    .bind(await hashSecret(state), nonce, codeVerifier, flowId)
    .run();
}

/** Atomically consumes the flow for a Google `state`. Returns null if unknown, expired or already used. */
export async function consumeLoginFlowByState(db: D1Database, state: string, now: Date): Promise<LoginFlowRow | null> {
  const t = epochSeconds(now);
  const row = await db
    .prepare("SELECT * FROM login_flows WHERE state_hash = ? AND used_epoch IS NULL AND expires_epoch > ?")
    .bind(await hashSecret(state), t)
    .first<LoginFlowRow>();
  if (!row) return null;
  const res = await db.prepare("UPDATE login_flows SET used_epoch = ? WHERE id = ? AND used_epoch IS NULL").bind(t, row.id).run();
  return res.meta.changes === 1 ? row : null;
}

// ---------- clients ----------

export interface ClientRow {
  client_id: string;
  name: string;
  client_secret_hash: string | null;
  token_endpoint_auth_method: "none" | "client_secret_basic" | "client_secret_post";
  redirect_uris: string;
  post_logout_redirect_uris: string;
  allowed_scopes: string;
  status: "active" | "disabled";
}

export async function getActiveClient(db: D1Database, clientId: string | undefined): Promise<ClientRow | null> {
  if (!clientId || clientId.length > 200) return null;
  return db.prepare("SELECT * FROM oauth_clients WHERE client_id = ? AND status = 'active'").bind(clientId).first<ClientRow>();
}

// ---------- authorization codes ----------

export interface CodeRow {
  code_hash: string;
  client_id: string;
  member_id: string;
  session_id: string;
  redirect_uri: string;
  scope: string;
  code_challenge: string;
  nonce: string | null;
  auth_time_epoch: number;
  expires_epoch: number;
  used_epoch: number | null;
}

export async function createAuthorizationCode(
  db: D1Database,
  v: Omit<CodeRow, "code_hash" | "expires_epoch" | "used_epoch">,
  now: Date,
): Promise<string> {
  const code = randomToken();
  await db
    .prepare(
      `INSERT INTO oauth_authorization_codes (code_hash, client_id, member_id, session_id, redirect_uri, scope, code_challenge, nonce,
         auth_time_epoch, expires_epoch, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      await hashSecret(code),
      v.client_id,
      v.member_id,
      v.session_id,
      v.redirect_uri,
      v.scope,
      v.code_challenge,
      v.nonce,
      v.auth_time_epoch,
      epochSeconds(now) + LIFETIME.authorizationCode,
      taipeiIso(now),
    )
    .run();
  return code;
}

export type CodeRedeem = { kind: "ok"; row: CodeRow } | { kind: "invalid" } | { kind: "replayed"; row: CodeRow };

/** Marks a code used exactly once. A second redemption is reported as `replayed`. */
export async function redeemAuthorizationCode(db: D1Database, code: string, now: Date): Promise<CodeRedeem> {
  const hash = await hashSecret(code);
  const row = await db.prepare("SELECT * FROM oauth_authorization_codes WHERE code_hash = ?").bind(hash).first<CodeRow>();
  if (!row) return { kind: "invalid" };
  if (row.used_epoch !== null) return { kind: "replayed", row };
  if (row.expires_epoch <= epochSeconds(now)) return { kind: "invalid" };
  const res = await db
    .prepare("UPDATE oauth_authorization_codes SET used_epoch = ? WHERE code_hash = ? AND used_epoch IS NULL")
    .bind(epochSeconds(now), hash)
    .run();
  return res.meta.changes === 1 ? { kind: "ok", row } : { kind: "replayed", row };
}

// ---------- refresh tokens ----------

export interface RefreshRow {
  token_hash: string;
  family_id: string;
  client_id: string;
  member_id: string;
  session_id: string;
  scope: string;
  auth_time_epoch: number;
  expires_epoch: number;
  rotated_epoch: number | null;
  revoked_epoch: number | null;
}

export async function createRefreshToken(
  db: D1Database,
  v: { familyId?: string; clientId: string; memberId: string; sessionId: string; scope: string; authTime: number },
  now: Date,
): Promise<string> {
  const token = randomToken();
  await db
    .prepare(
      `INSERT INTO oauth_refresh_tokens (token_hash, family_id, client_id, member_id, session_id, scope, auth_time_epoch, expires_epoch, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      await hashSecret(token),
      v.familyId ?? uuidv7(now.getTime()),
      v.clientId,
      v.memberId,
      v.sessionId,
      v.scope,
      v.authTime,
      epochSeconds(now) + LIFETIME.refreshToken,
      taipeiIso(now),
    )
    .run();
  return token;
}

export type RefreshUse = { kind: "ok"; row: RefreshRow } | { kind: "invalid" } | { kind: "reused"; row: RefreshRow };

/** Rotates a refresh token. Presenting an already-rotated token is reported as `reused`. */
export async function useRefreshToken(db: D1Database, token: string, now: Date): Promise<RefreshUse> {
  const hash = await hashSecret(token);
  const t = epochSeconds(now);
  const row = await db.prepare("SELECT * FROM oauth_refresh_tokens WHERE token_hash = ?").bind(hash).first<RefreshRow>();
  if (!row || row.revoked_epoch !== null) return { kind: "invalid" };
  if (row.rotated_epoch !== null) return { kind: "reused", row };
  if (row.expires_epoch <= t) return { kind: "invalid" };
  const res = await db
    .prepare("UPDATE oauth_refresh_tokens SET rotated_epoch = ? WHERE token_hash = ? AND rotated_epoch IS NULL AND revoked_epoch IS NULL")
    .bind(t, hash)
    .run();
  return res.meta.changes === 1 ? { kind: "ok", row } : { kind: "reused", row };
}

export async function revokeRefreshFamily(db: D1Database, familyId: string, now: Date): Promise<void> {
  await db
    .prepare("UPDATE oauth_refresh_tokens SET revoked_epoch = ? WHERE family_id = ? AND revoked_epoch IS NULL")
    .bind(epochSeconds(now), familyId)
    .run();
}

export async function revokeRefreshForSessionClient(db: D1Database, sessionId: string, clientId: string, now: Date): Promise<void> {
  await db
    .prepare("UPDATE oauth_refresh_tokens SET revoked_epoch = ? WHERE session_id = ? AND client_id = ? AND revoked_epoch IS NULL")
    .bind(epochSeconds(now), sessionId, clientId)
    .run();
}
