// 夫妻名單（ADR 0054）：管理 API、上手欄位存 display、關聯詞 couple 參數、resolve、綁定自動加入名單。
import { describe, it, expect, beforeEach } from "vitest";
import { createApp } from "../src/app";
import { createTestD1, type TestD1 } from "./helpers/d1.mjs";
import { createSession, upsertMemberByGoogle } from "../src/db/identity";
import { suggestPeople } from "../src/db/couple-people";
import { deriveBridgeSecret } from "../src/webhooks/events";
import { clearAppCache } from "../src/db/apps";
import { importSigningKey, signJwt } from "../src/lib/jwt";
import { SERVICE_SCOPE } from "../src/db/service";
import { bindSpouses } from "../src/db/spouse";
import { backfillCouples } from "../src/db/couples";
import { decideReview } from "../src/db/amway";
import type { Env } from "../src/env";

const ISSUER = "https://id.test.example";
const SCOPE = "openid profile.read amway.read amway.write profile.spouse.write";
const jwk = await (async () => {
  const { privateKey } = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return JSON.stringify({ ...(await crypto.subtle.exportKey("jwk", privateKey)), kid: "couple-test" });
})();
const key = await importSigningKey(jwk);

let db: TestD1;
let env: Env;
let app: ReturnType<typeof createApp>;
const now = new Date();
const BASE = "/v1/eligibility/assist/couples";

