# H-Global1985 App 串接說明

給每款 H-Global1985 App 的開發者。中央會員網址：`https://id.hglobal1985.com`（測試環境：`https://hglobal-id-staging.hglobal1985-static.workers.dev`，兩個環境的資料庫與簽章金鑰各自獨立，帳號不互通）。

- 每款 App 的「串接指令」由後台產生（後台 → App → 給開發 AI 的串接指令），有版本號。**每次更新只補差異，不要整份重做。**
- API 契約：[`openapi/hglobal-id.v1.json`](../openapi/hglobal-id.v1.json)。破壞性變更走 `/v2`。請容忍回應中多出的欄位。
- 錯誤格式：`{"error":{"code","message","request_id","details"}}`，`code` 為小寫 snake_case。時間為 ISO 8601（+08:00）。

## 1. 啟動
`GET /v1/apps/{app_id}/config` → `{app_id, status, min_version, config}`。
- `status`：`active` 正常；`paused` 顯示維護中；`killed` 停止使用。後台切換後 30 秒內生效。
- App 版本低於 `min_version`：要求更新。
- 中央會員連不上：不需登入的畫面照常使用；需要登入或資格的功能一律拒絕。

## 2. 登入（登入中繼）
App 不持有任何密碼或 client secret。iOS、Android、網頁版共用同一個 `app_id`，一律走登入中繼，不必到 Google 後台為 App 做任何設定。目前登入方式只有 Google。

1. `POST /v1/auth/nonce` `{"app_id"}` → `{"nonce","expires_in"}`（單次有效、10 分鐘、綁定 App）。
2. 開啟 `/auth/google/start?app_id=<app_id>&nonce=<SHA-256(nonce) 十六進位小寫>&return=<回傳網址>&state=<隨機字串>`。
   - 手機：用系統登入瀏覽器視窗（Expo：`openAuthSessionAsync`），回傳網址是登記的深層連結；結果在 query：`?id_token=…&state=…` 或 `?error=…&state=…`。
   - 網頁：整頁導向，回傳網址在登記的網頁版來源底下、不帶 `#`；結果在 fragment：`#id_token=…&state=…`。讀取後立刻 `history.replaceState` 清掉。
3. 核對 `state`，`POST /v1/auth/google` `{"app_id","id_token","nonce":<原值>,"device_label"?}` → `access_token`（15 分鐘）、`refresh_token`（**永不過期**，2026-11-27.1：只有登出、登出所有裝置、停權、刪除帳號才失效）、`scope`、`user.member_id`、`user.is_new`。

錯誤：`app_not_found`（404）、`app_unavailable`（403，App 被暫停或停用）、`invalid_token`／`invalid_nonce`（401）、`account_disabled`（403）、`rate_limited`（429）。

## 3. 呼叫 API 與換發
- 每個請求帶 `Authorization: Bearer <access_token>`。
- 401 `unauthenticated`：`POST /v1/auth/refresh` `{"refresh_token"}`，**新的 refresh_token 立刻覆蓋舊的**。舊的再用一次會撤銷整個登入（`refresh_reused`）。同一時間只執行一個換發（加鎖）。
- 登出：`POST /v1/auth/logout`；登出所有裝置與所有 App：`POST /v1/auth/logout-all`。
- 儲存：手機用系統安全儲存；網頁 Access Token 放記憶體、Refresh Token 放 `localStorage`（登入永不過期：關分頁、關瀏覽器都還是登入），多分頁換發要加鎖（例如 `navigator.locks`）。App 不可自設登入期限。
- 稽核：中央的「查審核清單」「查職務清單」同一人同一款 App 一小時只記一次；稽核紀錄保存 3 個月（Amway 區塊開關紀錄除外，隱私規則要用）。
- 網頁版 CORS 只對登記的網頁版來源開放，不使用 Cookie（不要設 `credentials: 'include'`）。

## 3.5 共用登入（單一登入）
任一款 App 登入，同一支手機上的其他 H-Global1985 App 自動登入；登出或換會員，所有 App 跟著變。登出按鈕寫「登出所有 App」。

**手機**
- 登入後 `POST /v1/auth/sso/start`（Bearer；可帶 `previous_sso_token`）→ `{sso_token}`，存進共用儲存。iPhone：Keychain 群組 `$(AppIdentifierPrefix)com.hglobal1985.shared`，鍵名 `hglobal.sso`。Android 為選做。
- 其他 App：`POST /v1/auth/sso/exchange` `{app_id, sso_token, device_label?}` → 與一般登入相同的回應。
- 啟動與回到前景：`POST /v1/auth/sso/status` `{sso_token}` → `{active, member_id}`。
- 登出：`POST /v1/auth/sso/logout` `{sso_token}` → 204。
- 錯誤 `invalid_sso`（401）：共用登入已失效，清掉共用儲存並回到登入畫面。

**網頁版（同一個瀏覽器）**
- 登入後：`sso/start` → `POST /v1/auth/sso/web-code` `{sso_token}` → 導向 `/auth/sso/adopt?c=<code>&app_id=&return=` → 回到 `#sso_adopted=1`。
- 載入頁面（5 分鐘節流）：取 nonce → 導向 `/auth/sso/check?app_id=&nonce=<SHA-256 hex>&return=&state=` → `#sso_code=&sso_member=&state=` 或 `#sso_none=1&state=` → `POST /v1/auth/sso/web-exchange` `{app_id, code, nonce}`（單次、2 分鐘、綁定 App 與 nonce）。
- 登出：導向 `/auth/sso/logout?app_id=&return=`。
- 回傳頁必須在登記的網頁版來源底下、不帶 `#`。手機 App 與網頁版之間不連動。
- **開啟完整版會員中心不再選 Google 帳號（2026-11-24.1，ADR 0038）**：已有 `sso_token` 時，每次都先 `POST /v1/auth/sso/web-code` 取新 code，再用系統瀏覽器（手機 App）或整頁導向（網頁版）開 `/auth/sso/adopt?c=<code>&app_id=&return=<中央>/my/edit`。中央會替這個瀏覽器建立會員中心的登入並直接進入頁面。`return` 只接受中央自己的 `/my/edit` 與 `/my/<會員編號>`（其他路徑 400，不需登記）；code 單次、2 分鐘，失效時退回一般登入頁。

## 4. App 後端驗證會員
用 `GET /oauth/jwks` 的公鑰驗證 Access Token（RS256，`typ` 為 `at+jwt`）：`iss` 與 `aud` 都是中央會員網址、`app_id` 等於自己的 app_id、檢查 `exp`。快取 JWKS，遇到不認得的 `kid` 重新抓取。會員主鍵只用 `sub`（即 `member_id`）；不可用信箱、姓名或會員編號辨識會員（會員編號可能重複或被修改）。

## 5. 資格查詢
- `POST /v1/eligibility/check` `{"rule":{"audience":"hglobal_verified"|"everyone","min_rank"?}}` → `{"allowed","reason"}`；`POST /v1/eligibility/check-batch` `{"rules":[…≤50]}`。需要 `amway.read`。
- 獎銜代碼由 `GET /v1/amway/field-definitions` 提供，不要寫死。
- **Fail closed**：查不到、逾時、非 200 一律視為不符合。
- 快取最長 1 日，只能放記憶體或短時效快取服務，不寫入資料庫。
- `reason` 只供內部記錄，不可顯示給會員。
- `GET /v1/eligibility/context`（需要 `amway.read`）→ `{member_id, roles:[{role,label}], hglobal_verified, center:{key,label}|null}`：登入者**自己**的職務、是否為已驗證的寰宇、已核准的中心。給需要「依中心／職務分派工作」的 App 使用（例如課程報名由同中心窗口審核）；比較中心一律用 `center.key`。非 200 一律視為沒有職務、未驗證。**例外（杜杜龍 2026-11-12）**：App 可以把 `center.label` 保存在它為該會員建立的紀錄上（例如報名紀錄），只用於分派審核與對帳；其餘 Amway 資料仍不得保存。

## 6. 資料與文字規則
- Amway 相關資料（會員編號、獎銜、上手、資格結果）不得被 App 或 App 後端保存，也不得寫入日誌或分析工具。
- 日誌不得有 Token、信箱、姓名。
- 對會員顯示的品牌只用 starry.phd、Amway；畫面上不要出現「寰宇」「H-Global1985」「hglobal」字樣（App 選單裡的選項與隱私權文件除外），網頁標題統一「會員中心」。畫面上不提其他系統名稱，一律用「合作營運單位」。
- 隱私權政策（含完整隱私說明，同一份文件）`/privacy`；修改基本資料在 `/my/edit`；網頁版會員也可在那裡刪除帳號。App 內直接刪除帳號見 §6.15。

## 6.5 視覺規範
顏色、字體、圓角、方框、按鈕、名字旁的系統／中心／獎銜方框、生命靈數九宮格的標準見 [`docs/design-standard.md`](design-standard.md)（含 React Native 的 theme 範本）。畫面一律照它做，不要自己加顏色。

## 6.6 網址
- 公開頁（純淨，給別人看）：`/<國碼二碼緊接編號>`，例如 `TW9475831`；沒有選單、頁尾、分享與編輯按鈕。
- 自己的頁面 `/my/<代碼>`、編輯頁 `/my/edit`；`/me` 已不存在。

