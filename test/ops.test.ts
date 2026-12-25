import { describe, it, expect, beforeEach } from "vitest";
import { createApp } from "../src/app";
import { createTestD1, type TestD1 } from "./helpers/d1.mjs";
import { createSession } from "../src/db/identity";
import { upsertMemberByGoogle } from "./helpers/legacy-member";
import type { Env } from "../src/env";
import { runCleanup } from "../src/jobs/cleanup";
import { isWrite } from "../src/lib/ratelimit";
import worker from "../src/index";
import { createAppSession } from "../src/db/apps";
import { readFileSync } from "node:fs";

const ISSUER = "https://id.test.example";
let db: TestD1;
let now = new Date("2026-11-10T00:00:00Z");

beforeEach(() => {
  db = createTestD1();
  now = new Date("2026-11-10T00:00:00Z");
});

async function signedIn(_env: Env) {
  const { member } = await upsertMemberByGoogle(db, { sub: "a", emailVerified: true, name: "甲" }, "TW", now, "req");
  const { token } = await createSession(db, member.id, now);
  return { id: member.id, cookie: `__Host-hgid_session=${token}` };
}

describe("rate limits", () => {
  it("uses the write limiter for changes and the read limiter for queries, keyed by member", async () => {
    const keys: string[] = [];
    let allow = true;
    const limiter = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: allow }) };
    const env: Env = { DB: db, ENVIRONMENT: "test", ISSUER, RL_READ: limiter, RL_WRITE: limiter };
    const app = createApp({ now: () => now });
    const m = await signedIn(env);
    const h = { cookie: m.cookie, origin: ISSUER, "content-type": "application/json" };
    expect((await app.request("/v1/me/profile", { headers: h }, env)).status).toBe(200);
    expect((await app.request("/v1/me/profile/fields/motto", { method: "PUT", headers: h, body: JSON.stringify({ value: "x" }) }, env)).status).toBe(200);
    expect(keys).toEqual([`r:${m.id}`, `w:${m.id}`]);
    allow = false;
    const res = await app.request("/v1/me/profile", { headers: h }, env);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("rate_limited");
  });

  it("eligibility checks count as queries", () => {
    expect(isWrite("POST", "/v1/eligibility/check")).toBe(false);
    expect(isWrite("PUT", "/v1/me/amway/fields/rank")).toBe(true);
    expect(isWrite("GET", "/v1/me/amway")).toBe(false);
  });

  it("a broken limiter does not take the service down", async () => {
    const broken = { limit: async () => Promise.reject(new Error("down")) };
    const env: Env = { DB: db, ENVIRONMENT: "test", ISSUER, RL_READ: broken, RL_WRITE: broken };
    const m = await signedIn(env);
    expect((await createApp({ now: () => now }).request("/v1/me/profile", { headers: { cookie: m.cookie } }, env)).status).toBe(200);
  });
});

