// 非會員人名簿（杜杜龍 2026-12-11，ADR 0058；取代已取消的 guest_profiles，ADR 0053）。
// 還沒註冊會員的人（上台者、上手、配偶…）全生態系共用一份，存在中央；欄位與驗證和會員基本資料同一套，每個欄位都可以空白。
// 一個人＝一個正式名字（display_name）＋多個「其他寫法」（aliases）。名字與其他寫法在整份人名簿裡不可重複（people_keys）。
// 會員在上手欄位打了某人的其他寫法，存的時候自動換成正式名字（couples.ts coupleValue）；改名時舊名字自動變成其他寫法，
// 已存的上手值跟著換成新名字。夫妻名單上沒註冊的那一位可以連到這裡（couples.a_person_id／b_person_id）。
import { shortRank } from "../amway/rank-short";
import { uuidv7 } from "../lib/crypto";
import { taipeiIso } from "../lib/time";
import { getAmwayField, validateAmwayValue } from "../amway/fields";
import { getFieldDefinition, isValidIsoDate, validateFieldValue } from "../profile/definitions";
import { normTerm } from "../vocab/terms";
import { canonicalTerms, hglobalNorms, listTerms } from "./vocab";
import { hglobalOf } from "../amway/hglobal";
import { listOptions } from "./amway";
import { badgeFor, loadGallery } from "./rank-badges";
import { rankEnglishName } from "../amway/rank-codes";
import { likeEscape, chunks } from "../lib/paging";
import { COUPLE_FIELDS } from "./couples";

/** 可以填的欄位（和會員基本資料同名；系統、中心沿用中央的 education_system、education_center）。 */
export const PERSON_FIELDS = ["display_name", "aliases", "legal_name", "job_title", "rank", "education_system", "education_center", "upline_platinum", "upline_diamond", "after_meeting_group", "join_date", "non_amway"] as const;
export type PersonField = (typeof PERSON_FIELDS)[number];
/** 綁定成會員時可以從人名簿帶到會員的欄位（display_name、aliases 不帶：會員的名字由會員自己決定）。 */
export const MERGE_FIELDS = ["legal_name", "job_title", "rank", "education_system", "education_center", "upline_platinum", "upline_diamond", "after_meeting_group", "join_date", "non_amway"] as const;
export type MergeField = (typeof MERGE_FIELDS)[number];
/** 上手類欄位：存的時候也照夫妻名單與其他寫法轉換。 */
export const UPLINE_FIELDS = COUPLE_FIELDS;
export const PEOPLE_LOOKUP_MAX = 200;
export const PEOPLE_IMPORT_MAX = 500;
export const ALIASES_MAX = 20;
export const NAME_LEN = 50;
/** 中心可以填「無」（沒有中心）。 */
export const NO_CENTER = "無";

export interface PersonValues {
  display_name?: string;
  aliases?: string[];
  legal_name?: string | null;
  job_title?: string[] | null;
  rank?: string | null;
  education_system?: string | null;
  education_center?: string | null;
  upline_platinum?: string | null;
  upline_diamond?: string | null;
  after_meeting_group?: string | null;
  join_date?: string | null;
  non_amway?: boolean;
}

export interface PersonRow {
  id: string;
  display_name: string;
  aliases: string;
  legal_name: string | null;
  job_title: string | null;
  rank: string | null;
  education_system: string | null;
  education_center: string | null;
  upline_platinum: string | null;
  upline_diamond: string | null;
  after_meeting_group: string | null;
  join_date: string | null;
  non_amway: number;
  merged_into: string | null;
  source_app: string | null;
  created_at: string;
  updated_at: string;
}

export type Person = {
  person_id: string;
  display_name: string;
  aliases: string[];
  legal_name: string | null;
  job_title: string[] | null;
  rank: string | null;
  education_system: string | null;
  education_center: string | null;
  upline_platinum: string | null;
  upline_diamond: string | null;
  after_meeting_group: string | null;
  join_date: string | null;
  non_amway: boolean;
  merged_into: string | null;
  source_app: string | null;
  created_at: string;
  updated_at: string;
};

export const nameKey = (s: string) => normTerm(s);
export const cleanText = (s: string) => s.normalize("NFKC").trim().replace(/\s+/g, " ");