## 6.7 平台規範補充（2026-11-12.9）
- **本名**：欄位 `legal_name`（畫面標籤 2026-11-14 起為「本名」，原稱「本姓」「真實姓名」；預設不公開）。只在報名付費課程與對帳當下用會員本人的 token 讀 `GET /v1/me/profile` 的 `fields.legal_name`；不保存、不寫日誌、不另建欄位。
- **Amway 三欄順序與中心規則（2026-11-23.1，杜杜龍 2026-11-23）**：資料頁與 `GET /v1/amway/field-definitions` 的欄位順序是獎銜 → 直銷商培訓系統 → 地區教育中心（名字旁方框順序不變：系統、中心、獎銜）。獎銜永遠可選、可送出，與系統、中心無關（`system_center_required` 已取消）。地區教育中心只有在系統屬於 `hglobal_systems`（寰宇）時才能選；系統不是寰宇（其他、「無」、沒填）時 App 自動送 `"無"` 並停用該欄（視為已填、不審核），後端對非寰宇卻送非「無」的中心回 `422 invalid_field`（`details.reason = center_requires_hglobal`）。必填與審核規則不變。
- **寰宇中心名稱提醒（2026-11-24.3，杜杜龍 2026-11-24）**：飛登、蓁分享、有賢社、聚冠是寰宇旗下的中心，不是獨立的系統。自訂系統的文字包含其中任一詞時：畫面在輸入框下方即時顯示提醒（不阻擋輸入）；中央 `PUT /v1/me/amway/fields/education_system` 回 `422`、`details.reason` 為 `use_hglobal_center`，`message` 為「「{詞}」屬於寰宇系統：請把「系統」改選「寰宇」，再從「中心」切換選擇。」。詞清單與提醒範本由 `GET /v1/amway/field-definitions` 的 `education_system.hglobal_center_words`／`hglobal_center_message` 提供，App 不寫死；杜杜龍增減詞時 App 不用改程式。既有會員資料不由 App 改，由中央／後台處理。
- **自訂系統、勾選列與必填標籤（2026-11-23.2，杜杜龍 2026-11-23）**：系統選「其他」時隱藏「地區教育中心」欄，同一位置顯示「自訂系統」輸入框，文字直接存進 `education_system`，中心視為 `"無"`（仍送出）；改選別的系統時輸入框消失。勾選「我是 Amway 會員」後該勾選列隱藏（取消入口各 App 自行安排）；勾「無」時下拉欄位寬度維持勾選前的寬度。「必填」標籤動態顯示：獎銜、系統（含自訂系統）未填才顯示；中心只在系統是寰宇且未選時顯示；`GET /v1/me/amway` 的 `missing` 是同一套判斷（已儲存的值）。
- **獎銜「無」**：選項（含「無」）來自 `GET /v1/amway/field-definitions` 的 `rank.options`；會員值 `fields.rank.value` 為 `null` 或 `"none"` 都代表「無」。對「無」顯示什麼文字由各 App 決定。
- **會員資料的使用範圍**：會員的「公開／隱藏」只管對外公開頁，不限制寰宇生態系內的 App；杜杜龍在後台替每款 App 勾選可用欄位（含隱藏的），App 用 `POST /v1/apps/{app_id}/members/lookup` 讀取（見 6.8、ADR 0022）。
- **獎銜與獎章圖（2026-11-22.2）**：`members/lookup` 的 `fields` 含 `rank` 時，每位會員多回 `rank_label`（中文名稱）與 `rank_badge`（`badge_url` 與 `badge` 幾何），服務 Token 不必再讀 `field-definitions`；杜杜龍在後台勾選 `rank` 才可用（見 ADR 0034）。
- **串接指令放在雲端（2026-11-22.3）**：完整指令固定公開在 `https://id.hglobal1985.com/handoff/<app_id>`（純文字、永遠最新、沒有金鑰）。交接時只要貼「請讀這個網址並照做」那幾行（後台「給開發 AI 的串接指令」頁最上面有複製鈕），不必貼整份；AI 更新時重新讀取網址、只補差異（ADR 0035）。\n- **深色模式**：跟隨系統，配色依視覺規範 1.5；杜杜龍核准的例外才可保留自己的配色。
- **測試環境**：正式前用 staging（`https://hglobal-id-staging.hglobal1985-static.workers.dev`，會員、金鑰、App 登記獨立）。`http://localhost` 不能登記；手機用已登記的深層連結，網頁用 https 預覽網址。測試版共用登入鍵名建議 `hglobal.sso.staging`。
- **新規範流程**：任何新規範先寫進串接指令與更新檢查清單並升版，各 App 只補差異（見 `AGENTS.md`「平台規範」）。

## 6.8 平台資料標準（2026-11-12.10，所有 App 一體適用）
完整設計與規格見 [ADR 0021](adr/0021-platform-standards.md)。
- **原則**：①個人資料正本只在中央，App 只存 `member_id`，複製要有同步與刪除機制；②交易紀錄存「當時快照」，對帳靠付款代碼或金流交易編號，不靠姓名；③需要聯絡方式走中央的聯絡查詢，不長期保存副本；④變動與刪除由中央 webhook 通知，App 照辦；⑤只拿到最小權限，中央留稽核。
- **webhook**：事件 `member.profile_changed`（`fields` 只有欄位名稱）、`member.deleted`、`webhook.test`；POST JSON，標頭 `X-HG-Event-Id`／`X-HG-Timestamp`／`X-HG-Attempt`／`X-HG-Signature: v1=HMAC-SHA256(金鑰, 時間戳.原始內容)`；驗簽用原始內容、常數時間、時間窗 5 分鐘、依 `id` 去重、5 秒內回 2xx。至少一次投遞，失敗在 1 分、5 分、30 分、2 小時、6 小時、24 小時重試（共 7 次），紀錄保存 30 天。金鑰由杜杜龍在後台取得，只放伺服器環境變數。
- **聯絡查詢**：服務金鑰（後台建立，只放伺服器）→ `POST /v1/service/token` → `POST /v1/apps/{app_id}/contacts/lookup`（≤ 50 個 `member_id`、`purpose` 須經杜杜龍核准）。信箱用完即丟；中央每次稽核（不記信箱）。
- **最小權限**：新 App 預設只有 `amway.read`；多的權限由杜杜龍在後台勾選；收到 403 不自行繞過。
- **符合度回報**：`GET /v1/apps/{app_id}/handoff?integrated=<版本>&standards=webhook,delete_copy,no_email_copy,snapshot_reconcile,least_scope`（只列已做到的），後台 App 清單顯示結果。

## 6.9 會員資料查詢（2026-11-13.1，ADR 0022）
- `POST /v1/apps/{app_id}/members/lookup`，服務 Token；`{"member_ids":[≤100],"fields":["legal_name","rank",…],"use":"process"|"display"}` → `{"members":[{"member_id","fields":{…}}],"not_found":[…]}`。
- 只能讀在該 App 登入過的會員、只能讀杜杜龍在後台勾選的欄位（含會員設為隱藏的）；沒勾回 `403 field_not_allowed`。需要審核的 Amway 欄位只回已審核的；非 Amway 會員的 Amway 欄位為 `null`。
- 只取需要的欄位；不長期保存、不寫日誌與分析工具、不轉給寰宇生態系以外；中央每次稽核（App、筆數、欄位名稱、用途，不含內容）。對外公開頁仍然只顯示會員設為公開的欄位。
- **批次與上手欄位（2026-11-20.2，ADR 0032）**：一次最多 **100** 個 `member_id`（超過 `422`）。`members` **依請求順序**、同一個 id 只出現一次；查不到的（沒在該 App 登入過、已停用、已刪除）列在 `not_found`，不會讓整批失敗。回傳形狀與以前相同（不改版）。
- **上手欄位**：`upline_platinum`（上手白金）、`upline_diamond`（上手鑽石）：文字（會員自己填的名字，不是會員 ID）；沒有待審核狀態；沒填或會員沒開 Amway 專區為 `null`。與其他欄位一樣要杜杜龍在「平台設定」勾選，沒勾 `403 field_not_allowed`。
- **頻率與效能**：每個 App 每分鐘 120 次（`429`，`retry-after: 60`）。單次 100 筆只做固定幾次資料庫查詢（不隨人數增加；`test/roundtrips.test.ts` 防退步）。實際牆鐘時間取決於 Worker 與資料庫的距離（見 ADR 0025），請以 staging／正式實測為準。
- **App 端**：列表頁只讀目前這一頁、匯出分批讀；結果只放記憶體或短暫快取，不寫資料庫與日誌；失敗（403／422／429／逾時／5xx）顯示「未提供」，不影響其他功能。

## 6.10 頭銜與行業類別欄位（2026-11-15.1）
- **頭銜**（`job_title`，2026-11-15 起標籤由「職稱」改稱「頭銜」，代碼不變）：`tags`（多項，最多 10 項、每項 ≤ 50 字）、預設公開、`profile.basic.write`；順序在「行業類別」之後、「公司／單位」之前。定義的 `suggest` 為 `job_title`，輸入時呼叫 `GET /v1/vocab/suggestions?pool=job_title&q=…` 顯示關聯詞。值是文字陣列：`PUT /v1/me/profile/fields/job_title`（`{"value":["經理"]}`）。輸入過的頭銜自動進詞庫，杜杜龍在後台「關聯詞」編輯、合併、刪除。
- **行業類別**（`occupation`，原稱「職業」「行業與工作」，代碼不變）：改為**單選下拉選單**（`type: "select"`），沒有關聯詞輸入。選項在欄位定義的 `options`（`value` 與 `label` 相同，順序即顯示順序），內建台灣常見行業別，杜杜龍在後台「關聯詞」頁維護（新增、改名、合併、刪除，App 不用改）。選項多，下拉要可搜尋。值是單一文字：`PUT /v1/me/profile/fields/occupation`（`{"value":"製造業"}`、`null` 清除），必須在目前清單內，否則 `422 not_an_option`；已存的值就算之後從清單刪除，仍會顯示、可原樣保存。舊版的標籤陣列請改成單選並容忍舊陣列值。
- 其他會員的這兩個欄位走 `POST /v1/apps/{app_id}/members/lookup`（杜杜龍在後台勾選 `job_title`、`occupation`）。欄位定義版本 `2026-11-15.1`。

## 6.10.1 欄位異動（2026-11-14.6）
- 刪除「使用語言」（`languages`）；中央已刪除會員存的舊值。畫面照欄位定義產生，自然消失。
- 「介面語言」（`locale`）預設繁體中文：沒選過時 `GET /v1/me/profile` 的 `fields.locale.value` 為 `"zh-TW"`，欄位定義多一個 `default_value`；預設值只用來顯示，不寫回中央。欄位定義版本 `2026-11-14.4`。

## 6.11 下拉重新整理（2026-11-14.3，所有 App、所有頁面一體適用）
杜杜龍 2026-11-14 決定：每個畫面都要支援「在頁面最上方往下拉 = 重新整理」，取代網頁版沒有重新整理按鈕的缺陷。
- **手勢**：捲到最頂端時往下拖超過約 70 px 放開才觸發；拖動時有指示（下拉重新整理 → 放開重新整理 → 載入中），用主色；沒過門檻就彈回。
- **觸發後**：重新讀取該頁資料與 config；不重載整個 App、不登出、不動共用登入；失敗用 toast；有未儲存修改先確認。
- **不誤觸**：不在最頂端、在輸入框／下拉／彈出視窗／可橫向捲動區域內、載入中、距上次不到 2 秒，都不觸發。
- **做法**：網頁版自己用 touch 事件實作＋CSS `overscroll-behavior-y: contain`；原生用 `RefreshControl`。
- 檢查清單第 23 項。

## 6.12 獎銜徽章（2026-11-15.2，所有 App 一體適用）
圖庫放在中央，所有 App 讀同一套（ADR 0027）。
- **資料**（2026-12-09.12 起有多個獎章版本，見 6.40）：`GET /v1/amway/field-definitions` 的 `rank` 選項每個都有 `badge_url`（公開絕對網址，會員選的版本，沒有徽章是 `null`）與 `badge`（`{set, width, height, art_top, art_bottom, ref_height}`，圖片尺寸與圖案上下緣，沒有徽章是 `null`）。43 個獎銜中 34 個有徽章，`none`、`r03`、`r06`、`r09`、`r12`、`r12a`、`r15`、`r18`、`r21` 是 `null`。
- **圖片網址**：`https://id.hglobal1985.com/badges/<獎銜代碼>.png?v=<版本>`（例如 `/badges/f_double_diamond.png?v=1`）；公開、`image/png`、一年 immutable 快取、`access-control-allow-origin: *`。更新時版本號變、網址變：**一律用 API 給的完整網址**，不要自己拼、不要寫死、不要存副本。
- **顯示標準**（完整內容在串接指令三、13，檢查清單 25）：會員抬頭裡緊貼獎銜標籤右邊；顯示高度 92、版面只佔頭像高度 48（上下各溢出約 22）；呼吸 1.1 倍／2.6 秒（只改大小）；4 顆星形閃光球（位置依圖案範圍比例，高度 72 為基準等比縮放）；「減少動態效果」時只顯示靜態徽章；無徽章或載入失敗整塊不顯示。
- App 不自己存圖庫、不自己新增徽章；新增獎銜時由杜杜龍在中央後台「獎銜徽章」上傳。

