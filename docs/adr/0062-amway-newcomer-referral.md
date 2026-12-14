# ADR 0062：安麗新朋友、專用值「不知道」、如何得知此 App？

- 日期：2026-12-14（杜杜龍決定）

## 背景
剛接觸安麗的新朋友註冊時，很多欄位（獎銜、會後會小組、上手是誰）還不知道，卻被要求必填；也沒有地方記錄新朋友是從哪裡知道這個 App。杜杜龍決定：加「安麗新朋友」勾勾、四個欄位可以存「不知道」、加「如何得知此 App？」，並把「非 Amway 會員」改名「非安麗會員」。

## 決定
1. 三個新欄位都放在 Amway 欄位（`amway_field_values`，不另開資料表）：`amway_newcomer`（新型別 boolean）、`app_referral`（select，五個固定代碼，名稱在 amway_options，migration 0062）、`app_referral_detail`（文字 50 字）。三者不審核、`private_only`（不能設公開、公開頁不顯示）。讀寫沿用 /v1/me/amway 與 PUT /v1/me/amway/fields/<key>，全生態系共用一份。
2. 安麗新朋友為 true 時，必填只剩 join_date、upline_platinum、upline_diamond、education_system、education_center、app_referral（`NEWCOMER_FIELDS`、`amwayMissing` 的 newcomer 分支）；沒勾時必填規則不變。勾「非安麗會員」時自動存 false。
3. 「不知道」和「無」同等級（`isPlaceholder`）：算已填、不進關聯詞、不是真的中心（資格、審核分派、徽章都不算）、不算協助窗口與團隊的群組。系統是「不知道」時中心可選中心清單或「不知道」；中心的「不知道」不審核。中央不檢查「不知道」是否搭配安麗新朋友（兩種值都接受），畫面規則由各 App 照串接指令做。
4. app_referral_detail 只有 friend／line_group 可填，關聯詞池各一個（`app_referral_friend` 先列已註冊會員名字、`app_referral_line_group`）；換選項時中央清空。
5. 代改（協助窗口、超級管理員）開放三個新欄位；協助資料、members/lookup、後台會員列表與明細帶出。
6. 品牌用語：AGENTS.md 原本規定不用「安麗」中文名稱；杜杜龍 2026-12-14 決定會員資料欄位改用「安麗」（非安麗會員、安麗新朋友），隱私說明與其他既有文字不改。

## 影響
串接指令 2026-12-14.1：新增三、25，檢查清單第 79 項（回報改第 80 項）；integration-guide 6.56；migration 0062。
