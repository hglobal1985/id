/// <reference types="node" />
// 多種登入方式（LINE、Apple）、自動連結、會員自己連結與取消連結（杜杜龍 2026-12-20，ADR 0068）。
import { describe, it, expect, beforeEach } from "vitest";
import { createApp } from "../src/app";
import { createTestD1, type TestD1 } from "./helpers/d1.mjs";
import { clearAppCache } from "../src/db/apps";
import { importSigningKey, signJwt } from "../src/lib/jwt";
import { GOOGLE_JWKS_URL, GOOGLE_TOKEN_URL, resetGoogleKeyCache } from "../src/auth/google";
import { APPLE_JWKS_URL, APPLE_TOKEN_URL, LINE_TOKEN_URL, LINE_VERIFY_URL, appleNameOf, resetProviderCaches } from "../src/auth/providers";
import { maskEmail } from "../src/api/identities";
import type { Env } from "../src/env";
import { createHash } from "node:crypto";

const ISSUER = "https://id.test.example";
const sha256Hex = (s: string) => createHash("sha256").update(s).digest("hex");

async function newPrivateJwk(kid: string): Promise<string> {
  const { privateKey } = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return JSON.stringify({ ...(await crypto.subtle.exportKey("jwk", privateKey)), kid });
}
const jwk = await newPrivateJwk("id-test");
const googleKey = await importSigningKey(await newPrivateJwk("google-1"));
const appleKey = await importSigningKey(await newPrivateJwk("apple-1"));
// Apple 的 .p8 金鑰（測試用現產生一把）
const ec = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
const DASH = "-".repeat(5);
const P8 = `${DASH}BEGIN ${"PRIVATE"} KEY${DASH}\n${Buffer.from(await crypto.subtle.exportKey("pkcs8", ec.privateKey)).toString("base64")}\n${DASH}END ${"PRIVATE"} KEY${DASH}`;

let db: TestD1;
let env: Env;
let app: ReturnType<typeof createApp>;
let now: Date;
/** LINE／Apple／Google 這次登入會回的身分。 */
let line: { sub: string; name?: string; picture?: string; email?: string };
let apple: Record<string, unknown>;
let google: Record<string, unknown>;
let lineNonce = "";
let appleSecrets: string[] = [];

const fetchStub: typeof fetch = async (input, init) => {
  const url = String(input);
  const body = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")));
  const iat = Math.floor(now.getTime() / 1000);
  if (url === LINE_TOKEN_URL) {
    if (body.code !== "line-code" || body.client_secret !== "line-secret" || body.client_id !== "line-channel") return new Response("bad", { status: 400 });
    return Response.json({ id_token: "LINE.ID.TOKEN" });
  }
  if (url === LINE_VERIFY_URL) {
    if (body.id_token !== "LINE.ID.TOKEN") return new Response("bad", { status: 400 });
    return Response.json({ iss: "https://access.line.me", aud: "line-channel", exp: iat + 3600, nonce: lineNonce || body.nonce, ...line });
  }
  if (url === APPLE_TOKEN_URL) {
    appleSecrets.push(body.client_secret ?? "");
    if (body.code !== "apple-code" || body.client_id !== "com.hglobal1985.id.web") return new Response("bad", { status: 400 });
    return Response.json({ id_token: await signJwt({ iss: "https://appleid.apple.com", aud: "com.hglobal1985.id.web", iat, exp: iat + 600, ...apple }, appleKey) });
  }
  if (url === APPLE_JWKS_URL) return Response.json({ keys: [appleKey.publicJwk] });
  if (url === GOOGLE_TOKEN_URL) return Response.json({ id_token: await signJwt({ iss: "https://accounts.google.com", aud: "google-client", iat, exp: iat + 600, ...google }, googleKey) });
  if (url === GOOGLE_JWKS_URL) return Response.json({ keys: [googleKey.publicJwk] }, { headers: { "cache-control": "max-age=3600" } });
  throw new Error(`unexpected fetch ${url}`);
};

