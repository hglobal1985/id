import { describe, it, expect } from "vitest";
import { BACKUP_SKIPPED_COLUMNS, BACKUP_TABLES, NOT_BACKED_UP, PRESEEDED_TABLES, backupsToDelete, isBackupDue, restoreReadme } from "../src/platform/backup";
import { runWeeklyBackup } from "../src/jobs/backup";
import { saveEcoSettings } from "../src/db/eco-features";
import { ECO_CATALOG } from "../src/platform/eco-features";
import { createTestD1 } from "./helpers/d1.mjs";
import tables from "./tables.json";

/** 只實作備份會用到的 R2 功能（字串內容、delimiter 列資料夾、批次刪除）。 */
function bucket(failPut = false) {
  const store = new Map<string, string>();
  const b = {
    store,
    async put(key: string, v: string) { if (failPut) throw new Error("r2 down"); store.set(key, v); },
    async delete(keys: string | string[]) { for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k); },
    async list(o: { prefix?: string; delimiter?: string }) {
      const keys = [...store.keys()].filter((k) => k.startsWith(o.prefix ?? ""));
      if (o.delimiter) return { objects: [], delimitedPrefixes: [...new Set(keys.map((k) => k.slice(0, (o.prefix ?? "").length + k.slice((o.prefix ?? "").length).indexOf("/") + 1)))], truncated: false };
      return { objects: keys.map((key) => ({ key })), delimitedPrefixes: [], truncated: false };
    },
  };
  return b as typeof b & R2Bucket;
}

const columnsOf = (db: ReturnType<typeof createTestD1>, table: string) =>
  db.raw.prepare(`SELECT name, type, pk FROM pragma_table_info('${table}')`).all() as { name: string; type: string; pk: number }[];

