import { describe, it, expect, beforeEach } from "vitest";
import { createApp } from "../src/app";
import { createTestD1, type TestD1 } from "./helpers/d1.mjs";
import { createSession } from "../src/db/identity";
import { upsertMemberByGoogle } from "./helpers/legacy-member";
import { issueTokens } from "../src/oidc/tokens";
import { defaultDeps } from "../src/deps";
import type { Env } from "../src/env";
import { generateMemberNumber, mergeForSpouses, randomDigit, validateMemberNumbers, whoGetsNewNumber } from "../src/profile/member-number";

const ISSUER = "https://id.test.example";
const ALL = "openid profile profile.read profile.basic.write profile.spouse.write";

const jwk = await (async () => {
  const { privateKey } = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  return JSON.stringify({ ...(await crypto.subtle.exportKey("jwk", privateKey)), kid: "spouse-test" });
})();

let db: TestD1;
let env: Env;
let app: ReturnType<typeof createApp>;

interface M {
  id: string;
  token: string;
}

async function member(sub: string, name: string, country = "TW", scope = ALL): Promise<M> {
  const { member } = await upsertMemberByGoogle(db, { sub, emailVerified: true, name }, country, new Date(), "req");
  const { session } = await createSession(db, member.id, new Date());
  const t = await issueTokens(env, defaultDeps, ISSUER, { clientId: "elearning", memberId: member.id, sessionId: session.id, scope, authTime: Math.floor(Date.now() / 1000) });
  return { id: member.id, token: t.access_token };
}

beforeEach(() => {
  db = createTestD1();
  // 會員自己綁定夫妻已經關閉（ADR 0071）；這裡打開只為了測「綁定之後」的規則。
  env = { DB: db, ENVIRONMENT: "test", ISSUER, OIDC_SIGNING_JWK: jwk, SPOUSE_SELF_BINDING: "on" };
  app = createApp();
  db.raw
    .prepare(
      `INSERT INTO oauth_clients (client_id, name, client_secret_hash, token_endpoint_auth_method, redirect_uris, allowed_scopes, status, created_at, updated_at)
       VALUES ('elearning', 'elearning', NULL, 'none', '[]', ?, 'active', 'x', 'x')`,
    )
    .run(ALL);
});

