// Members' data for Apps registered in the Hglobal ecosystem (ADR 0022). The member's 公開／隱藏 switch decides what the
// public page shows; it does not limit the Apps of the ecosystem: an App reads any field the owner allowed it, for
// members who signed in to that App. Every call is audited (App, count, field NAMES, use; never values).
import { shortRank } from "../amway/rank-short";
import { rankPartners } from "./rank-sync";
import { rankEnglishName } from "../amway/rank-codes";
import { getAmwayField } from "../amway/fields";
import { getFieldDefinition } from "../profile/definitions";
import { AMWAY_ROW_COLUMNS, listOptions, toFieldRow, type FieldRow, type FieldRowRaw } from "./amway";
import { badgeFor, loadGallery } from "./rank-badges";
import { auditStatement } from "./audit";
import { numberState, publicId } from "../profile/member-number";
import { getActiveBinding, otherSide } from "./spouse";
import { hglobalFor } from "./hglobal";

export const MEMBER_LOOKUP_MAX = 100;

export type RankBadge = { badge_url: string; badge: { set: string; width: number; height: number; art_top: number; art_bottom: number; ref_height: number } };
/** `rank_label`, `rank_badge` and `badge_set` are present only when `rank` was asked for (ADR 0034): null when the member has no approved rank or the rank has no picture. `rank_badge` is always in the default badge set (`badge_set`): a member's chosen set only changes what that member sees (ADR 0049). */
export type MemberData = { member_id: string; fields: Record<string, unknown>; /** Only when member_number or public_code was asked for: the code is a system number (never shown). */ auto?: boolean; award_synced_with?: string | null; rank_label?: string | null; rank_label_short?: string | null; rank_label_en?: string | null; rank_badge?: RankBadge | null; badge_set?: string | null };

const parse = (s: string | null): unknown => {
  try {
    return s === null ? null : JSON.parse(s);
  } catch {
    return null;
  }
};

/**
 * Up to MEMBER_LOOKUP_MAX members in a handful of database round trips (never one query per member: ADR 0025, ADR 0032).
 * D1 allows 100 bound parameters per statement, so the members are taken in parts sized to leave room for the field keys.
 * `members` follow the order of the request; ids that are not found (not signed in to the App, disabled, deleted) are in `not_found`.
 */
