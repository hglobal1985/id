# ADR 0054：夫妻名單與上手欄位顯示夫妻二人

- 日期：2026-12-11（杜杜龍決定）

## 背景
上手白金、上手鑽石常是一對夫妻，會員有人填先生、有人填太太，同一組上手被拆成好幾種寫法。杜杜龍要全平台共用一份夫妻名單，上手欄位一律顯示夫妻二人。

## 決定
1. 資料表 `couples`、`couple_keys`（migration 0056）。display＝short_name，否則「排前面的名字&排後面的名字」（半形 &、不加空格，最多 50 字，和上手欄位同長）。`couple_keys` 的 `m:<member_id>`、`n:<名字>` 是主鍵，一個人同時只在一對夫妻裡（409 already_in_couple）；`d:<display>` 存目前（display）與舊的（old_display）顯示文字，舊的仍可轉換。名字比對用詞庫的 normTerm（NFKC、去前後空白、合併空白、小寫）。
2. 欄位模式 `COUPLE_MODE`：upline_platinum、upline_diamond＝force（名字或 display 都存成目前 display）；after_meeting_group＝optional（只有 display 轉換，單人不動）。轉換放在最底層的 `writeAmwayField`、`staffAdjust`，路由層再先轉一次（比對「有沒有改」與回傳值才正確）。field-definitions 加 `couple_mode`，vocab/suggestions 加 `couple` 參數（預設 optional，舊 App 不會少看到東西）。
3. 綁定夫妻（相同會員編號）時自動加入名單（source member_number、binding_id）；兩人已在同一對手動名單裡就改連到這個綁定；有人在別對或名字被用掉就略過（綁定本身不受影響）。之前的綁定由每 5 分鐘的排程與管理清單補建。解除綁定（會員自己、關閉 Amway、刪帳號、管理頁）一律刪掉名單上的那一筆；管理頁解除 member_number 的那種＝`unbindSpouse`（新增 staffId：兩人都收到通知、稽核記超級管理員）。刪帳號時手動名單只拿掉 member_id，名字保留。
4. 建立時改寫上手白金、上手鑽石裡等於兩人名字的值；display 改變時改寫三個欄位裡等於舊 display 的值（單人不動）；改寫後送 member.profile_changed、寫一筆 `couple.values_rewritten` 稽核。解除時不改已存的值。
5. 管理 API 放在 eligibility/assist 底下，只限超級管理員（App 內登入）；`GET /v1/couples/resolve` 給服務 Token。

## 影響
串接指令 2026-12-11.2：三、21、檢查清單第 69 項（回報改第 70 項）；integration-guide 6.46。
