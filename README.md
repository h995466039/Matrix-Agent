<p align="center">
  <img src="frontend/public/matrix-agent-mark.svg" width="76" height="76" alt="Matrix Agent" />
</p>

<h1 align="center">Matrix Agent / Matrix Studio</h1>

<p align="center">
  <strong>先只读规划，授权后在隔离 worktree 里干活，交付拿得出文件证据。</strong><br />
  Windows x64 桌面应用 · 0.2.0 候选版 · 源码公开
</p>

Matrix Agent 是一个跑在本机的多仓库 AI 编程工作台。它不训练模型，也不要求你把仓库交给某个云端 Agent：你可以接自己的 OpenAI 协议接口、本机 OpenCode Go，或者让 PI / DSH / OpenCode v2 这类本地工程引擎来干活。

它和大多数 coding agent 最不一样的地方是**不直接动你的主仓库**。动手前先只读规划，等你授权后才进入独立的 linked worktree 执行；做完给出 Diff、测试结果和完整文件证据，不满意可以返工，签收只冻结交付记录——**不会替你合并、推送或发布**。

介绍页：https://h995466039.github.io/Matrix-Agent/

---

## 为什么不是又一个 Agent 壳

单仓库、单模型、直接在工作区里改，这是现在大多数 coding agent 的默认姿势。拿它修个小 bug 没问题，但一旦涉及几个互相依赖的仓库、需要给别人一个能复查的交代，或者你只是想让不同引擎各自试试，就会开始别扭。

Matrix Agent 针对的就是这几个别扭的地方：

| | 常见做法 | Matrix Agent |
|---|---|---|
| 动手之前 | 直接开始改文件 | 先只读规划，你点授权后才进入写阶段 |
| 改在哪里 | 主工作区，改完靠 `git diff` 兜底 | 每次执行落在独立 linked worktree；缺失就失败，不偷偷回退主工作树 |
| 做完给什么 | 一段聊天总结 | 交付修订、Diff、测试结果、完整文件证据、决定记录 |
| 谁合并推送 | 有些工具会顺手 commit / push | 签收只冻结本地交付；合并、推送、建 PR 都由你显式确认 |
| 仓库范围 | 通常一次一个仓库 | 可登记多个项目，一个会话可带多个成员仓库，协作空间按成员校验工具权限 |
| 模型与引擎 | 绑定某个模型或某个 CLI | PI / DSH / OpenCode v2、OpenAI Chat Completions / Responses、OpenCode Go 都能接 |
| 数据在哪 | 云端账号或本地混杂 | 本机 `127.0.0.1:4080` + SQLite；便携包自带 Node 与 CLI，数据可以跟着解压目录走 |

## 它怎么工作

1. **只读规划**  
   PI / DSH / OpenCode v2 在只读隔离下分析仓库，给出修改方案。这一步不会修改源仓；OpenCode v2 只读策略会拒绝 `edit` / `shell`，只允许 `read` / `grep` / `glob` / `list`。
2. **你决定是否授权**  
   在计划页看步骤、范围和验收方式。不点授权，就不会进入执行阶段。
3. **在隔离 worktree 里执行**  
   真正的修改发生在独立 linked worktree。测试真实运行，失败就如实记录；空间可以开启 `treeMode=space`，让每个空间拥有自己的工作树。
4. **返工或签收**  
   交付可以按修订版本请求返工。签收冻结的是当前交付修订和证据，不会碰你的远程仓库。

几个刻意为之的硬边界：

- **签收不等于合并**：没有自动 push、merge 或建 Issue，PR/MR 只在确认弹层里显式确认后才通过系统 `gh` / `glab` 创建。
- **计划不会静默降级**：要求的 worktree 不存在或失效时直接失败，不会回退到主工作树凑合执行。
- **失败不会伪装成成功**：模型或引擎报错就显示失败原因，不会用演示文本兜底。
- **密钥不进仓库也不进数据库**：HTTP 供应商外部密钥通过 `env:MATRIX_STUDIO_KEY_<NAME>` 引用，页面不接收明文密钥；Orca 导入同样只生成环境变量引用。

## 主要功能

**对话与模型**
- OpenAI 兼容 Chat Completions（`openai-compatible`）与 OpenAI Responses（`openai-responses`）双协议；连接测试、模型探测、导入统一走 `GET /models`。
- 本机 OpenCode Go 路径；自定义模型支持 `low` / `medium` / `high` 推理强度。
- 流式回复、生成中排队编辑、暂停/继续/停止/steer；对话分支与编辑并重发。
- 图片粘贴/拖拽/查看/标注（标注 PNG 可加入草稿），多轮图片历史；文本/代码附件内联（单文件 ≤128 KiB，单轮 ≤256 KiB）。
- 会话级权限：询问批准 / 接受编辑 / 替我批准 / 完全访问，可在时间线或 `Ctrl+I` 跨会话面板审批；工具调用写入脱敏审计记录。