beforeEach(() => {
  now = new Date("2026-12-20T02:00:00Z");
  db = createTestD1();
  env = {
    DB: db,
    ENVIRONMENT: "test",
    ISSUER,
    OIDC_SIGNING_JWK: jwk,
    GOOGLE_CLIENT_ID: "google-client",
    GOOGLE_CLIENT_SECRET: "x",
    LINE_CHANNEL_ID: "line-channel",
    LINE_CHANNEL_SECRET: "line-secret",
    APPLE_SERVICES_ID: "com.hglobal1985.id.web",
    APPLE_TEAM_ID: "TEAM123456",
    APPLE_KEY_ID: "KEY1234567",
    APPLE_PRIVATE_KEY: P8,
  };
  app = createApp({ now: () => now, fetch: fetchStub });
  clearAppCache();
  resetGoogleKeyCache();
  resetProviderCaches();
  line = { sub: "Uline0001", name: "小賴", picture: "https://profile.line-scdn.net/abc", email: "lai@example.com" };
  apple = { sub: "apple.0001", email: "ap@example.com", email_verified: "true" };
  google = { sub: "g-1", email: "lai@example.com", email_verified: true, name: "賴小明" };
  lineNonce = "";
  appleSecrets = [];
});

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }, env);
const get = (path: string, headers: Record<string, string> = {}) => app.request(path, { headers }, env);
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const errorCode = async (r: Response) => ((await r.json()) as { error: { code: string } }).error.code;
const RETURN = "learn://auth/google";

interface SignIn {
  access_token: string;
  user: { member_id: string; is_new: boolean };
  provider: string;
  linked: boolean;
}

/** 讀登入中繼最後一頁「回到 App」的網址參數。 */
async function backParams(res: Response): Promise<URLSearchParams> {
  const html = await res.text();
  const href = /id="back" href="([^"]+)"/.exec(html)?.[1]?.replace(/&amp;/g, "&") ?? "";
  return new URLSearchParams(href.slice(href.indexOf("?") + 1));
}

/** 走完整的登入中繼：start → 登入方式 → callback → 回 App 的參數。 */
async function relay(provider: "google" | "line" | "apple", extra: Record<string, string>, cookie = ""): Promise<{ params: URLSearchParams; status: number; cookie: string }> {
  const start = await get(`/auth/${provider}/start?` + new URLSearchParams({ app_id: "learn", return: RETURN, state: "st-1", ...extra }), cookie ? { cookie } : {});
  if (start.status !== 302) return { params: new URLSearchParams(), status: start.status, cookie: "" };
  const set = start.headers.get("set-cookie")?.split(";")[0] ?? "";
  const at = new URL(start.headers.get("location") ?? "");
  const state = at.searchParams.get("state") ?? "";
  let res: Response;
  if (provider === "apple") {
    expect(at.searchParams.get("response_mode")).toBe("form_post");
    // Apple 用 POST 送回來（不帶 Cookie），中央換成同網址的 GET
    const hop = await app.request("/login/apple/callback", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ state, code: "apple-code", ...(extra.__user ? { user: extra.__user } : {}) }).toString() }, env);
    const href = /id="back" href="([^"]+)"/.exec(await hop.text())?.[1]?.replace(/&amp;/g, "&") ?? "";
    expect(href.startsWith("/login/apple/callback?")).toBe(true);
    res = await get(href, set ? { cookie: set } : {});
  } else {
    if (provider === "line") expect(at.searchParams.get("bot_prompt")).toBe("normal");
    res = await get(`/login/${provider}/callback?` + new URLSearchParams({ state, code: `${provider}-code` }), set ? { cookie: set } : {});
  }
  return { params: await backParams(res), status: res.status, cookie: set };
}

async function signIn(provider: "google" | "line" | "apple", user?: string): Promise<SignIn> {
  const { nonce } = (await (await post("/v1/auth/nonce", { app_id: "learn" })).json()) as { nonce: string };
  if (provider === "google") google = { ...google, nonce: sha256Hex(nonce) };
  if (provider === "apple") apple = { ...apple, nonce: sha256Hex(nonce) };
  const { params } = await relay(provider, { nonce: sha256Hex(nonce), ...(user ? { __user: user } : {}) });
  expect(params.get("provider")).toBe(provider);
  expect(params.get("state")).toBe("st-1");
  const r = await post(`/v1/auth/${provider}`, { app_id: "learn", id_token: params.get("id_token"), nonce });
  expect(r.status).toBe(200);
  return (await r.json()) as SignIn;
}

