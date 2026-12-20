// 管理員合併重複帳號（杜杜龍 2026-12-20，ADR 0068）：建議清單、比對、合併、事件通知、補抓端點。
import { describe, it, expect, beforeEach } from "vitest";
import { createApp } from "../src/app";
import { createTestD1, type TestD1 } from "./helpers/d1.mjs";
import { createSession, signInWithIdentity } from "../src/db/identity";
import { hashSecret, randomToken } from "../src/lib/crypto";
import { clearAppCache } from "../src/db/apps";
import { importSigningKey, signJwt } from "../src/lib/jwt";
import { SERVICE_SCOPE } from "../src/db/service";
import { bodyOf } from "../src/webhooks/events";
import { nameKey } from "../src/db/merge";
import type { Env } from "../src/env";

const ISSUER = "https://id.test.example";
const SCOPE = "openid profile.read amway.read amway.write";
const jwk = await (async () => {
  const { privateKey } = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return JSON.stringify({ ...(await crypto.subtle.exportKey("jwk", privateKey)), kid: "merge-test" });
})();
const key = await importSigningKey(jwk);

let db: TestD1;
let env: Env;
let app: ReturnType<typeof createApp>;
let now: Date;

beforeEach(() => {
  now = new Date("2026-12-20T03:00:00Z");
  db = createTestD1();
  env = { DB: db, ENVIRONMENT: "test", ISSUER, OIDC_SIGNING_JWK: jwk, GOOGLE_CLIENT_ID: "g", GOOGLE_CLIENT_SECRET: "x" };
  app = createApp({ now: () => now });
  clearAppCache();
});

async function person(provider: "google" | "line" | "apple", sub: string, name: string, o: { email?: string; legal?: string; roles?: string[] } = {}) {
  const { member } = await signInWithIdentity(db, { provider, sub, name, email: o.email, emailVerified: !!o.email }, "TW", now, "r");
  for (const r of o.roles ?? []) db.raw.prepare("INSERT INTO staff_roles (member_id, role, granted_at) VALUES (?, ?, 'x')").run(member.id, r);
  if (o.legal) setProfile(member.id, "legal_name", o.legal);
  db.raw.prepare("INSERT OR IGNORE INTO member_apps (member_id, app_id, first_seen_at, last_seen_at) VALUES (?, 'learn', 'x', 'x')").run(member.id);
  now = new Date(now.getTime() + 1000);
  return member.id;
}
const setProfile = (m: string, k: string, v: string) => db.raw.prepare("INSERT OR REPLACE INTO profile_field_values (member_id, field_key, value, updated_at) VALUES (?, ?, ?, 'x')").run(m, k, JSON.stringify(v));
const setAmway = (m: string, k: string, v: string) =>
  db.raw.prepare("INSERT OR REPLACE INTO amway_field_values (member_id, field_key, value, pending_value, status, value_approved, updated_at) VALUES (?, ?, ?, NULL, 'approved', 1, 'x')").run(m, k, JSON.stringify(v));
