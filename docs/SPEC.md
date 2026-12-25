# Matrix Agent 多项目多 Agent 协作能力规格（SPEC）

> 状态：Draft / 开发规格  
> 版本：0.1（2026-12-25）  
> 适用目录：`backend/`、`frontend/`、`cli/`、`src-tauri/`、`tests/`  
> 关系说明：本文件定义新增的多项目多 Agent 协作能力；根目录现有 `spec.md` 是 V5 会话/Studio 联调规格，保持有效。两者冲突时，本文件仅约束新增的 Agent、工作区、浏览器与协作编排模块。

## 0. 产品方向与范围

### 0.1 目标

Matrix Agent 的核心定位调整为：**本地优先的多项目、多仓库、多 Agent 有机协作工作台**。

本规格围绕以下能力补齐产品闭环：

1. Agent 发现、启动与会话管理（本机 CLI 自动探测、模型/账号选择、chat/terminal 双形态、消息收发、等待、停止、恢复与检索）
2. 从 Orca 借鉴的体验能力（工作树/Agent 舰队总览、原生 Chat 与终端视图切换、插件开发/检查工具链）
3. Chromium 内嵌浏览器（应用托管 Chromium 运行时、工作区作用域、多标签/Profile、可访问性快照与元素操作、实时画面、Agent 与人工共用）
4. 并行 Agent 工作区与编排（一工作区多仓库/多工作树、每个 Agent 独立工作树、跨仓库上下文、工作树生命周期）
5. 多 Agent 编排（协作 Run、任务、派发、受监督 Worker、消息/收件箱、决策门、Agent 之间直接协作、统一 CLI/HTTP/MCP 控制面）

### 0.2 方向修正

- **本规格不以“受控交付/签收”作为前置或默认流程。** Agent 启动、工作区创建、协作 Run、任务派发与消息往来都直接可用，不要求进入计划审批、签收、交付冻结或 Review 交接。
- 现有 `studio_*` 会话权限、工具审批、计划授权、工作树与签收能力**保留且不删除**，继续作为可选能力；本规格的新链路不依赖它们，也不会自动触发它们。
- 多 Agent 协作是“有机”的：不强制 DAG/固定角色/固定顺序。协调者可选，任务可随时增删改，任意参与者可在 Run 内发消息、提问、交接、升级问题；人工操作员可随时加入对话、派发或暂停。
- 不新增移动端页面/移动端模拟器/移动端校验，遵守根 README 的边界。

### 0.3 非目标（本规格范围外）

- Computer Use（系统级桌面控制）、语音/STT、iOS/Android 模拟器
- 远程服务器/VM/配对运行时（SSH 能力维持现有面板，不并入本轮）
- 可执行代码插件运行时（本轮只做声明式插件的开发/检查工具链；代码插件见 §8.3 的未来准入条件）
- 任务级自动合并、自动 push/PR 创建（保留现有 Forge 手动确认路径）
- 云端账号托管或密钥存储（凭据只保存引用，不保存明文）

### 0.4 分期标记

文档中使用：

- **P0**：本轮必须落地，可独立验收
- **P1**：P0 通过后紧接着迭代
- **P2**：接口/模型预留，后续迭代实现

---

## 1. 术语与核心实体

| 术语 | 含义 | 存储 |
| --- | --- | --- |
| Agent Runtime | 本机被探测到的 Agent CLI 能力描述（id、路径、版本、认证状态、模型、能力） | `studio_agent_runtimes` + 内置适配器 |
| Agent Profile | 某个 Agent 的配置档案（默认配置或隔离 HOME、环境变量引用） | `studio_agent_profiles` |
| Agent Session | 在某个工作树中运行的一个 Agent 实例；形态为 `chat` 或 `terminal` | `studio_agent_sessions` |
| Workspace | 工作区：一个或多个项目/仓库的协作容器，每个成员可绑定主工作树或独立 linked worktree | 复用并扩展 `studio_spaces` / 新 `studio_workspace_worktrees` |
| Fleet | 跨工作区、工作树、Agent、浏览器、Run 的实时只读总览（类似 Orca `worktree ps`） | 读模型，无持久表 |
| Collab Run | 一次多 Agent 协作运行；包含参与者、任务、派发、消息、决策门 | `studio_collab_*` |
| Dispatch | 把任务派给某会话，或按任务启动一个新 Worker 会话 | `studio_collab_dispatches` |
| Gate | 需要人或指定会话裁决的协作决策点（可选，不是交付签收） | `studio_collab_gates` |
| Browser Session | 工作区作用域的内嵌 Chromium 浏览上下文，包含标签、Profile、实时画面、记录 | 扩展 `studio_browser_sessions` + 新表 |
| Session Control Token | 注入 Agent 进程环境的会话级令牌，只能操作自身会话与所属协作 Run | `studio_agent_session_tokens` |

---

## 2. 现状基线与复用点

### 2.1 现有后端

- 入口：`backend/src/app.ts`、`backend/src/routes/index.ts`
- 数据库：`backend/src/db.ts`（`SCHEMA_VERSION = 30`、`migrateStudioV30`）
- Studio 已有模块（均在 `backend/src/studio/`）：
  - 空间/工作树：`spaces.ts`（`studio_spaces`、`studio_space_members`、`studio_space_worktrees`）、`worktree-routes.ts`
  - 终端：`terminal-runtime.ts`、`terminal-routes.ts`（PTY + OutputChunk 环形缓冲 + cursor 快照轮询）
  - 浏览器：`browser-runtime.ts`、`browser-routes.ts`（当前依赖本机 Edge/Chrome/Chromium，headless CDP、JPEG screencast、Console/Network 记录）
  - 工具与会话：`tool-mcp-bridge.ts`、`tools.ts`、`scope.ts`、`http.ts`（`withStudioIdempotency`、`ok/parseWith`）
  - 编排/自动化：`workflows.ts`、`plugins.ts`、`mcp-client.ts`、`skills.ts`
- 鉴权：默认免认证本机模式 + 配置 `RELAY_AUTH_TOKEN` 后的 Bearer 认证；`studio_*` 工具使用每次生成的一次性 loopback token，不暴露 operator token。

### 2.2 现有前端

- 壳：`frontend/src/studio/shell/StudioShell.tsx`、`Nav.tsx`、`store.tsx`（页面 hash 路由：`#/conversations`、`#/spaces`、`#/orchestration`、`#/automations`、`#/library`、`#/settings`）
- 页面：`frontend/src/studio/pages/`（`SpacesPage`、`OrchestrationPage`、`AutomationsPage`、`LibraryPage`、`SettingsPage`）
- 终端：`frontend/src/studio/tools/TerminalWorkbench.tsx`、`terminalApi.ts`
- 浏览器：`frontend/src/studio/tools/BrowserWorkbench.tsx`、`browserApi.ts`
- 约定：浅/深色主题、`data-reduce-motion`、键盘焦点可见、无横向溢出（含 390 宽度）、中文文案 + `messageEn` 错误。

### 2.3 现有缺口（本规格要解决）

| 能力 | 现状 | 目标 |
| --- | --- | --- |
| Agent 发现 | 只有 PI/DSH/OpenCode 的固定探测；无统一目录 | 内置适配器 + 自定义 CLI；探测版本/能力/模型/认证；展示已安装与缺失 |
| Agent 启动/会话 | 主要是 Studio 对话目标与工程任务尝试，无一等 Agent Session | 一等会话实体、chat/terminal 双形态、独立生命周期、消息/等待/停止/恢复 |
| 并行工作区 | `studio_spaces` 存在但偏工程任务/交换目录，且一空间一项目只能一个 worktree | 工作区工作树 1:N（每 Agent 可独立 worktree）、舰队总览、跨仓库协作 |
| 多 Agent 编排 | `workflows.ts` 是流程执行，不是 Agent 间通信/任务/派发 | Collab Run / Task / Dispatch / Worker / Message / Gate |
| 内嵌浏览器 | 依赖系统 Edge/Chrome，只关联 conversation，动作集有限 | 应用托管 Chromium、工作区作用域、Profile、快照/元素引用、扩展动作、标注、人工+Agent 共用 |
| 插件工具链 | 只有内置声明式插件市场 | 声明式插件 create/validate/inspect/test/dev 工具链；代码插件另设门槛 |

---

## 3. 总体架构

### 3.1 新增模块（后端）

```text
backend/src/studio/
  agent-runtime.ts        # 内置/自定义适配器注册、探测、模型、启动参数构建
  agent-runtime-routes.ts # /studio/agent-runtimes、agent-profiles
  agent-session.ts        # AgentSessionRuntime：PTY/结构化启动、状态机、输出缓冲、消息
  agent-routes.ts         # /studio/agent-sessions、消息、动作、终端流
  agent-control-routes.ts # /studio/agent-control/*：Session Control Token 专用
  workspace-fleet.ts      # 工作区/工作树 1:N、Fleet 读模型
  workspace-routes.ts     # 已存在，扩展 /studio/workspaces 与 /studio/fleet
  collab.ts               # CollabService：run/task/dispatch/worker/message/gate
  collab-routes.ts        # /studio/collab/*
  collab-tools.ts         # 暴露给 Agent 的 MCP/stdio 工具（可选）
  chromium-runtime.ts     # 托管 Chromium 定位/下载/校验/启动参数
  browser-runtime.ts      # 在现有实现上重构为多作用域与扩展动作
  browser-routes.ts       # 保留旧路由 + 新 /studio/browsers*
  events.ts               # studio_events 统一事件总线与 SSE 分发
  plugin-toolchain.ts     # P2：声明式插件开发/校验/测试工具
```

工具栏与现有模块关系：

- 所有新 HTTP 路由挂载到 `/api/v1`（即 `prefix`），在 `backend/src/routes/index.ts` 注册。
- 所有新写接口（POST/PATCH/PUT/DELETE）使用 `withStudioIdempotency`，要求/接受 `Idempotency-Key`；GET 与 SSE 不需要。
- 参数校验统一用 `zod` `.strict()` + `parseWith`；错误统一 `ApiError`。
- 新事件通过 `services.events` 或独立的 `StudioEventStore` 写入 `studio_events` 后经 `GET /api/v1/studio/stream` 推送；不改变现有 V5 `/api/v1/events/stream` 语义。

### 3.2 新增模块（前端）

```text
frontend/src/studio/
  fleet/FleetPage.tsx, fleetApi.ts, fleetModel.ts
  agents/AgentsPage.tsx, AgentLaunchDialog.tsx, AgentSessionView.tsx,
         AgentTerminal.tsx, AgentChat.tsx, agentApi.ts, agentStore.ts
  collab/CollabPage.tsx, CollabBoard.tsx, TaskBoard.tsx, MessageFeed.tsx,
         DispatchPanel.tsx, GatePanel.tsx, collabApi.ts, collabStore.ts
  browser/...（或将 tools/BrowserWorkbench.tsx 迁移/重命名）
  plugins/PluginDevPanel.tsx（P2）
```

前端页面扩展：

- `StudioPage` 增加 `'fleet' | 'workspaces' | 'agents' | 'collab'`（保留现有 `spaces`、`orchestration` 不删除）。
- Hash 约定：
  - `#/fleet`
  - `#/workspaces`、`#/workspaces/:workspaceId`
  - `#/agents`、`#/agents/sessions/:sessionId`
  - `#/collab`、`#/collab/:runId`
