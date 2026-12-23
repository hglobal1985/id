// 同一部裝置只登入一次（杜杜龍 2026-12-15，ADR 0065）。
//   · 一次性登入通行證：已登入的網頁向中央要一張通行證，交給「安裝到主畫面的 App／另一個瀏覽器」換成它自己的登入。
//       POST /v1/auth/transfer          （會員 Token）→ {transfer_code, expires_in}
//       POST /v1/auth/transfer/redeem   {app_id, transfer_code} → 和 Google 登入一樣的回應
//   · 會員的通行金鑰（Face ID／指紋／裝置解鎖）：登入後建立一次，同一部裝置的每個瀏覽器、主畫面 App 都能用它登入。
//       GET  /v1/me/passkeys、POST /v1/me/passkeys/register/options、POST /v1/me/passkeys/register/verify、DELETE /v1/me/passkeys/{id}
//       POST /v1/auth/passkey/options {app_id}、POST /v1/auth/passkey/verify {app_id, …} → 和 Google 登入一樣的回應
// 通行金鑰的網域（rpId）是整個生態系共用的上層網域（id.hglobal1985.com → hglobal1985.com），所以每一款 App 的網頁版都能用同一把。
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { AppBindings } from "../env";
import type { Deps } from "../deps";
import { errorBody, json, err } from "../errors";
import { resolveIssuer } from "../oidc/config";
import { base64url } from "../lib/crypto";
import { ALG_ES256, ALG_RS256, SUPPORTED_ALGS, checkCeremony, decode, importPublicKey, parseClientData, randomChallenge, verifySignature } from "../auth/webauthn";
import { consumeChallenge, newChallenge } from "../db/passkeys";
import { createAppSession, getApp } from "../db/apps";
import { getMember } from "../db/identity";
import { memberName } from "../db/couples";
import { auditStatement, writeAudit } from "../db/audit";
import type { AppEntry } from "../apps/registry";
import { bearerAuth } from "./auth";
import { SignInSchema, fail, limited, resolveApp, tokenPair } from "./app-auth";
import { MEMBER_PASSKEY_MAX, addMemberPasskey, createTransfer, deleteMemberPasskey, listMemberPasskeys, memberPasskeyByCredential, redeemTransfer, touchMemberPasskey } from "../db/quick-login";
import { isTransient } from "../lib/transient";

type C = Context<AppBindings>;
const Any = z.record(z.string(), z.unknown());
const security = [{ bearer: [] }];
const B64 = z.string().min(1).max(4096);
const DeviceLabel = z.string().max(200).optional();

/** 通行金鑰的網域：登入中心網址的上層網域（最後兩段），例如 id.hglobal1985.com → hglobal1985.com。 */
export function passkeyRpId(issuer: string): string {
  const host = new URL(issuer).hostname;
  const parts = host.split(".");
  return parts.length <= 2 ? host : parts.slice(-2).join(".");
}
/** 這款 App 可以做通行金鑰的網頁來源：登入中心自己，加上 App 登記的網頁版來源裡屬於同一個上層網域的。 */
function passkeyOrigins(issuer: string, app: AppEntry | null): string[] {
  const rp = passkeyRpId(issuer);
  const ok = (o: string) => {
    try {
      const h = new URL(o).hostname;
      return h === rp || h.endsWith("." + rp);
    } catch {
      return false;
    }
  };
  return [issuer, ...(app?.web_origins ?? [])].filter(ok);
}