export async function lookupMemberData(db: D1Database, appId: string, use: string, ids: string[], fields: string[], requestId: string, now: Date, issuer = ""): Promise<{ members: MemberData[]; not_found: string[] }> {
  const unique = [...new Set(ids)];
  const profileKeys = fields.filter((k) => k !== "avatar" && k !== "member_number" && k !== "public_code" && k !== "hglobal" && k !== "identity" && !getAmwayField(k));
  const amwayKeys = fields.filter((k) => getAmwayField(k));
  const part = Math.max(1, 95 - profileKeys.length);
  const byId = new Map<string, MemberData>();
  // Rank wording and badge picture come along (service tokens cannot read /v1/amway/field-definitions): two small queries per call, not per member.
  // They are asked at the same time as the member data (one round trip, not two; 2026-12-08 speed request).
  const wantRank = fields.includes("rank");
  const rankInfo = wantRank ? Promise.all([listOptions(db), loadGallery(db)]) : Promise.resolve([null, null] as const);
  // 夫妻獎銜同步（ADR 0055）：和誰共用獎銜，跟其他查詢同時送出。
  const partnerInfo = wantRank ? rankPartners(db, unique) : Promise.resolve(null);
  // 是不是寰宇、身份（ADR 0066）：規則只在中央，跟其他查詢同時送出。
  const hgInfo = fields.includes("hglobal") || fields.includes("identity") ? hglobalFor(db, unique) : Promise.resolve(null);
  const rankOf = (v: unknown): string | null => (typeof v === "string" ? v : v && typeof v === "object" && typeof (v as { option?: unknown }).option === "string" ? (v as { option: string }).option : null);
  // Every chunk's statements are sent at once (the number of round trips does not grow with the fields or the chunks).
  const chunks: { stmts: D1PreparedStatement[]; at: { profile: number; number: number; amway: number } }[] = [];
  for (let i = 0; i < unique.length; i += part) {
    const chunk = unique.slice(i, i + part);
    const q = chunk.map(() => "?").join(",");
    const pk = profileKeys.map(() => "?").join(",");
    const stmts: D1PreparedStatement[] = [
      db
        .prepare(
          `SELECT m.id AS id, m.display_name AS dn, m.avatar_url AS av, m.amway_enabled AS amway, m.number_unknown AS unknown,
                  (SELECT nc.value FROM amway_field_values nc WHERE nc.member_id = m.id AND nc.field_key = 'amway_newcomer') AS newcomer FROM members m
           JOIN member_apps ma ON ma.member_id = m.id AND ma.app_id = ? WHERE m.status = 'active' AND m.id IN (${q})`,
        )
        .bind(appId, ...chunk),
    ];
    const at = { profile: -1, number: -1, amway: -1 };
    if (profileKeys.length) {
      at.profile = stmts.length;
      stmts.push(db.prepare(`SELECT member_id, field_key, value FROM profile_field_values WHERE field_key IN (${pk}) AND member_id IN (${q})`).bind(...profileKeys, ...chunk));
    }
    if (fields.includes("member_number") || fields.includes("public_code")) {
      at.number = stmts.length;
      stmts.push(db.prepare(`SELECT member_id, country, number FROM member_numbers WHERE member_id IN (${q}) ORDER BY member_id, position`).bind(...chunk));
    }
    if (amwayKeys.length) {
      at.amway = stmts.length;
      stmts.push(db.prepare(`SELECT member_id, ${AMWAY_ROW_COLUMNS} FROM amway_field_values WHERE member_id IN (${q})`).bind(...chunk));
    }
    chunks.push({ stmts, at });
  }
  const [[rankLabels, rankBadges], partners, hg, ...results] = await Promise.all([rankInfo, partnerInfo, hgInfo, ...chunks.map((ch) => db.batch(ch.stmts))]);
  for (let ci = 0; ci < chunks.length; ci++) {
    const at = chunks[ci]!.at;
    const res = results[ci]!;
    const rows = (res[0]?.results ?? []) as unknown as { id: string; dn: string | null; av: string | null; amway: number; unknown: number; newcomer: string | null }[];
    const profile = new Map<string, Map<string, unknown>>();
    for (const v of (at.profile >= 0 ? (res[at.profile]?.results ?? []) : []) as unknown as { member_id: string; field_key: string; value: string }[]) {
      if (!profile.has(v.member_id)) profile.set(v.member_id, new Map());
      profile.get(v.member_id)!.set(v.field_key, parse(v.value));
    }
    const firstNumber = new Map<string, { country: string; number: string }>();
    for (const n of (at.number >= 0 ? (res[at.number]?.results ?? []) : []) as unknown as { member_id: string; country: string; number: string }[]) {
      if (!firstNumber.has(n.member_id)) firstNumber.set(n.member_id, n);
    }
    const amwayRows = new Map<string, Map<string, FieldRow>>();
    for (const a of (at.amway >= 0 ? (res[at.amway]?.results ?? []) : []) as unknown as (FieldRowRaw & { member_id: string })[]) {
      if (!amwayRows.has(a.member_id)) amwayRows.set(a.member_id, new Map());
      amwayRows.get(a.member_id)!.set(a.field_key, toFieldRow(a));
    }
    for (const m of rows) {
      const out: Record<string, unknown> = {};
      const mine = profile.get(m.id);
      for (const k of profileKeys) out[k] = mine?.get(k) ?? (k === "display_name" ? m.dn : (getFieldDefinition(k)?.default_value ?? null));
      if (fields.includes("avatar")) out.avatar = m.av;
      // 會員編號新規則（杜杜龍 2026-12-15，ADR 0063）：本人沒輸入、也不是用系統自動編號的會員，視為沒有編號（null）；
      // auto＝這組是系統自動編號（非安麗會員，或勾了「不知道編號」的消費者）：可以用在網址，App 不可顯示。
      const first = firstNumber.get(m.id);
      const num = numberState({ amwayEnabled: m.amway === 1, newcomer: m.newcomer === "true", numberUnknown: m.unknown === 1 }, first);
      if (fields.includes("member_number")) {
        out.member_number = first && num.usable ? publicId({ country: first.country, number: first.number }) : null;
      }
      // The public address code is the same one the public page uses (see the public page route); only active members who signed in to the App get here.
      if (fields.includes("public_code")) {
        out.public_code = first && num.usable ? publicId({ country: first.country, number: first.number }) : null;
      }
      if (fields.includes("hglobal")) out.hglobal = hg?.get(m.id)?.hglobal ?? null;
      if (fields.includes("identity")) out.identity = hg?.get(m.id)?.identity ?? null;
      // Members who are not Amway members get null for Amway fields.
      const a = m.amway === 1 ? (amwayRows.get(m.id) ?? new Map<string, FieldRow>()) : new Map<string, FieldRow>();
      for (const k of amwayKeys) {
        const row = a.get(k);
        // A field that needs review counts only once approved (fail closed); the others are returned as they are.
        out[k] = row && (getAmwayField(k)?.review === "never" || row.value_approved) ? row.value : null;
      }
      const entry: MemberData = { member_id: m.id, fields: out };
      if (fields.includes("member_number") || fields.includes("public_code")) entry.auto = num.auto;
      if (wantRank) {
        const code = rankOf(out.rank);
        entry.rank_label = code ? ((rankLabels?.get("rank") ?? []).find((o) => o.value === code)?.label ?? null) : null;
        entry.rank_label_short = shortRank(entry.rank_label);
        entry.rank_label_en = entry.rank_label ? rankEnglishName(code as string) : null;
        // 獎章樣式只有自己看得到（杜杜龍 2026-12-09，ADR 0049）：別人的獎章一律用預設版本；App 要用看的人自己選的版本時，拿 fields.rank 去對照看的人自己的 field-definitions。
        const set = rankBadges ? rankBadges.defaultSet : "";
        const b = rankBadges && code ? badgeFor(issuer, rankBadges, set, code) : null;
        entry.rank_badge = b && b.badge_url ? (b as RankBadge) : null;
        entry.badge_set = set || null;
        // 夫妻獎銜同步（ADR 0055）：配偶的 member_id，配偶沒註冊是名字，沒有夫妻是 null。
        entry.award_synced_with = partners?.get(m.id) ?? null;
      }
      byId.set(m.id, entry);
    }
  }
  const members = unique.flatMap((id) => byId.get(id) ?? []);
  await auditStatement(db, { actorType: "app", actorId: appId, action: "members.lookup", result: "success", appId, requestId, detail: { count: unique.length, returned: members.length, use, fields: fields.join(",") } }, now).run();
  return { members, not_found: unique.filter((i) => !byId.has(i)) };
}

