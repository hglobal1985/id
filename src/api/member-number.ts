// PUT /v1/me/profile/fields/member_number — whole ordered list; duplicates are allowed and reported
// as spouse candidates. Self-service changes: at most 3 per 24 hours (audited; no review).
import { notifyProfileChanged } from "../webhooks/notify";
import type { Context } from "hono";
import type { AppBindings } from "../env";
import type { Deps } from "../deps";
import { errorBody } from "../errors";
import { getMember } from "../db/identity";
import {
  SELF_CHANGES_PER_DAY,
  findDuplicateCandidates,
  isNewcomer,
  maxEntriesFor,
  numberStateOf,
  readNumbers,
  replaceNumbersStatements,
  resetRandomNumber,
  retryAfterSeconds,
  selfChangesLastDay,
  systemNumberClash, restoreOwnNumbers } from "../db/member-numbers";
import { auditStatement } from "../db/audit";
import { rolesOf } from "../db/staff";
import { getActiveBinding, otherSide } from "../db/spouse";
import { entryKey, isSystemNumber, manualNumberProblem, publicId, sameList, validateMemberNumbers, type MemberNumberEntry } from "../profile/member-number";
import { taipeiIso } from "../lib/time";
import { resolveIssuer } from "../oidc/config";
import { missingScope } from "./auth";

type C = Context<AppBindings>;

export async function putMemberNumbers(c: C, deps: Deps): Promise<Response> {
  const denied = missingScope(c, ["profile.basic.write"]);
  if (denied) return denied;
  const { memberId, clientId } = c.get("auth");
  const now = deps.now();
  const db = c.env.DB;
  const body = (await c.req.json().catch(() => null)) as { value?: unknown } | null;
  const member = await getMember(db, memberId);
  if (!member) return c.json(errorBody("unauthenticated", "A valid access token is required", c.get("requestId")), 401);

  // 非安麗會員的編號是系統自動配的固定編號：不可修改（杜杜龍 2026-12-15）。
  if (member.amway_enabled !== 1) return c.json(errorBody("invalid_field", "非安麗會員的編號由系統自動配發，不能修改", c.get("requestId"), { field_key: "member_number", reason: "auto_number" }), 422);

  const binding = await getActiveBinding(db, memberId);
  const spouseId = binding ? otherSide(binding, memberId) : null;
  const max = await maxEntriesFor(db, spouseId ? [memberId, spouseId] : [memberId]);
  const v = validateMemberNumbers(body?.value, max);
  if (!v.ok) return c.json(errorBody("invalid_field", v.message, c.get("requestId"), { field_key: "member_number", reason: v.reason }), 422);

  const current = await readNumbers(db, memberId);
  // 本人新輸入的編號（原本清單裡沒有的）：剛好 7 位數、不可 0 開頭、不可和任何會員的系統自動編號相同（杜杜龍 2026-12-15）。
  // 原本就存著的舊編號不重新檢查；系統自動編號不能當成自己輸入的送進來。
  const had = new Set(current.map(entryKey));
  const fresh = v.value.filter((e) => !had.has(entryKey(e)));
  const refuse = (reason: string, message: string) => c.json(errorBody("invalid_field", message, c.get("requestId"), { field_key: "member_number", reason }), 422);
  for (const e of fresh) {
    const bad = manualNumberProblem(e.number);
    if (bad) return refuse(bad.reason, bad.message);
  }
  if (v.value.some((e) => isSystemNumber(e)) && !sameList(current, v.value)) return refuse("system_number", "這是系統自動編號，請輸入您自己的會員編號");
  if (await systemNumberClash(db, fresh)) return refuse("system_number", "這組編號是系統自動編號，請確認您的會員編號");
  const issuer = resolveIssuer(c.env, c.req.url);
  const publicUrl = `${issuer}/${encodeURIComponent(publicId(v.value[0] as MemberNumberEntry))}`;
  if (sameList(current, v.value)) {
    return c.json({ field_key: "member_number", value: v.value, updated_at: null, public_url: publicUrl, duplicate_candidates: [] }, 200);
  }

  const { count, oldest } = await selfChangesLastDay(db, memberId, now);
  // The daily limit is for ordinary members; a super administrator (who also tests the system) is not held to it.
  const unlimited = (await rolesOf(db, memberId)).includes("super_admin");
  if (!unlimited && count >= SELF_CHANGES_PER_DAY) {
    const retry = retryAfterSeconds(oldest, now);
    c.header("retry-after", String(retry));
    return c.json(errorBody("rate_limited", "24 小時內最多修改 3 次會員編號", c.get("requestId"), { field_key: "member_number", retry_after: retry }), 429);
  }

  // A bound couple shares one list: write it to both.
  await db.batch([
    ...replaceNumbersStatements(db, memberId, v.value, now),
    // From now on the "recommended to change" reminder stays away for good.
    db.prepare("UPDATE members SET number_customized = 1, number_unknown = 0 WHERE id = ?").bind(memberId),
    ...(spouseId ? replaceNumbersStatements(db, spouseId, v.value, now) : []),
    auditStatement(
      db,
      { actorType: "member", actorId: memberId, action: "member_number.update", targetType: "member", targetId: memberId, result: "success", appId: clientId, requestId: c.get("requestId"), detail: { entries: v.value.length, shared_with_spouse: !!spouseId } },
      now,
    ),
  ]);
  const candidates = await findDuplicateCandidates(db, memberId, v.value, now);
  await notifyProfileChanged(c, deps, memberId, ["member_number"]);
  return c.json({ field_key: "member_number", value: v.value, updated_at: taipeiIso(now), public_url: publicUrl, duplicate_candidates: candidates }, 200);
}

