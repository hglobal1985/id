/** 每 5 分鐘的檢查，以及會員中心用量頁、各 App 用到的功能。 */
import { APPS, appById } from "./apps";
import { judge, money, remember, TRIES, TWD, where, type Due, type Sent } from "./judge";
import { ITEMS, PLAN_USD } from "./prices";
import { load, open, save, seal, type Sealed } from "./store";
import { cycleEnd, cycleStart, readUsage, ReadError, type ItemUse } from "./usage";

export interface GuardEnv {
  DB: D1Database;
  EMAIL?: { send(msg: { from: { email: string; name: string }; to: string; subject: string; text: string }): Promise<unknown> };
  /** 帳號編號：部署時帶入，不寫進程式庫。 */
  CF_ACCOUNT_ID?: string;
  /** Secret：加密用量金鑰。 */
  GUARD_KEY?: string;
}

const HOUR = 3_600_000;
/** 連續幾次查不到才通知。 */
export const BLIND = 3;
/** 暫停後，進行中的那一批最多還要這麼久才會結束。 */
const SETTLE = 15 * 60_000;
/** 帳單從每月幾號開始（這個帳號 2026-12 的帳單是 12 日起）；可在用量頁修改。 */
export const DEFAULT_DAY = 12;
/** App 這麼久沒來問「能不能繼續」，就當作還沒接上自動暫停。 */
const CONNECTED = 26 * HOUR;
export const LINK = "https://id.hglobal1985.com/admin#usage";
const FROM = { email: "noreply@learn.hglobal1985.com", name: "用量保全" };

interface Settings {
  day?: number;
  email?: string;
  /** 帳號名稱是信箱，只存在資料庫，不寫進程式庫。 */
  accountName?: string;
}
interface Status {
  checkedAt: number;
  okAt?: number;
  failures: number;
  problem: "" | "key" | "blind";
  cycle?: number;
  cycleEnd?: number;
  extra?: number;
  items?: ItemUse[];
}
interface Pause {
  at: number;
  reason?: string;
  /** 通知過了。 */
  told?: boolean;
  tries?: number;
  resumedAt?: number;
}
interface State {
  key?: Sealed;
  settings: Settings;
  status?: Status;
  sent: Record<string, Sent>;
  pause: Record<string, Pause>;
  /** 每個 App 最近一次來問的時間。 */
  asked: Record<string, number>;
}
async function read(db: D1Database): Promise<State> {
  const raw = await load(db);
  const pick = <T,>(prefix: string): Record<string, T> => Object.fromEntries(Object.entries(raw).filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k.slice(prefix.length), v as T]));
  return {
    key: raw.key as Sealed | undefined, settings: (raw.settings as Settings | undefined) ?? {}, status: raw.status as Status | undefined,
    sent: (raw.sent as Record<string, Sent> | undefined) ?? {}, pause: pick<Pause>("pause:"), asked: pick<number>("asked:"),
  };
}

/** 杜杜龍有好幾個 Cloudflare 帳號，所以第一行一定寫是哪一個；最後一行是用量頁。 */
async function tell(env: GuardEnv, s: Settings, title: string, text: string): Promise<boolean> {
  if (!env.EMAIL || !s.email) return false;
  try {
    await env.EMAIL.send({ from: FROM, to: s.email, subject: title, text: `Cloudflare 帳號：寰宇${s.accountName ? `（${s.accountName}）` : ""}\n\n${text}\n\n看用量、恢復使用：${LINK}` });
    return true;
  } catch (e) {
    console.error(JSON.stringify({ job: "usage_guard", mail_failed: e instanceof Error ? e.name : "error" }));
    return false;
  }
}

export interface CheckOptions {
  now?: number;
  /** 剛改帳單日：已經超過的只記下來。 */
  quiet?: boolean;
  fetcher?: typeof fetch;
}

