<p align="center">
  <img src="frontend/public/matrix-agent-mark.svg" width="88" height="88" alt="Matrix Agent" />
</p>

<h1 align="center">Matrix Agent</h1>

<p align="center">
  <strong>Agent 可以改代码，别直接动我的主仓库。</strong><br />
  本地运行的多仓库 AI 编程工作台 · 只读规划 · 隔离 worktree 执行 · 交付有证据 · 签收不合并
</p>

<p align="center">
  <a href="https://img.shields.io/badge/platform-Windows%20x64-0b6b58?style=flat-square"><img src="https://img.shields.io/badge/platform-Windows%20x64-0b6b58?style=flat-square" alt="Platform: Windows x64" /></a>
  <a href="https://img.shields.io/badge/Tauri-2-0b6b58?style=flat-square"><img src="https://img.shields.io/badge/Tauri-2-0b6b58?style=flat-square" alt="Tauri 2" /></a>
  <a href="https://img.shields.io/badge/Node.js-%E2%89%A524.9-339933?style=flat-square"><img src="https://img.shields.io/badge/Node.js-%E2%89%A524.9-339933?style=flat-square" alt="Node.js >= 24.9" /></a>
  <a href="https://img.shields.io/badge/version-0.2.0%20candidate-ffc477?style=flat-square"><img src="https://img.shields.io/badge/version-0.2.0%20candidate-ffc477?style=flat-square" alt="Version 0.2.0 candidate" /></a>
  <a href="https://github.com/h995466039/Matrix-Agent/actions/workflows/ci.yml"><img src="https://github.com/h995466039/Matrix-Agent/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI" /></a>
  <a href="https://github.com/h995466039/Matrix-Agent/actions/workflows/desktop-release.yml"><img src="https://github.com/h995466039/Matrix-Agent/actions/workflows/desktop-release.yml/badge.svg?branch=main" alt="Desktop Release" /></a>
</p>

<p align="center">
  <a href="https://h995466039.github.io/Matrix-Agent/"><strong>介绍页</strong></a> ·
  <a href="https://github.com/h995466039/Matrix-Agent/releases"><strong>下载 Windows 版</strong></a> ·
  <a href="#看它跑起来">演示</a> ·
  <a href="#和常见-coding-agent-比">对比</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#文档">文档</a>
</p>

<p align="center">
  <img src="site/assets/og.png" width="100%" alt="Matrix Agent — Agent 可以改代码，别直接动我的主仓库" />
</p>

Matrix Agent 是一个跑在本机的多仓库 AI 编程工作台。你可以让 PI、DSH、OpenCode v2 这类本地工程引擎干活，也可以接自己的 OpenAI 兼容接口或本机 OpenCode Go。

它不自己训练模型，也不会把仓库丢给某个云端黑盒。**动手前先只读规划，你点了授权才进入独立 linked worktree 执行；做完给出 Diff、测试结果和完整文件证据，不满意可以返工，签收只冻结交付记录——不会替你合并、推送或发布。**

> 当前是 `0.2.0` 候选版：Windows x64 优先，源码公开，安装包默认未签名。它离正式版还有距离，下面的「适合谁 / 不适合谁」写得很直白。

---

## 看它跑起来

<p align="center">
  <img src="site/assets/demo.gif" width="900" alt="Matrix Agent 界面演示：首页 → Agents 目录 → 模型 → 会话权限 → 供应商 → Bots" />
</p>

<p align="center"><sub>16 秒演示：新会话 → Agents 引擎目录 → 模型 → 会话权限 → 供应商 → Bots。截图与动图均来自真实界面，使用隔离的演示数据。</sub></p>

## 和常见 coding agent 比

小修小补，现成的 coding agent 已经很好用。Matrix Agent 多走了一步：把「谁可以动手、在哪动手、做完凭什么信」写进了产品流程，而不是靠一句提示词。

