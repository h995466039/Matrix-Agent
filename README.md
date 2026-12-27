<p align="center">
  <img src="frontend/public/matrix-agent-mark.svg" width="84" height="84" alt="Matrix Agent" />
</p>

<h1 align="center">Matrix Agent</h1>

<p align="center">
  <strong>Agent 可以改代码，别直接动我的主仓库。</strong><br />
  本地运行的多仓库 AI 编程工作台：只读规划 · 隔离 worktree 执行 · 审批审计 · 可核验交付
</p>

<p align="center">
  <a href="https://img.shields.io/badge/platform-Windows%20x64-0c6b57?style=flat-square"><img src="https://img.shields.io/badge/platform-Windows%20x64-0c6b57?style=flat-square" alt="Platform: Windows x64" /></a>
  <a href="https://img.shields.io/badge/Tauri-2-0c6b57?style=flat-square"><img src="https://img.shields.io/badge/Tauri-2-0c6b57?style=flat-square" alt="Tauri 2" /></a>
  <a href="https://img.shields.io/badge/Node.js-%E2%89%A524.9-339933?style=flat-square"><img src="https://img.shields.io/badge/Node.js-%E2%89%A524.9-339933?style=flat-square" alt="Node.js >= 24.9" /></a>
  <a href="https://img.shields.io/badge/version-0.2.0%20candidate-a86324?style=flat-square"><img src="https://img.shields.io/badge/version-0.2.0%20candidate-a86324?style=flat-square" alt="Version 0.2.0 candidate" /></a>
  <a href="https://github.com/h995466039/Matrix-Agent/actions/workflows/ci.yml"><img src="https://github.com/h995466039/Matrix-Agent/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI" /></a>
  <a href="https://github.com/h995466039/Matrix-Agent/actions/workflows/desktop-release.yml"><img src="https://github.com/h995466039/Matrix-Agent/actions/workflows/desktop-release.yml/badge.svg?branch=main" alt="Desktop Release" /></a>
</p>

<p align="center">
  <a href="https://h995466039.github.io/Matrix-Agent/"><strong>介绍页</strong></a> ·
  <a href="https://github.com/h995466039/Matrix-Agent/releases"><strong>下载 Windows 版</strong></a> ·
  <a href="#看它跑起来">演示</a> ·
  <a href="#它解决什么问题">解决什么问题</a> ·
  <a href="#核心能力">核心能力</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#文档">文档</a>
</p>

<p align="center">
  <img src="site/assets/og.png" width="100%" alt="Matrix Agent — Agent 可以改代码，别直接动我的主仓库" />
</p>

编程代理已经很强，能独立完成不少任务。日常使用里真正麻烦的通常不是“它不会写”，而是三件事：它会不会直接改坏主仓库；做完之后拿什么核对；本机装了那么多种引擎和模型，怎么放在一起用。

Matrix Agent 是一个跑在本机的多仓库 AI 编程工作台。它把 PI、DSH、OpenCode v2、OpenAI 兼容接口和你的模型接进同一个桌面应用：**先在只读状态下做规划，经你确认后才在独立 git worktree 里改代码，交付时留下 Diff、测试结果和完整文件证据。签收只冻结记录，不会自动合并、推送或发布。**

当前版本 `0.2.0` 候选版，Windows x64 优先，源码公开，安装包默认未签名。

## 它解决什么问题

| 你遇到的问题 | Matrix Agent 的做法 |
|---|---|
| **担心 Agent 直接改主工作区**，改偏了只能翻 diff 收拾 | 工程任务先只读规划，你点授权才进入执行；修改只发生在独立 linked worktree，worktree 失效就直接报错，不会退回主树 |
| **聊完只有一段总结**，改了哪些文件、跑了什么测试很难核对 | 每次交付按修订保存 Diff、测试结果、文件清单和决定记录；可以返工，可以导出交接包；签收只冻结记录，不合并、不推送 |
| **引擎、模型和工具太分散**，编辑器、终端、浏览器、SSH 来回切换 | PI / DSH / OpenCode v2、OpenAI Chat Completions / Responses、OpenCode Go 统一接入；编辑器与 LSP、终端、内嵌浏览器、SSH、Git、自动化、MCP 都在同一个窗口 |
| **多仓库或多 Agent 不好协调** | 登记多个本地项目，一个会话可以带多个成员仓库；Workspace 独立 worktree、任务板、Collab Run / Task / Dispatch / Worker / Gate。小任务仍然可以只用一个 Agent |

