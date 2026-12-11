# ADR 0055：夫妻獎銜同步

- 日期：2026-12-11（杜杜龍決定，行動大學提出）

## 背景
相同會員編號綁定的夫妻原本就共用獎銜（`rankHolders`、`shareRankOnBind`），但夫妻名單（ADR 0054）上手動建立的夫妻沒有。杜杜龍規定夫妻的獎銜永遠一樣，所有夫妻規則都由中央執行。

## 決定
1. `rankHolders` 加上夫妻名單上已註冊的配偶；所有獎銜寫入（`writeAmwayField` 立即生效時、`staffAdjust`、`decideReview` 通過）已經對全部 holders 在同一個 batch 寫入，另加 `rankSyncStatements`：更新 `couples.rank`、通知被連帶改的人（`amway.rank.synced`）、稽核 `amway.rank.couple_sync`。
2. `couples.rank` 記這對的獎銜；配偶未註冊時就靠它，之後 PATCH 連上 member_id 時帶入。
3. 新增夫妻或連帳號時，兩人（含 couples.rank）的獎銜不同就回 409 `award_mismatch`，超級管理員帶 `award`（代碼或 `higher`）重送；套用時只對獎銜不同的那一位寫一次（holders 會帶到另一位）。
4. 審核通過時，另一人等待中的獎銜申請結案：`status = superseded`、`close_reason = couple_synced`（migration 0057 新增欄位；沿用既有狀態值，避免 App 的狀態列舉多一種）。
5. 讀取回 `award_synced_with`（配偶 member_id、未註冊的名字或 null），寫入回 `updated_members`；被連帶改的會員也送 member.profile_changed（窗口代改路徑）。
6. 解除夫妻不動獎銜。

## 影響
串接指令 2026-12-11.3（三、21 補充）、檢查清單第 70 項（回報改第 71 項）；integration-guide 6.47。
