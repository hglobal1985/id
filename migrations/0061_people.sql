-- 非會員人名簿（杜杜龍 2026-12-11，ADR 0058；取代已取消的 guest_profiles，ADR 0053）：
-- 還沒註冊會員的人（上台者、上手、配偶…）全生態系共用一份，存在中央。欄位和會員基本資料同一套（每個欄位都可以空白）。
-- 一個人有一個正式名字（display_name）和多個「其他寫法」（aliases），例如「史丹利」「Stanley」；名字與其他寫法在整份人名簿裡不可重複。
-- 註冊成會員後由超級管理員綁定（merged_into），之後只留名字與 merged_into，其餘個資清掉；刪除＝真的刪掉。
CREATE TABLE people (
  id                  TEXT PRIMARY KEY,           -- person_id（UUIDv7）
  display_name        TEXT NOT NULL,
  aliases             TEXT NOT NULL DEFAULT '[]', -- JSON 字串陣列：其他寫法
  legal_name          TEXT,
  job_title           TEXT,                       -- JSON 字串陣列（職稱可以多個）
  rank                TEXT,                       -- 獎銜代碼（field-definitions 的 rank 選項）
  education_system    TEXT,
  education_center    TEXT,                       -- 中央詞庫的中心名稱，或「無」
  upline_platinum     TEXT,
  upline_diamond      TEXT,
  after_meeting_group TEXT,
  join_date           TEXT,                       -- YYYY 或 YYYY-MM-DD
  non_amway           INTEGER NOT NULL DEFAULT 0, -- 1 = 非 Amway 會員
  merged_into         TEXT,                       -- 綁定的會員 member_id；沒有就是 NULL
  source_app          TEXT,                       -- 最先建立這一筆的 App（中央後台建立是 NULL）
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);
CREATE INDEX people_name ON people (display_name);
-- 名字比對鍵（NFKC、去頭尾空白、合併空白、小寫）：name＝正式名字、alias＝其他寫法。一個鍵只屬於一個人。
CREATE TABLE people_keys (
  key       TEXT PRIMARY KEY,
  person_id TEXT NOT NULL,
  kind      TEXT NOT NULL CHECK (kind IN ('name', 'alias'))
);
CREATE INDEX people_keys_person ON people_keys (person_id);
-- 夫妻名單上沒註冊的那一位，連到人名簿的哪一個人（改名、獎銜跟著人名簿）。
ALTER TABLE couples ADD COLUMN a_person_id TEXT;
ALTER TABLE couples ADD COLUMN b_person_id TEXT;
