// 會員資料協助窗口（杜杜龍 2026-12-08）：assist/groups、assist/helpers、assist/me、assist/members。
// 全部用呼叫者本人的會員 token（App 內登入），權限在後端判斷：
//   · 指定窗口、合併群組寫法：只有超級管理員。
//   · 看自己的窗口範圍與負責的會員：任何窗口（中心已審核的審核員、被指定的人、超級管理員、總部秘書）。
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { AppBindings } from "../env";
import type { Deps } from "../deps";
import { ErrorBodySchema, errorBody } from "../errors";
import { missingScope } from "./auth";
import { rolesOf } from "../db/staff";
import { getMember } from "../db/identity";
import { getApp } from "../db/apps";
import { auditOnce, auditStatement } from "../db/audit";
import { decodeJoinCursor, encodeJoinCursor } from "../db/staff-directory";
import { GROUP_TYPES, SCOPE_TYPES, type GroupType, type ScopeType } from "../assist/rules";
import { assistMemberIds, assistProfiles, callerScopes, listGroups, listHelpers, removeAlias, saveAlias, setScopes } from "../db/assist";
import { memberBriefs } from "../db/member-bulk";

const json = <T extends z.ZodType>(schema: T) => ({ "application/json": { schema } });
const err = (d: string) => ({ description: d, content: json(ErrorBodySchema) });
const Any = z.record(z.string(), z.unknown());
const security = [{ bearer: [] }];
const GroupTypeSchema = z.enum(GROUP_TYPES).openapi({ description: "center = 地區教育中心；upline_diamond = 上手鑽石；upline_platinum = 上手白金；after_meeting_group = 會後會小組白金領導人" });

const encodeGroupCursor = (c: { count: number; norm: string }) => btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify([c.count, c.norm])))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function decodeGroupCursor(s: string): { count: number; norm: string } | null {
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    const [count, norm] = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)))) as unknown[];
    return typeof count === "number" && typeof norm === "string" ? { count, norm } : null;
  } catch {
    return null;
  }
}

const groupsRoute = createRoute({
  method: "get",
  path: "/v1/eligibility/assist/groups",
  tags: ["eligibility"],
  summary: "List the groups of one type (center / upline_diamond / upline_platinum / after_meeting_group) with their member counts, spellings merged. Super admin only.",
  description:
    "Groups are the distinct values members wrote in that Amway field, compared without spaces, case and full/half width, and with the merges set by PUT /v1/eligibility/assist/groups/alias applied. Empty, 無 and 不固定 are not groups. `aliases` are the other spellings in the group. Ordered by member count (largest first), paged with `limit` (default 30, at most 100) and `cursor`. `q` filters by name (1–30 characters). Member names are never returned here.",
  security,
  request: {
    query: z.object({
      type: GroupTypeSchema,
      q: z.string().max(60).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
      cursor: z.string().max(300).optional(),
    }),
  },
  responses: { 200: { description: "Groups", content: json(Any) }, 401: err("unauthenticated"), 403: err("forbidden"), 422: err("invalid_field") },
});

const aliasRoute = createRoute({
  method: "put",
  path: "/v1/eligibility/assist/groups/alias",
  tags: ["eligibility"],
  summary: "Merge several spellings of a group into one (action=merge), or take merged spellings apart again (action=split). Super admin only.",
  description:
    "`merge`: every spelling in `from` becomes part of the group named `to` (others already merged into those spellings follow). `split`: each spelling in `from` is un-merged; with `to` given, everything merged into that group is un-merged. The members' own entries are never changed. Returns how many merge rows changed.",
  security,
  request: {
    body: {
      required: true,
      content: json(
        z
          .object({
            type: GroupTypeSchema,
            action: z.enum(["merge", "split"]),
            from: z.array(z.string().min(1).max(50)).max(50),
            to: z.string().min(1).max(50).optional(),
          })
          .strict(),
      ),
    },
  },
  responses: { 200: { description: "Saved", content: json(Any) }, 401: err("unauthenticated"), 403: err("forbidden"), 422: err("invalid_field") },
});

const helpersRoute = createRoute({
  method: "get",
  path: "/v1/eligibility/assist/helpers",
  tags: ["eligibility"],
  summary: "List the helpers (協助窗口) and their scopes. Super admin only.",
  description: "A helper is a member with at least one scope. Scopes come from two sources: `auto` (a 審核員 whose own regional center is approved automatically helps that center) and `assigned` (given by the super admin below). Returns member_id and display name only, no email, phone or other data.",
  security,
  responses: { 200: { description: "Helpers", content: json(Any) }, 401: err("unauthenticated"), 403: err("forbidden") },
});

