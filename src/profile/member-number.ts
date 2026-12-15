// Member number rules (framework-free). "Member number" and "Amway member number" are the same field;
// only the label differs. Duplicates are allowed on purpose (they reveal spouses), so nothing here or in
// the database enforces uniqueness — except that system-generated random numbers avoid existing ones.

import { COUNTRY_SET } from "./definitions";

export interface MemberNumberEntry {
  country: string;
  number: string;
}

export const MAX_ENTRIES_DEFAULT = 1;
export const MAX_ENTRIES_AMWAY = 50;
export const SELF_CHANGES_PER_DAY = 3;

const NUMBER_RE = /^[A-Z0-9-]{1,20}$/;

export type ListCheck = { ok: true; value: MemberNumberEntry[] } | { ok: false; reason: string; message: string };

/** Validates and normalizes an ordered list of {country, number}. The first entry is the default. */
export function validateMemberNumbers(raw: unknown, maxEntries: number): ListCheck {
  if (!Array.isArray(raw)) return { ok: false, reason: "type", message: "格式不正確" };
  if (raw.length === 0) return { ok: false, reason: "required", message: "至少要有一組編號" };
  if (raw.length > maxEntries) {
    return { ok: false, reason: "too_many", message: maxEntries === 1 ? "只能設定一組編號" : `最多 ${maxEntries} 組` };
  }
  const out: MemberNumberEntry[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") return { ok: false, reason: "type", message: "格式不正確" };
    const { country, number } = item as Record<string, unknown>;
    if (typeof country !== "string" || !COUNTRY_SET.has(country.trim().toUpperCase())) {
      return { ok: false, reason: "country", message: "請選擇國家" };
    }
    if (typeof number !== "string") return { ok: false, reason: "type", message: "格式不正確" };
    const n = number.normalize("NFKC").trim().toUpperCase().replace(/\s+/g, "");
    if (!NUMBER_RE.test(n)) return { ok: false, reason: "format", message: "編號只能包含英文字母、數字與連字號，最多 20 字" };
    const entry = { country: country.trim().toUpperCase(), number: n };
    const k = entryKey(entry);
    if (seen.has(k)) return { ok: false, reason: "duplicate_entry", message: "清單中有重複的編號" };
    seen.add(k);
    out.push(entry);
  }
  return { ok: true, value: out };
}

/**
 * The member's public identifier: the ISO country code directly followed by the number, no space (TW9475831).
 * Numbers the system generated already start with the country code (TW0112342) and are not prefixed twice.
 */
export function publicId(e: MemberNumberEntry): string {
  return e.number.startsWith(e.country) ? e.number : `${e.country}${e.number}`;
}

/**
 * 公開網址代碼的歷史規則（杜杜龍 2026-12-07）：會員的第一組編號（國碼或編號）被改掉時，
 * 「改之前的代碼」要永久記住，舊網址才找得到同一位會員。代碼一律存大寫。
 * 回傳要記下的舊代碼；沒有舊編號、或代碼其實沒變（例如只改了第二組編號、只差大小寫）時回 null。
 */
export function publicCode(e: MemberNumberEntry): string {
  return publicId(e).toUpperCase();
}

export function retiredPublicCode(before: MemberNumberEntry | null | undefined, after: MemberNumberEntry | null | undefined): string | null {
  if (!before) return null;
  const old = publicCode(before);
  return after && publicCode(after) === old ? null : old;
}

/** 同一條規則的資料庫寫法（member_numbers 的別名 n）：算出一列編號的公開網址代碼（大寫）。與 publicCode 必須一致，測試會比對。 */
export const PUBLIC_CODE_SQL = "UPPER(CASE WHEN substr(n.number, 1, 2) = n.country THEN n.number ELSE n.country || n.number END)";

export function entryKey(e: MemberNumberEntry): string {
  return `${e.country}:${e.number}`;
}

export function sameList(a: MemberNumberEntry[], b: MemberNumberEntry[]): boolean {
  return a.length === b.length && a.every((e, i) => entryKey(e) === entryKey(b[i] as MemberNumberEntry));
}