const strList = (raw: string | null): string[] => {
  try {
    const t: unknown = raw ? JSON.parse(raw) : null;
    return Array.isArray(t) ? t.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

export function toPerson(r: PersonRow): Person {
  const titles = strList(r.job_title);
  return {
    person_id: r.id,
    display_name: r.display_name,
    aliases: strList(r.aliases),
    legal_name: r.legal_name,
    job_title: titles.length ? titles : null,
    rank: r.rank,
    education_system: r.education_system,
    education_center: r.education_center,
    upline_platinum: r.upline_platinum,
    upline_diamond: r.upline_diamond,
    after_meeting_group: r.after_meeting_group,
    join_date: r.join_date,
    non_amway: r.non_amway === 1,
    merged_into: r.merged_into,
    source_app: r.source_app,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

export type Invalid = { ok: false; field_key: string; reason: string; message: string };
export type Valid = { ok: true; values: PersonValues; sent: PersonField[] };

/** 加入日期：只填年份（2015）或完整日期（YYYY-MM-DD），都不能是未來。 */
export function checkJoinDate(raw: string, today: Date): boolean {
  const t = raw.trim();
  if (/^\d{4}$/.test(t)) {
    const y = Number(t);
    return y >= 1950 && y <= Number(taipeiIso(today).slice(0, 4));
  }
  return isValidIsoDate(t, today);
}

/**
 * 驗證送來的欄位（只驗有送的）。`create`：display_name 必填。null 或空字串＝清空（display_name 除外）。
 * 和會員同一套規則：獎銜要在階梯上、中心要在中央詞庫（或「無」）、職稱同會員的頭銜欄（可多個）、文字最長 50 字。
 */
export async function validatePerson(db: D1Database, body: Record<string, unknown>, now: Date, create: boolean): Promise<Valid | Invalid> {
  const sent = PERSON_FIELDS.filter((k) => k in body && body[k] !== undefined);
  const out: PersonValues = {};
  const bad = (field_key: string, reason: string, message: string): Invalid => ({ ok: false, field_key, reason, message });
  if (create && !sent.includes("display_name")) return bad("display_name", "required", "請填寫名字");
  const options = sent.includes("rank") ? await listOptions(db) : null;
  for (const key of sent) {
    const raw = body[key];
    if (key === "display_name") {
      if (typeof raw !== "string") return bad(key, "type", "格式不正確");
      const t = cleanText(raw);
      if (!t) return bad(key, "required", "請填寫名字");
      if ([...t].length > NAME_LEN) return bad(key, "too_long", `名字最多 ${NAME_LEN} 個字`);
      out.display_name = t;
      continue;
    }
    if (key === "aliases") {
      if (raw === null) {
        out.aliases = [];
        continue;
      }
      const list = typeof raw === "string" ? raw.split(/[,，、\n]+/) : raw;
      if (!Array.isArray(list)) return bad(key, "type", "格式不正確");
      const seen = new Set<string>();
      const clean: string[] = [];
      for (const x of list) {
        if (typeof x !== "string") return bad(key, "type", "格式不正確");
        const t = cleanText(x);
        if (!t) continue;
        if ([...t].length > NAME_LEN) return bad(key, "too_long", `其他寫法每個最多 ${NAME_LEN} 個字`);
        if (seen.has(nameKey(t))) continue;
        seen.add(nameKey(t));
        clean.push(t);
      }
      if (clean.length > ALIASES_MAX) return bad(key, "too_many", `其他寫法最多 ${ALIASES_MAX} 個`);
      out.aliases = clean;
      continue;
    }
    if (key === "non_amway") {
      if (raw === null) out.non_amway = false;
      else if (typeof raw !== "boolean") return bad(key, "type", "格式不正確");
      else out.non_amway = raw;
      continue;
    }
    if (key === "legal_name") {
      const v = validateFieldValue(getFieldDefinition("legal_name")!, typeof raw === "string" && !raw.trim() ? null : raw, now);
      if (!v.ok) return bad(key, v.reason, v.message);
      out.legal_name = typeof v.value === "string" ? v.value : null;
      continue;
    }
    if (key === "job_title") {
      // 職稱可以多個：陣列，或用「、」「,」隔開的一段文字。
      const parts = typeof raw === "string" ? raw.split(/[,，、]+/).map((t) => t.trim()).filter(Boolean) : raw;
      const v = validateFieldValue(getFieldDefinition("job_title")!, Array.isArray(parts) && !parts.length ? null : parts, now);
      if (!v.ok) return bad(key, v.reason, v.message);
      const list = Array.isArray(v.value) ? (v.value as string[]) : null;
      out.job_title = list && list.length ? [...new Set(await canonicalTerms(db, "job_title", list))] : null;
      continue;
    }
    if (key === "join_date") {
      if (raw === null || raw === "") {
        out.join_date = null;
        continue;
      }
      if (typeof raw !== "string" || !checkJoinDate(raw, now)) return bad(key, "format", "加入年份請填年份（例如 2015）或完整日期（YYYY-MM-DD），不能是未來");
      out.join_date = raw.trim();
      continue;
    }
    let value: unknown = raw;
    if (key === "education_center" && typeof raw === "string" && raw.trim()) {
      if (normTerm(raw) === normTerm(NO_CENTER)) {
        out.education_center = NO_CENTER;
        continue;
      }
      const hit = (await listTerms(db, "education_center")).find((t) => normTerm(t.term) === normTerm(raw));
      if (!hit) return bad(key, "not_in_vocabulary", "這個中心不在中央詞庫");
      value = hit.term;
    }
    const def = getAmwayField(key)!;
    const v = validateAmwayValue(def, typeof value === "string" && !value.trim() ? null : value, options?.get(key) ?? [], now);
    if (!v.ok) return bad(key, v.reason, v.message);
    (out as Record<string, unknown>)[key] = typeof v.value === "string" || v.value === null ? v.value : null;
  }
  // 其他寫法不能和自己的正式名字一樣（一樣的就略過）。
  if (out.aliases && out.display_name) out.aliases = out.aliases.filter((a) => nameKey(a) !== nameKey(out.display_name!));
  return { ok: true, values: out, sent };
}

const COLS = "id, display_name, aliases, legal_name, job_title, rank, education_system, education_center, upline_platinum, upline_diamond, after_meeting_group, join_date, non_amway, merged_into, source_app, created_at, updated_at";

export async function getPerson(db: D1Database, id: string): Promise<PersonRow | null> {
  return db.prepare(`SELECT ${COLS} FROM people WHERE id = ?`).bind(id).first<PersonRow>();
}

/** 用名字或其他寫法找人（比對時忽略前後空白、全形半形與大小寫）。 */
export async function personByName(db: D1Database, name: string): Promise<PersonRow | null> {
  const k = nameKey(name);
  if (!k) return null;
  return db.prepare(`SELECT ${COLS.split(", ").map((c) => "p." + c).join(", ")} FROM people_keys k JOIN people p ON p.id = k.person_id WHERE k.key = ?`).bind(k).first<PersonRow>();
}

/** 這些名字裡第一個已經屬於別人（名字或其他寫法）的；沒有就是 null。 */
export async function nameTaken(db: D1Database, names: string[], selfId: string | null): Promise<{ name: string; person_id: string; display_name: string } | null> {
  const keys = [...new Set(names.map(nameKey).filter(Boolean))];
  if (!keys.length) return null;
  for (const part of chunks(keys, 90)) {
    const r = await db
      .prepare(`SELECT k.key AS key, k.person_id AS person_id, p.display_name AS display_name FROM people_keys k JOIN people p ON p.id = k.person_id WHERE k.key IN (${part.map(() => "?").join(",")})`)
      .bind(...part)
      .all<{ key: string; person_id: string; display_name: string }>();
    for (const x of r.results ?? []) {
      if (x.person_id === selfId) continue;
      return { name: names.find((n) => nameKey(n) === x.key) ?? x.key, person_id: x.person_id, display_name: x.display_name };
    }
  }
  return null;
}

const dbValue = (k: PersonField, v: PersonValues): unknown => {
  if (k === "job_title") return v.job_title ? JSON.stringify(v.job_title) : null;
  if (k === "aliases") return JSON.stringify(v.aliases ?? []);
  if (k === "non_amway") return v.non_amway ? 1 : 0;
  return (v as Record<string, unknown>)[k] ?? null;
};

/** 這個人的比對鍵：先刪掉舊的，再寫正式名字與每個其他寫法。 */
export function keyStatements(db: D1Database, id: string, displayName: string, aliases: string[]): D1PreparedStatement[] {
  const ins = db.prepare("INSERT INTO people_keys (key, person_id, kind) VALUES (?, ?, ?)");
  const nk = nameKey(displayName);
  const out = [db.prepare("DELETE FROM people_keys WHERE person_id = ?").bind(id), ins.bind(nk, id, "name")];
  const seen = new Set([nk]);
  for (const a of aliases) {
    const k = nameKey(a);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(ins.bind(k, id, "alias"));
  }
  return out;
}

/** 新增一筆（名字重複由呼叫端先用 nameTaken 擋下；同時寫入時由主鍵擋下）。 */
export function insertPersonStatements(db: D1Database, v: PersonValues, sourceApp: string | null, now: Date, id = uuidv7(now.getTime())): { id: string; stmts: D1PreparedStatement[] } {
  const ts = taipeiIso(now);
  const cols = PERSON_FIELDS.filter((k) => k !== "display_name");
  return {
    id,
    stmts: [
      db
        .prepare(`INSERT INTO people (id, display_name, ${cols.join(", ")}, source_app, created_at, updated_at) VALUES (?, ?, ${cols.map(() => "?").join(", ")}, ?, ?, ?)`)
        .bind(id, v.display_name!, ...cols.map((k) => dbValue(k, v)), sourceApp, ts, ts),
      ...keyStatements(db, id, v.display_name!, v.aliases ?? []),
    ],
  };
}

/** 只改有送的欄位；名字或其他寫法改了就重寫比對鍵（next＝改完後的名字與其他寫法）。 */
export function updatePersonStatements(db: D1Database, id: string, v: PersonValues, sent: PersonField[], next: { display_name: string; aliases: string[] }, now: Date): D1PreparedStatement[] {
  const sets: string[] = [];
  const binds: unknown[] = [];
  for (const k of sent) {
    sets.push(`${k} = ?`);
    binds.push(k === "display_name" ? v.display_name : dbValue(k, v));
  }
  sets.push("updated_at = ?");
  binds.push(taipeiIso(now));
  const out = [db.prepare(`UPDATE people SET ${sets.join(", ")} WHERE id = ?`).bind(...binds, id)];
  if (sent.includes("display_name") || sent.includes("aliases")) out.push(...keyStatements(db, id, next.display_name, next.aliases));
  return out;
}

/** 綁定後：只留名字與 merged_into，其餘個資（含其他寫法）清掉；比對鍵也刪掉（之後打這個名字不再對到人名簿）。 */
export function markMergedStatements(db: D1Database, id: string, memberId: string, now: Date): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `UPDATE people SET aliases = '[]', legal_name = NULL, job_title = NULL, rank = NULL, education_system = NULL, education_center = NULL, upline_platinum = NULL,
           upline_diamond = NULL, after_meeting_group = NULL, join_date = NULL, non_amway = 0, merged_into = ?, updated_at = ? WHERE id = ?`,
      )
      .bind(memberId, taipeiIso(now), id),
    db.prepare("DELETE FROM people_keys WHERE person_id = ?").bind(id),
  ];
}

/** 列出與搜尋（名字、本名、其他寫法包含 q），依名字排序；cursor＝上一頁最後一筆的「名字 換行 id」。merged＝要不要含已綁定會員的。 */
export async function listPeople(db: D1Database, q: string | undefined, cursor: string | undefined, limit: number, merged = false): Promise<{ items: PersonRow[]; next_cursor: string | null }> {
  const where: string[] = merged ? [] : ["merged_into IS NULL"];
  const binds: unknown[] = [];
  if (q && q.trim()) {
    const like = `%${likeEscape(cleanText(q))}%`;
    where.push("(display_name LIKE ? ESCAPE '\\' OR legal_name LIKE ? ESCAPE '\\' OR aliases LIKE ? ESCAPE '\\')");
    binds.push(like, like, like);
  }
  if (cursor) {
    const [k, id] = cursor.split("\n");
    if (k !== undefined && id !== undefined) {
      where.push("(display_name > ? OR (display_name = ? AND id > ?))");
      binds.push(k, k, id);
    }
  }
  const r = await db
    .prepare(`SELECT ${COLS} FROM people ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY display_name, id LIMIT ?`)
    .bind(...binds, limit + 1)
    .all<PersonRow>();
  const rows = r.results ?? [];
  const more = rows.length > limit;
  const items = more ? rows.slice(0, limit) : rows;
  const last = items[items.length - 1];
  return { items, next_cursor: more && last ? `${last.display_name}\n${last.id}` : null };
}

/** 加上顯示用的獎銜名稱與獎章（格式同 members/lookup，預設獎章版本）。 */
export async function withRankInfo(db: D1Database, rows: PersonRow[], issuer: string) {
  const needRank = rows.some((r) => r.rank);
  const [[options, gallery], norms] = await Promise.all([needRank ? Promise.all([listOptions(db), loadGallery(db)]) : Promise.resolve([null, null] as const), hglobalNorms(db)]);
  const labels = options?.get("rank") ?? [];
  return rows.map((r) => {
    const p = toPerson(r);
    const label = p.rank ? (labels.find((o) => o.value === p.rank)?.label ?? null) : null;
    const b = gallery && p.rank && label ? badgeFor(issuer, gallery, gallery.defaultSet, p.rank) : null;
    return { ...p, rank_label: label, rank_label_short: shortRank(label), rank_label_en: label ? rankEnglishName(p.rank as string) : null, rank_badge: b && b.badge_url ? b : null, badge_set: gallery?.defaultSet ?? null, hglobal: p.merged_into ? null : hglobalOf(p.non_amway, p.education_system, p.education_center, norms) };
  });
}

/** 顯示用的一次讀多筆：依 id 或名字（名字也比對其他寫法）。 */
export async function lookupPeople(db: D1Database, ids: string[], names: string[], issuer: string) {
  const rows: PersonRow[] = [];
  const idList = [...new Set(ids)];
  const keyList = [...new Set(names.map(nameKey).filter(Boolean))];
  for (const part of chunks(idList, 90)) {
    const r = await db.prepare(`SELECT ${COLS} FROM people WHERE id IN (${part.map(() => "?").join(",")})`).bind(...part).all<PersonRow>();
    rows.push(...(r.results ?? []));
  }
  const byKey = new Map<string, string>();
  for (const part of chunks(keyList, 90)) {
    const r = await db
      .prepare(`SELECT k.key AS key, ${COLS.split(", ").map((c) => "p." + c).join(", ")} FROM people_keys k JOIN people p ON p.id = k.person_id WHERE k.key IN (${part.map(() => "?").join(",")})`)
      .bind(...part)
      .all<PersonRow & { key: string }>();
    for (const x of r.results ?? []) {
      byKey.set(x.key, x.id);
      rows.push(x);
    }
  }
  const unique = [...new Map(rows.map((r) => [r.id, r])).values()];
  const people = await withRankInfo(db, unique, issuer);
  const foundIds = new Set(unique.map((r) => r.id));
  // matched_names: 每個查詢的名字對到哪一個人（用其他寫法查到的也算），方便 App 把自己存的名字對回來。
  const matched = names.filter((n) => byKey.has(nameKey(n))).map((n) => ({ name: n, person_id: byKey.get(nameKey(n))! }));
  return { people, matched_names: matched, not_found: { ids: idList.filter((x) => !foundIds.has(x)), display_names: names.filter((n) => !byKey.has(nameKey(n))) } };
}

/**
 * 已存的上手值（會員的上手白金、上手鑽石、會後會小組，以及人名簿裡每個人的這三欄）改名字：map＝舊名字的比對鍵 → 新名字。
 * 用在改名（舊名字→新名字）與新增其他寫法（其他寫法→正式名字）。回傳 會員 → 改到的欄位（給 member.profile_changed）。
 */
export async function rewriteNameMap(db: D1Database, map: Map<string, string>, now: Date): Promise<Map<string, string[]>> {
  for (const [k, to] of map) if (!k || k === nameKey(to)) map.delete(k);
  const changed = new Map<string, string[]>();
  if (!map.size) return changed;
  const ts = taipeiIso(now);
  const stmts: D1PreparedStatement[] = [];
  const r = await db
    .prepare(`SELECT member_id, field_key, value FROM amway_field_values WHERE field_key IN (${UPLINE_FIELDS.map(() => "?").join(",")}) AND value IS NOT NULL`)
    .bind(...UPLINE_FIELDS)
    .all<{ member_id: string; field_key: string; value: string }>();
  const upd = db.prepare("UPDATE amway_field_values SET value = ?, updated_at = ? WHERE member_id = ? AND field_key = ?");
  for (const row of r.results ?? []) {
    let v: unknown;
    try {
      v = JSON.parse(row.value);
    } catch {
      continue;
    }
    const to = typeof v === "string" ? map.get(nameKey(v)) : undefined;
    if (to === undefined) continue;
    stmts.push(upd.bind(JSON.stringify(to), ts, row.member_id, row.field_key));
    changed.set(row.member_id, [...(changed.get(row.member_id) ?? []), row.field_key]);
  }
  const p = await db.prepare("SELECT id, upline_platinum, upline_diamond, after_meeting_group FROM people WHERE merged_into IS NULL").all<Record<string, string | null> & { id: string }>();
  for (const row of p.results ?? []) {
    for (const f of UPLINE_FIELDS) {
      const v = row[f];
      const to = typeof v === "string" ? map.get(nameKey(v)) : undefined;
      if (to !== undefined) stmts.push(db.prepare(`UPDATE people SET ${f} = ?, updated_at = ? WHERE id = ?`).bind(to, ts, row.id));
    }
  }
  for (const part of chunks(stmts, 50)) await db.batch(part);
  return changed;
}
export const rewriteNameValues = (db: D1Database, from: string[], to: string, now: Date) => rewriteNameMap(db, new Map(from.map((f) => [nameKey(f), to])), now);
