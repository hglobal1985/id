-- Upline related words (杜杜龍 2026-12-07, ADR 0045):
-- 1) 會後會小組白金領導人 has no pool of its own any more: its words join 上手白金 (the special answers 無 and 不固定 are not names).
-- 2) One name lives only in the highest upline pool that has it (皇冠大使 > 上手鑽石 > 上手白金), its uses added there.
-- Only the suggestion lists change; what members saved in their fields is not touched.

INSERT INTO vocab_terms (pool, norm, term, uses, hglobal, sort_order, pending, suggested_by, created_at, updated_at)
SELECT 'upline_platinum', norm, term, uses, 0, 0, 0, suggested_by, created_at, updated_at FROM vocab_terms
WHERE pool = 'after_meeting_group' AND norm NOT IN ('無', '不固定') AND true
ON CONFLICT (pool, norm) DO UPDATE SET uses = vocab_terms.uses + excluded.uses;
DELETE FROM vocab_terms WHERE pool = 'after_meeting_group';

-- 上手鑽石 → 皇冠大使
UPDATE vocab_terms SET uses = uses + (SELECT d.uses FROM vocab_terms d WHERE d.pool = 'upline_diamond' AND d.norm = vocab_terms.norm)
WHERE pool = 'upline_crown_ambassador' AND norm IN (SELECT norm FROM vocab_terms WHERE pool = 'upline_diamond');
DELETE FROM vocab_terms WHERE pool = 'upline_diamond' AND norm IN (SELECT norm FROM vocab_terms WHERE pool = 'upline_crown_ambassador');

-- 上手白金 → 皇冠大使
UPDATE vocab_terms SET uses = uses + (SELECT p.uses FROM vocab_terms p WHERE p.pool = 'upline_platinum' AND p.norm = vocab_terms.norm)
WHERE pool = 'upline_crown_ambassador' AND norm IN (SELECT norm FROM vocab_terms WHERE pool = 'upline_platinum');
DELETE FROM vocab_terms WHERE pool = 'upline_platinum' AND norm IN (SELECT norm FROM vocab_terms WHERE pool = 'upline_crown_ambassador');

-- 上手白金 → 上手鑽石
UPDATE vocab_terms SET uses = uses + (SELECT p.uses FROM vocab_terms p WHERE p.pool = 'upline_platinum' AND p.norm = vocab_terms.norm)
WHERE pool = 'upline_diamond' AND norm IN (SELECT norm FROM vocab_terms WHERE pool = 'upline_platinum');
DELETE FROM vocab_terms WHERE pool = 'upline_platinum' AND norm IN (SELECT norm FROM vocab_terms WHERE pool = 'upline_diamond');