// 會場裡大家用同一個 Wi-Fi（對外是同一個位址）：以前三款 App 共用「每分鐘 30 次」，第 8 位新會員就登入不了（ADR 0071）。
describe("登入類端點的次數上限：照人算，不是照 Wi-Fi 算", () => {
  /** 和 Cloudflare 的限流元件一樣：每一個 key 各自數到上限（測試裡時間不會過）。 */
  const counter = (limit: number) => {
    const used = new Map<string, number>();
    return { used, limit: async ({ key }: { key: string }) => { const n = (used.get(key) ?? 0) + 1; used.set(key, n); return { success: n <= limit }; } };
  };
  async function venue(wide = 1200) {
    const jwk = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
    const RL_AUTH = counter(wide), RL_WRITE = counter(30);
    const env = { DB: db, ENVIRONMENT: "test", ISSUER, GOOGLE_CLIENT_ID: "g", OIDC_SIGNING_JWK: JSON.stringify({ ...(await crypto.subtle.exportKey("jwk", jwk.privateKey)), kid: "ops" }), RL_READ: counter(120), RL_WRITE, RL_AUTH } as Env;
    const app = createApp({ now: () => now });
    const post = (path: string, body: unknown, ip = "203.0.113.7") => app.request(path, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip }, body: JSON.stringify(body) }, env);
    const phone = async (i: number) => {
      const { member } = await upsertMemberByGoogle(db, { sub: `v${i}`, emailVerified: true }, "TW", now, "req");
      return (await createAppSession(db, { memberId: member.id, appId: "learn", scope: "openid", deviceLabel: null, requestId: "r", method: "google" }, now)).refreshToken;
    };
    return { post, phone, RL_AUTH, RL_WRITE };
  }

  it("同一個 Wi-Fi 的 100 支手機同時打開 App，全部都成功", async () => {
    const { post, phone } = await venue();
    for (let i = 0; i < 100; i++) expect((await post("/v1/auth/refresh", { refresh_token: await phone(i) })).status, `第 ${i + 1} 支`).toBe(200);
  });

  it("同一個 Wi-Fi 一分鐘 60 位新會員登入（每位要先拿一次性代碼），不會被擋", async () => {
    const { post } = await venue();
    for (let i = 0; i < 60; i++) expect((await post("/v1/auth/nonce", { app_id: "learn" })).status).toBe(200);
  });

  it("一支壞掉一直重試的手機只擋到自己，同一個 Wi-Fi 的其他人照常", async () => {
    const { post, phone } = await venue();
    const broken = await phone(1), fine = await phone(2);
    for (let i = 0; i < 30; i++) expect((await post("/v1/auth/refresh", { refresh_token: broken })).status).toBe(200);
    const r = await post("/v1/auth/refresh", { refresh_token: broken });
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toBe("60");
    expect((await post("/v1/auth/refresh", { refresh_token: fine })).status).toBe(200);
  });

  it("壞掉的手機重試得再兇，也不會用掉大家共用的額度", async () => {
    const { post, phone, RL_AUTH } = await venue(50);
    const broken = await phone(1), fine = await phone(2);
    for (let i = 0; i < 200; i++) await post("/v1/auth/refresh", { refresh_token: broken });
    expect(RL_AUTH.used.get("auth:203.0.113.7")).toBe(30);
    expect((await post("/v1/auth/refresh", { refresh_token: fine })).status).toBe(200);
    expect((await post("/v1/auth/nonce", { app_id: "learn" })).status).toBe(200);
  });

  it("計數用的鑰匙不含登入憑證的密碼", async () => {
    const { post, phone, RL_WRITE, RL_AUTH } = await venue();
    const token = await phone(1);
    await post("/v1/auth/refresh", { refresh_token: token });
    const secret = token.split(".")[1] as string;
    const keys = [...RL_WRITE.used.keys(), ...RL_AUTH.used.keys()];
    expect(keys).toEqual([`auth-own:${token.split(".")[0]}`, "auth:203.0.113.7"]);
    expect(keys.join()).not.toContain(secret);
  });

  it("有人整批亂打：同一個位址超過寬上限就擋；別的位址不受影響", async () => {
    const { post } = await venue(50);
    for (let i = 0; i < 50; i++) expect((await post("/v1/auth/nonce", { app_id: "learn" })).status).toBe(200);
    expect((await post("/v1/auth/nonce", { app_id: "learn" })).status).toBe(429);
    expect((await post("/v1/auth/nonce", { app_id: "learn" }, "198.51.100.9")).status).toBe(200);
  });

  it("驗證沒過的登入一分鐘最多記 30 筆稽核，之後直接擋", async () => {
    const { post } = await venue();
    const bad = () => post("/v1/auth/google", { app_id: "learn", id_token: "a.b.c", nonce: "x".repeat(20) });
    const got = [];
    for (let i = 0; i < 40; i++) got.push((await bad()).status);
    expect(got.filter((x) => x === 401)).toHaveLength(30);
    expect(got.filter((x) => x === 429)).toHaveLength(10);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'app.login' AND result = 'denied'").get()).toEqual({ n: 30 });
  });

  it("測試站與正式站的設定檔都真的有接上寬上限", () => {
    expect(readFileSync("wrangler.jsonc", "utf8").match(/"name": "RL_AUTH", "type": "ratelimit", "namespace_id": "\d+", "simple": \{ "limit": 1200, "period": 60 \}/g)).toHaveLength(2);
  });
});

