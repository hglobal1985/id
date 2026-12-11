// 獎銜與職稱的英文簡稱（杜杜龍 2026-12-11，ADR 0059）：規格裡的每個範例。
import { describe, it, expect } from "vitest";
import { shortRank } from "../src/amway/rank-short";

describe("rank short names", () => {
  it("follows the platform rule", () => {
    const cases: [string, string][] = [
      ["創辦人鑽石", "F.鑽石"],
      ["創辦人白金", "F.白金"],
      ["執行專才鑽石", "EDC"],
      ["創辦人執行專才鑽石", "F.EDC"],
      ["全球獎銜雙鑽石", "GAR 雙鑽石"],
      ["全球獎銜參鑽石", "GAR 參鑽石"],
      ["全球獎銜創辦人執行專才鑽石", "GAR F.EDC"],
      ["翡翠", "翡翠"],
      ["明珠", "明珠"],
      ["藍寶石", "藍寶石"],
      ["鑽石", "鑽石"],
      [" 全球獎銜  皇冠 ", "GAR 皇冠"],
      ["講師、創辦人白金", "講師、F.白金"],
    ];
    for (const [from, to] of cases) expect(shortRank(from)).toBe(to);
    expect(shortRank(null)).toBeNull();
  });
});
