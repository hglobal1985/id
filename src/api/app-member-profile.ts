// PUT /v1/eligibility/members/{member_id}/profile — an App's 「會員職務指派」 page changes a member's 獎銜、職稱、系統、中心.
// The caller's own member token; every permission is decided here, never by the App:
//   · 超級管理員、總部秘書: all four fields of any active member.
//   · 審核員 whose own regional center is approved: 獎銜 and 職稱 of the members of that center only (not themselves).
//   · anyone else: 403 (fail closed).
// Values are validated like the back office: 獎銜 must be on the ladder, 中心 must be a term of the central vocabulary.
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import type { AppBindings } from "../env";
import type { Deps } from "../deps";
import { ErrorBodySchema, errorBody } from "../errors";
import { missingScope } from "./auth";
import { rolesOf } from "../db/staff";
import { getMember } from "../db/identity";
import { approvedCenterOf } from "../db/center-members";
import { memberInScope } from "../db/member-scope";
import { readAmwayFields, listOptions, staffAdjust } from "../db/amway";
import { canonicalTerms, listTerms, recordTerms } from "../db/vocab";
import { writeField } from "../db/profile";
import { getAmwayField, validateAmwayValue, type AmwayValue } from "../amway/fields";
import { getFieldDefinition, validateFieldValue } from "../profile/definitions";
import { normTerm } from "../vocab/terms";
import { auditStatement } from "../db/audit";
import { notifyProfileChanged } from "../webhooks/notify";

const json = <T extends z.ZodType>(schema: T) => ({ "application/json": { schema } });
const err = (d: string) => ({ description: d, content: json(ErrorBodySchema) });

const FIELDS = ["rank", "job_title", "education_system", "education_center"] as const;
type Key = (typeof FIELDS)[number];
const REVIEWER_FIELDS: readonly Key[] = ["rank", "job_title"];

const putRoute = createRoute({
  method: "put",
  path: "/v1/eligibility/members/{member_id}/profile",
  tags: ["eligibility"],
  summary: "Change a member's 獎銜、職稱、教育系統、中心 (only the fields sent). The caller's own member token; never a service token.",
  description:
    "Who may call (a member signed in to an App; decided on the server): 超級管理員 and 總部秘書 may change all four fields of any active member; a 審核員 whose own regional center is approved may change only `rank` and `job_title`, only of members of that same center, never their own; everyone else gets 403 (so does a 審核員 who sends `education_system` or `education_center`). " +
    "Values: `rank` is a rank code of the central ladder (GET /v1/amway/field-definitions rank.options; unknown → 422 not_an_option); `job_title` is a list of titles (or one string), same limits as the member's own 頭銜 field; `education_system` is free text (≤50); `education_center` must be a term of the central 地區教育中心 vocabulary (otherwise 422 not_in_vocabulary). `null` or an empty value clears a field. Nothing is saved unless every sent field is valid. " +
    "Changed 獎銜、系統、中心 count as approved (like the back office) and the member is notified; the member's Apps get `member.profile_changed`. Each call is audited (caller, App, member, field names; never values, names or emails). Returns the fields as they are now.",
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

export function registerAppMemberProfileRoutes(app: OpenAPIHono<AppBindings>, deps: Deps) {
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
      const [roles, own] = await Promise.all([rolesOf(db, auth.memberId), approvedCenterOf(db, auth.memberId)]);
      if (!own.active) return refuse("inactive", "帳號不可用");
      const isAdmin = roles.includes("super_admin") || roles.includes("secretary");
      const isReviewer = roles.includes("reviewer");
      if (!isAdmin && !isReviewer) return refuse("no_role", "需要超級管理員、總部秘書或審核員職務");
      if (!sent.length) return c.json(errorBody("invalid_field", "請至少送一個要修改的欄位", rid, { reason: "empty" }), 422) as never;
      const target = await getMember(db, member_id);
      if (!target || target.status !== "active") return c.json(errorBody("not_found", "找不到這位會員", rid), 404) as never;
      if (!isAdmin) {
        // A reviewer: own approved center, that center's members, never themselves, and only 獎銜 and 職稱.
        if (!own.center) return refuse("no_center", "需要已審核的教育中心");
        if (member_id === auth.memberId) return refuse("self", "不能修改自己的資料");
        if (sent.some((k) => !REVIEWER_FIELDS.includes(k))) return refuse("field_not_allowed", "審核員只能修改獎銜與職稱");
        if (!(await memberInScope(db, { all: false, hglobal: false, center: own.center.key, labels: [] }, member_id))) return refuse("other_center", "這位會員不屬於您的中心");
      }

      // Validate everything first; nothing is saved unless every sent field is valid.
      const bad = (key: Key, reason: string, message: string) => c.json(errorBody("invalid_field", message, rid, { field_key: key, reason }), 422) as never;
      const options = await listOptions(db);
      const amway = new Map<string, AmwayValue>();
      let title: string[] | null | undefined;
      for (const key of sent) {
        const raw = body[key];
        if (key === "job_title") {
          const def = getFieldDefinition("job_title")!;
          const v = validateFieldValue(def, typeof raw === "string" ? [raw] : raw, now);
          if (!v.ok) return bad(key, v.reason, v.message);
          const list = Array.isArray(v.value) ? (v.value as string[]) : null;
          title = list ? [...new Set(await canonicalTerms(db, "job_title", list))] : null;
          continue;
        }
        let value: unknown = raw;
        if (key === "education_center" && typeof raw === "string" && raw.trim()) {
          const hit = (await listTerms(db, "education_center")).find((t) => normTerm(t.term) === normTerm(raw));
          if (!hit) return bad(key, "not_in_vocabulary", "這個中心不在中央詞庫");
          value = hit.term;
        }
        const def = getAmwayField(key)!;
        const v = validateAmwayValue(def, value, options.get(key) ?? []);
        if (!v.ok) return bad(key, v.reason, v.message);
        amway.set(key, v.value);
      }

      // Apply.
      const current = await readAmwayFields(db, member_id);
      const changed: Key[] = [];
      for (const [key, value] of amway) {
        const row = current.get(key);
        if (row && row.value === value && row.value_approved && !row.pending_value) continue;
        await staffAdjust(db, member_id, key, value, auth.memberId, { appId: auth.appId, requestId: rid, now });
        changed.push(key as Key);
      }
      if (title !== undefined) {
        if (title) await recordTerms(db, "job_title", title, now);
        const r = await writeField(db, "job_title", title, { memberId: member_id, actorId: auth.memberId, appId: auth.appId, requestId: rid, now });
        if (r.changed) changed.push("job_title");
      }
      await auditStatement(db, { actorType: "member", actorId: auth.memberId, action: "member_profile.set", targetType: "member", targetId: member_id, result: "success", appId: auth.appId, requestId: rid, detail: { fields: sent.join(","), changed: changed.join(",") } }, now).run();
      if (changed.length) await notifyProfileChanged(c, deps, member_id, changed);
      const fields: Record<string, unknown> = {};
      for (const k of sent) fields[k] = k === "job_title" ? (title ?? null) : (amway.get(k) ?? null);
      return c.json({ member_id, fields, changed }, 200);
    },
    (result, c) => {
      if (result.success) return;
      return c.json(errorBody("invalid_field", "請求內容不正確", c.get("requestId"), { reason: "format" }), 422) as never;
    },
  );
}
