<p align="center">
  <img src="assets/banner.png" alt="AGY Lazy Prompt — Google Antigravity 一鍵常用提示詞與 AI 建議回覆" width="100%" />
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>繁體中文</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

# AGY Lazy Prompt

> **別再重複手打相同的開發引導提示詞。** **AGY Lazy Prompt** 為 **Google Antigravity** 新增原生右側面板（**Lazy Prompt**），整合**情境感知 AI 建議回覆**、**一鍵常用提示詞**（拖曳排序、`{{input}}` 變數填空、JSON 匯入／匯出）以及**按需彈出的 Quick Composer**——透過官方 MCP Apps SDK 直接送出**真實使用者訊息**，並原生調用 Antigravity 內建模型於背景生成建議，**免 API Key**、**免額外 CLI**、**不殘留側邊欄對話**。

https://github.com/user-attachments/assets/1858c5d4-befe-40ad-9e7d-2d15ca564fa7

---

## 8 秒工作流

1. **0–3s · 回覆完成即自動建議** — 在面板開啟 **`Auto`**；每當 Antigravity 完成一輪回覆，非阻塞 `Stop` Hook 會觸發背景無頭 Sidecar（可選 **`Fast`** / **`Balanced`** / **`Deep`**），根據你目前的開發階段（規劃中、剛改完程式碼、測試失敗、或準備提交）自動草擬 3 則高槓桿下一步回覆。
2. **3–6s · 一鍵送出真實使用者訊息** — 點擊任一卡片（或按快捷鍵 **`1`**–**`3`**）**立即送出**為目前對話中的真實使用者訊息；或選擇 **`Edit & send`**（**`⇧1`**–**`⇧3`**），底部 Quick Composer 僅在編輯時彈出微調，按 **`⌘↵`** / **`Ctrl+↵`** 送出後即自動收合。
3. **6–8s · 變數填空與上下文附加** — 點擊含 `{{input}}` 的常用提示詞即可就地填空送出（或在編輯器中自動選取 `{{input}}`），亦能將可重用備註直接附加至下一則訊息的 Context Pill。

---

## 一行安裝（免建置、免 API Key）

AGY Lazy Prompt 內建已預先打包的單檔介面（`ui/dist/app.html`），**零執行期 npm 相依套件**——不需 `npm install`，也不需申請任何 API Key。

> **系統需求**：`PATH` 中具備 `node`（`>= 22`）。

**方法 A — Antigravity CLI（最快）：**
```bash
agy plugin install https://github.com/ShawTim/agy-lazy-prompt
```

**方法 B — 手動 `git clone`（免裝 `agy` CLI）：**

*macOS / Linux：*
```bash
mkdir -p ~/.gemini/config/plugins && \
  git clone https://github.com/ShawTim/agy-lazy-prompt.git ~/.gemini/config/plugins/agy-lazy-prompt
```

*Windows (PowerShell)：*
```powershell
New-Item -ItemType Directory -Force "$HOME\.gemini\config\plugins" | Out-Null
git clone https://github.com/ShawTim/agy-lazy-prompt.git "$HOME\.gemini\config\plugins\agy-lazy-prompt"
```

接著在 **Google Antigravity App** 中：

1. **重新載入 Antigravity 一次**：重啟 Antigravity（或在 **Customizations > Installed** 將 **Lazy Prompt** 關閉再開啟），讓 Antigravity 載入外掛並自動啟動背景建議服務。
2. **開啟並釘選面板**：在任一對話右側 **Side Panel** 點擊 **`+`** → **Lazy Prompt**（可對分頁點右鍵 → **Pin Tab** 跨對話常駐）。
3. **選擇性開啟自動建議**：**`Auto`** 預設為 **關閉（OFF）**，不會未經同意在背景執行；若希望每輪回覆完成後自動草擬建議，在面板打開 **`Auto`** 即可（已取消／錯誤回合及重複觸發皆會自動跳過）。

---

## 為什麼採用 Hybrid MCP App + Headless Sidecar 架構？

AGY Lazy Prompt 結合 Antigravity 官方 **MCP Apps SDK（`@modelcontextprotocol/ext-apps`）** 與 **Headless Sidecar** 兩者的優勢：

