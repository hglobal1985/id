-- 非會員人物資料已取消（杜杜龍 2026-12-11 更正，ADR 0053）：上台者等非會員資料只存在各 App 自己這邊，不存進中央。
-- 刪除 0054 建立的資料表（正式站上線期間沒有任何資料）。
DROP INDEX IF EXISTS guest_profiles_app;
DROP TABLE IF EXISTS guest_profiles;