- 侧边栏（`Nav.tsx`）增加入口：`Fleet`、`Agents`、`Collab`；现有 `Spaces`/`Orchestration` 保留并从工作区页互链。

### 3.3 能力开关

`StudioCapabilities.features` 增加：

```ts
agentCatalog: boolean
agentSessions: boolean
fleet: boolean
workspaces: boolean
collab: boolean
chromiumBrowser: boolean
browserSnapshots: boolean
pluginToolchain: boolean
```

前端仅在对应能力为 `true` 时展示入口；后端即使接口存在也按能力开关拒绝（`422 CAPABILITY_UNSUPPORTED`）。

---

## 4. 数据模型（SQLite 迁移 v31）

> 新增迁移 `migrateStudioV31`（`backend/src/studio/schema.ts` 或独立 `schema-agent.ts`），`SCHEMA_VERSION` 升至 31。以下表可一次创建，按阶段使用；全部为增量，不删改现有列。SQLite 启用外键与 WAL（沿用现有 DB）。

### 4.1 Agent 运行时与配置

```sql
CREATE TABLE IF NOT EXISTS studio_agent_runtimes (
  host_id TEXT NOT NULL DEFAULT 'local',
  agent_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('builtin','custom')),
  executable_path TEXT,
  version TEXT,
  auth_state TEXT NOT NULL DEFAULT 'unknown' CHECK (auth_state IN ('ready','needs_login','unknown','error')),
  capabilities_json TEXT NOT NULL DEFAULT '{}',
  models_json TEXT NOT NULL DEFAULT '[]',
  default_model TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  error_json TEXT,
  detected_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (host_id, agent_id)
);

CREATE TABLE IF NOT EXISTS studio_agent_custom_adapters (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  executable TEXT NOT NULL,
  probe_args_json TEXT NOT NULL DEFAULT '[]',
  launch_args_json TEXT NOT NULL DEFAULT '[]',
  model_args_json TEXT NOT NULL DEFAULT '[]',
  env_refs_json TEXT NOT NULL DEFAULT '[]',
  capabilities_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS studio_agent_profiles (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  label TEXT NOT NULL,
  home_mode TEXT NOT NULL DEFAULT 'default' CHECK (home_mode IN ('default','isolated')),
  home_path TEXT,
  env_refs_json TEXT NOT NULL DEFAULT '[]',
  credential_ref TEXT,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(agent_id, label)
);
CREATE INDEX IF NOT EXISTS idx_studio_agent_profiles_agent ON studio_agent_profiles(agent_id, is_default);
```

规则：

- `executable_path` 必须是绝对路径；探测/启动直接 `spawn`/`execFile`，**禁止经过 shell 拼接**。
- `capabilities_json` 至少包含：`chatModes: ('structured'|'pty')[]`、`terminal: boolean`、`resume: boolean`、`models: boolean`、`streaming: boolean`、`attachments: boolean`、`supportedArgs: string[]`。
- `env_refs_json` 只允许引用环境变量名或现有凭据引用；明文密钥不得写入数据库/日志/事件。

### 4.2 Agent 会话

```sql
CREATE TABLE IF NOT EXISTS studio_agent_sessions (
  id TEXT PRIMARY KEY,
  space_id TEXT,
  project_id TEXT,
  worktree_path TEXT,
  worktree_id TEXT,
  conversation_id TEXT,
  agent_id TEXT NOT NULL,
  profile_id TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('chat','terminal')),
  title TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('starting','running','idle','exited','failed','stopping','stopped','unknown')),
  external_session_id TEXT,
  model TEXT,
  effort TEXT,
  pid INTEGER,
  launch_argv_json TEXT NOT NULL DEFAULT '[]',
  env_keys_json TEXT NOT NULL DEFAULT '[]',
  capabilities_json TEXT NOT NULL DEFAULT '{}',
  control_token_hash TEXT,
  last_activity_at TEXT,
  last_read_seq INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ended_at TEXT,
  exit_code INTEGER,
  error_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_agent_sessions_space ON studio_agent_sessions(space_id, state, updated_at);
CREATE INDEX IF NOT EXISTS idx_studio_agent_sessions_worktree ON studio_agent_sessions(project_id, worktree_path);
CREATE INDEX IF NOT EXISTS idx_studio_agent_sessions_agent ON studio_agent_sessions(agent_id, state);

CREATE TABLE IF NOT EXISTS studio_agent_session_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES studio_agent_sessions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('state','message','tool','output','status','usage','error','hook')),
  role TEXT NOT NULL DEFAULT 'system' CHECK (role IN ('user','assistant','system','agent','tool')),
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_studio_agent_session_events_session ON studio_agent_session_events(session_id, id);

CREATE TABLE IF NOT EXISTS studio_agent_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES studio_agent_sessions(id) ON DELETE CASCADE,
  client_request_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('in','out')),
  body TEXT NOT NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL CHECK (state IN ('queued','delivered','applied','failed')),
  error_json TEXT,
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  applied_at TEXT,
  UNIQUE(session_id, client_request_id)
);

CREATE TABLE IF NOT EXISTS studio_agent_session_tokens (
  token_hash TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES studio_agent_sessions(id) ON DELETE CASCADE,
  run_id TEXT,
  scopes_json TEXT NOT NULL DEFAULT '["self"]',
  created_at TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_agent_session_tokens_session ON studio_agent_session_tokens(session_id);
```

规则：

- `state` 转换只允许：`starting → running → idle ↔ running`，任意活动态 → `stopping → stopped`，任意态 → `exited` / `failed` / `unknown`；不允许从终态回到 `running`（恢复需创建新会话或显式 restart 并复用会话记录、重置状态）。
- `studio_agent_messages` 的 `client_request_id` 保证同会话发送幂等；`direction=in` 表示用户/其他 Agent/操作员发给 Agent，`out` 表示 Agent 最终输出（仅 chat 模式；terminal 输出走事件/output）。
- 终端输出（PTY 原始字节/文本块）不逐条落 SQLite；由内存环形缓冲 + 可选压缩日志文件保存（见 §5.3），`studio_agent_session_events` 仅保存状态/消息/工具摘要等小事件。
- 会话结束后保留 transcript/events，支持搜索与重新查看；清理策略沿用现有保留期配置，默认 7 天（可配置）。

### 4.3 工作区与工作树

扩展现有 `studio_spaces`：

```sql
ALTER TABLE studio_spaces ADD COLUMN kind TEXT NOT NULL DEFAULT 'space';
ALTER TABLE studio_spaces ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}';
```

新工作树表（支持一个工作区/项目下多个 Agent 独立工作树）：

```sql
CREATE TABLE IF NOT EXISTS studio_workspace_worktrees (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES studio_spaces(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  path TEXT NOT NULL,
  branch TEXT NOT NULL,
  base_commit TEXT,
  kind TEXT NOT NULL DEFAULT 'member' CHECK (kind IN ('member','agent')),
  owner_session_id TEXT REFERENCES studio_agent_sessions(id) ON DELETE SET NULL,
  parent_worktree_id TEXT,
  display_name TEXT,
  labels_json TEXT NOT NULL DEFAULT '[]',
  comment TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  removed_at TEXT,
  UNIQUE(space_id, path)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_studio_workspace_worktrees_active_path
  ON studio_workspace_worktrees(path) WHERE removed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_studio_workspace_worktrees_space ON studio_workspace_worktrees(space_id, project_id);
```

兼容迁移：

- 启动迁移时把 `studio_space_worktrees` 现有行复制为 `kind='member'` 的记录（`id = 'legacy:' || space_id || ':' || project_id`，幂等 `INSERT OR IGNORE`）。
- 旧 `worktree create/delete` 接口继续可用：内部改为写 `studio_workspace_worktrees` 并同步旧的 `studio_space_worktrees`（或读路径兼容）；新接口只使用新表。
- 工作树创建/删除必须复用 `spaces.ts` / `safety.js` 的路径校验、git worktree 创建、进程清理与 worktree_root 约束，不得绕过。

### 4.4 Collab 编排

```sql
CREATE TABLE IF NOT EXISTS studio_collab_runs (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL,
  title TEXT NOT NULL,
  goal TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('open','active','paused','completed','canceled')) DEFAULT 'open',
  coordinator_session_id TEXT,
  created_by TEXT NOT NULL,
  policy_json TEXT NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_collab_runs_space ON studio_collab_runs(space_id, state, updated_at);

CREATE TABLE IF NOT EXISTS studio_collab_participants (
  run_id TEXT NOT NULL REFERENCES studio_collab_runs(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES studio_agent_sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('coordinator','worker','observer')),
  joined_at TEXT NOT NULL,
  left_at TEXT,
  PRIMARY KEY (run_id, session_id)
);

CREATE TABLE IF NOT EXISTS studio_collab_tasks (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES studio_collab_runs(id) ON DELETE CASCADE,
  parent_task_id TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('todo','in_progress','blocked','review','done','canceled')) DEFAULT 'todo',
  priority INTEGER NOT NULL DEFAULT 0,
  labels_json TEXT NOT NULL DEFAULT '[]',
  assignee_session_id TEXT,
  created_by TEXT NOT NULL,
  sort_order REAL NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_collab_tasks_run ON studio_collab_tasks(run_id, state, sort_order);

CREATE TABLE IF NOT EXISTS studio_collab_dispatches (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES studio_collab_runs(id) ON DELETE CASCADE,
  task_id TEXT,
  sender_session_id TEXT,
  recipient_session_id TEXT,
  worker_session_id TEXT,
  mode TEXT NOT NULL DEFAULT 'session' CHECK (mode IN ('session','spawn')),
  prompt TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('queued','starting','running','settled','failed','canceled','abandoned')) DEFAULT 'queued',
  fence_epoch INTEGER NOT NULL DEFAULT 0,
  keep_open INTEGER NOT NULL DEFAULT 0,
  result_message_id TEXT,
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  settled_at TEXT,
  error_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_collab_dispatches_run ON studio_collab_dispatches(run_id, state, created_at);
CREATE INDEX IF NOT EXISTS idx_studio_collab_dispatches_worker ON studio_collab_dispatches(worker_session_id);

CREATE TABLE IF NOT EXISTS studio_collab_messages (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES studio_collab_runs(id) ON DELETE CASCADE,
  from_kind TEXT NOT NULL CHECK (from_kind IN ('operator','session','system')),
  from_session_id TEXT,
  to_kind TEXT NOT NULL CHECK (to_kind IN ('session','coordinator','broadcast')),
  to_session_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('ask','reply','handoff','escalate','info','result')),
  body TEXT NOT NULL,
  refs_json TEXT NOT NULL DEFAULT '[]',
  task_id TEXT,
  reply_to_message_id TEXT,
  client_request_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('delivered','queued','read','replied','archived','failed')) DEFAULT 'delivered',
  hops INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  read_at TEXT,
  replied_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_collab_messages_run ON studio_collab_messages(run_id, created_at);
CREATE INDEX IF NOT EXISTS idx_studio_collab_messages_to ON studio_collab_messages(run_id, to_session_id, state);
CREATE UNIQUE INDEX IF NOT EXISTS idx_studio_collab_messages_client
  ON studio_collab_messages(run_id, from_session_id, client_request_id)
  WHERE client_request_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS studio_collab_gates (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES studio_collab_runs(id) ON DELETE CASCADE,
  task_id TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('open','resolved','canceled')) DEFAULT 'open',
  requested_by_session_id TEXT,
  options_json TEXT NOT NULL DEFAULT '[]',
  resolution_json TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_collab_gates_run ON studio_collab_gates(run_id, state);
```

