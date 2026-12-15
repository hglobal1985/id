// Data access for member numbers and duplicate (spouse) candidates.
import { hashSecret, randomToken } from "../lib/crypto";
import { epochSeconds, taipeiIso } from "../lib/time";
import { auditStatement } from "./audit";
import { approvedRankLabel } from "./amway";
import {
  MAX_ENTRIES_AMWAY,
  MAX_ENTRIES_DEFAULT,
  SELF_CHANGES_PER_DAY,
  entryKey,
  isSystemNumber,
  generateMemberNumber,
  numberState,
  PUBLIC_CODE_SQL,
  publicCode,
  type MemberNumberEntry,
  type NumberState,
} from "../profile/member-number";

const CANDIDATE_TTL = 3600;

export async function readNumbers(db: D1Database, memberId: string): Promise<MemberNumberEntry[]> {
  const r = await db
    .prepare("SELECT country, number FROM member_numbers WHERE member_id = ? ORDER BY position")
    .bind(memberId)
    .all<MemberNumberEntry>();
  return (r.results ?? []).map((x) => ({ country: x.country, number: x.number }));
}

export async function maxEntriesFor(db: D1Database, memberIds: string[]): Promise<number> {
  const placeholders = memberIds.map(() => "?").join(",");
  const r = await db
    .prepare(`SELECT MAX(amway_enabled) AS a FROM members WHERE id IN (${placeholders})`)
    .bind(...memberIds)
    .first<{ a: number | null }>();
  return r?.a ? MAX_ENTRIES_AMWAY : MAX_ENTRIES_DEFAULT;
}

async function isTaken(db: D1Database, number: string): Promise<boolean> {
  const r = await db.prepare("SELECT 1 AS x FROM member_numbers WHERE number = ? LIMIT 1").bind(number).first<{ x: number }>();
  return !!r;
}

export function replaceNumbersStatements(db: D1Database, memberId: string, list: MemberNumberEntry[], now: Date): D1PreparedStatement[] {
  const ts = taipeiIso(now);
  // 舊的公開網址代碼要永久找得到同一位會員（杜杜龍 2026-12-07）：所有改編號的路都經過這裡，
  // 所以在同一批指令裡、刪掉舊編號之前，把「改之前的代碼」記進 public_code_history（代碼沒變就不記，已經有就略過）。
  // 會員改回以前用過的代碼時，那個代碼又是「目前代碼」了，從歷史拿掉。不寫日誌、不寫稽核內容。
  const next = list[0] ? publicCode(list[0]) : "";
  // 本人輸入的編號另外記一份（ADR 0067）：換成系統編號時不動它，切回時才能還原。
  const own = list[0] && !isSystemNumber(list[0]) ? [db.prepare("UPDATE members SET own_numbers = ? WHERE id = ?").bind(JSON.stringify(list.map((e) => ({ country: e.country, number: e.number }))), memberId)] : [];
  return [
    ...own,
    db
      .prepare(
        `INSERT OR IGNORE INTO public_code_history (code, member_id, created_at)
         SELECT ${PUBLIC_CODE_SQL}, n.member_id, ? FROM member_numbers n WHERE n.member_id = ? AND n.position = 0 AND ${PUBLIC_CODE_SQL} <> ?`,
      )
      .bind(ts, memberId, next),
    db.prepare("DELETE FROM public_code_history WHERE member_id = ? AND code = ?").bind(memberId, next),
    db.prepare("DELETE FROM member_numbers WHERE member_id = ?").bind(memberId),
    ...list.map((e, i) =>
      db.prepare("INSERT INTO member_numbers (member_id, position, country, number, updated_at) VALUES (?, ?, ?, ?, ?)").bind(memberId, i, e.country, e.number, ts),
    ),
    db.prepare("UPDATE members SET updated_at = ? WHERE id = ?").bind(ts, memberId),
  ];
}

/** A fresh random number that no member uses yet. */
export async function newRandomNumber(db: D1Database, country: string): Promise<MemberNumberEntry> {
  return generateMemberNumber(country, (n) => isTaken(db, n));
}

