# ADR 0061：判斷兩位會員是不是上下線（team/related）

- 日期：2026-12-12（杜杜龍決定）

## 背景
App 有「資料開放給自己團隊的上線與下線」的規則（行動大學的 Line儲存櫃）。ADR 0060 只讓白金以上查自己的下線名單，查不到「某位會員的上線是誰」，也不該讓 App 自己比對名字。

## 決定
1. 新增 `POST /v1/eligibility/team/related`（body member_ids，最多 100 位），用呼叫者本人的會員 Token，回每位相對於呼叫者的關係：upline／downline／both／none。
2. 比對與 ADR 0060 同一套（`src/db/team.ts` 的 `relatedTo`）：下線的上手白金、上手鑽石、會後會小組白金領導人等於上線的名字（顯示名稱、本名、配偶名字、夫妻 display），套用合併別名。夫妻視為同一組。
3. 不限獎銜；只回關係，不回任何個人資料；本人、自己的配偶、查不到或停用的會員一律 none（不透露會員是否存在）。
4. 稽核 `team.related`（呼叫者、App、筆數）。

## 影響
串接指令 2026-12-12.2：三、24 多一條，檢查清單第 77 項（回報改第 78 項）；integration-guide 6.54。沒有 migration。
