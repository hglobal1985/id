# 開通 LINE 登入與 Apple 登入：杜杜龍要做的設定（白話步驟）

程式已經上線，但要等下面的設定做完、金鑰放進 Cloudflare，LINE／Apple 的登入按鈕才會出現。做到一半不會影響現有的 Google 登入。
金鑰只貼在 Cloudflare 後台，**不要貼在對話、Email 或 GitHub**。

## 一、LINE 登入

1. 用寰宇官方帳號的管理者帳號登入 https://developers.line.biz/console/ 。
2. 點進**寰宇官方帳號（Messaging API）所在的那一個 Provider**。一定要同一個 Provider，這樣同一個人在 LINE 登入和在官方帳號的代號才會一樣（LINE 雲頻道才能自動認人）。
3. 按「Create a new channel」→ 選「**LINE Login**」。
   - Channel name：寰宇會員中心（會顯示在授權畫面）
   - App types：勾 **Web app**
   - 其他照畫面填，按 Create。
4. 進到新頻道的「**LINE Login**」分頁 → Callback URL 填：
   `https://id.hglobal1985.com/login/line/callback`
   （測試站另外一行：`https://hglobal-id-staging.<workers 子網域>.workers.dev/login/line/callback`，可以先不填）
5. 「**Basic settings**」分頁：
   - 「Linked LINE Official Account」選寰宇官方帳號（授權畫面才會出現「加入好友」的勾選）。
   - 「**Email address permission**」按 Apply，照畫面上傳一張「會員同意提供信箱」的說明截圖送審（免費）。審核沒過之前會員照樣能登入，只是拿不到信箱。
6. 頻道最上面把狀態從 Developing 改成 **Published**（不改的話只有管理者自己能登入）。
7. 記下「Basic settings」裡的 **Channel ID** 和 **Channel secret**。

## 二、Apple 登入

登入 https://developer.apple.com/account → 「Certificates, Identifiers & Profiles」。

1. **App ID**（左邊 Identifiers → 右上角選 App IDs）：找到行動大學的 App ID（`com.hglobal1985.learn`；還沒有就按 + 建一個），勾選 **Sign In with Apple** 後存檔。
2. **Services ID**（Identifiers 右上角改選 Services IDs → 按 +）：
   - Description：寰宇會員中心
   - Identifier：`com.hglobal1985.id.web`（這個就是之後要填的 Services ID）
   - 建好後點進去，勾 **Sign In with Apple** → Configure：
     - Primary App ID：選上一步的 App ID
     - Domains and Subdomains：`id.hglobal1985.com`
     - Return URLs：`https://id.hglobal1985.com/login/apple/callback`
   - 存檔。（現在的 Apple 後台不用再放驗證檔到網站；如果畫面要求下載驗證檔，請告訴 AI，由 AI 放上去。）
3. **金鑰**（左邊 Keys → 按 +）：
   - Key Name：HGlobal Sign in with Apple
   - 勾 **Sign In with Apple** → Configure → 選同一個 Primary App ID → 存檔 → Register。
   - 按 Download 下載 `.p8` 檔（**只能下載一次**，請收好）。畫面上的 **Key ID** 記下來。
4. 右上角帳號名稱旁邊（或 Membership 頁）有 **Team ID**（10 個字），記下來。

## 三、把金鑰放進 Cloudflare

Cloudflare 後台 → Workers & Pages → **hglobal-id** → Settings → Variables and Secrets → Add。六個都選類型「**Secret（密鑰）**」：

| 名稱 | 值 |
|---|---|
| `LINE_CHANNEL_ID` | LINE 的 Channel ID |
| `LINE_CHANNEL_SECRET` | LINE 的 Channel secret |
| `APPLE_SERVICES_ID` | `com.hglobal1985.id.web` |
| `APPLE_TEAM_ID` | Apple 的 Team ID |
| `APPLE_KEY_ID` | 金鑰的 Key ID |
| `APPLE_PRIVATE_KEY` | 用記事本打開 `.p8` 檔，整個檔案的內容全部貼上（從第一行「BEGIN PRIVATE KEY」那行到最後一行「END PRIVATE KEY」那行，都要包含） |

按 Deploy 存檔。LINE 的兩個填完 LINE 就開通，Apple 的四個填完 Apple 就開通，可以分開做。

## 四、確認

打開 https://id.hglobal1985.com/v1/auth/providers ，看到 `line`、`apple` 就是開通了；各 App 的登入按鈕會自動出現。
做完告訴 AI「LINE／Apple 金鑰放好了」，AI 會實際登入測試一次。
