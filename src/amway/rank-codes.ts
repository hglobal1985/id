// Rank codes (杜杜龍 2026-12-08, ADR 0047): each rank's code is its official English name with "_" between the words
// (Founders_Platinum), the way the back office shows it; the front end shows the same name with spaces (Founders Platinum),
// given out as label_en. Ranks without an official name use Percent_<n>; the 全球獎銜 versions put GAR in front.
// Codes used before stay accepted wherever a rank code is sent in, so an App that still holds one keeps working:
// the first codes (r15b, f_platinum, g_exec_diamond, ...) and the ones without "_" (FoundersPlatinum, handoff 2026-12-09.10).
// The central system only ever answers with the current codes.

/** [first code, current code] in ladder order (none excluded). Migrations 0047/0048 rename stored values with this list. */
export const RANK_CODE_HISTORY: ReadonlyArray<readonly [string, string]> = [
  ["r03", "Percent_3"],
  ["r06", "Percent_6"],
  ["r09", "Percent_9"],
  ["r12", "Percent_12"],
  ["r12a", "Percent_12_Basic"],
  ["r15", "Percent_15"],
  ["r15b", "Bronze"],
  ["r18", "Percent_18"],
  ["r21", "Percent_21"],
  ["silver", "Silver_Producer"],
  ["gold", "Gold_Producer"],
  ["platinum", "Platinum"],
  ["ruby", "Ruby"],
  ["f_platinum", "Founders_Platinum"],
  ["f_ruby", "Founders_Ruby"],
  ["pearl", "Pearl"],
  ["sapphire", "Sapphire"],
  ["f_sapphire", "Founders_Sapphire"],
  ["emerald", "Emerald"],
  ["f_emerald", "Founders_Emerald"],
  ["diamond", "Diamond"],
  ["f_diamond", "Founders_Diamond"],
  ["exec_diamond", "Executive_Diamond"],
  ["g_exec_diamond", "GAR_Executive_Diamond"],
  ["f_exec_diamond", "Founders_Executive_Diamond"],
  ["g_f_exec_diamond", "GAR_Founders_Executive_Diamond"],
  ["double_diamond", "Double_Diamond"],
  ["g_double_diamond", "GAR_Double_Diamond"],
  ["f_double_diamond", "Founders_Double_Diamond"],
  ["g_f_double_diamond", "GAR_Founders_Double_Diamond"],
  ["triple_diamond", "Triple_Diamond"],
  ["g_triple_diamond", "GAR_Triple_Diamond"],
  ["f_triple_diamond", "Founders_Triple_Diamond"],
  ["g_f_triple_diamond", "GAR_Founders_Triple_Diamond"],
  ["crown", "Crown"],
  ["g_crown", "GAR_Crown"],
  ["f_crown", "Founders_Crown"],
  ["g_f_crown", "GAR_Founders_Crown"],
  ["crown_ambassador", "Crown_Ambassador"],
  ["g_crown_ambassador", "GAR_Crown_Ambassador"],
  ["f_crown_ambassador", "Founders_Crown_Ambassador"],
  ["g_f_crown_ambassador", "GAR_Founders_Crown_Ambassador"],
];

/** Every earlier code → current code. */
export const LEGACY_RANK_CODES: ReadonlyMap<string, string> = new Map(
  RANK_CODE_HISTORY.flatMap(([first, code]) => {
    const joined = code.replace(/_/g, "");
    return joined === code ? [[first, code] as const] : [[first, code] as const, [joined, code] as const];
  }),
);

/** The current code for a rank code an App sent in: an earlier code becomes the current one; anything else is unchanged. */
export function currentRankCode(code: string): string {
  return LEGACY_RANK_CODES.get(code) ?? code;
}

/** The English name the front end shows: the code with spaces (Founders Platinum); Percent_12_Basic → "12% Basic". null for none. */
export function rankEnglishName(code: string): string | null {
  if (!code || code === "none") return null;
  const p = /^Percent_(\d+)((?:_\w+)?)$/.exec(code);
  if (p) return `${p[1]}%${(p[2] ?? "").replace(/_/g, " ")}`;
  return code.replace(/_/g, " ");
}
