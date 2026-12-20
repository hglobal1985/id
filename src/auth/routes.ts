// Sign-in pages at id.hglobal1985.com: /login, /login/google, /login/google/callback.
import type { Context } from "hono";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { AppBindings } from "../env";
import type { Deps } from "../deps";
import {
  COOKIE_KEEP_SECONDS,
  LIFETIME,
  consumeLoginFlowByState,
  createLoginFlow,
  createSession,
  getOpenLoginFlow,
  startLoginFlow,
  signInWithIdentity,
} from "../db/identity";
import { writeAudit } from "../db/audit";
import { hashSecret, randomToken, s256Challenge, timingSafeEqual } from "../lib/crypto";
import { isSafeReturnPath } from "../oidc/uris";
import { resolveIssuer, requireGoogleConfig } from "../oidc/config";
import { completeGoogleSignIn, googleAuthorizeUrl, GoogleSignInError } from "./google";
import { FLOW_COOKIE, SESSION_COOKIE, clearCookie, readCookie, writeCookie } from "./cookies";
import { messagePage } from "../web/pages";
import { SITE_CSP } from "../web/layout";
import { appleHopPage, callbackPath, isRelayState, relayCallback } from "../api/app-auth";
import { PROVIDER_LABELS, ProviderSignInError, appleAuthorizeUrl, appleConfig, completeAppleSignIn, completeLineSignIn, enabledProviders, isProvider, lineAuthorizeUrl, lineConfig, type Provider, type ProviderIdentity } from "./providers";
import { sitePage } from "../web/layout";
import type { LoginFlowRow } from "../db/identity";

type C = Context<AppBindings>;

export function html(c: C, body: string, status: 200 | 400 | 403 | 500 | 503 = 200) {
  c.header("content-security-policy", SITE_CSP);
  c.header("cache-control", "no-store");
  return c.html(body, status);
}

export function failurePage(c: C, status: 400 | 403 | 500 | 503 = 400) {
  return html(c, messagePage("登入失敗", "登入沒有完成，請重新再試一次。", { href: "/login", label: "重新登入" }), status);
}

/** Starts a sign-in that resumes at `returnTo` (a same-origin path) and redirects to the login page. */
export async function redirectToLogin(c: C, deps: Deps, returnTo: string) {
  const { flowId, browserToken } = await createLoginFlow(c.env.DB, returnTo, deps.now());
  writeCookie(c, FLOW_COOKIE, browserToken, LIFETIME.loginFlow);
  c.header("cache-control", "no-store");
  // 只有 Google 一種登入方式時照舊直接去 Google；開通 LINE／Apple 之後先到選擇頁。
  return c.redirect(`${enabledProviders(c.env).length > 1 ? "/login" : "/login/google"}?flow=${encodeURIComponent(flowId)}`, 302);
}

/** 會員中心網站記住「上次用哪一種登入」（只是標示用，不是登入憑證）。 */
const LAST_COOKIE = "hgid_last";

/** 登入方式選擇頁（開通兩種以上才會出現）。上次用的那一種排第一並標示。 */
function chooserPage(c: C, flowId: string) {
  const last = readCookie(c, LAST_COOKIE);
  const list = enabledProviders(c.env);
  const ordered = [...list.filter((p) => p === last), ...list.filter((p) => p !== last)];
  const buttons = ordered
    .map((p) => `<p><a class="button${p === ordered[0] ? " primary" : ""}" style="width:100%" href="/login/${p}?flow=${encodeURIComponent(flowId)}">用 ${PROVIDER_LABELS[p]} 登入${p === last ? "（上次使用）" : ""}</a></p>`)
    .join("");
  return html(c, sitePage({ title: "登入", nav: { signedIn: false }, body: `<section class="card"><h1>登入</h1><p class="help">選一種登入方式。之後可以在帳號設定把其他登入方式連結到同一個帳號。</p>${buttons}<p class="help">登入時，我們會在你同意後取得你的<strong>名稱、頭像與電子信箱</strong>。電子信箱只用來建立你的會員帳號、辨識你是同一位會員（避免重複帳號），以及寄送帳號相關通知；不會公開，也不會提供給其他人。</p></section>` }));
}