const call = async (m: M, method: string, path: string, body?: unknown) =>
  app.request(
    path,
    {
      method,
      headers: { authorization: `Bearer ${m.token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    },
    env,
  );

type Entry = { country: string; number: string };
const numbersOf = (id: string) =>
  db.raw.prepare("SELECT country, number FROM member_numbers WHERE member_id = ? ORDER BY position").all(id).map((r) => ({ country: r.country, number: r.number })) as Entry[];
const setNumbers = (m: M, value: Entry[]) => call(m, "PUT", "/v1/me/profile/fields/member_number", { value });
// 會員編號新規則（2026-12-15）：只有安麗會員可以輸入編號，只能數字、不可 0 開頭（沒有位數限制）；別人的系統自動編號不能拿來填。
// 這些測試裡的會員都先當成安麗事業經營者；需要「對方已經有自己的編號」時用 give() 直接寫入（不佔每日修改次數）。
const amwayOn = (m: M) => db.raw.prepare("UPDATE members SET amway_enabled = 1 WHERE id = ?").run(m.id);
const give = (m: M, number: string) => {
  amwayOn(m);
  db.raw.prepare("UPDATE member_numbers SET number = ? WHERE member_id = ? AND position = 0").run(number, m.id);
  return { country: "TW", number } as Entry;
};

describe("member number", () => {
  it("every new member gets a random number from the sign-up country", async () => {
    const a = await member("g-a", "甲", "JP");
    expect(numbersOf(a.id)).toEqual([{ country: "JP", number: expect.stringMatching(/^JP0\d{6}$/) }]);
    const p = (await (await call(a, "GET", "/v1/me/profile")).json()) as { fields: { member_number: { value: Entry[]; label: string; max_items: number; public_url: string; visibility: string } } };
    expect(p.fields.member_number.label).toBe("會員編號");
    expect(p.fields.member_number.max_items).toBe(1);
    expect(p.fields.member_number.visibility).toBe("public");
    expect(p.fields.member_number.public_url).toBe(`${ISSUER}/${numbersOf(a.id)[0]?.number}`);
  });

  it("allows one entry normally and up to 50 for Amway members, normalized", async () => {
    const a = await member("g-a", "甲");
    let res = await setNumbers(a, [{ country: "TW", number: "1111111" }]);
    expect(res.status).toBe(422); // a 非安麗會員's number is the system's: it cannot be changed
    expect(((await res.json()) as { error: { details: { reason: string } } }).error.details.reason).toBe("auto_number");
    db.raw.prepare("UPDATE members SET amway_enabled = 1").run();
    res = await setNumbers(a, [{ country: "tw", number: " 12 34567 " }, { country: "JP", number: "2222222" }]);
    expect(res.status).toBe(200);
    expect(numbersOf(a.id)).toEqual([{ country: "TW", number: "1234567" }, { country: "JP", number: "2222222" }]);
    const p = (await (await call(a, "GET", "/v1/me/profile")).json()) as { fields: { member_number: { label: string; max_items: number } } };
    expect(p.fields.member_number).toMatchObject({ label: "Amway會員編號", max_items: 50 });
    const tooMany = Array.from({ length: 51 }, (_, i) => ({ country: "TW", number: String(1000000 + i) }));
    expect((await setNumbers(a, tooMany)).status).toBe(422);
    for (const bad of [[{ country: "ZZ", number: "1" }], [{ country: "TW", number: "a b/c" }], [], [{ country: "TW", number: "1" }, { country: "TW", number: "1" }]]) {
      expect((await setNumbers(a, bad)).status, JSON.stringify(bad)).toBe(422);
    }
  });

  it("limits self-service changes to 3 per 24 hours; re-saving the same list is free", async () => {
    const a = await member("g-a", "甲");
    amwayOn(a);
    for (const n of ["1000001", "1000002", "1000003"]) expect((await setNumbers(a, [{ country: "TW", number: n }])).status).toBe(200);
    expect((await setNumbers(a, [{ country: "TW", number: "1000003" }])).status).toBe(200);
    const res = await setNumbers(a, [{ country: "TW", number: "1000004" }]);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("rate_limited");
  });

  it("the limit names the field and says when it can be changed again; a super administrator is not held to it", async () => {
    const a = await member("g-a", "甲");
    amwayOn(a);
    for (const n of ["1000001", "1000002", "1000003"]) await setNumbers(a, [{ country: "TW", number: n }]);
    const res = await setNumbers(a, [{ country: "TW", number: "1000004" }]);
    const err = ((await res.json()) as { error: { message: string; details: { field_key: string; retry_after: number } } }).error;
    expect(err.details.field_key).toBe("member_number");
    expect(err.details.retry_after).toBeGreaterThan(0);
    expect(err.message).toContain("3 次");
    const boss = await member("g-boss", "超管");
    db.raw.prepare("INSERT INTO staff_roles (member_id, role, granted_at) VALUES (?, 'super_admin', 'x')").run(boss.id);
    amwayOn(boss);
    for (const n of ["1100011", "1100012", "1100013", "1100014", "1100015"]) expect((await setNumbers(boss, [{ country: "TW", number: n }])).status, n).toBe(200);
  });

  it("allows duplicates and reports the other member as a spouse candidate (name shown, no member id)", async () => {
    const a = await member("g-a", "甲");
    const b = await member("g-b", "乙");
    amwayOn(a);
    const bNumber = give(b, "2222222");
    const res = await setNumbers(a, [bNumber]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { duplicate_candidates: { candidate_id: string; display_name: string; rank: null; matched: Entry }[] };
    expect(body.duplicate_candidates).toHaveLength(1);
    expect(body.duplicate_candidates[0]).toMatchObject({ display_name: "乙", rank: null, matched: bNumber });
    expect(JSON.stringify(body)).not.toContain(b.id);
    expect(numbersOf(a.id)).toEqual(numbersOf(b.id));
  });

  it("member_number visibility cannot be changed", async () => {
    const a = await member("g-a", "甲", "TW", `${ALL} profile.visibility.write`);
    expect((await call(a, "PUT", "/v1/me/profile/visibility", { fields: { member_number: "private" } })).status).toBe(422);
  });
});

describe("member number rules by identity (ADR 0063)", () => {
  type MN = { value: Entry[]; customized: boolean; auto: boolean; number_unknown: boolean; identity: string; public_url: string | null };
  const mn = async (m: M) => ((await (await call(m, "GET", "/v1/me/profile")).json()) as { fields: { member_number: MN } }).fields.member_number;
  const reason = async (r: Response) => ((await r.json()) as { error: { details: { reason: string } } }).error.details.reason;
  const consumer = (m: M) => {
    amwayOn(m);
    db.raw.prepare("INSERT OR REPLACE INTO amway_field_values (member_id, field_key, value, pending_value, status, value_approved, updated_at) VALUES (?, 'amway_newcomer', 'true', NULL, 'not_required', 0, 'x')").run(m.id);
  };
  const unknown = (m: M, value: unknown) => call(m, "PUT", "/v1/me/profile/fields/number_unknown", { value });

  it("安麗事業經營者: no number until they type one; 7 digits, no leading 0, never a system number", async () => {
    const a = await member("g-a", "甲");
    const b = await member("g-b", "乙");
    amwayOn(a);
    expect(await mn(a)).toMatchObject({ identity: "business", customized: false, auto: false, number_unknown: false, public_url: null });
    for (const [n, why] of [["0123456", "leading_zero"], ["012345", "leading_zero"], ["12A4567", "digits_only"], ["12-4567", "digits_only"]] as const) {
      const r = await setNumbers(a, [{ country: "TW", number: n }]);
      expect(r.status, n).toBe(422);
      expect(await reason(r), n).toBe(why);
    }
    // another member's system number (as it is stored, or typed without the country) is refused
    const sys = numbersOf(b.id)[0] as Entry;
    expect(await reason(await setNumbers(a, [sys]))).toBe("digits_only");
    expect(await reason(await setNumbers(a, [{ country: "TW", number: sys.number.slice(2) }]))).toBe("leading_zero");
    expect((await unknown(a, true)).status).toBe(422); // no 不知道編號 for a 事業經營者
    expect(await reason(await unknown(a, true))).toBe("not_consumer");
    // no length rule: every country has its own format (杜杜龍 2026-12-15)
    expect((await setNumbers(a, [{ country: "TW", number: "123456" }])).status).toBe(200);
    expect((await setNumbers(a, [{ country: "TW", number: "1234567890" }])).status).toBe(200);
    expect((await setNumbers(a, [{ country: "TW", number: "9475831" }])).status).toBe(200);
    expect(await mn(a)).toMatchObject({ customized: true, auto: false, public_url: `${ISSUER}/TW9475831` });
  });

  it("安麗會員消費者: types a number, or ticks 不知道編號 to use the system number; unticking or typing ends it", async () => {
    const a = await member("g-a", "甲", "TW", `${ALL} amway.write`);
    consumer(a);
    const sys = numbersOf(a.id)[0] as Entry;
    expect(await mn(a)).toMatchObject({ identity: "consumer", customized: false, auto: false, number_unknown: false, public_url: null });
    expect((await unknown(a, "yes")).status).toBe(422);
    const r = await unknown(a, true);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ field_key: "number_unknown", value: true, auto: true, customized: false });
    expect(await mn(a)).toMatchObject({ customized: false, auto: true, number_unknown: true, public_url: `${ISSUER}/${sys.number}`, value: [sys] });
    // typing their own number ends 不知道編號
    expect((await setNumbers(a, [{ country: "TW", number: "9475831" }])).status).toBe(200);
    expect(await mn(a)).toMatchObject({ customized: true, auto: false, number_unknown: false });
    // ticking it again goes back to the same system number
    expect((await unknown(a, true)).status).toBe(200);
    expect(await mn(a)).toMatchObject({ customized: false, auto: true, number_unknown: true, value: [sys] });
    expect((await unknown(a, false)).status).toBe(200);
    // 取消「不知道編號」：本人輸入過的編號自動還原（杜杜龍 2026-12-16，ADR 0067）
    expect(await mn(a)).toMatchObject({ customized: true, auto: false, number_unknown: false, public_url: `${ISSUER}/TW9475831` });
    // no longer a 消費者: the tick is gone
    await unknown(a, true);
    expect((await call(a, "PUT", "/v1/me/amway/fields/amway_newcomer", { value: false })).status).toBe(200);
    expect(await mn(a)).toMatchObject({ identity: "business", customized: true, auto: false, number_unknown: false, public_url: `${ISSUER}/TW9475831` });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'member_number.unknown'").get()).toEqual({ n: 4 });
  });

  it("switching identity never loses the member's own number; a number someone else now uses is not restored (ADR 0067)", async () => {
    const a = await member("g-a", "甲", "TW", `${ALL} amway.write`);
    const b = await member("g-b", "乙", "TW", `${ALL} amway.write`);
    // 從來沒輸入過：切回安麗會員仍然沒有可用編號
    expect((await call(b, "PUT", "/v1/me/amway/enabled", { enabled: true })).status).toBe(200);
    expect(await mn(b)).toMatchObject({ customized: false, public_url: null });
    expect((await call(a, "PUT", "/v1/me/amway/enabled", { enabled: true })).status).toBe(200);
    expect((await setNumbers(a, [{ country: "TW", number: "9475831" }])).status).toBe(200);
    expect((await call(a, "PUT", "/v1/me/amway/enabled", { enabled: false })).status).toBe(200);
    // 這段期間別人用了同一組：不還原、記原因
    db.raw.prepare("UPDATE member_numbers SET number = '9475831' WHERE member_id = ?").run(b.id);
    const back = (await (await call(a, "PUT", "/v1/me/amway/enabled", { enabled: true })).json()) as { member_number?: unknown };
    expect(back.member_number).toBeUndefined();
    expect(await mn(a)).toMatchObject({ customized: false, public_url: null });
    expect(JSON.parse(db.raw.prepare("SELECT detail FROM audit_log WHERE action = 'member_number.reset' AND actor_id = ? ORDER BY rowid DESC LIMIT 1").get(a.id)?.detail as string)).toEqual({ restored: false, reason: "taken_by_other" });
    // 別人改掉之後再切換一次：還原成功
    db.raw.prepare("UPDATE member_numbers SET number = '1112223' WHERE member_id = ?").run(b.id);
    await call(a, "PUT", "/v1/me/amway/enabled", { enabled: false });
    const ok = (await (await call(a, "PUT", "/v1/me/amway/enabled", { enabled: true })).json()) as { member_number?: unknown };
    expect(ok.member_number).toEqual([{ country: "TW", number: "9475831" }]);
    expect(await mn(a)).toMatchObject({ customized: true, public_url: `${ISSUER}/TW9475831` });
  });

  it("非安麗會員: a fixed system number that cannot be changed", async () => {
    const a = await member("g-a", "甲"); // the test helper starts members as 非安麗會員
    const sys = numbersOf(a.id)[0] as Entry;
    expect(await mn(a)).toMatchObject({ identity: "non_amway", customized: false, auto: true, number_unknown: false, public_url: `${ISSUER}/${sys.number}` });
    expect(await reason(await setNumbers(a, [{ country: "TW", number: "9475831" }]))).toBe("auto_number");
    expect(await reason(await unknown(a, true))).toBe("not_consumer");
    expect(numbersOf(a.id)).toEqual([sys]);
  });
});

async function bindAtoB() {
  const a = await member("g-a", "甲");
  const b = await member("g-b", "乙");
  amwayOn(a);
  const shared = give(b, "2222222");
  const dup = (await (await setNumbers(a, [shared])).json()) as { duplicate_candidates: { candidate_id: string }[] };
  const res = await call(a, "POST", "/v1/me/spouse", { candidate_id: dup.duplicate_candidates[0]?.candidate_id });
  expect(res.status).toBe(200);
  return { a, b, shared, res };
}

describe("spouse binding", () => {
  it("binds at once with single-sided consent and notifies the bound member", async () => {
    const { a, b, shared, res } = await bindAtoB();
    expect(((await res.json()) as { spouse: { display_name: string; bound_by_me: boolean } }).spouse).toMatchObject({ display_name: "乙", bound_by_me: true });
    const bView = (await (await call(b, "GET", "/v1/me/spouse")).json()) as { spouse: { display_name: string; bound_by_me: boolean } };
    expect(bView.spouse).toMatchObject({ display_name: "甲", bound_by_me: false });
    expect(db.raw.prepare("SELECT kind FROM notifications WHERE member_id = ?").all(b.id).map((r) => r.kind)).toEqual(["spouse.bound"]);
    expect(numbersOf(a.id)).toEqual([shared]);
    expect(numbersOf(b.id)).toEqual([shared]);
  });

  it("couples share one number list; the spouse is not reported as a duplicate", async () => {
    const { a, b } = await bindAtoB();
    db.raw.prepare("UPDATE members SET amway_enabled = 1 WHERE id = ?").run(a.id);
    const res = await setNumbers(a, [{ country: "TW", number: "7777777" }, { country: "MY", number: "8888888" }]);
    expect(((await res.json()) as { duplicate_candidates: unknown[] }).duplicate_candidates).toEqual([]);
    expect(numbersOf(b.id)).toEqual([{ country: "TW", number: "7777777" }, { country: "MY", number: "8888888" }]);
  });

  it("at most one spouse: spouse_already_bound", async () => {
    const { a } = await bindAtoB();
    const c = await member("g-c", "丙");
    amwayOn(c);
    const dup = (await (await setNumbers(c, [numbersOf(a.id)[0] as Entry])).json()) as { duplicate_candidates: { candidate_id: string }[] };
    expect(dup.duplicate_candidates.length).toBeGreaterThan(0);
    const res = await call(c, "POST", "/v1/me/spouse", { candidate_id: dup.duplicate_candidates[0]?.candidate_id });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("spouse_already_bound");
  });

  it("candidate ids only work for the member they were issued to, and require a shared number", async () => {
    const a = await member("g-a", "甲");
    const b = await member("g-b", "乙");
    const c = await member("g-c", "丙");
    amwayOn(a);
    const dup = (await (await setNumbers(a, [give(b, "2222222")])).json()) as { duplicate_candidates: { candidate_id: string }[] };
    const id = dup.duplicate_candidates[0]?.candidate_id;
    expect((await call(c, "POST", "/v1/me/spouse", { candidate_id: id })).status).toBe(404);
    await setNumbers(a, [{ country: "TW", number: "9999999" }]);
    expect((await call(a, "POST", "/v1/me/spouse", { candidate_id: id })).status).toBe(404);
    expect((await call(a, "POST", "/v1/me/spouse", { candidate_id: "x".repeat(32) })).status).toBe(404);
  });

  it("either side can unbind; the member who started the binding gets a new random number", async () => {
    for (const unbinder of ["a", "b"] as const) {
      db = createTestD1();
      env = { ...env, DB: db };
      db.raw
        .prepare(
          `INSERT INTO oauth_clients (client_id, name, client_secret_hash, token_endpoint_auth_method, redirect_uris, allowed_scopes, status, created_at, updated_at)
           VALUES ('elearning', 'elearning', NULL, 'none', '[]', ?, 'active', 'x', 'x')`,
        )
        .run(ALL);
      const { a, b, shared } = await bindAtoB();
      const res = await call(unbinder === "a" ? a : b, "DELETE", "/v1/me/spouse");
      expect(res.status).toBe(200);
      expect(numbersOf(b.id)).toEqual([shared]);
      const aNow = numbersOf(a.id);
      expect(aNow).toHaveLength(1);
      expect(aNow[0]?.number).toMatch(/^TW0\d{6}$/);
      expect(aNow[0]?.number).not.toBe(shared.number);
      expect(((await (await call(a, "GET", "/v1/me/spouse")).json()) as { spouse: null }).spouse).toBeNull();
      expect((await call(b, "DELETE", "/v1/me/spouse")).status).toBe(404);
    }
  });

  it("needs profile.spouse.write", async () => {
    const a = await member("g-a", "甲", "TW", "openid profile.read profile.basic.write");
    expect((await call(a, "POST", "/v1/me/spouse", { candidate_id: "x".repeat(32) })).status).toBe(403);
    expect((await call(a, "DELETE", "/v1/me/spouse")).status).toBe(403);
    expect((await call(a, "GET", "/v1/me/spouse")).status).toBe(200);
  });
});

describe("會員自己綁定夫妻：先關閉（ADR 0071）", () => {
  const code = async (r: Response) => ((await r.json()) as { error: { code: string } }).error.code;
  const count = (t: string) => db.raw.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get()?.n;

  it("沒有特別打開時，一方送出不會成立：不動編號、不動獎銜、不通知", async () => {
    env = { DB: db, ENVIRONMENT: "production", ISSUER, OIDC_SIGNING_JWK: jwk };
    const a = await member("g-a", "甲");
    const b = await member("g-b", "乙");
    amwayOn(a);
    const theirs = give(b, "2222222");
    db.raw.prepare("INSERT INTO amway_field_values (member_id, field_key, value, status, value_approved, updated_at) VALUES (?, 'rank', '\"Diamond\"', 'approved', 1, 'x')").run(b.id);
    const dup = (await (await setNumbers(a, [theirs])).json()) as { duplicate_candidates: { candidate_id: string }[] };
    expect(dup.duplicate_candidates).toHaveLength(1);
    const r = await call(a, "POST", "/v1/me/spouse", { candidate_id: dup.duplicate_candidates[0]?.candidate_id });
    expect(r.status).toBe(403);
    expect(await code(r)).toBe("spouse_binding_closed");
    expect([count("spouse_bindings"), count("spouse_members"), count("couples"), count("notifications")]).toEqual([0, 0, 0, 0]);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM amway_field_values WHERE member_id = ? AND field_key = 'rank'").get(a.id)).toEqual({ n: 0 });
    expect(numbersOf(b.id)).toEqual([theirs]);
  });

  it("已經綁定的照常可以看、可以解除；不能一個人把「各自維持」改成「共用獎銜」", async () => {
    const { a, b } = await bindAtoB();
    env = { ...env, SPOUSE_SELF_BINDING: undefined };
    expect((await call(a, "PATCH", "/v1/me/spouse", { rank_mode: "separate" })).status).toBe(200);
    const back = await call(a, "PATCH", "/v1/me/spouse", { rank_mode: "shared" });
    expect(back.status).toBe(403);
    expect(await code(back)).toBe("spouse_binding_closed");
    expect(((await (await call(b, "GET", "/v1/me/spouse")).json()) as { spouse: { rank_mode: string } }).spouse.rank_mode).toBe("separate");
    expect((await call(b, "DELETE", "/v1/me/spouse")).status).toBe(200);
  });

  it("會員中心的網頁沒有「綁定為夫妻」按鈕，改成請聯絡管理員", async () => {
    const js = await (await app.request("/assets/me.js", {}, env)).text();
    expect(js).not.toContain("綁定為夫妻");
    expect(js).toContain("請聯絡管理員登記");
  });
});

describe("member number rules (unit)", () => {
  it("random digits use rejection sampling", () => {
    const bytes = [250, 251, 255, 7];
    let i = 0;
    expect(randomDigit((n) => Uint8Array.from({ length: n }, () => bytes[i++ % bytes.length] as number))).toBe(7);
  });
  it("grows from 7 to 8 digits when the space is crowded, and falls back to TW", async () => {
    let calls = 0;
    const e = await generateMemberNumber("TW", async () => ++calls <= 8);
    expect(e.number).toMatch(/^TW0\d{7}$/);
    expect((await generateMemberNumber("??", async () => false)).country).toBe("TW");
  });
  it("merges a couple's lists with the matched number first", () => {
    const m = { country: "TW", number: "1" };
    expect(mergeForSpouses(m, [{ country: "TW", number: "2" }, m], [m, { country: "JP", number: "3" }], 50)).toEqual([
      m,
      { country: "TW", number: "2" },
      { country: "JP", number: "3" },
    ]);
    expect(mergeForSpouses(m, [{ country: "TW", number: "2" }], [], 1)).toEqual([m]);
  });
  it("the binder is renumbered on unbind; lists are validated", () => {
    expect(whoGetsNewNumber({ initiator_id: "a", partner_id: "b" })).toBe("a");
    expect(validateMemberNumbers("x", 1)).toMatchObject({ ok: false, reason: "type" });
  });
});
