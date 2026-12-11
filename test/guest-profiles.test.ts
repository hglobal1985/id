// 非會員人物資料（ADR 0053）：/v1/apps/{app_id}/guest-profiles。
import { describe, it, expect, beforeEach } from "vitest";
import { createApp } from "../src/app";
import { createTestD1, type TestD1 } from "./helpers/d1.mjs";
import { upsertMemberByGoogle } from "../src/db/identity";
import { clearAppCache } from "../src/db/apps";
import { importSigningKey, signJwt } from "../src/lib/jwt";
import { SERVICE_SCOPE } from "../src/db/service";
import type { Env } from "../src/env";

const ISSUER = "https://id.test.example";
const SCOPE = "openid profile.read amway.read";
const jwk = await (async () => {
  const { privateKey } = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return JSON.stringify({ ...(await crypto.subtle.exportKey("jwk", privateKey)), kid: "guest-test" });
})();
const key = await importSigningKey(jwk);

let db: TestD1;
let env: Env;
let app: ReturnType<typeof createApp>;
const now = new Date();
const BASE = "/v1/apps/learn/guest-profiles";

async function person(sub: string, name: string, roles: string[] = []) {
  const { member } = await upsertMemberByGoogle(db, { sub, emailVerified: true, name, email: `${sub}@example.com` }, "TW", now, "r");
  for (const r of roles) db.raw.prepare("INSERT INTO staff_roles (member_id, role, granted_at) VALUES (?, ?, 'x')").run(member.id, r);
  return member.id;
}
async function appToken(memberId: string, appId = "learn"): Promise<string> {
  const sid = crypto.randomUUID();
  const iat = Math.floor(now.getTime() / 1000);
  db.raw.prepare("INSERT INTO app_sessions (id, member_id, app_id, refresh_hash, scope, auth_time_epoch, last_used_epoch, expires_epoch, created_at) VALUES (?,?,?,?,?,?,?,?,'x')").run(sid, memberId, appId, "h" + sid, SCOPE, iat, iat, iat + 86400);
  return signJwt({ iss: ISSUER, sub: memberId, aud: ISSUER, client_id: appId, app_id: appId, scope: SCOPE, sid, auth_time: iat, iat, exp: iat + 900, jti: sid }, key, "at+jwt");
}
async function serviceToken(appId = "learn"): Promise<string> {
  const iat = Math.floor(now.getTime() / 1000);
  return signJwt({ iss: ISSUER, sub: `app:${appId}`, aud: ISSUER, app_id: appId, scope: SERVICE_SCOPE, iat, exp: iat + 900, jti: crypto.randomUUID() }, key, "svc+jwt");
}
const call = (token: string | null, method: string, path: string, body?: unknown) =>
  app.request(path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined }, env);
