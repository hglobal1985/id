/** 向 Cloudflare 查整個帳號的用量（只讀），換算成錢。規則見 docs/adr/0070-usage-guard.md。 */
import { APPS } from "./apps";
import { ITEMS } from "./prices";

const GB = 1e9;
const GIB = 2 ** 30;
export const HOUR = 3_600_000;

type Dims = Record<string, string>;
export interface Row {
  count?: number;
  sum?: Record<string, number>;
  max?: Record<string, number>;
  dimensions?: Dims;
}
export type Data = Record<string, Row[]>;

export interface ItemUse {
  id: string;
  name: string;
  /** 這期用了多少（AI 是今天）。 */
  used: number;
  included: number;
  /** 用了免費額度的幾成；1＝用完。 */
  share: number;
  /** 這期超過額度多花的美元。 */
  extra: number;
  /** 照最近一小時的速度，一天會用掉多少美元的量（不管還有沒有額度）。 */
  daily: number;
  /** 照這個速度，額度還能用幾天；沒在用是 null。 */
  days: number | null;
  /** 儲存空間現在多大。 */
  now?: number;
  /** 查不到。 */
  unknown?: true;
}
export interface AppUse {
  /** 最近一小時實際讀了幾列（不管有沒有暫停過），用來判斷是誰讀的。 */
  hourReads: number;
  /** 最近一小時讀了資料庫幾列（剛恢復或剛暫停時，只算那之後的）。 */
  reads: number;
  /** 照這個速度，光讀資料庫一天會用掉多少美元。 */
  dailyReads: number;
  /** 最近一小時真正多花了多少美元（只算已經超過額度的項目）。 */
  burn: number;
}
export interface Usage {
  items: ItemUse[];
  extra: number;
  apps: Record<string, AppUse>;
}

/** 這期累計（或最近兩天的大小）與最近一小時，各查一次。 */
const cycle = (set: string, fields: string, filter = "") => `${set}(limit: 5000, filter: {date_geq: $day${filter}}) {${fields}}`;
const hour = (set: string, fields: string, filter = "") => `${set}(limit: 5000, filter: {datetime_geq: $hour${filter}}) {${fields}}`;
const PARTS: Record<string, string> = {
  d1: cycle("d1AnalyticsAdaptiveGroups", "sum {rowsRead rowsWritten} dimensions {databaseId}"),
  d1Hour: hour("d1AnalyticsAdaptiveGroups", "sum {rowsRead rowsWritten} dimensions {databaseId datetimeFiveMinutes}"),
  d1Size: cycle("d1StorageAdaptiveGroups", "max {databaseSizeBytes} dimensions {date databaseId}"),
  worker: cycle("workersInvocationsAdaptive", "sum {requests cpuTimeUs}"),
  workerHour: hour("workersInvocationsAdaptive", "sum {requests cpuTimeUs} dimensions {scriptName datetimeFiveMinutes}"),
  object: cycle("durableObjectsInvocationsAdaptiveGroups", "sum {requests}"),
  objectHour: hour("durableObjectsInvocationsAdaptiveGroups", "sum {requests}"),
  objectTime: cycle("durableObjectsPeriodicGroups", "sum {duration rowsRead rowsWritten inboundWebsocketMsgCount}"),
  objectTimeHour: hour("durableObjectsPeriodicGroups", "sum {duration rowsRead rowsWritten inboundWebsocketMsgCount}"),
  objectSize: cycle("durableObjectsSqlStorageGroups", "max {storedBytes} dimensions {date namespaceId}"),
  box: cycle("containersUsageAdaptiveGroups", "sum {allocatedMemory allocatedDisk cpuTimeSec txBytes}"),
  boxHour: hour("containersUsageAdaptiveGroups", "sum {allocatedMemory allocatedDisk cpuTimeSec txBytes} dimensions {datetimeFiveMinutes}"),
  kv: cycle("kvOperationsAdaptiveGroups", "sum {requests} dimensions {actionType}"),
  kvHour: hour("kvOperationsAdaptiveGroups", "sum {requests} dimensions {actionType}"),
  kvSize: cycle("kvStorageAdaptiveGroups", "max {byteCount} dimensions {date namespaceId}"),
  r2: cycle("r2OperationsAdaptiveGroups", "sum {requests} dimensions {actionType}"),
  r2Hour: hour("r2OperationsAdaptiveGroups", "sum {requests} dimensions {actionType}"),
  r2Size: cycle("r2StorageAdaptiveGroups", "max {payloadSize metadataSize} dimensions {date bucketName storageClass}"),
  ai: cycle("aiInferenceAdaptiveGroups", "sum {totalNeurons} dimensions {date}"),
  aiHour: hour("aiInferenceAdaptiveGroups", "sum {totalNeurons} dimensions {datetimeFiveMinutes}"),
  queue: cycle("queueMessageOperationsAdaptiveGroups", "sum {billableOperations}"),
  queueHour: hour("queueMessageOperationsAdaptiveGroups", "sum {billableOperations} dimensions {datetimeFiveMinutes}"),
  browser: cycle("browserRenderingBrowserTimeUsageAdaptiveGroups", "sum {totalSessionDurationMs}"),
  browserHour: hour("browserRenderingBrowserTimeUsageAdaptiveGroups", "sum {totalSessionDurationMs} dimensions {datetimeFiveMinutes}"),
  email: cycle("emailSendingAdaptiveGroups", "count", ", isLastEvent: 1"),
  emailHour: hour("emailSendingAdaptiveGroups", "count", ", isLastEvent: 1"),
  build: cycle("workersBuildsBuildMinutesAdaptiveGroups", "sum {buildMinutes}"),
};
export const ALL = Object.keys(PARTS);
/** 少了資料庫用量就認不出最危險的狀況，一定要查得到；其他的查不到就略過，畫面上標示。 */
const NEEDED = ["d1", "d1Hour"];
/** 每一項來自哪一段查詢；沒寫的和 id 同名。 */
const SOURCE: Record<string, string> = {
  d1Read: "d1", d1Write: "d1", requests: "worker", cpu: "worker", boxMemory: "box", boxDisk: "box", boxCpu: "box", boxOut: "box",
  objectRequests: "object", objectRead: "objectTime", objectWrite: "objectTime", r2Write: "r2", r2Read: "r2", kvRead: "kv", kvWrite: "kv",
};
export const query = (names: readonly string[]): string =>
  `query ($account: String!, $day: Date!, $hour: Time!) {viewer {accounts(filter: {accountTag: $account}) {\n${names.map((n) => `  ${n}: ${PARTS[n]}`).join("\n")}\n}}}`;

