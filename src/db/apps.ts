// Data access for the App registry, App status switch, sign-in nonces and App sessions (ADR 0011).
import { hashSecret, randomToken, timingSafeEqual, uuidv7 } from "../lib/crypto";
import { NEVER_EXPIRES_SECONDS } from "./identity";
import { errorLog } from "../lib/safe-error";
import { epochSeconds, taipeiIso } from "../lib/time";
import { UnavailableError } from "../lib/transient";
import { appDefinition, parseApp, type AppEntry, type AppStatus } from "../apps/registry";
import { auditStatement } from "./audit";

// ---------- registry (memory cache, 30 seconds per isolate; ADR 0069) ----------
//
// Only finished data is kept between requests, never a promise. Cloudflare drops the rest of a request whose client went
// away: a promise shared through a module variable is then never settled and never cleared, and every later request of
// that isolate fails until the isolate ends (2026-12-20～23: about 700 answers with 500 in three days).

/** A registration or status change reaches every location within this time. Memory only (never a table). */
export const REGISTRY_CACHE_MS = 30 * 1000;
/** When the database cannot be read, the last good copy is used up to this age; after that every App is refused. */
export const REGISTRY_STALE_MS = 5 * 60 * 1000;
/** While an older copy is in use, the database is asked again this often. */
const RETRY_MS = 5 * 1000;

interface Snapshot {
  db: D1Database;
  loadedAt: number;
  /** Set while the database cannot be read: until then this copy is used without asking again. */
  retryAt: number;
  apps: Map<string, AppEntry>;
  invalid: string[];
}

let snapshot: Snapshot | null = null;
/** Goes up when the registry changes here, so a read that started before the change is not kept. */
let generation = 0;

export function clearAppCache(): void {
  snapshot = null;
  generation++;
}

async function read(db: D1Database, now: Date): Promise<Snapshot> {
  const [rows, overrides] = (await db.batch([
    db.prepare("SELECT app_id, definition FROM registered_apps ORDER BY app_id"),
    db.prepare("SELECT app_id, status FROM app_status_overrides"),
  ])) as unknown as [D1Result<{ app_id: string; definition: string }>, D1Result<{ app_id: string; status: AppStatus }>];
  const status = new Map((overrides.results ?? []).map((r) => [r.app_id, r.status]));
  const apps = new Map<string, AppEntry>();
  const invalid: string[] = [];
  for (const row of rows.results ?? []) {
    let app: AppEntry | undefined;
    try {
      app = parseApp(JSON.parse(row.definition));
      if (app.app_id !== row.app_id) app = undefined;
    } catch {
      app = undefined;
    }
    if (!app) {
      // A broken row is never used. Without a definition the App is unknown, which refuses sign-in (fail closed).
      invalid.push(row.app_id);
      console.error(JSON.stringify({ event: "registered_app.invalid", app_id: row.app_id }));
      continue;
    }
    const effective = status.get(app.app_id);
    apps.set(app.app_id, effective && effective !== app.status ? { ...app, status: effective } : app);
  }
  return { db, loadedAt: now.getTime(), retryAt: 0, apps, invalid };
}

/** The copy in memory, if it is for this database and younger than `maxAge`. */
function kept(db: D1Database, t: number, maxAge: number): Snapshot | null {
  const s = snapshot;
  return s && s.db === db && t >= s.loadedAt && t - s.loadedAt < maxAge ? s : null;
}

