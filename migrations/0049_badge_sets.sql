-- 獎章版本（杜杜龍 2026-12-09）：獎銜徽章改成三套圖，會員可以自己選喜歡的版本（各 App 透過 API 變更）。
-- 預設 2019_A60_PHOTO（實拍）；另有 2019_A60_FLAT（平面，原本的那一套）與 2016。圖片一律保留原圖、不壓縮，尺寸各套不同，
-- 每張的 width／height 是圖片本身的大小，art_top／art_bottom 是圖案（不透明部分）的上下緣。
-- R2 位置改成 badges/<版本>/<獎銜代碼>.png（公開網址 /badges/<版本>/<代碼>.png）；舊的 badges/<代碼>.png 不再使用。
-- 某套沒有某個獎銜的圖（例如 2016 沒有 15%銅章）時，顯示預設那一套的圖。
-- 圖片要在套用這個 migration 之前先放進 R2。
CREATE TABLE badge_sets (
  id         TEXT PRIMARY KEY,           -- 版本代碼（網址與 API 用）
  label      TEXT NOT NULL,              -- 顯示名稱
  sort_order INTEGER NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0, -- 會員沒選時用這一套（只有一套是 1）
  updated_at TEXT NOT NULL
);
INSERT INTO badge_sets (id, label, sort_order, is_default, updated_at) VALUES
  ('2019_A60_PHOTO', '2019 A60 實拍版', 10, 1, '2026-12-09T12:00:00+08:00'),
  ('2019_A60_FLAT', '2019 A60 平面版', 20, 0, '2026-12-09T12:00:00+08:00'),
  ('2016', '2016 版', 30, 0, '2026-12-09T12:00:00+08:00');

CREATE TABLE rank_badges_v2 (
  set_id     TEXT NOT NULL REFERENCES badge_sets(id),
  value      TEXT NOT NULL,              -- 獎銜代碼（amway_options.value，field_key 'rank'）
  version    INTEGER NOT NULL DEFAULT 1,
  width      INTEGER NOT NULL,
  height     INTEGER NOT NULL,
  art_top    INTEGER NOT NULL,
  art_bottom INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  image_of   TEXT,                       -- 同一套裡沿用另一個獎銜的圖（全球獎銜、18%）
  PRIMARY KEY (set_id, value)
);
-- 平面版＝原本那一套：照搬原本的資料（含沿用關係）。
INSERT INTO rank_badges_v2 (set_id, value, version, width, height, art_top, art_bottom, updated_at, image_of)
  SELECT '2019_A60_FLAT', value, version, width, height, art_top, art_bottom, updated_at, image_of FROM rank_badges;
DROP TABLE rank_badges;
ALTER TABLE rank_badges_v2 RENAME TO rank_badges;

