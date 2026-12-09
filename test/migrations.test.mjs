import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RANK_CODE_HISTORY } from "../src/amway/rank-codes.ts";

// vite strips the "node:" prefix, so load the experimental sqlite module via require.
const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite");

const dir = fileURLToPath(new URL("../migrations/", import.meta.url));
const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
// Every new table must be added to test/tables.json (same rule as the Starry system).
const expectedTables = JSON.parse(readFileSync(new URL("./tables.json", import.meta.url), "utf8"));

describe("D1 migrations", () => {
  it("are numbered 0001.. without gaps or duplicates", () => {
    files.forEach((name, i) => {
      expect(name).toMatch(/^\d{4}_[a-z0-9_]+\.sql$/);
      expect(Number(name.slice(0, 4))).toBe(i + 1);
    });
  });

  it("apply in order on an empty database and create exactly the registered tables", () => {
    const db = new DatabaseSync(":memory:");
    for (const f of files) db.exec(readFileSync(join(dir, f), "utf8"));
    const rows = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all();
    expect(rows.map((r) => r.name)).toEqual([...expectedTables].sort());
    db.close();
  });

  it("seed the owner's corrected rank ladder (low to high) and no member data", () => {
    const db = new DatabaseSync(":memory:");
    for (const f of files) db.exec(readFileSync(join(dir, f), "utf8"));
    const ranks = db.prepare("SELECT label FROM amway_options WHERE field_key = 'rank' AND active = 1 ORDER BY sort_order").all();
    expect(ranks.map((r) => r.label)).toEqual([
      "無", "3%", "6%", "9%", "12%", "12%初階", "15%", "15%銅章", "18%", "21%", "銀章", "金章", "白金", "紅寶石",
      "創辦人白金", "創辦人紅寶石", "明珠", "藍寶石", "創辦人藍寶石", "翡翠", "創辦人翡翠", "鑽石", "創辦人鑽石",
      "執行專才鑽石", "全球獎銜執行專才鑽石", "創辦人執行專才鑽石", "全球獎銜創辦人執行專才鑽石",
      "雙鑽石", "全球獎銜雙鑽石", "創辦人雙鑽石", "全球獎銜創辦人雙鑽石",
      "參鑽石", "全球獎銜參鑽石", "創辦人參鑽石", "全球獎銜創辦人參鑽石",
      "皇冠", "全球獎銜皇冠", "創辦人皇冠", "全球獎銜創辦人皇冠",
      "皇冠大使", "全球獎銜皇冠大使", "創辦人皇冠大使", "全球獎銜創辦人皇冠大使",
    ]);
    // 0043: the 43-step ladder is numbered position x 10, strictly increasing, with no two ranks on the same step.
    const orders = db.prepare("SELECT sort_order FROM amway_options WHERE field_key = 'rank' ORDER BY sort_order").all().map((r) => r.sort_order);
    expect(orders).toEqual(Array.from({ length: 43 }, (_, i) => (i + 1) * 10));
    // Each 全球獎銜 rank shows its original's badge picture.
    // 0049 (badge sets): the same in every set; 2016 has no 15%銅章, so its 18% is missing too (the default set's shows).
    const shared = db.prepare("SELECT set_id, value, image_of, width, height, art_top, art_bottom, art_left, art_right FROM rank_badges WHERE image_of IS NOT NULL ORDER BY set_id, value").all();
    expect(shared.filter((b) => b.set_id === "2019_A60_FLAT")).toHaveLength(11); // the 10 全球獎銜 ranks, and 18% showing the 15%銅章 picture (0045)
    expect(shared.filter((b) => b.set_id === "2019_A60_PHOTO")).toHaveLength(11);
    expect(shared.filter((b) => b.set_id === "2016")).toHaveLength(10);
    for (const b of shared) {
      expect(b.value).toBe(b.value === "Percent_18" ? "Percent_18" : `GAR_${b.image_of}`);
      if (b.value === "Percent_18") expect(b.image_of).toBe("Bronze");
      const o = db.prepare("SELECT width, height, art_top, art_bottom, art_left, art_right FROM rank_badges WHERE set_id = ? AND value = ?").get(b.set_id, b.image_of);
      expect([b.width, b.height, b.art_top, b.art_bottom, b.art_left, b.art_right]).toEqual([o.width, o.height, o.art_top, o.art_bottom, o.art_left, o.art_right]);
    }
    // 0050: every picture has its measured left and right edge inside the picture (the 2016 pictures have no side margin).
    const sides = db.prepare("SELECT set_id, value, width, art_left, art_right FROM rank_badges").all();
    for (const b of sides) {
      expect(b.art_left).toBeGreaterThanOrEqual(0);
      expect(b.art_right).toBeGreaterThan(b.art_left);
      expect(b.art_right).toBeLessThanOrEqual(b.width);
    }
    expect(sides.filter((b) => b.set_id !== "2016" && b.art_left === 0)).toEqual([]); // the photo and flat sets all have a margin, so none was left unmeasured
    expect(db.prepare("SELECT art_left, art_right FROM rank_badges WHERE set_id = '2019_A60_PHOTO' AND value = 'Bronze'").get()).toEqual({ art_left: 104, art_right: 569 });
    // 0052: every picture has its plate width (the badge's own width along its tilted edge); the photo set is tilted, so it is narrower than the artwork box.
    expect(db.prepare("SELECT COUNT(*) AS n FROM rank_badges WHERE plate_width < 1").get().n).toBe(0);
    expect(db.prepare("SELECT plate_width FROM rank_badges WHERE set_id = '2019_A60_PHOTO' AND value = 'Diamond'").get()).toEqual({ plate_width: 575 });
    expect(db.prepare("SELECT id, plate_display FROM badge_sets ORDER BY id").all()).toEqual([{ id: "2016", plate_display: 58 }, { id: "2019_A60_FLAT", plate_display: 34 }, { id: "2019_A60_PHOTO", plate_display: 34 }]);
    // 0053: every picture has its range including the soft shadow, wrapping the artwork; the flat set's shadow is on the right and below.
    expect(db.prepare("SELECT COUNT(*) AS n FROM rank_badges WHERE full_left < 0 OR full_left > art_left OR full_top > art_top OR full_right < art_right OR full_bottom < art_bottom OR full_right > width OR full_bottom > height").get().n).toBe(0);
    expect(db.prepare("SELECT full_left, full_top, full_right, full_bottom FROM rank_badges WHERE set_id = '2019_A60_FLAT' AND value = 'Diamond'").get()).toEqual({ full_left: 25, full_top: 137, full_right: 360, full_bottom: 594 });
    expect(db.prepare("SELECT id FROM badge_sets WHERE is_default = 1").all().map((r) => r.id)).toEqual(["2019_A60_PHOTO"]);
    expect(db.prepare("SELECT set_id, COUNT(*) AS n FROM rank_badges GROUP BY set_id ORDER BY set_id").all()).toEqual([
      { set_id: "2016", n: 33 },
      { set_id: "2019_A60_FLAT", n: 35 },
      { set_id: "2019_A60_PHOTO", n: 35 },
    ]);
    // 0047: every code is the official English name (the badge file names), listed in src/amway/rank-codes.ts.
    const codes = db.prepare("SELECT value FROM amway_options WHERE field_key = 'rank' ORDER BY sort_order").all().map((r) => r.value);
    expect(codes).toEqual(["none", ...RANK_CODE_HISTORY.map(([, code]) => code)]);
    expect(codes.slice(7, 24)).toEqual(["Bronze", "Percent_18", "Percent_21", "Silver_Producer", "Gold_Producer", "Platinum", "Ruby", "Founders_Platinum", "Founders_Ruby",
      "Pearl", "Sapphire", "Founders_Sapphire", "Emerald", "Founders_Emerald", "Diamond", "Founders_Diamond", "Executive_Diamond"]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM rank_badges WHERE value NOT IN (SELECT value FROM amway_options WHERE field_key = 'rank')").get().n).toBe(0);
    // 「鑽石級以上」 was withdrawn in 0010.
    expect(db.prepare("SELECT COUNT(*) AS n FROM amway_options WHERE field_key = 'rank' AND value = 'diamond_plus'").get().n).toBe(0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM members").get().n).toBe(0);
    db.close();
  });

  it("0047 and 0048 rename the rank codes members hold, wait for review with, and asked for", () => {
    const db = new DatabaseSync(":memory:");
    for (const f of files.filter((x) => Number(x.slice(0, 4)) < 47)) db.exec(readFileSync(join(dir, f), "utf8"));
    db.exec("INSERT INTO members (id, google_sub, status, created_at, updated_at) VALUES ('m1', 's1', 'active', 'x', 'x'), ('m2', 's2', 'active', 'x', 'x')");
    const put = db.prepare("INSERT INTO amway_field_values (member_id, field_key, value, pending_value, status, updated_at) VALUES (?, ?, ?, ?, 'pending', 'x')");
    put.run("m1", "rank", '"f_platinum"', '"g_f_crown"');
    put.run("m2", "rank", '"none"', null);
    put.run("m2", "education_center", '"r03"', null); // not a rank field: left alone
    db.exec(`INSERT INTO amway_review_requests (id, member_id, field_key, requested_value, status, created_at) VALUES ('q1', 'm1', 'rank', '"r15b"', 'pending', 'x')`);
    db.exec(readFileSync(join(dir, files.find((x) => x.startsWith("0047"))), "utf8"));
    const v = db.prepare("SELECT member_id, field_key, value, pending_value FROM amway_field_values ORDER BY member_id, field_key").all();
    expect(v.map((r) => [r.member_id, r.field_key, r.value, r.pending_value])).toEqual([
      ["m1", "rank", '"FoundersPlatinum"', '"GARFoundersCrown"'],
      ["m2", "education_center", '"r03"', null],
      ["m2", "rank", '"none"', null],
    ]);
    expect(db.prepare("SELECT requested_value FROM amway_review_requests").get().requested_value).toBe('"Bronze"');
    expect(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'rank_rename'").get().n).toBe(0);
    // 0048: the words get "_" between them (Founders_Platinum); one-word codes stay.
    db.exec(readFileSync(join(dir, files.find((x) => x.startsWith("0048"))), "utf8"));
    expect(db.prepare("SELECT value, pending_value FROM amway_field_values WHERE member_id = 'm1'").get()).toEqual({ value: '"Founders_Platinum"', pending_value: '"GAR_Founders_Crown"' });
    expect(db.prepare("SELECT requested_value FROM amway_review_requests").get().requested_value).toBe('"Bronze"');
    expect(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'rank_rename'").get().n).toBe(0);
    db.close();
  });

  it("0044 folds the 會後會小組 words into 上手白金 and keeps each upline name in the highest pool only", () => {
    const db = new DatabaseSync(":memory:");
    for (const f of files.filter((x) => Number(x.slice(0, 4)) < 44)) db.exec(readFileSync(join(dir, f), "utf8"));
    const ts = "2026-12-07T10:00:00+08:00";
    const ins = db.prepare("INSERT INTO vocab_terms (pool, norm, term, uses, hglobal, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)");
    for (const [pool, n, u] of [["after_meeting_group", "不固定", 2], ["after_meeting_group", "星光", 3], ["after_meeting_group", "王", 1], ["upline_platinum", "王", 4], ["upline_platinum", "李", 1], ["upline_diamond", "李", 2], ["upline_diamond", "陳", 1], ["upline_crown_ambassador", "陳", 1], ["school", "李", 7]]) ins.run(pool, n, n, u, ts, ts);
    db.exec(readFileSync(join(dir, files.find((x) => x.startsWith("0044"))), "utf8"));
    const rows = db.prepare("SELECT pool, norm, uses FROM vocab_terms WHERE pool IN ('school', 'after_meeting_group', 'upline_platinum', 'upline_diamond', 'upline_crown_ambassador') ORDER BY pool, norm").all().map((r) => ({ ...r }));
    expect(rows).toEqual([
      { pool: "school", norm: "李", uses: 7 },
      { pool: "upline_crown_ambassador", norm: "陳", uses: 2 },
      { pool: "upline_diamond", norm: "李", uses: 3 },
      { pool: "upline_platinum", norm: "星光", uses: 3 },
      { pool: "upline_platinum", norm: "王", uses: 5 },
    ]);
    db.close();
  });

  it("0013 converts existing data: legal name deleted, interests+skills merged, text lists, free-text Amway fields", () => {
    const db = new DatabaseSync(":memory:");
    for (const f of files.filter((x) => Number(x.slice(0, 4)) < 13)) db.exec(readFileSync(join(dir, f), "utf8"));
    const ts = "2026-11-10T10:00:00+08:00";
    db.exec(`INSERT INTO members (id, google_sub, status, created_at, updated_at) VALUES ('m1','g1','active','${ts}','${ts}'), ('m2','g2','active','${ts}','${ts}')`);
    const pv = db.prepare("INSERT INTO profile_field_values (member_id, field_key, value, updated_at) VALUES (?, ?, ?, ?)");
    pv.run("m1", "primary_name", JSON.stringify("王小明"), ts);
    pv.run("m1", "interests", JSON.stringify(["閱讀", "旅行"]), ts);
    pv.run("m1", "skills", JSON.stringify(["旅行", "攝影"]), ts);
    pv.run("m2", "skills", JSON.stringify(["程式"]), ts);
    pv.run("m1", "occupation", JSON.stringify("工程師"), ts);
    pv.run("m1", "organization", JSON.stringify("某公司"), ts);
    db.prepare("INSERT INTO profile_visibility (member_id, field_key, visibility, updated_at) VALUES ('m1','skills','public',?)").run(ts);
    const av = db.prepare("INSERT INTO amway_field_values (member_id, field_key, value, pending_value, status, updated_at) VALUES (?, ?, ?, ?, 'not_required', ?)");
    av.run("m1", "education_system", JSON.stringify({ option: "hglobal", custom_text: null }), null, ts);
    av.run("m2", "education_system", null, JSON.stringify({ option: "other", custom_text: "某體系" }), ts);
    av.run("m1", "upline_diamond", JSON.stringify({ option: "other", custom_text: "陳大華" }), null, ts);
    av.run("m2", "upline_diamond", JSON.stringify({ option: "other", custom_text: "陳大華" }), null, ts);
    av.run("m1", "rank", JSON.stringify("12"), null, ts);
    db.exec(readFileSync(join(dir, files.find((x) => x.startsWith("0013"))), "utf8"));

    const val = (m, k) => { const r = db.prepare("SELECT value FROM profile_field_values WHERE member_id = ? AND field_key = ?").get(m, k); return r ? JSON.parse(r.value) : null; };
    expect(val("m1", "primary_name")).toBeNull();
    expect(val("m1", "skills")).toBeNull();
    expect(val("m1", "interests").sort()).toEqual(["攝影", "旅行", "閱讀"]);
    expect(val("m2", "interests")).toEqual(["程式"]);
    expect(val("m1", "occupation")).toEqual(["工程師"]);
    expect(val("m1", "organization")).toEqual(["某公司"]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM profile_visibility WHERE field_key = 'skills'").get().n).toBe(0);
    const am = (m, k) => db.prepare("SELECT value, pending_value FROM amway_field_values WHERE member_id = ? AND field_key = ?").get(m, k);
    expect(JSON.parse(am("m1", "education_system").value)).toBe("H-Global1985");
    expect(JSON.parse(am("m2", "education_system").pending_value)).toBe("某體系");
    expect(JSON.parse(am("m1", "upline_diamond").value)).toBe("陳大華");
    expect(JSON.parse(am("m1", "rank").value)).toBe("12");
    const terms = db.prepare("SELECT pool, term, uses, hglobal FROM vocab_terms ORDER BY pool, term").all();
    expect(terms).toEqual(expect.arrayContaining([
      { pool: "education_system", term: "H-Global1985", uses: 0, hglobal: 1 },
      { pool: "upline_diamond", term: "陳大華", uses: 2, hglobal: 0 },
    ]));
    db.close();
  });

  it("0015 turns education-center codes into text and seeds the center vocabulary in the owner's order", () => {
    const db = new DatabaseSync(":memory:");
    for (const f of files.filter((x) => Number(x.slice(0, 4)) < 15)) db.exec(readFileSync(join(dir, f), "utf8"));
    const ts = "2026-11-11T10:00:00+08:00";
    db.exec(`INSERT INTO members (id, google_sub, status, created_at, updated_at) VALUES ('m1','g1','active','${ts}','${ts}')`);
    db.exec(`INSERT INTO amway_options (field_key, value, label, sort_order) VALUES ('education_center', 'c_tp', '台北中心', 10)`);
    db.prepare("INSERT INTO amway_field_values (member_id, field_key, value, status, updated_at) VALUES ('m1', 'education_center', ?, 'not_required', ?)").run(JSON.stringify("c_tp"), ts);
    db.exec(readFileSync(join(dir, files.find((x) => x.startsWith("0015"))), "utf8"));
    expect(JSON.parse(db.prepare("SELECT value FROM amway_field_values WHERE member_id = 'm1' AND field_key = 'education_center'").get().value)).toBe("台北中心");
    const centers = db.prepare("SELECT term FROM vocab_terms WHERE pool = 'education_center' ORDER BY sort_order").all().map((r) => r.term);
    expect(centers.slice(0, 5)).toEqual(["無", "飛登", "南京", "自強", "明星"]);
    expect(centers.slice(0, 29).at(-1)).toBe("越南");
    expect(centers).toContain("台北中心"); // options the administrator had defined are kept as terms
    expect(db.prepare("SELECT hglobal FROM vocab_terms WHERE pool = 'education_system' AND term = '寰宇'").get()).toEqual({ hglobal: 1 });
    db.close();
  });

  it("0016 marks an already typed 寰宇 as meaning H-Global1985", () => {
    const db = new DatabaseSync(":memory:");
    for (const f of files.filter((x) => Number(x.slice(0, 4)) < 15)) db.exec(readFileSync(join(dir, f), "utf8"));
    db.exec("INSERT INTO vocab_terms (pool, norm, term, uses, hglobal, created_at, updated_at) VALUES ('education_system', '寰宇', '寰宇', 3, 0, 'x', 'x')");
    for (const f of files.filter((x) => Number(x.slice(0, 4)) >= 15)) db.exec(readFileSync(join(dir, f), "utf8"));
    expect(db.prepare("SELECT hglobal, uses FROM vocab_terms WHERE pool = 'education_system' AND norm = '寰宇'").get()).toEqual({ hglobal: 1, uses: 3 });
    db.close();
  });

  it("0017 deletes nicknames, flags members who changed their number, and replaces the center list", () => {
    const db = new DatabaseSync(":memory:");
    for (const f of files.filter((x) => Number(x.slice(0, 4)) < 17)) db.exec(readFileSync(join(dir, f), "utf8"));
    const ts = "2026-11-11T10:00:00+08:00";
    db.exec(`INSERT INTO members (id, google_sub, status, created_at, updated_at) VALUES ('m1','g1','active','${ts}','${ts}'), ('m2','g2','active','${ts}','${ts}')`);
    db.exec(`INSERT INTO profile_field_values (member_id, field_key, value, updated_at) VALUES ('m1','nickname','"阿明"','${ts}'), ('m1','bio','"hi"','${ts}')`);
    db.exec(`INSERT INTO member_numbers (member_id, position, country, number, updated_at) VALUES ('m1', 0, 'TW', '9475831', '${ts}'), ('m2', 0, 'TW', 'TW0112342', '${ts}')`);
    db.exec(readFileSync(join(dir, files.find((x) => x.startsWith("0017"))), "utf8"));
    expect(db.prepare("SELECT COUNT(*) AS n FROM profile_field_values WHERE field_key = 'nickname'").get().n).toBe(0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM profile_field_values WHERE field_key = 'bio'").get().n).toBe(1);
    expect(db.prepare("SELECT id, number_customized AS c FROM members ORDER BY id").all()).toEqual([{ id: "m1", c: 1 }, { id: "m2", c: 0 }]);
    const centers = db.prepare("SELECT term FROM vocab_terms WHERE pool = 'education_center' ORDER BY sort_order").all().map((r) => r.term);
    expect(centers).toHaveLength(16);
    expect(centers.slice(0, 3)).toEqual(["飛登 013", "飛登蓁分享", "南京 062"]);
    expect(centers.at(-1)).toBe("屏東 221");
    db.close();
  });

  it("0018 turns the old 社群連結 (website) values into custom links and seeds the 18 platforms", () => {
    const db = new DatabaseSync(":memory:");
    for (const f of files.filter((x) => Number(x.slice(0, 4)) < 18)) db.exec(readFileSync(join(dir, f), "utf8"));
    const ts = "2026-11-11T10:00:00+08:00";
    db.exec(`INSERT INTO members (id, google_sub, status, created_at, updated_at) VALUES ('m1','g1','active','${ts}','${ts}')`);
    db.exec(`INSERT INTO profile_field_values (member_id, field_key, value, updated_at) VALUES ('m1','website','"https://me.example.com/"','${ts}')`);
    db.exec(`INSERT INTO profile_visibility (member_id, field_key, visibility, updated_at) VALUES ('m1','website','public','${ts}')`);
    db.exec(readFileSync(join(dir, files.find((x) => x.startsWith("0018"))), "utf8"));
    expect(db.prepare("SELECT platform_key, url FROM social_links").all()).toEqual([{ platform_key: "custom", url: "https://me.example.com/" }]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM profile_field_values WHERE field_key = 'website'").get().n).toBe(0);
    const names = db.prepare("SELECT name FROM social_platforms ORDER BY sort_order").all().map((r) => r.name);
    expect(names).toHaveLength(18);
    expect(names[0]).toBe("安麗分享購");
    expect(names.at(-1)).toBe("自定義");
    expect(db.prepare("SELECT custom FROM social_platforms WHERE key = 'custom'").get().custom).toBe(1);
    db.close();
  });

  it("0019 shows the training system as 寰宇: H-Global1985 values and the suggestion term become 寰宇", () => {
    const db = new DatabaseSync(":memory:");
    for (const f of files.filter((x) => Number(x.slice(0, 4)) < 19)) db.exec(readFileSync(join(dir, f), "utf8"));
    const ts = "2026-11-11T10:00:00+08:00";
    db.exec(`INSERT INTO members (id, google_sub, status, created_at, updated_at) VALUES ('m1','g1','active','${ts}','${ts}'), ('m2','g2','active','${ts}','${ts}')`);
    const av = db.prepare("INSERT INTO amway_field_values (member_id, field_key, value, pending_value, status, updated_at) VALUES (?, 'education_system', ?, ?, 'approved', ?)");
    av.run("m1", JSON.stringify("H-Global1985"), null, ts);
    av.run("m2", null, JSON.stringify("h-global1985"), ts);
    db.exec(`UPDATE vocab_terms SET uses = 4 WHERE pool = 'education_system' AND norm = 'h-global1985'`);
    db.exec(readFileSync(join(dir, files.find((x) => x.startsWith("0019"))), "utf8"));
    expect(JSON.parse(db.prepare("SELECT value FROM amway_field_values WHERE member_id = 'm1'").get().value)).toBe("寰宇");
    expect(JSON.parse(db.prepare("SELECT pending_value FROM amway_field_values WHERE member_id = 'm2'").get().pending_value)).toBe("寰宇");
    expect(db.prepare("SELECT term, hglobal, uses FROM vocab_terms WHERE pool = 'education_system'").all()).toEqual([{ term: "寰宇", hglobal: 1, uses: 4 }]);
    db.close();
  });

  it("0021 sends values that skipped review (training system 寰宇 and the rank under it) to the standard review", () => {
    const db = new DatabaseSync(":memory:");
    for (const f of files.filter((x) => Number(x.slice(0, 4)) < 21)) db.exec(readFileSync(join(dir, f), "utf8"));
    const ts = "2026-11-11T10:00:00+08:00";
    db.exec(`INSERT INTO members (id, google_sub, status, created_at, updated_at) VALUES ('boss','g1','active','${ts}','${ts}'), ('m2','g2','active','${ts}','${ts}')`);
    db.exec(`INSERT INTO staff_roles (member_id, role, granted_at, granted_by) VALUES ('boss', 'super_admin', '${ts}', NULL)`);
    const ins = db.prepare("INSERT INTO amway_field_values (member_id, field_key, value, pending_value, status, value_approved, updated_at) VALUES (?, ?, ?, NULL, ?, ?, ?)");
    ins.run("boss", "education_system", JSON.stringify("寰宇"), "not_required", 0, ts); // never reviewed
    ins.run("boss", "rank", JSON.stringify("r09"), "not_required", 0, ts); // never reviewed
    ins.run("boss", "upline_crown_ambassador", JSON.stringify("某人"), "not_required", 0, ts); // needs no review
    ins.run("m2", "education_system", JSON.stringify("寰宇"), "approved", 1, ts); // already reviewed
    ins.run("m2", "rank", JSON.stringify("r09"), "approved", 1, ts);
    db.exec(readFileSync(join(dir, files.find((x) => x.startsWith("0021"))), "utf8"));
    const rows = db.prepare("SELECT member_id, field_key, value, pending_value, status FROM amway_field_values ORDER BY member_id, field_key").all();
    expect(rows).toEqual([
      { member_id: "boss", field_key: "education_system", value: null, pending_value: JSON.stringify("寰宇"), status: "pending" },
      { member_id: "boss", field_key: "rank", value: null, pending_value: JSON.stringify("r09"), status: "pending" },
      { member_id: "boss", field_key: "upline_crown_ambassador", value: JSON.stringify("某人"), pending_value: null, status: "not_required" },
      { member_id: "m2", field_key: "education_system", value: JSON.stringify("寰宇"), pending_value: null, status: "approved" },
      { member_id: "m2", field_key: "rank", value: JSON.stringify("r09"), pending_value: null, status: "approved" },
    ]);
    expect(db.prepare("SELECT member_id, field_key, status FROM amway_review_requests ORDER BY field_key").all()).toEqual([
      { member_id: "boss", field_key: "education_system", status: "pending" },
      { member_id: "boss", field_key: "rank", status: "pending" },
    ]);
    expect(db.prepare("SELECT member_id, kind FROM notifications").all()).toEqual([
      { member_id: "boss", kind: "staff.review.requested" },
      { member_id: "boss", kind: "staff.review.requested" },
    ]);
    db.close();
  });

  it("0022 keeps the staff, allows the new positions and flags 寰宇 as the reviewed system again", () => {
    const db = new DatabaseSync(":memory:");
    for (const f of files.filter((x) => Number(x.slice(0, 4)) < 22)) db.exec(readFileSync(join(dir, f), "utf8"));
    const ts = "2026-11-11T10:00:00+08:00";
    db.exec(`INSERT INTO members (id, google_sub, status, created_at, updated_at) VALUES ('boss','g1','active','${ts}','${ts}')`);
    db.exec(`INSERT INTO staff_roles (member_id, role, granted_at, granted_by) VALUES ('boss', 'super_admin', '${ts}', NULL)`);
    db.exec(`UPDATE vocab_terms SET hglobal = 0 WHERE pool = 'education_system' AND norm = '寰宇'`); // the owner had unmarked it
    db.exec(readFileSync(join(dir, files.find((x) => x.startsWith("0022"))), "utf8"));
    expect(db.prepare("SELECT member_id, role FROM staff_roles").all()).toEqual([{ member_id: "boss", role: "super_admin" }]);
    for (const role of ["president", "course", "sound", "ticket", "activity", "reviewer", "secretary"]) {
      db.exec(`INSERT INTO staff_roles (member_id, role, granted_at, granted_by) VALUES ('boss', '${role}', '${ts}', NULL)`);
    }
    expect(() => db.exec(`INSERT INTO staff_roles (member_id, role, granted_at, granted_by) VALUES ('boss', 'king', '${ts}', NULL)`)).toThrow();
    expect(db.prepare("SELECT hglobal FROM vocab_terms WHERE pool = 'education_system' AND norm = '寰宇'").get().hglobal).toBe(1);
    db.close();
  });

  it("0025 turns a saved 職稱 text into a one-item list and leaves lists alone", () => {
    const db = new DatabaseSync(":memory:");
    for (const f of files.filter((x) => Number(x.slice(0, 4)) < 25)) db.exec(readFileSync(join(dir, f), "utf8"));
    const ts = "2026-11-14T10:00:00+08:00";
    db.exec(`INSERT INTO members (id, google_sub, status, created_at, updated_at) VALUES ('m1','g1','active','${ts}','${ts}'), ('m2','g2','active','${ts}','${ts}')`);
    const pv = db.prepare("INSERT INTO profile_field_values (member_id, field_key, value, updated_at) VALUES (?, ?, ?, ?)");
    pv.run("m1", "job_title", JSON.stringify("經理"), ts);
    pv.run("m2", "job_title", JSON.stringify(["講師", "顧問"]), ts);
    db.exec(readFileSync(join(dir, files.find((x) => x.startsWith("0025"))), "utf8"));
    const val = (m) => JSON.parse(db.prepare("SELECT value FROM profile_field_values WHERE member_id = ? AND field_key = 'job_title'").get(m).value);
    expect(val("m1")).toEqual(["經理"]);
    expect(val("m2")).toEqual(["講師", "顧問"]);
  });

  it("0026 removes the 使用語言 values and visibility, and nothing else", () => {
    const db = new DatabaseSync(":memory:");
    for (const f of files.filter((x) => Number(x.slice(0, 4)) < 26)) db.exec(readFileSync(join(dir, f), "utf8"));
    const ts = "2026-11-14T10:00:00+08:00";
    db.exec(`INSERT INTO members (id, google_sub, status, created_at, updated_at) VALUES ('m1','g1','active','${ts}','${ts}')`);
    const pv = db.prepare("INSERT INTO profile_field_values (member_id, field_key, value, updated_at) VALUES (?, ?, ?, ?)");
    pv.run("m1", "languages", JSON.stringify(["中文"]), ts);
    pv.run("m1", "locale", JSON.stringify("en"), ts);
    db.prepare("INSERT INTO profile_visibility (member_id, field_key, visibility, updated_at) VALUES ('m1','languages','public',?)").run(ts);
    db.exec(readFileSync(join(dir, files.find((x) => x.startsWith("0026"))), "utf8"));
    expect(db.prepare("SELECT field_key FROM profile_field_values").all().map((r) => r.field_key)).toEqual(["locale"]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM profile_visibility").get().n).toBe(0);
  });
});

