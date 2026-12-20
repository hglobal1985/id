// 同一部裝置只登入一次（ADR 0065）：一次性登入通行證、會員的通行金鑰（建立與登入）、哪些事才會讓登入作廢。
import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { createApp } from "../src/app";
import { createTestD1, type TestD1 } from "./helpers/d1.mjs";
import { upsertMemberByGoogle } from "../src/db/identity";
import { clearAppCache } from "../src/db/apps";
import { importSigningKey, signJwt } from "../src/lib/jwt";
import { passkeyRpId } from "../src/api/app-quick";
import type { Env } from "../src/env";

const ISSUER = "https://id.hglobal1985.com";
const SCOPE = "openid profile.read";
const jwk = await (async () => {
  const { privateKey } = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return JSON.stringify({ ...(await crypto.subtle.exportKey("jwk", privateKey)), kid: "quick-test" });
})();
const key = await importSigningKey(jwk);

let db: TestD1;
let env: Env;
let app: ReturnType<typeof createApp>;
let now: Date;
let ORIGIN = "";

async function person(sub: string, name: string) {
  return (await upsertMemberByGoogle(db, { sub, emailVerified: true, name, email: `${sub}@example.com` }, "TW", now, "r")).member.id;
}
async function token(memberId: string, appId = "learn"): Promise<string> {
  const sid = crypto.randomUUID();
  const iat = Math.floor(now.getTime() / 1000);
  db.raw.prepare("INSERT INTO app_sessions (id, member_id, app_id, refresh_hash, scope, auth_time_epoch, last_used_epoch, expires_epoch, created_at) VALUES (?,?,?,?,?,?,?,?,'x')").run(sid, memberId, appId, "h" + sid, SCOPE, iat, iat, iat + 86400);
  return signJwt({ iss: ISSUER, sub: memberId, aud: ISSUER, client_id: appId, app_id: appId, scope: SCOPE, sid, auth_time: iat, iat, exp: iat + 900, jti: sid }, key, "at+jwt");
}
const call = (t: string | null, method: string, path: string, body?: unknown) =>
  app.request(path, { method, headers: { ...(t ? { authorization: `Bearer ${t}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined }, env);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const J = async (r: Response) => (await r.json()) as Record<string, any>;
const code = async (r: Response) => (await J(r)).error.code as string;
type SignIn = { access_token: string; refresh_token: string; user: { member_id: string; is_new: boolean } };

// ---- a software passkey (ES256), the way a phone answers ----
const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const enc = new TextEncoder();
const sha = async (b: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", b));
async function newDeviceKey() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return { pair, credId: crypto.getRandomValues(new Uint8Array(16)), spki: new Uint8Array((await crypto.subtle.exportKey("spki", pair.publicKey)) as ArrayBuffer) };
}
type DeviceKey = Awaited<ReturnType<typeof newDeviceKey>>;
async function authData(rpId: string, k: DeviceKey, attested: boolean, flags = 0x05) {
  const head = [...(await sha(enc.encode(rpId))), flags | (attested ? 0x40 : 0), 0, 0, 0, 0];
  return new Uint8Array(attested ? [...head, ...new Uint8Array(16), 0, k.credId.length, ...k.credId] : head);
}
const clientData = (type: string, challenge: string, origin: string) => enc.encode(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
async function createPasskey(t: string, k: DeviceKey, origin = ORIGIN) {
  const o = await J(await call(t, "POST", "/v1/me/passkeys/register/options"));
  const cdj = clientData("webauthn.create", o.challenge, origin);
  return { options: o, res: await call(t, "POST", "/v1/me/passkeys/register/verify", { credential_id: b64u(k.credId), client_data_json: b64u(cdj), authenticator_data: b64u(await authData(o.rp.id, k, true)), public_key: b64u(k.spki), alg: -7, name: "我的 iPhone" }) };
}
async function passkeySignIn(k: DeviceKey, o: { origin?: string; flags?: number; tamper?: boolean; appId?: string } = {}) {
  const opt = await J(await call(null, "POST", "/v1/auth/passkey/options", { app_id: o.appId ?? "learn" }));
  const cdj = clientData("webauthn.get", opt.challenge, o.origin ?? ORIGIN);
  const ad = await authData(opt.rpId, k, false, o.flags);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, k.pair.privateKey, new Uint8Array([...ad, ...(await sha(cdj))])));
  if (o.tamper) sig[5] = sig[5]! ^ 0xff;
  return call(null, "POST", "/v1/auth/passkey/verify", { app_id: o.appId ?? "learn", credential_id: b64u(k.credId), client_data_json: b64u(cdj), authenticator_data: b64u(ad), signature: b64u(sig), device_label: "Safari" });
}

beforeEach(() => {
  now = new Date("2026-12-15T10:00:00Z");
  db = createTestD1();
  env = { DB: db, ENVIRONMENT: "test", ISSUER, OIDC_SIGNING_JWK: jwk } as Env;
  app = createApp({ now: () => now });
  clearAppCache();
  const def = JSON.parse((db.raw.prepare("SELECT definition FROM registered_apps WHERE app_id = 'learn'").get() as { definition: string }).definition) as { web_origins: string[] };
  ORIGIN = def.web_origins.find((o) => o.endsWith(".hglobal1985.com")) ?? "";
  // a second App on its own web origin
  db.raw.prepare("INSERT INTO registered_apps (app_id, definition, created_at, updated_at) SELECT 'homework', json_set(json_set(definition, '$.app_id', 'homework'), '$.web_origins', json('[\"https://homework.hglobal1985.com\"]')), created_at, updated_at FROM registered_apps WHERE app_id = 'learn'").run();
  clearAppCache();
});

describe("one-time sign-in pass (安裝到主畫面／換瀏覽器)", () => {
  it("a signed-in App gets a pass; the other place exchanges it once for its own sign-in", async () => {
    const m = await person("a", "甲");
    const t = await token(m);
    expect((await call(null, "POST", "/v1/auth/transfer")).status).toBe(401);
    const made = await J(await call(t, "POST", "/v1/auth/transfer", {}));
    expect(made.expires_in).toBe(24 * 3600);
    expect((await J(await call(t, "POST", "/v1/auth/transfer", { purpose: "switch" }))).expires_in).toBe(600);
    // only the hash is kept
    expect(JSON.stringify(db.raw.prepare("SELECT * FROM login_transfers").all())).not.toContain(made.transfer_code);
    expect(await code(await call(null, "POST", "/v1/auth/transfer/redeem", { app_id: "homework", transfer_code: made.transfer_code }))).toBe("invalid_transfer"); // made for another App
    const r = await call(null, "POST", "/v1/auth/transfer/redeem", { app_id: "learn", transfer_code: made.transfer_code, device_label: "主畫面 App" });
    expect(r.status).toBe(200);
    const s = (await r.json()) as SignIn;
    expect(s.user).toMatchObject({ member_id: m, is_new: false });
    expect((await call(s.access_token, "GET", "/v1/me/profile")).status).toBe(200);
    expect((await call(null, "POST", "/v1/auth/refresh", { refresh_token: s.refresh_token })).status).toBe(200);
    // once only; the first place stays signed in
    expect(await code(await call(null, "POST", "/v1/auth/transfer/redeem", { app_id: "learn", transfer_code: made.transfer_code }))).toBe("invalid_transfer");
    expect((await call(t, "GET", "/v1/me/profile")).status).toBe(200);
    expect(db.raw.prepare("SELECT json_extract(detail, '$.method') AS method FROM audit_log WHERE action = 'app.login' AND result = 'success' ORDER BY rowid DESC").get()).toEqual({ method: "transfer" });
  });

  it("an expired or unknown pass, or a disabled member, never signs in", async () => {
    const m = await person("a", "甲");
    const t = await token(m);
    const sw = await J(await call(t, "POST", "/v1/auth/transfer", { purpose: "switch" }));
    now = new Date(now.getTime() + 601 * 1000);
    expect(await code(await call(null, "POST", "/v1/auth/transfer/redeem", { app_id: "learn", transfer_code: sw.transfer_code }))).toBe("invalid_transfer");
    expect(await code(await call(null, "POST", "/v1/auth/transfer/redeem", { app_id: "learn", transfer_code: "x".repeat(43) }))).toBe("invalid_transfer");
    const again = await J(await call(await token(m), "POST", "/v1/auth/transfer", {}));
    db.raw.prepare("UPDATE members SET status = 'disabled' WHERE id = ?").run(m);
    expect(await code(await call(null, "POST", "/v1/auth/transfer/redeem", { app_id: "learn", transfer_code: again.transfer_code }))).toBe("account_disabled");
  });
});

describe("member passkeys (快速登入)", () => {
  it("the domain is the ecosystem's parent domain, so every browser and App on the device shares one passkey", () => {
    expect(passkeyRpId("https://id.hglobal1985.com")).toBe("hglobal1985.com");
    expect(passkeyRpId("https://id-staging.hglobal1985.com")).toBe("hglobal1985.com");
    expect(passkeyRpId("http://localhost:8787")).toBe("localhost");
    expect(ORIGIN).toMatch(/^https:\/\/[a-z-]+\.hglobal1985\.com$/);
  });

  it("create once after signing in, then sign in anywhere with Face ID: no Google needed", async () => {
    const m = await person("a", "甲");
    const t = await token(m);
    expect(await J(await call(t, "GET", "/v1/me/passkeys"))).toMatchObject({ has_passkey: false, passkeys: [], rp_id: "hglobal1985.com" });
    const k = await newDeviceKey();
    const made = await createPasskey(t, k);
    expect(made.options).toMatchObject({ rp: { id: "hglobal1985.com" }, user: { name: "甲", displayName: "甲" }, authenticatorSelection: { residentKey: "required", userVerification: "required" } });
    expect(made.res.status).toBe(200);
    expect(await J(await call(t, "GET", "/v1/me/passkeys"))).toMatchObject({ has_passkey: true, passkeys: [{ name: "我的 iPhone", last_used_at: null }] });
    expect((await createPasskey(t, k)).res.status).toBe(409); // the same passkey again: already saved
    // another browser on the device: no token, only the passkey
    const r = await passkeySignIn(k);
    expect(r.status).toBe(200);
    const s = (await r.json()) as SignIn;
    expect(s.user).toMatchObject({ member_id: m, is_new: false });
    expect((await call(s.access_token, "GET", "/v1/me/profile")).status).toBe(200);
    expect((await passkeySignIn(k)).status).toBe(200); // synced passkeys keep the counter at 0: fine every time
    expect((await passkeySignIn(k, { appId: "homework" })).status).toBe(401); // that App's page is another origin
    expect(db.raw.prepare("SELECT json_extract(detail, '$.method') AS method FROM audit_log WHERE action = 'app.login' AND result = 'success' ORDER BY rowid DESC").get()).toEqual({ method: "passkey" });
    expect((await J(await call(t, "GET", "/v1/me/passkeys"))).passkeys[0].last_used_at).not.toBeNull();
    // removing it ends passkey sign-in, not the sign-ins already made
    const id = (await J(await call(t, "GET", "/v1/me/passkeys"))).passkeys[0].id as string;
    expect((await call(t, "DELETE", `/v1/me/passkeys/${id}`)).status).toBe(200);
    expect(await code(await passkeySignIn(k))).toBe("invalid_passkey");
    expect((await call(s.access_token, "GET", "/v1/me/profile")).status).toBe(200);
  });

  it("every failed check gives the same answer: wrong page, no Face ID, bad signature, unknown key, old challenge, disabled member", async () => {
    const m = await person("a", "甲");
    const t = await token(m);
    const k = await newDeviceKey();
    // creating from a page outside the App's registered origins is refused
    expect((await createPasskey(t, k, "https://evil.example.com")).res.status).toBe(400);
    expect((await createPasskey(t, k, "https://evil.hglobal1985.com")).res.status).toBe(400);
    expect((await createPasskey(t, k)).res.status).toBe(200);
    expect(await code(await passkeySignIn(k, { origin: "https://evil.hglobal1985.com" }))).toBe("invalid_passkey");
    expect(await code(await passkeySignIn(k, { flags: 0x01 }))).toBe("invalid_passkey"); // present but not verified (no Face ID / PIN)
    expect(await code(await passkeySignIn(k, { tamper: true }))).toBe("invalid_passkey");
    expect(await code(await passkeySignIn(await newDeviceKey()))).toBe("invalid_passkey");
    // a challenge works once and for 5 minutes
    const opt = await J(await call(null, "POST", "/v1/auth/passkey/options", { app_id: "learn" }));
    now = new Date(now.getTime() + 301 * 1000);
    const cdj = clientData("webauthn.get", opt.challenge, ORIGIN);
    const ad = await authData(opt.rpId, k, false);
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, k.pair.privateKey, new Uint8Array([...ad, ...(await sha(cdj))])));
    expect(await code(await call(null, "POST", "/v1/auth/passkey/verify", { app_id: "learn", credential_id: b64u(k.credId), client_data_json: b64u(cdj), authenticator_data: b64u(ad), signature: b64u(sig) }))).toBe("invalid_passkey");
    db.raw.prepare("UPDATE members SET status = 'disabled' WHERE id = ?").run(m);
    expect(await code(await passkeySignIn(k))).toBe("account_disabled");
  });
});

describe("登入永久維持：只有這幾種情況會讓登入作廢", () => {
  // 新增任何會作廢登入的程式都會讓這個測試失敗：要先得到杜杜龍同意，才能把新的原因加進這份清單。
  it("no code revokes an App sign-in except sign-out, suspension and account deletion", () => {
    // merged（杜杜龍 2026-12-20 的需求第五段：管理員合併重複帳號時，被併掉那個帳號的登入失效，再登入就是保留的帳號；ADR 0068）。
    const allowed = new Set(["logout", "logout_all", "sso_logout", "sso_switch", "suspended", "deleted", "merged"]);
    const found = new Set<string>();
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = `${dir}/${e.name}`;
        if (e.isDirectory()) walk(p);
        else if (p.endsWith(".ts")) {
          const text = readFileSync(p, "utf8");
          for (const m of text.matchAll(/revoke_reason = '([a-z_]+)'/g)) found.add(m[1]!);
          for (const m of text.matchAll(/revokeSsoStatements\([^)]*?"([a-z_]+)"/g)) found.add(m[1]!);
        }
      }
    };
    walk("src");
    expect([...found].filter((r) => !allowed.has(r))).toEqual([]);
    expect(found.has("refresh_reuse")).toBe(false);
  });

  it("no migration ends or removes sign-ins (a deploy never signs anyone out)", () => {
    // 2026-12-15 以前的 migration 已經套用過；從 0064 起，任何 migration 都不可以刪除或作廢登入資料。
    const bad = readdirSync("migrations")
      .filter((f) => f.endsWith(".sql") && f >= "0064")
      .filter((f) => /\b(DELETE\s+FROM|UPDATE|DROP\s+TABLE(\s+IF\s+EXISTS)?)\s+(app_sessions|device_sso|login_sessions|oauth_refresh_tokens|member_passkeys)\b/i.test(readFileSync(`migrations/${f}`, "utf8").replace(/--.*$/gm, "")));
    expect(bad).toEqual([]);
  });
});
