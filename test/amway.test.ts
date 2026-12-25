import { describe, it, expect, beforeEach } from "vitest";
import { createApp } from "../src/app";
import { createTestD1, type TestD1 } from "./helpers/d1.mjs";
import { createSession } from "../src/db/identity";
import { upsertMemberByGoogle } from "./helpers/legacy-member";
import { upsertMemberByGoogle as realUpsert } from "../src/db/identity";
import { issueTokens } from "../src/oidc/tokens";
import { defaultDeps } from "../src/deps";
import type { Env } from "../src/env";
import { decideReview, pendingReviews, staffAdjust } from "../src/db/amway";
import { getAmwayField, needsReview, systemKey, validateAmwayValue } from "../src/amway/fields";

const ISSUER = "https://id.test.example";
const ALL = "openid profile profile.read profile.basic.write profile.spouse.write amway.read amway.write";

const jwk = await (async () => {
  const { privateKey } = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  return JSON.stringify({ ...(await crypto.subtle.exportKey("jwk", privateKey)), kid: "amway-test" });
})();

let db: TestD1;
let env: Env;
let app: ReturnType<typeof createApp>;
interface M {
  id: string;
  token: string;
}
const ctx = () => ({ appId: null, requestId: "req", now: new Date() });

async function member(sub: string, name: string, scope = ALL): Promise<M> {
  const { member } = await upsertMemberByGoogle(db, { sub, emailVerified: true, name }, "TW", new Date(), "req");
  const { session } = await createSession(db, member.id, new Date());
  const t = await issueTokens(env, defaultDeps, ISSUER, { clientId: "elearning", memberId: member.id, sessionId: session.id, scope, authTime: Math.floor(Date.now() / 1000) });
  return { id: member.id, token: t.access_token };
}

beforeEach(() => {
  db = createTestD1();
  // 會員自己綁定夫妻已經關閉（ADR 0071）；這裡打開只為了測「綁定之後」的規則。
  env = { DB: db, ENVIRONMENT: "test", ISSUER, OIDC_SIGNING_JWK: jwk, SPOUSE_SELF_BINDING: "on" };
  app = createApp();
  db.raw.prepare("INSERT INTO oauth_clients (client_id, name, token_endpoint_auth_method, redirect_uris, allowed_scopes, status, created_at, updated_at) VALUES ('elearning','e','none','[]',?, 'active','x','x')").run(ALL);
  // Replace the migration-seeded rank ladder with a small fixture ladder.
  db.raw.prepare("DELETE FROM amway_options WHERE field_key = 'rank'").run();
  const opt = db.raw.prepare("INSERT INTO amway_options (field_key, value, label, sort_order) VALUES (?, ?, ?, ?)");
  opt.run("education_system", "sys_b", "其他體系B", 20);
  opt.run("education_center", "c_taipei", "台北中心", 10);
  opt.run("rank", "12a", "12%初階", 10);
  opt.run("rank", "12", "12%", 20);
  opt.run("rank", "15", "15%", 30);
  opt.run("upline_diamond", "d1", "某鑽石", 10);
});