const addTerm = (pool: string, term: string) => db.raw.prepare("INSERT OR IGNORE INTO vocab_terms (pool, norm, term, uses, hglobal, created_at, updated_at) VALUES (?, ?, ?, 0, 0, 'x', 'x')").run(pool, term.normalize("NFKC").toLowerCase(), term);
const audits = (action: string) => (db.raw.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = ?").get(action) as { n: number }).n;
type G = Record<string, unknown> & { guest_profile_id: string };

beforeEach(() => {
  db = createTestD1();
  env = { DB: db, ENVIRONMENT: "test", ISSUER, OIDC_SIGNING_JWK: jwk } as Env;
  app = createApp({ now: () => now });
  clearAppCache();
  addTerm("education_center", "新竹 122");
});

describe("non-member speaker profiles", () => {
  it("only a 超級管理員 signed in to this App writes; the service token reads", async () => {
    const sa = await person("sa", "超管", ["super_admin"]);
    const rv = await person("rv", "審核員", ["reviewer"]);
    const t = await appToken(sa);
    const body = { display_name: " 王大明 ", legal_name: "王大明", job_title: ["講師"], rank: "Diamond", education_system: "寰宇", education_center: "新竹 122", upline_platinum: "李白金", upline_diamond: "同上", after_meeting_group: "不固定", join_date: "2015", non_amway: false };
    const r = await call(t, "POST", BASE, body);
    expect(r.status).toBe(201);
    const g = (await r.json()) as G;
    expect(g).toMatchObject({ display_name: "王大明", rank: "Diamond", join_date: "2015", job_title: ["講師"], non_amway: false, merged_into: null });
    expect(audits("guest_profile.create")).toBe(1);

    // others are refused: another member, the same 超管 signed in to another App, no token, the service token writing
    expect((await call(await appToken(rv), "POST", BASE, { display_name: "甲" })).status).toBe(403);
    expect([401, 403]).toContain((await call(await appToken(sa, "homework"), "POST", BASE, { display_name: "甲" })).status);
    expect((await call(null, "GET", BASE)).status).toBe(401);
    const svc = await serviceToken();
    expect((await call(svc, "POST", BASE, { display_name: "甲" })).status).toBe(401);
    expect((await call(svc, "DELETE", `${BASE}/${g.guest_profile_id}`)).status).toBe(401);
    expect([401, 403]).toContain((await call(await serviceToken("homework"), "GET", BASE)).status);

    // reads with the service token: one, list, lookup (with the rank badge, the same shape as members/lookup)
    expect(((await (await call(svc, "GET", `${BASE}/${g.guest_profile_id}`)).json()) as G).display_name).toBe("王大明");
    expect(((await (await call(svc, "GET", `${BASE}?q=大明`)).json()) as { guest_profiles: G[] }).guest_profiles).toHaveLength(1);
    const lk = (await (await call(svc, "POST", `${BASE}/lookup`, { display_names: ["王大明", "沒有這人"], ids: ["nope"] })).json()) as { guest_profiles: G[]; not_found: unknown };
    expect(lk.guest_profiles[0]).toMatchObject({ guest_profile_id: g.guest_profile_id, rank_label: expect.any(String), merged_into: null });
    expect(lk.guest_profiles[0]).toHaveProperty("rank_badge");
    expect(lk.not_found).toEqual({ ids: ["nope"], display_names: ["沒有這人"] });
  });

  it("checks the fields like a member's data; names are unique ignoring spaces and full/half width", async () => {
    const t = await appToken(await person("sa", "超管", ["super_admin"]));
    const bad = async (b: unknown, field: string) => {
      const r = await call(t, "POST", BASE, b);
      expect(r.status).toBe(422);
      expect(((await r.json()) as { error: { details: { field_key: string } } }).error.details.field_key).toBe(field);
    };
    await bad({ legal_name: "沒名字" }, "display_name");
    await bad({ display_name: "甲", rank: "不是獎銜" }, "rank");
    await bad({ display_name: "甲", education_center: "不存在" }, "education_center");
    await bad({ display_name: "甲", join_date: "3000" }, "join_date");
    await bad({ display_name: "甲", join_date: "2015-02-30" }, "join_date");
    expect((await call(t, "POST", BASE, { display_name: "ＡＢＣ", education_center: "無", join_date: "2015-03-04" })).status).toBe(201);
    const dup = await call(t, "POST", BASE, { display_name: " abc " });
    expect(dup.status).toBe(409);
    expect(((await dup.json()) as { error: { code: string } }).error.code).toBe("duplicate_name");
  });

  it("PUT changes only the sent fields; DELETE removes the row; the list pages with a cursor", async () => {
    const t = await appToken(await person("sa", "超管", ["super_admin"]));
    const a = (await (await call(t, "POST", BASE, { display_name: "甲", legal_name: "甲本名", rank: "Diamond" })).json()) as G;
    await call(t, "POST", BASE, { display_name: "乙" });
    await call(t, "POST", BASE, { display_name: "丙" });
    const p = (await (await call(t, "PUT", `${BASE}/${a.guest_profile_id}`, { rank: null, upline_platinum: "某白金" })).json()) as G;
    expect(p).toMatchObject({ display_name: "甲", legal_name: "甲本名", rank: null, upline_platinum: "某白金" });
    expect((await call(t, "PUT", `${BASE}/${a.guest_profile_id}`, { display_name: "乙" })).status).toBe(409);
    const p1 = (await (await call(t, "GET", `${BASE}?limit=2`)).json()) as { guest_profiles: G[]; next_cursor: string | null };
    expect(p1.guest_profiles).toHaveLength(2);
    const p2 = (await (await call(t, "GET", `${BASE}?limit=2&cursor=${encodeURIComponent(p1.next_cursor!)}`)).json()) as { guest_profiles: G[]; next_cursor: string | null };
    expect(p2.guest_profiles).toHaveLength(1);
    expect(p2.next_cursor).toBeNull();
    expect((await call(t, "DELETE", `${BASE}/${a.guest_profile_id}`)).status).toBe(200);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM guest_profiles WHERE id = ?").get(a.guest_profile_id)).toEqual({ n: 0 });
    expect((await call(t, "GET", `${BASE}/${a.guest_profile_id}`)).status).toBe(404);
    expect(audits("guest_profile.update") + audits("guest_profile.delete")).toBe(2);
  });

  it("merge copies the chosen fields to the member in one go and leaves only the name and merged_into", async () => {
    const sa = await person("sa", "超管", ["super_admin"]);
    const m = await person("m", "會員");
    const t = await appToken(sa);
    const g = (await (await call(t, "POST", BASE, { display_name: "老王", legal_name: "王老五", job_title: ["講師"], rank: "Diamond", upline_platinum: "某白金", join_date: "2015" })).json()) as G;
    // a year-only join date cannot go to a member
    const y = await call(t, "POST", `${BASE}/${g.guest_profile_id}/merge`, { member_id: m, take_from_guest: ["join_date"] });
    expect(y.status).toBe(422);
    expect(((await y.json()) as { error: { details: { reason: string } } }).error.details.reason).toBe("year_only");
    expect((await call(t, "POST", `${BASE}/${g.guest_profile_id}/merge`, { member_id: "nobody", take_from_guest: [] })).status).toBe(404);
    const r = await call(t, "POST", `${BASE}/${g.guest_profile_id}/merge`, { member_id: m, take_from_guest: ["legal_name", "job_title", "rank"] });
    expect(r.status).toBe(200);
    const out = (await r.json()) as { member_id: string; taken: string[]; member: Record<string, unknown> | null };
    expect(out).toMatchObject({ member_id: m, taken: ["legal_name", "job_title", "rank"] });
    expect(out.member).not.toBeNull();
    const rank = db.raw.prepare("SELECT value FROM amway_field_values WHERE member_id = ? AND field_key = 'rank'").get(m) as { value: string };
    expect(JSON.parse(rank.value)).toBe("Diamond");
    const legal = db.raw.prepare("SELECT value FROM profile_field_values WHERE member_id = ? AND field_key = 'legal_name'").get(m) as { value: string };
    expect(JSON.parse(legal.value)).toBe("王老五");
    const after = (await (await call(t, "GET", `${BASE}/${g.guest_profile_id}`)).json()) as G;
    expect(after).toMatchObject({ display_name: "老王", legal_name: null, rank: null, upline_platinum: null, job_title: null, join_date: null, merged_into: m });
    expect((await call(t, "POST", `${BASE}/${g.guest_profile_id}/merge`, { member_id: m, take_from_guest: [] })).status).toBe(409);
    expect((await call(t, "PUT", `${BASE}/${g.guest_profile_id}`, { rank: "Diamond" })).status).toBe(409);
    expect((await call(t, "PUT", `${BASE}/${g.guest_profile_id}`, { display_name: "王老五老師" })).status).toBe(200);
    expect(audits("guest_profile.merge")).toBe(1);
  });

  it("import adds new names, updates existing ones and lists the bad items", async () => {
    const t = await appToken(await person("sa", "超管", ["super_admin"]));
    const a = (await (await call(t, "POST", BASE, { display_name: "甲" })).json()) as G;
    const r = await call(t, "POST", `${BASE}/import`, { items: [{ display_name: "甲", rank: "Diamond" }, { display_name: "乙" }, { display_name: "丙", rank: "亂寫" }, { display_name: "乙", legal_name: "乙本名" }, { display_name: "丁", color: "紅" }] });
    expect(r.status).toBe(200);
    const out = (await r.json()) as { results: { index: number; guest_profile_id: string; created: boolean }[]; failed: { index: number; field_key: string }[]; created: number; updated: number };
    expect(out.created).toBe(1);
    expect(out.updated).toBe(2);
    expect(out.results[0]).toEqual({ index: 0, guest_profile_id: a.guest_profile_id, created: false });
    expect(out.results[2]!.guest_profile_id).toBe(out.results[1]!.guest_profile_id);
    expect(out.failed.map((f) => [f.index, f.field_key])).toEqual([[2, "rank"], [4, "color"]]);
    const b = (await (await call(t, "GET", `${BASE}/${out.results[1]!.guest_profile_id}`)).json()) as G;
    expect(b.legal_name).toBe("乙本名");
    expect(((await (await call(t, "GET", `${BASE}/${a.guest_profile_id}`)).json()) as G).rank).toBe("Diamond");
  });
});