const identities = async (t: SignIn) => (await (await get("/v1/me/identities", bearer(t.access_token))).json()) as { identities: { provider: string; email: string | null; subject?: string }[]; available: string[]; can_unlink: boolean };

describe("可用的登入方式", () => {
  it("只列已經設定好的；沒設定 LINE／Apple 就只有 Google", async () => {
    const all = (await (await get("/v1/auth/providers?app_id=learn")).json()) as { providers: { id: string; label: string }[] };
    expect(all.providers).toEqual([{ id: "google", label: "Google" }, { id: "line", label: "LINE" }, { id: "apple", label: "Apple" }]);
    env = { ...env, LINE_CHANNEL_SECRET: undefined, APPLE_PRIVATE_KEY: " " };
    expect(((await (await get("/v1/auth/providers?app_id=learn")).json()) as { providers: { id: string }[] }).providers.map((p) => p.id)).toEqual(["google"]);
    expect((await get("/v1/auth/providers?app_id=nope")).status).toBe(404);
    // 沒開通的登入方式不能開始、也不能換 Token
    expect((await get(`/auth/line/start?app_id=learn&nonce=${"a".repeat(64)}&return=${encodeURIComponent(RETURN)}`)).status).toBe(503);
    expect((await post("/v1/auth/line", { app_id: "learn", id_token: "x.y.z", nonce: "n".repeat(32) })).status).toBe(503);
  });
});

describe("LINE 登入", () => {
  it("新會員：暱稱與大頭照帶 LINE 的，回 provider=line；再登入是同一位", async () => {
    const a = await signIn("line");
    expect(a).toMatchObject({ provider: "line", linked: false, user: { is_new: true } });
    const m = db.raw.prepare("SELECT google_sub, google_email, display_name, avatar_url FROM members WHERE id = ?").get(a.user.member_id);
    expect(m).toEqual({ google_sub: "line:Uline0001", google_email: "lai@example.com", display_name: "小賴", avatar_url: "https://profile.line-scdn.net/abc" });
    const b = await signIn("line");
    expect(b.user).toEqual({ member_id: a.user.member_id, status: "active", is_new: false });
    const mine = await identities(b);
    expect(mine.identities).toEqual([{ provider: "line", label: "LINE", email: "la***@example.com", subject: "Uline0001", linked_at: expect.any(String) }]);
    expect(mine.available).toEqual(["google", "apple"]);
    expect(mine.can_unlink).toBe(false);
  });

  it("會員不給信箱也能登入；別的 App 的憑證、用過的 nonce、被改過的憑證都不能用", async () => {
    line = { sub: "Unoemail" };
    const a = await signIn("line");
    expect(db.raw.prepare("SELECT google_email FROM members WHERE id = ?").get(a.user.member_id)?.google_email).toBeNull();
    const { nonce } = (await (await post("/v1/auth/nonce", { app_id: "learn" })).json()) as { nonce: string };
    const { params } = await relay("line", { nonce: sha256Hex(nonce) });
    const token = params.get("id_token") ?? "";
    expect(await errorCode(await post("/v1/auth/apple", { app_id: "learn", id_token: token, nonce }))).toBe("invalid_token");
    expect(await errorCode(await post("/v1/auth/line", { app_id: "learn", id_token: token, nonce: "wrong-nonce-wrong-nonce" }))).toBe("invalid_token");
    expect(await errorCode(await post("/v1/auth/line", { app_id: "learn", id_token: token.slice(0, -4) + "AAAA", nonce }))).toBe("invalid_token");
    expect((await post("/v1/auth/line", { app_id: "learn", id_token: token, nonce })).status).toBe(200);
    expect(await errorCode(await post("/v1/auth/line", { app_id: "learn", id_token: token, nonce }))).toBe("invalid_nonce");
  });

  it("LINE 驗證不過（nonce 不符）就回登入失敗，不建立會員", async () => {
    lineNonce = "someone-elses-nonce";
    const { params } = await relay("line", { nonce: "b".repeat(64) });
    expect(params.get("error")).toBe("sign_in_failed");
    expect(params.get("id_token")).toBeNull();
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM members").get()?.n).toBe(0);
  });
});

