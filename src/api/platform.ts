// Platform standards for every App (ADR 0021): webhook endpoint management and delivery log, the App service
// credential, and the restricted contact lookup an App calls with that credential.
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { AppBindings } from "../env";
import type { Deps } from "../deps";
import { errorBody, json, err } from "../errors";
import { APP_SCOPES, CONTACT_PURPOSES, PURPOSE_LABELS, SCOPE_LABELS } from "../apps/registry";
import { DATA_USES, MEMBER_DATA_FIELDS } from "../apps/data-fields";
import { MEMBER_LOOKUP_MAX, lookupMemberData, resolvePublicCode } from "../db/member-data";
import { REAUTH_MAX_AGE, can, type Permission } from "../admin/roles";
import { epochSeconds } from "../lib/time";
import { resolveIssuer } from "../oidc/config";
import { getApp } from "../db/apps";
import { LOOKUP_MAX, checkServiceToken, hasServiceCredential, issueServiceToken, lookupContacts, revokeServiceSecret, rotateServiceSecret } from "../db/service";
import { askApp, getPeopleSource, setPeopleSource } from "../db/couple-people";
import { bridgeSecret, bridgeVersion, currentWebhookSecret, deliverDue, getWebhook, isWebhookUrl, recentEvents, rotateWebhookSecret, setWebhook } from "../db/webhooks";
import { uuidv7 } from "../lib/crypto";
import { passkeyCount } from "../db/passkeys";
import { EVENT_RETENTION_SECONDS, deriveBridgeSecret } from "../webhooks/events";
import { taipeiIso } from "../lib/time";
import { allowed } from "../lib/ratelimit";
import { submitTerm } from "../db/vocab";

type C = Context<AppBindings>;
const Any = z.record(z.string(), z.unknown());
const AppIdParam = z.object({ app_id: z.string().max(32).openapi({ example: "learn" }) });

const tokenRoute = createRoute({
  method: "post",
  path: "/v1/service/token",
  tags: ["platform"],
  summary: "App service credential → short service token (client credentials, 10 minutes)",
  description: "Server-to-server only. The client secret is created by the owner in the back office (shown once) and lives only in the App's server environment; never in a mobile or web client. The token works only for the endpoints this credential is allowed to call.",
  request: { body: { required: true, content: json(z.object({ app_id: z.string().max(32), client_secret: z.string().max(200) })) } },
  responses: {
    200: { description: "Token", content: json(z.object({ access_token: z.string(), token_type: z.literal("Bearer"), expires_in: z.number().int(), scope: z.string() }).openapi("ServiceToken")) },
    401: err("invalid_client"),
  },
});

const VocabSubmitSchema = z.object({ pool: z.string().max(40), value: z.string().max(200) });
const vocabSubmitRoute = createRoute({
  method: "post",
  path: "/v1/vocab/suggestions",
  tags: ["platform"],
  summary: "A trusted service suggests a new 職稱 (pool job_title) for the shared vocabulary. It waits for approval before anyone sees it.",
  description:
    "Authentication: the App's service token (POST /v1/service/token), as for the contact lookup; never a member token. Only the pool `job_title` is open; any other pool is refused with 403. `value` is trimmed (full-width folded), at most 50 characters. " +
    "A spelling already in the vocabulary (ignoring case and full/half width) is not added again: the existing term comes back with `created: false`. A new one is saved as pending (`created: true`) and appears in GET /v1/vocab/suggestions only after the super admin approves it in the back office. " +
    "Limits: 30 calls a minute per App (429) and at most 200 terms waiting for approval (429). Every new term is audited with the App and the word. Reads and writes no member's own data.",
  security: [{ bearer: [] }],
  request: { body: { required: true, content: json(VocabSubmitSchema) } },
  responses: {
    200: { description: "Saved, or already there", content: json(z.object({ pool: z.literal("job_title"), value: z.string(), created: z.boolean() }).openapi("VocabSubmitted")) },
    400: err("invalid_field: empty, too long or malformed"),
    401: err("unauthenticated"),
    403: err("forbidden: a pool that is not open to services"),
    429: err("rate_limited or too many terms waiting"),
  },
});

