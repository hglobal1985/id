// GET /v1/eligibility/staff and PUT /v1/eligibility/staff/{member_id} (ADR 0033).
// An App lets the person who may manage positions (the same permission as the back office: `staff.manage`) look up members and give or
// remove the general positions (審核員、會長、課務、音控、票務、活動). 超級管理員 and 總部秘書 can only be set in the back office, extra
// permissions are not touched here. Everything is checked on the server; the App only displays.
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import type { AppBindings } from "../env";
import type { Deps } from "../deps";
import { ErrorBodySchema, errorBody } from "../errors";
import { missingScope } from "./auth";
import { grantsOfMember, listStaff, rolesOf, setRoles } from "../db/staff";
import { ROLE_LABELS, can, grantsOf, type Role } from "../admin/roles";
import { APP_ASSIGNABLE_ROLES, isAppAssignable, planAssignment } from "../admin/assign";
import { memberBriefs } from "../db/member-bulk";
import { getMember } from "../db/identity";
import { getApp } from "../db/apps";
import { auditOnce, auditStatement } from "../db/audit";
import { decodeJoinCursor, encodeJoinCursor, pageActiveMembers } from "../db/staff-directory";

const json = <T extends z.ZodType>(schema: T) => ({ "application/json": { schema } });
const err = (d: string) => ({ description: d, content: json(ErrorBodySchema) });
const Any = z.record(z.string(), z.unknown());
const SEARCH_LIMIT = 20;
const STAFF_LIMIT = 200;

const listRoute = createRoute({
  method: "get",
  path: "/v1/eligibility/staff",
  tags: ["eligibility"],
  summary: "Members with positions, or (with q) a name search among active members, for the person who may manage positions. The caller's own member token; never a service token.",
  description:
    "Who may call: a member signed in to an App who holds the permission `staff.manage` (today the 超級管理員; the same rule as the back office). Anyone else gets 403. " +
    "Modes: (1) no `q`, no `scope`: every member who has a position (at most 200, not paged). (2) `scope=all` without `q`: every active member. (3) `q` (1–30 characters): active members whose display name contains it, whether or not they have a position. " +
    "Modes 2 and 3 are paged: `limit` (default 20, at most 50) and `cursor` (the `next_cursor` of the previous page; null = last page). All modes are ordered by when the member joined the central system: `order=newest` (default) or `oldest`. " +
    "Returns the member_id, the display name, `joined_at` (ISO 8601 +08:00), the `education_center` (text, or null when empty or Amway is off) and the positions; no email, phone, member number or other Amway field. The calling App must have `display_name` ticked for it in the back office (ADR 0022). Every call is audited (caller, App, count; never the search text or names).",
  security: [{ bearer: [] }],
  request: {
    query: z.object({
      q: z.string().max(60).optional(),
      scope: z.enum(["positions", "all"]).optional().openapi({ description: "Without q: `positions` (default) = members with a position; `all` = every active member (paged)." }),
      order: z.enum(["newest", "oldest"]).optional().openapi({ description: "By joining time; default newest." }),
      limit: z.coerce.number().int().min(1).max(50).optional().openapi({ description: "Page size for `scope=all` and for `q` (default 20, at most 50)." }),
      cursor: z.string().max(300).optional().openapi({ description: "`next_cursor` of the previous page." }),
    }),
  },
  responses: { 200: { description: "Members and next_cursor", content: json(Any) }, 401: err("unauthenticated"), 403: err("forbidden / field_not_allowed"), 422: err("invalid_field (q length, or a bad cursor)") },
});

const putRoute = createRoute({
  method: "put",
  path: "/v1/eligibility/staff/{member_id}",
  tags: ["eligibility"],
  summary: "Set which general positions a member has (審核員、會長、課務、音控、票務、活動). Same permission as the list.",
  description:
    "`roles` is the complete list of assignable positions the member should have afterwards (an empty list removes them all). Positions an App may not touch (超級管理員、總部秘書) and the member's extra permissions stay exactly as they are; a role outside the assignable list is 422. " +
    "A caller can only hand out positions whose permissions the caller holds (403). Only active members can be changed (404 otherwise). Every change is audited with the App; the 200 shows the member's positions afterwards and `changed`.",
  security: [{ bearer: [] }],
  request: {
    params: z.object({ member_id: z.string().max(64) }),
    body: { required: true, content: json(z.object({ roles: z.array(z.string().max(20)).max(20) })) },
  },
  responses: { 200: { description: "Saved", content: json(Any) }, 401: err("unauthenticated"), 403: err("forbidden / field_not_allowed"), 404: err("not_found"), 422: err("invalid_field") },
});

const labelled = (roles: readonly Role[]) => roles.map((r) => ({ role: r, label: ROLE_LABELS[r], assignable: isAppAssignable(r) }));
const likeEscape = (s: string) => s.replace(/[\\%_]/g, (m) => "\\" + m);