/**
 * PUT /v1/me/profile/fields/number_unknown — 「不知道編號」勾選（杜杜龍 2026-12-15，ADR 0063）。只開放給安麗會員消費者：
 * 勾了＝改用系統自動編號（照常使用需要編號的功能，App 不顯示）；取消＝回到「還沒輸入」，等本人輸入自己的編號。
 */
export async function putNumberUnknown(c: C, deps: Deps): Promise<Response> {
  const denied = missingScope(c, ["profile.basic.write"]);
  if (denied) return denied;
  const { memberId, clientId } = c.get("auth");
  const now = deps.now();
  const db = c.env.DB;
  const rid = c.get("requestId");
  const body = (await c.req.json().catch(() => null)) as { value?: unknown } | null;
  const want = body?.value;
  const refuse = (reason: string, message: string) => c.json(errorBody("invalid_field", message, rid, { field_key: "number_unknown", reason }), 422);
  if (typeof want !== "boolean") return refuse("type", "格式不正確");
  const member = await getMember(db, memberId);
  if (!member) return c.json(errorBody("unauthenticated", "A valid access token is required", rid), 401);
  if (want) {
    if (member.amway_enabled !== 1 || !(await isNewcomer(db, memberId))) return refuse("not_consumer", "只有安麗會員消費者可以勾選「不知道編號」");
    if (await getActiveBinding(db, memberId)) return refuse("bound", "您已經和配偶用同一組編號綁定，請先解除綁定");
    // 原本自己輸入過編號：改回系統自動編號（之前替他保留的那一組；沒有就配一組新的）。
    const current = await readNumbers(db, memberId);
    if (!current[0] || !isSystemNumber(current[0])) await resetRandomNumber(db, memberId, now, rid);
  }
  await db.batch([
    db.prepare("UPDATE members SET number_unknown = ?, updated_at = ? WHERE id = ?").bind(want ? 1 : 0, taipeiIso(now), memberId),
    auditStatement(db, { actorType: "member", actorId: memberId, action: "member_number.unknown", targetType: "member", targetId: memberId, result: "success", appId: clientId, requestId: rid, detail: { unknown: want } }, now),
  ]);
  // 取消「不知道編號」：自動還原本人輸入過的編號（ADR 0067）。
  if (!want) await restoreOwnNumbers(db, memberId, now, rid, clientId);
  await notifyProfileChanged(c, deps, memberId, ["member_number"]);
  const st = await numberStateOf(db, { id: memberId, amway_enabled: member.amway_enabled, number_unknown: want ? 1 : 0 });
  return c.json({ field_key: "number_unknown", value: st.unknown, auto: st.auto, customized: st.own, updated_at: taipeiIso(now) }, 200);
}
