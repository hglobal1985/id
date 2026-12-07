// Page through active members by the time they joined the central system (GET /v1/eligibility/staff, ADR 0033).
// Keyset paging on (created_at, id): stable while members join, no offsets. Timestamps are ISO 8601 with +08:00, so they sort as text.
export type MemberOrder = "newest" | "oldest";
export interface JoinCursor {
  at: string;
  id: string;
}

export const encodeJoinCursor = (c: JoinCursor): string => btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify([c.at, c.id])))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function decodeJoinCursor(s: string): JoinCursor | null {
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    const [at, id] = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)))) as unknown[];
    return typeof at === "string" && typeof id === "string" ? { at, id } : null;
  } catch {
    return null;
  }
}

/** One page of active members (optionally only those whose display name contains `like`, already LIKE-escaped with %…%). */
export async function pageActiveMembers(
  db: D1Database,
  o: { like: string | null; order: MemberOrder; limit: number; cursor: JoinCursor | null },
): Promise<{ ids: string[]; next: JoinCursor | null }> {
  const desc = o.order === "newest";
  const where = ["m.status = 'active'"];
  const args: (string | number)[] = [];
  if (o.like !== null) {
    where.push(`(m.display_name LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM profile_field_values p WHERE p.member_id = m.id AND p.field_key = 'display_name' AND p.value LIKE ? ESCAPE '\\'))`);
    args.push(o.like, o.like);
  }
  if (o.cursor) {
    const cmp = desc ? "<" : ">";
    where.push(`(m.created_at ${cmp} ? OR (m.created_at = ? AND m.id ${cmp} ?))`);
    args.push(o.cursor.at, o.cursor.at, o.cursor.id);
  }
  const dir = desc ? "DESC" : "ASC";
  const r = await db
    .prepare(`SELECT m.id AS id, m.created_at AS at FROM members m WHERE ${where.join(" AND ")} ORDER BY m.created_at ${dir}, m.id ${dir} LIMIT ?`)
    .bind(...args, o.limit + 1)
    .all<{ id: string; at: string }>();
  const rows = r.results ?? [];
  const page = rows.slice(0, o.limit);
  const last = page[page.length - 1];
  return { ids: page.map((x) => x.id), next: rows.length > o.limit && last ? { at: last.at, id: last.id } : null };
}
