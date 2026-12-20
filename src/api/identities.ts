// 會員自己的登入方式（杜杜龍 2026-12-20，ADR 0068）：一個會員可以同時有 Google、LINE、Apple。
//   GET    /v1/me/identities             目前連結了哪些、還可以加哪些
//   POST   /v1/me/identities/link-code   拿一次性代碼，接著開 /auth/{provider}/start?link=<代碼> 連結新的登入方式
//   DELETE /v1/me/identities/{provider}  取消連結（只剩一種時不能取消）
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import type { AppBindings } from "../env";
import type { Deps } from "../deps";
import { errorBody, json, err } from "../errors";
import { PROVIDERS, PROVIDER_LABELS, enabledProviders, type Provider } from "../auth/providers";
import { listIdentities, unlinkProvider } from "../db/identity";
import { hashSecret, randomToken } from "../lib/crypto";
import { signJwt } from "../lib/jwt";
import { epochSeconds, taipeiIso } from "../lib/time";
import { getSigningKeys, resolveIssuer } from "../oidc/config";
import { missingScope } from "./auth";
import { LINK_TYP } from "./app-auth";

const security = [{ bearer: [] }];
const LINK_TTL = 10 * 60;
const ProviderEnum = z.enum(PROVIDERS);

/** 信箱只露頭尾：ab***@gmail.com。 */
export function maskEmail(email: string | null): string | null {
  if (!email) return null;
  const at = email.lastIndexOf("@");
  if (at < 1) return null;
  const name = email.slice(0, at);
  return `${name.slice(0, Math.min(2, Math.max(1, name.length - 1)))}***${email.slice(at)}`;
}

const listRoute = createRoute({
  method: "get",
  path: "/v1/me/identities",
  tags: ["sign-in methods"],
  summary: "The member's linked sign-in methods and the ones that can still be added",
  security,
  responses: {
    200: {
      description: "LINE rows carry `subject` (the LINE userId, the same id the official account sees). E-mails are masked; an Apple relay address is never returned.",
      content: json(
        z.object({
          identities: z.array(z.object({ provider: ProviderEnum, label: z.string(), email: z.string().nullable(), subject: z.string().optional(), linked_at: z.string() })),
          available: z.array(ProviderEnum).openapi({ description: "Switched-on methods the member has not linked yet" }),
          can_unlink: z.boolean().openapi({ description: "false when only one method is left" }),
        }),
      ),
    },
    401: err("unauthenticated"),
    403: err("forbidden (needs profile.read)"),
  },
});

const linkCodeRoute = createRoute({
  method: "post",
  path: "/v1/me/identities/link-code",
  tags: ["sign-in methods"],
  summary: "A single-use code (10 minutes) to link another sign-in method to this member",
  description: "Open `/auth/{provider}/start?app_id=<app>&link=<code>&return=<registered return URL>&state=<random>` in the browser. It returns to the App with `linked=<provider>&state=…&provider=…`, or `error=identity_in_use` when that LINE／Apple／Google account already belongs to another member (nothing is moved).",
  security,
  responses: { 200: { description: "Code", content: json(z.object({ code: z.string(), expires_in: z.number().int() })) }, 401: err("unauthenticated"), 403: err("forbidden (App sign-in tokens only)") },
});

const unlinkRoute = createRoute({
  method: "delete",
  path: "/v1/me/identities/{provider}",
  tags: ["sign-in methods"],
  summary: "Unlink a sign-in method (refused when it is the last one)",
  security,
  request: { params: z.object({ provider: ProviderEnum }) },
  responses: { 204: { description: "Unlinked" }, 401: err("unauthenticated"), 404: err("not_found (the member has no such method)"), 409: err("last_identity") },
});

export function registerIdentityRoutes(app: OpenAPIHono<AppBindings>, deps: Deps) {
  app.openapi(listRoute, async (c) => {
    const denied = missingScope(c, ["profile.read"]);
    if (denied) return denied as never;
    const rows = await listIdentities(c.env.DB, c.get("auth").memberId);
    const have = new Set<Provider>(rows.map((r) => r.provider));
    c.header("cache-control", "no-store");
    return c.json(
      {
        identities: rows.map((r) => ({
          provider: r.provider,
          label: PROVIDER_LABELS[r.provider],
          email: r.private_email ? null : maskEmail(r.email),
          ...(r.provider === "line" ? { subject: r.subject } : {}),
          linked_at: r.linked_at,
        })),
        available: enabledProviders(c.env).filter((p) => !have.has(p)),
        can_unlink: have.size > 1,
      },
      200,
    );
  });

  app.openapi(linkCodeRoute, async (c) => {
    const auth = c.get("auth");
    if (!auth.appId) return c.json(errorBody("forbidden", "Only for App sign-in tokens", c.get("requestId")), 403) as never;
    const now = deps.now();
    const issuer = resolveIssuer(c.env, c.req.url);
    const jti = randomToken();
    const iat = epochSeconds(now);
    // 只能用一次：代碼的編號記在一次性表裡，/auth/{provider}/start 用掉它。
    await c.env.DB.prepare("INSERT INTO app_nonces (nonce_hash, app_id, expires_epoch, created_at) VALUES (?, ?, ?, ?)").bind(await hashSecret(jti), auth.appId, iat + LINK_TTL, taipeiIso(now)).run();
    const code = await signJwt({ iss: issuer, aud: issuer, sub: auth.memberId, app: auth.appId, jti, iat, exp: iat + LINK_TTL }, (await getSigningKeys(c.env)).current, LINK_TYP);
    c.header("cache-control", "no-store");
    return c.json({ code, expires_in: LINK_TTL }, 200);
  });

  app.openapi(unlinkRoute, async (c) => {
    const r = await unlinkProvider(c.env.DB, c.get("auth").memberId, c.req.valid("param").provider, deps.now(), c.get("requestId"));
    if (r === "not_found") return c.json(errorBody("not_found", "No such sign-in method", c.get("requestId")), 404) as never;
    if (r === "last_identity") return c.json(errorBody("last_identity", "至少要保留一種登入方式", c.get("requestId")), 409) as never;
    return c.body(null, 204);
  });
}
