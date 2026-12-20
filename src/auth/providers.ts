// LINE 登入與 Apple 登入（杜杜龍 2026-12-20，ADR 0068）。Google 仍在 google.ts，這裡只放新增的兩種。
// 金鑰只放 Worker 的機密設定；沒設定的登入方式就當作沒開通（GET /v1/auth/providers 不會列出、按鈕不會出現）。
import type { Deps } from "../deps";
import type { Env } from "../env";
import { base64url, base64urlDecode, utf8 } from "../lib/crypto";
import { verifyJwt, type PublicJwk } from "../lib/jwt";
import { epochSeconds } from "../lib/time";

export const PROVIDERS = ["google", "line", "apple"] as const;
export type Provider = (typeof PROVIDERS)[number];
export const PROVIDER_LABELS: Readonly<Record<Provider, string>> = { google: "Google", line: "LINE", apple: "Apple" };

export function isProvider(v: unknown): v is Provider {
  return typeof v === "string" && (PROVIDERS as readonly string[]).includes(v);
}

/** 一個登入方式驗證過的身分。 */
export interface ProviderIdentity {
  provider: Provider;
  sub: string;
  email?: string;
  emailVerified: boolean;
  /** Apple「隱藏我的電子郵件」的代轉信箱：可以存，但不當聯絡信箱、不拿來比對同一個人。 */
  privateEmail?: boolean;
  name?: string;
  picture?: string;
}

export class ProviderSignInError extends Error {}

export const LINE_AUTH_URL = "https://access.line.me/oauth2/v2.1/authorize";
export const LINE_TOKEN_URL = "https://api.line.me/oauth2/v2.1/token";
export const LINE_VERIFY_URL = "https://api.line.me/oauth2/v2.1/verify";
export const APPLE_AUTH_URL = "https://appleid.apple.com/auth/authorize";
export const APPLE_TOKEN_URL = "https://appleid.apple.com/auth/token";
export const APPLE_JWKS_URL = "https://appleid.apple.com/auth/keys";
export const APPLE_ISSUER = "https://appleid.apple.com";

export interface LineConfig {
  channelId: string;
  channelSecret: string;
}
export interface AppleConfig {
  /** Services ID（網頁版登入用的 client_id）。 */
  clientId: string;
  teamId: string;
  keyId: string;
  /** .p8 檔的內容（PEM）。 */
  privateKey: string;
}

export function lineConfig(env: Env): LineConfig | null {
  const channelId = env.LINE_CHANNEL_ID?.trim();
  const channelSecret = env.LINE_CHANNEL_SECRET?.trim();
  return channelId && channelSecret ? { channelId, channelSecret } : null;
}

export function appleConfig(env: Env): AppleConfig | null {
  const clientId = env.APPLE_SERVICES_ID?.trim();
  const teamId = env.APPLE_TEAM_ID?.trim();
  const keyId = env.APPLE_KEY_ID?.trim();
  const privateKey = env.APPLE_PRIVATE_KEY?.trim();
  return clientId && teamId && keyId && privateKey ? { clientId, teamId, keyId, privateKey } : null;
}

/** 已經開通的登入方式（固定順序 Google、LINE、Apple）。沒有簽章金鑰時一律不開。 */
export function enabledProviders(env: Env): Provider[] {
  if (!env.OIDC_SIGNING_JWK) return [];
  const out: Provider[] = [];
  if (env.GOOGLE_CLIENT_ID?.trim() && env.GOOGLE_CLIENT_SECRET?.trim()) out.push("google");
  if (lineConfig(env)) out.push("line");
  if (appleConfig(env)) out.push("apple");
  return out;
}

// ---------- LINE ----------

/** bot_prompt=normal：同一個授權畫面順便勾「加入官方帳號好友」。不帶 disable_auto_login，LINE App 內建瀏覽器可以自動登入。 */
export function lineAuthorizeUrl(p: { channelId: string; redirectUri: string; state: string; nonce: string }): string {
  const u = new URL(LINE_AUTH_URL);
  u.search = new URLSearchParams({
    response_type: "code",
    client_id: p.channelId,
    redirect_uri: p.redirectUri,
    state: p.state,
    scope: "openid profile email",
    nonce: p.nonce,
    bot_prompt: "normal",
  }).toString();
  return u.toString();
}

