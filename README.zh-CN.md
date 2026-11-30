<p align="center">
  <img src="assets/banner.png" alt="AGY Lazy Prompt — Google Antigravity 一键常用提示词与 AI 建议回复" width="100%" />
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-TW.md">繁體中文</a> · <strong>简体中文</strong>
</p>

# AGY Lazy Prompt

> **告别重复手打相同的开发引导提示词。** **AGY Lazy Prompt** 为 **Google Antigravity** 新增原生右侧边栏（**Lazy Prompt**），集成了**上下文阶段感知 AI 建议回复**、**一键常用提示词**（拖拽排序、`{{input}}` 变量填空、JSON 导入/导出）以及**按需弹出的 Quick Composer**——通过官方 MCP Apps SDK 直接发送**真实用户消息**，并原生调用 Antigravity 内置模型在后台生成建议，**免 API Key**、**免额外 CLI**、**不残留侧边栏对话**。

https://github.com/user-attachments/assets/1858c5d4-befe-40ad-9e7d-2d15ca564fa7

---

## 8 秒工作流

1. **0–3s · 回复完成自动草拟建议** — 在面板打开 **`Auto`**；每当 Antigravity 完成一轮回复，非阻塞 `Stop` Hook 会触发后台无头 Sidecar（可选 **`Fast`** / **`Balanced`** / **`Deep`**），结合当前开发阶段（方案设计、刚改完代码、测试报错或提交前审计）自动生成 3 条高价值下一步回复。
2. **3–6s · 一键发送真实用户消息** — 点击任意卡片（或按快捷键 **`1`**–**`3`**）**直接发送**为当前会话的真实用户消息；或点击 **`Edit & send`**（**`⇧1`**–**`⇧3`**），底部 Quick Composer 仅在编辑时弹出微调，按 **`⌘↵`** / **`Ctrl+↵`** 发送后自动收起。
3. **6–8s · 变量填空与上下文附加** — 点击包含 `{{input}}` 的常用提示词即可就地填空发送（或在编辑器中自动高亮选中 `{{input}}`），也支持将复用说明直接附加到下一条消息的 Context Pill。

---

## 一行安装（免构建、免 API Key）

AGY Lazy Prompt 内置预构建的单文件界面（`ui/dist/app.html`），**零运行时 npm 依赖**——无需 `npm install`，也无需任何 API Key。

> **前置条件**：`PATH` 中已安装 `node`（`>= 22`）。

**方式 A — Antigravity CLI（最快）：**
```bash
agy plugin install https://github.com/ShawTim/agy-lazy-prompt
```

**方式 B — 手动 `git clone`（无需安装 `agy` CLI）：**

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

随后在 **Google Antigravity App** 中：

1. **重载一次 Antigravity**：重启 Antigravity（或在 **Customizations > Installed** 中将 **Lazy Prompt** 关闭再开启），让 Antigravity 加载插件并自动启动后台建议服务。
2. **打开并固定面板**：在任意对话右侧 **Side Panel** 点击 **`+`** → **Lazy Prompt**（右键标签页 → **Pin Tab** 即可跨对话常驻）。
3. **按需开启自动建议**：**`Auto`** 默认为 **关闭（OFF）**，不会未经同意在后台运行；若希望每轮对话完成后自动生成建议，在面板开启 **`Auto`** 即可（已取消/报错回合与重复触发会自动跳过）。

---

## 为什么采用 Hybrid MCP App + Headless Sidecar 架构？

AGY Lazy Prompt 融合了 Antigravity 官方 **MCP Apps SDK（`@modelcontextprotocol/ext-apps`）** 与 **Headless Sidecar** 的优势：

