// 會員資料協助窗口的資料存取（ADR 0041，杜杜龍 2026-12-08）。規則在 src/assist/rules.ts。
// 窗口來源：(1) 中心已審核的審核員，自動成為自己中心的窗口；(2) 超級管理員指定的範圍（assist_scopes）。
// 超級管理員與總部秘書可以處理全部會員，不需要範圍。
import { shortRank } from "../amway/rank-short";
import { rankPartners } from "./rank-sync";
import { rankEnglishName } from "../amway/rank-codes";
import { GROUP_FIELD, GROUP_TYPES, groupKey, planAlias, scopeCovers, scopeNorm, type AliasMap, type GroupType, type MemberKeys, type ScopeRef, type ScopeType } from "../assist/rules";
import { normTerm, matchScore } from "../vocab/terms";
import { taipeiIso } from "../lib/time";
import { ROLE_LABELS, type Role } from "../admin/roles";
import { isAppAssignable } from "../admin/assign";
import { approvedCenterOf } from "./center-members";
import { memberBriefs } from "./member-bulk";
import { listOptions } from "./amway";
import { pageActiveMembers, type JoinCursor, type MemberOrder } from "./staff-directory";
import { chunks, likeEscape } from "../lib/paging";


export const isAdminRole = (roles: readonly Role[]): boolean => roles.includes("super_admin") || roles.includes("secretary");

// ---------- aliases ----------
export type AliasMaps = Record<GroupType, AliasMap>;

export async function loadAliasMaps(db: D1Database): Promise<AliasMaps> {
  const r = await db.prepare("SELECT type, from_norm, to_norm, to_label FROM assist_aliases").all<{ type: string; from_norm: string; to_norm: string; to_label: string }>();
  const out = Object.fromEntries(GROUP_TYPES.map((t) => [t, new Map()])) as unknown as AliasMaps;
  for (const x of r.results ?? []) (out as Record<string, AliasMap>)[x.type]?.set(x.from_norm, { norm: x.to_norm, label: x.to_label });
  return out;
}

export async function saveAlias(db: D1Database, type: GroupType, from: string[], to: string, by: string, now: Date): Promise<number> {
  const maps = await loadAliasMaps(db);
  const changes = planAlias(maps[type], from, to);
  if (!changes.length) return 0;
  const ts = taipeiIso(now);
  await db.batch(
    changes.map((c) =>
      db
        .prepare(
          `INSERT INTO assist_aliases (type, from_norm, to_norm, to_label, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (type, from_norm) DO UPDATE SET to_norm = excluded.to_norm, to_label = excluded.to_label, created_by = excluded.created_by, created_at = excluded.created_at`,
        )
        .bind(type, c.from_norm, c.to_norm, c.to_label, by, ts),
    ),
  );
  return changes.length;
}

/** 取消合併：from 列出的寫法各自還原；to 指定一組時，併進這組的全部寫法一起還原。 */
export async function removeAlias(db: D1Database, type: GroupType, from: string[], to: string | null): Promise<number> {
  const stmts: D1PreparedStatement[] = from.map((f) => db.prepare("DELETE FROM assist_aliases WHERE type = ? AND from_norm = ?").bind(type, normTerm(f)));
  if (to) {
    const maps = await loadAliasMaps(db);
    stmts.push(db.prepare("DELETE FROM assist_aliases WHERE type = ? AND to_norm = ?").bind(type, scopeNorm(to, maps[type])));
  }
  if (!stmts.length) return 0;
  const res = await db.batch(stmts);
  return res.reduce((n, r) => n + (r.meta.changes ?? 0), 0);
}

// ---------- who has which field value ----------
export interface ValueRow {
  id: string;
  at: string;
  raw: string | null;
}

/** 啟用中、有開 Amway 專區的會員，某個欄位實際填的文字。 */
export async function valueRows(db: D1Database, field: string): Promise<ValueRow[]> {
  const r = await db
    .prepare(
      `SELECT v.member_id AS id, m.created_at AS at, v.value AS value FROM amway_field_values v JOIN members m ON m.id = v.member_id
       WHERE v.field_key = ? AND m.status = 'active' AND m.amway_enabled = 1 AND v.value IS NOT NULL`,
    )
    .bind(field)
    .all<{ id: string; at: string; value: string }>();
  return (r.results ?? []).map((x) => {
    let raw: string | null = null;
    try {
      const v = JSON.parse(x.value) as unknown;
      raw = typeof v === "string" ? v : null;
    } catch {
      /* unreadable value: no group */
    }
    return { id: x.id, at: x.at, raw };
  });
}

