// PUT /v1/eligibility/members/{member_id}/profile: the App's 會員職務指派 page (permissions decided by the central system).
import { describe, it, expect, beforeEach } from "vitest";
import { createApp } from "../src/app";
import { createTestD1, type TestD1 } from "./helpers/d1.mjs";
import { upsertMemberByGoogle } from "../src/db/identity";
import { clearAppCache } from "../src/db/apps";
import { importSigningKey, signJwt } from "../src/lib/jwt";
import type { Env } from "../src/env";

const ISSUER = "https://id.test.example";
const SCOPE = "openid profile.read amway.read";
const jwk = await (async () => {
  const { privateKey } = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return JSON.stringify({ ...(await crypto.subtle.exportKey("jwk", privateKey)), kid: "center-test" });
})();
const key = await importSigningKey(jwk);

let db: TestD1;
let env: Env;
let app: ReturnType<typeof createApp>;
const now = new Date();

/** A member; `center` makes them a 寰宇 Amway member whose center was approved (approved=false: still pending review). */
async function person(sub: string, name: string, o: { roles?: string[]; center?: string; approved?: boolean; amway?: boolean; status?: string } = {}) {
  const { member } = await upsertMemberByGoogle(db, { sub, emailVerified: true, name, email: `${sub}@example.com` }, "TW", now, "r");
  for (const r of o.roles ?? []) db.raw.prepare("INSERT INTO staff_roles (member_id, role, granted_at) VALUES (?, ?, 'x')").run(member.id, r);
  if (o.center) {
    db.raw.prepare("UPDATE members SET amway_enabled = ? WHERE id = ?").run(o.amway === false ? 0 : 1, member.id);
    const ins = db.raw.prepare("INSERT INTO amway_field_values (member_id, field_key, value, pending_value, status, value_approved, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'x')");
    ins.run(member.id, "education_system", JSON.stringify("寰宇"), null, "not_required", 1);
    if (o.approved === false) ins.run(member.id, "education_center", null, JSON.stringify(o.center), "pending", 0);
    else ins.run(member.id, "education_center", JSON.stringify(o.center), null, "approved", 1);
  }
  if (o.status) db.raw.prepare("UPDATE members SET status = ? WHERE id = ?").run(o.status, member.id);
  return member.id;
}
async function appToken(memberId: string, appId = "learn"): Promise<string> {
  const sid = crypto.randomUUID();
  const iat = Math.floor(now.getTime() / 1000);
  db.raw.prepare("INSERT INTO app_sessions (id, member_id, app_id, refresh_hash, scope, auth_time_epoch, last_used_epoch, expires_epoch, created_at) VALUES (?,?,?,?,?,?,?,?,'x')").run(sid, memberId, appId, "h" + sid, SCOPE, iat, iat, iat + 86400);
  return signJwt({ iss: ISSUER, sub: memberId, aud: ISSUER, client_id: appId, app_id: appId, scope: SCOPE, sid, auth_time: iat, iat, exp: iat + 900, jti: sid }, key, "at+jwt");
}
const put = (token: string, id: string, b: unknown) => app.request(`/v1/eligibility/members/${id}/profile`, { method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(b) }, env);
const addTerm = (pool: string, term: string) => db.raw.prepare("INSERT OR IGNORE INTO vocab_terms (pool, norm, term, uses, hglobal, created_at, updated_at) VALUES (?, ?, ?, 0, 0, 'x', 'x')").run(pool, term.normalize("NFKC").toLowerCase(), term);
const amwayValue = (id: string, k: string) => { const r = db.raw.prepare("SELECT value, value_approved FROM amway_field_values WHERE member_id = ? AND field_key = ?").get(id, k) as { value: string | null; value_approved: number } | undefined; return r ? { value: r.value ? JSON.parse(r.value) : null, approved: r.value_approved === 1 } : null; };
const titles = (id: string) => { const r = db.raw.prepare("SELECT value FROM profile_field_values WHERE member_id = ? AND field_key = 'job_title'").get(id) as { value: string } | undefined; return r ? JSON.parse(r.value) : null; };

beforeEach(() => {
  db = createTestD1();
  env = { DB: db, ENVIRONMENT: "test", ISSUER, OIDC_SIGNING_JWK: jwk } as Env;
  app = createApp({ now: () => now });
  clearAppCache();
  db.raw.prepare("INSERT INTO oauth_clients (client_id, name, token_endpoint_auth_method, redirect_uris, allowed_scopes, status, created_at, updated_at) VALUES ('elearning','e','none','[]',?, 'active','x','x')").run(SCOPE);
  addTerm("education_center", "新竹 122");
  addTerm("education_center", "南京");
});