**多仓库与多 Agent**
- 登记多个本地 Git 项目；会话可包含多个成员项目，工具按成员范围校验。
- Agent Runtime 目录：PI、DSH、OpenCode、Claude、Codex、Gemini 与自定义 CLI；Agent Session 支持 chat / terminal 双形态、消息排队/steer、等待/停止/重启。
- Workspace 1:N 受控工作树、Fleet 舰队总览、Collab 的 Run / Task / Message / Dispatch / Worker / Gate 协作闭环，支持 Bot 分组与自定义协作协调者。

**工作台**
- Monaco 编辑器，外部 LSP 接入 Python / Java / Go / Rust / TypeScript / JavaScript（需本机安装对应语言服务器）。
- 真实 ConPTY/POSIX PTY 终端 + xterm；可在受控 linked worktree 中启动。
- 内嵌 Edge/Chrome 浏览器（CDP）：多标签、持久 Profile、Console/Network、页面元素摘录，Agent 也能通过 `studio_browser_*` 工具真实操作它。
- SSH 工作台：基于系统 OpenSSH，严格 `known_hosts`，支持远程终端、文件、Git worktree 与端口转发。
- 测试与调试面板：识别 `npm test` / `pytest` / `go test` / `cargo test`，内置 Node Inspector (CDP) 断点、单步、调用栈与表达式求值。
- Git 保护：脏工作区切换分支拦截、分支比较、受控 linked worktree 管理、行内 Diff 批注、Review 汇总与本地交接包。
- QuickSwitch（`Ctrl+K`）搜索会话、项目、模型/角色、技能、自动化与协作空间。

**自动化与扩展**
- Workflow / Automation：内置周期与自定义 RFC 5545 `RRULE`（IANA 时区、跨 DST），支持真实预检、失败事件与固定退避重试。
- 真实 MCP 客户端：stdio 与 HTTP（JSON/SSE），`initialize` / `tools/list` / `tools/call`、资源读取与提示词获取，带会话池与进程树清理。
- 本地声明式插件市场、技能库；从 Orca 只读导入项目、供应商、MCP、SSH、技能、Bot 与自动化（导入项默认停用）。
- 62 个 `studio_*` 会话工具，覆盖项目/空间/会话、文件、Git、worktree、命令、终端、浏览器、SSH 与 Forge。

**桌面与 CLI**
- Tauri 2 Windows 桌面壳，启动时托管本地 Fastify 后端子进程，退出时清理进程树。
- 便携 ZIP（`npm run desktop:portable`）与 NSIS 安装包（`npm run desktop:build`）。
- 包内自带 Node 运行时与 `matrix` CLI；`matrix.cmd` 不需要系统 Node，也不改全局 PATH。
- GitHub Actions 在 `windows-latest` 上自动打包；推 `v*` tag 自动创建 Release。

## 适合谁，不适合谁

**可能适合你，如果：**
- 你同时维护几个有依赖关系的仓库，需要 Agent 看清跨仓影响面。
- 你愿意让 Agent 改代码，但不想让它直接改主工作区，更不想它顺手 commit / push。
- 你需要一份能复查的交付记录：改了什么、跑过什么测试、哪些没验证、谁在什么时候签收。
- 你本机已经装了 PI / DSH / OpenCode，或者有自己的 OpenAI 兼容服务，不想被一个模型或一家厂商锁死。
- 你在 Windows 上工作，想要一个解压即用、数据留在本机的桌面应用。

**大概不适合你，如果：**
- 你只想要一个网页聊天框或移动端 App（这个项目明确不做移动端）。
- 你希望开箱即用、不配置模型也不安装任何外部引擎——当前没有免费内置真实模型，PI / DSH / OpenCode 等 CLI 也不随包提供。
- 你想让 Agent 全自动跑完并自动合并发布，不需要人工审批。
- 你需要强隔离的 OS 沙箱：本机的命令、终端、SSH 与浏览器工具受权限和审批控制，但不是系统级沙箱。

## 快速开始

**环境要求**：Node.js `>= 24.9.0`（使用内置 `node:sqlite`）、支持 `git worktree` 的 Git。桌面打包额外需要稳定版 Rust（`Cargo.lock` 当前要求 `rustc >= 1.94`）、Windows 10/11 与 WebView2 Runtime。

### 直接下载桌面版