/** Gives the member a random number if they have none (new sign-ups, or members created before this rule). */
export async function ensureMemberNumber(db: D1Database, memberId: string, country: string, now: Date, requestId: string): Promise<MemberNumberEntry[]> {
  const current = await readNumbers(db, memberId);
  if (current.length) return current;
  const entry = await newRandomNumber(db, country);
  await db.batch([
    ...replaceNumbersStatements(db, memberId, [entry], now),
    auditStatement(db, { actorType: "system", action: "member_number.assign", targetType: "member", targetId: memberId, result: "success", requestId }, now),
  ]);
  return [entry];
}

/**
 * Remembers the member's current system-generated number as their fixed one (once). Called when 「我是Amway會員」 is
 * turned on, while the number is still the random one the member never changed.
 */
export async function rememberRandomNumber(db: D1Database, memberId: string): Promise<void> {
  await db
    .prepare(
      `UPDATE members SET
         reserved_number_country = (SELECT n.country FROM member_numbers n WHERE n.member_id = members.id ORDER BY n.position LIMIT 1),
         reserved_number         = (SELECT n.number  FROM member_numbers n WHERE n.member_id = members.id ORDER BY n.position LIMIT 1)
       WHERE id = ? AND reserved_number IS NULL AND number_customized = 0`,
    )
    .bind(memberId)
    .run();
}

/**
 * The member's number after 「我是Amway會員」 is turned off: always the same fixed random number (杜杜龍 2026-12-03).
 * The first time (nothing remembered, e.g. a member who changed the number before this rule) a fresh random one is
 * generated (country code + 0 + digits, longer when the space is crowded) and remembered for every later time.
 */
export async function resetRandomNumber(db: D1Database, memberId: string, now: Date, requestId: string): Promise<MemberNumberEntry[]> {
  const current = await readNumbers(db, memberId);
  const member = await db
    .prepare("SELECT registration_country, reserved_number_country, reserved_number FROM members WHERE id = ?")
    .bind(memberId)
    .first<{ registration_country: string; reserved_number_country: string | null; reserved_number: string | null }>();
  const remembered = member?.reserved_number && member.reserved_number_country ? { country: member.reserved_number_country, number: member.reserved_number } : null;
  const entry = remembered ?? (await newRandomNumber(db, current[0]?.country ?? member?.registration_country ?? "TW"));
  await db.batch([
    ...replaceNumbersStatements(db, memberId, [entry], now),
    // The number is remembered (the "recommended to change" reminder stays gone for good once the member changed it).
    db.prepare("UPDATE members SET reserved_number_country = ?, reserved_number = ? WHERE id = ?").bind(entry.country, entry.number, memberId),
    auditStatement(db, { actorType: "member", actorId: memberId, action: "member_number.reset", targetType: "member", targetId: memberId, result: "success", requestId, detail: { restored: false, to_system: true, reserved: !!remembered } }, now),
  ]);
  return [entry];
}

/**
 * 切回需要本人編號的身分時（非安麗會員 → 安麗會員、取消「不知道編號」、不再是安麗新朋友），把最近一次本人輸入的編號還原（杜杜龍 2026-12-16，ADR 0067）。
 * 目前第一組已經是本人編號就不動；從來沒輸入過就維持「沒有可用編號」。第一組已經被別的會員使用就不還原（稽核記原因），
 * 其他幾組被別人用了就略過那幾組。還原成功稽核 member_number.reset {restored: true}。
 */
