// Rank badge gallery (ADR 0027): the API gives every rank option a badge_url, the picture is public, the back office manages it.
import { describe, it, expect, beforeEach } from "vitest";
import { createApp } from "../src/app";
import { createTestD1, type TestD1 } from "./helpers/d1.mjs";
import { fakeR2, type FakeR2 } from "./helpers/r2";
import { createSession, upsertMemberByGoogle } from "../src/db/identity";
import { issueTokens } from "../src/oidc/tokens";
import { defaultDeps } from "../src/deps";
import type { Env } from "../src/env";

const ISSUER = "https://id.test.example";
const SCOPE = "openid profile.read amway.read";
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
type Opt = { value: string; label: string; badge_url?: string | null; badge?: { width: number; height: number; art_top: number; art_bottom: number } | null };
const rankOptions = async (p: { token: string }) => {
  const r = await app.request("/v1/amway/field-definitions", { headers: { authorization: `Bearer ${p.token}` } }, env);
  expect(r.status).toBe(200);
  return ((await r.json()) as { fields: { key: string; options?: Opt[] }[] }).fields;
};

describe("badge_url in the rank options", () => {
  it("35 of the 43 rank options have a badge, the other 8 are null; other option lists are untouched", async () => {
    const m = await person("m");
    const fields = await rankOptions(m);
    const rank = fields.find((f) => f.key === "rank")!.options!;
    expect(rank).toHaveLength(43);
    const nulls = rank.filter((o) => o.badge_url === null).map((o) => o.value).sort();
    expect(nulls).toEqual(["none", "Percent_3", "Percent_6", "Percent_9", "Percent_12", "Percent_12_Basic", "Percent_15", "Percent_21"].sort());
    expect(rank.filter((o) => o.badge_url).length).toBe(35);
    for (const o of rank.filter((x) => x.badge_url === null)) expect(o.badge).toBeNull();
    const dd = rank.find((o) => o.value === "Founders_Double_Diamond")!;
    expect(dd).toMatchObject({ label: "創辦人雙鑽石", label_en: "Founders Double Diamond", badge_url: `${ISSUER}/badges/Founders_Double_Diamond.png?v=1`, badge: { width: 380, height: 720, art_top: 138, art_bottom: 594 } });
    expect(rank.find((o) => o.value === "Crown_Ambassador")?.badge).toEqual({ width: 380, height: 720, art_top: 32, art_bottom: 694 });
    expect(rank.find((o) => o.value === "Percent_12_Basic")).toMatchObject({ label: "12%初階", label_en: "12% Basic" });
    expect(rank.find((o) => o.value === "none")).toMatchObject({ label_en: null });
    // 全球獎銜 (ADR 0044): one step above the original, the same picture and artwork range.
    const at = (v: string) => rank.findIndex((o) => o.value === v);
    expect(at("GAR_Executive_Diamond")).toBe(at("Executive_Diamond") + 1);
    expect(at("Founders_Executive_Diamond")).toBe(at("GAR_Executive_Diamond") + 1);
    expect(at("GAR_Founders_Crown_Ambassador")).toBe(rank.length - 1);
    expect(rank.find((o) => o.value === "GAR_Crown_Ambassador")).toMatchObject({ label: "全球獎銜皇冠大使", badge_url: `${ISSUER}/badges/GAR_Crown_Ambassador.png?v=1`, badge: { art_top: 32, art_bottom: 694 } });
    expect(rank.find((o) => o.value === "Bronze")?.badge).toEqual({ width: 380, height: 720, art_top: 257, art_bottom: 463 });
    // Existing fields stay as they were: still value + label, in the same order.
    expect(rank.slice(0, 2).map((o) => o.value)).toEqual(["none", "Percent_3"]);
    const system = fields.find((f) => f.key === "education_system")?.options ?? [];
    for (const o of system) expect("badge_url" in o).toBe(false);
  });
});