const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);

/** 這一期從哪一天開始（UTC；台灣時間早上 8 點換日）。這個月沒有那一天時，從月底最後一天算起。back＝往前幾期（-1＝下一期）。 */
function cycleAt(now: number, day: number, back: number): number {
  const d = new Date(now);
  const at = (b: number) => {
    const y = d.getUTCFullYear();
    const m = d.getUTCMonth() - b;
    return Date.UTC(y, m, Math.min(day, new Date(Date.UTC(y, m + 1, 0)).getUTCDate()));
  };
  return at(back + (at(0) <= now ? 0 : 1));
}
export const cycleStart = (now: number, day: number): number => cycleAt(now, day, 0);
export const cycleEnd = (now: number, day: number): number => cycleAt(now, day, -1);

/** denied＝這把金鑰不能用（和「暫時查不到」分開）。 */
export class ReadError extends Error {
  constructor(message: string, readonly denied = false) {
    super(message);
  }
}

export interface ReadOptions {
  now: number;
  day: number;
  /** 每個 App 從什麼時候開始算（剛恢復或剛暫停時，不重複計算之前的用量）。 */
  since?: Record<string, number>;
  fetcher?: typeof fetch;
}

export async function readUsage(account: string, token: string, o: ReadOptions): Promise<Usage> {
  const variables = { account, day: dayOf(cycleStart(o.now, o.day)), hour: new Date(o.now - HOUR).toISOString() };
  const send = o.fetcher ?? ((u: RequestInfo | URL, i?: RequestInit) => fetch(u, i));
  const ask = async (names: string[]): Promise<{ data: Data } | { refused: string[] }> => {
    const res = await send("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      signal: AbortSignal.timeout(20_000),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ query: query(names), variables }),
    }).catch(() => {
      throw new ReadError("連不上 Cloudflare 的用量查詢");
    });
    const body = (await res.json().catch(() => null)) as { data?: { viewer?: { accounts?: Data[] } }; errors?: { message?: string; path?: (string | number)[] }[] } | null;
    const errors = body?.errors ?? [];
    const data = body?.data?.viewer?.accounts?.[0];
    if (res.ok && !errors.length && data) return { data };
    // 錯誤指名是哪幾段查詢時，只有那幾段不能看，其他的照查。
    const refused = errors.map((e) => names.find((n) => e.path?.includes(n) || new RegExp(`\\b${PARTS[n]?.split("(")[0]}\\b`).test(e.message ?? "")));
    if (refused.length && refused.every((n): n is string => !!n && !NEEDED.includes(n))) return { refused: names.filter((n) => refused.some((r) => sameSet(r, n))) };
    const problem = errors[0]?.message ?? "";
    // 帳號不對時，Cloudflare 有時不回錯誤、只回空的帳號清單。
    const denied = [400, 401, 403].includes(res.status) || /auth|permission|does not have access/i.test(problem) || (res.ok && !errors.length && !data);
    throw new ReadError(`${denied ? "Cloudflare 不接受這把金鑰" : "查不到用量"}（${res.status} ${problem.slice(0, 160)}）`, denied);
  };
  let names = [...ALL];
  for (let turn = 0; turn < 4; turn++) {
    const r = await ask(names);
    if ("data" in r) return measure(r.data, o, ALL.filter((n) => !names.includes(n)));
    console.error(JSON.stringify({ job: "usage_guard", skipped: r.refused }));
    names = names.filter((n) => !r.refused.includes(n));
  }
  throw new ReadError("查不到用量");
}
/** 同一個資料來源的兩段查詢（這期、最近一小時）一起略過。 */
const sameSet = (a: string, b: string): boolean => PARTS[a]?.split("(")[0] === PARTS[b]?.split("(")[0];