/** 身分驗證過之後共用的收尾（會員中心網站）：找到或建立會員、開登入、回到原本要去的頁面。 */
async function finishSiteLogin(c: C, deps: Deps, identity: ProviderIdentity, flow: LoginFlowRow) {
  const now = deps.now();
  const cf = (c.req.raw as Request & { cf?: { country?: string } }).cf;
  const { member } = await signInWithIdentity(c.env.DB, identity, cf?.country ?? "TW", now, c.get("requestId"));
  if (member.status !== "active") {
    await writeAudit(c.env.DB, { actorType: "member", actorId: member.id, action: "member.login", result: "denied", requestId: c.get("requestId"), detail: { reason: member.status } }, now);
    return html(c, messagePage("無法登入", "此帳號目前無法使用，如有疑問請聯絡客服。"), 403);
  }
  const { token } = await createSession(c.env.DB, member.id, now);
  writeCookie(c, SESSION_COOKIE, token, COOKIE_KEEP_SECONDS);
  writeCookie(c, LAST_COOKIE, identity.provider, COOKIE_KEEP_SECONDS);
  await writeAudit(c.env.DB, { actorType: "member", actorId: member.id, action: "member.login", result: "success", requestId: c.get("requestId"), detail: { method: identity.provider } }, now);
  c.header("cache-control", "no-store");
  return c.redirect(isSafeReturnPath(flow.return_to) ? flow.return_to : "/", 302);
}

async function flowBelongsToBrowser(c: C, browserHash: string): Promise<boolean> {
  const token = readCookie(c, FLOW_COOKIE);
  return !!token && timingSafeEqual(await hashSecret(token), browserHash);
}

