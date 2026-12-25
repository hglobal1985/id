// 每週備份的規則（生態系統功能 weekly_backup，杜杜龍 2026-11-27；2026-12-25 補齊全部永久資料，ADR 0071）。不依賴框架，附單元測試。
// 中央備份自己的「永久資料」到 R2（bucket 的 backups/ 底下，沒有對外網址）。App 各自備份自己的資料，規則見串接指令三、18 (4)。
// 硬性規定：
// - 會員中心是安麗資料、會員資格、人名簿、夫妻名單唯一存放的地方，所以一定要備份（App 的備份仍然不可以有安麗資料）。
// - 不含 Token／密碼的雜湊、登入與暫存資料、圖檔本體；備份檔只放 R2，不放公開程式庫。
// - 每一張資料表、每一個欄位都要明確決定「備份」或「不備份＋原因」。漏了決定，test/backup.test.ts 不會過，就不能上線。
import { taipeiParts } from "./error-digest";

/** 要備份的資料表與欄位。順序就是還原的順序：被別的表引用的（members、spouse_bindings、badge_sets…）排在前面。 */
export const BACKUP_TABLES: Readonly<Record<string, readonly string[]>> = {
  members: [
    "id", "google_sub", "google_email", "google_email_verified", "google_picture_url", "display_name", "registration_country", "status", "avatar_url", "avatar_source",
    "amway_enabled", "number_customized", "number_unknown", "own_numbers", "reserved_number_country", "reserved_number", "search_indexable", "created_at", "updated_at", "last_login_at",
  ],
  // 登入方式（Google／LINE／Apple 掛在哪位會員底下，ADR 0068）：還原後會員才能用原本的方式登入。
  member_identities: ["provider", "subject", "member_id", "email", "email_verified", "private_email", "linked_at", "last_login_at"],
  member_merges: ["id", "kept", "dropped", "merged_by", "takes", "created_at", "created_epoch"],
  member_numbers: ["member_id", "position", "country", "number", "updated_at"],
  // 舊的公開網址代碼（等同會員編號資料）：還原後舊網址才繼續找得到人。
  public_code_history: ["code", "member_id", "created_at"],
  member_apps: ["member_id", "app_id", "first_seen_at", "last_seen_at"],
  member_hglobal: ["member_id", "hglobal", "identity", "checked_at"],
  member_avatars: ["member_id", "mime", "updated_at"],
  profile_field_values: ["member_id", "field_key", "value", "updated_at", "updated_by_app"],
  profile_visibility: ["member_id", "field_key", "visibility", "updated_at"],
  profile_layout: ["field_key", "sort_order", "updated_at", "updated_by"],
  social_platforms: ["key", "name", "sort_order", "builtin_icon", "custom", "created_at", "updated_at"],
  social_links: ["id", "member_id", "platform_key", "url", "label", "sort_order", "created_at"],
  // 安麗資料與審核：沒有這三張，會員資格（寰宇、獎銜、中心）會全部不見。
  amway_options: ["field_key", "value", "label", "sort_order", "active"],
  amway_field_values: ["member_id", "field_key", "value", "pending_value", "status", "updated_at", "reviewed_at", "reviewed_by", "value_approved"],
  amway_review_requests: ["id", "member_id", "field_key", "requested_value", "status", "created_at", "decided_at", "decided_by", "app_id", "center_norm", "approved_value", "close_reason"],
  // 夫妻與人名簿（還沒註冊的人只存在這裡）。
  spouse_bindings: ["id", "initiator_id", "partner_id", "created_at", "ended_at", "ended_by", "rank_mode"],
  spouse_members: ["member_id", "binding_id"],
  couples: [
    "id", "a_name", "a_member_id", "a_person_id", "a_short", "a_rank", "b_name", "b_member_id", "b_person_id", "b_short", "b_rank",
    "first", "short_name", "display", "search", "source", "binding_id", "rank", "rank_mode", "created_at", "updated_at",
  ],
  couple_keys: ["key", "couple_id", "kind"],
  people: [
    "id", "display_name", "aliases", "legal_name", "job_title", "rank", "education_system", "education_center", "upline_platinum", "upline_diamond", "after_meeting_group",
    "join_date", "non_amway", "merged_into", "source_app", "created_at", "updated_at",
  ],
  people_keys: ["key", "person_id", "kind"],
  consent_records: ["id", "member_id", "document", "version", "action", "occurred_at", "app_id"],
  deletion_requests: ["id", "member_id", "scope", "status", "requested_at", "due_at", "completed_at", "completed_by", "cancelled_at"],
  notifications: ["id", "member_id", "kind", "payload", "created_at", "read_at"],
  staff_roles: ["member_id", "role", "granted_at", "granted_by"],
  staff_grants: ["member_id", "permission", "scope", "granted_at", "granted_by"],
  // 指紋／臉部鑰匙：存的是公鑰，不是密碼；有備份，還原後管理員才能確認身分、會員才能快速登入。
  passkeys: ["id", "member_id", "credential_id", "public_key", "alg", "sign_count", "name", "created_at", "last_used_at"],
  member_passkeys: ["id", "member_id", "credential_id", "public_key", "alg", "sign_count", "name", "app_id", "created_at", "last_used_at"],
  // 協助窗口的指定範圍與群組合併寫法（杜杜龍 2026-12-07 決定備份）：還原後不必重新指定。
  assist_scopes: ["member_id", "scope_type", "value_norm", "value_label", "granted_by", "granted_at"],
  assist_aliases: ["type", "from_norm", "to_norm", "to_label", "created_by", "created_at"],
  vocab_terms: ["pool", "norm", "term", "uses", "hglobal", "sort_order", "pending", "suggested_by", "created_at", "updated_at"],
  badge_sets: ["id", "label", "sort_order", "is_default", "plate_display", "updated_at"],
  rank_badges: [
    "set_id", "value", "version", "width", "height", "art_top", "art_bottom", "art_left", "art_right", "plate_width",
    "full_left", "full_top", "full_right", "full_bottom", "image_of", "updated_at",
  ],
  member_badge_sets: ["member_id", "set_id", "updated_at"],
  registered_apps: ["app_id", "definition", "created_at", "created_by", "updated_at", "updated_by"],
  app_status_overrides: ["app_id", "status", "reason", "updated_at", "updated_by"],
  app_webhooks: ["app_id", "url", "secret_version", "enabled", "created_at", "updated_at", "updated_by"],
  app_people_sources: ["app_id", "url", "updated_at", "updated_by"],
  // 只有「第幾版」，沒有金鑰本身（金鑰由 Workers Secrets 推算）；版本不對，App 收到的通知就驗不過。
  platform_secrets: ["name", "version", "updated_at", "updated_by"],
  oauth_clients: ["client_id", "name", "token_endpoint_auth_method", "redirect_uris", "post_logout_redirect_uris", "allowed_scopes", "status", "created_at", "updated_at"],
  eco_features: ["feature_key", "settings", "updated_at", "updated_by"],
  eco_feature_apps: ["feature_key", "app_id", "participating", "last_status", "last_checked_at", "last_note", "updated_at"],
  audit_log: ["id", "occurred_at", "actor_type", "actor_id", "action", "target_type", "target_id", "result", "app_id", "request_id", "detail"],
};