const total = (rows: Row[], pick: (r: Row) => number | undefined): number => rows.reduce((s, r) => s + (pick(r) || 0), 0);
const key = (r: Row): string => JSON.stringify(Object.entries(r.dimensions ?? {}).filter(([k]) => k !== "date"));

/** 儲存空間：累計的 GB·月（每天各取最大值、相加、除以 30）與現在的大小。 */
function sizes(rows: Row[], bytes: (m: Record<string, number>) => number): { month: number; now: number } {
  const each = new Map<string, Map<string, number>>();
  for (const r of rows) {
    const days = each.get(key(r)) ?? new Map<string, number>();
    const d = r.dimensions?.date ?? "";
    days.set(d, Math.max(days.get(d) ?? 0, bytes(r.max ?? {})));
    each.set(key(r), days);
  }
  const latest = [...new Set(rows.map((r) => r.dimensions?.date ?? ""))].sort().slice(-2);
  let month = 0;
  let now = 0;
  for (const days of each.values()) {
    for (const v of days.values()) month += v / 30;
    now += days.get(latest[1] ?? "") ?? days.get(latest[0] ?? "") ?? 0;
  }
  return { month: month / GB, now: now / GB };
}

/** 每一項在這些列裡用了多少（儲存空間與部署時間另外算）。 */
function amounts(rows: (name: string) => Row[]): Record<string, number> {
  const r2 = (re: RegExp) => total(rows("r2").filter((r) => re.test(r.dimensions?.actionType ?? "")), (r) => r.sum?.requests);
  const kv = (read: boolean) => total(rows("kv").filter((r) => (r.dimensions?.actionType === "read") === read), (r) => r.sum?.requests);
  const sum = (name: string, field: string) => total(rows(name), (r) => r.sum?.[field]);
  return {
    d1Read: sum("d1", "rowsRead"), d1Write: sum("d1", "rowsWritten"),
    requests: sum("worker", "requests"), cpu: sum("worker", "cpuTimeUs") / 1000,
    boxMemory: sum("box", "allocatedMemory") / GIB, boxDisk: sum("box", "allocatedDisk") / GB, boxCpu: sum("box", "cpuTimeSec"), boxOut: sum("box", "txBytes") / GB,
    ai: sum("ai", "totalNeurons"), browser: sum("browser", "totalSessionDurationMs") / HOUR,
    // 收到的即時訊息每 20 則算一次請求。
    objectRequests: sum("object", "requests") + sum("objectTime", "inboundWebsocketMsgCount") / 20,
    objectTime: sum("objectTime", "duration"), objectRead: sum("objectTime", "rowsRead"), objectWrite: sum("objectTime", "rowsWritten"),
    // 刪除不收費；讀取以外的都算寫入。低頻儲存沒有免費額度，一起算進來（寧可多估）。
    r2Read: r2(/^(Get|Head)|UsageSummary$/), r2Write: r2(/^(?!Get|Head|Delete|Abort)(?!.*UsageSummary$)/),
    kvRead: kv(true), kvWrite: kv(false),
    queue: sum("queue", "billableOperations"), email: total(rows("email"), (r) => r.count), build: sum("build", "buildMinutes"),
  };
}