const transferRoute = createRoute({
  method: "post",
  path: "/v1/auth/transfer",
  tags: ["app sign-in"],
  summary: "A one-time sign-in pass for the same member in another place on the device (the App installed to the home screen, another browser).",
  description:
    "Called by a signed-in App with the member's access token. `purpose` \"install\" (default): for the App added to the home screen, valid 24 hours; \"switch\": to continue in another browser right now, valid 10 minutes. " +
    "Returns `{transfer_code, expires_in}`. The code works once, only for this App, and only at POST /v1/auth/transfer/redeem. Never log it; put it only in the address the other place opens (and remove it from the address after redeeming).",
  security,
  request: { body: { required: false, content: json(z.object({ purpose: z.enum(["install", "switch"]).optional() }).strict()) } },
  responses: { 200: { description: "Pass", content: json(z.object({ transfer_code: z.string(), expires_in: z.number().int() })) }, 401: err("unauthenticated"), 403: err("forbidden") },
});
const redeemRoute = createRoute({
  method: "post",
  path: "/v1/auth/transfer/redeem",
  tags: ["app sign-in"],
  summary: "Exchange a one-time sign-in pass for this place's own sign-in (same answer as POST /v1/auth/google).",
  description: "No token needed. A pass that is unknown, used, expired or made for another App → 401 invalid_transfer (show the normal sign-in; never an error page). The member's other sign-ins are untouched.",
  request: { body: { required: true, content: json(z.object({ app_id: z.string().max(64), transfer_code: z.string().max(200), device_label: DeviceLabel }).strict()) } },
  responses: { 200: { description: "Signed in", content: json(SignInSchema) }, 401: err("invalid_transfer"), 403: err("app_unavailable / account_disabled"), 404: err("app_not_found"), 429: err("rate_limited"), 503: err("server_error") },
});

const listRoute = createRoute({
  method: "get",
  path: "/v1/me/passkeys",
  tags: ["app sign-in"],
  summary: "The member's passkeys (快速登入: Face ID / fingerprint / device unlock).",
  description: "Returns `{has_passkey, passkeys: [{id, name, created_at, last_used_at}], rp_id, max}`. An App creates one right after the first sign-in when `has_passkey` is false.",
  security,
  responses: { 200: { description: "Passkeys", content: json(Any) }, 401: err("unauthenticated") },
});
const regOptionsRoute = createRoute({
  method: "post",
  path: "/v1/me/passkeys/register/options",
  tags: ["app sign-in"],
  summary: "Start creating a passkey for the signed-in member (WebAuthn creation options).",
  description:
    "Pass the answer to `navigator.credentials.create({publicKey})` after turning `challenge`, `user.id` and every `excludeCredentials[].id` from base64url into bytes. The rp id is the ecosystem's parent domain, so the passkey works in every browser and home-screen App on the device and on every App's web version. " +
    "Needs an App sign-in token; the page must be on one of the App's registered web origins under that domain. Valid 5 minutes.",
  security,
  responses: { 200: { description: "Creation options", content: json(Any) }, 400: err("invalid_passkey"), 401: err("unauthenticated"), 403: err("forbidden") },
});
const regVerifyRoute = createRoute({
  method: "post",
  path: "/v1/me/passkeys/register/verify",
  tags: ["app sign-in"],
  summary: "Finish creating the passkey.",
  description:
    "Send base64url values from the created credential: `credential_id` (rawId), `client_data_json` (response.clientDataJSON), `authenticator_data` (response.getAuthenticatorData()), `public_key` (response.getPublicKey(), SPKI), `alg` (response.getPublicKeyAlgorithm(): -7 or -257), optional `name` (shown in the list, ≤40). Returns `{id, ok: true}`. Already saved → 409 passkey_exists (treat as done).",
  security,
  request: { body: { required: true, content: json(z.object({ credential_id: B64, client_data_json: B64, authenticator_data: B64, public_key: B64, alg: z.number().int(), name: z.string().max(80).optional() }).strict()) } },
  responses: { 200: { description: "Saved", content: json(Any) }, 400: err("invalid_passkey"), 401: err("unauthenticated"), 403: err("forbidden"), 409: err("passkey_exists") },
});
const deleteRoute = createRoute({
  method: "delete",
  path: "/v1/me/passkeys/{id}",
  tags: ["app sign-in"],
  summary: "Remove one of the member's passkeys (the device's own copy is removed by the member in the device settings).",
  security,
  request: { params: z.object({ id: z.string().max(64) }) },
  responses: { 200: { description: "Removed", content: json(Any) }, 401: err("unauthenticated"), 404: err("not_found") },
});
const signOptionsRoute = createRoute({
  method: "post",
  path: "/v1/auth/passkey/options",
  tags: ["app sign-in"],
  summary: "Start signing in with a passkey (no token needed).",
  description:
    "Returns `{challenge, rpId, userVerification: \"required\", timeout}` for `navigator.credentials.get({publicKey})` (turn `challenge` into bytes; no allowCredentials: the device offers the member's passkey for this domain). Valid 5 minutes, one use.",
  request: { body: { required: true, content: json(z.object({ app_id: z.string().max(64) }).strict()) } },
  responses: { 200: { description: "Request options", content: json(Any) }, 403: err("app_unavailable"), 404: err("app_not_found"), 429: err("rate_limited") },
});
const signVerifyRoute = createRoute({
  method: "post",
  path: "/v1/auth/passkey/verify",
  tags: ["app sign-in"],
  summary: "Finish signing in with a passkey (same answer as POST /v1/auth/google).",
  description:
    "Send base64url values from the assertion: `credential_id` (rawId), `client_data_json` (response.clientDataJSON), `authenticator_data` (response.authenticatorData, a property here, not a function), `signature` (response.signature). Any failed check → 401 invalid_passkey (fall back to the normal sign-in; do not explain which check failed). A disabled account → 403 account_disabled.",
  request: { body: { required: true, content: json(z.object({ app_id: z.string().max(64), credential_id: B64, client_data_json: B64, authenticator_data: B64, signature: B64, device_label: DeviceLabel }).strict()) } },
  responses: { 200: { description: "Signed in", content: json(SignInSchema) }, 401: err("invalid_passkey"), 403: err("app_unavailable / account_disabled"), 404: err("app_not_found"), 429: err("rate_limited"), 503: err("server_error") },
});