async function person(sub: string, name: string, roles: string[] = []) {
  const { member } = await upsertMemberByGoogle(db, { sub, emailVerified: true, name, email: `${sub}@example.com` }, "TW", now, "r");
  for (const r of roles) db.raw.prepare("INSERT INTO staff_roles (member_id, role, granted_at) VALUES (?, ?, 'x')").run(member.id, r);
  db.raw.prepare("UPDATE members SET amway_enabled = 1 WHERE id = ?").run(member.id);
  return member.id;
}
async function token(memberId: string, appId = "learn"): Promise<string> {
  const sid = crypto.randomUUID();
  const iat = Math.floor(now.getTime() / 1000);
  db.raw.prepare("INSERT INTO app_sessions (id, member_id, app_id, refresh_hash, scope, auth_time_epoch, last_used_epoch, expires_epoch, created_at) VALUES (?,?,?,?,?,?,?,?,'x')").run(sid, memberId, appId, "h" + sid, SCOPE, iat, iat, iat + 86400);
  return signJwt({ iss: ISSUER, sub: memberId, aud: ISSUER, client_id: appId, app_id: appId, scope: SCOPE, sid, auth_time: iat, iat, exp: iat + 900, jti: sid }, key, "at+jwt");
}
async function serviceToken(appId = "learn"): Promise<string> {
  const iat = Math.floor(now.getTime() / 1000);
  return signJwt({ iss: ISSUER, sub: `app:${appId}`, aud: ISSUER, app_id: appId, scope: SERVICE_SCOPE, iat, exp: iat + 900, jti: crypto.randomUUID() }, key, "svc+jwt");
}
const call = (t: string | null, method: string, path: string, body?: unknown) =>
  app.request(path, { method, headers: { ...(t ? { authorization: `Bearer ${t}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined }, env);
const value = (m: string, k: string) => {
  const r = db.raw.prepare("SELECT value FROM amway_field_values WHERE member_id = ? AND field_key = ?").get(m, k) as { value: string | null } | undefined;
  return r?.value ? JSON.parse(r.value) : null;
};
const setValue = (m: string, k: string, v: string) =>
  db.raw.prepare("INSERT OR REPLACE INTO amway_field_values (member_id, field_key, value, pending_value, status, value_approved, updated_at) VALUES (?, ?, ?, NULL, 'not_required', 0, 'x')").run(m, k, JSON.stringify(v));
type Couple = { couple_id: string; display: string; first: string; short_name: string | null; source: string; a: { name: string; member_id: string | null }; b: { name: string; member_id: string | null } };
const errOf = async (r: Response) => ((await r.json()) as { error: { code: string; details?: Record<string, unknown> } }).error;

beforeEach(() => {
  db = createTestD1();
  // 會員自己綁定夫妻已經關閉（ADR 0071）；這裡打開只為了測「綁定之後」的規則。
  env = { DB: db, ENVIRONMENT: "test", ISSUER, OIDC_SIGNING_JWK: jwk, SPOUSE_SELF_BINDING: "on" } as Env;
  app = createApp({ now: () => now });
  clearAppCache();
  db.raw.prepare("INSERT INTO oauth_clients (client_id, name, token_endpoint_auth_method, redirect_uris, allowed_scopes, status, created_at, updated_at) VALUES ('elearning','e','none','[]',?, 'active','x','x')").run(SCOPE);
});

describe("couple list", () => {
  it("only a 超級管理員 manages it; creating converts saved 上手 values; one person is in one couple", async () => {
    const sa = await token(await person("sa", "超管", ["super_admin"]));
    const m = await person("m", "會員");
    setValue(m, "upline_platinum", " 王小明 ");
    setValue(m, "upline_diamond", "李小美");
    setValue(m, "after_meeting_group", "王小明");
    expect((await call(await token(m), "POST", BASE, { a: { name: "王小明" }, b: { name: "李小美" } })).status).toBe(403);
    const r = await call(sa, "POST", BASE, { a: { name: "王小明" }, b: { name: "李小美" } });
    expect(r.status).toBe(201);
    const c = (await r.json()) as Couple;
    expect(c).toMatchObject({ display: "王小明&李小美", first: "a", source: "manual", short_name: null });
    expect(value(m, "upline_platinum")).toBe("王小明&李小美");
    expect(value(m, "upline_diamond")).toBe("王小明&李小美");
    expect(value(m, "after_meeting_group")).toBe("王小明"); // 會後會不強制
    // the same person again (full width / spaces ignored) → 409
    const dup = await call(sa, "POST", BASE, { a: { name: " 王小明" }, b: { name: "某人" } });
    expect(dup.status).toBe(409);
    expect(await errOf(dup)).toMatchObject({ code: "already_in_couple", details: { who: "a", couple_id: c.couple_id } });
    // too long without a short name
    const long = await call(sa, "POST", BASE, { a: { name: "甲".repeat(30) }, b: { name: "乙".repeat(30) } });
    expect(long.status).toBe(422);
    expect((await errOf(long)).details).toMatchObject({ field_key: "short_name", reason: "display_too_long" });
    // list and search
    const list = (await (await call(sa, "GET", `${BASE}?q=小美`)).json()) as { items: Couple[]; next_cursor: string | null };
    expect(list.items.map((x) => x.display)).toEqual(["王小明&李小美"]);
  });

  it("member and helper writes store the display; 會後會 keeps a single name unless the display is chosen", async () => {
    const saId = await person("sa", "超管", ["super_admin"]);
    const sa = await token(saId);
    await call(sa, "POST", BASE, { a: { name: "王小明" }, b: { name: "李小美" }, first: "b" });
    const m = await person("m", "會員");
    const t = await token(m);
    const put = (k: string, v: string) => call(t, "PUT", `/v1/me/amway/fields/${k}`, { value: v });
    expect(((await (await put("upline_platinum", "王小明")).json()) as { value: string }).value).toBe("李小美&王小明");
    expect(((await (await put("upline_diamond", "　李小美 ")).json()) as { value: string }).value).toBe("李小美&王小明"); // 全形空白也算同一個名字
    await put("after_meeting_group", "王小明");
    expect(value(m, "after_meeting_group")).toBe("王小明");
    await put("after_meeting_group", "李小美&王小明");
    expect(value(m, "after_meeting_group")).toBe("李小美&王小明");
    // 窗口代改（PUT eligibility/members/{id}/profile）
    const r = await call(sa, "PUT", `/v1/eligibility/members/${m}/profile`, { upline_diamond: "李小美" });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { fields: Record<string, string> }).fields.upline_diamond).toBe("李小美&王小明");
    expect(value(m, "upline_diamond")).toBe("李小美&王小明");
  });

  it("changing the display rewrites saved values; the old display still converts; deleting keeps values", async () => {
    const sa = await token(await person("sa", "超管", ["super_admin"]));
    const c = (await (await call(sa, "POST", BASE, { a: { name: "王小明" }, b: { name: "李小美" } })).json()) as Couple;
    const m = await person("m", "會員");
    setValue(m, "upline_platinum", "王小明&李小美");
    setValue(m, "after_meeting_group", "王小明&李小美");
    setValue(m, "upline_diamond", "王小明");
    const p = await call(sa, "PATCH", `${BASE}/${c.couple_id}`, { short_name: "阿明&小美" });
    expect(((await p.json()) as Couple).display).toBe("阿明&小美");
    expect(value(m, "upline_platinum")).toBe("阿明&小美");
    expect(value(m, "after_meeting_group")).toBe("阿明&小美");
    expect(value(m, "upline_diamond")).toBe("王小明"); // single name, untouched by a display change
    // the old display typed later still converts
    const t = await token(m);
    await call(t, "PUT", "/v1/me/amway/fields/after_meeting_group", { value: "王小明&李小美" });
    expect(value(m, "after_meeting_group")).toBe("阿明&小美");
    // back to 甲&乙, order swapped
    expect(((await (await call(sa, "PATCH", `${BASE}/${c.couple_id}`, { short_name: null, first: "b" })).json()) as Couple).display).toBe("李小美&王小明");
    expect(value(m, "upline_platinum")).toBe("李小美&王小明");
    // resolve with the service token
    const svc = await serviceToken();
    expect(await (await call(svc, "GET", `/v1/couples/resolve?name=${encodeURIComponent("王小明")}`)).json()).toEqual({ display: "李小美&王小明", label: "李小美&王小明", rank_mode: "shared" });
    expect((await call(svc, "GET", `/v1/couples/resolve?name=${encodeURIComponent("路人")}`)).status).toBe(404);
    expect((await call(t, "GET", `/v1/couples/resolve?name=x`)).status).toBe(401);
    // delete: values stay, new input no longer converts
    expect((await call(sa, "DELETE", `${BASE}/${c.couple_id}`)).status).toBe(200);
    expect(value(m, "upline_platinum")).toBe("李小美&王小明");
    await call(t, "PUT", "/v1/me/amway/fields/upline_platinum", { value: "王小明" });
    expect(value(m, "upline_platinum")).toBe("王小明");
  });

  it("suggestions follow couple=force / optional; field-definitions name the mode", async () => {
    const sa = await token(await person("sa", "超管", ["super_admin"]));
    await call(sa, "POST", BASE, { a: { name: "王小明" }, b: { name: "李小美" } });
    db.raw.prepare("INSERT INTO vocab_terms (pool, norm, term, uses, hglobal, created_at, updated_at) VALUES ('upline_platinum', '王小明', '王小明', 3, 0, 'x', 'x')").run();
    const t = await token(await person("m", "會員"));
    const sug = async (mode: string) => ((await (await call(t, "GET", `/v1/vocab/suggestions?pool=upline_platinum&q=${encodeURIComponent("小明")}${mode}`)).json()) as { suggestions: string[] }).suggestions;
    expect(await sug("&couple=force")).toEqual(["王小明&李小美"]);
    expect(await sug("&couple=optional")).toEqual(["王小明", "王小明&李小美"]);
    expect(await sug("")).toEqual(["王小明", "王小明&李小美"]);
    const defs = (await (await call(t, "GET", "/v1/amway/field-definitions")).json()) as { fields: { key: string; couple_mode?: string }[] };
    const mode = Object.fromEntries(defs.fields.map((f) => [f.key, f.couple_mode ?? null]));
    expect(mode).toMatchObject({ upline_platinum: "force", upline_diamond: "force", after_meeting_group: "optional", rank: null });
  });

  it("a spouse binding joins the list (also bindings made before), and deleting it unbinds", async () => {
    const sa = await token(await person("sa", "超管", ["super_admin"]));
    const x = await person("x", "張大同");
    const y = await person("y", "陳美玲");
    const m = await person("m", "會員");
    setValue(m, "upline_platinum", "陳美玲");
    // bound before the list existed → the backfill adds it
    await bindSpouses(db, { initiatorId: x, partnerId: y, shared: [{ country: "TW", number: "1234567" }], appId: null, requestId: "r", now });
    expect(await backfillCouples(db, now)).toBe(1);
    expect(await backfillCouples(db, now)).toBe(0);
    expect(value(m, "upline_platinum")).toBe("張大同&陳美玲");
    const list = (await (await call(sa, "GET", BASE)).json()) as { items: Couple[] };
    expect(list.items[0]).toMatchObject({ display: "張大同&陳美玲", source: "member_number", a: { name: "張大同", member_id: x } });
    // deleting a member_number couple is the spouse unbinding
    const d = await call(sa, "DELETE", `${BASE}/${list.items[0]!.couple_id}`);
    expect(await d.json()).toEqual({ deleted: true, unbound: true });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM spouse_members").get()).toEqual({ n: 0 });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM couples").get()).toEqual({ n: 0 });
    const audits = db.raw.prepare("SELECT action FROM audit_log WHERE action LIKE 'couple.%' ORDER BY rowid").all() as { action: string }[];
    expect(audits.map((a) => a.action)).toEqual(["couple.create", "couple.values_rewritten", "couple.delete"]);
  });

  it("a couple's rank is always the same (ADR 0055)", async () => {
    const saId = await person("sa", "超管", ["super_admin"]);
    const sa = await token(saId);
    const ladder = (db.raw.prepare("SELECT value, label FROM amway_options WHERE field_key = 'rank' AND active = 1 ORDER BY sort_order").all() as { value: string; label: string }[]).filter((o) => o.value !== "none");
    const low = ladder[2]!.value;
    const high = ladder[6]!.value;
    const x = await person("x", "張大同");
    const y = await person("y", "陳美玲");
    setValue(x, "rank", low);
    setValue(y, "rank", high);
    // different ranks → 409 award_mismatch with both ranks; then the 超級管理員 picks
    const body = { a: { member_id: x }, b: { member_id: y } };
    const mis = await call(sa, "POST", BASE, body);
    expect(mis.status).toBe(409);
    const e = await errOf(mis);
    expect(e.code).toBe("award_mismatch");
    expect(e.details?.members).toEqual([{ member_id: x, rank: low, rank_label: ladder[2]!.label }, { member_id: y, rank: high, rank_label: ladder[6]!.label }]);
    const ok = await call(sa, "POST", BASE, { ...body, award: "higher" });
    expect(ok.status).toBe(201);
    const couple = (await ok.json()) as Couple & { rank: string };
    expect(couple.rank).toBe(high);
    expect([value(x, "rank"), value(y, "rank")]).toEqual([high, high]);
    // one changed (helper edit) → both, in one go; the response names everyone changed; the spouse is told
    const r = await call(sa, "PUT", `/v1/eligibility/members/${x}/profile`, { rank: low });
    expect(((await r.json()) as { updated_members: string[] }).updated_members.sort()).toEqual([x, y].sort());
    expect([value(x, "rank"), value(y, "rank")]).toEqual([low, low]);
    const note = db.raw.prepare("SELECT payload FROM notifications WHERE member_id = ? AND kind = 'amway.rank.synced' ORDER BY rowid DESC").get(y) as { payload: string };
    expect(JSON.parse(note.payload)).toEqual({ rank: low });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'amway.rank.couple_sync' AND target_id = ?").get(y)).toEqual({ n: 2 }); // once when the couple was made, once now
    // the member's own data and the helper data say who the rank is shared with
    const mine = (await (await call(await token(y), "GET", "/v1/me/amway")).json()) as { award_synced_with: string | null };
    expect(mine.award_synced_with).toBe(x);
    // a review approved for one closes the spouse's waiting request as 已同步 and applies to both
    const ins = db.raw.prepare("INSERT INTO amway_review_requests (id, member_id, field_key, requested_value, status, created_at) VALUES (?, ?, 'rank', ?, 'pending', 'x')");
    ins.run("r1", x, JSON.stringify(high));
    ins.run("r2", y, JSON.stringify(high));
    const d = await decideReview(db, "r1", "approve", saId, { appId: "learn", requestId: "q", now });
    expect(d?.updated_members.sort()).toEqual([x, y].sort());
    expect([value(x, "rank"), value(y, "rank")]).toEqual([high, high]);
    expect(db.raw.prepare("SELECT status, close_reason FROM amway_review_requests WHERE id = 'r2'").get()).toEqual({ status: "superseded", close_reason: "couple_synced" });
    // unbinding: each keeps the rank, then they go separate ways
    await call(sa, "DELETE", `${BASE}/${couple.couple_id}`);
    await call(sa, "PUT", `/v1/eligibility/members/${x}/profile`, { rank: low });
    expect([value(x, "rank"), value(y, "rank")]).toEqual([low, high]);
  });

  it("a spouse without an account: the couple keeps the rank and gives it on linking", async () => {
    const sa = await token(await person("sa", "超管", ["super_admin"]));
    const ladder = (db.raw.prepare("SELECT value FROM amway_options WHERE field_key = 'rank' AND active = 1 AND value != 'none' ORDER BY sort_order").all() as { value: string }[]).map((o) => o.value);
    const x = await person("x", "張大同");
    setValue(x, "rank", ladder[3]!);
    const c = (await (await call(sa, "POST", BASE, { a: { member_id: x }, b: { name: "陳美玲" } })).json()) as Couple & { rank: string };
    expect(c.rank).toBe(ladder[3]);
    await call(sa, "PUT", `/v1/eligibility/members/${x}/profile`, { rank: ladder[5] });
    const y = await person("y", "陳美玲");
    const p = await call(sa, "PATCH", `${BASE}/${c.couple_id}`, { b: { member_id: y } });
    expect(p.status).toBe(200);
    expect(((await p.json()) as Couple & { rank: string }).rank).toBe(ladder[5]);
    expect(value(y, "rank")).toBe(ladder[5]);
    const list = (await (await call(sa, "GET", BASE)).json()) as { items: Couple[] };
    expect(list.items[0]!.b.member_id).toBe(y);
  });

  it("a spouse changed along gets member.rank_synced (and member.profile_changed) at their Apps (ADR 0056)", async () => {
    const sa = await token(await person("sa", "超管", ["super_admin"]));
    const ladder = (db.raw.prepare("SELECT value FROM amway_options WHERE field_key = 'rank' AND active = 1 AND value != 'none' ORDER BY sort_order").all() as { value: string }[]).map((o) => o.value);
    const x = await person("x", "張大同");
    const y = await person("y", "陳美玲");
    setValue(x, "rank", ladder[2]!);
    setValue(y, "rank", ladder[2]!);
    db.raw.prepare("INSERT INTO app_webhooks (app_id, url, secret_version, enabled, created_at, updated_at) VALUES ('learn', 'https://learn.example.com/hook', 1, 1, 'x', 'x')").run();
    for (const m of [x, y]) db.raw.prepare("INSERT INTO member_apps (member_id, app_id, first_seen_at, last_seen_at) VALUES (?, 'learn', 'x', 'x')").run(m);
    expect((await call(sa, "POST", BASE, { a: { member_id: x }, b: { member_id: y } })).status).toBe(201);
    // the member's own write (no review for this test value) changes both
    expect((await call(sa, "PUT", `/v1/eligibility/members/${x}/profile`, { rank: ladder[4]! })).status).toBe(200);
    const events = db.raw.prepare("SELECT member_id, type, fields FROM webhook_events WHERE app_id = 'learn' ORDER BY rowid").all() as { member_id: string; type: string; fields: string | null }[];
    expect(events.filter((e) => e.member_id === y).map((e) => [e.type, e.fields])).toEqual([
      ["member.profile_changed", '["rank"]'],
      ["member.rank_synced", '["rank"]'],
    ]);
    expect(events.some((e) => e.member_id === x && e.type === "member.rank_synced")).toBe(false); // only the one changed along
  });

  it("central's back office has the same couple list (管理夫妻名單) and name suggestions", async () => {
    const saId = await person("sa", "超管", ["super_admin"]);
    const secId = await person("sec", "秘書", ["secretary"]);
    const cookie = async (id: string) => (await createSession(db, id, now)).token;
    const office = async (id: string, method: string, path: string, body?: unknown) =>
      app.request(path, { method, headers: { cookie: `__Host-hgid_session=${await cookie(id)}`, ...(method !== "GET" ? { origin: ISSUER } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined }, env);
    expect((await office(secId, "GET", "/v1/admin/couples")).status).toBe(403);
    const x = await person("x", "王小明");
    const made = await office(saId, "POST", "/v1/admin/couples", { a: { member_id: x }, b: { name: "李小美" } });
    expect(made.status).toBe(201);
    const c = (await made.json()) as Couple;
    expect(c.display).toBe("王小明&李小美");
    expect(db.raw.prepare("SELECT actor_id, app_id FROM audit_log WHERE action = 'couple.create' ORDER BY rowid DESC").get()).toEqual({ actor_id: saId, app_id: null });
    const list = (await (await office(saId, "GET", "/v1/admin/couples?q=小美")).json()) as { items: Couple[] };
    expect(list.items.map((i) => i.couple_id)).toEqual([c.couple_id]);
    // suggestions: the member (linked, already in a couple) and the unregistered name on the list
    const z = await person("z", "王小華");
    const sug = (await (await office(saId, "GET", "/v1/admin/couples/people?q=" + encodeURIComponent("王小"))).json()) as { items: { name: string; member_id: string | null; kind: string; source_label: string; couple: { display: string } | null }[] };
    expect(sug.items.find((i) => i.member_id === x)).toMatchObject({ kind: "member", source_label: "會員", couple: { display: "王小明&李小美" } });
    expect(sug.items.find((i) => i.member_id === z)).toMatchObject({ kind: "member", couple: null });
    const guests = (await (await call(await token(saId), "GET", `${BASE}/people?q=` + encodeURIComponent("小美"))).json()) as { items: { name: string; kind: string; source: string; couple: { display: string } | null }[] };
    expect(guests.items).toEqual([expect.objectContaining({ name: "李小美", kind: "guest", source: "central", couple: expect.objectContaining({ display: "王小明&李小美" }) })]);
    expect((await call(await token(z), "GET", `${BASE}/people?q=a`)).status).toBe(403);
    // deleting from the back office
    expect((await office(saId, "DELETE", `/v1/admin/couples/${c.couple_id}`)).status).toBe(200);
  });

  it("names an App keeps itself (not registered) come from its people URL with the shared bridge key, never stored", async () => {
    await person("x", "王小明");
    db.raw.prepare("INSERT INTO app_people_sources (app_id, url, updated_at, updated_by) VALUES ('learn', 'https://learn.example.com/people', 'x', 'x')").run();
    db.raw.prepare("INSERT INTO couples (id, a_name, a_member_id, b_name, b_member_id, first, short_name, display, search, source, binding_id, created_at, updated_at) VALUES ('c1', '甲', NULL, '王小芳', NULL, 'a', NULL, '甲&王小芳', 'x', 'manual', NULL, 'x', 'x')").run();
    const withKey = { ...env, WEBHOOK_SIGNING_KEY: "k".repeat(40) } as Env;
    const secret = await deriveBridgeSecret(withKey.WEBHOOK_SIGNING_KEY!, 1);
    const seen: { url: string; auth: string | null }[] = [];
    const fetcher = (async (url: string, init?: RequestInit) => {
      seen.push({ url, auth: new Headers(init?.headers).get("authorization") });
      return new Response(JSON.stringify({ items: [{ name: "王小芳", note: "上台者" }, { name: "王大同", note: "上台者" }, { name: 5 }] }), { headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const nick = await person("n", "Amy");
    db.raw.prepare("INSERT INTO profile_field_values (member_id, field_key, value, updated_at) VALUES (?, 'legal_name', ?, 'x')").run(nick, JSON.stringify("林美君"));
    const full = await suggestPeople(db, withKey, "美君", now, (async () => new Response("{}")) as unknown as typeof fetch);
    expect(full.find((i) => i.member_id === nick)).toMatchObject({ name: "林美君", note: "暱稱 Amy" }); // 全名，不是暱稱
    const items = await suggestPeople(db, withKey, "王", now, fetcher);
    expect(seen).toEqual([{ url: "https://learn.example.com/people?q=%E7%8E%8B&limit=10", auth: `Bearer ${secret}` }]);
    expect(items.map((i) => [i.name, i.kind, i.source])).toEqual([
      ["王小明", "member", "central"],
      ["王小芳", "guest", "central"], // on the couple list: listed once, from central
      ["王大同", "guest", "learn"],
    ]);
    expect(items.find((i) => i.name === "王大同")).toMatchObject({ source_label: expect.any(String), note: "上台者", couple: null });
    // an App that fails is left out, the rest still comes back
    const broken = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
    expect((await suggestPeople(db, withKey, "王", now, broken)).map((i) => i.name)).toEqual(["王小明", "王小芳"]);
  });

  it("the shared rank (共同獎銜) can be set or changed at any time", async () => {
    const sa = await token(await person("sa", "超管", ["super_admin"]));
    const ladder = (db.raw.prepare("SELECT value FROM amway_options WHERE field_key = 'rank' AND active = 1 AND value != 'none' ORDER BY sort_order").all() as { value: string }[]).map((o) => o.value);
    const x = await person("x", "張大同");
    setValue(x, "rank", ladder[2]!);
    const c = (await (await call(sa, "POST", BASE, { a: { member_id: x }, b: { name: "陳美玲" } })).json()) as Couple & { rank: string | null };
    expect(c.rank).toBe(ladder[2]);
    const r = await call(sa, "PATCH", `${BASE}/${c.couple_id}`, { award: ladder[5]! });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { rank: string }).rank).toBe(ladder[5]);
    expect(value(x, "rank")).toBe(ladder[5]);
    expect((await call(sa, "PATCH", `${BASE}/${c.couple_id}`, { award: "nope" })).status).toBe(422);
  });

  it("each person has an own shown name (顯示名稱); the display joins them with &", async () => {
    const sa = await token(await person("sa", "超管", ["super_admin"]));
    const x = await person("x", "Ruby呂素如");
    const m = await person("m", "會員");
    setValue(m, "upline_platinum", "Ruby呂素如&陳維德");
    const made = await call(sa, "POST", BASE, { a: { member_id: x }, b: { name: "陳維德", short: "維德" } });
    expect(made.status).toBe(201);
    const c = (await made.json()) as Couple & { a: { short: string | null }; b: { short: string | null } };
    expect(c.display).toBe("Ruby呂素如&維德");
    expect(c.b.short).toBe("維德");
    // a registered member's name is theirs, but the shown name can be set; the saved 上手 value follows
    const r = await call(sa, "PATCH", `${BASE}/${c.couple_id}`, { a: { short: "Ruby" }, first: "b" });
    expect(((await r.json()) as Couple).display).toBe("維德&Ruby");
    expect(value(m, "upline_platinum")).toBe("Ruby呂素如&陳維德"); // was not the old display: single names / other text stay
    setValue(m, "upline_diamond", "維德&Ruby");
    const back = await call(sa, "PATCH", `${BASE}/${c.couple_id}`, { b: { short: null } });
    expect(((await back.json()) as Couple).display).toBe("陳維德&Ruby");
    expect(value(m, "upline_diamond")).toBe("陳維德&Ruby");
    expect((await call(sa, "PATCH", `${BASE}/${c.couple_id}`, { a: { short: "很".repeat(51) } })).status).toBe(422);
  });
  it("各自維持獎銜 (ADR 0057): ranks stay separate, the label shows each in brackets, and each can be set here", async () => {
    const sa = await token(await person("sa", "超管", ["super_admin"]));
    const ladder = (db.raw.prepare("SELECT value, label FROM amway_options WHERE field_key = 'rank' AND active = 1 AND value != 'none' ORDER BY sort_order").all() as { value: string; label: string }[]);
    const [L, H, T] = [ladder[2]!, ladder[6]!, ladder[4]!];
    const x = await person("x", "張大同");
    const y = await person("y", "會員乙");
    setValue(x, "rank", L.value);
    setValue(y, "rank", H.value);
    db.raw.prepare("UPDATE amway_field_values SET value_approved = 1 WHERE field_key = 'rank'").run();
    type V = Couple & { rank_mode: string; label: string; rank: string | null; a: { rank: string | null; rank_label: string | null }; b: { rank: string | null; rank_label: string | null } };
    // a shared couple cannot take a per-person rank
    expect((await errOf(await call(sa, "POST", BASE, { a: { member_id: x }, b: { name: "陳美玲", rank: H.value } }))).details?.reason).toBe("shared_mode");
    const made = await call(sa, "POST", BASE, { a: { member_id: x }, b: { name: "陳美玲", rank: H.value }, rank_mode: "separate" });
    expect(made.status).toBe(201);
    const c = (await made.json()) as V;
    expect(c).toMatchObject({ rank_mode: "separate", display: "張大同&陳美玲", label: `張大同（${L.label}）&陳美玲（${H.label}）`, rank: null, a: { rank: L.value }, b: { rank: H.value, rank_label: H.label } });
    // the member's rank is theirs alone now: nothing follows, no sync
    expect((await call(sa, "PUT", `/v1/eligibility/members/${x}/profile`, { rank: T.value })).status).toBe(200);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'amway.rank.synced'").get()).toEqual({ n: 0 });
    expect(((await (await call(await token(x), "GET", "/v1/me/amway")).json()) as { award_synced_with: string | null }).award_synced_with).toBeNull();
    // the back office sets each one: a member's own rank changes right away (only theirs)
    const p = await call(sa, "PATCH", `${BASE}/${c.couple_id}`, { a: { rank: L.value }, b: { rank: T.value } });
    expect(((await p.json()) as V).label).toBe(`張大同（${L.label}）&陳美玲（${T.label}）`);
    expect(value(x, "rank")).toBe(L.value);
    // separate → shared: they differ, so pick one; then both have it
    expect((await errOf(await call(sa, "PATCH", `${BASE}/${c.couple_id}`, { rank_mode: "shared" }))).code).toBe("award_mismatch");
    const sh = (await (await call(sa, "PATCH", `${BASE}/${c.couple_id}`, { rank_mode: "shared", award: "higher" })).json()) as V;
    expect(sh).toMatchObject({ rank_mode: "shared", rank: T.value, label: "張大同&陳美玲" });
    expect(value(x, "rank")).toBe(T.value);
    // shared → separate: the one not registered keeps the shared rank
    const sp = (await (await call(sa, "PATCH", `${BASE}/${c.couple_id}`, { rank_mode: "separate" })).json()) as V;
    expect(sp.b.rank).toBe(T.value);
    expect(db.raw.prepare("SELECT action FROM audit_log WHERE action = 'couple.rank_mode'").all()).toHaveLength(3);
    // resolve gives the label too
    expect(await (await call(await serviceToken(), "GET", `/v1/couples/resolve?name=${encodeURIComponent("張大同")}`)).json()).toEqual({ display: "張大同&陳美玲", label: `張大同（${T.label}）&陳美玲（${T.label}）`, rank_mode: "separate" });
    void y;
  });

  it("a member binding a spouse chooses 共用 or 各自維持, and can change it later", async () => {
    const ladder = (db.raw.prepare("SELECT value FROM amway_options WHERE field_key = 'rank' AND active = 1 AND value != 'none' ORDER BY sort_order").all() as { value: string }[]).map((o) => o.value);
    const x = await person("x", "張大同");
    const y = await person("y", "陳美玲");
    setValue(x, "rank", ladder[2]!);
    setValue(y, "rank", ladder[6]!);
    await bindSpouses(db, { initiatorId: x, partnerId: y, shared: [{ country: "TW", number: "1234567" }], appId: null, requestId: "r", now, rankMode: "separate" });
    expect(await backfillCouples(db, now)).toBe(1);
    expect(db.raw.prepare("SELECT rank_mode, rank FROM couples").get()).toEqual({ rank_mode: "separate", rank: null });
    const tx = await token(x);
    // separate: changing one leaves the other alone
    expect((await call(tx, "PUT", "/v1/me/amway/fields/rank", { value: ladder[3] })).status).toBeLessThan(300);
    expect(value(y, "rank")).toBe(ladder[6]);
    expect(((await (await call(tx, "GET", "/v1/me/spouse")).json()) as { spouse: { rank_mode: string } }).spouse.rank_mode).toBe("separate");
    // later they choose to share: the higher one is taken by both
    const r = await call(tx, "PATCH", "/v1/me/spouse", { rank_mode: "shared" });
    expect(((await r.json()) as { spouse: { rank_mode: string } }).spouse.rank_mode).toBe("shared");
    expect([value(x, "rank"), value(y, "rank")]).toEqual([ladder[6], ladder[6]]);
    expect(db.raw.prepare("SELECT rank_mode, rank FROM couples").get()).toEqual({ rank_mode: "shared", rank: ladder[6] });
  });
});

