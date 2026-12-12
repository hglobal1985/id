// 白金以上自動看到自己的團隊（杜杜龍 2026-12-12，ADR 0060）：team/me、team/members。
// 用呼叫者本人在 App 內登入的會員 token，資格全由中央判斷；只能查看，代改仍只有協助窗口（assist）可以做。
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { AppBindings } from "../env";
import type { Deps } from "../deps";
import { errorBody, json, err } from "../errors";
import { missingScope } from "./auth";
import { getMember } from "../db/identity";
import { getApp } from "../db/apps";
import { auditOnce, auditStatement } from "../db/audit";
import { rolesOf } from "../db/staff";
import { decodeJoinCursor, encodeJoinCursor } from "../db/staff-directory";
import { assistProfiles } from "../db/assist";
import { RELATED_MAX, TEAM_TYPES, relatedTo, teamGroups, teamMemberIds, teamOf } from "../db/team";

const Any = z.record(z.string(), z.unknown());
const security = [{ bearer: [] }];
const TEAM_HELP =
  "A member is a leader when their own reviewed rank (or the reviewed rank of their registered spouse on the couple list: both spouses count) is Platinum or higher on the rank ladder (rank.options order from the code `Platinum` upward), Amway area on. " +
  "Their team = the other active members whose 上手白金 (upline_platinum), 上手鑽石 (upline_diamond) or 會後會小組白金領導人 (after_meeting_group) text equals one of the leader's names: display name, legal name, the spouse's names, or the couple's display (王小明&李小美). Compared like the assist groups (spaces, case and full/half width ignored, merged spellings applied). View only: nothing can be changed through these URLs. ";

const AS_HELP =
  " 超級管理員代看（檢視身份）: with `as_member_id=<member_id>` a 超級管理員 gets exactly what that member would get calling it themself (same eligibility, groups, paging, fields and relations; a member who is not a leader gives the same answer they would get). Only a super_admin may send it (else 403); not a member id → 422; unknown or inactive member → 404. Read only. Every such look is audited (who, whom, App, count); the member is not notified.";
const AsMember = z.string().max(64).optional().openapi({ description: "超級管理員 only: answer as this member (view only, audited)." });

const meRoute = createRoute({
  method: "get",
  path: "/v1/eligibility/team/me",
  tags: ["eligibility"],
  summary: "Is the caller a leader (Platinum or higher) who may see their own team, and which groups make it up?",
  description: TEAM_HELP + "Returns `{is_leader, groups: [{type, value, count}], member_count}`: `value` = the name the members wrote (the group's label), `count` = members in that group, `member_count` = distinct members in the whole team (the caller is never counted). Anyone may call it (not a leader: `is_leader: false`, no groups)." + AS_HELP,
  security,
  request: { query: z.object({ as_member_id: AsMember }) },
  responses: { 200: { description: "Caller's team status", content: json(Any) }, 401: err("unauthenticated"), 403: err("forbidden"), 404: err("not_found"), 422: err("invalid_field") },
});

const membersRoute = createRoute({
  method: "get",
  path: "/v1/eligibility/team/members",
  tags: ["eligibility"],
  summary: "The caller's team members (paged), with the same fields as assist/members plus how each one belongs.",
  description:
    TEAM_HELP +
    "Ordered by when the member joined the central system (`order=newest` default, or `oldest`), paged with `limit` (default 20, at most 50) and `cursor`. Optional `type`+`value` limit to one group of GET /v1/eligibility/team/me (a group that is not the caller's is 403); `q` (1–30 characters) searches the display name. " +
    "Each member has exactly the fields of GET /v1/eligibility/assist/members (no email, phone or member number) plus `relation` (the first of upline_platinum, upline_diamond, after_meeting_group that put them in the team) and `relations` (all of them). Not a leader → 403. The calling App must have `display_name` ticked in the back office (else 403 field_not_allowed)." + AS_HELP,
  security,
  request: {
    query: z.object({
      as_member_id: AsMember,
      type: z.enum(TEAM_TYPES).optional(),
      value: z.string().max(80).optional(),
      q: z.string().max(60).optional(),
      order: z.enum(["newest", "oldest"]).optional(),
      limit: z.coerce.number().int().min(1).max(50).optional(),
      cursor: z.string().max(300).optional(),
    }),
  },
  responses: { 200: { description: "Members and next_cursor", content: json(Any) }, 401: err("unauthenticated"), 403: err("forbidden / field_not_allowed"), 404: err("not_found"), 422: err("invalid_field") },
});