const call = (m: M, method: string, path: string, body?: unknown) =>
  app.request(path, { method, headers: { authorization: `Bearer ${m.token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined }, env);

const enable = (m: M) => call(m, "PUT", "/v1/me/amway/enabled", { enabled: true });
const put = (m: M, key: string, value: unknown) => call(m, "PUT", `/v1/me/amway/fields/${key}`, { value });
type State = { enabled: boolean; fields: Record<string, { value: unknown; pending_value: unknown; status: string; visibility: string }> };
const me = async (m: M) => (await (await call(m, "GET", "/v1/me/amway")).json()) as State;

describe("definitions", () => {
  it("serves options from the database (rank in ladder order); free-text fields name their vocabulary; visible_when", async () => {
    const m = await member("g-a", "甲");
    const res = await call(m, "GET", "/v1/amway/field-definitions");
    expect(res.status).toBe(200);
    const d = (await res.json()) as { enabled_label: string; fields: { key: string; type: string; label: string; suggest?: string; options?: { value: string; label: string }[]; visible_when: unknown }[] };
    expect(d.enabled_label).toBe("我是Amway會員");
    const f = Object.fromEntries(d.fields.map((x) => [x.key, x]));
    expect(f.rank?.options?.map((o) => o.value)).toEqual(["12a", "12", "15"]);
    expect(f.education_system).toMatchObject({ type: "text", label: "直銷商培訓系統", suggest: "education_system" });
    expect(f.education_system?.options).toBeUndefined();
    expect(f.upline_diamond).toMatchObject({ type: "text", suggest: "upline_diamond" });
    expect(f.upline_crown_ambassador?.label).toBe("皇冠大使");
    expect(f.education_center).toMatchObject({ type: "text", label: "地區教育中心", suggest: "education_center", suggest_when_hglobal: true, visible_when: null });
    expect(Object.keys(f)).not.toContain("amway_id");
    expect(d.fields.map((x) => x.key).slice(0, 3)).toEqual(["rank", "education_system", "education_center"]); // 獎銜 > 系統 > 中心
  });

  it("the required rule: rank and system always, the center only while the system is 寰宇 (GET /v1/me/amway missing, same rule as the screen)", async () => {
    const { amwayMissing } = await import("../src/amway/fields");
    const base = { enabled: true, rank: false, system: false, hglobal: false, center: false, meetingGroup: true };
    expect(amwayMissing({ ...base, enabled: false })).toEqual([]);
    expect(amwayMissing(base)).toEqual(["rank", "education_system"]);
    expect(amwayMissing({ ...base, rank: true, system: true })).toEqual([]); // another system: the center is 無 on its own
    expect(amwayMissing({ ...base, rank: true, system: true, hglobal: true })).toEqual(["education_center"]);
    expect(amwayMissing({ ...base, rank: true, system: true, hglobal: true, center: true })).toEqual([]);
    expect(amwayMissing({ ...base, rank: true, system: true, meetingGroup: false })).toEqual(["after_meeting_group"]); // 會後會小組白金領導人 is always required
    const m = await member("g-miss", "甲");
    expect(((await me(m)) as unknown as { missing: string[] }).missing).toEqual([]); // switch off
    await enable(m);
    expect(((await me(m)) as unknown as { missing: string[] }).missing).toEqual(["rank", "education_system", "after_meeting_group"]);
    await put(m, "rank", "12");
    await put(m, "education_system", "寰宇");
    expect(((await me(m)) as unknown as { missing: string[] }).missing).toEqual(["education_center", "after_meeting_group"]);
    await put(m, "education_center", "無");
    expect(((await me(m)) as unknown as { missing: string[] }).missing).toEqual(["after_meeting_group"]);
    expect((await put(m, "after_meeting_group", "不固定")).status).toBe(200); // the special values count as filled in
    expect(((await me(m)) as unknown as { missing: string[] }).missing).toEqual([]);
  });

  it("there is no consent step any more", async () => {
    const m = await member("g-a", "甲");
    expect((await call(m, "GET", "/v1/amway/consent")).status).toBe(404);
  });

  it("needs amway.read / amway.write", async () => {
    const m = await member("g-a", "甲", "openid profile.read");
    expect((await call(m, "GET", "/v1/me/amway")).status).toBe(403);
    expect((await enable(m)).status).toBe(403);
  });
});

describe("join date (加入日期)", () => {
  it("is a date field: definitions say so, a full valid past date is saved, anything else is 422, GET returns it", async () => {
    const m = await member("g-j", "甲");
    await enable(m);
    const defs = (await (await call(m, "GET", "/v1/amway/field-definitions")).json()) as { fields: { key: string; type: string; options?: unknown; scope: string }[] };
    const d = defs.fields.find((f) => f.key === "join_date");
    expect(d).toMatchObject({ type: "date", scope: "amway.write" });
    expect(d).not.toHaveProperty("options");
    const ok = await put(m, "join_date", "2019-05-07");
    expect(ok.status).toBe(200);
    expect(((await me(m)) as unknown as { fields: { join_date: { value: unknown; status: string } } }).fields.join_date).toMatchObject({ value: "2019-05-07", status: "not_required" });
    for (const bad of ["2019-5-7", "2019--", "--", "2019-02-30", "1800-01-01", "2999-01-01", 20190507, { option: "x" }]) expect((await put(m, "join_date", bad)).status).toBe(422);
    expect((await put(m, "join_date", null)).status).toBe(200); // clear
    expect(((await me(m)) as unknown as { fields: { join_date: { value: unknown } } }).fields.join_date.value).toBeNull();
    // needs amway.write like every Amway field
    const ro = await member("g-k", "乙", "openid profile.read amway.read");
    expect((await put(ro, "join_date", "2019-05-07")).status).toBe(403);
  });
});

describe("會後會小組 and name suggestions for the upline fields", () => {
  const rankRow = (id: string, code: string, approved = 1) => db.raw.prepare("INSERT OR REPLACE INTO amway_field_values (member_id, field_key, value, pending_value, status, value_approved, updated_at) VALUES (?, 'rank', ?, NULL, 'approved', ?, 'x')").run(id, JSON.stringify(code), approved);
  const suggest = async (m: M, pool: string, q = "") => (await (await call(m, "GET", `/v1/vocab/suggestions?pool=${pool}&q=${encodeURIComponent(q)}`)).json()) as { suggestions: string[]; member_suggestions?: string[] };

  it("after_meeting_group follows the 上手白金 rules: text, related words, no review, public by default, read and write", async () => {
    const m = await member("g-a", "甲");
    await enable(m);
    const defs = (await (await call(m, "GET", "/v1/amway/field-definitions")).json()) as { fields: { key: string; label: string; type: string; suggest?: string; max_length?: number; scope: string; visibility: unknown }[] };
    const a = defs.fields.find((f) => f.key === "after_meeting_group");
    const p = defs.fields.find((f) => f.key === "upline_platinum");
    expect(a).toMatchObject({ label: "會後會小組白金領導人", type: "text", suggest: "upline_platinum", max_length: p?.max_length, scope: "amway.write", visibility: p?.visibility });
    expect((await put(m, "after_meeting_group", "星光小組")).status).toBe(200);
    const s = (await me(m)) as unknown as { fields: { after_meeting_group: { value: unknown; status: string; visibility: string } } };
    expect(s.fields.after_meeting_group).toMatchObject({ value: "星光小組", status: "not_required", visibility: "public" });
    expect((await suggest(m, "after_meeting_group", "星")).suggestions).toContain("星光小組"); // the former pool name still answers
    // 杜杜龍 2026-12-07: no pool of its own; the word joins 上手白金.
    expect((await suggest(m, "upline_platinum", "星")).suggestions).toContain("星光小組");
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM vocab_terms WHERE pool = 'after_meeting_group'").get()?.n).toBe(0);
    // 無 and 不固定 are choices: saved as they are, never remembered as related words
    expect((await put(m, "after_meeting_group", "不固定")).status).toBe(200);
    expect((await put(m, "after_meeting_group", "無")).status).toBe(200);
    expect((await suggest(m, "after_meeting_group", "不固定")).suggestions).not.toContain("不固定");
    expect(((await me(m)) as unknown as { fields: { after_meeting_group: { value: unknown } } }).fields.after_meeting_group.value).toBe("無");
    const sa = await member("g-sa", "管理");
    db.raw.prepare("INSERT INTO staff_roles (member_id, role, granted_at) VALUES (?, 'super_admin', 'x')").run(sa.id);
    expect((await call(sa, "GET", "/v1/vocab/suggestions?pool=upline_diamond&q=a")).status).toBe(200);
  });

  it("one upline name lives only in the highest pool (皇冠大使 > 上手鑽石 > 上手白金); lower fields still offer it", async () => {
    const m = await member("g-l", "乙");
    await enable(m);
    const pool = (p: string) => (db.raw.prepare("SELECT norm, uses FROM vocab_terms WHERE pool = ? ORDER BY norm").all(p) as { norm: string; uses: number }[]);
    expect((await put(m, "upline_platinum", "王大明")).status).toBe(200);
    expect(pool("upline_platinum").map((x) => x.norm)).toEqual(["王大明"]);
    // The same name typed as 上手鑽石 moves up, with its uses.
    expect((await put(m, "upline_diamond", "王大明")).status).toBe(200);
    expect(pool("upline_platinum")).toEqual([]);
    expect(pool("upline_diamond")).toEqual([{ norm: "王大明", uses: 2 }]);
    // Typed again as 上手白金 (or 會後會小組), it is counted in 上手鑽石 and does not come back to 上手白金.
    expect((await put(m, "upline_platinum", "王大明")).status).toBe(200);
    expect((await put(m, "after_meeting_group", "王大明")).status).toBe(200);
    expect(pool("upline_platinum")).toEqual([]);
    expect(pool("upline_diamond")).toEqual([{ norm: "王大明", uses: 4 }]);
    // The 上手白金 field still offers it (a diamond can be someone's 上手白金); the 上手鑽石 field does not offer plain 上手白金 names.
    expect((await put(m, "upline_platinum", "李小華")).status).toBe(200);
    expect((await suggest(m, "upline_platinum", "王")).suggestions).toContain("王大明");
    expect((await suggest(m, "upline_diamond", "李")).suggestions).not.toContain("李小華");
    // 皇冠大使 is the highest.
    expect((await put(m, "upline_crown_ambassador", "王大明")).status).toBe(200);
    expect(pool("upline_diamond")).toEqual([]);
    expect(pool("upline_crown_ambassador")).toEqual([{ norm: "王大明", uses: 5 }]);
  });

  it("上手白金 and 會後會小組 list members with an approved rank of 白金 or above; 上手鑽石 only 鑽石 or above", async () => {
    // Fixture ladder: add the rungs the rule looks up by label.
    const opt = db.raw.prepare("INSERT INTO amway_options (field_key, value, label, sort_order) VALUES ('rank', ?, ?, ?)");
    opt.run("platinum", "白金", 40); opt.run("emerald", "翡翠", 50); opt.run("diamond", "鑽石", 60); opt.run("crown", "皇冠", 70);
    const asker = await member("g-asker", "提問者");
    const pairs: [string, string, string][] = [["plat", "白金甲", "platinum"], ["emer", "翡翠乙", "emerald"], ["dia", "鑽石丙", "diamond"], ["crown", "皇冠丁", "crown"], ["low", "初階戊", "15"]];
    const people: Record<string, M> = {};
    for (const [sub, name, rank] of pairs) { people[sub] = await member("g-" + sub, name); await enable(people[sub]); rankRow(people[sub].id, rank); }
    // not qualifying: rank not approved, hidden rank, Amway off, disabled, the asker themselves
    const pending = await member("g-pend", "未審核"); await enable(pending); rankRow(pending.id, "crown", 0);
    const hidden = await member("g-hid", "隱藏獎銜", ALL + " profile.visibility.write"); await enable(hidden); rankRow(hidden.id, "crown");
    expect((await call(hidden, "PUT", "/v1/me/profile/visibility", { fields: { rank: "private" } })).status).toBe(200);
    const off = await member("g-off", "沒開Amway"); rankRow(off.id, "crown");
    const gone = await member("g-gone", "已停用"); await enable(gone); rankRow(gone.id, "crown"); db.raw.prepare("UPDATE members SET status = 'disabled' WHERE id = ?").run(gone.id);
    await enable(asker); rankRow(asker.id, "crown");
    const platinum = (await suggest(asker, "upline_platinum")).member_suggestions;
    expect(platinum).toEqual(["白金甲", "皇冠丁", "翡翠乙", "鑽石丙"].sort((a, b) => a.localeCompare(b, "zh-Hant")));
    expect((await suggest(asker, "after_meeting_group")).member_suggestions).toEqual(platinum);
    expect((await suggest(asker, "upline_diamond")).member_suggestions).toEqual(["皇冠丁", "鑽石丙"].sort((a, b) => a.localeCompare(b, "zh-Hant")));
    // typed characters narrow it; the merged list has the names first and the typed related words after
    await put(people.plat!, "upline_platinum", "白金老師");
    const r = await suggest(asker, "upline_platinum", "白金");
    expect(r.member_suggestions).toEqual(["白金甲"]);
    expect(r.suggestions).toEqual(["白金甲", "白金老師"]);
    // other pools have no member names
    expect(await suggest(asker, "job_title", "白")).not.toHaveProperty("member_suggestions");
  });
});

describe("enable switch", () => {
  it("turns on and off at once without any confirmation; disabling keeps the data and pauses writes", async () => {
    const m = await member("g-a", "甲");
    const res = await put(m, "referrer", "王小明");
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("amway_disabled");

    expect((await enable(m)).status).toBe(200);
    let s = await me(m);
    expect(s.enabled).toBe(true);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM consent_records").get()).toEqual({ n: 0 });

    expect((await put(m, "referrer", "王小明")).status).toBe(200);
    expect((await call(m, "PUT", "/v1/me/amway/enabled", { enabled: false })).status).toBe(200);
    s = await me(m);
    expect(s.enabled).toBe(false);
    expect(s.fields.referrer?.value).toBe("王小明");
    expect((await put(m, "referrer", "改")).status).toBe(403);
  });

  it("only the display name, the residence country and 生命靈數 are always public; every Amway field can be hidden at will (they start public, the crown ambassador starts hidden)", async () => {
    const m = await member("g-a", "甲", `${ALL} profile.visibility.write`);
    await enable(m);
    const s = await me(m);
    for (const k of ["education_system", "education_center", "rank", "referrer", "upline_platinum", "upline_diamond"]) expect(s.fields[k]?.visibility, k).toBe("public");
    expect(s.fields.upline_crown_ambassador?.visibility).toBe("private");
    for (const k of ["display_name", "country", "derived"]) {
      const res = await call(m, "PUT", "/v1/me/profile/visibility", { fields: { [k]: "private" } });
      expect(res.status, k).toBe(422);
      expect(((await res.json()) as { error: { details: { reason: string } } }).error.details.reason).toBe("always_public");
    }
    // The Amway fields have a switch.
    expect((await call(m, "PUT", "/v1/me/profile/visibility", { fields: { rank: "private", referrer: "private", upline_crown_ambassador: "public" } })).status).toBe(200);
    const after = await me(m);
    expect(after.fields.rank?.visibility).toBe("private");
    expect(after.fields.referrer?.visibility).toBe("private");
    expect(after.fields.upline_crown_ambassador?.visibility).toBe("public");
    const defs = (await (await call(m, "GET", "/v1/amway/field-definitions")).json()) as { fields: { key: string; visibility: { configurable: boolean; default: string } }[] };
    expect(defs.fields.find((f) => f.key === "rank")?.visibility).toEqual({ configurable: true, default: "public" });
    expect(defs.fields.find((f) => f.key === "upline_crown_ambassador")?.visibility).toEqual({ configurable: true, default: "private" });
    const pdefs = (await (await call(m, "GET", "/v1/profile/field-definitions")).json()) as { fields: { key: string; visibility: { configurable: boolean } }[] };
    expect(pdefs.fields.find((f) => f.key === "display_name")?.visibility.configurable).toBe(false);
    expect(pdefs.fields.find((f) => f.key === "country")?.visibility.configurable).toBe(false);
    expect(pdefs.fields.find((f) => f.key === "region")?.visibility.configurable).toBe(true);
    const p = (await (await call(m, "GET", "/v1/me/profile")).json()) as { derived: { visibility: string }; fields: { display_name: { visibility: string } } };
    expect(p.derived.visibility).toBe("public");
    expect(p.fields.display_name.visibility).toBe("public");
  });

  it("turning the switch off gives a random number (country + 0 + digits) that is then fixed for every later time; the 'recommended to change' note ends once the member changed it", async () => {
    const m = await member("g-a", "甲");
    const prof = async () => ((await (await call(m, "GET", "/v1/me/profile")).json()) as { fields: { member_number: { value: { country: string; number: string }[]; note?: string } } }).fields.member_number;
    expect((await prof()).note).toBe("隨機產生，不可修改");
    await enable(m);
    expect((await prof()).note).toBe("建議修改會員編號");
    expect(((await (await call(m, "GET", "/v1/me/profile")).json()) as { fields: { member_number: { customized: boolean } } }).fields.member_number.customized).toBe(false);
    // Changing it once ends the reminder for good, even after the switch goes off and on again.
    expect((await call(m, "PUT", "/v1/me/profile/fields/member_number", { value: [{ country: "TW", number: "9475831" }] })).status).toBe(200);
    expect((await prof()).note).toBeUndefined();
    expect(((await (await call(m, "GET", "/v1/me/profile")).json()) as { fields: { member_number: { customized: boolean } } }).fields.member_number.customized).toBe(true);
    const off = await call(m, "PUT", "/v1/me/amway/enabled", { enabled: false });
    const body = (await off.json()) as { enabled: boolean; member_number: { country: string; number: string }[] };
    expect(body.member_number).toHaveLength(1);
    expect(body.member_number[0]?.number).toMatch(/^TW0\d{6,9}$/);
    expect((await prof()).value).toEqual(body.member_number);
    expect((await prof()).note).toBe("隨機產生，不可修改");
    await enable(m);
    // 切回安麗會員：本人輸入過的編號自動還原（杜杜龍 2026-12-16，ADR 0067）
    expect((await prof()).value).toEqual([{ country: "TW", number: "9475831" }]);
    expect((await prof()).note).toBeUndefined();
    expect(((await (await call(m, "GET", "/v1/me/profile")).json()) as { fields: { member_number: { customized: boolean } } }).fields.member_number.customized).toBe(true);
    expect(JSON.parse(db.raw.prepare("SELECT detail FROM audit_log WHERE action = 'member_number.reset' ORDER BY rowid DESC LIMIT 1").get()?.detail as string)).toMatchObject({ restored: true });
    // Every time it is turned off the same fixed random number comes back (杜杜龍 2026-12-03).
    const again = (await (await call(m, "PUT", "/v1/me/amway/enabled", { enabled: false })).json()) as { member_number: { number: string }[] };
    expect(again.member_number[0]?.number).toBe(body.member_number[0]?.number);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'member_number.reset'").get()?.n).toBe(3);
  });

  it("a brand-new member is an Amway member from the start (fields shown by default); turning it off brings back the same number", async () => {
    const { member: created } = await realUpsert(db, { sub: "g-new", emailVerified: true, name: "新" }, "TW", new Date(), "req");
    expect(created.amway_enabled).toBe(1);
    const before = db.raw.prepare("SELECT country, number FROM member_numbers WHERE member_id = ?").get(created.id) as { country: string; number: string };
    const { session } = await createSession(db, created.id, new Date());
    const t = await issueTokens(env, defaultDeps, ISSUER, { clientId: "elearning", memberId: created.id, sessionId: session.id, scope: ALL, authTime: Math.floor(Date.now() / 1000) });
    const m = { id: created.id, token: t.access_token };
    const off = (await (await call(m, "PUT", "/v1/me/amway/enabled", { enabled: false })).json()) as { member_number: { country: string; number: string }[] };
    expect(off.member_number[0]).toEqual(before);
  });

  it("a couple bound by an Amway number is unbound when one turns the switch off", async () => {
    const a = await member("g-a", "甲");
    const b = await member("g-b", "乙");
    await enable(a);
    await enable(b);
db.raw.prepare("UPDATE member_numbers SET number = '2222222' WHERE member_id = ?").run(b.id); // b 自己輸入過的編號（系統自動編號不能拿來填，2026-12-15）
    const bNumber = db.raw.prepare("SELECT country, number FROM member_numbers WHERE member_id = ?").get(b.id);
    const dup = (await (await call(a, "PUT", "/v1/me/profile/fields/member_number", { value: [bNumber] })).json()) as { duplicate_candidates: { candidate_id: string }[] };
    expect((await call(a, "POST", "/v1/me/spouse", { candidate_id: dup.duplicate_candidates[0]?.candidate_id })).status).toBe(200);
    expect((await call(a, "PUT", "/v1/me/amway/enabled", { enabled: false })).status).toBe(200);
    expect(((await (await call(a, "GET", "/v1/me/spouse")).json()) as { spouse: unknown }).spouse).toBeNull();
    const na = db.raw.prepare("SELECT number FROM member_numbers WHERE member_id = ?").get(a.id)?.number as string;
    const nb = db.raw.prepare("SELECT number FROM member_numbers WHERE member_id = ?").get(b.id)?.number as string;
    expect(na).not.toBe(nb);
    expect(na).toMatch(/^TW0\d{6,9}$/);
  });
});

describe("fields and review", () => {
  it("non-reviewed fields apply at once; validation uses the option lists", async () => {
    const m = await member("g-a", "甲");
    await enable(m);
    let res = await put(m, "upline_diamond", "某鑽石");
    expect(((await res.json()) as { status: string }).status).toBe("not_required");
    res = await put(m, "upline_platinum", "  陳大華 ");
    expect(((await res.json()) as { value: unknown }).value).toBe("陳大華");
    // What members type is remembered as a related word, and an existing spelling wins.
    expect(db.raw.prepare("SELECT term, uses FROM vocab_terms WHERE pool = 'upline_platinum'").all()).toEqual([{ term: "陳大華", uses: 1 }]);
    for (const [k, v, reason] of [
      ["rank", "99", "not_an_option"],
      ["upline_platinum", { option: "other", custom_text: "x" }, "type"],
      ["referrer", "x".repeat(51), "too_long"],
    ] as [string, unknown, string][]) {
      res = await put(m, k, v);
      expect(res.status, k).toBe(422);
      expect(((await res.json()) as { error: { details: { reason: string } } }).error.details.reason).toBe(reason);
    }
    expect((await put(m, "amway_id", "1")).status).toBe(404);
  });

  it("choosing 寰宇 alone passes at once; the rank and an explicit center 無 go to head office, a real center sends both to that center's reviewers", async () => {
    const m = await member("g-a", "甲");
    await enable(m);
    let res = await put(m, "education_system", "寰宇");
    expect(await res.json()).toMatchObject({ value: "寰宇", pending_value: null, status: "not_required" });
    res = await put(m, "rank", "12"); // reviewed in every case (杜杜龍 2026-11-24); no real center: head office only
    expect(await res.json()).toMatchObject({ value: null, pending_value: "12", status: "pending" });
    res = await put(m, "education_center", "無"); // an explicit 無 under 寰宇 is reviewed by head office too
    expect(await res.json()).toMatchObject({ value: null, pending_value: "無", status: "pending" });
    expect((await pendingReviews(db)).map((r) => r.field_key).sort()).toEqual(["education_center", "rank"]);
    expect(db.raw.prepare("SELECT DISTINCT center_norm FROM amway_review_requests WHERE status = 'pending'").all()).toEqual([{ center_norm: null }]);

    res = await put(m, "education_center", "台北中心");
    expect(await res.json()).toMatchObject({ pending_value: "台北中心", status: "pending" });
    // the rank waiting at head office moves to the same center's reviewers
    expect((await pendingReviews(db)).map((r) => r.field_key).sort()).toEqual(["education_center", "rank"]);
    expect(db.raw.prepare("SELECT DISTINCT center_norm FROM amway_review_requests WHERE status = 'pending'").all()).toEqual([{ center_norm: "台北中心" }]);

    for (const r of await pendingReviews(db)) await decideReview(db, r.id, "approve", "staff-1", ctx());
    let s = await me(m);
    expect(s.fields.education_center).toMatchObject({ value: "台北中心", status: "approved", pending_value: null });
    expect(s.fields.rank).toMatchObject({ value: "12", status: "approved" });

    // Changing an approved rank: old value stays during review; rejection keeps the old value.
    res = await put(m, "rank", "15");
    expect(await res.json()).toMatchObject({ value: "12", pending_value: "15", status: "pending" });
    const [req] = await pendingReviews(db);
    await decideReview(db, req!.id, "reject", "staff-1", ctx());
    s = await me(m);
    expect(s.fields.rank).toMatchObject({ value: "12", pending_value: null, status: "rejected" });

    const kinds = db.raw.prepare("SELECT kind FROM notifications WHERE member_id = ? ORDER BY rowid").all(m.id).map((r) => r.kind);
    expect(kinds).toEqual(["amway.review.approved", "amway.review.approved", "amway.review.rejected"]);
  });

  it("leaving 寰宇 releases the center and the rank that were only waiting for review", async () => {
    const m = await member("g-a", "甲");
    await enable(m);
    await put(m, "education_system", "寰宇");
    await put(m, "education_center", "台北中心");
    expect((await pendingReviews(db)).map((r) => r.field_key)).toEqual(["education_center"]);
    await put(m, "education_system", "其他體系B");
    const s = await me(m);
    expect(s.fields.education_center).toMatchObject({ value: "台北中心", pending_value: null, status: "not_required" });
    expect(await pendingReviews(db)).toEqual([]);
  });

  it("other education systems: no review for the system and center, the rank goes to head office", async () => {
    const m = await member("g-a", "甲");
    await enable(m);
    expect(await (await put(m, "education_system", "其他體系B")).json()).toMatchObject({ status: "not_required", value: "其他體系B" });
    expect(await (await put(m, "education_center", "無")).json()).toMatchObject({ status: "not_required", value: "無" }); // automatic 無: never reviewed
    expect(await pendingReviews(db)).toEqual([]);
    // the rank is reviewed whatever the system is, by head office only (杜杜龍 2026-11-24)
    expect(await (await put(m, "rank", "15")).json()).toMatchObject({ status: "pending", value: null, pending_value: "15" });
    expect(db.raw.prepare("SELECT field_key, center_norm FROM amway_review_requests WHERE status = 'pending'").all()).toEqual([{ field_key: "rank", center_norm: null }]);
  });

  it("a custom system containing a 寰宇 center word is refused (422 use_hglobal_center); the word list is in the definitions", async () => {
    const m = await member("g-w", "丙");
    await enable(m);
    for (const word of ["飛登", "蓁分享", "有賢社", "聚冠"]) {
      const res = await put(m, "education_system", `我的${word}團隊`);
      expect(res.status).toBe(422);
      const e = ((await res.json()) as { error: { message: string; details: { reason: string } } }).error;
      expect(e.details.reason).toBe("use_hglobal_center");
      expect(e.message).toBe(`「${word}」屬於寰宇系統：請把「系統」改選「寰宇」，再從「中心」切換選擇。`);
    }
    expect((await put(m, "education_system", "其他體系B")).status).toBe(200);
    expect((await put(m, "education_center", "蓁分享")).status).not.toBe(500); // only the system field is checked
  });

  it("the rank is free (any order); the center can only be chosen while the system is 寰宇 (else 無, 422 center_requires_hglobal)", async () => {
    const m = await member("g-a", "甲");
    await enable(m);
    expect((await put(m, "rank", "12")).status).toBe(200); // no system, no center
    const res = await put(m, "education_center", "台北中心"); // no system yet
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: { details: { reason: string } } }).error.details.reason).toBe("center_requires_hglobal");
    await put(m, "education_system", "其他體系B");
    expect((await put(m, "education_center", "台北中心")).status).toBe(422); // another system
    expect(await (await put(m, "education_center", "無")).json()).toMatchObject({ value: "無", status: "not_required" });
    await put(m, "education_system", "寰宇");
    expect(await (await put(m, "education_center", "無")).json()).toMatchObject({ pending_value: "無", status: "pending" });
    expect((await pendingReviews(db)).map((r) => r.field_key).sort()).toEqual(["education_center", "rank"]);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM vocab_terms WHERE norm = '無'").get()?.n).toBe(0);
    // a real center later: the rank joins the review of that center (the explicit 無 request is replaced)
    await put(m, "education_center", "台北中心");
    expect((await pendingReviews(db)).map((r) => r.field_key).sort()).toEqual(["education_center", "rank"]);
  });

  it("a rank changed while a new center is waiting for review is reviewed too (center 無 → 新竹, then the rank), and the repair job heals values that skipped it", async () => {
    const m = await member("g-a", "甲");
    await enable(m);
    await put(m, "education_system", "寰宇");
    await put(m, "education_center", "無");
    await put(m, "rank", "12");
    expect((await pendingReviews(db)).map((r) => r.field_key).sort()).toEqual(["education_center", "rank"]); // 無 and the rank: head office
    await put(m, "education_center", "新竹"); // pending; the rank waiting at head office moves to the same center
    expect((await pendingReviews(db)).map((r) => r.field_key).sort()).toEqual(["education_center", "rank"]);
    const res = await put(m, "rank", "15"); // changed in the same save: must stay in review (it used to apply at once)
    expect(await res.json()).toMatchObject({ pending_value: "15", status: "pending" });
    expect((await pendingReviews(db)).filter((r) => r.field_key === "rank").map((r) => JSON.parse(r.requested_value))).toEqual(["15"]);

    // A member already in the broken state (rank applied at once while the center is pending) is sent to review by the job.
    const n = await member("g-b", "乙");
    await enable(n);
    await put(n, "education_system", "寰宇");
    await put(n, "education_center", "新竹");
    db.raw.prepare("INSERT OR REPLACE INTO amway_field_values (member_id, field_key, value, pending_value, status, value_approved, updated_at) VALUES (?, 'rank', '\"15\"', NULL, 'not_required', 0, 'x')").run(n.id);
    const { requeueUnreviewed } = await import("../src/jobs/requeue");
    expect(await requeueUnreviewed(db, new Date())).toBe(1);
    expect((await pendingReviews(db)).some((r) => r.member_id === n.id && r.field_key === "rank")).toBe(true);
    expect((await me(n)).fields.rank).toMatchObject({ value: null, pending_value: "15", status: "pending" });
    expect(await requeueUnreviewed(db, new Date())).toBe(0); // nothing left to heal
  });

  it("the training system and center lists come back whole when the query is empty, and /v1/me/amway names the words marked as 寰宇", async () => {
    const m = await member("g-a", "甲");
    await enable(m);
    await put(m, "education_system", "其他體系B");
    const sys = (await (await call(m, "GET", "/v1/vocab/suggestions?pool=education_system&q=")).json()) as { suggestions: string[] };
    expect(sys.suggestions).toEqual(expect.arrayContaining(["寰宇", "其他體系B"]));
    const ctr = (await (await call(m, "GET", "/v1/vocab/suggestions?pool=education_center&q=")).json()) as { suggestions: string[] };
    expect(ctr.suggestions.length).toBeGreaterThan(0);
    expect(((await (await call(m, "GET", "/v1/vocab/suggestions?pool=occupation&q=")).json()) as { suggestions: string[] }).suggestions).toEqual([]); // other pools still need a typed character
    const me2 = (await (await call(m, "GET", "/v1/me/amway")).json()) as { hglobal_systems: string[] };
    expect(me2.hglobal_systems).toContain("寰宇");
    expect(me2.hglobal_systems).not.toContain("其他體系B");
  });

  it("a value that skipped review earlier (staff included) goes through the standard review when it is sent again", async () => {
    const m = await member("g-a", "甲");
    await enable(m);
    await put(m, "education_system", "寰宇");
    // legacy row: the center was saved without review and never approved
    db.raw.prepare("INSERT INTO amway_field_values (member_id, field_key, value, pending_value, status, value_approved, updated_at) VALUES (?, 'education_center', '\"台北中心\"', NULL, 'not_required', 0, '2026-11-11T10:00:00+08:00')").run(m.id);
    const res = await put(m, "education_center", "台北中心");
    expect(await res.json()).toMatchObject({ value: null, pending_value: "台北中心", status: "pending" });
    expect((await pendingReviews(db)).map((r) => r.field_key)).toEqual(["education_center"]);
  });

  it("re-sending the same value is idempotent; going back to the effective value cancels the pending change", async () => {
    const m = await member("g-a", "甲");
    await enable(m);
    await put(m, "education_system", "寰宇");
    await put(m, "education_center", "台北中心");
    await put(m, "education_center", " 台北中心 "); // same term, different spelling
    expect(await pendingReviews(db)).toHaveLength(1);
    await decideReview(db, (await pendingReviews(db))[0]!.id, "approve", "s", ctx());
    await put(m, "rank", "12");
    await decideReview(db, (await pendingReviews(db))[0]!.id, "approve", "s", ctx());
    await put(m, "rank", "15");
    const res = await put(m, "rank", "12");
    expect(await res.json()).toMatchObject({ value: "12", pending_value: null, status: "approved" });
    expect(await pendingReviews(db)).toEqual([]);
  });

  it("reviewers can adjust fields directly (approved, member notified, audited)", async () => {
    const m = await member("g-a", "甲");
    await enable(m);
    await put(m, "rank", "12a");
    await staffAdjust(db, m.id, "rank", "15", "staff-9", ctx());
    expect((await me(m)).fields.rank).toMatchObject({ value: "15", status: "approved" });
    expect(db.raw.prepare("SELECT action, actor_id FROM audit_log WHERE action = 'amway.review.adjust'").get()).toEqual({ action: "amway.review.adjust", actor_id: "staff-9" });
    const n = (await (await call(m, "GET", "/v1/me/notifications")).json()) as { notifications: { kind: string; body: string; id: string }[]; unread: number };
    expect(n.unread).toBe(1);
    expect(n.notifications[0]?.body).toBe("管理人員已調整您的「獎銜」。");
    expect((await call(m, "POST", `/v1/me/notifications/${n.notifications[0]?.id}/read`)).status).toBe(200);
    expect(((await (await call(m, "GET", "/v1/me/notifications")).json()) as { unread: number }).unread).toBe(0);
  });

  it("audit records the field and app, never the value", async () => {
    const m = await member("g-a", "甲");
    await enable(m);
    await put(m, "referrer", "王小明");
    const text = JSON.stringify(db.raw.prepare("SELECT * FROM audit_log").all());
    expect(text).not.toContain("王小明");
    expect(text).toContain("referrer");
  });
});

describe("spouses share rank", () => {
  it("binding shares the higher rank; later approvals reach both; spouse notification text", async () => {
    const a = await member("g-a", "甲");
    const b = await member("g-b", "乙");
    for (const m of [a, b]) {
      await enable(m);
      await put(m, "education_system", "其他體系B");
      await put(m, "education_center", "無");
    }
    await put(a, "rank", "12");
    await put(b, "rank", "15");
db.raw.prepare("UPDATE member_numbers SET number = '2222222' WHERE member_id = ?").run(b.id); // b 自己輸入過的編號（系統自動編號不能拿來填，2026-12-15）
    const bNumber = db.raw.prepare("SELECT country, number FROM member_numbers WHERE member_id = ?").get(b.id);
    const dup = (await (await call(a, "PUT", "/v1/me/profile/fields/member_number", { value: [bNumber] })).json()) as { duplicate_candidates: { candidate_id: string; rank: string | null }[] };
    expect(dup.duplicate_candidates[0]?.rank).toBeNull(); // only reviewed ranks are shown
    for (const r of await pendingReviews(db)) await decideReview(db, r.id, "approve", "staff-1", ctx());
    expect((await call(a, "POST", "/v1/me/spouse", { candidate_id: dup.duplicate_candidates[0]?.candidate_id })).status).toBe(200);
    expect((await me(a)).fields.rank?.value).toBe("15");
    expect((await me(b)).fields.rank?.value).toBe("15");

    await staffAdjust(db, b.id, "rank", "12a", "s", ctx());
    expect((await me(a)).fields.rank).toMatchObject({ value: "12a", status: "approved" });
    const spouseView = (await (await call(b, "GET", "/v1/me/spouse")).json()) as { spouse: { rank: string } };
    expect(spouseView.spouse.rank).toBe("12%初階");

    const n = (await (await call(b, "GET", "/v1/me/notifications")).json()) as { notifications: { kind: string; body: string; actions: string[] }[] };
    const bound = n.notifications.find((x) => x.kind === "spouse.bound");
    expect(bound?.body).toContain("甲 已將您綁定為夫妻");
    expect(bound?.actions).toEqual(["unbind_spouse"]);
    // Unbinding keeps the rank.
    await call(b, "DELETE", "/v1/me/spouse");
    expect((await me(a)).fields.rank?.value).toBe("12a");
    expect((await me(b)).fields.rank?.value).toBe("12a");
  });
});

describe("rules (unit)", () => {
  const hg = new Set(["寰宇"]);
  it("review decisions: the rank is always reviewed; the center while 寰宇", () => {
    const sys = getAmwayField("education_system")!;
    const center = getAmwayField("education_center")!;
    const rank = getAmwayField("rank")!;
    const hgSys = { effective: "hglobal", pending: null };
    expect(needsReview(sys, "寰宇", { system: hgSys, hasCenter: true })).toBe(false); // the system itself is never reviewed
    expect(needsReview(center, "台北中心", { system: hgSys, hasCenter: true })).toBe(true);
    expect(needsReview(center, "台北中心", { system: { effective: "sys_b", pending: null }, hasCenter: true })).toBe(false);
    expect(needsReview(center, "無", { system: hgSys, hasCenter: false })).toBe(true); // an explicit 無 under 寰宇: head office reviews
    expect(needsReview(center, "無", { system: { effective: "sys_b", pending: null }, hasCenter: false })).toBe(false); // automatic 無
    expect(needsReview(rank, "12", { system: hgSys, hasCenter: false })).toBe(true); // the rank is reviewed in every case
    expect(needsReview(rank, "12", { system: hgSys, hasCenter: true })).toBe(true);
    expect(needsReview(rank, "12", { system: { effective: null, pending: "hglobal" }, hasCenter: true })).toBe(true);
    expect(needsReview(rank, "12", { system: { effective: "sys_b", pending: null }, hasCenter: false })).toBe(true);
    expect(needsReview(rank, "none", { system: hgSys, hasCenter: false })).toBe(false); // 無 is never reviewed
    expect(needsReview(getAmwayField("upline_diamond")!, "某鑽石", { system: hgSys, hasCenter: true })).toBe(false);
    expect(systemKey("寰宇", hg)).toBe("hglobal");
    expect(systemKey("其他", hg)).toBe("其他");
    expect(systemKey(null, hg)).toBeNull();
  });
  it("validation", () => {
    const sys = getAmwayField("education_system")!;
    expect(validateAmwayValue(sys, "寰宇", [])).toEqual({ ok: true, value: "寰宇" });
    expect(validateAmwayValue(sys, { option: "x", custom_text: null }, [])).toMatchObject({ ok: false, reason: "type" });
    expect(validateAmwayValue(sys, null, [])).toEqual({ ok: true, value: null });
    expect(validateAmwayValue(getAmwayField("referrer")!, "a\u0007", [])).toMatchObject({ ok: false, reason: "invalid_characters" });
  });
});

describe("安麗新朋友、不知道、如何得知此 App (ADR 0062)", () => {
  const hglobal = () => db.raw.prepare("INSERT OR REPLACE INTO vocab_terms (pool, norm, term, uses, hglobal, created_at, updated_at) VALUES ('education_system', '寰宇', '寰宇', 0, 1, 'x', 'x')").run();
  const defs = async (m: M) => (await (await call(m, "GET", "/v1/amway/field-definitions")).json()) as { non_amway_label: string; newcomer: Record<string, unknown>; fields: Record<string, unknown>[] };
  const missing = async (m: M) => ((await (await call(m, "GET", "/v1/me/amway")).json()) as { missing: string[] }).missing;
  const words = async (m: M, pool: string, q = "") => (await (await call(m, "GET", `/v1/vocab/suggestions?pool=${pool}&q=${encodeURIComponent(q)}`)).json()) as { suggestions: string[]; member_suggestions?: string[] };

  it("definitions: the new label, the newcomer rule, the referral options and the detail questions", async () => {
    const m = await member("g-a", "甲");
    const d = await defs(m);
    expect(d.non_amway_label).toBe("非安麗會員");
    expect(d.newcomer).toEqual({ field: "amway_newcomer", fields: ["join_date", "upline_platinum", "upline_diamond", "education_system", "education_center", "app_referral"], unknown_value: "不知道", unknown_fields: ["upline_platinum", "upline_diamond", "education_system", "education_center"] });
    const f = Object.fromEntries(d.fields.map((x) => [x.key as string, x]));
    expect(f.amway_newcomer).toMatchObject({ type: "boolean", label: "安麗新朋友", visibility: { configurable: false, default: "private" } });
    expect(f.app_referral).toMatchObject({ type: "select", label: "如何得知此 App？", options: [{ value: "friend", label: "朋友介紹" }, { value: "line_group", label: "Line群組" }, { value: "hglobal_site", label: "寰宇官網" }, { value: "app_store", label: "App Store" }, { value: "play_store", label: "Play 商店" }] });
    expect(f.app_referral_detail).toMatchObject({ type: "text", max_length: 50, detail_of: "app_referral", detail_when: [{ option: "friend", label: "哪一位朋友介紹？", suggest: "app_referral_friend" }, { option: "line_group", label: "哪一個line群組看到？", suggest: "app_referral_line_group" }] });
    expect(f.upline_platinum?.unknown_value).toBe("不知道");
    expect(f.rank?.unknown_value).toBeUndefined();
  });

  it("amway_newcomer is a tick: only six fields are asked for; 非安麗會員 turns it off", async () => {
    const m = await member("g-a", "甲");
    await enable(m);
    expect((await me(m)).fields.amway_newcomer).toMatchObject({ value: false, visibility: "private" });
    expect(await missing(m)).toEqual(["rank", "education_system", "after_meeting_group"]);
    expect((await put(m, "amway_newcomer", "yes")).status).toBe(422);
    expect((await put(m, "amway_newcomer", true)).status).toBe(200);
    expect((await me(m)).fields.amway_newcomer?.value).toBe(true);
    expect(await missing(m)).toEqual(["education_system", "upline_diamond", "upline_platinum", "join_date", "app_referral"]);
    for (const [k, v] of [["upline_platinum", "不知道"], ["upline_diamond", "不知道"], ["join_date", "2026-01-02"], ["app_referral", "app_store"]] as const) expect((await put(m, k, v)).status).toBe(200);
    // the system 不知道: the center is asked for and may be 不知道 (no review) or a center
    expect((await put(m, "education_system", "不知道")).status).toBe(200);
    expect(await missing(m)).toEqual(["education_center"]);
    expect((await put(m, "education_center", "新竹")).status).toBe(200); // no center_requires_hglobal while the system is 不知道
    const r = await put(m, "education_center", "不知道");
    expect(await r.json()).toMatchObject({ value: "不知道", pending_value: null, status: "not_required" });
    expect(await missing(m)).toEqual([]);
    // 不知道 is never a related word
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM vocab_terms WHERE norm = '不知道'").get()).toEqual({ n: 0 });
    // 非安麗會員: the tick goes off; ticking the Amway area on again leaves it off
    await call(m, "PUT", "/v1/me/amway/enabled", { enabled: false });
    expect((await put(m, "amway_newcomer", true)).status).toBe(403);
    await enable(m);
    expect((await me(m)).fields.amway_newcomer?.value).toBe(false);
  });

  it("不知道 for a 寰宇 member's center is saved without review; with another system the center may still be 不知道", async () => {
    hglobal();
    const m = await member("g-a", "甲");
    await enable(m);
    await put(m, "education_system", "寰宇");
    expect(await (await put(m, "education_center", "不知道")).json()).toMatchObject({ value: "不知道", status: "not_required" });
    await put(m, "education_system", "別的系統");
    expect((await put(m, "education_center", "不知道")).status).toBe(200);
    expect((await put(m, "education_center", "新竹")).status).toBe(422);
  });

  it("app_referral: one choice; the detail only for friend / line_group, with its own related words; another choice clears it", async () => {
    const m = await member("g-a", "甲");
    const other = await member("g-b", "乙");
    await enable(m);
    await enable(other);
    expect((await put(m, "app_referral", "somewhere")).status).toBe(422);
    expect((await put(m, "app_referral_detail", "王小明")).status).toBe(422); // nothing chosen yet
    expect((await put(m, "app_referral", "friend")).status).toBe(200);
    expect((await put(m, "app_referral_detail", "x".repeat(51))).status).toBe(422);
    expect((await put(m, "app_referral_detail", " 王小明 ")).status).toBe(200);
    expect((await me(m)).fields.app_referral_detail).toMatchObject({ value: "王小明", status: "not_required", visibility: "private" });
    expect((await words(other, "app_referral_friend", "王")).suggestions).toContain("王小明");
    expect(await words(other, "app_referral_friend", "王")).toHaveProperty("member_suggestions"); // registered members come first, like 上手白金
    expect((await words(other, "app_referral_line_group", "王")).suggestions).toEqual([]);
    // a LINE group: its own vocabulary
    await put(m, "app_referral", "line_group");
    await put(m, "app_referral_detail", "寰宇好友群");
    expect((await words(other, "app_referral_line_group", "寰宇")).suggestions).toEqual(["寰宇好友群"]);
    // another choice: the detail is cleared and cannot be written
    await put(m, "app_referral", "play_store");
    expect((await me(m)).fields.app_referral_detail?.value).toBeNull();
    expect((await put(m, "app_referral_detail", "王小明")).status).toBe(422);
    expect((await put(m, "app_referral", null)).status).toBe(200);
    expect((await me(m)).fields.app_referral?.value).toBeNull();
  });
});

describe("邀請註冊：中心和邀請人相同就免審核 (ADR 0064)", () => {
  const hglobal = () => db.raw.prepare("INSERT OR REPLACE INTO vocab_terms (pool, norm, term, uses, hglobal, created_at, updated_at) VALUES ('education_system', '寰宇', '寰宇', 0, 1, 'x', 'x')").run();
  const putCenter = (m: M, value: string, referrer?: string) => call(m, "PUT", "/v1/me/amway/fields/education_center", { value, ...(referrer !== undefined ? { referrer_member_id: referrer } : {}) });
  /** A 寰宇 member whose center was approved by a reviewer. */
  async function approvedAt(sub: string, name: string, center: string) {
    const m = await member(sub, name);
    await enable(m);
    await put(m, "education_system", "寰宇");
    await put(m, "education_center", center);
    for (const r of await pendingReviews(db)) await decideReview(db, r.id, "approve", "staff-1", ctx());
    return m;
  }
  async function newcomer(sub: string) {
    const m = await member(sub, "新會員");
    await enable(m);
    await put(m, "education_system", "寰宇");
    return m;
  }

  it("the same center as the referrer's approved one is approved at once, recorded and audited; only the first time", async () => {
    hglobal();
    const inviter = await approvedAt("g-i", "邀請人", "台北中心");
    const m = await newcomer("g-n");
    const res = await putCenter(m, " 台北中心 ", inviter.id);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ value: "台北中心", pending_value: null, status: "approved" });
    expect(await pendingReviews(db)).toEqual([]);
    expect(db.raw.prepare("SELECT status, close_reason, decided_by FROM amway_review_requests WHERE member_id = ? AND field_key = 'education_center'").all(m.id)).toEqual([{ status: "approved", close_reason: "referrer_same_center", decided_by: null }]);
    const audit = db.raw.prepare("SELECT actor_type, detail FROM audit_log WHERE action = 'amway.review.auto_approve' AND target_id = ?").get(m.id) as { actor_type: string; detail: string };
    expect(audit.actor_type).toBe("system");
    expect(JSON.parse(audit.detail)).toEqual({ field_key: "education_center", reason: "referrer_same_center", referrer_member_id: inviter.id });
    // once only: changing the center later is reviewed as usual, referrer or not
    db.raw.prepare("INSERT INTO amway_options (field_key, value, label, sort_order) VALUES ('education_center', 'c_k', '高雄中心', 20)").run();
    const other = await approvedAt("g-o", "另一位", "高雄中心");
    expect(await (await putCenter(m, "高雄中心", other.id)).json()).toMatchObject({ value: "台北中心", pending_value: "高雄中心", status: "pending" });
  });

  it("anything else goes to the normal review", async () => {
    hglobal();
    const inviter = await approvedAt("g-i", "邀請人", "台北中心");
    const pending = async (m: M, value: string, referrer?: string) => expect(await (await putCenter(m, value, referrer)).json()).toMatchObject({ pending_value: value, status: "pending" });
    await pending(await newcomer("g-1"), "高雄中心", inviter.id); // a different center
    await pending(await newcomer("g-2"), "台北中心"); // no referrer
    await pending(await newcomer("g-3"), "台北中心", "00000000-0000-7000-8000-000000000000"); // unknown referrer
    const self = await newcomer("g-4");
    await pending(self, "台北中心", self.id); // oneself
    // a referrer whose center is still waiting for review does not count
    const waiting = await newcomer("g-5");
    await putCenter(waiting, "台北中心");
    await pending(await newcomer("g-6"), "台北中心", waiting.id);
    // a member who already sent a center for review cannot use it afterwards
    const late = await newcomer("g-7");
    await putCenter(late, "高雄中心");
    await pending(late, "台北中心", inviter.id);
    // a disabled referrer does not count
    db.raw.prepare("UPDATE members SET status = 'disabled' WHERE id = ?").run(inviter.id);
    await pending(await newcomer("g-8"), "台北中心", inviter.id);
  });
});
