<p align="center">
  <img src="site/assets/mark.svg" width="84" height="84" alt="Matrix Agent" />
</p>

<h1 align="center">Matrix Agent</h1>

<p align="center">
  <strong>多项目、多仓库、多 Agent 协作工作台。</strong><br />
  System One 模型辅助判断，协调员负责编排与分发，隔离 worktree 执行，验收门收口。
</p>

<p align="center">
  <a href="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-4f7cff?style=flat-square"><img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-4f7cff?style=flat-square" alt="Platform: Windows | macOS" /></a>
  <a href="https://img.shields.io/badge/Tauri-2-7b6cf5?style=flat-square"><img src="https://img.shields.io/badge/Tauri-2-7b6cf5?style=flat-square" alt="Tauri 2" /></a>
  <a href="https://img.shields.io/badge/Node.js-%E2%89%A524.9-339933?style=flat-square"><img src="https://img.shields.io/badge/Node.js-%E2%89%A524.9-339933?style=flat-square" alt="Node.js >= 24.9" /></a>
  <a href="https://img.shields.io/badge/version-0.2.0%20candidate-7b6cf5?style=flat-square"><img src="https://img.shields.io/badge/version-0.2.0%20candidate-7b6cf5?style=flat-square" alt="Version 0.2.0 candidate" /></a>
  <a href="https://github.com/h995466039/Matrix-Agent/actions/workflows/ci.yml"><img src="https://github.com/h995466039/Matrix-Agent/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI" /></a>
  <a href="https://github.com/h995466039/Matrix-Agent/actions/workflows/desktop-release.yml"><img src="https://github.com/h995466039/Matrix-Agent/actions/workflows/desktop-release.yml/badge.svg?branch=main" alt="Desktop Release" /></a>
  <a href="https://h995466039.github.io/Matrix-Agent/"><img src="https://img.shields.io/badge/%E4%BB%8B%E7%BB%8D%E9%A1%B5-online-4f7cff?style=flat-square" alt="介绍页 online" /></a>
</p>

<p align="center">
  <a href="https://h995466039.github.io/Matrix-Agent/"><strong>介绍页</strong></a> ·
  <a href="https://h995466039.github.io/Matrix-Agent/#workbench">16 秒演示</a> ·
  <a href="https://github.com/h995466039/Matrix-Agent/releases"><strong>下载桌面版</strong></a> ·
  <a href="#方案全景">方案</a> ·
  <a href="#system-one-辅助决策与分发">System One</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#文档">文档</a>
</p>

<p align="center">
  <img src="site/assets/og.png" width="100%" alt="Matrix Agent — 多项目、多仓库、多 Agent 协作工作台" />
</p>

Matrix Agent 是一个本地运行的多项目、多仓库、多 Agent 协作工作台。它想解决的不是“让一个 Agent 改一个文件”，而是真实团队里跨仓任务最难的两步：**判断该做什么、该分给谁**。

- **协作空间**把多个本地 Git 仓库编成同一个任务上下文。每个成员项目有自己的分支和 worktree，也可以为每个成员创建独立 linked worktree；工具按成员项目校验权限。
- **System One 决策模型**默认使用本机 Laya Multilingual，辅助协调员选择仓库、拆分任务、分配角色及复核交付证据。可切换到自建 Laya、TypeSafe Jev 或兼容服务。
- **协调员**把判断落成计划、跨仓契约与步骤，把任务分发给对应 Agent 会话或新启动的 worker；执行层用 **Collab 的 Run / Task / Message / Dispatch / Worker / Gate** 组织任务板和协作消息。
- **隔离 worktree、跨仓契约、联合测试与交付门禁**负责收口。签收只冻结交付记录，不合并、不推送。

读写文件、终端、浏览器、SSH、MCP、插件这些是配套工具，不是这套方案的主线。

## 方案全景

```mermaid
flowchart TB
  subgraph SPACE["协作空间 · 多项目成员"]
    R1["matrix-relay"] --- R2["docs-site"] --- R3["api-gateway"]
  end

  TASK["任务：目标、范围、成员仓库"]
  SO["System One 模型<br/>choice / score / noul"]
  COORD["协调员"]
  PLAN["计划 · 步骤 · 跨仓契约"]
  DISPATCH["分发：Agent 会话 / Worker"]
  WT["隔离 linked worktree × N"]
  COLLAB["Collab<br/>Run / Task / Message / Dispatch / Worker / Gate"]
  VERIFY["契约冻结 · 联合测试 · 交付门禁"]
  DELIVERY["交付修订 vN"]
  HUMAN["人工签收 · 只冻结记录"]

  SPACE --> TASK
  TASK --> SO
  SO -->|类型化答案 · 概率 · 置信度| COORD
  COORD --> PLAN
  PLAN --> DISPATCH
  DISPATCH --> WT
  WT --> COLLAB
  COLLAB --> VERIFY
  VERIFY --> DELIVERY
  DELIVERY --> HUMAN
  COORD -. 低置信度 / 高风险 .-> HUMAN
```