/** 一個會員在四種群組各屬於哪一組（組代號）。 */
export async function memberKeysOf(db: D1Database, memberId: string, maps: AliasMaps): Promise<MemberKeys> {
  const r = await db
    .prepare(
      `SELECT v.field_key AS field_key, v.value AS value FROM amway_field_values v JOIN members m ON m.id = v.member_id
       WHERE v.member_id = ? AND m.amway_enabled = 1 AND v.field_key IN (${GROUP_TYPES.map(() => "?").join(",")})`,
    )
    .bind(memberId, ...GROUP_TYPES.map((t) => GROUP_FIELD[t]))
    .all<{ field_key: string; value: string | null }>();
  const groups: MemberKeys["groups"] = {};
  for (const x of r.results ?? []) {
    const type = GROUP_TYPES.find((t) => GROUP_FIELD[t] === x.field_key);
    if (!type || x.value === null) continue;
    try {
      const k = groupKey(JSON.parse(x.value), maps[type]);
      if (k) groups[type] = k.norm;
    } catch {
      /* skip */
    }
  }
  return { id: memberId, groups };
}

// ---------- helpers (assigned scopes) ----------
export interface ScopeView {
  type: ScopeType;
  value: string;
  source: "assigned" | "auto";
}
interface ScopeRow {
  member_id: string;
  scope_type: string;
  value_norm: string;
  value_label: string;
}

async function assignedScopes(db: D1Database, memberId?: string): Promise<ScopeRow[]> {
  const q = memberId ? db.prepare("SELECT member_id, scope_type, value_norm, value_label FROM assist_scopes WHERE member_id = ? ORDER BY scope_type, value_label").bind(memberId) : db.prepare("SELECT member_id, scope_type, value_norm, value_label FROM assist_scopes ORDER BY member_id, scope_type, value_label");
  return ((await q.all<ScopeRow>()).results ?? []) as ScopeRow[];
}

/** 超級管理員指定的完整清單：整份取代（空清單＝移除這位窗口）。 */
export async function setScopes(db: D1Database, memberId: string, scopes: { type: ScopeType; value: string }[], by: string, now: Date): Promise<void> {
  const maps = await loadAliasMaps(db);
  const ts = taipeiIso(now);
  const stmts: D1PreparedStatement[] = [db.prepare("DELETE FROM assist_scopes WHERE member_id = ?").bind(memberId)];
  const seen = new Set<string>();
  for (const s of scopes) {
    const norm = s.type === "member" ? s.value : scopeNorm(s.value, maps[s.type]);
    const key = `${s.type}\n${norm}`;
    if (seen.has(key)) continue;
    seen.add(key);
    stmts.push(db.prepare("INSERT INTO assist_scopes (member_id, scope_type, value_norm, value_label, granted_by, granted_at) VALUES (?, ?, ?, ?, ?, ?)").bind(memberId, s.type, norm, s.value.normalize("NFC").trim(), by, ts));
  }
  await db.batch(stmts);
}

export interface HelperView {
  member_id: string;
  scopes: ScopeView[];
}

/** 所有窗口：手動指定的，加上中心已審核的審核員（自動帶自己中心）。 */
export async function listHelpers(db: D1Database): Promise<HelperView[]> {
  const byMember = new Map<string, ScopeView[]>();
  for (const r of await assignedScopes(db)) {
    if (!byMember.has(r.member_id)) byMember.set(r.member_id, []);
    byMember.get(r.member_id)!.push({ type: r.scope_type as ScopeType, value: r.value_label, source: "assigned" });
  }
  const rev = await db.prepare("SELECT DISTINCT member_id FROM staff_roles WHERE role = 'reviewer'").all<{ member_id: string }>();
  // All reviewers are checked at the same time (they were asked one after another).
  const reviewers = (rev.results ?? []).map((x) => x.member_id);
  const centers = await Promise.all(reviewers.map((id) => approvedCenterOf(db, id)));
  reviewers.forEach((id, i) => {
    const c = centers[i]?.center;
    if (!c) return;
    if (!byMember.has(id)) byMember.set(id, []);
    byMember.get(id)!.unshift({ type: "center", value: c.label, source: "auto" });
  });
  return [...byMember].map(([member_id, scopes]) => ({ member_id, scopes }));
}