const lookupRoute = createRoute({
  method: "post",
  path: "/v1/apps/{app_id}/contacts/lookup",
  tags: ["platform"],
  summary: "Contact e-mail of up to 50 members who signed in to this App (service token; only for a purpose registered for the App)",
  description:
    "Replaces keeping a copy of members' e-mail in the App: call it when you need to send a notice, use the address, and do not store it. `email` is the contact e-mail the member set (email_verified false), otherwise their verified Google e-mail. Members that are unknown, deleted, never signed in to this App or without an address come back in `not_found`. Each call is audited (App, count, purpose; never addresses).",
  security: [{ bearer: [] }],
  request: { params: AppIdParam, body: { required: true, content: json(z.object({ member_ids: z.array(z.string().uuid()).min(1).max(LOOKUP_MAX), purpose: z.enum(["payment_notice", "course_notice", "account_security"]) })) } },
  responses: {
    200: { description: "Contacts", content: json(z.object({ contacts: z.array(z.object({ member_id: z.string(), email: z.string(), email_verified: z.boolean() })), not_found: z.array(z.string()) }).openapi("ContactLookup")) },
    401: err("unauthenticated"),
    403: err("forbidden or purpose_not_allowed"),
    422: err("invalid_field"),
  },
});

const memberDataRoute = createRoute({
  method: "post",
  path: "/v1/apps/{app_id}/members/lookup",
  tags: ["platform"],
  summary: "Member data for up to 100 members who signed in to this App, hidden fields included (service token; only fields the owner allowed for the App)",
  description:
    "The member's 公開／隱藏 switch decides what the public page shows; it does not limit the Apps of the Hglobal ecosystem. Ask only for the fields the feature needs. `use` is `process` (handled inside your server) or `display` (shown to other members in the App). Do not store the values beyond what the feature needs, do not pass them to anyone outside the ecosystem. Each call is audited (App, count, field names, use; never values). Amway fields that need review are returned only once approved; members who are not Amway members get null for Amway fields. `hglobal` (2026-12-16) is the central answer to whether the member belongs to 寰宇: true when the training system is 寰宇, otherwise false (2026-12-16: the only rule); `identity` is business, consumer or non_amway. These two may be stored by the App long term (ADR 0066); they change with member.profile_changed (fields hglobal / identity). " +
    "`members` follow the order of `member_ids`; ids that are not found (not signed in to the App, disabled or deleted) are listed in `not_found` and never fail the call. At most 100 ids (more is 422) and 120 calls a minute per App (429, `retry-after` 60).",
  security: [{ bearer: [] }],
  request: {
    params: AppIdParam,
    body: { required: true, content: json(z.object({ member_ids: z.array(z.string().uuid()).min(1).max(MEMBER_LOOKUP_MAX), fields: z.array(z.string().max(40)).min(1).max(60), use: z.enum(DATA_USES) })) },
  },
  responses: {
    200: { description: "Members", content: json(z.object({ members: z.array(z.object({ member_id: z.string(), fields: z.record(z.string(), z.unknown()), auto: z.boolean().optional().openapi({ description: "Only when member_number or public_code is in `fields` (2026-12-15): true = the code is a system number (a 非安麗會員, or a 安麗會員消費者 who ticked 不知道編號): usable in addresses, never shown. A member with no usable number (a 安麗事業經營者 or 消費者 who has not typed one) has public_code null." }), rank_label: z.string().nullable().optional().openapi({ description: "Only when `rank` is in `fields`: the Chinese wording of the member's approved rank (same text as GET /v1/amway/field-definitions rank.options), or null." }), rank_label_short: z.string().nullable().optional().openapi({ description: "Only when `rank` is in `fields`: rank_label shortened for display (全球獎銜→GAR , 執行專才鑽石→EDC, 創辦人→F.; short_label in rank.options), or null. Display only, never store." }), rank_label_en: z.string().nullable().optional().openapi({ description: "Only when `rank` is in `fields`: the official English name of the member's approved rank with spaces (Founders Platinum; label_en in rank.options), or null." }), rank_badge: z.object({ badge_url: z.string(), badge: z.object({ width: z.number(), height: z.number(), art_top: z.number(), art_bottom: z.number() }) }).nullable().optional().openapi({ description: "Only when `rank` is in `fields`: the badge picture (public absolute address and canvas geometry), or null when the rank has none." }) })), not_found: z.array(z.string()) }).openapi("MemberDataLookup")) },
    401: err("unauthenticated"),
    403: err("forbidden or field_not_allowed"),
    422: err("invalid_field"),
    429: err("rate_limited"),
  },
});

