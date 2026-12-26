<p align="center">
  <img src="frontend/public/matrix-agent-mark.svg" width="88" height="88" alt="Matrix Agent" />
</p>

<h1 align="center">Matrix Agent / Matrix Studio</h1>

<p align="center">
  本地优先的多项目 AI 协作工作台 —— 把真实模型、多 Agent、隔离 worktree 与可核验交付放进同一个桌面应用。
</p>

<p align="center">
  <strong>当前版本：0.2.0 候选版</strong> · Windows x64 优先 · Tauri 2 桌面壳 · Node.js 24.9+ · SQLite WAL
</p>

---

## 项目简介

Matrix Studio（桌面程序名 **Matrix Agent**）是一个本地优先的多项目、多仓库、多 Agent AI 协作工作台。

接入本机 Git 仓库后，你可以：

- 用**真实模型**对话：支持 OpenAI 兼容（Chat Completions）与 OpenAI Responses 双协议、本机 OpenCode Go、多模态图片与文本/代码附件；
- 让本机 **PI / DSH / OpenCode v2** 等工程引擎先**只读规划**，经你授权后在**隔离 worktree** 中修改代码，并留下完整文件证据；
- 通过审批门、会话权限、返工与签收管理交付；**签收只冻结交付记录，不会自动合并或推送**；
- 在同一个工作台里使用编辑器与 LSP、终端、内嵌浏览器、SSH、Git/Forge、自动化、MCP、技能与插件市场；
- 通过 **Tauri 2** 打包为 Windows 便携 ZIP 或 NSIS 安装包，内置 Node 运行时与 `matrix` CLI，无需系统预装 Node.js。

> 本项目当前为 **0.2.0 候选版**，面向试用开发者。不是全功能正式版，暂不承诺代码签名、全部功能可用或所有引擎/供应商组合。

## 核心能力

### 对话与模型

- 自定义 HTTP 供应商：`openai-compatible`（Chat Completions）与 `openai-responses`（Responses）双协议，统一通过 `GET /models` 做连接测试、模型探测与导入。
- 本机 OpenCode Go 路径与自定义模型推理强度（`low` / `medium` / `high`）。
- 流式回复、生成中排队编辑、**暂停/继续/停止/steer**、`ArrowUp` 召回、对话分支与编辑并重发。
- 多模态输入：PNG/JPEG/WebP 粘贴/拖拽/选择上传、待发送缩略图、图片查看与标注（图钉/方框/说明 → 标注 PNG 加入草稿）、多轮图片历史上下文；受控文本/代码附件内联（单文件 ≤128 KiB，单轮总计 ≤256 KiB）。
- `@` 项目文件引用、`/` 命令与技能绑定。
- 对话级与全局默认会话权限：询问批准 / 接受编辑 / 替我批准 / 完全访问；AI 工具审批支持时间线卡片与 `Ctrl+I` 跨会话待处理面板，所有工具调用写入脱敏审计记录。
- 桌面后台通知、活动任务关闭保护、浅色/深色/跟随系统主题。

### 工程任务与交付证据

- **只读规划 → 审阅并授权 → 隔离 worktree 执行 → 评审 Diff 与文件证据 → 返工/签收**。
- 真实交付物与文件证据；返工生成新的交付版本；签收只冻结本地交付记录。
- 支持空间独立 worktree（`treeMode=space`）与回复会话 `fork`。
- Git 保护：脏工作区切换分支拦截、分支比较、本地 linked worktree 管理、行内 Diff 批注、Review 汇总与本地交接包。
- Forge：检测系统 `gh` / `glab`，只读查看 Issue 与 CI/Checks 状态；在确认弹层显式确认后创建 GitHub PR / GitLab MR（不自动 commit/push/merge）。

### 多 Agent 协作

- Agent Runtime 目录：PI、DSH、OpenCode、Claude、Codex、Gemini 与自定义 CLI 探测、模型与 Profile。
- 一等 Agent Session：chat / terminal 双形态、消息幂等/排队/steer、等待/停止/重启、独立 Session Control Token。
- Workspace 1:N 受控工作树、Fleet 舰队总览、Collab Run / Task / Message / Dispatch / Worker / Gate 协作闭环。
- Bot 分组、自定义协作协调者、Agent/Bot 档案请求答复写入真实会话。

### 工作台工具