### 4.5 统一事件与浏览器扩展

```sql
CREATE TABLE IF NOT EXISTS studio_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  workspace_id TEXT,
  run_id TEXT,
  session_id TEXT,
  browser_id TEXT,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_studio_events_scope ON studio_events(workspace_id, run_id, session_id, browser_id, id);
```

浏览器：保留现有 `studio_browser_sessions` 表并新增列（如无则 `ALTER TABLE`）：

```sql
ALTER TABLE studio_browser_sessions ADD COLUMN space_id TEXT;
ALTER TABLE studio_browser_sessions ADD COLUMN project_id TEXT;
ALTER TABLE studio_browser_sessions ADD COLUMN worktree_path TEXT;
ALTER TABLE studio_browser_sessions ADD COLUMN owner_session_id TEXT;
ALTER TABLE studio_browser_sessions ADD COLUMN runtime_kind TEXT NOT NULL DEFAULT 'system';
ALTER TABLE studio_browser_sessions ADD COLUMN runtime_version TEXT;
ALTER TABLE studio_browser_sessions ADD COLUMN profile_id TEXT;
```

新增：

```sql
CREATE TABLE IF NOT EXISTS studio_browser_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('workspace','project','conversation','session')),
  scope_id TEXT,
  profile_dir TEXT NOT NULL,
  persistent INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_used_at TEXT
);

CREATE TABLE IF NOT EXISTS studio_browser_annotations (
  id TEXT PRIMARY KEY,
  browser_id TEXT NOT NULL,
  tab_id TEXT NOT NULL,
  body TEXT NOT NULL,
  url TEXT,
  selected_ref TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_browser_annotations_browser ON studio_browser_annotations(browser_id, tab_id, created_at);

CREATE TABLE IF NOT EXISTS studio_browser_downloads (
  id TEXT PRIMARY KEY,
  browser_id TEXT NOT NULL,
  tab_id TEXT,
  url TEXT NOT NULL,
  suggested_filename TEXT,
  target_path TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending','approved','completed','canceled','failed')),
  bytes INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

`studio_browser_sessions` 旧数据回填：`space_id` 从 `studio_conversation_spaces` 查到则填，否则为空；`runtime_kind` 保持 `system`，新会话默认 `managed`（见 §7）。

---

## 5. Agent 发现、启动与会话管理

### 5.1 适配器目录

内置适配器（P0 首批）：

| agentId | 显示名 | 默认命令 | 说明 |
| --- | --- | --- | --- |
| `pi` | Pi | `pi` | 复用现有探测逻辑，支持 terminal/chat |
| `dsh` | DeepSeek Harness | `dsh` / `dsh-tui` | 复用现有探测与权限说明 |
| `opencode` | OpenCode | `opencode` | 兼容 v1/v2 探测；保留只读验证结果展示 |
| `claude` | Claude Code | `claude` | CLI 适配器；支持 chat/terminal（能力以探测为准） |
| `codex` | Codex | `codex` | CLI 适配器 |
| `gemini` | Gemini CLI | `gemini` | CLI 适配器 |
| `custom:*` | 自定义 CLI | 用户配置 | 通过 `studio_agent_custom_adapters` 定义 argv 模板，仅 operator 可配置 |

P1 扩展候选（按 Orca 目录优先级，不要求本轮全部）：`qwen-code`、`kimi`、`cursor`、`aider`、`goose`、`cline`、`copilot`、`openclaw`、`hermes`、`qoder`、`droid`、`amp`、`crush`、`continue`。每个新增适配器只需实现 `AgentAdapter` 接口并注册，不改数据库/前端。

适配器接口（`agent-runtime.ts`）：

```ts
export interface AgentAdapter {
  id: string
  displayName: string
  binaries: string[]                    // PATH + 常见安装目录探测
  probe(ctx: ProbeContext): Promise<AgentProbeResult>   // 版本/认证/能力，超时 3s，输出上限 64KiB
  listModels?(ctx: ProbeContext): Promise<AgentModel[]>
  buildLaunch(input: AgentLaunchPlan): AgentLaunchSpec  // argv/env/cwd/初始输入
  // 可选：从输出解析结构化消息；缺失时使用通用 PTY 适配
  // 可选：状态钩子/会话 ID 提取
}
```

探测规则：

- 只执行受信任的已安装可执行文件；**绝不**从仓库内读取/执行 agent 配置或二进制。自定义适配器只能由 operator 在设置页或 API 配置，解析为绝对路径并二次校验存在与可执行。
- `GET /api/v1/studio/agent-runtimes?refresh=1`：无缓存时或显式 refresh 时执行探测；结果写入 `studio_agent_runtimes` 缓存（TTL 默认 5 分钟，可配置）。
- 探测失败/未安装不是错误页：返回 `installed:false` + `remediation`，UI 显示安装提示（不自动安装）。
- 模型列表优先用适配器已知的安全命令输出；无法列出时返回 `models: []` 且 UI 允许 operator 手动输入 model id（仅该会话生效）。

### 5.2 HTTP API

所有管理接口默认 operator-only（沿用现有鉴权体系；agent session token 不可调用）。  
所有写接口要求 `Idempotency-Key`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/v1/studio/agent-runtimes` | 列出本机 Agent 探测结果；参数 `refresh=1` 强制重探、`includeDisabled=1` |
| POST | `/api/v1/studio/agent-runtimes/probe` | 触发重探：`{agentId?}`，返回最新列表 |
| GET | `/api/v1/studio/agent-runtimes/:agentId/models` | 查询并返回模型列表（必要时实时探测并缓存） |
| GET/POST | `/api/v1/studio/agent-profiles` | 列出/创建 Profile：`{agentId,label,homeMode?,homePath?,envRefs?}` |
| PATCH/DELETE | `/api/v1/studio/agent-profiles/:pid` | 修改/删除 Profile（设置默认、改 label；删除默认前必须切换） |
| GET | `/api/v1/studio/agent-sessions` | 过滤：`spaceId,runId,projectId,worktreePath,agentId,state,q,cursor,limit` |
| POST | `/api/v1/studio/agent-sessions` | 启动会话（见 §5.3） |
| GET | `/api/v1/studio/agent-sessions/:sid` | 会话详情（不含大段输出） |
| GET | `/api/v1/studio/agent-sessions/:sid/events` | 事件/消息分页：`after,limit`（默认 50，上限 200） |
| GET | `/api/v1/studio/agent-sessions/:sid/terminal` | 终端输出快照/增量：`after,cursor`；兼容 chat 的 raw 查看 |
| POST | `/api/v1/studio/agent-sessions/:sid/messages` | 发送消息：`{clientId,body,attachments?,timing?}`；chat/terminal 通用高级接口 |
| POST | `/api/v1/studio/agent-sessions/:sid/actions` | 动作：`interrupt` / `stop` / `resize` / `restart` / `close` / `input`（terminal 原始输入） |
| DELETE | `/api/v1/studio/agent-sessions/:sid` | 关闭并终止会话进程树（保留记录/transcript） |
| GET | `/api/v1/studio/agent-sessions/search` | 对会话标题、消息、输出摘要做全文检索（P1） |

创建会话请求：

```json
{
  "spaceId": "SPC-...optional",
  "projectId": "PRJ-...optional-but-required-if-no-space",
  "worktreePath": "/abs/path/to/worktree-or-repo",
  "worktreeMode": "reuse",
  "branch": "optional-branch-when-worktreeMode=new",
  "baseRef": "optional-base-ref",
  "conversationId": "optional-existing-studio-conversation",
  "agentId": "claude",
  "profileId": "optional-profile",
  "mode": "chat",
  "model": "optional-model",
  "effort": "low|medium|high",
  "title": "optional title",
  "prompt": "optional initial prompt",
  "cols": 120,
  "rows": 32,
  "runId": "optional-bind-collab-run",
  "role": "coordinator|worker|observer",
  "dedicatedWorktree": true
}
```

规则：

- `projectId` 或 `spaceId` 至少一个；若提供 `spaceId` 且 `dedicatedWorktree=true`，在启动前为该会话创建 `kind='agent'` 的独立 linked worktree（复用工作树校验与 `git worktree add`），并把 `worktreePath` 指向它；若 `worktreeMode='new'` 同样创建新工作树。创建失败则不启动会话。
- 若 `worktreePath` 不在项目根/受控 worktree 根内，直接 `403 PATH_NOT_ALLOWED`。
- `conversationId` 存在时校验该会话存在且成员项目一致；会话事件可选镜像到 conversation 时间线（P1），不阻塞会话本身。
- 新会话生成一次性 `session control token`，哈希存 `studio_agent_session_tokens`，原始 token 只通过环境变量注入子进程：

```text
MATRIX_STUDIO_URL=http://127.0.0.1:<port>
MATRIX_AGENT_SESSION_ID=<sid>
MATRIX_AGENT_TOKEN=<raw token>
MATRIX_COLLAB_RUN_ID=<runId，可选>
MATRIX_COLLAB_ROLE=coordinator|worker|observer（可选）
```

- 子进程环境在现有过滤白名单基础上，仅追加：`PATH`、必要的系统变量、profile 引用的 env、agent 适配器白名单环境、上述 MATRIX_* 变量；**绝不注入 operator token、RELAY_AUTH_TOKEN、服务端密钥**。

### 5.3 会话运行时

- 统一使用 PTY（优先 `node-pty`；不可用时沿用 `terminal-runtime.ts` 的 pipe fallback）持有子进程；使用 Windows Job Object / 进程树终止（复用现有 `killProcessTree`/终端清理逻辑）保证退出时清理。
- 启动方式：
  - `terminal`：适配器 `buildLaunch` 生成 argv → PTY 原样输出；UI 使用 xterm 交互；用户输入经 `/actions {action:'input'}` 或 `/messages` 发送。
  - `chat`：`structured` 适配器（支持 NDJSON/JSON 流或 hook）将输出解析为 `message/tool/status` 事件；否则用 **PTY-backed chat**：按适配器提示符/空闲检测把用户输入与 Agent 输出切分为 turn，UI 以聊天气泡显示，并始终提供“原始终端”切换，不伪造未解析内容。
- 状态判定：
  - 进程退出 → `exited`（exitCode=0 且无错误）或 `failed`。
  - 输出空闲超过 `idleDebounceMs`（默认 1200ms，可配）且无未完成提示 → `idle`；收到输入/产生输出 → `running`。
  - `interrupt` 发送 Ctrl+C（或适配器定义）；`stop` 先优雅终止再在超时（5s）后强杀进程树。
- 输出缓冲：
  - 会话内存中保留最近 `2 MiB` 输出或 `20,000` 行（先到者为准），按 cursor 分页返回；溢出标记 `truncated`。
  - 可选写入 `data/logs/agents/<sid>.log`（仅文本，UTF-8，轮转 5 MiB × 2），不写数据库大字段。
