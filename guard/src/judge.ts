/** 看用量決定要不要通知、要不要暫停。只做判斷，不碰網路與資料庫。 */
import { APPS } from "./apps";
import { ITEMS } from "./prices";
import type { ItemUse, Usage } from "./usage";

const HOUR = 3_600_000;
/** 估算台幣用的匯率（和行動大學「額度與花費」同一個）。 */
export const TWD = 32;
/** 照最近一小時的速度，一天會用掉多少美元：到這個數字就通知／暫停。 */
export const WARN_DAILY = 1;
export const STOP_DAILY = 5;
const QUOTA = [0.8, 1];
/** 資料庫額度用到這裡、又還在大量讀，就暫停。 */
const FULL = [0.9, 1];
/** 這期多花到這些金額各通知一次（超過 100 之後還是要說，所以多列幾級）。 */
export const EXTRA = [1, 3, 5, 10, 20, 50, 100, 200, 500, 1000];
/** 多花到這個金額，那個 App 又還在花錢，就暫停。每一級只停一次，杜杜龍按「恢復」就表示同意。 */
export const CAP = 3;
/** 「還在大量讀」：一小時 2,000 萬列（行動大學平常約 350 萬列）。 */
export const HEAVY = 2e7;
/** 「還在花錢」：最近一小時真的多花了 0.01 美元以上。 */
export const BURNING = 0.01;
export const TRIES = 3;

export interface Sent {
  at: number;
  tries: number;
  ok: boolean;
}
export interface Due {
  key: string;
  text: string;
  /** 只記下來、不通知。 */
  quiet?: boolean;
}
export interface Stop {
  app: string;
  reason: string;
}
export interface JudgeState {
  sent: Record<string, Sent>;
  /** 這期的代號（開始那一天）。 */
  cycle: string;
  /** 這期還剩幾天。 */
  daysLeft: number;
  now: number;
  /** 已經暫停的 App。 */
  paused: readonly string[];
  /** 剛啟用或剛改帳單日：已經超過的只記下來，不一口氣全部通知。 */
  quiet?: boolean;
}

export const usd = (v: number): string => `US$${v.toFixed(2)}`;
export const money = (v: number): string => `${usd(v)}（約 NT$${Math.round(v * TWD).toLocaleString("en-US")}）`;
const many = (v: number): string => (v >= 1e8 ? `${(v / 1e8).toFixed(1)} 億` : `${Math.round(v / 1e4).toLocaleString("en-US")} 萬`);
const pct = (share: number): string => `${Math.floor(share * 100)}%`;
const span = (days: number): string => (days >= 1 ? `${Math.floor(days)} 天` : `${Math.max(1, Math.round(days * 24))} 小時`);

/** 用得特別快時，先講清楚現在有沒有真的要付錢：金額只是照速度換算的，還在免費額度裡就不會收。 */
export function rush(it: Pick<ItemUse, "share" | "daily" | "days">, daysLeft: number, period = "這期"): string {
  if (it.share >= 1) return `免費額度已經用完，照這個速度，一天會多收 ${money(it.daily)}。`;
  const head = `目前還不用多付錢：${period}的免費額度用了 ${pct(it.share)}`;
  if (it.days !== null && it.days > daysLeft) return `${head}，照這個速度到這期結束都不會用完。`;
  return `${head}${it.days === null ? "" : `，照這個速度大約 ${span(it.days)}後會用完`}。用完以後，一天大約要多付 ${money(it.daily)}。`;
}

/** 多花的錢主要在哪裡（同一個服務的合在一起，最多三個）。 */
export function where(items: readonly ItemUse[]): string {
  const by = new Map<string, number>();
  for (const i of items) {
    if (i.extra < 0.005) continue;
    const name = ITEMS.find((x) => x.id === i.id)?.groupName ?? i.name;
    by.set(name, (by.get(name) ?? 0) + i.extra);
  }
  return [...by].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([n, v]) => `${n} ${usd(v)}`).join("、");
}
const extraText = (u: Usage): string => {
  const w = where(u.items);
  return `月費以外大約多了 ${money(u.extra)}${w ? `，主要是${w}` : ""}`;
};

/** 用得太快時合在一起看的項目：同一個服務加總，額度取用得最多的那一項。 */
function rates(items: readonly ItemUse[]): (ItemUse & { key: string })[] {
  const out = new Map<string, ItemUse & { key: string }>();
  for (const i of items) {
    const it = ITEMS.find((x) => x.id === i.id)!;
    if (it.size) continue; // 空間不會一小時就爆掉，由額度與金額的通知負責
    const key = it.group ?? it.id;
    const had = out.get(key);
    if (!had) out.set(key, { ...i, key, name: it.groupName ?? i.name });
    else {
      const top = i.share > had.share ? i : had;
      out.set(key, { ...had, share: top.share, days: top.days, daily: had.daily + i.daily });
    }
  }
  return [...out.values()];
}