| | 常见做法 | Matrix Agent |
|---|---|---|
| 动手之前 | 给个任务，直接开始改文件 | 先只读规划，你点了授权才进入写阶段 |
| 改在哪里 | 主工作区，改完靠 `git diff` 兜底 | 每次执行落在独立 linked worktree；失效就失败，不偷偷回退主工作树 |
| 做完给什么 | 一段聊天总结 | 交付修订、Diff、测试结果、完整文件证据、决定记录 |
| 合并和推送 | 有的会顺手 commit / push | 签收只冻结本地交付；建 PR 也要确认弹层放行 |
| 仓库范围 | 一次一个仓库、一个会话 | 可登记多个项目；跨仓会话、空间独立 worktree、多 Agent Collab |
| 模型和引擎 | 绑定某个模型或某个 CLI | PI / DSH / OpenCode v2、Chat Completions / Responses、OpenCode Go 都能接 |
| 数据在哪 | 云端账号，或散落在各个工具里 | 本机 `127.0.0.1:4080` + SQLite；便携模式数据跟着解压目录走 |

## Astra 很强。然后呢？

模型越强，越多人觉得「一个 Agent 就够了」。但强只解决想得更聪明，没解决下面四件工程问题。

<blockquote>
<p><strong>幻想一：Astra 的上下文够长，一个会话装得下所有事。</strong><br />
<strong>现实：上下文长 ≠ 上下文干净。</strong><br />
跨仓文件、Diff、测试日志、接口契约堆进同一个线程，越到后面越容易丢约束。有效做法是把任务拆给角色明确、上下文独立的 worker，用任务板、消息和契约交接，而不是把聊天记录越滚越大。Matrix 的 Collab 有 Run / Task / Message / Dispatch / Worker / Gate，跨仓会话按成员项目校验权限，接口契约也能显式交接。</p>
</blockquote>

<blockquote>
<p><strong>幻想二：Agent 够聪明，串行也能做完，没必要并行。</strong><br />
<strong>现实：再强也只有一双手。</strong><br />
探索方案、跑测试、返工本来就耗时。多个隔离 linked worktree 可以并行尝试，互不踩文件、互不污染上下文，最后比较证据选结果。小任务单 Agent 就够——Matrix 不强迫你组队，只在需要并行、跨仓或复查时用多 Agent。</p>
</blockquote>

<blockquote>
<p><strong>幻想三：模型够强，不需要审批、只读规划和隔离区。</strong><br />
<strong>现实：能力越强，爆炸半径越大。</strong><br />
让强模型直接拿主仓钥匙，等于把审查成本推给未来的自己。只读规划、四档会话权限、时间线审批、脱敏审计和隔离 worktree 不是不信任模型，而是让它放手干活时你还能睡得着。签收只冻结交付记录，不替你合并或推送。</p>
</blockquote>

<blockquote>
<p><strong>幻想四：多 Agent 就是让几个模型开个会。</strong><br />
<strong>现实：没有角色、状态和门禁的多 Agent，只是互相污染。</strong><br />
真正有用的协作靠任务板、角色分工、跨仓契约、联合测试和交付证据，最后还要人来签收。多 Agent 的价值是隔离责任和并行验证，不是凑热闹。Matrix 同时支持单 Agent 和多 Agent：一个人能做完的事不硬拆，需要拆的时候有据可查。</p>
</blockquote>

**结论：Astra 越强，越值得把「在哪干、谁来验、出了错怎么办」交给流程。模型负责聪明，工作台负责边界。**

## 它怎么工作

```
① 只读规划          ② 你点授权            ③ 隔离 worktree 执行        ④ 返工 / 签收
Agent 只能读仓库  →   计划页看步骤和范围  →   独立 linked worktree 改动  →   签收只冻结记录
不改任何文件          不授权就不写           测试真实跑，失败如实写       不合并、不推送
```

几个刻意为之的硬边界：

- **签收不等于合并**：不会自动 push、merge 或建 Issue。PR/MR 只在确认弹层里显式确认后，交给系统 `gh` / `glab` 创建。
- **计划不会静默降级**：空间要求的 linked worktree 不存在或失效时直接失败，不回退主工作树凑合执行。
- **失败不会伪装成成功**：模型或引擎报错就显示失败原因，不会退回到演示文本。
- **密钥不落库**：HTTP 供应商外部密钥通过 `env:MATRIX_STUDIO_KEY_<NAME>` 引用，页面不接收明文；从 Orca 导入也不复制密钥。

## 功能

