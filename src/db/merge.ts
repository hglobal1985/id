// 管理員合併重複帳號（杜杜龍 2026-12-20，ADR 0068）。把 drop 併進 keep：登入方式、通行金鑰、職務、通知、審核紀錄、人名簿綁定全部搬到 keep；
// 基本資料有衝突的欄位預設留 keep 的，`take` 裡列的欄位改用 drop 的；drop 之後不能再登入。不能復原，所以留稽核與合併紀錄（只記欄位代碼，不記值）。
import { taipeiIso, epochSeconds } from "../lib/time";
import { uuidv7 } from "../lib/crypto";
import { avatarKey, dropFiles, loadFile, storeFile } from "../lib/files";
import { AMWAY_FIELDS } from "../amway/fields";
import { EVENT_RETENTION_SECONDS } from "../webhooks/events";
import { auditStatement } from "./audit";
import { closeStaleReviewNotices } from "./amway";
import { forgetMemberStatements } from "./couples";
import { getMember, type MemberRow } from "./identity";
import { getActiveBinding } from "./spouse";
import { watchHglobal } from "./hglobal";
import { enqueueStatements } from "./webhooks";
import { getFieldDefinition } from "../profile/definitions";

export interface MergeMember {
  member_id: string;
  display_name: string | null;
  legal_name: string | null;
  avatar_url: string | null;
  providers: string[];
  status: string;
  created_at: string;
  last_login_at: string | null;
}

const jsonText = (s: string | null | undefined): string | null => {
  if (s == null) return null;
  try {
    const v = JSON.parse(s) as unknown;
    return v === null || v === "" ? null : typeof v === "string" ? v : JSON.stringify(v);
  } catch {
    return s;
  }
};

export async function mergeMember(db: D1Database, id: string): Promise<MergeMember | null> {
  const m = await getMember(db, id);
  if (!m || m.status === "deleted") return null;
  const [legal, ids] = await Promise.all([
    db.prepare("SELECT value FROM profile_field_values WHERE member_id = ? AND field_key = 'legal_name'").bind(id).first<{ value: string | null }>(),
    db.prepare("SELECT DISTINCT provider FROM member_identities WHERE member_id = ? ORDER BY provider").bind(id).all<{ provider: string }>(),
  ]);
  return { member_id: m.id, display_name: m.display_name, legal_name: jsonText(legal?.value), avatar_url: m.avatar_url, providers: (ids.results ?? []).map((r) => r.provider), status: m.status, created_at: m.created_at, last_login_at: m.last_login_at };
}

// ---------- 建議清單 ----------

/** 比對名字用：全半形統一、去空白與標點、小寫。 */
export function nameKey(s: string | null | undefined): string {
  return (s ?? "").normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
}

export type MergeReason = "same_legal_name" | "same_display_name" | "similar_name" | "same_email";
export interface NameRow extends MergeMember {
  email_key: string | null;
}

/** 全部會員的本名＋暱稱（App 自己做同音、繁簡比對時用；只有超級管理員拿得到）。 */
export async function mergeNames(db: D1Database): Promise<NameRow[]> {
  const rows = await db
    .prepare(
      `SELECT m.id, m.display_name, m.avatar_url, m.status, m.created_at, m.last_login_at, lower(m.google_email) AS email,
         (SELECT value FROM profile_field_values p WHERE p.member_id = m.id AND p.field_key = 'legal_name') AS legal,
         (SELECT group_concat(DISTINCT provider) FROM member_identities i WHERE i.member_id = m.id) AS providers
       FROM members m WHERE m.status != 'deleted' ORDER BY m.created_at`,
    )
    .all<{ id: string; display_name: string | null; avatar_url: string | null; status: string; created_at: string; last_login_at: string | null; email: string | null; legal: string | null; providers: string | null }>();
  return (rows.results ?? []).map((r) => ({
    member_id: r.id,
    display_name: r.display_name,
    legal_name: jsonText(r.legal),
    avatar_url: r.avatar_url,
    providers: r.providers ? r.providers.split(",").sort() : [],
    status: r.status,
    created_at: r.created_at,
    last_login_at: r.last_login_at,
    email_key: r.email,
  }));
}

