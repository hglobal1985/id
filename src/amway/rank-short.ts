// 獎銜與職稱的英文簡稱（杜杜龍 2026-12-11 指定，全生態系統一；ADR 0059）。只用在「顯示」，存檔、比對、API 傳送的值一律用代碼或完整名稱。
// 規則（依序替換，結果去掉頭尾空白）：全球獎銜→「GAR 」、執行專才鑽石→「EDC」、創辦人→「F.」，連續空白合併成一個。
// 以後要新增縮寫只改這裡並升串接指令版本。
export function shortRank(s: string): string;
export function shortRank(s: string | null): string | null;
export function shortRank(s: string | null): string | null {
  if (s === null) return null;
  return s
    .replace(/全球獎銜/g, "GAR ")
    .replace(/執行專才鑽石/g, "EDC")
    .replace(/創辦人/g, "F.")
    .replace(/\s+/g, " ")
    .trim();
}