export interface Caller {
  /** 超級管理員、總部秘書：全部會員。 */
  all: boolean;
  scopes: (ScopeRef & { value: string; source: "assigned" | "auto" })[];
}

/** 呼叫者的窗口身分：手動指定的範圍＋（審核員）自己中心。 */
export async function callerScopes(db: D1Database, memberId: string, roles: readonly Role[], maps?: AliasMaps): Promise<Caller> {
  const m = maps ?? (await loadAliasMaps(db));
  const scopes: Caller["scopes"] = [];
  const [assigned, own] = await Promise.all([assignedScopes(db, memberId), roles.includes("reviewer") ? approvedCenterOf(db, memberId) : null]);
  for (const r of assigned) {
    const type = r.scope_type as ScopeType;
    scopes.push({ type, norm: type === "member" ? r.value_norm : scopeNorm(r.value_norm, m[type]), value: r.value_label, source: "assigned" });
  }
  const c = own?.center;
  if (c) scopes.unshift({ type: "center", norm: scopeNorm(c.label, m.center), value: c.label, source: "auto" });
  return { all: isAdminRole(roles), scopes };
}

/** 窗口能不能處理這位會員（不含「不能處理自己」，由呼叫端檢查）。 */
export async function covers(db: D1Database, caller: Caller, targetId: string): Promise<boolean> {
  if (caller.all) return true;
  if (!caller.scopes.length) return false;
  const direct = caller.scopes.some((s) => s.type === "member" && s.norm === targetId);
  if (direct) return true;
  if (!caller.scopes.some((s) => s.type !== "member")) return false;
  const keys = await memberKeysOf(db, targetId, await loadAliasMaps(db));
  return caller.scopes.some((s) => scopeCovers(s, keys));
}

// ---------- groups listing (super admin) ----------
export interface GroupView {
  name: string;
  norm: string;
  aliases: string[];
  member_count: number;
}

export async function listGroups(db: D1Database, type: GroupType, q: string, limit: number, after: { count: number; norm: string } | null): Promise<{ groups: GroupView[]; next: { count: number; norm: string } | null; all: Map<string, GroupView> }> {
  const maps = await loadAliasMaps(db);
  const spellings = new Map<string, Map<string, number>>(); // group norm → raw spelling → members
  const label = new Map<string, string>();
  for (const row of await valueRows(db, GROUP_FIELD[type])) {
    const k = groupKey(row.raw, maps[type]);
    if (!k) continue;
    if (!spellings.has(k.norm)) spellings.set(k.norm, new Map());
    const raw = (row.raw as string).normalize("NFC").trim();
    spellings.get(k.norm)!.set(raw, (spellings.get(k.norm)!.get(raw) ?? 0) + 1);
  }
  for (const to of maps[type].values()) label.set(to.norm, to.label);
  // Unmerged groups are named after their most used spelling (ties: the first in sort order).
  for (const [norm, sp] of spellings) {
    if (label.has(norm)) continue;
    label.set(norm, [...sp].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]![0]);
  }
  // Aliases that point to a group also show even when nobody uses that spelling now.
  const merged = new Map<string, Set<string>>();
  for (const [from, to] of maps[type]) {
    if (!merged.has(to.norm)) merged.set(to.norm, new Set());
    merged.get(to.norm)!.add(from);
  }
  const all = new Map<string, GroupView>();
  for (const [norm, sp] of spellings) {
    const name = label.get(norm) ?? norm;
    const names = new Set([...sp.keys(), ...(merged.get(norm) ?? [])]);
    const aliases = [...names].filter((n) => normTerm(n) !== normTerm(name) || n !== name).filter((n) => n !== name).sort();
    all.set(norm, { name, norm, aliases, member_count: [...sp.values()].reduce((a, b) => a + b, 0) });
  }
  const needle = q.trim();
  let list = [...all.values()];
  if (needle) list = list.filter((g) => matchScore(g.name, needle) > 0 || g.aliases.some((a) => matchScore(a, needle) > 0));
  list.sort((a, b) => b.member_count - a.member_count || (a.norm < b.norm ? -1 : 1));
  if (after) list = list.filter((g) => g.member_count < after.count || (g.member_count === after.count && g.norm > after.norm));
  const page = list.slice(0, limit);
  const last = page[page.length - 1];
  return { groups: page, next: list.length > limit && last ? { count: last.member_count, norm: last.norm } : null, all };
}

