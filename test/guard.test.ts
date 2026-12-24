// 用量保全（ADR 0070）：查用量、換算成錢、判斷、通知、暫停。樣本是 2026-12-24 正式帳號查到的真實用量。
import { readFileSync, readdirSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestD1, type TestD1 } from "./helpers/d1.mjs";
import { ID_DB, LEARN_DB, SAMPLE_NOW, sample } from "./helpers/guard-sample";
import { check, overview, paused, resume, saveKey, setCycleDay, type GuardEnv } from "../guard/src/guard";
import { judge, rush, type JudgeState, type Sent } from "../guard/src/judge";
import { APPS } from "../guard/src/apps";
import { ITEMS } from "../guard/src/prices";
import { ALL, cycleEnd, cycleStart, measure, query, type Data, type Usage } from "../guard/src/usage";

const MIN = 60_000;
const HOUR = 60 * MIN;
const KEY = `cfat_${"x".repeat(48)}`;
const iso = (t: number) => new Date(t).toISOString().slice(0, 19) + "Z";
const at = (o: { now?: number; since?: Record<string, number> } = {}) => ({ now: SAMPLE_NOW, day: 12, ...o });
const item = (u: Usage, id: string) => u.items.find((i) => i.id === id)!;
/** 最近一小時某個資料庫讀了多少列（同時算進這期累計）。 */
function reading(rows: number, o: { db?: string; when?: number; total?: number } = {}): Data {
  const d = sample();
  d.d1Hour!.push({ dimensions: { databaseId: o.db ?? LEARN_DB, datetimeFiveMinutes: iso(o.when ?? SAMPLE_NOW - 10 * MIN) }, sum: { rowsRead: rows, rowsWritten: 0 } });
  d.d1!.push({ dimensions: { databaseId: o.db ?? LEARN_DB }, sum: { rowsRead: o.total ?? rows, rowsWritten: 0 } });
  return d;
}
const known: Record<string, Sent> = { welcome: { at: 0, tries: 1, ok: true } };
const state = (o: Partial<JudgeState> = {}): JudgeState => ({ sent: known, cycle: "2026-12-12", daysLeft: 18, now: SAMPLE_NOW, paused: [], ...o });
/** 一份「什麼都沒超過」的用量：把已經超過的 AI 與轉檔主機拿掉。 */
function clean(d: Data = sample()): Data {
  return { ...d, box: [], ai: [{ dimensions: { date: "2026-12-24" }, sum: { totalNeurons: 100 } }] };
}
const loud = (r: ReturnType<typeof judge>) => r.due.filter((d) => !d.quiet).map((d) => d.text);

describe("帳單核對", () => {
  it("2026-12-24 的真實用量換算出來和手算的帳單一樣：多花 US$8.42", () => {
    const u = measure(sample(), at());
    // 轉檔主機：記憶體 348.4 GiB·小時、磁碟 696.9 GB·小時、運算 800.1 分鐘，各扣掉免費的 25、200、375。
    const box = (348.4252 - 25) * 3600 * 0.0000025 + (696.8532 - 200) * 3600 * 0.00000007 + (800.0623 - 375) * 60 * 0.00002;
    // AI 每天各有 1 萬點免費：只有 12/16、12/21、12/22 超過。
    const ai = ((27794.84 - 1e4 + 19124.76 - 1e4 + 426511.34 - 1e4) * 0.011) / 1000;
    expect(["boxMemory", "boxDisk", "boxCpu"].reduce((s, id) => s + item(u, id).extra, 0)).toBeCloseTo(box, 3);
    expect(item(u, "ai").extra).toBeCloseTo(ai, 6);
    expect(u.extra).toBeCloseTo(box + ai, 3);
    expect(u.extra).toBeCloseTo(8.42, 2);
    expect(u.items.filter((i) => i.extra > 0).map((i) => i.id)).toEqual(["boxMemory", "boxDisk", "boxCpu", "ai"]);
  });

  it("儲存空間照每天的大小平均，不是現在 12.4 GB 就收 2.4 GB 的錢", () => {
    const r2 = item(measure(sample(), at()), "r2Size");
    expect(r2.now).toBeCloseTo(12.44, 2);
    expect(r2.used).toBeCloseTo(2.886, 2);
    expect(r2.extra).toBe(0);
  });

  it("不足一單位算一單位的項目（R2）照官方規則進位；R2 空間 2027-03-15 起漲價", () => {
    const d = clean();
    d.r2 = [{ dimensions: { actionType: "PutObject" }, sum: { requests: 1_000_001 } }, { dimensions: { actionType: "DeleteObject" }, sum: { requests: 9e9 } }];
    expect(item(measure(d, at()), "r2Write").extra).toBeCloseTo(4.5, 6);
    const price = ITEMS.find((i) => i.id === "r2Size")!.price;
    expect([price(Date.UTC(2027, 2, 14)), price(Date.UTC(2027, 2, 15))]).toEqual([0.015, 0.0185]);
  });

  it("帳單日：沒有 31 日的月份從月底算起，跨年也正確", () => {
    const day = (t: number) => new Date(t).toISOString().slice(0, 10);
    expect(day(cycleStart(SAMPLE_NOW, 12))).toBe("2026-12-12");
    expect(day(cycleEnd(SAMPLE_NOW, 12))).toBe("2027-01-12");
    expect(day(cycleStart(Date.UTC(2027, 0, 5), 12))).toBe("2026-12-12");
    expect(day(cycleStart(Date.UTC(2027, 1, 28, 1), 31))).toBe("2027-02-28");
    expect(day(cycleEnd(Date.UTC(2027, 1, 1), 31))).toBe("2027-02-28");
  });
});

