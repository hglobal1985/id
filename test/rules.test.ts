import { describe, it, expect } from "vitest";
import { checkRequestedScope, formatScope, hasScopes } from "../src/oidc/scopes";
import { isSafeReturnPath, matchRegisteredUri } from "../src/oidc/uris";
import { base64url, isValidCodeVerifier, s256Challenge, timingSafeEqual, utf8, uuidv7, verifyPkceS256 } from "../src/lib/crypto";
import { importSigningKey, signJwt, verifyJwt } from "../src/lib/jwt";
import { escapeHtml } from "../src/web/pages";

describe("scopes", () => {
  const allowed = "openid profile amway.read";
  it("requires openid and rejects unknown or unregistered scopes", () => {
    expect(checkRequestedScope("profile", allowed)).toMatchObject({ ok: false, reason: "missing_openid" });
    expect(checkRequestedScope("openid admin", allowed)).toMatchObject({ ok: false, reason: "unknown_scope", scope: "admin" });
    expect(checkRequestedScope("openid amway.write", allowed)).toMatchObject({ ok: false, reason: "not_allowed" });
    expect(checkRequestedScope("amway.read openid openid", allowed)).toEqual({ ok: true, scopes: ["openid", "amway.read"] });
  });
  it("formats in a stable order and checks grants", () => {
    expect(formatScope(["amway.read", "openid", "profile"])).toBe("openid profile amway.read");
    expect(hasScopes("openid profile", ["profile"])).toBe(true);
    expect(hasScopes("openid", ["profile"])).toBe(false);
  });
});

describe("redirect URIs", () => {
  it("allows only exact https URLs", () => {
    expect(matchRegisteredUri("https://a.example/cb", ["https://a.example/cb"])).toBe(true);
    expect(matchRegisteredUri("https://a.example/cb/", ["https://a.example/cb"])).toBe(false);
    expect(matchRegisteredUri("https://a.example/cb?x=1", ["https://a.example/cb"])).toBe(false);
  });
  it("return paths stay on this origin", () => {
    expect(isSafeReturnPath("/oauth/authorize?a=1")).toBe(true);
    for (const bad of ["//evil.example", "/\\evil.example", "https://evil.example", "evil", "/a b"]) expect(isSafeReturnPath(bad)).toBe(false);
  });
});

