-- 「是不是寰宇的人」最近一次的判斷結果（杜杜龍 2026-12-15，ADR 0066）。
-- 只用來發現結果改變、送 member.profile_changed（fields 含 hglobal／identity）；App 讀結果一律用 members/lookup。
-- hglobal：1＝是寰宇、0＝確定不是、NULL＝資料不足；identity：business／consumer／non_amway。
CREATE TABLE IF NOT EXISTS member_hglobal (
  member_id TEXT PRIMARY KEY,
  hglobal INTEGER,
  identity TEXT NOT NULL,
  checked_at TEXT NOT NULL
);