-- 2019_A60_PHOTO：24 張原圖。
INSERT INTO rank_badges (set_id, value, version, width, height, art_top, art_bottom, updated_at, image_of) VALUES
  ('2019_A60_PHOTO', 'Bronze', 1, 685, 685, 142, 490, '2026-12-09T12:00:00+08:00', NULL),
  ('2019_A60_PHOTO', 'Silver_Producer', 1, 855, 874, 96, 669, '2026-12-09T12:00:00+08:00', NULL),
  ('2019_A60_PHOTO', 'Gold_Producer', 1, 832, 820, 96, 654, '2026-12-09T12:00:00+08:00', NULL),
  ('2019_A60_PHOTO', 'Platinum', 1, 1032, 1028, 93, 841, '2026-12-09T12:00:00+08:00', NULL),
  ('2019_A60_PHOTO', 'Ruby', 1, 910, 974, 70, 824, '2026-12-09T12:00:00+08:00', NULL),
  ('2019_A60_PHOTO', 'Founders_Platinum', 1, 998, 1077, 122, 855, '2026-12-09T12:00:00+08:00', NULL),
  ('2019_A60_PHOTO', 'Founders_Ruby', 1, 910, 974, 70, 826, '2026-12-09T12:00:00+08:00', NULL),
  ('2019_A60_PHOTO', 'Pearl', 1, 685, 689, 43, 628, '2026-12-09T12:00:00+08:00', NULL),
  ('2019_A60_PHOTO', 'Sapphire', 1, 910, 974, 70, 825, '2026-12-09T12:00:00+08:00', NULL),
  ('2019_A60_PHOTO', 'Founders_Sapphire', 1, 910, 974, 70, 821, '2026-12-09T12:00:00+08:00', NULL),
  ('2019_A60_PHOTO', 'Emerald', 1, 910, 974, 70, 826, '2026-12-09T12:00:00+08:00', NULL),
  ('2019_A60_PHOTO', 'Founders_Emerald', 1, 910, 974, 70, 830, '2026-12-09T12:00:00+08:00', NULL),
  ('2019_A60_PHOTO', 'Diamond', 1, 1033, 1118, 86, 980, '2026-12-09T12:00:00+08:00', NULL),
  ('2019_A60_PHOTO', 'Founders_Diamond', 1, 1094, 1180, 155, 1025, '2026-12-09T12:00:00+08:00', NULL),
  ('2019_A60_PHOTO', 'Executive_Diamond', 1, 1033, 1118, 87, 981, '2026-12-09T12:00:00+08:00', NULL),
  ('2019_A60_PHOTO', 'Founders_Executive_Diamond', 1, 1096, 1180, 117, 997, '2026-12-09T12:00:00+08:00', NULL),
  ('2019_A60_PHOTO', 'Double_Diamond', 1, 1033, 1118, 84, 968, '2026-12-09T12:00:00+08:00', NULL),
  ('2019_A60_PHOTO', 'Founders_Double_Diamond', 1, 1033, 1117, 98, 967, '2026-12-09T12:00:00+08:00', NULL),
  ('2019_A60_PHOTO', 'Triple_Diamond', 1, 1033, 1118, 85, 972, '2026-12-09T12:00:00+08:00', NULL),
  ('2019_A60_PHOTO', 'Founders_Triple_Diamond', 1, 1033, 1117, 98, 972, '2026-12-09T12:00:00+08:00', NULL),
  ('2019_A60_PHOTO', 'Crown', 1, 1192, 1392, 175, 1280, '2026-12-09T12:00:00+08:00', NULL),
  ('2019_A60_PHOTO', 'Founders_Crown', 1, 1192, 1392, 175, 1303, '2026-12-09T12:00:00+08:00', NULL),
  ('2019_A60_PHOTO', 'Crown_Ambassador', 1, 801, 1001, 69, 879, '2026-12-09T12:00:00+08:00', NULL),
  ('2019_A60_PHOTO', 'Founders_Crown_Ambassador', 1, 801, 1001, 69, 879, '2026-12-09T12:00:00+08:00', NULL);
-- 2019_A60_PHOTO：全球獎銜與 18% 沿用同一套裡原獎銜的圖（那一套沒有原獎銜的圖就不建，改顯示預設那一套）。
WITH share(value, src) AS (VALUES ('Percent_18', 'Bronze'), ('GAR_Executive_Diamond', 'Executive_Diamond'), ('GAR_Founders_Executive_Diamond', 'Founders_Executive_Diamond'), ('GAR_Double_Diamond', 'Double_Diamond'), ('GAR_Founders_Double_Diamond', 'Founders_Double_Diamond'), ('GAR_Triple_Diamond', 'Triple_Diamond'), ('GAR_Founders_Triple_Diamond', 'Founders_Triple_Diamond'), ('GAR_Crown', 'Crown'), ('GAR_Founders_Crown', 'Founders_Crown'), ('GAR_Crown_Ambassador', 'Crown_Ambassador'), ('GAR_Founders_Crown_Ambassador', 'Founders_Crown_Ambassador'))
INSERT INTO rank_badges (set_id, value, version, width, height, art_top, art_bottom, updated_at, image_of)
  SELECT b.set_id, share.value, b.version, b.width, b.height, b.art_top, b.art_bottom, b.updated_at, b.value
  FROM share JOIN rank_badges b ON b.set_id = '2019_A60_PHOTO' AND b.value = share.src;