async function load(db: D1Database, now: Date): Promise<Snapshot> {
  const t = now.getTime();
  const fresh = kept(db, t, REGISTRY_CACHE_MS);
  if (fresh) return fresh;
  const old = kept(db, t, REGISTRY_STALE_MS);
  if (old && t < old.retryAt) return old;
  const started = generation;
  let failure: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const s = await read(db, now);
      // Every request reads for itself; the newest result is the one kept.
      if (started === generation && (!snapshot || snapshot.db !== db || snapshot.loadedAt <= s.loadedAt)) snapshot = s;
      return s;
    } catch (e) {
      failure = e;
    }
  }
  // Asked for again here: another request may have read it, or a change may have cleared it, in the meantime.
  const last = kept(db, t, REGISTRY_STALE_MS);
  console.error(JSON.stringify({ event: "app_registry.read_failed", using_copy_of_seconds: last ? Math.round((t - last.loadedAt) / 1000) : null, ...errorLog(failure) }));
  if (last) {
    last.retryAt = t + RETRY_MS;
    return last;
  }
  // Fail closed: with no usable copy no App is known, so nobody signs in.
  throw new UnavailableError("app registry unavailable", { cause: failure });
}

/** The registered App with its effective status (back-office switch applied), or undefined. */
export async function getApp(db: D1Database, appId: unknown, now: Date): Promise<AppEntry | undefined> {
  if (typeof appId !== "string" || appId.length > 32) return undefined;
  return (await load(db, now)).apps.get(appId);
}

export async function listApps(db: D1Database, now: Date): Promise<{ apps: AppEntry[]; invalid: string[] }> {
  const s = await load(db, now);
  return { apps: [...s.apps.values()], invalid: s.invalid };
}

/** True when `origin` is the web version of a registered App that has not been killed (CORS on /v1). */
export async function isAppWebOrigin(db: D1Database, origin: string, now: Date): Promise<boolean> {
  for (const app of (await load(db, now)).apps.values()) if (app.status !== "killed" && app.web_origins.includes(origin)) return true;
  return false;
}

export type SaveResult = "created" | "updated" | "exists" | "not_found";

/** Super admin only (checked by the caller). One batch: the App row and its audit entry. */
export async function saveApp(db: D1Database, app: AppEntry, mode: "create" | "update", actor: { memberId: string; requestId: string }, now: Date): Promise<SaveResult> {
  const existing = await db.prepare("SELECT 1 AS found FROM registered_apps WHERE app_id = ?").bind(app.app_id).first<{ found: number }>();
  if (mode === "create" && existing) return "exists";
  if (mode === "update" && !existing) return "not_found";
  const ts = taipeiIso(now);
  const definition = JSON.stringify(appDefinition(app));
  await db.batch([
    mode === "create"
      ? db.prepare("INSERT INTO registered_apps (app_id, definition, created_at, created_by, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?)").bind(app.app_id, definition, ts, actor.memberId, ts, actor.memberId)
      : db.prepare("UPDATE registered_apps SET definition = ?, updated_at = ?, updated_by = ? WHERE app_id = ?").bind(definition, ts, actor.memberId, app.app_id),
    auditStatement(db, { actorType: "staff", actorId: actor.memberId, action: mode === "create" ? "app.register" : "app.update", targetType: "app", targetId: app.app_id, appId: app.app_id, result: "success", requestId: actor.requestId, detail: { scopes: app.scopes_restricted ? app.scopes.join(" ") : "(all)", contact_purposes: app.contact_purposes.join(",") } }, now),
  ]);
  clearAppCache();
  return mode === "create" ? "created" : "updated";
}

/** The stored definition (without the status switch applied), for the edit form. */
export async function readStoredApp(db: D1Database, appId: string): Promise<AppEntry | null> {
  const row = await db.prepare("SELECT definition FROM registered_apps WHERE app_id = ?").bind(appId).first<{ definition: string }>();
  if (!row) return null;
  try {
    return parseApp(JSON.parse(row.definition));
  } catch {
    return null;
  }
}