/** 名字或信箱相同／相似的帳號，兩兩一組。夫妻（已綁定）不列。先註冊的排在 a。 */
export async function mergeSuggestions(db: D1Database, limit = 200): Promise<{ a: MergeMember; b: MergeMember; reasons: MergeReason[] }[]> {
  const all = await mergeNames(db);
  const spouses = await db.prepare("SELECT initiator_id AS a, partner_id AS b FROM spouse_bindings WHERE ended_at IS NULL").all<{ a: string; b: string }>();
  const married = new Set((spouses.results ?? []).flatMap((s) => [`${s.a}|${s.b}`, `${s.b}|${s.a}`]));
  const pairs = new Map<string, { a: NameRow; b: NameRow; reasons: Set<MergeReason> }>();
  const group = (keyOf: (m: NameRow) => string[], reason: MergeReason | ((x: NameRow, y: NameRow, key: string) => MergeReason)) => {
    const buckets = new Map<string, NameRow[]>();
    for (const m of all) for (const k of new Set(keyOf(m))) if (k.length >= 2) buckets.set(k, [...(buckets.get(k) ?? []), m]);
    for (const [key, list] of buckets) {
      if (list.length < 2 || list.length > 20) continue; // 太常見的字（例如「會員」）不當建議
      for (let i = 0; i < list.length; i++)
        for (let j = i + 1; j < list.length; j++) {
          const [a, b] = [list[i] as NameRow, list[j] as NameRow];
          if (married.has(`${a.member_id}|${b.member_id}`)) continue;
          const id = `${a.member_id}|${b.member_id}`;
          const p = pairs.get(id) ?? { a, b, reasons: new Set<MergeReason>() };
          p.reasons.add(typeof reason === "function" ? reason(a, b, key) : reason);
          pairs.set(id, p);
        }
    }
  };
  group((m) => (m.email_key ? [m.email_key] : []), "same_email");
  group(
    (m) => [nameKey(m.legal_name), nameKey(m.display_name)].filter(Boolean),
    (x, y, key) => (nameKey(x.legal_name) === key && nameKey(y.legal_name) === key ? "same_legal_name" : nameKey(x.display_name) === key && nameKey(y.display_name) === key ? "same_display_name" : "similar_name"),
  );
  const order: MergeReason[] = ["same_email", "same_legal_name", "same_display_name", "similar_name"];
  const strip = ({ email_key: _e, ...m }: NameRow): MergeMember => m;
  return [...pairs.values()]
    .map((p) => ({ a: strip(p.a), b: strip(p.b), reasons: order.filter((r) => p.reasons.has(r)) }))
    .sort((x, y) => order.indexOf(x.reasons[0] as MergeReason) - order.indexOf(y.reasons[0] as MergeReason))
    .slice(0, limit);
}

// ---------- 比對 ----------

export interface MergeField {
  key: string;
  group: "basic" | "profile" | "amway";
  label: string;
  keep: string | null;
  drop: string | null;
  /** 兩邊不一樣（都有值而且不同，或只有一邊有）。 */
  differs: boolean;
  /** 可以放進 take。keep 沒有、drop 有的欄位不用選，合併時自動帶過來。 */
  takeable: boolean;
}

const AMWAY_LABELS = new Map(AMWAY_FIELDS.map((f) => [f.key, f.label]));
const numberText = (r: { country: string; number: string } | null | undefined) => (r ? `${r.country}${r.number}` : null);

interface Sides {
  keep: MemberRow;
  drop: MemberRow;
  fields: MergeField[];
  blockers: string[];
}