const resolveCodeRoute = createRoute({
  method: "post",
  path: "/v1/apps/{app_id}/members/resolve-code",
  tags: ["platform"],
  summary: "Find the member behind a public address code such as TW9475831 (service token; the App must be allowed the public_code field)",
  description:
    "`code` is the two-letter country code followed by the member number (any letter case), the same code as the public page address. Returns `{member_id}` for one member or `{member_ids: [a, b]}` when a bound couple shares the number; only members who signed in to this App and are active. A code nobody uses now but a member used before changing their number (or country) still finds that member, for good, with `moved: true` added: forward to the address of the member's current code (from `members/lookup` with `public_code`), as a permanent redirect; a code that someone else uses now always belongs to its current owner. Old codes are remembered from 2026-12-08 on. Not found is `404` (never says why). Nothing is logged or audited (the code is a member number). Needs `public_code` allowed for the App in 平台設定 (403 field_not_allowed). 120 calls a minute per App (429, `retry-after` 60). Use `members/lookup` with `public_code` to turn a member id back into a code.",
  security: [{ bearer: [] }],
  request: { params: AppIdParam, body: { required: true, content: json(z.object({ code: z.string().regex(/^[A-Za-z]{2}[0-9]{1,30}$/) })) } },
  responses: {
    200: { description: "Found", content: json(z.object({ member_id: z.string().optional(), member_ids: z.array(z.string()).optional(), auto: z.boolean().optional().openapi({ description: "true = the code is a system number (2026-12-15): the page may open, but the App never shows the code on screen." }), moved: z.literal(true).optional().openapi({ description: "Present when the code is a former one: forward to the member's current code" }) }).openapi("ResolveCodeResult")) },
    401: err("unauthenticated"),
    403: err("forbidden or field_not_allowed"),
    404: err("not_found (also a malformed code)"),
    429: err("rate_limited"),
  },
});