| 能力 | 说明 |
|---|---|
| 编辑器 | Monaco 工作区编辑器：文件树、多标签、冲突处理、TS/JSON/CSS 诊断/补全/转到定义/格式化 |
| 外部 LSP | 按本机已安装服务器提供 Python / Java / Go / Rust / TypeScript / JavaScript 诊断、补全、悬停、转到定义 |
| 终端 | 真实 ConPTY/POSIX PTY + xterm，可在受控 linked worktree 中运行 |
| 内嵌浏览器 | 基于系统 Edge/Chrome CDP，多标签、持久隔离 Profile、元素摘录、Console/Network、截图/标注/下载/设备等动作，严格 URL/SSRF 策略 |
| 托管 Chromium | 可选下载并校验固定版本 Chrome for Testing 运行时（manifest 校验 size/SHA-256），支持缓存/内置/镜像/本地 archive |
| SSH 工作台 | 系统 OpenSSH，严格 `known_hosts`、远程终端/文件/Git worktree/端口转发，不支持保存密码 |
| 测试与调试 | 自动识别 npm test / pytest / go test / cargo test 与自定义命令；内置 Node Inspector (CDP) 调试面板（暂停/单步/断点/调用栈/求值） |
| QuickSwitch | `Ctrl+K` 搜索会话、项目、角色/模型、技能、编排、自动化与协作空间 |

### 自动化与扩展

- Workflow / Automation：手动、工作日、每天、每周、每小时与自定义 RFC 5545 `RRULE`（IANA 时区、DST）；真实预检命令、失败事件与固定退避重试；定时调度可选开启。
- 技能库、本地声明式插件市场（6 个内置插件，不下载/执行远程代码）。
- 真实 MCP 客户端：stdio 与 HTTP（JSON/SSE）传输，`initialize` / `tools/list` / `tools/call`，资源读取与提示词获取，会话池、超时与进程树清理。
- Orca 迁移：只读扫描本机 Orca profile 与 OpenCode 配置，导入项目、供应商、MCP 服务器、SSH 目标、技能、Bot 与自动化（明文密钥不会导入或保存）。
- `studio_*` 会话工具：62 个受控工具覆盖项目/空间/会话、文件、Git/worktree、命令、终端、Workflow/Automation、Browser、SSH 与 Forge。

### 桌面与分发

- Tauri 2 Windows 桌面壳，启动时托管本地 Fastify 后端子进程并托管退出清理。
- 便携 ZIP（`npm run desktop:portable`）与 NSIS 安装包（`npm run desktop:build`）。
- 随包内置 Node 运行时、前后端产物与零新增依赖的 `matrix` CLI；根目录 `matrix.cmd` 不依赖系统 Node、不修改全局 PATH。
- 可选 Authenticode 签名管线（`MATRIX_SIGN_CERT_THUMBPRINT` 或 `MATRIX_SIGN_PFX_PATH`），未配置证书时输出未签名包。

## 技术栈

- **桌面壳**：Tauri 2 · Rust（Cargo.lock 要求 rustc ≥ 1.94）· WebView2
- **后端**：Node.js ≥ 24.9.0 · TypeScript · Fastify 5 · `node:sqlite`（WAL）· `node-pty`
- **前端**：React 19 · Vite 8 · Monaco Editor · xterm.js
- **CLI**：`bin/matrix.mjs` / `cli/`（零新增运行时依赖，仅调用现有 REST API）
- **存储**：本机 SQLite（`data/relay.db`）与文件产物；默认控制面仅监听 `127.0.0.1:4080`
- **CI / 发布**：GitHub Actions（CI、Windows 桌面打包、可选 GitHub Pages 介绍页）· Dependabot

## 项目结构

```text
.
├─ backend/                 Node.js 控制面（Fastify + SQLite + Studio 领域服务）
├─ frontend/                React 控制台（Studio UI、Orca 风格壳层、工作台）
├─ cli/  bin/               `matrix` CLI
├─ src-tauri/               Tauri 2 桌面壳（Rust）与打包配置
├─ scripts/                 启动、构建、暂存、便携打包、Chromium 校验等脚本
├─ tests/                   CLI / UI / E2E / harness / 场景测试
├─ docs/                    产品、架构、接口、CLI、构建与验收文档
├─ site/                    GitHub Pages 静态介绍页
├─ .github/workflows/       CI / Desktop Release / Pages 工作流
└─ artifacts/               本地构建与验收输出（默认被 Git 忽略）
```

## 快速开始

### 环境要求

- Node.js `>= 24.9.0`（使用内置 `node:sqlite`）
- Git（支持 `git worktree`）
- 桌面打包额外需要：Rust 稳定版（`cargo`）与 Windows WebView2 Runtime；Windows 10/11
- 外部工程引擎（PI / DSH / OpenCode 等）**不随包内置**，需按需自行安装并登录；没有免费内置真实模型

### 源码运行

```bash
npm install
npm run setup       # 安装 backend / frontend 依赖
npm start           # 首次启动自动构建，访问 http://127.0.0.1:4080
```

开发模式（后端 4080 + Vite 5173）：

```bash
npm run dev
```

其他常用脚本：

