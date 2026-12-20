-- 一個會員可以有多種登入方式（Google、LINE、Apple；杜杜龍 2026-12-20，ADR 0068）。
-- 一列＝一個登入方式的帳號（provider＋subject）掛在哪一位會員底下。members.google_sub 保留不動（舊程式與備份照用），
-- 用 LINE／Apple 建立的新會員在那一欄放「line:<userId>」這類代號（不是 Google 帳號）。
CREATE TABLE member_identities (
  provider       TEXT NOT NULL CHECK (provider IN ('google', 'line', 'apple')),
  subject        TEXT NOT NULL,                -- 登入方式給的使用者代號（Google sub、LINE userId、Apple sub）
  member_id      TEXT NOT NULL REFERENCES members(id),
  email          TEXT,                         -- 登入方式提供的信箱（小寫）；Apple 代轉信箱也存，但 private_email = 1
  email_verified INTEGER NOT NULL DEFAULT 0,
  private_email  INTEGER NOT NULL DEFAULT 0,   -- 1 = Apple「隱藏我的電子郵件」代轉信箱：不當聯絡信箱、不拿來比對同一個人
  linked_at      TEXT NOT NULL,
  last_login_at  TEXT,
  PRIMARY KEY (provider, subject)
);
CREATE INDEX idx_member_identities_member ON member_identities (member_id);
CREATE INDEX idx_member_identities_email ON member_identities (email) WHERE email IS NOT NULL;

-- 現有會員的 Google 登入搬一份進來（已刪除的帳號不搬）。
INSERT INTO member_identities (provider, subject, member_id, email, email_verified, private_email, linked_at, last_login_at)
SELECT 'google', google_sub, id, lower(google_email), google_email_verified, 0, created_at, last_login_at
FROM members WHERE status != 'deleted' AND google_sub NOT LIKE 'deleted:%';

-- 帳號合併紀錄（誰、何時、把誰併進誰；ADR 0068）。
CREATE TABLE member_merges (
  id          TEXT PRIMARY KEY,
  kept        TEXT NOT NULL,
  dropped     TEXT NOT NULL,
  merged_by   TEXT NOT NULL,
  takes       TEXT NOT NULL DEFAULT '{}',      -- 哪些欄位改用被併掉那一邊（只記欄位代碼，不記值）
  created_at  TEXT NOT NULL,
  created_epoch INTEGER NOT NULL
);
CREATE INDEX idx_member_merges_epoch ON member_merges (created_epoch);
CREATE INDEX idx_member_merges_dropped ON member_merges (dropped);