describe("每週備份：規則", () => {
  it("只在設定的星期、台北 03:00～03:04 才到備份時間", () => {
    // 2026-11-29 是星期日；台北 03:02 = 11-28 UTC 19:02
    expect(isBackupDue(0, new Date("2026-11-28T19:02:00Z"))).toBe(true);
    expect(isBackupDue(0, new Date("2026-11-28T19:05:00Z"))).toBe(false);
    expect(isBackupDue(1, new Date("2026-11-28T19:02:00Z"))).toBe(false);
  });

  // 新增資料表或欄位時，這裡會提醒要決定「備份」還是「不備份＋原因」（ADR 0071：以前漏了 35 張表，照備份還原會員資格會全部不見）。
  it("每一張資料表都明確決定要不要備份，不可以漏、也不可以重複", () => {
    const yes = Object.keys(BACKUP_TABLES), no = Object.keys(NOT_BACKED_UP);
    expect([...yes, ...no].sort()).toEqual([...tables].sort());
    for (const why of Object.values(NOT_BACKED_UP)) expect(why.length).toBeGreaterThan(5);
  });

  it("有備份的表，每一個欄位也都明確決定", () => {
    const db = createTestD1();
    for (const [t, cols] of Object.entries(BACKUP_TABLES)) {
      const real = columnsOf(db, t).map((c) => c.name);
      expect([...cols, ...Object.keys(BACKUP_SKIPPED_COLUMNS[t] ?? {})].sort(), t).toEqual([...real].sort());
    }
    for (const t of Object.keys(BACKUP_SKIPPED_COLUMNS)) expect(Object.keys(BACKUP_TABLES)).toContain(t);
  });

  it("會員資格靠的資料都在備份裡；登入暫存、密碼雜湊與圖檔都不在", () => {
    for (const t of ["amway_field_values", "amway_review_requests", "amway_options", "people", "couples", "passkeys", "member_identities"]) expect(Object.keys(BACKUP_TABLES)).toContain(t);
    expect(BACKUP_TABLES.members).toContain("amway_enabled");
    for (const t of Object.keys(BACKUP_TABLES)) expect(t).not.toMatch(/token|nonce|session|transfer|credential|challenge|sso/);
    for (const cols of Object.values(BACKUP_TABLES)) for (const c of cols) expect(c).not.toMatch(/hash|^token$|icon_data|^data$/);
  });

  it("只留最近 keep 份，日期格式不對的資料夾不動", () => {
    const f = ["2026-11-01", "2026-11-08", "2026-11-15", "2026-11-22"].map((d) => `backups/${d}/`).concat("backups/other/");
    expect(backupsToDelete(f, 2)).toEqual(["backups/2026-11-08/", "backups/2026-11-01/"]);
    expect(backupsToDelete(f, 12)).toEqual([]);
  });

  it("還原說明：需杜杜龍核准、先寫進全新的空資料庫驗證、遇到錯誤要停下來", () => {
    const t = restoreReadme("2026-11-29");
    expect(t).toContain("需杜杜龍核准");
    expect(t).toContain("全新的空資料庫");
    expect(t).toContain("驗證完就把這個資料庫刪掉");
    expect(t).toContain("ON CONFLICT");
    expect(t).toContain("不可以用 INSERT OR REPLACE");
    expect(t).toContain("UNIQUE 或 FOREIGN KEY 錯誤就停下來");
    for (const x of PRESEEDED_TABLES) expect(t).toContain(x);
  });

  it("更新檔會預先放資料的表都列在還原說明裡（不然刪掉的中心、獎銜會跑回來）", () => {
    const db = createTestD1();
    const seeded = Object.keys(BACKUP_TABLES).filter((t) => (db.raw.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n > 0);
    expect([...PRESEEDED_TABLES].sort()).toEqual(seeded.sort());
  });
});

describe("每週備份：工作", () => {
  const sun = new Date("2026-11-28T19:02:00Z"); // 台北 2026-11-29（日）03:02
  function setup() {
    const db = createTestD1();
    db.raw.prepare("INSERT INTO members (id, google_sub, google_email, amway_enabled, status, created_at, updated_at) VALUES ('m1', 'g1', 'a@example.com', 1, 'active', 'x', 'x')").run();
    db.raw.prepare("INSERT INTO amway_field_values (member_id, field_key, value, status, updated_at) VALUES ('m1', 'rank', '\"gold\"', 'approved', 'x')").run();
    db.raw.prepare("INSERT INTO login_sessions (id, token_hash, member_id, auth_time_epoch, expires_epoch, created_at) VALUES ('s1', 'SECRETHASH', 'm1', 1, 2, 'x')").run();
    return db;
  }

  it("到時間就備份：寫資料檔、說明與 manifest，有會員資格、沒有登入資料；同一天只做一次", async () => {
    const db = setup();
    const b = bucket();
    expect(await runWeeklyBackup(db, b, sun)).toBeGreaterThan(0);
    const keys = [...b.store.keys()];
    expect(keys).toContain("backups/2026-11-29/manifest.json");
    expect(keys).toContain("backups/2026-11-29/README.txt");
    const all = [...b.store.values()].join("\n");
    expect(all).toContain("g1");
    expect(all).not.toContain("SECRETHASH");
    expect(all).toContain('"amway_enabled":1');
    expect(all).toContain('"field_key":"rank","value":"\\"gold\\""');
    const manifest = JSON.parse(b.store.get("backups/2026-11-29/manifest.json") ?? "{}");
    expect(manifest.tables.members.rows).toBe(1);
    expect(await runWeeklyBackup(db, b, new Date(sun.getTime() + 60_000))).toBe(0);
    expect(db.raw.prepare("SELECT last_status FROM eco_feature_apps WHERE feature_key = 'weekly_backup'").get()).toEqual({ last_status: "ok" });
  });

  it("功能關閉、沒到時間、沒有 R2 都不備份", async () => {
    const db = setup();
    const b = bucket();
    expect(await runWeeklyBackup(db, b, new Date("2026-11-29T19:02:00Z"))).toBe(0);
    expect(await runWeeklyBackup(db, undefined, sun)).toBe(0);
    await saveEcoSettings(db, "weekly_backup", { ...ECO_CATALOG.weekly_backup.defaults, enabled: false }, { memberId: "m1", requestId: "r" }, sun);
    expect(await runWeeklyBackup(db, b, sun)).toBe(0);
    expect(b.store.size).toBe(0);
  });

  it("超過保留份數的舊備份會被刪掉", async () => {
    const db = setup();
    const b = bucket();
    await saveEcoSettings(db, "weekly_backup", { ...ECO_CATALOG.weekly_backup.defaults, keep: 2 }, { memberId: "m1", requestId: "r" }, sun);
    for (const d of ["2026-11-08", "2026-11-15", "2026-11-22"]) b.store.set(`backups/${d}/manifest.json`, "{}");
    await runWeeklyBackup(db, b, sun);
    const folders = new Set([...b.store.keys()].map((k) => k.split("/")[1]));
    expect([...folders].sort()).toEqual(["2026-11-22", "2026-11-29"]);
  });

  it("寫入失敗：回寫失敗結果、通知超級管理員、不留 manifest", async () => {
    const db = setup();
    db.raw.prepare("INSERT INTO staff_roles (member_id, role, granted_at) VALUES ('m1', 'super_admin', 'x')").run();
    const b = bucket(true);
    await expect(runWeeklyBackup(db, b, sun)).rejects.toThrow();
    expect(db.raw.prepare("SELECT last_status FROM eco_feature_apps WHERE feature_key = 'weekly_backup'").get()).toEqual({ last_status: "fail" });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'eco.backup_failed'").get()).toEqual({ n: 1 });
    expect(b.store.size).toBe(0);
  });
});

describe("每週備份：真的還原得回來", () => {
  const sun = new Date("2026-11-28T19:02:00Z");
  type D = ReturnType<typeof createTestD1>;
  type Row = Record<string, unknown>;

  /** 每一張表都放一列假資料（全部欄位都填），被引用的欄位填同一個值。 */
  function seedEverything(db: D) {
    db.raw.exec("PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON;");
    const value = (table: string, col: { name: string; type: string }): string | number | Uint8Array => {
      const fk = (db.raw.prepare(`SELECT "table" AS t, "from" AS f, "to" AS c FROM pragma_foreign_key_list('${table}')`).all() as { t: string; f: string; c: string | null }[]).find((x) => x.f === col.name);
      if (fk) return value(fk.t, columnsOf(db, fk.t).find((c) => (fk.c ? c.name === fk.c : c.pk === 1)) as { name: string; type: string });
      if (/BLOB/i.test(col.type)) return new Uint8Array([7, 7]);
      if (/INT|REAL|NUM/i.test(col.type)) return 1;
      return `假資料-${table}-${col.name}`;
    };
    for (const t of tables) {
      const cols = columnsOf(db, t);
      db.raw.prepare(`INSERT INTO ${t} (${cols.map((c) => `"${c.name}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => value(t, c)));
    }
    db.raw.exec("PRAGMA foreign_keys = ON;");
  }

  /** 完全照 README.txt 的步驟還原；fresh＝寫進全新的資料庫（第 3 步：先清空預先放了資料的表）。 */
  function restore(db: D, store: Map<string, string>, fresh = false) {
    db.raw.exec("PRAGMA foreign_keys = ON; PRAGMA ignore_check_constraints = ON;");
    if (fresh) for (const t of PRESEEDED_TABLES) db.raw.prepare(`DELETE FROM ${t}`).run();
    const dir = "backups/2026-11-29/";
    const manifest = JSON.parse(store.get(`${dir}manifest.json`) as string) as { tables: Record<string, { rows: number; files: string[] }> };
    for (const [t, m] of Object.entries(manifest.tables)) {
      const pk = columnsOf(db, t).filter((c) => c.pk).map((c) => c.name);
      let rows = 0;
      for (const f of m.files) {
        for (const line of (store.get(dir + f) as string).split("\n").filter(Boolean)) {
          const row = JSON.parse(line) as Row;
          const cols = Object.keys(row);
          const extra = t === "member_avatars" ? { col: ", data", val: ", X''" } : { col: "", val: "" };
          const set = cols.filter((c) => !pk.includes(c)).map((c) => `"${c}" = excluded."${c}"`).join(", ");
          db.raw
            .prepare(`INSERT INTO ${t} (${cols.map((c) => `"${c}"`).join(", ")}${extra.col}) VALUES (${cols.map(() => "?").join(", ")}${extra.val}) ON CONFLICT (${pk.join(", ")}) DO ${set ? `UPDATE SET ${set}` : "NOTHING"}`)
            .run(...(cols.map((c) => row[c]) as (string | number | null)[]));
          rows++;
        }
      }
      expect(rows, t).toBe(m.rows);
    }
  }
  const rowsOf = (db: D, t: string, cols: readonly string[]) => db.raw.prepare(`SELECT ${cols.map((c) => `"${c}"`).join(", ")} FROM ${t}`).all().map((r) => JSON.stringify({ ...(r as Row) })).sort();

  it("還原到全新的資料庫：每一張表、每一個欄位都一樣，不多也不少", async () => {
    const src = createTestD1();
    seedEverything(src);
    // 正式站刪掉過的中心：還原後不可以跑回來。
    const gone = src.raw.prepare("SELECT pool, norm FROM vocab_terms WHERE pool = 'education_center' ORDER BY norm LIMIT 1").get() as { pool: string; norm: string };
    src.raw.prepare("DELETE FROM vocab_terms WHERE pool = ? AND norm = ?").run(gone.pool, gone.norm);
    const b = bucket();
    expect(await runWeeklyBackup(src, b, sun)).toBeGreaterThan(Object.keys(BACKUP_TABLES).length);
    const dst = createTestD1();
    restore(dst, b.store, true);
    for (const [t, cols] of Object.entries(BACKUP_TABLES)) {
      const before = rowsOf(src, t, cols);
      expect(before.length, t).toBeGreaterThan(0);
      if (t === "eco_feature_apps") continue; // 備份完成後，來源那邊又記了一筆「最近結果」
      expect(rowsOf(dst, t, cols), t).toEqual(before);
    }
  });

  it("直接蓋回原本的資料庫：改壞的救回來，備份裡沒有的欄位不會被清掉", async () => {
    const db = createTestD1();
    seedEverything(db);
    const b = bucket();
    await runWeeklyBackup(db, b, sun);
    const me = "假資料-members-id";
    db.raw.prepare("UPDATE members SET amway_enabled = 0, own_numbers = NULL").run();
    db.raw.prepare("DELETE FROM amway_field_values").run();
    restore(db, b.store);
    expect(db.raw.prepare("SELECT amway_enabled, own_numbers FROM members WHERE id = ?").get(me)).toEqual({ amway_enabled: 1, own_numbers: "假資料-members-own_numbers" });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM amway_field_values WHERE member_id = ?").get(me)).toEqual({ n: 1 });
    expect(db.raw.prepare("SELECT length(icon_data) AS n FROM social_links").get()).toEqual({ n: 2 });
  });
});
