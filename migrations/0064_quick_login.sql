-- 同一部裝置只登入一次（杜杜龍 2026-12-15，ADR 0065）。
-- login_transfers：一次性登入通行證。已登入的網頁替「安裝到主畫面的 App／另一個瀏覽器」準備，用一次就失效；只存雜湊。
CREATE TABLE login_transfers (
  code_hash     TEXT PRIMARY KEY,
  member_id     TEXT NOT NULL REFERENCES members(id),
  app_id        TEXT NOT NULL,
  purpose       TEXT NOT NULL,            -- install（裝到主畫面，24 小時內有效）／switch（換瀏覽器，10 分鐘內有效）
  expires_epoch INTEGER NOT NULL,
  used_epoch    INTEGER,
  created_at    TEXT NOT NULL
);
CREATE INDEX idx_login_transfers_member ON login_transfers (member_id);

-- member_passkeys：會員的通行金鑰（Face ID／指紋／裝置解鎖）。和後台管理員的 passkeys 分開：這裡的網域是整個生態系共用的上層網域，
-- 同一把金鑰在同一部裝置的每個瀏覽器、主畫面 App、每一款 App 的網頁版都能用。只存公鑰。
CREATE TABLE member_passkeys (
  id            TEXT PRIMARY KEY,
  member_id     TEXT NOT NULL REFERENCES members(id),
  credential_id TEXT NOT NULL UNIQUE,     -- base64url
  public_key    TEXT NOT NULL,            -- SPKI DER，base64url
  alg           INTEGER NOT NULL,
  sign_count    INTEGER NOT NULL DEFAULT 0,
  name          TEXT NOT NULL DEFAULT '',
  app_id        TEXT,                     -- 在哪一款 App 建立的
  created_at    TEXT NOT NULL,
  last_used_at  TEXT
);
CREATE INDEX idx_member_passkeys_member ON member_passkeys (member_id);
