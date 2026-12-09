# RELAY — 本地多仓库协作控制平面

RELAY 是一个**纯 Web 应用**：后端使用 Node.js + Fastify + 内置 `node:sqlite`，前端使用 React + Vite。它面向本机多仓库并行开发，统一编排 `PI`、`DSH`、`OPENCODE` 三种本地 CLI 编码引擎，并通过「协作空间 → 任务 → 协调员分析分发 → 仓库自决策」推进跨仓库开发，同时保留 Thread / Turn / Handoff、运行日志、Git Worktree、Diff、测试证据与审批能力。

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
| `npm run benchmark` | 合成数据压测 bootstrap / 空间 / 任务驾驶舱 |
| `npm run mcp` | 以 stdio 桥接运行中的 RELAY MCP 控制面 |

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
- **仓库智能体与公共智能体**：仓库线程 + Harness 就是仓库自己的执行智能体；`custom_agents` 保存公共能力池，可在项目注册表中设为某个仓库默认拉起的专项角色。仓库智能体执行任务时按需拉起公共智能体处理专项动作，每次调用上下文隔离，可被多个仓库并发拉起。
- **协调者**：每个 Mission 默认有一个 PI 协调者；派发前返回 allow/block，验收前返回 approve/rework/abstain，决策持久化并可自动验收。
- **仓库关系 DAG**：任务分析回合会识别仓库间的层级、上下级、依赖与接口关系，写入 `mission_relations`，在指挥台与任务驾驶舱以 DAG 展示；调度边仍由 `mission_edges` 独立负责。

### AI 控制面（MCP）

RELAY 把全部能力与配置同时暴露为 MCP 工具、REST API 和运行时技能，因此 AI 可以读取状态、创建/推进任务、管理仓库与智能体、切换引擎模型、处理审批，并让 RELAY 在隔离 Worktree 中修改自己的源码：

- MCP Streamable HTTP：`http://127.0.0.1:4080/mcp`（与 REST 共用服务层和鉴权边界）。
- 工具覆盖：系统/配置、仓库、智能体、空间、任务、计划、步骤、接口、线程、消息、收件箱、运行、审批、产物、事件，并提供 `api_request` 调用任意 `/api/v1` 路径。
- 每个 Worktree 自动获得 `.relay/skills/relay-control/SKILL.md` 与 `.relay/control-plane.json`，仓库智能体可在任务明确要求时回调控制面。
- PI 集成：`npm run install:pi` 会注册全局 `relay` MCP（`~/.pi/agent/mcp.json`，自动备份原配置）、安装 `relay-control` 技能；在 PI 的 codemode 中通过 `tools.mcp__relay__status({})` 等调用。
- MCP prompts：`operate`（端到端操作）与 `self_modify`（安全自修改）。
- 设置 `RELAY_AUTH_TOKEN` 后，`/mcp` 与 `/api/` 使用同一 Bearer Token。

详见 [`docs/MCP_CONTROL_PLANE.md`](docs/MCP_CONTROL_PLANE.md)。

### 协作空间模型

- **协作空间**：长期保存一组可协作的仓库清单和默认协调员；空间本身不执行任务。
- **任务**：在空间内创建，自动继承仓库清单与协调员快照。
- **分析分发**：协调员内核先选出候选仓库，给每个仓库派发只读的「分析回合」。
- **仓库自决策**：每个仓库在 `.relay/outbox.json` 的 `analysis` 中返回是否参与、实现范围、步骤提案、需要与哪些仓库对接、待确认问题。
- **计划与方案对齐**：各仓库提案合并为计划版本；仓库通过 `align` 回合接受或请求修改；冲突（A 需要 B，但 B 声明不参与）进入人工决策队列。
- **步骤执行**：分析完成后按已对齐计划创建步骤级 work 回合，而不是一个仓库一个巨型回合；interface 边不阻塞普通执行。
- **步骤接受**：运行完成不等于结果可用；步骤先进入待验收，证据与自检通过后才释放下游依赖，失败退回返工。
- **进度与协同验证**：步骤进度、接口状态、仓库验证和集成验证进入任务驾驶舱；协调员只做快速分类（通过 / 返工 / 人工）。
- **多仓库派发**：一次派发可以选中多个仓库，默认全选任务关联仓库。
- **System 1 协调员**：规则优先、带置信度和证据、异步、不启动 CLI、不写实现计划；旧 Mission 仍保留 engine-backed coordinator。
- **计划修订**：仓库在方案对齐中请求修改时，自动生成新计划版本并重新对齐（最多 3 版）。
- **接口契约**：接口记录包含 owner、版本、契约内容与 SHA-256，可冻结、可冲突裁决。
- **协同验证**：步骤完成后为参与仓库派发只读 `verify` 回合，汇总仓库、接口与集成验证矩阵。
- **决策闭环**：协调员 `needs_human` 决策进入全局 Inbox，可在任务驾驶舱或收件箱处理。
- **任务操作**：步骤可重试/跳过，任务可取消；重启后自动 reconciliation。

