// 白金以上自動看到自己的團隊（ADR 0060）：team/me、team/members。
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
  return JSON.stringify({ ...(await crypto.subtle.exportKey("jwk", privateKey)), kid: "team-test" });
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
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const J = async (r: Response) => (await r.json()) as Record<string, any>;
const addTerm = (pool: string, term: string) => db.raw.prepare("INSERT OR IGNORE INTO vocab_terms (pool, norm, term, uses, hglobal, created_at, updated_at) VALUES (?, ?, ?, 0, 0, 'x', 'x')").run(pool, term.normalize("NFKC").toLowerCase(), term);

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


const setRank = (id: string, rank: string, approved = 1) =>
  db.raw.prepare("INSERT OR REPLACE INTO amway_field_values (member_id, field_key, value, pending_value, status, value_approved, updated_at) VALUES (?, 'rank', ?, NULL, 'approved', ?, 'x')").run(id, JSON.stringify(rank), approved);
const legal = (id: string, name: string) => db.raw.prepare("INSERT OR REPLACE INTO profile_field_values (member_id, field_key, value, updated_at) VALUES (?, 'legal_name', ?, 'x')").run(id, JSON.stringify(name));
type M = { member_id: string; display_name: string; relation: string; relations: string[]; [k: string]: unknown };
const ME = "/v1/eligibility/team/me";
const LIST = "/v1/eligibility/team/members";

