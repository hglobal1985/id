// App sign-in (ADR 0011): nonce → sign-in relay (browser) → Google ID token → the App's own tokens.
// An App never holds a password or client secret. iOS, Android and the web version share one app_id.
//
//   1. POST /v1/auth/nonce {app_id}                      → single-use nonce (10 minutes, bound to the App)
//   2. GET  /auth/google/start?app_id&nonce=<sha256 hex>&return=<registered URL>&state
//      → Google → GET /login/google/callback (the redirect URI the member site already uses, so Google needs
//        no extra setup) → back to the return URL with id_token
//      (deep link: query string; web page: URL fragment, so it never reaches a server)
//   3. POST /v1/auth/google {app_id, id_token, nonce}    → access token (15 min) + refresh token (30 days)
//   4. POST /v1/auth/refresh {refresh_token}             → new access token; the refresh token stays the same and is never revoked for being used twice (ADR 0065)
//
// Only the nonce hash travels through the browser, so whoever intercepts the return URL cannot sign in.
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { AppBindings, Env } from "../env";
import type { Deps } from "../deps";
import { errorBody, json, err } from "../errors";
import { allowedReturn, type AppEntry } from "../apps/registry";
import { APP_REFRESH_TTL, NONCE_TTL, consumeNonce, createAppSession, getApp, issueNonce, revokeAppSession, revokeEverything, rotateAppRefresh, type AppSessionRow } from "../db/apps";
import { LIFETIME, linkIdentity, signInWithIdentity } from "../db/identity";
import { APPLE_ISSUER, PROVIDER_LABELS, ProviderSignInError, appleAuthorizeUrl, appleConfig, completeAppleSignIn, completeLineSignIn, enabledProviders, lineAuthorizeUrl, lineConfig, peekJwt, verifyAppleIdToken, type Provider, type ProviderIdentity } from "../auth/providers";
import { clearCookie, readCookie, writeCookie } from "../auth/cookies";
import { hashSecret } from "../lib/crypto";
import { deviceLabelOf, forgetBrowser, rememberBrowser } from "./browser-remember";
import { writeAudit } from "../db/audit";
import { GoogleSignInError, GOOGLE_AUTH_URL, exchangeGoogleCode, verifyGoogleIdToken } from "../auth/google";
import { randomToken, sha256, timingSafeEqual } from "../lib/crypto";
import { JwtError, signJwt, verifyJwt } from "../lib/jwt";
import { epochSeconds } from "../lib/time";
import { allowed } from "../lib/ratelimit";
import { getSigningKeys, requireGoogleConfig, resolveIssuer } from "../oidc/config";
import { bearerAuth } from "./auth";
import { escapeHtml } from "../web/pages";
import { SITE_CSP, sitePage } from "../web/layout";

type C = Context<AppBindings>;
export const fail = <S extends 400 | 401 | 403 | 404 | 429 | 503>(c: C, status: S, code: string, message: string) => c.json(errorBody(code, message, c.get("requestId")), status);

export const TokenPairSchema = z
  .object({
    token_type: z.literal("Bearer"),
    access_token: z.string(),
    expires_in: z.number().int().openapi({ example: 900 }),
    refresh_token: z.string().openapi({ description: "The session's refresh token. Since 2026-12-15 it is no longer rotated (the same value comes back on every refresh) and using it twice never signs the member out; keep storing whatever comes back." }),
    refresh_expires_in: z.number().int().openapi({ example: 2592000 }),
    scope: z.string().openapi({ example: "profile.read amway.read" }),
  })
  .openapi("AppTokenPair");

export const SignInSchema = TokenPairSchema.extend({
  user: z.object({ member_id: z.string(), status: z.string().openapi({ example: "active" }), is_new: z.boolean() }),
  provider: z.enum(["google", "line", "apple"]).optional().openapi({ description: "The sign-in method used this time (POST /v1/auth/google|line|apple only, since 2026-12-20.1)" }),
  linked: z.boolean().optional().openapi({ description: "true = this sign-in method was just linked automatically to the member's existing account (same verified e-mail). Show one line such as 已連結到你原本的帳號." }),
}).openapi("AppSignIn");