async function compare(db: D1Database, keepId: string, dropId: string): Promise<Sides | null> {
  const [keep, drop] = await Promise.all([getMember(db, keepId), getMember(db, dropId)]);
  if (!keep || !drop || keep.status === "deleted" || drop.status === "deleted") return null;
  const pair = async <T>(sql: string) => Promise.all([keepId, dropId].map(async (id) => (await db.prepare(sql).bind(id).all<T>()).results ?? [])) as Promise<[T[], T[]]>;
  const [[kp, dp], [ka, da], [kn, dn], [ks, ds], keepSpouse, dropSpouse] = await Promise.all([
    pair<{ field_key: string; value: string | null }>("SELECT field_key, value FROM profile_field_values WHERE member_id = ?"),
    pair<{ field_key: string; value: string | null; pending_value: string | null }>("SELECT field_key, value, pending_value FROM amway_field_values WHERE member_id = ?"),
    pair<{ country: string; number: string }>("SELECT country, number FROM member_numbers WHERE member_id = ? AND position = 0"),
    pair<{ n: number }>("SELECT COUNT(*) AS n FROM social_links WHERE member_id = ?"),
    getActiveBinding(db, keepId),
    getActiveBinding(db, dropId),
  ]);
  const fields: MergeField[] = [];
  const add = (key: string, group: MergeField["group"], label: string, k: string | null, d: string | null, takeable = true) => {
    if (k === null && d === null) return;
    fields.push({ key, group, label, keep: k, drop: d, differs: k !== d, takeable: takeable && d !== null && k !== null && k !== d });
  };
  add("display_name", "basic", "暱稱", keep.display_name, drop.display_name);
  add("avatar", "basic", "頭像", keep.avatar_url, drop.avatar_url);
  add("member_number", "basic", "會員編號", numberText(kn[0]), numberText(dn[0]));
  add("social_links", "basic", "社群連結", ks[0]?.n ? `${ks[0].n} 個` : null, ds[0]?.n ? `${ds[0].n} 個` : null);
  for (const key of [...new Set([...kp, ...dp].map((r) => r.field_key))].sort()) {
    add(key, "profile", getFieldDefinition(key)?.label ?? key, jsonText(kp.find((r) => r.field_key === key)?.value), jsonText(dp.find((r) => r.field_key === key)?.value));
  }
  const amwayText = (r: { value: string | null; pending_value: string | null } | undefined) => jsonText(r?.pending_value ?? r?.value);
  for (const key of [...new Set([...ka, ...da].map((r) => r.field_key))].sort()) {
    // 保留方有夫妻綁定時獎銜和配偶共用，不能改用另一邊的。
    add(key, "amway", AMWAY_LABELS.get(key) ?? key, amwayText(ka.find((r) => r.field_key === key)), amwayText(da.find((r) => r.field_key === key)), !(key === "rank" && keepSpouse));
  }
  const blockers: string[] = [];
  if (keepId === dropId) blockers.push("same_member");
  if (dropSpouse) blockers.push(keepSpouse ? "both_have_spouse" : "drop_has_spouse");
  return { keep, drop, fields, blockers };
}

export const BLOCKER_TEXT: Readonly<Record<string, string>> = {
  same_member: "不能把帳號和自己合併。",
  drop_has_spouse: "要併掉的帳號有夫妻綁定：請改成保留這個帳號（夫妻關係才會留著），或先解除綁定。",
  both_have_spouse: "兩個帳號都有夫妻綁定：請先解除其中一個的綁定，再合併。",
  self_drop: "不能把正在操作的管理員帳號併掉，請改成保留這個帳號。",
};

export async function mergePreview(db: D1Database, keepId: string, dropId: string) {
  const s = await compare(db, keepId, dropId);
  if (!s) return null;
  const [keep, drop] = await Promise.all([mergeMember(db, keepId), mergeMember(db, dropId)]);
  return { keep, drop, fields: s.fields, blockers: s.blockers.map((code) => ({ code, message: BLOCKER_TEXT[code] ?? code })) };
}

// ---------- 合併 ----------

export type MergeResult = { ok: true; merge_id: string; taken: string[] } | { ok: false; reason: "not_found" | "invalid_take" | string };