/** 用授權碼換 ID Token，再請 LINE 驗證（簽章、頻道、期限、nonce 都由 LINE 的驗證端點檢查）。 */
export async function completeLineSignIn(deps: Deps, cfg: LineConfig, p: { redirectUri: string; code: string; nonce: string }): Promise<ProviderIdentity> {
  const res = await deps.fetch(LINE_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: p.code, redirect_uri: p.redirectUri, client_id: cfg.channelId, client_secret: cfg.channelSecret }).toString(),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new ProviderSignInError("token exchange failed");
  const tokens = (await res.json()) as { id_token?: string };
  if (typeof tokens.id_token !== "string" || tokens.id_token.length > 8192) throw new ProviderSignInError("no id_token");
  const check = await deps.fetch(LINE_VERIFY_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ id_token: tokens.id_token, client_id: cfg.channelId, nonce: p.nonce }).toString(),
    signal: AbortSignal.timeout(8000),
  });
  if (!check.ok) throw new ProviderSignInError("id_token invalid");
  const c = (await check.json()) as Record<string, unknown>;
  if (c.aud !== cfg.channelId || c.nonce !== p.nonce) throw new ProviderSignInError("id_token invalid");
  if (typeof c.sub !== "string" || !c.sub || c.sub.length > 255) throw new ProviderSignInError("no sub");
  const email = typeof c.email === "string" && c.email.includes("@") ? c.email : undefined;
  return {
    provider: "line",
    sub: c.sub,
    email,
    // LINE 只會給會員在 LINE 裡驗證過的信箱（沒有另外的 email_verified 欄位）。
    emailVerified: !!email,
    name: typeof c.name === "string" ? c.name : undefined,
    picture: typeof c.picture === "string" && c.picture.startsWith("https://") ? c.picture : undefined,
  };
}

// ---------- Apple ----------

/** 要名字與信箱時 Apple 規定用 form_post（結果用 POST 送回來）。 */
export function appleAuthorizeUrl(p: { clientId: string; redirectUri: string; state: string; nonce: string }): string {
  const u = new URL(APPLE_AUTH_URL);
  u.search = new URLSearchParams({
    response_type: "code",
    response_mode: "form_post",
    client_id: p.clientId,
    redirect_uri: p.redirectUri,
    state: p.state,
    scope: "name email",
    nonce: p.nonce,
  }).toString();
  return u.toString();
}

let appleKey: { pem: string; key: CryptoKey } | null = null;

/** Apple 的 client_secret：用 .p8 金鑰簽的 ES256 JWT（5 分鐘有效，每次換碼現簽）。 */
export async function appleClientSecret(cfg: AppleConfig, now: Date): Promise<string> {
  if (!appleKey || appleKey.pem !== cfg.privateKey) {
    const der = Uint8Array.from(atob(cfg.privateKey.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "")), (ch) => ch.charCodeAt(0));
    appleKey = { pem: cfg.privateKey, key: await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]) };
  }
  const iat = epochSeconds(now);
  const input = `${base64url(utf8(JSON.stringify({ alg: "ES256", kid: cfg.keyId })))}.${base64url(utf8(JSON.stringify({ iss: cfg.teamId, iat, exp: iat + 300, aud: APPLE_ISSUER, sub: cfg.clientId })))}`;
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, appleKey.key, utf8(input)));
  return `${input}.${base64url(sig)}`;
}

let appleJwks: { keys: PublicJwk[]; until: number } | null = null;

