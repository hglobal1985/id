/** 保全的紀錄：自己的資料庫裡只有一張小表，一列一件事。每次檢查大約讀 8 列、寫 1 列。 */
const TABLE = "CREATE TABLE IF NOT EXISTS guard_state (name TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)";

/** 第一次使用時才建立資料表。 */
async function withTable<T>(db: D1Database, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (!/no such table/.test(e instanceof Error ? e.message : String(e))) throw e;
    await db.prepare(TABLE).run();
    return run();
  }
}

export async function load(db: D1Database, names?: readonly string[]): Promise<Record<string, unknown>> {
  const stmt = () => (names ? db.prepare(`SELECT name, value FROM guard_state WHERE name IN (${names.map(() => "?").join(", ")})`).bind(...names) : db.prepare("SELECT name, value FROM guard_state"));
  const { results } = await withTable(db, () => stmt().all<{ name: string; value: string }>());
  return Object.fromEntries((results ?? []).map((r) => [r.name, JSON.parse(r.value) as unknown]));
}

export async function save(db: D1Database, name: string, value: unknown, now: number): Promise<void> {
  await withTable(db, () =>
    db.prepare("INSERT INTO guard_state (name, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").bind(name, JSON.stringify(value), now).run(),
  );
}

export interface Sealed {
  iv: string;
  data: string;
}
const encoder = new TextEncoder();
const base64 = (b: Uint8Array): string => btoa(String.fromCharCode(...b));
const bytes = (t: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(t), (c) => c.charCodeAt(0));

async function cipher(secret: string | undefined): Promise<CryptoKey> {
  if (!secret || secret.length < 32) throw new Error("GUARD_KEY is missing");
  return crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", encoder.encode(secret)), "AES-GCM", false, ["encrypt", "decrypt"]);
}
/** 用量金鑰加密後才存進資料庫。 */
export async function seal(secret: string | undefined, text: string): Promise<Sealed> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return { iv: base64(iv), data: base64(new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await cipher(secret), encoder.encode(text)))) };
}
export async function open(secret: string | undefined, s: Sealed): Promise<string> {
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(s.iv) }, await cipher(secret), bytes(s.data)));
}