const ICON = "自己上傳的小圖示只存在資料庫，備份裡沒有：還原後要重新上傳（沒上傳前顯示內建圖示）";
/** 有備份的表裡，刻意不備份的欄位與原因。 */
export const BACKUP_SKIPPED_COLUMNS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  member_avatars: { data: "圖檔本體本來就在 R2 的 avatars/" },
  social_platforms: { icon_mime: ICON, icon_data: ICON, icon_version: "跟著圖檔走" },
  social_links: { icon_mime: ICON, icon_data: ICON },
  oauth_clients: { client_secret_hash: "密碼的雜湊" },
};

const SIGN_IN = "登入與授權的暫存資料：還原後會員重新登入一次";
const RUNS = "排程自己的執行紀錄，會重新產生";
/** 刻意不備份的資料表與原因。 */
export const NOT_BACKED_UP: Readonly<Record<string, string>> = {
  app_sessions: SIGN_IN, login_sessions: SIGN_IN, device_sso: SIGN_IN, login_flows: SIGN_IN, login_transfers: SIGN_IN, sso_codes: SIGN_IN, app_nonces: SIGN_IN,
  oauth_authorization_codes: SIGN_IN, oauth_refresh_tokens: SIGN_IN, passkey_challenges: SIGN_IN,
  spouse_candidates: "一小時就過期的代碼",
  app_service_credentials: "服務金鑰的雜湊：還原後到後台「平台設定」替每款 App 重新產生",
  webhook_events: "已送出的通知紀錄，會定期清掉",
  app_handoff_reports: "App 會自己再回報",
  eco_backup_runs: RUNS, eco_digest_runs: RUNS, eco_error_counts: RUNS, eco_uptime_state: RUNS,
};

/**
 * 資料庫更新檔（migrations）會預先放資料的表。還原到全新的資料庫時要先清空（照這個順序），
 * 不然正式站已經刪掉或改名的中心、獎銜、獎章會跟著跑回來。漏列了 test/backup.test.ts 不會過。
 */
export const PRESEEDED_TABLES = ["rank_badges", "badge_sets", "amway_options", "registered_apps", "social_platforms", "vocab_terms"] as const;

