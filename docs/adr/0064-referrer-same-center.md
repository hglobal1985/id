# ADR 0064：邀請註冊的中心和邀請人相同就免審核

- 日期：2026-12-15（杜杜龍決定）

## 背景
行動大學新增「邀請註冊」：朋友用會員的專屬連結註冊時，預先帶入邀請人的系統、中心、上手。寰宇會員的中心原本一律要人工審核（ADR 0026 之後的規則）。杜杜龍要求：新會員的中心和邀請人的中心相同時直接通過。

## 決定
1. `PUT /v1/me/amway/fields/education_center` 多選填欄位 `referrer_member_id`；核准與否只由中央判斷。
2. 三個條件全部成立才自動核准：① 會員的中心從未核准、從未送審（第一次填，一人一次）；② 邀請人啟用中，且他已核准的中心＝送出的值；③ 邀請人不是自己。不成立就照原流程，不回錯誤。
3. 留紀錄：amway_review_requests 一筆 status approved、close_reason `referrer_same_center`（沒有審核人）；稽核 `amway.review.auto_approve` 記邀請人 member_id。
4. 風險與取捨：邀請人的 member_id 是 App 帶來的，中央無法驗證「真的是被他邀請」；知道某位已核准會員 member_id 的人，第一次填中心時可以藉此免審核。member_id 不公開、只能用一次、只影響自己的中心，杜杜龍接受這個取捨；串接指令要求 App 伺服器依邀請碼查出 member_id，不採用前端傳來的值。

## 影響
串接指令 2026-12-15.3：新增三、27，檢查清單第 82 項（回報改第 83 項）；integration-guide 6.59。沒有 migration。