const setHelperRoute = createRoute({
  method: "put",
  path: "/v1/eligibility/assist/helpers/{member_id}",
  tags: ["eligibility"],
  summary: "Replace the assigned scopes of one helper (an empty list removes the assignment). Super admin only.",
  description:
    "`scopes` is the complete list: `{type, value}` where `type` is center / upline_diamond / upline_platinum / after_meeting_group (value = the group's name; spellings merged by assist/groups/alias count as the same) or `member` (value = a member_id). Only active members can be helpers (404 otherwise). A 審核員's automatic scope for their own approved center is not stored and stays. A helper can never change their own data through this (only through the member's own pages).",
  security,
  request: {
    params: z.object({ member_id: z.string().max(64) }),
    body: { required: true, content: json(z.object({ scopes: z.array(z.object({ type: z.enum(SCOPE_TYPES), value: z.string().min(1).max(80) }).strict()).max(100) }).strict()) },
  },
  responses: { 200: { description: "Saved", content: json(Any) }, 401: err("unauthenticated"), 403: err("forbidden"), 404: err("not_found"), 422: err("invalid_field") },
});

const meRoute = createRoute({
  method: "get",
  path: "/v1/eligibility/assist/me",
  tags: ["eligibility"],
  summary: "Is the caller a helper, and for which scopes?",
  description: "`is_helper` is true for 超級管理員 and 總部秘書 (`all: true`, every member) and for members with at least one scope. `scopes` lists `{type, value, source}`. Anyone may call it (a normal member gets `is_helper: false`).",
  security,
  responses: { 200: { description: "Caller's helper status", content: json(Any) }, 401: err("unauthenticated"), 403: err("forbidden") },
});

const membersRoute = createRoute({
  method: "get",
  path: "/v1/eligibility/assist/members",
  tags: ["eligibility"],
  summary: "The members the caller helps (paged), with the fields the helper may see.",
  description:
    "Ordered by when the member joined the central system (`order=newest` default, or `oldest`), paged with `limit` (default 20, at most 50) and `cursor`. Optional `scope_type`+`scope_value` limit to one of the caller's scopes (a scope the caller does not hold is 403; the administrators may use any group); `q` (1–30 characters) searches the display name. The caller themself is never listed. " +
    "Each member: member_id, display_name, legal_name, avatar_url, joined_at, education_center, rank, rank_label, education_system, upline_platinum, upline_diamond, after_meeting_group, join_date, job_title. No email, phone or member number. Amway fields are null when the member has the Amway area off. The calling App must have `display_name` ticked in the back office.",
  security,
  request: {
    query: z.object({
      scope_type: z.enum(SCOPE_TYPES).optional(),
      scope_value: z.string().max(80).optional(),
      q: z.string().max(60).optional(),
      order: z.enum(["newest", "oldest"]).optional(),
      limit: z.coerce.number().int().min(1).max(50).optional(),
      cursor: z.string().max(300).optional(),
    }),
  },
  responses: { 200: { description: "Members and next_cursor", content: json(Any) }, 401: err("unauthenticated"), 403: err("forbidden / field_not_allowed"), 422: err("invalid_field") },
});

type Ctx = Context<AppBindings>;

