-- 杜杜龍 2026-12-08: the back office writes the words of a rank code with "_" (Founders_Platinum) and the front end shows them
-- with spaces (label_en). Renames the codes 0047 gave (FoundersPlatinum) with the list in src/amway/rank-codes.ts; codes of one
-- word (Bronze, Ruby, ...) stay. Badge pictures were copied to badges/<new code>.png in R2 before this ran.
CREATE TABLE rank_rename (old TEXT PRIMARY KEY, new TEXT NOT NULL);
INSERT INTO rank_rename (old, new) VALUES
  ('Percent3', 'Percent_3'),
  ('Percent6', 'Percent_6'),
  ('Percent9', 'Percent_9'),
  ('Percent12', 'Percent_12'),
  ('Percent12Basic', 'Percent_12_Basic'),
  ('Percent15', 'Percent_15'),
  ('Percent18', 'Percent_18'),
  ('Percent21', 'Percent_21'),
  ('SilverProducer', 'Silver_Producer'),
  ('GoldProducer', 'Gold_Producer'),
  ('FoundersPlatinum', 'Founders_Platinum'),
  ('FoundersRuby', 'Founders_Ruby'),
  ('FoundersSapphire', 'Founders_Sapphire'),
  ('FoundersEmerald', 'Founders_Emerald'),
  ('FoundersDiamond', 'Founders_Diamond'),
  ('ExecutiveDiamond', 'Executive_Diamond'),
  ('GARExecutiveDiamond', 'GAR_Executive_Diamond'),
  ('FoundersExecutiveDiamond', 'Founders_Executive_Diamond'),
  ('GARFoundersExecutiveDiamond', 'GAR_Founders_Executive_Diamond'),
  ('DoubleDiamond', 'Double_Diamond'),
  ('GARDoubleDiamond', 'GAR_Double_Diamond'),
  ('FoundersDoubleDiamond', 'Founders_Double_Diamond'),
  ('GARFoundersDoubleDiamond', 'GAR_Founders_Double_Diamond'),
  ('TripleDiamond', 'Triple_Diamond'),
  ('GARTripleDiamond', 'GAR_Triple_Diamond'),
  ('FoundersTripleDiamond', 'Founders_Triple_Diamond'),
  ('GARFoundersTripleDiamond', 'GAR_Founders_Triple_Diamond'),
  ('GARCrown', 'GAR_Crown'),
  ('FoundersCrown', 'Founders_Crown'),
  ('GARFoundersCrown', 'GAR_Founders_Crown'),
  ('CrownAmbassador', 'Crown_Ambassador'),
  ('GARCrownAmbassador', 'GAR_Crown_Ambassador'),
  ('FoundersCrownAmbassador', 'Founders_Crown_Ambassador'),
  ('GARFoundersCrownAmbassador', 'GAR_Founders_Crown_Ambassador');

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
