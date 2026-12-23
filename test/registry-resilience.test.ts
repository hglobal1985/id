// App 登記表讀取失敗或別的請求中途離開時，不可以拖垮其他請求（ADR 0069）。
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { REGISTRY_CACHE_MS, REGISTRY_STALE_MS, clearAppCache, createAppSession, getApp, setAppStatus } from "../src/db/apps";
import { upsertMemberByGoogle } from "../src/db/identity";
import { UnavailableError, isTransient } from "../src/lib/transient";
import { createTestD1 } from "./helpers/d1.mjs";

type Db = D1Database & { raw: { prepare(sql: string): { run(...a: unknown[]): unknown; get(...a: unknown[]): unknown } } };
type Mode = "ok" | "fail" | "hang";

let db: Db;
let now: Date;
/** 每一次讀登記表要發生什麼事；用完就正常。 */
let plan: Mode[];
let always: Mode;
let reads: number;
let log: ReturnType<typeof vi.spyOn>;
const later = (ms: number) => { now = new Date(now.getTime() + ms); };

beforeEach(() => {
  db = createTestD1() as unknown as Db;
  now = new Date("2026-12-23T10:00:00Z");
  plan = [];
  always = "ok";
  reads = 0;
  // 攔在「讀登記表」那一句 SQL，不管程式用 batch 還是 all 讀都會套用。
  const gate = async (sql: string | undefined): Promise<void> => {
    if (!/FROM registered_apps ORDER BY/.test(sql ?? "")) return;
    reads++;
    const mode = plan.shift() ?? always;
    if (mode === "fail") throw new Error("D1_ERROR: Network connection lost.");
    if (mode === "hang") await new Promise(() => {}); // 請求中途被取消：Cloudflare 不會再讓它有結果
  };
  const batch = db.batch.bind(db);
  db.batch = (async (stmts: { sql?: string }[]) => {
    await gate(stmts[0]?.sql);
    return batch(stmts as unknown as D1PreparedStatement[]);
  }) as typeof db.batch;
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    const st = prepare(sql);
    const all = st.all.bind(st);
    st.all = (async () => { await gate(sql); return all(); }) as typeof st.all;
    return st;
  }) as typeof db.prepare;
  log = vi.spyOn(console, "error").mockImplementation(() => {});
  clearAppCache();
});
afterEach(() => { log.mockRestore(); clearAppCache(); });

describe("讀 App 登記表", () => {
  it("第一次失敗、馬上重試成功：呼叫的人完全沒感覺", async () => {
    plan = ["fail"];
    expect((await getApp(db, "learn", now))?.app_id).toBe("learn");
    expect(reads).toBe(2);
    expect(log).not.toHaveBeenCalled();
  });

  it("別的請求讀到一半被取消，永遠等不到結果：其他請求照常（2026-12-20～23 正式站的原因）", async () => {
    plan = ["hang"];
    void getApp(db, "learn", now); // 使用者關掉頁面
    expect((await getApp(db, "learn", now))?.app_id).toBe("learn");
    later(9000);
    expect((await getApp(db, "learn", now))?.app_id).toBe("learn");
  });

  it("兩個請求同時讀：各讀各的，都拿到結果", async () => {
    const [a, b] = await Promise.all([getApp(db, "learn", now), getApp(db, "learn", now)]);
    expect([a?.app_id, b?.app_id]).toEqual(["learn", "learn"]);
    // 兩個的第一次都失敗：各自重試成功
    clearAppCache();
    plan = ["fail", "fail"];
    const r = await Promise.allSettled([getApp(db, "learn", now), getApp(db, "learn", now)]);
    expect(r.map((x) => (x.status === "fulfilled" ? x.value?.app_id : x.reason))).toEqual(["learn", "learn"]);
  });

  it("一直讀不到：先用上一次成功的資料，最多 5 分鐘；超過就全部拒絕；恢復後立刻正常", async () => {
    await getApp(db, "learn", now);
    always = "fail";
    later(REGISTRY_CACHE_MS + 1);
    reads = 0;
    expect((await getApp(db, "learn", now))?.app_id).toBe("learn");
    expect(reads).toBe(2);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({ event: "app_registry.read_failed", using_copy_of_seconds: 30, message: "D1_ERROR: Network connection lost." });
    expect((await getApp(db, "learn", now))?.app_id).toBe("learn"); // 5 秒內不再去問資料庫
    expect(reads).toBe(2);
    later(REGISTRY_STALE_MS - REGISTRY_CACHE_MS - 1000);
    expect((await getApp(db, "learn", now))?.app_id).toBe("learn");
    later(2000);
    await expect(getApp(db, "learn", now)).rejects.toBeInstanceOf(UnavailableError);
    always = "ok";
    expect((await getApp(db, "learn", now))?.app_id).toBe("learn"); // 不會再停 10 秒
  });

  it("後台停用 App 之後，不會再拿停用前的資料來用（包含停用前就開始的讀取）", async () => {
    await getApp(db, "learn", now);
    const real = db.batch;
    let release = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const old = await real([db.prepare("SELECT app_id, definition FROM registered_apps ORDER BY app_id"), db.prepare("SELECT app_id, status FROM app_status_overrides")]);
    later(REGISTRY_CACHE_MS + 1);
    db.batch = (async () => { await gate; return old; }) as typeof db.batch;
    const slow = getApp(db, "learn", now);
    db.batch = real;
    await setAppStatus(db, "learn", "killed", null, { memberId: "m", requestId: "r" }, now);
    release();
    expect((await slow)?.status).toBe("active"); // 那一個請求拿到的是它開始時的狀態
    expect((await getApp(db, "learn", now))?.status).toBe("killed"); // 但不會留下來給後面的人
    clearAppCache();
    always = "fail";
    await expect(getApp(db, "learn", now)).rejects.toBeInstanceOf(UnavailableError);
  });
});

