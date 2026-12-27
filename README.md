<p align="center">
  <img src="frontend/public/matrix-agent-mark.svg" width="84" height="84" alt="Matrix Agent" />
</p>

<h1 align="center">Matrix Agent</h1>

<p align="center">
  <strong>Agent 可以改代码，别直接动我的主仓库。</strong><br />
  本地运行的多仓库 AI 编程工作台：多仓库会话 · 隔离 worktree · 有状态的 Agent 协作 · 可核验交付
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
  <a href="#不同之处">不同之处</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#文档">文档</a>
</p>

<p align="center">
  <img src="site/assets/og.png" width="100%" alt="Matrix Agent — Agent 可以改代码，别直接动我的主仓库" />
</p>

会读写文件、执行命令、弹出权限审批的 Agent 工具已经很多了。如果你只需要在单仓库里改一个小文件，现成工具通常够用。

Matrix Agent 把精力放在通用 Agent 能力之外的几件具体事情上：**把多个仓库作为会话成员来管理、把每次任务变成可核验的交付记录、让多 Agent 协作有状态和门禁、用 System One 模型辅助协调员判断任务、让不同引擎和模型共用同一套流程。** 它跑在 Windows 本机，可以接入 PI、DSH、OpenCode v2、Claude Code、Codex、Gemini CLI 等本机引擎，也可以接 OpenAI 兼容接口或本机 OpenCode Go。

当前版本 `0.2.0` 候选版，源码公开，安装包默认未签名。

## 不同之处

### 1. 多仓库是会话成员，不是 prompt 里的路径

- 一个会话可以登记多个**成员项目**，工具调用按成员项目校验权限，非成员项目会直接被拒绝。
- **空间**可以为每个成员项目创建独立 linked worktree（`treeMode=space`）。任务和已授权计划使用空间 worktree，缺失或失效时直接失败，不会回退主工作树。
- 跨仓库的接口约定可以写成**契约**，按版本交接；配合**联合测试**与**交付门禁**一起判断能否签收。
- 交付证据按项目汇总，一个任务里每个仓库改了什么、测了什么分开列清楚。

### 2. 从授权到签收，交付记录都能查

- **只读规划**：任务开始时引擎只有只读权限，先读仓库、给出步骤和验收方式。OpenCode v2 的只读隔离会拒绝 `edit` / `shell`，只允许 `read` / `grep` / `glob` / `list`。
- **按版本和摘要授权**：你在计划页看过范围后确认授权，计划版本和摘要绑定这次执行。不授权就不会进入写阶段。
- **隔离执行**：改动只发生在独立 linked worktree，测试真实运行；失败如实记录，不伪装成成功。
- **交付修订**：每次交付保存 Diff、文件清单、测试结果和决定记录。可以请求返工生成新修订，也能导出交接包。
- **签收只冻结记录**：不合并、不推送、不发布。PR / MR 只在确认弹层放行后交给系统 `gh` / `glab` 创建。

一条交付记录大致长这样：

```text
交付 v2 · 待签收
成员项目   matrix-relay, docs-site
分支       relay/feat-slugify
基线       main · 源仓 HEAD 未移动
变更       src/slug.js +4 −1 · test/slug.test.mjs +19
验证       node --test · 6 passed · 0 failed
决定       授权 09:41 · 返工 v1 → v2
签收       冻结本地记录，不合并、不推送
```

### 3. 多 Agent 协作有状态、有门禁

不是多开几个聊天窗口。Collab 用一组明确的对象组织工作：

- **Run / Task / Message / Dispatch / Worker / Gate**：任务可以派发给已有会话，也可以启动新 worker；worker 在各自受控 worktree 执行，关键节点由测试或人工闸门放行。
- **收件箱与等待语义**：agent-control 的消息支持 `wait`，等目标会话处理完再继续；派发的 `autoSettle` 状态会持久化。
- **跨仓协作**：Bot 分组、自定义协作协调者、跨仓契约与联合测试都在同一套 Run 和交付记录里。
- **小任务不强迫组队**：单个 Agent 直接做同样走隔离 worktree、权限审批和交付记录；多 Agent 只在需要并行、跨仓或分角色复查时使用。

### 4. 换引擎或模型，权限和记录不换规矩

- PI、DSH、OpenCode v2、Claude Code、Codex、Gemini CLI 和自定义 CLI 统一为 **Agent Session**：支持 chat / terminal、消息排队、steer、等待、停止、重启，各有独立的 Session Control Token，与 operator 令牌分开。
- 模型可以走 OpenAI 兼容的 **Chat Completions / Responses** 双协议，也可以用本机 OpenCode Go；推理强度支持 `low` / `medium` / `high`。
- 不管底层用哪个引擎或模型，都要经过同一套**四档会话权限**（询问批准 / 接受编辑 / 替我批准 / 完全访问）、时间线与 `Ctrl+I` 待办审批、脱敏审计、任务板和交付记录。

### 5. System One 模型，辅助协调员管理任务

协调员需要不断做小而具体的判断：下一步先做什么、哪些仓库参与、风险高不高、要不要交给人确认。Matrix Agent 引入 **System One 决策模型（TypeSafe Jev）** 作为协调员的决策副手：

| 判断场景 | 问题类型 | 用途 |
|---|---|---|
| 下一步做什么、任务怎么分诊 | `choice` | 在候选任务 / 下一步动作里选择，并返回概率与置信度 |
| 风险等级、仓库优先级 | `score` | 按给定标准打分，辅助排序和分派 |
| 是否需要人工确认 | `noul` | 给出“需要升级”的概率，低于阈值时交回人工 |