const profile = (m: string, k: string) => {
  const r = db.raw.prepare("SELECT value FROM profile_field_values WHERE member_id = ? AND field_key = ?").get(m, k) as { value: string } | undefined;
  return r ? JSON.parse(r.value) : null;
};
const amway = (m: string, k: string) => {
  const r = db.raw.prepare("SELECT value FROM amway_field_values WHERE member_id = ? AND field_key = ?").get(m, k) as { value: string } | undefined;
  return r ? JSON.parse(r.value) : null;
};
async function token(memberId: string): Promise<string> {
  const sid = crypto.randomUUID();
  const iat = Math.floor(now.getTime() / 1000);
  db.raw.prepare("INSERT INTO app_sessions (id, member_id, app_id, refresh_hash, scope, auth_time_epoch, last_used_epoch, expires_epoch, created_at) VALUES (?,?,'learn',?,?,?,?,?,'x')").run(sid, memberId, "h" + sid, SCOPE, iat, iat, iat + 86400);
  return signJwt({ iss: ISSUER, sub: memberId, aud: ISSUER, client_id: "learn", app_id: "learn", scope: SCOPE, sid, auth_time: iat, iat, exp: iat + 900, jti: sid }, key, "at+jwt");
}
const call = (t: string | null, method: string, path: string, body?: unknown) =>
  app.request(path, { method, headers: { ...(t ? { authorization: `Bearer ${t}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined }, env);
const code = async (r: Response) => ((await r.json()) as { error: { code: string } }).error.code;
type Field = { key: string; group: string; label: string; keep: string | null; drop: string | null; differs: boolean; takeable: boolean };

describe("權限", () => {
  it("只有超級管理員；沒登入 401、其他人 403 並留稽核", async () => {
    const sec = await person("google", "sec", "秘書", { roles: ["secretary"] });
    expect((await call(null, "GET", "/v1/members/merge-suggestions")).status).toBe(401);
    for (const [m, p, b] of [["GET", "/v1/members/merge-suggestions"], ["GET", `/v1/members/merge-preview?keep=${sec}&drop=${sec}`], ["POST", "/v1/members/merge", { keep: sec, drop: sec }]] as const) {
      expect((await call(await token(sec), m, p, b)).status).toBe(403);
    }
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'member.merge' AND result = 'denied'").get()?.n).toBe(3);
  });
});

describe("建議清單", () => {
  it("本名相同、暱稱相同、本名等於對方暱稱、信箱相同都會列出；夫妻不列；全半形與空白不影響", async () => {
    const sa = await token(await person("google", "sa", "杜杜龍", { roles: ["super_admin"] }));
    const a = await person("google", "a", "阿明", { legal: "王小明" });
    const b = await person("line", "b", "小明哥", { legal: "王 小明" }); // 多一個空白
    const c = await person("google", "c", "ＡＭＹ"); // 全形
    const d = await person("apple", "d", "amy");
    const e = await person("line", "e", "王小明"); // 暱稱＝a、b 的本名
    await person("google", "f", "沒有重複的人");
    const r = (await (await call(sa, "GET", "/v1/members/merge-suggestions?app_id=learn&include_members=1")).json()) as { suggestions: { a: { member_id: string; providers: string[] }; b: { member_id: string }; reasons: string[] }[]; members: { member_id: string }[] };
    const got = r.suggestions.map((s) => `${s.a.member_id}|${s.b.member_id}|${s.reasons.join(",")}`);
    expect(got).toContain(`${a}|${b}|same_legal_name`);
    expect(got).toContain(`${c}|${d}|same_display_name`);
    expect(got).toContain(`${a}|${e}|similar_name`);
    expect(r.suggestions.find((s) => s.a.member_id === a)?.a.providers).toEqual(["google"]);
    expect(r.members).toHaveLength(7);
    expect(nameKey(" Ａmy－Lin ")).toBe("amylin");
    // a、b 綁成夫妻之後不再建議
    db.raw.prepare("INSERT INTO spouse_bindings (id, initiator_id, partner_id, created_at, rank_mode) VALUES ('bd', ?, ?, 'x', 'shared')").run(a, b);
    const again = (await (await call(sa, "GET", "/v1/members/merge-suggestions")).json()) as { suggestions: { a: { member_id: string }; b: { member_id: string } }[]; members?: unknown };
    expect(again.suggestions.some((s) => s.a.member_id === a && s.b.member_id === b)).toBe(false);
    expect(again.members).toBeUndefined();
  });
});

describe("比對與合併", () => {
  async function pair() {
    const admin = await person("google", "sa", "杜杜龍", { roles: ["super_admin"] });
    const keep = await person("google", "k", "阿明", { email: "ming@example.com", legal: "王小明" });
    const drop = await person("line", "Udrop", "小明", { legal: "王曉明", roles: ["reviewer"] });
    setProfile(drop, "bio", "只有這邊有自我介紹");
    setProfile(keep, "job", "工程師");
    setProfile(drop, "job", "老師");
    setAmway(keep, "education_center", "高雄 195");
    setAmway(drop, "education_center", "台北 101");
    setAmway(drop, "rank", "12");
    return { sa: await token(admin), admin, keep, drop };
  }

  it("比對：列出兩邊的值，標出不一樣與可以選的欄位", async () => {
    const { sa, keep, drop } = await pair();
    const r = (await (await call(sa, "GET", `/v1/members/merge-preview?keep=${keep}&drop=${drop}`)).json()) as { keep: { member_id: string; legal_name: string; providers: string[] }; drop: { providers: string[] }; fields: Field[]; blockers: unknown[] };
    expect(r.keep).toMatchObject({ member_id: keep, legal_name: "王小明", providers: ["google"] });
    expect(r.drop.providers).toEqual(["line"]);
    const f = (k: string) => r.fields.find((x) => x.key === k);
    expect(f("display_name")).toEqual({ key: "display_name", group: "basic", label: "暱稱", keep: "阿明", drop: "小明", differs: true, takeable: true });
    expect(f("legal_name")).toMatchObject({ group: "profile", label: "本名", keep: "王小明", drop: "王曉明", takeable: true });
    expect(f("bio")).toMatchObject({ keep: null, differs: true, takeable: false }); // 只有一邊有：自動帶過來，不用選
    expect(f("education_center")).toMatchObject({ group: "amway", keep: "高雄 195", drop: "台北 101", takeable: true });
    expect(f("member_number")?.takeable).toBe(true);
    expect(r.blockers).toEqual([]);
    expect((await call(sa, "GET", `/v1/members/merge-preview?keep=${keep}&drop=${crypto.randomUUID()}`)).status).toBe(404);
  });

  it("合併：選的欄位用被併掉那邊的、沒選的留原本的、只有一邊有的自動帶過來；登入方式與職務搬過來；被併掉的那位不用重新登入", async () => {
    const { sa, admin, keep, drop } = await pair();
    db.raw.prepare("INSERT INTO app_webhooks (app_id, url, secret_version, enabled, created_at, updated_at) VALUES ('learn', 'https://learn.example.com/hook', 1, 1, 'x', 'x')").run();
    db.raw.prepare("INSERT INTO notifications (id, member_id, kind, payload, created_at) VALUES ('n1', ?, 'x', '{}', 'x')").run(drop);
    db.raw.prepare("INSERT INTO people (id, display_name, aliases, merged_into, created_at, updated_at) VALUES ('p1', '小明', '[]', ?, 'x', 'x')").run(drop);
    const dropToken = await token(drop);
    // 被併掉那位在 App 的登入（有真的 Refresh Token）與會員中心網站的登入
    const sid = "01930000-0000-7000-8000-000000000001";
    const secret = randomToken();
    const iat0 = Math.floor(now.getTime() / 1000);
    db.raw.prepare("INSERT INTO app_sessions (id, member_id, app_id, refresh_hash, scope, auth_time_epoch, last_used_epoch, expires_epoch, created_at) VALUES (?,?,'learn',?,?,?,?,?,'x')").run(sid, drop, await hashSecret(secret), SCOPE, iat0, iat0, iat0 + 86400);
    const site = (await createSession(db, drop, now)).token;
    const keepNumber = db.raw.prepare("SELECT number FROM member_numbers WHERE member_id = ? AND position = 0").get(keep)?.number;
    expect((await call(dropToken, "GET", "/v1/me/identities")).status).toBe(200);

    expect(await code(await call(sa, "POST", "/v1/members/merge", { keep, drop, take: { bio: "drop" } }))).toBe("invalid_field"); // 不用選的欄位
    expect(await code(await call(sa, "POST", "/v1/members/merge", { keep, drop: admin }))).toBe("self_drop");
    expect(await code(await call(sa, "POST", "/v1/members/merge", { keep, drop: keep }))).toBe("same_member");

    const r = await call(sa, "POST", "/v1/members/merge", { keep, drop, take: { legal_name: "drop", education_center: "drop" } });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ kept: keep, dropped: drop, taken: ["bio", "education_center", "legal_name", "rank"] });

    expect(profile(keep, "legal_name")).toBe("王曉明"); // 選了用被併掉的
    expect(profile(keep, "job")).toBe("工程師"); // 沒選：留原本的
    expect(profile(keep, "bio")).toBe("只有這邊有自我介紹"); // 自動帶過來
    expect(amway(keep, "education_center")).toBe("台北 101");
    expect(amway(keep, "rank")).toBe("12");
    expect(db.raw.prepare("SELECT display_name FROM members WHERE id = ?").get(keep)?.display_name).toBe("阿明");
    expect(db.raw.prepare("SELECT number FROM member_numbers WHERE member_id = ? AND position = 0").get(keep)?.number).toBe(keepNumber);
    // 登入方式、職務、通知、人名簿綁定都到保留的帳號
    expect((db.raw.prepare("SELECT provider FROM member_identities WHERE member_id = ? ORDER BY provider").all(keep) as { provider: string }[]).map((x) => x.provider)).toEqual(["google", "line"]);
    expect(db.raw.prepare("SELECT role FROM staff_roles WHERE member_id = ?").get(keep)?.role).toBe("reviewer");
    expect(db.raw.prepare("SELECT member_id FROM notifications WHERE id = 'n1'").get()?.member_id).toBe(keep);
    expect(db.raw.prepare("SELECT merged_into FROM people WHERE id = 'p1'").get()?.merged_into).toBe(keep);
    // 被併掉的帳號：關閉、沒有任何資料；用原本的 LINE 登入就是保留的那位
    expect(db.raw.prepare("SELECT status, google_sub, display_name FROM members WHERE id = ?").get(drop)).toEqual({ status: "deleted", google_sub: `merged:${drop}`, display_name: null });
    for (const t of ["profile_field_values", "amway_field_values", "member_numbers", "staff_roles", "member_identities", "member_apps", "app_sessions", "login_sessions"]) expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE member_id = ?`).get(drop)?.n).toBe(0);
    const back = await signInWithIdentity(db, { provider: "line", sub: "Udrop", emailVerified: false }, "TW", now, "r");
    expect(back).toMatchObject({ created: false, member: { id: keep } });
    // 登入永久維持：被併掉那位不用重新登入。舊的 Access Token 失效（401），用原本的 Refresh Token 換到的是保留帳號的 Token
    expect((await call(dropToken, "GET", "/v1/me/identities")).status).toBe(401);
    const refreshed = await call(null, "POST", "/v1/auth/refresh", { refresh_token: `${sid}.${secret}` });
    expect(refreshed.status).toBe(200);
    const fresh = (await refreshed.json()) as { access_token: string; member_id: string };
    expect(fresh.member_id).toBe(keep);
    expect((await call(fresh.access_token, "GET", "/v1/me/identities")).status).toBe(200);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM app_sessions WHERE revoked_epoch IS NOT NULL").get()?.n).toBe(0);
    // 會員中心網站的登入也還在，而且已經是保留的帳號
    const web = await app.request("/v1/me/identities", { headers: { cookie: `__Host-hgid_session=${site}` } }, env);
    expect(web.status).toBe(200);
    expect(((await web.json()) as { identities: { provider: string }[] }).identities.map((i) => i.provider)).toEqual(["google", "line"]);

    // 稽核與合併紀錄只記欄位代碼
    const audit = db.raw.prepare("SELECT actor_id, target_id, detail FROM audit_log WHERE action = 'member.merge' AND result = 'success'").get() as { actor_id: string; target_id: string; detail: string };
    expect(audit).toMatchObject({ actor_id: admin, target_id: keep });
    expect(audit.detail).not.toContain("王曉明");
    expect(JSON.parse((db.raw.prepare("SELECT takes FROM member_merges").get() as { takes: string }).takes)).toEqual({ bio: "drop", education_center: "drop", legal_name: "drop", rank: "drop" });
    // 通知 App：member.merged {kept, dropped}，另外一則資料有變
    const ev = db.raw.prepare("SELECT id, app_id, member_id, type, fields, detail, created_at FROM webhook_events ORDER BY type").all() as { id: string; type: string; created_at: string; app_id: string; member_id: string; fields: string | null; detail: string | null }[];
    expect(ev.map((e) => e.type)).toEqual(["member.merged", "member.profile_changed"]);
    expect(JSON.parse(bodyOf(ev[0] as (typeof ev)[number]))).toMatchObject({ type: "member.merged", member_id: keep, kept: keep, dropped: drop });
    // 再合併一次：已經不存在
    expect((await call(sa, "POST", "/v1/members/merge", { keep, drop })).status).toBe(404);
  });

  it("選用被併掉那邊的暱稱與會員編號", async () => {
    const { sa, keep, drop } = await pair();
    const dropNumber = db.raw.prepare("SELECT number FROM member_numbers WHERE member_id = ? AND position = 0").get(drop)?.number;
    expect((await call(sa, "POST", "/v1/members/merge", { keep, drop, take: { display_name: "drop", member_number: "drop" } })).status).toBe(200);
    expect(db.raw.prepare("SELECT display_name FROM members WHERE id = ?").get(keep)?.display_name).toBe("小明");
    expect(db.raw.prepare("SELECT number FROM member_numbers WHERE member_id = ? AND position = 0").get(keep)?.number).toBe(dropNumber);
  });

  it("等待審核中的申請：沒選的欄位作廢、通知收掉；選了的欄位連同申請一起搬過來", async () => {
    const { sa, keep, drop } = await pair();
    const ins = (id: string, m: string, k: string) => db.raw.prepare("INSERT INTO amway_review_requests (id, member_id, field_key, requested_value, status, created_at) VALUES (?, ?, ?, '\"x\"', 'pending', 'x')").run(id, m, k);
    ins("r-keep-center", keep, "education_center");
    ins("r-drop-center", drop, "education_center");
    db.raw.prepare("INSERT INTO notifications (id, member_id, kind, payload, created_at) VALUES ('nk', ?, 'staff.review.requested', '{\"request_id\":\"r-keep-center\"}', 'x')").run(keep);
    expect((await call(sa, "POST", "/v1/members/merge", { keep, drop, take: { education_center: "drop" } })).status).toBe(200);
    const st = (id: string) => db.raw.prepare("SELECT member_id, status FROM amway_review_requests WHERE id = ?").get(id);
    expect(st("r-keep-center")).toEqual({ member_id: keep, status: "superseded" });
    expect(st("r-drop-center")).toEqual({ member_id: keep, status: "pending" });
    expect(db.raw.prepare("SELECT read_at FROM notifications WHERE id = 'nk'").get()?.read_at).not.toBeNull();
  });

  it("被併掉的帳號有夫妻綁定：拒絕，請改成保留那個帳號", async () => {
    const { sa, keep, drop } = await pair();
    const spouse = await person("google", "sp", "另一半");
    db.raw.prepare("INSERT INTO spouse_bindings (id, initiator_id, partner_id, created_at, rank_mode) VALUES ('bd', ?, ?, 'x', 'shared')").run(drop, spouse);
    db.raw.prepare("INSERT INTO spouse_members (member_id, binding_id) VALUES (?, 'bd'), (?, 'bd')").run(drop, spouse);
    const pre = (await (await call(sa, "GET", `/v1/members/merge-preview?keep=${keep}&drop=${drop}`)).json()) as { blockers: { code: string; message: string }[] };
    expect(pre.blockers.map((b) => b.code)).toEqual(["drop_has_spouse"]);
    expect(await code(await call(sa, "POST", "/v1/members/merge", { keep, drop }))).toBe("drop_has_spouse");
    // 反過來（保留有綁定的）可以合併，夫妻關係留著；獎銜和配偶共用，不能選另一邊的
    const other = (await (await call(sa, "GET", `/v1/members/merge-preview?keep=${drop}&drop=${keep}`)).json()) as { fields: Field[]; blockers: unknown[] };
    expect(other.blockers).toEqual([]);
    expect((await call(sa, "POST", "/v1/members/merge", { keep: drop, drop: keep })).status).toBe(200);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM spouse_members WHERE member_id = ?").get(drop)?.n).toBe(1);
  });

  it("合併紀錄補抓端點：服務 Token，別款 App 的 Token 403", async () => {
    const { sa, keep, drop } = await pair();
    await call(sa, "POST", "/v1/members/merge", { keep, drop });
    const iat = Math.floor(now.getTime() / 1000);
    const svc = (appId: string) => signJwt({ iss: ISSUER, sub: `app:${appId}`, aud: ISSUER, app_id: appId, scope: SERVICE_SCOPE, iat, exp: iat + 900, jti: crypto.randomUUID() }, key, "svc+jwt");
    expect((await call(sa, "GET", "/v1/apps/learn/members/merged")).status).toBe(401); // 會員 Token 不行
    const r = (await (await call(await svc("learn"), "GET", "/v1/apps/learn/members/merged?since=0")).json()) as { merges: { kept: string; dropped: string; merged_at: string }[]; next_since: number };
    expect(r.merges).toEqual([{ kept: keep, dropped: drop, merged_at: expect.any(String) }]);
    expect(((await (await call(await svc("learn"), "GET", `/v1/apps/learn/members/merged?since=${r.next_since}`)).json()) as { merges: unknown[] }).merges).toEqual([]);
    expect((await call(await svc("learn"), "GET", "/v1/apps/check/members/merged")).status).toBe(403);
  });
});