describe("判斷", () => {
  it("一小時讀 3.5 億列：一次檢查就要暫停行動大學", () => {
    const r = judge(measure(clean(reading(3.5e8)), at()), state());
    expect(r.stops).toEqual([{ app: "learn", reason: expect.stringContaining("3.5 億列") }]);
    // 還在免費額度內，要先講清楚還不用多付錢。
    expect(r.stops[0]!.reason).toContain("目前還不用多付錢：這期的免費額度用了 4%，照這個速度大約 2 天後會用完。用完以後，一天大約要多付 US$8.43（約 NT$270）");
  });

  it("會員中心讀再多也不會暫停任何東西，只通知，而且寫明是會員中心", () => {
    const r = judge(measure(clean(reading(3.5e9, { db: ID_DB })), at()), state());
    expect(r.stops).toEqual([]);
    expect(loud(r).join()).toContain("主要是會員中心");
  });

  it("還沒超過額度：先說目前還不用多付錢，不可以讓人誤會已經被收錢", () => {
    // 一小時 5,000 萬列（一天 US$1.2），這期用了 39%。
    const u = measure(clean(reading(5e7, { total: 9e9 })), at());
    expect(loud(judge(u, state()))).toEqual([expect.stringMatching(/^「資料庫讀取」最近一小時用得特別多，主要是行動大學。目前還不用多付錢：這期的免費額度用了 39%，照這個速度大約 12 天後會用完。用完以後，一天大約要多付 US\$1\.23（約 NT\$39）。$/)]);
    expect(rush({ share: 0.39, days: 13.2, daily: 2 }, 18)).toBe("目前還不用多付錢：這期的免費額度用了 39%，照這個速度大約 13 天後會用完。用完以後，一天大約要多付 US$2.00（約 NT$64）。");
    expect(rush({ share: 0.39, days: 40, daily: 2 }, 18)).toBe("目前還不用多付錢：這期的免費額度用了 39%，照這個速度到這期結束都不會用完。");
    expect(rush({ share: 1.2, days: 0, daily: 2 }, 18)).toBe("免費額度已經用完，照這個速度，一天會多收 US$2.00（約 NT$64）。");
  });

  it("兩個 App 一起讀到一天 US$1 以上，單獨都不到，也要通知", () => {
    const d = clean(reading(2.6e7, { db: ID_DB }));
    d.d1Hour!.push({ dimensions: { databaseId: LEARN_DB, datetimeFiveMinutes: iso(SAMPLE_NOW - 10 * MIN) }, sum: { rowsRead: 1.9e7, rowsWritten: 0 } });
    expect(loud(judge(measure(d, at()), state()))).toEqual([expect.stringContaining("「資料庫讀取」最近一小時用得特別多，主要是會員中心。目前還不用多付錢")]);
  });

  it("額度 80%、100% 各通知一次；一次跨過兩級只說最後一級", () => {
    const u = (total: number) => measure(clean(reading(0, { total })), at());
    expect(loud(judge(u(20e9), state()))).toEqual([expect.stringMatching(/資料庫讀取」這期的免費額度已經用了 8\d%，目前還不用多付錢/)]);
    const r = judge(u(25e9), state());
    expect(loud(r)).toEqual([expect.stringContaining("免費額度用完了，之後再用就會另外收費")]);
    expect(r.due.map((d) => d.key)).toEqual(["2026-12-12:quota:d1Read:0.8", "2026-12-12:quota:d1Read:1"]);
  });

  it("多花到 1、3、5… 美元各通知一次，寫明花在哪裡", () => {
    const sent = { ...known, "2026-12-12:extra:1": { at: 1, tries: 1, ok: true }, "2026-12-12:extra:3": { at: 1, tries: 1, ok: true } };
    const r = judge(measure(sample(), at()), state({ sent }));
    expect(loud(r).filter((t) => t.includes("到目前為止"))).toEqual(["這期到目前為止，月費以外大約多了 US$8.42（約 NT$270），主要是AI 運算 US$4.88、轉檔主機 US$3.55。"]);
  });

  it("額外費用到 US$3 而且還在花：暫停；沒在花就不停；同一級停過就不再停，到下一級才停", () => {
    const busy = sample();
    busy.boxHour = [{ dimensions: { datetimeFiveMinutes: iso(SAMPLE_NOW - 20 * MIN) }, sum: { allocatedMemory: 4 * 2 ** 30 * 3600, allocatedDisk: 0, cpuTimeSec: 0, txBytes: 0 } }];
    const u = measure(busy, at());
    expect(judge(measure(sample(), at()), state()).stops).toEqual([]);
    expect(judge(u, state()).stops).toEqual([{ app: "learn", reason: expect.stringContaining("還在繼續花") }]);
    const sent = { ...known, "2026-12-12:stop-extra:learn:5": { at: 1, tries: 1, ok: true } };
    expect(judge(u, state({ sent })).stops).toEqual([]);
    expect(judge({ ...u, extra: 10.5 }, state({ sent })).stops).toHaveLength(1);
  });

  it("資料庫額度用到 90% 還在大量讀：暫停；只是平常的讀取量就不停", () => {
    expect(judge(measure(clean(reading(3e7, { total: 22e9 })), at()), state()).stops[0]!.reason).toContain("再用下去會開始收費");
    expect(judge(measure(clean(reading(3e7, { total: 25e9 })), at()), state()).stops[0]!.reason).toContain("正在另外收費");
    expect(judge(measure(clean(reading(3e6, { total: 22e9 })), at()), state()).stops).toEqual([]);
  });

  it("AI 每天早上把當天的免費份一次用掉，沒超過就不吵；超過了才算用得特別多", () => {
    const ai = (today: number): Data => ({ ...clean(), ai: [{ dimensions: { date: "2026-12-24" }, sum: { totalNeurons: today } }], aiHour: [{ dimensions: { datetimeFiveMinutes: iso(SAMPLE_NOW - 5 * MIN) }, sum: { totalNeurons: today } }] });
    expect(loud(judge(measure(ai(7900), at()), state()))).toEqual([]);
    expect(loud(judge(measure(ai(18_000), at()), state()))[0]).toContain("「AI 運算」最近一小時用得特別多。免費額度已經用完");
  });

  it("轉檔主機的四項合在一起看，不會因為拆開就漏掉", () => {
    const d = clean();
    d.boxHour = [{ dimensions: { datetimeFiveMinutes: iso(SAMPLE_NOW - 5 * MIN) }, sum: { allocatedMemory: 4 * 2 ** 30 * 3600, allocatedDisk: 8e9 * 3600, cpuTimeSec: 1800, txBytes: 0 } }];
    expect(loud(judge(measure(d, at()), state()))).toEqual([expect.stringContaining("「轉檔主機」最近一小時用得特別多")]);
  });

  it("剛啟用：只寄一封「已啟動」，已經超過的不一口氣全部寄出，也不因為以前花的錢馬上暫停", () => {
    const r = judge(measure(sample(), at()), state({ sent: {} }));
    expect(loud(r)).toEqual([expect.stringContaining("用量保全已啟動")]);
    expect(loud(r)[0]).toContain("US$8.42");
    expect(r.stops).toEqual([]);
    expect(r.due.filter((d) => d.quiet).map((d) => d.key)).toEqual(expect.arrayContaining(["2026-12-12:extra:5", "2026-12-12:stop-extra:learn:5", "2026-12-12:quota:boxMemory:1"]));
  });
});

