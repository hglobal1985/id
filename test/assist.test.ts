// 會員資料協助窗口 (assist helpers): groups, aliases, helper scopes, my members, and the extended profile PUT/GET.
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
  return JSON.stringify({ ...(await crypto.subtle.exportKey("jwk", privateKey)), kid: "assist-test" });
})();
const key = await importSigningKey(jwk);

let db: TestD1;
let env: Env;
let app: ReturnType<typeof createApp>;
let tick = 0;
const now = new Date();

async function person(sub: string, name: string, o: { roles?: string[]; fields?: Record<string, string> } = {}) {
  const { member } = await upsertMemberByGoogle(db, { sub, emailVerified: true, name, email: `${sub}@example.com` }, "TW", new Date(now.getTime() - 100000 + ++tick * 1000), "r");
  for (const r of o.roles ?? []) db.raw.prepare("INSERT INTO staff_roles (member_id, role, granted_at) VALUES (?, ?, 'x')").run(member.id, r);
  if (o.fields) {
    db.raw.prepare("UPDATE members SET amway_enabled = 1 WHERE id = ?").run(member.id);
    for (const [k, v] of Object.entries(o.fields)) db.raw.prepare("INSERT INTO amway_field_values (member_id, field_key, value, pending_value, status, value_approved, updated_at) VALUES (?, ?, ?, NULL, 'approved', 1, 'x')").run(member.id, k, JSON.stringify(v));
  }
  return member.id;
}
async function token(memberId: string, appId = "learn"): Promise<string> {
  const sid = crypto.randomUUID();
  const iat = Math.floor(now.getTime() / 1000);
  db.raw.prepare("INSERT INTO app_sessions (id, member_id, app_id, refresh_hash, scope, auth_time_epoch, last_used_epoch, expires_epoch, created_at) VALUES (?,?,?,?,?,?,?,?,'x')").run(sid, memberId, appId, "h" + sid, SCOPE, iat, iat, iat + 86400);
  return signJwt({ iss: ISSUER, sub: memberId, aud: ISSUER, client_id: appId, app_id: appId, scope: SCOPE, sid, auth_time: iat, iat, exp: iat + 900, jti: sid }, key, "at+jwt");
}
const call = (method: string, t: string, path: string, body?: unknown) =>
  app.request(path, { method, headers: { authorization: `Bearer ${t}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined }, env);
type Row = { member_id: string; type: string; scopes: unknown[]; member_count: number; name: string; [k: string]: unknown };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const J = async (r: Response) => (await r.json()) as Record<string, any>;
const addTerm = (pool: string, term: string) => db.raw.prepare("INSERT OR IGNORE INTO vocab_terms (pool, norm, term, uses, hglobal, created_at, updated_at) VALUES (?, ?, ?, 0, 0, 'x', 'x')").run(pool, term.normalize("NFKC").toLowerCase(), term);
const approvedCenter = (id: string, c: string) => db.raw.prepare("INSERT OR REPLACE INTO amway_field_values (member_id, field_key, value, pending_value, status, value_approved, updated_at) VALUES (?, 'education_center', ?, NULL, 'approved', 1, 'x')").run(id, JSON.stringify(c));

const allow = (fields: string[], appId = "learn") => {
  const def = JSON.parse((db.raw.prepare("SELECT definition FROM registered_apps WHERE app_id = ?").get(appId) as { definition: string }).definition);
  def.member_data_fields = fields;
  db.raw.prepare("UPDATE registered_apps SET definition = ? WHERE app_id = ?").run(JSON.stringify(def), appId);
  clearAppCache();
};

beforeEach(() => {
  tick = 0;
  db = createTestD1();
  env = { DB: db, ENVIRONMENT: "test", ISSUER, OIDC_SIGNING_JWK: jwk } as Env;
  app = createApp({ now: () => now });
  clearAppCache();
  db.raw.prepare("INSERT INTO oauth_clients (client_id, name, token_endpoint_auth_method, redirect_uris, allowed_scopes, status, created_at, updated_at) VALUES ('elearning','e','none','[]',?, 'active','x','x')").run(SCOPE);
  addTerm("education_center", "新竹 122");
  addTerm("education_center", "南京");
  allow(["display_name"]);
});

describe("groups and merging spellings", () => {
  it("lists groups by type with counts; spellings (case, width, spaces) are one group; 無/不固定 are not groups; only super admin", async () => {
    const sa = await person("sa", "超管", { roles: ["super_admin"] });
    await person("a", "甲", { fields: { upline_platinum: "王小明" } });
    await person("b", "乙", { fields: { upline_platinum: " 王小明 " } });
    await person("c", "丙", { fields: { upline_platinum: "Amy" } });
    await person("d", "丁", { fields: { upline_platinum: "amy" } });
    await person("e", "戊", { fields: { upline_platinum: "無" } });
    const t = await token(sa);
    const r = await J(await call("GET", t, "/v1/eligibility/assist/groups?type=upline_platinum"));
    expect(r.groups.map((g: Row) => [g.name, g.member_count]).sort()).toEqual([["Amy", 2], ["王小明", 2]]);
    const plain = await token(await person("p", "一般"));
    expect((await call("GET", plain, "/v1/eligibility/assist/groups?type=upline_platinum")).status).toBe(403);
    expect((await call("GET", t, "/v1/eligibility/assist/groups?type=nope")).status).toBe(422);
  });

  it("merge puts other spellings in one group and split takes them apart", async () => {
    const sa = await person("sa", "超管", { roles: ["super_admin"] });
    await person("a", "甲", { fields: { upline_diamond: "王小明" } });
    await person("b", "乙", { fields: { upline_diamond: "小明王" } });
    const t = await token(sa);
    const m = await call("PUT", t, "/v1/eligibility/assist/groups/alias", { type: "upline_diamond", action: "merge", from: ["小明王"], to: "王小明" });
    expect((await J(m)).changed).toBe(1);
    let r = await J(await call("GET", t, "/v1/eligibility/assist/groups?type=upline_diamond"));
    expect(r.groups).toEqual([{ name: "王小明", aliases: ["小明王"], member_count: 2 }]);
    await call("PUT", t, "/v1/eligibility/assist/groups/alias", { type: "upline_diamond", action: "split", from: ["小明王"] });
    r = await J(await call("GET", t, "/v1/eligibility/assist/groups?type=upline_diamond"));
    expect(r.groups).toHaveLength(2);
  });
});

describe("helpers and their members", () => {
  it("a reviewer of an approved center helps that center; the super admin assigns more; scopes are listed", async () => {
    const sa = await person("sa", "超管", { roles: ["super_admin"] });
    const rev = await person("rev", "審核員", { roles: ["reviewer"], fields: { education_system: "寰宇", education_center: "新竹 122" } });
    const m1 = await person("m1", "阿甲", { fields: { education_center: "新竹 122" } });
    const m2 = await person("m2", "阿乙", { fields: { education_center: "南京" } });
    const tr = await token(rev);
    let me = await J(await call("GET", tr, "/v1/eligibility/assist/me"));
    expect(me).toMatchObject({ is_helper: true, all: false, scopes: [{ type: "center", value: "新竹 122", source: "auto" }] });
    let list = await J(await call("GET", tr, "/v1/eligibility/assist/members"));
    expect(list.members.map((x: Row) => x.member_id)).toEqual([m1]);
    expect(list.members[0]).not.toHaveProperty("email");
    // assign by upline group and by one member
    await person("g1", "組員", { fields: { upline_platinum: "王小明", education_center: "南京" } });
    const t = await token(sa);
    const set = await call("PUT", t, `/v1/eligibility/assist/helpers/${rev}`, { scopes: [{ type: "upline_platinum", value: "王小明" }, { type: "member", value: m2 }] });
    expect(set.status).toBe(200);
    me = await J(await call("GET", tr, "/v1/eligibility/assist/me"));
    expect(me.scopes.map((s: Row) => s.type)).toEqual(["center", "member", "upline_platinum"]);
    list = await J(await call("GET", tr, "/v1/eligibility/assist/members?limit=50"));
    expect(list.members).toHaveLength(3);
    const only = await J(await call("GET", tr, `/v1/eligibility/assist/members?scope_type=member&scope_value=${m2}`));
    expect(only.members.map((x: Row) => x.member_id)).toEqual([m2]);
    expect((await call("GET", tr, "/v1/eligibility/assist/members?scope_type=center&scope_value=%E5%8D%97%E4%BA%AC")).status).toBe(403);
    const helpers = await J(await call("GET", t, "/v1/eligibility/assist/helpers"));
    expect(helpers.helpers.find((h: Row) => h.member_id === rev).scopes).toHaveLength(3);
    // removing the assignment keeps only the automatic center
    await call("PUT", t, `/v1/eligibility/assist/helpers/${rev}`, { scopes: [] });
    expect((await J(await call("GET", tr, "/v1/eligibility/assist/me"))).scopes).toHaveLength(1);
    // only the super admin assigns
    expect((await call("PUT", tr, `/v1/eligibility/assist/helpers/${m1}`, { scopes: [{ type: "center", value: "新竹 122" }] })).status).toBe(403);
  });

  it("a plain member is not a helper (403 for the list); merged spellings count as one scope", async () => {
    const sa = await person("sa", "超管", { roles: ["super_admin"] });
    const h = await person("h", "窗口");
    const a = await person("a", "甲", { fields: { after_meeting_group: "王小明" } });
    const b = await person("b", "乙", { fields: { after_meeting_group: "小明王" } });
    const th = await token(h);
    expect((await J(await call("GET", th, "/v1/eligibility/assist/me"))).is_helper).toBe(false);
    expect((await call("GET", th, "/v1/eligibility/assist/members")).status).toBe(403);
    const t = await token(sa);
    await call("PUT", t, "/v1/eligibility/assist/groups/alias", { type: "after_meeting_group", action: "merge", from: ["小明王"], to: "王小明" });
    await call("PUT", t, `/v1/eligibility/assist/helpers/${h}`, { scopes: [{ type: "after_meeting_group", value: "王小明" }] });
    const l = await J(await call("GET", th, "/v1/eligibility/assist/members"));
    expect(l.members.map((x: Row) => x.member_id).sort()).toEqual([a, b].sort());
  });
});

describe("editing as a helper", () => {
  it("a helper edits members inside the scope (all eight fields), notifies, never themselves or outsiders", async () => {
    const sa = await person("sa", "超管", { roles: ["super_admin"] });
    const h = await person("h", "窗口");
    const m = await person("m", "阿甲", { fields: { upline_platinum: "王小明" } });
    const out = await person("o", "路人", { fields: { upline_platinum: "別人" } });
    const t = await token(sa);
    await call("PUT", t, `/v1/eligibility/assist/helpers/${h}`, { scopes: [{ type: "upline_platinum", value: "王小明" }, { type: "member", value: h }] });
    const th = await token(h);
    const r = await call("PUT", th, `/v1/eligibility/members/${m}/profile`, { education_center: "南京", join_date: "2021-01-02", after_meeting_group: "不固定", upline_diamond: "李大華", rank: "diamond" });
    expect(r.status).toBe(200);
    expect((await J(r)).changed.sort()).toEqual(["after_meeting_group", "education_center", "join_date", "rank", "upline_diamond"]);
    const view = await J(await call("GET", th, `/v1/eligibility/members/${m}/profile`));
    expect(view).toMatchObject({ member_id: m, education_center: "南京", join_date: "2021-01-02", after_meeting_group: "不固定", upline_diamond: "李大華" });
    expect(view).not.toHaveProperty("email");
    expect(view.roles).toEqual([]);
    db.raw.prepare("INSERT INTO staff_roles (member_id, role, granted_at) VALUES (?, 'reviewer', 'x')").run(m);
    expect((await J(await call("GET", th, `/v1/eligibility/members/${m}/profile`))).roles).toEqual([{ role: "reviewer", label: "審核員", assignable: true }]);
    expect((await J(await call("GET", th, "/v1/eligibility/assist/members"))).members.find((x: Row) => x.member_id === m)?.roles).toHaveLength(1);
    const ln = await call("PUT", th, `/v1/eligibility/members/${m}/profile`, { legal_name: "王大明" });
    expect((await J(ln)).changed).toEqual(["legal_name"]);
    expect((await J(await call("GET", th, `/v1/eligibility/members/${m}/profile`))).legal_name).toBe("王大明");
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM notifications WHERE member_id = ? AND payload LIKE '%legal_name%'").get(m)).toEqual({ n: 1 });
    expect(JSON.stringify(db.raw.prepare("SELECT detail FROM audit_log").all())).not.toContain("王大明");
    expect((await call("PUT", th, `/v1/eligibility/members/${m}/profile`, { legal_name: "王大明" })).status).toBe(200);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM notifications WHERE member_id = ? AND payload LIKE '%legal_name%'").get(m)).toEqual({ n: 1 });
    expect((await call("PUT", th, `/v1/eligibility/members/${m}/profile`, { legal_name: "長".repeat(51) })).status).toBe(422);
    expect((await J(await call("PUT", th, `/v1/eligibility/members/${m}/profile`, { legal_name: "   " }))).fields.legal_name).toBeNull();
    expect((await J(await call("GET", th, `/v1/eligibility/members/${m}/profile`))).legal_name).toBeNull();
    expect((await call("PUT", th, `/v1/eligibility/members/${out}/profile`, { legal_name: "x" })).status).toBe(403);
    expect((await call("PUT", th, `/v1/eligibility/members/${out}/profile`, { rank: "diamond" })).status).toBe(403);
    expect((await call("GET", th, `/v1/eligibility/members/${out}/profile`)).status).toBe(403);
    expect((await call("PUT", th, `/v1/eligibility/members/${h}/profile`, { rank: "diamond" })).status).toBe(403); // never themselves
    expect((await call("PUT", th, `/v1/eligibility/members/${m}/profile`, { join_date: "2999-01-01" })).status).toBe(422);
    expect((await call("PUT", th, `/v1/eligibility/members/${m}/profile`, { education_center: "不存在" })).status).toBe(422);
    const audit = db.raw.prepare("SELECT detail FROM audit_log WHERE action = 'member_profile.set' AND result = 'success'").all() as { detail: string }[];
    expect(JSON.stringify(audit)).not.toContain("李大華");
  });
});

describe("group edits follow the member", () => {
  it("when a member moves to another center the reviewer loses and the new center's reviewer gains them", async () => {
    const sa = await person("sa", "超管", { roles: ["super_admin"] });
    const rev1 = await person("r1", "審一", { roles: ["reviewer"], fields: { education_system: "寰宇", education_center: "新竹 122" } });
    const rev2 = await person("r2", "審二", { roles: ["reviewer"], fields: { education_system: "寰宇", education_center: "南京" } });
    const m = await person("m", "阿甲", { fields: { education_center: "新竹 122" } });
    expect((await call("PUT", await token(rev2), `/v1/eligibility/members/${m}/profile`, { rank: "diamond" })).status).toBe(403);
    approvedCenter(m, "南京");
    expect((await call("PUT", await token(rev2), `/v1/eligibility/members/${m}/profile`, { rank: "diamond" })).status).toBe(200);
    expect((await call("PUT", await token(rev1), `/v1/eligibility/members/${m}/profile`, { rank: "gold" })).status).toBe(403);
    expect(sa).toBeTruthy();
  });

  it("安麗新朋友、不知道、如何得知此 App: a helper may set them for a member; another choice clears the detail (ADR 0062)", async () => {
    const sa = await person("sa", "超管", { roles: ["super_admin"] });
    const m = await person("m", "小美", { fields: { education_system: "別的" } });
    const t = await token(sa);
    const url = `/v1/eligibility/members/${m}/profile`;
    const r = await call("PUT", t, url, { amway_newcomer: true, upline_platinum: "不知道", education_center: "不知道", app_referral: "friend", app_referral_detail: "王小明" });
    expect(r.status).toBe(200);
    expect((await J(r)).fields).toEqual({ amway_newcomer: true, upline_platinum: "不知道", education_center: "不知道", app_referral: "friend", app_referral_detail: "王小明" });
    const got = await J(await call("GET", t, url));
    expect(got).toMatchObject({ amway_newcomer: true, app_referral: "friend", app_referral_detail: "王小明", upline_platinum: "不知道", education_center: "不知道" });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM vocab_terms WHERE pool = 'app_referral_friend' AND term = '王小明'").get()).toEqual({ n: 1 });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM vocab_terms WHERE norm = '不知道'").get()).toEqual({ n: 0 });
    // 不知道 never forms a group
    expect(((await J(await call("GET", t, "/v1/eligibility/assist/groups?type=upline_platinum"))).groups as Row[]).map((g) => g.name)).toEqual([]);
    // another choice clears the detail; a detail without friend / line_group is refused
    expect((await J(await call("PUT", t, url, { app_referral: "app_store" }))).changed).toEqual(["app_referral", "app_referral_detail"]);
    expect((await J(await call("GET", t, url))).app_referral_detail).toBeNull();
    expect((await J(await call("PUT", t, url, { app_referral_detail: "某人" }))).error.details).toMatchObject({ field_key: "app_referral_detail", reason: "not_applicable" });
    expect((await call("PUT", t, url, { app_referral: "nowhere" })).status).toBe(422);
    expect((await call("PUT", t, url, { amway_newcomer: "yes" })).status).toBe(422);
  });
});
