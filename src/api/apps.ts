// Public App configuration, the integration instructions for an App's own admin page, and the back-office
// App management APIs (ADR 0011).
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { AppBindings } from "../env";
import type { Deps } from "../deps";
import { errorBody, json, err } from "../errors";
import { APP_SCOPES, APP_STATUSES, AppDefinitionError, appDefinition, definitionFromForm, type AppEntry } from "../apps/registry";
import { HANDOFF_UPDATED, HANDOFF_VERSION, HANDOFF_VERSION_PATTERN, buildHandoff, buildHandoffPointer, handoffUrl, isUpToDate } from "../apps/handoff";
import { APP_STANDARDS, appChecks, appStats, getApp, isAppWebOrigin, listApps, readStoredApp, deleteApp, reportIntegratedVersion, saveApp, setAppStatus } from "../db/apps";
import { addErrorCounts, ecoConfigFor, loadEcoAppRows, loadEcoSettings } from "../db/eco-features";
import { ErrorReportError, MAX_COUNT_PER_REPORT, MAX_REPORTS_PER_CALL, ERROR_KINDS, normalizeReports } from "../platform/error-digest";
import { allowed } from "../lib/ratelimit";
import { rolesOf } from "../db/staff";
import { can, type Permission } from "../admin/roles";
import { resolveIssuer } from "../oidc/config";
import { bearerAuth } from "./auth";
import { sameSite } from "./browser-remember";

type C = Context<AppBindings>;
const Any = z.record(z.string(), z.unknown());
const AppIdParam = z.object({ app_id: z.string().max(32).openapi({ example: "learn" }) });

const configRoute = createRoute({
  method: "get",
  path: "/v1/apps/{app_id}/config",
  tags: ["apps"],
  summary: "Status, minimum version and public settings an App reads at launch",
  description: "Show maintenance when status is paused, stop when killed, and require an update below min_version. Changes take effect within 30 seconds. config.eco_features says, per ecosystem feature (dependency_alerts, uptime_watch, error_digest, weekly_backup), whether this App takes part (enabled) plus the few public settings it needs.",
  request: { params: AppIdParam },
  responses: {
    200: {
      description: "App configuration",
      content: json(
        z
          .object({
            app_id: z.string(),
            status: z.enum(["active", "paused", "killed"]),
            min_version: z.string().openapi({ example: "1.0.0" }),
            config: z.record(z.string(), z.unknown()).openapi({ description: "Public settings only; never secrets." }),
          })
          .openapi("AppConfig"),
      ),
    },
    404: err("app_not_found"),
  },
});

const errorReportRoute = createRoute({
  method: "post",
  path: "/v1/apps/{app_id}/error-reports",
  tags: ["apps"],
  summary: "Send front-end error counts for the weekly error digest (no sign-in; no personal data)",
  description: `Part of the ecosystem feature error_digest. Send only counts: kind (${ERROR_KINDS.join(", ")}), page (a path only; query strings are dropped and id-like segments become :id), app_version (like 1.2.3) and count. Never send messages, stack traces, tokens, names or emails. Up to ${MAX_REPORTS_PER_CALL} reports per call. When this App does not take part (config.eco_features.error_digest.enabled is false) nothing is stored and accepted is 0. Limited per App and per client; on 429 wait for Retry-After and send later.`,
  request: {
    params: AppIdParam,
    body: {
      required: true,
      content: json(
        z.object({
          reports: z
            .array(z.object({ kind: z.string().max(20).openapi({ example: "network" }), page: z.string().max(300).openapi({ example: "/courses/123" }), app_version: z.string().max(20).openapi({ example: "1.4.0" }), count: z.number().int().min(1).max(MAX_COUNT_PER_REPORT).optional() }))
            .min(1)
            .max(MAX_REPORTS_PER_CALL),
        }),
      ),
    },
  },
  responses: { 200: { description: "Stored", content: json(z.object({ accepted: z.number().int() })) }, 404: err("app_not_found"), 422: err("invalid_field"), 429: err("rate_limited") },
});