export async function check(env: GuardEnv, o: CheckOptions = {}): Promise<void> {
  const now = o.now ?? Date.now();
  const st = await read(env.DB);
  if (!st.key) return;
  const day = st.settings.day ?? DEFAULT_DAY;
  const since = Object.fromEntries(Object.entries(st.pause).map(([id, p]) => [id, p.at ? p.at + SETTLE : (p.resumedAt ?? 0)]));
  let usage;
  try {
    usage = await readUsage(env.CF_ACCOUNT_ID ?? "", await open(env.GUARD_KEY, st.key), { now, day, since, fetcher: o.fetcher });
  } catch (e) {
    const denied = e instanceof ReadError && e.denied;
    console.error(JSON.stringify({ job: "usage_guard", read_failed: e instanceof Error ? e.message : "error" }));
    const failures = (st.status?.failures ?? 0) + 1;
    await save(env.DB, "status", { ...st.status, checkedAt: now, failures, problem: denied ? "key" : "blind" }, now);
    const last = st.sent.blind;
    if (failures < BLIND || (last && now - last.at < 24 * HOUR && (last.ok || last.tries >= TRIES))) return;
    const ok = await tell(env, st.settings, "用量保全看不到用量", denied
      ? "Cloudflare 不接受用量金鑰了，請到用量頁換一把。換好之前，用量異常不會通知您，也不會自動暫停。"
      : "連續 3 次查不到 Cloudflare 的用量。它會每 5 分鐘繼續試；恢復之前，用量異常可能不會通知您。");
    await save(env.DB, "sent", remember(st.sent, [{ key: "blind", text: "" }], ok, now), now);
    return;
  }

  const start = cycleStart(now, day);
  const end = cycleEnd(now, day);
  const paused = Object.entries(st.pause).filter(([, p]) => p.at > 0).map(([id]) => id);
  const { due, stops } = judge(usage, { sent: st.sent, cycle: new Date(start).toISOString().slice(0, 10), daysLeft: (end - now) / (24 * HOUR), now, paused, quiet: o.quiet });
  // 先停下來，再通知。
  const halts: [string, Pause][] = stops.map((x) => [x.app, { at: now, reason: x.reason, tries: 0 }]);
  for (const [id, p] of halts) await save(env.DB, `pause:${id}`, p, now);
  // 上次暫停沒通知成功的，一起補（最多 3 次）。
  for (const [id, p] of Object.entries(st.pause)) if (p.at && !p.told && (p.tries ?? 0) < TRIES) halts.push([id, p]);
  await save(env.DB, "status", { checkedAt: now, okAt: now, failures: 0, problem: "", cycle: start, cycleEnd: end, extra: usage.extra, items: usage.items } satisfies Status, now);

  const loud = due.filter((d) => !d.quiet);
  let ok = true;
  if (halts.length || loud.length) {
    const lines = halts.map(([id, p]) => haltText(id, p, st.asked[id], now));
    if (halts.length) lines.push(`這期到目前為止，月費以外大約多了 ${money(usage.extra)}${where(usage.items) ? `，主要是${where(usage.items)}` : ""}。`);
    lines.push(...loud.map((d) => d.text));
    ok = await tell(env, st.settings, titleOf(halts, loud), lines.join("\n\n"));
  }
  // 通知的這段時間杜杜龍可能已經按了恢復，所以只改同一次暫停。
  for (const [id, p] of halts) {
    await env.DB.prepare("UPDATE guard_state SET value = ?, updated_at = ? WHERE name = ? AND json_extract(value, '$.at') = ?").bind(JSON.stringify({ ...p, told: ok, tries: (p.tries ?? 0) + 1 }), now, `pause:${id}`, p.at).run();
  }
  if (due.length) await save(env.DB, "sent", remember(st.sent, due, ok, now), now);
}

const connected = (asked: number | undefined, now: number): boolean => !!asked && now - asked < CONNECTED;
function haltText(id: string, p: Pause, asked: number | undefined, now: number): string {
  const name = appById(id)?.name ?? id;
  if (!connected(asked, now)) return `「${name}」${p.reason}。\n保全已經要求暫停，但${name}還沒有接上自動暫停，所以現在還停不下來，請馬上找 Claude 處理。`;
  return `已自動暫停「${name}」的背景工作（AI 處理、轉檔、批次、排程）。\n原因：${p.reason}。\n會員登入、看課程都不受影響。要繼續用，請到用量頁按「恢復」。`;
}
function titleOf(halts: [string, Pause][], loud: Due[]): string {
  if (halts.length) return `已自動暫停：${halts.map(([id]) => appById(id)?.name ?? id).join("、")}的背景工作`;
  return loud.every((d) => d.key === "welcome") ? "用量保全已啟動" : "Cloudflare 用量提醒";
}

