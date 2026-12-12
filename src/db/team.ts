// 白金以上自動看到自己的團隊（杜杜龍 2026-12-12，ADR 0060）。
// 資格：本人（或夫妻名單上已註冊的配偶）審核通過的獎銜在階梯上是白金（Platinum）以上。只能查看，不能代改（代改仍只有協助窗口）。
// 團隊：其他會員的上手白金、上手鑽石、會後會小組白金領導人填的文字，等於這位會員的名字（顯示名稱、本名、配偶的名字、夫妻的 display）；
// 比對方式和協助窗口的群組完全一樣（忽略前後空白、大小寫、全形半形，套用合併別名）。
import { groupKey, scopeNorm, GROUP_FIELD } from "../assist/rules";
import { normTerm } from "../vocab/terms";
import { chunks } from "../lib/paging";
import { listOptions } from "./amway";
import { loadAliasMaps, namesOf, valueRows } from "./assist";
import { coupleOfMember, displayOf } from "./couples";
import type { JoinCursor, MemberOrder } from "./staff-directory";

/** 團隊關係看的三個欄位（依這個順序決定 relation）。 */
export const TEAM_TYPES = ["upline_platinum", "upline_diamond", "after_meeting_group"] as const;
export type TeamType = (typeof TEAM_TYPES)[number];
/** 資格的最低獎銜代碼：獎銜階梯（amway_options 的排序）上從這一個起往上都算。 */
export const LEADER_FLOOR_RANK = "Platinum";

/** 白金以上的獎銜代碼（依中央獎銜階梯目前的排序；階梯上沒有白金就是空的）。 */
export async function leaderRankCodes(db: D1Database): Promise<string[]> {
  const ladder = ((await listOptions(db)).get("rank") ?? []).map((o) => o.value);
  const i = ladder.indexOf(LEADER_FLOOR_RANK);
  return i < 0 ? [] : ladder.slice(i);
}

export interface Team {
  is_leader: boolean;
  /** 每種關係要比對的組代號（已套用合併別名）。 */
  norms: Record<TeamType, Set<string>>;
}

async function approvedRanks(db: D1Database, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!ids.length) return out;
  const r = await db
    .prepare(
      `SELECT v.member_id AS id, CASE WHEN json_valid(v.value) THEN json_extract(v.value, '$') END AS rank FROM amway_field_values v JOIN members m ON m.id = v.member_id
       WHERE v.field_key = 'rank' AND v.value_approved = 1 AND m.status = 'active' AND m.amway_enabled = 1 AND v.member_id IN (${ids.map(() => "?").join(",")})`,
    )
    .bind(...ids)
    .all<{ id: string; rank: unknown }>();
  for (const x of r.results ?? []) if (typeof x.rank === "string" && x.rank) out.set(x.id, x.rank);
  return out;
}