export const BACKUP_PREFIX = "backups/";
/** 每個備份檔最多幾列（Worker 記憶體有限，大表分成多個檔）。 */
export const ROWS_PER_FILE = 5000;

/** 備份在設定的星期、台北 03:00～03:04 之間執行（排程每 5 分鐘醒一次）。 */
export function isBackupDue(weekday: number, now: Date): boolean {
  const p = taipeiParts(now);
  return p.weekday === weekday && p.hour === 3 && p.minute < 5;
}

export const backupFolder = (date: string): string => `${BACKUP_PREFIX}${date}/`;
export const BACKUP_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** 從 R2 列出的資料夾名稱（backups/2026-11-29/）挑出該刪除的舊備份：只留最近 keep 份（依日期）。 */
export function backupsToDelete(folders: readonly string[], keep: number): string[] {
  const dates = folders
    .map((f) => f.slice(BACKUP_PREFIX.length).replace(/\/$/, ""))
    .filter((d) => BACKUP_DATE.test(d))
    .sort()
    .reverse();
  return dates.slice(Math.max(keep, 1)).map(backupFolder);
}

export interface BackupManifest {
  version: 1;
  created_at: string;
  tables: Record<string, { rows: number; files: string[] }>;
}

/** 備份內附的還原說明（放在每份備份的 README.txt）。 */
export function restoreReadme(date: string): string {
  return [
    `會員中心備份 ${date}`,
    "",
    "內容：每個資料表一組 NDJSON 檔（每行一列 JSON），manifest.json 列出所有檔案與列數；manifest.json 最後才寫入，沒有它代表這份備份不完整，不要使用。",
    "包含安麗資料、審核紀錄、人名簿與夫妻名單（2026-12-25 起），屬於會員個人資料，只有杜杜龍可以取用。",
    "不含：登入與授權的暫存資料、Token 與密碼的雜湊、頭像的圖檔（本來就在 R2 的 avatars/）、自己上傳的小圖示（還原後要重新上傳）。",
    "",
    "還原步驟（需杜杜龍核准；正式資料的還原不可自行動手）：",
    "0. 30 天內的問題，先考慮 D1 的「時光倒流」（Time Travel，可以回到任何一分鐘）；要注意它是整個資料庫一起倒回去。",
    "1. 動手前先停掉會員中心的排程，或先把 R2 的 avatars/ 複製一份：每天的清理會刪掉「資料庫裡沒有對應會員」的頭像檔。",
    "2. 先建一個全新的空資料庫、跑完全部資料庫更新檔，寫進去驗證：會員數、管理員、App 登記、會員資格（獎銜、中心、是不是寰宇）都對，才動正式站。",
    "   不要寫進已經有人登入過的測試站（staging）：同一個人兩邊的會員編號不同，會互相卡住。驗證完就把這個資料庫刪掉，裡面是真實的會員與安麗資料。",
    `3. 只有寫進全新的資料庫時：先清空更新檔預先放了資料的表，照這個順序：${PRESEEDED_TABLES.join("、")}。不清空的話，已經刪掉或改名的中心、獎銜、獎章會跑回來。`,
    "4. 照 manifest.json 裡的順序，一個資料表做完再做下一個（後面的表會引用前面的表）。",
    "5. 每一列寫回同名資料表與同名欄位，用「有就更新、沒有就新增」：INSERT INTO 表 (欄位…) VALUES (…) ON CONFLICT (主鍵) DO UPDATE SET 其他欄位 = excluded.其他欄位。",
    "   不可以用 INSERT OR REPLACE：它會把備份裡沒有的欄位清成預設值，原本好好的會員反而會壞掉。",
    "   出現 UNIQUE 或 FOREIGN KEY 錯誤就停下來查清楚，不可以跳過。只有一種可以記下來略過：備份進行的那幾秒剛好註冊的人（members 裡沒有他）。",
    "6. member_avatars 新增時，data 欄位填空的二進位值 X''（代表圖檔在 R2）。",
    "7. 只要救一位會員：只挑出那位會員的列，放在同一個交易裡做，有一個錯就全部退回。",
    "   他如果已經用同一個 Google（或 LINE、Apple）重新註冊，要先把新帳號的 google_sub 與登入方式讓出來，再寫回舊帳號，不然他會變成完全不能登入。",
    "8. 整份還原後：請所有會員重新登入一次；到後台「平台設定」替每款 App 重新產生服務金鑰。",
    "   備份日之後的變動都會回到備份當時：刪除帳號的會員會跟著回來（要再刪除一次），撤掉的職務與額外權限、撤銷的 passkey、停權的會員、停用的 App 也會恢復，要照稽核紀錄重新檢查一次。",
    "",
    "備份只存在 R2，不可放進公開程式庫、不可貼進對話或 Issue。",
  ].join("\n");
}