/** 會員中心用量頁要的全部資料。不含金鑰。 */
export async function overview(env: GuardEnv, now = Date.now()) {
  const st = await read(env.DB);
  const s = st.status;
  const day = st.settings.day ?? DEFAULT_DAY;
  return {
    ready: !!st.key, problem: s?.problem ?? "", checked_at: s?.checkedAt ?? 0, ok_at: s?.okAt ?? 0, cycle_day: day,
    cycle_start: s?.cycle ?? cycleStart(now, day), cycle_end: s?.cycleEnd ?? cycleEnd(now, day),
    account_name: st.settings.accountName ?? "", notify_email: st.settings.email ?? "", plan_usd: PLAN_USD, extra_usd: s?.extra ?? 0, extra_text: money(s?.extra ?? 0), where: where(s?.items ?? []),
    items: (s?.items ?? []).map((i) => {
      const spec = ITEMS.find((x) => x.id === i.id);
      const d = spec?.display ?? 1;
      return { id: i.id, name: i.name, share: i.share, extra_usd: i.extra, extra_twd: Math.round(i.extra * TWD), used: i.used / d, included: i.included / d, unit: spec?.unit ?? "", period: spec?.daily ? "今天" : "這期", now: i.now ?? null, unknown: !!i.unknown };
    }),
    apps: APPS.filter((a) => a.pausable).map((a) => {
      const p = st.pause[a.id];
      return { id: a.id, name: a.name, connected: connected(st.asked[a.id], now), paused: p?.at ? { at: p.at, reason: p.reason ?? "" } : null };
    }),
  };
}
export type Overview = Awaited<ReturnType<typeof overview>>;

/** 會員中心用來確認保全還活著：最近一次檢查的時間（不管查不查得到用量）。 */
export async function health(env: GuardEnv): Promise<{ ready: boolean; checked_at: number }> {
  const r = await load(env.DB, ["key", "status"]);
  return { ready: !!r.key, checked_at: (r.status as Status | undefined)?.checkedAt ?? 0 };
}

/** 先試查一次，能用才加密存起來。回傳錯誤訊息，空字串表示成功。 */
export async function saveKey(env: GuardEnv, input: { key: string; email: string }, o: CheckOptions = {}): Promise<string> {
  const now = o.now ?? Date.now();
  const key = input.key.trim();
  if (!/^[A-Za-z0-9_-]{30,200}$/.test(key)) return "這不像是 Cloudflare 的金鑰，請重新複製一次（只要金鑰本身，不要有空白或其他文字）";
  if (!env.CF_ACCOUNT_ID || !env.GUARD_KEY) return "保全還沒設定完成，請找 Claude 處理";
  const st = await read(env.DB);
  try {
    await readUsage(env.CF_ACCOUNT_ID, key, { now, day: st.settings.day ?? DEFAULT_DAY, fetcher: o.fetcher });
  } catch (e) {
    console.error(JSON.stringify({ job: "usage_guard", key_refused: e instanceof Error ? e.message : "error" }));
    return e instanceof ReadError && e.denied
      ? "Cloudflare 不接受這把金鑰。請確認是在寰宇的帳號建立的，權限選「Account Analytics（帳戶分析）」和「Read（讀取）」"
      : "Cloudflare 暫時查不到用量，請過幾分鐘再試";
  }
  await save(env.DB, "settings", { ...st.settings, email: input.email }, now);
  await save(env.DB, "key", await seal(env.GUARD_KEY, key), now);
  await check(env, { ...o, now });
  return "";
}

/** 杜杜龍按「恢復」＝同意繼續。之後的用量從現在開始重新算。 */
export async function resume(env: GuardEnv, app: string, now = Date.now()): Promise<boolean> {
  if (!appById(app)?.pausable) return false;
  await save(env.DB, `pause:${app}`, { at: 0, resumedAt: now } satisfies Pause, now);
  return true;
}

export async function setCycleDay(env: GuardEnv, day: number, o: CheckOptions = {}): Promise<void> {
  const st = await read(env.DB);
  await save(env.DB, "settings", { ...st.settings, day: Math.min(31, Math.max(1, Math.floor(day) || DEFAULT_DAY)) }, o.now ?? Date.now());
  await check(env, { ...o, quiet: true });
}

/** App 的背景工作開始前問：現在要不要先停？只有登記成可以暫停的 App 才可能停，其他（含會員中心）永遠回 null。 */
export async function paused(env: GuardEnv, app: string, now = Date.now()): Promise<{ at: number; reason: string } | null> {
  if (!appById(app)?.pausable) return null;
  const r = await load(env.DB, [`pause:${app}`, `asked:${app}`]);
  const asked = (r[`asked:${app}`] as number | undefined) ?? 0;
  if (now - asked > 12 * HOUR) await save(env.DB, `asked:${app}`, now, now);
  const p = r[`pause:${app}`] as Pause | undefined;
  return p?.at ? { at: p.at, reason: p.reason ?? "" } : null;
}