export async function mergeMembers(
  db: D1Database,
  p: { keep: string; drop: string; take: Record<string, string>; by: string; issuer: string; files?: R2Bucket; requestId: string; appId: string | null },
  now: Date,
): Promise<MergeResult> {
  const s = await compare(db, p.keep, p.drop);
  if (!s) return { ok: false, reason: "not_found" };
  if (p.by === p.drop) s.blockers.push("self_drop");
  if (s.blockers[0]) return { ok: false, reason: s.blockers[0] };
  const takeable = new Set(s.fields.filter((f) => f.takeable).map((f) => f.key));
  const asked = Object.keys(p.take);
  if (asked.some((k) => p.take[k] !== "drop" || !takeable.has(k))) return { ok: false, reason: "invalid_take" };
  // 改用 drop 那一邊的欄位：管理員選的，加上 keep 沒有而 drop 有的（自動帶過來）。
  const moved = new Set([...asked, ...s.fields.filter((f) => f.keep === null && f.drop !== null).map((f) => f.key)]);
  const of = (group: MergeField["group"]) => s.fields.filter((f) => f.group === group && moved.has(f.key)).map((f) => f.key);
  const k = p.keep;
  const d = p.drop;
  const ts = taipeiIso(now);
  const t = epochSeconds(now);
  const st: D1PreparedStatement[] = [];
  const run = (sql: string, ...args: unknown[]) => st.push(db.prepare(sql).bind(...args));
  const marks = (n: number) => Array.from({ length: n }, () => "?").join(",");

  // 會員資料欄位
  for (const key of of("profile")) {
    for (const table of ["profile_field_values", "profile_visibility"]) {
      run(`DELETE FROM ${table} WHERE member_id = ? AND field_key = ?`, k, key);
      run(`UPDATE ${table} SET member_id = ? WHERE member_id = ? AND field_key = ?`, k, d, key);
    }
  }
  run("DELETE FROM profile_field_values WHERE member_id = ?", d);
  run("DELETE FROM profile_visibility WHERE member_id = ?", d);

  // Amway 欄位與審核紀錄：改用 drop 的欄位，keep 原本等待中的申請作廢；其餘欄位 drop 等待中的申請作廢。紀錄全部搬到 keep。
  const amway = of("amway");
  for (const key of amway) {
    run("UPDATE amway_review_requests SET status = 'superseded', decided_at = ? WHERE member_id = ? AND field_key = ? AND status = 'pending'", ts, k, key);
    run("DELETE FROM amway_field_values WHERE member_id = ? AND field_key = ?", k, key);
    run("UPDATE amway_field_values SET member_id = ? WHERE member_id = ? AND field_key = ?", k, d, key);
  }
  run(`UPDATE amway_review_requests SET status = 'superseded', decided_at = ? WHERE member_id = ? AND status = 'pending'${amway.length ? ` AND field_key NOT IN (${marks(amway.length)})` : ""}`, ts, d, ...amway);
  run("DELETE FROM amway_field_values WHERE member_id = ?", d);
  run("UPDATE amway_review_requests SET member_id = ? WHERE member_id = ?", k, d);
  run("UPDATE amway_review_requests SET decided_by = ? WHERE decided_by = ?", k, d);
  run("UPDATE amway_field_values SET reviewed_by = ? WHERE reviewed_by = ?", k, d);

  // 會員編號
  if (moved.has("member_number")) {
    run("DELETE FROM member_numbers WHERE member_id = ?", k);
    run("UPDATE member_numbers SET member_id = ? WHERE member_id = ?", k, d);
    run("UPDATE members SET number_customized = ?, number_unknown = ?, own_numbers = ?, reserved_number_country = ?, reserved_number = ? WHERE id = ?", s.drop.number_customized, s.drop.number_unknown, (s.drop as MemberRow & { own_numbers?: string | null }).own_numbers ?? null, (s.drop as MemberRow & { reserved_number_country?: string | null }).reserved_number_country ?? null, (s.drop as MemberRow & { reserved_number?: string | null }).reserved_number ?? null, k);
  } else run("DELETE FROM member_numbers WHERE member_id = ?", d);
  // 舊的公開網址代碼跟著到 keep（舊網址還找得到人）
  run("INSERT OR IGNORE INTO public_code_history (code, member_id, created_at) SELECT code, ?, created_at FROM public_code_history WHERE member_id = ?", k, d);
  run("DELETE FROM public_code_history WHERE member_id = ?", d);

  // 暱稱、頭像、社群連結
  if (moved.has("display_name")) run("UPDATE members SET display_name = ? WHERE id = ?", s.drop.display_name, k);
  if (moved.has("avatar")) {
    if (s.drop.avatar_source === "upload") {
      const row = await db.prepare("SELECT mime, data FROM member_avatars WHERE member_id = ?").bind(d).first<{ mime: string; data: unknown }>();
      const bytes = row ? await loadFile(p.files, avatarKey(d), row.data) : null;
      if (row && bytes) {
        const stored = await storeFile(p.files, avatarKey(k), row.mime, bytes);
        run("INSERT INTO member_avatars (member_id, mime, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (member_id) DO UPDATE SET mime = excluded.mime, data = excluded.data, updated_at = excluded.updated_at", k, row.mime, stored, ts);
        run("UPDATE members SET avatar_url = ?, avatar_source = 'upload' WHERE id = ?", `${p.issuer}/avatar/${k}?v=${t}`, k);
      }
    } else {
      run("DELETE FROM member_avatars WHERE member_id = ?", k);
      run("UPDATE members SET avatar_url = ?, avatar_source = ?, google_picture_url = ? WHERE id = ?", s.drop.avatar_url, s.drop.avatar_source, s.drop.google_picture_url, k);
    }
  }
  run("DELETE FROM member_avatars WHERE member_id = ?", d);
  if (moved.has("social_links")) {
    run("DELETE FROM social_links WHERE member_id = ?", k);
    run("UPDATE social_links SET member_id = ? WHERE member_id = ?", k, d);
  } else run("DELETE FROM social_links WHERE member_id = ?", d);

  // 登入方式、通行金鑰、通知、同意紀錄、人名簿綁定：全部搬到 keep
  run("UPDATE member_identities SET member_id = ? WHERE member_id = ?", k, d);
  run("UPDATE members SET google_email = ?, google_email_verified = ? WHERE id = ? AND google_email IS NULL AND ? IS NOT NULL", s.drop.google_email, s.drop.google_email_verified, k, s.drop.google_email);
  for (const table of ["member_passkeys", "passkeys", "notifications", "consent_records"]) run(`UPDATE ${table} SET member_id = ? WHERE member_id = ?`, k, d);
  run("UPDATE people SET merged_into = ? WHERE merged_into = ?", k, d);
  // 職務、額外權限、協助窗口範圍、用過的 App、獎章樣式：兩邊合在一起（keep 已有的不動）
  run("INSERT OR IGNORE INTO staff_roles (member_id, role, granted_at, granted_by) SELECT ?, role, granted_at, granted_by FROM staff_roles WHERE member_id = ?", k, d);
  run("INSERT OR IGNORE INTO staff_grants (member_id, permission, scope, granted_at, granted_by) SELECT ?, permission, scope, granted_at, granted_by FROM staff_grants WHERE member_id = ?", k, d);
  run("INSERT OR IGNORE INTO assist_scopes (member_id, scope_type, value_norm, value_label, granted_by, granted_at) SELECT ?, scope_type, value_norm, value_label, granted_by, granted_at FROM assist_scopes WHERE member_id = ?", k, d);
  run("UPDATE OR IGNORE assist_scopes SET value_norm = ? WHERE scope_type = 'member' AND value_norm = ?", k, d);
  run("INSERT OR IGNORE INTO member_apps (member_id, app_id, first_seen_at, last_seen_at) SELECT ?, app_id, first_seen_at, last_seen_at FROM member_apps WHERE member_id = ?", k, d);
  run("INSERT OR IGNORE INTO member_badge_sets (member_id, set_id, updated_at) SELECT ?, set_id, updated_at FROM member_badge_sets WHERE member_id = ?", k, d);
  for (const table of ["staff_roles", "staff_grants", "member_apps", "member_badge_sets", "member_hglobal", "login_transfers", "oauth_authorization_codes", "passkey_challenges"]) run(`DELETE FROM ${table} WHERE member_id = ?`, d);
  run("DELETE FROM assist_scopes WHERE member_id = ? OR (scope_type = 'member' AND value_norm = ?)", d, d);
  run("DELETE FROM spouse_candidates WHERE member_id = ? OR candidate_member_id = ?", d, d);
  for (const table of ["staff_roles", "staff_grants", "assist_scopes"]) run(`UPDATE ${table} SET granted_by = ? WHERE granted_by = ?`, k, d);
  // 夫妻名單裡手動建立、連到 drop 的那一筆只留名字（有綁定的不會走到這裡）
  st.push(...forgetMemberStatements(db, d));

  // drop 不能再登入：所有登入失效，帳號關閉（和刪除帳號一樣匿名化，登入方式已經搬走）
  run("UPDATE login_sessions SET revoked_epoch = ? WHERE member_id = ? AND revoked_epoch IS NULL", t, d);
  run("UPDATE oauth_refresh_tokens SET revoked_epoch = ? WHERE member_id = ? AND revoked_epoch IS NULL", t, d);
  run("UPDATE app_sessions SET revoked_epoch = ?, revoke_reason = 'merged' WHERE member_id = ? AND revoked_epoch IS NULL", t, d);
  run("UPDATE device_sso SET revoked_epoch = ? WHERE member_id = ? AND revoked_epoch IS NULL", t, d);
  run(
    `UPDATE members SET status = 'deleted', amway_enabled = 0, google_sub = 'merged:' || id, google_email = NULL, google_email_verified = 0,
       google_picture_url = NULL, display_name = NULL, avatar_url = NULL, avatar_source = 'none', updated_at = ? WHERE id = ?`,
    ts,
    d,
  );
  run("UPDATE members SET updated_at = ? WHERE id = ?", ts, k);

  // 通知兩邊用過的每一款 App（有開 webhook 的）：member.merged {kept, dropped}
  const apps = await db
    .prepare("SELECT DISTINCT ma.app_id AS app_id FROM member_apps ma JOIN app_webhooks w ON w.app_id = ma.app_id AND w.enabled = 1 WHERE ma.member_id IN (?, ?)")
    .bind(k, d)
    .all<{ app_id: string }>();
  let n = 0;
  for (const { app_id } of apps.results ?? []) {
    run(
      "INSERT INTO webhook_events (id, app_id, member_id, type, fields, detail, created_at, status, attempts, next_attempt_epoch, purge_epoch) VALUES (?, ?, ?, 'member.merged', NULL, ?, ?, 'pending', 0, ?, ?)",
      `evt_${uuidv7(now.getTime() + 50 + n++)}`,
      app_id,
      k,
      JSON.stringify({ kept: k, dropped: d }),
      ts,
      t,
      t + EVENT_RETENTION_SECONDS,
    );
  }
  const taken = [...moved].sort();
  if (taken.length) st.push(...(await enqueueStatements(db, k, "member.profile_changed", taken, now)));

  const mergeId = uuidv7(now.getTime());
  const takes = JSON.stringify(Object.fromEntries(taken.map((key) => [key, "drop"])));
  run("INSERT INTO member_merges (id, kept, dropped, merged_by, takes, created_at, created_epoch) VALUES (?, ?, ?, ?, ?, ?, ?)", mergeId, k, d, p.by, takes, ts, t);
  st.push(auditStatement(db, { actorType: "staff", actorId: p.by, action: "member.merge", targetType: "member", targetId: k, result: "success", appId: p.appId, requestId: p.requestId, detail: { dropped: d, fields: taken.join(",") } }, now));
  st.push(closeStaleReviewNotices(db, ts));
  await db.batch(st);
  // 批次寫入之後的收尾：失敗也不影響合併結果
  try {
    await watchHglobal(db, now, [k]);
    await dropFiles(p.files, [avatarKey(d)]);
  } catch {
    console.log(JSON.stringify({ job: "member.merge.cleanup", error: true }));
  }
  return { ok: true, merge_id: mergeId, taken };
}

/** 合併紀錄（給 App 補抓；只有編號與時間）。since＝上次拿到的 next_since（秒）。 */
export async function mergedSince(db: D1Database, since: number, limit: number): Promise<{ merges: { kept: string; dropped: string; merged_at: string }[]; next_since: number }> {
  const rows = await db.prepare("SELECT kept, dropped, created_at, created_epoch FROM member_merges WHERE created_epoch >= ? ORDER BY created_epoch, id LIMIT ?").bind(since, limit).all<{ kept: string; dropped: string; created_at: string; created_epoch: number }>();
  const list = rows.results ?? [];
  const last = list[list.length - 1];
  return { merges: list.map((r) => ({ kept: r.kept, dropped: r.dropped, merged_at: r.created_at })), next_since: list.length === limit && last ? last.created_epoch : last ? last.created_epoch + 1 : since };
}
