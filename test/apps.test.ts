/// <reference types="node" />
import { describe, it, expect, beforeEach } from "vitest";
import { createApp } from "../src/app";
import { createTestD1, type TestD1 } from "./helpers/d1.mjs";
import { createSession, upsertMemberByGoogle } from "../src/db/identity";
import { clearAppCache } from "../src/db/apps";
import { importSigningKey, signJwt, verifyJwt } from "../src/lib/jwt";
import { GOOGLE_JWKS_URL, GOOGLE_TOKEN_URL, resetGoogleKeyCache } from "../src/auth/google";
import { APP_SCOPES, AppDefinitionError, allowedReturn, definitionFromForm, parseApp } from "../src/apps/registry";
import { HANDOFF_UPDATED, HANDOFF_VERSION, HANDOFF_VERSION_PATTERN, buildHandoff, isUpToDate } from "../src/apps/handoff";
import type { Env } from "../src/env";
import { createHash } from "node:crypto";

const ISSUER = "https://id.test.example";
const GOOGLE_CLIENT = "google-client";

async function newPrivateJwk(kid: string): Promise<string> {
  const { privateKey } = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return JSON.stringify({ ...(await crypto.subtle.exportKey("jwk", privateKey)), kid });
}
const jwk = await newPrivateJwk("apps-test");
const ourKey = await importSigningKey(jwk);
const googleKey = await importSigningKey(await newPrivateJwk("google-1"));
const otherKey = await importSigningKey(await newPrivateJwk("google-1"));

let db: TestD1;
let env: Env;
let app: ReturnType<typeof createApp>;
let now: Date;
let exchanges: Record<string, string>[] = [];
const fetchStub: typeof fetch = async (input, init) => {
  if (String(input) === GOOGLE_TOKEN_URL) {
    const body = Object.fromEntries(new URLSearchParams(String(init?.body)));
    exchanges.push(body);
    if (body.code !== "good-code" || body.client_secret !== "x") return new Response("bad", { status: 400 });
    return Response.json({ id_token: "ID.TOKEN.VALUE" });
  }
  if (String(input) === GOOGLE_JWKS_URL) return Response.json({ keys: [googleKey.publicJwk] }, { headers: { "cache-control": "max-age=3600" } });
  throw new Error(`unexpected fetch ${String(input)}`);
};

beforeEach(() => {
  now = new Date("2026-11-10T10:00:00Z");
  db = createTestD1();
  env = { DB: db, ENVIRONMENT: "test", ISSUER, OIDC_SIGNING_JWK: jwk, GOOGLE_CLIENT_ID: `${GOOGLE_CLIENT}\n`, GOOGLE_CLIENT_SECRET: "x" };
  app = createApp({ now: () => now, fetch: fetchStub });
  clearAppCache();
  resetGoogleKeyCache();
  exchanges = [];
});

const sha256Hex = (s: string) => createHash("sha256").update(s).digest("hex");
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }, env);
const get = (path: string, headers: Record<string, string> = {}) => app.request(path, { headers }, env);
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const errorCode = async (r: Response) => ((await r.json()) as { error: { code: string } }).error.code;
const later = (seconds: number) => {
  now = new Date(now.getTime() + seconds * 1000);
};

async function googleIdToken(nonce: string, over: Record<string, unknown> = {}, key = googleKey): Promise<string> {
  const iat = Math.floor(now.getTime() / 1000);
  return signJwt({ iss: "https://accounts.google.com", aud: GOOGLE_CLIENT, sub: "g-1", email: "m@example.com", email_verified: true, name: "測試會員", iat, exp: iat + 3600, nonce, ...over }, key);
}

interface Tokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  refresh_expires_in: number;
  scope: string;
  user: { member_id: string; is_new: boolean };
}

async function signIn(appId = "learn", over: Record<string, unknown> = {}): Promise<Tokens> {
  const { nonce } = (await (await post("/v1/auth/nonce", { app_id: appId })).json()) as { nonce: string };
  const r = await post("/v1/auth/google", { app_id: appId, id_token: await googleIdToken(sha256Hex(nonce), over), nonce, device_label: "iPhone" });
  expect(r.status).toBe(200);
  return (await r.json()) as Tokens;
}

