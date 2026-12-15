// PUT /v1/eligibility/members/{member_id}/profile — an App's 「會員職務指派」 page changes a member's 獎銜、職稱、系統、中心.
// The caller's own member token; every permission is decided here, never by the App:
//   · 超級管理員、總部秘書: all nine fields of any active member.
//   · 協助窗口 (a 審核員 with an approved center, or a member the super admin assigned scopes to): the same nine fields of the members inside their scopes, never themselves.
//   · anyone else: 403 (fail closed).
// Values are validated like the back office: 獎銜 must be on the ladder, 中心 must be a term of the central vocabulary.
import { coupleValue } from "../db/couples";
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import type { AppBindings } from "../env";
import type { Deps } from "../deps";
import { errorBody, json, err } from "../errors";
import { missingScope } from "./auth";
import { rolesOf } from "../db/staff";
import { getMember } from "../db/identity";
import { getApp } from "../db/apps";
import { ASSIST_FIELDS, type AssistField } from "../assist/rules";
import { assistProfiles, callerScopes, covers } from "../db/assist";
import { readAmwayFields, listOptions, staffAdjust, notificationStatement } from "../db/amway";
import { canonicalTerms, listTerms, recordTerms } from "../db/vocab";
import { writeField } from "../db/profile";
import { REFERRAL_DETAIL, getAmwayField, isPlaceholder, validateAmwayValue, type AmwayValue } from "../amway/fields";
import { getFieldDefinition, validateFieldValue } from "../profile/definitions";
import { normTerm } from "../vocab/terms";
import { auditStatement } from "../db/audit";
import { kickDelivery, notifyProfileChanged } from "../webhooks/notify";
import { watchHglobal } from "../db/hglobal";


const FIELDS = ASSIST_FIELDS;
type Key = AssistField;

const putRoute = createRoute({
  method: "put",
  path: "/v1/eligibility/members/{member_id}/profile",
  tags: ["eligibility"],
  summary: "Change a member's 獎銜、職稱、教育系統、中心、上手白金、上手鑽石、會後會小組白金領導人、加入日期 (only the fields sent). The caller's own member token; never a service token.",
  description:
    "Who may call (a member signed in to an App; decided on the server): 超級管理員 and 總部秘書 may change all nine fields of any active member; a 協助窗口 (a 審核員 whose own regional center is approved — automatically for that center — or a member the super admin gave scopes, see GET /v1/eligibility/assist/me) may change the same nine fields of the members inside their scopes, never their own; everyone else gets 403. " +
    "Values: `rank` is a rank code of the central ladder (GET /v1/amway/field-definitions rank.options; unknown → 422 not_an_option); `job_title` is a list of titles (or one string), same limits as the member's own 頭銜 field; `education_system`, `upline_platinum`, `upline_diamond`, `after_meeting_group` are free text (≤50; 無 / 不固定 are allowed for after_meeting_group); `join_date` is YYYY-MM-DD, not in the future; `legal_name` (本名) is text ≤50, blank = clear; `education_center` must be a term of the central 地區教育中心 vocabulary (otherwise 422 not_in_vocabulary). `null` or an empty value clears a field. Nothing is saved unless every sent field is valid. " +
    "Changes count as approved (like the back office) and the member is notified; the member's Apps get `member.profile_changed`. Each call is audited (caller, App, member, field names; never values, names or emails). Returns the fields as they are now.",
  security: [{ bearer: [] }],
  request: {
    params: z.object({ member_id: z.string().max(64) }),
    body: {
      required: true,
      content: json(
        z
          .object({
            rank: z.string().max(40).nullable().optional(),
            job_title: z.union([z.array(z.string().max(100)).max(20), z.string().max(100)]).nullable().optional(),
            education_system: z.string().max(100).nullable().optional(),
            education_center: z.string().max(100).nullable().optional(),
            upline_platinum: z.string().max(100).nullable().optional(),
            upline_diamond: z.string().max(100).nullable().optional(),
            after_meeting_group: z.string().max(100).nullable().optional(),
            join_date: z.string().max(20).nullable().optional(),
            legal_name: z.string().max(100).nullable().optional(),
            amway_newcomer: z.boolean().nullable().optional().openapi({ description: "安麗新朋友 (2026-12-14): true / false." }),
            app_referral: z.string().max(40).nullable().optional().openapi({ description: "如何得知此 App？: an option code of field-definitions app_referral.options; any choice but friend / line_group also clears app_referral_detail." }),
            app_referral_detail: z.string().max(100).nullable().optional().openapi({ description: "Who / which LINE group (≤50 characters): only while app_referral (as sent in the same call, else as saved) is friend or line_group, otherwise 422 not_applicable." }),
          })
          .strict(),
      ),
    },
  },
  responses: {
    200: { description: "Saved", content: json(z.object({ member_id: z.string(), fields: z.record(z.string(), z.unknown()), changed: z.array(z.string()) }).openapi("MemberProfileChange")) },
    401: err("unauthenticated"),
    403: err("forbidden"),
    404: err("not_found"),
    422: err("invalid_field"),
  },
});