## 6.16 在 App 內指派職務（2026-11-21.1，ADR 0033）
給需要讓管理者直接在 App 內指定會員擔任審核員、會長、課務、音控、票務、活動的 App（例如行動大學）。
- `GET /v1/eligibility/staff`：不帶 `q` ＝ 有職務的會員（最多 200）；帶 `q`（1–30 字，2026-12-07.2 起一個字也可以）＝ 搜尋顯示名稱含關鍵字的啟用會員（最多 20），有沒有職務都找得到。回 `{assignable_roles:[{role,label}], members:[{member_id, display_name, roles:[{role,label,assignable}]}]}`。
- `PUT /v1/eligibility/staff/{member_id}`，body `{"roles":["sound","course"]}`：`roles` 是事後應有的可指派職務完整清單（空陣列＝全部移除）。回 `{member_id, roles:[…事後全部職務], changed}`。
- 呼叫者本人的 App 會員 Token（`amway.read`）。**誰可用由中央判斷**：與後台相同的 `staff.manage`（目前只有超級管理員），否則 `403`；杜杜龍要替 App 勾 `display_name`，否則 `403 field_not_allowed`。
- **可指派**：`reviewer`、`president`、`course`、`sound`、`ticket`、`activity`。`super_admin`、`secretary` 只能在中央後台設定：帶了 `422`，對象原本的這兩種職務與額外權限不動。只能給出自己權限涵蓋的職務（`403`）；對象不存在或已停用 `404`。
- 每次查詢與指派都稽核（呼叫者、App、對象、職務變化；不記搜尋字與姓名）。App 只在管理者本人開啟時即時讀取、不保存名單；非 200 當作沒有權限；指派前要確認。

## 6.14 獎銜與中心的申請審核（2026-11-17.1，ADR 0030；修改後通過 2026-11-20.1，ADR 0031）
給需要讓審核人員在 App 內看到並處理中央「獎銜、教育中心」新申請的 App（例如行動大學通知頁的「審核」分類）。
- `GET /v1/eligibility/reviews`、`POST /v1/eligibility/reviews/{id}/decision`（body `{"decision":"approve"|"reject"}`）：呼叫者本人的 App 會員 Token（`amway.read`）。
- **規則與中央後台完全一致**（由中央判斷）：`super_admin`、`secretary` 看到並可處理全部；`reviewer`（審核員）只看得到、只能處理自己已審核教育中心的申請；沒有審核職務回 403；不屬於自己中心的處理回 403；已處理過回 404。
- **回傳**：`{scope:"all"|"center", reviews:[{id, member_id, display_name, field_key, field_label, center, current_value, requested_value, created_at}]}`（最舊在前、最多 200 筆）；沒有信箱、電話、會員編號。處理後申請人收到通知、審核員的「等待審核」通知標成已完成。
- **授權**：杜杜龍在後台「平台設定」替 App 勾 `display_name`，否則 `403 field_not_allowed`。每次列出與處理都有稽核。
- App 只在審核人員本人開啟時即時讀取；待審中的申請與整份待審名單不保存；任何非 200 當作沒有權限；處理前要確認。
- **已處理紀錄（2026-11-22.4，ADR 0036）**：審核完成後 App 可保存已處理紀錄供查詢：申請人姓名快照（處理當下的 `display_name`，不跟著改名）、申請內容快照（欄位名稱、原本的值、申請的值、修改後通過的值）、處理結果、處理時間、審核人員顯示名稱。快照只供查詢，不得用來判斷資格或權限；不得保存 Amway 會員編號、上手、資格查詢結果、整份待審名單、搜尋字；姓名與申請內容不進日誌、分析工具、錯誤回報；收到 `member.deleted` 要把該會員的姓名與申請內容快照清成空白（不用刪整筆）。這是三、7「Amway 資料不得保存」唯一的例外。沒有新的程式要做。
- **修改後通過（2026-11-20.1，ADR 0031）**：decision 的 body 可多帶選填 `value`（格式同欄位定義：文字，或 `{option, custom_text}`），例如 `{"decision":"approve","value":"新竹 122"}`。只有 `approve` 可帶（`reject` 帶 value `422`）；只能改 `education_system`、`education_center`、`rank`；不合規則（不在選項、空白、過長）`422`。與申請不同時以 `value` 核准，回應 `modified: true`，申請人的通知寫明經審核者修改。原申請值與修改後的值記在該筆申請上，稽核只記「有修改」、不記值。只有自己中心權限的審核員不能把中心改成別的中心（`403`）。
- **回傳新增**：列表每筆多 `member_id`（申請人的中央會員識別碼）；處理回應為 `{id, member_id, field_key, decided, modified}`。這兩個識別用來通知申請人；待審中的不保存，已處理紀錄依上一條規則保存。

## 6.13 同中心會員名單（2026-11-15.4，ADR 0028）
給需要讓教育中心的音控或會長「從名單點選同中心會員」的 App（例如指派小編；不可用手動貼會員 ID）。
- `GET /v1/eligibility/center-members?q=&limit=&cursor=&center=`：呼叫者本人的 App 會員 Token（`amway.read`）。
- **誰可查**：`sound`（音控）、`president`（會長）且有已審核教育中心 → 只回自己的中心（指定別的中心回 403）；`super_admin`、`secretary` 可帶 `center=<詞庫中的中心名稱>`（不存在 404；沒帶且沒有自己的中心 422）；其他人 403；非 App 內登入的 Token 403。
- **名單**：教育中心已審核且相同（`center.key`）、帳號啟用、Amway 開啟，不含自己；沒登入過這款 App 的也列出（`signed_in_app`）。`q` 只比對顯示名稱。`limit` 預設 20、上限 50，`cursor` 翻頁。
- **回傳**：`{center:{key,label}, members:[{member_id, display_name, avatar_url|null, signed_in_app}], next_cursor|null}`；沒有信箱、電話、獎銜或其他 Amway 欄位。
- **授權**：杜杜龍要在後台「平台設定」替 App 勾 `display_name`（頭像再勾 `avatar`，沒勾時 `avatar_url` 為 null），否則 `403 field_not_allowed`。每次查詢都有稽核（不記搜尋字與姓名）。
- App 只存被指派者的 `member_id` 與當下顯示名稱；確認對方仍在同中心用對方本人的 `GET /v1/eligibility/context`。

## 6.14 新增職稱詞條（2026-11-15.5，ADR 0029）
- `POST /v1/vocab/suggestions`，**服務 token**（`POST /v1/service/token`，與聯絡查詢相同；不是會員登入），body `{"pool":"job_title","value":"區域經理"}`。
- 只開放 `job_title`（其他詞庫 `403`）；`value` 去除前後空白、最長 50 字（空或過長 `400`）；已有的詞（不分大小寫與全半形）不重複新增，回既有的詞，`created: false`。成功 `200 {pool, value, created}`。
- 新詞**不需要核可**（2026-12-04 起，直接通過）：立刻出現在別人的建議（`GET /v1/vocab/suggestions`）；杜杜龍可在後台「關聯詞」編輯或刪除。沒帶或帶錯 token `401`。不需要在後台另開權限。
- 限制：每個 App 每分鐘 30 次、每次新增都有稽核（App、時間、字）。不讀寫任何會員自己的職稱。
- App 端：`404`／`405`／`501`（沒開放）、`401`、`429`、逾時、`5xx` 先暫存稍後重送；`400` 不重送。

## 7. 串接指令版本回報
App 自己的管理頁（只給超級管理員）呼叫 `GET /v1/apps/{app_id}/handoff?integrated=<採用的版本>`：回傳最新版本、`up_to_date` 與最新指令文字，並記錄 App 採用的版本。後台 App 清單會顯示是否最新。

## 8. 新 App 登記（杜杜龍）
後台 → App → 新增 App：填 `app_id` 與名稱即可，其餘欄位留空會自動產生。30 秒內生效，可用 `GET /v1/apps/<app_id>/config` 確認。不再使用時先按「停用」；停用且沒有會員的 App 可在後台按「刪除登記」永久刪除（稽核紀錄保留）。

## 6.15 App 內直接刪除帳號（2026-11-23.3，ADR 0037，所有 App 一體適用）
會員在任何串接的 App 內按「刪除帳號」就直接刪除並清空所有資料，不用再被帶去 `/my/edit`。
1. **二次確認**：寫明「會刪除你在所有寰宇 App 的帳號與資料，無法復原」。
2. **（已取消）重新驗證**：2026-11-28 起全站取消「重新登入 Google」，改為確認視窗手動輸入 ok（三、20）；`POST /v1/auth/reauth` 已於 2026-12-08 移除（呼叫會得到 404），`/auth/google/start` 的 `purpose` 參數會被忽略。
3. **刪除**：`POST /v1/me/delete-account`，Bearer Access Token，body `{}`（舊版 App 帶的 `reauth_token` 會被忽略）；只能刪 token 本人。成功 `{"deleted":true}`，效果與網站按鈕完全一致（匿名化並關閉、所有裝置登出、Google 帳號釋放、會員資料與 Amway 資料清除）。App 成功後立刻清本機資料與 Token、回登入畫面；其他已串接 App 收到 `member.deleted`。
4. **錯誤**：`403 forbidden`、`409 last_super_admin`（message 直接顯示給會員）。被暫停（paused／killed）的 App 不能呼叫。每次刪除寫稽核紀錄（不記信箱，記是哪個 App）。
5. 標準代碼 `in_app_delete`：做到後在 `GET /v1/apps/{app_id}/handoff?...&standards=` 回報，後台 App 清單會顯示。

## 6.16 審核通知派送（2026-11-24.1，ADR 0038）
申請當下沒有實際中心（「無」）或系統不是寰宇（含「無」「其他」自訂）的審核申請，通知與審核權限只給總部秘書（`secretary`）與超級管理員（`super_admin`，杜杜龍本人）；中心審核員看不到、不會被通知。系統是寰宇且有中心者維持原規則（同中心審核員；沒有時給秘書與超級管理員）。App 不用改，一切以中央回傳為準。

## 6.17 審核規則改版（2026-11-24.2，ADR 0038，杜杜龍決定）
- 獎銜：只要不是「無」，不論系統與中心一律審核（`status: pending`，核准前沒有生效值、別人看不到）。中心：系統是寰宇時審核（實際中心或明確勾「無」）；系統不是寰宇時中心自動「無」、不審核。系統本身不審核。
- 派送：寰宇＋實際中心 → 該中心審核員（沒有時給秘書與超級管理員）；其他一律只給總部秘書與超級管理員。使用審核資料的 App 不用改，一切以中央回傳為準。