export function measure(data: Data, o: Pick<ReadOptions, "now" | "day" | "since">, missing: readonly string[] = []): Usage {
  const rowsOf = (n: string): Row[] => data[n] ?? [];
  const used = amounts(rowsOf);
  const lastHour = amounts((n) => rowsOf(`${n}Hour`));
  const size: Record<string, { month: number; now: number }> = {
    d1Size: sizes(rowsOf("d1Size"), (m) => m.databaseSizeBytes ?? 0),
    objectSize: sizes(rowsOf("objectSize"), (m) => m.storedBytes ?? 0),
    kvSize: sizes(rowsOf("kvSize"), (m) => m.byteCount ?? 0),
    r2Size: sizes(rowsOf("r2Size"), (m) => (m.payloadSize ?? 0) + (m.metadataSize ?? 0)),
  };
  used.ai = total(rowsOf("ai").filter((r) => r.dimensions?.date === dayOf(o.now)), (r) => r.sum?.totalNeurons);

  const items = ITEMS.map((it): ItemUse => {
    const s = it.size ? size[it.id] : undefined;
    const u = s ? s.month : (used[it.id] ?? 0);
    // 一天用多少：空間照現在的大小算，其他照最近一小時的速度。
    const perDay = s ? s.now / 30 : (lastHour[it.id] ?? 0) * 24;
    let over = it.daily ? total(rowsOf("ai"), (r) => Math.max(0, (r.sum?.totalNeurons ?? 0) - it.included)) : Math.max(0, u - it.included);
    if (it.step) over = Math.ceil(over / it.step) * it.step;
    const unknown = missing.includes(SOURCE[it.id] ?? it.id);
    return {
      id: it.id, name: it.name, used: u, included: it.included, share: u / it.included, extra: over * it.price(o.now),
      daily: perDay * it.price(o.now), days: perDay > 0 ? Math.max(0, it.included - u) / perDay : null,
      ...(s && { now: s.now }), ...(unknown && { unknown: true as const }),
    };
  });
  return { items, extra: items.reduce((s, i) => s + i.extra, 0), apps: Object.fromEntries(APPS.map((a) => [a.id, appUse(data, items, a.id, o)])) };
}

function appUse(data: Data, items: ItemUse[], id: string, o: Pick<ReadOptions, "now" | "since">): AppUse {
  const app = APPS.find((a) => a.id === id)!;
  const since = new Date(o.since?.[id] ?? 0).toISOString();
  const own = (r: Row): boolean => app.databases.includes(r.dimensions?.databaseId ?? "");
  const recent = (n: string): Row[] => (data[`${n}Hour`] ?? []).filter((r) => (r.dimensions?.datetimeFiveMinutes ?? "9") >= since.slice(0, 19));
  const mine = amounts((n) => {
    if (n === "d1") return recent(n).filter(own);
    if (n === "worker") return recent(n).filter((r) => app.workers.includes(r.dimensions?.scriptName ?? ""));
    return recent(n);
  });
  const price = (iid: string) => ITEMS.find((i) => i.id === iid)!.price(o.now);
  const counted = ["d1Read", "d1Write", "requests", "cpu", ...(app.owns ?? [])];
  const reads = mine.d1Read ?? 0;
  return {
    reads,
    hourReads: total((data.d1Hour ?? []).filter(own), (r) => r.sum?.rowsRead),
    dailyReads: reads * 24 * price("d1Read"),
    burn: items.filter((i) => counted.includes(i.id) && i.share >= 1).reduce((s, i) => s + (mine[i.id] ?? 0) * price(i.id), 0),
  };
}
