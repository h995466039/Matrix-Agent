# RELAY — 本地多仓库协作控制平面

RELAY 是一个**纯 Web 应用**：后端使用 Node.js + Fastify + 内置 `node:sqlite`，前端使用 React + Vite。它面向本机多仓库并行开发，统一编排 `PI`、`DSH`、`OPENCODE` 三种本地 CLI 编码引擎，并提供跨仓库的 Thread / Turn / Handoff 协作、运行日志、Git Worktree、Diff、测试证据与审批。

运行时不依赖 Rust、Tauri 或桌面可执行文件。生产模式下 Node 进程同时提供 REST API、SSE 和构建后的 React 控制台。

## 快速开始

环境要求：

- Node.js `>= 24.9.0`（内置 `node:sqlite`）
- Git（需要支持 `git worktree`）
- 可选：本机安装 `pi` / `dsh` / `opencode` CLI；只浏览界面或跑测试时可以先用 fake CLI

```bash
npm install
npm run setup          # 安装 backend / frontend 依赖
npm start              # 首次启动自动构建，http://127.0.0.1:4080
```

`npm start` 是**单服务模式**：同一个 Node 进程同时提供 REST API、SSE 与构建后的 React 控制台，默认端口 `4080`，无需再启动前端服务器。首次启动或源码变更后会自动构建，也可以先手动执行 `npm run build`。

打开 <http://127.0.0.1:4080/>。API 与页面同源；健康检查：`GET /api/v1/health`。

### 开发模式

```bash
npm run dev
```

- 后端：<http://127.0.0.1:4080>
- 前端：<http://127.0.0.1:5173>（Vite 将 `/api` 代理到 4080）

### 常用脚本

| 命令 | 作用 |
|---|---|
| `npm run setup` | 安装 backend / frontend 依赖 |
| `npm run dev` | 同时启动后端与 Vite 开发服务器（前端热更新） |
| `npm run build` | 构建后端与前端 |
| `npm start` | 构建（如需）并启动单一服务，UI + API 同端口 |
| `npm test` | 后端测试 + 前端类型检查与 lint |
| `npm run typecheck` | 前后端类型检查 |
| `npm run test:acceptance` | API + Playwright 验收套件 |

## 架构

```text
frontend/ (React/Vite) ── /api/v1 ──> backend/ (Fastify)
                                      ├─ SQLite (WAL)       数据与事件
                                      ├─ SSE                运行日志/状态推送
                                      ├─ Git worktrees      每仓库隔离执行
                                      ├─ local CLI           PI / DSH / OPENCODE
                                      ├─ artifacts          补丁/日志/测试报告/handoff
                                      └─ coordinator        引擎驱动的 dispatch/验收决策
```

- **存储**：单个 SQLite 数据库（默认 `backend/data/relay.db`），WAL 模式；迁移由 `PRAGMA user_version` 管理。
- **前端**：React 19 + Vite；构建产物 `frontend/dist` 由后端静态托管，深链接回退到 `index.html`。
- **实时性**：运行 stdout/stderr 以 `run.log.chunk` 推送；状态、步骤、Diff、协作消息通过 SSE 推送。
- **隔离**：每个运行使用 Git Worktree；`.relay/` 不进入 Diff。
- **引擎配置**：Settings 可读取/写入 PI、DSH、OpenCode 的原生配置（带时间戳备份），并在每次运行中快照 `provider/model/reasoningEffort`。
- **Agent 档案**：`custom_agents` 保存名称、角色、System Prompt、默认引擎/模型与配色图标；派发与协作线程可绑定 Agent，运行写入档案快照并将人设前置到 prompt。
- **协调者**：每个 Mission 默认有一个 PI 协调者；派发前返回 allow/block，验收前返回 approve/rework/abstain，决策持久化并可自动验收。

### 界面素材与动效

