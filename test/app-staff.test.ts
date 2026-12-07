// GET /v1/eligibility/staff and PUT /v1/eligibility/staff/{member_id} (ADR 0033): an App lets the person who may manage
// positions look up members and give or remove the general positions.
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
  return JSON.stringify({ ...(await crypto.subtle.exportKey("jwk", privateKey)), kid: "staff-test" });
})();
const key = await importSigningKey(jwk);

let db: TestD1;
let env: Env;
let app: ReturnType<typeof createApp>;
const now = new Date();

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
const allow = (fields: string[], appId = "learn") => {
  const def = JSON.parse((db.raw.prepare("SELECT definition FROM registered_apps WHERE app_id = ?").get(appId) as { definition: string }).definition);
  def.member_data_fields = fields;
  db.raw.prepare("UPDATE registered_apps SET definition = ? WHERE app_id = ?").run(JSON.stringify(def), appId);
  clearAppCache();
};
const get = (token: string, q?: string) => app.request(`/v1/eligibility/staff${q === undefined ? "" : `?q=${encodeURIComponent(q)}`}`, { headers: { authorization: `Bearer ${token}` } }, env);
const put = (token: string, id: string, roles: unknown) => app.request(`/v1/eligibility/staff/${id}`, { method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ roles }) }, env);
type Row = { member_id: string; display_name: string | null; roles: { role: string; assignable: boolean }[] };
const rolesOf = (id: string) => (db.raw.prepare("SELECT role FROM staff_roles WHERE member_id = ? ORDER BY role").all(id) as { role: string }[]).map((r) => r.role);

beforeEach(() => {
  db = createTestD1();
  env = { DB: db, ENVIRONMENT: "test", ISSUER, OIDC_SIGNING_JWK: jwk } as Env;
  app = createApp({ now: () => now });
  clearAppCache();
  allow(["display_name"]);
});

