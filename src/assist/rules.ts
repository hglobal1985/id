// 會員資料協助窗口的規則（框架無關，附單元測試）。杜杜龍 2026-12-08。
// 群組比對用文字：前後空白、大小寫、全形／半形視為相同（normTerm）；另有「合併別名」把多種寫法併成一組。
import { normTerm } from "../vocab/terms";

/** 四種群組：中心、上手鑽石、上手白金、會後會小組白金領導人。 */
export const GROUP_TYPES = ["center", "upline_diamond", "upline_platinum", "after_meeting_group"] as const;
export type GroupType = (typeof GROUP_TYPES)[number];
/** 窗口範圍的種類：四種群組，或個別會員。 */
export const SCOPE_TYPES = [...GROUP_TYPES, "member"] as const;
export type ScopeType = (typeof SCOPE_TYPES)[number];

/** 每種群組是看會員的哪個 Amway 欄位。 */
export const GROUP_FIELD: Readonly<Record<GroupType, string>> = {
  center: "education_center",
  upline_diamond: "upline_diamond",
  upline_platinum: "upline_platinum",
  after_meeting_group: "after_meeting_group",
};

/** 窗口可以代改的欄位（其餘如本名、會員編號、聯絡資料、Amway 開關、刪除帳號一律不行）。 */
export const ASSIST_FIELDS = ["rank", "job_title", "education_system", "education_center", "upline_platinum", "upline_diamond", "after_meeting_group", "join_date", "legal_name"] as const;
export type AssistField = (typeof ASSIST_FIELDS)[number];

export const isGroupType = (v: unknown): v is GroupType => typeof v === "string" && (GROUP_TYPES as readonly string[]).includes(v);
export const isScopeType = (v: unknown): v is ScopeType => typeof v === "string" && (SCOPE_TYPES as readonly string[]).includes(v);

/** 不算群組的特殊值（會員選了「無」或「不固定」）。 */
const NOT_GROUPS = new Set(["無", "不固定"]);

export interface Canon {
  norm: string;
  label: string;
}
/** from_norm → 合併後的組（已攤平：目標本身不會再是別名）。 */
export type AliasMap = Map<string, Canon>;

/** 一個欄位值屬於哪一組；空白、「無」、「不固定」不屬於任何組。 */
export function groupKey(raw: unknown, aliases: AliasMap): Canon | null {
  if (typeof raw !== "string") return null;
  const label = raw.normalize("NFC").trim();
  const norm = normTerm(label);
  if (!norm || NOT_GROUPS.has(norm)) return null;
  return aliases.get(norm) ?? { norm, label };
}

/** 窗口範圍的值轉成比對用的組代號（套用合併別名）。 */
export function scopeNorm(value: string, aliases: AliasMap): string {
  const norm = normTerm(value);
  return aliases.get(norm)?.norm ?? norm;
}

export interface AliasChange {
  from_norm: string;
  to_norm: string;
  to_label: string;
}

/**
 * 合併別名：把 from 的各種寫法併進 to。會先把 to 本身套用既有的別名，並把原本指向某個 from 的別名改指向新的目標（保持攤平）。
 * 回傳要寫入的別名；寫法相同或已在同一組的略過。
 */
export function planAlias(existing: AliasMap, from: readonly string[], to: string): AliasChange[] {
  const toLabel = to.normalize("NFC").trim();
  const target = existing.get(normTerm(toLabel)) ?? { norm: normTerm(toLabel), label: toLabel };
  if (!target.norm) return [];
  const out = new Map<string, AliasChange>();
  for (const f of from) {
    const fn = normTerm(f);
    if (!fn || fn === target.norm || existing.get(fn)?.norm === target.norm) continue;
    out.set(fn, { from_norm: fn, to_norm: target.norm, to_label: target.label });
    // 已經併進 fn 的寫法，一起改併進新的目標。
    for (const [k, v] of existing) if (v.norm === fn) out.set(k, { from_norm: k, to_norm: target.norm, to_label: target.label });
  }
  return [...out.values()];
}

/** 一個會員（或窗口範圍）是否落在某個窗口範圍內。 */
export interface MemberKeys {
  id: string;
  groups: Partial<Record<GroupType, string>>;
}
export interface ScopeRef {
  type: ScopeType;
  /** 群組：組代號（norm，已套用別名）；member：會員 ID。 */
  norm: string;
}
export function scopeCovers(scope: ScopeRef, m: MemberKeys): boolean {
  if (scope.type === "member") return scope.norm === m.id;
  return m.groups[scope.type] === scope.norm;
}
