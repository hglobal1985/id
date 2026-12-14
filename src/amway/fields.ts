// Amway area field rules (framework-free). Field keys follow the integration instruction pack, section 4.
// `amway_id` is not here: it was merged into the member number field (section 4B).
// The rank ladder lives in the database (a fixed 33-step ladder). The training system, the regional education center
// and the upline fields are free text with suggestion vocabularies (src/vocab); the education-system terms marked
// H-Global1985 by the administrator unlock eligibility (choosing 寰宇 alone passes at once); a member who is 寰宇 and also
// fills in a regional center has the center and the rank reviewed, and only for those members does the center field offer
// its own vocabulary.

import { currentRankCode } from "./rank-codes";
import { normTerm } from "../vocab/terms";
import { isValidIsoDate } from "../profile/definitions";

export const HGLOBAL = "hglobal";

/**
 * Words that mean a 寰宇 center, not a training system of its own (杜杜龍 2026-11-24). A custom training system whose text contains one
 * of them is refused (422 use_hglobal_center): the member should choose 寰宇 as the system and the center from the list.
 * Kept here once; apps read it from the field definition (education_system.hglobal_center_words) and never hard-code it.
 */
export const HGLOBAL_CENTER_WORDS: readonly string[] = ["飛登", "蓁分享", "有賢社", "聚冠"];
/** The first center word contained in `text` (case does not matter), or null. */
export function hglobalCenterWordIn(text: string): string | null {
  const t = text.normalize("NFC").toLowerCase();
  return HGLOBAL_CENTER_WORDS.find((w) => t.includes(w.toLowerCase())) ?? null;
}
/** The reminder shown to the member; `{word}` is replaced by the word that matched. */
export const HGLOBAL_CENTER_MESSAGE = "「{word}」屬於寰宇系統：請把「系統」改選「寰宇」，再從「中心」切換選擇。";
export const hglobalCenterMessage = (word: string) => HGLOBAL_CENTER_MESSAGE.replace("{word}", word);
export const OTHER = "other";

export type AmwayFieldType = "select" | "select_or_custom" | "text" | "date" | "boolean";
export type ReviewStatus = "pending" | "approved" | "rejected" | "not_required";

export interface AmwayFieldDef {
  key: string;
  order: number;
  label: string;
  help?: string;
  type: AmwayFieldType;
  max_length?: number;
  /** "hglobal_only": shown only when education_system is hglobal. */
  visible_when: { field: "education_system"; equals: typeof HGLOBAL } | null;
  /** How review is decided; the central system decides, apps only show `status`. */
  review: "when_hglobal_center" | "never";
  /** Vocabulary of related words offered while typing (free typing is always allowed). */
  suggest?: string;
  /** The suggestions apply only while the member's training system means H-Global1985 (otherwise plain free text). */
  suggest_when_hglobal?: boolean;
  /** Never shown to other members (no visibility switch, not on the public page). */
  private_only?: boolean;
}

