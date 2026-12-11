// Rank badge gallery (ADR 0027, badge sets ADR 0048): the API gives every rank option a badge_url in the member's badge set,
// members choose their set from any App, the pictures are public, the back office manages them per set.
import { describe, it, expect, beforeEach } from "vitest";
import { createApp } from "../src/app";
import { createTestD1, type TestD1 } from "./helpers/d1.mjs";
import { fakeR2, type FakeR2 } from "./helpers/r2";
import { createSession, upsertMemberByGoogle } from "../src/db/identity";
import { issueTokens } from "../src/oidc/tokens";
import { defaultDeps } from "../src/deps";
import type { Env } from "../src/env";

const ISSUER = "https://id.test.example";
const SCOPE = "openid profile.read amway.read amway.write";
const jwk = await (async () => {
  const { privateKey } = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return JSON.stringify({ ...(await crypto.subtle.exportKey("jwk", privateKey)), kid: "badge-test" });
})();

/** The header of a PNG of the given size (the server only reads the header). */
function png(w: number, h: number, extra = 0): Uint8Array {
  const b = new Uint8Array(33 + extra);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const dv = new DataView(b.buffer);
  dv.setUint32(16, w);
  dv.setUint32(20, h);
  return b;
}

let db: TestD1;
let r2: FakeR2;
let env: Env;
let app: ReturnType<typeof createApp>;

async function person(sub: string, roles: string[] = []) {
  const { member } = await upsertMemberByGoogle(db, { sub, emailVerified: true, name: sub }, "TW", new Date(), "r");
  const { token: cookie, session } = await createSession(db, member.id, new Date());
  for (const r of roles) db.raw.prepare("INSERT INTO staff_roles (member_id, role, granted_at) VALUES (?, ?, 'x')").run(member.id, r);
  const token = (await issueTokens(env, defaultDeps, ISSUER, { clientId: "app", memberId: member.id, sessionId: session.id, scope: SCOPE, authTime: 0 })).access_token;
  return { cookie, token };
}
beforeEach(() => {
  db = createTestD1();
  r2 = fakeR2();
  env = { DB: db, ENVIRONMENT: "test", ISSUER, OIDC_SIGNING_JWK: jwk, FILES: r2 as unknown as R2Bucket } as Env;
  app = createApp();
  db.raw.prepare("INSERT INTO oauth_clients (client_id, name, token_endpoint_auth_method, redirect_uris, allowed_scopes, status, created_at, updated_at) VALUES ('app','a','none','[]',?, 'active','x','x')").run(SCOPE);
});
const admin = (p: { cookie: string }, method: string, path: string, body?: Uint8Array) =>
  app.request(path, { method, headers: { cookie: `__Host-hgid_session=${p.cookie}`, ...(method !== "GET" ? { origin: ISSUER } : {}), ...(body ? { "content-type": "image/png" } : {}) }, body }, env);
