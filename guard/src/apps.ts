/** 這個 Cloudflare 帳號裡有哪些 App、各自用哪些資源。新增 App 或資料庫時要加在這裡，用量才認得出是誰。 */
export interface GuardedApp {
  /** 代號：App 呼叫 Gate.paused(代號) 時用的。 */
  id: string;
  name: string;
  databases: readonly string[];
  workers: readonly string[];
  /** 只有這個 App 會用的項目（AI、轉檔、瀏覽器、排隊都是行動大學的背景工作）。 */
  owns?: readonly string[];
  /** 有背景工作可以暫停。會員中心的登入、會員看課程絕對不可以暫停，所以其他的都不寫。 */
  pausable?: true;
}

export const APPS: readonly GuardedApp[] = [
  {
    id: "learn",
    name: "行動大學",
    databases: ["f1283fdd-94f1-4a43-97b4-3072d1876ced", "00ee5a91-45e0-4638-9922-b794dac726ec"],
    workers: ["learn", "learn-convert", "learn-legal"],
    owns: ["boxMemory", "boxDisk", "boxCpu", "boxOut", "ai", "browser", "queue"],
    pausable: true,
  },
  { id: "id", name: "會員中心", databases: ["c0c3f5bf-5641-4d08-b170-4243c76cc72e", "dd723fe4-afa0-4748-96eb-a57cb66b414c"], workers: ["hglobal-id", "hglobal-id-staging"] },
  { id: "homework", name: "繳作業系統", databases: ["a02529fb-2601-4664-a1e4-1957dd251a67"], workers: ["homework"] },
  { id: "join", name: "報名與點餐", databases: ["0dabdfaa-8ca9-4ee8-85be-ff6134612ae6"], workers: ["hglobal-join"] },
  { id: "group", name: "分組轉盤", databases: ["e3e9b9ab-da10-4248-a6a9-560531858951"], workers: ["group-wheel"] },
  { id: "site", name: "官網", databases: [], workers: ["hglobal1985-site-recovery"] },
];
export const appById = (id: string): GuardedApp | undefined => APPS.find((a) => a.id === id);
