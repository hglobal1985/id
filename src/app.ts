import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import type { AppBindings } from "./env";
import { ErrorBodySchema, errorBody } from "./errors";
import { defaultDeps, type Deps } from "./deps";
import { taipeiIso } from "./lib/time";
import { errorLog } from "./lib/safe-error";
import { RETRY_AFTER_SECONDS, isTransient } from "./lib/transient";
import { registerAuthRoutes } from "./auth/routes";
import { registerOidcRoutes } from "./oidc/routes";
import { registerOidcDocs } from "./oidc/openapi";
import { ConfigError } from "./oidc/config";
import { registerProfileRoutes } from "./api/profile";
import { registerMemberMergeRoutes } from "./api/member-merge";
import { registerIdentityRoutes } from "./api/identities";
import { registerSpouseRoutes } from "./api/spouse";
import { registerAccountRoutes } from "./api/account";
import { registerSocialRoutes } from "./api/social";
import { registerAmwayRoutes } from "./api/amway";
import { registerEligibilityRoutes } from "./api/eligibility";
import { registerAdminRoutes } from "./api/admin";
import { registerCoupleOfficeRoutes } from "./api/app-couples";
import { registerPeopleOfficeRoutes, registerPeopleRoutes } from "./api/people";
import { registerDeletionRoutes } from "./api/deletion";
import { registerSiteRoutes } from "./web/site";
import { registerAppAuthRoutes } from "./api/app-auth";
import { registerAppSsoRoutes } from "./api/app-sso";
import { registerAppQuickRoutes } from "./api/app-quick";
import { registerAppCors, registerAppRoutes } from "./api/apps";
import { registerPlatformRoutes } from "./api/platform";
import { registerPasskeyRoutes } from "./api/passkeys";
import { registerEcoFeatureRoutes } from "./api/eco-features";
import { registerUsageRoutes } from "./api/usage";
import { HTTPException } from "hono/http-exception";
import { serverTimingValue, serviceRoute } from "./lib/server-timing";

/** False until this Worker instance served its first request. */
let instanceWarm = false;

const HealthSchema = z
  .object({
    status: z.literal("ok"),
    service: z.literal("hglobal-id"),
    environment: z.string(),
    time: z.string().openapi({ description: "ISO 8601 with the Taipei offset (+08:00)." }),
  })
  .openapi("Health");

const healthRoute = createRoute({
  method: "get",
  path: "/v1/health",
  tags: ["system"],
  summary: "Health check",
  responses: {
    200: { description: "Service is up", content: { "application/json": { schema: HealthSchema } } },
  },
});

export { taipeiIso };

export function createApp(overrides: Partial<Deps> = {}) {
  const deps: Deps = { ...defaultDeps, ...overrides };
  const app = new OpenAPIHono<AppBindings>({
    // Request validation failures use the shared error format.
    defaultHook: (result, c) => {
      if (result.success) return;
      const issue = result.error.issues[0];
      const field = issue?.path.join(".") || "body";
      return c.json(errorBody("invalid_field", "Invalid request", c.get("requestId"), { field_key: field, reason: issue?.code ?? "invalid" }), 422);
    },
  });

  app.use("*", async (c, next) => {
    const incoming = c.req.header("x-request-id");
    const requestId = incoming && /^[A-Za-z0-9._-]{1,64}$/.test(incoming) ? incoming : crypto.randomUUID();
    c.set("requestId", requestId);
    // The first request a new Worker instance serves (for Server-Timing on the service endpoints).
    c.set("coldInstance", !instanceWarm);
    instanceWarm = true;
    await next();
    c.header("x-request-id", requestId);
    c.header("x-content-type-options", "nosniff");
    c.header("referrer-policy", "no-referrer");
    c.header("strict-transport-security", "max-age=31536000; includeSubDomains");
    if (!c.res.headers.has("content-security-policy")) c.header("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
  });

  // Server-Timing on the service-to-service endpoints (ADR 0046). One log line per call with the route name, the time and
  // whether the Worker instance was new: no member data, no App id, nothing from the request.
  app.use("/v1/*", async (c, next) => {
    const route = serviceRoute(c.req.method, c.req.path);
    if (!route) return next();
    const cold = c.get("coldInstance");
    const start = Date.now();
    await next();
    const ms = Date.now() - start;
    c.res.headers.set("server-timing", serverTimingValue(ms, cold));
    if (c.env?.ENVIRONMENT !== "test") console.log(JSON.stringify({ svc_timing: route, ms, cold, status: c.res.status }));
  });

  app.openapi(healthRoute, (c) =>
    c.json(
      {
        status: "ok" as const,
        service: "hglobal-id" as const,
        environment: c.env?.ENVIRONMENT ?? "unknown",
        time: taipeiIso(deps.now()),
      },
      200,
    ),
  );

  registerAppCors(app, deps);
  registerAuthRoutes(app, deps);
  registerOidcRoutes(app, deps);
  registerOidcDocs(app);
  registerProfileRoutes(app, deps);
  registerSpouseRoutes(app, deps);
  registerIdentityRoutes(app, deps); // 登入方式（ADR 0068）
  registerMemberMergeRoutes(app, deps); // 管理員合併重複帳號（ADR 0068）
  registerAccountRoutes(app, deps);
  registerAmwayRoutes(app, deps);
  registerEligibilityRoutes(app, deps);
  registerAdminRoutes(app, deps);
  registerCoupleOfficeRoutes(app, deps); // after the /v1/admin/* sign-in check
  registerPeopleOfficeRoutes(app, deps); // 非會員人名簿（ADR 0058）
  registerSocialRoutes(app, deps);
  registerDeletionRoutes(app, deps);
  registerAppAuthRoutes(app, deps);
  registerAppSsoRoutes(app, deps);
  registerAppQuickRoutes(app, deps);
  registerAppRoutes(app, deps);
  registerEcoFeatureRoutes(app, deps);
  registerUsageRoutes(app, deps);
  registerPlatformRoutes(app, deps);
  registerPeopleRoutes(app, deps);
  registerPasskeyRoutes(app, deps);

  // Last: the public profile route matches /<member number>.
  registerSiteRoutes(app, deps);

  app.doc31("/v1/openapi.json", {
    openapi: "3.1.0",
    info: {
      title: "H-Global1985 Central Member System API",
      version: "1.0.0",
      description: "Central member API for id.hglobal1985.com.",
    },
  });

  app.notFound((c) => c.json(errorBody("not_found", "Not found", c.get("requestId")), 404));

  app.onError((err, c) => {
    // Never echo internal details to clients. The log gets the request id, the error name, its message with every
    // possible member value masked, and the function names (lib/safe-error.ts).
    console.error(JSON.stringify({ request_id: c.get("requestId"), ...errorLog(err) }));
    if (err instanceof HTTPException && err.status < 500) {
      return c.json(errorBody("invalid_request", "Malformed request", c.get("requestId")), err.status);
    }
    if (err instanceof ConfigError) return c.json(errorBody("server_error", "Service is not configured", c.get("requestId")), 503);
    // 「現在連不上」回 503＋Retry-After，和「沒有權限」（401／403）、程式錯誤（500）分開（ADR 0069）。
    if (isTransient(err)) return c.json(errorBody("server_error", "Temporarily unavailable, please try again", c.get("requestId"), { retry_after: RETRY_AFTER_SECONDS }), 503, { "retry-after": String(RETRY_AFTER_SECONDS) });
    return c.json(errorBody("server_error", "Internal error", c.get("requestId")), 500);
  });

  return app;
}

export { ErrorBodySchema };