## 6.18 生態系統功能（2026-11-27.8，ADR 0039，所有 App 一體適用）
杜杜龍 2026-11-27 決定：套件漏洞提醒、網站巡檢、錯誤回報週報、資料每週備份是整個生態系的**系統功能**，由中央統一設定、各 App 一體參與。
- 設定與參與狀態存在中央（`eco_features`、`eco_feature_apps`），後台「系統功能」頁可看到每個 App 有沒有參與每一項，並調整開關、頻率、通知對象（推播／Email）；`apps.operate` 可看、`apps.manage` 可改。
- App 讀 `GET /v1/apps/{app_id}/config` 的 `config.eco_features`：`{ dependency_alerts:{enabled}, uptime_watch:{enabled}, error_digest:{enabled}, weekly_backup:{enabled, weekday, keep} }`。沒有欄位視為 false。通知對象、網址清單只存在中央。
- App 要做的事見串接指令「三、18」與檢查清單第 42 項；App 不可自己另做一套通知。
- **每週備份（2026-11-27.5）**：中央自己的永久資料已由中央備份（`backups/<台北日期>/`，R2 bucket `hglobal-id-files`，星期與保留份數在後台「系統功能」頁）。App 備份自己的資料：在 `weekly_backup.weekday` 的台北 03:00 匯出到自己的 R2 `backups/<日期>/`，格式同中央（`<表名>.<序號>.ndjson` 每檔最多 5000 列、`README.txt` 還原說明、最後寫 `manifest.json`），表與欄位明確列出，不含 Amway、Token、雜湊、暫存資料與圖檔本體，只留最近 `keep` 份。還原須先在測試環境驗證，正式資料還原須杜杜龍核准。
- **截圖測試已永久刪除（杜杜龍 2026-11-28）**：不再是平台功能，不要加回來。
- 實際執行（巡檢、週報、備份）分別在後續 PR 實作；設定頁的「最近結果」由執行端回寫。
- **已開始執行：網站自動巡檢（uptime_watch）**：只在正式環境，中央排程每 5 分鐘醒一次，依後台設定的頻率（5～60 分鐘）對「系統功能」頁列出的網址發 GET（8 秒逾時、只算 2xx 正常）；連續失敗 2 次才算掛了，掛了與恢復各通知一次。通知＝站內通知（kind `eco.uptime`，給超級管理員）＋Email（正式 Worker 的 `send_email` 綁定，寄件人借用 `noreply@learn.hglobal1985.com`，收件人是超級管理員的聯絡信箱；信裡只有網站名稱、原因與時間）。手機推播要由 App 端轉送站內通知，尚未接上。網址只能是 hglobal1985.com 的 https。

## 6.19 App 之間的內部橋接與全體平台共用金鑰（2026-11-28.1，所有 App 一體適用）
杜杜龍 2026-11-28 決定：App 之間要互通資料時（第一個用途：行動大學通知頁的「繳作業」分頁），走伺服器對伺服器的內部橋接，即時讀取、不存副本。
- 金鑰由中央統一產生：`POST /v1/admin/platform/bridge-secret {rotate}`（超級管理員、10 分鐘內登入過、需 `WEBHOOK_SIGNING_KEY`）。金鑰＝HMAC(WEBHOOK_SIGNING_KEY, `app-bridge:<版本>`)，**所有 App 都是同一組**；版本存在 `platform_secrets`，「重新產生（全體同步）」只是版本加一（舊金鑰立刻失效）。金鑰本身不存資料庫、不進稽核（稽核只記版本）。
- 後台每款 App 的「平台設定」頁都有「③ 全體平台共用金鑰」區塊（綠、橘、橄欖三個區塊分別是 webhook 簽章金鑰、服務金鑰、共用金鑰），之後新接入的 App 自動顯示同一組；杜杜龍複製後貼進該 App Worker 的 Secret `APP_BRIDGE_SECRET`。
- App 端規則見串接指令「三、19」與檢查清單第 46 項。
- 三個金鑰區塊（webhook 簽章、服務金鑰、全體共用金鑰）都固定顯示「Cloudflare Secret 名稱」（`CENTRAL_WEBHOOK_SECRET`／`CENTRAL_SERVICE_SECRET`／`APP_BRIDGE_SECRET`，附複製名稱鈕）與 Cloudflare 的設定步驟，串接新 App 時照著做。

## 6.20 高度危險動作要打字輸入 ok（2026-11-28.2，所有 App 一體適用）
杜杜龍 2026-11-28 決定：全生態系統的網站、手機 App、後台，高度危險的動作（重新產生金鑰、永久刪除、還原資料、刪除帳號、影響全體的設定）不能只跳一般確認，必須讓使用者**手動輸入「ok」**後確定鈕才能按。
- 中央後台與會員網頁：`HG.confirmDanger(message, onOk)`（`src/web/assets/common.ts`）；已套用到停權／刪除會員、三種金鑰的重新產生與撤銷、停用或刪除 App、收緊 App 權限、刪除帳號。
- 行動大學與繳作業系統：共用確認面板的 `typeOk` 選項。
- 串接指令「三、20」與檢查清單第 47 項；新 App 照做。

## 6.21 後台危險操作改用 passkey（2026-11-28，ADR 0040；只影響中央後台，App 不用改）
- 管理員的危險操作不再要求重新登入 Google，改用 passkey 確認（10 分鐘內有效）；第一次先在後台「Passkey」分頁建立。會員自己的「刪除帳號」流程（三、9）不變。

## 6.22 永久取消二次登入（2026-11-28.3，所有 App 一體適用）
杜杜龍 2026-11-28 決定：全生態系統永久取消「為了安全再要求重新登入 Google（二次登入）」，包含會員自己刪除帳號。
- 會員刪除帳號：App 設定頁的確認視窗要手動輸入 ok（串接指令三、20），然後 `POST /v1/me/delete-account`（Bearer Access Token，body `{}`）；不再需要 `/v1/auth/nonce`、`/auth/google/start?purpose=delete_account`、`/v1/auth/reauth`、`reauth_token`（舊版 App 帶了也會被忽略；`/v1/auth/reauth` 端點暫時保留給舊版 App，不再需要）。
- 後台管理員的危險操作用 passkey 確認（6.21）；**第一把 passkey 任何有效的登入階段都能建立，不再要求剛登入過 Google**；已經有 passkey 後再加新的才要先用 passkey 確認。
- 新增功能不要再加「請重新登入」的要求，一律用輸入 ok。檢查清單第 36、47 項已更新。

## 6.23 會員編號固定與預設打勾（2026-12-03.1）
杜杜龍 2026-12-03 決定：①取消勾選「我是Amway會員」時，會員編號回到「固定的那一組隨機編號」（`members.reserved_number_country`／`reserved_number`；第一次隨機產生的那組，打勾時 `rememberRandomNumber` 記下，之後打勾又取消都回到同一組；沒有記錄的舊會員第一次取消時才產生並記下）。②migration 0038 一次性把所有正常會員設為已勾選（之後會員可自己取消）。③App 的基本資料視窗：新會員預設打勾可取消、取消後 Amway 欄位隱藏且可直接關閉；會員編號欄只顯示編號，國家由 App 背景判斷後送出。檢查清單第 48 項。

## 6.24 「非Amway會員」勾勾（2026-12-03.2，所有 App 一體適用）
杜杜龍 2026-12-03 決定：取代「我是Amway會員」勾選列。Amway 相關欄位（含會員編號）預設直接顯示；畫面只放「非Amway會員」勾勾（預設不勾），勾了＝非會員，這些欄位全部隱藏、不用填；隨時可改。API 不變（`PUT /v1/me/amway/enabled`，勾勾是 enabled 的相反）。新會員一建立就是 enabled:true；取消後會員編號回到固定的那一組（6.23）。基本資料畫面第一列「真實姓名｜會員編號」。中央會員頁面（/my/edit）已同步；檢查清單第 49 項。

## 6.25 會員編號必填、預設空白（2026-12-03.3，所有 App 一體適用）
杜杜龍 2026-12-03 決定：`GET /v1/me/profile` 的 `fields.member_number.customized`（true＝會員自己填過編號、false＝仍是系統隨機編號）。沒勾「非Amway會員」時，`customized` 為 false 的會員編號欄預設空白、必填、沒填不能儲存，算 Amway 欄位沒填完（觸發自動彈出）；勾了「非Amway會員」則隱藏、不必填。中央會員頁面（/my/edit）同步。檢查清單第 50 項。

## 6.26 用公開網址代碼找會員（2026-12-06.1，所有 App 一體適用）
- 先決條件：杜杜龍在後台「平台設定」替這款 App 勾選 `public_code` 欄位（沒勾 `403 field_not_allowed`）。
- `POST /v1/apps/<app_id>/members/resolve-code`（服務 token），body `{"code":"TW9475831"}`：國碼二碼＋編號，大小寫不拘。回 `{"member_id":"…"}`；已綁定的夫妻共用同一編號時回 `{"member_ids":["…","…"]}`。查不到、格式不對、會員沒登入過這個 App 一律 `404`（不說原因）。每個 App 每分鐘 120 次（`429`）。
- `members/lookup` 的 `fields` 可含 `public_code`（例如 `TW9475831`），用來把會員轉成網址。
- 規則與中央公開頁相同（現役會員的第一組編號；公開網址任何人都能看到，沒有另外的同意開關）。中央不寫日誌也不稽核編號；App 不保存編號與代碼對照（只放記憶體、最多 10 分鐘）。檢查清單第 51 項。
- **舊代碼永久有效（2026-12-09.5，所有 App 一體適用）**：會員改了國碼或會員編號後，舊代碼仍找得到同一位會員（不論改幾次）。`resolve-code` 先找目前代碼的會員；目前沒有人用這個代碼時才找以前用過它的會員，回 `200`、格式不變並多 `"moved": true`。App 收到 `moved: true` 要用 `members/lookup` 的 `public_code` 取得目前代碼，永久轉址（301／308）到新代碼網址；沒有 `moved` 照原樣顯示。舊代碼後來被別人當成目前編號時，以目前的主人為準。以前的會員仍須現役、登入過這個 App，否則 `404`；權限、流量限制、不落地的規定不變，App 不保存新舊對照。中央公開頁的舊網址也會轉到新網址。舊代碼存在 `public_code_history`（等同會員編號資料：不寫日誌與稽核內容、後台不顯示、刪除帳號時一起刪），從 2026-12-08 上線後才開始記錄，更早的變更無法補。檢查清單第 57 項。

## 6.27 會員職務指派（2026-12-07.1，所有 App 一體適用）
- `PUT /v1/eligibility/members/{member_id}/profile`，**呼叫者本人的 Token**（`amway.read`，不用服務 token）。body 只送要改的欄位：`rank`（獎銜代碼，見 `GET /v1/amway/field-definitions` 的 `rank.options`）、`job_title`（字串陣列或單一字串）、`education_system`（文字）、`education_center`（必須是中央「地區教育中心」詞庫內的名稱）。`null` 或空值＝清空。
- 權限全由中央判斷：超級管理員、總部秘書可改四個欄位；**中心已審核的審核員**只能改自己中心會員的 `rank`、`job_title`，不能改自己，送 `education_system`／`education_center` 一律 `403`；其他人 `403`；沒有 Token `401`。
- `422`：`not_in_vocabulary`（中心不在詞庫）、`not_an_option`（獎銜不在階梯）、沒送欄位或多送不認得的欄位；`404`：找不到或已停用的會員。任何欄位不合格就整筆不存。
- 回 `{member_id, fields, changed}`；獎銜、系統、中心視為已審核並通知會員；會員的其他 App 收到 `member.profile_changed`；每次呼叫都稽核（誰、App、會員、欄位名，不存姓名、信箱、值）。檢查清單第 52 項。

## 6.28 Amway 欄位「加入日期」join_date（2026-12-07.3，所有 App 一體適用）
- `GET /v1/amway/field-definitions` 多一個欄位 `join_date`（加入日期）：`type` 是新的 **`date`**，沒有 `options`，`scope` `amway.write`，不需審核，預設隱藏。App 依 `type` 渲染，沒見過的 type 不可讓整頁壞掉。
- 值是 `"YYYY-MM-DD"`（不能是未來日期、1900 年以前或不存在的日期），`null` 清空。讀 `GET /v1/me/amway` 的 `fields.join_date`（`amway.read`）；寫 `PUT /v1/me/amway/fields/join_date`，body `{"value":"2019-05-07"}`（`amway.write`；格式不對 `422`，`reason: format`；沒開 Amway 專區 `403 amway_disabled`）。
- 畫面：和生日一樣用「年、月、日」三個分開的下拉，三個都選齊才能儲存，全空＝清空，只選一部分要提示「年、月、日要選齊」。
- 其他 App 讀別人的：`members/lookup` 的 `fields` 含 `join_date`，需杜杜龍先在「平台設定」勾選。中央公開頁在會員設為公開時顯示「2019年5月7日」。檢查清單第 53 項。

