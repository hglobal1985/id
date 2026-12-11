// 夫妻名單回傳給 App 的樣子（杜杜龍 2026-12-11，ADR 0057）：
//   · rank_mode shared（共用獎銜）：label＝display（「曾采婕&陳泰榮」）。
//   · rank_mode separate（各自維持）：label＝每個人的顯示名稱後面加括弧獎銜，「曾采婕（執行專才鑽石）&陳泰榮（翡翠）」；沒有獎銜的人只顯示名字。
// 已註冊的人用他自己審核通過的獎銜；還沒註冊、連到非會員人名簿的人用人名簿的獎銜（ADR 0058）；其他用名單上記的（a_rank／b_rank）。label 只在讀取時算，不存（上手欄位存的仍是 display）。
import { shortRank } from "../amway/rank-short";
import { listOptions } from "./amway";
import { toCouple, type Couple, type CoupleRow, type RankMode } from "./couples";

export interface PersonOut {
  name: string;
  member_id: string | null;
  short: string | null;
  person_id: string | null;
  rank: string | null;
  rank_label: string | null;
  rank_label_short: string | null;
}
export interface CoupleOut extends Omit<Couple, "a" | "b"> {
  a: PersonOut;
  b: PersonOut;
  rank_mode: RankMode;
  rank_label: string | null;
  rank_label_short: string | null;
  label: string;
}

/** Approved ranks of these members (Amway area on), by member. */
async function memberRanks(db: D1Database, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!ids.length) return out;
  for (let i = 0; i < ids.length; i += 80) {
    const part = ids.slice(i, i + 80);
    const r = await db
      .prepare(
        `SELECT v.member_id AS member_id, CASE WHEN json_valid(v.value) THEN json_extract(v.value, '$') END AS rank FROM amway_field_values v JOIN members m ON m.id = v.member_id
         WHERE v.field_key = 'rank' AND v.value_approved = 1 AND m.amway_enabled = 1 AND v.member_id IN (${part.map(() => "?").join(",")})`,
      )
      .bind(...part)
      .all<{ member_id: string; rank: unknown }>();
    for (const x of r.results ?? []) if (typeof x.rank === "string" && x.rank) out.set(x.member_id, x.rank);
  }
  return out;
}

/** 非會員人名簿上這些人的獎銜。 */
async function personRanksOf(db: D1Database, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 80) {
    const part = ids.slice(i, i + 80);
    const r = await db.prepare(`SELECT id, rank FROM people WHERE rank IS NOT NULL AND id IN (${part.map(() => "?").join(",")})`).bind(...part).all<{ id: string; rank: string }>();
    for (const x of r.results ?? []) out.set(x.id, x.rank);
  }
  return out;
}

/** 「名字（獎銜）」：各自維持獎銜時每個人的顯示文字。 */
export const withRank = (shown: string, rankLabel: string | null) => (rankLabel ? `${shown}（${rankLabel}）` : shown);

export async function viewCouples(db: D1Database, rows: CoupleRow[]): Promise<CoupleOut[]> {
  const ids = [...new Set(rows.flatMap((r) => [r.a_member_id, r.b_member_id]).filter((x): x is string => !!x))];
  const pids = [...new Set(rows.flatMap((r) => [r.a_member_id ? null : r.a_person_id, r.b_member_id ? null : r.b_person_id]).filter((x): x is string => !!x))];
  const [ranks, options, personRanks] = await Promise.all([memberRanks(db, ids), listOptions(db), personRanksOf(db, pids)]);
  const rankOpts = options.get("rank") ?? [];
  const labelOf = (v: string | null) => (v ? (rankOpts.find((o) => o.value === v)?.label ?? v) : null);
  return rows.map((r) => {
    const c = toCouple(r);
    const mode: RankMode = r.rank_mode === "separate" ? "separate" : "shared";
    const person = (p: Couple["a"], own: string | null): PersonOut => {
      const rank = mode === "shared" ? (r.rank ?? null) : p.member_id ? (ranks.get(p.member_id) ?? null) : p.person_id ? (personRanks.get(p.person_id) ?? null) : own;
      return { ...p, rank, rank_label: labelOf(rank), rank_label_short: shortRank(labelOf(rank)) };
    };
    const a = person(c.a, r.a_rank ?? null);
    const b = person(c.b, r.b_rank ?? null);
    let label = c.display;
    if (mode === "separate") {
      const la = withRank(a.short || a.name, a.rank_label);
      const lb = withRank(b.short || b.name, b.rank_label);
      label = c.first === "b" ? `${lb}&${la}` : `${la}&${lb}`;
    }
    return { ...c, a, b, rank_mode: mode, rank_label: mode === "shared" ? labelOf(r.rank ?? null) : null, rank_label_short: mode === "shared" ? shortRank(labelOf(r.rank ?? null)) : null, label };
  });
}
export const viewCouple = async (db: D1Database, row: CoupleRow) => (await viewCouples(db, [row]))[0]!;
