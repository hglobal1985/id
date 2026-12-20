// 管理員合併重複帳號（杜杜龍 2026-12-20，ADR 0068）。給 App 的後台頁用（例如行動大學「會員帳號合併」）：
// 用超級管理員本人在這款 App 登入的會員 Token 呼叫；不是超級管理員一律 403。合併紀錄另有一個給 App 後端補抓的服務端點。
//   GET  /v1/members/merge-suggestions            名字或信箱相同／相似的帳號（兩兩一組）
//   GET  /v1/members/merge-preview?keep=&drop=    兩邊資料並排，標出不一樣的欄位
//   POST /v1/members/merge                        執行合併（不能復原）
//   GET  /v1/apps/{app_id}/members/merged?since=  合併紀錄（服務 Token）
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import type { AppBindings } from "../env";
import type { Deps } from "../deps";
import { errorBody, json, err } from "../errors";
import { BLOCKER_TEXT, mergeMembers, mergeNames, mergePreview, mergeSuggestions, mergedSince } from "../db/merge";
import { checkServiceToken } from "../db/service";
import { rolesOf } from "../db/staff";
import { writeAudit } from "../db/audit";
import { resolveIssuer } from "../oidc/config";
import { bearerAuth } from "./auth";

const security = [{ bearer: [] }];
const Member = z.object({
  member_id: z.string(),
  display_name: z.string().nullable(),
  legal_name: z.string().nullable(),
  avatar_url: z.string().nullable(),
  providers: z.array(z.string()).openapi({ description: "Linked sign-in methods: google, line, apple" }),
  status: z.string(),
  created_at: z.string(),
  last_login_at: z.string().nullable(),
});
const Reason = z.enum(["same_email", "same_legal_name", "same_display_name", "similar_name"]);
const denied = { 401: err("unauthenticated"), 403: err("forbidden (super_admin only)") };

const suggestionsRoute = createRoute({
  method: "get",
  path: "/v1/members/merge-suggestions",
  tags: ["member merge"],
  summary: "Accounts that look like the same person (super admin only)",
  description:
    "Pairs whose sign-in e-mail, 本名 or 暱稱 is the same after folding full-width forms, spaces, punctuation and letter case (`similar_name`: one's 本名 equals the other's 暱稱). A bound couple is never suggested. `a` signed up first. " +
    "With `include_members=1` the answer also lists every member (`members`) so the App can run its own matching (同音、繁簡).",
  security,
  request: { query: z.object({ app_id: z.string().max(32).optional(), include_members: z.enum(["0", "1"]).optional() }) },
  responses: {
    200: { description: "Suggestions (at most 200)", content: json(z.object({ suggestions: z.array(z.object({ a: Member, b: Member, reasons: z.array(Reason) })), members: z.array(Member).optional() })) },
    ...denied,
  },
});

const previewRoute = createRoute({
  method: "get",
  path: "/v1/members/merge-preview",
  tags: ["member merge"],
  summary: "Both accounts side by side, with the fields that differ (super admin only)",
  description:
    "`fields[]`: key, group (basic / profile / amway), label, keep, drop, differs, takeable. Put a `takeable` key into `take` of POST /v1/members/merge to use the dropped side's value; a field only the dropped side has is carried over automatically. " +
    "`blockers` non-empty = the merge is refused as asked (for example the dropped account has a spouse binding: keep that account instead).",
  security,
  request: { query: z.object({ keep: z.string().uuid(), drop: z.string().uuid() }) },
  responses: {
    200: {
      description: "Comparison",
      content: json(
        z.object({
          keep: Member,
          drop: Member,
          fields: z.array(z.object({ key: z.string(), group: z.enum(["basic", "profile", "amway"]), label: z.string(), keep: z.string().nullable(), drop: z.string().nullable(), differs: z.boolean(), takeable: z.boolean() })),
          blockers: z.array(z.object({ code: z.string(), message: z.string() })),
        }),
      ),
    },
    ...denied,
    404: err("not_found"),
  },
});

const mergeRoute = createRoute({
  method: "post",
  path: "/v1/members/merge",
  tags: ["member merge"],
  summary: "Merge `drop` into `keep` (super admin only; cannot be undone)",
  description:
    "Everything of the dropped account moves to the kept one: sign-in methods, passkeys, positions, notices, review records, 人名簿 bindings. Fields listed in `take` use the dropped side's value. The dropped account is closed, but its sign-ins are not ended: they become sign-ins of the kept member (no new sign-in needed; POST /v1/auth/refresh answers with the kept `member_id`). " +
    "Every App either of them used gets the webhook `member.merged` {kept, dropped}. Audited (who, when, which accounts, which field keys; never values).",
  security,
  request: { body: { required: true, content: json(z.object({ keep: z.string().uuid(), drop: z.string().uuid(), take: z.record(z.string().max(40), z.literal("drop")).optional() })) } },
  responses: {
    200: { description: "Merged", content: json(z.object({ merge_id: z.string(), kept: z.string(), dropped: z.string(), taken: z.array(z.string()) })) },
    ...denied,
    404: err("not_found"),
    409: err("same_member, drop_has_spouse, both_have_spouse or self_drop"),
    422: err("invalid_field (take names a field that cannot be taken)"),
  },
});

