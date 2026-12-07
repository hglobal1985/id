-- 會員資料協助窗口（杜杜龍 2026-12-08）：窗口可代替負責範圍內的會員查看、修改基本資料。
-- assist_scopes：超級管理員手動指定的窗口範圍（群組：中心、上手鑽石、上手白金、會後會小組白金領導人；或個別會員 member）。
--   value_norm＝比對用的寫法（前後空白、大小寫、全形半形視為相同，並已套用合併別名）；value_label＝超級管理員輸入的原文（顯示用）。
--   中心的審核員自動成為自己中心的窗口，不存在這張表。
-- assist_aliases：合併別名，把多種寫法併成同一組（同一類型內）。
CREATE TABLE assist_scopes (
  member_id   TEXT NOT NULL REFERENCES members(id),
  scope_type  TEXT NOT NULL,
  value_norm  TEXT NOT NULL,
  value_label TEXT NOT NULL,
  granted_by  TEXT NOT NULL,
  granted_at  TEXT NOT NULL,
  PRIMARY KEY (member_id, scope_type, value_norm)
);
CREATE INDEX idx_assist_scopes_type ON assist_scopes (scope_type, value_norm);

CREATE TABLE assist_aliases (
  type       TEXT NOT NULL,
  from_norm  TEXT NOT NULL,
  to_norm    TEXT NOT NULL,
  to_label   TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (type, from_norm)
);