- **100% 真实用户消息气泡**：通过 `app.sendMessage({ role: "user" })` 发送，每次点击都作为真正的用户输入进入对话（绝非系统包装消息），同时支持 `app.updateModelContext()` 上下文附加。
- **零重复侧边栏入口**：Sidecar 以纯无头模式运行（`"has_web_ui": false`），Side Panel 的 **`+`** 菜单和左侧栏只会显示唯一的 **Lazy Prompt** 入口。
- **零上下文窗口膨胀**：对模型仅暴露 **1 个极简只读入口工具**（`open_prompt_deck`），仅返回 `{ ok: true, opened: true }`；其余状态、CRUD 与建议工具均设为 `_meta.ui.visibility: ["app"]`，对模型完全不可见。
- **自动跟随当前会话 + 可选固定**：独立追踪每个会话的 Workspace、Git 状态、对话记录与建议。固定后的侧边栏默认会自动跟随你切换的活动对话，也可点击顶部 **Pin** 图标（或下拉菜单）锁定指定对话。
- **安全校验的临时会话清理**：无头 Sidecar 使用 Antigravity 官方模型档位别名（`flash_lite` / `flash` / `pro`）调用 `product.v1.ConversationService`——创建后立即归档隐藏，读取回复后在 `finally` 校验 `metadata.tags`（`prompt-deck-ephemeral`）和非项目属性后才执行 `DeleteConversation`，启动时也会自动清理异常残留，绝不误删任何用户对话。
- **非阻塞生命周期 Hook**：`hooks.json`（`SessionStart` + `Stop`）通过跨进程文件锁（`0600`）更新 `active-session.json`，配合隔离的忽略列表（`ignored-ids.json`）和可观测的后台状态反馈，绝不阻塞 Agent 执行。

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

## 核心特性

- **简洁三档速度/深度（零硬编码模型名）**：自由切换 **`Fast`**、**`Balanced`** *（默认）*、**`Deep`**，直接映射 Antigravity 官方档位别名，无需维护易过期的模型版本字符串。
- **阶段感知建议回复**：结合近期对话内容与实时 `git status` / `git diff --stat`，自然匹配你的对话语言，并实时反馈手动与自动建议的进度和错误重试。
- **内置 5 条资深工程师默认提示词**：
  1. *Root-cause first (no edits)* — 先定位确切 `file:line` 根因并给出权衡方案，确认后再修改代码。
  2. *Audit uncommitted diff* — 以 Staff Engineer 标准审查 `git diff HEAD`，跳过代码风格琐事，专注真实 Bug、竞态条件与缺失测试。
  3. *Run tests & fix root cause* — 运行测试并最小化修复根因，绝不弱化断言或跳过用例。
  4. *Simplify recent changes* — 清理冗余分支和重复代码，保持行为与对外接口不变。
  5. *Prep commit & PR summary* — 检查遗留调试日志并起草简洁的 Conventional Commit 与 PR 总结。
- **按需弹出编辑器 + 拖拽排序 + 极简 `⋯` 菜单**：平时隐藏底部输入框节省空间，仅在点击 **`Edit & send`** 时弹出并在发送后自动收起；左侧手柄支持拖拽排序，删除支持即时 **`Undo`** 撤销。
- **`{{input}}` 模板防呆**：对含 `{{input}}` 的模板点击 **`Edit & send`** 会自动选中占位符便于直接替换，并阻止误发未替换的 `{{input}}`。
- **一键 JSON 导出/导入**：方便在团队内共享提示词包（`.json`）。
- **实时宿主主题同步**：通过 `applyDocumentTheme` 和 `applyHostStyleVariables` 自动适配 Antigravity 全部浅色与深色主题。

---

## 快捷键一览

| 快捷键 | 操作 |
| :--- | :--- |
| **`1` – `3`** *（输入框外）* | 直接**发送**第 1–3 条建议回复到当前对话 |
| **`⇧1` – `⇧3`**（`Shift+1 – 3`） | 弹出 Quick Composer 进行 **`Edit & send`** |
| **`⌘↵`** / **`Ctrl+Enter`** *（编辑器内）* | 发送 Quick Composer 文本到当前对话 |
| **`/`** *（输入框外）* | 聚焦搜索框筛选常用提示词 |
| **`Esc`** | 关闭菜单/弹窗/Quick Composer，取消拖拽或清空搜索 |

---

## 本地开发与验证

需要 Node.js `>= 22`：

```bash
npm ci
npm run build
npm test
```

---

## 开源协议

基于 [MIT](LICENSE) 协议开源。打包在 `ui/dist/app.html` 中的第三方开源组件声明请参阅 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

*本项目为 Google Antigravity 非官方社区插件，与 Google 无隶属或背书关系。*
