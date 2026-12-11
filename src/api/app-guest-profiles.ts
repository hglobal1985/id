// 非會員人物資料（杜杜龍 2026-12-11，ADR 0053）：/v1/apps/{app_id}/guest-profiles。
// 寫入（新增、修改、刪除、綁定、匯入）只限超級管理員，用他在這款 App 登入後的會員 Token（中央自己檢查身分，App 只顯示）。
// 讀取（顯示用）也可以用這款 App 的服務 Token：訪客也看得到課程列表上的上台者資訊。每個寫入都有稽核（誰、哪個 App、哪筆、欄位名稱；不記值）。
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { AppBindings } from "../env";
import type { Deps } from "../deps";
import { errorBody, json, err } from "../errors";
import { resolveIssuer } from "../oidc/config";
import { checkAccessToken } from "../oidc/tokens";
import { checkServiceToken } from "../db/service";
import { getApp } from "../db/apps";
import { getMember } from "../db/identity";
import { rolesOf } from "../db/staff";
import { auditStatement } from "../db/audit";
import { allowed } from "../lib/ratelimit";
import { recordTerms } from "../db/vocab";
import { staffAdjustStatements } from "../db/amway";
import { writeFieldStatements } from "../db/profile";
import { assistProfiles } from "../db/assist";
import { notifyProfileChanged } from "../webhooks/notify";
import { taipeiIso } from "../lib/time";
import {
  GUEST_IMPORT_MAX,
  GUEST_LOOKUP_MAX,
  MERGE_FIELDS,
  getGuest,
  guestByName,
  insertGuestStatement,
  listGuests,
  lookupGuests,
  markMergedStatement,
  toProfile,
  updateGuestStatement,
  validateGuest,
  type GuestRow,
  type Invalid,
} from "../db/guest-profiles";

type C = Context<AppBindings>;
const Any = z.record(z.string(), z.unknown());
const AppIdParam = z.object({ app_id: z.string().max(32).openapi({ example: "learn" }) });
const IdParam = AppIdParam.extend({ guest_profile_id: z.string().max(64) });
const Fields = z
  .object({
    display_name: z.string().max(200).optional(),
    legal_name: z.string().max(200).nullable().optional(),
    job_title: z.union([z.array(z.string().max(100)).max(20), z.string().max(100)]).nullable().optional(),
    rank: z.string().max(60).nullable().optional(),
    education_system: z.string().max(200).nullable().optional(),
    education_center: z.string().max(200).nullable().optional(),
    upline_platinum: z.string().max(200).nullable().optional(),
    upline_diamond: z.string().max(200).nullable().optional(),
    after_meeting_group: z.string().max(200).nullable().optional(),
    join_date: z.string().max(20).nullable().optional(),
    non_amway: z.boolean().nullable().optional(),
  })
  .strict();
const FIELD_HELP =
  "Fields (all may be blank except display_name; the same values and checks as a member's basic data): `display_name` (the speaker's name shown in the App, required, at most 50 characters, unique inside the App ignoring surrounding spaces, full/half width and letter case), `legal_name` (本名, ≤50), `job_title` (list of titles, or one string; same rule as the member's 頭銜), `rank` (a rank code of GET /v1/amway/field-definitions rank.options), `education_system` (系統, text ≤50), `education_center` (中心: a term of the central 地區教育中心 vocabulary, or 無), `upline_platinum`, `upline_diamond` (同上 allowed), `after_meeting_group` (無 / 不固定 allowed) (text ≤50), `join_date` (a year like 2015, or YYYY-MM-DD; not in the future), `non_amway` (true = not an Amway member). null or an empty value clears a field. ";
const PROFILE_HELP = "A guest profile is `{guest_profile_id, display_name, legal_name, job_title, rank, education_system, education_center, upline_platinum, upline_diamond, after_meeting_group, join_date, non_amway, merged_into, created_at, updated_at}`.";

