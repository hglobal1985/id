// 夫妻名單（杜杜龍 2026-12-11，ADR 0054）：全平台共用一份，存在中央。
// 上手白金、上手鑽石一律存夫妻的 display（強制）；會後會小組白金領導人可存單人或夫妻（不強制）。
// display＝short_name，沒有就是「排前面的名字&排後面的名字」。名字比對用詞庫同一套正規化（NFKC、去前後空白、合併空白、小寫）。
import { uuidv7 } from "../lib/crypto";
import { taipeiIso } from "../lib/time";
import { packCursor, unpackCursor, likeEscape, chunks } from "../lib/paging";
import { matchScore, normTerm } from "../vocab/terms";
import { auditStatement } from "./audit";

export type CoupleMode = "force" | "optional";
/** Which Amway fields follow the couple list, and how (also shown in field-definitions as couple_mode). */
export const COUPLE_MODE: Readonly<Record<string, CoupleMode>> = { upline_platinum: "force", upline_diamond: "force", after_meeting_group: "optional" };
export const COUPLE_FIELDS = Object.keys(COUPLE_MODE);
export const FORCE_FIELDS = COUPLE_FIELDS.filter((k) => COUPLE_MODE[k] === "force");
export const NAME_MAX = 50;
export const DISPLAY_MAX = 50;
export const COUPLE_LIST_MAX = 100;

export interface Person {
  name: string;
  member_id: string | null;
  /** 這個人在夫妻顯示文字裡用的名字（杜杜龍 2026-12-11）；null＝用 name。 */
  short: string | null;
  /** 還沒註冊、但在非會員人名簿裡：那一筆的 person_id（ADR 0058）。 */
  person_id: string | null;
}
export type Side = "a" | "b";
export interface CoupleRow {
  id: string;
  a_name: string;
  a_member_id: string | null;
  b_name: string;
  b_member_id: string | null;
  first: Side;
  short_name: string | null;
  a_short: string | null;
  b_short: string | null;
  display: string;
  search: string;
  source: "member_number" | "manual";
  binding_id: string | null;
  created_at: string;
  updated_at: string;
  /** 這對夫妻的獎銜代碼（ADR 0055）；配偶還沒註冊時記在這裡。共用獎銜時才有意義。 */
  rank: string | null;
  /** shared＝兩人共用一個獎銜；separate＝各自維持自己的獎銜（杜杜龍 2026-12-11，ADR 0057）。 */
  rank_mode: RankMode;
  /** 各自維持時，還沒註冊的那一位的獎銜代碼。 */
  a_rank: string | null;
  b_rank: string | null;
  /** 沒註冊的那一位連到非會員人名簿的哪一個人（ADR 0058）。 */
  a_person_id: string | null;
  b_person_id: string | null;
}
export type RankMode = "shared" | "separate";
export interface Couple {
  couple_id: string;
  a: Person;
  b: Person;
  first: Side;
  short_name: string | null;
  display: string;
  source: "member_number" | "manual";
  updated_at: string;
  rank: string | null;
}
export interface Actor {
  actorType: "member" | "staff" | "system";
  actorId?: string;
  appId: string | null;
  requestId: string;
}
export type Conflict = { who: Side | "display"; couple_id: string };
type Shape = Pick<CoupleRow, "a_name" | "a_member_id" | "b_name" | "b_member_id" | "first" | "short_name" | "a_short" | "b_short">;

/** A name as stored: NFKC, surrounding spaces removed, inner spaces collapsed (letter case kept). */
export const cleanName = (s: string): string => s.normalize("NFKC").trim().replace(/\s+/g, " ");
/** display＝兩人各自的顯示名稱（沒填用名字）依先後用 & 相連；舊資料的整對簡稱 short_name 仍優先（相容）。 */
export function displayOf(c: Pick<Shape, "a_name" | "b_name" | "first" | "short_name"> & Partial<Pick<Shape, "a_short" | "b_short">>): string {
  if (c.short_name) return c.short_name;
  const a = c.a_short || c.a_name;
  const b = c.b_short || c.b_name;
  return c.first === "b" ? `${b}&${a}` : `${a}&${b}`;
}
const searchOf = (c: Shape) => [c.a_name, c.b_name, c.short_name ?? "", c.a_short ?? "", c.b_short ?? ""].map(normTerm).filter(Boolean).join(" ");
export const toCouple = (r: CoupleRow): Couple => ({
  couple_id: r.id,
  a: { name: r.a_name, member_id: r.a_member_id, short: r.a_short ?? null, person_id: r.a_member_id ? null : (r.a_person_id ?? null) },
  b: { name: r.b_name, member_id: r.b_member_id, short: r.b_short ?? null, person_id: r.b_member_id ? null : (r.b_person_id ?? null) },
  first: r.first,
  short_name: r.short_name,
  display: r.display,
  source: r.source,
  updated_at: r.updated_at,
  rank: r.rank ?? null,
});