const handoffRoute = createRoute({
  method: "get",
  path: "/v1/apps/{app_id}/handoff",
  tags: ["apps"],
  summary: "Newest integration instructions for this App (super admin only, this App's own sign-in only)",
  description: "Called by the App's own admin page. Send `integrated` (the instruction version the App was last built to); it is recorded. When up_to_date is false, patch ONLY the differences. Never contains keys.",
  security: [{ bearer: [] }],
  request: { params: AppIdParam, query: z.object({ integrated: z.string().regex(HANDOFF_VERSION_PATTERN).optional().openapi({ example: "2026-11-10.2" }), standards: z.string().max(200).optional().openapi({ example: "webhook,delete_copy", description: "Comma-separated platform standards the App meets (webhook, delete_copy, no_email_copy, snapshot_reconcile, least_scope). Omit to keep the last report." }) }) },
  responses: {
    200: {
      description: "Newest instructions",
      content: json(z.object({ app_id: z.string(), version: z.string(), updated: z.string(), integrated: z.string().nullable(), up_to_date: z.boolean(), text: z.string() }).openapi("AppHandoff")),
    },
    401: err("unauthenticated"),
    403: err("forbidden"),
    404: err("app_not_found"),
  },
});

// ---------- back office (/v1/admin/apps, central sign-in cookie; see api/admin.ts for the staff check) ----------

const security = [{ session: [] }];
const common = { 401: err("unauthenticated or reauth_required"), 403: err("forbidden") };
const FormSchema = z
  .object({
    name: z.string().max(80),
    ios_bundle_id: z.string().max(150).optional(),
    android_package: z.string().max(150).optional(),
    scheme: z.string().max(31).optional(),
    web_origins: z.array(z.string().max(300)).max(10).optional(),
    return_urls: z.array(z.string().max(200)).max(10).optional(),
    extra_google_audiences: z.array(z.string().max(200)).max(10).optional(),
    min_version: z.string().max(20).optional(),
    scopes: z.array(z.string().max(40)).max(20).optional().openapi({ description: "Super admin: switches the App to exactly these scopes (least privilege). Omit to keep what is stored." }),
    contact_purposes: z.array(z.string().max(40)).max(10).optional().openapi({ description: "Purposes the App may look up members' contact e-mail for." }),
    member_data_fields: z.array(z.string().max(40)).max(60).optional().openapi({ description: "Member data fields the App may read for its members, hidden ones included (POST /v1/apps/{app_id}/members/lookup). Omit to keep what is stored." }),
  })
  .openapi("AppRegistrationForm");

const listRoute = createRoute({ method: "get", path: "/v1/admin/apps", tags: ["admin"], summary: "Registered Apps with statistics and integration-instruction versions", security, responses: { 200: { description: "Apps", content: json(Any) }, ...common } });

const createAppRoute = createRoute({
  method: "post",
  path: "/v1/admin/apps",
  tags: ["admin"],
  summary: "Register a new App (blank platform fields are derived from the app_id). Delete it with DELETE /v1/admin/apps/{app_id} once it is stopped (killed) and has no members.",
  security,
  request: { body: { required: true, content: json(FormSchema.extend({ app_id: z.string().max(32) })) } },
  responses: { 201: { description: "Registered", content: json(Any) }, ...common, 409: err("app_exists"), 422: err("invalid_field") },
});

const updateAppRoute = createRoute({
  method: "put",
  path: "/v1/admin/apps/{app_id}",
  tags: ["admin"],
  summary: "Edit an App registration (needs a sign-in within 10 minutes: it can change who may sign in)",
  security,
  request: { params: AppIdParam, body: { required: true, content: json(FormSchema) } },
  responses: { 200: { description: "Saved", content: json(Any) }, ...common, 404: err("app_not_found"), 422: err("invalid_field") },
});

const deleteAppRoute = createRoute({
  method: "delete",
  path: "/v1/admin/apps/{app_id}",
  tags: ["admin"],
  summary: "Delete an App registration for good (super admin; only a stopped App with no members)",
  security,
  request: { params: AppIdParam },
  responses: { 200: { description: "Deleted", content: json(Any) }, ...common, 404: err("app_not_found"), 409: err("app_not_stopped or app_has_members") },
});

