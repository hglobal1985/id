-- 會員改了國碼或會員編號之後，舊的公開網址代碼（國碼二碼＋編號，例如 TW9475831）要永久找得到同一位會員（杜杜龍 2026-12-07）。
-- 每次第一組編號被改掉時，把「改之前的代碼」記在這裡；查不到目前代碼時才查這張表。
-- code 不可加唯一限制：會員編號允許重複（夫妻共用同一編號），同一個舊代碼可以對到多位會員。
-- 這張表等同會員編號資料：不寫日誌、不寫稽核內容、不在後台顯示；會員刪除帳號時一起刪除。
-- 以前的編號變更沒有紀錄可補，從這個 migration 上線後才開始記。
CREATE TABLE IF NOT EXISTS public_code_history (
  code TEXT NOT NULL,
  member_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (code, member_id)
);
CREATE INDEX IF NOT EXISTS idx_public_code_history_member ON public_code_history (member_id);
