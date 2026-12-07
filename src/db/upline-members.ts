// Suggestions for the 上手白金 / 上手鑽石 / 會後會小組 fields: besides the related words members typed, the names of registered members
// whose rank was approved and is high enough (杜杜龍 2026-12-08):
//   上手白金、會後會小組 → 白金 and every rank above it;  上手鑽石 → 鑽石 and every rank above it (ladder order).
// Only active members with Amway on, an approved rank, and whose rank is not hidden by them; never the asker; display names only.
import { amwayDefault, visibilityOf } from "../profile/visibility";
import { matchScore, normTerm, type PoolKey } from "../vocab/terms";

/** The lowest rank label (central ladder) that may be suggested as a name, per pool. */
export const UPLINE_MIN_RANK: Partial<Record<PoolKey, string>> = {
  upline_platinum: "白金", // also 會後會小組白金領導人, which uses the 上手白金 words
  upline_diamond: "鑽石",
};

export const hasMemberSuggestions = (pool: string): boolean => pool in UPLINE_MIN_RANK;

const WHOLE_LIST = 100;
const TYPED = 8;

export async function uplineMemberNames(db: D1Database, pool: PoolKey, query: string, askerId: string): Promise<string[]> {
  const label = UPLINE_MIN_RANK[pool];
  if (!label) return [];
  const threshold = await db.prepare("SELECT sort_order FROM amway_options WHERE field_key = 'rank' AND active = 1 AND label = ?").bind(label).first<{ sort_order: number }>();
  if (!threshold) return []; // fail closed: no such rung on the ladder, nobody qualifies
  const r = await db
    .prepare(
      `SELECT CASE WHEN json_valid(dn.value) THEN json_extract(dn.value, '$') END AS name, m.display_name AS google_name, vis.visibility AS vis
       FROM amway_field_values r
       JOIN members m ON m.id = r.member_id AND m.status = 'active' AND m.amway_enabled = 1
       JOIN amway_options o ON o.field_key = 'rank' AND o.active = 1 AND o.value = CASE WHEN json_valid(r.value) THEN json_extract(r.value, '$') END
       LEFT JOIN profile_field_values dn ON dn.member_id = m.id AND dn.field_key = 'display_name'
       LEFT JOIN profile_visibility vis ON vis.member_id = m.id AND vis.field_key = 'rank'
       WHERE r.field_key = 'rank' AND r.value_approved = 1 AND o.sort_order >= ? AND m.id != ?
       LIMIT 3000`,
    )
    .bind(threshold.sort_order, askerId)
    .all<{ name: unknown; google_name: string | null; vis: string | null }>();
  const seen = new Map<string, string>();
  for (const x of r.results ?? []) {
    if (visibilityOf("rank", (x.vis as "public" | "private" | null) ?? undefined, amwayDefault("rank")) !== "public") continue;
    const own = typeof x.name === "string" ? x.name.trim() : "";
    const name = own || (x.google_name ?? "").trim();
    if (!name) continue;
    const k = normTerm(name);
    if (!seen.has(k)) seen.set(k, name);
  }
  const names = [...seen.values()];
  const q = query.trim();
  if (!q) return names.sort((a, b) => a.localeCompare(b, "zh-Hant")).slice(0, WHOLE_LIST);
  return names
    .map((n) => ({ n, s: matchScore(n, q) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.n.localeCompare(b.n, "zh-Hant"))
    .slice(0, TYPED)
    .map((x) => x.n);
}