type Badge = { set: string; width: number; height: number; art_top: number; art_bottom: number; art_left: number; art_right: number; ref_height: number };
type Opt = { value: string; label: string; badge_url?: string | null; badge?: Badge | null; badges?: { set: string; badge_url: string | null; badge: Badge | null }[] };
const rankOptions = async (p: { token: string }) => {
  const r = await app.request("/v1/amway/field-definitions", { headers: { authorization: `Bearer ${p.token}` } }, env);
  expect(r.status).toBe(200);
  return ((await r.json()) as { fields: { key: string; options?: Opt[] }[] }).fields;
};
const rankOpts = async (p: { token: string }) => (await rankOptions(p)).find((f) => f.key === "rank")!.options!;
const bearer = (p: { token: string }, method: string, path: string, body?: unknown) =>
  app.request(path, { method, headers: { authorization: `Bearer ${p.token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined }, env);
const PHOTO = "2019_A60_PHOTO";
const FLAT = "2019_A60_FLAT";

describe("badge sets (獎章版本)", () => {
  it("three sets, 2019_A60_PHOTO is the default; the list is public", async () => {
    const res = await app.request("/v1/badge-sets", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.json()).toEqual({
      default: PHOTO,
      sets: [
        { id: PHOTO, label: "2019 A60 實拍版", is_default: true },
        { id: FLAT, label: "2019 A60 平面版", is_default: false },
        { id: "2016", label: "2016 版", is_default: false },
      ],
    });
  });

  it("a member chooses a set from an App (amway.write); null goes back to the default; unknown sets are refused", async () => {
    const m = await person("m");
    let r = await bearer(m, "GET", "/v1/me/badge-set");
    expect(await r.json()).toMatchObject({ set: PHOTO, chosen: false, default: PHOTO });
    expect((await bearer(m, "PUT", "/v1/me/badge-set", { set: "nope" })).status).toBe(422);
    r = await bearer(m, "PUT", "/v1/me/badge-set", { set: FLAT });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ set: FLAT, chosen: true });
    expect(await (await bearer(m, "GET", "/v1/me/badge-set")).json()).toMatchObject({ set: FLAT, chosen: true });
    // The rank options now carry the member's set.
    const opts = await rankOpts(m);
    expect(opts.find((o) => o.value === "Crown")).toMatchObject({ badge_url: `${ISSUER}/badges/${FLAT}/Crown.png?v=1`, badge: { set: FLAT, width: 380, height: 720, art_top: 71, art_bottom: 642, ref_height: 720 } });
    r = await bearer(m, "PUT", "/v1/me/badge-set", { set: null });
    expect(await r.json()).toMatchObject({ set: PHOTO, chosen: false });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM member_badge_sets").get()?.n).toBe(0);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'badge_set.choose'").get()?.n).toBe(2);
    // Writing needs amway.write.
    db.raw.prepare("UPDATE oauth_clients SET allowed_scopes = 'openid profile.read amway.read' WHERE client_id = 'app'").run();
    const ro = await (async () => {
      const { member } = await upsertMemberByGoogle(db, { sub: "ro", emailVerified: true, name: "ro" }, "TW", new Date(), "r");
      const { session } = await createSession(db, member.id, new Date());
      return { token: (await issueTokens(env, defaultDeps, ISSUER, { clientId: "app", memberId: member.id, sessionId: session.id, scope: "openid profile.read amway.read", authTime: 0 })).access_token };
    })();
    expect((await bearer(ro, "PUT", "/v1/me/badge-set", { set: FLAT })).status).toBe(403);
  });

  it("a set without a rank's picture (2016 has no 15%銅章) shows the default set's", async () => {
    const m = await person("m");
    await bearer(m, "PUT", "/v1/me/badge-set", { set: "2016" });
    const opts = await rankOpts(m);
    expect(opts.find((o) => o.value === "Crown")).toMatchObject({ badge: { set: "2016", width: 307, height: 220, art_top: 0, art_bottom: 220, ref_height: 246 } });
    expect(opts.find((o) => o.value === "Bronze")).toMatchObject({ badge_url: `${ISSUER}/badges/${PHOTO}/Bronze.png?v=1`, badge: { set: PHOTO } });
    expect(opts.find((o) => o.value === "Percent_18")).toMatchObject({ badge_url: `${ISSUER}/badges/${PHOTO}/Percent_18.png?v=1`, badge: { set: PHOTO } });
    // `badges` has every set's own picture (null where the set has none).
    const bronze = opts.find((o) => o.value === "Bronze")!.badges!;
    expect(bronze.map((b) => b.set)).toEqual([PHOTO, FLAT, "2016"]);
    expect(bronze[2]).toEqual({ set: "2016", badge_url: null, badge: null });
    expect(bronze[1]?.badge_url).toBe(`${ISSUER}/badges/${FLAT}/Bronze.png?v=1`);
  });
});

describe("badge_url in the rank options", () => {
  it("35 of the 43 rank options have a badge (default set), the other 8 are null; other option lists are untouched", async () => {
    const m = await person("m");
    const fields = await rankOptions(m);
    const rank = fields.find((f) => f.key === "rank")!.options!;
    expect(rank).toHaveLength(43);
    const nulls = rank.filter((o) => o.badge_url === null).map((o) => o.value).sort();
    expect(nulls).toEqual(["none", "Percent_3", "Percent_6", "Percent_9", "Percent_12", "Percent_12_Basic", "Percent_15", "Percent_21"].sort());
    expect(rank.filter((o) => o.badge_url).length).toBe(35);
    for (const o of rank.filter((x) => x.badge_url === null)) expect(o.badge).toBeNull();
    const dd = rank.find((o) => o.value === "Founders_Double_Diamond")!;
    expect(dd).toMatchObject({ label: "創辦人雙鑽石", short_label: "F.雙鑽石", label_en: "Founders Double Diamond", badge_url: `${ISSUER}/badges/${PHOTO}/Founders_Double_Diamond.png?v=1`, badge: { set: PHOTO, width: 1033, height: 1117, art_top: 98, art_bottom: 955, ref_height: 1392 } });
    expect(rank.find((o) => o.value === "Crown_Ambassador")?.badge).toEqual({ set: PHOTO, width: 801, height: 1001, art_top: 70, art_bottom: 861, art_left: 100, art_right: 679, plate_width: 442, plate_display: 34, full_left: 72, full_top: 64, full_right: 714, full_bottom: 892, ref_height: 1392 });
    expect(rank.find((o) => o.value === "Percent_12_Basic")).toMatchObject({ label: "12%初階", label_en: "12% Basic" });
    expect(rank.find((o) => o.value === "none")).toMatchObject({ label_en: null });
    // 全球獎銜 (ADR 0044): one step above the original, the same picture and artwork range.
    const at = (v: string) => rank.findIndex((o) => o.value === v);
    expect(at("GAR_Executive_Diamond")).toBe(at("Executive_Diamond") + 1);
    expect(at("Founders_Executive_Diamond")).toBe(at("GAR_Executive_Diamond") + 1);
    expect(at("GAR_Founders_Crown_Ambassador")).toBe(rank.length - 1);
    expect(rank.find((o) => o.value === "GAR_Crown_Ambassador")).toMatchObject({ label: "全球獎銜皇冠大使", badge_url: `${ISSUER}/badges/${PHOTO}/GAR_Crown_Ambassador.png?v=1`, badge: { art_top: 70, art_bottom: 861 } });
    expect(rank.find((o) => o.value === "Bronze")?.badge).toEqual({ set: PHOTO, width: 685, height: 685, art_top: 146, art_bottom: 481, art_left: 104, art_right: 569, plate_width: 443, plate_display: 34, full_left: 58, full_top: 91, full_right: 627, full_bottom: 512, ref_height: 1392 });
    // Existing fields stay as they were: still value + label, in the same order.
    expect(rank.slice(0, 2).map((o) => o.value)).toEqual(["none", "Percent_3"]);
    const system = fields.find((f) => f.key === "education_system")?.options ?? [];
    for (const o of system) expect("badge_url" in o).toBe(false);
  });
});

describe("the public picture", () => {
  it("is served from R2 exactly as stored, to anyone, cacheable for a year, as an image only", async () => {
    r2.store.set(`badges/${PHOTO}/Founders_Double_Diamond.png`, { bytes: png(1033, 1117), uploaded: new Date() });
    r2.store.set(`badges/${FLAT}/Founders_Double_Diamond.png`, { bytes: png(380, 720, 3), uploaded: new Date() });
    const res = await app.request(`/badges/${PHOTO}/Founders_Double_Diamond.png?v=1`, {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await res.arrayBuffer()).length).toBe(33);
    expect(new Uint8Array(await (await app.request(`/badges/${FLAT}/Founders_Double_Diamond.png?v=1`, {}, env)).arrayBuffer()).length).toBe(36);
    // The old address (before badge sets) shows the default set's picture, cached for an hour only; old codes still work.
    const old = await app.request("/badges/Founders_Double_Diamond.png?v=1", {}, env);
    expect(new Uint8Array(await old.arrayBuffer()).length).toBe(33);
    expect(old.headers.get("cache-control")).toBe("public, max-age=3600");
    expect((await app.request("/badges/f_double_diamond.png?v=1", {}, env)).status).toBe(200);
    expect((await app.request("/badges/FoundersDoubleDiamond.png?v=1", {}, env)).status).toBe(200);
    // A 全球獎銜 rank without its own picture shows its original's, in the same set.
    const g = await app.request(`/badges/${FLAT}/GAR_Founders_Double_Diamond.png?v=1`, {}, env);
    expect(new Uint8Array(await g.arrayBuffer()).length).toBe(36);
    // A set without the rank (2016 has no 15%銅章) serves the default set's picture.
    r2.store.set(`badges/${PHOTO}/Bronze.png`, { bytes: png(685, 685, 7), uploaded: new Date() });
    expect(new Uint8Array(await (await app.request("/badges/2016/Bronze.png?v=1", {}, env)).arrayBuffer()).length).toBe(40);
    expect(new Uint8Array(await (await app.request("/badges/2016/Percent_18.png?v=1", {}, env)).arrayBuffer()).length).toBe(40);
    expect((await app.request(`/badges/${PHOTO}/GAR_Crown.png?v=1`, {}, env)).status).toBe(404); // the original has no picture in R2 here
    expect((await app.request("/badges/nope.png", {}, env)).status).toBe(404);
    expect((await app.request("/badges/nope/Crown.png", {}, env)).status).toBe(404);
    expect((await app.request("/badges/..%2Favatars%2Fx.png", {}, env)).status).toBe(404);
    expect((await app.request(`/badges/${PHOTO}/Founders_Double_Diamond.png`, {}, { ...env, FILES: undefined } as Env)).status).toBe(404);
  });
});

describe("members/lookup: a member's badge set only changes what that member sees (ADR 0049)", () => {
  it("rank_badge is always in the default set, whatever the looked-up member chose", async () => {
    const { lookupMemberData } = await import("../src/db/member-data");
    const ids: string[] = [];
    for (const [sub, set] of [["a", null], ["b", FLAT]] as const) {
      const { member } = await upsertMemberByGoogle(db, { sub, emailVerified: true, name: sub }, "TW", new Date(), "r");
      ids.push(member.id);
      db.raw.prepare("UPDATE members SET amway_enabled = 1 WHERE id = ?").run(member.id);
      db.raw.prepare("INSERT INTO member_apps (member_id, app_id, first_seen_at, last_seen_at) VALUES (?, 'app', 'x', 'x')").run(member.id);
      db.raw.prepare("INSERT INTO amway_field_values (member_id, field_key, value, value_approved, status, updated_at) VALUES (?, 'rank', '\"Crown\"', 1, 'approved', 'x')").run(member.id);
      if (set) db.raw.prepare("INSERT INTO member_badge_sets (member_id, set_id, updated_at) VALUES (?, ?, 'x')").run(member.id, set);
    }
    const out = await lookupMemberData(db, "app", "test", ids, ["rank"], "r", new Date(), ISSUER);
    expect(out.members.map((x) => [x.badge_set, x.rank_badge?.badge_url])).toEqual([
      [PHOTO, `${ISSUER}/badges/${PHOTO}/Crown.png?v=1`],
      [PHOTO, `${ISSUER}/badges/${PHOTO}/Crown.png?v=1`],
    ]);
  });
});

describe("back office: upload, replace, remove (per set)", () => {
  it("only the super admin; any PNG up to 4 MB kept as is; a replacement changes the address; a new rank gets its badge here", async () => {
    const sa = await person("sa", ["super_admin"]);
    const sec = await person("sec", ["secretary"]);
    expect((await admin(sec, "GET", "/v1/admin/rank-badges")).status).toBe(403);
    expect((await admin(sec, "PUT", "/v1/admin/rank-badges/Percent_15?art_top=100&art_bottom=500", png(380, 720))).status).toBe(403);
    const list = (await (await admin(sa, "GET", "/v1/admin/rank-badges")).json()) as { set: string; sets: unknown[]; ranks: (Opt & { fallback: string | null })[]; storage: boolean };
    expect(list.storage).toBe(true);
    expect(list.set).toBe(PHOTO);
    expect(list.sets).toHaveLength(3);
    expect(list.ranks.filter((r) => r.badge_url).length).toBe(35);
    const l2016 = (await (await admin(sa, "GET", "/v1/admin/rank-badges?set=2016")).json()) as { ranks: (Opt & { fallback: string | null })[] };
    expect(l2016.ranks.filter((r) => r.badge_url).length).toBe(33);
    expect(l2016.ranks.find((r) => r.value === "Bronze")).toMatchObject({ badge_url: null, fallback: `${ISSUER}/badges/${PHOTO}/Bronze.png?v=1` });
    expect((await admin(sa, "GET", "/v1/admin/rank-badges?set=nope")).status).toBe(404);

    // The bad ones.
    expect((await admin(sa, "PUT", "/v1/admin/rank-badges/Percent_15?art_top=100&art_bottom=500", new TextEncoder().encode("<html>not a png at all, but long enough......"))).status).toBe(422);
    expect((await admin(sa, "PUT", "/v1/admin/rank-badges/Percent_15?art_top=500&art_bottom=100", png(380, 720))).status).toBe(422);
    expect((await admin(sa, "PUT", "/v1/admin/rank-badges/Percent_15?art_top=0&art_bottom=721", png(380, 720))).status).toBe(422);
    // 左右緣（ADR 0049）：要一起給、在圖寬範圍內、左 < 右
    expect((await admin(sa, "PUT", "/v1/admin/rank-badges/Percent_15?art_top=100&art_bottom=500&art_left=300&art_right=200", png(380, 720))).status).toBe(422);
    expect((await admin(sa, "PUT", "/v1/admin/rank-badges/Percent_15?art_top=100&art_bottom=500&art_left=0&art_right=381", png(380, 720))).status).toBe(422);
    expect((await admin(sa, "PUT", "/v1/admin/rank-badges/Percent_15?art_top=100&art_bottom=500&art_left=10", png(380, 720))).status).toBe(422);
    expect((await admin(sa, "PUT", "/v1/admin/rank-badges/Percent_15?art_top=0&art_bottom=10", png(5000, 720))).status).toBe(422);
    expect((await admin(sa, "PUT", "/v1/admin/rank-badges/Percent_15?art_top=100&art_bottom=500", png(380, 720, 4 * 1024 * 1024))).status).toBe(413);
    expect((await admin(sa, "PUT", "/v1/admin/rank-badges/nope?art_top=100&art_bottom=500", png(380, 720))).status).toBe(404);
    expect((await admin(sa, "PUT", "/v1/admin/rank-badges/Percent_15?set=nope&art_top=100&art_bottom=500", png(380, 720))).status).toBe(404);
    expect(r2.store.size).toBe(0);

    // A first picture (default set when no set is given): a large picture is kept byte for byte.
    const big = png(1200, 1400, 1024 * 1024);
    let res = await admin(sa, "PUT", "/v1/admin/rank-badges/Percent_15?art_top=120&art_bottom=1300", big);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ saved: true, badge_url: `${ISSUER}/badges/${PHOTO}/Percent_15.png?v=1`, badge: { set: PHOTO, width: 1200, height: 1400, art_top: 120, art_bottom: 1300, art_left: 0, art_right: 1200, ref_height: 1400 } });
    expect(r2.store.get(`badges/${PHOTO}/Percent_15.png`)?.bytes.length).toBe(big.length);
    // A replacement: same file name, new version, so the address changes and caches cannot serve the old one.
    res = await admin(sa, "PUT", "/v1/admin/rank-badges/Percent_15?art_top=130&art_bottom=610&art_left=20&art_right=350", png(380, 720));
    expect(((await res.json()) as { badge_url: string }).badge_url).toBe(`${ISSUER}/badges/${PHOTO}/Percent_15.png?v=2`);
    // Another set.
    expect((await admin(sa, "PUT", `/v1/admin/rank-badges/Percent_15?set=${FLAT}&art_top=1&art_bottom=700`, png(380, 720))).status).toBe(200);
    const m = await person("m");
    expect((await rankOpts(m)).find((o) => o.value === "Percent_15")).toMatchObject({ badge_url: `${ISSUER}/badges/${PHOTO}/Percent_15.png?v=2`, badge: { art_top: 130, art_bottom: 610, art_left: 20, art_right: 350, plate_width: 330, plate_display: 34 } });
    // plate_width (the badge's own width along its tilted edge) is stored when given; nonsense falls back to the artwork width.
    await admin(sa, "PUT", "/v1/admin/rank-badges/Percent_15?art_top=130&art_bottom=610&art_left=20&art_right=350&plate_width=250", png(380, 720));
    expect((await rankOpts(m)).find((o) => o.value === "Percent_15")?.badge).toMatchObject({ plate_width: 250 });
    await admin(sa, "PUT", "/v1/admin/rank-badges/Percent_15?art_top=130&art_bottom=610&art_left=20&art_right=350&plate_width=9999", png(380, 720));
    expect((await rankOpts(m)).find((o) => o.value === "Percent_15")?.badge).toMatchObject({ plate_width: 330 });
    // full_* (the range including the soft shadow): kept when it wraps the artwork inside the picture; otherwise it equals the artwork range.
    await admin(sa, "PUT", "/v1/admin/rank-badges/Percent_15?art_top=130&art_bottom=610&art_left=20&art_right=350&full_left=10&full_top=125&full_right=362&full_bottom=626", png(380, 720));
    expect((await rankOpts(m)).find((o) => o.value === "Percent_15")?.badge).toMatchObject({ full_left: 10, full_top: 125, full_right: 362, full_bottom: 626 });
    await admin(sa, "PUT", "/v1/admin/rank-badges/Percent_15?art_top=130&art_bottom=610&art_left=20&art_right=350&full_left=30&full_top=125&full_right=362&full_bottom=626", png(380, 720));
    expect((await rankOpts(m)).find((o) => o.value === "Percent_15")?.badge).toMatchObject({ full_left: 20, full_top: 130, full_right: 350, full_bottom: 610 });

    // A rank added later (by a migration) is managed the same way.
    db.raw.prepare("INSERT INTO amway_options (field_key, value, label, sort_order, active) VALUES ('rank', 'r27', '27%', 999, 1)").run();
    expect(((await (await admin(sa, "GET", "/v1/admin/rank-badges")).json()) as { ranks: Opt[] }).ranks.find((r) => r.value === "r27")?.badge_url).toBeNull();
    expect((await admin(sa, "PUT", "/v1/admin/rank-badges/r27?art_top=10&art_bottom=700", png(380, 720))).status).toBe(200);

    // Remove from the default set: no badge there; the FLAT picture stays.
    expect((await admin(sa, "DELETE", "/v1/admin/rank-badges/Percent_15")).status).toBe(200);
    expect((await admin(sa, "DELETE", "/v1/admin/rank-badges/Percent_15")).status).toBe(404);
    expect(r2.store.has(`badges/${PHOTO}/Percent_15.png`)).toBe(false);
    expect(r2.store.has(`badges/${FLAT}/Percent_15.png`)).toBe(true);
    expect((await rankOpts(m)).find((o) => o.value === "Percent_15")?.badge_url).toBeNull();
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action IN ('rank_badge.save','rank_badge.remove')").get()?.n).toBe(9); // four saves and one removal
  });

  it("a 全球獎銜 rank follows its original's picture in the same set until it gets its own", async () => {
    const sa = await person("sa", ["super_admin"]);
    const m = await person("m");
    const opt = async (v: string) => (await rankOpts(m)).find((o) => o.value === v);
    // Replacing the original gives the shared rank a new address too, with the new size and artwork range.
    expect((await admin(sa, "PUT", "/v1/admin/rank-badges/Crown?art_top=60&art_bottom=660", png(400, 800))).status).toBe(200);
    expect(await opt("GAR_Crown")).toMatchObject({ badge_url: `${ISSUER}/badges/${PHOTO}/GAR_Crown.png?v=2`, badge: { width: 400, height: 800, art_top: 60, art_bottom: 660 } });
    expect((await app.request(`/badges/${PHOTO}/GAR_Crown.png?v=2`, {}, env)).status).toBe(200);
    // The other sets are untouched.
    expect((await opt("GAR_Crown"))?.badges?.find((b) => b.set === FLAT)?.badge_url).toBe(`${ISSUER}/badges/${FLAT}/GAR_Crown.png?v=1`);
    // Its own picture: from then on it no longer follows.
    expect((await admin(sa, "PUT", "/v1/admin/rank-badges/GAR_Crown?art_top=50&art_bottom=670", png(380, 720, 5))).status).toBe(200);
    expect(r2.store.has(`badges/${PHOTO}/GAR_Crown.png`)).toBe(true);
    expect((await admin(sa, "PUT", "/v1/admin/rank-badges/Crown?art_top=61&art_bottom=661", png(380, 720))).status).toBe(200);
    expect(await opt("GAR_Crown")).toMatchObject({ badge_url: `${ISSUER}/badges/${PHOTO}/GAR_Crown.png?v=3`, badge: { art_top: 50, art_bottom: 670 } });
    // Removing an original removes the badge of the rank that still shared it (in that set).
    expect((await admin(sa, "DELETE", "/v1/admin/rank-badges/Founders_Crown")).status).toBe(200);
    expect((await opt("GAR_Founders_Crown"))?.badge_url).toBeNull();
    expect((await opt("GAR_Crown"))?.badge_url).toBe(`${ISSUER}/badges/${PHOTO}/GAR_Crown.png?v=3`);
  });

  it("without the R2 gallery (local) an upload says so instead of pointing at a missing picture", async () => {
    const sa = await person("sa", ["super_admin"]);
    const noR2 = { ...env, FILES: undefined } as Env;
    const res = await app.request("/v1/admin/rank-badges/Percent_15?art_top=100&art_bottom=500", { method: "PUT", headers: { cookie: `__Host-hgid_session=${sa.cookie}`, origin: ISSUER, "content-type": "image/png" }, body: png(380, 720) }, noR2);
    expect(res.status).toBe(503);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM rank_badges WHERE value = 'Percent_15'").get()?.n).toBe(0);
  });
});
