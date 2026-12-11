// 非會員人物資料（杜杜龍 2026-12-11，ADR 0053）：App 的上台者還不是中央會員時，超級管理員替他們代填的基本資料。
// 欄位與驗證和會員基本資料同一套（validateAmwayValue、validateFieldValue、中央詞庫）；每個欄位都可以空白（代填不強制必填）。
// 同一款 App 的 display_name 不可重複（name_key 比對，忽略前後空白、全形半形與大小寫）。綁定成會員後只留 display_name 與 merged_into。
import { uuidv7 } from "../lib/crypto";
import { taipeiIso } from "../lib/time";
import { getAmwayField, validateAmwayValue } from "../amway/fields";
import { getFieldDefinition, isValidIsoDate, validateFieldValue } from "../profile/definitions";
import { normTerm } from "../vocab/terms";
import { canonicalTerms, listTerms } from "./vocab";
import { listOptions } from "./amway";
import { badgeFor, loadGallery } from "./rank-badges";
import { rankEnglishName } from "../amway/rank-codes";

/** 可以填的欄位（和會員基本資料同名；系統、中心沿用中央的 education_system、education_center）。 */
export const GUEST_FIELDS = ["display_name", "legal_name", "job_title", "rank", "education_system", "education_center", "upline_platinum", "upline_diamond", "after_meeting_group", "join_date", "non_amway"] as const;
export type GuestField = (typeof GUEST_FIELDS)[number];
/** 綁定時可以從非會員資料帶到會員的欄位（display_name 不帶：會員的顯示名稱由會員自己決定）。 */
export const MERGE_FIELDS = ["legal_name", "job_title", "rank", "education_system", "education_center", "upline_platinum", "upline_diamond", "after_meeting_group", "join_date", "non_amway"] as const;
export type MergeField = (typeof MERGE_FIELDS)[number];
export const GUEST_LOOKUP_MAX = 200;
export const GUEST_IMPORT_MAX = 500;
/** 中心可以填「無」（沒有中心）。 */
export const NO_CENTER = "無";