describe("自動連結：同一個已驗證信箱就是同一位會員", () => {
  it("原本用 Google 的會員改用 LINE 登入（信箱相同）→ 連結到原本的帳號", async () => {
    const g = await signIn("google");
    const l = await signIn("line");
    expect(l).toMatchObject({ provider: "line", linked: true, user: { member_id: g.user.member_id, is_new: false } });
    expect((await signIn("line")).linked).toBe(false); // 第二次就只是一般登入
    expect((await identities(l)).identities.map((i) => i.provider)).toEqual(["google", "line"]);
    // 會員主檔的暱稱、信箱不會被 LINE 蓋掉
    expect(db.raw.prepare("SELECT display_name, google_sub FROM members WHERE id = ?").get(g.user.member_id)).toEqual({ display_name: "賴小明", google_sub: "g-1" });
    expect(db.raw.prepare("SELECT action, actor_type FROM audit_log WHERE action = 'member.identity.link'").get()).toEqual({ action: "member.identity.link", actor_type: "system" });
  });

  it("信箱不同、沒信箱、Apple 代轉信箱都不連結，各自是新會員", async () => {
    const g = await signIn("google");
    line = { sub: "Uother", email: "other@example.com" };
    expect((await signIn("line")).user.member_id).not.toBe(g.user.member_id);
    apple = { sub: "apple.relay", email: "lai@example.com", email_verified: "true", is_private_email: "true" };
    const a = await signIn("apple");
    expect(a).toMatchObject({ linked: false, user: { is_new: true } });
    // 代轉信箱不當聯絡信箱、也不顯示
    expect(db.raw.prepare("SELECT google_email FROM members WHERE id = ?").get(a.user.member_id)?.google_email).toBeNull();
    expect((await identities(a)).identities).toEqual([{ provider: "apple", label: "Apple", email: null, linked_at: expect.any(String) }]);
  });

  it("同一個信箱已經有兩位會員時不自動連結（交給管理員合併）", async () => {
    const g = await signIn("google");
    db.raw.prepare("INSERT INTO members (id, google_sub, google_email, google_email_verified, registration_country, status, created_at, updated_at) VALUES ('dup', 'g-dup', 'lai@example.com', 1, 'TW', 'active', 'x', 'x')").run();
    const l = await signIn("line");
    expect(l.linked).toBe(false);
    expect(l.user.member_id).not.toBe(g.user.member_id);
  });

  it("舊資料保險：會員主檔有 Google 但還沒有登入方式那一列，照樣找得到同一位", async () => {
    const g = await signIn("google");
    db.raw.prepare("DELETE FROM member_identities").run();
    expect((await signIn("google")).user).toMatchObject({ member_id: g.user.member_id, is_new: false });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM member_identities WHERE member_id = ?").get(g.user.member_id)?.n).toBe(1);
  });
});

describe("Apple 登入", () => {
  it("第一次授權給的名字存成暱稱（中文是姓＋名）；client_secret 是用 .p8 簽的", async () => {
    const a = await signIn("apple", JSON.stringify({ name: { firstName: "小明", lastName: "王" } }));
    expect(a).toMatchObject({ provider: "apple", linked: false, user: { is_new: true } });
    expect(db.raw.prepare("SELECT display_name, google_sub, google_email FROM members WHERE id = ?").get(a.user.member_id)).toEqual({ display_name: "王小明", google_sub: "apple:apple.0001", google_email: "ap@example.com" });
    const [h, p] = (appleSecrets[0] ?? "").split(".").slice(0, 2).map((x) => JSON.parse(Buffer.from(x, "base64url").toString()) as Record<string, unknown>);
    expect(h).toEqual({ alg: "ES256", kid: "KEY1234567" });
    expect(p).toMatchObject({ iss: "TEAM123456", aud: "https://appleid.apple.com", sub: "com.hglobal1985.id.web" });
    expect(appleNameOf(JSON.stringify({ name: { firstName: "Amy", lastName: "Lin" } }))).toBe("Amy Lin");
    expect(appleNameOf("not json")).toBeUndefined();
  });

  it("iPhone 原生登入：Apple 簽的憑證，對象必須是這款 App 的 Bundle ID", async () => {
    const { nonce } = (await (await post("/v1/auth/nonce", { app_id: "learn" })).json()) as { nonce: string };
    const iat = Math.floor(now.getTime() / 1000);
    const bundle = (db.raw.prepare("SELECT json_extract(definition, '$.ios_bundle_id') AS b FROM registered_apps WHERE app_id = 'learn'").get()?.b ?? "com.hglobal1985.learn") as string;
    const wrong = await signJwt({ iss: "https://appleid.apple.com", aud: "com.other.app", sub: "apple.n1", nonce: sha256Hex(nonce), iat, exp: iat + 600 }, appleKey);
    expect(await errorCode(await post("/v1/auth/apple", { app_id: "learn", id_token: wrong, nonce }))).toBe("invalid_token");
    const good = await signJwt({ iss: "https://appleid.apple.com", aud: bundle, sub: "apple.n1", nonce: sha256Hex(nonce), iat, exp: iat + 600 }, appleKey);
    const r = await post("/v1/auth/apple", { app_id: "learn", id_token: good, nonce });
    expect(r.status).toBe(200);
    expect(((await r.json()) as SignIn).provider).toBe("apple");
  });
});