```bash
npm run build              # 构建前后端
npm run typecheck          # 前后端类型检查
npm test                   # 后端测试 + 前端单测/类型检查/lint
npm run test:cli           # matrix CLI 测试
npm run test:acceptance    # HTTP + Playwright 验收（首次需安装 Chromium）
node bin/matrix.mjs --help # matrix CLI 用法
```

### 桌面版打包

```bash
npm run desktop:portable   # 便携 ZIP → artifacts/desktop/Matrix-Agent_<version>_x64-portable.zip
npm run desktop:build      # NSIS 安装包 → src-tauri/target/release/bundle/nsis/
```

- GitHub Actions 工作流 `.github/workflows/desktop-release.yml`：推送到 `main`、推 `v*` tag 或手动触发时，在 `windows-latest` 上自动产出便携 ZIP + `.sha256` + `.manifest.json` 与 NSIS 安装包；推 `v*` tag 时自动创建 GitHub Release。
- 本地首次构建 Rust 依赖耗时较长；CI 使用 `Swatinem/rust-cache` 加速。

### 首次启动与模型配置

- 全新数据目录不会预置演示回复或演示角色；默认种子化本机 Magpie OpenCode Go 代理目标（`http://127.0.0.1:3425/v1` / `opencode-go/deepseek-v4.1-flash`），也可在「设置 → 供应商」接入自己的 OpenAI 协议服务。
- 外部 HTTPS 供应商凭据通过 `env:MATRIX_STUDIO_KEY_<NAME>` 与 `MATRIX_STUDIO_URL_<NAME>` 环境变量引用，不写入仓库；页面不接收、不保存明文密钥。
- 仅测试/演示时可显式设置 `RELAY_STUDIO_DEMO_CATALOG=1` 启用 fixture 演示目录。

## 当前版本边界

- **不做移动端**：仅维护桌面端（Windows 优先）与本地控制面；不做移动端 App、专用页面或移动端适配验收。
- 外部 CLI/引擎不内置；OpenCode Go 与云端模型消耗本人账号额度，附件正文会发往所选上游。
- `matrix` CLI 提供的工程/协作/浏览器命令与桌面端共享同一套 REST API；部分仅桌面工作台提供的能力（如 Forge、QuickSwitch、SSH 远程任务）未全部进入 CLI。
- 本地命令、终端、SSH、浏览器与 Forge **不是 OS 沙箱**；`full_access` 仅跳过当前会话工具审批，不扩大工具目录或 operator 管理接口。
- 定时调度与重试依赖应用运行时；应用关闭期间不会触发。
- SSH 远程任务执行入口独立于本地 Studio 任务调度器，尚未合并进本地审批/预算调度链路。
- 当前安装包默认未做 Authenticode 签名，Windows SmartScreen 可能提示；请从可信来源获取并核对 SHA-256。
- 当前为 0.2.0 候选版，升级前请退出旧实例并备份完整 `data/`。

## 文档索引

- [Matrix Studio 0.2.0 候选版用户指南](docs/STUDIO_RELEASE.zh-CN.md)
- [供应商试用指南（快速上手）](docs/STUDIO_QUICKSTART.zh-CN.md)
- [Matrix Studio CLI（`matrix`）中文说明](docs/STUDIO_CLI.zh-CN.md)
- [便携包校验指南](docs/STUDIO_VERIFY.zh-CN.md)
- [桌面版打包构建指南](docs/DESKTOP_BUILD.md)
- [Tauri 桌面壳](docs/TAURI_DESKTOP.md)
- [多项目多 Agent 协作规格（v31）](docs/SPEC.md)
- [架构与扩展点](docs/ARCHITECTURE.md)
- [后端服务设计](docs/BACKEND_DESIGN.md)
- [MCP 控制面](docs/MCP_CONTROL_PLANE.md)
- [DSH Runtime 权限与工作区隔离](docs/DSH_RUNTIME.md)
- [Matrix Studio 0.2.0 开发者发布素材](docs/STUDIO_LAUNCH.zh-CN.md)
- [Matrix Studio 完整联调规格](spec.md)

设计与原型文档位于 `docs/design/`。

## 介绍页（GitHub Pages）

静态介绍页源码位于 [`site/`](site/)，入口为 `site/index.html`，可直接用浏览器打开预览，或运行：

```bash
npx serve site
```

`.github/workflows/pages.yml` 会在 `site/**` 变更推送到 `main` 时尝试部署到 GitHub Pages。**注意**：GitHub Pages 需要公开仓库或付费套餐的私有 Pages 能力；若当前仓库仍为私有且未开通 Pages，工作流会跳过部署并给出提示，而不是失败。

---

<p align="center">Matrix Agent / Matrix Studio · 本地优先 · 真实执行 · 可核验交付</p>