async function appleKeys(deps: Deps, force = false): Promise<PublicJwk[]> {
  const now = epochSeconds(deps.now());
  if (!force && appleJwks && appleJwks.until > now) return appleJwks.keys;
  const res = await deps.fetch(APPLE_JWKS_URL, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new ProviderSignInError("jwks fetch failed");
  const keys = (((await res.json()) as { keys?: PublicJwk[] }).keys ?? []).filter((k) => k.kty === "RSA" && typeof k.kid === "string");
  appleJwks = { keys, until: now + 3600 };
  return keys;
}

/** Test hook. */
export function resetProviderCaches(): void {
  appleJwks = null;
  appleKey = null;
}

const truthy = (v: unknown) => v === true || v === "true";

/** 驗證 Apple 的 ID Token（簽章、發行者、期限、對象）。nonce 由呼叫端比對。 */
export async function verifyAppleIdToken(deps: Deps, idToken: string, audiences: readonly string[]): Promise<ProviderIdentity & { nonce: string | null }> {
  if (idToken.length > 8192 || !audiences.length) throw new ProviderSignInError("id_token invalid");
  const now = epochSeconds(deps.now());
  let claims;
  try {
    claims = await verifyJwt(idToken, await appleKeys(deps), { issuer: APPLE_ISSUER, now });
  } catch (e) {
    if (e instanceof ProviderSignInError) throw e;
    if ((e as Error).message !== "kid") throw new ProviderSignInError("id_token invalid");
    try {
      claims = await verifyJwt(idToken, await appleKeys(deps, true), { issuer: APPLE_ISSUER, now });
    } catch {
      throw new ProviderSignInError("id_token invalid");
    }
  }
  if (typeof claims.aud !== "string" || !audiences.includes(claims.aud)) throw new ProviderSignInError("audience");
  if (typeof claims.sub !== "string" || !claims.sub || claims.sub.length > 255) throw new ProviderSignInError("no sub");
  const email = typeof claims.email === "string" && claims.email.includes("@") ? claims.email : undefined;
  return {
    provider: "apple",
    sub: claims.sub,
    email,
    emailVerified: !!email && truthy(claims.email_verified),
    privateEmail: truthy(claims.is_private_email) || !!email?.toLowerCase().endsWith("@privaterelay.appleid.com"),
    nonce: typeof claims.nonce === "string" ? claims.nonce : null,
  };
}

/** Apple 只在第一次授權時，用表單的 user 欄位給名字（JSON：{"name":{"firstName","lastName"}}）。中文名字是「姓＋名」。 */
export function appleNameOf(userJson: string | undefined): string | undefined {
  if (!userJson || userJson.length > 2000) return undefined;
  try {
    const n = (JSON.parse(userJson) as { name?: { firstName?: unknown; lastName?: unknown } }).name;
    const first = typeof n?.firstName === "string" ? n.firstName.trim() : "";
    const last = typeof n?.lastName === "string" ? n.lastName.trim() : "";
    const cjk = /[\u3400-\u9fff]/.test(first + last);
    const name = (cjk ? `${last}${first}` : `${first} ${last}`).trim().replace(/\p{Cc}/gu, "");
    return name ? name.slice(0, 100) : undefined;
  } catch {
    return undefined;
  }
}

export async function completeAppleSignIn(deps: Deps, cfg: AppleConfig, p: { redirectUri: string; code: string; nonce: string; user?: string }): Promise<ProviderIdentity> {
  const res = await deps.fetch(APPLE_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: p.code, redirect_uri: p.redirectUri, client_id: cfg.clientId, client_secret: await appleClientSecret(cfg, deps.now()) }).toString(),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new ProviderSignInError("token exchange failed");
  const tokens = (await res.json()) as { id_token?: string };
  if (typeof tokens.id_token !== "string") throw new ProviderSignInError("no id_token");
  const { nonce, ...identity } = await verifyAppleIdToken(deps, tokens.id_token, [cfg.clientId]);
  if (nonce !== p.nonce) throw new ProviderSignInError("nonce mismatch");
  return { ...identity, name: appleNameOf(p.user) };
}

/** base64url 解碼成文字（讀 JWT 內容用，不驗證）。 */
export function peekJwt(token: string): { header: Record<string, unknown>; payload: Record<string, unknown> } | null {
  try {
    const [h, p] = token.split(".");
    const dec = (s: string) => JSON.parse(new TextDecoder().decode(base64urlDecode(s))) as Record<string, unknown>;
    return h && p ? { header: dec(h), payload: dec(p) } : null;
  } catch {
    return null;
  }
}
