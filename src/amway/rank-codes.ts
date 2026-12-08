// Rank codes (杜杜龍 2026-12-08, ADR 0047): each rank's code is its official English name, written the same way as the
// badge picture files (Bronze, FoundersPlatinum, ...). Ranks without an official name use Percent<n>; the 全球獎銜 versions
// put GAR in front. The old codes (r03, f_platinum, g_exec_diamond, ...) stay accepted wherever a rank code is sent in,
// so an App that still holds one keeps working; the central system only ever answers with the new codes.

/** Old code → official code. Migration 0047 renames the stored values with the same table (a test keeps them in step). */
export const LEGACY_RANK_CODES: Readonly<Record<string, string>> = {
  r03: "Percent3",
  r06: "Percent6",
  r09: "Percent9",
  r12: "Percent12",
  r12a: "Percent12Basic",
  r15: "Percent15",
  r15b: "Bronze",
  r18: "Percent18",
  r21: "Percent21",
  silver: "SilverProducer",
  gold: "GoldProducer",
  platinum: "Platinum",
  ruby: "Ruby",
  f_platinum: "FoundersPlatinum",
  f_ruby: "FoundersRuby",
  pearl: "Pearl",
  sapphire: "Sapphire",
  f_sapphire: "FoundersSapphire",
  emerald: "Emerald",
  f_emerald: "FoundersEmerald",
  diamond: "Diamond",
  f_diamond: "FoundersDiamond",
  exec_diamond: "ExecutiveDiamond",
  g_exec_diamond: "GARExecutiveDiamond",
  f_exec_diamond: "FoundersExecutiveDiamond",
  g_f_exec_diamond: "GARFoundersExecutiveDiamond",
  double_diamond: "DoubleDiamond",
  g_double_diamond: "GARDoubleDiamond",
  f_double_diamond: "FoundersDoubleDiamond",
  g_f_double_diamond: "GARFoundersDoubleDiamond",
  triple_diamond: "TripleDiamond",
  g_triple_diamond: "GARTripleDiamond",
  f_triple_diamond: "FoundersTripleDiamond",
  g_f_triple_diamond: "GARFoundersTripleDiamond",
  crown: "Crown",
  g_crown: "GARCrown",
  f_crown: "FoundersCrown",
  g_f_crown: "GARFoundersCrown",
  crown_ambassador: "CrownAmbassador",
  g_crown_ambassador: "GARCrownAmbassador",
  f_crown_ambassador: "FoundersCrownAmbassador",
  g_f_crown_ambassador: "GARFoundersCrownAmbassador",
};

/** The current code for a rank code an App sent in: an old code becomes its official code; anything else is unchanged. */
export function currentRankCode(code: string): string {
  return Object.prototype.hasOwnProperty.call(LEGACY_RANK_CODES, code) ? (LEGACY_RANK_CODES[code] as string) : code;
}