const mergedRoute = createRoute({
  method: "get",
  path: "/v1/apps/{app_id}/members/merged",
  tags: ["member merge"],
  summary: "Merges since a point in time, for an App that missed the member.merged webhook (service token)",
  description: "`since` = the `next_since` of the previous answer (epoch seconds; 0 the first time). Oldest first, at most `limit` (default 100, max 500). Ids and time only.",
  security,
  request: { params: z.object({ app_id: z.string().max(32) }), query: z.object({ since: z.coerce.number().int().min(0).optional(), limit: z.coerce.number().int().min(1).max(500).optional() }) },
  responses: {
    200: { description: "Merges", content: json(z.object({ merges: z.array(z.object({ kept: z.string(), dropped: z.string(), merged_at: z.string() })), next_since: z.number().int() })) },
    401: err("unauthenticated"),
    403: err("forbidden"),
  },
});

export function registerMemberMergeRoutes(app: OpenAPIHono<AppBindings>, deps: Deps) {
  app.use("/v1/members/*", bearerAuth(deps));
  /** 只有超級管理員。被擋下的呼叫留一筆稽核。 */
  app.use("/v1/members/*", async (c, next) => {
    const auth = c.get("auth");
    if ((await rolesOf(c.env.DB, auth.memberId)).includes("super_admin")) return next();
    await writeAudit(c.env.DB, { actorType: "member", actorId: auth.memberId, action: "member.merge", result: "denied", appId: auth.appId, requestId: c.get("requestId"), detail: { reason: "not_super_admin" } }, deps.now());
    return c.json(errorBody("forbidden", "只有超級管理員可以合併帳號", c.get("requestId")), 403);
  });

  app.openapi(suggestionsRoute, async (c) => {
    c.header("cache-control", "no-store");
    const suggestions = await mergeSuggestions(c.env.DB);
    if (c.req.valid("query").include_members !== "1") return c.json({ suggestions }, 200);
    return c.json({ suggestions, members: (await mergeNames(c.env.DB)).map(({ email_key: _e, ...m }) => m) }, 200);
  });

  app.openapi(previewRoute, async (c) => {
    const { keep, drop } = c.req.valid("query");
    const r = await mergePreview(c.env.DB, keep, drop);
    c.header("cache-control", "no-store");
    if (!r || !r.keep || !r.drop) return c.json(errorBody("not_found", "找不到會員", c.get("requestId")), 404) as never;
    return c.json({ ...r, keep: r.keep, drop: r.drop }, 200);
  });

  app.openapi(mergeRoute, async (c) => {
    const body = c.req.valid("json");
    const auth = c.get("auth");
    const rid = c.get("requestId");
    const r = await mergeMembers(c.env.DB, { keep: body.keep, drop: body.drop, take: body.take ?? {}, by: auth.memberId, issuer: resolveIssuer(c.env, c.req.url), files: c.env.FILES, requestId: rid, appId: auth.appId ?? null }, deps.now());
    if (r.ok) return c.json({ merge_id: r.merge_id, kept: body.keep, dropped: body.drop, taken: r.taken }, 200);
    if (r.reason === "not_found") return c.json(errorBody("not_found", "找不到會員", rid), 404) as never;
    if (r.reason === "invalid_take") return c.json(errorBody("invalid_field", "take 裡有不能選的欄位", rid, { field_key: "take", reason: "not_takeable" }), 422) as never;
    return c.json(errorBody(r.reason, BLOCKER_TEXT[r.reason] ?? "無法合併", rid), 409) as never;
  });

  app.openapi(mergedRoute, async (c) => {
    const appId = await checkServiceToken(c.env, deps, resolveIssuer(c.env, c.req.url), c.req.header("authorization"));
    if (!appId) return c.json(errorBody("unauthenticated", "Service token required", c.get("requestId")), 401) as never;
    if (appId !== c.req.valid("param").app_id) return c.json(errorBody("forbidden", "Not this App's token", c.get("requestId")), 403) as never;
    const q = c.req.valid("query");
    c.header("cache-control", "no-store");
    return c.json(await mergedSince(c.env.DB, q.since ?? 0, q.limit ?? 100), 200);
  });
}
