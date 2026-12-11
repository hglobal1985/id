-- 夫妻名字關聯詞（杜杜龍 2026-12-11，ADR 0056）：各 App 自己保存的「未註冊人名」（例如行動大學的未註冊上台者）不存中央；
-- 中央只記這款 App 提供人名的網址，要用時用全體平台共用金鑰當場去問，結果不保存。
CREATE TABLE app_people_sources (
  app_id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);