async function staff(sub: string, roles: string[], authAgoSeconds = 0) {
  const { member } = await upsertMemberByGoogle(db, { sub, emailVerified: true, name: sub }, "TW", now, "req");
  const { token } = await createSession(db, member.id, new Date(now.getTime() - authAgoSeconds * 1000));
  for (const r of roles) db.raw.prepare("INSERT INTO staff_roles (member_id, role, granted_at) VALUES (?, ?, 'x')").run(member.id, r);
  return { id: member.id, cookie: token };
}
const admin = (p: { cookie: string }, method: string, path: string, body?: unknown) =>
  app.request(
    path,
    {
      method,
      headers: { cookie: `__Host-hgid_session=${p.cookie}`, ...(method !== "GET" ? { origin: ISSUER } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    },
    env,
  );

describe("registry rules", () => {
  it("derives the three platforms from the app_id (H-Global1985 format)", () => {
    const a = definitionFromForm({ app_id: "my-app", name: " 我的 App " }, { defaults: true });
    expect(a).toMatchObject({
      app_id: "my-app",
      name: "我的 App",
      ios_bundle_id: "com.hglobal1985.myapp",
      android_package: "com.hglobal1985.myapp",
      web_origins: ["https://my-app.hglobal1985.com"],
      return_urls: ["myapp://auth/google"],
      scopes: ["amway.read"], // a new App starts with the least privilege (ADR 0021)
      scopes_restricted: true,
      status: "active",
      min_version: "0.0.0",
    });
  });

  it("a saved registration that names a deleted data field still loads (the App must not go offline), but the form refuses unknown fields", () => {
    // 2026-11-14: 使用語言 was deleted while an App's saved list still named it; the whole App became "broken" and answered 404.
    const stored = { app_id: "ok", name: "n", status: "active", scopes: [], min_version: "1.0.0", member_data_fields: ["legal_name", "languages", "job_title"] };
    expect(parseApp(stored).member_data_fields).toEqual(["legal_name", "job_title"]);
    expect(() => definitionFromForm({ app_id: "shop", name: "店", member_data_fields: ["legal_name", "languages"] }, { defaults: true })).toThrow(AppDefinitionError);
    expect(definitionFromForm({ app_id: "shop", name: "店", member_data_fields: ["legal_name"] }, { defaults: true }).member_data_fields).toEqual(["legal_name"]);
  });

  it("rejects bad definitions", () => {
    const base = { app_id: "ok", name: "n", status: "active", scopes: [], min_version: "1.0.0" };
    expect(parseApp(base).app_id).toBe("ok");
    for (const bad of [
      { ...base, app_id: "Bad" },
      { ...base, app_id: "central" },
      { ...base, name: "" },
      { ...base, status: "gone" },
      { ...base, min_version: "1.0" },
      { ...base, web_origins: ["http://a.example.com"] },
      { ...base, web_origins: ["https://a.example.com/path"] },
      { ...base, return_urls: ["https://a.example.com/x"] },
      { ...base, return_urls: ["javascript://x"] },
      { ...base, ios_bundle_id: "no spaces allowed" },
    ]) {
      expect(() => parseApp(bad)).toThrow(AppDefinitionError);
    }
  });

  it("only returns to registered deep links or pages on registered web origins", () => {
    const a = definitionFromForm({ app_id: "learn", name: "x" }, { defaults: true });
    expect(allowedReturn(a, "learn://auth/google")).toBe("deep_link");
    expect(allowedReturn(a, "https://learn.hglobal1985.com/auth/done")).toBe("web");
    expect(allowedReturn(a, "https://learn.hglobal1985.com/auth/done#x")).toBeNull();
    expect(allowedReturn(a, "https://learn.hglobal1985.com.evil.example/auth")).toBeNull();
    expect(allowedReturn(a, "https://user@learn.hglobal1985.com/")).toBeNull();
    expect(allowedReturn(a, "other://auth/google")).toBeNull();
  });

  it("錯誤回報：不用登入、只收統計、不合規定回 422、不認識的 App 回 404、不參與時不存", async () => {
    const good = { reports: [{ kind: "network", page: "/courses/12345678?token=secret", app_version: "1.4.0", count: 2 }] };
    expect(await (await post("/v1/apps/learn/error-reports", good)).json()).toEqual({ accepted: 1 });
    const row = db.raw.prepare("SELECT page, count FROM eco_error_counts WHERE app_id = 'learn'").get() as { page: string; count: number };
    expect(row).toEqual({ page: "/courses/:id", count: 2 });
    expect(JSON.stringify(db.raw.prepare("SELECT * FROM eco_error_counts").all())).not.toContain("secret");
    expect(await errorCode(await post("/v1/apps/learn/error-reports", { reports: [{ kind: "x", page: "/a", app_version: "1.0.0" }] }))).toBe("invalid_field");
    expect(await errorCode(await post("/v1/apps/nope/error-reports", good))).toBe("app_not_found");
    db.raw.prepare("INSERT INTO eco_feature_apps (feature_key, app_id, participating, updated_at) VALUES ('error_digest', 'learn', 0, 'x')").run();
    expect(await (await post("/v1/apps/learn/error-reports", good)).json()).toEqual({ accepted: 0 });
  });

  it("the migration registers 寰宇行動大學 as app_id learn", async () => {
    const r = await get("/v1/apps/learn/config");
    expect(r.status).toBe(200);
    const body = (await r.json()) as { config: { eco_features: Record<string, { enabled: boolean }> } };
    expect(body).toEqual({ app_id: "learn", status: "active", min_version: "0.0.0", config: { eco_features: expect.any(Object) } });
    // 生態系統功能：預設全部參與；只有 weekly_backup 附公開欄位。
    expect(Object.keys(body.config.eco_features).sort()).toEqual(["dependency_alerts", "error_digest", "uptime_watch", "weekly_backup"]);
    expect(body.config.eco_features.weekly_backup).toEqual({ enabled: true, weekday: 0, keep: 8 });
    expect(await errorCode(await get("/v1/apps/nope/config"))).toBe("app_not_found");
    const row = db.raw.prepare("SELECT definition FROM registered_apps WHERE app_id = 'learn'").get() as { definition: string };
    expect(parseApp(JSON.parse(row.definition))).toMatchObject({ name: "寰宇行動大學", ios_bundle_id: "com.hglobal1985.learn", web_origins: ["https://learn.hglobal1985.com"] });
  });
});

describe("handoff text", () => {
  // Changing the text without bumping the version fails here: update HANDOFF_VERSION, HANDOFF_UPDATED and this digest together.
  it("is versioned", () => {
    const text = buildHandoff(definitionFromForm({ app_id: "learn", name: "寰宇行動大學" }, { defaults: true }), "https://id.hglobal1985.com");
    expect(HANDOFF_VERSION).toMatch(HANDOFF_VERSION_PATTERN);
    expect(HANDOFF_VERSION > "2026-11-10.1").toBe(true);
    expect(text.startsWith(`【串接指令版本 ${HANDOFF_VERSION}｜更新時間 ${HANDOFF_UPDATED}】`)).toBe(true);
    expect({ version: HANDOFF_VERSION, digest: sha256Hex(text).slice(0, 16) }).toEqual({ version: "2026-12-20.3", digest: "192c2848a3c8cad5" });
    expect(isUpToDate(HANDOFF_VERSION)).toBe(true);
    expect(isUpToDate("2026-11-10.1")).toBe(false);
    expect(isUpToDate(null)).toBe(false);
  });

  it("has the H-Global1985 rules and no secrets or other-system brand names", () => {
    const text = buildHandoff(definitionFromForm({ app_id: "learn", name: "寰宇行動大學" }, { defaults: true }), "https://id.hglobal1985.com");
    for (const must of ["只補差異", "/v1/eligibility/check", "check-batch", "amway.read", "/v1/amway/field-definitions", "最多快取 1 日", "Fail closed", "Amway 資料不得被 App 保存", "starry.phd、Amway 這兩個寫法", "https://id.hglobal1985.com/auth/google/start?app_id=learn", "learn://auth/google", "/v1/auth/sso/exchange", "com.hglobal1985.shared", "登出所有 App", "/v1/vocab/suggestions", "新增碩士學歷", "原生的下拉選單", "原生勾選框", "不要有二次確認", "隨機提案", "磁碟片圖示＋儲存", "隨機產生，不可修改", "always_public", "電腦版的 Enter 鍵", "點進欄位不用打字就直接列出整份清單", "名字旁的方框", "TW9475831", "navigator.share", "三點相連的分享符號", "生日與生命靈數是同一個區塊", "固定一行", "/v1/social/platforms", "新增連結", "地區教育中心", "suggest_when_hglobal", "網頁標題統一寫「會員中心」", "config.eco_features", "dependabot.yml", "不自己另做通知給杜杜龍"]) {
      expect(text).toContain(must);
    }
    // the design standard: the document is linked and its key numbers are in the text
    for (const must of ["先讀這三份文件", "docs/design-standard.md", "#f8f6ef", "#0c603c", "裁切視窗", "sub_lines", "有圈或三角形", "xxx生命靈數 x年x月x日", "對外顯示的公開頁（別人看到的）一律不顯示全部圖例", "只在中央會員網站、App 不需要做", "/my/edit"]) expect(text).toContain(must);
    // 「安麗」自 2026-12-14 起可以出現（杜杜龍：非安麗會員、安麗新朋友）。
    for (const never of ["繁星", "Battery", "電池", "Passkey"]) expect(text).not.toContain(never);
  });
});

describe("app sign-in", () => {
  it("nonce → Google ID token → tokens that work on the /v1 APIs", async () => {
    const t = await signIn();
    expect(t).toMatchObject({ token_type: "Bearer", expires_in: 900, refresh_expires_in: 100 * 365 * 24 * 3600, scope: APP_SCOPES.join(" "), user: { is_new: true } });
    const claims = await verifyJwt(t.access_token, [ourKey.publicJwk], { issuer: ISSUER, audience: ISSUER, typ: "at+jwt", now: Math.floor(now.getTime() / 1000) });
    expect(claims).toMatchObject({ sub: t.user.member_id, app_id: "learn", client_id: "learn" });
    expect((await get("/v1/me/profile", bearer(t.access_token))).status).toBe(200);
    expect((await post("/v1/eligibility/check", { rule: { audience: "everyone" } }, bearer(t.access_token))).status).toBe(200);
    // Every App may edit the profile in place (all scopes are open).
    const w = await app.request("/v1/me/profile/fields/display_name", { method: "PUT", headers: { ...bearer(t.access_token), "content-type": "application/json" }, body: JSON.stringify({ value: "x" }) }, env);
    expect(w.status).toBe(200);
    // Account-level pages stay on the member site, and back-office APIs never accept App tokens.
    expect((await get("/v1/admin/apps", bearer(t.access_token))).status).toBe(401);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM member_apps WHERE app_id = 'learn'").get()).toEqual({ n: 1 });
    expect((await signIn()).user).toEqual({ member_id: t.user.member_id, status: "active", is_new: false });
  });

  it("accepts a raw nonce in the ID token too, and refuses every wrong token with one answer", async () => {
    const nonceOf = async () => ((await (await post("/v1/auth/nonce", { app_id: "learn" })).json()) as { nonce: string }).nonce;
    let n = await nonceOf();
    expect((await post("/v1/auth/google", { app_id: "learn", id_token: await googleIdToken(n), nonce: n })).status).toBe(200);
    // A nonce works once.
    expect(await errorCode(await post("/v1/auth/google", { app_id: "learn", id_token: await googleIdToken(n), nonce: n }))).toBe("invalid_nonce");
    n = await nonceOf();
    const wrong: [string, Promise<string>][] = [
      ["audience", googleIdToken(sha256Hex(n), { aud: "someone-else" })],
      ["issuer", googleIdToken(sha256Hex(n), { iss: "https://evil.example" })],
      ["expired", googleIdToken(sha256Hex(n), { exp: Math.floor(now.getTime() / 1000) - 600 })],
      ["signature", googleIdToken(sha256Hex(n), {}, otherKey)],
      ["nonce", googleIdToken(sha256Hex("another-nonce-value-0000"))],
    ];
    for (const [, token] of wrong) {
      const r = await post("/v1/auth/google", { app_id: "learn", id_token: await token, nonce: n });
      expect(r.status).toBe(401);
      expect(await errorCode(r)).toBe("invalid_token");
    }
    // A nonce is bound to its App and expires after 10 minutes.
    db.raw.prepare("INSERT INTO registered_apps (app_id, definition, created_at, updated_at) VALUES ('other', ?, 'x', 'x')").run(JSON.stringify({ app_id: "other", name: "o", status: "active", scopes: [], min_version: "0.0.0" }));
    clearAppCache();
    expect(await errorCode(await post("/v1/auth/google", { app_id: "other", id_token: await googleIdToken(sha256Hex(n)), nonce: n }))).toBe("invalid_nonce");
    later(601);
    expect(await errorCode(await post("/v1/auth/google", { app_id: "learn", id_token: await googleIdToken(sha256Hex(n)), nonce: n }))).toBe("invalid_nonce");
    expect(await errorCode(await post("/v1/auth/nonce", { app_id: "nope" }))).toBe("app_not_found");
  });

  it("fails closed without the Google client or signing key, and for disabled members", async () => {
    const { nonce } = (await (await post("/v1/auth/nonce", { app_id: "learn" })).json()) as { nonce: string };
    const token = await googleIdToken(sha256Hex(nonce));
    const r = await app.request("/v1/auth/google", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ app_id: "learn", id_token: token, nonce }) }, { ...env, GOOGLE_CLIENT_ID: undefined });
    expect(r.status).toBe(503);
    const t = await signIn();
    db.raw.prepare("UPDATE members SET status = 'disabled' WHERE id = ?").run(t.user.member_id);
    expect((await get("/v1/me/profile", bearer(t.access_token))).status).toBe(401);
    expect(await errorCode(await post("/v1/auth/refresh", { refresh_token: t.refresh_token }))).toBe("account_disabled");
    const again = await post("/v1/auth/nonce", { app_id: "learn" });
    const n2 = ((await again.json()) as { nonce: string }).nonce;
    expect(await errorCode(await post("/v1/auth/google", { app_id: "learn", id_token: await googleIdToken(sha256Hex(n2)), nonce: n2 }))).toBe("account_disabled");
  });

  it("a refresh token is never revoked for being used twice (登入永久維持, ADR 0065)", async () => {
    const t = await signIn();
    later(60);
    const r1 = await post("/v1/auth/refresh", { refresh_token: t.refresh_token });
    expect(r1.status).toBe(200);
    const t1 = (await r1.json()) as Tokens;
    expect(t1.refresh_token).toBe(t.refresh_token); // not rotated: nothing new to store, nothing to lose
    expect((await get("/v1/me/profile", bearer(t1.access_token))).status).toBe(200);
    // the same token again and again (two tabs, a lost answer, an App that did not store a new one): always fine
    for (let i = 0; i < 5; i++) {
      later(1);
      const again = await post("/v1/auth/refresh", { refresh_token: t.refresh_token });
      expect(again.status).toBe(200);
      expect((await get("/v1/me/profile", bearer(((await again.json()) as Tokens).access_token))).status).toBe(200);
    }
    expect((await get("/v1/me/profile", bearer(t1.access_token))).status).toBe(200);
    // a token that was rotated away before this rule still works
    const sid = t.refresh_token.split(".")[0]!;
    db.raw.prepare("UPDATE app_sessions SET previous_refresh_hash = refresh_hash, refresh_hash = 'x' WHERE id = ?").run(sid);
    expect((await post("/v1/auth/refresh", { refresh_token: t.refresh_token })).status).toBe(200);
    expect(db.raw.prepare("SELECT revoked_epoch, revoke_reason FROM app_sessions WHERE id = ?").get(sid)).toEqual({ revoked_epoch: null, revoke_reason: null });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'app.refresh_reuse'").get()).toEqual({ n: 0 });
    for (const bad of ["", "x", "not-a-session.secret", `${"0".repeat(8)}-0000-7000-8000-${"0".repeat(12)}.${"a".repeat(43)}`]) {
      expect(await errorCode(await post("/v1/auth/refresh", { refresh_token: bad }))).toBe("invalid_refresh");
    }
  });

  it("access tokens last 15 minutes; the sign-in itself never expires (杜杜龍 2026-11-27)", async () => {
    const t = await signIn();
    later(15 * 60 + 31);
    expect((await get("/v1/me/profile", bearer(t.access_token))).status).toBe(401);
    // 兩年沒用也還能換發（登出、停權、登出所有裝置才會結束）
    later(2 * 365 * 24 * 3600);
    const r = await post("/v1/auth/refresh", { refresh_token: t.refresh_token });
    expect(r.status).toBe(200);
  });

  it("logout ends one session; logout-all ends every session of the member", async () => {
    const a = await signIn();
    const b = await signIn();
    expect((await post("/v1/auth/logout", {}, bearer(a.access_token))).status).toBe(204);
    expect((await get("/v1/me/profile", bearer(a.access_token))).status).toBe(401);
    expect(await errorCode(await post("/v1/auth/refresh", { refresh_token: a.refresh_token }))).toBe("invalid_refresh");
    expect((await get("/v1/me/profile", bearer(b.access_token))).status).toBe(200);
    const { token: cookie } = await createSession(db, b.user.member_id, now);
    expect((await post("/v1/auth/logout-all", {}, bearer(b.access_token))).status).toBe(204);
    expect((await get("/v1/me/profile", bearer(b.access_token))).status).toBe(401);
    expect((await get("/v1/me/profile", { cookie: `__Host-hgid_session=${cookie}` })).status).toBe(401);
    expect((await post("/v1/auth/logout", {})).status).toBe(401);
  });
});