### 一个窗口，管住多个 Agent 引擎

<p align="center">
  <img src="site/assets/screenshots/agents.webp" width="100%" alt="Agents 页面：PI、DeepSeek Harness、OpenCode、Claude Code、Codex、Gemini CLI、自定义 CLI 的探测状态与可用功能" />
</p>

- 本机 Agent CLI 目录：PI、DeepSeek Harness、OpenCode、Claude Code、Codex、Gemini CLI 与自定义 CLI，显示版本、可用状态与缺失原因。
- 一等 Agent Session：Chat 与终端双形态、消息幂等/排队/steer、等待/停止/重启，Session Control Token 与 operator 令牌分离。
- 舰队总览与 Collab 闭环：Workspace、Fleet、Run / Task / Message / Dispatch / Worker / Gate，支持 Bot 分组与自定义协作协调者。
- 编辑器、终端、浏览器、SSH 都在同一个窗口：Monaco + 外部 LSP、真实 PTY/xterm、内嵌 Edge/Chrome、系统 OpenSSH、Node Inspector 调试面板、`Ctrl+K` QuickSwitch。

### 模型怎么接，随你

<p align="center">
  <img src="site/assets/screenshots/models.webp" width="100%" alt="模型设置页：模型列表与详情，展示上下文、输入类型、推理强度与来源" />
</p>

- OpenAI 兼容 **Chat Completions** 与 **Responses** 双协议，连接测试、模型探测、导入统一走 `GET /models`。
- 本机 OpenCode Go 路径；自定义模型支持 `low` / `medium` / `high` 推理强度。
- 流式回复、排队编辑、暂停/继续/停止/steer；对话分支与编辑并重发。
- 图片粘贴、查看与标注（标注 PNG 加入草稿），多轮图片历史；文本/代码附件内联，历史不落附件正文。

### 权限、审批、自动化都不是装饰

| 会话权限 | 目标驱动编排 |
|---|---|
| ![会话权限](site/assets/screenshots/permissions.webp) | ![目标驱动编排](site/assets/screenshots/orchestration.webp) |

- 四档会话权限：询问批准 / 接受编辑 / 替我批准 / 完全访问；全局默认只作用于新会话。
- 需要批准的调用出现在时间线与 `Ctrl+I` 跨会话待处理面板；工具调用写入脱敏审计，`full_access` 有高风险提示。
- 62 个 `studio_*` 会话工具覆盖项目/空间/会话、文件、Git/worktree、命令、终端、Workflow/Automation、Browser、SSH 与 Forge。
- 自动化支持 RFC 5545 `RRULE`（IANA 时区、跨 DST）、真实预检命令、失败事件与固定退避重试。应用没开时不会假装跑过。

### 不止能聊天，还能配置和扩展

| Bots 与角色 | 技能库与插件 |
|---|---|
| ![Bots 配置](site/assets/screenshots/bots.webp) | ![技能库](site/assets/screenshots/library.webp) |

| 供应商接入 | 定时自动化 |
|---|---|
| ![供应商设置](site/assets/screenshots/providers.webp) | ![自动化](site/assets/screenshots/automations.webp) |

- **Bots 与角色**：绑定模型、工具白名单、运行策略与待处理请求集中管理。
- **真实 MCP 客户端**：stdio 与 HTTP（JSON/SSE），检测、同步工具、`tools/call`、读取资源与提示词；带会话池、超时与进程树清理。
- **本地声明式插件市场 + 技能库**：不下载、不执行远程代码；卸载只清理未被修改的归属资源。
- **从 Orca 只读导入**：扫描本机 Orca profile 与 OpenCode 配置，导入项目、供应商、MCP、SSH、技能、Bot 与自动化（导入项默认停用，不复制明文密钥）。
- **Git 工作台**：脏工作区禁切分支、受控 linked worktree、行内 Diff 批注、Review 汇总与本地交接包；确认弹层后才调用 `gh` / `glab` 建 PR/MR。

### 还有这些