## 多项目协作空间

- **空间是任务的边界**：协作空间绑定一组已注册的本地项目；任务属于空间，带上目标、范围、意图和成员仓库。分析、计划、步骤、契约和交付证据都按成员项目汇总。
- **每个成员有自己的执行环境**：成员项目保留自己的分支与 worktree；空间可以按成员开启独立 linked worktree（`treeMode=space`），Workspace 进一步支持 1:N 工作树和每个 Agent 独立工作树。
- **跨仓契约**：一个仓库对另一个仓库的接口约定（主题、版本、期望、冻结状态）会随计划对齐；下游派发前会检查上游契约是否有效，冲突会被挡下或升级给人。
- **联合测试与交付门禁**：多个仓库的改动需要按提交准备快照并运行联合测试；交付前重算门禁，检查在途作业、验证结果、待办和契约状态，再由人签收。
- **权限按成员校验**：会话与工具调用只对当前任务的成员项目生效，非成员项目会被拒绝；空间具备独立的交换目录和证据汇总。

## System One 辅助决策与分发

首次启动默认启用 **Laya Multilingual · 辅助决策**。桌面对话右侧的「详情 → 协作」展示当前模型、分工建议、协调员实际选仓、执行步骤和交付状态。窄屏可从工作台打开。普通对话期间模型待命。

首次提交团队工程任务、触发 Collab 分工或复核、在「设置 → 智能与模型 → System One」点击「检查连接」时，后台自动准备独立 Python 环境及 Laya 0.7.1 多语权重。Windows x64 实测缓存约 1.4 GB。安装期间由原协调员继续处理，准备完成后可离线推理。设置 `MATRIX_STUDIO_LAYA_CACHE` 可指定缓存根目录，默认使用 `~/.cache/matrix-agent/laya`。`MATRIX_STUDIO_LAYA_AUTOINSTALL=0` 仅使用已安装的模型。

窗口底栏显示运行主机的 CPU、内存和显存用量，点击可查看容量与占用明细。托管 Laya 启动时显示加载提示，就绪后显示进程驻留内存，已计入整机内存。Windows x64 实测约 1.6 GiB，实际用量随环境和负载变化。

Collab 任务板会根据项目、技能、历史结果和空闲情况自动推荐参与者。展开建议查看依据，点击「按建议派发」核对后发送。执行结果回传后可查看需求覆盖、验证证据和结果一致性。团队工程对话在右侧任务图显示步骤复核。执行中连续 5 分钟没有进展或同一任务连续失败 2 次时，界面会提示排查。

可以按空间改用自建 Laya、Jev 或其他兼容 `POST /v1/systemone` 的服务，选择仅观察或关闭。远端凭据通过后端环境变量按名称绑定。例如 `TEAM_JEV` 对应 `MATRIX_STUDIO_SYSTEM_ONE_API_KEY_TEAM_JEV` 与 `MATRIX_STUDIO_SYSTEM_ONE_URL_TEAM_JEV=https://api.typesafe.ai/v1`。配置和协议示例见 [开发规格](docs/system-one/SPEC.md)。

| 决策点 | 问题类型 | 示例 | 协调员怎么用 |
|---|---|---|---|
| 任务分诊与拆分 | `choice` | 单仓、并行调查、跨仓契约、故障定位、澄清 | 核对任务范围与依赖 |
| 参与仓库与角色 | `noul` / `choice` | 哪些已选项目负责调查、实施或核对 | 结合原目标与负责人复核分发 |
| 风险 | `noul` | 是否涉及高风险操作 | 增加风险核查 |
| 交付复查 | `choice` | 直接或间接证据、缺证、冲突 | 辅助人工判断证据是否充分 |

System One 使用经过筛选的任务摘要和候选信息。服务离线、答案不可靠时，协调员按原流程继续。本机推理失败时不会自动切到云端。执行、授权和签收由已有控制面处理。

## 协调与任务分发

### 任务级：从系统判断到计划与派发

1. **任务进入空间**：成员仓库与目标确定，协调员开始处理。
2. **System One 分诊**。给出任务类型、参与仓库、角色、风险与拆分建议。
3. **仓库分析与契约对齐**：先只读分析；需要多个仓库参与时，接口约定形成契约并随计划对齐。
4. **生成计划与步骤**：步骤标明目标仓库、访问级别、依赖与验收方式；计划通过摘要和版本绑定这次执行。
5. **分发执行**：步骤派给对应仓库的 Agent 会话或新 worker，在各自的隔离 worktree 里执行；测试真实运行，失败如实记录。
6. **验证与交付**：联合测试、契约冻结和门禁通过后形成交付修订；签收只冻结本地记录，合并、推送、发布仍由人决定。