export async function restoreOwnNumbers(db: D1Database, memberId: string, now: Date, requestId: string, appId?: string): Promise<{ restored: boolean; numbers: MemberNumberEntry[] | null; reason?: string }> {
  const [current, m] = await Promise.all([readNumbers(db, memberId), db.prepare("SELECT own_numbers FROM members WHERE id = ?").bind(memberId).first<{ own_numbers: string | null }>()]);
  if (current[0] && !isSystemNumber(current[0])) return { restored: false, numbers: null, reason: "already_own" };
  let saved: MemberNumberEntry[] = [];
  try {
    const v = JSON.parse(m?.own_numbers ?? "[]") as unknown;
    if (Array.isArray(v)) saved = v.filter((e): e is MemberNumberEntry => !!e && typeof e.country === "string" && typeof e.number === "string" && !isSystemNumber(e));
  } catch {
    saved = [];
  }
  if (!saved.length) return { restored: false, numbers: null, reason: "none" };
  const takenByOther = async (e: MemberNumberEntry) =>
    !!(await db.prepare(`SELECT 1 AS x FROM member_numbers n WHERE n.member_id <> ? AND ${PUBLIC_CODE_SQL} = ? LIMIT 1`).bind(memberId, publicCode(e)).first<{ x: number }>());
  const audit = (detail: Record<string, string | number | boolean>) =>
    auditStatement(db, { actorType: "member", actorId: memberId, action: "member_number.reset", targetType: "member", targetId: memberId, result: "success", appId, requestId, detail }, now);
  if (await takenByOther(saved[0] as MemberNumberEntry)) {
    await audit({ restored: false, reason: "taken_by_other" }).run();
    return { restored: false, numbers: null, reason: "taken_by_other" };
  }
  const list: MemberNumberEntry[] = [saved[0] as MemberNumberEntry];
  for (const e of saved.slice(1)) if (!(await takenByOther(e))) list.push(e);
  await db.batch([
    ...replaceNumbersStatements(db, memberId, list, now),
    db.prepare("UPDATE members SET number_customized = 1, number_unknown = 0 WHERE id = ?").bind(memberId),
    audit({ restored: true, entries: list.length }),
  ]);
  return { restored: true, numbers: list };
}

/** Number of self-service member number changes in the last 24 hours. */
export async function selfChangesLastDay(db: D1Database, memberId: string, now: Date): Promise<{ count: number; oldest: string | null }> {
  const since = taipeiIso(new Date(now.getTime() - 24 * 3600 * 1000));
  const r = await db
    .prepare(
      `SELECT COUNT(*) AS n, MIN(occurred_at) AS oldest FROM audit_log
       WHERE actor_type = 'member' AND actor_id = ? AND action = 'member_number.update' AND result = 'success' AND occurred_at > ?`,
    )
    .bind(memberId, since)
    .first<{ n: number; oldest: string | null }>();
  return { count: r?.n ?? 0, oldest: r?.oldest ?? null };
}

export function retryAfterSeconds(oldest: string | null, now: Date): number {
  if (!oldest) return 3600;
  const t = Date.parse(oldest) + 24 * 3600 * 1000 - now.getTime();
  return Math.max(60, Math.ceil(t / 1000));
}

export { SELF_CHANGES_PER_DAY };

export interface DuplicateCandidate {
  candidate_id: string;
  display_name: string | null;
  avatar_url: string | null;
  rank: string | null;
  matched: MemberNumberEntry;
}

/**
 * Finds other active members who share any of these numbers (excluding the member's own spouse) and
 * hands out short-lived opaque candidate ids for POST /v1/me/spouse.
 */
