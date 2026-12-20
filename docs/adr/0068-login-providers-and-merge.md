# ADR 0068：LINE 登入、Apple 登入、一個會員多種登入方式、管理員合併重複帳號

日期：2026-12-20　決定者：杜杜龍（行動大學提出需求）

## 背景
很多人反映註冊太複雜：Google 登入在 iPhone 上步驟多、常忘記密碼。杜杜龍要在 Google 之外加上 LINE 與 Apple 登入，全寰宇 App 共用，所以做在中央。已登入的會員一個都不能被登出，既有端點只能加欄位。

## 決定
1. **資料**：新表 `member_identities`（provider＋subject → member_id），一位會員可以有多列。`members.google_sub` 保留（不能空、不能重複）：用 LINE／Apple 建立的會員放 `line:<userId>` 這類代號。現有會員的 Google 在 migration 0067 搬一份進來；登入時找不到那一列但 `members.google_sub` 對得上，就當場補（部署空檔的保險）。
2. **登入方式開關**：金鑰放 Worker 機密設定（`LINE_CHANNEL_ID`、`LINE_CHANNEL_SECRET`、`APPLE_SERVICES_ID`、`APPLE_TEAM_ID`、`APPLE_KEY_ID`、`APPLE_PRIVATE_KEY`），都設定了才開通；`GET /v1/auth/providers` 只列開通的。
3. **App 流程和 Google 相同**：`/auth/{provider}/start` → 登入方式 → `/login/{provider}/callback` → 回 App → `POST /v1/auth/{provider}`。LINE／Apple 交給 App 的 id_token 是中央簽的短期憑證（裡面是驗證過的身分），因為 LINE 的憑證用頻道密鑰簽、Apple 的名字只在第一次的表單裡，App 無從驗證也拿不到。Apple 用 form_post 回來（跨站 POST 不帶 Cookie），中央先回一頁立刻換成同網址的 GET。
4. **自動連結**（取代「只認 Google sub、同信箱也算不同人」）：新的登入方式給的是已驗證的真實信箱，而且剛好只有一位會員的已驗證登入信箱相同，就加到那位會員。Apple 代轉信箱、沒信箱、沒驗證、同信箱兩位以上都不連結。
5. **會員自己連結**：一次性代碼（10 分鐘、綁定 App 與會員、綁定開始的瀏覽器）；已經屬於別人回 `identity_in_use`，不搬。取消連結時至少留一種。
6. **管理員合併**：只有超級管理員，用本人在 App 的會員 Token（`/v1/members/merge-*`）。drop 的登入方式、通行金鑰、職務、通知、審核紀錄、人名簿綁定搬到 keep；衝突欄位預設留 keep，`take` 指定的用 drop，只有 drop 有的自動帶過來；drop 關閉；drop 的登入不作廢，全部改掛到 keep（見下方更正）。drop 有夫妻綁定時拒絕（請改成保留那個帳號），避免夫妻與共用獎銜的資料被拆壞。事件 `member.merged {kept, dropped}`＋補抓端點。稽核與 `member_merges` 只記欄位代碼。
7. **會員中心網站**：開通兩種以上才出現登入方式選擇頁，記住上次用的那一種。

## 影響
- 串接指令 2026-12-20.1：三、30、檢查清單第 89 項；integration-guide 6.68；杜杜龍的設定步驟在 `docs/login-providers-setup.md`。
- 【2026-12-20.2 更正，杜杜龍決定】被併掉的帳號不用重新登入：`login_sessions`、`app_sessions`、`device_sso`、`oauth_refresh_tokens` 的 member_id 改成 keep。舊的 Access Token（sub 還是 drop）最多 15 分鐘後失效，Refresh 換到 keep 的 Token；`POST /v1/auth/refresh` 回應多 `member_id` 讓 App 發現編號換了。「登入作廢原因」清單不加 `merged`。
- 之後若要支援「兩邊都有夫妻綁定」的合併，另開 ADR。