describe("scope=all, order and paging (2026-12-08.3)", () => {
  const list = async (t: string, qs: string) => {
    const r = await app.request(`/v1/eligibility/staff?${qs}`, { headers: { authorization: `Bearer ${t}` } }, env);
    return { status: r.status, body: (await r.json()) as { members: (Row & { joined_at: string | null; education_center: string | null })[]; next_cursor: string | null } };
  };
  const joined = (id: string, at: string) => db.raw.prepare("UPDATE members SET created_at = ? WHERE id = ?").run(at, id);

  it("scope=all lists every active member by joining time with joined_at and education_center; order, limit and cursor page through", async () => {
    const boss = await person("boss", "超管", ["super_admin"]);
    const ids: string[] = [];
    for (let i = 1; i <= 5; i++) { const id = await person("m" + i, "會員" + i); joined(id, `2026-0${i}-01T10:00:00.000+08:00`); ids.push(id); }
    joined(boss, "2025-12-31T09:00:00.000+08:00");
    const gone = await person("gone", "已停用"); db.raw.prepare("UPDATE members SET status = 'disabled' WHERE id = ?").run(gone);
    // m2 has Amway on with a center; m3 has a center but Amway off (not shown)
    db.raw.prepare("UPDATE members SET amway_enabled = 1 WHERE id = ?").run(ids[1]);
    db.raw.prepare("UPDATE members SET amway_enabled = 0 WHERE id = ?").run(ids[2]);
    const ins = db.raw.prepare("INSERT INTO amway_field_values (member_id, field_key, value, pending_value, status, value_approved, updated_at) VALUES (?, 'education_center', ?, NULL, 'approved', 1, 'x')");
    ins.run(ids[1], JSON.stringify("新竹 122")); ins.run(ids[2], JSON.stringify("南京"));
    const t = await appToken(boss);
    const first = await list(t, "scope=all");
    expect(first.status).toBe(200);
    expect(first.body.members.map((x) => x.member_id)).toEqual([ids[4], ids[3], ids[2], ids[1], ids[0], boss]); // newest first, no disabled member
    expect(first.body.next_cursor).toBeNull();
    expect(first.body.members[0]).toMatchObject({ joined_at: "2026-05-01T10:00:00.000+08:00", education_center: null });
    expect(first.body.members.find((x) => x.member_id === ids[1])?.education_center).toBe("新竹 122");
    expect(first.body.members.find((x) => x.member_id === ids[2])?.education_center).toBeNull(); // Amway off
    expect(JSON.stringify(first.body)).not.toMatch(/example\.com|phone/);
    // oldest first, two per page
    const seen: string[] = []; let cursor: string | null = null; let pages = 0;
    do {
      const r = await list(t, `scope=all&order=oldest&limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      expect(r.body.members.length).toBeLessThanOrEqual(2);
      seen.push(...r.body.members.map((x) => x.member_id)); cursor = r.body.next_cursor; pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toEqual([boss, ids[0], ids[1], ids[2], ids[3], ids[4]]);
    // bad cursor / limit
    expect((await list(t, "scope=all&cursor=not-a-cursor")).status).toBe(422);
    expect((await list(t, "scope=all&limit=51")).status).not.toBe(200);
    expect((await list(t, "scope=all&limit=0")).status).not.toBe(200);
    expect((await list(t, "scope=all&order=sideways")).status).not.toBe(200);
  });

  it("a name search is ordered by joining time too and pages; without scope the position list is unchanged", async () => {
    const boss = await person("boss", "超管", ["super_admin"]);
    const snd = await person("snd", "音控王", ["sound"]);
    const a = await person("a", "王小一"); const b = await person("b", "王小二"); const c = await person("c", "王小三");
    joined(a, "2026-01-01T00:00:00.000+08:00"); joined(b, "2026-02-01T00:00:00.000+08:00"); joined(c, "2026-03-01T00:00:00.000+08:00");
    const t = await appToken(boss);
    const p1 = await list(t, "q=王小&limit=2");
    expect(p1.body.members.map((x) => x.member_id)).toEqual([c, b]);
    expect(p1.body.next_cursor).not.toBeNull();
    const p2 = await list(t, `q=王小&limit=2&cursor=${p1.body.next_cursor}`);
    expect(p2.body.members.map((x) => x.member_id)).toEqual([a]);
    expect(p2.body.next_cursor).toBeNull();
    expect((await list(t, "q=王小&order=oldest")).body.members.map((x) => x.member_id)).toEqual([a, b, c]);
    const pos = await list(t, "");
    expect(pos.body.members.map((x) => x.member_id).sort()).toEqual([boss, snd].sort());
    expect(pos.body.next_cursor).toBeNull();
    // still only the permission holder
    expect((await list(await appToken(snd), "scope=all")).status).toBe(403);
    expect((await list(await appToken(a), "scope=all")).status).toBe(403);
  });
});

describe("positions from an App", () => {
  it("lists the staff, or searches by name; only the permission holder; the App needs display_name", async () => {
    const boss = await person("boss", "超管", ["super_admin"]);
    const sec = await person("sec", "秘書", ["secretary"]);
    const snd = await person("snd", "音控王", ["sound"]);
    const plain = await person("plain", "王小明");
    const t = await appToken(boss);
    const raw = await get(t); if (raw.status !== 200) throw new Error(raw.status + " " + (await raw.text()));
    const r = (await raw.json()) as { assignable_roles: { role: string }[]; members: Row[] };
    expect(r.assignable_roles.map((x) => x.role)).toEqual(["reviewer", "president", "course", "sound", "ticket", "activity"]);
    expect(r.members.map((x) => x.member_id).sort()).toEqual([boss, sec, snd].sort());
    expect(JSON.stringify(r)).not.toMatch(/example\.com|phone/);
    expect(r.members.find((x) => x.member_id === snd)?.roles).toEqual([{ role: "sound", label: "音控", assignable: true }]);
    expect(r.members.find((x) => x.member_id === sec)?.roles[0]).toMatchObject({ role: "secretary", assignable: false });
    // search: any active member, with or without a position; wildcards are text, not patterns
    const s = (await (await get(t, "小明")).json()) as { members: Row[] };
    expect(s.members.map((x) => x.member_id)).toEqual([plain]); // no position needed
    expect(((await (await get(t, "音控")).json()) as { members: Row[] }).members.map((x) => x.member_id)).toEqual([snd]);
    expect(((await (await get(t, "%%")).json()) as { members: Row[] }).members).toEqual([]);
    expect((await get(t, "明")).status).toBe(200); // one character is enough (2026-12-07.2)
    expect(((await (await get(t, "明")).json()) as { members: Row[] }).members.map((x) => x.member_id)).toContain(plain);
    expect((await get(t, "長".repeat(31))).status).toBe(422); // too long
    // others
    for (const who of [sec, snd, plain]) expect((await get(await appToken(who))).status).toBe(403);
    expect((await app.request("/v1/eligibility/staff", {}, env)).status).toBe(401);
    allow([]);
    expect((await get(t)).status).toBe(403);
  });

  it("assigns and removes general positions; super_admin and secretary and extra permissions stay; audited with the App, no names", async () => {
    const boss = await person("boss", "超管", ["super_admin"]);
    const sec = await person("sec", "秘書", ["secretary", "sound"]);
    const plain = await person("plain", "王小明");
    db.raw.prepare("INSERT INTO staff_grants (member_id, permission, scope, granted_at) VALUES (?, 'audit.read', 'all', 'x')").run(plain);
    const t = await appToken(boss);
    let res = await put(t, plain, ["course", "ticket"]);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ member_id: plain, changed: true, roles: [{ role: "course" }, { role: "ticket" }] });
    expect(rolesOf(plain)).toEqual(["course", "ticket"]);
    expect(db.raw.prepare("SELECT permission FROM staff_grants WHERE member_id = ?").all(plain)).toEqual([{ permission: "audit.read" }]);
    // the same list again: no change
    expect(await (await put(t, plain, ["ticket", "course"])).json()).toMatchObject({ changed: false });
    // removing all of them
    res = await put(t, plain, []);
    expect(res.status).toBe(200);
    expect(rolesOf(plain)).toEqual([]);
    // the secretary keeps the secretary position when the App changes the sound position
    res = await put(t, sec, ["president"]);
    expect(res.status).toBe(200);
    expect(rolesOf(sec)).toEqual(["president", "secretary"]);
    const audit = db.raw.prepare("SELECT actor_id, app_id, target_id, detail FROM audit_log WHERE action = 'staff.roles.set' ORDER BY occurred_at").all() as { actor_id: string; app_id: string; target_id: string; detail: string }[];
    expect(audit.length).toBe(3);
    expect(audit.every((a) => a.actor_id === boss && a.app_id === "learn")).toBe(true);
    expect(JSON.stringify(audit)).not.toMatch(/王小明|秘書|example\.com/);
  });

  it("refuses what an App may not do: other positions, unknown roles, strangers, non-managers", async () => {
    const boss = await person("boss", "超管", ["super_admin"]);
    const sec = await person("sec", "秘書", ["secretary"]);
    const plain = await person("plain", "王小明");
    const gone = await person("gone", "停用");
    db.raw.prepare("UPDATE members SET status = 'disabled' WHERE id = ?").run(gone);
    const t = await appToken(boss);
    for (const roles of [["super_admin"], ["secretary"], ["nope"], ["course", "super_admin"]]) {
      expect((await put(t, plain, roles)).status).toBe(422);
    }
    expect(rolesOf(plain)).toEqual([]);
    expect((await put(t, "00000000-0000-4000-8000-000000000999", ["course"])).status).toBe(404);
    expect((await put(t, gone, ["course"])).status).toBe(404);
    expect((await put(await appToken(sec), plain, ["course"])).status).toBe(403);
    expect((await put(await appToken(plain), plain, ["course"])).status).toBe(403);
    expect((await put(t, plain, "course")).status).toBe(422);
  });

  it("a holder of staff.manage who lacks the permissions of a position cannot hand it out", async () => {
    const mgr = await person("mgr", "管理人", ["sound"]);
    db.raw.prepare("INSERT INTO staff_grants (member_id, permission, scope, granted_at) VALUES (?, 'staff.manage', 'all', 'x')").run(mgr);
    const plain = await person("plain", "王小明");
    const t = await appToken(mgr);
    expect((await put(t, plain, ["reviewer"])).status).toBe(403); // review permissions are not his
    expect((await put(t, plain, ["course"])).status).toBe(200); // course only has what he already holds
  });
});
