-- 杜杜龍 2026-12-08：18%（r18）的徽章改為沿用上一階 15%銅章（r15b）的圖。
-- 版本號加一（網址跟著換，快取不會顯示舊圖），畫布位置與 r15b 相同。舊的 r18 圖檔留在 R2 不動（不再顯示；之後在後台替 18% 上傳新圖就會換回自己的圖）。
UPDATE rank_badges SET
  image_of = 'r15b',
  version = version + 1,
  art_top = (SELECT art_top FROM rank_badges WHERE value = 'r15b'),
  art_bottom = (SELECT art_bottom FROM rank_badges WHERE value = 'r15b'),
  updated_at = '2026-12-08T12:00:00+08:00'
WHERE value = 'r18' AND EXISTS (SELECT 1 FROM rank_badges WHERE value = 'r15b');
INSERT OR IGNORE INTO rank_badges (value, version, width, height, art_top, art_bottom, updated_at, image_of)
SELECT 'r18', 1, width, height, art_top, art_bottom, '2026-12-08T12:00:00+08:00', 'r15b' FROM rank_badges WHERE value = 'r15b';
