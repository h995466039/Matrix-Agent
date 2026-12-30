<p align="center">
  <img src="site/assets/mark.svg" width="84" height="84" alt="Matrix Agent" />
</p>

<h1 align="center">Matrix Agent</h1>

<p align="center">
  <strong>本地运行的多仓库、多 Agent 协作工作台</strong><br />
  用一条工程任务协调多个仓库，在同一张任务图里跟踪分工、依赖和验收证据。
</p>

<p align="center">
  <a href="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-4f7cff?style=flat-square"><img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-4f7cff?style=flat-square" alt="Platform: Windows | macOS" /></a>
  <a href="https://img.shields.io/badge/Tauri-2-7b6cf5?style=flat-square"><img src="https://img.shields.io/badge/Tauri-2-7b6cf5?style=flat-square" alt="Tauri 2" /></a>
  <a href="https://img.shields.io/badge/Node.js-%E2%89%A524.9-339933?style=flat-square"><img src="https://img.shields.io/badge/Node.js-%E2%89%A524.9-339933?style=flat-square" alt="Node.js >= 24.9" /></a>
  <a href="https://github.com/h995466039/Matrix-Agent/releases/tag/v0.2.0"><img src="https://img.shields.io/badge/release-v0.2.0-7b6cf5?style=flat-square" alt="Release v0.2.0" /></a>
  <a href="https://github.com/h995466039/Matrix-Agent/actions/workflows/ci.yml"><img src="https://github.com/h995466039/Matrix-Agent/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI" /></a>
  <a href="https://github.com/h995466039/Matrix-Agent/actions/workflows/desktop-release.yml"><img src="https://github.com/h995466039/Matrix-Agent/actions/workflows/desktop-release.yml/badge.svg?branch=main" alt="Desktop Release" /></a>
  <a href="https://h995466039.github.io/Matrix-Agent/"><img src="https://img.shields.io/badge/%E4%BB%8B%E7%BB%8D%E9%A1%B5-online-4f7cff?style=flat-square" alt="介绍页 online" /></a>
</p>

<p align="center">
  <a href="https://h995466039.github.io/Matrix-Agent/"><strong>介绍页</strong></a> ·
  <a href="https://h995466039.github.io/Matrix-Agent/#workbench">操作录屏</a> ·
  <a href="https://github.com/h995466039/Matrix-Agent/releases/latest"><strong>下载桌面版</strong></a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#方案全景">跨仓任务流</a> ·
  <a href="#system-one-辅助决策与分发">System One</a> ·
  <a href="#文档">文档</a>
</p>

<p align="center">
  <a href="https://h995466039.github.io/Matrix-Agent/#workbench"><img src="site/assets/screenshots/collaboration.webp" width="100%" alt="订单退款任务。中间是协调员的分工和验收条件，右侧任务图展示 Laya 建议、三个仓库的调查与执行依赖，底栏展示运行主机的资源占用。" /></a>
</p>

**一笔退款，三个仓库。** 用户在订单页提交申请，订单服务生成退款单，支付服务处理回调。要验证重复提交只产生一笔退款，三个仓库的改动和联调结果都得对得上。

在 Matrix Agent 中，选择相关项目并把任务交给 Matrix。默认启用的 **System One** 使用本机 **Laya Multilingual** 辅助选仓和拆分。协调员汇总只读调查，列出步骤、依赖和跨仓契约。你确认计划后，Agent 在隔离工作树中执行。右侧协作图随任务展开，点选节点可以查看建议、实际分工和复核结果。

## 快速开始

### 直接下载桌面版