describe("回給 App 的答案", () => {
  const env = () => ({ DB: db, ENVIRONMENT: "test", ISSUER: "https://id.test.example" }) as never;

  it("暫時讀不到回 503＋Retry-After，不是 500 也不是 401／403；登入憑證照樣有效", async () => {
    const app = createApp({ now: () => now });
    const { member } = await upsertMemberByGoogle(db, { sub: "g", emailVerified: true, name: "x" }, "TW", now, "r");
    const { refreshToken, session } = await createAppSession(db, { memberId: member.id, appId: "learn", scope: "profile.read", deviceLabel: null, requestId: "r" }, now);
    always = "fail";
    const refresh = () => app.request("/v1/auth/refresh", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refresh_token: refreshToken }) }, env());
    const r = await refresh();
    expect(r.status).toBe(503);
    expect(r.headers.get("retry-after")).toBe("2");
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("server_error");
    expect(db.raw.prepare("SELECT revoked_epoch AS r FROM app_sessions WHERE id = ?").get(session.id)).toEqual({ r: null });
    const text = log.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
    expect(text).toContain("app registry unavailable");
    expect(text).not.toContain(member.id);
  });

  it("只有暫時性錯誤算暫時：程式寫錯、違反唯一限制不算", () => {
    for (const m of ["D1_ERROR: Network connection lost.", "D1 DB is overloaded. Requests queued for too long.", "Cannot perform I/O on behalf of a different request.", "This promise was created by a request that has since ended, so it can never settle."]) expect(isTransient(new Error(m)), m).toBe(true);
    expect(isTransient(new Error("x", { cause: new Error("Network connection lost.") }))).toBe(true);
    for (const m of ["D1_ERROR: UNIQUE constraint failed: a.b: SQLITE_CONSTRAINT", "D1_ERROR: no such column: x", "Cannot read properties of undefined"]) expect(isTransient(new Error(m)), m).toBe(false);
    expect(isTransient("Network connection lost.")).toBe(false);
  });
});

it("模組層不可以放 Promise（請求之間共用會讓整台執行個體壞掉）", () => {
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((f) => (f.isDirectory() ? files(join(dir, f.name)) : f.name.endsWith(".ts") ? [join(dir, f.name)] : []));
  const bad = files("src").flatMap((f) => readFileSync(f, "utf8").split("\n").filter((l) => /^(export )?(let|var|const) \w+(: [^=]*Promise<| = new (Map|Set)<[^=]*Promise<)/.test(l) && !/=>/.test(l)).map((l) => `${f}: ${l}`));
  expect(bad).toEqual([]);
});