const getRoute = createRoute({
  method: "get",
  path: "/v1/eligibility/members/{member_id}/profile",
  tags: ["eligibility"],
  summary: "Read one member's basic data as a 協助窗口 (same access rule as the PUT). The caller's own member token.",
  description:
    "Same callers as the PUT: 超級管理員 and 總部秘書 (any active member), or a 協助窗口 for a member inside their scopes (never their own record). Returns member_id, display_name, legal_name, avatar_url, joined_at, education_center, rank, rank_label, rank_label_short (shortened for display: GAR / EDC / F.), rank_label_en (official English name with spaces), education_system, upline_platinum, upline_diamond, after_meeting_group, join_date, job_title. No email, phone or member number. Amway fields are null when the member has the Amway area off. The calling App must have `display_name` ticked in the back office. Audited (caller, App, member).",
  security: [{ bearer: [] }],
  request: { params: z.object({ member_id: z.string().max(64) }) },
  responses: { 200: { description: "Member", content: json(z.record(z.string(), z.unknown())) }, 401: err("unauthenticated"), 403: err("forbidden / field_not_allowed"), 404: err("not_found") },
});

export function registerAppMemberProfileRoutes(app: OpenAPIHono<AppBindings>, deps: Deps) {
  app.openapi(getRoute, async (c) => {
    const denied = missingScope(c, ["amway.read"]);
    if (denied) return denied as never;
    c.header("cache-control", "no-store");
    const db = c.env.DB;
    const auth = c.get("auth");
    const rid = c.get("requestId");
    const now = deps.now();
    const { member_id } = c.req.valid("param");
    const refuse = async (reason: string) => {
      await auditStatement(db, { actorType: "member", actorId: auth.memberId, action: "member_profile.get", targetType: "member", targetId: member_id, result: "denied", appId: auth.appId ?? null, requestId: rid, detail: { reason } }, now).run();
      return c.json(errorBody("forbidden", "沒有權限查看這位會員", rid), 403) as never;
    };
    if (!auth.appId) return refuse("not_an_app");
    const [roles, me, entry] = await Promise.all([rolesOf(db, auth.memberId), getMember(db, auth.memberId), getApp(db, auth.appId, now)]);
    if (!me || me.status !== "active") return refuse("inactive");
    if (!entry || !entry.member_data_fields.includes("display_name")) return c.json(errorBody("field_not_allowed", "這款 App 沒有獲得使用會員顯示名稱的授權", rid, { fields: ["display_name"] }), 403) as never;
    const caller = await callerScopes(db, auth.memberId, roles);
    if (!caller.all && !caller.scopes.length) return refuse("no_role");
    const target = await getMember(db, member_id);
    if (!target || target.status !== "active") return c.json(errorBody("not_found", "找不到這位會員", rid), 404) as never;
    if (!caller.all && (member_id === auth.memberId || !(await covers(db, caller, member_id)))) return refuse("out_of_scope");
    const p = (await assistProfiles(db, [member_id])).get(member_id);
    if (!p) return c.json(errorBody("not_found", "找不到這位會員", rid), 404) as never;
    await auditStatement(db, { actorType: "member", actorId: auth.memberId, action: "member_profile.get", targetType: "member", targetId: member_id, result: "success", appId: auth.appId, requestId: rid }, now).run();
    return c.json(p as unknown as Record<string, unknown>, 200);
  });

  app.openapi(
    putRoute,
    async (c) => {
      const denied = missingScope(c, ["amway.read"]);
      if (denied) return denied as never;
      c.header("cache-control", "no-store");
      const db = c.env.DB;
      const auth = c.get("auth");
      const rid = c.get("requestId");
      const now = deps.now();
      const { member_id } = c.req.valid("param");
      const body = c.req.valid("json") as Partial<Record<Key, unknown>>;
      const sent = FIELDS.filter((k) => k in body && body[k] !== undefined);
      const refuse = async (reason: string, message: string) => {
        await auditStatement(db, { actorType: "member", actorId: auth.memberId, action: "member_profile.set", targetType: "member", targetId: member_id, result: "denied", appId: auth.appId ?? null, requestId: rid, detail: { reason } }, now).run();
        return c.json(errorBody("forbidden", message, rid), 403) as never;
      };
      if (!auth.appId) return refuse("not_an_app", "只有 App 內登入的會員可以使用");
      const [roles, me] = await Promise.all([rolesOf(db, auth.memberId), getMember(db, auth.memberId)]);
      if (!me || me.status !== "active") return refuse("inactive", "帳號不可用");
      const caller = await callerScopes(db, auth.memberId, roles);
      if (!caller.all && !caller.scopes.length) return refuse("no_role", "需要超級管理員、總部秘書或協助窗口的身分");
      if (!sent.length) return c.json(errorBody("invalid_field", "請至少送一個要修改的欄位", rid, { reason: "empty" }), 422) as never;
      const target = await getMember(db, member_id);
      if (!target || target.status !== "active") return c.json(errorBody("not_found", "找不到這位會員", rid), 404) as never;
      if (!caller.all) {
        if (member_id === auth.memberId) return refuse("self", "不能修改自己的資料");
        if (!(await covers(db, caller, member_id))) return refuse("out_of_scope", "這位會員不在您負責的範圍");
      }

      // Validate everything first; nothing is saved unless every sent field is valid.
      const bad = (key: Key, reason: string, message: string) => c.json(errorBody("invalid_field", message, rid, { field_key: key, reason }), 422) as never;
      const options = await listOptions(db);
      const amway = new Map<string, AmwayValue>();
      let title: string[] | null | undefined;
      let legal: string | null | undefined;
      for (const key of sent) {
        const raw = body[key];
        if (key === "legal_name") {
          const v = validateFieldValue(getFieldDefinition("legal_name")!, typeof raw === "string" && !raw.trim() ? null : raw, now);
          if (!v.ok) return bad(key, v.reason, v.message);
          legal = typeof v.value === "string" ? v.value : null;
          continue;
        }
        if (key === "job_title") {
          const def = getFieldDefinition("job_title")!;
          const v = validateFieldValue(def, typeof raw === "string" ? [raw] : raw, now);
          if (!v.ok) return bad(key, v.reason, v.message);
          const list = Array.isArray(v.value) ? (v.value as string[]) : null;
          title = list ? [...new Set(await canonicalTerms(db, "job_title", list))] : null;
          continue;
        }
        let value: unknown = raw;
        if (key === "education_center" && typeof raw === "string" && raw.trim() && !isPlaceholder(raw)) {
          const hit = (await listTerms(db, "education_center")).find((t) => normTerm(t.term) === normTerm(raw));
          if (!hit) return bad(key, "not_in_vocabulary", "這個中心不在中央詞庫");
          value = hit.term;
        }
        const def = getAmwayField(key)!;
        const v = validateAmwayValue(def, value, options.get(key) ?? []);
        if (!v.ok) return bad(key, v.reason, v.message);
        amway.set(key, (await coupleValue(db, key, v.value)) as AmwayValue); // 上手欄位跟著夫妻名單（ADR 0054）
      }

      // Apply.
      const current = await readAmwayFields(db, member_id);
      // 如何得知此 App 的補充說明：只有「朋友介紹」「Line群組」可以填；換成其他選項時一併清空（杜杜龍 2026-12-14）。
      const refAfter = amway.has("app_referral") ? amway.get("app_referral") : (current.get("app_referral")?.value ?? null);
      const refDetail = typeof refAfter === "string" ? REFERRAL_DETAIL[refAfter] : undefined;
      if (amway.get("app_referral_detail") != null && !refDetail) return bad("app_referral_detail", "not_applicable", "只有選「朋友介紹」或「Line群組」時才能填寫");
      if (amway.has("app_referral") && !refDetail) amway.set("app_referral_detail", null);
      const detailText = amway.get("app_referral_detail");
      if (refDetail && typeof detailText === "string") {
        const word = (await canonicalTerms(db, refDetail.pool, [detailText]))[0] ?? detailText;
        amway.set("app_referral_detail", word);
        await recordTerms(db, refDetail.pool, [word], now);
      }
      const changed: Key[] = [];
      const updated = new Set<string>();
      for (const [key, value] of amway) {
        const row = current.get(key);
        if (row && row.value === value && row.value_approved && !row.pending_value) continue;
        if (!row && (value === null || value === false)) continue; // nothing saved and nothing to save
        for (const m of await staffAdjust(db, member_id, key, value, auth.memberId, { appId: auth.appId, requestId: rid, now })) updated.add(m);
        changed.push(key as Key);
      }
      if (sent.includes("legal_name")) {
        const r = await writeField(db, "legal_name", legal ?? null, { memberId: member_id, actorId: auth.memberId, appId: auth.appId, requestId: rid, now });
        if (r.changed) {
          changed.push("legal_name");
          await notificationStatement(db, member_id, "amway.review.adjusted", { field_key: "legal_name" }, now).run();
        }
      }
      if (title !== undefined) {
        if (title) await recordTerms(db, "job_title", title, now);
        const r = await writeField(db, "job_title", title, { memberId: member_id, actorId: auth.memberId, appId: auth.appId, requestId: rid, now });
        if (r.changed) changed.push("job_title");
      }
      await auditStatement(db, { actorType: "member", actorId: auth.memberId, action: "member_profile.set", targetType: "member", targetId: member_id, result: "success", appId: auth.appId, requestId: rid, detail: { fields: sent.join(","), changed: changed.join(",") } }, now).run();
      // 改了系統或中心：是不是寰宇的結果改變就一起通知（ADR 0066）。
      if (changed.includes("education_system") || changed.includes("education_center")) await watchHglobal(db, now, [member_id]);
      if (changed.length) await notifyProfileChanged(c, deps, member_id, changed);
      const fields: Record<string, unknown> = {};
      for (const k of sent) fields[k] = k === "job_title" ? (title ?? null) : k === "legal_name" ? (legal ?? null) : (amway.get(k) ?? null);
      if (changed.length) updated.add(member_id);
      // The spouse's rank changes along (ADR 0055): their events were queued with the write (ADR 0056); send them now.
      if (updated.size > 1) kickDelivery(c, deps);
      return c.json({ member_id, fields, changed, updated_members: [...updated] }, 200);
    },
    (result, c) => {
      if (result.success) return;
      return c.json(errorBody("invalid_field", "請求內容不正確", c.get("requestId"), { reason: "format" }), 422) as never;
    },
  );
}
