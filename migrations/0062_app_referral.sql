-- 如何得知此 App？（杜杜龍 2026-12-14，ADR 0062）：app_referral 的五個選項。代碼固定，名稱可由管理員在後台調整。
INSERT OR IGNORE INTO amway_options (field_key, value, label, sort_order, active) VALUES
  ('app_referral', 'friend', '朋友介紹', 10, 1),
  ('app_referral', 'line_group', 'Line群組', 20, 1),
  ('app_referral', 'hglobal_site', '寰宇官網', 30, 1),
  ('app_referral', 'app_store', 'App Store', 40, 1),
  ('app_referral', 'play_store', 'Play 商店', 50, 1);