const createRoute_ = createRoute({
  method: "post",
  path: "/v1/apps/{app_id}/guest-profiles",
  tags: ["guest-profiles"],
  summary: "Create a non-member speaker profile (超級管理員 only, their own member token in this App).",
  description: FIELD_HELP + "A display_name already used in this App → 409 duplicate_name (details.guest_profile_id names it). " + PROFILE_HELP + " Audited.",
  security: [{ bearer: [] }],
  request: { params: AppIdParam, body: { required: true, content: json(Fields) } },
  responses: { 201: { description: "Created", content: json(Any) }, 401: err("unauthenticated"), 403: err("forbidden"), 409: err("duplicate_name"), 422: err("invalid_field") },
});
const getRoute_ = createRoute({
  method: "get",
  path: "/v1/apps/{app_id}/guest-profiles/{guest_profile_id}",
  tags: ["guest-profiles"],
  summary: "Read one non-member speaker profile (超級管理員's member token, or this App's service token).",
  description: PROFILE_HELP,
  security: [{ bearer: [] }],
  request: { params: IdParam },
  responses: { 200: { description: "Profile", content: json(Any) }, 401: err("unauthenticated"), 403: err("forbidden"), 404: err("not_found") },
});
const listRoute_ = createRoute({
  method: "get",
  path: "/v1/apps/{app_id}/guest-profiles",
  tags: ["guest-profiles"],
  summary: "List or search the non-member speaker profiles of this App (超級管理員's member token, or this App's service token).",
  description: "`q` searches display_name and legal_name (contains, after full/half width folding). Ordered by name; `limit` 1–200 (default 50); `cursor` = the `next_cursor` of the previous page (null = last page). Returns `{guest_profiles: [...], next_cursor}`. " + PROFILE_HELP,
  security: [{ bearer: [] }],
  request: { params: AppIdParam, query: z.object({ q: z.string().max(60).optional(), cursor: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(200).optional() }) },
  responses: { 200: { description: "Page", content: json(Any) }, 401: err("unauthenticated"), 403: err("forbidden") },
});
const lookupRoute_ = createRoute({
  method: "post",
  path: "/v1/apps/{app_id}/guest-profiles/lookup",
  tags: ["guest-profiles"],
  summary: "Read many non-member speaker profiles for display, by id or by name (this App's service token, or the 超級管理員's member token).",
  description:
    "Body `{ids?: string[], display_names?: string[]}`, together at most 200. Names match like the duplicate check (surrounding spaces, full/half width, letter case ignored). Each found profile comes with `rank_label`, `rank_label_en`, `rank_badge` ({badge_url, badge}, the same format as members/lookup, in the default badge set; null without a rank or picture), `badge_set` and `merged_into` (the member it was bound to, or null). Returns `{guest_profiles: [...], not_found: {ids, display_names}}`. 120 calls a minute per App (429). Not audited (display only). " +
    PROFILE_HELP,
  security: [{ bearer: [] }],
  request: { params: AppIdParam, body: { required: true, content: json(z.object({ ids: z.array(z.string().max(64)).max(GUEST_LOOKUP_MAX).optional(), display_names: z.array(z.string().max(200)).max(GUEST_LOOKUP_MAX).optional() }).strict()) } },
  responses: { 200: { description: "Profiles", content: json(Any) }, 401: err("unauthenticated"), 403: err("forbidden"), 422: err("invalid_field"), 429: err("rate_limited") },
});
const putRoute_ = createRoute({
  method: "put",
  path: "/v1/apps/{app_id}/guest-profiles/{guest_profile_id}",
  tags: ["guest-profiles"],
  summary: "Change a non-member speaker profile (only the fields sent; 超級管理員 only). Changing display_name renames the speaker.",
  description: FIELD_HELP + "A profile already bound to a member (merged_into set) can only be renamed. A name another profile uses → 409 duplicate_name. Audited (field names only).",
  security: [{ bearer: [] }],
  request: { params: IdParam, body: { required: true, content: json(Fields) } },
  responses: { 200: { description: "Saved", content: json(Any) }, 401: err("unauthenticated"), 403: err("forbidden"), 404: err("not_found"), 409: err("duplicate_name / already_merged"), 422: err("invalid_field") },
});
const deleteRoute_ = createRoute({
  method: "delete",
  path: "/v1/apps/{app_id}/guest-profiles/{guest_profile_id}",
  tags: ["guest-profiles"],
  summary: "Delete a non-member speaker profile for good (超級管理員 only). Nothing of it is kept.",
  security: [{ bearer: [] }],
  request: { params: IdParam },
  responses: { 200: { description: "Deleted", content: json(z.object({ deleted: z.literal(true) })) }, 401: err("unauthenticated"), 403: err("forbidden"), 404: err("not_found") },
});
const mergeRoute_ = createRoute({
  method: "post",
  path: "/v1/apps/{app_id}/guest-profiles/{guest_profile_id}/merge",
  tags: ["guest-profiles"],
  summary: "Bind a non-member speaker profile to a member (超級管理員 only; cannot be undone).",
  description:
    "Body `{member_id, take_from_guest: [...]}`: the listed fields (legal_name, job_title, rank, education_system, education_center, upline_platinum, upline_diamond, after_meeting_group, join_date, non_amway) overwrite the member's own values with the profile's; the others keep the member's values. " +
    "In one transaction the member's data is updated (as an approved change by the 超級管理員; the member is notified and their Apps get member.profile_changed) and the profile is marked `merged_into = member_id`; afterwards it keeps only display_name and merged_into, every other detail is cleared. " +
    "`join_date` that is only a year cannot be taken (a member's 加入日期 needs a full date): 422 reason year_only. `non_amway: true` turns the member's 「我是Amway會員」 off. Already bound → 409 already_merged; unknown or inactive member → 404. Returns `{guest_profile_id, member_id, taken, member}` where `member` is the member's basic data as GET /v1/eligibility/members/{member_id}/profile returns it. Audited.",
  security: [{ bearer: [] }],
  request: { params: IdParam, body: { required: true, content: json(z.object({ member_id: z.string().max(64), take_from_guest: z.array(z.string().max(40)).max(20) }).strict()) } },
  responses: { 200: { description: "Bound", content: json(Any) }, 401: err("unauthenticated"), 403: err("forbidden"), 404: err("not_found"), 409: err("already_merged"), 422: err("invalid_field") },
});
const importRoute_ = createRoute({
  method: "post",
  path: "/v1/apps/{app_id}/guest-profiles/import",
  tags: ["guest-profiles"],
  summary: "Import up to 500 non-member speaker profiles at once (moving an App's existing data; 超級管理員 only).",
  description:
    FIELD_HELP +
    "Body `{items: [{display_name, ...}]}`. An item whose display_name already exists in this App updates that profile (only the fields it sends) instead of adding one; a profile already bound to a member is not changed (failed, reason already_merged). Each item is checked on its own: good ones are saved, bad ones are listed. Returns `{results: [{index, guest_profile_id, created}], failed: [{index, display_name, field_key, reason, message}], created, updated}`. Audited (counts only).",
  security: [{ bearer: [] }],
  request: { params: AppIdParam, body: { required: true, content: json(z.object({ items: z.array(z.record(z.string(), z.unknown())).min(1).max(GUEST_IMPORT_MAX) }).strict()) } },
  responses: { 200: { description: "Imported", content: json(Any) }, 401: err("unauthenticated"), 403: err("forbidden"), 422: err("invalid_field") },
});

