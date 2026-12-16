// 「是不是寰宇的人」由中央統一判斷（杜杜龍 2026-12-15，ADR 0066；2026-12-16 定案為唯一一條規則）。規則只寫在這裡；
// App 只拿結果（true／false），不拿原始值，也不在 App 裡另寫一份規則。會員（members/lookup 的 hglobal）與人名簿上的人（people 的 hglobal）用同一條規則。
import { HGLOBAL, systemKey, type AmwayValue } from "./fields";

export type Hglobal = boolean;

/** 規則的白話說明（串接指令與後台照抄這一份）。 */
export const HGLOBAL_RULE_TEXT =
  "只有一條（杜杜龍 2026-12-16 定案）：直銷商培訓系統目前生效的值是寰宇（含杜杜龍在後台標成寰宇的其他寫法）→ true；其他一律 false（系統沒填、填「不知道」、填其他系統都是 false）。地區教育中心、身份（非安麗會員）都不影響結果。";

/**
 * @param system 直銷商培訓系統目前生效的值
 * @param hglobalNorms 標成寰宇的系統寫法（hglobalNorms(db)）
 */
export function hglobalOf(system: AmwayValue | string | null | undefined, hglobalNorms: ReadonlySet<string>): Hglobal {
  if (system === undefined || system === null || typeof system === "boolean") return false;
  return systemKey(system, hglobalNorms) === HGLOBAL;
}