export interface GuestValues {
  display_name?: string;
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

export interface GuestRow {
  id: string;
  app_id: string;
  display_name: string;
  name_key: string;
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
  created_at: string;
  updated_at: string;
}

export type GuestProfile = {
  guest_profile_id: string;
  display_name: string;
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
  created_at: string;
  updated_at: string;
};

export const nameKey = (s: string) => normTerm(s);

export function toProfile(r: GuestRow): GuestProfile {
  let titles: string[] | null;
  try {
    const t: unknown = r.job_title ? JSON.parse(r.job_title) : null;
    titles = Array.isArray(t) ? t.filter((x): x is string => typeof x === "string") : null;
  } catch {
    titles = null;
  }
  return {
    guest_profile_id: r.id,
    display_name: r.display_name,
    legal_name: r.legal_name,
    job_title: titles,
    rank: r.rank,
    education_system: r.education_system,
    education_center: r.education_center,
    upline_platinum: r.upline_platinum,
    upline_diamond: r.upline_diamond,
    after_meeting_group: r.after_meeting_group,
    join_date: r.join_date,
    non_amway: r.non_amway === 1,
    merged_into: r.merged_into,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

export type Invalid = { ok: false; field_key: string; reason: string; message: string };
export type Valid = { ok: true; values: GuestValues; sent: GuestField[] };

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
 * 和會員同一套規則：獎銜要在階梯上、中心要在中央詞庫（或「無」）、職稱同會員的頭銜欄、文字最長 50 字。
 */
export async function validateGuest(db: D1Database, body: Record<string, unknown>, now: Date, create: boolean): Promise<Valid | Invalid> {
  const sent = GUEST_FIELDS.filter((k) => k in body && body[k] !== undefined);
  const out: GuestValues = {};
  const bad = (field_key: string, reason: string, message: string): Invalid => ({ ok: false, field_key, reason, message });
  if (create && !sent.includes("display_name")) return bad("display_name", "required", "請填寫上台者名字");
  const options = sent.includes("rank") ? await listOptions(db) : null;
  for (const key of sent) {
    const raw = body[key];
    if (key === "display_name") {
      if (typeof raw !== "string") return bad(key, "type", "格式不正確");
      const t = raw.normalize("NFKC").trim().replace(/\s+/g, " ");
      if (!t) return bad(key, "required", "請填寫上台者名字");
      if ([...t].length > 50) return bad(key, "too_long", "名字最多 50 個字");
      out.display_name = t;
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
      const v = validateFieldValue(getFieldDefinition("job_title")!, typeof raw === "string" ? (raw.trim() ? [raw] : null) : raw, now);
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
      if (typeof raw !== "string" || !checkJoinDate(raw, now)) return bad(key, "format", "加入日期請填年份（例如 2015）或完整日期（YYYY-MM-DD），不能是未來");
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
  return { ok: true, values: out, sent };
}

const COLS = "id, app_id, display_name, name_key, legal_name, job_title, rank, education_system, education_center, upline_platinum, upline_diamond, after_meeting_group, join_date, non_amway, merged_into, created_at, updated_at";

export async function getGuest(db: D1Database, appId: string, id: string): Promise<GuestRow | null> {
  return db.prepare(`SELECT ${COLS} FROM guest_profiles WHERE app_id = ? AND id = ?`).bind(appId, id).first<GuestRow>();
}

export async function guestByName(db: D1Database, appId: string, name: string): Promise<GuestRow | null> {
  return db.prepare(`SELECT ${COLS} FROM guest_profiles WHERE app_id = ? AND name_key = ?`).bind(appId, nameKey(name)).first<GuestRow>();
}

const dbValue = (k: GuestField, v: GuestValues): unknown => {
  if (k === "job_title") return v.job_title ? JSON.stringify(v.job_title) : null;
  if (k === "non_amway") return v.non_amway ? 1 : 0;
  return (v as Record<string, unknown>)[k] ?? null;
};

/** 新增一筆（名字已存在時回 null，由呼叫端回 409）。 */
export function insertGuestStatement(db: D1Database, appId: string, v: GuestValues, now: Date, id = uuidv7(now.getTime())): { id: string; stmt: D1PreparedStatement } {
  const ts = taipeiIso(now);
  const cols = GUEST_FIELDS.filter((k) => k !== "display_name");
  return {
    id,
    stmt: db
      .prepare(`INSERT INTO guest_profiles (id, app_id, display_name, name_key, ${cols.join(", ")}, created_at, updated_at) VALUES (?, ?, ?, ?, ${cols.map(() => "?").join(", ")}, ?, ?)`)
      .bind(id, appId, v.display_name!, nameKey(v.display_name!), ...cols.map((k) => dbValue(k, v)), ts, ts),
  };
}

/** 只改有送的欄位；改 display_name 也更新比對用的 name_key。 */
export function updateGuestStatement(db: D1Database, appId: string, id: string, v: GuestValues, sent: GuestField[], now: Date): D1PreparedStatement {
  const sets: string[] = [];
  const binds: unknown[] = [];
  for (const k of sent) {
    sets.push(`${k} = ?`);
    binds.push(k === "display_name" ? v.display_name : dbValue(k, v));
    if (k === "display_name") {
      sets.push("name_key = ?");
      binds.push(nameKey(v.display_name!));
    }
  }
  sets.push("updated_at = ?");
  binds.push(taipeiIso(now));
  return db.prepare(`UPDATE guest_profiles SET ${sets.join(", ")} WHERE app_id = ? AND id = ?`).bind(...binds, appId, id);
}

/** 綁定後：只留 display_name 與 merged_into，其餘個資清掉。 */
export function markMergedStatement(db: D1Database, appId: string, id: string, memberId: string, now: Date): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE guest_profiles SET legal_name = NULL, job_title = NULL, rank = NULL, education_system = NULL, education_center = NULL, upline_platinum = NULL,
         upline_diamond = NULL, after_meeting_group = NULL, join_date = NULL, non_amway = 0, merged_into = ?, updated_at = ? WHERE app_id = ? AND id = ?`,
    )
    .bind(memberId, taipeiIso(now), appId, id);
}

/** 列出與搜尋（display_name、legal_name 包含 q），依名字排序；cursor＝上一頁最後一筆的「name_key 換行 id」。 */
export async function listGuests(db: D1Database, appId: string, q: string | undefined, cursor: string | undefined, limit: number): Promise<{ items: GuestRow[]; next_cursor: string | null }> {
  const where = ["app_id = ?"];
  const binds: unknown[] = [appId];
  if (q && q.trim()) {
    const like = `%${q.normalize("NFKC").trim().replace(/[\\%_]/g, (m) => "\\" + m)}%`;
    where.push("(display_name LIKE ? ESCAPE '\\' OR legal_name LIKE ? ESCAPE '\\')");
    binds.push(like, like);
  }
  if (cursor) {
    const [k, id] = cursor.split("\n");
    if (k !== undefined && id !== undefined) {
      where.push("(name_key > ? OR (name_key = ? AND id > ?))");
      binds.push(k, k, id);
    }
  }
  const r = await db.prepare(`SELECT ${COLS} FROM guest_profiles WHERE ${where.join(" AND ")} ORDER BY name_key, id LIMIT ?`).bind(...binds, limit + 1).all<GuestRow>();
  const rows = r.results ?? [];
  const more = rows.length > limit;
  const items = more ? rows.slice(0, limit) : rows;
  const last = items[items.length - 1];
  return { items, next_cursor: more && last ? `${last.name_key}\n${last.id}` : null };
}

/** 顯示用的一次讀多筆：依 id 或名字（比對規則同 display_name 重複檢查），多加 rank_label、rank_label_en 與 rank_badge（格式同 members/lookup，預設獎章版本）。 */
export async function lookupGuests(db: D1Database, appId: string, ids: string[], names: string[], issuer: string) {
  const rows: GuestRow[] = [];
  const idList = [...new Set(ids)];
  const keyList = [...new Set(names.map(nameKey).filter(Boolean))];
  for (let i = 0; i < idList.length; i += 90) {
    const part = idList.slice(i, i + 90);
    const r = await db.prepare(`SELECT ${COLS} FROM guest_profiles WHERE app_id = ? AND id IN (${part.map(() => "?").join(",")})`).bind(appId, ...part).all<GuestRow>();
    rows.push(...(r.results ?? []));
  }
  for (let i = 0; i < keyList.length; i += 90) {
    const part = keyList.slice(i, i + 90);
    const r = await db.prepare(`SELECT ${COLS} FROM guest_profiles WHERE app_id = ? AND name_key IN (${part.map(() => "?").join(",")})`).bind(appId, ...part).all<GuestRow>();
    rows.push(...(r.results ?? []));
  }
  const unique = [...new Map(rows.map((r) => [r.id, r])).values()];
  const needRank = unique.some((r) => r.rank);
  const [options, gallery] = needRank ? await Promise.all([listOptions(db), loadGallery(db)]) : [null, null];
  const labels = options?.get("rank") ?? [];
  const guests = unique.map((r) => {
    const p = toProfile(r);
    const label = p.rank ? (labels.find((o) => o.value === p.rank)?.label ?? null) : null;
    const b = gallery && p.rank && label ? badgeFor(issuer, gallery, gallery.defaultSet, p.rank) : null;
    return { ...p, rank_label: label, rank_label_en: label ? rankEnglishName(p.rank as string) : null, rank_badge: b && b.badge_url ? b : null, badge_set: gallery?.defaultSet ?? null };
  });
  const foundIds = new Set(unique.map((r) => r.id));
  const foundKeys = new Set(unique.map((r) => r.name_key));
  return { guests, not_found: { ids: idList.filter((x) => !foundIds.has(x)), display_names: names.filter((n) => !foundKeys.has(nameKey(n))) } };
}