指挥台与 Agent 档案库的主视觉、4 个内置 Agent 徽章位于 `frontend/public/art/`，均为 WebP：主视觉 1920×1080，徽章 256px。内置档案通过 `AgentBadge` 显示徽章，自定义档案仍使用可选的 Lucide 图标，演示素材不会绑定到用户创建的数据上。新界面以生成的中继门场景为舞台，配有交付率仪表、计数 KPI、信号条与档案水印；舞台漂移、扫描线、数字缓动和卡片错峰入场都遵循系统 `prefers-reduced-motion` 与设置中的「减少动效」开关。静态资源与 API 同源托管：`assets/` 使用一年 immutable 缓存，`index.html` 使用 `no-cache`；重新构建后新的 hash 文件无需重启服务即可访问。

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `RELAY_HOST` / `RELAY_PORT` | `127.0.0.1` / `4080` | 监听地址与端口 |
| `RELAY_DATA_DIR` | `backend/data` | SQLite、worktrees、artifacts、logs 的根目录 |
| `RELAY_DB_PATH` | `<data>/relay.db` | SQLite 路径 |
| `RELAY_WORKTREES_ROOT` | `<data>/worktrees` | Worktree 根目录；`npm start` 启动器会改为 `~/.relay-worktrees` |
| `RELAY_ALLOWED_WORKTREE_ROOTS` | worktree 根 | 额外允许的 Worktree 根（系统 `path.delimiter` 分隔） |
| `RELAY_WEB_DIR` | `frontend/dist` | 前端构建产物目录 |
| `RELAY_PI_COMMAND` / `RELAY_DSH_COMMAND` / `RELAY_OPENCODE_COMMAND` | CLI 名称 | 覆盖可执行文件路径 |
| `RELAY_PROBE_ON_START` | `true` | 启动时探测 CLI |
| `RELAY_PROBE_INTERVAL_SEC` | `60` | 周期探针间隔；`0` 关闭 |
| `RELAY_AUTH_TOKEN` | 空（关闭） | 设置后除健康检查外 API 需要 Bearer Token；SSE/下载支持 `?token=` |
| `RELAY_ALLOWED_ORIGINS` | `http://127.0.0.1:5173,http://localhost:5173` | 允许的 CORS 来源 |
| `RELAY_COORDINATOR` | `on` | 设为 `off` 关闭默认协调者 |
| `RELAY_LOG_LEVEL` | `info` | Fastify 日志级别 |
| `RELAY_SKIP_BUILD` | 空 | 设为 `1` 时 `npm start` 跳过自动构建（产物必须已存在） |
| `RELAY_FORCE_BUILD` | 空 | 设为 `1` 时 `npm start` 强制重新构建 |

引擎原生配置文件位置：

| 引擎 | 配置 |
|---|---|
| PI | `PI_CODING_AGENT_DIR` 或 `~/.pi/agent/settings.json` + `models.json` |
| DSH | `DSH_HOME` 或 `~/.dsh/profiles/headless/cordis.patch.yml` |
| OpenCode | `OPENCODE_CONFIG` 或 `~/.config/opencode/opencode.json` + `opencode models` |

## API

`GET /api/v1/bootstrap`, `/config`, `/engines/config`, `/projects`, `/agents`, `/missions`, `/missions/:id/collaboration`, `/inbox`, `/runs`, `/runs/:id/{logs,diff}`, `/artifacts`, `/approvals`, `/events/stream`（SSE，支持 `Last-Event-ID`）；`PUT /engines/:harness/config` 读取/写入原生引擎配置；`POST` 用于 register/create/edge/turn/launch/message/reply/escalation/decide/cancel/retry/accept；`PATCH` 用于 config、mission、thread、handoff；`POST/PATCH/DELETE /agents/:id` 管理 Agent 档案，派发载荷可携带 `agentId`。

`guide` / `pause` / `resume` 对 CLI 流式适配器返回 `422 CAPABILITY_UNSUPPORTED`，这是明确的能力边界，不是占位实现。

## 测试

```bash
npm --prefix backend run typecheck
npm --prefix backend test
npm --prefix frontend run typecheck
npm --prefix frontend run lint
npm --prefix frontend run build
```

验收套件（需要 Playwright Chromium）：

```bash
npm --prefix frontend install
npx playwright install chromium
npm run test:acceptance
```

可选参数：

```bash
node tests/ui/run-all.mjs --api-only
node tests/ui/run-all.mjs --ui-only
node tests/ui/run-all.mjs --filter approval
node tests/ui/run-all.mjs --headed
```

真实引擎冒烟（会消耗额度，需先完成 CLI 登录/密钥配置）：

```bash
RELAY_REAL_ENGINES=1 node tests/e2e/real-engine-smoke.mjs
```

## 安全边界

- 默认仅监听回环地址；不要在无鉴权时暴露到局域网。
- 所有子进程通过 `cross-spawn` 以 `shell: false`、`windowsHide: true` 启动；Windows 终止运行使用 `taskkill /T /F`。
- 项目路径、Worktree、Artifact 预览/下载均校验真实路径包含关系；项目路径禁止符号链接。
- 异常退出后重启会清理孤儿运行、写锁与伪造的历史测试计数。

设计文档见 [`docs/BACKEND_DESIGN.md`](docs/BACKEND_DESIGN.md) 与 [`docs/superpowers/specs/2026-12-04-cross-repo-collaboration-core-design.md`](docs/superpowers/specs/2026-12-04-cross-repo-collaboration-core-design.md)。