type Caller = { kind: "service"; appId: string } | { kind: "admin"; appId: string; memberId: string };

/**
 * Who is calling for this App: the App's service token (only when `service` is allowed), or a 超級管理員 signed in to this
 * same App with their member token. Anything else: 401 / 403 (fail closed; a refused member is audited).
 */
async function whoIs(c: C, deps: Deps, appId: string, service: boolean): Promise<Caller | Response> {
  const rid = c.get("requestId");
  const issuer = resolveIssuer(c.env, c.req.url);
  const authorization = c.req.header("authorization");
  c.header("cache-control", "no-store");
  if (service) {
    const svc = await checkServiceToken(c.env, deps, issuer, authorization);
    if (svc) return svc === appId ? { kind: "service", appId } : c.json(errorBody("forbidden", "這個憑證屬於別的 App", rid), 403);
  }
  const r = await checkAccessToken(c.env, deps, issuer, authorization);
  if (!r.ok) {
    c.header("www-authenticate", 'Bearer realm="hglobal-id"');
    return c.json(errorBody("unauthenticated", "A valid access token is required", rid), 401);
  }
  const memberId = r.ctx.memberId;
  const now = deps.now();
  const refuse = async (reason: string, message: string) => {
    await auditStatement(c.env.DB, { actorType: "member", actorId: memberId, action: "guest_profile.access", targetType: "app", targetId: appId, result: "denied", appId: r.ctx.appId ?? null, requestId: rid, detail: { reason } }, now).run();
    return c.json(errorBody("forbidden", message, rid), 403);
  };
  if (r.ctx.appId !== appId) return refuse("other_app", "請用這款 App 登入後的 Token");
  const [me, roles, entry] = await Promise.all([getMember(c.env.DB, memberId), rolesOf(c.env.DB, memberId), getApp(c.env.DB, appId, now)]);
  if (!entry) return c.json(errorBody("not_found", "沒有這款 App", rid), 404);
  if (!me || me.status !== "active") return refuse("inactive", "帳號不可用");
  if (!roles.includes("super_admin")) return refuse("not_super_admin", "只有超級管理員可以管理非會員人物資料");
  const write = c.req.method !== "GET";
  if (!(await allowed(write ? c.env.RL_WRITE : c.env.RL_READ, `${write ? "w" : "r"}:${memberId}`))) {
    c.header("retry-after", "60");
    return c.json(errorBody("rate_limited", "Too many requests", rid, { retry_after: 60 }), 429);
  }
  return { kind: "admin", appId, memberId };
}