// ---------- back office ----------
const security = [{ session: [] }];
const common = { 401: err("unauthenticated or reauth_required"), 403: err("forbidden") };
const platformRoute = createRoute({ method: "get", path: "/v1/admin/apps/{app_id}/platform", tags: ["admin"], summary: "One App's platform settings: webhook, delivery log, service credential, scopes, contact purposes, standards", security, request: { params: AppIdParam }, responses: { 200: { description: "Settings", content: json(Any) }, ...common, 404: err("app_not_found") } });
const webhookPutRoute = createRoute({ method: "put", path: "/v1/admin/apps/{app_id}/webhook", tags: ["admin"], summary: "Set (or remove with url null) the App's webhook endpoint (https only; needs a sign-in within 10 minutes)", security, request: { params: AppIdParam, body: { required: true, content: json(z.object({ url: z.string().max(300).nullable(), enabled: z.boolean().optional() })) } }, responses: { 200: { description: "Saved", content: json(Any) }, ...common, 404: err("app_not_found"), 422: err("invalid_field") } });
const webhookSecretRoute = createRoute({ method: "post", path: "/v1/admin/apps/{app_id}/webhook/secret", tags: ["admin"], summary: "Show the webhook signing secret once (rotate true = new secret; the old one stops working). Needs a sign-in within 10 minutes and WEBHOOK_SIGNING_KEY.", security, request: { params: AppIdParam, body: { required: true, content: json(z.object({ rotate: z.boolean() })) } }, responses: { 200: { description: "Secret", content: json(Any) }, ...common, 404: err("app_not_found"), 503: err("not_configured") } });
const bridgeSecretRoute = createRoute({ method: "post", path: "/v1/admin/platform/bridge-secret", tags: ["admin"], summary: "Show the platform-wide shared key for App-to-App bridges (same for every App, shown once; rotate true = new key for all Apps). Needs a sign-in within 10 minutes and WEBHOOK_SIGNING_KEY.", security, request: { body: { required: true, content: json(z.object({ rotate: z.boolean() })) } }, responses: { 200: { description: "Key", content: json(Any) }, ...common, 503: err("not_configured") } });
const peopleSourcePutRoute = createRoute({ method: "put", path: "/v1/admin/apps/{app_id}/people-source", tags: ["admin"], summary: "Set (or remove with url null) the App's people URL: names it keeps of people not registered (e.g. 行動大學's speakers), offered when binding a couple (ADR 0056; https only; needs a sign-in within 10 minutes)", security, request: { params: AppIdParam, body: { required: true, content: json(z.object({ url: z.string().max(300).nullable() })) } }, responses: { 200: { description: "Saved", content: json(Any) }, ...common, 404: err("app_not_found"), 422: err("invalid_field") } });
const peopleSourceTestRoute = createRoute({ method: "post", path: "/v1/admin/apps/{app_id}/people-source/test", tags: ["admin"], summary: "Ask the App's people URL now (empty q) and report how many names came back", security, request: { params: AppIdParam }, responses: { 200: { description: "Result", content: json(Any) }, ...common, 404: err("app_not_found"), 409: err("no_people_source"), 503: err("not_configured") } });
const webhookTestRoute = createRoute({ method: "post", path: "/v1/admin/apps/{app_id}/webhook/test", tags: ["admin"], summary: "Send a webhook.test event to the App now and report the result", security, request: { params: AppIdParam }, responses: { 200: { description: "Result", content: json(Any) }, ...common, 404: err("app_not_found"), 409: err("no_webhook"), 503: err("not_configured") } });
const serviceSecretRoute = createRoute({ method: "post", path: "/v1/admin/apps/{app_id}/service-secret", tags: ["admin"], summary: "Create or replace the App's service secret (shown once; needs a sign-in within 10 minutes)", security, request: { params: AppIdParam }, responses: { 200: { description: "Secret", content: json(Any) }, ...common, 404: err("app_not_found") } });
const serviceRevokeRoute = createRoute({ method: "delete", path: "/v1/admin/apps/{app_id}/service-secret", tags: ["admin"], summary: "Revoke the App's service secret", security, request: { params: AppIdParam }, responses: { 200: { description: "Revoked", content: json(Any) }, ...common, 404: err("app_not_found") } });

function deny(c: C, p: Permission): Response | null {
  const st = c.get("staff");
  if (can(st.roles, p, st.grants)) return null;
  return c.json(errorBody("forbidden", "Not permitted for your role", c.get("requestId"), { required_permission: p }), 403);
}
/**
 * 危險操作的本人確認（杜杜龍 2026-11-28）：不再要求「重新登入 Google」。10 分鐘內剛登入或剛用 passkey 確認過就放行；
 * 否則有 passkey → 401 passkey_required（畫面跳出 passkey 確認）；還沒建立 passkey → 401 passkey_setup_required（畫面引導建立）。
 */
export async function reauth(c: C, deps: Deps): Promise<Response | null> {
  const st = c.get("staff");
  if (epochSeconds(deps.now()) - Math.max(st.authTime, st.stepupEpoch) <= REAUTH_MAX_AGE) return null;
  if ((await passkeyCount(c.env.DB, st.memberId)) > 0) return c.json(errorBody("passkey_required", "請用 passkey（指紋／臉部／手機解鎖）確認是本人", c.get("requestId")), 401);
  return c.json(errorBody("passkey_setup_required", "請先建立 passkey，之後危險操作只要指紋或臉部確認", c.get("requestId")), 401);
}
const notFound = (c: C) => c.json(errorBody("app_not_found", "Unknown app", c.get("requestId")), 404);