## 6.29 會後會小組與會員名字建議（2026-12-08.1，所有 App 一體適用）
- 新 Amway 欄位 `after_meeting_group`（會後會小組）：規則和 `upline_platinum` 完全一樣（文字、最長 50 字、不需審核、預設公開、有關聯詞，pool 同名，管理員在後台「關聯詞」管理）。讀 `GET /v1/me/amway`（`amway.read`）、寫 `PUT /v1/me/amway/fields/after_meeting_group`（`amway.write`）；讀別人的用 `members/lookup`，需杜杜龍先在「平台設定」勾選。
- `GET /v1/vocab/suggestions?pool=…&q=…`：`pool` 是 `upline_platinum`、`after_meeting_group`、`upline_diamond` 時，`suggestions` 會先列出**已註冊、獎銜已審核通過且達門檻**的會員顯示名稱，再接關聯詞；另有 `member_suggestions`（只含名字那一份）。門檻：上手白金與會後會小組＝白金以上（含鑽石以上的全部獎銜）；上手鑽石＝鑽石以上。
- 只列啟用中、有開 Amway 專區、獎銜沒被本人設為隱藏的會員，不含提問者本人，只給顯示名稱。`q` 為空也會回名單（最多 100），有輸入字依符合字數排序（最多 8）。畫面：輸入框一點進去就打開清單，可直接點名字，也可自己輸入；存的是名字文字，不是會員 ID。檢查清單第 54 項。

## 6.30 會後會小組白金領導人：必填、無／不固定、預設同上手白金（2026-12-08.2，所有 App 一體適用）
- 欄位代碼 `after_meeting_group` 不變，label 改為「會後會小組白金領導人」（用欄位定義回的 label，不要寫死）。
- **必填**：開了 Amway 專區的會員沒有值時，`GET /v1/me/amway` 的 `missing` 含 `after_meeting_group`（最後一個）；畫面標「必填」、沒填不能儲存，也算 Amway 欄位沒填完而觸發 App 的自動彈出提醒。
- **「無」「不固定」** 兩個互斥勾選：值就是文字 `"無"`、`"不固定"`，都算已填寫，不會被記成關聯詞；勾了就停用並清空輸入框，取消勾選後輸入框回到預設內容。
- **預設內容（畫面行為，中央 API 不會自動填）**：從沒存過值時自動填入「上手白金」目前的內容；會員在上手白金輸入時這欄即時同步，直到會員手動改過就不再跟著變；可自由刪除、修改、點選建議。同步中的值是未儲存的變更。
- 讀寫同 6.29（`amway.read`／`amway.write`）。檢查清單第 55 項。

## 6.31 App 內查人：全部會員、加入時間排序與分頁（2026-12-08.3，所有 App 一體適用）
- `GET /v1/eligibility/staff` 新增參數：`scope=all`（不帶 `q` 時回全部啟用會員）、`order=newest|oldest`（預設 `newest`，依加入中央的時間；三種模式都適用）、`limit`（預設 20、最多 50）、`cursor`（上一頁的 `next_cursor`）。`scope=all` 與帶 `q` 的搜尋可分頁；`next_cursor` 為 `null` ＝ 最後一頁；`limit` 超出範圍或 `cursor` 不正確回 `422`。
- 不帶 `q` 也不帶 `scope` ＝ 有職務的會員（最多 200、不分頁，`next_cursor` 恆為 `null`），排序改為依加入時間。
- 每位會員多回 `joined_at`（ISO 8601，+08:00）與 `education_center`（沒填或沒開 Amway 專區為 `null`）；仍不給信箱、電話、會員編號。權限（`staff.manage`、App 勾選 `display_name`）與稽核不變。檢查清單第 31 項。

## 6.32 會員資料協助窗口（2026-12-09.1，所有 App 一體適用）
- 窗口＝可查看並代為修改負責範圍內會員基本資料的人。來源：中心已審核的審核員（自動帶自己中心）；超級管理員指定的範圍（中心、上手鑽石、上手白金、會後會小組白金領導人四種群組，或個別會員）。超級管理員與總部秘書處理全部會員。只有超級管理員能指定與移除。
- 用呼叫者本人的 Token（`amway.read`）：`GET /v1/eligibility/assist/me`（是不是窗口與範圍）、`GET /v1/eligibility/assist/members`（負責的會員，`order`、`limit`≤50、`cursor`、`q`、`scope_type`+`scope_value`）、`GET /v1/eligibility/members/{member_id}/profile`（看一位）、`PUT` 同一路徑（`rank`、`job_title`、`education_system`、`education_center`、`upline_platinum`、`upline_diamond`、`after_meeting_group`、`join_date`；窗口不能改自己；中心要在詞庫、日期不能是未來）。
- 超級管理員專用：`GET /v1/eligibility/assist/groups?type=…`（群組與人數）、`PUT assist/groups/alias`（`merge`／`split` 合併或拆開同一群組的不同寫法）、`GET assist/helpers`、`PUT assist/helpers/{member_id}`（`{scopes:[{type,value}]}` 整份取代）。比對不分空白、大小寫、全形半形；「無」「不固定」不算群組。
- 窗口看到的資料沒有信箱、電話、會員編號；需 App 已勾選 `display_name`；稽核只記誰、App、會員、欄位名稱。App 不保存名單、搜尋字與範圍。檢查清單第 56 項。

## 6.33 協助窗口的會員多帶職務 roles（2026-12-09.3，所有 App 一體適用）
- `GET /v1/eligibility/assist/members` 與 `GET /v1/eligibility/members/{member_id}/profile` 每位會員多一個 `roles`：`[{role, label, assignable}]`，內容與 `GET /v1/eligibility/staff` 的 `roles` 相同（含超級管理員、總部秘書等所有職務的中文名稱；沒有職務回空陣列）。權限與稽核規則不變。檢查清單第 56 項。

## 6.34 協助窗口代改多開放本名 legal_name（2026-12-09.4，所有 App 一體適用）
- `PUT /v1/eligibility/members/{member_id}/profile` 多一個欄位 `legal_name`（本名，文字、最長 50 字，`null` 或空白＝清空），共九個可代改欄位；權限同其他欄位（窗口只能改範圍內的會員、不能改自己；超級管理員與總部秘書可改全部）。
- 改了本名會通知會員（站內通知「管理人員已調整您的『本名』」），其他 App 收到 `member.profile_changed`（`fields` 含 `legal_name`）；稽核只記欄位名稱、不記值。檢查清單第 56 項。

## 6.35 全球獎銜：獎銜變成 43 階（2026-12-09.6，所有 App 一體適用）
- 「執行專才鑽石」以上 10 個獎銜各多一個「全球獎銜」版本，排在原獎銜的上一階，代碼是原代碼前加 `g_`（例如 `g_exec_diamond`、`g_f_crown_ambassador`），名稱是「全球獎銜」＋原名稱。最高一階是「全球獎銜創辦人皇冠大使」。
- 順序：… 創辦人鑽石 < 執行專才鑽石 < 全球獎銜執行專才鑽石 < 創辦人執行專才鑽石 < 全球獎銜創辦人執行專才鑽石 < 雙鑽石 < … < 皇冠大使 < 全球獎銜皇冠大使 < 創辦人皇冠大使 < 全球獎銜創辦人皇冠大使。
- 會員已填的獎銜代碼不變。「某獎銜以上」交給 `min_rank`（中央依順序判斷，自動包含全球獎銜）；App 自己比較時只用 `GET /v1/amway/field-definitions` 回的選項順序，不寫死清單、數量或代碼。
- 徽章：新獎銜的 `badge_url` 先顯示原獎銜的同一張圖（版本、畫布位置相同）；原獎銜換圖時一起換，杜杜龍也可在後台為全球獎銜另外上傳。檢查清單第 58 項。

## 6.36 會長自動可審核自己中心的申請（2026-12-09.7，所有 App 一體適用）
- 會長（`president`）不必另外指派審核員，就自動擁有「審核自己中心申請」的權限：範圍與審核員相同，只看得到、只能處理自己已審核教育中心的獎銜、中心申請；別中心的申請回 403，也不能把會員的中心改成別的中心。
- 中央後台審核頁與 `GET /v1/eligibility/reviews`、`POST /v1/eligibility/reviews/{id}/decision` 套用同一個規則；新申請的「待審核」通知也會送給同中心的會長（同中心沒有審核員也沒有會長時才送總部）。
- App 顯示審核入口時不要只看 `reviewer`；以 `GET /v1/eligibility/reviews` 是否回 200 為準。檢查清單第 59 項。

## 6.37 上手名字的關聯詞（2026-12-09.8，所有 App 一體適用）
- 會後會小組白金領導人（`after_meeting_group`）不再有自己的關聯詞：`field-definitions` 裡它的 `suggest` 改成 `upline_platinum`，會員輸入的名字存進「上手白金」（「無」「不固定」除外）。舊的 `pool=after_meeting_group` 仍可呼叫，回的是上手白金的建議。
- 同一個名字只放在最高的一邊：皇冠大使 ＞ 上手鑽石 ＞ 上手白金。中央在每次記錄、新增、改名、合併關聯詞後自動搬移（次數一起加過去）；較低的欄位仍會建議較高詞庫的名字，較高的欄位不建議較低詞庫的名字。
- 改名或合併較高詞庫的名字時，較低欄位裡會員填的同一個名字也會一起改。
- App 照 `suggest` 呼叫 `GET /v1/vocab/suggestions`，不寫死 pool、不自己去重。檢查清單第 60 項。

## 6.38 服務呼叫的速度（2026-12-09.9，所有 App 一體適用）
- `members/lookup` 的 `fields` 可一次放多個已授權欄位（例如 `rank`、`job_title`、`avatar`、`join_date`）。中央的資料庫查詢次數固定、各部分同時送出（含獎銜名稱與徽章），不隨欄位數變慢。請一次讀齊，不要一個欄位打一次。限制：只要有一個欄位沒授權，整批回 403 `field_not_allowed`。
- 服務端點（`POST /v1/service/token`、`members/lookup`、`members/resolve-code`、`contacts/lookup`、`POST /v1/vocab/suggestions`）回應帶 `Server-Timing: app;dur=<毫秒>`；新執行個體的第一個請求另加 `, cold`。只有總耗時，不含任何會員資料。
- 換 Token 維持原本做法（有效 10 分鐘，重複使用到快過期）。中央量測換 Token 在資料庫附近的機房中位數約 60 毫秒，不另開簽章式呼叫（ADR 0046）。檢查清單第 61 項。

