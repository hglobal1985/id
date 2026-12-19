// Amway area data access: options, consent, enable switch, field values with review, reviewer actions.
import { uuidv7 } from "../lib/crypto";
import { taipeiIso } from "../lib/time";
import { auditStatement } from "./audit";
import { getActiveBinding, otherSide } from "./spouse";
import { notifyReviewersStatements } from "./staff";
import { enqueueStatements } from "./webhooks";
import { hglobalNorms } from "./vocab";
import {
  AMWAY_FIELDS,
  HGLOBAL,
  getAmwayField,
  isPlaceholder,
  isUnknown,
  needsReview,
  sameValue,
  systemKey,
  type AmwayValue,
  type Option,
  type ReviewContext,
  type ReviewStatus,
} from "../amway/fields";
import { normTerm } from "../vocab/terms";
import { coupleValue } from "./couples";

export interface Ctx {
  appId: string | null;
  requestId: string;
  now: Date;
}

export async function listOptions(db: D1Database): Promise<Map<string, Option[]>> {
  const r = await db
    .prepare("SELECT field_key, value, label FROM amway_options WHERE active = 1 ORDER BY field_key, sort_order, value")
    .all<{ field_key: string; value: string; label: string }>();
  const out = new Map<string, Option[]>();
  for (const f of AMWAY_FIELDS) out.set(f.key, []);
  for (const row of r.results ?? []) out.get(row.field_key)?.push({ value: row.value, label: row.label });
  return out;
}

export async function rankOrder(db: D1Database): Promise<Map<string, number>> {
  const r = await db.prepare("SELECT value, sort_order FROM amway_options WHERE field_key = 'rank'").all<{ value: string; sort_order: number }>();
  return new Map((r.results ?? []).map((x) => [x.value, x.sort_order]));
}

// ---------- switch ----------

/** Turns 「我是Amway會員」 on or off at once (no confirmation step; off keeps the data and pauses eligibility). */
export async function setAmwayEnabled(db: D1Database, memberId: string, enabled: boolean, ctx: Ctx): Promise<void> {
  const ts = taipeiIso(ctx.now);
  await db.batch([
    db.prepare("UPDATE members SET amway_enabled = ?, updated_at = ? WHERE id = ?").bind(enabled ? 1 : 0, ts, memberId),
    auditStatement(
      db,
      { actorType: "member", actorId: memberId, action: enabled ? "amway.enable" : "amway.disable", targetType: "member", targetId: memberId, result: "success", appId: ctx.appId, requestId: ctx.requestId },
      ctx.now,
    ),
  ]);
}

// ---------- field values ----------

export interface FieldRow {
  value: AmwayValue;
  pending_value: AmwayValue;
  status: ReviewStatus;
  /** The effective value was approved by review or set by a reviewer. */
  value_approved: boolean;
  updated_at: string;
}

/** For writes: true/false sets the flag; "keep" leaves the stored flag (new rows get false). */
type Approved = boolean | "keep";
type RowWrite = Omit<FieldRow, "updated_at" | "value_approved"> & { value_approved: Approved };

const parse = (s: string | null): AmwayValue => (s === null ? null : (JSON.parse(s) as AmwayValue));
const enc = (v: AmwayValue): string | null => (v === null ? null : JSON.stringify(v));

export interface FieldRowRaw {
  field_key: string;
  value: string | null;
  pending_value: string | null;
  status: ReviewStatus;
  value_approved: number;
  updated_at: string;
}
export const AMWAY_ROW_COLUMNS = "field_key, value, pending_value, status, value_approved, updated_at";

export function toFieldRow(x: FieldRowRaw): FieldRow {
  return { value: parse(x.value), pending_value: parse(x.pending_value), status: x.status, value_approved: x.value_approved === 1, updated_at: x.updated_at };
}

export async function readAmwayFields(db: D1Database, memberId: string): Promise<Map<string, FieldRow>> {
  const r = await db.prepare(`SELECT ${AMWAY_ROW_COLUMNS} FROM amway_field_values WHERE member_id = ?`).bind(memberId).all<FieldRowRaw>();
  const out = new Map<string, FieldRow>();
  for (const x of r.results ?? []) out.set(x.field_key, toFieldRow(x));
  return out;
}