describe("delete the account from inside an App (ADR 0037)", () => {
  const del = (t: Tokens, reauth_token?: string) => post("/v1/me/delete-account", reauth_token === undefined ? {} : { reauth_token }, bearer(t.access_token));

  it("typed-ok confirmation in the App, then delete (no second Google sign-in since 2026-11-28): the account is gone at once and every session ends", async () => {
    const t = await signIn();
    const res = await del(t);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true });
    expect(db.raw.prepare("SELECT status, google_email FROM members WHERE id = ?").get(t.user.member_id)).toEqual({ status: "deleted", google_email: null });
    expect((await get("/v1/me/profile", bearer(t.access_token))).status).toBe(401);
    const audit = db.raw.prepare("SELECT app_id, detail FROM audit_log WHERE action = 'account.delete'").get() as { app_id: string; detail: string };
    expect(audit.app_id).toBe("learn");
    expect(audit.detail).not.toContain("@");
  });

  it("a leftover reauth_token from an older App is simply ignored", async () => {
    const t = await signIn();
    expect((await del(t, "x.y.z")).status).toBe(200);
    expect(db.raw.prepare("SELECT status FROM members WHERE id = ?").get(t.user.member_id)?.status).toBe("deleted");
  });

  it("the second sign-in route was removed (2026-12-08): /v1/auth/reauth no longer exists", async () => {
    const t = await signIn();
    expect((await post("/v1/auth/reauth", { id_token: "x", nonce: "y".repeat(16) }, bearer(t.access_token))).status).toBe(404);
  });

  it("the last super administrator must hand the role over first (409); a paused App cannot delete", async () => {
    const t = await signIn();
    db.raw.prepare("INSERT INTO staff_roles (member_id, role, granted_at) VALUES (?, 'super_admin', 'x')").run(t.user.member_id);
    const res = await del(t);
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("last_super_admin");
    expect(db.raw.prepare("SELECT status FROM members WHERE id = ?").get(t.user.member_id)?.status).toBe("active");
    db.raw.prepare("DELETE FROM staff_roles WHERE member_id = ?").run(t.user.member_id);
    const sa = await staff("sa-pause", ["super_admin"]);
    expect((await admin(sa, "PUT", "/v1/admin/apps/learn/status", { status: "paused" })).status).toBe(200);
    clearAppCache();
    expect((await del(t)).status).toBe(401); // the App is paused: its tokens stop working
  });

  it("the sign-in relay ignores a purpose left over from old App builds (the second sign-in is gone)", async () => {
    const q = { app_id: "learn", nonce: "a".repeat(64), return: "learn://auth/google" };
    expect((await get("/auth/google/start?" + new URLSearchParams({ ...q, purpose: "delete_account" }))).status).toBe(302);
    expect((await get("/auth/google/start?" + new URLSearchParams({ ...q, purpose: "other" }))).status).toBe(302);
    expect((await get("/auth/google/start?" + new URLSearchParams({ ...q, nonce: "short" }))).status).toBe(400);
  });
});