## 6.39 獎銜代碼是官方英文名稱（2026-12-09.11，所有 App 一體適用；取代 2026-12-09.10）
- 每個獎銜的代碼是官方英文名稱，單字之間用底線 `_`（ADR 0047）：`Bronze`（15%銅章）、`Silver_Producer`、`Gold_Producer`、`Platinum`、`Ruby`、`Founders_Platinum`、`Founders_Ruby`、`Pearl`、`Sapphire`、`Founders_Sapphire`、`Emerald`、`Founders_Emerald`、`Diamond`、`Founders_Diamond`、`Executive_Diamond`、`Founders_Executive_Diamond`、`Double_Diamond`、`Founders_Double_Diamond`、`Triple_Diamond`、`Founders_Triple_Diamond`、`Crown`、`Founders_Crown`、`Crown_Ambassador`、`Founders_Crown_Ambassador`。
- 沒有官方英文的用 `Percent_` 開頭：`Percent_3`、`Percent_6`、`Percent_9`、`Percent_12`、`Percent_12_Basic`（12%初階）、`Percent_15`、`Percent_18`、`Percent_21`。全球獎銜在前面加 `GAR_`（例如 `GAR_Executive_Diamond`）。「無」仍是 `none`。
- 前台顯示英文用中央給的 `label_en`（`rank.options` 每個選項）、`rank_label_en`（`members/lookup` 含 `rank` 時、協助窗口的會員資料）：底線換成空格（`Founders Platinum`），百分比獎銜是 `3%`、`12% Basic`，「無」是 null。後台顯示代碼本身（有底線）。
- 舊代碼對照：`r03`→`Percent_3` … `r15b`→`Bronze` … `r21`→`Percent_21`；`silver`→`Silver_Producer`、`gold`→`Gold_Producer`；`f_` 開頭改成 `Founders_`、`g_` 開頭改成 `GAR_`；2026-12-09.10 短暫用過的無底線寫法（`FoundersPlatinum`）就是同一個代碼去掉底線。完整對照在 `src/amway/rank-codes.ts` 與串接指令三、6。
- 中央已把會員資料、審核申請、徽章索引都換成新代碼，回應一律是新代碼。過渡期間 App 送舊代碼或無底線寫法，中央仍會自動換成新代碼；舊的徽章網址也仍可顯示。
- App 要做的事：把自己資料庫存過的獎銜代碼照對照表換掉；程式不寫死任何代碼；英文名稱用 `label_en`；代碼有分大小寫，比對時不轉小寫。檢查清單第 62 項。

## 6.40 獎章版本（2026-12-09.12，所有 App 一體適用，ADR 0048）
- 獎章圖有三個版本：`2019_A60_PHOTO`（2019 A60 實拍版，**預設**）、`2019_A60_FLAT`（2019 A60 平面版，原本那一套）、`2016`（2016 版）。圖片是原圖、不壓縮，尺寸各不相同。
- 會員可以選自己喜歡的版本，所有 App 通用（2026-12-09.13 起只改變他自己看到的，見 6.41）。
  - `GET /v1/badge-sets`：公開、不用 Token，回 `{default, sets:[{id,label,is_default}]}`（依顯示順序）。
  - `GET /v1/me/badge-set`（amway.read）：回 `{set, chosen, default, sets}`；`chosen:false` 表示用的是預設。
  - `PUT /v1/me/badge-set`（amway.write）：`{"set":"2019_A60_FLAT"}`，`{"set":null}` 回到預設；沒有這個版本回 422 `invalid_field`（`details.reason: unknown_set`）。
- `field-definitions` 的 rank 選項：`badge_url`／`badge` 已經是這位會員選的版本的圖；`badge` 多了 `set` 與 `ref_height`；另有 `badges`（每個版本一筆 `{set, badge_url, badge}`，順序同 `sets`，那個版本沒有圖是 null），給選擇畫面當預覽。
- `members/lookup` 含 `rank`：多回 `badge_set`（2026-12-09.13 起 `rank_badge` 一律是預設版本，見 6.41）。
- 圖片網址改成 `/badges/<版本>/<代碼>.png?v=<版本號>`；舊的 `/badges/<代碼>.png` 仍顯示預設版本但只快取 1 小時。一律用 API 給的網址。
- 大小：（2026-12-09.13 起改成只顯示本體、每個一樣大，見 6.41；2026-12-09.14 起改成寬度一樣大，見 6.42。）
- 某版本沒有某獎銜的圖（2016 沒有 15%銅章、所以 18% 也沒有）時，API 自動給預設版本的圖。
- 檢查清單第 63 項。

## 6.41 獎章只顯示本體、樣式只有自己看得到（2026-12-09.13，所有 App 一體適用，ADR 0049）
- 杜杜龍 2026-12-09：各張獎章圖四周的透明空白不一樣多，照 6.40 的比例顯示會忽大忽小（例如實拍版 18% 銅章小到快看不見）。改成**只顯示獎章本體、每個一樣大**。
  - `badge` 多了 `art_left`、`art_right`（圖案本體的左緣、右緣像素，和 `art_top`、`art_bottom` 同一種量法；三套 71 張原圖已逐張量好，後台上傳新圖時自動量）。
  - 顯示：外框＝本體大小、超出隱藏；圖片照原比例縮放 `s = 92 ÷ (art_bottom − art_top)`，往左上移 `art_left × s`、`art_top × s`。本體一樣高，寬度照本體比例。圖檔不要裁切或重存。`ref_height` 不再用來決定大小。
  - 閃光球的 x 改用 `art_left`～`art_right` 的比例。
- **獎章樣式只有自己看得到**：會員選的版本只改變他自己看到的（他看所有人的獎章都用他選的版本），別人看他用的是別人自己選的版本。
  - `members/lookup` 的 `rank_badge` 一律是預設版本（`badge_set` 就是預設版本），只給沒有登入的訪客畫面用。
  - App 有登入會員時，顯示別人的獎章要拿那個人的 `fields.rank` 代碼，對照看的人自己的 `field-definitions`。
  - 「我的獎章樣式」的說明要寫「只有你自己看得到」。
- 檢查清單第 64 項。

## 6.42 獎章寬度一樣大、本體不含陰影（2026-12-09.14，所有 App 一體適用，ADR 0050）
- 杜杜龍 2026-12-09：6.41 的「本體一樣高」讓寬扁的獎章（例如皇冠）變得很寬、細長的變得很窄。改成**三套獎章樣式一律「寬度」一樣大**：
  - 只露出本體，本體寬度 = 這款 App 的獎章寬度 W（行動大學 W = 48），高度照本體比例 = W × (art_bottom − art_top) ÷ (art_right − art_left)。
  - 特別高的高度上限 = W × 1.67（W = 48 時 80），超過就等比例縮小（高度 = 上限、寬度跟著變窄）。
  - 獎章放在寬 W 的固定欄位裡左右、上下置中，整排對齊同一條中線；不可溢出被切掉。
  - 同一個 App 裡所有出現獎章的地方都用同一個 W。
  - 顯示做法不變：外框＝本體、超出隱藏、圖片照原比例縮放 `s = 外框寬 ÷ (art_right − art_left)` 再往左上移；圖檔不裁切、不重存。
- **本體範圍不含陰影**：平面版圖片自帶右下陰影、實拍版自帶左下陰影，原本的本體範圍有包含陰影，獎章看起來偏一邊。改成只算透明度 > 64 的像素（migration 0051 重新量了三套 71 張原圖；後台上傳新圖時也用同一個門檻）。App 照讀 `art_*` 即可。
- 閃光球大小以寬度 48 為基準。
- 中央會員中心後台的獎銜清單也用同一個標準（寬 48、最高 80、置中）。
- 檢查清單第 65 項。

## 6.43 獎章本身一樣寬（2026-12-09.15，所有 App 一體適用，ADR 0051）
- 杜杜龍 2026-12-09：實拍版的獎章是斜放的照片，6.42 讓「外框」一樣寬，斜得多的（鑽石約 24 度）看起來比較窄。改成讓**獎章本身從左到右的真實寬度**一樣大。
  - `badge` 多了 `plate_width`（獎章本身沿著斜邊量的真實寬度，圖片像素；本體透明度 > 64 的像素取最小外接斜矩形，比較接近水平的那一邊）與 `plate_display`（這套樣式的獎章本身要顯示多寬，以 App 基準寬 48 換算）。
  - 每套樣式的 `plate_display`（杜杜龍指定）：實拍版 34（＝鑽石原本的真實寬度）、平面版 40、2016 版 54。存在 `badge_sets.plate_display`。
  - 縮放比例 `s = (plate_display × B ÷ 48) ÷ plate_width`（B = App 的獎章基準寬，行動大學 48）；外框 = 本體 × s；高度上限 80 × B ÷ 48，超過等比例縮小。
  - 欄位寬 56 × B ÷ 48，獎章在欄位裡上下左右置中、整排同一條中線、不可被切掉。
- migration 0052 加欄位並填入 71 張原圖的量測值；後台上傳新圖時在瀏覽器量好一起送出（`plate_width` 查詢參數，可省略＝本體寬）。後台獎銜清單的預覽也照同一標準。
- 檢查清單第 66 項（取代第 65 項的寬度規則）。

## 6.44 獎章完整顯示含陰影、顯示寬度調整（2026-12-09.16，所有 App 一體適用，ADR 0052）
- 杜杜龍 2026-12-09：6.43 的「外框超出部分隱藏」把陰影切掉（平面版在右下、實拍版在左下），看起來像被裁切。改成**完整顯示，包括陰影**。
  - 大小與排版完全不變（排版只算本體 art_*），只改裁切：外框 `overflow: visible`，本體外的半透明陰影（透明度 1～64）畫在外框外，看得到但不佔版面。
  - 外框與圖片那一層 `pointer-events: none`（React Native `pointerEvents="none"`），不擋點擊。
  - 放獎章的卡片、清單列、欄位也不可 `overflow: hidden`，四周要留得下陰影（畫面上約 1～3 點）。
  - `badge` 多了 `full_left`、`full_top`、`full_right`、`full_bottom`（含陰影的範圍，透明度 > 0）；App 要預留陰影空間時照這個算，不要自己量。migration 0053 填入 71 張原圖的值，後台上傳新圖時自動量。
- 顯示寬度（杜杜龍 2026-12-09）：平面版 40 → 34、2016 版 54 → 58（實拍版 34 不變）；欄位寬 56 → 60 × B ÷ 48（放得下 2016 版的 58）。
- 中央後台獎銜清單的預覽照同一標準（不裁切陰影、欄位寬 60）。
- 檢查清單第 67 項。

## 6.45 非會員人物資料：已取消（2026-12-11.1，ADR 0053）
- 2026-12-11.1 原本新增 `/v1/apps/{app_id}/guest-profiles`；同一天杜杜龍更正：還沒註冊會員的上台者等資料只存在各 App 自己這邊，不存進中央。網址已移除、資料表已刪除（migration 0055；上線期間沒有任何資料）。
- 檢查清單第 68 項改成「已取消，各 App 不需處理」；版本號維持 2026-12-11.1，沒有其他變動。
- 綁定成會員時照現有做法：App 用協助窗口代填（assist/member）寫入會員的中央資料；獎銜、中心照舊只讀中央清單來檢查。


