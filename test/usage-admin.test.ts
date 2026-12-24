// 後台「用量」頁的接口與「保全停擺」通知（ADR 0070）。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { createTestD1, type TestD1 } from "./helpers/d1.mjs";
import { SESSION_COOKIE } from "../src/auth/cookies";
import { createSession } from "../src/db/identity";
import { upsertMemberByGoogle } from "./helpers/legacy-member";
import { GUARD_STATE_KEY, watchGuard } from "../src/jobs/guard-watch";
import { check, overview, paused, resume, saveKey, setCycleDay, type GuardEnv } from "../guard/src/guard";
import type { Env, GuardService } from "../src/env";
import type { Mailer } from "../src/jobs/mail";
import { taipeiIso } from "../src/lib/time";
import { SAMPLE_NOW, sample } from "./helpers/guard-sample";

const ISSUER = "https://id.test.example";
const KEY = `cfat_${"z".repeat(48)}`;
const NOW = new Date(SAMPLE_NOW);
let db: TestD1;
let env: Env;
let admin: { id: string; cookie: string };
const guard = () => ({
  overview: vi.fn(async () => ({ ready: true, extra_usd: 8.42 })),
  health: vi.fn(async () => ({ ready: true, checked_at: SAMPLE_NOW })),
  saveKey: vi.fn(async (_: { key: string; email: string }) => ""),
  resume: vi.fn(async (app: string) => app === "learn"),
  setCycleDay: vi.fn(async (_: number) => undefined),
});
let g: ReturnType<typeof guard>;

async function member(sub: string, name: string, roles: string[] = []) {
  const { member: m } = await upsertMemberByGoogle(db, { sub, emailVerified: true, name }, "TW", NOW, "req");
  for (const r of roles) db.raw.prepare("INSERT INTO staff_roles (member_id, role, granted_at, granted_by) VALUES (?, ?, 't', 'boot')").run(m.id, r);
  const { token } = await createSession(db, m.id, NOW);
  return { id: m.id, cookie: `__Host-${SESSION_COOKIE}=${token}` };
}
const req = (who: { cookie: string }, method: string, path = "", body?: unknown) =>
  createApp({ now: () => NOW }).request(`/v1/admin/usage${path}`, { method, headers: { cookie: who.cookie, origin: ISSUER, "content-type": "application/json" }, ...(body !== undefined && { body: JSON.stringify(body) }) }, env);

beforeEach(async () => {
  db = createTestD1();
  g = guard();
  env = { DB: db, ENVIRONMENT: "test", ISSUER, GUARD: g } as Env;
  admin = await member("s", "杜杜龍", ["super_admin"]);
  db.raw.prepare("INSERT INTO profile_field_values (member_id, field_key, value, updated_at) VALUES (?, 'contact_email', ?, 'x')").run(admin.id, JSON.stringify("boss@example.com"));
});