// ---------- members of a helper ----------
export interface MemberProfile {
  member_id: string;
  display_name: string | null;
  legal_name: string | null;
  avatar_url: string | null;
  joined_at: string | null;
  education_center: string | null;
  rank: string | null;
  rank_label: string | null;
  /** 夫妻獎銜同步（ADR 0055）：配偶的 member_id，配偶沒註冊是名字，沒有夫妻是 null。 */
  award_synced_with: string | null;
  rank_label_short: string | null;
  rank_label_en: string | null;
  education_system: string | null;
  upline_platinum: string | null;
  upline_diamond: string | null;
  after_meeting_group: string | null;
  join_date: string | null;
  /** 安麗新朋友、如何得知此 App（代碼）與補充說明（杜杜龍 2026-12-14）。 */
  amway_newcomer: boolean;
  app_referral: string | null;
  app_referral_detail: string | null;
  job_title: string[] | null;
  roles: { role: Role; label: string; assignable: boolean }[];
}

/** 窗口看得到的基本資料（沒有信箱、電話、會員編號）；沒開 Amway 專區的會員，Amway 欄位為 null。 */
export async function assistProfiles(db: D1Database, ids: string[]): Promise<Map<string, MemberProfile>> {
  const briefs = await memberBriefs(db, ids);
  const extra = new Map<string, Map<string, unknown>>();
  for (const part of chunks(ids)) {
    const r = await db
      .prepare(`SELECT member_id, field_key, value FROM profile_field_values WHERE field_key IN ('legal_name', 'job_title') AND member_id IN (${part.map(() => "?").join(",")})`)
      .bind(...part)
      .all<{ member_id: string; field_key: string; value: string }>();
    for (const x of r.results ?? []) {
      if (!extra.has(x.member_id)) extra.set(x.member_id, new Map());
      try {
        extra.get(x.member_id)!.set(x.field_key, JSON.parse(x.value));
      } catch {
        /* skip */
      }
    }
  }
  const held = new Map<string, Role[]>();
  for (const part of chunks(ids)) {
    const r = await db.prepare(`SELECT member_id, role FROM staff_roles WHERE member_id IN (${part.map(() => "?").join(",")}) ORDER BY member_id, role`).bind(...part).all<{ member_id: string; role: Role }>();
    for (const x of r.results ?? []) if (x.role in ROLE_LABELS) held.set(x.member_id, [...(held.get(x.member_id) ?? []), x.role]);
  }
  const rankLabels = new Map(((await listOptions(db)).get("rank") ?? []).map((o) => [o.value, o.label]));
  const out = new Map<string, MemberProfile>();
  const partners = await rankPartners(db, ids);
  for (const id of ids) {
    const b = briefs.get(id);
    if (!b?.member) continue;
    const on = b.member.amway_enabled === 1;
    const text = (k: string): string | null => {
      const v = on ? b.amway.get(k)?.value : null;
      return typeof v === "string" && v.trim() ? v : null;
    };
    const legal = extra.get(id)?.get("legal_name");
    const titles = extra.get(id)?.get("job_title");
    const rank = text("rank");
    out.set(id, {
      member_id: id,
      display_name: b.display_name,
      legal_name: typeof legal === "string" && legal.trim() ? legal : null,
      avatar_url: b.member.avatar_url,
      joined_at: b.member.created_at,
      education_center: text("education_center"),
      rank,
      rank_label: rank ? (rankLabels.get(rank) ?? null) : null,
      award_synced_with: partners.get(id) ?? null,
      rank_label_short: shortRank(rank ? (rankLabels.get(rank) ?? null) : null),
      rank_label_en: rank && rankLabels.has(rank) ? rankEnglishName(rank) : null,
      education_system: text("education_system"),
      upline_platinum: text("upline_platinum"),
      upline_diamond: text("upline_diamond"),
      after_meeting_group: text("after_meeting_group"),
      join_date: text("join_date"),
      amway_newcomer: on && b.amway.get("amway_newcomer")?.value === true,
      app_referral: text("app_referral"),
      app_referral_detail: text("app_referral_detail"),
      roles: (held.get(id) ?? []).map((r) => ({ role: r, label: ROLE_LABELS[r], assignable: isAppAssignable(r) })),
      job_title: Array.isArray(titles) && titles.every((x) => typeof x === "string") && titles.length ? (titles as string[]) : null,
    });
  }
  return out;
}