## 6.46 夫妻名單＋上手欄位顯示夫妻二人（2026-12-11.2，有上手欄位的 App，ADR 0054）
- 杜杜龍 2026-12-11：夫妻名單全平台共用一份，存在中央；上手白金、上手鑽石一律存夫妻的 display（例如「王小明&李小美」），會後會小組白金領導人可選單人或夫妻。
- 資料：`couples`（couple_id、a／b 的 name 與 member_id、first、short_name、display、source member_number|manual）與 `couple_keys`（比對鍵：會員、名字、目前與舊的 display；主鍵保證一個人只在一對夫妻裡）。migration 0056。
- 寫入轉換在中央：`writeAmwayField`、`staffAdjust`、`PUT /v1/me/amway/fields/*`、`PUT /v1/eligibility/members/{id}/profile` 都經過 `coupleValue`。
- `field-definitions` 三個欄位多 `couple_mode`（force／optional）；`GET /v1/vocab/suggestions` 加 `couple=force|optional`（預設 optional）。
- 管理：`GET|POST /v1/eligibility/assist/couples`、`PATCH|DELETE /v1/eligibility/assist/couples/{couple_id}`（超級管理員）；`DELETE` member_number 的那種＝解除夫妻綁定。讀取：`GET /v1/couples/resolve?name=`（服務 Token）。
- 綁定夫妻（POST /v1/me/spouse，2026-12-25 起先關閉，見 6.73）時自動加入名單；之前綁定的由排程（每 5 分鐘）與管理清單開啟時補建。display 改變時自動改寫會員存的舊 display，送 member.profile_changed。
- 檢查清單第 69 項（回報改為第 70 項）。

## 6.47 夫妻獎銜同步（2026-12-11.3，有獎銜欄位的 App，ADR 0055）
- 杜杜龍 2026-12-11：夫妻的獎銜永遠一樣，全部由中央儲存與執行，App 不做同步、不存副本。
- `rankHolders` 改成「本人＋相同會員編號綁定的配偶＋夫妻名單上已註冊的配偶」：會員本人、窗口代改、超級管理員、審核通過都在同一個 batch 寫給所有人；被連帶改的人收到 `amway.rank.synced` 通知、稽核 `amway.rank.couple_sync`。
- `couples.rank`（migration 0057）記這對的獎銜；配偶之後用 `PATCH .../couples/{id}` 帶 `{member_id}` 連上帳號時自動帶入。
- 新增或連帳號時兩人獎銜不同：409 `award_mismatch`（`details.members`、`couple_rank`），帶 `award`（代碼或 `higher`）重送。
- 審核：一人通過兩人生效，另一人等待中的申請 `superseded`＋`close_reason = couple_synced`；通知加「夫妻二人同步生效」。
- 讀取多 `award_synced_with`（members/lookup 有 rank 時、/v1/me/amway、協助資料、審核清單）；寫入回應多 `updated_members`。
- 檢查清單第 70 項（回報改為第 71 項）。


## 6.48 夫妻名字關聯詞、獎銜同步事件、中央後台夫妻名單（2026-12-11.4，ADR 0056）
- 杜杜龍 2026-12-11：綁定夫妻的名字欄要自動列出「已註冊會員」與「未註冊上台者」；中央與行動大學各有一頁可以綁定。
- 新事件 `member.rank_synced`（fields `["rank"]`）：配偶被連帶改獎銜時，和 `member.profile_changed` 一起在同一個 batch 排入（`rankSyncStatements` 改成 async，會員本人、窗口代改、超級管理員、審核通過四條路徑都有；以前只有窗口代改送 profile_changed）。改的本人不收 rank_synced。
- 名字關聯詞 `GET /v1/eligibility/assist/couples/people?q=`（App）與 `GET /v1/admin/couples/people?q=`（中央後台）：會員（`searchMemberIds` 全體範圍＋`memberBriefs`）→ 夫妻名單上的未註冊名字 → 各 App 的未註冊人名；`couple` 標出已在夫妻裡的人。
- 各 App 的未註冊人名不存中央：平台設定記「人名網址」（`app_people_sources`，migration 0058），中央用全體平台共用金鑰（`deriveBridgeSecret`）當場 `GET <網址>?q=&limit=10`，2.5 秒逾時就略過；`POST /v1/admin/apps/{app_id}/people-source/test` 測試。
- 中央後台「夫妻名單」分頁：`/v1/admin/couples`（GET、POST、PATCH、DELETE、people），權限 `couples.manage`（預設只有超級管理員）；App 路由同一套處理程式（`registerCoupleSet`），App 端也改用 `couples.manage` 判斷。
- 檢查清單第 71 項（回報改為第 72 項）。

## 6.49 夫妻兩人各自的顯示名稱、共同獎銜欄位（2026-12-11.5）
- 杜杜龍 2026-12-11：整對的「簡稱」拆成兩人各自的顯示名稱（`couples.a_short`／`b_short`，migration 0059），display＝兩人顯示名稱（沒填用名字）依先後用 & 相連；`short_name` 只為舊版相容保留。
- API：a／b 多 `short`；POST、PATCH 可帶；已註冊會員的 name 鎖住但 short 可改。display 改變照舊改寫已存的上手值。
- 中央後台夫妻名單：兩個名字欄下各有「顯示名稱」，加「共同獎銜」下拉（PATCH 隨時可帶 `award`）；會員／未註冊用圖示區分。
- 檢查清單第 72 項（回報改為第 73 項）。

## 6.50 夫妻獎銜「共用」或「各自維持」（2026-12-11.6）
- 杜杜龍 2026-12-11：夫妻獎銜可以共用，也可以各自維持；各自維持時名字後面用括弧顯示獎銜（「曾采婕（執行專才鑽石）&陳泰榮（翡翠）」）。會員綁定配偶、超級管理員綁定夫妻時都要先問。
- 資料：`couples.rank_mode`（shared／separate）、`a_rank`／`b_rank`（未註冊者的獎銜）、`spouse_bindings.rank_mode`（migration 0060）。
- 同步：`rankHolders`、`rankPartners`、`rankSyncStatements` 只算 rank_mode shared 的夫妻與綁定；各自維持的不同步。
- API：`POST /v1/me/spouse` 多 `rank_mode`；新增 `PATCH /v1/me/spouse {rank_mode}`；夫妻名單 POST／PATCH 多 `rank_mode`、`a.rank`／`b.rank`（已註冊的直接改本人獎銜）；回傳多 `rank_mode`、`rank_label`、`label`，人多 `rank`、`rank_label`；`/v1/couples/resolve` 多 `label`、`rank_mode`。
- 中央後台：編輯頁「夫妻的獎銜要共用，還是各自維持？」二選一（新綁定必選），各自維持時兩人各一個獎銜下拉；清單標題用 label。
- 檢查清單第 73 項（回報改為第 74 項）。ADR 0057。

## 6.51 非會員人名簿（2026-12-11.7）
- 杜杜龍 2026-12-11：還沒註冊會員的人（上台者、上手、配偶…）全生態系共用一份，存在中央，取代「只存 App 本地」（ADR 0053）。
- 資料：`people`（display_name、aliases、legal_name、job_title（JSON 陣列）、rank、education_system、education_center、upline_platinum、upline_diamond、after_meeting_group、join_date（年份或日期）、non_amway、merged_into、source_app）、`people_keys`（名字與其他寫法的比對鍵，整份不可重複）、`couples.a_person_id`／`b_person_id`（migration 0061）。
- API：`/v1/people`（App：讀取可用服務 Token，寫入要 `people.manage` 的會員 Token）與 `/v1/admin/people`（中央後台），兩邊同一套：清單、新增、讀一筆、修改、刪除、`lookup`、`import`（最多 500 筆）、`{person_id}/merge`（綁定會員）。
- 整合：上手欄位輸入其他寫法存成正式名字；改名時舊名字變成其他寫法、已存值與夫妻名單跟著改；夫妻沒註冊的一位依名字自動連到人名簿；夫妻名字關聯詞多列「人名簿」來源（帶 person_id）。
- 中央後台：新頁「人名簿」（搜尋、新增、修改、刪除要打 ok、綁定會員要打 ok）；夫妻名單編輯頁可選人名簿的人。
- 檢查清單第 74 項（回報改為第 75 項）。ADR 0058。

## 6.52 獎銜與職稱的英文簡稱（2026-12-11.8）
- 杜杜龍 2026-12-11 指定全生態系統一：全球獎銜→「GAR 」、執行專才鑽石→「EDC」、創辦人→「F.」，連續空白合併成一個（例如 全球獎銜創辦人執行專才鑽石 → GAR F.EDC）。規則唯一一份：`src/amway/rank-short.ts`。
- API：rank.options 多 `short_label`；members/lookup、`/v1/people`、協助窗口、夫妻名單（couple 與 a／b）、夫妻名字關聯詞多 `rank_label_short`。只供顯示，不可存。
- 會員個人資訊卡顯示完整名稱；中央後台夫妻名單、人名簿的清單與獎銜下拉改用簡稱。
- 檢查清單第 75 項（回報改為第 76 項）。ADR 0059。