function upsertRow(db: D1Database, memberId: string, key: string, row: RowWrite, ts: string, reviewer: string | null = null): D1PreparedStatement {
  const keep = row.value_approved === "keep" ? 1 : 0;
  const flag = row.value_approved === true ? 1 : 0;
  return db
    .prepare(
      `INSERT INTO amway_field_values (member_id, field_key, value, pending_value, status, value_approved, updated_at, reviewed_at, reviewed_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (member_id, field_key) DO UPDATE SET value = excluded.value, pending_value = excluded.pending_value,
         status = excluded.status, updated_at = excluded.updated_at,
         value_approved = CASE WHEN ${keep} = 1 THEN amway_field_values.value_approved ELSE excluded.value_approved END,
         reviewed_at = COALESCE(excluded.reviewed_at, amway_field_values.reviewed_at),
         reviewed_by = COALESCE(excluded.reviewed_by, amway_field_values.reviewed_by)`,
    )
    .bind(memberId, key, enc(row.value), enc(row.pending_value), row.status, flag, ts, reviewer ? ts : null, reviewer);
}

function supersedePending(db: D1Database, memberId: string, key: string, ts: string): D1PreparedStatement {
  return db
    .prepare("UPDATE amway_review_requests SET status = 'superseded', decided_at = ? WHERE member_id = ? AND field_key = ? AND status = 'pending'")
    .bind(ts, memberId, key);
}

/**
 * 申請不再等待審核（被重送的新申請取代、夫妻同步、後台直接調整）時，收到「等待審核」通知的每一位都標成已完成
 * （杜杜龍 2026-12-19：處理過的申請不可以留在審核人員的待辦裡）。放在同一批寫入的最後面。
 */
export function closeStaleReviewNotices(db: D1Database, ts: string): D1PreparedStatement {
  return db
    .prepare(
      "UPDATE notifications SET read_at = ? WHERE kind = 'staff.review.requested' AND read_at IS NULL AND NOT EXISTS (SELECT 1 FROM amway_review_requests r WHERE r.id = json_extract(notifications.payload, '$.request_id') AND r.status = 'pending')",
    )
    .bind(ts);
}

/** The member's training system (effective or pending) is a term marked as H-Global1985. */
export async function isHglobalMember(db: D1Database, memberId: string): Promise<boolean> {
  const [rows, hg] = await Promise.all([readAmwayFields(db, memberId), hglobalNorms(db)]);
  return isHglobalRows(rows, hg);
}

/** The same rule for a caller that already read the member's rows and the H-Global1985 spellings. */
export function isHglobalRows(rows: Map<string, FieldRow>, hglobal: Set<string>): boolean {
  const sys = rows.get("education_system");
  return systemKey(sys?.value ?? null, hglobal) === HGLOBAL || systemKey(sys?.pending_value ?? null, hglobal) === HGLOBAL;
}