describe("a leader's own team", () => {
  it("only a reviewed rank of Platinum or higher makes a leader; losing the rank loses the team", async () => {
    const gold = await person("g", "金章", { fields: { rank: "Gold_Producer" } });
    const lead = await person("p", "王小明", { fields: { rank: "Platinum" } });
    const waiting = await person("w", "待審", { fields: {} });
    db.raw.prepare("UPDATE members SET amway_enabled = 1 WHERE id = ?").run(waiting);
    setRank(waiting, "Founders_Diamond", 0); // not reviewed yet
    await person("a", "甲", { fields: { upline_platinum: "王小明" } });
    for (const id of [gold, waiting]) {
      expect(await J(await call("GET", await token(id), ME))).toEqual({ is_leader: false, groups: [], member_count: 0 });
      expect((await call("GET", await token(id), LIST)).status).toBe(403);
    }
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'team.members' AND result = 'denied'").get()).toEqual({ n: 2 });
    const t = await token(lead);
    expect(await J(await call("GET", t, ME))).toEqual({ is_leader: true, groups: [{ type: "upline_platinum", value: "王小明", count: 1 }], member_count: 1 });
    expect((await call("GET", t, LIST)).status).toBe(200);
    setRank(lead, "Gold_Producer");
    expect((await J(await call("GET", t, ME))).is_leader).toBe(false);
    expect((await call("GET", t, LIST)).status).toBe(403);
  });

  it("the team = members whose 上手白金, 上手鑽石 or 會後會 names the leader (display or legal name, spellings merged); view only", async () => {
    const sa = await person("sa", "超管", { roles: ["super_admin"] });
    const lead = await person("p", "王小明", { fields: { rank: "Founders_Diamond" } });
    legal(lead, "王大明");
    const a = await person("a", "甲", { fields: { upline_platinum: " 王小明 ", after_meeting_group: "王小明" } });
    const b = await person("b", "乙", { fields: { upline_diamond: "王大明" } });
    const c = await person("c", "丙", { fields: { after_meeting_group: "小明哥" } });
    await person("d", "丁", { fields: { upline_platinum: "別人", upline_diamond: "無" } });
    // the leader's own entry never counts
    db.raw.prepare("INSERT INTO amway_field_values (member_id, field_key, value, pending_value, status, value_approved, updated_at) VALUES (?, 'upline_diamond', ?, NULL, 'approved', 1, 'x')").run(lead, JSON.stringify("王小明"));
    // 小明哥 is merged into 王小明 for the 會後會 groups
    expect((await call("PUT", await token(sa), "/v1/eligibility/assist/groups/alias", { type: "after_meeting_group", action: "merge", from: ["小明哥"], to: "王小明" })).status).toBe(200);
    const t = await token(lead);
    const me = await J(await call("GET", t, ME));
    expect(me).toEqual({
      is_leader: true,
      groups: [
        { type: "upline_platinum", value: "王小明", count: 1 },
        { type: "upline_diamond", value: "王大明", count: 1 },
        { type: "after_meeting_group", value: "王小明", count: 2 },
      ],
      member_count: 3,
    });
    const all = (await J(await call("GET", t, `${LIST}?order=oldest`))) as { members: M[]; next_cursor: string | null };
    expect(all.members.map((m) => [m.member_id, m.relation, m.relations])).toEqual([
      [a, "upline_platinum", ["upline_platinum", "after_meeting_group"]],
      [b, "upline_diamond", ["upline_diamond"]],
      [c, "after_meeting_group", ["after_meeting_group"]],
    ]);
    // the same fields as assist/members: no contact data, no member number
    expect(Object.keys(all.members[0]!).sort()).toEqual(
      ["after_meeting_group", "amway_newcomer", "app_referral", "app_referral_detail", "avatar_url", "award_synced_with", "display_name", "education_center", "education_system", "job_title", "join_date", "joined_at", "legal_name", "member_id", "rank", "rank_label", "rank_label_en", "rank_label_short", "relation", "relations", "roles", "upline_diamond", "upline_platinum"].sort(),
    );
    // one group, search, paging
    const amg = (await J(await call("GET", t, `${LIST}?type=after_meeting_group&value=${encodeURIComponent("小明哥")}&order=oldest`))) as { members: M[] };
    expect(amg.members.map((m) => m.member_id)).toEqual([a, c]);
    expect((await call("GET", t, `${LIST}?type=upline_platinum&value=${encodeURIComponent("別人")}`)).status).toBe(403);
    expect((await call("GET", t, `${LIST}?type=upline_platinum`)).status).toBe(422);
    expect(((await J(await call("GET", t, `${LIST}?q=${encodeURIComponent("乙")}`))) as { members: M[] }).members.map((m) => m.member_id)).toEqual([b]);
    const p1 = (await J(await call("GET", t, `${LIST}?limit=2`))) as { members: M[]; next_cursor: string };
    expect(p1.members.map((m) => m.member_id)).toEqual([c, b]);
    const p2 = (await J(await call("GET", t, `${LIST}?limit=2&cursor=${encodeURIComponent(p1.next_cursor)}`))) as { members: M[]; next_cursor: string | null };
    expect([p2.members.map((m) => m.member_id), p2.next_cursor]).toEqual([[a], null]);
    // view only: a leader is not a helper, so nothing can be read or changed through the assist URLs
    expect((await call("PUT", t, `/v1/eligibility/members/${a}/profile`, { education_system: "x" })).status).toBe(403);
    expect((await call("GET", t, "/v1/eligibility/assist/members")).status).toBe(403);
    // the App needs the display name ticked
    allow([]);
    expect((await J(await call("GET", t, LIST))).error.code).toBe("field_not_allowed");
  });

  it("a couple: both spouses see the team, matched by either name or the couple's display", async () => {
    const sa = await token(await person("sa", "超管", { roles: ["super_admin"] }));
    const x = await person("x", "王小明", { fields: { rank: "Platinum" } });
    const y = await person("y", "李小美", { fields: { rank: "Percent_21" } });
    const a = await person("a", "甲", { fields: { upline_platinum: "王小明" } });
    const b = await person("b", "乙", { fields: { after_meeting_group: "李小美" } });
    expect((await J(await call("GET", await token(y), ME))).is_leader).toBe(false);
    expect((await call("POST", sa, "/v1/eligibility/assist/couples", { a: { member_id: x }, b: { member_id: y }, rank_mode: "separate" })).status).toBe(201);
    for (const id of [x, y]) {
      const t = await token(id);
      expect(await J(await call("GET", t, ME))).toEqual({
        is_leader: true,
        groups: [
          { type: "upline_platinum", value: "王小明&李小美", count: 1 }, // saved values became the couple's display
          { type: "after_meeting_group", value: "李小美", count: 1 },
        ],
        member_count: 2,
      });
      expect(((await J(await call("GET", t, `${LIST}?order=oldest`))) as { members: M[] }).members.map((m) => m.member_id)).toEqual([a, b]);
    }
  });
});

