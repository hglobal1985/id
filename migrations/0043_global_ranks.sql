-- 全球獎銜 (ADR 0044, 杜杜龍 2026-12-07): every rank from 執行專才鑽石 upward gets a 「全球獎銜」 version, one step above the
-- original. The whole ladder is renumbered (position x 10) so the order stays strictly increasing. Members' stored rank codes
-- do not change; only the order numbers do, and every comparison reads the order from this table.

-- A badge row can show another rank's picture until it gets its own (the new ranks share the original's picture).
ALTER TABLE rank_badges ADD COLUMN image_of TEXT;

INSERT INTO amway_options (field_key, value, label, sort_order, active) VALUES
  ('rank', 'g_exec_diamond', '全球獎銜執行專才鑽石', 250, 1),
  ('rank', 'g_f_exec_diamond', '全球獎銜創辦人執行專才鑽石', 270, 1),
  ('rank', 'g_double_diamond', '全球獎銜雙鑽石', 290, 1),
  ('rank', 'g_f_double_diamond', '全球獎銜創辦人雙鑽石', 310, 1),
  ('rank', 'g_triple_diamond', '全球獎銜參鑽石', 330, 1),
  ('rank', 'g_f_triple_diamond', '全球獎銜創辦人參鑽石', 350, 1),
  ('rank', 'g_crown', '全球獎銜皇冠', 370, 1),
  ('rank', 'g_f_crown', '全球獎銜創辦人皇冠', 390, 1),
  ('rank', 'g_crown_ambassador', '全球獎銜皇冠大使', 410, 1),
  ('rank', 'g_f_crown_ambassador', '全球獎銜創辦人皇冠大使', 430, 1);

-- The original ranks from 執行專才鑽石 upward move to make room (positions 24, 26, 28, ... 42).
UPDATE amway_options SET sort_order = CASE value
  WHEN 'exec_diamond' THEN 240
  WHEN 'f_exec_diamond' THEN 260
  WHEN 'double_diamond' THEN 280
  WHEN 'f_double_diamond' THEN 300
  WHEN 'triple_diamond' THEN 320
  WHEN 'f_triple_diamond' THEN 340
  WHEN 'crown' THEN 360
  WHEN 'f_crown' THEN 380
  WHEN 'crown_ambassador' THEN 400
  WHEN 'f_crown_ambassador' THEN 420
  ELSE sort_order END
WHERE field_key = 'rank';

-- The new ranks show the original's picture (same version, same artwork range).
INSERT OR IGNORE INTO rank_badges (value, version, width, height, art_top, art_bottom, updated_at, image_of)
SELECT 'g_' || value, version, width, height, art_top, art_bottom, '2026-12-07T12:00:00+08:00', value FROM rank_badges
WHERE value IN ('exec_diamond', 'f_exec_diamond', 'double_diamond', 'f_double_diamond', 'triple_diamond', 'f_triple_diamond',
                'crown', 'f_crown', 'crown_ambassador', 'f_crown_ambassador');