export function registerAuthRoutes(app: OpenAPIHono<AppBindings>, deps: Deps) {
  app.get("/login", async (c) => {
    const flowId = c.req.query("flow");
    if (flowId) {
      const flow = await getOpenLoginFlow(c.env.DB, flowId, deps.now());
      if (flow && (await flowBelongsToBrowser(c, flow.browser_hash))) {
        if (enabledProviders(c.env).length > 1) return chooserPage(c, flowId);
        return c.redirect(`/login/google?flow=${encodeURIComponent(flowId)}`, 302);
      }
    }
    const rt = c.req.query("return_to");
    return redirectToLogin(c, deps, rt && isSafeReturnPath(rt) ? rt : "/");
  });

  app.get("/login/google", async (c) => {
    const google = requireGoogleConfig(c.env);
    const flowId = c.req.query("flow") ?? "";
    const flow = await getOpenLoginFlow(c.env.DB, flowId, deps.now());
    if (!flow || !(await flowBelongsToBrowser(c, flow.browser_hash))) return redirectToLogin(c, deps, "/");
    const state = randomToken();
    const nonce = randomToken();
    const verifier = randomToken(48);
    await startLoginFlow(c.env.DB, flow.id, state, nonce, verifier);
    c.header("cache-control", "no-store");
    return c.redirect(
      googleAuthorizeUrl({
        clientId: google.clientId,
        redirectUri: `${resolveIssuer(c.env, c.req.url)}/login/google/callback`,
        state,
        nonce,
        codeChallenge: await s256Challenge(verifier),
      }),
      302,
    );
  });

  app.get("/login/google/callback", async (c) => {
    const now = deps.now();
    const google = requireGoogleConfig(c.env);
    const state = c.req.query("state");
    const code = c.req.query("code");
    if (!state) return failurePage(c);
    // App sign-in relay (ADR 0011) shares this redirect URI; its state is a signed token, not a browser-bound flow.
    if (isRelayState(state)) return relayCallback(c, deps, { state, code, error: c.req.query("error") });
    const flow = await consumeLoginFlowByState(c.env.DB, state, now);
    // Login CSRF protection: the flow must have been started in this same browser.
    if (!flow || !flow.nonce || !flow.code_verifier || !(await flowBelongsToBrowser(c, flow.browser_hash))) return failurePage(c);
    clearCookie(c, FLOW_COOKIE);
    if (!code || c.req.query("error")) return failurePage(c);

    let identity;
    try {
      identity = await completeGoogleSignIn(deps, {
        clientId: google.clientId,
        clientSecret: google.clientSecret,
        redirectUri: `${resolveIssuer(c.env, c.req.url)}/login/google/callback`,
        code,
        codeVerifier: flow.code_verifier,
        nonce: flow.nonce,
      });
    } catch (e) {
      if (e instanceof GoogleSignInError) return failurePage(c);
      throw e;
    }

    return finishSiteLogin(c, deps, { ...identity, provider: "google" }, flow);
  });

  // ---------- LINE／Apple（ADR 0068）：流程和 Google 相同，回來的網址各自一個 ----------
  for (const provider of ["line", "apple"] as const) {
    app.get(`/login/${provider}`, async (c) => {
      if (!enabledProviders(c.env).includes(provider)) return failurePage(c, 503);
      const flowId = c.req.query("flow") ?? "";
      const flow = await getOpenLoginFlow(c.env.DB, flowId, deps.now());
      if (!flow || !(await flowBelongsToBrowser(c, flow.browser_hash))) return redirectToLogin(c, deps, "/");
      const state = randomToken();
      const nonce = randomToken();
      await startLoginFlow(c.env.DB, flow.id, state, nonce, randomToken(48));
      const redirectUri = `${resolveIssuer(c.env, c.req.url)}${callbackPath(provider)}`;
      c.header("cache-control", "no-store");
      return c.redirect(
        provider === "line"
          ? lineAuthorizeUrl({ channelId: lineConfig(c.env)?.channelId ?? "", redirectUri, state, nonce })
          : appleAuthorizeUrl({ clientId: appleConfig(c.env)?.clientId ?? "", redirectUri, state, nonce }),
        302,
      );
    });

    app.get(callbackPath(provider), async (c) => providerCallback(c, deps, provider, { state: c.req.query("state"), code: c.req.query("code"), error: c.req.query("error"), user: c.req.query("user") }));
  }

  // Apple 把結果用 POST 送回來：先換成同網址的 GET（見 appleHopPage）。
  app.post(callbackPath("apple"), async (c) => {
    const form: Record<string, string> = {};
    try {
      for (const [k, v] of (await c.req.formData()).entries()) if (typeof v === "string") form[k] = v;
    } catch {
      return failurePage(c);
    }
    return appleHopPage(c, form);
  });
}

async function providerCallback(c: C, deps: Deps, provider: Exclude<Provider, "google">, q: { state?: string; code?: string; error?: string; user?: string }) {
  if (!isProvider(provider) || !q.state) return failurePage(c);
  if (isRelayState(q.state)) return relayCallback(c, deps, { state: q.state, code: q.code, error: q.error, user: q.user, provider });
  const flow = await consumeLoginFlowByState(c.env.DB, q.state, deps.now());
  // Login CSRF protection: the flow must have been started in this same browser.
  if (!flow || !flow.nonce || !(await flowBelongsToBrowser(c, flow.browser_hash))) return failurePage(c);
  clearCookie(c, FLOW_COOKIE);
  if (!q.code || q.error) return failurePage(c);
  const redirectUri = `${resolveIssuer(c.env, c.req.url)}${callbackPath(provider)}`;
  let identity: ProviderIdentity;
  try {
    if (provider === "line") {
      const cfg = lineConfig(c.env);
      if (!cfg) return failurePage(c, 503);
      identity = await completeLineSignIn(deps, cfg, { redirectUri, code: q.code, nonce: flow.nonce });
    } else {
      const cfg = appleConfig(c.env);
      if (!cfg) return failurePage(c, 503);
      identity = await completeAppleSignIn(deps, cfg, { redirectUri, code: q.code, nonce: flow.nonce, user: q.user });
    }
  } catch (e) {
    if (e instanceof ProviderSignInError) return failurePage(c);
    throw e;
  }
  return finishSiteLogin(c, deps, identity, flow);
}
