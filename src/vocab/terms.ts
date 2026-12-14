// Suggestion vocabularies (framework-free). Free-text fields remember what members typed and offer it back as
// related words; administrators curate each pool. Pools shared by several fields use one vocabulary.

export interface PoolInfo {
  label: string;
  /** Profile field keys feeding this pool. */
  profileFields: readonly string[];
  /** Amway field keys feeding this pool. */
  amwayFields: readonly string[];
}

export const POOLS = {
  occupation: { label: "行業類別", profileFields: ["occupation"], amwayFields: [] },
  organization: { label: "公司／單位", profileFields: ["organization"], amwayFields: [] },
  job_title: { label: "頭銜", profileFields: ["job_title"], amwayFields: [] },
  interests: { label: "興趣與專長", profileFields: ["interests"], amwayFields: [] },
  school: { label: "學校名稱（大學、碩士、博士共用）", profileFields: ["university", "grad_school", "phd_school"], amwayFields: [] },
  dept: { label: "系所名稱（大學、碩士、博士共用）", profileFields: ["university_dept", "grad_dept", "phd_dept"], amwayFields: [] },
  education_system: { label: "直銷商培訓系統", profileFields: [], amwayFields: ["education_system"] },
  education_center: { label: "地區教育中心（直銷商培訓系統為寰宇時的專屬關聯詞）", profileFields: [], amwayFields: ["education_center"] },
  upline_diamond: { label: "上手鑽石", profileFields: [], amwayFields: ["upline_diamond"] },
  // 會後會小組白金領導人 has no pool of its own (杜杜龍 2026-12-07): what members type there joins 上手白金.
  upline_platinum: { label: "上手白金", profileFields: [], amwayFields: ["upline_platinum", "after_meeting_group"] },
  upline_crown_ambassador: { label: "皇冠大使", profileFields: [], amwayFields: ["upline_crown_ambassador"] },
  // 如何得知此 App？ (杜杜龍 2026-12-14): who introduced the member / which LINE group. Both feed the one text field app_referral_detail.
  app_referral_friend: { label: "如何得知此 App：哪一位朋友介紹", profileFields: [], amwayFields: ["app_referral_detail"] },
  app_referral_line_group: { label: "如何得知此 App：哪一個 Line 群組", profileFields: [], amwayFields: ["app_referral_detail"] },
} as const satisfies Record<string, PoolInfo>;

export type PoolKey = keyof typeof POOLS;
export const POOL_KEYS = Object.keys(POOLS) as PoolKey[];
export const isPool = (v: unknown): v is PoolKey => typeof v === "string" && (POOL_KEYS as string[]).includes(v);

/** Former pool names Apps may still ask for: 會後會小組白金領導人 now uses the 上手白金 words. */
const POOL_ALIASES: Readonly<Record<string, PoolKey>> = { after_meeting_group: "upline_platinum" };
/** The pool a name means (a current pool or a former one), or null. */
export const resolvePool = (v: unknown): PoolKey | null => (isPool(v) ? v : typeof v === "string" ? (POOL_ALIASES[v] ?? null) : null);

/**
 * The upline name pools from low to high (杜杜龍 2026-12-07): one name lives only in the HIGHEST pool that has it, so the same
 * person is not listed twice. A lower field still offers the names of the higher pools (a diamond can be someone's 上手白金).
 */
export const UPLINE_LADDER: readonly PoolKey[] = ["upline_platinum", "upline_diamond", "upline_crown_ambassador"];
const ladderPlace = (pool: string) => UPLINE_LADDER.indexOf(pool as PoolKey);
/** The pools a field of `pool` offers words from: itself and, for an upline pool, every higher one. */
export function suggestionPools(pool: PoolKey): PoolKey[] {
  const i = ladderPlace(pool);
  return i < 0 ? [pool] : UPLINE_LADDER.slice(i);
}
/** The pools whose saved values follow an edit of a word in `pool`: itself and, for an upline pool, every lower one. */
export function followingPools(pool: PoolKey): PoolKey[] {
  const i = ladderPlace(pool);
  return i < 0 ? [pool] : UPLINE_LADDER.slice(0, i + 1);
}

/**
 * Which upline words must move up: a word found in several upline pools stays only in the highest one, and its uses are
 * added there. Returns one move per word that is in a lower pool.
 */
export function ladderMoves(rows: readonly { pool: string; norm: string; uses: number }[]): { norm: string; from: string; to: string; uses: number }[] {
  const top = new Map<string, string>();
  for (const r of rows) {
    const i = ladderPlace(r.pool);
    if (i < 0) continue;
    const cur = top.get(r.norm);
    if (cur === undefined || ladderPlace(cur) < i) top.set(r.norm, r.pool);
  }
  return rows.filter((r) => ladderPlace(r.pool) >= 0 && top.get(r.norm) !== r.pool).map((r) => ({ norm: r.norm, from: r.pool, to: top.get(r.norm)!, uses: r.uses }));
}

const FIELD_TO_POOL = new Map<string, PoolKey>();
for (const k of POOL_KEYS) for (const f of [...POOLS[k].profileFields, ...POOLS[k].amwayFields]) FIELD_TO_POOL.set(f, k);

/** The vocabulary a field draws suggestions from, or null (free text without suggestions). */
export function poolOfField(field: string): PoolKey | null {
  return FIELD_TO_POOL.get(field) ?? null;
}

export const TERM_MAX_LENGTH = 100;

/** Spelling used to compare terms: width-folded, trimmed, whitespace-collapsed, lower case. */
export function normTerm(s: string): string {
  return s.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * How well a term matches what was typed: the number of distinct typed characters that appear anywhere in the term
 * (any order, any position). 0 = no match. Typing "大學" finds every term containing 大 or 學, best matches first.
 */
export function matchScore(term: string, query: string): number {
  const t = normTerm(term);
  const seen = new Set<string>();
  let score = 0;
  for (const ch of normTerm(query)) {
    if (ch === " " || seen.has(ch)) continue;
    seen.add(ch);
    if (t.includes(ch)) score++;
  }
  return score;
}

/** Pools whose terms are kept in the administrator's own order (the sort order wins over how often a term was used). */
export const ORDERED_POOLS: readonly string[] = ["education_center", "occupation"];

/** Pools that are a closed list: members choose from it in a drop-down; what they could type never joins it. */
export const CLOSED_POOLS: readonly string[] = ["occupation"];

export function rankTerms<T extends { term: string; uses: number; sort_order?: number }>(terms: readonly T[], query: string, limit: number, ordered = false): T[] {
  const place = (t: T) => (t.sort_order && t.sort_order > 0 ? t.sort_order : 1e9);
  return terms
    .map((t) => ({ t, s: matchScore(t.term, query) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || (ordered ? place(a.t) - place(b.t) : 0) || b.t.uses - a.t.uses || a.t.term.localeCompare(b.t.term))
    .slice(0, limit)
    .map((x) => x.t);
}
