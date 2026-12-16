// 「是不是寰宇的人」由中央統一判斷（杜杜龍 2026-12-15，ADR 0066）。規則只寫在這裡；App 只拿結果（true／false／null），
// 不拿中心、系統、身份的原始值，也不在 App 裡另寫一份規則。會員（members/lookup 的 hglobal）與人名簿上的人（people 的 hglobal）用同一條規則。
import { HGLOBAL, UNKNOWN_TERM, optionOf, systemKey, type AmwayValue } from "./fields";
import { normTerm } from "../vocab/terms";

export type Hglobal = boolean | null;

/** 規則的白話說明（串接指令與後台照抄這一份）。 */
export const HGLOBAL_RULE_TEXT =
  "依序判斷：①身份是「非安麗會員」→ false；②系統是寰宇（含杜杜龍在後台標成寰宇的其他寫法）→ true，不論中心填什麼（中心「無」也是 true：有些寰宇的資深領導人沒有固定中心）；③系統有填、不是「不知道」、也不是寰宇 → false；④其他（系統沒填或「不知道」）→ null（資料不足）。地區教育中心不影響結果。系統看目前生效的值（還在審核中的不算）。";

const text = (v: AmwayValue | string | null | undefined): string | null => {
  if (v === undefined || v === null) return null;
  const t = typeof v === "string" ? v : optionOf(v);
  return t && t.trim() ? t.trim() : null;
};

/**
 * @param nonAmway 身份是「非安麗會員」（會員：沒開安麗專區；人名簿：勾了非安麗會員）
 * @param system 直銷商培訓系統目前生效的值
 * @param _center 地區教育中心（2026-12-16 起不影響結果，保留參數以免呼叫端要改）
 * @param hglobalNorms 標成寰宇的系統寫法（hglobalNorms(db)）
 */
export function hglobalOf(nonAmway: boolean, system: AmwayValue | string | null | undefined, _center: AmwayValue | string | null | undefined, hglobalNorms: ReadonlySet<string>): Hglobal {
  if (nonAmway) return false;
  // 杜杜龍 2026-12-16：系統是寰宇就一定是 true，中心（包含「無」）不影響結果。
  const s = text(system);
  if (s === null || normTerm(s) === normTerm(UNKNOWN_TERM)) return null;
  return systemKey(s, hglobalNorms) === HGLOBAL;
}