const COLS = "id, a_name, a_member_id, b_name, b_member_id, first, short_name, display, search, source, binding_id, created_at, updated_at";
const SEL = COLS + ", rank, a_short, b_short, rank_mode, a_rank, b_rank, a_person_id, b_person_id";
export const getCouple = (db: D1Database, id: string) => db.prepare(`SELECT ${SEL} FROM couples WHERE id = ?`).bind(id).first<CoupleRow>();
export async function coupleOfMember(db: D1Database, memberId: string): Promise<CoupleRow | null> {
  return db.prepare(`SELECT ${SEL.split(", ").map((c) => "c." + c).join(", ")} FROM couple_keys k JOIN couples c ON c.id = k.couple_id WHERE k.key = ?`).bind("m:" + memberId).first<CoupleRow>();
}

/** The member's display name (their own 顯示名稱, else the Google name), or null for an unknown or inactive member. */
export async function memberName(db: D1Database, memberId: string): Promise<string | null> {
  const r = await db
    .prepare(
      `SELECT CASE WHEN json_valid(dn.value) THEN json_extract(dn.value, '$') END AS own, m.display_name AS google, m.status AS status
       FROM members m LEFT JOIN profile_field_values dn ON dn.member_id = m.id AND dn.field_key = 'display_name' WHERE m.id = ?`,
    )
    .bind(memberId)
    .first<{ own: unknown; google: string | null; status: string }>();
  if (!r || r.status !== "active") return null;
  const name = cleanName(typeof r.own === "string" && r.own.trim() ? r.own : (r.google ?? ""));
  return name || null;
}

function personKeys(c: Shape): { key: string; kind: string; who: Side }[] {
  const out: { key: string; kind: string; who: Side }[] = [];
  for (const who of ["a", "b"] as const) {
    const mid = who === "a" ? c.a_member_id : c.b_member_id;
    if (mid) out.push({ key: "m:" + mid, kind: "member", who });
    out.push({ key: "n:" + normTerm(who === "a" ? c.a_name : c.b_name), kind: "name", who });
  }
  return out;
}

/** Another couple already holding one of these people (same member or same name), or the same current display. */
export async function findConflict(db: D1Database, c: Shape, selfId: string | null): Promise<Conflict | null> {
  const people = personKeys(c);
  const dkey = "d:" + normTerm(displayOf(c));
  const keys = [...people.map((p) => p.key), dkey];
  const r = await db
    .prepare(`SELECT key, couple_id, kind FROM couple_keys WHERE key IN (${keys.map(() => "?").join(",")})`)
    .bind(...keys)
    .all<{ key: string; couple_id: string; kind: string }>();
  for (const row of r.results ?? []) {
    if (row.couple_id === selfId) continue;
    const p = people.find((x) => x.key === row.key);
    if (p) return { who: p.who, couple_id: row.couple_id };
    if (row.key === dkey && row.kind === "display") return { who: "display", couple_id: row.couple_id };
  }
  return null;
}

/** Rewrites the couple's keys: people and the current display; earlier displays stay as old_display (matched, never shown). */
function keyStatements(db: D1Database, id: string, c: Shape, oldDisplay: string | null): D1PreparedStatement[] {
  const ins = db.prepare("INSERT INTO couple_keys (key, couple_id, kind) VALUES (?, ?, ?)");
  const out = [db.prepare("DELETE FROM couple_keys WHERE couple_id = ? AND kind IN ('member', 'name', 'display')").bind(id)];
  out.push(...personKeys(c).map((p) => ins.bind(p.key, id, p.kind)));
  if (oldDisplay) out.push(db.prepare("INSERT OR IGNORE INTO couple_keys (key, couple_id, kind) VALUES (?, ?, 'old_display')").bind("d:" + normTerm(oldDisplay), id));
  // The current display takes over an old display of another couple (the current one always wins).
  out.push(db.prepare("INSERT OR REPLACE INTO couple_keys (key, couple_id, kind) VALUES (?, ?, 'display')").bind("d:" + normTerm(displayOf(c)), id));
  return out;
}

