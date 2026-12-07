-- 健康檢查（杜杜龍 2026-12-07 授權）：補上常用查詢缺的索引，會員與紀錄變多時不會越跑越慢。只加索引，不動資料。
-- 1. 稽核「一小時內是否記過」：以前要掃過這一小時的全部紀錄，現在直接定位（誰、哪個動作、時間）。
CREATE INDEX IF NOT EXISTS idx_audit_log_actor_action ON audit_log (actor_id, action, occurred_at);
-- 2. 依加入時間列出啟用中的會員（App 內查人、協助窗口名單、後台會員列表）：以前整張表掃完再排序。
CREATE INDEX IF NOT EXISTS idx_members_status_created ON members (status, created_at, id);
-- 3. 依欄位找出所有會員的 Amway 資料（中心成員、群組人數、關聯詞整理）：以前整張表掃過。
CREATE INDEX IF NOT EXISTS idx_amway_field_values_field ON amway_field_values (field_key, member_id);
-- 4. 未讀通知數（每個頁面的鈴鐺都會問）：以前要讀出這位會員的全部通知再數。
CREATE INDEX IF NOT EXISTS idx_notifications_unread ON notifications (member_id) WHERE read_at IS NULL;