export async function sha256Hex(text: string): Promise<string> {
  return [...(await sha256(text))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The App a request names, or the reason it cannot be used. Paused and killed Apps cannot sign in. */
export async function resolveApp(c: C, deps: Deps, appId: unknown): Promise<AppEntry | "unknown" | "unavailable"> {
  const app = await getApp(c.env.DB, appId, deps.now());
  if (!app) return "unknown";
  return app.status === "active" ? app : "unavailable";
}

/**
 * 登入類端點的次數上限（這時還不知道是哪位會員）。同一個會場 Wi-Fi、同一家電信的人對外是同一個位址，所以位址的上限很寬
 * （RL_AUTH：每分鐘 1200 次，只擋有人整批亂打）；帶著登入憑證來的，先照「那一個登入」算（每分鐘 30 次），
 * 超過的直接擋、不扣大家共用的額度：一台壞掉一直重試的裝置只會擋到自己，不會害同一個 Wi-Fi 的其他人不能登入（ADR 0071）。
 */
export async function limited(c: C, credential?: string): Promise<Response | null> {
  const ip = c.req.header("cf-connecting-ip") ?? "unknown";
  // 憑證是「編號.密碼」：只拿前面的編號來計數，密碼不離開這裡。
  const own = credential?.split(".", 1)[0]?.slice(0, 64);
  if (own && !(await allowed(c.env.RL_WRITE, `auth-own:${own}`))) return tooMany(c);
  return (await allowed(c.env.RL_AUTH, `auth:${ip}`)) ? null : tooMany(c);
}

const tooMany = (c: C): Response => {
  c.header("retry-after", "60");
  return c.json(errorBody("rate_limited", "Too many requests", c.get("requestId"), { retry_after: 60 }), 429);
};

/** 驗證沒過的登入：同一個位址每分鐘最多記 30 次，超過就直接擋、不再寫稽核，免得有人整批亂試把資料庫寫滿。正常登入不會算進來。 */
async function limitedFailures(c: C): Promise<Response | null> {
  return (await allowed(c.env.RL_WRITE, `auth-bad:${c.req.header("cf-connecting-ip") ?? "unknown"}`)) ? null : tooMany(c);
}

export async function tokenPair(env: Env, deps: Deps, issuer: string, session: AppSessionRow, refreshToken: string) {
  const iat = epochSeconds(deps.now());
  const { current } = await getSigningKeys(env);
  const access = await signJwt(
    {
      iss: issuer,
      sub: session.member_id,
      aud: issuer,
      client_id: session.app_id,
      app_id: session.app_id,
      scope: session.scope,
      sid: session.id,
      auth_time: session.auth_time_epoch,
      iat,
      exp: iat + LIFETIME.accessToken,
      jti: randomToken(16),
    },
    current,
    "at+jwt",
  );
  return { token_type: "Bearer" as const, access_token: access, expires_in: LIFETIME.accessToken, refresh_token: refreshToken, refresh_expires_in: APP_REFRESH_TTL, scope: session.scope };
}

const nonceRoute = createRoute({
  method: "post",
  path: "/v1/auth/nonce",
  tags: ["app sign-in"],
  summary: "Get a single-use sign-in nonce (10 minutes, bound to the App)",
  request: { body: { required: true, content: json(z.object({ app_id: z.string().max(32).openapi({ example: "learn" }) })) } },
  responses: {
    200: { description: "Nonce. Send its SHA-256 (hex) to the sign-in relay and the raw value to POST /v1/auth/google.", content: json(z.object({ nonce: z.string(), expires_in: z.number().int() })) },
    403: err("app_unavailable"),
    404: err("app_not_found"),
    429: err("rate_limited"),
  },
});

const googleRoute = createRoute({
  method: "post",
  path: "/v1/auth/google",
  tags: ["app sign-in"],
  summary: "Sign in (or sign up) with the Google ID token returned by the sign-in relay",
  request: {
    body: {
      required: true,
      content: json(
        z.object({
          app_id: z.string().max(32).openapi({ example: "learn" }),
          id_token: z.string().min(1).max(8192),
          nonce: z.string().min(16).max(128).openapi({ description: "The raw nonce from POST /v1/auth/nonce" }),
          device_label: z.string().max(80).optional(),
        }),
      ),
    },
  },
  responses: {
    200: { description: "Signed in", content: json(SignInSchema) },
    401: err("invalid_token or invalid_nonce"),
    403: err("app_unavailable or account_disabled"),
    404: err("app_not_found"),
    429: err("rate_limited"),
    503: err("server_error (sign-in is not configured)"),
  },
});

const signInBody = z.object({
  app_id: z.string().max(32).openapi({ example: "learn" }),
  id_token: z.string().min(1).max(8192).openapi({ description: "The id_token the sign-in relay returned" }),
  nonce: z.string().min(16).max(128).openapi({ description: "The raw nonce from POST /v1/auth/nonce" }),
  device_label: z.string().max(80).optional(),
});
const signInResponses = {
  200: { description: "Signed in", content: json(SignInSchema) },
  401: err("invalid_token or invalid_nonce"),
  403: err("app_unavailable or account_disabled"),
  404: err("app_not_found"),
  429: err("rate_limited"),
  503: err("server_error (this sign-in method is not configured)"),
};

const lineRoute = createRoute({
  method: "post",
  path: "/v1/auth/line",
  tags: ["app sign-in"],
  summary: "Sign in (or sign up) with LINE: same body and answer as POST /v1/auth/google",
  request: { body: { required: true, content: json(signInBody) } },
  responses: signInResponses,
});

const appleRoute = createRoute({
  method: "post",
  path: "/v1/auth/apple",
  tags: ["app sign-in"],
  summary: "Sign in (or sign up) with Apple: same body and answer as POST /v1/auth/google",
  description: "id_token is the one the sign-in relay returned, or the identityToken of the native Sign in with Apple on iOS (its audience must be the App's registered ios_bundle_id; the nonce given to Apple is the SHA-256 hex of the raw nonce, or the raw nonce).",
  request: { body: { required: true, content: json(signInBody) } },
  responses: signInResponses,
});

const providersRoute = createRoute({
  method: "get",
  path: "/v1/auth/providers",
  tags: ["app sign-in"],
  summary: "The sign-in methods that are switched on (show a button only for these)",
  request: { query: z.object({ app_id: z.string().max(32).optional() }) },
  responses: {
    200: { description: "In display order", content: json(z.object({ providers: z.array(z.object({ id: z.enum(["google", "line", "apple"]), label: z.string() })) })) },
    404: err("app_not_found"),
  },
});

const refreshRoute = createRoute({
  method: "post",
  path: "/v1/auth/refresh",
  tags: ["app sign-in"],
  summary: "Rotate tokens; reusing an old refresh token revokes the session",
  request: { body: { required: true, content: json(z.object({ refresh_token: z.string().max(200) })) } },
  responses: {
    200: { description: "New token pair; replace the stored refresh token. `member_id` (since 2026-12-20.2) is the member the session belongs to now: it differs from the one the App remembers only after an administrator merged the account into another one (ADR 0068); reload the member then.", content: json(TokenPairSchema.extend({ member_id: z.string() })) },
    401: err("invalid_refresh (the session was signed out, suspended or deleted; never because a token was used twice)"),
    403: err("app_unavailable or account_disabled"),
    429: err("rate_limited"),
  },
});

const security = [{ bearer: [] }];


const logoutRoute = createRoute({
  method: "post",
  path: "/v1/auth/logout",
  tags: ["app sign-in"],
  summary: "End the current App session",
  security,
  responses: { 204: { description: "Signed out" }, 401: err("unauthenticated"), 403: err("forbidden (not an App sign-in token)") },
});

const logoutAllRoute = createRoute({
  method: "post",
  path: "/v1/auth/logout-all",
  tags: ["app sign-in"],
  summary: "End every session of the member: every App, every device and the member site",
  security,
  responses: { 204: { description: "All sessions ended" }, 401: err("unauthenticated"), 403: err("forbidden (not an App sign-in token)") },
});

// ---------- sign-in relay ----------

export const NONCE_HASH = /^[a-f0-9]{64}$/;
export const APP_STATE = /^[A-Za-z0-9._~-]{0,256}$/;
const RELAY_TYP = "relay+jwt";
const RELAY_TTL = 10 * 60;
/** LINE／Apple 的登入中繼交給 App 的 id_token：中央自己簽的短期憑證（10 分鐘），裡面是驗證過的身分。 */
const IDP_TYP = "idp+jwt";
/** 「連結登入方式」的一次性代碼（10 分鐘、只能用一次、綁定 App 與會員）。 */
export const LINK_TYP = "link+jwt";
export const LINK_COOKIE = "hgid_link";
const PROVIDER_TITLE = (p: Provider) => `${PROVIDER_LABELS[p]} 登入`;

function relayPage(c: C, title: string, body: string, status: 200 | 400 | 403 | 503 = 200, script = false) {
  c.header("content-security-policy", SITE_CSP);
  c.header("cache-control", "no-store");
  return c.html(sitePage({ title, body, script: script ? "/assets/relay.js" : undefined }), status);
}

const problem = (c: C, text: string, status: 400 | 403 | 503 = 400, provider: Provider = "google") =>
  relayPage(c, PROVIDER_TITLE(provider), `<section class="card"><h2>登入沒有完成</h2><p>${escapeHtml(text)}</p><p class="help">請回到 App 再試一次。</p></section>`, status);

/** 身分驗證過之後共用的收尾：找到或建立會員、開 App 的登入、回 Token。 */
async function finishSignIn(c: C, deps: Deps, a: AppEntry, identity: ProviderIdentity, deviceLabel: string | undefined, now: Date) {
  const requestId = c.get("requestId");
  const cf = (c.req.raw as Request & { cf?: { country?: string } }).cf;
  const { member, created, linked } = await signInWithIdentity(c.env.DB, identity, cf?.country ?? "TW", now, requestId);
  if (member.status !== "active") {
    await writeAudit(c.env.DB, { actorType: "member", actorId: member.id, action: "app.login", appId: a.app_id, result: "denied", requestId, detail: { reason: member.status } }, now);
    return fail(c, 403, "account_disabled", "This account cannot sign in");
  }
  const label = deviceLabelOf(deviceLabel, c.req.header("user-agent"));
  const { session, refreshToken } = await createAppSession(c.env.DB, { memberId: member.id, appId: a.app_id, scope: a.scopes.join(" "), deviceLabel: label, requestId }, now);
  await rememberBrowser(c, deps, a, session); // 網頁版：讓會員中心記住這個瀏覽器（不用再整頁跳去 /auth/sso/adopt）
  const tokens = await tokenPair(c.env, deps, resolveIssuer(c.env, c.req.url), session, refreshToken);
  return c.json({ ...tokens, user: { member_id: member.id, status: member.status, is_new: created }, provider: identity.provider, linked }, 200);
}

/** 登入方式回到中央的網址（各自在 Google／LINE／Apple 後台登記的那一個）。 */
export const callbackPath = (p: Provider) => `/login/${p}/callback`;

export function registerAppAuthRoutes(app: OpenAPIHono<AppBindings>, deps: Deps) {
  app.use("/v1/auth/logout", bearerAuth(deps));
  app.use("/v1/auth/logout-all", bearerAuth(deps));

  app.openapi(nonceRoute, async (c) => {
    const busy = await limited(c);
    if (busy) return busy as never;
    c.header("cache-control", "no-store");
    const a = await resolveApp(c, deps, c.req.valid("json").app_id);
    if (a === "unknown") return fail(c, 404, "app_not_found", "Unknown app");
    if (a === "unavailable") return fail(c, 403, "app_unavailable", "This app is not available");
    return c.json({ nonce: await issueNonce(c.env.DB, a.app_id, deps.now()), expires_in: NONCE_TTL }, 200);
  });

  app.openapi(googleRoute, async (c) => {
    const busy = await limited(c);
    if (busy) return busy as never;
    c.header("cache-control", "no-store");
    const body = c.req.valid("json");
    const now = deps.now();
    const requestId = c.get("requestId");
    const a = await resolveApp(c, deps, body.app_id);
    if (a === "unknown") return fail(c, 404, "app_not_found", "Unknown app");
    if (a === "unavailable") return fail(c, 403, "app_unavailable", "This app is not available");
    const relayClient = c.env.GOOGLE_CLIENT_ID?.trim();
    // Fail closed: without the Google client or the signing key nothing is issued.
    if (!relayClient || !c.env.OIDC_SIGNING_JWK) return fail(c, 503, "server_error", "Sign-in is not configured");

    let identity;
    try {
      identity = await verifyGoogleIdToken({ ...deps, now: () => now }, body.id_token, [relayClient, ...a.auth.google_audiences]);
    } catch (e) {
      if (!(e instanceof GoogleSignInError)) throw e;
      const tooManyBad = await limitedFailures(c);
      if (tooManyBad) return tooManyBad as never;
      await writeAudit(c.env.DB, { actorType: "app", action: "app.login", appId: a.app_id, result: "denied", requestId, detail: { reason: "id_token" } }, now);
      // One answer for every failed check, so nothing reveals which check failed.
      return fail(c, 401, "invalid_token", "Sign-in could not be verified");
    }
    // The ID token carries the nonce as sent to Google: the SHA-256 hex (relay) or the raw value (native SDKs).
    const tokenNonce = identity.nonce ?? "";
    if (!timingSafeEqual(tokenNonce, body.nonce) && !timingSafeEqual(tokenNonce, await sha256Hex(body.nonce))) {
      return fail(c, 401, "invalid_token", "Sign-in could not be verified");
    }
    if (!(await consumeNonce(c.env.DB, body.nonce, a.app_id, now))) return fail(c, 401, "invalid_nonce", "Sign-in expired, please try again");

    return finishSignIn(c, deps, a, { ...identity, provider: "google" }, body.device_label, now);
  });

  app.openapi(providersRoute, async (c) => {
    const appId = c.req.valid("query").app_id;
    if (appId !== undefined && !(await getApp(c.env.DB, appId, deps.now()))) return fail(c, 404, "app_not_found", "Unknown app");
    c.header("cache-control", "no-store");
    return c.json({ providers: enabledProviders(c.env).map((id) => ({ id, label: PROVIDER_LABELS[id] })) }, 200);
  });

  for (const [route, provider] of [[lineRoute, "line"], [appleRoute, "apple"]] as const) {
    app.openapi(route, async (c) => {
      const busy = await limited(c);
      if (busy) return busy as never;
      c.header("cache-control", "no-store");
      const body = c.req.valid("json");
      const now = deps.now();
      const requestId = c.get("requestId");
      const a = await resolveApp(c, deps, body.app_id);
      if (a === "unknown") return fail(c, 404, "app_not_found", "Unknown app");
      if (a === "unavailable") return fail(c, 403, "app_unavailable", "This app is not available");
      if (!enabledProviders(c.env).includes(provider)) return fail(c, 503, "server_error", "Sign-in is not configured");
      const denied = async () => {
        const tooManyBad = await limitedFailures(c);
        if (tooManyBad) return tooManyBad as never;
        await writeAudit(c.env.DB, { actorType: "app", action: "app.login", appId: a.app_id, result: "denied", requestId, detail: { reason: "id_token", provider } }, now);
        return fail(c, 401, "invalid_token", "Sign-in could not be verified");
      };
      let identity: ProviderIdentity;
      let tokenNonce: string;
      const issuer = resolveIssuer(c.env, c.req.url);
      const native = provider === "apple" && peekJwt(body.id_token)?.payload.iss === APPLE_ISSUER;
      try {
        if (native) {
          // iPhone 原生的 Sign in with Apple：Apple 簽的憑證，對象必須是這款 App 登記的 iOS Bundle ID。
          if (!a.ios_bundle_id) return denied();
          const v = await verifyAppleIdToken({ ...deps, now: () => now }, body.id_token, [a.ios_bundle_id]);
          tokenNonce = v.nonce ?? "";
          identity = v;
        } else {
          const claims = await verifyJwt(body.id_token, (await getSigningKeys(c.env)).publicKeys, { issuer, audience: issuer, now: epochSeconds(now), typ: IDP_TYP, clockSkew: 0 });
          if (claims.prv !== provider || claims.app !== a.app_id || typeof claims.sub !== "string" || !claims.sub) return denied();
          tokenNonce = typeof claims.nonce === "string" ? claims.nonce : "";
          identity = {
            provider,
            sub: claims.sub,
            email: typeof claims.email === "string" ? claims.email : undefined,
            emailVerified: claims.ev === true,
            privateEmail: claims.pe === true,
            name: typeof claims.name === "string" ? claims.name : undefined,
            picture: typeof claims.picture === "string" ? claims.picture : undefined,
          };
        }
      } catch (e) {
        if (!(e instanceof JwtError) && !(e instanceof ProviderSignInError)) throw e;
        return denied();
      }
      if (!timingSafeEqual(tokenNonce, body.nonce) && !timingSafeEqual(tokenNonce, await sha256Hex(body.nonce))) return fail(c, 401, "invalid_token", "Sign-in could not be verified");
      if (!(await consumeNonce(c.env.DB, body.nonce, a.app_id, now))) return fail(c, 401, "invalid_nonce", "Sign-in expired, please try again");
      return finishSignIn(c, deps, a, identity, body.device_label, now);
    });
  }

  app.openapi(refreshRoute, async (c) => {
    const busy = await limited(c, c.req.valid("json").refresh_token);
    if (busy) return busy as never;
    c.header("cache-control", "no-store");
    const r = await rotateAppRefresh(c.env.DB, c.req.valid("json").refresh_token, c.get("requestId"), deps.now());
    if (r.kind === "invalid") return fail(c, 401, "invalid_refresh", "Please sign in again");
    if (r.kind === "disabled") return fail(c, 403, "account_disabled", "This account cannot sign in");
    const a = await getApp(c.env.DB, r.session.app_id, deps.now());
    if (a?.status !== "active") return fail(c, 403, "app_unavailable", "This app is not available");
    // The App's scopes are read again on every refresh, so a registration change applies within 15 minutes.
    const session = { ...r.session, scope: a.scopes.join(" ") };
    if (session.scope !== r.session.scope) await c.env.DB.prepare("UPDATE app_sessions SET scope = ? WHERE id = ?").bind(session.scope, session.id).run();
    await rememberBrowser(c, deps, a, session); // 網頁版每次換 Token：補記或續期「記住這個瀏覽器」
    // member_id（2026-12-20.2）：帳號被管理員合併後，同一個登入換到的是保留帳號的 Token；App 發現和自己記的不一樣就重新讀會員資料。
    return c.json({ ...(await tokenPair(c.env, deps, resolveIssuer(c.env, c.req.url), session, r.refreshToken)), member_id: session.member_id }, 200);
  });

  app.openapi(logoutRoute, async (c) => {
    const auth = c.get("auth");
    if (!auth.appId) return fail(c, 403, "forbidden", "Only for App sign-in tokens");
    await revokeAppSession(c.env.DB, { sessionId: auth.sessionId, memberId: auth.memberId, appId: auth.appId, requestId: c.get("requestId") }, deps.now());
    await forgetBrowser(c, deps, (await getApp(c.env.DB, auth.appId, deps.now())) ?? null, auth.memberId);
    return c.body(null, 204);
  });

  app.openapi(logoutAllRoute, async (c) => {
    const auth = c.get("auth");
    if (!auth.appId) return fail(c, 403, "forbidden", "Only for App sign-in tokens");
    await revokeEverything(c.env.DB, { memberId: auth.memberId, appId: auth.appId, requestId: c.get("requestId") }, deps.now());
    await forgetBrowser(c, deps, (await getApp(c.env.DB, auth.appId, deps.now())) ?? null, auth.memberId);
    return c.body(null, 204);
  });

  // GET /auth/{google|line|apple}/start?app_id&nonce=<sha256 hex>&return=<URL>&state=<optional>
  // 連結登入方式：改帶 link=<POST /v1/me/identities/link-code 拿到的一次性代碼>（不用 nonce）。
  for (const provider of ["google", "line", "apple"] as const) {
    app.get(`/auth/${provider}/start`, async (c) => {
      const now = deps.now();
      const returnUrl = c.req.query("return") ?? "";
      const appState = c.req.query("state") ?? "";
      const link = c.req.query("link") ?? "";
      const bad = (text: string, status: 400 | 403 | 503 = 400) => problem(c, text, status, provider);
      const a = await getApp(c.env.DB, c.req.query("app_id"), now);
      if (!a || !allowedReturn(a, returnUrl)) return bad("這個 App 沒有登記這個登入回傳網址。");
      // `purpose` (purpose=delete_account, the second sign-in removed 2026-11-28) is ignored if an old App build still sends it.
      let nonceHash = c.req.query("nonce") ?? "";
      if (link) nonceHash = await sha256Hex(randomToken());
      if (!NONCE_HASH.test(nonceHash) || !APP_STATE.test(appState)) return bad("登入參數不正確。");
      if (a.status !== "active") return bad("這個 App 目前無法使用。", 403);
      if (!enabledProviders(c.env).includes(provider)) return bad(`${PROVIDER_LABELS[provider]} 登入尚未設定。`, 503);
      const issuer = resolveIssuer(c.env, c.req.url);
      const keys = await getSigningKeys(c.env);
      const iat = epochSeconds(now);
      const extra: Record<string, unknown> = {};
      if (link) {
        // 連結：代碼必須是這位會員剛從這款 App 拿到的，而且只能用一次；再綁定這個瀏覽器（別人拿到網址也用不了）。
        let claims: Record<string, unknown> | null = null;
        try {
          if (link.length <= 2048) claims = await verifyJwt(link, keys.publicKeys, { issuer, audience: issuer, now: iat, typ: LINK_TYP, clockSkew: 0 });
        } catch (e) {
          if (!(e instanceof JwtError)) throw e;
        }
        if (!claims || claims.app !== a.app_id || typeof claims.sub !== "string" || typeof claims.jti !== "string" || !(await consumeNonce(c.env.DB, claims.jti, a.app_id, now))) {
          return bad("連結已逾時，請回到 App 再試一次。");
        }
        const browser = randomToken();
        writeCookie(c, LINK_COOKIE, browser, RELAY_TTL);
        extra.lm = claims.sub;
        extra.bh = await hashSecret(browser);
      }
      // The state is signed (not secret): it only has to come back unchanged.
      const state = await signJwt({ iss: issuer, aud: issuer, app: a.app_id, ret: returnUrl, st: appState, prv: provider, n: nonceHash, ...extra, iat, exp: iat + RELAY_TTL }, keys.current, RELAY_TYP);
      const redirectUri = `${issuer}${callbackPath(provider)}`;
      let target: string;
      if (provider === "line") {
        target = lineAuthorizeUrl({ channelId: lineConfig(c.env)?.channelId ?? "", redirectUri, state, nonce: nonceHash });
      } else if (provider === "apple") {
        target = appleAuthorizeUrl({ clientId: appleConfig(c.env)?.clientId ?? "", redirectUri, state, nonce: nonceHash });
      } else {
        const u = new URL(GOOGLE_AUTH_URL);
        // Same redirect URI as the member site's own sign-in, so Google needs no extra setup: not for the relay and
        // not for any App registered later.
        u.search = new URLSearchParams({
          client_id: c.env.GOOGLE_CLIENT_ID?.trim() ?? "",
          redirect_uri: redirectUri,
          response_type: "code",
          scope: "openid email profile",
          nonce: nonceHash,
          state,
          prompt: "select_account",
        }).toString();
        target = u.toString();
      }
      c.header("cache-control", "no-store");
      return c.redirect(target, 302);
    });
  }
}

/** The Google redirect URI shared with the member site's sign-in (already registered at Google). */
export const RELAY_CALLBACK_PATH = "/login/google/callback";

/** True when a `state` was issued by the sign-in relay (a signed JWT) rather than by the member site's sign-in. */
export function isRelayState(state: string): boolean {
  try {
    const header = JSON.parse(atob((state.split(".")[0] ?? "").replace(/-/g, "+").replace(/_/g, "/"))) as { typ?: unknown };
    return state.split(".").length === 3 && header.typ === RELAY_TYP;
  } catch {
    return false;
  }
}

/**
 * The provider's redirect back for a relay sign-in (GET /login/{provider}/callback with a relay state).
 * Google: exchanges the code for Google's ID token and hands it to the App's registered return URL.
 * LINE／Apple: 驗證身分後，交給 App 一張中央自己簽的短期憑證（id_token），App 再拿去 POST /v1/auth/{provider}。
 * 連結登入方式（state 帶會員）：直接把登入方式加到那位會員，回 App `linked=<provider>` 或 `error=identity_in_use`。
 */
export async function relayCallback(c: C, deps: Deps, q: { state: string; code?: string; error?: string; user?: string; provider?: Provider }): Promise<Response> {
  const issuer = resolveIssuer(c.env, c.req.url);
  const now = deps.now();
  const keys = await getSigningKeys(c.env);
  const route: Provider = q.provider ?? "google";
  let state: Record<string, unknown> | null = null;
  try {
    if (q.state.length <= 4096) state = await verifyJwt(q.state, keys.publicKeys, { issuer, audience: issuer, now: epochSeconds(now), typ: RELAY_TYP, clockSkew: 0 });
  } catch (e) {
    if (!(e instanceof JwtError)) throw e;
  }
  // 舊版的 state 沒有 prv（只有 Google）。state 的登入方式必須和回來的網址一致。
  const provider = ((state?.prv as Provider | undefined) ?? "google") as Provider;
  const ret = typeof state?.ret === "string" ? state.ret : "";
  const a = state ? await getApp(c.env.DB, state.app, now) : undefined;
  // The return URL must still be registered: a registration change takes effect at once.
  const kind = a && a.status === "active" ? allowedReturn(a, ret) : null;
  if (!state || !kind || !a || provider !== route) return problem(c, "登入逾時，請回到 App 再試一次。", 400, route);
  const linkMember = typeof state.lm === "string" ? state.lm : "";
  const nonceHash = typeof state.n === "string" ? state.n : "";
  const redirectUri = `${issuer}${callbackPath(provider)}`;
  const out: Record<string, string> = {};
  let error = (q.error || "unknown_error").slice(0, 64);
  if (linkMember) {
    const cookie = readCookie(c, LINK_COOKIE);
    clearCookie(c, LINK_COOKIE);
    if (!cookie || typeof state.bh !== "string" || !timingSafeEqual(await hashSecret(cookie), state.bh)) return problem(c, "連結沒有完成，請回到 App 再試一次。", 400, route);
  }
  if (q.code && !q.error) {
    try {
      let identity: ProviderIdentity | null = null;
      if (provider === "google") {
        const google = requireGoogleConfig(c.env);
        const idToken = await exchangeGoogleCode(deps, { ...google, redirectUri, code: q.code });
        if (linkMember) {
          const v = await verifyGoogleIdToken(deps, idToken, [google.clientId]);
          if (v.nonce !== nonceHash) throw new GoogleSignInError("nonce mismatch");
          identity = { ...v, provider: "google" };
        } else out.id_token = idToken;
      } else if (provider === "line") {
        const cfg = lineConfig(c.env);
        if (!cfg) throw new ProviderSignInError("not configured");
        identity = await completeLineSignIn(deps, cfg, { redirectUri, code: q.code, nonce: nonceHash });
      } else {
        const cfg = appleConfig(c.env);
        if (!cfg) throw new ProviderSignInError("not configured");
        identity = await completeAppleSignIn(deps, cfg, { redirectUri, code: q.code, nonce: nonceHash, user: q.user });
      }
      if (identity && linkMember) {
        const r = await linkIdentity(c.env.DB, linkMember, identity, now, c.get("requestId"), "member");
        if (r === "in_use") error = "identity_in_use";
        else out.linked = provider;
      } else if (identity) {
        const iat = epochSeconds(now);
        out.id_token = await signJwt(
          { iss: issuer, aud: issuer, app: a.app_id, prv: provider, sub: identity.sub, email: identity.email, ev: identity.emailVerified, pe: identity.privateEmail === true, name: identity.name, picture: identity.picture, nonce: nonceHash, iat, exp: iat + RELAY_TTL },
          keys.current,
          IDP_TYP,
        );
      }
    } catch (e) {
      if (!(e instanceof GoogleSignInError) && !(e instanceof ProviderSignInError)) throw e;
      error = "sign_in_failed";
    }
  }
  const ok = !!(out.id_token || out.linked);
  const appState = typeof state.st === "string" ? state.st : "";
  const result = new URLSearchParams(ok ? { ...out, state: appState, provider } : { error: error.replace(/[^A-Za-z0-9_.-]/g, "_"), state: appState, provider });
  const target = `${ret}${kind === "web" ? "#" : "?"}${result.toString()}`;
  const done = linkMember ? "連結完成" : "登入完成";
  const failed = error === "identity_in_use" ? "這個帳號已經是另一位會員的登入方式" : linkMember ? "連結未完成" : "登入未完成";
  return relayPage(
    c,
    PROVIDER_TITLE(provider),
    `<section class="card"><h2>${ok ? done : failed}</h2><p>正在回到 App…</p><p><a id="back" href="${escapeHtml(target)}">回到 App</a></p></section>`,
    200,
    true,
  );
}

/** Apple 用 POST 把結果送回來（跨站 POST 不會帶 Cookie）：先顯示一頁，立刻用同一個網址的 GET 接手，Cookie 才讀得到。 */
export function appleHopPage(c: C, form: Record<string, string>): Response {
  const q = new URLSearchParams();
  for (const k of ["state", "code", "error", "user"]) if (form[k]) q.set(k, form[k].slice(0, 4096));
  return relayPage(c, PROVIDER_TITLE("apple"), `<section class="card"><h2>登入處理中…</h2><p><a id="back" href="${escapeHtml(`${callbackPath("apple")}?${q.toString()}`)}">繼續</a></p></section>`, 200, true);
}