-- 2016：23 張原圖。
INSERT INTO rank_badges (set_id, value, version, width, height, art_top, art_bottom, updated_at, image_of) VALUES
  ('2016', 'Silver_Producer', 1, 347, 220, 0, 220, '2026-12-09T12:00:00+08:00', NULL),
  ('2016', 'Gold_Producer', 1, 349, 220, 0, 220, '2026-12-09T12:00:00+08:00', NULL),
  ('2016', 'Platinum', 1, 354, 220, 0, 220, '2026-12-09T12:00:00+08:00', NULL),
  ('2016', 'Ruby', 1, 373, 220, 0, 220, '2026-12-09T12:00:00+08:00', NULL),
  ('2016', 'Founders_Platinum', 1, 355, 220, 0, 220, '2026-12-09T12:00:00+08:00', NULL),
  ('2016', 'Founders_Ruby', 1, 375, 220, 0, 220, '2026-12-09T12:00:00+08:00', NULL),
  ('2016', 'Pearl', 1, 369, 220, 0, 220, '2026-12-09T12:00:00+08:00', NULL),
  ('2016', 'Sapphire', 1, 374, 220, 0, 220, '2026-12-09T12:00:00+08:00', NULL),
  ('2016', 'Founders_Sapphire', 1, 372, 220, 0, 220, '2026-12-09T12:00:00+08:00', NULL),
  ('2016', 'Emerald', 1, 372, 220, 0, 220, '2026-12-09T12:00:00+08:00', NULL),
  ('2016', 'Founders_Emerald', 1, 374, 220, 0, 220, '2026-12-09T12:00:00+08:00', NULL),
  ('2016', 'Diamond', 1, 365, 220, 0, 220, '2026-12-09T12:00:00+08:00', NULL),
  ('2016', 'Founders_Diamond', 1, 365, 220, 0, 220, '2026-12-09T12:00:00+08:00', NULL),
  ('2016', 'Executive_Diamond', 1, 346, 220, 0, 220, '2026-12-09T12:00:00+08:00', NULL),
  ('2016', 'Founders_Executive_Diamond', 1, 344, 220, 0, 220, '2026-12-09T12:00:00+08:00', NULL),
  ('2016', 'Double_Diamond', 1, 341, 220, 0, 220, '2026-12-09T12:00:00+08:00', NULL),
  ('2016', 'Founders_Double_Diamond', 1, 346, 220, 0, 220, '2026-12-09T12:00:00+08:00', NULL),
  ('2016', 'Triple_Diamond', 1, 351, 220, 0, 220, '2026-12-09T12:00:00+08:00', NULL),
  ('2016', 'Founders_Triple_Diamond', 1, 200, 126, 0, 126, '2026-12-09T12:00:00+08:00', NULL),
  ('2016', 'Crown', 1, 307, 220, 0, 220, '2026-12-09T12:00:00+08:00', NULL),
  ('2016', 'Founders_Crown', 1, 305, 220, 0, 220, '2026-12-09T12:00:00+08:00', NULL),
  ('2016', 'Crown_Ambassador', 1, 191, 245, 0, 245, '2026-12-09T12:00:00+08:00', NULL),
  ('2016', 'Founders_Crown_Ambassador', 1, 193, 246, 0, 246, '2026-12-09T12:00:00+08:00', NULL);
-- 2016：全球獎銜與 18% 沿用同一套裡原獎銜的圖（那一套沒有原獎銜的圖就不建，改顯示預設那一套）。
WITH share(value, src) AS (VALUES ('Percent_18', 'Bronze'), ('GAR_Executive_Diamond', 'Executive_Diamond'), ('GAR_Founders_Executive_Diamond', 'Founders_Executive_Diamond'), ('GAR_Double_Diamond', 'Double_Diamond'), ('GAR_Founders_Double_Diamond', 'Founders_Double_Diamond'), ('GAR_Triple_Diamond', 'Triple_Diamond'), ('GAR_Founders_Triple_Diamond', 'Founders_Triple_Diamond'), ('GAR_Crown', 'Crown'), ('GAR_Founders_Crown', 'Founders_Crown'), ('GAR_Crown_Ambassador', 'Crown_Ambassador'), ('GAR_Founders_Crown_Ambassador', 'Founders_Crown_Ambassador'))
INSERT INTO rank_badges (set_id, value, version, width, height, art_top, art_bottom, updated_at, image_of)
  SELECT b.set_id, share.value, b.version, b.width, b.height, b.art_top, b.art_bottom, b.updated_at, b.value
  FROM share JOIN rank_badges b ON b.set_id = '2016' AND b.value = share.src;

-- 會員選的獎章版本（沒有列＝用預設那一套）。刪除帳號時一併刪除。
CREATE TABLE member_badge_sets (
  member_id  TEXT PRIMARY KEY REFERENCES members(id),
  set_id     TEXT NOT NULL REFERENCES badge_sets(id),
  updated_at TEXT NOT NULL
);