/** Uniform random decimal digit by rejection sampling over crypto-grade random bytes. */
export function randomDigit(randomBytes: (n: number) => Uint8Array): number {
  for (;;) {
    for (const b of randomBytes(16)) if (b < 250) return b % 10;
  }
}

/**
 * Random member number: `<ISO country><0 followed by digits>`, 7 digits to start (e.g. TW0112342).
 * When `attemptsPerLength` draws in a row are taken, the length grows to 8, 9, then 10 digits.
 */
export async function generateMemberNumber(
  country: string,
  isTaken: (number: string) => Promise<boolean>,
  randomBytes: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n)),
  attemptsPerLength = 8,
): Promise<MemberNumberEntry> {
  const cc = COUNTRY_SET.has(country) ? country : "TW";
  for (let digits = 7; digits <= 10; digits++) {
    for (let i = 0; i < attemptsPerLength; i++) {
      let n = "0";
      for (let d = 1; d < digits; d++) n += String(randomDigit(randomBytes));
      const number = `${cc}${n}`;
      if (!(await isTaken(number))) return { country: cc, number };
    }
  }
  throw new Error("member number space exhausted");
}

/**
 * Shared list for a newly bound couple: the number that matched first, then the binder's other numbers,
 * then the partner's, without repeats, capped at `max`.
 */
export function mergeForSpouses(
  matched: MemberNumberEntry,
  binder: MemberNumberEntry[],
  partner: MemberNumberEntry[],
  max: number,
): MemberNumberEntry[] {
  const out: MemberNumberEntry[] = [];
  const seen = new Set<string>();
  for (const e of [matched, ...binder, ...partner]) {
    const k = entryKey(e);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(e);
    if (out.length >= max) break;
  }
  return out;
}

/** On unbind the member who started the binding always gets a new random number (both cases in the rules). */
export function whoGetsNewNumber(binding: { initiator_id: string; partner_id: string }): string {
  return binding.initiator_id;
}

// ---------- 會員編號新規則（杜杜龍 2026-12-15，ADR 0063） ----------
/** 系統自動編號：國碼＋0 開頭的數字（TW0112342）。本人輸入的編號不帶國碼、不可以 0 開頭，所以兩者不會相同。 */
export function isSystemNumber(e: MemberNumberEntry): boolean {
  return e.number.startsWith(e.country) && /^0\d{6,9}$/.test(e.number.slice(e.country.length));
}

/** 本人新輸入的編號：數字部分剛好 7 位數，而且不可以 0 開頭（0 開頭是系統自動編號專用）。合格回 null。 */
export function manualNumberProblem(number: string): { reason: string; message: string } | null {
  if (!/^\d+$/.test(number)) return { reason: "digits_only", message: "會員編號只能輸入數字" };
  if (number.length !== 7) return { reason: "seven_digits", message: "會員編號必須剛好 7 位數" };
  if (number.startsWith("0")) return { reason: "leading_zero", message: "會員編號不可以 0 開頭" };
  return null;
}

/** 三種身分：安麗事業經營者、安麗會員消費者（勾了安麗新朋友）、非安麗會員。 */
export type NumberIdentity = "business" | "consumer" | "non_amway";
export interface NumberState {
  identity: NumberIdentity;
  /** 本人親手輸入過的編號（第一組不是系統自動編號）。 */
  own: boolean;
  /** 目前使用的是系統自動編號：非安麗會員，或勾了「不知道編號」的消費者。App 不可顯示。 */
  auto: boolean;
  /** 消費者勾了「不知道編號」。 */
  unknown: boolean;
  /** 有可以用的編號（own 或 auto）。false＝視為沒有會員編號，public_code 是 null。 */
  usable: boolean;
}
export function numberState(m: { amwayEnabled: boolean; newcomer: boolean; numberUnknown: boolean }, first: MemberNumberEntry | null | undefined): NumberState {
  const identity: NumberIdentity = !m.amwayEnabled ? "non_amway" : m.newcomer ? "consumer" : "business";
  const own = !!first && !isSystemNumber(first);
  const unknown = identity === "consumer" && m.numberUnknown && !own;
  const auto = !!first && !own && (identity === "non_amway" || unknown);
  return { identity, own, auto, unknown, usable: own || auto };
}