async function legalNames(db: D1Database, ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  const r = await db.prepare(`SELECT value FROM profile_field_values WHERE field_key = 'legal_name' AND member_id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all<{ value: string | null }>();
  const out: string[] = [];
  for (const x of r.results ?? []) {
    try {
      const v = JSON.parse(x.value ?? "null") as unknown;
      if (typeof v === "string" && v.trim()) out.push(v);
    } catch {
      /* skip */
    }
  }
  return out;
}

/** 這位會員的團隊資格與比對用的名字。 */
export async function teamOf(db: D1Database, memberId: string): Promise<Team> {
  const empty = (): Team["norms"] => ({ upline_platinum: new Set(), upline_diamond: new Set(), after_meeting_group: new Set() });
  const couple = await coupleOfMember(db, memberId);
  const spouse = couple ? (couple.a_member_id === memberId ? couple.b_member_id : couple.a_member_id) : null;
  const ids = spouse ? [memberId, spouse] : [memberId];
  const [ranks, floor] = await Promise.all([approvedRanks(db, ids), leaderRankCodes(db)]);
  // 夫妻兩位都算：任一位審核通過的獎銜在白金以上，兩位都看得到同一個團隊。
  if (!ids.some((id) => floor.includes(ranks.get(id) ?? ""))) return { is_leader: false, norms: empty() };
  const [display, legal, maps] = await Promise.all([namesOf(db, ids), legalNames(db, ids), loadAliasMaps(db)]);
  const names = [...display.values(), ...legal];
  if (couple) names.push(couple.a_name, couple.b_name, displayOf(couple));
  const norms = empty();
  for (const t of TEAM_TYPES) for (const n of names) if (normTerm(n)) norms[t].add(scopeNorm(n, maps[t]));
  return { is_leader: true, norms };
}

export interface TeamGroup {
  type: TeamType;
  value: string;
  count: number;
}
interface Mate {
  id: string;
  at: string;
  relations: TeamType[];
}

/** 團隊裡的每一位（不含本人）與各組人數。filter：只看其中一組。 */
async function teamMates(db: D1Database, team: Team, selfId: string, filter: { type: TeamType; norm: string } | null): Promise<{ mates: Map<string, Mate>; groups: TeamGroup[] }> {
  const maps = await loadAliasMaps(db);
  const mates = new Map<string, Mate>();
  const groups = new Map<string, TeamGroup>();
  for (const type of TEAM_TYPES) {
    if (filter && filter.type !== type) continue;
    const want = team.norms[type];
    if (!want.size) continue;
    for (const row of await valueRows(db, GROUP_FIELD[type])) {
      if (row.id === selfId) continue;
      const k = groupKey(row.raw, maps[type]);
      if (!k || !want.has(k.norm) || (filter && filter.norm !== k.norm)) continue;
      const m = mates.get(row.id) ?? { id: row.id, at: row.at, relations: [] };
      m.relations.push(type);
      mates.set(row.id, m);
      const g = groups.get(type + "\n" + k.norm) ?? { type, value: k.label, count: 0 };
      g.count++;
      groups.set(type + "\n" + k.norm, g);
    }
  }
  return { mates, groups: [...groups.values()].sort((a, b) => TEAM_TYPES.indexOf(a.type) - TEAM_TYPES.indexOf(b.type) || b.count - a.count || (a.value < b.value ? -1 : 1)) };
}

export async function teamGroups(db: D1Database, team: Team, selfId: string): Promise<{ groups: TeamGroup[]; member_count: number }> {
  if (!team.is_leader) return { groups: [], member_count: 0 };
  const r = await teamMates(db, team, selfId, null);
  return { groups: r.groups, member_count: r.mates.size };
}

/** 團隊名單（依加入中央的時間排序、分頁；和 assist/members 同一種 cursor）。 */
export async function teamMemberIds(
  db: D1Database,
  team: Team,
  selfId: string,
  o: { filter: { type: TeamType; value: string } | null; q: string; order: MemberOrder; limit: number; cursor: JoinCursor | null },
): Promise<{ ids: string[]; relations: Map<string, TeamType[]>; next: JoinCursor | null } | "forbidden"> {
  let filter: { type: TeamType; norm: string } | null = null;
  if (o.filter) {
    const maps = await loadAliasMaps(db);
    filter = { type: o.filter.type, norm: scopeNorm(o.filter.value, maps[o.filter.type]) };
    if (!team.norms[filter.type].has(filter.norm)) return "forbidden";
  }
  let rows = [...(await teamMates(db, team, selfId, filter)).mates.values()];
  if (o.q.trim()) {
    const names = new Map<string, string>();
    for (const part of chunks(rows.map((x) => x.id), 400)) for (const [k, v] of await namesOf(db, part)) names.set(k, v);
    const needle = normTerm(o.q);
    rows = rows.filter((x) => normTerm(names.get(x.id) ?? "").includes(needle));
  }
  const sign = o.order === "newest" ? -1 : 1;
  const cmp = (a: { at: string; id: string }, b: { at: string; id: string }) => sign * ((a.at < b.at ? -1 : a.at > b.at ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  rows.sort(cmp);
  if (o.cursor) {
    const c = o.cursor;
    rows = rows.filter((x) => cmp(x, c) > 0);
  }
  const page = rows.slice(0, o.limit);
  const last = page[page.length - 1];
  return { ids: page.map((x) => x.id), relations: new Map(page.map((x) => [x.id, x.relations])), next: rows.length > o.limit && last ? { at: last.at, id: last.id } : null };
}

// ---------- 兩位會員是不是上下線（杜杜龍 2026-12-12，ADR 0061） ----------
export type Relation = "upline" | "downline" | "both" | "none";
export const RELATED_MAX = 100;

interface CoupleLite {
  id: string;
  a_name: string;
  b_name: string;
  a_member_id: string | null;
  b_member_id: string | null;
  first: "a" | "b";
  short_name: string | null;
  a_short: string | null;
  b_short: string | null;
}

/**
 * 這些會員相對於 selfId 的關係：upline＝他是呼叫者的上線、downline＝他是呼叫者的下線、both、none。不限獎銜。
 * 「甲是乙的上線」＝乙的上手白金、上手鑽石或會後會小組白金領導人等於甲的名字（顯示名稱、本名、配偶名字、夫妻 display；比對同協助窗口群組）。
 * 夫妻視為同一組（其中一位符合，另一位也符合）；本人、自己的配偶、查不到或停用的會員一律 none。
 */
export async function relatedTo(db: D1Database, selfId: string, ids: string[]): Promise<Map<string, Relation>> {
  const out = new Map<string, Relation>(ids.map((id) => [id, "none"]));
  const asked = [...new Set([selfId, ...ids])];
  // 夫妻：每個人在哪一對。
  const coupleOf = new Map<string, CoupleLite>();
  for (const part of chunks(asked, 90)) {
    const r = await db
      .prepare(`SELECT c.id, c.a_name, c.b_name, c.a_member_id, c.b_member_id, c.first, c.short_name, c.a_short, c.b_short FROM couple_keys k JOIN couples c ON c.id = k.couple_id WHERE k.key IN (${part.map(() => "?").join(",")})`)
      .bind(...part.map((id) => "m:" + id))
      .all<CoupleLite>();
    for (const c of r.results ?? []) for (const m of [c.a_member_id, c.b_member_id]) if (m) coupleOf.set(m, c);
  }
  const groupOf = (id: string): string[] => {
    const c = coupleOf.get(id);
    return c ? [...new Set([id, c.a_member_id, c.b_member_id].filter((x): x is string => !!x))] : [id];
  };
  const everyone = [...new Set(asked.flatMap(groupOf))];
  // 啟用中的會員、名字、本名、三個上手欄位的值。
  const active = new Set<string>();
  const legal = new Map<string, string>();
  const values = new Map<string, { type: TeamType; raw: unknown }[]>();
  for (const part of chunks(everyone, 90)) {
    const q = part.map(() => "?").join(",");
    const [a, l, v] = await db.batch<{ id: string; field_key?: string; value?: string | null }>([
      db.prepare(`SELECT id FROM members WHERE status = 'active' AND id IN (${q})`).bind(...part),
      db.prepare(`SELECT member_id AS id, value FROM profile_field_values WHERE field_key = 'legal_name' AND member_id IN (${q})`).bind(...part),
      db
        .prepare(`SELECT v.member_id AS id, v.field_key, v.value FROM amway_field_values v JOIN members m ON m.id = v.member_id WHERE m.status = 'active' AND m.amway_enabled = 1 AND v.value IS NOT NULL AND v.field_key IN (${TEAM_TYPES.map(() => "?").join(",")}) AND v.member_id IN (${q})`)
        .bind(...TEAM_TYPES.map((t) => GROUP_FIELD[t]), ...part),
    ]);
    for (const x of a?.results ?? []) active.add(x.id);
    const parse = (s: string | null | undefined): unknown => {
      try {
        return JSON.parse(s ?? "null");
      } catch {
        return null;
      }
    };
    for (const x of l?.results ?? []) {
      const n = parse(x.value);
      if (typeof n === "string" && n.trim()) legal.set(x.id, n);
    }
    for (const x of v?.results ?? []) {
      const type = TEAM_TYPES.find((t) => GROUP_FIELD[t] === x.field_key);
      if (type) values.set(x.id, [...(values.get(x.id) ?? []), { type, raw: parse(x.value) }]);
    }
  }
  if (!active.has(selfId)) return out;
  const [display, maps] = await Promise.all([namesOf(db, everyone), loadAliasMaps(db)]);
  // 一組人（本人＋配偶）的名字，以及他們填的上線。
  const shape = (id: string) => {
    const group = groupOf(id).filter((m) => active.has(m));
    const names: string[] = [];
    for (const m of group) for (const n of [display.get(m), legal.get(m)]) if (n) names.push(n);
    const c = coupleOf.get(id);
    if (c) names.push(c.a_name, c.b_name, displayOf(c));
    const named = new Set<string>();
    for (const t of TEAM_TYPES) for (const n of names) if (normTerm(n)) named.add(t + "\n" + scopeNorm(n, maps[t]));
    const wrote = new Set<string>();
    for (const m of group)
      for (const x of values.get(m) ?? []) {
        const k = groupKey(x.raw, maps[x.type]);
        if (k) wrote.add(x.type + "\n" + k.norm);
      }
    return { named, wrote };
  };
  const hit = (wrote: Set<string>, named: Set<string>) => [...wrote].some((k) => named.has(k));
  const me = shape(selfId);
  const mine = new Set(groupOf(selfId));
  for (const id of out.keys()) {
    if (mine.has(id) || !active.has(id)) continue;
    const t = shape(id);
    const up = hit(me.wrote, t.named); // 我填的上線是他
    const down = hit(t.wrote, me.named); // 他填的上線是我
    out.set(id, up && down ? "both" : up ? "upline" : down ? "downline" : "none");
  }
  return out;
}
