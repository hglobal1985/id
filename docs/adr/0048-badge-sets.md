# ADR 0048：獎章版本（會員可選的徽章圖組）

- 日期：2026-12-09
- 決定者：杜杜龍

## 背景
杜杜龍提供三套安麗歷年獎章圖（2019 A60 實拍、2019 A60 平面、2016），要換掉原本的一套徽章（原本那套就是平面版）、預設用實拍版，並開放 API 讓會員在任何 App 裡選自己喜歡的版本。圖要保留原圖、不壓縮。

## 決定
- 新表 `badge_sets`（id、label、sort_order、is_default）；`rank_badges` 加 `set_id`，主鍵改成（set_id, value）。原本的資料搬成 `2019_A60_FLAT`；`2019_A60_PHOTO`（預設）與 `2016` 由 migration 0049 寫入（圖片尺寸與圖案上下緣是從原圖量出來的）。全球獎銜與 18% 在同一套裡沿用原獎銜的圖（`image_of`）。
- 會員的選擇存 `member_badge_sets`（沒有列＝預設）。刪帳號時刪除；每週備份包含三張表。
- R2 位置 `badges/<版本>/<代碼>.png`，公開網址 `/badges/<版本>/<代碼>.png?v=<版本號>`（一年 immutable）。舊網址 `/badges/<代碼>.png` 顯示預設版本、只快取 1 小時；舊的 `badges/<代碼>.png` 檔經杜杜龍要求（2026-12-09「移除原本的獎章圖」）刪除。
- 圖片照原檔保存，不壓縮、不限定 380×720：上傳限 PNG、每邊 ≤ 4000、≤ 4 MB；`badge` 多回 `set` 與 `ref_height`（該版本最高那張圖的高度），App 用「顯示高度 = 92 × height ÷ ref_height」維持同一版本內獎銜越高圖越大。
- 某版本沒有某獎銜的圖時，API 與公開網址都改給預設版本的圖（例如 2016 沒有 15%銅章）。
- API：`GET /v1/badge-sets`（公開）、`GET /v1/me/badge-set`（amway.read）、`PUT /v1/me/badge-set`（amway.write，`{set}`，null＝回到預設）。`field-definitions` 的 rank 選項給會員選的版本的圖，另有 `badges` 陣列列出每個版本；`members/lookup` 的 `rank_badge` 照被查的會員自己選的版本，多回 `badge_set`。
- 後台「獎銜徽章」上方切換版本，各版本分別上傳、更換、移除。
- 串接指令 2026-12-09.12（三、13、檢查清單第 63 項）。