describe("會員自己連結與取消連結", () => {
  const linkCode = async (t: SignIn) => ((await (await post("/v1/me/identities/link-code", {}, bearer(t.access_token))).json()) as { code: string }).code;

  it("連結 LINE：回 linked=line；代碼只能用一次；之後用 LINE 登入是同一位", async () => {
    google = { ...google, email: "g-only@example.com" };
    const g = await signIn("google");
    const code = await linkCode(g);
    const done = await relay("line", { link: code });
    expect(Object.fromEntries(done.params)).toEqual({ linked: "line", state: "st-1", provider: "line" });
    expect((await relay("line", { link: code })).status).toBe(400); // 用過了
    const l = await signIn("line");
    expect(l).toMatchObject({ linked: false, user: { member_id: g.user.member_id } });
    expect(db.raw.prepare("SELECT actor_type FROM audit_log WHERE action = 'member.identity.link'").get()?.actor_type).toBe("member");
  });

  it("那個 LINE 已經是另一位會員的：回 identity_in_use，不搬", async () => {
    google = { ...google, email: "g-only@example.com" };
    const g = await signIn("google");
    const other = await signIn("line");
    expect(other.user.member_id).not.toBe(g.user.member_id);
    const r = await relay("line", { link: await linkCode(g) });
    expect(r.params.get("error")).toBe("identity_in_use");
    expect(db.raw.prepare("SELECT member_id FROM member_identities WHERE provider = 'line'").get()?.member_id).toBe(other.user.member_id);
  });

  it("連結必須在開始的同一個瀏覽器完成（別人拿到網址也用不了）；也可以連結 Apple 與另一個 Google", async () => {
    const l = await signIn("line");
    const start = await get(`/auth/apple/start?` + new URLSearchParams({ app_id: "learn", return: RETURN, state: "s", link: await linkCode(l) }));
    const state = new URL(start.headers.get("location") ?? "").searchParams.get("state") ?? "";
    expect((await get(`/login/apple/callback?` + new URLSearchParams({ state, code: "apple-code" }))).status).toBe(400); // 沒有 Cookie
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM member_identities").get()?.n).toBe(1);
    // 正常流程（Apple 的 nonce 由中央自己產生）
    const s2 = await get(`/auth/apple/start?` + new URLSearchParams({ app_id: "learn", return: RETURN, state: "s", link: await linkCode(l) }));
    const u2 = new URL(s2.headers.get("location") ?? "");
    apple = { ...apple, nonce: u2.searchParams.get("nonce") };
    const ok = await get(`/login/apple/callback?` + new URLSearchParams({ state: u2.searchParams.get("state") ?? "", code: "apple-code" }), { cookie: s2.headers.get("set-cookie")?.split(";")[0] ?? "" });
    expect((await backParams(ok)).get("linked")).toBe("apple");
    const s3 = await get(`/auth/google/start?` + new URLSearchParams({ app_id: "learn", return: RETURN, state: "s", link: await linkCode(l) }));
    const u3 = new URL(s3.headers.get("location") ?? "");
    google = { ...google, sub: "g-link", email: "x@example.com", nonce: u3.searchParams.get("nonce") };
    const ok3 = await get(`/login/google/callback?` + new URLSearchParams({ state: u3.searchParams.get("state") ?? "", code: "google-code" }), { cookie: s3.headers.get("set-cookie")?.split(";")[0] ?? "" });
    expect((await backParams(ok3)).get("linked")).toBe("google");
    expect((await identities(l)).identities.map((i) => i.provider).sort()).toEqual(["apple", "google", "line"]);
  });

  it("取消連結：只剩一種不能取消；取消最初的 Google 之後還是能用 LINE 登入", async () => {
    const g = await signIn("google");
    const del = (p: string) => app.request(`/v1/me/identities/${p}`, { method: "DELETE", headers: bearer(g.access_token) }, env);
    expect(await errorCode(await del("google"))).toBe("last_identity");
    expect((await del("line")).status).toBe(404);
    await signIn("line"); // 同信箱自動連結
    expect((await del("google")).status).toBe(204);
    expect(db.raw.prepare("SELECT google_sub FROM members WHERE id = ?").get(g.user.member_id)?.google_sub).toBe("line:Uline0001");
    expect((await identities(g)).identities.map((i) => i.provider)).toEqual(["line"]);
    expect((await signIn("line")).user.member_id).toBe(g.user.member_id);
    expect(await errorCode(await del("line"))).toBe("last_identity");
    expect((await post("/v1/me/identities/link-code", {})).status).toBe(401);
  });

  it("刪除帳號會放掉所有登入方式，同一個 LINE 之後是全新的會員", async () => {
    const a = await signIn("line");
    const { deleteAccount } = await import("../src/db/deletion");
    expect(await deleteAccount(db, a.user.member_id, now, "req")).toBe("deleted");
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM member_identities").get()?.n).toBe(0);
    const b = await signIn("line");
    expect(b.user.is_new).toBe(true);
    expect(b.user.member_id).not.toBe(a.user.member_id);
  });
});