### 执行级：Collab 与 Agent Session

- **Collab**：`Run` 组织一次多 Agent 协作；`Task` 是任务板条目；`Message` 是参与者之间/人工的消息；`Dispatch` 把任务派给已有会话或按任务启动新 Worker；`Gate` 是可选的人工或指定会话决策点。
- **收件箱与等待语义**：发给 Agent 的消息支持 `wait`，等目标会话处理完再继续；派发结果与 `autoSettle` 状态持久化。
- **Agent Session**：PI、DSH、OpenCode v2、Claude Code、Codex、Gemini CLI 和自定义 CLI 统一为会话，支持 chat / terminal、排队、steer、等待、停止、重启；每个会话有独立控制令牌，与 operator 令牌分开。
- **单 Agent 也可以**：小任务直接由一个 Agent 完成，沿用隔离 worktree、权限和交付记录；多 Agent 只在需要并行、跨仓或分角色验收时使用。

## 隔离执行与验收

- **只读规划在前**：引擎先在只读权限下读仓库、产出步骤和验收方式；OpenCode v2 的只读隔离会拒绝 `edit` / `shell`，只允许 `read` / `grep` / `glob` / `list`。
- **改动只在隔离 worktree**：每次执行落在独立 linked worktree；worktree 失效直接报错，不回退主工作树。写锁避免同一项目被多个执行者同时修改。
- **交付是修订而不是总结**：每次交付保存 Diff、文件清单、测试结果、契约状态和决定记录；可以返工生成新修订，也可以导出交接包。
- **签收不等于合并**：签收只冻结当前修订和证据，不自动 merge、push 或发布。PR / MR 只在确认弹层放行后交给系统 `gh` / `glab` 创建。

## 引擎与模型

- 本机引擎：PI、DeepSeek Harness、OpenCode、Claude Code、Codex、Gemini CLI 与自定义 CLI，统一探测版本、可用状态与能力，可在 Agents 页面管理。
- 模型接入：OpenAI 兼容 Chat Completions（`openai-compatible`）和 Responses（`openai-responses`）双协议，连接测试、模型探测与导入统一走 `GET /models`；也支持本机 OpenCode Go 与 `low` / `medium` / `high` 推理强度。
- 不管底层用哪个引擎或模型，权限、审批、审计、任务板和交付记录的规则一致。

## 配套能力

- **权限与审计**：四档会话权限（询问批准 / 接受编辑 / 替我批准 / 完全访问），时间线与 `Ctrl+I` 跨会话待办审批，脱敏审计记录，62 个 `studio_*` 受控工具。
- **编辑器与调试**：Monaco 编辑器接入外部 LSP（Python / Java / Go / Rust / TypeScript / JavaScript），测试面板识别 npm test、pytest、go test、cargo test，带 Node Inspector 断点调试。
- **终端、浏览器与 SSH**：真实 PTY 终端 + xterm；内嵌 Edge/Chrome 浏览器支持多标签、Console / Network；SSH 工作台基于系统 OpenSSH，支持远程文件、worktree 与端口转发。
- **图片与附件**：图片粘贴、查看、标注与多轮图片历史；文本/代码附件内联，附件正文不写入时间线或后续历史。
- **自动化与扩展**：自定义 RRULE（IANA 时区）、运行前真实预检与失败重试；真实 MCP 客户端（stdio / HTTP、工具同步与调用、资源与提示词）；本地声明式插件市场；从 Orca 只读导入项目、供应商、SSH、Bot 与自动化。
- **Windows / macOS 桌面与 CLI**：Tauri 2 在 Windows 上打包便携 ZIP 与 NSIS 安装包，在 macOS 上生成 Apple Silicon / Intel 双架构 DMG；内置 Node 与零额外依赖的 `matrix` CLI。GitHub Actions 自动构建，推 `v*` 标签发布 Release。
- **本地优先**：控制面只监听 `127.0.0.1:4080`，数据保存在本机 SQLite；外部密钥只用 `env:MATRIX_STUDIO_KEY_<NAME>` 引用；子进程环境过滤、日志脱敏与进程树清理。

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

## 架构

```text
桌面端（Tauri 2 / WebView2 / WKWebView / React 19）
        │ HTTP · SSE · window.relayDesktop
        ▼
本机控制面（Fastify 5 · 127.0.0.1:4080）
        ├─ 协作空间 / 任务 / 计划 / 契约 / 交付（SQLite WAL）
        ├─ 协调员 + System One 决策模型
        ├─ Collab 运行层：Run / Task / Message / Dispatch / Worker / Gate
        ├─ Agent Session：PI / DSH / OpenCode / Claude / Codex / Gemini / 自定义 CLI
        ├─ 模型接口：OpenAI Chat Completions / Responses / OpenCode Go
        └─ 本机工具：Git · 隔离 worktree · PTY 终端 · 内嵌浏览器 · SSH · MCP
```