export function registerAppAssistRoutes(app: OpenAPIHono<AppBindings>, deps: Deps) {
  async function who(c: Ctx, action: string, o: { superOnly?: boolean; needName?: boolean; write?: boolean }) {
    const db = c.env.DB;
    const auth = c.get("auth");
    const rid = c.get("requestId");
    const refuse = async (reason: string, message: string) => {
      const entry = { actorType: "member" as const, actorId: auth.memberId, action, result: "denied" as const, appId: auth.appId ?? null, requestId: rid, detail: { reason } };
      // Refused changes are always recorded; a refused look (the App asks on every screen) once an hour.
      await (o.write ? auditStatement(db, entry, deps.now()).run() : auditOnce(db, entry, deps.now()));
      return c.json(errorBody("forbidden", message, rid), 403);
    };
    if (!auth.appId) return { res: await refuse("not_an_app", "只有 App 內登入的會員可以使用") };
    const me = await getMember(db, auth.memberId);
    if (!me || me.status !== "active") return { res: await refuse("inactive", "帳號不可用") };
    const roles = await rolesOf(db, auth.memberId);
    if (o.superOnly && !roles.includes("super_admin")) return { res: await refuse("no_permission", "只有超級管理員可以使用") };
    if (o.needName) {
      const entry = await getApp(db, auth.appId, deps.now());
      if (!entry || !entry.member_data_fields.includes("display_name")) return { res: c.json(errorBody("field_not_allowed", "這款 App 沒有獲得使用會員顯示名稱的授權", rid, { fields: ["display_name"] }), 403) };
    }
    return { auth, rid, db, roles };
  }
  const audit = (w: { auth: { memberId: string; appId?: string | null }; rid: string; db: D1Database }, action: string, detail: Record<string, string | number | boolean>) =>
    auditOnce(w.db, { actorType: "member", actorId: w.auth.memberId, action, result: "success", appId: w.auth.appId, requestId: w.rid, detail }, deps.now());

  app.openapi(groupsRoute, async (c) => {
    const denied = missingScope(c, ["amway.read"]);
    if (denied) return denied as never;
    c.header("cache-control", "no-store");
    const w = await who(c, "assist.groups", { superOnly: true });
    if ("res" in w) return w.res as never;
    const q = c.req.valid("query");
    const needle = (q.q ?? "").normalize("NFC").trim();
    if (needle && [...needle].length > 30) return c.json(errorBody("invalid_field", "請輸入 1 到 30 個字搜尋", w.rid, { field_key: "q", reason: "length" }), 422) as never;
    const after = q.cursor ? decodeGroupCursor(q.cursor) : null;
    if (q.cursor && !after) return c.json(errorBody("invalid_field", "cursor 不正確", w.rid, { field_key: "cursor", reason: "format" }), 422) as never;
    const r = await listGroups(w.db, q.type as GroupType, needle, q.limit ?? 30, after);
    await audit(w, "assist.groups", { type: q.type, count: r.groups.length });
    return c.json({ type: q.type, groups: r.groups.map((g) => ({ name: g.name, aliases: g.aliases, member_count: g.member_count })), next_cursor: r.next ? encodeGroupCursor(r.next) : null }, 200);
  });

  app.openapi(aliasRoute, async (c) => {
    const denied = missingScope(c, ["amway.read"]);
    if (denied) return denied as never;
    c.header("cache-control", "no-store");
    const w = await who(c, "assist.alias", { superOnly: true, write: true });
    if ("res" in w) return w.res as never;
    const b = c.req.valid("json");
    const bad = (reason: string, message: string) => c.json(errorBody("invalid_field", message, w.rid, { field_key: "to", reason }), 422) as never;
    let changed: number;
    if (b.action === "merge") {
      if (!b.to?.trim() || !b.from.length) return bad("required", "合併需要 from 與 to");
      changed = await saveAlias(w.db, b.type as GroupType, b.from, b.to, w.auth.memberId, deps.now());
    } else {
      if (!b.from.length && !b.to) return bad("required", "拆開需要 from 或 to");
      changed = await removeAlias(w.db, b.type as GroupType, b.from, b.to?.trim() || null);
    }
    await auditStatement(w.db, { actorType: "member", actorId: w.auth.memberId, action: "assist.alias", result: "success", appId: w.auth.appId, requestId: w.rid, detail: { type: b.type, action: b.action, changed } }, deps.now()).run();
    return c.json({ type: b.type, action: b.action, changed }, 200);
  });

  app.openapi(helpersRoute, async (c) => {
    const denied = missingScope(c, ["amway.read"]);
    if (denied) return denied as never;
    c.header("cache-control", "no-store");
    const w = await who(c, "assist.helpers", { superOnly: true });
    if ("res" in w) return w.res as never;
    const list = await listHelpers(w.db);
    const briefs = await memberBriefs(w.db, list.map((h) => h.member_id));
    await audit(w, "assist.helpers", { count: list.length });
    return c.json({ helpers: list.map((h) => ({ member_id: h.member_id, display_name: briefs.get(h.member_id)?.display_name ?? null, scopes: h.scopes })) }, 200);
  });

  app.openapi(setHelperRoute, async (c) => {
    const denied = missingScope(c, ["amway.read"]);
    if (denied) return denied as never;
    c.header("cache-control", "no-store");
    const w = await who(c, "assist.set_helper", { superOnly: true, write: true });
    if ("res" in w) return w.res as never;
    const { member_id } = c.req.valid("param");
    const { scopes } = c.req.valid("json");
    const target = await getMember(w.db, member_id);
    if (!target || target.status !== "active") return c.json(errorBody("not_found", "找不到這位會員", w.rid), 404) as never;
    const clean: { type: ScopeType; value: string }[] = [];
    for (const s of scopes) {
      const value = s.value.normalize("NFC").trim();
      if (!value) return c.json(errorBody("invalid_field", "範圍的值不能是空的", w.rid, { field_key: "scopes", reason: "empty" }), 422) as never;
      if (s.type === "member") {
        const m = await getMember(w.db, value);
        if (!m || m.status !== "active") return c.json(errorBody("invalid_field", "找不到指定的會員", w.rid, { field_key: "scopes", reason: "member_not_found" }), 422) as never;
      }
      clean.push({ type: s.type, value });
    }
    await setScopes(w.db, member_id, clean, w.auth.memberId, deps.now());
    await auditStatement(w.db, { actorType: "member", actorId: w.auth.memberId, action: "assist.set_helper", targetType: "member", targetId: member_id, result: "success", appId: w.auth.appId, requestId: w.rid, detail: { count: clean.length, types: [...new Set(clean.map((s) => s.type))].join(",") } }, deps.now()).run();
    return c.json({ member_id, scopes: clean.map((s) => ({ ...s, source: "assigned" })) }, 200);
  });

  app.openapi(meRoute, async (c) => {
    const denied = missingScope(c, ["amway.read"]);
    if (denied) return denied as never;
    c.header("cache-control", "no-store");
    const w = await who(c, "assist.me", {});
    if ("res" in w) return w.res as never;
    const caller = await callerScopes(w.db, w.auth.memberId, w.roles);
    return c.json({ is_helper: caller.all || caller.scopes.length > 0, all: caller.all, scopes: caller.scopes.map((s) => ({ type: s.type, value: s.value, source: s.source })) }, 200);
  });

  app.openapi(membersRoute, async (c) => {
    const denied = missingScope(c, ["amway.read"]);
    if (denied) return denied as never;
    c.header("cache-control", "no-store");
    const w = await who(c, "assist.members", { needName: true });
    if ("res" in w) return w.res as never;
    const q = c.req.valid("query");
    const caller = await callerScopes(w.db, w.auth.memberId, w.roles);
    if (!caller.all && !caller.scopes.length) {
      await auditOnce(w.db, { actorType: "member", actorId: w.auth.memberId, action: "assist.members", result: "denied", appId: w.auth.appId, requestId: w.rid, detail: { reason: "not_a_helper" } }, deps.now());
      return c.json(errorBody("forbidden", "您不是會員資料協助窗口", w.rid), 403) as never;
    }
    const needle = (q.q ?? "").normalize("NFC").trim();
    if (needle && [...needle].length > 30) return c.json(errorBody("invalid_field", "請輸入 1 到 30 個字搜尋", w.rid, { field_key: "q", reason: "length" }), 422) as never;
    if (!!q.scope_type !== !!q.scope_value?.trim()) return c.json(errorBody("invalid_field", "scope_type 與 scope_value 要一起送", w.rid, { field_key: "scope_type", reason: "pair" }), 422) as never;
    const cursor = q.cursor ? decodeJoinCursor(q.cursor) : null;
    if (q.cursor && !cursor) return c.json(errorBody("invalid_field", "cursor 不正確", w.rid, { field_key: "cursor", reason: "format" }), 422) as never;
    const r = await assistMemberIds(w.db, caller, w.auth.memberId, {
      filter: q.scope_type ? { type: q.scope_type, value: q.scope_value!.normalize("NFC").trim() } : null,
      q: needle,
      order: q.order ?? "newest",
      limit: q.limit ?? 20,
      cursor,
    });
    if (r === "forbidden") return c.json(errorBody("forbidden", "這不是您負責的範圍", w.rid), 403) as never;
    const profiles = await assistProfiles(w.db, r.ids);
    await audit(w, "assist.members", { count: r.ids.length });
    return c.json({ members: r.ids.map((id) => profiles.get(id)).filter((x) => !!x), next_cursor: r.next ? encodeJoinCursor(r.next) : null }, 200);
  });
}