describe("the public picture", () => {
  it("is served from R2 to anyone, cacheable for a year, as an image only", async () => {
    r2.store.set("badges/Founders_Double_Diamond.png", { bytes: png(380, 720), uploaded: new Date() });
    const res = await app.request("/badges/Founders_Double_Diamond.png?v=1", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await res.arrayBuffer()).length).toBe(33);
    // An address saved before the official codes (0047) still shows the picture.
    expect((await app.request("/badges/f_double_diamond.png?v=1", {}, env)).status).toBe(200);
    expect((await app.request("/badges/FoundersDoubleDiamond.png?v=1", {}, env)).status).toBe(200);
    // A 全球獎銜 rank without its own picture shows its original's.
    const g = await app.request("/badges/GAR_Founders_Double_Diamond.png?v=1", {}, env);
    expect(g.status).toBe(200);
    expect(new Uint8Array(await g.arrayBuffer()).length).toBe(33);
    expect((await app.request("/badges/GAR_Crown.png?v=1", {}, env)).status).toBe(404); // the original has no picture in R2 here
    // 18% shows the 15%銅章 picture (杜杜龍 2026-12-08), even when an older picture of its own is still stored.
    r2.store.set("badges/Bronze.png", { bytes: png(380, 720, 7), uploaded: new Date() });
    r2.store.set("badges/Percent_18.png", { bytes: png(380, 720, 99), uploaded: new Date() });
    const r18 = await app.request("/badges/Percent_18.png?v=1", {}, env);
    expect(new Uint8Array(await r18.arrayBuffer()).length).toBe(40);
    expect((await app.request("/badges/nope.png", {}, env)).status).toBe(404);
    expect((await app.request("/badges/..%2Favatars%2Fx.png", {}, env)).status).toBe(404);
    expect((await app.request("/badges/Founders_Double_Diamond.png", {}, { ...env, FILES: undefined } as Env)).status).toBe(404);
  });
});

