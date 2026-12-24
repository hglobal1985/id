// 2026-12-24 16:18（台灣時間）從正式帳號查到的真實用量（只有數量，沒有任何會員資料）。儲存空間已把各資料庫、各儲存區相加。
import type { Data, Row } from "../../guard/src/usage";

export const SAMPLE_NOW = 1798100327815;
export const LEARN_DB = "f1283fdd-94f1-4a43-97b4-3072d1876ced";
export const ID_DB = "c0c3f5bf-5641-4d08-b170-4243c76cc72e";
const bucket = "2026-12-24T07:30:00Z";
const perDay = (field: string, start: number, values: number[]): Row[] => values.map((v, i) => ({ dimensions: { date: `2026-12-${start + i}` }, max: { [field]: v } }));
const act = (o: Record<string, number>): Row[] => Object.entries(o).map(([actionType, requests]) => ({ dimensions: { actionType }, sum: { requests } }));
const db = (databaseId: string, rowsRead: number, rowsWritten: number, hour = false): Row => ({ dimensions: { databaseId, ...(hour && { datetimeFiveMinutes: bucket }) }, sum: { rowsRead, rowsWritten } });
const w = (scriptName: string, requests: number, cpuTimeUs: number): Row => ({ dimensions: { scriptName, datetimeFiveMinutes: bucket }, sum: { requests, cpuTimeUs } });
const AI = [2352.55, 0.41, 0.06, 188.7, 27794.84, 8937.15, 7544.95, 5284.56, 2363.11, 19124.76, 426511.34, 8038.62, 8036.44];

export const sample = (): Data => ({
  d1: [
    db(ID_DB, 52550679, 622968), db(LEARN_DB, 800553642, 337589), db("dd723fe4-afa0-4748-96eb-a57cb66b414c", 41869, 59), db("e3e9b9ab-da10-4248-a6a9-560531858951", 167, 7),
    db("0dabdfaa-8ca9-4ee8-85be-ff6134612ae6", 3191, 31), db("00ee5a91-45e0-4638-9922-b794dac726ec", 707100, 17021), db("a02529fb-2601-4664-a1e4-1957dd251a67", 63095, 246),
  ],
  d1Hour: [db(ID_DB, 48333, 789, true), db(LEARN_DB, 1378826, 553, true), db("00ee5a91-45e0-4638-9922-b794dac726ec", 1637, 80, true), db("a02529fb-2601-4664-a1e4-1957dd251a67", 95, 0, true)],
  d1Size: perDay("databaseSizeBytes", 12, [27783168, 30433280, 31531008, 34099200, 39821312, 45604864, 50290690, 57450496, 61378560, 64606208, 118611970, 122793982, 124006396]),
  worker: [{ sum: { cpuTimeUs: 7549453663, requests: 899510 } }],
  workerHour: [w("hglobal-id", 536, 4542418), w("learn", 806, 8634138), w("hglobal-join", 10, 21893), w("homework", 10, 16444), w("hglobal1985-site-recovery", 74, 68787)],
  object: [{ sum: { requests: 43325 } }],
  objectHour: [{ sum: { requests: 16 } }],
  objectTime: [{ sum: { duration: 40172.7, inboundWebsocketMsgCount: 0, rowsRead: 105785, rowsWritten: 6017 } }],
  objectTimeHour: [{ sum: { duration: 0.03, inboundWebsocketMsgCount: 0, rowsRead: 46, rowsWritten: 4 } }],
  objectSize: perDay("storedBytes", 19, [454656, 651264, 712704, 5541888, 5677056, 5677056]),
  box: [{ sum: { allocatedDisk: 2508671464000000, allocatedMemory: 1346832736786054.5, cpuTimeSec: 48003.74, txBytes: 342523356 } }],
  boxHour: [],
  kv: act({ read: 86041, write: 3576 }),
  kvHour: act({ read: 229, write: 6 }),
  kvSize: perDay("byteCount", 23, [9429, 6948]),
  r2: act({ DeleteObjects: 4, DeleteObject: 2465, HeadObject: 2500, AbortMultipartUpload: 8, HeadBucket: 2874, UploadPart: 1602, PutObject: 8346, ListObjects: 216, CreateMultipartUpload: 286, CompleteMultipartUpload: 367, ListBuckets: 4, GetObject: 63555 }),
  r2Hour: act({ HeadObject: 22, PutObject: 18, ListBuckets: 2, GetObject: 365 }),
  r2Size: perDay("payloadSize", 12, [3796767772, 3799992194, 3827500674, 3870974396, 4063265510, 4241633329, 4469892114, 7145321543, 7412436556, 7464144994, 11725137027, 12332179099, 12440709924]),
  ai: AI.map((totalNeurons, i) => ({ dimensions: { date: `2026-12-${12 + i}` }, sum: { totalNeurons } })),
  aiHour: [{ dimensions: { datetimeFiveMinutes: bucket }, sum: { totalNeurons: 17.8 } }],
  queue: [{ sum: { billableOperations: 1298 } }],
  queueHour: [],
  browser: [{ sum: { totalSessionDurationMs: 19023367 } }],
  browserHour: [{ dimensions: { datetimeFiveMinutes: bucket }, sum: { totalSessionDurationMs: 147053 } }],
  email: [{ count: 310 }],
  emailHour: [],
  build: [],
});