const relatedRoute = createRoute({
  method: "post",
  path: "/v1/eligibility/team/related",
  tags: ["eligibility"],
  summary: "Are these members the caller's upline or downline? Relations only, no personal data. Any rank.",
  description:
    "Body `{member_ids: [...]}` (1–100). Returns `{related: [{member_id, relation}]}` in the order asked (repeats removed): relation is that member seen from the caller: `upline` (the caller's 上手白金, 上手鑽石 or 會後會小組白金領導人 text equals that member's name), `downline` (that member's text equals the caller's name), `both`, or `none`. " +
    "A name = display name, legal name, the spouse's names or the couple's display; compared like GET /v1/eligibility/team/me (spaces, case and full/half width ignored, merged spellings applied; 無 and 不固定 never match). A couple is one unit: when one spouse qualifies, so does the other. Not limited to Platinum. The caller, the caller's own spouse, unknown or inactive members and members who wrote no upline are `none` (never an error, so nothing is revealed about whether an id exists). Audited (caller, App, count).",
  security,
  request: { body: { required: true, content: json(z.object({ member_ids: z.array(z.string().max(64)).min(1).max(RELATED_MAX) }).strict()) } },
  responses: { 200: { description: "Relations", content: json(z.object({ related: z.array(z.object({ member_id: z.string(), relation: z.enum(["upline", "downline", "both", "none"]) })) })) }, 401: err("unauthenticated"), 403: err("forbidden"), 422: err("invalid_field") },
});

type Ctx = Context<AppBindings>;