export async function findDuplicateCandidates(db: D1Database, memberId: string, list: MemberNumberEntry[], now: Date): Promise<DuplicateCandidate[]> {
  if (!list.length) return [];
  const conds = list.map(() => "(n.country = ? AND n.number = ?)").join(" OR ");
  const rows = await db
    .prepare(
      `SELECT n.member_id, n.country, n.number, m.display_name AS signup_name, m.avatar_url,
              (SELECT value FROM profile_field_values v WHERE v.member_id = n.member_id AND v.field_key = 'display_name') AS dn
       FROM member_numbers n JOIN members m ON m.id = n.member_id
       WHERE (${conds}) AND n.member_id != ? AND m.status = 'active'
         AND n.member_id NOT IN (
           SELECT s2.member_id FROM spouse_members s1 JOIN spouse_members s2 ON s1.binding_id = s2.binding_id WHERE s1.member_id = ?
         )
       ORDER BY n.position
       LIMIT 50`,
    )
    .bind(...list.flatMap((e) => [e.country, e.number]), memberId, memberId)
    .all<{ member_id: string; country: string; number: string; signup_name: string | null; avatar_url: string | null; dn: string | null }>();

  const byMember = new Map<string, (typeof rows.results)[number]>();
  for (const r of rows.results ?? []) if (!byMember.has(r.member_id)) byMember.set(r.member_id, r);
  const out: DuplicateCandidate[] = [];
  const stmts: D1PreparedStatement[] = [db.prepare("DELETE FROM spouse_candidates WHERE member_id = ? OR expires_epoch <= ?").bind(memberId, epochSeconds(now))];
  for (const r of [...byMember.values()].slice(0, 10)) {
    const token = randomToken(24);
    stmts.push(
      db
        .prepare("INSERT INTO spouse_candidates (token_hash, member_id, candidate_member_id, expires_epoch) VALUES (?, ?, ?, ?)")
        .bind(await hashSecret(token), memberId, r.member_id, epochSeconds(now) + CANDIDATE_TTL),
    );
    let name = r.signup_name;
    if (r.dn) {
      try {
        name = JSON.parse(r.dn) as string;
      } catch {
        /* keep sign-up name */
      }
    }
    out.push({ candidate_id: token, display_name: name, avatar_url: r.avatar_url, rank: await approvedRankLabel(db, r.member_id), matched: { country: r.country, number: r.number } });
  }
  await db.batch(stmts);
  return out;
}

/** Resolves a candidate id issued to this member. Returns the other member's id, or null. */
export async function resolveCandidate(db: D1Database, memberId: string, candidateId: string, now: Date): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(candidateId)) return null;
  const r = await db
    .prepare("SELECT candidate_member_id FROM spouse_candidates WHERE token_hash = ? AND member_id = ? AND expires_epoch > ?")
    .bind(await hashSecret(candidateId), memberId, epochSeconds(now))
    .first<{ candidate_member_id: string }>();
  return r?.candidate_member_id ?? null;
}

/** The first number two members share, in the first member's order. */
export function firstShared(a: MemberNumberEntry[], b: MemberNumberEntry[]): MemberNumberEntry | null {
  const keys = new Set(b.map(entryKey));
  return a.find((e) => keys.has(entryKey(e))) ?? null;
}

// ---------- 會員編號新規則（杜杜龍 2026-12-15，ADR 0063） ----------
/** 這位會員是不是安麗會員消費者（勾了安麗新朋友）。 */
export async function isNewcomer(db: D1Database, memberId: string): Promise<boolean> {
  const r = await db.prepare("SELECT value FROM amway_field_values WHERE member_id = ? AND field_key = 'amway_newcomer'").bind(memberId).first<{ value: string | null }>();
  return r?.value === "true";
}

/** 會員編號目前的狀態（身分、有沒有本人輸入的編號、是不是系統自動編號、能不能用）。 */
export async function numberStateOf(db: D1Database, m: { id: string; amway_enabled: number; number_unknown: number }, numbers?: MemberNumberEntry[]): Promise<NumberState> {
  const [list, newcomer] = await Promise.all([numbers ? Promise.resolve(numbers) : readNumbers(db, m.id), m.amway_enabled === 1 ? isNewcomer(db, m.id) : Promise.resolve(false)]);
  return numberState({ amwayEnabled: m.amway_enabled === 1, newcomer, numberUnknown: m.number_unknown === 1 }, list[0]);
}

/** 本人輸入的編號不可以和任何會員的系統自動編號相同（目前在用的，或替他保留的）。回傳撞到的那一組，沒有就是 null。 */
export async function systemNumberClash(db: D1Database, list: MemberNumberEntry[]): Promise<MemberNumberEntry | null> {
  for (const e of list) {
    const code = publicCode(e);
    const r = await db
      .prepare("SELECT 1 AS x FROM member_numbers WHERE UPPER(number) = ?1 UNION ALL SELECT 1 FROM members WHERE UPPER(reserved_number) = ?1 LIMIT 1")
      .bind(code)
      .first<{ x: number }>();
    if (r) return e;
  }
  return null;
}