export function registerPlatformRoutes(app: OpenAPIHono<AppBindings>, deps: Deps) {
  app.openapi(tokenRoute, async (c) => {
    const { app_id, client_secret } = c.req.valid("json");
    const t = await issueServiceToken(c.env, deps, resolveIssuer(c.env, c.req.url), app_id, client_secret, c.get("requestId"));
    c.header("cache-control", "no-store");
    if (!t) return c.json(errorBody("invalid_client", "App 或金鑰不正確", c.get("requestId")), 401) as never;
    return c.json({ access_token: t.token, token_type: "Bearer" as const, expires_in: t.expires_in, scope: "service.lookup" }, 200);
  });

  // Terms from services: 職稱 only, waiting for approval. Authentication comes first, so a bad body from a stranger is a 401, not a 400.
  app.openapi(
    vocabSubmitRoute,
    async (c) => {
      const appId = await checkServiceToken(c.env, deps, resolveIssuer(c.env, c.req.url), c.req.header("authorization"));
      if (!appId) return c.json(errorBody("unauthenticated", "Invalid or expired service token", c.get("requestId")), 401) as never;
      const { pool, value } = c.req.valid("json");
      c.header("cache-control", "no-store");
      if (pool !== "job_title") return c.json(errorBody("forbidden", "這個詞庫不開放服務新增", c.get("requestId"), { pool }), 403) as never;
      if (!(await allowed(c.env.RL_WRITE, `svc-vocab:${appId}`))) {
        c.header("retry-after", "60");
        return c.json(errorBody("rate_limited", "Too many requests", c.get("requestId"), { retry_after: 60 }), 429) as never;
      }
      const r = await submitTerm(c.env.DB, "job_title", value, appId, c.get("requestId"), deps.now());
      if (!r.ok && r.reason === "full") {
        c.header("retry-after", "3600");
        return c.json(errorBody("rate_limited", "等待核可的詞太多，請稍後再試", c.get("requestId"), { reason: "too_many_pending" }), 429) as never;
      }
      if (!r.ok) return c.json(errorBody("invalid_field", "職稱不可空白，最多 50 字", c.get("requestId"), { field_key: "value", reason: "format" }), 400) as never;
      return c.json({ pool: "job_title" as const, value: r.value, created: r.created }, 200);
    },
    (result, c) => {
      if (result.success) return;
      return (async () => {
        const appId = await checkServiceToken(c.env, deps, resolveIssuer(c.env, c.req.url), c.req.header("authorization"));
        if (!appId) return c.json(errorBody("unauthenticated", "Invalid or expired service token", c.get("requestId")), 401);
        return c.json(errorBody("invalid_field", "請求內容不正確：需要 {\"pool\":\"job_title\",\"value\":\"…\"}", c.get("requestId"), { field_key: "value", reason: "format" }), 400);
      })() as never;
    },
  );

  app.openapi(lookupRoute, async (c) => {
    const appId = await checkServiceToken(c.env, deps, resolveIssuer(c.env, c.req.url), c.req.header("authorization"));
    if (!appId) return c.json(errorBody("unauthenticated", "Invalid or expired service token", c.get("requestId")), 401) as never;
    if (appId !== c.req.valid("param").app_id) return c.json(errorBody("forbidden", "This credential belongs to another App", c.get("requestId")), 403) as never;
    const a = await getApp(c.env.DB, appId, deps.now());
    const { member_ids, purpose } = c.req.valid("json");
    if (!a || !a.contact_purposes.includes(purpose)) return c.json(errorBody("purpose_not_allowed", "這個用途沒有獲得杜杜龍授權", c.get("requestId"), { purpose }), 403) as never;
    c.header("cache-control", "no-store");
    return c.json(await lookupContacts(c.env.DB, appId, purpose, member_ids, c.get("requestId"), deps.now()), 200);
  });

  app.openapi(memberDataRoute, async (c) => {
    const appId = await checkServiceToken(c.env, deps, resolveIssuer(c.env, c.req.url), c.req.header("authorization"));
    if (!appId) return c.json(errorBody("unauthenticated", "Invalid or expired service token", c.get("requestId")), 401) as never;
    if (appId !== c.req.valid("param").app_id) return c.json(errorBody("forbidden", "This credential belongs to another App", c.get("requestId")), 403) as never;
    const a = await getApp(c.env.DB, appId, deps.now());
    const { member_ids, fields, use } = c.req.valid("json") as { member_ids: string[]; fields: string[]; use: string };
    // 120 calls a minute per App (each call up to 100 members); the App paginates and may keep a short in-memory cache.
    if (!(await allowed(c.env.RL_READ, `svc-members:${appId}`))) {
      c.header("retry-after", "60");
      return c.json(errorBody("rate_limited", "Too many requests", c.get("requestId"), { retry_after: 60 }), 429) as never;
    }
    const unknown = fields.filter((f) => !MEMBER_DATA_FIELDS.some((o) => o.key === f));
    if (unknown.length) return c.json(errorBody("invalid_field", "不認得的欄位", c.get("requestId"), { fields: unknown }), 422) as never;
    const denied = fields.filter((f) => !a?.member_data_fields.includes(f));
    if (!a || denied.length) return c.json(errorBody("field_not_allowed", "這些欄位沒有獲得杜杜龍授權", c.get("requestId"), { fields: denied }), 403) as never;
    c.header("cache-control", "no-store");
    return c.json(await lookupMemberData(c.env.DB, appId, use, member_ids, [...new Set(fields)], c.get("requestId"), deps.now(), resolveIssuer(c.env, c.req.url)), 200);
  });

  app.openapi(
    resolveCodeRoute,
    async (c) => {
      const appId = await checkServiceToken(c.env, deps, resolveIssuer(c.env, c.req.url), c.req.header("authorization"));
      if (!appId) return c.json(errorBody("unauthenticated", "Invalid or expired service token", c.get("requestId")), 401) as never;
      if (appId !== c.req.valid("param").app_id) return c.json(errorBody("forbidden", "This credential belongs to another App", c.get("requestId")), 403) as never;
      const a = await getApp(c.env.DB, appId, deps.now());
      if (!a || !a.member_data_fields.includes("public_code")) return c.json(errorBody("field_not_allowed", "這個欄位沒有獲得杜杜龍授權", c.get("requestId"), { fields: ["public_code"] }), 403) as never;
      if (!(await allowed(c.env.RL_READ, `svc-resolve:${appId}`))) {
        c.header("retry-after", "60");
        return c.json(errorBody("rate_limited", "Too many requests", c.get("requestId"), { retry_after: 60 }), 429) as never;
      }
      c.header("cache-control", "no-store");
      const { ids, moved, auto } = await resolvePublicCode(c.env.DB, appId, c.req.valid("json").code);
      if (!ids.length) return c.json(errorBody("not_found", "找不到會員", c.get("requestId")), 404) as never;
      // moved: the code is one the member used before changing their number; the App forwards to the member's current code.
      return c.json({ ...(ids.length === 1 ? { member_id: ids[0] as string } : { member_ids: ids }), ...(moved ? { moved: true as const } : {}), auto }, 200);
    },
    (result, c) => {
      if (result.success) return;
      return (async () => {
        const appId = await checkServiceToken(c.env, deps, resolveIssuer(c.env, c.req.url), c.req.header("authorization"));
        if (!appId) return c.json(errorBody("unauthenticated", "Invalid or expired service token", c.get("requestId")), 401);
        // A malformed code cannot match anyone.
        return c.json(errorBody("not_found", "找不到會員", c.get("requestId")), 404);
      })() as never;
    },
  );

  app.openapi(platformRoute, async (c) => {
    const d = deny(c, "apps.operate");
    if (d) return d as never;
    const a = await getApp(c.env.DB, c.req.valid("param").app_id, deps.now());
    if (!a) return notFound(c);
    const [w, log, service, people] = await Promise.all([getWebhook(c.env.DB, a.app_id), recentEvents(c.env.DB, a.app_id), hasServiceCredential(c.env.DB, a.app_id), getPeopleSource(c.env.DB, a.app_id)]);
    return c.json(
      {
        app_id: a.app_id,
        scopes: a.scopes,
        scopes_restricted: a.scopes_restricted,
        contact_purposes: a.contact_purposes,
        scope_options: APP_SCOPES.map((key) => ({ key, label: SCOPE_LABELS[key] ?? key })),
        member_data_fields: a.member_data_fields,
        member_data_options: MEMBER_DATA_FIELDS,
        contact_purpose_options: CONTACT_PURPOSES.map((key) => ({ key, label: PURPOSE_LABELS[key] ?? key })),
        webhook: w ? { url: w.url, enabled: w.enabled === 1, secret_version: w.secret_version } : null,
        signing_configured: !!c.env.WEBHOOK_SIGNING_KEY,
        webhook_log: log,
        service_credential: service,
        people_source: people ? { url: people.url, updated_at: people.updated_at } : null,
      },
      200,
    ) as never; // 回傳內容含唯讀清單，型別比宣告的寬鬆；實際內容與宣告一致（zod 4 型別較嚴，杜杜龍 2026-11-27）
  });

  app.openapi(webhookPutRoute, async (c) => {
    const d = deny(c, "apps.manage");
    if (d) return d as never;
    const r = await reauth(c, deps);
    if (r) return r as never;
    const a = await getApp(c.env.DB, c.req.valid("param").app_id, deps.now());
    if (!a) return notFound(c);
    const { url, enabled } = c.req.valid("json");
    if (url !== null && !isWebhookUrl(url)) return c.json(errorBody("invalid_field", "網址必須是 https 的網域（不能是 IP 位址或 localhost）", c.get("requestId")), 422) as never;
    await setWebhook(c.env.DB, a.app_id, url, enabled ?? true, c.get("staff").memberId, c.get("requestId"), deps.now());
    return c.json({ webhook: url === null ? null : { url, enabled: enabled ?? true } }, 200);
  });

  app.openapi(webhookSecretRoute, async (c) => {
    const d = deny(c, "apps.manage");
    if (d) return d as never;
    const r = await reauth(c, deps);
    if (r) return r as never;
    const a = await getApp(c.env.DB, c.req.valid("param").app_id, deps.now());
    if (!a) return notFound(c);
    if (!c.env.WEBHOOK_SIGNING_KEY) return c.json(errorBody("not_configured", "尚未設定 WEBHOOK_SIGNING_KEY（Workers Secret），不會送出任何事件", c.get("requestId")), 503) as never;
    if (!(await getWebhook(c.env.DB, a.app_id))) return c.json(errorBody("invalid_field", "請先設定這款 App 的 webhook 網址", c.get("requestId")), 422) as never;
    const secret = c.req.valid("json").rotate
      ? await rotateWebhookSecret(c.env.DB, c.env, a.app_id, c.get("staff").memberId, c.get("requestId"), deps.now())
      : await currentWebhookSecret(c.env.DB, c.env, a.app_id);
    c.header("cache-control", "no-store");
    return c.json({ secret, note: "只顯示這一次，請由杜杜龍放進這款 App 的伺服器環境變數；不要貼到對話、Issue 或 PR。" }, 200);
  });

  app.openapi(bridgeSecretRoute, async (c) => {
    const d = deny(c, "apps.manage");
    if (d) return d as never;
    const r = await reauth(c, deps);
    if (r) return r as never;
    const k = await bridgeSecret(c.env.DB, c.env, c.req.valid("json").rotate, c.get("staff").memberId, c.get("requestId"), deps.now());
    if (!k) return c.json(errorBody("not_configured", "尚未設定 WEBHOOK_SIGNING_KEY（Workers Secret）", c.get("requestId")), 503) as never;
    c.header("cache-control", "no-store");
    return c.json({ secret: k.secret, version: k.version, env_name: "APP_BRIDGE_SECRET", note: "全體平台共用，所有 App 都是同一組；請由杜杜龍放進每款 App 的伺服器環境變數 APP_BRIDGE_SECRET；不要貼到對話、Issue 或 PR。" }, 200);
  });

  app.openapi(peopleSourcePutRoute, async (c) => {
    const d = deny(c, "apps.manage");
    if (d) return d as never;
    const r = await reauth(c, deps);
    if (r) return r as never;
    const a = await getApp(c.env.DB, c.req.valid("param").app_id, deps.now());
    if (!a) return notFound(c);
    const { url } = c.req.valid("json");
    if (url !== null && !isWebhookUrl(url)) return c.json(errorBody("invalid_field", "網址必須是 https 的網域（不能是 IP 位址或 localhost）", c.get("requestId")), 422) as never;
    await setPeopleSource(c.env.DB, a.app_id, url, c.get("staff").memberId, c.get("requestId"), deps.now());
    return c.json({ people_source: url === null ? null : { url } }, 200);
  });

  app.openapi(peopleSourceTestRoute, async (c) => {
    const d = deny(c, "apps.manage");
    if (d) return d as never;
    const a = await getApp(c.env.DB, c.req.valid("param").app_id, deps.now());
    if (!a) return notFound(c);
    if (!c.env.WEBHOOK_SIGNING_KEY) return c.json(errorBody("not_configured", "尚未設定 WEBHOOK_SIGNING_KEY", c.get("requestId")), 503) as never;
    const src = await getPeopleSource(c.env.DB, a.app_id);
    if (!src) return c.json(errorBody("no_people_source", "這款 App 沒有人名網址", c.get("requestId")), 409) as never;
    const secret = await deriveBridgeSecret(c.env.WEBHOOK_SIGNING_KEY, await bridgeVersion(c.env.DB));
    const res = await askApp(src.url, secret, "");
    return c.json({ ok: res.ok, count: res.people.length, error: res.error ?? null }, 200);
  });

  app.openapi(webhookTestRoute, async (c) => {
    const d = deny(c, "apps.manage");
    if (d) return d as never;
    const a = await getApp(c.env.DB, c.req.valid("param").app_id, deps.now());
    if (!a) return notFound(c);
    if (!c.env.WEBHOOK_SIGNING_KEY) return c.json(errorBody("not_configured", "尚未設定 WEBHOOK_SIGNING_KEY", c.get("requestId")), 503) as never;
    if (!(await getWebhook(c.env.DB, a.app_id))) return c.json(errorBody("no_webhook", "這款 App 沒有 webhook 網址", c.get("requestId")), 409) as never;
    const now = deps.now();
    const id = `evt_${uuidv7(now.getTime())}`;
    const t = epochSeconds(now);
    await c.env.DB.prepare("INSERT INTO webhook_events (id, app_id, member_id, type, fields, created_at, status, attempts, next_attempt_epoch, purge_epoch) VALUES (?, ?, ?, 'webhook.test', NULL, ?, 'pending', 0, ?, ?)")
      .bind(id, a.app_id, c.get("staff").memberId, taipeiIso(now), t, t + EVENT_RETENTION_SECONDS)
      .run();
    await deliverDue(c.env.DB, c.env, now, undefined, 5);
    const row = await c.env.DB.prepare("SELECT status, attempts, last_http_status, last_error FROM webhook_events WHERE id = ?").bind(id).first<Record<string, unknown>>();
    return c.json({ event_id: id, ...row }, 200);
  });

  app.openapi(serviceSecretRoute, async (c) => {
    const d = deny(c, "apps.manage");
    if (d) return d as never;
    const r = await reauth(c, deps);
    if (r) return r as never;
    const a = await getApp(c.env.DB, c.req.valid("param").app_id, deps.now());
    if (!a) return notFound(c);
    const secret = await rotateServiceSecret(c.env.DB, a.app_id, c.get("staff").memberId, c.get("requestId"), deps.now());
    c.header("cache-control", "no-store");
    return c.json({ client_secret: secret, note: "只顯示這一次，請由杜杜龍放進這款 App 的伺服器環境變數；不要貼到對話、Issue 或 PR。舊的金鑰已失效。" }, 200);
  });

  app.openapi(serviceRevokeRoute, async (c) => {
    const d = deny(c, "apps.manage");
    if (d) return d as never;
    const r = await reauth(c, deps);
    if (r) return r as never;
    const a = await getApp(c.env.DB, c.req.valid("param").app_id, deps.now());
    if (!a) return notFound(c);
    return c.json({ revoked: await revokeServiceSecret(c.env.DB, a.app_id, c.get("staff").memberId, c.get("requestId"), deps.now()) }, 200);
  });
}