export function registerAppTeamRoutes(app: OpenAPIHono<AppBindings>, deps: Deps) {
  async function who(c: Ctx, action: string, needName: boolean) {
    const db = c.env.DB;
    const auth = c.get("auth");
    const rid = c.get("requestId");
    const refuse = async (reason: string, message: string) => {
      await auditOnce(db, { actorType: "member", actorId: auth.memberId, action, result: "denied", appId: auth.appId ?? null, requestId: rid, detail: { reason } }, deps.now());
      return c.json(errorBody("forbidden", message, rid), 403);
    };
    if (!auth.appId) return { res: await refuse("not_an_app", "只有 App 內登入的會員可以使用") };
    const me = await getMember(db, auth.memberId);
    if (!me || me.status !== "active") return { res: await refuse("inactive", "帳號不可用") };
    if (needName) {
      const entry = await getApp(db, auth.appId, deps.now());
      if (!entry || !entry.member_data_fields.includes("display_name")) return { res: c.json(errorBody("field_not_allowed", "這款 App 沒有獲得使用會員顯示名稱的授權", rid, { fields: ["display_name"] }), 403) };
    }
    return { auth, rid, db, refuse };
  }

  /** 超級管理員代看：回要當成「呼叫者」的會員編號；沒帶 as_member_id 就是本人。 */
  async function subjectOf(c: Ctx, w: { auth: { memberId: string }; rid: string; db: D1Database; refuse: (reason: string, message: string) => Promise<Response> }, as: string | undefined): Promise<{ id: string; viewAs: boolean } | { res: Response }> {
    if (as === undefined) return { id: w.auth.memberId, viewAs: false };
    if (!(await rolesOf(w.db, w.auth.memberId)).includes("super_admin")) return { res: await w.refuse("view_as_not_super_admin", "只有超級管理員可以代看其他會員的團隊") };
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(as)) return { res: c.json(errorBody("invalid_field", "as_member_id 格式不正確", w.rid, { field_key: "as_member_id", reason: "format" }), 422) };
    const m = await getMember(w.db, as);
    if (!m || m.status !== "active") return { res: c.json(errorBody("not_found", "找不到這位會員", w.rid), 404) };
    return { id: m.id, viewAs: true };
  }
  const auditViewAs = (c: Ctx, w: { auth: { memberId: string; appId?: string | null }; rid: string; db: D1Database }, action: string, target: string, count: number) =>
    auditStatement(w.db, { actorType: "member", actorId: w.auth.memberId, action, targetType: "member", targetId: target, result: "success", appId: w.auth.appId ?? null, requestId: w.rid, detail: { count } }, deps.now()).run();

  app.openapi(meRoute, async (c) => {
    const denied = missingScope(c, ["amway.read"]);
    if (denied) return denied as never;
    c.header("cache-control", "no-store");
    const w = await who(c, "team.me", false);
    if ("res" in w) return w.res as never;
    const sub = await subjectOf(c, w, c.req.valid("query").as_member_id);
    if ("res" in sub) return sub.res as never;
    const team = await teamOf(w.db, sub.id);
    const g = await teamGroups(w.db, team, sub.id);
    if (sub.viewAs) await auditViewAs(c, w, "team.me.view_as", sub.id, g.member_count);
    return c.json({ is_leader: team.is_leader, groups: g.groups, member_count: g.member_count }, 200);
  });

  app.openapi(membersRoute, async (c) => {
    const denied = missingScope(c, ["amway.read"]);
    if (denied) return denied as never;
    c.header("cache-control", "no-store");
    const w = await who(c, "team.members", true);
    if ("res" in w) return w.res as never;
    const q = c.req.valid("query");
    const sub = await subjectOf(c, w, q.as_member_id);
    if ("res" in sub) return sub.res as never;
    const team = await teamOf(w.db, sub.id);
    if (!team.is_leader) return (await w.refuse("not_a_leader", "獎銜白金以上才能查看自己的團隊")) as never;
    const bad = (field_key: string, reason: string, message: string) => c.json(errorBody("invalid_field", message, w.rid, { field_key, reason }), 422) as never;
    const needle = (q.q ?? "").normalize("NFC").trim();
    if (needle && [...needle].length > 30) return bad("q", "length", "請輸入 1 到 30 個字搜尋");
    if (!!q.type !== !!q.value?.trim()) return bad("type", "pair", "type 與 value 要一起送");
    const cursor = q.cursor ? decodeJoinCursor(q.cursor) : null;
    if (q.cursor && !cursor) return bad("cursor", "format", "cursor 不正確");
    const r = await teamMemberIds(w.db, team, sub.id, { filter: q.type ? { type: q.type, value: q.value!.normalize("NFC").trim() } : null, q: needle, order: q.order ?? "newest", limit: q.limit ?? 20, cursor });
    if (r === "forbidden") return c.json(errorBody("forbidden", "這不是您的團隊", w.rid), 403) as never;
    const profiles = await assistProfiles(w.db, r.ids);
    if (sub.viewAs) await auditViewAs(c, w, "team.members.view_as", sub.id, r.ids.length);
    else await auditOnce(w.db, { actorType: "member", actorId: w.auth.memberId, action: "team.members", result: "success", appId: w.auth.appId, requestId: w.rid, detail: { count: r.ids.length } }, deps.now());
    const members = r.ids.flatMap((id) => {
      const p = profiles.get(id);
      const rel = r.relations.get(id) ?? [];
      return p ? [{ ...p, relation: rel[0] ?? null, relations: rel }] : [];
    });
    return c.json({ members, next_cursor: r.next ? encodeJoinCursor(r.next) : null }, 200);
  });

  app.openapi(
    relatedRoute,
    async (c) => {
      const denied = missingScope(c, ["amway.read"]);
      if (denied) return denied as never;
      c.header("cache-control", "no-store");
      const w = await who(c, "team.related", false);
      if ("res" in w) return w.res as never;
      const ids = [...new Set(c.req.valid("json").member_ids)];
      const r = await relatedTo(w.db, w.auth.memberId, ids);
      await auditOnce(w.db, { actorType: "member", actorId: w.auth.memberId, action: "team.related", result: "success", appId: w.auth.appId, requestId: w.rid, detail: { count: ids.length } }, deps.now());
      return c.json({ related: ids.map((id) => ({ member_id: id, relation: r.get(id) ?? ("none" as const) })) }, 200);
    },
    (r, c) => {
      if (r.success) return;
      return c.json(errorBody("invalid_field", "member_ids 要 1 到 100 個會員編號", c.get("requestId"), { field_key: "member_ids", reason: "format" }), 422) as never;
    },
  );
}