从 [Releases](https://github.com/h995466039/Matrix-Agent/releases) 下载 Windows x64 便携 ZIP 或 NSIS 安装包。便携版解压到可写目录后双击 `Matrix Agent.exe` 即可，不需要系统预装 Node.js。

首次启动不会给你演示回复。默认会把本机 Magpie OpenCode Go 代理（`http://127.0.0.1:3425/v1`）登记为一个目标；也可以在「设置 → 供应商」接入你自己的 OpenAI 协议服务，或让本机已登录的 OpenCode 作为模型入口。

### 从源码运行

```bash
npm install
npm run setup          # 安装 backend / frontend 依赖
npm start              # 首次启动自动构建，访问 http://127.0.0.1:4080
```

开发模式（后端 4080 + Vite 5173）：

```bash
npm run dev
```

### 打包桌面版

```bash
npm run desktop:portable   # 便携 ZIP → artifacts/desktop/
npm run desktop:build      # NSIS 安装包 → src-tauri/target/release/bundle/nsis/
```

当前本机没有代码签名证书，默认输出未签名包。打包脚本已支持通过 `MATRIX_SIGN_CERT_THUMBPRINT` 或 `MATRIX_SIGN_PFX_PATH`（+ `MATRIX_SIGN_PFX_PASSWORD`）执行 Authenticode 签名。

### matrix CLI

```bash
node bin/matrix.mjs --help
```

零新增运行时依赖，只调用现有 REST API。支持会话、工程任务、审批、`session-permission`、`tool-approvals`、`agents`、`fleet`、`collab`、`browser` 等子命令；详细用法见 [CLI 文档](docs/STUDIO_CLI.zh-CN.md)。便携包根目录的 `matrix.cmd` 会自动使用包内 Node 与 CLI。

### 测试

```bash
npm test                 # 后端测试 + 前端单测、类型检查、lint
npm run test:cli         # matrix CLI 测试
npm run test:acceptance  # HTTP + Playwright 验收（首次需安装 Chromium）
```

真实模型与真实引擎相关的冒烟脚本会消耗账号额度或依赖本机环境，不纳入默认确定性测试。

## 当前状态与已知限制

- **0.2.0 候选版**：面向试用开发者，不是全功能正式版；接口和 UI 仍可能调整。
- **仅桌面端**：不做移动端 App、移动端页面或移动端适配验收。
- **外部引擎与模型自备**：PI、DSH、OpenCode 等 CLI 不内置；OpenCode Go 与 HTTP 模型按各自账号与上游规则计费。
- **本地工具不是 OS 沙箱**：`full_access` 只跳过当前会话的工具审批，不扩大工具目录，也不把工具变成系统沙箱。
- **定时与重试依赖应用运行时**：应用关闭期间不会触发；SSH 远程任务入口独立于本地 Studio 调度器。
- **未签名**：当前安装包默认未做 Authenticode 签名，Windows SmartScreen 可能提示；请从可信来源下载并核对 SHA-256。
- 升级前请完全退出旧实例并备份完整的 `data/` 目录。

## 项目结构

```text
.
├─ backend/                 Node.js 控制面（Fastify + SQLite + Studio 领域服务）
├─ frontend/                React 19 控制台（Studio UI、Orca 风格壳层）
├─ cli/  bin/               matrix CLI
├─ src-tauri/               Tauri 2 桌面壳（Rust）
├─ scripts/                 启动、构建、资源暂存、便携打包、Chromium 校验
├─ tests/                   CLI / UI / E2E / harness / 场景测试
├─ docs/                    产品、架构、接口、CLI、构建与验收文档
├─ site/                    GitHub Pages 介绍页
├─ .github/workflows/       CI / Desktop Release / Deploy Landing Page
└─ artifacts/               本地构建与验收输出（默认被 Git 忽略）
```

技术栈：Tauri 2 · Rust · Node.js 24.9+ · TypeScript · Fastify 5 · `node:sqlite`（WAL）· React 19 · Vite 8 · Monaco · xterm.js。

## 文档

- [0.2.0 候选版用户指南](docs/STUDIO_RELEASE.zh-CN.md)
- [供应商试用指南（快速上手）](docs/STUDIO_QUICKSTART.zh-CN.md)
- [matrix CLI 中文说明](docs/STUDIO_CLI.zh-CN.md)
- [便携包校验指南](docs/STUDIO_VERIFY.zh-CN.md)
- [桌面版打包构建指南](docs/DESKTOP_BUILD.md)
- [Tauri 桌面壳](docs/TAURI_DESKTOP.md)
- [多项目多 Agent 协作规格](docs/SPEC.md)
- [架构与扩展点](docs/ARCHITECTURE.md)
- [后端服务设计](docs/BACKEND_DESIGN.md)
- [MCP 控制面](docs/MCP_CONTROL_PLANE.md)
- [DSH Runtime 权限与工作区隔离](docs/DSH_RUNTIME.md)
- [开发者发布素材与演示指引](docs/STUDIO_LAUNCH.zh-CN.md)
- [完整联调规格](spec.md)

设计与原型文档在 `docs/design/`。介绍页源码在 [`site/`](site/)，线上地址：https://h995466039.github.io/Matrix-Agent/