/** due＝要通知（或記下來）的事；stops＝要暫停哪些 App。 */
export function judge(u: Usage, s: JudgeState): { due: Due[]; stops: Stop[] } {
  const { sent, cycle, now } = s;
  const due: Due[] = [];
  const stops: Stop[] = [];
  const first = !sent.welcome;
  const calm = first || !!s.quiet;
  /** 通知過（或試了 3 次都沒成功）就不再送；again＝隔多久可以再說一次。 */
  const add = (key: string, text: string, { again = Infinity, quiet = false } = {}): void => {
    const last = sent[key];
    if (last && (last.ok ? now - last.at < again : last.tries >= TRIES && now - last.at < Math.min(again, 24 * HOUR))) return;
    due.push({ key, text, quiet });
  };
  const reads = u.items.find((i) => i.id === "d1Read")!;

  for (const app of APPS) {
    const use = u.apps[app.id];
    if (!app.pausable || !use) continue;
    if (s.paused.includes(app.id)) {
      if (use.reads >= HEAVY) add(`leak:${app.id}`, `「${app.name}」的背景工作已經暫停，但它的資料庫還是讀了 ${many(use.reads)}列，可能不是背景工作造成的。請馬上找 Claude 處理。`, { again: 6 * HOUR });
      continue;
    }
    const full = use.reads >= HEAVY ? FULL.filter((x) => reads.share >= x).at(-1) : undefined;
    const level = EXTRA.filter((x) => x >= CAP && u.extra >= x).at(-1);
    const fullKey = `${cycle}:stop-full:${app.id}:${full}`;
    const levelKey = `${cycle}:stop-extra:${app.id}:${level}`;
    if (use.dailyReads >= STOP_DAILY) stops.push({ app: app.id, reason: `最近一小時讀了資料庫 ${many(use.reads)}列，比平常多很多。${rush({ share: reads.share, days: reads.days, daily: use.dailyReads }, s.daysLeft).slice(0, -1)}` });
    else if (full && !sent[fullKey] && !calm) stops.push({ app: app.id, reason: full >= 1 ? "這期的資料庫免費額度已經用完，還在大量讀取，正在另外收費" : `這期的資料庫免費額度已經用了 ${pct(reads.share)}，還在大量讀取，再用下去會開始收費` });
    else if (level && !sent[levelKey] && !calm && use.burn >= BURNING) stops.push({ app: app.id, reason: `這期${extraText(u)}，而且還在繼續花` });
    // 這一級停過了（或剛啟用時早就超過了）就記下來，按了恢復不會因為同一級再停一次。
    const done = calm || stops.some((x) => x.app === app.id);
    if (done) {
      for (const x of FULL) if (reads.share >= x) add(`${cycle}:stop-full:${app.id}:${x}`, "", { quiet: true });
      for (const x of EXTRA) if (x >= CAP && u.extra >= x) add(`${cycle}:stop-extra:${app.id}:${x}`, "", { quiet: true });
    }
  }

  // 誰讀資料庫讀最多（超過一半才寫）。
  const hour = Object.values(u.apps).reduce((n, a) => n + a.hourReads, 0);
  const top = APPS.find((a) => (u.apps[a.id]?.hourReads ?? 0) > hour / 2);
  // 暫停或恢復之前讀的那一段，暫停時已經說過了。
  const old = Object.values(u.apps).reduce((n, a) => n + a.hourReads - a.reads, 0);
  const told = (!!top && (s.paused.includes(top.id) || stops.some((x) => x.app === top.id))) || (hour > 0 && reads.daily * (1 - old / hour) < WARN_DAILY);
  for (const it of rates(u.items)) {
    if (it.daily < WARN_DAILY) continue;
    // AI 每天早上額度一重新計算，就會把當天的份一次用掉；沒超過每天的免費額度就不吵。
    if (it.id === "ai" && it.share < 1) continue;
    if (it.id === "d1Read" && told) continue;
    add(`rate:${it.key}`, `「${it.name}」最近一小時用得特別多${it.id === "d1Read" && top ? `，主要是${top.name}` : ""}。${rush(it, s.daysLeft, it.id === "ai" ? "今天" : "這期")}`, { again: 6 * HOUR });
  }
  for (const it of u.items) {
    const spec = ITEMS.find((x) => x.id === it.id)!;
    const period = spec.daily ? "今天" : "這期";
    for (const step of QUOTA) {
      if (it.share < step) continue;
      const next = QUOTA.find((x) => x > step);
      const text = step < 1
        ? `「${it.name}」${period}的免費額度已經用了 ${pct(it.share)}，目前還不用多付錢。`
        : `「${it.name}」${period}的免費額度用完了，之後再用就會另外收費${spec.step ? `（一超過就先收 ${usd(spec.step * spec.price(now))}）` : ""}。`;
      add(`${cycle}:quota:${it.id}:${step}`, text, { quiet: calm || (next !== undefined && it.share >= next) });
    }
  }
  const reached = EXTRA.filter((x) => u.extra >= x);
  for (const x of reached) add(`${cycle}:extra:${x}`, `這期到目前為止，${extraText(u)}。`, { quiet: calm || stops.length > 0 || x !== reached.at(-1) });
  if (first) add("welcome", `用量保全已啟動，每 5 分鐘檢查一次，有異常會寄信通知。這期到目前為止，${extraText(u)}。`);
  return { due, stops };
}

/** 送完之後更新紀錄，順便清掉 70 天前的。 */
export function remember(sent: Record<string, Sent>, due: readonly Due[], ok: boolean, now: number): Record<string, Sent> {
  const next = Object.fromEntries(Object.entries(sent).filter(([k, v]) => k === "welcome" || now - v.at < 70 * 24 * HOUR));
  for (const { key, quiet } of due) {
    const last = sent[key];
    const fresh = !last || last.ok || last.tries >= TRIES;
    next[key] = { at: now, ok: !!quiet || ok, tries: fresh ? 1 : last.tries + 1 };
  }
  return next;
}
