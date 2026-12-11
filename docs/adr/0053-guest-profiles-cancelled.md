# ADR 0053：非會員人物資料（guest profiles）——已取消

- 日期：2026-12-11（杜杜龍決定，同日取消）

## 經過
串接指令 2026-12-11.1 曾新增 `/v1/apps/{app_id}/guest-profiles`（資料表 guest_profiles，migration 0054）。同一天杜杜龍更正：還沒註冊中央會員的上台者等資料，一律只存在各 App 自己這邊（例如行動大學），不存進中央。

## 決定
1. 移除全部 guest-profiles 網址與程式；migration 0055 刪除 guest_profiles 資料表（正式站上線期間 0 筆資料、0 筆相關稽核）。0054 檔案保留，因為正式站已套用過。
2. 串接指令版本號維持 2026-12-11.1（已經發出），檢查清單第 68 項改成「已取消，各 App 不需處理」，不另外通知 App 更新。
3. 非會員之後註冊成會員時，App 用現有的協助窗口代填（assist/member）寫入；App 檢查獎銜、中心時照舊只讀中央清單（field-definitions、vocab/suggestions?pool=education_center）。中央不新增任何東西。

## 後續
2026-12-11 杜杜龍改變決定：非會員資料改存中央人名簿，見 ADR 0058（取代本決定的「只存 App 本地」）。