```text
.
├─ backend/                 Node.js 控制面（Fastify + SQLite + 协作与 Studio 领域服务）
├─ frontend/                React 19 控制台
├─ cli/  bin/               matrix CLI（零新增依赖，只调用 REST API）
├─ src-tauri/               Tauri 2 桌面壳（Rust）
├─ scripts/                 启动、构建、资源暂存、便携打包、Chromium 校验
├─ tests/                   CLI / UI / E2E / harness / 场景测试
├─ docs/                    产品、架构、接口、CLI、构建与验收文档
├─ landing/                 GitHub Pages 介绍页源码（React + Tailwind CSS + Radix UI / shadcn 风格组件）
├─ site/                    README 与介绍页共用的徽标、主视觉、截图与演示资源
└─ .github/workflows/       CI / Desktop Release / Deploy Landing Page
```

技术栈：Tauri 2 · Rust（`Cargo.lock` 要求 ≥ 1.94）· Node.js 24.9+ · TypeScript · Fastify 5 · `node:sqlite`（WAL）· React 19 · Vite 8 · Monaco · xterm.js。

## 快速开始

**环境要求**：Node.js `>= 24.9.0`（使用内置 `node:sqlite`）、支持 `git worktree` 的 Git。桌面打包额外需要稳定版 Rust；Windows 10/11 需要 WebView2 Runtime，macOS 需要 13.5 或更高版本。

### 直接下载桌面版

从 [Releases](https://github.com/h995466039/Matrix-Agent/releases) 下载 Windows x64 便携 ZIP、NSIS 安装包，或 macOS DMG（Apple Silicon / Intel）。便携版解压到可写目录后双击 `Matrix Agent.exe`，不需要系统预装 Node.js；macOS 当前为 ad-hoc 签名且未公证，首次打开可能需要在“系统设置 → 隐私与安全性”中允许。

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

**可能适合：**

- 同时维护多个有关联的仓库，需要协调员判断哪些仓库参与、先后顺序和跨仓契约。
- 任务很多，需要快速的类型分诊、优先级排序、风险判断和下一步分发建议。
- 需要多 Agent 在各自隔离 worktree 并行执行，并且能保留交付记录和人工验收门。
- 本机已经装了 PI、DSH、OpenCode，或有自己的 OpenAI 兼容服务，并愿意接入 System One 模型辅助决策。

**可能不适合：**

- 只在单仓库里改一个小文件，不需要多项目协作、分发、契约或验收门。
- 只想要一个网页聊天工具或移动端 App（这个项目不做移动端）。
- 希望安装后无需配置模型、外部 CLI 或 System One 服务就能完成所有工作。
- 希望 Agent 自动合并、推送和发布，不需要人工确认。
- 需要正式版的稳定承诺。当前是 0.2.0 候选版，桌面安装包尚未配置正式代码签名。

## 当前限制

- 默认决策模型在本机运行。选择远端服务后，辅助和观察模式都会发送受限摘要，按服务方条款计费。
- OpenCode Go 和 HTTP 模型按各自账号与上游规则计费，附件正文会发往所选上游。
- 完全访问模式只跳过当前会话的工具审批，不扩大工具目录；本地命令、终端、SSH 和浏览器工具不是系统沙箱。
- 定时与重试依赖应用运行时，应用关闭期间不会触发；SSH 远程任务入口独立于本地 Studio 调度器。
- Windows 安装包默认未签名，SmartScreen 可能提示；macOS 为 ad-hoc 签名且未公证，Gatekeeper 可能要求手动放行。请从可信来源下载并核对 SHA-256。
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

设计与原型文档在 `docs/design/`。介绍页线上地址：https://h995466039.github.io/Matrix-Agent/ 。介绍页源码在 `landing/`，基于 React、Tailwind CSS、Radix UI（shadcn/ui 风格组件）、Motion、Lucide 图标、Inter / Noto Sans SC / JetBrains Mono 字体，以及 Aceternity UI / Magic UI 的 MIT 开源组件模式（边框光束、跑马灯、聚光卡片）改编。徽标为无底框的极光双环轨道 + 中心棱镜 SVG（白 → 青 → 蓝 → 紫渐变），首屏与 System One 主视觉为 AI 生成的原创背景图；页面包含平滑滚动、滚动进度条、视差、逐项渐显与弹窗/菜单过渡动效。本地预览：`npm ci --prefix landing && npm run dev --prefix landing`。
