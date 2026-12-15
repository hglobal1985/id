-- 會員編號新規則（杜杜龍 2026-12-15，ADR 0063）：安麗會員消費者可以勾「不知道編號」，改用系統自動編號。
-- number_unknown = 1 只對安麗會員消費者有意義；換成其他身分或自己輸入編號時歸零。
ALTER TABLE members ADD COLUMN number_unknown INTEGER NOT NULL DEFAULT 0;