describe("back office: upload, replace, remove", () => {
  it("only the super admin; a picture must be a 380x720 PNG; a replacement changes the address; a new rank gets its badge here", async () => {
    const sa = await person("sa", ["super_admin"]);
    const sec = await person("sec", ["secretary"]);
    expect((await admin(sec, "GET", "/v1/admin/rank-badges")).status).toBe(403);
    expect((await admin(sec, "PUT", "/v1/admin/rank-badges/Percent_15?art_top=100&art_bottom=500", png(380, 720))).status).toBe(403);
    const list = (await (await admin(sa, "GET", "/v1/admin/rank-badges")).json()) as { ranks: Opt[]; storage: boolean };
    expect(list.storage).toBe(true);
    expect(list.ranks.filter((r) => r.badge_url).length).toBe(35);

    // The bad ones.
    expect((await admin(sa, "PUT", "/v1/admin/rank-badges/Percent_15?art_top=100&art_bottom=500", png(380, 700))).status).toBe(422);
    expect((await admin(sa, "PUT", "/v1/admin/rank-badges/Percent_15?art_top=100&art_bottom=500", new TextEncoder().encode("<html>not a png at all, but long enough......"))).status).toBe(422);
    expect((await admin(sa, "PUT", "/v1/admin/rank-badges/Percent_15?art_top=500&art_bottom=100", png(380, 720))).status).toBe(422);
    expect((await admin(sa, "PUT", "/v1/admin/rank-badges/Percent_15?art_top=0&art_bottom=721", png(380, 720))).status).toBe(422);
    expect((await admin(sa, "PUT", "/v1/admin/rank-badges/Percent_15?art_top=100&art_bottom=500", png(380, 720, 257 * 1024))).status).toBe(413);
    expect((await admin(sa, "PUT", "/v1/admin/rank-badges/nope?art_top=100&art_bottom=500", png(380, 720))).status).toBe(404);
    expect(r2.store.size).toBe(0);

    // A first picture for a rank without one.
    let res = await admin(sa, "PUT", "/v1/admin/rank-badges/Percent_15?art_top=120&art_bottom=600", png(380, 720));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ saved: true, badge_url: `${ISSUER}/badges/Percent_15.png?v=1`, badge: { art_top: 120, art_bottom: 600 } });
    expect(r2.store.has("badges/Percent_15.png")).toBe(true);
    // A replacement: same file name, new version, so the address changes and caches cannot serve the old one.
    res = await admin(sa, "PUT", "/v1/admin/rank-badges/Percent_15?art_top=130&art_bottom=610", png(380, 720));
    expect(((await res.json()) as { badge_url: string }).badge_url).toBe(`${ISSUER}/badges/Percent_15.png?v=2`);
    const m = await person("m");
    expect((await rankOptions(m)).find((f) => f.key === "rank")!.options!.find((o) => o.value === "Percent_15")).toMatchObject({ badge_url: `${ISSUER}/badges/Percent_15.png?v=2`, badge: { art_top: 130, art_bottom: 610 } });

    // A rank added later (by a migration) is managed the same way.
    db.raw.prepare("INSERT INTO amway_options (field_key, value, label, sort_order, active) VALUES ('rank', 'r27', '27%', 999, 1)").run();
    expect(((await (await admin(sa, "GET", "/v1/admin/rank-badges")).json()) as { ranks: Opt[] }).ranks.find((r) => r.value === "r27")?.badge_url).toBeNull();
    expect((await admin(sa, "PUT", "/v1/admin/rank-badges/r27?art_top=10&art_bottom=700", png(380, 720))).status).toBe(200);

    // Remove: back to "no badge", the picture is gone.
    expect((await admin(sa, "DELETE", "/v1/admin/rank-badges/Percent_15")).status).toBe(200);
    expect((await admin(sa, "DELETE", "/v1/admin/rank-badges/Percent_15")).status).toBe(404);
    expect(r2.store.has("badges/Percent_15.png")).toBe(false);
    expect((await rankOptions(m)).find((f) => f.key === "rank")!.options!.find((o) => o.value === "Percent_15")?.badge_url).toBeNull();
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action IN ('rank_badge.save','rank_badge.remove')").get()?.n).toBe(4); // three saves and one removal
  });

  it("a 全球獎銜 rank follows its original's picture until it gets its own", async () => {
    const sa = await person("sa", ["super_admin"]);
    const m = await person("m");
    const opt = async (v: string) => (await rankOptions(m)).find((f) => f.key === "rank")!.options!.find((o) => o.value === v);
    // Replacing the original gives the shared rank a new address too, with the new artwork range.
    expect((await admin(sa, "PUT", "/v1/admin/rank-badges/Crown?art_top=60&art_bottom=660", png(380, 720))).status).toBe(200);
    expect(await opt("GAR_Crown")).toMatchObject({ badge_url: `${ISSUER}/badges/GAR_Crown.png?v=2`, badge: { art_top: 60, art_bottom: 660 } });
    expect((await app.request("/badges/GAR_Crown.png?v=2", {}, env)).status).toBe(200);
    // Its own picture: from then on it no longer follows.
    expect((await admin(sa, "PUT", "/v1/admin/rank-badges/GAR_Crown?art_top=50&art_bottom=670", png(380, 720, 5))).status).toBe(200);
    expect(r2.store.has("badges/GAR_Crown.png")).toBe(true);
    expect((await admin(sa, "PUT", "/v1/admin/rank-badges/Crown?art_top=61&art_bottom=661", png(380, 720))).status).toBe(200);
    expect(await opt("GAR_Crown")).toMatchObject({ badge_url: `${ISSUER}/badges/GAR_Crown.png?v=3`, badge: { art_top: 50, art_bottom: 670 } });
    // Removing an original removes the badge of the rank that still shared it.
    expect((await admin(sa, "DELETE", "/v1/admin/rank-badges/Founders_Crown")).status).toBe(200);
    expect((await opt("GAR_Founders_Crown"))?.badge_url).toBeNull();
    expect((await opt("GAR_Crown"))?.badge_url).toBe(`${ISSUER}/badges/GAR_Crown.png?v=3`);
  });

  it("without the R2 gallery (local) an upload says so instead of pointing at a missing picture", async () => {
    const sa = await person("sa", ["super_admin"]);
    const noR2 = { ...env, FILES: undefined } as Env;
    const res = await app.request("/v1/admin/rank-badges/Percent_15?art_top=100&art_bottom=500", { method: "PUT", headers: { cookie: `__Host-hgid_session=${sa.cookie}`, origin: ISSUER, "content-type": "image/png" }, body: png(380, 720) }, noR2);
    expect(res.status).toBe(503);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM rank_badges WHERE value = 'Percent_15'").get()?.n).toBe(0);
  });
});