const invalid = (c: C, v: Invalid) => c.json(errorBody("invalid_field", v.message, c.get("requestId"), { field_key: v.field_key, reason: v.reason }), 422);
const audit = (c: C, deps: Deps, who: { memberId: string; appId: string }, action: string, target: string, detail?: Record<string, string>) =>
  auditStatement(c.env.DB, { actorType: "staff", actorId: who.memberId, action, targetType: "guest_profile", targetId: target, result: "success", appId: who.appId, requestId: c.get("requestId"), ...(detail ? { detail } : {}) }, deps.now());
const badBody = (_r: { success: boolean }, c: C) => {
  if (_r.success) return;
  return c.json(errorBody("invalid_field", "請求內容不正確", c.get("requestId"), { reason: "format" }), 422) as never;
};

export function registerGuestProfileRoutes(app: OpenAPIHono<AppBindings>, deps: Deps) {
  app.openapi(
    createRoute_,
    async (c) => {
      const { app_id } = c.req.valid("param");
      const who = await whoIs(c, deps, app_id, false);
      if (who instanceof Response) return who as never;
      if (who.kind !== "admin") return c.json(errorBody("forbidden", "需要超級管理員", c.get("requestId")), 403) as never;
      const now = deps.now();
      const v = await validateGuest(c.env.DB, c.req.valid("json") as Record<string, unknown>, now, true);
      if (!v.ok) return invalid(c, v) as never;
      const dup = await guestByName(c.env.DB, app_id, v.values.display_name!);
      if (dup) return c.json(errorBody("duplicate_name", "這個名字已經有人用了", c.get("requestId"), { guest_profile_id: dup.id }), 409) as never;
      const { id, stmt } = insertGuestStatement(c.env.DB, app_id, v.values, now);
      try {
        await c.env.DB.batch([stmt, audit(c, deps, who, "guest_profile.create", id, { fields: v.sent.join(",") })]);
      } catch {
        return c.json(errorBody("duplicate_name", "這個名字已經有人用了", c.get("requestId")), 409) as never;
      }
      if (v.values.job_title?.length) await recordTerms(c.env.DB, "job_title", v.values.job_title, now);
      return c.json(toProfile((await getGuest(c.env.DB, app_id, id))!), 201);
    },
    badBody,
  );

  app.openapi(listRoute_, async (c) => {
    const { app_id } = c.req.valid("param");
    const who = await whoIs(c, deps, app_id, true);
    if (who instanceof Response) return who as never;
    const { q, cursor, limit } = c.req.valid("query");
    const page = await listGuests(c.env.DB, app_id, q, cursor, limit ?? 50);
    return c.json({ guest_profiles: page.items.map(toProfile), next_cursor: page.next_cursor }, 200);
  });

  app.openapi(
    lookupRoute_,
    async (c) => {
      const { app_id } = c.req.valid("param");
      const who = await whoIs(c, deps, app_id, true);
      if (who instanceof Response) return who as never;
      const { ids = [], display_names = [] } = c.req.valid("json");
      if (ids.length + display_names.length > GUEST_LOOKUP_MAX) return c.json(errorBody("invalid_field", `一次最多 ${GUEST_LOOKUP_MAX} 筆`, c.get("requestId"), { reason: "too_many" }), 422) as never;
      if (who.kind === "service" && !(await allowed(c.env.RL_READ, `svc-guests:${app_id}`))) {
        c.header("retry-after", "60");
        return c.json(errorBody("rate_limited", "Too many requests", c.get("requestId"), { retry_after: 60 }), 429) as never;
      }
      const r = await lookupGuests(c.env.DB, app_id, ids, display_names, resolveIssuer(c.env, c.req.url));
      return c.json({ guest_profiles: r.guests, not_found: r.not_found }, 200);
    },
    badBody,
  );

  app.openapi(getRoute_, async (c) => {
    const { app_id, guest_profile_id } = c.req.valid("param");
    const who = await whoIs(c, deps, app_id, true);
    if (who instanceof Response) return who as never;
    const g = await getGuest(c.env.DB, app_id, guest_profile_id);
    if (!g) return c.json(errorBody("not_found", "找不到這筆非會員資料", c.get("requestId")), 404) as never;
    return c.json(toProfile(g), 200);
  });

  app.openapi(
    putRoute_,
    async (c) => {
      const { app_id, guest_profile_id } = c.req.valid("param");
      const who = await whoIs(c, deps, app_id, false);
      if (who instanceof Response) return who as never;
      if (who.kind !== "admin") return c.json(errorBody("forbidden", "需要超級管理員", c.get("requestId")), 403) as never;
      const now = deps.now();
      const g = await getGuest(c.env.DB, app_id, guest_profile_id);
      if (!g) return c.json(errorBody("not_found", "找不到這筆非會員資料", c.get("requestId")), 404) as never;
      const v = await validateGuest(c.env.DB, c.req.valid("json") as Record<string, unknown>, now, false);
      if (!v.ok) return invalid(c, v) as never;
      if (!v.sent.length) return c.json(errorBody("invalid_field", "請至少送一個要修改的欄位", c.get("requestId"), { reason: "empty" }), 422) as never;
      if (g.merged_into && v.sent.some((k) => k !== "display_name")) return c.json(errorBody("already_merged", "這筆資料已經綁定會員，只能改名字", c.get("requestId"), { member_id: g.merged_into }), 409) as never;
      if (v.values.display_name !== undefined) {
        const dup = await guestByName(c.env.DB, app_id, v.values.display_name);
        if (dup && dup.id !== g.id) return c.json(errorBody("duplicate_name", "這個名字已經有人用了", c.get("requestId"), { guest_profile_id: dup.id }), 409) as never;
      }
      try {
        await c.env.DB.batch([updateGuestStatement(c.env.DB, app_id, g.id, v.values, v.sent, now), audit(c, deps, who, "guest_profile.update", g.id, { fields: v.sent.join(",") })]);
      } catch {
        return c.json(errorBody("duplicate_name", "這個名字已經有人用了", c.get("requestId")), 409) as never;
      }
      if (v.values.job_title?.length) await recordTerms(c.env.DB, "job_title", v.values.job_title, now);
      return c.json(toProfile((await getGuest(c.env.DB, app_id, g.id))!), 200);
    },
    badBody,
  );

  app.openapi(deleteRoute_, async (c) => {
    const { app_id, guest_profile_id } = c.req.valid("param");
    const who = await whoIs(c, deps, app_id, false);
    if (who instanceof Response) return who as never;
    if (who.kind !== "admin") return c.json(errorBody("forbidden", "需要超級管理員", c.get("requestId")), 403) as never;
    const g = await getGuest(c.env.DB, app_id, guest_profile_id);
    if (!g) return c.json(errorBody("not_found", "找不到這筆非會員資料", c.get("requestId")), 404) as never;
    await c.env.DB.batch([c.env.DB.prepare("DELETE FROM guest_profiles WHERE app_id = ? AND id = ?").bind(app_id, g.id), audit(c, deps, who, "guest_profile.delete", g.id)]);
    return c.json({ deleted: true as const }, 200);
  });

  app.openapi(
    mergeRoute_,
    async (c) => {
      const { app_id, guest_profile_id } = c.req.valid("param");
      const who = await whoIs(c, deps, app_id, false);
      if (who instanceof Response) return who as never;
      if (who.kind !== "admin") return c.json(errorBody("forbidden", "需要超級管理員", c.get("requestId")), 403) as never;
      const rid = c.get("requestId");
      const now = deps.now();
      const db = c.env.DB;
      const { member_id, take_from_guest } = c.req.valid("json");
      const unknown = take_from_guest.filter((k) => !(MERGE_FIELDS as readonly string[]).includes(k));
      if (unknown.length) return c.json(errorBody("invalid_field", "不認得的欄位", rid, { field_key: "take_from_guest", reason: "unknown_field", fields: unknown }), 422) as never;
      const take = [...new Set(take_from_guest)] as (typeof MERGE_FIELDS)[number][];
      const g = await getGuest(db, app_id, guest_profile_id);
      if (!g) return c.json(errorBody("not_found", "找不到這筆非會員資料", rid), 404) as never;
      if (g.merged_into) return c.json(errorBody("already_merged", "這筆資料已經綁定會員", rid, { member_id: g.merged_into }), 409) as never;
      const target = await getMember(db, member_id);
      if (!target || target.status !== "active") return c.json(errorBody("not_found", "找不到這位會員", rid), 404) as never;
      const p = toProfile(g);
      if (take.includes("join_date") && p.join_date && !/^\d{4}-\d{2}-\d{2}$/.test(p.join_date))
        return c.json(errorBody("invalid_field", "加入日期只有年份，會員的加入日期需要完整日期；請先補齊日期，或不要帶這個欄位", rid, { field_key: "join_date", reason: "year_only" }), 422) as never;
      const ctx = { appId: app_id, requestId: rid, now };
      const w = { memberId: member_id, actorId: who.memberId, appId: app_id, requestId: rid, now };
      const stmts: D1PreparedStatement[] = [];
      for (const k of take) {
        if (k === "legal_name") stmts.push(...writeFieldStatements(db, "legal_name", p.legal_name, w));
        else if (k === "job_title") stmts.push(...writeFieldStatements(db, "job_title", p.job_title, w));
        else if (k === "non_amway") stmts.push(db.prepare("UPDATE members SET amway_enabled = ?, updated_at = ? WHERE id = ?").bind(p.non_amway ? 0 : 1, taipeiIso(now), member_id));
        else stmts.push(...(await staffAdjustStatements(db, member_id, k, (p as Record<string, unknown>)[k] as string | null, who.memberId, ctx)));
      }
      stmts.push(markMergedStatement(db, app_id, g.id, member_id, now));
      stmts.push(audit(c, deps, who, "guest_profile.merge", g.id, { member_id, fields: take.join(",") }));
      await db.batch(stmts); // one transaction: the member's data and the merged mark together
      if (p.job_title?.length && take.includes("job_title")) await recordTerms(db, "job_title", p.job_title, now);
      const changed = take.filter((k) => k !== "non_amway");
      if (changed.length) await notifyProfileChanged(c, deps, member_id, changed);
      const member = (await assistProfiles(db, [member_id])).get(member_id) ?? null;
      return c.json({ guest_profile_id: g.id, member_id, taken: take, member }, 200);
    },
    badBody,
  );

  app.openapi(
    importRoute_,
    async (c) => {
      const { app_id } = c.req.valid("param");
      const who = await whoIs(c, deps, app_id, false);
      if (who instanceof Response) return who as never;
      if (who.kind !== "admin") return c.json(errorBody("forbidden", "需要超級管理員", c.get("requestId")), 403) as never;
      const now = deps.now();
      const db = c.env.DB;
      const { items } = c.req.valid("json");
      const results: { index: number; guest_profile_id: string; created: boolean }[] = [];
      const failed: { index: number; display_name: string | null; field_key: string; reason: string; message: string }[] = [];
      const titles = new Set<string>();
      const seen = new Map<string, GuestRow | { id: string; merged_into: null }>();
      let created = 0;
      let updated = 0;
      for (let i = 0; i < items.length; i++) {
        const item = items[i] as Record<string, unknown>;
        const name = typeof item.display_name === "string" ? item.display_name : null;
        const extra = Object.keys(item).filter((k) => !(Fields.shape as Record<string, unknown>)[k]);
        if (extra.length) {
          failed.push({ index: i, display_name: name, field_key: extra[0]!, reason: "unknown_field", message: "不認得的欄位" });
          continue;
        }
        const v = await validateGuest(db, item, now, true);
        if (!v.ok) {
          failed.push({ index: i, display_name: name, field_key: v.field_key, reason: v.reason, message: v.message });
          continue;
        }
        const key = v.values.display_name!;
        const existing = seen.get(key.normalize("NFKC").toLowerCase()) ?? (await guestByName(db, app_id, key));
        if (existing?.merged_into) {
          failed.push({ index: i, display_name: name, field_key: "display_name", reason: "already_merged", message: "這筆資料已經綁定會員，不能更新" });
          continue;
        }
        if (existing) {
          const sent = v.sent.filter((k) => k !== "display_name");
          if (sent.length) await updateGuestStatement(db, app_id, existing.id, v.values, sent, now).run();
          results.push({ index: i, guest_profile_id: existing.id, created: false });
          updated++;
        } else {
          const { id, stmt } = insertGuestStatement(db, app_id, v.values, now);
          await stmt.run();
          seen.set(key.normalize("NFKC").toLowerCase(), { id, merged_into: null });
          results.push({ index: i, guest_profile_id: id, created: true });
          created++;
        }
        for (const t of v.values.job_title ?? []) titles.add(t);
      }
      if (titles.size) await recordTerms(db, "job_title", [...titles], now);
      await audit(c, deps, who, "guest_profile.import", app_id, { created: String(created), updated: String(updated), failed: String(failed.length) }).run();
      return c.json({ results, failed, created, updated }, 200);
    },
    badBody,
  );
}