describe("會員中心網站", () => {
  it("開通兩種以上才出現選擇頁；用 LINE 登入後記住上次用哪一種", async () => {
    const first = await get("/login");
    const flowCookie = first.headers.get("set-cookie")?.split(";")[0] ?? "";
    const chooserUrl = first.headers.get("location") ?? "";
    expect(chooserUrl.startsWith("/login?flow=")).toBe(true);
    const page = await (await get(chooserUrl, { cookie: flowCookie })).text();
    expect(page).toContain("用 Google 登入");
    expect(page).toContain("電子信箱只用來建立你的會員帳號");
    expect(page).toContain("用 LINE 登入");
    expect(page).toContain("用 Apple 登入");
    const go = await get(`/login/line?flow=${new URL(chooserUrl, ISSUER).searchParams.get("flow")}`, { cookie: flowCookie });
    const at = new URL(go.headers.get("location") ?? "");
    expect(at.origin + at.pathname).toBe("https://access.line.me/oauth2/v2.1/authorize");
    expect(at.searchParams.get("redirect_uri")).toBe(`${ISSUER}/login/line/callback`);
    lineNonce = at.searchParams.get("nonce") ?? "";
    const done = await get(`/login/line/callback?` + new URLSearchParams({ state: at.searchParams.get("state") ?? "", code: "line-code" }), { cookie: flowCookie });
    expect(done.status).toBe(302);
    const cookies = done.headers.get("set-cookie") ?? "";
    expect(cookies).toContain("__Host-hgid_session=");
    expect(cookies).toContain("__Host-hgid_last=line");
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM members").get()?.n).toBe(1);
    const again = await get("/login");
    const page2 = await (await get(again.headers.get("location") ?? "", { cookie: `${again.headers.get("set-cookie")?.split(";")[0]}; __Host-hgid_last=line` })).text();
    expect(page2).toContain("用 LINE 登入（上次使用）");
    expect(page2.indexOf("用 LINE 登入")).toBeLessThan(page2.indexOf("用 Google 登入"));
  });

  it("只有 Google 時照舊直接去 Google，沒有選擇頁", async () => {
    env = { ...env, LINE_CHANNEL_ID: undefined, APPLE_SERVICES_ID: undefined };
    expect((await get("/login")).headers.get("location")?.startsWith("/login/google?flow=")).toBe(true);
    expect((await get("/login/line?flow=x")).status).toBe(503);
  });
});

describe("信箱遮罩", () => {
  it("只露開頭兩個字", () => {
    expect(maskEmail("abcdef@gmail.com")).toBe("ab***@gmail.com");
    expect(maskEmail("a@x.tw")).toBe("a***@x.tw");
    expect(maskEmail(null)).toBeNull();
  });
});