describe("status switch", () => {
  it("pausing an App stops sign-in, refresh and its tokens within 30 seconds; active restores them", async () => {
    const sa = await staff("sa", ["super_admin"]);
    const t = await signIn();
    expect((await admin(sa, "PUT", "/v1/admin/apps/learn/status", { status: "paused", reason: "維護" })).status).toBe(200);
    expect(((await (await get("/v1/apps/learn/config")).json()) as { status: string }).status).toBe("paused");
    expect((await get("/v1/me/profile", bearer(t.access_token))).status).toBe(401);
    expect(await errorCode(await post("/v1/auth/nonce", { app_id: "learn" }))).toBe("app_unavailable");
    const r = await post("/v1/auth/refresh", { refresh_token: t.refresh_token });
    expect([r.status, await errorCode(r)]).toEqual([403, "app_unavailable"]);
    expect((await get("/auth/google/start?app_id=learn&nonce=" + "a".repeat(64) + "&return=learn%3A%2F%2Fauth%2Fgoogle")).status).toBe(403);
    expect((await admin(sa, "PUT", "/v1/admin/apps/learn/status", { status: "killed" })).status).toBe(200);
    expect(((await (await get("/v1/apps/learn/config")).json()) as { status: string }).status).toBe("killed");
    expect((await admin(sa, "PUT", "/v1/admin/apps/learn/status", { status: "active" })).status).toBe(200);
    expect((await get("/v1/me/profile", bearer(t.access_token))).status).toBe(200);
    expect((await admin(sa, "PUT", "/v1/admin/apps/nope/status", { status: "paused" })).status).toBe(404);
    expect(db.raw.prepare("SELECT action FROM audit_log WHERE action LIKE 'app.status.%' ORDER BY rowid").all().map((x) => x.action)).toEqual(["app.status.paused", "app.status.killed", "app.status.active"]);
  });

  it("a change made elsewhere is picked up after the 30-second cache", async () => {
    expect(((await (await get("/v1/apps/learn/config")).json()) as { status: string }).status).toBe("active");
    db.raw.prepare("INSERT INTO app_status_overrides (app_id, status, updated_at) VALUES ('learn', 'paused', 'x')").run();
    later(29);
    expect(((await (await get("/v1/apps/learn/config")).json()) as { status: string }).status).toBe("active");
    later(2);
    expect(((await (await get("/v1/apps/learn/config")).json()) as { status: string }).status).toBe("paused");
  });

  it("a damaged registration is never used", async () => {
    db.raw.prepare("UPDATE registered_apps SET definition = '{broken' WHERE app_id = 'learn'").run();
    clearAppCache();
    expect((await get("/v1/apps/learn/config")).status).toBe(404);
    const sa = await staff("sa", ["super_admin"]);
    expect(((await (await admin(sa, "GET", "/v1/admin/apps")).json()) as { invalid: string[] }).invalid).toEqual(["learn"]);
  });
});