- 重启恢复：启动时扫描 `starting/running/idle/stopping` 行，找不到活跃子进程的记录标 `unknown` 并发出事件；不自动重跑 prompt（避免重复副作用），由 UI 提示用户手动 restart。
- 状态事件：每次状态/消息/空闲变化写 `studio_agent_session_events` + `studio_events`（`studio.agent.session` / `studio.agent.message`），供 SSE 与 Fleet 更新。

### 5.4 消息语义

- `POST .../messages` 请求：`{clientId, body, attachments?, timing?: 'auto'|'after_turn'|'steer'}`；body 上限 40,000 字符（与现有输入一致）。
- 幂等：`(session_id, client_request_id)` 唯一；重复请求返回原结果 `idempotentReplay: true`。
- 投递：
  - 会话 `idle`：立即写入（terminal 模式 `data = body + '\n'`；结构化适配器走 stdin/协议），返回 `{state:'delivered'}`。
  - 会话 `running`：`timing='auto'` 默认排队为下一条用户输入（`state:'queued'`），`timing='steer'` 直接写入当前输入（由适配器支持；不支持时降级 `queued` 并标记）。
  - 会话终态：`409 AGENT_SESSION_NOT_RUNNING`。
- `GET .../events?after=` 返回归一化事件，含 `seq`（事件 id）、`kind`、`role`、`payload`、`createdAt`。
- 交互终端读取 `GET .../terminal?cursor=` 返回 `{output, chunks, nextCursor, truncated, state}`，格式参考现有 `TerminalSnapshot`/`TerminalOutputChunk`，前端复用 xterm 渲染逻辑。

### 5.5 CLI（`matrix agents`）

在 `cli/commands.mjs` 增加命令组（全部输出 `--json` 稳定结构，敏感字段脱敏沿用 `cli/redact.mjs`）：

```text
matrix agents installed [--json]
matrix agents models --agent <id> [--json]
matrix agents profiles list|create|set-default|rm ...
matrix agents launch --agent <id> --project <id> [--worktree <path>] [--space <id>] [--mode chat|terminal] [--model <m>] [--effort <level>] [--prompt <text>] [--title <text>] [--json]
matrix agents list [--space <id>] [--worktree <path>] [--state <s>] [--json]
matrix agents show <sessionId> [--json]
matrix agents read <sessionId> [--after <seq>] [--limit <n>] [--json]
matrix agents send <sessionId> --body <text> [--client-id <id>] [--wait] [--json]
matrix agents wait <sessionId> --until idle|exit [--timeout <ms>] [--json]
matrix agents stop <sessionId> [--json]
matrix agents close <sessionId> [--json]
matrix agents search <query> [--json]                # P1
```

`launch` 返回 `sessionId`、`state`、`worktreePath`（如果创建了新工作树）、`agentId`、`mode`；`send --wait` 等待下一次 `idle` 或超时，返回 `applied` 或明确的超时状态。

---

## 6. 工作区、工作树舰队与多 Agent 编排

### 6.1 工作区（Workspace）API

工作区是对 `studio_spaces` 的升级语义：`kind='workspace'`，其成员（`studio_space_members`）关联项目/仓库，工作树存放在 `studio_workspace_worktrees`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/v1/studio/workspaces` | 列表（含成员、活跃会话/浏览器/运行计数摘要）；`includeArchived=1` |
| POST | `/api/v1/studio/workspaces` | 创建工作区：`{name, repos:[{projectId, worktree:'main'|'new', baseRef?, branchName?}], exchangeParentDir?}` |
| GET | `/api/v1/studio/workspaces/:wid` | 详情：成员、工作树、agent sessions、browsers、collab runs |
| PATCH | `/api/v1/studio/workspaces/:wid` | 改名/元数据（`expectedVersion`） |
| POST | `/api/v1/studio/workspaces/:wid/members` | 加入仓库成员（可创建新的 worktree） |
| DELETE | `/api/v1/studio/workspaces/:wid/members/:projectId` | 移除成员（`worktreeAction=keep|remove`，remove 复用安全删除规则） |
| POST | `/api/v1/studio/workspaces/:wid/archive` | 归档工作区（不自动删除工作树） |
| POST | `/api/v1/studio/workspaces/:wid/worktrees` | 新建工作树：`{projectId, baseRef?, branchName?, kind?, ownerSessionId?}` |
| DELETE | `/api/v1/studio/workspaces/:wid/worktrees/:worktreeId` | 删除受控 worktree（校验 dirty/活动会话，`force=false` 默认拒绝） |
| POST | `/api/v1/studio/workspaces/:wid/cleanup/preview` | 预览可清理的工作树/会话（P1） |
| POST | `/api/v1/studio/workspaces/:wid/cleanup` | 执行清理（P1） |

实现要求：

- `POST /workspaces` 复用 `StudioSpaceService` 的工作树创建/校验能力；如果未传 `exchangeParentDir`，在现有 `dataDir` 下生成默认安全交换目录（沿用现有约定）。
- 每个 `worktree='new'` 的仓库成员在工作区创建时生成一个 member 工作树；Agent 会话可用 `dedicatedWorktree` 再生成 `kind='agent'` 工作树。一个仓库可有多个并发 Agent 工作树，互不覆盖。
- 若两个活跃 Agent 共享同一非独立工作树，允许但 UI 显示“共享工作树，可能冲突”警示；默认启动时建议独立工作树。

### 6.2 Fleet 读模型与页面

`GET /api/v1/studio/fleet`（operator-only）返回跨工作区实时摘要，参数：`since`（如 `30m|12h|7d`）、`projectId`、`agentId`、`state`、`includeArchived`、`limit`。

响应结构（示例）：

```json
{
  "generatedAt": "2026-12-25T12:00:00.000Z",
  "workspaces": [
    {
      "id": "SPC-...",
      "name": "支付重构",
      "kind": "workspace",
      "updatedAt": "...",
      "repos": [
        {
          "projectId": "PRJ-1",
          "code": "API",
          "worktreeId": "WT-...",
          "path": "/repo/api",
          "worktreePath": "/worktrees/api-agent-1",
          "branch": "agent/payment",
          "baseRef": "main",
          "dirty": true,
          "ahead": 2,
          "behind": 0,
          "ports": [5173],
          "activeSessionIds": ["AGS-..."]
        }
      ],
      "agents": [
        {
          "sessionId": "AGS-...",
          "title": "修复支付回调",
          "agentId": "codex",
          "agentName": "Codex",
          "mode": "chat",
          "state": "running",
          "model": "gpt-6-astra",
          "worktreePath": "/worktrees/api-agent-1",
          "lastUserMessage": "检查回调重试逻辑",
          "lastAssistantMessage": "已定位到重试计数判断...",
          "unread": false,
          "needsAttention": false,
          "updatedAt": "..."
        }
      ],
      "browsers": [
        { "browserId": "BRW-...", "title": "Stripe Dashboard", "url": "https://...", "state": "open", "tabCount": 2, "runtime": "managed" }
      ],
      "collabRuns": [
        { "runId": "RUN-...", "title": "多仓联调", "state": "active", "openTasks": 3, "activeWorkers": 2 }
      ]
    }
  ],
  "totals": { "workspaces": 1, "activeAgents": 2, "runningAgents": 1, "openRuns": 1 }
}
```

实现：

- `workspace-fleet.ts` 聚合：工作区/成员/工作树（`git status`/ahead-behind 使用现有 helpers，超时降级为 `null` 并标 `stale: true`，不要阻塞响应）、活跃 sessions、browser sessions、collab runs、端口（P1，可复用现有端口探测或按需计算）。
- 输出中所有用户消息/助手消息做长度截断与脱敏（token/密钥模式），最多返回 200 字符摘要；不返回完整终端输出。
- 前端 `FleetPage`：
  - 工作区分组表格/卡片，列：工作区/仓库/分支与工作树/脏状态/Agent 状态/最后活动/操作。
  - 顶部筛选与统计；实时更新通过 SSE `studio.agent.session`、`studio.collab.*`、`studio.browser.*` 触发节流刷新。
  - 行内操作：打开工作区、打开 Agent（chat/terminal）、发消息（快速弹层）、停止、打开浏览器、打开 Collab Run、清理（二次确认）。
  - 默认优先展示“需要关注”：`needsAttention`（空闲/等待输入/失败/有未读）优先。
- CLI 对应：`matrix fleet [--since 7d] [--project <id>] [--state <s>] [--json]`（或 `matrix worktrees ps` 别名，P1）。

### 6.3 Collab Run、任务、消息、派发与决策门

#### 角色与权限

| 主体 | 能力 |
| --- | --- |
| operator（桌面操作员 / operator token） | 创建/关闭/暂停 Run，增删改任务，派发/启动/停止 Worker，发送消息，读取全部内容，解决 Gate，重置 |
| coordinator（绑定 Run 的 Agent Session） | 创建/编辑任务，派发任务（若策略允许），启动/停止 Worker，发送/回复消息，创建 Gate；可读取 Run 内任务、消息、Worker 摘要 |
| worker（绑定 Dispatch/Task 的 Agent Session） | 更新自己的任务状态/备注，发送/回复/提问/升级消息，读取发给自己或广播的消息与任务板，读取自己的输出；默认不能派发/启动其他 Worker（策略可开） |
| observer | 只读 Run 内任务/消息（P1） |

策略 `policy_json` 默认：

```json
{
  "maxParticipants": 8,
  "maxActiveDispatches": 4,
  "allowWorkerCreateTasks": true,
  "allowWorkerDispatch": false,
  "allowWorkerWakeAgents": false,
  "maxMessageBody": 16000,
  "maxMessageHops": 12,
  "rateLimitPerMinute": 60,
  "autoStartCoordinator": false,
  "autoSettleOnIdle": true
}
```

消息循环防护：每条消息记录 `hops`；`reply`/`handoff` 递增；超过 `maxMessageHops` 或同一 session 60 秒内发送超过 `rateLimitPerMinute` → 拒绝并返回 `409 COLLAB_LOOP_GUARD` / `429 COLLAB_RATE_LIMITED`，同时写系统事件提示。

#### REST API（operator / 桌面）

所有写操作 `Idempotency-Key` 必填。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/v1/studio/collab/runs?spaceId=&state=&cursor=&limit=` | 列出 Runs（含参与人数、任务统计、活跃 Worker） |
| POST | `/api/v1/studio/collab/runs` | 创建 Run：`{spaceId,title,goal?,policy?,coordinatorSessionId?}`；若指定 `startCoordinator`（或自动启动）则创建 coordinator session（见下） |
| GET | `/api/v1/studio/collab/runs/:runId` | Run 详情：run、participants、tasks 摘要、dispatches、open gates、未读计数 |
| PATCH | `/api/v1/studio/collab/runs/:runId` | 改名/改 goal/改 state（`paused|active|open|completed|canceled`）/policy；`expectedVersion` |
| POST | `/api/v1/studio/collab/runs/:runId/reset` | operator 重置活动任务/派发/参与者（保留历史或标记 canceled）；需 `confirm:true` |
| POST | `/api/v1/studio/collab/runs/:runId/participants` | operator 将已有 session 加入 Run：`{sessionId,role}` |
| DELETE | `/api/v1/studio/collab/runs/:runId/participants/:sessionId` | 移除参与者（不终止会话） |
| GET | `/api/v1/studio/collab/runs/:runId/messages?after=&to=&kind=&limit=` | 消息历史（游标分页） |
| POST | `/api/v1/studio/collab/runs/:runId/messages` | 操作员发送消息：`{kind,to:{kind:'session'|'coordinator'|'broadcast',sessionId?},body,taskId?,replyTo?,refs?,clientId,deliver?:true}` |
| POST | `/api/v1/studio/collab/tasks` 或 `/runs/:runId/tasks` | 创建任务：`{runId,title,description?,parentTaskId?,priority?,labels?,assigneeSessionId?}` |
| GET | `/api/v1/studio/collab/runs/:runId/tasks?state=&assignee=` | 任务列表（按 sort_order） |
| PATCH | `/api/v1/studio/collab/tasks/:taskId` | 改标题/描述/状态/优先级/标签/assignee；`expectedVersion` |
| DELETE | `/api/v1/studio/collab/tasks/:taskId` | 删除任务（operator；若有活动 Dispatch 需先停止/取消，或 `force:true` 取消） |
| GET | `/api/v1/studio/collab/runs/:runId/dispatches` | 派发列表 |
| POST | `/api/v1/studio/collab/runs/:runId/dispatches` | 创建派发/启动 Worker（见 §6.4） |
| POST | `/api/v1/studio/collab/dispatches/:dispatchId/actions` | `{action:'stop'|'abandon'|'release'|'keep_open'|'retry', fenceEpoch?}` |
| GET | `/api/v1/studio/collab/workers?runId=` | Worker 列表（会话、状态、当前 dispatch、资源摘要） |
| GET | `/api/v1/studio/collab/workers/:sessionId/read?after=&limit=` | 有界读取 Worker 输出/转写摘要（operator/coordinator） |
| GET/POST | `/api/v1/studio/collab/runs/:runId/gates` | 列出/创建决策门：`{title,description?,taskId?,options?}` |
| POST | `/api/v1/studio/collab/gates/:gateId/resolve` | `{resolution,note?,expectedVersion?}`（operator 或 `gate:resolve` 授权会话） |

