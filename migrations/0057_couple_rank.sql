-- 夫妻獎銜同步（杜杜龍 2026-12-11，ADR 0055）：一對夫妻的獎銜永遠一樣。
-- couples.rank＝這對夫妻的獎銜代碼（配偶還沒註冊時記在這裡，之後連到會員時自動帶入）。
ALTER TABLE couples ADD COLUMN rank TEXT;
-- 審核申請的結案原因：配偶的申請先通過、這件自動結案時是 couple_synced（已同步）。
ALTER TABLE amway_review_requests ADD COLUMN close_reason TEXT;