describe("daily cleanup", () => {
  const audit = (id: string, action: string, at: string) =>
    db.raw.prepare("INSERT INTO audit_log (id, occurred_at, actor_type, actor_id, action, target_type, target_id, result) VALUES (?, ?, 'member', ?, ?, 'member', ?, 'success')").run(`${action}-${at}`, at, id, action, id);
  const taipeiIsoDaysAgo = (d: number) => new Date(now.getTime() - d * 86400_000 + 8 * 3600_000).toISOString().replace("Z", "+08:00");
  const amwayRow = (id: string) =>
    db.raw.prepare("INSERT INTO amway_field_values (member_id, field_key, value, status, updated_at) VALUES (?, 'referrer', '\"王\"', 'not_required', 'x')").run(id);

  it("removes Amway data one year after the area was turned off, not before, and not if turned back on", async () => {
    const make = async (sub: string) => (await upsertMemberByGoogle(db, { sub, emailVerified: true }, "TW", now, "req")).member.id;
    const old = await make("old");
    const recent = await make("recent");
    const back = await make("back");
    for (const id of [old, recent, back]) amwayRow(id);
    audit(old, "amway.disable", "2025-11-01T00:00:00.000+08:00");
    audit(recent, "amway.disable", "2026-06-01T00:00:00.000+08:00");
    audit(back, "amway.disable", "2025-01-01T00:00:00.000+08:00");
    audit(back, "amway.enable", "2025-02-01T00:00:00.000+08:00");
    db.raw.prepare("UPDATE members SET amway_enabled = 1 WHERE id = ?").run(back);

    const r = await runCleanup(db, now);
    expect(r.purgedMembers).toBe(1);
    const left = db.raw.prepare("SELECT member_id FROM amway_field_values ORDER BY member_id").all().map((x) => x.member_id);
    expect(left.sort()).toEqual([recent, back].sort());
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'amway.retention.purge'").get()?.n).toBe(1);
  });

  it("keeps audit entries 3 months, but keeps the Amway on/off entries the privacy rule needs (杜杜龍 2026-11-27)", async () => {
    const id = (await upsertMemberByGoogle(db, { sub: "aud", emailVerified: true }, "TW", now, "req")).member.id;
    const old = taipeiIsoDaysAgo(100);
    const recent = taipeiIsoDaysAgo(10);
    audit(id, "app_reviews.list", old);
    audit(id, "profile.field.update", recent);
    audit(id, "amway.disable", old);
    await runCleanup(db, now);
    const left = db.raw.prepare("SELECT action FROM audit_log WHERE target_id = ? ORDER BY action").all(id).map((x) => x.action);
    expect(left).toContain("amway.disable");
    expect(left).toContain("profile.field.update");
    expect(left).not.toContain("app_reviews.list");
  });

  it("removes expired sign-in flows and codes", async () => {
    db.raw.prepare("INSERT INTO login_flows (id, browser_hash, return_to, expires_epoch, created_at) VALUES ('f1', 'h', '/', 1, 'x')").run();
    db.raw.prepare("INSERT INTO login_flows (id, browser_hash, return_to, expires_epoch, created_at) VALUES ('f2', 'h', '/', 9999999999, 'x')").run();
    await runCleanup(db, now);
    expect(db.raw.prepare("SELECT id FROM login_flows").all().map((x) => x.id)).toEqual(["f2"]);
  });

  it("the Worker exports fetch and a scheduled handler", () => {
    expect(typeof worker.fetch).toBe("function");
    expect(typeof worker.scheduled).toBe("function");
  });
});