#### 创建带 Coordinator 的 Run

`POST /collab/runs` 请求可带：

```json
{
  "spaceId": "SPC-...",
  "title": "支付链路多 Agent 联调",
  "goal": "API 与前端协同修复重试与幂等",
  "coordinator": {
    "agentId": "codex",
    "mode": "chat",
    "model": "gpt-6-astra",
    "effort": "high",
    "worktreeMode": "new"
  },
  "policy": {}
}
```

后端在一个原子工作流中：创建工作区（如未指定已有工作区的最小成员？不，`spaceId` 必须已有，或在 `POST /workspaces` 后创建）→ 创建 coordinator Agent Session（绑定 Run）→ 写入参与者 role=coordinator → 返回 `{run, coordinatorSession}`。coordinator 的初始 prompt 由系统模板注入：说明 Run 目标、可用 CLI 命令、任务板/消息/派发规则，不泄露 operator token。

#### 派发/Worker 生命周期

`POST /collab/runs/:runId/dispatches`：

```json
{
  "taskId": "CT-...",
  "mode": "session|spawn",
  "recipientSessionId": "AGS-...",     // mode=session 必填
  "spawn": {                           // mode=spawn 必填
    "agentId": "claude",
    "mode": "chat",
    "model": "optional",
    "effort": "high",
    "profileId": "optional",
    "projectId": "PRJ-...",           // 默认任务关联仓库或工作区首仓
    "worktreeMode": "dedicated",       // 默认每个 Worker 独立 worktree
    "title": "optional"
  },
  "prompt": "optional 额外说明",
  "autoSettle": true
}
```

流程：

1. 校验 Run/任务/策略/并发上限（`maxActiveDispatches`）。
2. `mode=session`：目标会话必须在同一工作区且属于 Run 参与者；派发写入 prompt 消息并投递给目标。
3. `mode=spawn`：调用 AgentSession 创建 `worker` 会话（默认独立工作树 `kind='agent'`，owner_session_id=worker session，环境注入 `MATRIX_COLLAB_RUN_ID` / `SESSION_ID` / `TASK_ID` / `DISPATCH_ID`），参与者表写入 role=worker；任务自动置 `in_progress`、`assignee_session_id=worker`（若任务未分配）。
4. 派发状态：`queued → starting → running → settled`；会话失败/退出 → `failed`；显式取消 → `canceled`；不确定状态 → `abandoned`（见下）。
5. 结算（settle）：当 Worker 变为 `idle` 且至少有一条 assistant 输出或任务状态更新，或 Worker 显式发送 `result` 消息，或超时（默认 30 分钟）时：
   - 取最后一次 assistant 输出摘要（截断 4 KiB）+ 任务状态，写系统消息给 coordinator（`kind:'result'`，`reply_to` 关联 dispatch 消息）。
   - dispatch `state='settled'`，`settled_at` 写入；若 `keep_open=false` 且 `autoSettle`，Worker 会话可继续保留（默认不自动杀进程），UI 显示“已结算，空闲”。
6. Worker 控制：
   - `stop`：fence 当前 dispatch（`fence_epoch+1`），中断会话并终止进程树，dispatch=`canceled`；迟到消息/输出带旧 epoch 的丢弃。
   - `abandon`：只把 dispatch 标记 `abandoned` 并 fence，不声称进程已停止（用于不确定/失联），UI 提示手动检查。
   - `release`：归档 Worker 输出（写入会话事件/日志摘要），关闭会话并从活跃 Worker 列表释放；要求会话已结算或已停止。
   - `keep_open`：设置 `keep_open=1`，允许 Worker 完成后继续接收消息。
   - `retry`：为失败任务创建新 Dispatch/Worker（不覆盖旧记录）。

#### 消息与唤醒语义

- 发送消息写入 `studio_collab_messages` 并保存 `client_request_id`（幂等）。
- 投递：
  - 目标 `to_kind='session'` 且指定 session 在 Run 中：
    - `kind='ask'|'handoff'|'escalate'|'info'|'result'` 默认写入目标会话收件箱；若 `deliver=true`（默认 true）：
      - 目标会话 `idle`：作为用户/协调者消息投递到其输入（terminal 或 chat），并触发运行；
      - 目标 `running`：排入 `after_turn` 队列，不打断当前轮；可通过 `interrupt:true` 策略参数改为 steer（需策略允许）。
      - 目标终态：消息仍保存，`state='queued'`；UI 标记“目标已离线”，不自动重启（除非派发模式 `spawn` 或策略 `allowWorkerWakeAgents`）。
  - `to_kind='coordinator'`：路由到 Run 的 `coordinator_session_id`；没有 coordinator 时消息进入 Run 共享收件箱，由 UI/操作员处理。
  - `to_kind='broadcast'`：写给 Run 内所有非发送者参与者（写入各自收件箱视图；`deliver` 默认 false，避免喇叭式互相打断；操作员可手动投递）。
- 每个 Agent Session 可用 `GET /api/v1/studio/agent-control/collab/inbox?after=&unread=1&wait=<sec>` 长轮询（上限 25s），返回发给自己的消息、广播、任务/派发/门摘要与 Run 信息。等待有新消息/任务变化/取消时返回。
- `reply` 必须带 `replyToMessageId`；将原消息置 `replied`，新消息 `kind='reply'`，`hops = parent.hops + 1`。
- 所有消息、任务、dispatch、gate 变化写 `studio_events` 并发 SSE。

#### CLI（`matrix collab`）

在 `cli/commands.mjs` 新增命令组；每个命令在缺少 `--run` 时优先读环境变量 `MATRIX_COLLAB_RUN_ID`（由会话注入），缺少会话身份时用 `MATRIX_AGENT_SESSION_ID` / `MATRIX_AGENT_TOKEN` 调 agent-control 接口。

```text
matrix collab run create --space <id> --title <text> [--goal <text>] [--coordinator <agentId>] [--json]
matrix collab run current [--json]
matrix collab run list [--space <id>] [--json]
matrix collab run show [<runId>] [--json]
matrix collab run use <runId> [--json]          # 输出当前 run 上下文供 CLI 使用（不改全局配置）
matrix collab run close [<runId>] [--force] [--json]

matrix collab send --to <sessionId|@coordinator|@broadcast> --kind <ask|handoff|escalate|info|result> --body <text> [--task <taskId>] [--reply-to <msgId>] [--no-deliver] [--wait] [--json]
matrix collab ask --body <text> [--task <taskId>] [--json]
matrix collab reply <messageId> --body <text> [--json]
matrix collab inbox [--unread] [--after <cursor>] [--wait <sec>] [--json]
matrix collab check [--json]

matrix collab task create --title <text> [--description <text>] [--parent <taskId>] [--priority <n>] [--labels a,b] [--assignee <sessionId>] [--json]
matrix collab task list [--state <s>] [--assignee <sessionId>] [--json]
matrix collab task show <taskId> [--json]
matrix collab task update <taskId> [--state <s>] [--title <text>] [--description <text>] [--priority <n>] [--assignee <sessionId>] [--json]

matrix collab dispatch <taskId> --to <sessionId> [--prompt <text>] [--json]
matrix collab dispatch <taskId> --new --agent <agentId> [--mode chat|terminal] [--model <m>] [--effort <level>] [--project <id>] [--prompt <text>] [--json]
matrix collab dispatch list [--run <id>] [--json]
matrix collab dispatch show <dispatchId> [--json]
matrix collab dispatch stop <dispatchId> [--json]
matrix collab dispatch abandon <dispatchId> [--json]
matrix collab dispatch release <dispatchId> [--json]

matrix collab worker list [--run <id>] [--json]
matrix collab worker show <sessionId> [--json]
matrix collab worker read <sessionId> [--after <seq>] [--limit <n>] [--json]
matrix collab worker stop <sessionId> [--json]
matrix collab worker keep-open <sessionId> [--json]
matrix collab worker release <sessionId> [--json]

matrix collab gate create --title <text> [--description <text>] [--task <taskId>] [--options a,b] [--json]
matrix collab gate list [--run <id>] [--state open] [--json]
matrix collab gate resolve <gateId> --resolution <text> [--note <text>] [--json]
```

Agent 自身执行 `matrix collab ...` 时自动使用 `MATRIX_AGENT_SESSION_ID` + `MATRIX_AGENT_TOKEN` 走 agent-control 端点，不需要/不允许手工传 operator token。

### 6.4 Agent Control API（Session Control Token）

