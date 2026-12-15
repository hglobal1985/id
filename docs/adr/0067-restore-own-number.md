# ADR 0067：切換身分不會弄丟本人輸入的會員編號

- 日期：2026-12-16（杜杜龍決定）

## 背景
杜杜龍 2026-12-16 03:01 在會員中心切成「非安麗會員」再切回，本人輸入的 TW9475831 被換成系統編號 TW0008649，各 App 又要他重填。原因：切成非安麗會員時改用系統編號，切回時沒有還原。

## 決定
1. `members.own_numbers` 記最近一次本人輸入的整份編號（JSON）。所有寫入編號的路都經過 `replaceNumbersStatements`：第一組不是系統編號就更新它；換成系統編號時不動。migration 0066 用現有的本人編號補上。
2. `restoreOwnNumbers`：切回安麗會員、取消「不知道編號」、取消「安麗新朋友」時呼叫。目前第一組已是本人編號就不動；沒記過就維持沒有可用編號；第一組被別的會員用了就不還原（稽核 member_number.reset {restored:false, reason:taken_by_other}）；其他幾組被占用就略過。成功時 number_customized=1、稽核 {restored:true}、送 member.profile_changed。
3. 切成系統編號時的稽核改成 {restored:false, to_system:true, reserved}（原本的 restored 指「沿用保留的系統編號」，容易誤會）。
4. 會員中心編輯頁的「非安麗會員」勾選下方加提醒。

## 影響
串接指令 2026-12-16.2：三、26 新增一段、檢查清單第 85 項（回報改第 86 項）；integration-guide 6.64。現有資料只有杜杜龍一位需要補救（已直接還原）。