describe("a 超級管理員 looks as a member (檢視身份)", () => {
  it("gets exactly that member's answers; only a super admin; audited each time", async () => {
    const saId = await person("sa", "超管", { roles: ["super_admin"] });
    const sa = await token(saId);
    const lead = await person("p", "王小明", { fields: { rank: "Platinum" } });
    const a = await person("a", "甲", { fields: { upline_platinum: "王小明" } });
    await person("b", "乙", { fields: { upline_diamond: "王小明" } });
    const t = await token(lead);
    for (const path of [ME, `${LIST}?order=oldest`, `${LIST}?limit=1`, `${LIST}?type=upline_platinum&value=${encodeURIComponent("王小明")}`]) {
      const own = await call("GET", t, path);
      const seen = await call("GET", sa, `${path}${path.includes("?") ? "&" : "?"}as_member_id=${lead}`);
      expect(seen.status).toBe(200);
      expect(await seen.json()).toEqual(await own.json());
    }
    // a member who is not a leader: the same answers they get themself
    expect(await J(await call("GET", sa, `${ME}?as_member_id=${a}`))).toEqual({ is_leader: false, groups: [], member_count: 0 });
    expect((await call("GET", sa, `${LIST}?as_member_id=${a}`)).status).toBe(403);
    // only a super admin; bad id 422; unknown or inactive 404
    const sec = await token(await person("s", "秘書", { roles: ["secretary"] }));
    for (const who of [sec, t]) for (const path of [ME, LIST]) expect((await call("GET", who, `${path}?as_member_id=${a}`)).status).toBe(403);
    expect((await call("GET", sa, `${ME}?as_member_id=abc`)).status).toBe(422);
    expect((await call("GET", sa, `${LIST}?as_member_id=00000000-0000-7000-8000-000000000000`)).status).toBe(404);
    db.raw.prepare("UPDATE members SET status = 'disabled' WHERE id = ?").run(a);
    expect((await call("GET", sa, `${ME}?as_member_id=${a}`)).status).toBe(404);
    // every look is recorded with who and whom
    expect(db.raw.prepare("SELECT action, COUNT(*) AS n FROM audit_log WHERE actor_id = ? AND target_id = ? AND result = 'success' GROUP BY action ORDER BY action").all(saId, lead)).toEqual([
      { action: "team.me.view_as", n: 1 },
      { action: "team.members.view_as", n: 3 },
    ]);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM notifications WHERE member_id = ?").get(lead)).toEqual({ n: 0 });
  });
});

describe("upline or downline of the caller", () => {
  it("answers relations only, for any rank; couples are one unit", async () => {
    const sa = await token(await person("sa", "超管", { roles: ["super_admin"] }));
    const x = await person("x", "王小明", { fields: { rank: "Percent_9", upline_platinum: "趙老師" } });
    const y = await person("y", "李小美", { fields: {} });
    const up = await person("u", "趙老師", { fields: {} });
    legal(up, "趙大成");
    const down = await person("d", "甲", { fields: { upline_diamond: " 王小明 " } });
    const both = await person("b", "乙", { fields: { after_meeting_group: "王小明" } });
    const other = await person("o", "丙", { fields: { upline_platinum: "別人", upline_diamond: "無" } });
    const off = await person("f", "丁", { fields: { upline_platinum: "王小明" } });
    db.raw.prepare("UPDATE members SET status = 'disabled' WHERE id = ?").run(off);
    db.raw.prepare("INSERT INTO amway_field_values (member_id, field_key, value, pending_value, status, value_approved, updated_at) VALUES (?, 'upline_diamond', ?, NULL, 'approved', 1, 'x')").run(x, JSON.stringify("乙"));
    const ask = async (id: string, ids: string[]) => {
      const r = await call("POST", await token(id), "/v1/eligibility/team/related", { member_ids: ids });
      expect(r.status).toBe(200);
      return Object.fromEntries(((await r.json()) as { related: { member_id: string; relation: string }[] }).related.map((e) => [e.member_id, e.relation]));
    };
    expect(await ask(x, [up, down, both, other, off, x, "nobody", up])).toEqual({ [up]: "upline", [down]: "downline", [both]: "both", [other]: "none", [off]: "none", [x]: "none", nobody: "none" });
    expect(await ask(down, [x, up])).toEqual({ [x]: "upline", [up]: "none" });
    expect(await ask(up, [x])).toEqual({ [x]: "downline" }); // a downline of any rank, a leader of any rank
    // the spouse: not related before, the same relations after binding; spouses are none to each other
    expect(await ask(y, [up, down])).toEqual({ [up]: "none", [down]: "none" });
    expect((await call("POST", sa, "/v1/eligibility/assist/couples", { a: { member_id: x }, b: { member_id: y } })).status).toBe(201);
    expect(await ask(y, [up, down, both, x])).toEqual({ [up]: "upline", [down]: "downline", [both]: "both", [x]: "none" });
    expect(await ask(down, [y])).toEqual({ [y]: "upline" });
    // limits and audit
    expect((await call("POST", sa, "/v1/eligibility/team/related", { member_ids: [] })).status).toBe(422);
    expect((await call("POST", sa, "/v1/eligibility/team/related", { member_ids: Array.from({ length: 101 }, (_, i) => "m" + i) })).status).toBe(422);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'team.related' AND result = 'success' AND actor_id = ?").get(x)).toEqual({ n: 1 });
  });
});