| 平台 | v0.2.0 下载 | 启动方式 |
| --- | --- | --- |
| Windows 10/11 x64 | [便携 ZIP](https://github.com/h995466039/Matrix-Agent/releases/download/v0.2.0/Matrix-Agent_0.2.0_x64-portable.zip) · [安装程序](https://github.com/h995466039/Matrix-Agent/releases/download/v0.2.0/Matrix.Agent_0.2.0_x64-setup.exe) | 便携版解压到可写目录，双击 `Matrix Agent.exe`。需要 WebView2 Runtime |
| macOS 13.5+ | [Apple Silicon DMG](https://github.com/h995466039/Matrix-Agent/releases/download/v0.2.0/Matrix.Agent_0.2.0_aarch64.dmg) · [Intel DMG](https://github.com/h995466039/Matrix-Agent/releases/download/v0.2.0/Matrix.Agent_0.2.0_x64.dmg) | 选择对应芯片的安装包，打开 DMG，将应用拖入「应用程序」 |

桌面版内置 Node.js 和 `matrix` CLI。管理仓库需要支持 `git worktree` 的 Git。Windows 安装包未签名，macOS 使用临时签名且未经公证。发布页提供各文件的 SHA-256 校验值。[发行说明与校验值](https://github.com/h995466039/Matrix-Agent/releases/tag/v0.2.0)

### 从源码运行

安装 Node.js 24.9.0 或更高版本和 Git，然后执行以下命令。

```bash
git clone https://github.com/h995466039/Matrix-Agent.git
cd Matrix-Agent
npm install
npm run setup
npm start
```

首次启动会自动构建。打开 [本机工作台](http://127.0.0.1:4080)。开发时可用 `npm run dev` 同时启动后端（4080）和 Vite（5173）。

### 第一次使用

| 你想做什么 | 如何开始 |
| --- | --- |
| 普通对话 | 默认模型为 DeepSeek V4.1 Flash（Magpie），使用前启动本机 Magpie 代理 `http://127.0.0.1:3425/v1`。也可选择已登录的 OpenCode Go，或在「设置 → 智能与模型 → 供应商」保存自己的服务，依次点击「检查连接」「探测模型」「导入所选」 |
| 跨仓工程任务 | 安装并配置 PI、DSH 或符合要求的 OpenCode v2。添加本地 Git 项目，选择本次涉及的仓库和 Matrix，使用「工程任务」发送目标。先核对范围和计划，再授权执行 |
| 使用决策模型 | 默认使用内置 Laya，首次需要判断时自动准备依赖和权重。在「设置 → 智能与模型 → System One」可提前点击「检查连接」，或为不同空间选择模型和模式 |

## 方案全景

以订单退款为例，把 WEB、API、PAY 加入同一个协作空间。可以先发起只读调查，确认谁负责生成退款单、谁负责处理重复回调，再决定改动范围。

> 请调查订单详情页到原路退款的完整链路。梳理 WEB、API 和 PAY 各自要改的地方，给出防止重复退款的接口约定、执行顺序和验收用例。先只读调查，等我确认计划。

```mermaid
flowchart TB
  TASK["订单退款 · 选定 WEB / API / PAY"] --> COORD["Matrix 协调员"]
  SO["System One · 默认本机 Laya"] -. "选仓、角色与拆分建议" .-> COORD
  COORD --> WEB["WEB · 订单页与进度显示"]
  COORD --> API["API · 退款申请与查询"]
  COORD --> PAY["PAY · 支付回调与去重"]
  WEB & API & PAY --> PLAN["汇总只读调查 · 确认接口契约和计划"]
  PLAN -->|授权执行| EXEC["按依赖分发到隔离工作树"]
  EXEC --> VERIFY["联调验证 · 交付门禁"]
  SO -. "复核步骤报告与验收证据" .-> VERIFY
  VERIFY --> DELIVERY["交付修订 · 人工签收"]
```

## 多项目协作空间

- **限定任务范围**。空间管理一组本地仓库。每轮任务可以只选其中几个，工具权限按成员项目校验。明确指定的项目、负责人和只读要求优先。
- **从工作树进入会话**。在 Git 面板的「本地工作树」中选择「在此树开始会话」或「打开关联会话」。编辑器、终端和工具使用会话绑定的目录，审批时可以核对操作位置。切换会话会保留草稿，编辑器会提示磁盘变更冲突。
- **按版本协作**。空间可以为成员创建独立 linked worktree。协调员将跨仓接口的版本、上下游和验收条件写进计划，下游执行前检查契约状态。空间配置发生变化时，重新核对受影响的计划。

## System One 辅助决策与分发

对话模型、工程执行引擎和 System One 决策模型分别配置。开启 System One 后，桌面对话默认打开「详情 → 协作」。新会话显示主控和决策模型，普通回复期间 Laya 待命。团队工程任务启动后，右侧 DAG 显示模型建议、协调员实际选仓、并行调查、执行依赖和交付状态。窄屏可从工作台打开协作面板。

| 能力 | 在工作台中如何使用 |
| --- | --- |
| 建议分工 | 对未指派的 Collab 任务推荐空闲参与者。点「按建议派发」预填收件人，核对后发送 |
| 匹配执行者 | 展开建议查看项目、能力、工作树、历史结果和当前负载。信心不足时显示「规则推荐」 |
| 复核子任务 | 对照需求覆盖、验证证据、结果一致性检查每份报告。交付后逐项查看直接证据、间接证据、缺失和冲突 |
| 执行提醒 | 派发超时、同一任务连续失败两次，或执行中连续五分钟没有进展时，定位到对应任务或步骤。等待审批、阻塞和暂停期间抑制停滞提醒 |

### 模型与运行模式

在「设置 → 智能与模型 → System One」选择全局默认，也可为单个空间覆盖。**辅助决策**把有效建议交给协调员。**仅观察**调用模型并记录结果供对照。**关闭**停用该范围的判断。模型不可用或判断不确定时，协调员按原流程继续。远端调用需要显式选择远端配置。

| 连接方式 | 配置 |
| --- | --- |
| 内置 Laya（默认） | 本机管理 Laya 0.7.1 Multilingual，按需启动，准备完成后可离线推理 |
| 自建 Laya | 填写服务基址和模型 ID，例如 `http://127.0.0.1:8000/v1` 与 `multilingual` |
| TypeSafe Jev 或兼容服务 | 选择 Jev 预设或支持 `POST /v1/systemone` 的服务，填写模型 ID 和凭据名称。以 `TEAM_JEV` 为例，在后端设置 `MATRIX_STUDIO_SYSTEM_ONE_API_KEY_TEAM_JEV` 和 `MATRIX_STUDIO_SYSTEM_ONE_URL_TEAM_JEV=https://api.typesafe.ai/v1` |

远端服务在辅助和观察模式下都会接收脱敏后的任务目标、项目和 Agent 能力摘要、报告片段及验收摘要，可能产生费用。[协议、请求示例与配置约束](docs/system-one/SPEC.md)

### 首次加载与资源占用

首次团队工程任务、Collab 分工或复核、手动检查连接都可以触发本机安装。后台联网准备独立 Python 环境和权重，期间协调员继续处理任务。底栏显示「安装中」「启动中」，就绪后可查看 Laya 的驻留内存。

- Windows x64 实测缓存约 **1.4 GB**，运行后额外占用约 **1.6 GiB** 内存，实际用量随环境变化。内置 Laya 使用 CPU 推理，其内存已计入整机用量。
- 点击窗口底栏查看运行主机的 CPU、内存和显存明细。Apple Silicon 使用统一内存，专用显存读数取决于系统和驱动。
- 缓存默认位于 `~/.cache/matrix-agent/laya`。用 `MATRIX_STUDIO_LAYA_CACHE` 指定缓存根目录，或用 `MATRIX_STUDIO_LAYA_AUTOINSTALL=0` 仅使用已安装的模型。

## 协调与任务分发

### 任务级：从系统判断到计划与派发

1. 协调员结合本轮范围与 System One 建议，分发只读调查，汇总各仓库的改动点和依赖。
2. 计划列出目标仓库、步骤、权限、跨仓契约和验收方式。授权绑定计划版本与摘要。
3. 执行者按依赖在隔离工作树中工作。以退款为例，API 定义退款接口，PAY 处理重复回调，WEB 按约定展示进度。
4. 联合测试按提交准备快照。交付门禁检查在途作业、验证结果、待办和契约状态。返工会生成新修订。

### 执行级：Collab 与 Agent Session

- **Collab** 用 `Run` 组织协作，`Task` 记录任务，`Message` 传递消息。`Dispatch` 可派给已有会话或新建 Worker，`Gate` 交给指定会话或人工决策。
- **收件箱**支持 `wait`，允许发送方等待目标会话处理完毕。系统持久化派发结果和 `autoSettle` 状态。
- **Agent Session** 支持对话、终端、排队、引导、等待、停止和重启。每个会话拥有独立控制令牌。单个 Agent 也可独立完成任务。

## 隔离执行与验收

- 工程任务先只读规划。OpenCode v2 的只读隔离允许 `read`、`grep`、`glob`、`list`，拒绝 `edit` 和 `shell`。
- 工程写入使用隔离工作树。工作树失效时停止执行，写锁避免同一项目被多个执行者同时修改。
- 每份交付修订保存 Diff、文件清单、验证结果、契约状态和决定记录，可导出交接包。签收只冻结当前修订与证据，合并、推送和发布另行决定。创建 PR / MR 需先确认，再调用 `gh` / `glab`。

## 引擎与模型

- 「智能体 · Agents」管理 PI、DeepSeek Harness、OpenCode、Claude Code、Codex、Gemini CLI 与自定义 CLI 会话。可用的工程任务路线取决于本机引擎能力。
- 「供应商」支持 OpenAI 兼容 Chat Completions 和 Responses，使用 `GET /models` 探测并导入模型。也可使用本机 OpenCode Go 登录，选择支持的推理强度。

## 配套能力

- **权限与审计**。会话可选询问批准、接受编辑、替我批准、完全访问。用 `Ctrl+I` 集中处理跨会话待办，工具调用写入脱敏审计。
- **编辑与调试**。Monaco 接入本机 LSP，支持 Python、Java、Go、Rust、TypeScript 和 JavaScript。测试面板识别 npm、pytest、Go 和 Cargo，支持 Node Inspector 断点调试。
- **终端、浏览器与 SSH**。内置 PTY 终端、Edge/Chrome 多标签工作台、Console 和 Network。系统 OpenSSH 支持远程文件、工作树和端口转发。
- **图片与附件**。支持图片粘贴、标注和多轮图片历史。文本与代码附件正文随当前请求发送，历史记录保留引用。
- **自动化**。按 IANA 时区设置 RRULE、预检和失败重试。可启用后台常驻守护，在桌面退出后继续调度。SSH 远程项目支持派发前审批。
- **扩展与导入**。通过 stdio / HTTP 连接 MCP 服务，调用工具、读取资源和提示词。支持本地声明式插件，以及从 Orca 只读导入项目、历史会话、供应商、SSH、Bot 和自动化等数据。

## 看它跑起来

<p align="center">
  <a href="site/assets/demo.gif"><img src="site/assets/demo-poster.webp" width="900" alt="点击查看订单退款任务的协作图、计划和模型设置录屏" /></a>
</p>

[在介绍页播放录屏](https://h995466039.github.io/Matrix-Agent/#workbench) · [查看动态 GIF](site/assets/demo.gif)

### 界面截图

| 任务计划与执行依赖 | System One 模型与空间配置 |
| --- | --- |
| ![团队计划](site/assets/screenshots/plan.webp) | ![System One 设置](site/assets/screenshots/system-one.webp) |
| **运行主机资源与 Laya 内存** | **Collab 分工与复核** |
| ![运行资源](site/assets/screenshots/resources.webp) | ![任务板](site/assets/screenshots/collab.webp) |
| **会话权限** | **编排与自动化** |
| ![权限](site/assets/screenshots/permissions.webp) | ![编排](site/assets/screenshots/orchestration.webp) |

截图和录屏来自 v0.2.0 工作台。退款任务、模型结果和资源读数使用示例数据。

## 架构

```text
桌面端（Tauri 2 / WebView2 / WKWebView / React 19）
        │ HTTP · SSE · window.relayDesktop
        ▼
本机控制面（Fastify 5 · 127.0.0.1:4080）
        ├─ 协作空间 / 任务 / 计划 / 契约 / 交付（SQLite WAL）
        ├─ 协调员 + System One（内置 Laya / 自建服务 / Jev）
        ├─ Collab 运行层（Run / Task / Message / Dispatch / Worker / Gate）
        ├─ Agent Session（PI / DSH / OpenCode / Claude / Codex / Gemini / 自定义 CLI）
        ├─ 对话模型（OpenAI Chat Completions / Responses / OpenCode Go）
        └─ 本机工具（Git / 工作树 / PTY / 浏览器 / SSH / MCP）
```

```text
.
├─ backend/                 Fastify、SQLite、协作与 Studio 领域服务
│  └─ src/system-one/       模型适配、Laya 运行时、决策与复核
├─ frontend/                React 19 控制台与协作图
├─ cli/  bin/               matrix CLI，通过 REST API 连接控制面
├─ src-tauri/               Tauri 2 桌面壳（Rust）
├─ scripts/                 启动、构建、资源暂存、便携打包、Chromium 校验
├─ tests/                   CLI / UI / E2E / harness / 场景测试
├─ docs/                    产品、架构、接口、CLI、构建与验收文档
├─ landing/                 GitHub Pages 介绍页源码
├─ site/                    README 与介绍页共用的徽标、主视觉、截图与录屏
└─ .github/workflows/       CI / Desktop Release / Deploy Landing Page
```

开发栈包括 Tauri 2、Rust（`Cargo.lock` 要求 ≥ 1.94）、Node.js 24.9+、TypeScript、Fastify 5、`node:sqlite`（WAL）、React 19、Vite 8、Monaco 和 xterm.js。

### 打包桌面版

```bash
npm run desktop:portable   # Windows 便携 ZIP → artifacts/desktop/
npm run desktop:build      # Windows NSIS 或 macOS DMG（由平台配置决定）
```

Windows 默认输出未签名包，支持通过 `MATRIX_SIGN_CERT_THUMBPRINT` 或 `MATRIX_SIGN_PFX_PATH`（+ `MATRIX_SIGN_PFX_PASSWORD`）执行 Authenticode 签名；macOS 当前使用 ad-hoc 签名且未公证。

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

真实模型、真实引擎与 System One 相关的冒烟脚本会消耗账号额度或依赖本机环境，不纳入默认确定性测试。

## 适合什么情况

- 维护有依赖关系的多个仓库，希望在动手前明确接口约定、执行次序和验收条件。
- 多个 Agent 并行工作，需要通过独立工作树分隔改动，统一检查交付证据和审批。
- 已有对话模型或本机工程引擎，希望在同一工作台管理项目、分工和结果复核。

## 当前限制

- 本机控制面默认监听 `127.0.0.1:4080`，数据保存在本机 SQLite。外部引擎和对话模型需要各自配置，云端调用按服务方条款计费。
- 完全访问模式跳过当前会话的工具审批。工具范围仍受现有权限限制，本地命令、终端、SSH 和浏览器操作直接作用于目标环境。
- 定时与重试需要调度器运行。希望退出桌面后继续执行时，请开启并核对后台守护状态。
- 升级前请退出旧实例并备份完整的数据目录。Windows 便携版的数据位于解压目录下的 `data/`。

## 文档

- [System One 产品设计](docs/system-one/DESIGN.md) · [架构与适配器](docs/system-one/ARCHITECTURE.md) · [开发规格与验收标准](docs/system-one/SPEC.md)
- [Studio 用户指南](docs/STUDIO_RELEASE.zh-CN.md)
- [供应商接入指南](docs/STUDIO_QUICKSTART.zh-CN.md)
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

设计与原型文档位于 `docs/design/`。[GitHub Pages 介绍页](https://h995466039.github.io/Matrix-Agent/) 使用 React、Tailwind CSS、Radix UI、Motion 和 Lucide，沿用 Aceternity UI 与 Magic UI 的 MIT 许可动效模式。主视觉使用 AI 生成的原创背景。修改 `landing/` 或 `site/assets/` 后，推送到 `main` 会触发 [Pages 工作流](.github/workflows/pages.yml)。

```bash
npm ci --prefix landing
npm run dev --prefix landing
npm run build --prefix landing
```