## 看它跑起来

<p align="center">
  <img src="site/assets/demo.gif" width="920" alt="Matrix Agent 界面演示：首页、Agents 目录、模型、会话权限、供应商和 Bots" />
</p>

<p align="center"><sub>16 秒录屏：新会话 → Agents 引擎目录 → 模型 → 会话权限 → 供应商 → Bots。截图与动图均来自真实界面，使用隔离的演示数据。</sub></p>

## 核心能力

### 1. 让 Agent 动手，但不碰主仓

<p align="center">
  <img src="site/assets/screenshots/orchestration.webp" width="100%" alt="目标驱动编排：输入目标、选择范围、预演计划，再交由受控调度" />
</p>

- **只读规划**：任务开始时引擎只有只读权限，先给出修改步骤和验收方式。OpenCode v2 的只读策略会拒绝 `edit` / `shell`，只允许 `read` / `grep` / `glob` / `list`。
- **人工授权**：你在计划页看过范围和步骤后才进入写入阶段。
- **隔离执行**：改动只落在独立 linked worktree，测试真实运行，失败如实记录。空间支持 `treeMode=space` 独立 worktree。
- **受控调度**：目标驱动编排先预演计划，再由受控调度器派发；需要审批的节点会停下来等待确认。

### 2. 权限、审批和审计都是产品的一部分

<p align="center">
  <img src="site/assets/screenshots/permissions.webp" width="100%" alt="会话权限设置：询问批准、接受编辑、替我批准、完全访问" />
</p>

- 四档会话权限：**询问批准 / 接受编辑 / 替我批准 / 完全访问**，按会话设置；全局默认只影响新建会话。
- 需要确认的工具调用出现在时间线和 `Ctrl+I` 跨会话待办面板，批准或拒绝都会记录。
- 62 个 `studio_*` 会话工具覆盖项目、空间、会话、文件、Git、worktree、命令、终端、浏览器、SSH 和 Forge。
- 工具调用写入脱敏审计（不存原始敏感参数），`full_access` 有明确风险提示，不默认开启。
- 签收只冻结本地交付记录；PR / MR 只在确认弹层放行后交给系统 `gh` / `glab` 创建。

### 3. 统一接入本机 Agent 引擎

<p align="center">
  <img src="site/assets/screenshots/agents.webp" width="100%" alt="Agents 页面：PI、DeepSeek Harness、OpenCode、Claude Code、Codex、Gemini CLI 与自定义 CLI 的探测状态" />
</p>

- 本机 Agent CLI 目录：PI、DeepSeek Harness、OpenCode、Claude Code、Codex、Gemini CLI 和自定义 CLI，显示版本、可用状态与缺失原因。
- Agent Session 支持 Chat 与终端双形态，包含消息排队、steer、等待、停止、重启；Session Control Token 与 operator 令牌分离。
- 多 Agent 协作：Workspace 1:N 受控工作树、Fleet 舰队总览、Collab 的 Run / Task / Message / Dispatch / Worker / Gate；支持 Bot 分组与自定义协作协调者。

### 4. 模型和供应商由你决定

| 模型目录 | 供应商接入 |
|---|---|
| ![模型目录](site/assets/screenshots/models.webp) | ![供应商接入](site/assets/screenshots/providers.webp) |

- OpenAI 兼容 **Chat Completions**（`openai-compatible`）与 **Responses**（`openai-responses`）双协议，连接测试、模型探测和导入统一走 `GET /models`。
- 本机 OpenCode Go 路径；自定义模型支持 `low` / `medium` / `high` 推理强度。
- 流式回复、排队编辑、暂停与继续、steer、对话分支和编辑并重发。
- 图片粘贴、查看与标注，多轮图片历史；文本与代码附件内联（单文件 ≤ 128 KiB，单轮 ≤ 256 KiB），附件正文不存时间线、不进后续历史。
- 外部 HTTPS 供应商的密钥只用 `env:MATRIX_STUDIO_KEY_<NAME>` 引用，页面不接收明文，数据库不保存。