- **结构化输入输出**：把当前空间、任务、成员仓库和近期状态作为 `state` 传入，模型直接返回类型化答案、概率和置信度，不需要解析自由文本。
- **低置信度兜底**：置信度低于阈值或涉及高风险时，交回规则或人工确认，不把猜测当决定。
- **可回查**：判断结果、概率和所用模型写入协调决策记录，供后续复查。
- **不替代边界**：只辅助协调员做路由、排序和升级判断，不替代现有审批、权限、隔离 worktree 和交付记录。

## 看它跑起来

<p align="center">
  <a href="site/assets/demo.gif"><img src="site/assets/demo-poster.webp" width="900" alt="点击播放 Matrix Agent 16 秒操作演示" /></a>
</p>

<p align="center"><sub>点击画面播放 16 秒录屏（GIF）：新会话 → Agents 引擎目录 → 模型 → 会话权限 → 供应商 → Bots。截图与动图来自真实界面，使用隔离的演示数据。</sub></p>

### 界面截图

| Agents 引擎与会话入口 | 模型与供应商 |
|---|---|
| ![Agents](site/assets/screenshots/agents.webp) | ![模型目录](site/assets/screenshots/models.webp) |

| 会话权限 | 目标驱动编排 |
|---|---|
| ![权限](site/assets/screenshots/permissions.webp) | ![编排](site/assets/screenshots/orchestration.webp) |

| Bots 与角色 | 技能库、MCP 与插件 |
|---|---|
| ![Bots](site/assets/screenshots/bots.webp) | ![技能库](site/assets/screenshots/library.webp) |

## 配套能力

这些是围绕上面流程提供的配套工具，属于日常会用到的部分：

- **权限与审计**：四档会话权限按会话设置，全局默认只影响新会话；62 个 `studio_*` 会话工具覆盖项目、空间、会话、文件、Git、worktree、命令、终端、浏览器、SSH 和 Forge；调用写入脱敏审计，不存原始敏感参数。
- **编辑器与调试**：Monaco 编辑器，外部 LSP 接入 Python、Java、Go、Rust、TypeScript、JavaScript；测试面板识别 `npm test`、`pytest`、`go test`、`cargo test`，带 Node Inspector 断点调试。
- **终端、浏览器与 SSH**：真实 PTY 终端 + xterm；内嵌 Edge/Chrome 浏览器基于 CDP，支持多标签、Console / Network，Agent 也能操作同一页面；SSH 工作台基于系统 OpenSSH，严格校验 `known_hosts`，支持远程文件、worktree 与端口转发。
- **图片与附件**：图片粘贴、查看、标注与多轮图片历史；文本/代码附件内联（单文件 ≤ 128 KiB，单轮 ≤ 256 KiB），附件正文不写入时间线或后续历史。
- **自动化与扩展**：自定义 RFC 5545 `RRULE`（IANA 时区、跨夏令时）、运行前真实预检、失败重试；真实 MCP 客户端支持 stdio / HTTP、工具同步与调用、资源和提示词；本地声明式插件市场；从 Orca 只读导入项目、供应商、SSH、Bot 与自动化，不复制密钥。
- **Windows 桌面与 CLI**：Tauri 2 打包便携 ZIP 与 NSIS 安装包，内置 Node 运行时与零额外依赖的 `matrix` CLI；GitHub Actions 在 Windows 上自动构建并发布 Release。
- **本地优先的边界**：控制面只监听 `127.0.0.1:4080`，任务与交付记录保存在本机 SQLite；外部密钥只用 `env:MATRIX_STUDIO_KEY_<NAME>` 引用；子进程环境过滤、日志脱敏、退出清理进程树。

## 架构

```mermaid
flowchart LR
  UI["Windows 桌面 · Tauri 2<br/>WebView2 + React 19"] -->|HTTP · SSE · window.relayDesktop| API["本机控制面<br/>Fastify 5 · 127.0.0.1:4080"]
  API --> DB[("SQLite WAL<br/>data/relay.db")]
  API --> WT["隔离 linked worktree<br/>PI / DSH / OpenCode v2"]
  API --> LLM["模型接口<br/>Chat Completions / Responses / OpenCode Go"]
  API --> SO["System One 决策模型<br/>TypeSafe Jev · 结构化判断与置信度"]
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

- 同时维护多个有关联的仓库，需要 Agent 跨项目理解上下文，而不是逐个仓库开窗口。
- 需要让改动经过确认、落在独立工作树，并且能跨会话分角色协作。
- 需要保留交付记录，方便自己回头查或交给同事复查。
- 本机已经装了 PI、DSH、OpenCode，或者有自己的 OpenAI 兼容服务。

**可能不适合：**

- 只需要在单仓库里改一个小文件，不需要隔离、证据或跨仓协作。
- 只想要一个网页聊天工具或移动端 App（这个项目不做移动端）。
- 希望安装后无需配置模型和任何外部 CLI 就能完成所有工作。当前没有免费内置真实模型，外部 CLI 也不随包提供。
- 希望 Agent 自动合并、推送和发布，不需要人工确认。
- 需要操作系统级强隔离沙箱，或需要正式版的稳定承诺。当前是 0.2.0 候选版，默认未签名。

## 当前限制

- OpenCode Go 和 HTTP 模型按各自账号与上游规则计费，附件正文会发往所选上游。
- 完全访问模式只跳过当前会话的工具审批，不扩大工具目录；本地命令、终端、SSH 和浏览器工具不是系统沙箱。
- 定时与重试依赖应用运行时，应用关闭期间不会触发；SSH 远程任务入口独立于本地 Studio 调度器。
- 安装包默认未签名，Windows SmartScreen 可能提示，请从可信来源下载并核对 SHA-256。
- 0.2.0 候选版接口和界面仍可能调整；升级前请完全退出旧实例并备份完整的 `data/` 目录。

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