const isConstraint = (e: unknown) => /UNIQUE|PRIMARY KEY|constraint/i.test(String((e as Error)?.message ?? e));
const auditOf = (db: D1Database, a: Actor, action: string, id: string, detail: Record<string, string>, now: Date) =>
  auditStatement(db, { actorType: a.actorType, actorId: a.actorId ?? null, action, targetType: "couple", targetId: id, result: "success", appId: a.appId, requestId: a.requestId, detail }, now);

export type SaveResult = { ok: true; couple: CoupleRow } | { ok: false; conflict: Conflict };

export async function createCouple(
  db: D1Database,
  c: Shape & { source: CoupleRow["source"]; binding_id: string | null },
  actor: Actor,
  now: Date,
): Promise<SaveResult> {
  const pre = await findConflict(db, c, null);
  if (pre) return { ok: false, conflict: pre };
  const id = uuidv7(now.getTime());
  const ts = taipeiIso(now);
  const display = displayOf(c);
  try {
    await db.batch([
      db
        .prepare(`INSERT INTO couples (${COLS}, a_short, b_short) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(id, c.a_name, c.a_member_id, c.b_name, c.b_member_id, c.first, c.short_name, display, searchOf(c), c.source, c.binding_id, ts, ts, c.a_short ?? null, c.b_short ?? null),
      ...keyStatements(db, id, c, null),
      auditOf(db, actor, "couple.create", id, { source: c.source, members: String([c.a_member_id, c.b_member_id].filter(Boolean).length) }, now),
    ]);
  } catch (e) {
    if (!isConstraint(e)) throw e;
    const again = await findConflict(db, c, null);
    return { ok: false, conflict: again ?? { who: "a", couple_id: "" } };
  }
  return { ok: true, couple: (await getCouple(db, id))! };
}

export async function updateCouple(db: D1Database, row: CoupleRow, next: Shape, actor: Actor, now: Date): Promise<SaveResult> {
  const pre = await findConflict(db, next, row.id);
  if (pre) return { ok: false, conflict: pre };
  const display = displayOf(next);
  const changed = (["a_name", "a_member_id", "b_name", "b_member_id", "first", "short_name", "a_short", "b_short"] as const).filter((k) => (row[k] ?? null) !== (next[k] ?? null));
  try {
    await db.batch([
      db
        .prepare("UPDATE couples SET a_name = ?, a_member_id = ?, b_name = ?, b_member_id = ?, first = ?, short_name = ?, a_short = ?, b_short = ?, display = ?, search = ?, updated_at = ? WHERE id = ?")
        .bind(next.a_name, next.a_member_id, next.b_name, next.b_member_id, next.first, next.short_name, next.a_short ?? null, next.b_short ?? null, display, searchOf(next), taipeiIso(now), row.id),
      ...keyStatements(db, row.id, next, display !== row.display ? row.display : null),
      auditOf(db, actor, "couple.update", row.id, { fields: changed.join(",") }, now),
    ]);
  } catch (e) {
    if (!isConstraint(e)) throw e;
    const again = await findConflict(db, next, row.id);
    return { ok: false, conflict: again ?? { who: "a", couple_id: "" } };
  }
  return { ok: true, couple: (await getCouple(db, row.id))! };
}

export function deleteCoupleStatements(db: D1Database, id: string): D1PreparedStatement[] {
  return [db.prepare("DELETE FROM couple_keys WHERE couple_id = ?").bind(id), db.prepare("DELETE FROM couples WHERE id = ?").bind(id)];
}
export function deleteBindingCoupleStatements(db: D1Database, bindingId: string): D1PreparedStatement[] {
  return [
    db.prepare("DELETE FROM couple_keys WHERE couple_id IN (SELECT id FROM couples WHERE binding_id = ?)").bind(bindingId),
    db.prepare("DELETE FROM couples WHERE binding_id = ?").bind(bindingId),
  ];
}
/** A deleted account leaves a hand-made couple with only the name (the member link is dropped). */
export function forgetMemberStatements(db: D1Database, memberId: string): D1PreparedStatement[] {
  return [
    db.prepare("UPDATE couples SET a_member_id = NULL WHERE a_member_id = ?").bind(memberId),
    db.prepare("UPDATE couples SET b_member_id = NULL WHERE b_member_id = ?").bind(memberId),
    db.prepare("DELETE FROM couple_keys WHERE key = ?").bind("m:" + memberId),
  ];
}

/** All keys of a couple, by kind. */
async function keysOfCouple(db: D1Database, id: string): Promise<{ key: string; kind: string }[]> {
  return (await db.prepare("SELECT key, kind FROM couple_keys WHERE couple_id = ?").bind(id).all<{ key: string; kind: string }>()).results ?? [];
}

/**
 * Saved upline values that now mean this couple become its display: in the forced fields any of the two names or a
 * display (current or earlier); in 會後會小組 only a display (a single name stays single). Returns member → changed fields.
 */
export async function rewriteForCouple(db: D1Database, id: string, actor: Actor, now: Date, o: { names: boolean }): Promise<Map<string, string[]>> {
  const c = await getCouple(db, id);
  if (!c) return new Map();
  const keys = await keysOfCouple(db, id);
  const displays = new Set(keys.filter((k) => k.kind === "display" || k.kind === "old_display").map((k) => k.key.slice(2)));
  const names = new Set(o.names ? keys.filter((k) => k.kind === "name").map((k) => k.key.slice(2)) : []);
  const r = await db
    .prepare(`SELECT member_id, field_key, value FROM amway_field_values WHERE field_key IN (${COUPLE_FIELDS.map(() => "?").join(",")}) AND value IS NOT NULL`)
    .bind(...COUPLE_FIELDS)
    .all<{ member_id: string; field_key: string; value: string }>();
  const ts = taipeiIso(now);
  const changed = new Map<string, string[]>();
  const stmts: D1PreparedStatement[] = [];
  const upd = db.prepare("UPDATE amway_field_values SET value = ?, updated_at = ? WHERE member_id = ? AND field_key = ?");
  for (const row of r.results ?? []) {
    let v: unknown;
    try {
      v = JSON.parse(row.value);
    } catch {
      continue;
    }
    if (typeof v !== "string" || v === c.display) continue;
    const k = normTerm(v);
    const hit = displays.has(k) || (COUPLE_MODE[row.field_key] === "force" && names.has(k));
    if (!hit) continue;
    stmts.push(upd.bind(JSON.stringify(c.display), ts, row.member_id, row.field_key));
    changed.set(row.member_id, [...(changed.get(row.member_id) ?? []), row.field_key]);
  }
  // 非會員人名簿裡每個人的上手欄位也照同一個規則改（ADR 0058）。
  const p = await db.prepare("SELECT id, upline_platinum, upline_diamond, after_meeting_group FROM people WHERE merged_into IS NULL").all<Record<string, string | null> & { id: string }>();
  for (const row of p.results ?? []) {
    for (const f of COUPLE_FIELDS) {
      const v = row[f];
      if (typeof v !== "string" || v === c.display) continue;
      const k = normTerm(v);
      if (displays.has(k) || (COUPLE_MODE[f] === "force" && names.has(k))) stmts.push(db.prepare(`UPDATE people SET ${f} = ?, updated_at = ? WHERE id = ?`).bind(c.display, ts, row.id));
    }
  }
  if (!stmts.length) return changed;
  for (const part of chunks(stmts, 50)) await db.batch(part);
  await auditOf(db, actor, "couple.values_rewritten", id, { members: String(changed.size), values: String(stmts.length) }, now).run();
  return changed;
}

/** The couple a typed value means: by a person's name or by a display (current or earlier). */
async function coupleFor(db: D1Database, value: string): Promise<{ display: string; kind: string } | null> {
  const k = normTerm(value);
  if (!k) return null;
  const r = await db
    .prepare("SELECT c.display AS display, k.kind AS kind FROM couple_keys k JOIN couples c ON c.id = k.couple_id WHERE k.key IN (?, ?) ORDER BY k.kind = 'display' DESC LIMIT 1")
    .bind("n:" + k, "d:" + k)
    .first<{ display: string; kind: string }>();
  return r ?? null;
}

/** The value to store for an upline field: forced fields turn a spouse's name into the couple's display; every couple field turns an old display into the current one. */
export async function coupleValue<T>(db: D1Database, key: string, value: T): Promise<T | string> {
  const mode = COUPLE_MODE[key];
  if (!mode || typeof value !== "string") return value;
  // 非會員人名簿的「其他寫法」先換成那個人的正式名字（ADR 0058），再照夫妻名單轉換。
  const alias = await db
    .prepare("SELECT p.display_name AS name FROM people_keys k JOIN people p ON p.id = k.person_id WHERE k.key = ? AND k.kind = 'alias'")
    .bind(normTerm(value))
    .first<{ name: string }>();
  if (alias) value = alias.name as T & string;
  const hit = await coupleFor(db, value as string);
  if (!hit) return value;
  if (mode === "force" || hit.kind === "display" || hit.kind === "old_display") return hit.display;
  return value;
}

/** GET /v1/couples/resolve: the display for a name (or a display), or null. */
export async function resolveCouple(db: D1Database, name: string): Promise<string | null> {
  return (await coupleFor(db, name))?.display ?? null;
}

export async function listCouples(db: D1Database, q: string, limit: number, cursor: string | null): Promise<{ items: CoupleRow[]; next_cursor: string | null } | null> {
  const where: string[] = [];
  const binds: unknown[] = [];
  const needle = normTerm(q);
  if (needle) {
    where.push("search LIKE ? ESCAPE '\\'");
    binds.push(`%${likeEscape(needle)}%`);
  }
  if (cursor) {
    const [d, id] = unpackCursor(cursor) ?? [];
    if (typeof d !== "string" || typeof id !== "string") return null;
    where.push("(display > ? OR (display = ? AND id > ?))");
    binds.push(d, d, id);
  }
  const r = await db
    .prepare(`SELECT ${SEL} FROM couples ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY display, id LIMIT ?`)
    .bind(...binds, limit + 1)
    .all<CoupleRow>();
  const rows = r.results ?? [];
  const more = rows.length > limit;
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return { items, next_cursor: more && last ? packCursor([last.display, last.id]) : null };
}

/**
 * Suggestions with couples (GET /v1/vocab/suggestions, upline pools). force: a spouse's name becomes the couple's display
 * (only displays are offered for people in a couple); optional: both the single names and the displays are offered.
 */
export async function withCouples(db: D1Database, words: string[], q: string, mode: CoupleMode): Promise<string[]> {
  const rows = (await db.prepare("SELECT a_name, b_name, short_name, display FROM couples LIMIT 5000").all<{ a_name: string; b_name: string; short_name: string | null; display: string }>()).results ?? [];
  if (!rows.length) return words;
  const byName = new Map<string, string>();
  for (const r of rows) for (const n of [r.a_name, r.b_name, r.display]) byName.set(normTerm(n), r.display);
  const query = q.trim();
  const matching = query
    ? rows
        .map((r) => ({ d: r.display, s: Math.max(...[r.a_name, r.b_name, r.display].map((n) => matchScore(n, query))) }))
        .filter((x) => x.s > 0)
        .sort((x, y) => y.s - x.s || x.d.localeCompare(y.d, "zh-Hant"))
        .map((x) => x.d)
    : [];
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (w: string) => {
    const k = normTerm(w);
    if (k && !seen.has(k)) {
      seen.add(k);
      out.push(w);
    }
  };
  for (const w of words) {
    const d = byName.get(normTerm(w));
    if (mode === "force") add(d ?? w);
    else {
      add(w);
      if (d) add(d);
    }
  }
  for (const d of matching) add(d);
  return out;
}

/**
 * A spouse binding (same member number) puts the couple on the list (best effort; the binding never fails because of it):
 * both already in one couple → that couple is linked to the binding; either in another couple or a name taken → skipped.
 */
export async function coupleForBinding(db: D1Database, b: { id: string; initiator_id: string; partner_id: string; rank_mode?: RankMode }, requestId: string, now: Date): Promise<{ id: string; changed: Map<string, string[]> } | null> {
  const [ca, cb] = await Promise.all([coupleOfMember(db, b.initiator_id), coupleOfMember(db, b.partner_id)]);
  const actor: Actor = { actorType: "system", appId: null, requestId };
  if (ca || cb) {
    if (ca && cb && ca.id === cb.id) {
      // 會員綁定時選的獎銜方式也套到名單上這一筆（ADR 0057）。
      await db.prepare("UPDATE couples SET source = 'member_number', binding_id = ?, rank_mode = ?, updated_at = ? WHERE id = ?").bind(b.id, b.rank_mode ?? "shared", taipeiIso(now), ca.id).run();
      return { id: ca.id, changed: await rewriteForCouple(db, ca.id, actor, now, { names: true }) };
    }
    return null;
  }
  const [an, bn] = await Promise.all([memberName(db, b.initiator_id), memberName(db, b.partner_id)]);
  if (!an || !bn || normTerm(an) === normTerm(bn)) return null;
  const shape: Shape = { a_name: an.slice(0, NAME_MAX), a_member_id: b.initiator_id, b_name: bn.slice(0, NAME_MAX), b_member_id: b.partner_id, first: "a", short_name: null, a_short: null, b_short: null };
  if ([...displayOf(shape)].length > DISPLAY_MAX) return null;
  const r = await createCouple(db, { ...shape, source: "member_number", binding_id: b.id }, actor, now);
  if (!r.ok) return null;
  if ((b.rank_mode ?? "shared") === "separate") {
    // 各自維持獎銜（ADR 0057）：兩人都是會員，各用自己的獎銜，這一筆不記共同獎銜。
    await db.prepare("UPDATE couples SET rank_mode = 'separate' WHERE id = ?").bind(r.couple.id).run();
  } else {
    // The spouses already share one rank (shareRankOnBind); the couple keeps it too (ADR 0055).
    await db
      .prepare("UPDATE couples SET rank = (SELECT CASE WHEN json_valid(value) THEN json_extract(value, '$') END FROM amway_field_values WHERE member_id = ? AND field_key = 'rank') WHERE id = ?")
      .bind(b.initiator_id, r.couple.id)
      .run();
  }
  return { id: r.couple.id, changed: await rewriteForCouple(db, r.couple.id, actor, now, { names: true }) };
}

/** Puts spouses bound before the couple list existed on it (idempotent; run by the scheduled job and before listing). */
export async function backfillCouples(db: D1Database, now: Date, limit = 200): Promise<number> {
  const r = await db
    .prepare(
      `SELECT b.id, b.initiator_id, b.partner_id, b.rank_mode FROM spouse_bindings b
       WHERE b.ended_at IS NULL AND NOT EXISTS (SELECT 1 FROM couples c WHERE c.binding_id = b.id)
       ORDER BY b.created_at LIMIT ?`,
    )
    .bind(limit)
    .all<{ id: string; initiator_id: string; partner_id: string; rank_mode: RankMode }>();
  let made = 0;
  // A binding that cannot be listed (a name already used by another couple, names too long) is simply tried again next time:
  // there are only a few, and the 超級管理員 sees them missing from the list and can sort it out there.
  for (const b of r.results ?? []) if (await coupleForBinding(db, b, "backfill", now)) made++;
  return made;
}

/**
 * 夫妻名單上沒註冊、也還沒連到人名簿的那一位，名字（或其他寫法）剛好是人名簿上的某個人 → 自動連上（ADR 0058）。
 * ids 給了只看這幾對；不給＝全部（名單很小）。
 */
export async function linkCouplePeople(db: D1Database, ids?: string[]): Promise<number> {
  const rows = (
    await db
      .prepare(`SELECT id, a_name, a_member_id, a_person_id, b_name, b_member_id, b_person_id FROM couples WHERE ((a_member_id IS NULL AND a_person_id IS NULL) OR (b_member_id IS NULL AND b_person_id IS NULL))${ids ? ` AND id IN (${ids.map(() => "?").join(",")})` : ""} LIMIT 5000`)
      .bind(...(ids ?? []))
      .all<{ id: string; a_name: string; a_member_id: string | null; a_person_id: string | null; b_name: string; b_member_id: string | null; b_person_id: string | null }>()
  ).results ?? [];
  if (!rows.length) return 0;
  const want = new Set<string>();
  for (const r of rows) for (const n of [r.a_name, r.b_name]) want.add(normTerm(n));
  const keys = [...want].filter(Boolean);
  const owner = new Map<string, string>();
  for (const part of chunks(keys, 90)) {
    const r = await db.prepare(`SELECT key, person_id FROM people_keys WHERE key IN (${part.map(() => "?").join(",")})`).bind(...part).all<{ key: string; person_id: string }>();
    for (const x of r.results ?? []) owner.set(x.key, x.person_id);
  }
  const stmts: D1PreparedStatement[] = [];
  for (const r of rows) {
    const a = !r.a_member_id && !r.a_person_id ? owner.get(normTerm(r.a_name)) : undefined;
    const b = !r.b_member_id && !r.b_person_id ? owner.get(normTerm(r.b_name)) : undefined;
    if (a) stmts.push(db.prepare("UPDATE couples SET a_person_id = ? WHERE id = ?").bind(a, r.id));
    if (b && b !== a) stmts.push(db.prepare("UPDATE couples SET b_person_id = ? WHERE id = ?").bind(b, r.id));
  }
  for (const part of chunks(stmts, 50)) await db.batch(part);
  return stmts.length;
}

/** 連到這個人的夫妻（a 或 b）。 */
export async function couplesOfPerson(db: D1Database, personId: string): Promise<CoupleRow[]> {
  return (await db.prepare(`SELECT ${SEL} FROM couples WHERE a_person_id = ? OR b_person_id = ?`).bind(personId, personId).all<CoupleRow>()).results ?? [];
}

/**
 * 人名簿上的人改名後：連到他的夫妻跟著改名字（display 重算，已存的上手值照夫妻名單規則改寫）。回傳 會員 → 改到的欄位。
 */
export async function renamePersonInCouples(db: D1Database, personId: string, name: string, actor: Actor, now: Date): Promise<Map<string, string[]>> {
  const changed = new Map<string, string[]>();
  for (const row of await couplesOfPerson(db, personId)) {
    const side: Side = row.a_person_id === personId ? "a" : "b";
    const next: Shape = { a_name: row.a_name, a_member_id: row.a_member_id, b_name: row.b_name, b_member_id: row.b_member_id, first: row.first, short_name: row.short_name, a_short: row.a_short, b_short: row.b_short };
    if (side === "a") next.a_name = name.slice(0, NAME_MAX);
    else next.b_name = name.slice(0, NAME_MAX);
    if (next.a_name === row.a_name && next.b_name === row.b_name) continue;
    const r = await updateCouple(db, row, next, actor, now);
    if (!r.ok) continue; // 名字被另一對夫妻用掉：保留原名，超級管理員在夫妻名單處理
    for (const [m, f] of await rewriteForCouple(db, row.id, actor, now, { names: true })) changed.set(m, [...(changed.get(m) ?? []), ...f]);
  }
  return changed;
}

/** 人名簿上的人綁定成會員：連到他的夫妻改連會員帳號（名字不變，之後由會員資料為準）。 */
export async function mergePersonInCouples(db: D1Database, personId: string, memberId: string, actor: Actor, now: Date): Promise<void> {
  for (const row of await couplesOfPerson(db, personId)) {
    const side: Side = row.a_person_id === personId ? "a" : "b";
    const other = side === "a" ? row.b_member_id : row.a_member_id;
    if (other === memberId) continue; // 兩位不能是同一個人：留著讓超級管理員處理
    const next: Shape = { a_name: row.a_name, a_member_id: row.a_member_id, b_name: row.b_name, b_member_id: row.b_member_id, first: row.first, short_name: row.short_name, a_short: row.a_short, b_short: row.b_short };
    if (side === "a") next.a_member_id = memberId;
    else next.b_member_id = memberId;
    const r = await updateCouple(db, row, next, actor, now);
    if (r.ok) await db.prepare(`UPDATE couples SET ${side}_person_id = NULL, ${side}_rank = NULL WHERE id = ?`).bind(row.id).run();
  }
}

/** 人名簿上的人被刪除：夫妻名單只留名字。 */
export function forgetPersonStatements(db: D1Database, personId: string): D1PreparedStatement[] {
  return [db.prepare("UPDATE couples SET a_person_id = NULL WHERE a_person_id = ?").bind(personId), db.prepare("UPDATE couples SET b_person_id = NULL WHERE b_person_id = ?").bind(personId)];
}
