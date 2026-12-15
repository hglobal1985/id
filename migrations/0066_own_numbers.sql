-- 會員最近一次「本人輸入」的會員編號（杜杜龍 2026-12-16，ADR 0067）：切成非安麗會員或「不知道編號」改用系統編號時不刪，
-- 切回時自動還原；只有本人（或後台、綁定配偶）寫入新的本人編號時才覆蓋。JSON 陣列 [{country, number}]，依順序。
ALTER TABLE members ADD COLUMN own_numbers TEXT;
-- 現有會員：目前第一組是本人輸入的（不是系統編號：國碼＋0 開頭），就把目前整份記下來。
UPDATE members SET own_numbers = (
  SELECT json_group_array(json_object('country', x.country, 'number', x.number))
  FROM (SELECT country, number FROM member_numbers n WHERE n.member_id = members.id ORDER BY n.position) x
)
WHERE id IN (
  SELECT n.member_id FROM member_numbers n
  WHERE n.position = 0 AND NOT (n.number GLOB n.country || '0[0-9][0-9][0-9][0-9][0-9][0-9]*')
);