### 5. 聊天、Bots、技能和扩展

| Bots 与角色 | 技能库、MCP 与插件 |
|---|---|
| ![Bots 配置](site/assets/screenshots/bots.webp) | ![技能库](site/assets/screenshots/library.webp) |

- **Bots**：绑定默认模型、模板、可用工具和角色指令，支持 Bot 群聊。
- **真实 MCP 客户端**：支持 stdio 与 HTTP（JSON/SSE），可以检测连接、同步工具、调用工具、读取资源和提示词，带会话池、超时和进程树清理。
- **技能与插件**：内置技能库和本地声明式插件市场，不下载或执行远程代码。
- **从 Orca 导入**：只读扫描本机 Orca 与 OpenCode 配置，导入项目、供应商、MCP、SSH、技能、Bot 和自动化；导入项默认停用，不复制密钥。
- **定时自动化**：自定义 RFC 5545 `RRULE`（IANA 时区、跨夏令时）、真实预检命令、失败事件和固定退避重试；应用关闭期间不会触发。

### 6. 还有这些

- **编辑器与调试**：Monaco 工作区编辑器，外部 LSP 接入 Python、Java、Go、Rust、TypeScript、JavaScript；测试面板识别 `npm test`、`pytest`、`go test`、`cargo test`，带 Node Inspector 断点调试。
- **终端与内嵌浏览器**：真实 PTY 终端 + xterm，可在受控 worktree 中启动；内嵌 Edge/Chrome 浏览器基于 CDP，多标签、持久配置、Console / Network，Agent 也能通过工具操作同一个页面。
- **SSH 工作台**：系统 OpenSSH，严格校验 `known_hosts`；远程终端、文件浏览读写、Git worktree 管理、端口转发，不保存密码。
- **Git 与 Forge**：脏工作区禁止切分支、受控 linked worktree、行内 Diff 批注、Review 汇总与本地交接包。
- **托管 Chromium**：按 manifest 校验 size / SHA-256 安装固定版本 Chrome for Testing，支持缓存、内置、镜像和本地压缩包。
- **Windows 桌面与 CLI**：Tauri 2 打包便携 ZIP 和 NSIS 安装包；包内自带 Node 运行时与零额外依赖的 `matrix` CLI，`matrix.cmd` 不需要系统 Node，也不改全局 PATH。
- **自动化构建**：GitHub Actions 在 Windows 上自动打包，推 `v*` 标签创建 Release；Dependabot 检查 npm、Cargo 和 Actions 依赖。
- **本地安全底座**：控制面只监听 `127.0.0.1:4080`，非回环访问强制令牌；子进程环境过滤、日志脱敏、进程树退出清理。

## 架构

```mermaid
flowchart LR
  UI["Windows 桌面 · Tauri 2<br/>WebView2 + React 19"] -->|HTTP · SSE · window.relayDesktop| API["本机控制面<br/>Fastify 5 · 127.0.0.1:4080"]
  API --> DB[("SQLite WAL<br/>data/relay.db")]
  API --> WT["隔离 linked worktree<br/>PI / DSH / OpenCode v2"]
  API --> LLM["模型接口<br/>Chat Completions / Responses / OpenCode Go"]
  API --> TOOLS["本机工具<br/>Git · PTY 终端 · 浏览器 · SSH · MCP"]
```

```text
.
├─ backend/                 Node.js 控制面（Fastify + SQLite + Studio 领域服务）
├─ frontend/                React 19 控制台
├─ cli/  bin/               matrix CLI（零新增依赖，只调用 REST API）
├─ src-tauri/               Tauri 2 桌面壳（Rust）
├─ scripts/                 启动、构建、资源暂存、便携打包、Chromium 校验
├─ tests/                   CLI / UI / E2E / harness / 场景测试
├─ docs/                    产品、架构、接口、CLI、构建与验收文档
├─ site/                    GitHub Pages 介绍页
└─ .github/workflows/       CI / Desktop Release / Deploy Landing Page
```