export const AMWAY_FIELDS: AmwayFieldDef[] = [
  { key: "rank", order: 10, label: "獎銜", type: "select", visible_when: null, review: "when_hglobal_center" },
  { key: "education_system", order: 20, label: "直銷商培訓系統", type: "text", max_length: 50, visible_when: null, review: "never", suggest: "education_system" },
  { key: "education_center", order: 30, label: "地區教育中心", type: "text", max_length: 50, visible_when: null, review: "when_hglobal_center", suggest: "education_center", suggest_when_hglobal: true },
  { key: "referrer", order: 40, label: "推薦人", type: "text", max_length: 50, visible_when: null, review: "never" },
  { key: "upline_crown_ambassador", order: 50, label: "皇冠大使", type: "text", max_length: 50, visible_when: null, review: "never", suggest: "upline_crown_ambassador" },
  { key: "upline_diamond", order: 60, label: "上手鑽石", type: "text", max_length: 50, visible_when: null, review: "never", suggest: "upline_diamond" },
  { key: "upline_platinum", order: 70, label: "上手白金", type: "text", max_length: 50, visible_when: null, review: "never", suggest: "upline_platinum" },
  // 會後會小組白金領導人 (杜杜龍 2026-12-08, renamed 2026-12-09; the key stays after_meeting_group): free text with related words like 上手白金, no review,
  // Its related words are the 上手白金 pool (杜杜龍 2026-12-07: no pool of its own; what is typed here joins 上手白金).
  // starts public, required (no value = "missing"); 無 and 不固定 are the two special values; the screen starts it from the 上手白金 value.
  { key: "after_meeting_group", order: 75, label: "會後會小組白金領導人", help: "預設同上手白金；沒有請勾「無」，不固定請勾「不固定」。", type: "text", max_length: 50, visible_when: null, review: "never", suggest: "upline_platinum" },
  // 加入日期 (杜杜龍 2026-12-07): a full date as "YYYY-MM-DD"; the screen picks year, month and day in three separate drop-downs. Not reviewed; starts hidden.
  { key: "join_date", order: 80, label: "加入日期", help: "年、月、日要一起選齊才能儲存。", type: "date", visible_when: null, review: "never" },
  // 如何得知此 App？ (杜杜龍 2026-12-14, ADR 0062): one choice (options in amway_options, migration 0062) and, for 朋友介紹 / Line群組,
  // a free text of who / which group with related words (two pools). Never reviewed, never shown to other members; one copy for the whole ecosystem.
  { key: "app_referral", order: 90, label: "如何得知此 App？", type: "select", visible_when: null, review: "never", private_only: true },
  { key: "app_referral_detail", order: 91, label: "如何得知此 App：補充說明", type: "text", max_length: 50, visible_when: null, review: "never", private_only: true },
  // 安麗新朋友 (杜杜龍 2026-12-14, ADR 0062): a tick (screens show it as a checkbox under 非安麗會員, not as a field row). While on, only 加入日期, 上手白金, 上手鑽石, 系統, 中心 and 如何得知此 App are asked for;
  // the other fields are hidden on the screens (saved values stay). Off whenever 非安麗會員 is ticked.
  { key: "amway_newcomer", order: 95, label: "安麗新朋友", help: "剛接觸安麗的新朋友請勾選：只需要填加入年份、上手白金、上手鑽石、系統、中心與如何得知此 App；不知道的可以勾「不知道」。", type: "boolean", visible_when: null, review: "never", private_only: true },
];

/** app_referral choices that take a detail text: the question shown and the vocabulary of related words. */
export const REFERRAL_DETAIL: Readonly<Record<string, { label: string; pool: "app_referral_friend" | "app_referral_line_group" }>> = {
  friend: { label: "哪一位朋友介紹？", pool: "app_referral_friend" },
  line_group: { label: "哪一個line群組看到？", pool: "app_referral_line_group" },
};
/** While 安麗新朋友 is on, only these fields are asked for and shown (杜杜龍 2026-12-14). */
export const NEWCOMER_FIELDS: readonly string[] = ["join_date", "upline_platinum", "upline_diamond", "education_system", "education_center", "app_referral"];
/** The fields that take the special value 不知道. */
export const UNKNOWN_FIELDS: readonly string[] = ["upline_platinum", "upline_diamond", "education_system", "education_center"];

/** The fields the head office may change for a member directly (treated as approved): 獎銜, 系統, 中心. */
export const REVIEWER_ADJUSTABLE = ["rank", "education_system", "education_center"];

export const AMWAY_KEYS = AMWAY_FIELDS.map((f) => f.key);
const BY_KEY = new Map(AMWAY_FIELDS.map((f) => [f.key, f]));
export function getAmwayField(key: string): AmwayFieldDef | undefined {
  return BY_KEY.get(key);
}

export interface Option {
  value: string;
  label: string;
}

export type AmwayValue = string | boolean | { option: string; custom_text: string | null } | null;
export type Check = { ok: true; value: AmwayValue } | { ok: false; reason: string; message: string };

// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL = /[\u0000-\u001F\u007F\u2028\u2029]/;

function cleanText(raw: string, max: number): { ok: true; text: string } | { ok: false; reason: string; message: string } {
  const t = raw.normalize("NFC").trim();
  if (CONTROL.test(t)) return { ok: false, reason: "invalid_characters", message: "含有不允許的字元" };
  if ([...t].length > max) return { ok: false, reason: "too_long", message: `最多 ${max} 字` };
  return { ok: true, text: t };
}

/** Validates a value against the field type and its current option list. `null` clears the field. */
export function validateAmwayValue(def: AmwayFieldDef, raw: unknown, options: Option[], today: Date = new Date()): Check {
  if (raw === null || raw === "") return { ok: true, value: def.type === "boolean" ? false : null };
  const has = (v: string) => options.some((o) => o.value === v);
  switch (def.type) {
    case "boolean": {
      if (typeof raw !== "boolean") return { ok: false, reason: "type", message: "格式不正確" };
      return { ok: true, value: raw };
    }
    case "text": {
      if (typeof raw !== "string") return { ok: false, reason: "type", message: "格式不正確" };
      const t = cleanText(raw, def.max_length ?? 50);
      if (!t.ok) return t;
      if (def.key === "education_system") {
        const w = hglobalCenterWordIn(t.text);
        if (w) return { ok: false, reason: "use_hglobal_center", message: hglobalCenterMessage(w) };
      }
      return { ok: true, value: t.text || null };
    }
    case "date": {
      if (typeof raw !== "string") return { ok: false, reason: "type", message: "格式不正確" };
      const t = raw.trim();
      if (!isValidIsoDate(t, today)) return { ok: false, reason: "format", message: "日期不正確：年、月、日要選齊，而且不能是未來的日期" };
      return { ok: true, value: t };
    }
    case "select": {
      if (typeof raw !== "string") return { ok: false, reason: "type", message: "格式不正確" };
      // A rank sent with its old code (before 0047) is stored under its official code.
      const v = def.key === "rank" ? currentRankCode(raw) : raw;
      if (!has(v)) return { ok: false, reason: "not_an_option", message: "請從選項中選擇" };
      return { ok: true, value: v };
    }
    case "select_or_custom": {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reason: "type", message: "格式不正確" };
      const { option, custom_text } = raw as Record<string, unknown>;
      if (typeof option !== "string") return { ok: false, reason: "type", message: "格式不正確" };
      if (option === OTHER) {
        if (typeof custom_text !== "string") return { ok: false, reason: "custom_text_required", message: "請填寫內容" };
        const t = cleanText(custom_text, def.max_length ?? 50);
        if (!t.ok) return t;
        if (!t.text) return { ok: false, reason: "custom_text_required", message: "請填寫內容" };
        return { ok: true, value: { option: OTHER, custom_text: t.text } };
      }
      if (!has(option)) return { ok: false, reason: "not_an_option", message: "請從選項中選擇" };
      return { ok: true, value: { option, custom_text: null } };
    }
  }
}

export function optionOf(v: AmwayValue): string | null {
  if (v === null || typeof v === "boolean") return null;
  return typeof v === "string" ? v : v.option;
}

/**
 * Which training system a value means: "hglobal" when its text is one of the terms the administrator marked as
 * H-Global1985, otherwise the text itself (or null). `hglobalNorms` holds the normalized spellings of those terms.
 */
export function systemKey(v: AmwayValue, hglobalNorms: ReadonlySet<string>): string | null {
  const text = optionOf(v);
  if (text === null) return null;
  return hglobalNorms.has(normTerm(text)) ? HGLOBAL : text;
}

/** What the review rule needs to know about the member: the training system (effective / pending) and whether a regional center is filled in. */
/** "無": the member has no training system / regional center. Counts as filled in, but is not a real center (never reviewed, no badge). */
export const NONE_TERM = "無";
/** The two special values of 會後會小組白金領導人 (besides 無): they are choices, not related words. */
export const NOT_FIXED_TERM = "不固定";
export const isNotFixed = (v: unknown): boolean => typeof v === "string" && v.trim() === NOT_FIXED_TERM;