路径前缀 `/api/v1/studio/agent-control`，只接受 `Authorization: Bearer <raw session token>`（服务端对 token 做 SHA-256 查表并校验未撤销/未过期），**始终返回 401/403 而不回退到 operator 权限**；operator 使用上面的桌面 API。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/agent-control/self` | 当前会话、工作区、Run、角色、权限摘要 |
| GET | `/agent-control/collab/inbox?after=&unread=1&wait=<sec>` | 收件箱/任务/门摘要；长轮询等待变化（最长 25s） |
| POST | `/agent-control/collab/messages` | 以当前会话身份发送：`{to,kind,body,taskId?,replyTo?,clientId?,wait?}` |
| POST | `/agent-control/collab/messages/:msgId/reply` | 回复指定消息 |
| GET | `/agent-control/collab/tasks?state=&assignee=` | 读取 Run 任务板（仅本 Run） |
| POST | `/agent-control/collab/tasks` | 若 `allowWorkerCreateTasks` 或角色为 coordinator，创建任务 |
| PATCH | `/agent-control/collab/tasks/:taskId` | 更新任务：worker 仅能改自己的任务状态/描述；coordinator 可改全部 |
| POST | `/agent-control/collab/dispatches` | 仅 coordinator（或策略允许的 worker）可派发/启动 Worker |
| POST | `/agent-control/collab/gates` | 创建 gate；只有 coordinator/operator 或明确授权可 resolve |
| POST | `/agent-control/session/status` | 可选：Agent 自报状态摘要（`working|blocked|waiting|done`，附短文本） |
| GET | `/agent-control/browser/...` | 工作区浏览器控制（见 §7.5；仅绑定工作区且 `browser.use` 允许时） |

权限矩阵（HTTP 层强制校验，不能只靠前端/CLI）：

| 操作 | operator | coordinator | worker | observer |
| --- | --- | --- | --- | --- |
| Run 创建/关闭/改策略/重置 | ✅ | ❌ | ❌ | ❌ |
| 任务创建 | ✅ | ✅ | 按策略 | ❌ |
| 任务改状态/内容 | ✅ | ✅ | 仅自己任务 | ❌ |
| 派发/启动 Worker | ✅ | 按策略（默认✅） | 默认❌ | ❌ |
| Worker 停止/恢复/释放 | ✅ | ✅（本 Run） | 自己的 dispatch 可请求停止 | ❌ |
| 发消息/回复/广播 | ✅ | ✅ | ✅（Run 内） | ❌ |
| 读全部消息/Worker 输出 | ✅ | ✅（摘要+有界） | 自己的输出 + 发给自己的消息/广播 | 只读消息 |
| 创建 Gate | ✅ | ✅ | ✅（升级问题） | ❌ |
| 解决 Gate | ✅ | 仅策略 `allowCoordinatorResolveGates` | ❌ | ❌ |

### 6.5 协作 UI

- `CollabPage`（`#/collab` / `#/collab/:runId`）：
  - 左侧 Run 列表 + 新建 Run（选择工作区、可选启动 coordinator）。
  - 顶部标题/状态/暂停/关闭/重置（operator 二次确认）。
  - 三个并列/页签视图（窄屏折叠为上下/页签，无横向溢出）：
    1. **任务板**：列表/看板（todo/in_progress/blocked/review/done），新建/编辑/分配；显示关联 Dispatch/Worker。
    2. **消息与收件箱**：按时间线展示 operator/system/agents 消息，支持 `@coordinator`/`@session`/广播，回复引用、未读高亮、搜索过滤（P1）；人工输入框直接参与对话。
    3. **Workers/Dispatch**：Worker 卡片（agent、状态、worktree、任务、最近输出摘要），操作打开 Chat/Terminal、读取输出、停止、释放；显示派发状态与 fence 标识。
  - 右侧/抽屉：Gate 列表（open 高亮，operator 解决）、参与者列表（角色/状态/加入时间）。
  - 实时：通过 `StudioEventSource` 消费 `studio.collab.*` 事件并节流刷新；重连后以 `GET run` + `after` 补拉消息/任务版本。
- Agent Session 视图（`AgentSessionView`）：
  - 顶部：头像/agent 名称/模型/状态胶囊/工作树路径/所属 Run 角色/操作（Open Worktree、Open in Fleet、Stop、Restart、Close）。
  - Chat 模式：消息时间线（用户/协调者/助手/系统/工具摘要）、流式状态、输入框（Enter 发送，Shift+Enter 换行，支持发送中排队/中断按钮、附件仅复用现有上传能力）、原始终端切换按钮。
  - Terminal 模式：xterm 全功能终端 + 状态栏 + 快捷指令（发送 `matrix collab inbox` 等不必须）；保留滚动缓冲与复制。
  - 通过 `GET /events` 分页 + SSE 增量更新；显示“输出未结构化，来自终端”提示时明确标识，不伪造聊天消息。

---

## 7. Chromium 内嵌浏览器

### 7.1 目标与运行时策略

在现有 `browser-runtime.ts`（CDP + screencast canvas）基础上，把系统浏览器依赖替换为**由应用管理的 Chromium 运行时**：

优先级（`resolveBrowserRuntime()`）：

1. `MATRIX_BROWSER_EXECUTABLE` 显式覆盖（用户/运维指定绝对路径）
2. 应用内置托管 Chromium：`<appResources>/chromium/<platform>/<version>/`（打包构建产出，校验 manifest）
3. 应用下载缓存：`<dataDir>/browser-runtime/<platform>/<version>/`（首次使用时下载或通过设置页“安装 Chromium”触发；校验 SHA-256/版本）
4. 降级：本机已安装的 Chromium / Chrome / Edge（仅显式设置允许或托管运行时不可用时提示“外部浏览器降级模式”，UI 显示 runtimeKind=`system`）

P0 要求：

- 固定版本 manifest：`browser-runtime-manifest.json`（`version`, `platform`, `url`, `sha256`, `size`）。构建脚本 `scripts/fetch-chromium.mjs` 可按平台下载/缓存到 `relay/chromium`（或便携包外置）。
- 下载/校验失败不得静默启动系统浏览器；返回 `BROWSER_RUNTIME_UNAVAILABLE` 及可操作提示。
- 启动参数复用现有最小化 headless 配置（`--headless=new`、禁用扩展/同步/通知等），新增 `--remote-debugging-port=0`、`--user-data-dir=<profileDir>`、`--no-first-run`；不加载用户浏览器扩展到默认 Profile（扩展支持见 P2）。
- 每个 Browser Session 独立 Chromium 进程（或每个 Profile 一个 browser context）；退出/超时清理进程树；数据目录按 scope 隔离。
- 现有 `BrowserRuntime` 的 URL 安全策略必须保留并加强：仅 `http/https/about:blank`；阻止控制面端口（4080/实际端口）、私网/回环/元数据地址（除非显式 `allowLocalPreview` 精确 origin）；禁止 `file://`、`view-source:`、`chrome://`、`devtools://`；解析重定向后再校验。

### 7.2 作用域与 Profile

- Browser Session 作用域：
  - `workspaceId` 必填（新 API）；可附带 `projectId`/`worktreePath`/`conversationId`/`ownerSessionId`。
  - 同一 workspace 可以有多个 browser sessions；同一 browser session 的 tabs 共享 cookies/profile；不同 workspace 默认隔离。
- Profile：
  - `ephemeral`：临时目录，关闭即清（可 `keepProfile=true` 保留到清理前）
  - `persistent`：复用 `studio_browser_profiles` 记录与目录；scope 支持 `workspace` / `project` / `conversation` / `session`；默认关闭保留数据（`keepOnClose=true`），可由 UI 清除。
  - Profile 操作（P1）：list/create/delete/clone；切换 profile（重建 context，不保留 tabs 注入；可另开 tab）；限制 profile 总大小（沿用 128 MiB，可配）与清理。
- 旧 `POST /studio/conversations/:id/browsers` 保持可用，映射到 `conversation` 作用域的新实现（响应增加新字段但不删除旧字段）。

### 7.3 标签、快照与元素引用

- 标签：`GET /browsers/:bid` 返回 `tabs[]`（tabId、title、url、loading、canGoBack/Forward、active、createdAt、profileId、annotationsCount）；上限可配（默认 20）。
- 快照：`GET /api/v1/studio/browsers/:bid/snapshot?tabId=&depth=&maxNodes=`（或 `POST .../actions {action:'snapshot'}`）返回可访问性树（基于 CDP `Accessibility.getFullAXTree`）+ 简化 DOM 信息：
  - 节点：`ref`（如 `@e12`，稳定于当前 `snapshotRevision`）、`role`、`name`、`value`、`description`、`bounds`、`disabled`、`checked`、`focused`、`children`。
  - 上限控制（默认 1,000 节点/深度 20/结果 256 KiB），截断明确标记 `truncated:true`、`nextDepth`。
- 元素引用：
  - 动作可传 `elementRef` 或 CSS selector（selector 仅允许在目标页面作用域，禁止注入到控制面/扩展页面）；`elementRef` 必须属于当前 `snapshotRevision`，否则 `409 ELEMENT_REF_STALE`，提示重新 snapshot。
  - 每次导航/新文档/DOM 变化导致 snapshot 失效时推进 `snapshotRevision`；不做 DOM 文本相似度“猜测匹配”。

### 7.4 动作集（P0/P1）

沿用 `POST /api/v1/studio/browsers/:bid/actions`（旧路径 `/conversations/:id/browsers/:bid/actions` 保留为兼容别名），`pageRevision` 乐观并发检查；每个 browser session 串行执行动作（队列）。

P0 新增/保留：

| action | 参数 | 说明 |
| --- | --- | --- |
| `navigate/back/forward/reload` | `url?` | 现有能力 + 策略校验 |
| `newTab/switchTab/closeTab` | `url?`,`tabId?` | 保持现有；新增 tab 返回 |
| `click/dblclick/hover` | `elementRef?` 或 `x,y` | hover 新增 |
| `fill` | `elementRef`/`selector`, `value` | 清空后输入文本（不通过键盘逐字） |
| `type` | `text`, `elementRef?` | 现有（click+insertText 可选） |
| `select` | `elementRef`/`selector`, `value` | 下拉选择 |
| `check/uncheck` | `elementRef`/`selector` | 复选框 |
| `focus` / `clear` | `elementRef`/`selector` | 焦点/清空 |
| `scroll` / `scrollIntoView` | 现有 + `elementRef?` | 滚动 |
| `mouseMove/mouseDown/mouseUp/wheel` | `x,y,button?,deltaX?,deltaY?` | 鼠标细节 |
| `key` / `shortcut` | `key`, `modifiers?` | 现有 |
| `snapshot` | `depth?` | 返回快照并递增 revision |
| `get` | `what:'text'|'html'|'value'|'url'|'title'|'attr'`, `elementRef?`, `attr?` | 有界取值 |
| `is` | `what:'visible'|'enabled'|'checked'`, `elementRef` | 状态查询 |
| `eval` | `expression`, `awaitPromise?` | 有界 JS 求值（超时 5s，结果 ≤32 KiB，序列化为 JSON 值）；仅非控制面 origin |
| `screenshot` | `format?` | 由独立 GET 截图接口提供，动作中不返回 base64 |
| `setViewport` | `width,height,deviceScaleFactor?` | 视口 |
| `setDevice` | `name?`, `width?`,`height?`,`userAgent?`,`isMobile?`,`hasTouch?` | P1 设备模拟（使用 CDP Emulation.setDeviceMetricsOverride） |
| `setOffline` | `offline: boolean` | P1 |
| `setHeaders` | `headers: Record<string,string>` | P1 仅本会话（Network.setExtraHTTPHeaders），不写入日志明文 |
| `setMedia` | `colorScheme?`, `reducedMotion?` | P1 |
| `storageLocalGet/Set/Clear`、`storageSessionGet/Set/Clear` | key/value | P1，值限长，事件中脱敏 |
| `dialogRespond` | `accept`, `promptText?` | P1，处理 `Page.javascriptDialogOpening` 队列；默认自动关闭 beforeunload |
| `upload` | `elementRef?`/`selector`, `paths[]` | P1 仅允许工作区成员根/受控附件目录内文件，禁止任意外部路径 |
| `download` 控制 | — | P1 拦截下载到 `data/browser-downloads/<bid>/`，`studio_browser_downloads` 记录；UI 明确确认才复制/打开，Agent 不可自动打开 |
| `setProfile` | `profileId` | P1 切换/重建 profile |
| `clipboardRead/Write` | — | P2（剪贴板权限需显式 UI 授权） |
| `extensionList/Reload` 等 | — | P2（仅 operator 管理的 unpacked 扩展，启动时审阅 manifest；默认关闭） |