describe("用量頁", () => {
  it("只有超級管理員看得到、改得了；其他管理員與會員一律 403，保全完全不會被呼叫", async () => {
    const others = [await member("a", "甲"), await member("b", "乙", ["secretary"])];
    for (const who of others) {
      for (const [m, p, b] of [["GET", ""], ["PUT", "/key", { key: KEY }], ["PUT", "/cycle-day", { day: 1 }], ["POST", "/resume", { app: "learn" }]] as const) expect((await req(who, m, p, b)).status).toBe(403);
    }
    expect((await createApp({ now: () => NOW }).request("/v1/admin/usage", {}, env)).status).toBe(401);
    expect([g.overview, g.saveKey, g.resume, g.setCycleDay].map((f) => f.mock.calls.length)).toEqual([0, 0, 0, 0]);
    const res = await req(admin, "GET");
    expect([res.status, await res.json()]).toEqual([200, { ready: true, extra_usd: 8.42 }]);
  });

  it("沒有保全的環境（測試站）回 503，不會壞掉", async () => {
    delete env.GUARD;
    expect((await req(admin, "GET")).status).toBe(503);
  });

  it("貼金鑰：通知寄給按下儲存的超級管理員；回應、稽核、日誌都沒有金鑰", async () => {
    const logs: string[] = [];
    for (const k of ["log", "error", "warn"] as const) vi.spyOn(console, k).mockImplementation((...a) => { logs.push(a.join(" ")); });
    const res = await req(admin, "PUT", "/key", { key: KEY });
    expect(res.status).toBe(200);
    expect(g.saveKey).toHaveBeenCalledWith({ key: KEY, email: "boss@example.com" });
    const audit = db.raw.prepare("SELECT action, detail FROM audit_log WHERE action LIKE 'usage.%'").all();
    expect(audit).toHaveLength(1);
    expect(JSON.stringify([audit, await res.json(), logs])).not.toContain(KEY);
    vi.restoreAllMocks();
    g.saveKey.mockResolvedValueOnce("Cloudflare 不接受這把金鑰");
    const bad = await req(admin, "PUT", "/key", { key: KEY });
    expect(bad.status).toBe(422);
    expect(JSON.stringify(await bad.json())).toContain("不接受這把金鑰");
  });

  it("登入超過 10 分鐘要先用指紋或臉部確認才能換金鑰；沒填聯絡信箱會說清楚", async () => {
    const later = createApp({ now: () => new Date(SAMPLE_NOW + 11 * 60_000) });
    const res = await later.request("/v1/admin/usage/key", { method: "PUT", headers: { cookie: admin.cookie, origin: ISSUER, "content-type": "application/json" }, body: JSON.stringify({ key: KEY }) }, env);
    expect([res.status, ((await res.json()) as { error: { code: string } }).error.code]).toEqual([401, "passkey_setup_required"]);
    db.raw.prepare("DELETE FROM profile_field_values").run();
    const none = await req(admin, "PUT", "/key", { key: KEY });
    expect([none.status, JSON.stringify(await none.json())]).toEqual([422, expect.stringContaining("聯絡信箱")]);
    expect(g.saveKey).not.toHaveBeenCalled();
  });

  it("恢復與帳單日；沒有登記的 App 不能恢復", async () => {
    expect((await req(admin, "POST", "/resume", { app: "learn" })).status).toBe(200);
    expect((await req(admin, "POST", "/resume", { app: "id" })).status).toBe(404);
    expect((await req(admin, "PUT", "/cycle-day", { day: 5 })).status).toBe(200);
    expect((await req(admin, "PUT", "/cycle-day", { day: 32 })).status).toBe(422);
    expect(g.setCycleDay.mock.calls).toEqual([[5]]);
  });

  it("行動大學被暫停時，會員照常登入、讀自己的資料；會員中心完全沒有去問保全", async () => {
    const gdb = createTestD1();
    const heavy = sample();
    heavy.d1Hour!.push({ dimensions: { databaseId: "f1283fdd-94f1-4a43-97b4-3072d1876ced", datetimeFiveMinutes: "2026-12-24T08:10:00Z" }, sum: { rowsRead: 3.5e8, rowsWritten: 0 } });
    const fetcher = (async () => Response.json({ data: { viewer: { accounts: [heavy] } } })) as unknown as typeof fetch;
    const genv: GuardEnv = { DB: gdb, CF_ACCOUNT_ID: "acct", GUARD_KEY: "k".repeat(43), EMAIL: { send: async () => undefined } };
    const o = { now: SAMPLE_NOW, fetcher };
    const real: GuardService = { overview: () => overview(genv, SAMPLE_NOW), health: async () => ({ ready: true, checked_at: SAMPLE_NOW }), saveKey: (i) => saveKey(genv, i, o), resume: (a) => resume(genv, a, SAMPLE_NOW), setCycleDay: (d) => setCycleDay(genv, d, o) };
    env.GUARD = real;
    expect((await req(admin, "PUT", "/key", { key: KEY })).status).toBe(200);
    await check(genv, o);
    expect(await paused(genv, "learn", SAMPLE_NOW)).not.toBeNull();
    const calls = Object.keys(real).map((k) => vi.spyOn(real, k as keyof GuardService));
    const m = await member("m", "會員");
    const h = { headers: { cookie: m.cookie } };
    const app = createApp({ now: () => NOW });
    for (const path of ["/v1/me/profile", "/v1/auth/providers", "/v1/health"]) expect([path, (await app.request(path, h, env)).status]).toEqual([path, 200]);
    expect((await app.request("/login", {}, env)).status).toBeLessThan(400);
    expect((await app.request("/my", h, env)).headers.get("location") ?? "").not.toContain("/login"); // 新會員會先去填資料，不是被要求重新登入
    expect(calls.map((c) => c.mock.calls.length)).toEqual([0, 0, 0, 0, 0]);
    // 恢復後，畫面馬上看得到。
    vi.restoreAllMocks();
    const done = (await (await req(admin, "POST", "/resume", { app: "learn" })).json()) as { apps: { paused: unknown }[] };
    expect(done.apps[0]!.paused).toBeNull();
  });
});

describe("保全停擺", () => {
  let mails: string[];
  const mailer = () => ({ from: "a@b.c", name: "x", binding: { send: async (m: { subject: string }) => { mails.push(m.subject); } } }) as unknown as Mailer;
  const at = (min: number) => new Date(Date.UTC(2026, 11, 24, 8, min));
  const notices = () => (db.raw.prepare("SELECT payload FROM notifications WHERE kind = 'eco.uptime'").all() as { payload: string }[]).map((n) => (JSON.parse(n.payload) as { alert: string }).alert);
  beforeEach(() => { mails = []; });

  it("超過一小時沒檢查：通知一次；恢復再說一次；平常與還沒啟用都不吵", async () => {
    const see = (min: number) => g.health.mockResolvedValue({ ready: true, checked_at: at(min).getTime() });
    g.health.mockResolvedValue({ ready: false, checked_at: 0 });
    expect(await watchGuard(db, mailer(), g, at(0))).toBe("off");
    see(0);
    expect(await watchGuard(db, mailer(), g, at(0))).toBe("up");
    expect(await watchGuard(db, mailer(), g, at(60))).toBe("up");
    expect(notices()).toEqual([]);
    for (const m of [75, 90, 105]) expect(await watchGuard(db, mailer(), g, at(m))).toBe("down");
    expect(notices()).toEqual(["down"]);
    see(120);
    expect(await watchGuard(db, mailer(), g, at(120))).toBe("up");
    expect(notices()).toEqual(["down", "recovered"]);
    expect(await watchGuard(db, mailer(), undefined, at(120))).toBe("off");
  });

  it("連保全都問不到時，用上次看到它檢查的時間判斷，一樣會通知", async () => {
    g.health.mockResolvedValue({ ready: true, checked_at: at(0).getTime() });
    await watchGuard(db, mailer(), g, at(0));
    g.health.mockRejectedValue(new Error("gone"));
    expect(await watchGuard(db, mailer(), g, at(45))).toBe("up");
    expect(await watchGuard(db, mailer(), g, at(75))).toBe("down");
    expect(notices()).toEqual(["down"]);
    expect(db.raw.prepare("SELECT status, last_checked_at FROM eco_uptime_state WHERE url = ?").get(GUARD_STATE_KEY)).toEqual({ status: "down", last_checked_at: taipeiIso(at(0)) });
  });
});
