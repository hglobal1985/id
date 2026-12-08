-- 杜杜龍 2026-12-08: after 創辦人紅寶石 the ladder is 明珠 > 藍寶石 > 創辦人藍寶石 > 翡翠 (明珠 moves below 藍寶石).
-- Only the order numbers change; members' stored rank codes stay the same.
UPDATE amway_options SET sort_order = CASE value
  WHEN 'pearl' THEN 170
  WHEN 'sapphire' THEN 180
  WHEN 'f_sapphire' THEN 190
  ELSE sort_order END
WHERE field_key = 'rank' AND value IN ('pearl', 'sapphire', 'f_sapphire');