`setDevice`/`storage`/`dialog` 等动作可分批实现，但接口枚举与 zod 校验从 P0 起稳定定义，未实现时返回 `422 CAPABILITY_UNSUPPORTED` 而非静默忽略。

### 7.5 人工 + Agent 共用

- 每个浏览器会话记录 `owner_session_id`（创建者）与 `last_actor`（UI/operator 或 agent session id）；动作事件写 `studio.browser`。
- 工作区中的 Agent Session 可通过 `matrix browser ...` CLI（使用 session token 调 `/agent-control/browser/*`）或直接 MCP 工具操作**同一工作区**的浏览器会话；默认只能操作同一工作区且策略允许（`browser.use` 默认开启，operator 可在工作区设置关闭）。
- 浏览器控制不要求登录/审批（与现有 Studio 浏览器工具审批解耦，遵循当前会话权限/工具规则；如走现有 `studio_*` 工具通道则沿用原有审批模式，新 agent-control 通道按 Session 权限/策略配置）。
- 标签标注（Tab annotations）：
  - `GET/POST /api/v1/studio/browsers/:bid/tabs/:tabId/annotations`（operator/agent 均可创建，agent 可读）。
  - UI 侧栏列出未发送/未解决标注；Agent 快照/读取动作返回当前标注摘要，便于人机协作；标注不自动发送到聊天，除非用户点击“加入消息”。
- 浏览器 UI（升级 `BrowserWorkbench.tsx`）：
  - 顶部：runtime 徽标（Managed Chromium 版本 / 外部降级）、地址栏（含安全提示）、前进/后退/刷新、Profile 选择、标签条（新建/关闭/切换/标注数）。
  - 主区：canvas 实时画面（复用 live frame 轮询/流）；鼠标/键盘/滚轮按坐标转发；加载/错误状态。
  - 右侧/底部面板：Snapshot（元素树/ref 列表，可点击高亮）、Console、Network、Annotations、Downloads、Agent 操作活动日志。
  - 当 Agent 正在操作时显示状态条“Agent <name> 正在操作”，可一键接管/暂停（P1）。
  - 保留现有安全 URL 提示与错误呈现；浅/深色、键盘可达、减少动效。

### 7.6 浏览器 API 汇总

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST/GET | `/api/v1/studio/workspaces/:wid/browsers` | 创建/列出工作区浏览器会话 |
| GET/DELETE | `/api/v1/studio/browsers/:bid` | 详情/关闭（`keepProfile` 查询参数） |
| DELETE | `/api/v1/studio/browsers/:bid/profile` | 清除持久 profile 数据 |
| POST | `/api/v1/studio/browsers/:bid/actions` | 动作（见 §7.4） |
| GET | `/api/v1/studio/browsers/:bid/snapshot` | 可访问性快照/元素 ref |
| GET | `/api/v1/studio/browsers/:bid/screenshot` | 截图（二进制/鉴权沿用现有） |
| GET | `/api/v1/studio/browsers/:bid/live` | 实时帧（沿用现有 ETag/sequence） |
| GET | `/api/v1/studio/browsers/:bid/records` | Console/Network 记录（`kind=all|console|network`） |
| GET/POST | `/api/v1/studio/browsers/:bid/tabs/:tabId/annotations` | 标签标注 |
| DELETE | `/api/v1/studio/browsers/:bid/annotations/:aid` | 删除标注（operator） |
| GET | `/api/v1/studio/browser-profiles` | 列出 profiles（`workspaceId`/`projectId` 过滤） |
| POST | `/api/v1/studio/browser-profiles` | 创建持久 profile |
| DELETE | `/api/v1/studio/browser-profiles/:pid` | 删除 profile（使用中返回 `409 BROWSER_PROFILE_IN_USE`） |
| POST | `/api/v1/studio/browser-profiles/:pid/clone` | P1 克隆 profile |
| GET | `/api/v1/studio/browser-runtime` | 当前托管 Chromium 状态/版本/可用性；`POST /probe` 重检（P1 安装/下载入口） |

兼容旧路由：`/studio/conversations/:id/browsers*` 全部保留，内部转为新 `BrowserSession` 模型（`scope='conversation'`）。

CLI（`matrix browser`，P1）：`matrix browser tabs|snapshot|click|fill|navigate|screenshot|eval|records ...`，自动连接当前工作区/会话绑定的 browser，支持 `--json`；agent 侧使用 `matrix browser` 时自动走 session token。

---

## 8. 借鉴的体验能力

### 8.1 工作树/Agent 舰队总览

即 §6.2 `FleetPage` / `matrix fleet`。要求：

- 一屏看清“在哪些仓库、哪些工作树、哪些 Agent 正在做什么、谁需要关注、哪些端口/浏览器/Run 活跃”。
- 支持 `since` 过滤、只看需要关注、按项目/Agent 过滤；点击行可直达 Agent Session（Chat/Terminal）、工作区、Collab Run、浏览器。
- 不引入新的持久化实体；全部从现有表 + live 状态聚合，允许 `stale: true` 字段说明未及时获取的 git/端口信息，不阻塞。

### 8.2 Native Chat 与终端双形态

即 §5.3/§6.5：同一个 Agent Session 支持 Chat 视图与 Terminal 视图切换：

- Chat 视图展示结构化 turn（适配器支持时）或 PTY-backed turn（明确标示来源），保留原始终端入口；不把终端 ANSI 输出伪造为干净聊天文本。
- 终端视图保留完整 PTY 交互（键盘、复制粘贴、调整大小、颜色）。
- 启动时可选择默认形态（`mode=chat|terminal`），之后可切换视图但不改变底层进程/会话 ID。
- 会话列表/舰队显示状态、模型、工作树、最后消息摘要；`needsAttention` 规则：`failed`、`unknown`、有未读 `ask/escalate` 消息、或 `idle` 且当前无正在运行的 dispatch 时可能需要关注（可配置）。

### 8.3 插件开发/检查工具链（P2）

当前项目插件市场为内置声明式插件（`studio_plugins`/`studio_plugin_resources`，仅内置目录，不下载/执行远程代码）。本阶段只做**声明式开发工具链**，不改变“不执行远程/任意代码”的安全边界：

- 插件包格式（目录）：`matrix-plugin.json`（`id`, `name`, `version`, `description`, `resources`: `skills[]`, `mcpServers[]`, `workflows[]?`, `permissions?`），资源文件为 `SKILL.md`、MCP 预设 JSON 等声明式文件；禁止 `.js/.mjs/.ts` 可执行入口。
- CLI：
  - `matrix plugin create <dir> [--template skill|mcp|bundle]`：生成脚手架与 manifest
  - `matrix plugin validate <dir>`：schema/路径/资源校验、拒绝未知/可执行文件、计算内容指纹
  - `matrix plugin inspect <dir>`：展示将创建/引用的技能、MCP 预设、权限需求与内容哈希
  - `matrix plugin test <dir>`：在临时数据库/隔离 dataDir 中 dry-run 安装、启用、卸载并校验回滚（不联网）
  - `matrix plugin dev <dir>`（P2）：watch 变更并自动 validate/test，通过 operator-only 本地 API 热重载到开发用插件注册表；不自动启用/执行
- UI：设置 → 插件开发（或插件市场内“开发模式”）：显示 manifest 校验结果、内容指纹、安装 dry-run 结果；安装仍需显式操作。
- 未来代码插件准入条件（本规格不实现，留档）：必须新增 `permissions` 清单（fs/net/commands/browser）、独立 worker 进程/沙箱、内容哈希固定、安装/更新/权限提升需 `--approve` 显式同意、可随时禁用/卸载并清理 worker；未满足前不得引入代码执行插件。

---

## 9. 安全、权限与边界

- **Operator 与 Agent 隔离**：session control token 是独立凭证，哈希存储、随会话关闭撤销；agent-control 路由永不接受 operator token 代替 agent token，也不接受无凭证回退；反之 operator 管理 API 拒绝 session token。
- **环境过滤**：启动子进程沿用现有过滤环境策略；不传递 `RELAY_AUTH_TOKEN`、operator token、其他会话 token；仅传递本会话 token 与 profile/env 引用。
- **路径约束**：Agent 工作目录必须位于项目根或该工作区受控 worktree 内；上传/下载/读取工作区外路径必须拒绝（沿用 `scope.ts` 路径校验）。
- **浏览器安全**：保留并强化现有 URL/SSRF/控制面端口/下载策略；`eval` 结果与 storage/cookie 类值不落日志明文；上传仅允许工作区受控路径；外部浏览器降级必须显式提示。
- **进程生命周期**：所有 PTY/Chromium/worker 进程在会话关闭、应用退出、超时后终止进程树（Windows Job Object/taskkill 或复用现有 helper）；启动时清理/标记遗留会话，不自动重放 prompt。
- **消息/内容**：所有 Agent 输出视为不可信内容展示/存储；事件与日志脱敏；消息长度/频率/跳数限制；不因消息内容自动执行命令（消息仅作为输入文本投递给目标 Agent，由目标 Agent 在其权限内决定）。
- **幂等与并发**：所有写接口使用 `studio_requests` 幂等表；会话动作由运行时串行化；browser 动作按 browser session 串行；dispatch fence 防止旧 Worker 迟到事件覆盖新状态。
- **不引入 OS 强沙箱承诺**：Agent 进程仍以当前用户权限运行；文档/UI 不得宣称强沙箱或强隔离。现有高风险提示保留。

---

## 10. 事件与实时同步

- 新 SSE 端点：`GET /api/v1/studio/stream?workspaceId=&runId=&sessionId=&browserId=&types=&since=`，返回 `text/event-stream`，`id` 为 `studio_events.id`，支持 `Last-Event-ID` / `since` 断线续传（最多回放最近 500 条或 7 天内，超出提示 `resyncRequired:true`，前端重新拉取快照）。
- 事件类型（payload 仅含 ID/摘要，不含大输出/敏感值）：
  - `studio.agent.session`（state/updated/title/model/worktree）
  - `studio.agent.message`（sessionId、messageId、direction、state、摘要）
  - `studio.agent.request`（订阅/等待匹配，如 send --wait）
  - `studio.workspace.updated`、`studio.fleet.updated`（可由前端事件触发重新拉取 fleet，不必推送全量）
  - `studio.collab.run`、`studio.collab.task`、`studio.collab.message`、`studio.collab.dispatch`、`studio.collab.gate`
  - `studio.browser.session`、`studio.browser.tab`、`studio.browser.annotation`、`studio.browser.download`
- 前端统一 `StudioEventSource`（`frontend/src/studio/events.ts`）：单连接复用，按 scope 分发；重连退避 1s→10s；页面隐藏时暂停非关键流；与现有 V5 会话 SSE 独立。
- `studio_events` 保留 7 天（沿用可配维护任务）；`studio_agent_session_events` 保留默认 7 天；终端原始输出日志轮转。

