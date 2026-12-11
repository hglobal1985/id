-- 夫妻獎銜「共用」或「各自維持」（杜杜龍 2026-12-11，ADR 0057）。
-- couples.rank_mode：shared＝兩人共用一個獎銜（原本的做法，預設）；separate＝各自維持自己的獎銜，名字後面加括弧顯示（獎銜）。
-- a_rank／b_rank：各自維持時，還沒註冊的那一位的獎銜代碼（已註冊的人用他自己的獎銜）。
ALTER TABLE couples ADD COLUMN rank_mode TEXT NOT NULL DEFAULT 'shared' CHECK (rank_mode IN ('shared', 'separate'));
ALTER TABLE couples ADD COLUMN a_rank TEXT;
ALTER TABLE couples ADD COLUMN b_rank TEXT;
-- 相同會員編號綁定配偶時，會員選的獎銜方式（夫妻名單上那一筆跟著同一個值）。
ALTER TABLE spouse_bindings ADD COLUMN rank_mode TEXT NOT NULL DEFAULT 'shared' CHECK (rank_mode IN ('shared', 'separate'));
