-- 非會員人物資料（杜杜龍 2026-12-11，串接指令 2026-12-11.1）：App 的上台者（分享人）很多還不是中央會員，
-- 超級管理員替他們代填基本資料。依資料正本規則，Amway 相關資料（獎銜、上手白金、上手鑽石、會後會小組、系統、中心…）由中央保存，不存在各 App。
-- 每款 App 各自一份（app_id），同一款 App 裡的 display_name 不可重複（name_key＝NFKC、去頭尾空白、連續空白變一個、小寫）。
-- 綁定成會員（merge）後只留 display_name 與 merged_into，其餘個資清掉；刪除＝真的刪掉這一列。
CREATE TABLE guest_profiles (
  id                  TEXT PRIMARY KEY,           -- guest_profile_id（UUIDv7）
  app_id              TEXT NOT NULL,
  display_name        TEXT NOT NULL,
  name_key            TEXT NOT NULL,              -- 比對重複用的正規化名字
  legal_name          TEXT,
  job_title           TEXT,                       -- JSON 字串陣列
  rank                TEXT,                       -- 獎銜代碼（field-definitions 的 rank 選項）
  education_system    TEXT,
  education_center    TEXT,                       -- 中央詞庫的中心名稱，或「無」
  upline_platinum     TEXT,
  upline_diamond      TEXT,
  after_meeting_group TEXT,
  join_date           TEXT,                       -- YYYY 或 YYYY-MM-DD
  non_amway           INTEGER NOT NULL DEFAULT 0, -- 1 = 非 Amway 會員
  merged_into         TEXT,                       -- 綁定的會員 member_id；沒有就是 NULL
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  UNIQUE (app_id, name_key)
);
CREATE INDEX guest_profiles_app ON guest_profiles (app_id, display_name);
