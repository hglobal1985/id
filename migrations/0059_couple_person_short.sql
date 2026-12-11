-- 夫妻二人各自的顯示名稱（杜杜龍 2026-12-11）：原本整對共用一個「簡稱」，改成兩人各自可改顯示名稱，
-- 系統一樣用 & 相連（display＝排前面的人的顯示名稱&另一人的顯示名稱；沒填就用名字）。舊的 short_name 保留相容。
ALTER TABLE couples ADD COLUMN a_short TEXT;
ALTER TABLE couples ADD COLUMN b_short TEXT;
