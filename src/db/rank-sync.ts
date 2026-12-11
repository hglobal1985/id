// 夫妻獎銜同步（杜杜龍 2026-12-11，ADR 0055）：award_synced_with＝和這位會員共用獎銜的人。
// 各自維持獎銜的夫妻（ADR 0057）不算共用，是 null。
// 值：配偶的 member_id（相同會員編號綁定，或夫妻名單上已註冊的配偶）；配偶沒註冊就是夫妻名單上的名字；沒有夫妻是 null。
import { chunks } from "../lib/paging";

export async function rankPartners(db: D1Database, ids: readonly string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>(ids.map((id) => [id, null]));
  // Every chunk is asked at the same time (one wait, however many members).
  const parts = await Promise.all(chunks([...new Set(ids)], 40).map((part) => {
    const q = part.map(() => "?").join(",");
    return Promise.all([
      db
        .prepare(`SELECT s.member_id AS me, CASE WHEN b.initiator_id = s.member_id THEN b.partner_id ELSE b.initiator_id END AS other FROM spouse_members s JOIN spouse_bindings b ON b.id = s.binding_id AND b.ended_at IS NULL AND b.rank_mode = 'shared' WHERE s.member_id IN (${q})`)
        .bind(...part)
        .all<{ me: string; other: string }>(),
      db
        .prepare(`SELECT a_member_id, a_name, b_member_id, b_name FROM couples WHERE rank_mode = 'shared' AND (a_member_id IN (${q}) OR b_member_id IN (${q}))`)
        .bind(...part, ...part)
        .all<{ a_member_id: string | null; a_name: string; b_member_id: string | null; b_name: string }>(),
    ]);
  }));
  for (const [bound, listed] of parts) {
    for (const c of listed.results ?? []) {
      if (c.a_member_id && out.has(c.a_member_id)) out.set(c.a_member_id, c.b_member_id ?? c.b_name);
      if (c.b_member_id && out.has(c.b_member_id)) out.set(c.b_member_id, c.a_member_id ?? c.a_name);
    }
    for (const r of bound.results ?? []) out.set(r.me, r.other); // a bound spouse is always a member
  }
  return out;
}