export async function namesOf(db: D1Database, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const stmts: D1PreparedStatement[] = [];
  for (const part of chunks(ids)) {
    const q = part.map(() => "?").join(",");
    stmts.push(db.prepare(`SELECT id AS member_id, display_name AS value FROM members WHERE id IN (${q})`).bind(...part));
    stmts.push(db.prepare(`SELECT member_id, value FROM profile_field_values WHERE field_key = 'display_name' AND member_id IN (${q})`).bind(...part));
  }
  if (!stmts.length) return out;
  const res = await db.batch(stmts);
  res.forEach((r, k) => {
    for (const x of (r.results ?? []) as { member_id: string; value: string | null }[]) {
      if (k % 2 === 0) {
        if (x.value) out.set(x.member_id, x.value);
      } else {
        try {
          const v = JSON.parse(x.value ?? "null") as unknown;
          if (typeof v === "string" && v.trim()) out.set(x.member_id, v);
        } catch {
          /* keep the Google name */
        }
      }
    }
  });
  return out;
}


/** 窗口負責的會員（依加入中央的時間排序、分頁）。scope 篩選：{type, value} 只看其中一個範圍。 */
export async function assistMemberIds(
  db: D1Database,
  caller: Caller,
  callerId: string,
  o: { filter: { type: ScopeType; value: string } | null; q: string; order: MemberOrder; limit: number; cursor: JoinCursor | null },
): Promise<{ ids: string[]; next: JoinCursor | null } | "forbidden"> {
  const maps = await loadAliasMaps(db);
  let scopes = caller.scopes;
  if (o.filter) {
    const norm = o.filter.type === "member" ? o.filter.value : scopeNorm(o.filter.value, maps[o.filter.type]);
    const want: ScopeRef = { type: o.filter.type, norm };
    // A helper may only filter by a range they hold; the administrators by any group.
    if (!caller.all && !caller.scopes.some((s) => s.type === want.type && s.norm === want.norm)) return "forbidden";
    scopes = [want as Caller["scopes"][number]];
  } else if (caller.all) {
    const page = await pageActiveMembers(db, { like: o.q ? `%${likeEscape(o.q)}%` : null, order: o.order, limit: o.limit, cursor: o.cursor });
    return { ids: page.ids.filter((x) => x !== callerId), next: page.next };
  }
  // Candidates: id → joined time.
  const cand = new Map<string, string>();
  for (const type of GROUP_TYPES) {
    const want = new Set(scopes.filter((s) => s.type === type).map((s) => s.norm));
    if (!want.size) continue;
    for (const row of await valueRows(db, GROUP_FIELD[type])) {
      const k = groupKey(row.raw, maps[type]);
      if (k && want.has(k.norm)) cand.set(row.id, row.at);
    }
  }
  const direct = scopes.filter((s) => s.type === "member").map((s) => s.norm);
  for (const part of chunks(direct)) {
    const r = await db.prepare(`SELECT id, created_at AS at FROM members WHERE status = 'active' AND id IN (${part.map(() => "?").join(",")})`).bind(...part).all<{ id: string; at: string }>();
    for (const x of r.results ?? []) cand.set(x.id, x.at);
  }
  cand.delete(callerId);
  let rows = [...cand].map(([id, at]) => ({ id, at }));
  if (o.q.trim()) {
    const names = await namesOf(db, rows.map((x) => x.id));
    const needle = normTerm(o.q);
    rows = rows.filter((x) => normTerm(names.get(x.id) ?? "").includes(needle));
  }
  const sign = o.order === "newest" ? -1 : 1;
  rows.sort((a, b) => sign * ((a.at < b.at ? -1 : a.at > b.at ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
  if (o.cursor) {
    const c = o.cursor;
    rows = rows.filter((x) => sign * ((x.at < c.at ? -1 : x.at > c.at ? 1 : 0) || (x.id < c.id ? -1 : x.id > c.id ? 1 : 0)) > 0);
  }
  const page = rows.slice(0, o.limit);
  const last = page[page.length - 1];
  return { ids: page.map((x) => x.id), next: rows.length > o.limit && last ? { at: last.at, id: last.id } : null };
}