export function registerAppQuickRoutes(app: OpenAPIHono<AppBindings>, deps: Deps) {
  app.use("/v1/auth/transfer", bearerAuth(deps));
  const label = (v: string | undefined) => v?.replace(/\p{Cc}/gu, "").trim().slice(0, 80) || null;
  const badKey = (c: C, msg: string) => c.json(errorBody("invalid_passkey", msg, c.get("requestId")), 400);

  /** 發登入：會員要是啟用中；回應和 Google 登入相同。 */
  async function signIn(c: C, a: AppEntry, memberId: string, deviceLabel: string | undefined, method: "transfer" | "passkey") {
    const now = deps.now();
    const requestId = c.get("requestId");
    const member = await getMember(c.env.DB, memberId);
    if (!member || member.status !== "active") {
      await writeAudit(c.env.DB, { actorType: "member", actorId: memberId, action: "app.login", appId: a.app_id, result: "denied", requestId, detail: { reason: member?.status ?? "unknown", method } }, now);
      return fail(c, 403, "account_disabled", "This account cannot sign in");
    }
    if (!c.env.OIDC_SIGNING_JWK) return fail(c, 503, "server_error", "Sign-in is not configured");
    const { session, refreshToken } = await createAppSession(c.env.DB, { memberId, appId: a.app_id, scope: a.scopes.join(" "), deviceLabel: label(deviceLabel), requestId, method }, now);
    const tokens = await tokenPair(c.env, deps, resolveIssuer(c.env, c.req.url), session, refreshToken);
    return c.json({ ...tokens, user: { member_id: member.id, status: member.status, is_new: false } }, 200);
  }

  app.openapi(transferRoute, async (c) => {
    const auth = c.get("auth");
    c.header("cache-control", "no-store");
    if (!auth.appId) return fail(c, 403, "forbidden", "Only for App sign-in tokens") as never;
    const body = (await c.req.json().catch(() => ({}))) as { purpose?: unknown };
    const purpose = body.purpose === "switch" ? "switch" : "install";
    const t = await createTransfer(c.env.DB, { memberId: auth.memberId, appId: auth.appId, purpose, requestId: c.get("requestId") }, deps.now());
    return c.json({ transfer_code: t.code, expires_in: t.expiresIn }, 200);
  });

  app.openapi(redeemRoute, async (c) => {
    const busy = await limited(c);
    if (busy) return busy as never;
    c.header("cache-control", "no-store");
    const body = c.req.valid("json");
    const a = await resolveApp(c, deps, body.app_id);
    if (a === "unknown") return fail(c, 404, "app_not_found", "Unknown app") as never;
    if (a === "unavailable") return fail(c, 403, "app_unavailable", "This app is not available") as never;
    const r = await redeemTransfer(c.env.DB, body.transfer_code, a.app_id, deps.now());
    if (!r) return fail(c, 401, "invalid_transfer", "Please sign in") as never;
    return (await signIn(c, a, r.memberId, body.device_label, "transfer")) as never;
  });

  app.openapi(listRoute, async (c) => {
    const rows = await listMemberPasskeys(c.env.DB, c.get("auth").memberId);
    c.header("cache-control", "no-store");
    return c.json({ has_passkey: rows.length > 0, passkeys: rows.map((p) => ({ id: p.id, name: p.name, created_at: p.created_at, last_used_at: p.last_used_at })), rp_id: passkeyRpId(resolveIssuer(c.env, c.req.url)), max: MEMBER_PASSKEY_MAX }, 200);
  });

  app.openapi(regOptionsRoute, async (c) => {
    const auth = c.get("auth");
    c.header("cache-control", "no-store");
    if (!auth.appId) return fail(c, 403, "forbidden", "Only for App sign-in tokens") as never;
    const existing = await listMemberPasskeys(c.env.DB, auth.memberId);
    if (existing.length >= MEMBER_PASSKEY_MAX) return badKey(c, `最多只能建立 ${MEMBER_PASSKEY_MAX} 個快速登入`) as never;
    const issuer = resolveIssuer(c.env, c.req.url);
    const challenge = randomChallenge();
    await newChallenge(c.env.DB, auth.memberId, "member_register", challenge, deps.now());
    const name = (await memberName(c.env.DB, auth.memberId)) ?? "會員";
    return c.json(
      {
        challenge,
        rp: { id: passkeyRpId(issuer), name: "會員中心" },
        user: { id: base64url(new TextEncoder().encode(auth.memberId)), name, displayName: name },
        pubKeyCredParams: SUPPORTED_ALGS.map((alg) => ({ type: "public-key", alg })),
        excludeCredentials: existing.map((p) => ({ type: "public-key", id: p.credential_id })),
        // 存在裝置上、可以直接列出來選（不用先輸入帳號），而且一定要 Face ID／指紋／裝置密碼。
        authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
        attestation: "none",
        timeout: 120000,
      },
      200,
    );
  });

  app.openapi(regVerifyRoute, async (c) => {
    const auth = c.get("auth");
    if (!auth.appId) return fail(c, 403, "forbidden", "Only for App sign-in tokens") as never;
    const b = c.req.valid("json");
    const cdj = decode(b.client_data_json), ad = decode(b.authenticator_data), spki = decode(b.public_key), credId = decode(b.credential_id);
    if (!cdj || !ad || !spki || !credId || !(SUPPORTED_ALGS as readonly number[]).includes(b.alg)) return badKey(c, "資料格式不正確") as never;
    const cd = parseClientData(cdj);
    const issuer = resolveIssuer(c.env, c.req.url);
    const a = await getApp(c.env.DB, auth.appId, deps.now());
    if (!cd || !passkeyOrigins(issuer, a ?? null).includes(cd.origin)) return badKey(c, "這個網頁不能建立快速登入") as never;
    if (!(await consumeChallenge(c.env.DB, auth.memberId, "member_register", cd.challenge, deps.now()))) return badKey(c, "驗證碼已過期，請重新操作") as never;
    const parsed = await checkCeremony({ type: "webauthn.create", clientDataJSON: cdj, authenticatorData: ad, challenge: cd.challenge, origin: cd.origin, rpId: passkeyRpId(issuer) });
    if (!parsed?.credentialId || base64url(parsed.credentialId) !== b.credential_id) return badKey(c, "快速登入建立失敗") as never;
    if (!(await importPublicKey(spki, b.alg))) return badKey(c, "公鑰格式不正確") as never;
    if (await memberPasskeyByCredential(c.env.DB, b.credential_id)) return c.json(errorBody("passkey_exists", "這個快速登入已經建立過了", c.get("requestId")), 409) as never;
    try {
      const id = await addMemberPasskey(c.env.DB, { memberId: auth.memberId, credentialId: b.credential_id, publicKey: b.public_key, alg: b.alg, signCount: parsed.signCount, name: b.name?.trim() || "我的裝置", appId: auth.appId, requestId: c.get("requestId") }, deps.now());
      return c.json({ id, ok: true }, 200);
    } catch (e) {
      if (isTransient(e)) throw e; // 連不上資料庫不是「已經建立過」
      return c.json(errorBody("passkey_exists", "這個快速登入已經建立過了", c.get("requestId")), 409) as never;
    }
  });

  app.openapi(deleteRoute, async (c) => {
    const auth = c.get("auth");
    const id = c.req.valid("param").id;
    if (!(await deleteMemberPasskey(c.env.DB, auth.memberId, id))) return c.json(errorBody("not_found", "找不到這個快速登入", c.get("requestId")), 404) as never;
    await auditStatement(c.env.DB, { actorType: "member", actorId: auth.memberId, action: "member_passkey.remove", targetType: "passkey", targetId: id, appId: auth.appId ?? null, result: "success", requestId: c.get("requestId") }, deps.now()).run();
    return c.json({ ok: true }, 200);
  });

  app.openapi(signOptionsRoute, async (c) => {
    const busy = await limited(c);
    if (busy) return busy as never;
    c.header("cache-control", "no-store");
    const a = await resolveApp(c, deps, c.req.valid("json").app_id);
    if (a === "unknown") return fail(c, 404, "app_not_found", "Unknown app") as never;
    if (a === "unavailable") return fail(c, 403, "app_unavailable", "This app is not available") as never;
    const challenge = randomChallenge();
    await newChallenge(c.env.DB, "", "member_signin", challenge, deps.now());
    return c.json({ challenge, rpId: passkeyRpId(resolveIssuer(c.env, c.req.url)), userVerification: "required", timeout: 120000 }, 200);
  });

  app.openapi(signVerifyRoute, async (c) => {
    const busy = await limited(c);
    if (busy) return busy as never;
    c.header("cache-control", "no-store");
    const b = c.req.valid("json");
    const a = await resolveApp(c, deps, b.app_id);
    if (a === "unknown") return fail(c, 404, "app_not_found", "Unknown app") as never;
    if (a === "unavailable") return fail(c, 403, "app_unavailable", "This app is not available") as never;
    // 任何一項檢查沒過都回同一個答案，不透露是哪一項。
    const no = () => fail(c, 401, "invalid_passkey", "Please sign in") as never;
    const cdj = decode(b.client_data_json), ad = decode(b.authenticator_data), sig = decode(b.signature);
    if (!cdj || !ad || !sig) return no();
    const cd = parseClientData(cdj);
    const issuer = resolveIssuer(c.env, c.req.url);
    if (!cd || !passkeyOrigins(issuer, a).includes(cd.origin)) return no();
    if (!(await consumeChallenge(c.env.DB, "", "member_signin", cd.challenge, deps.now()))) return no();
    const pk = await memberPasskeyByCredential(c.env.DB, b.credential_id);
    if (!pk) return no();
    const parsed = await checkCeremony({ type: "webauthn.get", clientDataJSON: cdj, authenticatorData: ad, challenge: cd.challenge, origin: cd.origin, rpId: passkeyRpId(issuer) });
    const key = parsed ? await importPublicKey(decode(pk.public_key) ?? new Uint8Array(), pk.alg) : null;
    if (!parsed || !key || !(await verifySignature({ publicKey: key, alg: pk.alg === ALG_RS256 ? ALG_RS256 : ALG_ES256, authenticatorData: ad, clientDataJSON: cdj, signature: sig }))) return no();
    // 會跟著雲端同步的金鑰（iCloud 鑰匙圈、Google 密碼管理工具）計數器永遠是 0，不檢查；有計數器的只增不減。
    if ((pk.sign_count > 0 || parsed.signCount > 0) && parsed.signCount <= pk.sign_count) return no();
    await touchMemberPasskey(c.env.DB, pk.id, parsed.signCount, deps.now());
    return (await signIn(c, a, pk.member_id, b.device_label, "passkey")) as never;
  });
}