const statusRoute = createRoute({
  method: "put",
  path: "/v1/admin/apps/{app_id}/status",
  tags: ["admin"],
  summary: "Set an App to active, paused or killed (takes effect within 30 seconds)",
  security,
  request: { params: AppIdParam, body: { required: true, content: json(z.object({ status: z.enum(["active", "paused", "killed"]), reason: z.string().max(200).optional() })) } },
  responses: { 200: { description: "Saved", content: json(Any) }, ...common, 404: err("app_not_found") },
});

const adminHandoffRoute = createRoute({
  method: "get",
  path: "/v1/admin/apps/{app_id}/handoff",
  tags: ["admin"],
  summary: "Integration instructions to paste to the AI that builds this App (public values only)",
  security,
  request: { params: AppIdParam },
  responses: { 200: { description: "Instructions", content: json(Any) }, ...common, 404: err("app_not_found") },
});

function deny(c: C, p: Permission): Response | null {
  const st = c.get("staff");
  if (can(st.roles, p, st.grants)) return null;
  return c.json(errorBody("forbidden", "Not permitted for your role", c.get("requestId"), { required_permission: p }), 403);
}

const notFound = (c: C) => c.json(errorBody("app_not_found", "Unknown app", c.get("requestId")), 404);

function invalid(c: C, e: unknown) {
  if (!(e instanceof AppDefinitionError)) throw e;
  return c.json(errorBody("invalid_field", e.message, c.get("requestId")), 422);
}

/**
 * CORS for the web versions of registered Apps. Bearer tokens only: cookies are never allowed cross-site.
 * 唯一的例外（杜杜龍 2026-12-20，登入永久保留）：和會員中心同一個主網域的 App 網頁版呼叫 /v1/auth/* 時可以帶 Cookie，
 * 讓中央補記、續期「記住這個瀏覽器」的記號，並在 App 的儲存空間被清掉時恢復登入（api/browser-remember.ts）。
 */
export function registerAppCors(app: OpenAPIHono<AppBindings>, deps: Deps) {
  app.use("/v1/*", async (c, next) => {
    const origin = c.req.header("origin");
    const path = new URL(c.req.url).pathname;
    if (!origin || path.startsWith("/v1/admin/") || origin === new URL(c.req.url).origin) return next();
    let ok: boolean;
    try {
      ok = await isAppWebOrigin(c.env.DB, origin, deps.now());
    } catch {
      ok = false;
    }
    if (!ok) return next();
    const withCookies = path.startsWith("/v1/auth/") && sameSite(origin, resolveIssuer(c.env, c.req.url));
    if (c.req.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          ...(withCookies ? { "access-control-allow-credentials": "true" } : {}),
          "access-control-allow-origin": origin,
          "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
          "access-control-allow-headers": "authorization, content-type",
          // Browsers keep the answer this long (Chrome at most 2 hours), so an App's web version asks before a request far less often.
          "access-control-max-age": "7200",
          vary: "origin",
        },
      });
    }
    await next();
    c.header("access-control-allow-origin", origin);
    if (withCookies) c.header("access-control-allow-credentials", "true");
    c.header("access-control-expose-headers", "x-request-id, retry-after");
    c.header("vary", "origin", { append: true });
  });
}

