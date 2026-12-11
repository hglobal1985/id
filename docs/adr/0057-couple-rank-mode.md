# ADR 0057：夫妻獎銜「共用」或「各自維持」、兩人各自的顯示名稱

- 日期：2026-12-11（杜杜龍決定）

## 背景
ADR 0055 規定夫妻的獎銜永遠相同。杜杜龍 2026-12-11 修正：有些夫妻要維持各自的獎銜；各自維持時，獎銜要用括弧顯示在名字後面；會員綁定夫妻時要詢問要共用還是各自維持；後台也要能分別設定兩人的獎銜。同一天也把整對的「簡稱」拆成兩人各自的顯示名稱（串接指令 2026-12-11.5，migration 0059）。

## 決定
1. 每對夫妻（`couples.rank_mode`）與每個相同會員編號的綁定（`spouse_bindings.rank_mode`）記「shared／separate」，預設 shared（舊資料與舊版 App 行為不變）。綁定產生的夫妻名單那一筆跟著綁定的值，任一邊改都一起改。
2. 只有 shared 才同步獎銜（`rankHolders` 等三處加條件）。separate 時已註冊的人用自己審核通過的獎銜，未註冊的人記在 `a_rank`／`b_rank`。
3. 後台（超級管理員）在各自維持時可直接改已註冊會員的獎銜：等同後台調整（`staffAdjust`），只改那一個人，並送 `member.profile_changed`。
4. 顯示文字 `label` 只在讀取時算（共用＝display；各自＝「名字（獎銜）&名字（獎銜）」），不存進上手欄位：上手欄位存的仍是 display，獎銜變動時不必改寫會員資料。
5. separate → shared：兩人不同時照 ADR 0055 回 409 award_mismatch 讓人選；會員自己改（PATCH /v1/me/spouse）時取較高的。shared → separate：每人留著現在的獎銜。

## 影響
串接指令 2026-12-11.6、檢查清單第 73 項（回報改第 74 項）；integration-guide 6.50；migration 0060。