describe("PKCE and crypto", () => {
  it("matches the RFC 7636 appendix B example", async () => {
    const v = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    expect(await s256Challenge(v)).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    expect(await verifyPkceS256(v, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")).toBe(true);
    expect(await verifyPkceS256("short", "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")).toBe(false);
    expect(isValidCodeVerifier("a".repeat(129))).toBe(false);
  });
  it("compares in constant time and makes UUIDv7 ids", () => {
    expect(timingSafeEqual("abc", "abc")).toBe(true);
    expect(timingSafeEqual("abc", "abd")).toBe(false);
    expect(timingSafeEqual("abc", "abcd")).toBe(false);
    expect(uuidv7()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
  it("escapes HTML", () => {
    expect(escapeHtml(`<a href="x">'&`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;");
  });
});

describe("JWT", () => {
  it("verifies RS256 and rejects alg none, wrong issuer, audience and expiry", async () => {
    const { privateKey } = (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const key = await importSigningKey(JSON.stringify({ ...(await crypto.subtle.exportKey("jwk", privateKey)), kid: "k1" }));
    const now = 1_800_000_000;
    const tok = await signJwt({ iss: "https://i", aud: "c", sub: "s", exp: now + 60 }, key);
    const keys = [key.publicJwk];
    expect((await verifyJwt(tok, keys, { issuer: "https://i", audience: "c", now })).sub).toBe("s");
    await expect(verifyJwt(tok, keys, { issuer: "https://other", now })).rejects.toThrow("iss");
    await expect(verifyJwt(tok, keys, { issuer: "https://i", audience: "x", now })).rejects.toThrow("aud");
    await expect(verifyJwt(tok, keys, { issuer: "https://i", now: now + 600 })).rejects.toThrow("exp");
    const [, p] = tok.split(".");
    const none = `${base64url(utf8(JSON.stringify({ alg: "none", kid: "k1" })))}.${p}.`;
    await expect(verifyJwt(none, keys, { issuer: "https://i", now })).rejects.toThrow("alg");
  });
});

import { initialsOf, tileClass } from "../src/web/initials";
import { trafficLights } from "../src/admin/lights";
import { charUnits, clipName, rankBadge, textUnits } from "../src/web/nav-text";
import { PUBLIC_CODE_SQL, publicCode, publicId, retiredPublicCode } from "../src/profile/member-number";
import { createTestD1 } from "./helpers/d1.mjs";

describe("member center helpers", () => {
  it("initials: family + given name for Chinese, first + last for Latin, H when empty", () => {
    expect(initialsOf("王小明")).toBe("王小");
    expect(initialsOf("John Smith")).toBe("JS");
    expect(initialsOf("甲")).toBe("甲");
    expect(initialsOf("  ")).toBe("H");
    expect(initialsOf(null)).toBe("H");
  });
  it("App tile colour class is stable and one of c0–c7", () => {
    expect(tileClass("learn")).toBe(tileClass("learn"));
    expect(tileClass("learn")).toMatch(/^c[0-7]$/);
  });
  it("traffic lights: green when quiet, yellow when something waits, red when overdue or stopped", () => {
    const quiet = { appStatuses: ["active"], invalidApps: 0, pendingReviews: 0, oldestReviewDays: null };
    expect(trafficLights(quiet).every((l) => l.color === "green")).toBe(true);
    const c = (over: object) => Object.fromEntries(trafficLights({ ...quiet, ...over }).map((l) => [l.key, l.color]));
    expect(c({ appStatuses: ["active", "paused"] }).apps).toBe("yellow");
    expect(c({ appStatuses: ["killed"] }).apps).toBe("red");
    expect(c({ pendingReviews: 2, oldestReviewDays: 1 }).reviews).toBe("green");
    expect(c({ pendingReviews: 2, oldestReviewDays: 4 }).reviews).toBe("yellow");
    expect(c({ pendingReviews: 2, oldestReviewDays: 8 }).reviews).toBe("red");
    expect(c({ invalidApps: 1 }).invalid_apps).toBe("red");
  });
});

describe("main menu text", () => {
  it("cuts names to 4 Chinese-character widths", () => {
    expect(clipName("王小明")).toBe("王小明");
    expect(clipName("王小明明明")).toBe("王小明明…");
    expect(clipName("Al")).toBe("Al");
    expect(clipName("Alexander Smith")).toBe("Alexand…"); // about 4 character widths of Latin letters
    expect(charUnits("王")).toBe(1);
    expect(textUnits("12%")).toBeCloseTo(1.65);
  });
  it("rank box: 創辦人 becomes F and the font shrinks to fit five characters", () => {
    expect(rankBadge("創辦人鑽石")).toEqual({ text: "F鑽石", size: 0 });
    expect(rankBadge("12%初階")).toEqual({ text: "12%初階", size: 0 });
    expect(rankBadge("創辦人執行專才鑽石")).toEqual({ text: "F執行專才鑽石", size: 2 });
    expect(rankBadge("創辦人雙鑽石")?.size).toBe(0);
    expect(rankBadge("很長很長很長很長的獎銜")?.size).toBe(3);
    expect(rankBadge("無")).toBeNull();
    expect(rankBadge(null)).toBeNull();
  });
  it("public identifier: country code and number, joined, never doubled", () => {
    expect(publicId({ country: "TW", number: "9475831" })).toBe("TW9475831");
    expect(publicId({ country: "TW", number: "TW0112342" })).toBe("TW0112342");
    expect(publicId({ country: "JP", number: "0123" })).toBe("JP0123");
  });
  it("old public codes: the code before a change is remembered, an unchanged code is not; the SQL form agrees", () => {
    const a = { country: "TW", number: "9475831" };
    expect(publicCode({ country: "TW", number: "TW0112342" })).toBe("TW0112342");
    expect(retiredPublicCode(a, { country: "TW", number: "1112223" })).toBe("TW9475831"); // number changed
    expect(retiredPublicCode(a, { country: "JP", number: "9475831" })).toBe("TW9475831"); // country changed
    expect(retiredPublicCode(a, { country: "TW", number: "9475831" })).toBeNull(); // same code (only later entries changed)
    expect(retiredPublicCode({ country: "TW", number: "TW0112342" }, { country: "TW", number: "0112342" })).toBeNull(); // same code written both ways
    expect(retiredPublicCode(a, null)).toBe("TW9475831"); // numbers removed
    expect(retiredPublicCode(null, a)).toBeNull(); // first number ever
    const db = createTestD1();
    for (const e of [a, { country: "TW", number: "TW0112342" }, { country: "JP", number: "0123" }]) {
      expect((db.raw.prepare(`SELECT ${PUBLIC_CODE_SQL} AS c FROM (SELECT ? AS country, ? AS number) n`).get(e.country, e.number) as { c: string }).c).toBe(publicCode(e));
    }
  });
});

describe("upline name ladder (杜杜龍 2026-12-07)", () => {
  it("keeps a name only in the highest pool and moves the uses there", async () => {
    const { ladderMoves, suggestionPools, followingPools, resolvePool } = await import("../src/vocab/terms");
    expect(
      ladderMoves([
        { pool: "upline_platinum", norm: "a", uses: 2 },
        { pool: "upline_diamond", norm: "a", uses: 1 },
        { pool: "upline_crown_ambassador", norm: "a", uses: 1 },
        { pool: "upline_platinum", norm: "b", uses: 3 },
        { pool: "upline_platinum", norm: "c", uses: 1 },
        { pool: "upline_diamond", norm: "c", uses: 1 },
        { pool: "occupation", norm: "c", uses: 9 },
      ]),
    ).toEqual([
      { norm: "a", from: "upline_platinum", to: "upline_crown_ambassador", uses: 2 },
      { norm: "a", from: "upline_diamond", to: "upline_crown_ambassador", uses: 1 },
      { norm: "c", from: "upline_platinum", to: "upline_diamond", uses: 1 },
    ]);
    expect(suggestionPools("upline_platinum")).toEqual(["upline_platinum", "upline_diamond", "upline_crown_ambassador"]);
    expect(suggestionPools("upline_crown_ambassador")).toEqual(["upline_crown_ambassador"]);
    expect(suggestionPools("school")).toEqual(["school"]);
    expect(followingPools("upline_diamond")).toEqual(["upline_platinum", "upline_diamond"]);
    expect(resolvePool("after_meeting_group")).toBe("upline_platinum");
    expect(resolvePool("nope")).toBeNull();
  });
});

describe("Server-Timing on the service endpoints (2026-12-08)", () => {
  it("names the service routes without the App id and only sends the total time", async () => {
    const { serviceRoute, serverTimingValue } = await import("../src/lib/server-timing");
    expect(serviceRoute("POST", "/v1/service/token")).toBe("token");
    expect(serviceRoute("POST", "/v1/apps/learn/members/lookup")).toBe("members.lookup");
    expect(serviceRoute("POST", "/v1/apps/learn/members/resolve-code")).toBe("members.resolve-code");
    expect(serviceRoute("POST", "/v1/apps/learn/contacts/lookup")).toBe("contacts.lookup");
    expect(serviceRoute("POST", "/v1/vocab/suggestions")).toBe("vocab.suggest");
    expect(serviceRoute("GET", "/v1/vocab/suggestions")).toBeNull();
    expect(serviceRoute("GET", "/v1/me")).toBeNull();
    expect(serverTimingValue(12.345, false)).toBe("app;dur=12.3");
    expect(serverTimingValue(3, true)).toBe("app;dur=3, cold");
  });
});

import { RANK_CODE_HISTORY, currentRankCode, rankEnglishName } from "../src/amway/rank-codes";
import { evaluate } from "../src/eligibility/rules";
import { getAmwayField, validateAmwayValue } from "../src/amway/fields";

describe("official rank codes (杜杜龍 2026-12-08)", () => {
  it("map every earlier code to a distinct current code; other codes stay as they are", () => {
    const codes = RANK_CODE_HISTORY.map(([, c]) => c);
    expect(codes).toHaveLength(42);
    expect(new Set(codes).size).toBe(42);
    for (const c of codes) expect(c).toMatch(/^[A-Z][A-Za-z0-9]*(_[A-Za-z0-9]+)*$/);
    expect(currentRankCode("r15b")).toBe("Bronze");
    expect(currentRankCode("g_f_crown_ambassador")).toBe("GAR_Founders_Crown_Ambassador");
    expect(currentRankCode("GARFoundersCrownAmbassador")).toBe("GAR_Founders_Crown_Ambassador"); // handoff 2026-12-09.10
    expect(currentRankCode("Percent12Basic")).toBe("Percent_12_Basic");
    expect(currentRankCode("Founders_Platinum")).toBe("Founders_Platinum");
    expect(currentRankCode("none")).toBe("none");
    expect(currentRankCode("toString")).toBe("toString");
  });

  it("the front end name has spaces; the percent ranks read as percentages", () => {
    expect(rankEnglishName("Founders_Platinum")).toBe("Founders Platinum");
    expect(rankEnglishName("GAR_Founders_Crown_Ambassador")).toBe("GAR Founders Crown Ambassador");
    expect(rankEnglishName("Bronze")).toBe("Bronze");
    expect(rankEnglishName("Percent_3")).toBe("3%");
    expect(rankEnglishName("Percent_12_Basic")).toBe("12% Basic");
    expect(rankEnglishName("none")).toBeNull();
  });

  it("an earlier code sent by an App still works: min_rank and a rank value", () => {
    const ladder = new Map([["Percent_3", 2], ["Founders_Platinum", 15], ["Diamond", 22]]);
    const m = { amwayActive: true, hglobalVerified: true, approvedRank: "Founders_Platinum" };
    expect(evaluate({ audience: "hglobal_verified", min_rank: "f_platinum" }, m, ladder).allowed).toBe(true);
    expect(evaluate({ audience: "hglobal_verified", min_rank: "FoundersPlatinum" }, m, ladder).allowed).toBe(true);
    expect(evaluate({ audience: "hglobal_verified", min_rank: "diamond" }, m, ladder)).toEqual({ allowed: false, reason: "rank_too_low" });
    const def = getAmwayField("rank")!;
    const options = [{ value: "none", label: "無" }, { value: "Bronze", label: "15%銅章" }, { value: "Percent_12_Basic", label: "12%初階" }];
    expect(validateAmwayValue(def, "r15b", options)).toEqual({ ok: true, value: "Bronze" });
    expect(validateAmwayValue(def, "Percent12Basic", options)).toEqual({ ok: true, value: "Percent_12_Basic" });
    expect(validateAmwayValue(def, "r99", options)).toMatchObject({ ok: false, reason: "not_an_option" });
  });
});
