# 用量保全（Worker `hglobal-guard`）

每 5 分鐘檢查整個寰宇 Cloudflare 帳號的用量，換算成錢，異常就寄信，必要時要求 App 暫停背景工作。設計與判斷規則見 [ADR 0070](../docs/adr/0070-usage-guard.md)。

| 檔案 | 做什麼 |
|---|---|
| `src/prices.ts` | 官方額度與價錢（**改價時只改這裡**，並更新查證日期） |
| `src/apps.ts` | 有哪些 App、各自的資料庫與 Worker、可不可以暫停 |
| `src/usage.ts` | 查用量、換算成錢 |
| `src/judge.ts` | 決定要不要通知、要不要暫停（只有判斷，不碰網路） |
| `src/guard.ts` | 一輪檢查、寄信、用量頁要的資料、恢復 |
| `src/store.ts` | 資料表與加密 |
| `src/index.ts` | 排程與兩個內部入口：`Settings`（會員中心後台）、`Gate`（各 App） |

- **新增 App 或資料庫**：改 `src/apps.ts`，補測試。會員登入、看課程所在的功能絕對不可以靠 `Gate` 決定能不能用。
- **測試**：`npx vitest run test/guard.test.ts test/usage-admin.test.ts`。`test/helpers/guard-sample.ts` 是 2026-12-24 的真實用量，和手算的帳單核對過。
- **部署**：跟著會員中心的正式部署一起（`.github/workflows/deploy.yml`），測試沒過就不部署。帳號編號由 GitHub Secret 帶入，不寫進檔案。
- **金鑰**：只能在後台「用量」頁貼，不可以寫進程式、對話或日誌。
- **不要碰**繁星（starry.phd）的 Cloudflare 帳號，它有自己的保全。
