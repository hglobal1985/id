// 非會員人名簿（ADR 0058）：權限、新增修改、其他寫法自動換成正式名字、改名、夫妻連動、綁定會員、匯入、lookup。
import { describe, it, expect, beforeEach } from "vitest";
import { createApp } from "../src/app";
import { createTestD1, type TestD1 } from "./helpers/d1.mjs";
import { createSession, upsertMemberByGoogle } from "../src/db/identity";
import { clearAppCache } from "../src/db/apps";
import { importSigningKey, signJwt } from "../src/lib/jwt";
import { SERVICE_SCOPE } from "../src/db/service";
import { deleteAccount } from "../src/db/deletion";
import type { Env } from "../src/env";

const ISSUER = "https://id.test.example";
const SCOPE = "openid profile.read amway.read amway.write profile.spouse.write";
const jwk = await (async () => {
  const { privateKey } = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return JSON.stringify({ ...(await crypto.subtle.exportKey("jwk", privateKey)), kid: "people-test" });
})();
const key = await importSigningKey(jwk);

let db: TestD1;
let env: Env;
let app: ReturnType<typeof createApp>;
const now = new Date();
const BASE = "/v1/people";
const COUPLES = "/v1/eligibility/assist/couples";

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
const office = async (id: string, method: string, path: string, body?: unknown) =>
  app.request(
    path,
    { method, headers: { cookie: `__Host-hgid_session=${(await createSession(db, id, now)).token}`, ...(method !== "GET" ? { origin: ISSUER } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined },
    env,
  );
const value = (m: string, k: string) => {
  const r = db.raw.prepare("SELECT value FROM amway_field_values WHERE member_id = ? AND field_key = ?").get(m, k) as { value: string | null } | undefined;
  return r?.value ? JSON.parse(r.value) : null;
};
const setValue = (m: string, k: string, v: string) =>
  db.raw.prepare("INSERT OR REPLACE INTO amway_field_values (member_id, field_key, value, pending_value, status, value_approved, updated_at) VALUES (?, ?, ?, NULL, 'not_required', 0, 'x')").run(m, k, JSON.stringify(v));
const ladder = () => (db.raw.prepare("SELECT value, label FROM amway_options WHERE field_key = 'rank' AND active = 1 AND value != 'none' ORDER BY sort_order").all() as { value: string; label: string }[]);
type P = { person_id: string; display_name: string; aliases: string[]; legal_name: string | null; job_title: string[] | null; rank: string | null; rank_label: string | null; education_center: string | null; upline_platinum: string | null; join_date: string | null; non_amway: boolean; merged_into: string | null; source_app: string | null };
type Side = { name: string; member_id: string | null; person_id: string | null; rank?: string | null; rank_label?: string | null };
type Couple = { couple_id: string; display: string; label: string; rank_mode: string; a: Side; b: Side };
const errOf = async (r: Response) => ((await r.json()) as { error: { code: string; details?: Record<string, unknown> } }).error;

beforeEach(() => {
  db = createTestD1();
  env = { DB: db, ENVIRONMENT: "test", ISSUER, OIDC_SIGNING_JWK: jwk } as Env;
  app = createApp({ now: () => now });
  clearAppCache();
  db.raw.prepare("INSERT INTO oauth_clients (client_id, name, token_endpoint_auth_method, redirect_uris, allowed_scopes, status, created_at, updated_at) VALUES ('elearning','e','none','[]',?, 'active','x','x')").run(SCOPE);
});

describe("non-member people registry", () => {
  it("writes need 管理非會員人名簿 (超級管理員); reads also take an App's service token", async () => {
    const saId = await person("sa", "超管", ["super_admin"]);
    const sa = await token(saId);
    const m = await person("m", "會員");
    expect((await call(null, "GET", BASE)).status).toBe(401);
    const no = await call(await token(m), "POST", BASE, { display_name: "林史丹" });
    expect(no.status).toBe(403);
    expect(db.raw.prepare("SELECT result FROM audit_log WHERE action = 'person.create' AND actor_id = ?").get(m)).toEqual({ result: "denied" });
    const made = await call(sa, "POST", BASE, { display_name: "林史丹" });
    expect(made.status).toBe(201);
    const p = (await made.json()) as P;
    expect(p).toMatchObject({ display_name: "林史丹", aliases: [], source_app: "learn", merged_into: null });
    expect(db.raw.prepare("SELECT actor_id, app_id, result FROM audit_log WHERE action = 'person.create' AND result = 'success'").get()).toEqual({ actor_id: saId, app_id: "learn", result: "success" });
    const svc = await serviceToken();
    expect((await call(svc, "GET", BASE)).status).toBe(200);
    expect((await call(svc, "GET", `${BASE}/${p.person_id}`)).status).toBe(200);
    expect((await call(svc, "POST", `${BASE}/lookup`, { display_names: ["林史丹"] })).status).toBe(200);
    expect((await call(svc, "PUT", `${BASE}/${p.person_id}`, { legal_name: "x" })).status).toBe(401); // a service token never writes
    expect((await call(svc, "DELETE", `${BASE}/${p.person_id}`)).status).toBe(401);
    // central's back office: the same permission
    const secId = await person("sec", "秘書", ["secretary"]);
    expect((await office(secId, "GET", "/v1/admin/people")).status).toBe(403);
    const list = (await (await office(saId, "GET", "/v1/admin/people?q=" + encodeURIComponent("史丹"))).json()) as { people: P[] };
    expect(list.people.map((x) => x.person_id)).toEqual([p.person_id]);
    expect((await office(saId, "POST", "/v1/admin/people", { display_name: "陳大文" })).status).toBe(201);
    expect(db.raw.prepare("SELECT app_id FROM audit_log WHERE action = 'person.create' AND result = 'success' ORDER BY rowid DESC").get()).toEqual({ app_id: null });
  });

  it("keeps every basic-data field with the member's checks; names and other spellings are unique", async () => {
    const sa = await token(await person("sa", "超管", ["super_admin"]));
    const r = ladder();
    const made = await call(sa, "POST", BASE, {
      display_name: " 林史丹 ",
      aliases: "史丹利、Stanley, 史丹利",
      legal_name: "林思丹",
      job_title: "講師、主持人",
      rank: r[3]!.value,
      education_system: "寰宇",
      education_center: "南京 062",
      upline_platinum: "王小明",
      upline_diamond: "李大華",
      after_meeting_group: "不固定",
      join_date: "2015",
      non_amway: false,
    });
    expect(made.status).toBe(201);
    const p = (await made.json()) as P;
    expect(p).toMatchObject({ display_name: "林史丹", aliases: ["史丹利", "Stanley"], legal_name: "林思丹", job_title: ["講師", "主持人"], rank: r[3]!.value, rank_label: r[3]!.label, education_center: "南京 062", join_date: "2015", non_amway: false });
    // the same name, or an other spelling (full width / case ignored) → 409 with whose it is
    for (const body of [{ display_name: "林史丹" }, { display_name: "陳一", aliases: ["ｓｔａｎｌｅｙ"] }]) {
      const dup = await call(sa, "POST", BASE, body);
      expect(dup.status).toBe(409);
      expect(await errOf(dup)).toMatchObject({ code: "duplicate_name", details: { person_id: p.person_id } });
    }
    // checks: centre from the central vocabulary (or 無), rank on the ladder, year not in the future
    const bad = async (body: Record<string, unknown>) => (await errOf(await call(sa, "POST", BASE, { display_name: "測試", ...body }))).details?.field_key;
    expect(await bad({ education_center: "我自己的中心" })).toBe("education_center");
    expect(await bad({ rank: "not-a-rank" })).toBe("rank");
    expect(await bad({ join_date: String(new Date().getFullYear() + 1) })).toBe("join_date");
    expect(await bad({ join_date: "2015/01/01" })).toBe("join_date");
    expect((await call(sa, "POST", BASE, { legal_name: "沒有名字" })).status).toBe(422);
    expect((await call(sa, "POST", BASE, { display_name: "測試", education_center: "無", join_date: "2015-03-04", non_amway: true })).status).toBe(201);
    // change only what is sent; null clears
    const put = await call(sa, "PUT", `${BASE}/${p.person_id}`, { legal_name: null, job_title: ["講師"] });
    expect(put.status).toBe(200);
    expect(await put.json()).toMatchObject({ legal_name: null, job_title: ["講師"], education_center: "南京 062" });
    // delete for good
    expect((await call(sa, "DELETE", `${BASE}/${p.person_id}`)).status).toBe(200);
    expect((await call(sa, "GET", `${BASE}/${p.person_id}`)).status).toBe(404);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM people_keys WHERE person_id = ?").get(p.person_id)).toEqual({ n: 0 });
  });

  it("an other spelling saved or typed in an upline field becomes the person's name; renaming follows", async () => {
    const sa = await token(await person("sa", "超管", ["super_admin"]));
    const m = await person("m", "會員");
    setValue(m, "upline_platinum", "史丹利");
    setValue(m, "upline_diamond", "Stanley");
    const p = (await (await call(sa, "POST", BASE, { display_name: "林史丹", aliases: ["史丹利"] })).json()) as P;
    expect(value(m, "upline_platinum")).toBe("林史丹"); // saved values follow right away
    expect(value(m, "upline_diamond")).toBe("Stanley");
    // a new other spelling: saved values follow too
    await call(sa, "PUT", `${BASE}/${p.person_id}`, { aliases: ["史丹利", "Stanley"] });
    expect(value(m, "upline_diamond")).toBe("林史丹");
    // typing an other spelling later saves the name
    expect((await call(sa, "PUT", `/v1/eligibility/members/${m}/profile`, { upline_platinum: "STANLEY" })).status).toBe(200);
    expect(value(m, "upline_platinum")).toBe("林史丹");
    // another person's upline in the registry follows too
    const q = (await (await call(sa, "POST", BASE, { display_name: "陳小芬", upline_platinum: "史丹利" })).json()) as P;
    expect(q.upline_platinum).toBe("林史丹");
    // renaming: the old name becomes an other spelling and saved values become the new name
    const ren = await call(sa, "PUT", `${BASE}/${p.person_id}`, { display_name: "林思丹" });
    expect(ren.status).toBe(200);
    expect(((await ren.json()) as P).aliases).toEqual(["史丹利", "Stanley", "林史丹"]);
    expect([value(m, "upline_platinum"), value(m, "upline_diamond")]).toEqual(["林思丹", "林思丹"]);
    expect(((await (await call(sa, "GET", `${BASE}/${q.person_id}`)).json()) as P).upline_platinum).toBe("林思丹");
    // lookup by any spelling says whose it is
    const look = (await (await call(sa, "POST", `${BASE}/lookup`, { display_names: ["林史丹", "stanley", "無此人"] })).json()) as { people: P[]; matched_names: { name: string; person_id: string }[]; not_found: { display_names: string[] } };
    expect(look.people.map((x) => x.display_name)).toEqual(["林思丹"]);
    expect(look.matched_names).toEqual([
      { name: "林史丹", person_id: p.person_id },
      { name: "stanley", person_id: p.person_id },
    ]);
    expect(look.not_found.display_names).toEqual(["無此人"]);
  });

  it("couples link the unregistered person: by name or person_id; renames and separate ranks follow", async () => {
    const sa = await token(await person("sa", "超管", ["super_admin"]));
    const r = ladder();
    const x = await person("x", "張大同");
    setValue(x, "rank", r[2]!.value);
    db.raw.prepare("UPDATE amway_field_values SET value_approved = 1 WHERE member_id = ? AND field_key = 'rank'").run(x);
    const m = await person("m", "會員");
    // a couple made first, the person added later → linked by name
    const c1 = (await (await call(sa, "POST", COUPLES, { a: { member_id: x }, b: { name: "陳美玲" }, rank_mode: "separate" })).json()) as Couple;
    expect(c1.b.person_id).toBeNull();
    const p = (await (await call(sa, "POST", BASE, { display_name: "陳美玲", rank: r[4]!.value })).json()) as P;
    const list = async () => ((await (await call(sa, "GET", COUPLES)).json()) as { items: Couple[] }).items;
    const linked = (await list()).find((c) => c.couple_id === c1.couple_id)!;
    expect(linked.b).toMatchObject({ name: "陳美玲", member_id: null, person_id: p.person_id, rank: r[4]!.value });
    expect(linked.label).toBe(`張大同（${r[2]!.label}）&陳美玲（${r[4]!.label}）`);
    // the couple's editor sets the person's rank in the registry too
    expect((await call(sa, "PATCH", `${COUPLES}/${c1.couple_id}`, { b: { rank: r[5]!.value } })).status).toBe(200);
    expect(((await (await call(sa, "GET", `${BASE}/${p.person_id}`)).json()) as P).rank).toBe(r[5]!.value);
    // renaming the person renames the couple and its saved values
    setValue(m, "upline_platinum", "張大同&陳美玲");
    expect((await call(sa, "PUT", `${BASE}/${p.person_id}`, { display_name: "陳美鈴" })).status).toBe(200);
    expect((await list()).find((c) => c.couple_id === c1.couple_id)!.display).toBe("張大同&陳美鈴");
    expect(value(m, "upline_platinum")).toBe("張大同&陳美鈴");
    // a couple made with a person_id: the name defaults to the person's
    const q = (await (await call(sa, "POST", BASE, { display_name: "黃小蘭" })).json()) as P;
    const y = await person("y", "吳志明");
    const c2 = await call(sa, "POST", COUPLES, { a: { member_id: y }, b: { person_id: q.person_id } });
    expect(c2.status).toBe(201);
    expect(((await c2.json()) as Couple).b).toMatchObject({ name: "黃小蘭", person_id: q.person_id });
    expect((await errOf(await call(sa, "POST", COUPLES, { a: { name: "某人" }, b: { person_id: "nope" } }))).details).toMatchObject({ field_key: "b.person_id", reason: "not_found" });
    // the name suggestions show the registry (人名簿)
    const sug = (await (await call(sa, "GET", `${COUPLES}/people?q=` + encodeURIComponent("黃小"))).json()) as { items: { name: string; person_id: string | null; source_label: string }[] };
    expect(sug.items.find((i) => i.person_id === q.person_id)).toMatchObject({ name: "黃小蘭", source_label: "人名簿" });
    // deleting the person keeps the couple with the name only
    expect((await call(sa, "DELETE", `${BASE}/${q.person_id}`)).status).toBe(200);
    expect((await list()).find((c) => c.b.name === "黃小蘭")!.b.person_id).toBeNull();
  });

  it("binding to the member they became: one transaction, chosen fields taken, the couple relinked", async () => {
    const sa = await token(await person("sa", "超管", ["super_admin"]));
    const r = ladder();
    const x = await person("x", "張大同");
    const p = (await (await call(sa, "POST", BASE, { display_name: "陳美玲", aliases: ["美玲"], legal_name: "陳美玲", job_title: ["講師"], rank: r[3]!.value, education_center: "南京 062", join_date: "2015" })).json()) as P;
    const c = (await (await call(sa, "POST", COUPLES, { a: { member_id: x }, b: { person_id: p.person_id } })).json()) as Couple;
    const y = await person("y", "陳美玲本人");
    // a year only cannot become the member's 加入日期
    const year = await call(sa, "POST", `${BASE}/${p.person_id}/merge`, { member_id: y, take_from_person: ["join_date"] });
    expect(year.status).toBe(422);
    expect((await errOf(year)).details).toMatchObject({ reason: "year_only" });
    expect((await call(sa, "POST", `${BASE}/${p.person_id}/merge`, { member_id: "nobody", take_from_person: [] })).status).toBe(404);
    const ok = await call(sa, "POST", `${BASE}/${p.person_id}/merge`, { member_id: y, take_from_person: ["legal_name", "job_title", "education_center"] });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ person_id: p.person_id, member_id: y, taken: ["legal_name", "job_title", "education_center"] });
    expect(value(y, "education_center")).toBe("南京 062");
    const after = (await (await call(sa, "GET", `${BASE}/${p.person_id}`)).json()) as P;
    expect(after).toMatchObject({ display_name: "陳美玲", aliases: [], legal_name: null, job_title: null, rank: null, merged_into: y });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM people_keys WHERE person_id = ?").get(p.person_id)).toEqual({ n: 0 });
    const couple = ((await (await call(sa, "GET", COUPLES)).json()) as { items: Couple[] }).items.find((i) => i.couple_id === c.couple_id)!;
    expect(couple.b).toMatchObject({ member_id: y, person_id: null });
    // bound people are not listed (unless merged=1) and cannot be changed or bound again
    expect(((await (await call(sa, "GET", BASE)).json()) as { people: P[] }).people).toEqual([]);
    expect(((await (await call(sa, "GET", `${BASE}?merged=1`)).json()) as { people: P[] }).people).toHaveLength(1);
    expect((await call(sa, "PUT", `${BASE}/${p.person_id}`, { legal_name: "x" })).status).toBe(409);
    expect((await call(sa, "POST", `${BASE}/${p.person_id}/merge`, { member_id: y, take_from_person: [] })).status).toBe(409);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'person.merge' AND target_id = ?").get(p.person_id)).toEqual({ n: 1 });
    // deleting the member's account also removes the bound record
    expect(await deleteAccount(db, y, now, "r")).not.toBe("not_found");
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM people WHERE id = ?").get(p.person_id)).toEqual({ n: 0 });
  });

  it("imports many at once: new people added, a known name or spelling updated, bad items listed", async () => {
    const sa = await token(await person("sa", "超管", ["super_admin"]));
    const m = await person("m", "會員");
    setValue(m, "upline_diamond", "老王");
    const first = (await (await call(sa, "POST", BASE, { display_name: "王大明", job_title: ["講師"] })).json()) as P;
    const res = await call(sa, "POST", `${BASE}/import`, {
      items: [
        { display_name: "林史丹", aliases: ["史丹利"], job_title: "講師、主持人", join_date: "2012" },
        { display_name: "王大明", aliases: ["老王"], legal_name: "王大明" },
        { display_name: "壞資料", education_center: "不存在的中心" },
        { display_name: "多欄位", nickname: "x" },
      ],
    });
    expect(res.status).toBe(200);
    const out = (await res.json()) as { results: { index: number; person_id: string; created: boolean }[]; failed: { index: number; field_key: string; reason: string }[]; created: number; updated: number };
    expect(out).toMatchObject({ created: 1, updated: 1 });
    expect(out.results.map((x) => [x.index, x.created])).toEqual([
      [0, true],
      [1, false],
    ]);
    expect(out.results[1]!.person_id).toBe(first.person_id);
    expect(out.failed.map((f) => [f.index, f.field_key, f.reason])).toEqual([
      [2, "education_center", "not_in_vocabulary"],
      [3, "nickname", "unknown_field"],
    ]);
    const wang = (await (await call(sa, "GET", `${BASE}/${first.person_id}`)).json()) as P;
    expect(wang).toMatchObject({ aliases: ["老王"], legal_name: "王大明", job_title: ["講師"] }); // only what was sent changes
    expect(value(m, "upline_diamond")).toBe("王大明");
    // importing again by an other spelling updates the same person
    const again = (await (await call(sa, "POST", `${BASE}/import`, { items: [{ display_name: "史丹利", education_center: "南京 062" }] })).json()) as { results: { person_id: string; created: boolean }[] };
    expect(again.results[0]!.created).toBe(false);
    expect(((await (await call(sa, "GET", `${BASE}/${again.results[0]!.person_id}`)).json()) as P).education_center).toBe("南京 062");
    expect(db.raw.prepare("SELECT detail FROM audit_log WHERE action = 'person.import' ORDER BY rowid LIMIT 1").get()).toBeTruthy();
  });
});
