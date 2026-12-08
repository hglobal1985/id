# ADR 0047：獎銜代碼改成官方英文名稱

- 日期：2026-12-08
- 決定者：杜杜龍

## 背景
獎銜代碼原本是自訂縮寫（`r15b`、`f_platinum`、`g_exec_diamond`）。杜杜龍要以徽章圖檔的官方英文名稱為準，之後也要把官方英文名稱顯示在前台，所以代碼不用縮寫代替 Founders。

## 決定
- 代碼＝徽章圖檔名的英文部分（`Bronze`、`FoundersPlatinum`…）；沒有官方英文的百分比獎銜用 `Percent<n>`（12%初階是 `Percent12Basic`），全球獎銜在前面加 `GAR`（杜杜龍 2026-12-08 選定）；「無」維持 `none`。
- 對照表只寫在 `src/amway/rank-codes.ts`（不依賴框架，有單元測試）；migration 0047 用同一份對照改掉 `amway_options`、`amway_field_values`（value 與 pending_value）、`amway_review_requests` 與 `rank_badges`（value 與 image_of）。測試確認兩邊一致。
- 相容：所有收獎銜代碼的入口（`validateAmwayValue`、資格判斷的 `min_rank`、公開徽章網址）都先經過 `currentRankCode`，舊代碼自動換成新代碼；回應一律是新代碼。這是過渡，App 依串接指令 2026-12-09.10 換掉自己存的舊代碼。
- 徽章圖：部署前先把 R2 的 `badges/<舊代碼>.png` 複製到 `badges/<新代碼>.png`（正式與測試都做）；舊檔案暫時保留，刪除要另外經杜杜龍同意。
- 代碼允許大寫英文字母（`[A-Za-z0-9_]`）。稽核紀錄裡過去的舊代碼不改（歷史紀錄）。