describe("一輪檢查", () => {
  let db: TestD1;
  let env: GuardEnv;
  let mails: { to: string; subject: string; text: string }[];
  let data: Data;
  let mode: "ok" | "down" | "denied";
  let mailOk: boolean;
  const queries: string[] = [];
  const fetcher = (async (_u: string, init: RequestInit) => {
    queries.push(String(init.body));
    if (mode === "down") return new Response("x", { status: 502 });
    if (mode === "denied") return Response.json({ data: null, errors: [{ message: "not authorized for that account" }] });
    return Response.json({ data: { viewer: { accounts: [data] } }, errors: null });
  }) as unknown as typeof fetch;
  const run = (now: number) => check(env, { now, fetcher });
  const boss = { key: KEY, email: "boss@example.com" };

  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    db = createTestD1();
    mails = [];
    mode = "ok";
    mailOk = true;
    data = clean();
    env = { DB: db, CF_ACCOUNT_ID: "acct", GUARD_KEY: "k".repeat(43), EMAIL: { send: async (m) => { if (!mailOk) throw new Error("mail"); mails.push(m); } } };
  });
  const enable = async () => {
    expect(await saveKey(env, boss, { now: SAMPLE_NOW, fetcher })).toBe("");
    db.raw.prepare("UPDATE guard_state SET value = json_set(value, '$.accountName', 'me@example.com') WHERE name = 'settings'").run();
  };

  it("沒有金鑰就什麼都不做；金鑰先試查、能用才加密存，資料表裡看不到原文", async () => {
    await run(SAMPLE_NOW);
    expect(queries).toHaveLength(0);
    mode = "denied";
    expect(await saveKey(env, boss, { now: SAMPLE_NOW, fetcher })).toContain("不接受這把金鑰");
    expect((await overview(env, SAMPLE_NOW)).ready).toBe(false);
    expect(await saveKey(env, { ...boss, key: "不是金鑰" }, { now: SAMPLE_NOW, fetcher })).toContain("不像是");
    mode = "ok";
    await enable();
    const rows = JSON.stringify(db.raw.prepare("SELECT * FROM guard_state").all());
    expect(rows).not.toContain(KEY);
    expect((await overview(env, SAMPLE_NOW)).ready).toBe(true);
    expect(JSON.stringify(await overview(env, SAMPLE_NOW))).not.toContain(KEY);
  });

  it("第一次啟用只寄一封；之後沒事就不寄，資料表每次只寫一列", async () => {
    data = sample();
    await enable();
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: "boss@example.com", subject: "用量保全已啟動" });
    const before = (db.raw.prepare("SELECT SUM(updated_at) AS s, COUNT(*) AS n FROM guard_state").get() as { n: number }).n;
    await run(SAMPLE_NOW + 5 * MIN);
    await run(SAMPLE_NOW + 10 * MIN);
    expect(mails).toHaveLength(1);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM guard_state").get()).toEqual({ n: before });
    expect(db.raw.prepare("SELECT name FROM guard_state WHERE updated_at = ?").all(SAMPLE_NOW + 10 * MIN)).toEqual([{ name: "status" }]);
  });

  it("一小時讀 3.5 億列：這一次檢查就暫停並通知；第一行是帳號、最後一行是用量頁；暫停中不重複寄", async () => {
    await enable();
    await paused(env, "learn", SAMPLE_NOW); // 行動大學已接上
    data = clean(reading(3.5e8));
    await run(SAMPLE_NOW + MIN);
    expect(await paused(env, "learn", SAMPLE_NOW + MIN)).toMatchObject({ at: SAMPLE_NOW + MIN, reason: expect.stringContaining("3.5 億列") });
    expect(mails).toHaveLength(2);
    expect(mails[1]!.subject).toBe("已自動暫停：行動大學的背景工作");
    const lines = mails[1]!.text.split("\n");
    expect(lines[0]).toBe("Cloudflare 帳號：寰宇（me@example.com）");
    expect(lines.at(-1)).toBe("看用量、恢復使用：https://id.hglobal1985.com/admin#usage");
    expect(mails[1]!.text).toContain("會員登入、看課程都不受影響");
    await run(SAMPLE_NOW + 6 * MIN);
    await run(SAMPLE_NOW + 11 * MIN);
    expect(mails).toHaveLength(2);
  });

  it("還沒接上自動暫停時，老實說停不下來", async () => {
    await enable();
    data = clean(reading(3.5e8));
    await run(SAMPLE_NOW + MIN);
    expect(mails[1]!.text).toContain("還沒有接上自動暫停，所以現在還停不下來");
    expect(mails[1]!.text).not.toContain("已自動暫停「");
  });

  it("按了恢復不會馬上又停（恢復前的用量不再算）；真的又用得兇才會再停", async () => {
    await enable();
    data = clean(reading(3.5e8, { when: SAMPLE_NOW - 10 * MIN }));
    await run(SAMPLE_NOW + MIN);
    expect(await resume(env, "learn", SAMPLE_NOW + 2 * MIN)).toBe(true);
    await run(SAMPLE_NOW + 6 * MIN);
    expect(await paused(env, "learn", SAMPLE_NOW + 6 * MIN)).toBeNull();
    expect(mails).toHaveLength(2); // 啟動、暫停；按了恢復之後不再為同一段用量寄信
    data = clean(reading(3.5e8, { when: SAMPLE_NOW + 20 * MIN }));
    await run(SAMPLE_NOW + 26 * MIN);
    expect(await paused(env, "learn", SAMPLE_NOW + 26 * MIN)).not.toBeNull();
  });

  it("因為金額暫停後按恢復：同一級不會再停", async () => {
    await enable();
    const busy = (now: number): Data => ({ ...sample(), boxHour: [{ dimensions: { datetimeFiveMinutes: iso(now - 5 * MIN) }, sum: { allocatedMemory: 4 * 2 ** 30 * 3600, allocatedDisk: 0, cpuTimeSec: 0, txBytes: 0 } }] });
    data = busy(SAMPLE_NOW);
    await run(SAMPLE_NOW + MIN);
    expect(await paused(env, "learn", SAMPLE_NOW + MIN)).not.toBeNull();
    await resume(env, "learn", SAMPLE_NOW + 2 * MIN);
    for (const m of [30, 60, 90]) {
      data = busy(SAMPLE_NOW + m * MIN);
      await run(SAMPLE_NOW + m * MIN);
      expect(await paused(env, "learn", SAMPLE_NOW + m * MIN)).toBeNull();
    }
  });

  it("同一件事 6 小時內不重複寄；6 小時後還在發生才再說一次", async () => {
    await enable();
    data = clean(reading(5e7, { total: 9e9 }));
    for (const m of [5, 10, 60, 300]) await run(SAMPLE_NOW + m * MIN);
    expect(mails).toHaveLength(2);
    expect(mails[1]).toMatchObject({ subject: "Cloudflare 用量提醒", text: expect.stringContaining("目前還不用多付錢") });
    await run(SAMPLE_NOW + 6 * HOUR + 6 * MIN);
    expect(mails).toHaveLength(3);
  });

  it("信沒寄成功最多重試 3 次", async () => {
    await enable();
    mailOk = false;
    data = clean(reading(0, { total: 20e9 }));
    const spy = vi.spyOn(env.EMAIL!, "send");
    for (const m of [5, 10, 15, 20, 25]) await run(SAMPLE_NOW + m * MIN);
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it("連續 3 次查不到才通知，一天最多一次；恢復後照常", async () => {
    await enable();
    mode = "down";
    await run(SAMPLE_NOW + 5 * MIN);
    await run(SAMPLE_NOW + 10 * MIN);
    expect(mails).toHaveLength(1);
    await run(SAMPLE_NOW + 15 * MIN);
    await run(SAMPLE_NOW + 20 * MIN);
    await run(SAMPLE_NOW + 10 * HOUR);
    expect(mails).toHaveLength(2);
    expect(mails[1]!.subject).toBe("用量保全看不到用量");
    expect((await overview(env, SAMPLE_NOW)).problem).toBe("blind");
    mode = "ok";
    await run(SAMPLE_NOW + 11 * HOUR);
    expect((await overview(env, SAMPLE_NOW)).problem).toBe("");
  });

  it("某一項不能查：略過並標示，其他照算；資料庫用量不能查就整個算失敗", async () => {
    await enable();
    const partial = (bad: string) =>
      (async (_u: string, init: RequestInit) => {
        const q = (JSON.parse(String(init.body)) as { query: string }).query;
        return q.includes(bad) ? Response.json({ data: null, errors: [{ message: `cannot read ${bad}`, path: ["viewer", "accounts", "0", bad === "kvStorageAdaptiveGroups" ? "kvSize" : "d1"] }] }) : Response.json({ data: { viewer: { accounts: [data] } } });
      }) as unknown as typeof fetch;
    await check(env, { now: SAMPLE_NOW + 5 * MIN, fetcher: partial("kvStorageAdaptiveGroups") });
    const o = await overview(env, SAMPLE_NOW);
    expect(o.problem).toBe("");
    expect(o.items.filter((i) => i.unknown).map((i) => i.id)).toEqual(["kvSize"]);
    await check(env, { now: SAMPLE_NOW + 10 * MIN, fetcher: partial("d1AnalyticsAdaptiveGroups") });
    expect((await overview(env, SAMPLE_NOW)).problem).toBe("blind");
  });

  it("改帳單日不會把已經超過的項目一口氣寄出", async () => {
    data = sample();
    await enable();
    await setCycleDay(env, 1, { now: SAMPLE_NOW + MIN, fetcher });
    expect(mails).toHaveLength(1);
    expect((await overview(env, SAMPLE_NOW)).cycle_day).toBe(1);
  });

  it("登入不受暫停影響：會員中心永遠問不到「暫停」，也不能被暫停或恢復", async () => {
    await enable();
    for (const id of ["id", "homework", "join", "group", "site", "nope"]) {
      db.raw.prepare("INSERT OR REPLACE INTO guard_state (name, value, updated_at) VALUES (?, ?, 0)").run(`pause:${id}`, JSON.stringify({ at: SAMPLE_NOW, reason: "x" }));
      expect(await paused(env, id, SAMPLE_NOW)).toBeNull();
      expect(await resume(env, id, SAMPLE_NOW)).toBe(false);
    }
    expect(APPS.filter((a) => a.pausable).map((a) => a.id)).toEqual(["learn"]);
    // 會員中心的程式裡沒有任何地方會去問能不能繼續。
    const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && f !== "apps/handoff.ts"); // 串接指令是教別的 App 怎麼接的文字
    expect(files.filter((f) => /\.paused\(/.test(readFileSync(`src/${f}`, "utf8")))).toEqual([]);
    expect(readFileSync("wrangler.jsonc", "utf8").match(/"entrypoint": "\w+"/g)).toEqual(['"entrypoint": "Settings"']);
  });
});

describe("設定", () => {
  it("只用讀取的查詢，涵蓋每一種計費服務；沒有公開網址", () => {
    const q = query(ALL);
    expect(q).not.toMatch(/mutation/i);
    for (const set of ["d1AnalyticsAdaptiveGroups", "d1StorageAdaptiveGroups", "workersInvocationsAdaptive", "durableObjectsInvocationsAdaptiveGroups", "durableObjectsPeriodicGroups", "containersUsageAdaptiveGroups", "kvOperationsAdaptiveGroups", "r2OperationsAdaptiveGroups", "r2StorageAdaptiveGroups", "aiInferenceAdaptiveGroups", "queueMessageOperationsAdaptiveGroups", "workersBuildsBuildMinutesAdaptiveGroups"]) expect(q).toContain(set);
    const cfg = readFileSync("guard/wrangler.jsonc", "utf8");
    expect(cfg).toContain('"workers_dev": false');
    expect(cfg).toContain('"preview_urls": false');
    expect(cfg).not.toMatch(/"routes"|"account_id"|"vars"/);
    expect(cfg).toContain('"*/5 * * * *"');
  });
});