## 6.53 白金以上自動看到自己的團隊（2026-12-12.1）
- 杜杜龍 2026-12-12：獎銜白金（Platinum）以上、審核通過的會員，自動可以查看自己團隊的夥伴名單（夫妻兩位都算）；只能看、不能改。
- 團隊＝其他會員的上手白金、上手鑽石、會後會小組白金領導人等於這位會員的名字（顯示名稱、本名、配偶名字、夫妻 display），比對同協助窗口群組。
- API：`GET /v1/eligibility/team/me`（is_leader、groups、member_count）、`GET /v1/eligibility/team/members`（欄位同 assist/members，多 relation、relations；type＋value、q、order、limit、cursor）。程式 `src/db/team.ts`、`src/api/app-team.ts`。
- assist/* 全部不變。檢查清單第 76 項（回報改為第 77 項）。ADR 0060。

## 6.54 判斷兩位會員是不是上下線（2026-12-12.2）
- `POST /v1/eligibility/team/related`，body `{member_ids}`（1～100），呼叫者本人的會員 Token；回 `{related: [{member_id, relation}]}`，relation＝upline／downline／both／none（相對於呼叫者）。
- 比對同「我的團隊」（6.53），夫妻視為同一組，不限獎銜；只回關係，不回個人資料。程式 `relatedTo`（`src/db/team.ts`）。
- 檢查清單第 77 項（回報改為第 78 項）。ADR 0061。

## 6.55 超級管理員代看某位會員的團隊（2026-12-12.3）
- `GET /v1/eligibility/team/me`、`GET /v1/eligibility/team/members` 多選填參數 `as_member_id`：只有 super_admin 可以帶（否則 403），回傳和那位會員本人呼叫完全一樣；格式不對 422、查不到或停用 404。
- 只能讀；每次代看寫稽核 `team.me.view_as`／`team.members.view_as`（呼叫者、被查看的會員、App、筆數），不通知會員。沒帶參數時行為不變。
- 檢查清單第 78 項（回報改為第 79 項）。ADR 0060 補記。

## 6.56 安麗新朋友、「不知道」、如何得知此 App？（2026-12-14.1）
- 杜杜龍 2026-12-14：`non_amway_label` 改「非安麗會員」；新增 Amway 欄位 `amway_newcomer`（type boolean）、`app_referral`（select，選項在 amway_options，migration 0062）、`app_referral_detail`（文字 50 字，只有 friend／line_group 可填）；三者不審核、不公開（`private_only`）。
- 安麗新朋友：必填只剩 `NEWCOMER_FIELDS`（join_date、upline_platinum、upline_diamond、education_system、education_center、app_referral），`amwayMissing` 多 newcomer 分支；勾非安麗會員時自動存 false。
- 「不知道」（`UNKNOWN_TERM`，`isUnknown`／`isPlaceholder`）：四個欄位可存，同「無」算已填、不進關聯詞、不算群組；系統不知道時中心可選中心或不知道；中心的不知道不審核。
- 關聯詞池 `app_referral_friend`（先列會員名字）、`app_referral_line_group`；代改 PUT 開放三個新欄位；協助資料與後台會員列表帶出。
- 中央會員中心頁（`src/web/assets/me.ts`）照同樣規則。品牌規定（AGENTS.md 第 6 節）改為會員資料欄位可用「安麗」。
- 檢查清單第 79 項（回報改為第 80 項）。ADR 0062。

## 6.57 會員編號新規則（2026-12-15.1）
- 杜杜龍 2026-12-15 定案：安麗事業經營者一定要本人輸入編號（沒輸入＝沒有編號）；安麗會員消費者可勾「不知道編號」改用系統自動編號；非安麗會員固定用系統自動編號、不可修改、不顯示。
- 狀態唯一一份：`numberState`（`src/profile/member-number.ts`）回 identity／own／auto／unknown／usable；系統自動編號＝`isSystemNumber`（國碼＋0 開頭）。`members.number_unknown`（migration 0063）。
- API：`GET /v1/me/profile` 的 member_number 多 auto、number_unknown、identity（customized 改為「目前是本人輸入的」）；`PUT /v1/me/profile/fields/number_unknown`；輸入檢查（7 位數、不可 0 開頭、不可是系統編號、非安麗會員不能改）；members/lookup 的 public_code 沒有可用編號回 null、每位多 auto；resolve-code 多 auto。
- 中央會員中心頁：消費者有「不知道編號」勾選；系統自動編號不顯示（頭像區、公開頁）。
- 檢查清單第 80 項（回報改為第 81 項）。ADR 0063。

## 6.58 會員編號取消位數限制（2026-12-15.2）
- 杜杜龍 2026-12-15 更正：每個國家的安麗會員編號格式不同，取消「剛好 7 位數」（`manualNumberProblem` 不再回 seven_digits）；仍然只能數字、不可 0 開頭、不可是系統自動編號，技術上限 20 碼。
- 檢查清單第 81 項（回報改為第 82 項）。

## 6.59 邀請註冊：中心和邀請人相同就免審核（2026-12-15.3）
- 杜杜龍 2026-12-15：`PUT /v1/me/amway/fields/education_center` 多選填欄位 `referrer_member_id`。第一次填中心（從未核准、從未送審）、邀請人已核准的中心等於送出的值、邀請人不是自己 → 直接核准（status approved）；否則照原流程。
- 程式：`referrerSameCenter`（`src/db/amway.ts`）；審核紀錄一筆 status approved、close_reason `referrer_same_center`；稽核 `amway.review.auto_approve`（referrer_member_id）。
- 檢查清單第 82 項（回報改為第 83 項）。ADR 0064。

## 6.60 同一部裝置只登入一次、更新絕不登出（2026-12-15.4）
- 杜杜龍 2026-12-15：(1) App 的 refresh token 不再輪替、重複使用不作廢（`rotateAppRefresh`，取消 refresh_reuse；舊 OIDC 流程重複使用也只拒絕那一次）；(2) 一次性登入通行證 `POST /v1/auth/transfer`、`/redeem`（`login_transfers`）；(3) 會員通行金鑰 `/v1/me/passkeys*`、`/v1/auth/passkey/*`（`member_passkeys`，rpId＝上層網域 `passkeyRpId`）；(4) 把關：`test/quick-login.test.ts` 鎖住會作廢登入的原因清單與 migration，`scripts/check-repo-policy.mjs` 擋下刪除或作廢登入資料的 migration。migration 0064。
- 檢查清單第 83 項（回報改為第 84 項）。ADR 0065。

## 6.61 通行金鑰：不符合條件就整個跳過（2026-12-15.5）
- 杜杜龍 2026-12-15 更正：App 先判斷裝置符不符合建立條件（有螢幕鎖、瀏覽器支援），不符合就跳過快速登入、不顯示任何提示；符合才顯示建立畫面；沒建立成功不顯示錯誤、直接進 App，7 天後再問、最多 3 次。只改串接指令三、28 與檢查清單第 83 項的文字，中央程式不變。

## 6.62 通行金鑰：沒建立成功就永久不再詢問（2026-12-15.6）
- 杜杜龍 2026-12-15 再更正：建立畫面只問一次，沒成功（取消或錯誤）就永久不再詢問；只有會員手動登出後再手動登入才重新判斷條件、再問一次。取代 6.61 的「7 天後再問、最多 3 次」。只改串接指令文字，中央程式不變。

## 6.63 是不是寰宇的人由中央回答（2026-12-16.1）
- members/lookup 可以要 `hglobal`（true／false／null）與 `identity`（business／consumer／non_amway）；人名簿的每個人多 `hglobal`。規則只在中央（`src/amway/hglobal.ts`），App 不要另寫。
- 這兩個結果可以長期存進 App 資料庫（不受 1 日快取限制）：收到 fields 含 hglobal／identity 的 member.profile_changed 立刻重查、每天整批重查、會員刪除時一起刪。
- 結果改變時中央送 member.profile_changed（本人修改立刻送，其他途徑 5 分鐘內）。見 ADR 0066。

## 6.64 切換身分不會弄丟本人輸入的會員編號（2026-12-16.2）
- 切成非安麗會員或「不知道編號」時中央記住本人輸入的編號，切回時自動還原（被別的會員占用就不還原）。App 切換身分後重新讀取編號即可。見 ADR 0067。

## 6.65 是不是寰宇：中心不影響結果（2026-12-16.3）
- 系統是寰宇就是 true，中心「無」不再算非寰宇。中央已重算並對改變的會員送 member.profile_changed（fields hglobal）。App 不必改程式。見 ADR 0066 更正段。

## 6.66 非寰宇只看系統一條（2026-12-16.4）
- hglobal 只有 true／false：系統是寰宇才是 true，其他（含沒填、不知道）一律 false；中心、身份不參與。App 拿掉自己的判斷，只用中央的值。見 ADR 0066 定案段。

## 6.67 孤兒審核通知秘書＋超級管理員；過期通知自動完成（2026-12-19.1）

- 審核通知對象：有同中心審核員或會長 → 只通知他們；沒有（孤兒審核）→ 所有總部秘書＋所有超級管理員，同一人兩種身分只通知一次（2026-11-24 起就是這樣，這次確認並寫清楚）。
- 修正：會員重送、取消申請、夫妻同步或後台直接調整讓舊申請不再等待審核時，舊申請的「等待審核」通知也標成已完成（以前會留在待辦裡）。正式站已一次補完舊資料。
- App 不用改，檢查清單第 88 項。

## 6.68 LINE／Apple 登入、連結登入方式、合併重複帳號（2026-12-20.1）

- `GET /v1/auth/providers`：已開通的登入方式（公開）。`/auth/{provider}/start`、`POST /v1/auth/{provider}`（google／line／apple）流程與參數相同；回應多 `provider`、`linked`，回傳網址多 `provider`。LINE／Apple 的 id_token 是中央簽的短期憑證，App 原樣送回。
- 自動連結：已驗證的真實信箱和唯一一位會員相同 → 加到那位會員（`linked:true`）。Apple 代轉信箱不比對。
- `GET /v1/me/identities`（LINE 帶 `subject`＝LINE userId）、`POST /v1/me/identities/link-code` ＋ `start?link=`、`DELETE /v1/me/identities/{provider}`（`last_identity`、`identity_in_use`）。
- 合併（超級管理員的會員 Token）：`GET /v1/members/merge-suggestions`、`GET /v1/members/merge-preview`、`POST /v1/members/merge`；事件 `member.merged {kept, dropped}`；補抓 `GET /v1/apps/{app_id}/members/merged?since=`（服務 Token）。
- 細節：ADR 0068、串接指令三、30、檢查清單第 89 項；杜杜龍的設定步驟：`docs/login-providers-setup.md`。

## 6.69 合併帳號不用重新登入（2026-12-20.2）

- 被併掉帳號的登入全部改掛到保留的帳號，不作廢。`POST /v1/auth/refresh` 回應多 `member_id`；App 比對後發現不同就改用新的編號並重讀會員資料，不可以把人登出。檢查清單第 89 項 (4)。

## 6.70 登入一次永久保留：中央自己記住瀏覽器（2026-12-20.3）
- 原因：正式站 14 天內 29 位會員被要求重新登入，中央並沒有登出他們；是瀏覽器清掉 App 的網頁儲存空間，而「整頁跳去 /auth/sso/adopt」沒成功時中央沒記到瀏覽器。
- 和會員中心同一個主網域、且登記在 `web_origins` 的網頁版，呼叫 `/v1/auth/*` 帶 `credentials: "include"`：中央在登入、每次換 Token 時補記並續期 `__Host-hgid_sso`（`src/api/browser-remember.ts`）。
- 新端點 `POST /v1/auth/sso/restore {app_id, device_label?}`：背景 fetch，有記住就回 `restored:true` 加一組新 Token，沒有回 `restored:false`；其他來源 403。
- `POST /v1/auth/logout`、`/logout-all` 從網頁版呼叫時一併忘記瀏覽器（按了登出就是登出）。
- App 沒帶 `device_label` 時從 User-Agent 判斷粗略名稱。

## 6.71 會員中心暫時連不上不等於沒有權限（2026-12-23.1）
- 暫時性錯誤回 503＋`Retry-After: 2`（錯誤代碼仍是 `server_error`）；問得太頻繁是 429＋`Retry-After: 60`。
- App：5xx、429、逾時、連線中斷是「不知道」，不可以當成沒有權限、沒有職務或登出；只有 401／403 與 200 的內容才算答案。「不知道」不寫進快取；查詢類可自動重問，寫入類不可以。
- 原因與修正見 ADR 0069。Workers 的模組層變數不可以放 Promise。

## 6.72 用量保全與自動暫停（2026-12-24.1）
- 獨立 Worker `hglobal-guard` 每 5 分鐘檢查整個寰宇 Cloudflare 帳號的用量，寄信通知，必要時要求 App 暫停背景工作。後台「用量」頁可以看、可以恢復。
- App 接法：`services: [{ "binding": "GUARD", "service": "hglobal-guard", "entrypoint": "Gate" }]`，背景工作開始前 `await env.GUARD.paused("<App 代號>")`：`null` 照常、`{ at, reason }` 先不做。記憶體可放 60 秒；問不到就照常做。
- 只能用在背景工作（AI、轉檔、批次、排程、佇列）；登入、看課程、報名絕對不可以受影響。工作留著不遺失，恢復後接著做。
- 新的 App、資料庫要登記在 `guard/src/apps.ts`。設計與判斷規則見 ADR 0070、`guard/README.md`。

## 6.73 四件急件（2026-12-25.1，ADR 0071）
- **會員自己綁定夫妻先關閉**：`POST /v1/me/spouse` 一律 403 `spouse_binding_closed`；`PATCH` 不能改成共用。夫妻一律由超級管理員在夫妻名單登記，等改成雙方同意才成立再開放。讀取與解除不變。
- **登入類的次數上限**：照每一個登入每分鐘 30 次；同一個對外位址合計每分鐘 1200 次。會場大家用同一個 Wi-Fi 不會再互相擋到。App 收到 429 照舊稍後再試，不可以當成登出。
- **從 App 打開會員中心後台**：金鑰這類危險操作要用 passkey 確認，不會因為剛從 App 打開就放行。
- **會員中心自己的每週備份**補齊全部永久資料（含安麗資料、審核、人名簿、夫妻名單）；App 自己的備份規則不變，仍然不可以有安麗資料。
- App 要做的事：檢查清單第 94 項。