---

## 11. 兼容性与迁移

- `SCHEMA_VERSION` 30 → 31：仅新增表/列/索引与旧作用于数据回填，不重命名/删除现有表列。
- 旧 API 全部保留：`/studio/spaces*`、`/studio/conversations/:id/terminals*`、`/studio/conversations/:id/browsers*`、`/studio/targets`、`/studio/tools*`、`/studio/workflows*` 等行为不变；新 API 为新增路由。
- 旧 `studio_space_worktrees` 与旧浏览器会话通过兼容层读取/同步；`studio_spaces` 旧记录 `kind='space'` 仍可用于旧功能，`/studio/workspaces` 列表可同时显示并允许升级为 workspace（`PATCH kind` 可后续）。
- 现有 `studio_targets` 中 `agent/engine` 目录不删除；Agent Session 的 `agentId` 与 `studio_targets` 的 `agent` 目标通过名称/适配器约定关联（P1 可选自动映射），不互相阻塞。
- 新增能力通过 `capabilities.features` 控制；前端旧版本/旧缓存不展示入口。
- 便携包：Chromium 托管运行时若内置，需在 `scripts/package-portable-desktop.mjs` 增加资源清单/大小/校验记录；若不内置，首次使用下载需要网络并在 UI 明示进度/失败重试，离线场景提示不可用而不可静默用系统浏览器（除非用户显式允许降级）。

---

## 12. 分期计划与验收

### 12.1 P0（本轮）

交付：

1. 迁移 v31 + `studio_events`/SSE + capabilities 新字段（`agentCatalog/agentSessions/fleet/workspaces/collab/chromiumBrowser/browserSnapshots`）
2. Agent 发现（PI/DSH/OpenCode/Claude/Codex/Gemini + custom）、Profile CRUD、Agent Session 启动/列表/详情/事件/终端/消息/动作、Session Control Token 与 agent-control 基础鉴权
3. Workspace API（复用 spaces/worktree 服务）+ `studio_workspace_worktrees` 1:N + Fleet 读模型与 `FleetPage`
4. Collab Run/Task/Message/Dispatch（`session` 与 `spawn`）/Worker 基本控制/Gate + `CollabPage` 与 `AgentSessionView`（Chat/Terminal 切换）
5. 托管 Chromium 运行时（manifest + 探测/降级提示）、workspace-scope browser API、snapshot/elementRef、P0 动作集、旧 conversation 浏览器兼容层、浏览器标注、Agent 侧 `browser` CLI 基础
6. CLI：`matrix agents ...`、`matrix fleet`、`matrix collab ...`、`matrix browser ...`（基础子命令）；MCP 工具（可选 P0 末）
7. 测试：单元 + E2E 见 §12.3；文档：本文件 + CLI 帮助更新

P0 验收标准（摘要）：

- 两个本地临时 Git 仓库 → 创建 1 个工作区（每个仓库 member worktree）→ 对同一仓库启动 2 个 Agent Session（各自独立 worktree）→ Fleet 页面/CLI 同时看到 2 个 Agent 与其工作树、状态、最后消息；向其中一个发消息、收到回复并可停止；关闭应用重开不重放 prompt、状态明确。
- 一个 Agent Session 可用同一 sessionId 在 Chat/Terminal 视图切换；Agent 启动环境不包含 operator token；用 session token 调管理 API 返回 403，用 operator token 调 agent-control 返回 401/403。
- 创建 Collab Run（带 coordinator）→ coordinator（fake agent fixture）创建任务并派发一个新 Worker（spawn 独立 worktree）→ Worker 完成并结算 → 消息、任务状态、Worker 状态实时出现在 CollabPage；operator 可直接给 Worker 发消息/停止 Worker；worker 不能关闭 Run/修改策略。
- 托管 Chromium 启动内嵌浏览器（真实 Chromium，非系统 Edge 降级）打开本地测试页面 → snapshot 得到 `@eN` 引用 → fill/click/scroll/eval/get、Console/Network、live 帧、截图、截图未返回 base64 给文本模型；Agent Session 可通过 browser CLI 读取同一浏览器并在 tab 上添加标注；URL 策略阻止 4080/私网/元数据地址和 file://。
- `npm --prefix backend test`、`npm --prefix frontend test`、`npm run typecheck`、`npm run build`、既有 E2E 关键套件通过。

### 12.2 P1

- 更多 Agent 适配器（Qwen/Kimi/Cursor/Aider/Goose/Cline/Copilot 等）
- Agent Session 全文检索、会话历史清理策略、conversation 时间线镜像、附件发送完善
- Fleet 端口探测/清理预览与执行、Workspace 模板/批量创建；工作树血缘/parent lineage
- Collab 高级：coordinator 自动编排提示模板、worker 结算策略/超时/重试、未读与桌面通知、Gate 授权策略、`worker read` 有界输出、run 模板
- 浏览器 P1 动作（设备模拟/offline/headers/media/storage/dialog/uploads/downloads/profile clone/切换）、`matrix browser` 完善、托管 Chromium 设置页（安装/校验/版本）、浏览器运行状态事件、Agent/操作员操作冲突接管
- 插件声明式工具链 `plugin create/validate/inspect/test/dev`（P2 入口可提前到 P1 末）
- 性能：Fleet 聚合缓存/节流，SSE 批量刷新，终端输出背压

### 12.3 测试与验收矩阵

后端单测（建议文件）：

- `backend/test/studio-agent-runtime.test.ts`：适配器探测（fake fixture CLI：输出/超时/非零退出/无输出/假版本）、模型列表缓存、自定义适配器校验、绝不从仓库读取命令
- `backend/test/studio-agent-session.test.ts`：fake chat/terminal fixture；状态机；消息幂等与排队/steer；`wait`；动作 stop/interrupt/resize/restart；进程树清理；重启后 `unknown`；token 鉴权与越权
- `backend/test/studio-agent-control.test.ts`：session token 只能访问自己的 session/run；operator/agent 双向拒绝；权限矩阵；消息 hop/rate 限制
- `backend/test/studio-workspaces-fleet.test.ts`：多仓库工作区创建、每 Agent 独立 worktree、worktree 删除安全校验、Fleet 聚合与脱敏/stale 行为、旧 `studio_space_worktrees` 兼容
- `backend/test/studio-collab.test.ts`：Run/Task/Message/Dispatch/Gate 全流程；spawn worker 结算/停止/abandon/release/keep_open；策略与并发上限；幂等；事件写入
- `backend/test/studio-chromium-browser.test.ts`：托管 runtime manifest 解析/校验；无运行时错误；真实 CDP（无 Chromium 环境时 skip 并明确原因）snapshot/ref 失效/fill/click/eval/storage/annotations；SSRF/URL 策略；旧 conversation 路由兼容
- `backend/test/studio-plugin-toolchain.test.ts`（P2）：manifest validate/test dry-run

前端单测（`frontend/test/*.test.mjs`）：

- fleet 过滤/排序/`needsAttention` 模型；agent 状态/消息时间线合并；collab 任务看板 helper；browser snapshot 扁平化/ref 解析；`openPage` 新路由解析

E2E（`tests/e2e/`，使用 Playwright + 伪 Agent fixture，不依赖云端模型）：

- `studio-agents-fleet.mjs`：创建多仓库工作区，启动两个 fake agent（独立工作树），Fleet 显示、发消息、停止、重开状态恢复
- `studio-collab.mjs`：创建 Run/Coordinator，任务派发 spawn worker，实时消息与状态、人工参与、Gate 解决、Worker 停止/释放
- `studio-chromium-browser.mjs`：托管 Chromium 本地页面 snapshot/ref 操作/live/records/annotation + Agent 共用 + URL 策略
- `studio-plugin-toolchain.mjs`（P2）：创建模板 → validate → test dry-run → dev watch
- 既有 E2E 回归（`studio-prototype-smoke.mjs`、`studio-harness-browser.mjs`、`studio-multimodal-chat.mjs`、`studio-orca-import.mjs`、`studio-permission-settings.mjs` 等）保持通过

### 12.4 回归检查清单

- [ ] 旧 `/studio/spaces`、`/studio/conversations/:id/browsers`、`/studio/conversations/:id/terminals` 行为兼容
- [ ] 旧 `spec.md` V5 流程与 Studio 对话/会话权限/审批不受新功能影响
- [ ] 数据目录可备份/迁移；新表迁移幂等（重复运行不报错）
- [ ] 无 operator token 泄漏到 Agent 环境/日志/事件/CLI 输出
- [ ] Windows 进程树清理（node-pty/Chromium/Agent CLI）无残留；应用退出后无孤儿 daemon/浏览器进程
- [ ] 390 宽、浅/深色、减少动效、键盘焦点路径无回归

---

## 13. 主要风险与未决问题

| 风险/问题 | 处理 |
| --- | --- |
| 不同 Agent CLI 的 prompt/输出/会话恢复协议差异大 | 适配器隔离 + 通用 PTY 兜底 + 明确标注“未结构化”；P0 先验证 6 个；fixture 测试驱动；能力声明由实测决定 |
| TUI/PTY 状态空闲判定误判（长任务/交互式工具） | 多重信号（输出活动、提示符、适配器 hook、进程存活）+ 可配置 debounce；不以空闲作为唯一完成依据，dispatch 支持显式 result 消息与人工 settle |
| 多 Agent 消息循环/资源耗尽 | hop/rate/并发上限、pause、fence、operator 可关闭 Run；默认 `allowWorkerDispatch=false` |
| 多 Agent 同时改同一工作树冲突 | 默认每 Agent 独立 linked worktree；共享工作树显式警示；不自动合并/提交 |
| Chromium 打包体积/许可/网络下载 | manifest 固定版本 + SHA-256；可内置（便携包增大）或首次安装；不可用时不静默降级；在发布说明中明确 |
| 浏览器 eval/上传/下载/剪贴板风险 | 保留 URL/SSRF/路径策略；先做 P0 动作集；P1 高风险动作逐项开关；P2 扩展/剪贴板需显式 UI 授权 |
| 新增表/接口导致代码膨胀 | 新模块独立文件，旧模块只加兼容入口；能力开关控制 UI；测试与 fixture 先行 |
| 协作 Run 与现有 OrchestrationPage/Workflow 概念重名 | 新功能统一命名 `Collab`（`/studio/collab/*`、`matrix collab`）；现有 Workflow/Orchestration 不改名、不合并；UI 分开入口并互相链接 |
| Session token 与现有全局免认证模式的交互 | agent-control 始终要求 session token（即使 `RELAY_AUTH_TOKEN` 为空）；operator API 保持现有鉴权行为；测试覆盖两种模式 |

---

## 14. 交付物清单

- 本文档 `docs/SPEC.md`
- `backend/src/studio/` 新增/修改模块与迁移 v31
- `frontend/src/studio/` 新页面/组件/API 客户端与样式
- `cli/` 新命令组与帮助文档（`docs/STUDIO_CLI.zh-CN.md` 增补）
- `scripts/fetch-chromium.mjs`、`browser-runtime-manifest.json`（或构建脚本产出）
- 单元/集成/E2E 测试与 fixture（`backend/test/fixtures/agents/`）
- 更新 README/docs 中关于新方向与 CLI 的入口说明（不重写历史记录）
