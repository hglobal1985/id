/**
 * 每一項的免費額度與單價（Workers 付費方案）。只有這一張表，改價只改這裡。
 * 2026-12-24 照官方價目頁核對：
 * https://developers.cloudflare.com/workers/platform/pricing/、r2/pricing、containers/pricing、workers-ai/platform/pricing、
 * browser-run/pricing、email-service/platform/pricing、durable-objects/platform/pricing
 */
const MILLION = 1e6;

export interface Item {
  id: string;
  name: string;
  /** 用在畫面上的單位；display 是顯示時要除以多少。 */
  unit: string;
  display: number;
  /** 免費額度（每期；daily 的是每天）。 */
  included: number;
  /** 超過後每一單位多少美元。 */
  price: (now: number) => number;
  /** 每天各有免費額度，要一天一天算。 */
  daily?: true;
  /** 儲存空間：照「每天的大小 ÷ 30」累計（GB·月），不是看現在多大就收多少。 */
  size?: true;
  /** 官方寫明「不足一單位算一單位」的項目，一單位是多少。 */
  step?: number;
  /** 同一個服務的好幾項，用得太快時合在一起看。 */
  group?: string;
  groupName?: string;
}

const flat = (usd: number) => () => usd;
/** R2 標準儲存：2027-03-15 起從 0.015 漲到 0.0185（這個帳號 2027 年以前就開始用）。 */
const r2Storage = (now: number) => (now < Date.UTC(2027, 2, 15) ? 0.015 : 0.0185);
const BOX = { group: "box", groupName: "轉檔主機" } as const;

export const ITEMS: readonly Item[] = [
  { id: "d1Read", name: "資料庫讀取", unit: "億列", display: 1e8, included: 25e9, price: flat(0.001 / MILLION) },
  { id: "d1Write", name: "資料庫寫入", unit: "萬列", display: 1e4, included: 50 * MILLION, price: flat(1 / MILLION) },
  { id: "d1Size", name: "資料庫空間", unit: "GB", display: 1, included: 5, price: flat(0.75), size: true },
  { id: "requests", name: "網站請求", unit: "萬次", display: 1e4, included: 10 * MILLION, price: flat(0.3 / MILLION) },
  { id: "cpu", name: "網站運算", unit: "分鐘", display: 60_000, included: 30 * MILLION, price: flat(0.02 / MILLION) },
  { id: "boxMemory", name: "轉檔主機（記憶體）", unit: "GB·小時", display: 3600, included: 25 * 3600, price: flat(0.0000025), ...BOX },
  { id: "boxDisk", name: "轉檔主機（磁碟）", unit: "GB·小時", display: 3600, included: 200 * 3600, price: flat(0.00000007), ...BOX },
  { id: "boxCpu", name: "轉檔主機（運算）", unit: "分鐘", display: 60, included: 375 * 60, price: flat(0.00002), ...BOX },
  // 傳出的單價依地區不同（歐美 1 TB 內免費），這裡用最嚴的「台灣」：500 GB、每 GB 0.05。
  { id: "boxOut", name: "轉檔主機（傳出）", unit: "GB", display: 1, included: 500, price: flat(0.05), ...BOX },
  { id: "ai", name: "AI 運算", unit: "點", display: 1, included: 10_000, price: flat(0.011 / 1000), daily: true },
  { id: "browser", name: "雲端瀏覽器", unit: "小時", display: 1, included: 10, price: flat(0.09) },
  { id: "r2Size", name: "檔案空間", unit: "GB", display: 1, included: 10, price: r2Storage, size: true, step: 1 },
  { id: "r2Write", name: "檔案寫入", unit: "萬次", display: 1e4, included: MILLION, price: flat(4.5 / MILLION), step: MILLION },
  { id: "r2Read", name: "檔案讀取", unit: "萬次", display: 1e4, included: 10 * MILLION, price: flat(0.36 / MILLION), step: MILLION },
  { id: "objectRequests", name: "即時連線次數", unit: "萬次", display: 1e4, included: MILLION, price: flat(0.15 / MILLION), step: MILLION },
  { id: "objectTime", name: "即時連線時間", unit: "萬 GB·秒", display: 1e4, included: 400_000, price: flat(12.5 / MILLION), step: MILLION },
  { id: "objectRead", name: "即時連線資料讀取", unit: "億列", display: 1e8, included: 25e9, price: flat(0.001 / MILLION), step: MILLION },
  { id: "objectWrite", name: "即時連線資料寫入", unit: "萬列", display: 1e4, included: 50 * MILLION, price: flat(1 / MILLION), step: MILLION },
  { id: "objectSize", name: "即時連線資料空間", unit: "GB", display: 1, included: 5, price: flat(0.2), size: true, step: 1 },
  { id: "kvRead", name: "設定區讀取", unit: "萬次", display: 1e4, included: 10 * MILLION, price: flat(0.5 / MILLION) },
  { id: "kvWrite", name: "設定區寫入", unit: "萬次", display: 1e4, included: MILLION, price: flat(5 / MILLION) },
  { id: "kvSize", name: "設定區空間", unit: "GB", display: 1, included: 1, price: flat(0.5), size: true },
  { id: "queue", name: "背景工作排隊", unit: "萬次", display: 1e4, included: MILLION, price: flat(0.4 / MILLION) },
  { id: "email", name: "寄出的信", unit: "封", display: 1, included: 3000, price: flat(0.35 / 1000) },
  { id: "build", name: "自動部署時間", unit: "分鐘", display: 1, included: 6000, price: flat(0.005) },
];

export type ItemId = (typeof ITEMS)[number]["id"];
/** 月費（已經包含在每期帳單裡，不算「多花」）。 */
export const PLAN_USD = 5;