- **100% 真實使用者對話氣泡**：透過 `app.sendMessage({ role: "user" })` 發送，每次點擊都是純正的使用者回合（絕非系統包裝訊息），並原生支援 `app.updateModelContext()` 上下文附加。
- **零重複側邊欄入口**：Sidecar 以純無頭模式運作（`"has_web_ui": false`），因此 Side Panel 的 **`+`** 選單與左側欄只會出現單一 **Lazy Prompt** 入口。
- **零 Context Window 膨脹**：對模型僅暴露 **1 個極簡唯讀入口工具**（`open_prompt_deck`），只回傳 `{ ok: true, opened: true }`；所有狀態、CRUD 與建議工具皆設為 `_meta.ui.visibility: ["app"]`，完全不佔用模型上下文。
- **自動跟隨使用中對話＋可選釘選**：獨立追蹤各對話的 Workspace、Git 狀態、對話脈絡與建議。已釘選的側邊面板預設會自動跟隨目前切換的對話，也可點擊頂部 **Pin** 圖示（或下拉選單）鎖定特定對話。
- **安全驗證的暫時對話清理**：無頭 Sidecar 透過 Antigravity 官方模型層級別名（`flash_lite` / `flash` / `pro`）呼叫 `product.v1.ConversationService`——建立後立即歸檔隱藏，讀取回覆後在 `finally` 驗證 `metadata.tags`（`prompt-deck-ephemeral`）與非專案屬性才執行 `DeleteConversation`，啟動時亦會清理異常殘留，確保絕不誤刪任何使用者對話。
- **非阻塞生命週期 Hook**：`hooks.json`（`SessionStart` + `Stop`）以跨行程檔案鎖（`0600`）更新 `active-session.json`，搭配隔離的忽略清單（`ignored-ids.json`）與可觀測的背景狀態回報，絕不阻塞 Agent 回圈。

```mermaid
flowchart LR
  UI["Lazy Prompt MCP App (ui/dist/app.html)"] -->|"app.sendMessage + updateModelContext"| Chat["Active Antigravity Chat (Real User Bubble)"]
  UI <-->|"app-only tools/call"| MCP["MCP Server (server/mcp-server.mjs, 0 runtime deps)"]
  Hook["SessionStart + Stop Hook (non-blocking)"] -->|"active-session.json (0600)"| Store[("~/.config/antigravity-prompt-deck")]
  MCP <--> Store
  Hook -.->|"202 Auto-Suggest"| Bridge["Headless Sidecar Bridge (127.0.0.1 + X-Bridge-Token)"]
  MCP <-->|"/suggest"| Bridge
  Bridge -->|"Create → Poll → Verified Delete"| Conv["ConversationService (Fast / Balanced / Deep)"]
```

---

## 核心功能

- **直覺三檔速度／深度（零硬編碼模型名稱）**：自由切換 **`Fast`**、**`Balanced`** *（預設）*、**`Deep`**，直接對應 Antigravity 官方層級別名，免維護易過期的模型版本字串。
- **階段感知建議回覆**：結合近期對話脈絡與即時 `git status` / `git diff --stat`，自然延續你的對話語言，並即時顯示手動與自動建議的執行狀態與錯誤重試。
- **內建 5 則資深工程師預設提示詞**：
  1. *Root-cause first (no edits)* — 先追查確切 `file:line` 根因與權衡方案，確認後再動手修改。
  2. *Audit uncommitted diff* — 以 Staff Engineer 標準審查 `git diff HEAD`，略過風格瑣碎，專抓真實 Bug、競態條件與缺漏測試。
  3. *Run tests & fix root cause* — 跑測試並最小化修復根因，絕不削弱斷言或跳過測試。
  4. *Simplify recent changes* — 精簡冗餘分支與重複邏輯，同時維持行為與介面不變。
  5. *Prep commit & PR summary* — 檢查遺留除錯碼並起草簡潔的 Conventional Commit 與 PR 摘要。
- **按需彈出編輯器＋拖曳排序＋簡潔 `⋯` 選單**：平時隱藏底部輸入框不佔畫面，點擊 **`Edit & send`** 才彈出並於送出後自動收起；左側把手可拖曳排序，刪除支援即時 **`Undo`** 復原。
- **`{{input}}` 範本防護**：對含 `{{input}}` 的提示詞執行 **`Edit & send`** 會自動反白標記方便直接輸入取代，並防止誤送未替換的 `{{input}}`。
- **一鍵 JSON 匯出／匯入**：輕鬆與團隊分享自訂提示詞包（`.json`）。
- **即時主機佈景主題同步**：透過 `applyDocumentTheme` 與 `applyHostStyleVariables` 自動貼合 Antigravity 所有淺色與深色主題。

---

## 快捷鍵一覽

| 快捷鍵 | 功能 |
| :--- | :--- |
| **`1` – `3`** *（非輸入框焦點）* | 直接**送出**第 1–3 則建議回覆至目前對話 |
| **`⇧1` – `⇧3`**（`Shift+1 – 3`） | 彈出 Quick Composer 進行 **`Edit & send`** |
| **`⌘↵`** / **`Ctrl+Enter`** *（編輯器內）* | 送出 Quick Composer 內容至目前對話 |
| **`/`** *（非輸入框焦點）* | 聚焦搜尋篩選常用提示詞 |
| **`Esc`** | 關閉選單／彈窗／Quick Composer，取消拖曳或清除搜尋 |

---

## 本機開發與驗證

需要 Node.js `>= 22`：

```bash
npm ci
npm run build
npm test
```

---

## 授權條款

採用 [MIT](LICENSE) 授權。打包進 `ui/dist/app.html` 之第三方開源套件聲明詳見 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

*本專案為 Google Antigravity 非官方社群外掛，與 Google 無隸屬或背書關係。*