describe("sign-in relay", () => {
  const start = (q: Record<string, string>) => get("/auth/google/start?" + new URLSearchParams(q).toString());
  const callback = (q: Record<string, string>) => get("/login/google/callback?" + new URLSearchParams(q).toString());

  it("uses the redirect URI the member site already has, and hands the ID token back to the registered return URL", async () => {
    const hash = "b".repeat(64);
    const r = await start({ app_id: "learn", nonce: hash, return: "learn://auth/google", state: "abc" });
    expect(r.status).toBe(302);
    const u = new URL(r.headers.get("location") as string);
    expect(u.origin + u.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    // No extra Google setup: the relay shares the member site's registered redirect URI.
    expect(Object.fromEntries(u.searchParams)).toMatchObject({ client_id: GOOGLE_CLIENT, redirect_uri: `${ISSUER}/login/google/callback`, response_type: "code", nonce: hash });
    const state = u.searchParams.get("state") as string;
    const done = await callback({ code: "good-code", state });
    expect(done.status).toBe(200);
    expect(done.headers.get("cache-control")).toBe("no-store");
    expect(done.headers.get("set-cookie")).toBeNull();
    expect(await done.text()).toContain('href="learn://auth/google?id_token=ID.TOKEN.VALUE&amp;state=abc&amp;provider=google"');
    expect(exchanges[0]).toMatchObject({ grant_type: "authorization_code", client_id: GOOGLE_CLIENT, redirect_uri: `${ISSUER}/login/google/callback` });
    const denied = await callback({ error: "access_denied", state });
    expect(await denied.text()).toContain('href="learn://auth/google?error=access_denied&amp;state=abc&amp;provider=google"');
    expect(await (await callback({ code: "bad-code", state })).text()).toContain('href="learn://auth/google?error=sign_in_failed&amp;state=abc&amp;provider=google"');
    // Web pages get the result in the fragment, which never reaches a server.
    const web = await start({ app_id: "learn", nonce: hash, return: "https://learn.hglobal1985.com/auth/done", state: "s" });
    const webState = new URL(web.headers.get("location") as string).searchParams.get("state") as string;
    expect(await (await callback({ code: "good-code", state: webState })).text()).toContain('href="https://learn.hglobal1985.com/auth/done#id_token=ID.TOKEN.VALUE&amp;state=s&amp;provider=google"');
    // The state expires after 10 minutes and cannot be forged or altered; the old callback path is gone.
    later(601);
    expect((await callback({ code: "good-code", state })).status).toBe(400);
    expect((await callback({ code: "good-code", state: `${state.slice(0, -4)}AAAA` })).status).toBe(400);
    expect((await app.request("/auth/google/callback", { method: "POST" }, env)).status).toBe(404);
    // A state that is not a relay token still goes to the member site's own sign-in check.
    expect(await (await callback({ code: "good-code", state: "not-a-relay-state" })).text()).toContain("登入失敗");
  });

  it("refuses unregistered return URLs and bad parameters", async () => {
    const hash = "b".repeat(64);
    expect((await start({ app_id: "learn", nonce: hash, return: "https://evil.example/x" })).status).toBe(400);
    expect((await start({ app_id: "learn", nonce: hash, return: "evil://auth/google" })).status).toBe(400);
    expect((await start({ app_id: "nope", nonce: hash, return: "learn://auth/google" })).status).toBe(400);
    expect((await start({ app_id: "learn", nonce: "raw-nonce", return: "learn://auth/google" })).status).toBe(400);
    expect((await start({ app_id: "learn", nonce: hash, return: "learn://auth/google", state: "<script>" })).status).toBe(400);
    const noClient = await app.request("/auth/google/start?" + new URLSearchParams({ app_id: "learn", nonce: hash, return: "learn://auth/google" }).toString(), {}, { ...env, GOOGLE_CLIENT_ID: undefined });
    expect(noClient.status).toBe(503);
  });

  it("a return URL removed from the registration stops working at once", async () => {
    const sa = await staff("sa", ["super_admin"]);
    const r = await start({ app_id: "learn", nonce: "b".repeat(64), return: "https://learn.hglobal1985.com/auth/done" });
    const state = new URL(r.headers.get("location") as string).searchParams.get("state") as string;
    expect((await admin(sa, "PUT", "/v1/admin/apps/learn", { name: "寰宇行動大學", web_origins: ["https://new.hglobal1985.com"], return_urls: ["learn://auth/google"] })).status).toBe(200);
    expect((await callback({ code: "good-code", state })).status).toBe(400);
  });
});

describe("生態系統功能", () => {
  it("超管可以改設定與讓某個 App 不參與；秘書只能看；App 讀 config 立刻生效", async () => {
    const sa = await staff("sa", ["super_admin"]);
    const sec = await staff("sec", ["secretary"]);
    const rv = await staff("rv", ["reviewer"]);
    expect((await admin(rv, "GET", "/v1/admin/eco-features")).status).toBe(403);
    const view = (await (await admin(sec, "GET", "/v1/admin/eco-features")).json()) as { can_manage: boolean; features: { key: string; apps: { app_id: string; participating: boolean; effective: boolean }[] }[] };
    expect(view.can_manage).toBe(false);
    expect(view.features.map((f) => f.key)).toEqual(["dependency_alerts", "uptime_watch", "error_digest", "weekly_backup"]);
    expect(view.features[0]?.apps[0]).toMatchObject({ app_id: "learn", participating: true, effective: true });
    expect((await admin(sec, "PUT", "/v1/admin/eco-features/weekly_backup", { keep: 4 })).status).toBe(403);

    expect((await admin(sa, "PUT", "/v1/admin/eco-features/weekly_backup", { keep: 4, weekday: 3 })).status).toBe(200);
    expect(await errorCode(await admin(sa, "PUT", "/v1/admin/eco-features/weekly_backup", { keep: 99 }))).toBe("invalid_field");
    expect(await errorCode(await admin(sa, "PUT", "/v1/admin/eco-features/nope", {}))).toBe("feature_not_found");
    expect(await errorCode(await admin(sa, "PUT", "/v1/admin/eco-features/uptime_watch", { sites: [{ name: "x", url: "https://evil.example/" }] }))).toBe("invalid_field");
    const cfg = async () => ((await (await get("/v1/apps/learn/config")).json()) as { config: { eco_features: Record<string, Record<string, unknown>> } }).config.eco_features;
    expect((await cfg()).weekly_backup).toEqual({ enabled: true, weekday: 3, keep: 4 });

    expect((await admin(sa, "PUT", "/v1/admin/eco-features/weekly_backup/apps/learn", { participating: false })).status).toBe(200);
    expect((await cfg()).weekly_backup).toEqual({ enabled: false });
    expect((await admin(sa, "PUT", "/v1/admin/eco-features/weekly_backup/apps/nope", { participating: false })).status).toBe(404);
    expect((await admin(sa, "PUT", "/v1/admin/eco-features/uptime_watch", { enabled: false })).status).toBe(200);
    expect((await cfg()).uptime_watch).toEqual({ enabled: false });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action LIKE 'eco_feature.%'").get()).toEqual({ n: 3 });
  });
});

describe("back office", () => {
  it("only the super admin registers and edits; the secretary operates; reviewers see nothing", async () => {
    const sa = await staff("sa", ["super_admin"]);
    const sec = await staff("sec", ["secretary"]);
    const rv = await staff("rv", ["reviewer"]);
    expect((await admin(rv, "GET", "/v1/admin/apps")).status).toBe(403);
    expect((await admin(sec, "POST", "/v1/admin/apps", { app_id: "shop", name: "商店" })).status).toBe(403);
    expect((await admin(sec, "PUT", "/v1/admin/apps/learn", { name: "x" })).status).toBe(403);
    expect((await admin(sec, "PUT", "/v1/admin/apps/learn/status", { status: "paused" })).status).toBe(200);
    expect((await admin(sec, "GET", "/v1/admin/apps/learn/handoff")).status).toBe(200);

    const created = await admin(sa, "POST", "/v1/admin/apps", { app_id: "shop", name: "商店" });
    expect(created.status).toBe(201);
    expect(((await created.json()) as { app: Record<string, unknown> }).app).toMatchObject({ ios_bundle_id: "com.hglobal1985.shop", web_origins: ["https://shop.hglobal1985.com"], return_urls: ["shop://auth/google"] });
    expect(((await (await get("/v1/apps/shop/config")).json()) as { status: string }).status).toBe("active");
    expect(await errorCode(await admin(sa, "POST", "/v1/admin/apps", { app_id: "shop", name: "again" }))).toBe("app_exists");
    expect((await admin(sa, "POST", "/v1/admin/apps", { app_id: "Bad Id", name: "x" })).status).toBe(422);
    expect((await admin(sa, "POST", "/v1/admin/apps", { app_id: "ok2", name: "x", web_origins: ["http://insecure.example.com"] })).status).toBe(422);
    // Delete: super admin only, and only a stopped App with no members.
    expect((await admin(sec, "DELETE", "/v1/admin/apps/shop")).status).toBe(403);
    expect(await errorCode(await admin(sa, "DELETE", "/v1/admin/apps/shop"))).toBe("app_not_stopped");
    expect((await admin(sa, "PUT", "/v1/admin/apps/shop/status", { status: "killed" })).status).toBe(200);
    expect((await admin(sa, "DELETE", "/v1/admin/apps/nope")).status).toBe(404);
    expect((await admin(sa, "DELETE", "/v1/admin/apps/shop")).status).toBe(200);
    expect((await admin(sa, "DELETE", "/v1/admin/apps/shop")).status).toBe(404);
    expect((await get("/v1/apps/shop/config")).status).toBe(404);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM app_status_overrides WHERE app_id = 'shop'").get()).toEqual({ n: 0 });
    expect(db.raw.prepare("SELECT action FROM audit_log WHERE action = 'app.delete'").get()).toEqual({ action: "app.delete" });
    await admin(sa, "POST", "/v1/admin/apps", { app_id: "shop", name: "商店" });

    const list = (await (await admin(sa, "GET", "/v1/admin/apps")).json()) as { apps: { app_id: string; status: string; members: number }[]; handoff_version: string; can_manage: boolean };
    expect(list.apps.map((a) => [a.app_id, a.status])).toEqual([["learn", "paused"], ["shop", "active"]]);
    expect(list.handoff_version).toBe(HANDOFF_VERSION);
    expect(list.can_manage).toBe(true);
    expect(db.raw.prepare("SELECT action, target_id FROM audit_log WHERE action = 'app.register'").get()).toEqual({ action: "app.register", target_id: "shop" });
  });

  it("editing needs no recent sign-in (owner 2026-11-14) and keeps the status switch; scopes are always the full set", async () => {
    const stale = await staff("old", ["super_admin"], 11 * 60);
    expect((await admin(stale, "PUT", "/v1/admin/apps/learn", { name: "寰宇行動大學" })).status).toBe(200);
    const sa = await staff("sa", ["super_admin"]);
    const t = await signIn();
    await admin(sa, "PUT", "/v1/admin/apps/learn/status", { status: "paused" });
    const saved = await admin(sa, "PUT", "/v1/admin/apps/learn", { name: "寰宇行動大學", ios_bundle_id: "com.hglobal1985.learn", web_origins: ["https://learn.hglobal1985.com"], return_urls: ["learn://auth/google"], min_version: "1.2.0" });
    expect(saved.status).toBe(200);
    expect(await (await get("/v1/apps/learn/config")).json()).toMatchObject({ status: "paused", min_version: "1.2.0" });
    await admin(sa, "PUT", "/v1/admin/apps/learn/status", { status: "active" });
    const t2 = (await (await post("/v1/auth/refresh", { refresh_token: t.refresh_token })).json()) as Tokens;
    expect(t2.scope).toBe(APP_SCOPES.join(" "));
    expect((await post("/v1/eligibility/check", { rule: { audience: "everyone" } }, bearer(t2.access_token))).status).toBe(200);
    expect((await admin(sa, "PUT", "/v1/admin/apps/nope", { name: "x" })).status).toBe(404);
  });

  it("the full instructions are public plain text at /handoff/<app_id> (no sign-in, no key); admin gets the short pointer (ADR 0035)", async () => {
    const r = await get("/handoff/learn");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/plain");
    const text = await r.text();
    expect(text.startsWith(`【串接指令版本 ${HANDOFF_VERSION}｜更新時間 ${HANDOFF_UPDATED}】`)).toBe(true);
    expect(text).toContain(`${ISSUER}/handoff/learn`);
    expect(text).not.toMatch(/client_secret\s*[:=]\s*\S{20,}/);
    expect((await get("/handoff/nope")).status).toBe(404);
    expect((await get("/handoff/Bad_Id")).status).toBe(404);
    const sa = await staff("sa-ptr", ["super_admin"]);
    const a = (await (await admin(sa, "GET", "/v1/admin/apps/learn/handoff")).json()) as { url: string; pointer_text: string; text: string };
    expect(a.url).toBe(`${ISSUER}/handoff/learn`);
    expect(a.pointer_text).toContain(a.url);
    expect(a.pointer_text.length).toBeLessThan(300);
    expect(a.text).toBe(text);
  });

  it("the App's own admin page reads the newest instructions and reports its version (super admin, own App only)", async () => {
    const t = await signIn();
    expect((await get("/v1/apps/learn/handoff", bearer(t.access_token))).status).toBe(403);
    db.raw.prepare("INSERT INTO staff_roles (member_id, role, granted_at) VALUES (?, 'super_admin', 'x')").run(t.user.member_id);
    const old = (await (await get("/v1/apps/learn/handoff?integrated=2026-11-10.1", bearer(t.access_token))).json()) as { up_to_date: boolean; version: string; text: string };
    expect(old).toMatchObject({ up_to_date: false, version: HANDOFF_VERSION });
    expect(old.text).toContain(`${ISSUER}/v1/apps/learn/config`);
    const { cookie } = await staff("sa2", ["super_admin"]);
    const row = async () => ((await (await admin({ cookie }, "GET", "/v1/admin/apps")).json()) as { apps: { integrated_version: string | null; up_to_date: boolean; members: number; active_sessions: number }[] }).apps[0];
    expect(await row()).toMatchObject({ integrated_version: "2026-11-10.1", up_to_date: false, members: 1, active_sessions: 1 });
    expect(((await (await get(`/v1/apps/learn/handoff?integrated=${HANDOFF_VERSION}`, bearer(t.access_token))).json()) as { up_to_date: boolean }).up_to_date).toBe(true);
    expect(await row()).toMatchObject({ integrated_version: HANDOFF_VERSION, up_to_date: true });
    expect((await get("/v1/apps/learn/handoff?integrated=latest", bearer(t.access_token))).status).toBe(422);
    // Another App's token, the member site cookie and OIDC tokens are refused.
    db.raw.prepare("INSERT INTO registered_apps (app_id, definition, created_at, updated_at) VALUES ('other', ?, 'x', 'x')").run(JSON.stringify({ app_id: "other", name: "o", status: "active", scopes: [], min_version: "0.0.0" }));
    clearAppCache();
    expect((await get("/v1/apps/other/handoff", bearer(t.access_token))).status).toBe(403);
    expect((await get("/v1/apps/learn/handoff", { cookie: `__Host-hgid_session=${cookie}` })).status).toBe(403);
  });
});

describe("shared sign-in", () => {
  const other = () => {
    db.raw.prepare("INSERT INTO registered_apps (app_id, definition, created_at, updated_at) VALUES ('shop', ?, 'x', 'x')").run(JSON.stringify({ app_id: "shop", name: "商店", status: "active", scopes: ["profile.read"], min_version: "0.0.0", web_origins: ["https://shop.hglobal1985.com"] }));
    clearAppCache();
  };
  const startSso = async (t: Tokens, previous?: string) => ((await (await post("/v1/auth/sso/start", previous ? { previous_sso_token: previous } : {}, bearer(t.access_token))).json()) as { sso_token: string }).sso_token;
  const status = async (sso: string) => (await (await post("/v1/auth/sso/status", { sso_token: sso })).json()) as { active: boolean; member_id: string | null };

  it("another App on the device signs in with the shared token; signing out ends them all", async () => {
    other();
    const t = await signIn();
    const sso = await startSso(t);
    expect(await status(sso)).toEqual({ active: true, member_id: t.user.member_id });
    const r = await post("/v1/auth/sso/exchange", { app_id: "shop", sso_token: sso, device_label: "iPhone" });
    expect(r.status).toBe(200);
    const shop = (await r.json()) as Tokens;
    expect(shop).toMatchObject({ scope: APP_SCOPES.join(" "), user: { member_id: t.user.member_id, is_new: false } });
    expect((await get("/v1/me/profile", bearer(shop.access_token))).status).toBe(200);
    expect(await errorCode(await post("/v1/auth/sso/exchange", { app_id: "shop", sso_token: `${sso.slice(0, -3)}AAA` }))).toBe("invalid_sso");
    expect(await errorCode(await post("/v1/auth/sso/exchange", { app_id: "nope", sso_token: sso }))).toBe("app_not_found");
    expect((await post("/v1/auth/sso/logout", { sso_token: sso })).status).toBe(204);
    expect((await post("/v1/auth/sso/logout", { sso_token: sso })).status).toBe(204);
    expect(await status(sso)).toEqual({ active: false, member_id: null });
    expect((await get("/v1/me/profile", bearer(t.access_token))).status).toBe(401);
    expect((await get("/v1/me/profile", bearer(shop.access_token))).status).toBe(401);
    expect(await errorCode(await post("/v1/auth/refresh", { refresh_token: shop.refresh_token }))).toBe("invalid_refresh");
    expect(await errorCode(await post("/v1/auth/sso/exchange", { app_id: "shop", sso_token: sso }))).toBe("invalid_sso");
  });

  it("switching member on the device signs the previous member out of every App; the same member keeps them", async () => {
    other();
    const a = await signIn();
    const ssoA = await startSso(a);
    const shopA = (await (await post("/v1/auth/sso/exchange", { app_id: "shop", sso_token: ssoA })).json()) as Tokens;
    // Same member signs in again: sessions move to the new record.
    const a2 = await signIn();
    const ssoA2 = await startSso(a2, ssoA);
    expect((await status(ssoA)).active).toBe(false);
    expect((await get("/v1/me/profile", bearer(shopA.access_token))).status).toBe(200);
    // Another member takes over the device.
    const b = await signIn("learn", { sub: "g-2", email: "g-2@example.com" });
    const ssoB = await startSso(b, ssoA2);
    expect((await get("/v1/me/profile", bearer(shopA.access_token))).status).toBe(401);
    expect((await get("/v1/me/profile", bearer(a2.access_token))).status).toBe(401);
    expect(await status(ssoB)).toEqual({ active: true, member_id: b.user.member_id });
  });

  it("logout-all, a disabled member and a paused App end or block the shared sign-in", async () => {
    other();
    const t = await signIn();
    const sso = await startSso(t);
    const sa = await staff("sa", ["super_admin"]);
    await admin(sa, "PUT", "/v1/admin/apps/shop/status", { status: "paused" });
    expect(await errorCode(await post("/v1/auth/sso/exchange", { app_id: "shop", sso_token: sso }))).toBe("app_unavailable");
    db.raw.prepare("UPDATE members SET status = 'disabled' WHERE id = ?").run(t.user.member_id);
    expect((await status(sso)).active).toBe(false);
    db.raw.prepare("UPDATE members SET status = 'active' WHERE id = ?").run(t.user.member_id);
    expect((await status(sso)).active).toBe(true);
    expect((await post("/v1/auth/logout-all", {}, bearer(t.access_token))).status).toBe(204);
    expect((await status(sso)).active).toBe(false);
    // Only App sign-in tokens can start one; it never expires (杜杜龍 2026-11-27) — only logout ends it.
    const { token: cookie } = await createSession(db, t.user.member_id, now);
    expect((await post("/v1/auth/sso/start", {}, { cookie: `__Host-hgid_session=${cookie}`, origin: ISSUER })).status).toBe(403);
    const sso2 = await startSso(await signIn());
    later(2 * 365 * 24 * 3600);
    expect((await status(sso2)).active).toBe(true);
  });

  it("web versions in one browser: adopt, check, exchange, logout", async () => {
    other();
    const fragment = (r: Response) => Object.fromEntries(new URLSearchParams(new URL(r.headers.get("location") as string).hash.slice(1)));
    const t = await signIn();
    const sso = await startSso(t);
    const { code } = (await (await post("/v1/auth/sso/web-code", { sso_token: sso })).json()) as { code: string };
    const adoptUrl = "/auth/sso/adopt?" + new URLSearchParams({ c: code, app_id: "learn", return: "https://learn.hglobal1985.com/home" }).toString();
    const adopted = await get(adoptUrl);
    expect(adopted.status).toBe(302);
    expect(fragment(adopted)).toEqual({ sso_adopted: "1", state: "" });
    const setCookie = adopted.headers.get("set-cookie") as string;
    expect(setCookie).toMatch(/^__Host-hgid_sso=[^;]+; Max-Age=34560000; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
    const cookie = { cookie: setCookie.split(";")[0] as string };
    // The cookie is not the App's sso_token, and an adopt code works once.
    expect(setCookie).not.toContain(sso.split(".")[1]);
    expect(fragment(await get(adoptUrl))).toEqual({ sso_none: "1", state: "" });

    // The shop web version asks who is signed in.
    const { nonce } = (await (await post("/v1/auth/nonce", { app_id: "shop" })).json()) as { nonce: string };
    const checkUrl = (q: Record<string, string>) => "/auth/sso/check?" + new URLSearchParams({ app_id: "shop", nonce: sha256Hex(nonce), return: "https://shop.hglobal1985.com/", state: "st", ...q }).toString();
    expect(fragment(await get(checkUrl({})))).toEqual({ sso_none: "1", state: "st" });
    const checked = fragment(await get(checkUrl({}), cookie));
    expect(checked).toMatchObject({ sso_member: t.user.member_id, state: "st" });
    // The code is bound to the App and the nonce, and works once.
    expect(await errorCode(await post("/v1/auth/sso/web-exchange", { app_id: "learn", code: checked.sso_code, nonce }))).toBe("invalid_sso");
    const again = fragment(await get(checkUrl({}), cookie));
    expect(await errorCode(await post("/v1/auth/sso/web-exchange", { app_id: "shop", code: again.sso_code, nonce: "some-other-nonce-value" }))).toBe("invalid_sso");
    const third = fragment(await get(checkUrl({}), cookie));
    const ok = await post("/v1/auth/sso/web-exchange", { app_id: "shop", code: third.sso_code, nonce });
    expect(ok.status).toBe(200);
    const shop = (await ok.json()) as Tokens;
    expect(shop.user.member_id).toBe(t.user.member_id);
    expect(await errorCode(await post("/v1/auth/sso/web-exchange", { app_id: "shop", code: third.sso_code, nonce }))).toBe("invalid_sso");

    // Only registered web pages can be returned to; deep links and other sites are refused.
    expect((await get(checkUrl({ return: "https://evil.example/" }), cookie)).status).toBe(400);
    expect((await get(checkUrl({ return: "learn://auth/google" }), cookie)).status).toBe(400);
    expect((await get(checkUrl({ nonce: "raw" }), cookie)).status).toBe(400);

    // Logging out in one web version ends every App session of this browser.
    const out = await get("/auth/sso/logout?" + new URLSearchParams({ app_id: "shop", return: "https://shop.hglobal1985.com/" }).toString(), cookie);
    expect(fragment(out)).toEqual({ sso_none: "1", state: "" });
    expect(out.headers.get("set-cookie")).toContain("__Host-hgid_sso=;");
    expect((await get("/v1/me/profile", bearer(shop.access_token))).status).toBe(401);
    expect((await get("/v1/me/profile", bearer(t.access_token))).status).toBe(401);
    expect(fragment(await get(checkUrl({}), cookie))).toEqual({ sso_none: "1", state: "st" });
  });

  // 登入一次永久保留（2026-12-20.3）：同一個主網域的網頁版帶 Cookie 呼叫，中央自己記住瀏覽器，不必整頁跳轉。
  it("a same-site web version is remembered at sign-in and refresh, and restores without leaving the page", async () => {
    const WEB = "https://learn.test.example";
    db.raw.prepare("INSERT INTO registered_apps (app_id, definition, created_at, updated_at) VALUES ('web', ?, 'x', 'x')").run(JSON.stringify({ app_id: "web", name: "網頁版", status: "active", scopes: ["profile.read"], min_version: "0.0.0", web_origins: [WEB, "https://elsewhere.example.org"] }));
    clearAppCache();
    const from = { origin: WEB, "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1" };
    const cookieOf = (r: Response) => ({ cookie: (r.headers.get("set-cookie") as string).split(";")[0] as string });
    const restore = (headers: Record<string, string>) => post("/v1/auth/sso/restore", { app_id: "web" }, headers);

    // Sign-in from the web version: the answer sets the cookie, CORS lets the browser keep it.
    const { nonce } = (await (await post("/v1/auth/nonce", { app_id: "web" })).json()) as { nonce: string };
    const signed = await post("/v1/auth/google", { app_id: "web", id_token: await googleIdToken(sha256Hex(nonce)), nonce }, from);
    expect(signed.status).toBe(200);
    expect(signed.headers.get("set-cookie")).toMatch(/^__Host-hgid_sso=[^;]+; Max-Age=34560000; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
    expect(signed.headers.get("access-control-allow-credentials")).toBe("true");
    expect(signed.headers.get("access-control-allow-origin")).toBe(WEB);
    const t = (await signed.json()) as Tokens;
    const cookie = cookieOf(signed);
    // No device name sent: a coarse one is derived from the browser.
    expect((db.raw.prepare("SELECT device_label FROM app_sessions WHERE app_id = 'web'").get() as { device_label: string }).device_label).toBe("iPhone 瀏覽器（自動判斷）");

    // Every refresh renews the same cookie; no new record is made.
    const refreshed = await post("/v1/auth/refresh", { refresh_token: t.refresh_token }, { ...from, ...cookie });
    expect(refreshed.status).toBe(200);
    expect(cookieOf(refreshed)).toEqual(cookie);
    expect((db.raw.prepare("SELECT COUNT(*) AS n FROM device_sso").get() as { n: number }).n).toBe(1);

    // The browser cleared the App's storage: restore gives a new sign-in for the same member, years later too.
    later(300 * 24 * 3600);
    const back = await restore({ ...from, ...cookie });
    expect(back.status).toBe(200);
    const again = (await back.json()) as Tokens & { restored: boolean };
    expect(again).toMatchObject({ restored: true, user: { member_id: t.user.member_id } });
    expect((await get("/v1/me/profile", bearer(again.access_token))).status).toBe(200);
    // No cookie → restored:false. Other sites, other Apps' origins and non-browser calls are refused.
    expect(await (await restore(from)).json()).toEqual({ restored: false });
    expect((await restore({ ...cookie, origin: "https://elsewhere.example.org" })).status).toBe(403);
    expect((await restore({ ...cookie, origin: "https://evil.test.example" })).status).toBe(403);
    expect((await restore(cookie)).status).toBe(403);
    // A call from another site never gets the cookie header or a cookie.
    const { nonce: n2 } = (await (await post("/v1/auth/nonce", { app_id: "web" })).json()) as { nonce: string };
    const far = await post("/v1/auth/google", { app_id: "web", id_token: await googleIdToken(sha256Hex(n2)), nonce: n2 }, { origin: "https://elsewhere.example.org" });
    expect(far.status).toBe(200);
    expect(far.headers.get("set-cookie")).toBeNull();
    expect(far.headers.get("access-control-allow-credentials")).toBeNull();

    // An old sign-in whose browser was never remembered gets remembered at its next refresh.
    const old = await signIn("web");
    const healed = await post("/v1/auth/refresh", { refresh_token: old.refresh_token }, from);
    expect((await (await restore({ ...from, ...cookieOf(healed) })).json()) as { restored: boolean }).toMatchObject({ restored: true });

    // The member presses sign out: the browser is forgotten and nothing brings the sign-in back.
    const out = await post("/v1/auth/logout", {}, { ...from, ...cookie, ...bearer(again.access_token) });
    expect(out.status).toBe(204);
    expect(out.headers.get("set-cookie")).toContain("__Host-hgid_sso=;");
    expect(await (await restore({ ...from, ...cookie })).json()).toEqual({ restored: false });
  });

  it("adopt with a return to the central /my/edit signs the browser in without asking for Google", async () => {
    other();
    const t = await signIn();
    const sso = await startSso(t);
    const codeOf = async () => ((await (await post("/v1/auth/sso/web-code", { sso_token: sso })).json()) as { code: string }).code;
    const url = (c: string, ret: string) => "/auth/sso/adopt?" + new URLSearchParams({ c, app_id: "learn", return: ret }).toString();
    const r = await get(url(await codeOf(), `${ISSUER}/my/edit`));
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("/my/edit");
    const cookies = r.headers.get("set-cookie") as string;
    expect(cookies).toContain("__Host-hgid_session=");
    // the central session works: the page opens (no redirect to the login page)
    const session = /__Host-hgid_session=[^;]+/.exec(cookies)?.[0] as string;
    expect((await get("/my/edit", { cookie: session })).status).toBe(200);
    // single use: the same code again goes to the normal login, never opens the page
    const again = await get(url("x".repeat(43), `${ISSUER}/my/edit`));
    expect(again.headers.get("location")).toBe("/login?return_to=%2Fmy%2Fedit");
    expect(again.headers.get("set-cookie")).toBeNull();
    // only the central member pages are allowed, nothing else on the central site or elsewhere
    const bad = await get(url(await codeOf(), `${ISSUER}/admin`));
    expect(bad.status).toBe(400);
    expect((await get(url(await codeOf(), "https://evil.example/my/edit"))).status).toBe(400);
  });
});

describe("CORS for App web versions", () => {
  it("allows registered web origins with bearer tokens only", async () => {
    const pre = await app.request("/v1/auth/nonce", { method: "OPTIONS", headers: { origin: "https://learn.hglobal1985.com", "access-control-request-method": "POST" } }, env);
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("https://learn.hglobal1985.com");
    expect(pre.headers.get("access-control-allow-credentials")).toBeNull();
    const ok = await post("/v1/auth/nonce", { app_id: "learn" }, { origin: "https://learn.hglobal1985.com" });
    expect(ok.headers.get("access-control-allow-origin")).toBe("https://learn.hglobal1985.com");
    const evil = await post("/v1/auth/nonce", { app_id: "learn" }, { origin: "https://evil.example" });
    expect(evil.headers.get("access-control-allow-origin")).toBeNull();
    const adminPath = await get("/v1/admin/apps", { origin: "https://learn.hglobal1985.com" });
    expect(adminPath.headers.get("access-control-allow-origin")).toBeNull();
  });
});
