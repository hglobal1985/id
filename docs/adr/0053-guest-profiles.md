# ADR 0053：非會員人物資料（guest profiles）

- 日期：2026-12-11（杜杜龍決定）

## 背景
寰宇行動大學課程的上台者有些不是會員，App 只好自己存他們的本名、獎銜、中心等資料，違反「Amway 資料不得被 App 保存」（三、7）與「中央定義的資料以中央為準」。杜杜龍要把這些人的資料改放中央，並能在他們加入會員後合併。

## 決定
1. 新資料表 `guest_profiles`（migration 0054）：每款 App 各自一份（`app_id`），`display_name` 在同一 App 內不重複（`name_key` 用詞庫同一套正規化：NFKC、去前後空白、合併空白、小寫）。其他欄位與會員基本資料同名同規則（`education_system`、`education_center`，不另取 system／center）；`join_date` 多允許只有年份；`non_amway` 布林。
2. 網址 `/v1/apps/{app_id}/guest-profiles`：新增、讀一筆、清單搜尋、lookup、修改、刪除、merge、import。寫入只限超級管理員（中央角色 super_admin）用在這款 App 登入的會員 Token；讀取另外允許這款 App 的服務 Token（顯示給訪客）。
3. 錯誤沿用中央格式：欄位錯誤 422 `invalid_field`＋`field_key`／`reason`（不另開 400 invalid_rank）；重名 409 `duplicate_name`；已綁定 409 `already_merged`。
4. merge 在一個 D1 batch 裡完成：會員的 Amway 欄位走「審核員直接調整」同一組敘述（`staffAdjustStatements`，算已核准、通知會員）、本名與頭銜走 `writeFieldStatements`、`non_amway` 改 `members.amway_enabled`、標記 `merged_into` 並清空其他欄位、寫稽核；之後送 `member.profile_changed`。只有年份的 `join_date` 不能帶給會員（422 year_only）。
5. 新增、修改、刪除、merge、import 寫稽核（只記欄位名稱與筆數）；刪除是真刪除。會員刪除帳號時刪掉 `merged_into` 指向他的那筆。
6. 「新會員本名與非會員資料相同時通知超級管理員」先不做（本名不是必填、同名機率高，容易誤報）；超級管理員可用清單搜尋自行比對。

## 影響
串接指令 2026-12-11.1：三、21、檢查清單第 68 項（回報改第 69 項）；integration-guide 6.45；`app-guest-profiles.ts`、`db/guest-profiles.ts`；`db/amway.ts` 抽出 `staffAdjustStatements`、`db/profile.ts` 抽出 `writeFieldStatements`（行為不變）。