详细说明见 [`docs/COLLABORATION_SPACES.md`](docs/COLLABORATION_SPACES.md)。

### 界面素材与动效

界面采用暖石墨 + 骨白的极简视觉：左侧固定导航、发丝级分隔线、单一香槟强调色，移除霓虹渐变、扫描线与玻璃拟态。左侧导航按会话管理的方式组织协作空间与空间任务：新建空间 / 新建空间任务固定在顶部，空间可展开收起，任务缩进挂在所属空间下；协作空间页再用「空间 → 任务 → 仓库智能体 → 公共智能体」的嵌套层级图展示包裹关系与前置信条，空层会明确提示下一步先创建什么。内置 Agent 徽章位于 `frontend/public/art/agents/`，在界面中统一去饱和显示；旧的主视觉素材仍保留在 `frontend/public/art/`，但不再用于工作页面。页面入场漂移、数字缓动和卡片错峰动画已停用，仅保留状态变化与焦点反馈，并遵循系统 `prefers-reduced-motion` 与设置中的「减少动效」开关。静态资源与 API 同源托管：`assets/` 使用一年 immutable 缓存，`index.html` 使用 `no-cache`；重新构建后新的 hash 文件无需重启服务即可访问。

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

`GET /api/v1/bootstrap`, `/config`, `/engines/config`, `/projects`, `/directories`（本机目录浏览）, `/spaces`, `/spaces/:id/tasks`, `/agents`, `/missions`, `/missions/:id/collaboration`, `/missions/:id/analysis`, `/missions/:id/decisions`, `/inbox`, `/runs`, `/runs/:id/{logs,diff}`, `/artifacts`, `/approvals`, `/events/stream`（SSE，支持 `Last-Event-ID`）；`PUT /engines/:harness/config` 读取/写入原生引擎配置；`POST` 用于 create space/task、analysis、dispatch（多仓库）、implement、plan/approve、register/create/edge/relation/turn/launch/message/reply/escalation/decide/cancel/retry/accept；`PATCH` 用于 config、space、mission、thread、handoff、project agent binding；`POST/PATCH/DELETE /agents/:id` 管理公共 Agent 档案，派发载荷可携带 `agentId`。`GET /missions/:id/collaboration` 返回 `relations` 供 DAG 渲染。

`guide` / `pause` / `resume` 对 CLI 流式适配器返回 `422 CAPABILITY_UNSUPPORTED`，这是明确的能力边界，不是占位实现。

MCP 端点 `POST /mcp` 接受 JSON-RPC 2.0（`initialize`、`tools/list`、`tools/call`、`resources/list`、`resources/read`、`prompts/list`、`prompts/get`、`ping`），`GET /mcp` 提供 SSE 心跳。工具目录见 [`docs/MCP_CONTROL_PLANE.md`](docs/MCP_CONTROL_PLANE.md)。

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

## 性能

- **Shell 批量化**：Mission 列表的活跃运行、阻塞运行、待审批、线程和关系改为批量查询，避免任务数量增长后的 N+1。
- **空间计数批量化**：空间列表的任务数与进行中任务数改为 GROUP BY 汇总。
- **列表摘要**：`/bootstrap` 与 `/missions` 保留分析统计和计划参与方，但不携带完整仓库报告；任务驾驶舱打开时从协作快照读取完整分析。
- **大响应压缩**：`/bootstrap`、`/missions` 和协作快照在请求声明 `Accept-Encoding: gzip` 时压缩；合成数据下 bootstrap 从约 1.4 MB 降到约 32 KB。
- **前端按路由拆包**：页面通过 `React.lazy` 按需加载；主包从约 648 KB 降到约 419 KB（gzip 约 130 KB）。
- **查询索引**：schema v10 增加 steps 接受状态字段，v9 已包含 missions、runs、approvals、mission_relations 的列表/聚合索引。

`npm run benchmark` 默认创建 36 个空间、240 个任务、720 个线程、1440 个运行和 720 条关系的临时数据库，不会触碰 `backend/data`。

## 安全边界

- 默认仅监听回环地址；不要在无鉴权时暴露到局域网。
- 所有子进程通过 `cross-spawn` 以 `shell: false`、`windowsHide: true` 启动；Windows 终止运行使用 `taskkill /T /F`。
- 项目路径、Worktree、Artifact 预览/下载均校验真实路径包含关系；项目路径禁止符号链接。
- 异常退出后重启会清理孤儿运行、写锁与伪造的历史测试计数。

产品重设计见 [`docs/PRODUCT_REDESIGN.md`](docs/PRODUCT_REDESIGN.md)；协作模型见 [`docs/COLLABORATION_SPACES.md`](docs/COLLABORATION_SPACES.md)；AI 控制面见 [`docs/MCP_CONTROL_PLANE.md`](docs/MCP_CONTROL_PLANE.md)；后端设计见 [`docs/BACKEND_DESIGN.md`](docs/BACKEND_DESIGN.md) 与 [`docs/superpowers/specs/2026-12-04-cross-repo-collaboration-core-design.md`](docs/superpowers/specs/2026-12-04-cross-repo-collaboration-core-design.md)。