export function registerAppStaffRoutes(app: OpenAPIHono<AppBindings>, deps: Deps) {
  /** Who is calling; null + a response when refused. */
  async function managerOf(c: Parameters<Parameters<typeof app.openapi>[1]>[0], action: string) {
    const db = c.env.DB;
    const auth = c.get("auth");
    const rid = c.get("requestId");
    const refuse = async (code: string, message: string) => {
      const entry = { actorType: "member" as const, actorId: auth.memberId, action, result: "denied" as const, appId: auth.appId ?? null, requestId: rid, detail: { reason: code } };
      // A refused look at the list (the App asks on every screen) is recorded once an hour; a refused change always.
      await (action === "app_staff.list" ? auditOnce(db, entry, deps.now()) : auditStatement(db, entry, deps.now()).run());
      return c.json(errorBody("forbidden", message, rid), 403);
    };
    if (!auth.appId) return { res: await refuse("not_an_app", "只有 App 內登入的會員可以使用") };
    const [roles, grants, entry] = await Promise.all([rolesOf(db, auth.memberId), grantsOfMember(db, auth.memberId), getApp(db, auth.appId, deps.now())]);
    if (!can(roles, "staff.manage", grants)) return { res: await refuse("no_permission", "需要「指派職務與權限」的權限") };
    // Member data is only used within what the owner ticked for this App (ADR 0022).
    if (!entry || !entry.member_data_fields.includes("display_name")) {
      return { res: c.json(errorBody("field_not_allowed", "這款 App 沒有獲得使用會員顯示名稱的授權", rid, { fields: ["display_name"] }), 403) };
    }
    return { auth, rid, db, mine: grantsOf(roles, grants) };
  }

  app.openapi(listRoute, async (c) => {
    const denied = missingScope(c, ["amway.read"]);
    if (denied) return denied as never;
    c.header("cache-control", "no-store");
    const m = await managerOf(c, "app_staff.list");
    if ("res" in m) return m.res as never;
    const query = c.req.valid("query");
    const q = query.q?.normalize("NFC").trim();
    const order = query.order ?? "newest";
    const limit = query.limit ?? SEARCH_LIMIT;
    const paged = (q !== undefined && q !== "") || query.scope === "all";
    let ids: string[];
    let next: string | null = null;
    if (paged && q !== undefined && q !== "" && ([...q].length < 1 || [...q].length > 30)) return c.json(errorBody("invalid_field", "請輸入 1 到 30 個字搜尋", m.rid, { field_key: "q", reason: "length" }), 422) as never;
    const cursor = paged && query.cursor ? decodeJoinCursor(query.cursor) : null;
    if (paged && query.cursor && !cursor) return c.json(errorBody("invalid_field", "cursor 不正確", m.rid, { field_key: "cursor", reason: "format" }), 422) as never;
    // The positions and the page of members are read at the same time.
    const [staff, page] = await Promise.all([listStaff(m.db), paged ? pageActiveMembers(m.db, { like: q ? `%${likeEscape(q)}%` : null, order, limit, cursor }) : null]);
    const rolesById = new Map(staff.map((s) => [s.member_id, s.roles]));
    if (!page) {
      ids = staff.filter((s) => s.roles.length > 0).map((s) => s.member_id).slice(0, STAFF_LIMIT);
    } else {
      ids = page.ids;
      next = page.next ? encodeJoinCursor(page.next) : null;
    }
    const briefs = await memberBriefs(m.db, ids);
    const rows = ids
      .filter((id) => briefs.get(id)?.member?.status === "active")
      .map((id) => {
        const b = briefs.get(id);
        const center = b?.member?.amway_enabled === 1 ? b.amway.get("education_center")?.value : null;
        return {
          member_id: id,
          display_name: b?.display_name ?? null,
          joined_at: b?.member?.created_at ?? null,
          education_center: typeof center === "string" && center.trim() ? center.trim() : null,
          roles: labelled(rolesById.get(id) ?? []),
        };
      });
    // Paged modes keep the database order (joining time, then id); the positions list is ordered the same way here.
    const sign = order === "newest" ? -1 : 1;
    const members = paged ? rows : rows.sort((a, b) => sign * (((a.joined_at ?? "") < (b.joined_at ?? "") ? -1 : (a.joined_at ?? "") > (b.joined_at ?? "") ? 1 : 0) || (a.member_id < b.member_id ? -1 : 1)));
    await auditOnce(m.db, { actorType: "member", actorId: m.auth.memberId, action: "app_staff.list", result: "success", appId: m.auth.appId, requestId: m.rid, detail: { count: members.length, mode: q ? "search" : query.scope === "all" ? "all" : "staff" } }, deps.now());
    return c.json({ assignable_roles: APP_ASSIGNABLE_ROLES.map((r) => ({ role: r, label: ROLE_LABELS[r] })), members, next_cursor: next }, 200);
  });

  app.openapi(putRoute, async (c) => {
    const denied = missingScope(c, ["amway.read"]);
    if (denied) return denied as never;
    c.header("cache-control", "no-store");
    const m = await managerOf(c, "app_staff.set");
    if ("res" in m) return m.res as never;
    const { member_id } = c.req.valid("param");
    const { roles: wanted } = c.req.valid("json") as { roles: string[] };
    const bad = wanted.filter((r) => !isAppAssignable(r));
    if (bad.length) return c.json(errorBody("invalid_field", "這些職務不能在 App 內指派", m.rid, { field_key: "roles", reason: "not_assignable", roles: bad }), 422) as never;
    const target = await getMember(m.db, member_id);
    if (!target || target.status !== "active") return c.json(errorBody("not_found", "找不到這位會員", m.rid), 404) as never;
    const [current, grants] = await Promise.all([rolesOf(m.db, member_id), grantsOfMember(m.db, member_id)]);
    const plan = planAssignment(current, wanted.filter(isAppAssignable), m.mine);
    if (!plan.ok) return c.json(errorBody("forbidden", "不能給出自己沒有的權限", m.rid, { role: plan.role }), 403) as never;
    if (plan.changed) {
      const ok = await setRoles(m.db, member_id, plan.roles, grants, m.auth.memberId, m.rid, deps.now(), m.auth.appId!);
      if (!ok) return c.json(errorBody("invalid_field", "至少要保留一位超級管理員", m.rid, { field_key: "roles", reason: "last_super_admin" }), 422) as never;
    }
    return c.json({ member_id, roles: labelled(plan.roles), changed: plan.changed }, 200);
  });
}