/**
 * Public address code (country code + number, e.g. TW9475831) → members who signed in to the App.
 * Same matching as the public page: the first number of an active member; a bound couple comes back as both people.
 * Nothing is logged or audited here: the code is a member number.
 * 舊代碼（杜杜龍 2026-12-07）：目前沒有人用這個代碼時，才查 public_code_history（會員改編號前的代碼），找到就帶 moved: true；
 * 舊代碼後來被別人拿去當目前編號時，一律以目前的主人為準（不看歷史）。
 */
export async function resolvePublicCode(db: D1Database, appId: string, code: string): Promise<{ ids: string[]; moved: boolean; auto: boolean }> {
  const wanted = code.toUpperCase();
  const [r, h] = await Promise.all([
    db
      .prepare(
        `SELECT n.member_id AS id FROM member_numbers n JOIN members m ON m.id = n.member_id
         WHERE n.position = 0 AND m.status = 'active'
           AND UPPER(CASE WHEN UPPER(substr(n.number, 1, 2)) = UPPER(n.country) THEN n.number ELSE n.country || n.number END) = ?
         ORDER BY m.created_at, m.rowid LIMIT 5`,
      )
      .bind(wanted)
      .all<{ id: string }>(),
    formerOwners(db, wanted),
  ]);
  let ids = (r.results ?? []).map((x) => x.id);
  const moved = !ids.length;
  if (moved) ids = h;
  if (ids.length === 1) {
    const b = await getActiveBinding(db, ids[0] as string);
    if (b) ids = [b.initiator_id, otherSide(b, b.initiator_id)];
  }
  if (!ids.length) return { ids: [], moved: false, auto: false };
  const q = ids.map(() => "?").join(",");
  const seen = await db
    .prepare(`SELECT m.id AS id FROM members m JOIN member_apps ma ON ma.member_id = m.id AND ma.app_id = ? WHERE m.status = 'active' AND m.id IN (${q})`)
    .bind(appId, ...ids)
    .all<{ id: string }>();
  const ok = new Set((seen.results ?? []).map((x) => x.id));
  ids = ids.filter((i) => ok.has(i));
  // auto：這個代碼是系統自動編號（國碼＋0 開頭）。可以開頁面，但 App 不可把它顯示在畫面上（ADR 0063）。
  return { ids, moved: moved && ids.length > 0, auto: /^[A-Z]{2}0\d{6,9}$/.test(wanted) };
}

/** 以前用過這個公開網址代碼的現役會員（代碼要大寫）。只在「目前沒有人用這個代碼」時才採用；不寫日誌、不寫稽核。 */
export async function formerOwners(db: D1Database, code: string): Promise<string[]> {
  const r = await db
    .prepare(
      `SELECT h.member_id AS id FROM public_code_history h JOIN members m ON m.id = h.member_id
       WHERE h.code = ? AND m.status = 'active' ORDER BY m.created_at, m.rowid LIMIT 5`,
    )
    .bind(code)
    .all<{ id: string }>();
  return (r.results ?? []).map((x) => x.id);
}
