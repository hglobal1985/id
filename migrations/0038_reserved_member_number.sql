-- 取消「我是Amway會員」時，會員編號改回「固定的那一組隨機編號」，不再每次重新亂數（杜杜龍 2026-12-03）。
-- 這組編號記在 members：第一次隨機產生的那一組，之後打勾又取消都回到同一組。
ALTER TABLE members ADD COLUMN reserved_number_country TEXT;
ALTER TABLE members ADD COLUMN reserved_number TEXT;

-- 補記既有會員：編號還是系統隨機產生、沒被會員自己改過的，就把目前第一組記成固定編號。
-- （已自己改過編號的會員，原本的隨機編號早已不在，第一次取消時才會產生並記下。）
UPDATE members SET
  reserved_number_country = (SELECT n.country FROM member_numbers n WHERE n.member_id = members.id ORDER BY n.position LIMIT 1),
  reserved_number         = (SELECT n.number  FROM member_numbers n WHERE n.member_id = members.id ORDER BY n.position LIMIT 1)
WHERE number_customized = 0;

-- 一次性：把所有現有的正常會員都改成「我是Amway會員」已勾選（杜杜龍 2026-12-03）。
-- 之後會員可以自己取消，不會再被強制；這段只在這支 migration 套用時執行一次。
UPDATE members SET amway_enabled = 1 WHERE status = 'active' AND amway_enabled = 0;
