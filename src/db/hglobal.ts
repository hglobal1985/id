// 「是不是寰宇的人」（ADR 0066）：讀判斷要用的資料、算出結果，結果改變時送 member.profile_changed（fields hglobal／identity）。
// 每 5 分鐘的排程全部檢查一次（任何寫入途徑都會被發現，包含杜杜龍在後台把某個系統寫法標成寰宇）；
// 會員自己改身份、系統、中心時也立刻檢查那一位，App 不必等排程。第一次看到的會員只記下結果，不送通知。
import { hglobalOf, type Hglobal } from "../amway/hglobal";
import { type AmwayValue } from "../amway/fields";
import { numberState, type NumberIdentity } from "../profile/member-number";
import { taipeiIso } from "../lib/time";
import { hglobalNorms } from "./vocab";
import { enqueueStatements } from "./webhooks";

export type HglobalInfo = { hglobal: Hglobal; identity: NumberIdentity };

const parse = (s: string | null): AmwayValue => {
  if (s === null) return null;
  try {
    return JSON.parse(s) as AmwayValue;
  } catch {
    return null;
  }
};

type InputRow = { id: string; amway: number; newcomer: string | null; sys: string | null; center: string | null; seen: string | null; h: number | null; ident: string | null };

const SELECT = `SELECT m.id AS id, m.amway_enabled AS amway,
    (SELECT v.value FROM amway_field_values v WHERE v.member_id = m.id AND v.field_key = 'amway_newcomer') AS newcomer,
    (SELECT v.value FROM amway_field_values v WHERE v.member_id = m.id AND v.field_key = 'education_system') AS sys,
    (SELECT v.value FROM amway_field_values v WHERE v.member_id = m.id AND v.field_key = 'education_center') AS center,
    h.member_id AS seen, h.hglobal AS h, h.identity AS ident
  FROM members m LEFT JOIN member_hglobal h ON h.member_id = m.id WHERE m.status = 'active'`;

function infoOf(r: InputRow, norms: ReadonlySet<string>): HglobalInfo {
  const amwayEnabled = r.amway === 1;
  const identity = numberState({ amwayEnabled, newcomer: parse(r.newcomer) === true, numberUnknown: false }, null).identity;
  return { hglobal: hglobalOf(!amwayEnabled, parse(r.sys), parse(r.center), norms), identity };
}

async function readRows(db: D1Database, ids: string[] | null): Promise<InputRow[]> {
  if (ids === null) return ((await db.prepare(SELECT).all<InputRow>()).results ?? []) as InputRow[];
  const out: InputRow[] = [];
  for (let i = 0; i < ids.length; i += 90) {
    const part = ids.slice(i, i + 90);
    out.push(...(((await db.prepare(`${SELECT} AND m.id IN (${part.map(() => "?").join(",")})`).bind(...part).all<InputRow>()).results ?? []) as InputRow[]));
  }
  return out;
}

/** members/lookup 用：這些會員的 hglobal 與 identity（查不到的不在結果裡）。 */
export async function hglobalFor(db: D1Database, ids: string[]): Promise<Map<string, HglobalInfo>> {
  const [rows, norms] = await Promise.all([readRows(db, ids), hglobalNorms(db)]);
  return new Map(rows.map((r) => [r.id, infoOf(r, norms)]));
}

const enc = (h: Hglobal): number | null => (h === null ? null : h ? 1 : 0);

/**
 * 檢查結果有沒有改變（ids 省略＝全部會員）：改變的送 member.profile_changed（fields 只有改變的 hglobal／identity），並記下新結果。
 * 回傳送出通知的會員人數。
 */
export async function watchHglobal(db: D1Database, now: Date, ids?: string[]): Promise<number> {
  const [rows, norms] = await Promise.all([readRows(db, ids ?? null), hglobalNorms(db)]);
  const ts = taipeiIso(now);
  const stmts: D1PreparedStatement[] = [];
  let changed = 0;
  for (const r of rows) {
    const now_ = infoOf(r, norms);
    const h = enc(now_.hglobal);
    if (r.seen !== null && r.h === h && r.ident === now_.identity) continue;
    if (r.seen !== null) {
      const fields = [...(r.h !== h ? ["hglobal"] : []), ...(r.ident !== now_.identity ? ["identity"] : [])];
      stmts.push(...(await enqueueStatements(db, r.id, "member.profile_changed", fields, now)));
      changed++;
    }
    stmts.push(
      db
        .prepare("INSERT INTO member_hglobal (member_id, hglobal, identity, checked_at) VALUES (?, ?, ?, ?) ON CONFLICT (member_id) DO UPDATE SET hglobal = excluded.hglobal, identity = excluded.identity, checked_at = excluded.checked_at")
        .bind(r.id, h, now_.identity, ts),
    );
  }
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
  return changed;
}