技术栈：Tauri 2 · Rust（`Cargo.lock` 要求 ≥ 1.94）· Node.js 24.9+ · TypeScript · Fastify 5 · `node:sqlite`（WAL）· React 19 · Vite 8 · Monaco · xterm.js。

## 快速开始

**环境要求**：Node.js `>= 24.9.0`（使用内置 `node:sqlite`）、支持 `git worktree` 的 Git。桌面打包额外需要稳定版 Rust、Windows 10/11 和 WebView2 Runtime。

### 直接下载桌面版

从 [Releases](https://github.com/h995466039/Matrix-Agent/releases) 下载 Windows x64 便携 ZIP 或 NSIS 安装包。便携版解压到可写目录后双击 `Matrix Agent.exe`，不需要系统预装 Node.js。

首次启动不会进入演示模式。默认会把本机 Magpie OpenCode Go 代理（`http://127.0.0.1:3425/v1`）登记为一个目标；也可以在「设置 → 供应商」接入自己的 OpenAI 协议服务，或让本机已登录的 OpenCode 作为模型入口。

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

默认输出未签名包；支持通过 `MATRIX_SIGN_CERT_THUMBPRINT` 或 `MATRIX_SIGN_PFX_PATH`（+ `MATRIX_SIGN_PFX_PASSWORD`）执行 Authenticode 签名。

### matrix CLI

```bash
node bin/matrix.mjs --help
```

支持会话、工程任务、审批、`session-permission`、`tool-approvals`、`agents`、`fleet`、`collab`、`browser` 等子命令，详细用法见 [CLI 文档](docs/STUDIO_CLI.zh-CN.md)。

### 测试

```bash
npm test                 # 后端测试 + 前端单测、类型检查、lint
npm run test:cli         # matrix CLI 测试
npm run test:acceptance  # HTTP + Playwright 验收（首次需安装 Chromium）
```

真实模型和真实引擎相关的冒烟脚本会消耗账号额度或依赖本机环境，不纳入默认确定性测试。

## 适合什么情况

**可能适合：**

- 同时维护多个有关联的仓库，希望 Agent 能跨项目理解上下文。
- 希望 Agent 参与改代码，但改动先经过确认，并且落在独立工作树里。
- 需要保留交付记录，方便自己回头查，或交给同事复查。
- 本机已经装了 PI、DSH、OpenCode，或者有自己的 OpenAI 兼容服务。
- 主要在 Windows 上工作，希望解压即用、数据留在本机。

**可能不适合：**

- 只想要一个网页聊天工具或移动端 App（这个项目不做移动端）。
- 希望安装后无需配置模型和任何外部 CLI 就能完成所有工作。当前没有免费内置真实模型，外部 CLI 也不随包提供。
- 希望 Agent 自动合并、推送和发布，不需要人工确认。
- 需要操作系统级强隔离沙箱。本机命令、终端、SSH 和浏览器工具受权限与审批控制，但不是系统沙箱。
- 需要正式版的稳定承诺。当前是 0.2.0 候选版，安装包默认未签名，外部引擎与模型按各自条款使用。

## 当前限制

- 0.2.0 候选版，面向试用开发者，接口和界面仍可能调整。
- OpenCode Go 和 HTTP 模型按各自账号与上游规则计费，附件正文会发往所选上游。
- 完全访问模式只跳过当前会话的工具审批，不扩大工具目录。
- 定时与重试依赖应用运行时，应用关闭期间不会触发；SSH 远程任务入口独立于本地 Studio 调度器。
- 安装包默认未签名，Windows SmartScreen 可能提示，请从可信来源下载并核对 SHA-256。
- 升级前请完全退出旧实例并备份完整的 `data/` 目录。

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

设计与原型文档在 `docs/design/`。介绍页线上地址：https://h995466039.github.io/Matrix-Agent/