export function isNone(v: unknown): boolean {
  return typeof v === "string" && v.trim() === NONE_TERM;
}
/** "不知道" (杜杜龍 2026-12-14): the member does not know yet (上手白金, 上手鑽石, 系統, 中心). Like 無 it counts as filled in, is never a related word and never a real center. */
export const UNKNOWN_TERM = "不知道";
export const isUnknown = (v: unknown): boolean => typeof v === "string" && v.trim() === UNKNOWN_TERM;
/** 無 or 不知道: filled in, but not a real name / system / center. */
export const isPlaceholder = (v: unknown): boolean => isNone(v) || isUnknown(v);

export interface ReviewContext {
  system: { effective: string | null; pending: string | null };
  /** A regional center is saved or waiting for review (the value being written counts). */
  hasCenter: boolean;
}

/**
 * Whether a new value needs review. The training system itself never does: choosing 寰宇 alone passes at once. The rank is
 * reviewed in every case; the center is reviewed while the member is 寰宇. Who reviews is decided by the request's center
 * (see reviewRecipients): a real center of a 寰宇 member → that center's reviewers, otherwise head office only.
 */
export function needsReview(def: AmwayFieldDef, value: AmwayValue, ctx: ReviewContext): boolean {
  if (def.review === "never" || value === null) return false;
  const isHglobal = ctx.system.effective === HGLOBAL || ctx.system.pending === HGLOBAL;
  // 杜杜龍 2026-11-24: a new rank is always reviewed (except 無). With 寰宇 and a real center the reviewers of that center decide;
  // with no real center, or any other training system (incl. none/其他), only the head-office secretaries and super admins do.
  // A center is reviewed only while the member is 寰宇: a real center by that center's reviewers, an explicit 無 by head office.
  if (def.key === "education_center") return isHglobal && !isUnknown(value); // 不知道 is never reviewed
  if (def.key === "rank") return !isNone(value) && value !== "none";
  return false;
}

export function sameValue(a: AmwayValue, b: AmwayValue): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Which of the three Amway fields still have to be filled in (杜杜龍 2026-11-23). One rule for the server (`missing` in GET /v1/me/amway)
 * and the member center's screen (which mirrors it live): nothing is required while 我是Amway會員 is off; the rank and the training
 * system are required once it is on (無 counts as filled in); the regional center is required only while the system is 寰宇 and no
 * center (or 無) is chosen yet. With any other system, or none yet, the center is 無 automatically and is never asked for.
 */
export function amwayMissing(s: {
  enabled: boolean;
  rank: boolean;
  system: boolean;
  hglobal: boolean;
  center: boolean;
  meetingGroup: boolean;
  /** 安麗新朋友 (杜杜龍 2026-12-14): only join_date, upline_platinum, upline_diamond, education_system, education_center and app_referral are asked for. */
  newcomer?: { joinDate: boolean; platinum: boolean; diamond: boolean; referral: boolean; systemUnknown: boolean };
}): string[] {
  if (!s.enabled) return [];
  const out: string[] = [];
  if (s.newcomer) {
    const n = s.newcomer;
    if (!s.system) out.push("education_system");
    // The center is asked for while the system is 寰宇 or 不知道; with any other system it is 無 automatically.
    if (s.system && (s.hglobal || n.systemUnknown) && !s.center) out.push("education_center");
    if (!n.diamond) out.push("upline_diamond");
    if (!n.platinum) out.push("upline_platinum");
    if (!n.joinDate) out.push("join_date");
    if (!n.referral) out.push("app_referral");
    return out;
  }
  if (!s.rank) out.push("rank");
  if (!s.system) out.push("education_system");
  if (s.system && s.hglobal && !s.center) out.push("education_center");
  if (!s.meetingGroup) out.push("after_meeting_group");
  return out;
}