- **桌面壳**：Tauri 2 打包，便携 ZIP 与 NSIS 安装包；包内自带 Node、前后端产物与零新增依赖的 `matrix` CLI，`matrix.cmd` 不用系统 Node、不改 PATH。
- **供应链**：GitHub Actions 在 `windows-latest` 上自动打包并上传产物，推 `v*` tag 自动创建 Release；Dependabot 定期检查 npm / Cargo / Actions 依赖。
- **托管 Chromium**（可选）：按 manifest 的 size/SHA-256 校验并安装固定版本 Chrome for Testing，支持镜像与本地 archive。
- **安全底座**：控制面只监听 `127.0.0.1:4080`，非回环访问强制令牌；子进程环境过滤、日志脱敏、进程树退出清理。
- **主题**：浅色 / 深色 / 跟随系统，桌面恢复窗口位置与大小。

## 适合谁，不适合谁

**可能适合你，如果：**

- 你同时维护几个有依赖关系的仓库，需要 Agent 看清跨仓影响面。
- 你愿意让 Agent 改代码，但不想它直接改主工作区，更不想它顺手 commit / push。
- 你需要一份能复查的交付记录：改了什么、跑过哪些测试、哪里没验证、谁在什么时候签收。
- 你本机已经装了 PI / DSH / OpenCode，或者有自己的 OpenAI 兼容服务，不想被一个模型或一家厂商锁死。
- 你在 Windows 上工作，想要解压即用、数据留在本机的桌面应用。

**大概不适合你，如果：**

- 你只想要一个网页聊天框或移动端 App（这个项目明确不做移动端）。
- 你希望开箱即用、不配置模型也不安装任何外部引擎——当前没有免费内置真实模型，PI / DSH / OpenCode 等 CLI 也不随包提供。
- 你想让 Agent 全自动跑完并自动合并发布，不需要人工审批。
- 你需要强隔离的 OS 沙箱：本机的命令、终端、SSH 与浏览器工具受权限和审批控制，但不是系统级沙箱。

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
├─ frontend/                React 19 控制台（Studio UI、Orca 风格壳层）
├─ cli/  bin/               matrix CLI（零新增依赖，只调 REST API）
├─ src-tauri/               Tauri 2 桌面壳（Rust）
├─ scripts/                 启动、打包、资源暂存、Chromium 校验
├─ tests/                   CLI / UI / E2E / harness / 场景测试
├─ docs/                    产品、架构、接口、CLI、构建与验收文档
├─ site/                    GitHub Pages 介绍页（含真实界面截图）
└─ .github/workflows/       CI / Desktop Release / Deploy Landing Page
```

技术栈：Tauri 2 · Rust（`Cargo.lock` 要求 ≥ 1.94）· Node.js 24.9+ · TypeScript · Fastify 5 · `node:sqlite`（WAL）· React 19 · Vite 8 · Monaco · xterm.js。

## 快速开始

**环境要求**：Node.js `>= 24.9.0`（使用内置 `node:sqlite`）、支持 `git worktree` 的 Git。桌面打包额外需要稳定版 Rust、Windows 10/11 与 WebView2 Runtime。

### 直接下载桌面版

从 [Releases](https://github.com/h995466039/Matrix-Agent/releases) 下载 Windows x64 便携 ZIP 或 NSIS 安装包。便携版解压到可写目录后双击 `Matrix Agent.exe`，不需要系统预装 Node.js。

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

支持会话、工程任务、审批、`session-permission`、`tool-approvals`、`agents`、`fleet`、`collab`、`browser` 等子命令；详细用法见 [CLI 文档](docs/STUDIO_CLI.zh-CN.md)。便携包根目录的 `matrix.cmd` 会自动使用包内 Node 与 CLI。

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
- **外部引擎与模型自备**：PI、DSH、OpenCode 等 CLI 不内置；OpenCode Go 与 HTTP 模型按各自账号与上游规则计费，附件正文会发往所选上游。
- **本地工具不是 OS 沙箱**：`full_access` 只跳过当前会话的工具审批，不扩大工具目录，也不把工具变成系统沙箱。
- **定时与重试依赖应用运行时**：应用关闭期间不会触发；SSH 远程任务入口独立于本地 Studio 调度器。
- **未签名**：当前安装包默认未做 Authenticode 签名，Windows SmartScreen 可能提示；请从可信来源下载并核对 SHA-256。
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