export function registerAppRoutes(app: OpenAPIHono<AppBindings>, deps: Deps) {
  app.openapi(configRoute, async (c) => {
    const a = await getApp(c.env.DB, c.req.valid("param").app_id, deps.now());
    if (!a) return notFound(c);
    c.header("cache-control", "no-store");
    return c.json({ app_id: a.app_id, status: a.status, min_version: a.min_version, config: { ...a.config, eco_features: await ecoConfigFor(c.env.DB, a.app_id) } }, 200);
  });

  app.openapi(errorReportRoute, async (c) => {
    const a = await getApp(c.env.DB, c.req.valid("param").app_id, deps.now());
    if (!a) return notFound(c);
    const ip = c.req.header("cf-connecting-ip") ?? "unknown";
    if (!(await allowed(c.env.RL_WRITE, `errrep:${a.app_id}:${ip}`)) || !(await allowed(c.env.RL_WRITE, `errrep:${a.app_id}`))) {
      c.header("retry-after", "60");
      return c.json(errorBody("rate_limited", "Too many requests", c.get("requestId")), 429) as never;
    }
    let reports;
    try {
      reports = normalizeReports(c.req.valid("json").reports);
    } catch (e) {
      if (!(e instanceof ErrorReportError)) throw e;
      return c.json(errorBody("invalid_field", e.message, c.get("requestId")), 422) as never;
    }
    const [settings, rows] = await Promise.all([loadEcoSettings(c.env.DB), loadEcoAppRows(c.env.DB)]);
    const part = rows.find((r) => r.feature_key === "error_digest" && r.app_id === a.app_id)?.participating ?? true;
    if (!settings.error_digest.enabled || !part) return c.json({ accepted: 0 }, 200);
    c.header("cache-control", "no-store");
    return c.json({ accepted: await addErrorCounts(c.env.DB, a.app_id, reports, deps.now()) }, 200);
  });

  app.use("/v1/apps/:app_id/handoff", bearerAuth(deps));
  app.openapi(handoffRoute, async (c) => {
    const auth = c.get("auth");
    const a = await getApp(c.env.DB, c.req.valid("param").app_id, deps.now());
    if (!a) return notFound(c);
    // Checked on every request: a hidden button is not authorization.
    if (auth.appId !== a.app_id) return c.json(errorBody("forbidden", "Only this App's own sign-in can read this", c.get("requestId")), 403);
    if (!(await rolesOf(c.env.DB, auth.memberId)).includes("super_admin")) return c.json(errorBody("forbidden", "Super admin only", c.get("requestId")), 403);
    const integrated = c.req.valid("query").integrated ?? null;
    const reported = c.req.valid("query").standards;
    const standards = reported === undefined ? undefined : [...new Set(reported.split(",").map((x) => x.trim()).filter((x) => (APP_STANDARDS as readonly string[]).includes(x)))];
    if (integrated) await reportIntegratedVersion(c.env.DB, a.app_id, integrated, auth.memberId, deps.now(), standards);
    return c.json({ app_id: a.app_id, version: HANDOFF_VERSION, updated: HANDOFF_UPDATED, integrated, up_to_date: isUpToDate(integrated), text: buildHandoff(a, resolveIssuer(c.env, c.req.url)) }, 200);
  });

  // Registered after registerAdminRoutes, so the staff check on /v1/admin/* already ran.
  app.openapi(listRoute, async (c) => {
    const d = deny(c, "apps.operate");
    if (d) return d as never;
    const now = deps.now();
    const [{ apps, invalid: broken }, stats] = await Promise.all([listApps(c.env.DB, now), appStats(c.env.DB, now)]);
    const checks = new Map(await Promise.all(apps.map(async (a) => [a.app_id, await appChecks(c.env.DB, a)] as const)));
    const row = (a: AppEntry) => {
      const s = stats.get(a.app_id);
      return {
        standards: s?.standards ?? [],
        standards_all: APP_STANDARDS,
        checks: checks.get(a.app_id),
        ...appDefinition(a),
        members: s?.members ?? 0,
        active_sessions: s?.active_sessions ?? 0,
        last_sign_in_at: s?.last_sign_in_at ?? null,
        status_reason: a.status === "active" ? null : (s?.status_reason ?? null),
        status_updated_at: s?.status_updated_at ?? null,
        integrated_version: s?.integrated_version ?? null,
        integrated_reported_at: s?.integrated_reported_at ?? null,
        up_to_date: isUpToDate(s?.integrated_version),
      };
    };
    return c.json(
      { apps: apps.map(row), invalid: broken, handoff_version: HANDOFF_VERSION, handoff_updated: HANDOFF_UPDATED, scopes: APP_SCOPES, statuses: APP_STATUSES, can_manage: can(c.get("staff").roles, "apps.manage") },
      200,
    ) as never; // 回傳內容含唯讀清單，型別比宣告的寬鬆；實際內容與宣告一致（zod 4 型別較嚴，杜杜龍 2026-11-27）
  });

  app.openapi(createAppRoute, async (c) => {
    const d = deny(c, "apps.manage");
    if (d) return d as never;
    let entry: AppEntry;
    try {
      entry = definitionFromForm(c.req.valid("json"), { defaults: true });
    } catch (e) {
      return invalid(c, e) as never;
    }
    const r = await saveApp(c.env.DB, entry, "create", { memberId: c.get("staff").memberId, requestId: c.get("requestId") }, deps.now());
    if (r === "exists") return c.json(errorBody("app_exists", "這個 app_id 已經登記過了。", c.get("requestId")), 409);
    return c.json({ app: appDefinition(entry) }, 201);
  });

  app.openapi(updateAppRoute, async (c) => {
    const d = deny(c, "apps.manage");
    if (d) return d as never;
    const staff = c.get("staff");
    const appId = c.req.valid("param").app_id;
    const stored = await readStoredApp(c.env.DB, appId);
    if (!stored) return notFound(c);
    let entry: AppEntry;
    try {
      entry = definitionFromForm({ ...c.req.valid("json"), app_id: appId }, { keep: stored });
    } catch (e) {
      return invalid(c, e) as never;
    }
    await saveApp(c.env.DB, entry, "update", { memberId: staff.memberId, requestId: c.get("requestId") }, deps.now());
    return c.json({ app: appDefinition(entry) }, 200);
  });

  app.openapi(deleteAppRoute, async (c) => {
    const d = deny(c, "apps.manage");
    if (d) return d as never;
    const appId = c.req.valid("param").app_id;
    const r = await deleteApp(c.env.DB, appId, { memberId: c.get("staff").memberId, requestId: c.get("requestId") }, deps.now());
    if (r === "not_found") return notFound(c);
    if (r === "not_killed") return c.json(errorBody("app_not_stopped", "請先按「停用」，停用後才能刪除。", c.get("requestId")), 409) as never;
    if (r === "has_members") return c.json(errorBody("app_has_members", "這款 App 已經有會員，不能刪除；請保持停用。", c.get("requestId")), 409) as never;
    return c.json({ app_id: appId, deleted: true }, 200);
  });

  app.openapi(statusRoute, async (c) => {
    const d = deny(c, "apps.operate");
    if (d) return d as never;
    const { status, reason } = c.req.valid("json");
    const ok = await setAppStatus(c.env.DB, c.req.valid("param").app_id, status, reason?.trim() || null, { memberId: c.get("staff").memberId, requestId: c.get("requestId") }, deps.now());
    if (!ok) return notFound(c);
    return c.json({ status }, 200);
  });

  app.openapi(adminHandoffRoute, async (c) => {
    const d = deny(c, "apps.operate");
    if (d) return d as never;
    const a = await getApp(c.env.DB, c.req.valid("param").app_id, deps.now());
    if (!a) return notFound(c);
    const origin = resolveIssuer(c.env, c.req.url);
    return c.json({ app_id: a.app_id, version: HANDOFF_VERSION, updated: HANDOFF_UPDATED, url: handoffUrl(a, origin), pointer_text: buildHandoffPointer(a, origin), text: buildHandoff(a, origin) }, 200);
  });

  // Public, plain text, no key in it (ADR 0035): the App's AI reads it by address, so the owner pastes only a few lines.
  app.get("/handoff/:app_id{[a-z0-9-]{1,32}}", async (c) => {
    const a = await getApp(c.env.DB, c.req.param("app_id"), deps.now());
    if (!a) return c.text("Unknown app", 404, { "cache-control": "no-store" });
    return c.text(buildHandoff(a, resolveIssuer(c.env, c.req.url)), 200, { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=60" });
  });
}