export function notificationStatement(db: D1Database, memberId: string, kind: string, payload: Record<string, string>, now: Date): D1PreparedStatement {
  return db
    .prepare("INSERT INTO notifications (id, member_id, kind, payload, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(uuidv7(now.getTime()), memberId, kind, JSON.stringify(payload), taipeiIso(now));
}

/**
 * Who shares this member's rank: the member, a spouse bound by member number, and the registered partner on the couple list
 * (杜杜龍 2026-12-11, ADR 0055: a couple's rank is always the same; every rank write goes to all of them in one batch).
 * A couple that keeps separate ranks (rank_mode separate, ADR 0057) shares nothing: only the member.
 */
export async function rankHolders(db: D1Database, memberId: string): Promise<string[]> {
  const [b, c] = await Promise.all([
    getActiveBinding(db, memberId),
    db.prepare("SELECT c.a_member_id AS a, c.b_member_id AS b FROM couple_keys k JOIN couples c ON c.id = k.couple_id WHERE k.key = ? AND c.rank_mode = 'shared'").bind("m:" + memberId).first<{ a: string | null; b: string | null }>(),
  ]);
  const out = new Set([memberId]);
  if (b && (b.rank_mode ?? "shared") === "shared") out.add(otherSide(b, memberId));
  for (const x of [c?.a, c?.b]) if (x) out.add(x);
  return [...out];
}

/**
 * After a rank became effective for every holder: the couple list keeps the couple's rank (for a partner not registered yet),
 * and each partner changed along is told 「您的獎銜已與配偶同步為○○」 and audited as a couple sync.
 */
export async function rankSyncStatements(db: D1Database, holders: string[], memberId: string, value: AmwayValue, ctx: Ctx): Promise<D1PreparedStatement[]> {
  const v = typeof value === "string" ? value : null;
  const out = [db.prepare("UPDATE couples SET rank = ? WHERE (a_member_id = ? OR b_member_id = ?) AND rank_mode = 'shared'").bind(v, memberId, memberId)];
  for (const h of holders) {
    if (h === memberId) continue;
    out.push(notificationStatement(db, h, "amway.rank.synced", { rank: v ?? "" }, ctx.now));
    out.push(auditStatement(db, { actorType: "system", action: "amway.rank.couple_sync", targetType: "member", targetId: h, result: "success", appId: ctx.appId, requestId: ctx.requestId, detail: { field_key: "rank", reason: "couple_sync", from_member: memberId } }, ctx.now));
    // 被連帶改的配偶：他用過的 App 收到 member.profile_changed（fields rank）與 member.rank_synced（ADR 0056），和這次寫入同一筆。
    out.push(...(await enqueueStatements(db, h, "member.profile_changed", ["rank"], ctx.now)), ...(await enqueueStatements(db, h, "member.rank_synced", ["rank"], ctx.now)));
  }
  return out;
}

/**
 * 邀請人同中心免審核的三個條件（全部成立才是 true）：
 * ① 這位會員的中心從來沒有被核准過，也從來沒送審過（第一次填；一個會員只能用一次）；
 * ② 邀請人是啟用中的會員，而且他目前「已核准」的中心就是這次送的值；③ 邀請人不是自己。
 */
async function referrerSameCenter(db: D1Database, memberId: string, value: AmwayValue, referrerId: string | null | undefined, current: FieldRow | undefined): Promise<boolean> {
  if (!referrerId || referrerId === memberId || typeof value !== "string" || isPlaceholder(value)) return false;
  if (current && (current.value_approved || current.status === "approved" || current.pending_value !== null)) return false;
  const [mine, ref] = await Promise.all([
    db.prepare("SELECT 1 AS x FROM amway_review_requests WHERE member_id = ? AND field_key = 'education_center' LIMIT 1").bind(memberId).first<{ x: number }>(),
    db
      .prepare(
        `SELECT v.value AS value FROM amway_field_values v JOIN members m ON m.id = v.member_id
         WHERE v.member_id = ? AND v.field_key = 'education_center' AND v.value_approved = 1 AND v.status = 'approved' AND m.status = 'active' AND m.amway_enabled = 1`,
      )
      .bind(referrerId)
      .first<{ value: string | null }>(),
  ]);
  if (mine || !ref?.value) return false;
  const theirs = parse(ref.value);
  return typeof theirs === "string" && !isPlaceholder(theirs) && normTerm(theirs) === normTerm(value);
}

export type WriteResult = { ok: true; row: FieldRow; updated_members: string[] } | { ok: false; reason: string; message: string };

/**
 * Member writes one Amway field. Fields that need review keep the effective value and store the new
 * value as pending (the effective value does not change until approved). Others apply at once.
 */
export async function writeAmwayField(db: D1Database, memberId: string, key: string, value: AmwayValue, ctx: Ctx, opts: { referrerMemberId?: string | null } = {}): Promise<WriteResult> {
  value = (await coupleValue(db, key, value)) as AmwayValue; // 上手欄位跟著夫妻名單（ADR 0054）
  const def = getAmwayField(key);
  if (!def) throw new Error(`unknown field ${key}`);
  const ts = taipeiIso(ctx.now);
  const rows = await readAmwayFields(db, memberId);
  const sys = rows.get("education_system");
  const hg = await hglobalNorms(db);
  // The member as it will be after this write: the review rule looks at the training system and at whether a center is filled in.
  const systemAfter = key === "education_system" ? { effective: systemKey(value, hg), pending: null } : { effective: systemKey(sys?.value ?? null, hg), pending: systemKey(sys?.pending_value ?? null, hg) };
  const centerRow = rows.get("education_center");
  // A change waiting for review is the member's current intent: with an effective 「無」 (or an approved center) and a new center
  // pending, the member has a center, so the rank is reviewed together with it (it used to look at the old value and skipped review).
  const centerAfter = key === "education_center" ? value : (centerRow?.pending_value ?? centerRow?.value ?? null);
  const centerText = typeof centerAfter === "string" ? centerAfter.trim() : "";
  const realCenter = centerText !== "" && !isPlaceholder(centerText);
  const reviewCtx: ReviewContext = { system: systemAfter, hasCenter: realCenter };
  // Only a real center of a 寰宇 member is routed to that center's reviewers; every other request goes to head office (secretary, super admin).
  const centerNorm = realCenter && (systemAfter.effective === HGLOBAL || systemAfter.pending === HGLOBAL) ? normTerm(centerText) : null;
  // The rank is free: it can be saved at any time, whatever the training system and center are (杜杜龍 2026-11-23, order 獎銜 > 系統 > 中心).
  // The regional center can only be chosen while the training system is 寰宇; any other system (or none) means the center is 無.
  // 系統是「不知道」（杜杜龍 2026-12-14）：中心可以選中央的中心或「不知道」；中心的「不知道」任何系統都可以存。
  const systemUnknown = isUnknown(sys?.pending_value ?? sys?.value ?? null);
  if (key === "education_center" && value !== null && !isPlaceholder(value) && systemAfter.effective !== HGLOBAL && !systemUnknown) {
    return { ok: false, reason: "center_requires_hglobal", message: "地區教育中心只有在直銷商培訓系統為寰宇時才能選擇，其他情況請填「無」" };
  }

  const current = rows.get(key);
  const holders = key === "rank" ? await rankHolders(db, memberId) : [memberId];
  const stmts: D1PreparedStatement[] = [];
  let row: RowWrite;
  let review = false;
  // A value that should have been reviewed but never was (entered before the rule covered it): sending it again starts the
  // standard review, and it does not count as effective until approved — nobody, staff included, skips the review.
  const unreviewed = !!current && current.value !== null && !current.value_approved && current.status === "not_required" && needsReview(def, current.value, reviewCtx);

  /** A review request for one field, with the notices to the reviewers of the same center. */
  const requestReview = async (k: string, requested: AmwayValue): Promise<D1PreparedStatement[]> => {
    const reviewId = uuidv7(ctx.now.getTime() + stmts.length);
    return [
      db
        .prepare("INSERT INTO amway_review_requests (id, member_id, field_key, requested_value, status, created_at, app_id, center_norm) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)")
        .bind(reviewId, memberId, k, JSON.stringify(requested), ts, ctx.appId, centerNorm),
      ...(await notifyReviewersStatements(db, reviewId, k, centerNorm, ctx.now)),
    ];
  };

  if (current && current.status !== "rejected" && sameValue(current.value, value) && current.pending_value !== null) {
    // Back to the effective value: cancel the pending change.
    row = { value: current.value, pending_value: null, status: current.value_approved ? "approved" : "not_required", value_approved: "keep" };
  } else if (current && sameValue(current.value, value) && current.pending_value === null && current.status !== "rejected" && !unreviewed) {
    return { ok: true, row: current, updated_members: [] }; // idempotent
  } else if (current && current.pending_value !== null && sameValue(current.pending_value, value)) {
    return { ok: true, row: current, updated_members: [] }; // same pending value re-sent
  } else if (key === "education_center" && needsReview(def, value, reviewCtx) && (await referrerSameCenter(db, memberId, value, opts.referrerMemberId, current))) {
    // 邀請註冊（杜杜龍 2026-12-15，ADR 0064）：第一次填中心、而且和邀請人已核准的中心相同，直接通過、不進審核。
    // 審核紀錄留一筆「邀請人同中心自動通過」（close_reason referrer_same_center）與邀請人編號（稽核）。
    row = { value, pending_value: null, status: "approved", value_approved: true };
    stmts.push(
      db
        .prepare("INSERT INTO amway_review_requests (id, member_id, field_key, requested_value, status, created_at, decided_at, app_id, center_norm, close_reason) VALUES (?, ?, ?, ?, 'approved', ?, ?, ?, ?, 'referrer_same_center')")
        .bind(uuidv7(ctx.now.getTime()), memberId, key, JSON.stringify(value), ts, ts, ctx.appId, centerNorm),
      auditStatement(db, { actorType: "system", action: "amway.review.auto_approve", targetType: "member", targetId: memberId, result: "success", appId: ctx.appId, requestId: ctx.requestId, detail: { field_key: key, reason: "referrer_same_center", referrer_member_id: opts.referrerMemberId ?? "" } }, ctx.now),
    );
  } else if (needsReview(def, value, reviewCtx)) {
    review = true;
    row = { value: unreviewed ? null : (current?.value ?? null), pending_value: value, status: "pending", value_approved: "keep" };
    stmts.push(...(await requestReview(key, value)));
  } else {
    row = { value, pending_value: null, status: "not_required", value_approved: false };
  }

  for (const h of holders) {
    stmts.unshift(supersedePending(db, h, key, ts));
    stmts.push(upsertRow(db, h, key, row, ts));
  }
  // The rank took effect now (no review): the spouse follows in the same batch (ADR 0055).
  if (key === "rank" && !review && row.status !== "pending") stmts.push(...(await rankSyncStatements(db, holders, memberId, row.value, ctx)));

  // Values saved earlier that only now need review (the member became 寰宇, or named a center): they wait for review too.
  if (key === "education_system" || key === "education_center") {
    for (const k of key === "education_system" ? ["education_center", "rank"] : ["rank"]) {
      const r = rows.get(k);
      const d = getAmwayField(k);
      if (!r || !d || r.value === null || r.value_approved || r.status !== "not_required" || r.pending_value !== null || !needsReview(d, r.value, reviewCtx)) continue;
      stmts.push(...(await requestReview(k, r.value)));
      for (const h of k === "rank" ? await rankHolders(db, memberId) : [memberId]) {
        stmts.unshift(supersedePending(db, h, k, ts));
        stmts.push(upsertRow(db, h, k, { value: null, pending_value: r.value, status: "pending", value_approved: "keep" }, ts));
      }
    }
  }

  // A rank waiting for review follows the member's center: when the member's routing changes (a real center of a 寰宇 member,
  // or none), the waiting request moves to the right reviewers (a fresh request replaces the old one).
  if ((key === "education_center" || key === "education_system") && !(key === "education_system" && systemKey(value, hg) !== HGLOBAL)) {
    const rr = rows.get("rank");
    if (rr?.pending_value != null) {
      const open = await db.prepare("SELECT center_norm FROM amway_review_requests WHERE member_id = ? AND field_key = 'rank' AND status = 'pending'").bind(memberId).first<{ center_norm: string | null }>();
      if (open && open.center_norm !== centerNorm) {
        for (const h of await rankHolders(db, memberId)) stmts.push(supersedePending(db, h, "rank", ts));
        stmts.push(...(await requestReview("rank", rr.pending_value)));
      }
    }
  }

  // Leaving 寰宇 (applied at once) releases the center and the rank that were only pending because of it.
  if (key === "education_system" && systemKey(value, hg) !== HGLOBAL) {
    for (const k of ["education_center", "rank"]) {
      const r = rows.get(k);
      if (r?.pending_value == null) continue;
      if (k === "rank") {
        // The rank is still reviewed, now by head office only: a fresh request replaces the one waiting at the center.
        for (const h of await rankHolders(db, memberId)) stmts.push(supersedePending(db, h, k, ts));
        stmts.push(...(await requestReview(k, r.pending_value)));
        continue;
      }
      for (const h of [memberId]) {
        stmts.push(supersedePending(db, h, k, ts));
        stmts.push(upsertRow(db, h, k, { value: r.pending_value, pending_value: null, status: "not_required", value_approved: false }, ts));
      }
    }
  }

  stmts.push(
    auditStatement(
      db,
      { actorType: "member", actorId: memberId, action: "amway.field.update", targetType: "member", targetId: memberId, result: "success", appId: ctx.appId, requestId: ctx.requestId, detail: { field_key: key, review } },
      ctx.now,
    ),
  );
  stmts.push(closeStaleReviewNotices(db, ts));
  await db.batch(stmts);
  const approvedNow = row.value_approved === "keep" ? (current?.value_approved ?? false) : row.value_approved;
  return { ok: true, row: { ...row, value_approved: approvedNow, updated_at: ts }, updated_members: holders };
}

// ---------- reviewer actions (admin UI and roles arrive in PR 7) ----------

export interface ReviewRequestRow {
  id: string;
  member_id: string;
  field_key: string;
  requested_value: string;
  status: string;
}

export async function pendingReviews(db: D1Database): Promise<ReviewRequestRow[]> {
  const r = await db
    .prepare("SELECT id, member_id, field_key, requested_value, status FROM amway_review_requests WHERE status = 'pending' ORDER BY created_at")
    .all<ReviewRequestRow>();
  return r.results ?? [];
}

/** Approve or reject a pending request. Approve makes the value effective; reject keeps the old value. Notifies the member. */
export async function decideReview(db: D1Database, requestId: string, decision: "approve" | "reject", staffId: string, ctx: Ctx, corrected?: AmwayValue): Promise<{ modified: boolean; updated_members: string[] } | null> {
  const req = await db.prepare("SELECT * FROM amway_review_requests WHERE id = ? AND status = 'pending'").bind(requestId).first<ReviewRequestRow>();
  if (!req) return null;
  const ts = taipeiIso(ctx.now);
  // The two reads do not depend on each other: ask together (one round trip, not two).
  const [rows, holders] = await Promise.all([readAmwayFields(db, req.member_id), req.field_key === "rank" ? rankHolders(db, req.member_id) : Promise.resolve([req.member_id])]);
  const current = rows.get(req.field_key);
  const requested = parse(req.requested_value);
  // A corrected value (approve only; already validated by the caller) replaces what the member asked for. Same value = not a correction.
  const modified = decision === "approve" && corrected !== undefined && corrected !== null && !sameValue(corrected, requested);
  const row: RowWrite =
    decision === "approve"
      ? { value: modified ? corrected : requested, pending_value: null, status: "approved", value_approved: true }
      : { value: current?.value ?? null, pending_value: null, status: "rejected", value_approved: "keep" };
  await db.batch([
    // requested_value keeps the original request; approved_value holds the corrected one. The values are kept here, never in the audit log.
    db.prepare("UPDATE amway_review_requests SET status = ?, decided_at = ?, decided_by = ?, approved_value = ? WHERE id = ? AND status = 'pending'").bind(decision === "approve" ? "approved" : "rejected", ts, staffId, modified ? JSON.stringify(corrected) : null, requestId),
    ...holders.map((h) => upsertRow(db, h, req.field_key, row, ts, staffId)),
    // The reviewers' "waiting for review" notices for this request are done.
    db.prepare("UPDATE notifications SET read_at = COALESCE(read_at, ?) WHERE kind = 'staff.review.requested' AND json_extract(payload, '$.request_id') = ?").bind(ts, requestId),
    notificationStatement(db, req.member_id, decision === "approve" ? "amway.review.approved" : "amway.review.rejected", { field_key: req.field_key, ...(modified ? { modified: "1" } : {}), ...(decision === "approve" && holders.length > 1 ? { couple: "1" } : {}) }, ctx.now),
    // A couple's rank (ADR 0055): approving one request makes it effective for both; the spouse's own waiting request closes as 已同步.
    ...(decision === "approve" && req.field_key === "rank"
      ? [
          ...holders
            .filter((h) => h !== req.member_id)
            .map((h) => db.prepare("UPDATE amway_review_requests SET status = 'superseded', decided_at = ?, close_reason = 'couple_synced' WHERE member_id = ? AND field_key = 'rank' AND status = 'pending'").bind(ts, h)),
          ...(await rankSyncStatements(db, holders, req.member_id, row.value, ctx)),
          closeStaleReviewNotices(db, ts),
        ]
      : []),
    auditStatement(db, { actorType: "staff", actorId: staffId, action: `amway.review.${decision}`, targetType: "member", targetId: req.member_id, result: "success", requestId: ctx.requestId, detail: { field_key: req.field_key, request_id: requestId, ...(modified ? { modified: true } : {}) } }, ctx.now),
  ]);
  return { modified, updated_members: decision === "approve" ? holders : [] };
}

/** Reviewer adjusts one of the six fields directly: treated as approved, audited, member notified. */
export async function staffAdjust(db: D1Database, memberId: string, key: string, value: AmwayValue, staffId: string, ctx: Ctx): Promise<string[]> {
  const r = await staffAdjustStatements(db, memberId, key, value, staffId, ctx);
  await db.batch(r.stmts);
  return r.holders;
}

/** The statements of staffAdjust, for a caller that saves several things in one transaction (人名簿綁定會員, ADR 0058). */
export async function staffAdjustStatements(db: D1Database, memberId: string, key: string, value: AmwayValue, staffId: string, ctx: Ctx): Promise<{ stmts: D1PreparedStatement[]; holders: string[] }> {
  value = (await coupleValue(db, key, value)) as AmwayValue; // 上手欄位跟著夫妻名單（ADR 0054）
  const ts = taipeiIso(ctx.now);
  const holders = key === "rank" ? await rankHolders(db, memberId) : [memberId];
  return {
    holders,
    stmts: [
      ...holders.map((h) => supersedePending(db, h, key, ts)),
      ...holders.map((h) => upsertRow(db, h, key, { value, pending_value: null, status: "approved", value_approved: true }, ts, staffId)),
      notificationStatement(db, memberId, "amway.review.adjusted", { field_key: key }, ctx.now),
      auditStatement(db, { actorType: "staff", actorId: staffId, action: "amway.review.adjust", targetType: "member", targetId: memberId, result: "success", requestId: ctx.requestId, detail: { field_key: key } }, ctx.now),
      ...(key === "rank" ? await rankSyncStatements(db, holders, memberId, value, ctx) : []),
      closeStaleReviewNotices(db, ts),
    ],
  };
}

/** On spouse binding the couple starts sharing one rank: the higher effective rank (ladder order) wins. */
export async function shareRankOnBind(db: D1Database, a: string, b: string, now: Date): Promise<void> {
  const [ra, rb] = [(await readAmwayFields(db, a)).get("rank"), (await readAmwayFields(db, b)).get("rank")];
  const order = await rankOrder(db);
  const score = (r: FieldRow | undefined) => (r?.value && typeof r.value === "string" ? (order.get(r.value) ?? -1) : -2);
  if (!ra && !rb) return;
  const winner = score(ra) >= score(rb) ? ra : rb;
  if (!winner) return;
  const ts = taipeiIso(now);
  await db.batch([a, b].map((m) => upsertRow(db, m, "rank", { value: winner.value, pending_value: winner.pending_value, status: winner.status, value_approved: winner.value_approved }, ts)));
}

/** Label of the member's reviewed (approved) rank, shown to others; null if none or the Amway area is off. */
export async function approvedRankLabel(db: D1Database, memberId: string): Promise<string | null> {
  const r = await db
    .prepare(
      `SELECT o.label FROM amway_field_values v JOIN members m ON m.id = v.member_id
       JOIN amway_options o ON o.field_key = 'rank' AND o.value = json_extract(v.value, '$')
       WHERE v.member_id = ? AND v.field_key = 'rank' AND v.value_approved = 1 AND m.amway_enabled = 1`,
    )
    .bind(memberId)
    .first<{ label: string }>();
  return r?.label ?? null;
}
