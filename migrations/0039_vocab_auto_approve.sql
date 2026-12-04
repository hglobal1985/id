-- 服務建議的職稱詞條不再需要核可（杜杜龍 2026-12-04）：既有的待核可詞條一律通過。
UPDATE vocab_terms SET pending = 0 WHERE pending = 1;