export async function setAppStatus(db: D1Database, appId: string, status: AppStatus, reason: string | null, actor: { memberId: string; requestId: string }, now: Date): Promise<boolean> {
  const existing = await db.prepare("SELECT 1 AS found FROM registered_apps WHERE app_id = ?").bind(appId).first<{ found: number }>();
  if (!existing) return false;
  await db.batch([
    db
      .prepare(
        `INSERT INTO app_status_overrides (app_id, status, reason, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (app_id) DO UPDATE SET status = excluded.status, reason = excluded.reason, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      )
      .bind(appId, status, reason, taipeiIso(now), actor.memberId),
    auditStatement(db, { actorType: "staff", actorId: actor.memberId, action: `app.status.${status}`, targetType: "app", targetId: appId, appId, result: "success", requestId: actor.requestId }, now),
  ]);
  clearAppCache();
  return true;
}

export type DeleteAppResult = "ok" | "not_found" | "not_killed" | "has_members";

/**
 * Remove an App registration for good. Only a stopped (killed) App with no members can go, so nobody loses anything.
 * Its sessions, sign-in leftovers, webhook settings and service credential go with it; the audit log stays.
 */
export async function deleteApp(db: D1Database, appId: string, actor: { memberId: string; requestId: string }, now: Date): Promise<DeleteAppResult> {
  const stored = await db.prepare("SELECT 1 AS found FROM registered_apps WHERE app_id = ?").bind(appId).first<{ found: number }>();
  if (!stored) return "not_found";
  const effective = await db.prepare("SELECT status FROM app_status_overrides WHERE app_id = ?").bind(appId).first<{ status: AppStatus }>();
  const entry = await readStoredApp(db, appId);
  if ((effective?.status ?? entry?.status) !== "killed") return "not_killed";
  const members = await db.prepare("SELECT COUNT(*) AS n FROM member_apps WHERE app_id = ?").bind(appId).first<{ n: number }>();
  if ((members?.n ?? 0) > 0) return "has_members";
  await db.batch([
    db.prepare("DELETE FROM app_sessions WHERE app_id = ?").bind(appId),
    db.prepare("DELETE FROM app_nonces WHERE app_id = ?").bind(appId),
    db.prepare("DELETE FROM sso_codes WHERE app_id = ?").bind(appId),
    db.prepare("DELETE FROM webhook_events WHERE app_id = ?").bind(appId),
    db.prepare("DELETE FROM app_webhooks WHERE app_id = ?").bind(appId),
    db.prepare("DELETE FROM app_service_credentials WHERE app_id = ?").bind(appId),
    db.prepare("DELETE FROM app_handoff_reports WHERE app_id = ?").bind(appId),
    db.prepare("DELETE FROM app_status_overrides WHERE app_id = ?").bind(appId),
    db.prepare("DELETE FROM registered_apps WHERE app_id = ?").bind(appId),
    auditStatement(db, { actorType: "staff", actorId: actor.memberId, action: "app.delete", targetType: "app", targetId: appId, appId, result: "success", requestId: actor.requestId }, now),
  ]);
  clearAppCache();
  return "ok";
}

export interface AppStats {
  members: number;
  active_sessions: number;
  last_sign_in_at: string | null;
  status_reason: string | null;
  status_updated_at: string | null;
  integrated_version: string | null;
  integrated_reported_at: string | null;
  /** Standards the App reported it meets (keys of APP_STANDARDS). */
  standards: string[];
}

export async function appStats(db: D1Database, now: Date): Promise<Map<string, AppStats>> {
  const out = new Map<string, AppStats>();
  const at = (id: string): AppStats => {
    let s = out.get(id);
    if (!s) {
      s = { members: 0, active_sessions: 0, last_sign_in_at: null, status_reason: null, status_updated_at: null, integrated_version: null, integrated_reported_at: null, standards: [] };
      out.set(id, s);
    }
    return s;
  };
  const [members, sessions, overrides, reports] = await Promise.all([
    db.prepare("SELECT app_id, COUNT(*) AS n, MAX(last_seen_at) AS last FROM member_apps GROUP BY app_id").all<{ app_id: string; n: number; last: string | null }>(),
    db.prepare("SELECT app_id, COUNT(*) AS n FROM app_sessions WHERE revoked_epoch IS NULL AND expires_epoch > ? GROUP BY app_id").bind(epochSeconds(now)).all<{ app_id: string; n: number }>(),
    db.prepare("SELECT app_id, reason, updated_at FROM app_status_overrides").all<{ app_id: string; reason: string | null; updated_at: string }>(),
    db.prepare("SELECT app_id, integrated_version, reported_at, standards FROM app_handoff_reports").all<{ app_id: string; integrated_version: string; reported_at: string; standards: string | null }>(),
  ]);
  for (const r of members.results ?? []) Object.assign(at(r.app_id), { members: r.n, last_sign_in_at: r.last });
  for (const r of sessions.results ?? []) at(r.app_id).active_sessions = r.n;
  for (const r of overrides.results ?? []) Object.assign(at(r.app_id), { status_reason: r.reason, status_updated_at: r.updated_at });
  for (const r of reports.results ?? []) Object.assign(at(r.app_id), { integrated_version: r.integrated_version, integrated_reported_at: r.reported_at, standards: parseStandards(r.standards) });
  return out;
}

/**
 * The platform standards an App reports meeting (ADR 0021). `webhook`, `scope` and `contact_lookup` are also checked by
 * the central system itself (see appChecks); the others only the App can know.
 */
export const APP_STANDARDS = ["webhook", "delete_copy", "no_email_copy", "snapshot_reconcile", "least_scope", "in_app_delete"] as const;
export function parseStandards(raw: string | null): string[] {
  try {
    const v = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && (APP_STANDARDS as readonly string[]).includes(x)) : [];
  } catch {
    return [];
  }
}

/** `standards`: undefined keeps what was reported before (an App that only reports a version does not erase it). */
export async function reportIntegratedVersion(db: D1Database, appId: string, version: string, memberId: string, now: Date, standards?: string[]): Promise<void> {
  await db
    .prepare(
      `INSERT INTO app_handoff_reports (app_id, integrated_version, reported_at, reported_by, standards) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (app_id) DO UPDATE SET integrated_version = excluded.integrated_version, reported_at = excluded.reported_at, reported_by = excluded.reported_by,
         standards = COALESCE(excluded.standards, app_handoff_reports.standards)`,
    )
    .bind(appId, version, taipeiIso(now), memberId, standards ? JSON.stringify(standards) : null)
    .run();
}

/** What the central system can verify by itself for one App. */
export async function appChecks(db: D1Database, app: AppEntry): Promise<{ webhook_configured: boolean; webhook_failed_events: number; least_scope: boolean; service_credential: boolean }> {
  const [w, failed, svc] = await Promise.all([
    db.prepare("SELECT enabled FROM app_webhooks WHERE app_id = ?").bind(app.app_id).first<{ enabled: number }>(),
    db.prepare("SELECT COUNT(*) AS n FROM webhook_events WHERE app_id = ? AND status = 'failed'").bind(app.app_id).first<{ n: number }>(),
    db.prepare("SELECT 1 AS x FROM app_service_credentials WHERE app_id = ?").bind(app.app_id).first(),
  ]);
  return { webhook_configured: w?.enabled === 1, webhook_failed_events: failed?.n ?? 0, least_scope: app.scopes_restricted, service_credential: !!svc };
}

// ---------- sign-in nonces ----------

export const NONCE_TTL = 10 * 60;

export async function issueNonce(db: D1Database, appId: string, now: Date): Promise<string> {
  const nonce = randomToken();
  await db
    .prepare("INSERT INTO app_nonces (nonce_hash, app_id, expires_epoch, created_at) VALUES (?, ?, ?, ?)")
    .bind(await hashSecret(nonce), appId, epochSeconds(now) + NONCE_TTL, taipeiIso(now))
    .run();
  return nonce;
}

/** Consumes a nonce exactly once, and only for the App it was issued to. */
export async function consumeNonce(db: D1Database, nonce: string, appId: string, now: Date): Promise<boolean> {
  const t = epochSeconds(now);
  const res = await db
    .prepare("UPDATE app_nonces SET consumed_epoch = ? WHERE nonce_hash = ? AND app_id = ? AND consumed_epoch IS NULL AND expires_epoch > ?")
    .bind(t, await hashSecret(nonce), appId, t)
    .run();
  return res.meta.changes === 1;
}

// ---------- App sessions and refresh tokens ----------

// App 的登入永不過期（杜杜龍 2026-11-27；見 identity.ts 的 NEVER_EXPIRES_SECONDS）：登出、被停權或「登出所有裝置」才結束。
export const APP_REFRESH_TTL = NEVER_EXPIRES_SECONDS;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;

export interface AppSessionRow {
  id: string;
  member_id: string;
  app_id: string;
  refresh_hash: string;
  previous_refresh_hash: string | null;
  scope: string;
  auth_time_epoch: number;
  expires_epoch: number;
  revoked_epoch: number | null;
}

async function newRefresh(sessionId: string): Promise<{ token: string; hash: string }> {
  const secret = randomToken();
  return { token: `${sessionId}.${secret}`, hash: await hashSecret(secret) };
}

export async function createAppSession(
  db: D1Database,
  v: { memberId: string; appId: string; scope: string; deviceLabel: string | null; requestId: string; ssoId?: string; method?: "google" | "sso" | "transfer" | "passkey" },
  now: Date,
): Promise<{ session: AppSessionRow; refreshToken: string }> {
  const id = uuidv7(now.getTime());
  const refresh = await newRefresh(id);
  const t = epochSeconds(now);
  const ts = taipeiIso(now);
  await db.batch([
    db
      .prepare(
        `INSERT INTO app_sessions (id, member_id, app_id, refresh_hash, scope, device_label, auth_time_epoch, last_used_epoch, expires_epoch, created_at, sso_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(id, v.memberId, v.appId, refresh.hash, v.scope, v.deviceLabel, t, t, t + APP_REFRESH_TTL, ts, v.ssoId ?? null),
    db
      .prepare("INSERT INTO member_apps (member_id, app_id, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?) ON CONFLICT (member_id, app_id) DO UPDATE SET last_seen_at = excluded.last_seen_at")
      .bind(v.memberId, v.appId, ts, ts),
    auditStatement(db, { actorType: "member", actorId: v.memberId, action: "app.login", targetType: "app_session", targetId: id, appId: v.appId, result: "success", requestId: v.requestId, detail: { method: v.method ?? "google" } }, now),
  ]);
  return {
    session: { id, member_id: v.memberId, app_id: v.appId, refresh_hash: refresh.hash, previous_refresh_hash: null, scope: v.scope, auth_time_epoch: t, expires_epoch: t + APP_REFRESH_TTL, revoked_epoch: null },
    refreshToken: refresh.token,
  };
}

export type AppRefresh =
  | { kind: "ok"; session: AppSessionRow; refreshToken: string }
  | { kind: "invalid" }
  | { kind: "disabled" };

/**
 * Uses a refresh token (杜杜龍 2026-12-15，ADR 0065：登入永久維持，取消「重複使用就作廢」).
 * The token is no longer rotated: the same refresh token stays valid for as long as the session lives, so two tabs, two
 * requests at once, a lost answer or an App that failed to store a new token can never sign the member out.
 * A token rotated away before this rule (previous_refresh_hash) is accepted too. Nothing here ever revokes a session:
 * a session ends only by the member signing out, an administrator suspending the account, or the account being deleted.
 */
export async function rotateAppRefresh(db: D1Database, token: unknown, _requestId: string, now: Date): Promise<AppRefresh> {
  if (typeof token !== "string" || token.length > 200) return { kind: "invalid" };
  const dot = token.indexOf(".");
  const id = token.slice(0, dot);
  const secret = token.slice(dot + 1);
  if (dot <= 0 || !SESSION_ID.test(id) || !SECRET.test(secret)) return { kind: "invalid" };
  const t = epochSeconds(now);
  const row = await db
    .prepare(
      `SELECT s.id, s.member_id, s.app_id, s.refresh_hash, s.previous_refresh_hash, s.scope, s.auth_time_epoch, s.expires_epoch, s.revoked_epoch, m.status AS member_status
       FROM app_sessions s JOIN members m ON m.id = s.member_id WHERE s.id = ?`,
    )
    .bind(id)
    .first<AppSessionRow & { member_status: string }>();
  if (!row || row.revoked_epoch !== null || row.expires_epoch <= t) return { kind: "invalid" };
  const hash = await hashSecret(secret);
  const known = timingSafeEqual(hash, row.refresh_hash) || (!!row.previous_refresh_hash && timingSafeEqual(hash, row.previous_refresh_hash));
  if (!known) return { kind: "invalid" };
  if (row.member_status !== "active") return { kind: "disabled" };
  await db.batch([
    db.prepare("UPDATE app_sessions SET last_used_epoch = ?, expires_epoch = ? WHERE id = ? AND revoked_epoch IS NULL").bind(t, t + APP_REFRESH_TTL, id),
    db.prepare("UPDATE member_apps SET last_seen_at = ? WHERE member_id = ? AND app_id = ?").bind(taipeiIso(now), row.member_id, row.app_id),
  ]);
  return { kind: "ok", session: { ...row, expires_epoch: t + APP_REFRESH_TTL }, refreshToken: token };
}

/** True when the App session exists for this member and App, is not revoked or expired, and the member is active. */
export async function isAppSessionActive(db: D1Database, sessionId: string, memberId: string, appId: string, now: Date): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS ok FROM app_sessions s JOIN members m ON m.id = s.member_id
       WHERE s.id = ? AND s.member_id = ? AND s.app_id = ? AND s.revoked_epoch IS NULL AND s.expires_epoch > ? AND m.status = 'active'`,
    )
    .bind(sessionId, memberId, appId, epochSeconds(now))
    .first<{ ok: number }>();
  return row?.ok === 1;
}

export async function revokeAppSession(db: D1Database, v: { sessionId: string; memberId: string; appId: string; requestId: string }, now: Date): Promise<void> {
  await db.batch([
    db.prepare("UPDATE app_sessions SET revoked_epoch = ?, revoke_reason = 'logout' WHERE id = ? AND revoked_epoch IS NULL").bind(epochSeconds(now), v.sessionId),
    auditStatement(db, { actorType: "member", actorId: v.memberId, action: "app.logout", targetType: "app_session", targetId: v.sessionId, appId: v.appId, result: "success", requestId: v.requestId }, now),
  ]);
}

/** "Sign out everywhere": every App session, every central sign-in session and every OIDC refresh token of the member. */
export async function revokeEverything(db: D1Database, v: { memberId: string; appId: string | null; requestId: string }, now: Date): Promise<void> {
  const t = epochSeconds(now);
  await db.batch([
    db.prepare("UPDATE app_sessions SET revoked_epoch = ?, revoke_reason = 'logout_all' WHERE member_id = ? AND revoked_epoch IS NULL").bind(t, v.memberId),
    db.prepare("UPDATE device_sso SET revoked_epoch = ? WHERE member_id = ? AND revoked_epoch IS NULL").bind(t, v.memberId),
    db.prepare("UPDATE login_sessions SET revoked_epoch = ? WHERE member_id = ? AND revoked_epoch IS NULL").bind(t, v.memberId),
    db.prepare("UPDATE oauth_refresh_tokens SET revoked_epoch = ? WHERE member_id = ? AND revoked_epoch IS NULL").bind(t, v.memberId),
    auditStatement(db, { actorType: "member", actorId: v.memberId, action: "app.logout_all", targetType: "member", targetId: v.memberId, appId: v.appId, result: "success", requestId: v.requestId }, now),
  ]);
}