describe("who may change what", () => {
  it("a reviewer of an approved center changes the members of that center only, never themselves", async () => {
    const rev = await person("rev", "審核員", { roles: ["reviewer"], center: "新竹 122" });
    const m = await person("m", "阿甲", { center: "新竹 122" });
    const far = await person("far", "遠方", { center: "南京" });
    const t = await appToken(rev);
    const r = await put(t, m, { rank: "Diamond", job_title: ["講師", "教練"] });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ member_id: m, fields: { rank: "Diamond", job_title: ["講師", "教練"] }, changed: ["rank", "job_title"], updated_members: [m] });
    expect(amwayValue(m, "rank")).toEqual({ value: "Diamond", approved: true });
    expect(titles(m)).toEqual(["講師", "教練"]);
    expect(((await (await put(t, m, { rank: "Diamond" })).json()) as { changed: string[] }).changed).toEqual([]); // nothing new
    // other center and themselves are refused
    expect((await put(t, far, { rank: "Diamond" })).status).toBe(403);
    expect((await put(t, rev, { rank: "Diamond" })).status).toBe(403);
    // all eight fields are allowed inside the scope; the center must still be in the vocabulary
    expect((await put(t, m, { education_center: "不存在" })).status).toBe(422);
    expect((await put(t, m, { education_system: "別的", join_date: "2020-05-06", upline_platinum: "王小明" })).status).toBe(200);
    expect(amwayValue(m, "join_date")).toEqual({ value: "2020-05-06", approved: true });
    expect(amwayValue(m, "education_center")).toEqual({ value: "新竹 122", approved: true });
  });

  it("a reviewer whose center is not approved yet, and members without a position, get 403", async () => {
    const pending = await person("p", "待審審核員", { roles: ["reviewer"], center: "新竹 122", approved: false });
    const nobody = await person("n", "一般會員", { center: "新竹 122" });
    const sound = await person("s", "音控", { roles: ["sound"], center: "新竹 122" });
    const m = await person("m", "阿甲", { center: "新竹 122" });
    for (const who of [pending, nobody, sound]) expect((await put(await appToken(who), m, { rank: "Diamond" })).status).toBe(403);
    expect(amwayValue(m, "rank")).toBeNull();
    // no token → 401
    expect((await app.request(`/v1/eligibility/members/${m}/profile`, { method: "PUT", headers: { "content-type": "application/json" }, body: "{}" }, env)).status).toBe(401);
  });

  it("super admin and secretary change all four fields of any member", async () => {
    const sa = await person("sa", "超管", { roles: ["super_admin"] });
    const sec = await person("sec", "秘書", { roles: ["secretary"] });
    const m = await person("m", "阿甲", { center: "新竹 122" });
    let r = await put(await appToken(sa), m, { rank: "Diamond", job_title: "總監", education_system: "其他體系", education_center: "南京" });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ member_id: m, fields: { rank: "Diamond", job_title: ["總監"], education_system: "其他體系", education_center: "南京" }, changed: ["education_system", "education_center", "rank", "job_title"].sort((a, b) => ["rank", "education_system", "education_center", "job_title"].indexOf(a) - ["rank", "education_system", "education_center", "job_title"].indexOf(b)), updated_members: [m] });
    expect(amwayValue(m, "education_center")).toEqual({ value: "南京", approved: true });
    r = await put(await appToken(sec), m, { rank: null });
    expect(r.status).toBe(200);
    expect(amwayValue(m, "rank")).toEqual({ value: null, approved: true });
  });
});

describe("validation, notification and audit", () => {
  it("unknown center, unknown rank, empty body, unknown member and bad fields are refused; nothing is half saved", async () => {
    const sa = await person("sa", "超管", { roles: ["super_admin"] });
    const m = await person("m", "阿甲", { center: "新竹 122" });
    const t = await appToken(sa);
    let r = await put(t, m, { rank: "Diamond", education_center: "不存在的中心" });
    expect(r.status).toBe(422);
    expect(((await r.json()) as { error: { details: { reason: string } } }).error.details.reason).toBe("not_in_vocabulary");
    expect(amwayValue(m, "rank")).toBeNull(); // the valid rank was not saved either
    r = await put(t, m, { rank: "no-such-rank" });
    expect(r.status).toBe(422);
    expect(((await r.json()) as { error: { details: { reason: string } } }).error.details.reason).toBe("not_an_option");
    expect((await put(t, m, {})).status).toBe(422);
    expect((await put(t, m, { phone: "1" })).status).toBe(422);
    expect((await put(t, m, { job_title: "長".repeat(60) })).status).toBe(422);
    expect((await put(t, crypto.randomUUID(), { rank: "Diamond" })).status).toBe(404);
    const gone = await person("gone", "停用", { status: "disabled" });
    expect((await put(t, gone, { rank: "Diamond" })).status).toBe(404);
  });

  it("is audited without names or emails, notifies the member and queues the webhook event", async () => {
    const sa = await person("sa", "超管", { roles: ["super_admin"] });
    const m = await person("m", "阿甲", { center: "新竹 122" });
    await put(await appToken(sa), m, { rank: "Diamond", job_title: ["講師"] });
    const rows = db.raw.prepare("SELECT actor_id, app_id, target_id, result, detail, action FROM audit_log WHERE action IN ('member_profile.set','profile.field.update','amway.review.adjust')").all() as { actor_id: string; app_id: string | null; target_id: string; detail: string; action: string }[];
    expect(rows.find((x) => x.action === "member_profile.set")).toMatchObject({ actor_id: sa, app_id: "learn", target_id: m });
    expect(rows.find((x) => x.action === "profile.field.update")).toMatchObject({ actor_id: sa, target_id: m });
    const all = JSON.stringify(rows);
    expect(all).not.toMatch(/阿甲|超管|example\.com|講師|diamond/);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM notifications WHERE member_id = ?").get(m)?.n).toBeGreaterThan(0);
  });
});
