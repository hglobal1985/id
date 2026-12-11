-- 夫妻名單（杜杜龍 2026-12-11，ADR 0054）：全平台共用一份。上手白金、上手鑽石存「夫妻的顯示文字」，會後會小組可選單人或夫妻。
-- 一對夫妻一筆；兩個人各有名字（必填）與 member_id（已註冊才有）。display＝簡稱，或「排前面的名字&排後面的名字」。
-- source：member_number＝兩個會員填相同會員編號綁定（binding_id 指向 spouse_bindings）；manual＝超級管理員在管理頁建立。
CREATE TABLE couples (
  id          TEXT PRIMARY KEY,
  a_name      TEXT NOT NULL,
  a_member_id TEXT,
  b_name      TEXT NOT NULL,
  b_member_id TEXT,
  first       TEXT NOT NULL DEFAULT 'a',
  short_name  TEXT,
  display     TEXT NOT NULL,
  search      TEXT NOT NULL,          -- 兩人名字與簡稱正規化後用空白相連，給搜尋用
  source      TEXT NOT NULL,
  binding_id  TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX couples_display ON couples (display);
CREATE INDEX couples_binding ON couples (binding_id);

-- 比對用的鍵：m:<member_id>、n:<正規化名字>（這兩種主鍵保證一個人同時只在一對夫妻裡）、d:<正規化 display>（目前與舊的 display）。
CREATE TABLE couple_keys (
  key       TEXT PRIMARY KEY,
  couple_id TEXT NOT NULL,
  kind      TEXT NOT NULL             -- member | name | display | old_display
);
CREATE INDEX couple_keys_couple ON couple_keys (couple_id);
