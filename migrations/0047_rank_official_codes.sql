-- Rank codes become the official English names (杜杜龍 2026-12-08, ADR 0047), the same names as the badge picture files.
-- Every stored rank code is renamed with the table in src/amway/rank-codes.ts (a test keeps the two in step); old codes stay
-- accepted on input. Badge pictures were copied to badges/<new code>.png in R2 before this ran.
CREATE TABLE rank_rename (old TEXT PRIMARY KEY, new TEXT NOT NULL);
INSERT INTO rank_rename (old, new) VALUES
  ('r03', 'Percent3'),
  ('r06', 'Percent6'),
  ('r09', 'Percent9'),
  ('r12', 'Percent12'),
  ('r12a', 'Percent12Basic'),
  ('r15', 'Percent15'),
  ('r15b', 'Bronze'),
  ('r18', 'Percent18'),
  ('r21', 'Percent21'),
  ('silver', 'SilverProducer'),
  ('gold', 'GoldProducer'),
  ('platinum', 'Platinum'),
  ('ruby', 'Ruby'),
  ('f_platinum', 'FoundersPlatinum'),
  ('f_ruby', 'FoundersRuby'),
  ('pearl', 'Pearl'),
  ('sapphire', 'Sapphire'),
  ('f_sapphire', 'FoundersSapphire'),
  ('emerald', 'Emerald'),
  ('f_emerald', 'FoundersEmerald'),
  ('diamond', 'Diamond'),
  ('f_diamond', 'FoundersDiamond'),
  ('exec_diamond', 'ExecutiveDiamond'),
  ('g_exec_diamond', 'GARExecutiveDiamond'),
  ('f_exec_diamond', 'FoundersExecutiveDiamond'),
  ('g_f_exec_diamond', 'GARFoundersExecutiveDiamond'),
  ('double_diamond', 'DoubleDiamond'),
  ('g_double_diamond', 'GARDoubleDiamond'),
  ('f_double_diamond', 'FoundersDoubleDiamond'),
  ('g_f_double_diamond', 'GARFoundersDoubleDiamond'),
  ('triple_diamond', 'TripleDiamond'),
  ('g_triple_diamond', 'GARTripleDiamond'),
  ('f_triple_diamond', 'FoundersTripleDiamond'),
  ('g_f_triple_diamond', 'GARFoundersTripleDiamond'),
  ('crown', 'Crown'),
  ('g_crown', 'GARCrown'),
  ('f_crown', 'FoundersCrown'),
  ('g_f_crown', 'GARFoundersCrown'),
  ('crown_ambassador', 'CrownAmbassador'),
  ('g_crown_ambassador', 'GARCrownAmbassador'),
  ('f_crown_ambassador', 'FoundersCrownAmbassador'),
  ('g_f_crown_ambassador', 'GARFoundersCrownAmbassador');

UPDATE amway_options SET value = (SELECT new FROM rank_rename WHERE old = amway_options.value)
WHERE field_key = 'rank' AND value IN (SELECT old FROM rank_rename);

UPDATE amway_field_values SET value = json_quote((SELECT new FROM rank_rename WHERE old = json_extract(amway_field_values.value, '$')))
WHERE field_key = 'rank' AND json_valid(value) AND json_type(value) = 'text' AND json_extract(value, '$') IN (SELECT old FROM rank_rename);
UPDATE amway_field_values SET pending_value = json_quote((SELECT new FROM rank_rename WHERE old = json_extract(amway_field_values.pending_value, '$')))
WHERE field_key = 'rank' AND json_valid(pending_value) AND json_type(pending_value) = 'text' AND json_extract(pending_value, '$') IN (SELECT old FROM rank_rename);

UPDATE amway_review_requests SET requested_value = json_quote((SELECT new FROM rank_rename WHERE old = json_extract(amway_review_requests.requested_value, '$')))
WHERE field_key = 'rank' AND json_valid(requested_value) AND json_type(requested_value) = 'text' AND json_extract(requested_value, '$') IN (SELECT old FROM rank_rename);

-- The badge index: each row's own code and the rank whose picture it shares (the address changes with the code).
UPDATE rank_badges SET image_of = (SELECT new FROM rank_rename WHERE old = rank_badges.image_of) WHERE image_of IN (SELECT old FROM rank_rename);
UPDATE rank_badges SET value = (SELECT new FROM rank_rename WHERE old = rank_badges.value) WHERE value IN (SELECT old FROM rank_rename);

DROP TABLE rank_rename;
