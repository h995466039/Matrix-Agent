# RELAY Control-Plane Backend (`relay-backend`)

基于 Node.js 24.9+（TypeScript + Fastify 5 + 内置 `node:sqlite` WAL + SSE + Git Worktree + `cross-spawn`）实现的 RELAY 本地控制平面后端，设计对齐 [`../docs/BACKEND_DESIGN.md`](../docs/BACKEND_DESIGN.md)。

## 环境要求

- **Node.js**：`>= 24.9.0`（内置 `node:sqlite` 且满足 `dsh` 运行时要求）
- **Git**：需支持 `git worktree`
- **本地 CLI（按需）**：`pi`、`dsh-tui`（或 `dsh`）、`opencode`

## 环境变量

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `RELAY_HOST` | `127.0.0.1` | 监听地址；默认仅绑定回环地址，不对外暴露 |
| `RELAY_PORT` | `4080` | 监听端口 |
| `RELAY_DATA_DIR` | `<backend>/data` | SQLite、worktrees、artifacts、logs 与临时目录根路径 |
| `RELAY_DB_PATH` | `<RELAY_DATA_DIR>/relay.db` | SQLite 数据库路径（自动开启 WAL 与外键） |
| `RELAY_WORKTREES_ROOT` | `<用户目录>/.relay-worktrees`（`npm start` 启动器） | 默认 Git Worktree 根目录；放在仓库外，避免注册包含后端自身的仓库时触发路径安全校验 |
| `RELAY_ALLOWED_WORKTREE_ROOTS` | 无 | 额外允许的 Worktree 根目录白名单（使用系统 `path.delimiter`，Windows 为 `;`，POSIX 为 `:`） |
| `RELAY_WEB_DIR` | `../frontend/dist` | 生产模式托管的 React 构建产物目录 |
| `RELAY_COORDINATOR` | `on` | 设为 `off` 关闭默认协调者 |
| `RELAY_PI_COMMAND` | `pi` | 覆盖 PI 可执行路径（支持带空格路径或 `.cmd`） |
| `RELAY_DSH_COMMAND` | `dsh-tui`（已安装时优先，否则 `dsh`） | 覆盖 DSH 可执行路径；指向 `dsh-tui` 时自动走 `dsh-tui dsh ...` 透传 |
| `DSH_PERMISSION_MODE` | 所有平台 `danger-full-access` | V5 授权写回合的 `--permission-mode`；只读回合固定 `read-only` 且 `--approval-policy never` |
| `RELAY_OPENCODE_COMMAND` | `opencode` | 覆盖 OpenCode 可执行路径 |
| `RELAY_PROBE_ON_START` | `true` | 启动时是否异步执行一次 CLI 探针（不阻塞启动） |
| `RELAY_PROBE_INTERVAL_SEC` | `60` | 周期探针间隔（秒），设为 `0` 关闭 |
| `RELAY_PROBE_TIMEOUT_MS` | `10000` | 单次 `--version` 探针超时（毫秒） |
| `RELAY_LOG_LEVEL` | `info` | Fastify 日志级别 |
| `RELAY_AUTH_TOKEN` | 空（关闭） | 设置后除 `/api/v1/health` 外所有 API 需要 Bearer Token；SSE/下载支持 `?token=` |
| `RELAY_ALLOWED_ORIGINS` | `http://127.0.0.1:5173,http://localhost:5173` | CORS 允许来源，逗号分隔 |
| `RELAY_INTEGRATION_RUNNER` | 空（关闭） | 受信的跨仓联调程序绝对路径（`.js`/`.mjs`/`.cjs`）。启用后交付页可对当轮各仓提交运行联合检查；不配置时界面不会声称已做端到端联调。程序以本机账号权限运行，临时目录不是 OS 沙箱 |
| `RELAY_INTEGRATION_REQUIRED` | `false` | 设为 `1` 后，涉及至少两个已验收仓库的交付必须有当前修订通过的联调报告才能签收。请先配置可用的联调程序。未配置、未执行、失败与过期均不能替代通过；仍可退回返工。 |
| `RELAY_MEDIATOR_COMMAND` | 空（关闭） | 协作核心程序绝对路径。跨仓消息投递前由它改写成白话，同时保留路径、状态码、常量等精确标识；改写丢失标识会被拒收并回退原文。不配置时只做确定性清洗 |

## 安装、构建与启动

后端在生产模式下同时托管 `../frontend/dist`（可用 `RELAY_WEB_DIR` 覆盖），因此 API 与 React 控制台同源运行在 `RELAY_HOST:RELAY_PORT`。`RELAY_COORDINATOR=off` 可关闭默认协调者；`GET /api/v1/engines/config` 与 `PUT /api/v1/engines/:harness/config` 用于读取/写入 PI、DSH、OpenCode 的原生配置。

### macOS / Linux

```bash
cd backend
npm install
npm run typecheck
npm run build
npm test
npm start
```

### Windows 10 / 11 (PowerShell)

1. 检查本机 CLI 可执行文件位置：

```powershell
where.exe pi
where.exe dsh-tui
where.exe dsh
where.exe opencode
```

如果某个 CLI 安装在带空格的目录或未加入系统 `PATH`，显式设置对应覆盖变量：

```powershell
$env:RELAY_PI_COMMAND = "C:\Program Files\nodejs\pi.cmd"
$env:RELAY_DSH_COMMAND = "C:\Users\Admin\AppData\Roaming\npm\dsh-tui.cmd"
$env:RELAY_OPENCODE_COMMAND = "C:\Tools\Open Code\opencode.exe"
$env:RELAY_DATA_DIR = "D:\relay\data"
$env:RELAY_ALLOWED_WORKTREE_ROOTS = "D:\relay\worktrees;E:\extra-wt"
```

2. 安装与启动：

```powershell
cd backend
npm install
npm run typecheck
npm run build
npm start
```

> 注册“包含 RELAY 后端自身的 Git 仓库”时，Worktree 根目录必须位于该仓库之外。
> `npm start` 默认使用用户目录下的 `.relay-worktrees`；也可通过
> `RELAY_WORKTREES_ROOT` 显式指定其他允许目录。

3. 验证探针（仅运行版本参数；DSH 经 `dsh-tui` 时会同时读取启动器与 DSH 运行时版本，不调用模型、不消耗额度）：

```powershell
npm run smoke:cli
# 或通过运行中的服务端接口探测：
npx tsx scripts/probe-cli.ts --server http://127.0.0.1:4080
```

> **真实运行认证提示**：`--version` 探针无需模型密钥；但派发真实编码任务前，需在对应本机环境中完成 `pi auth` / 环境变量、DSH `DEEPSEEK_API_KEY`（或 profile 凭据）及 `opencode auth` 配置。
>
> **V5 真实 DSH 验证**：本机安装 `dsh-tui` 后，在仓库根目录运行 `RELAY_REAL_ENGINES=1 npm run test:v5-real-dsh`（服务链路）与 `RELAY_REAL_ENGINES=1 PLAYWRIGHT_CHANNEL=chrome npm run test:v5-real-dsh-browser`（headed Chrome 实机链路）。两者都通过透明 shim 转调真实 `dsh-tui`，覆盖自动协调选仓/排除理由、逐仓只读调查、方案/显式授权、ORDERS/WEB 真实写入、PAY 只读契约核对、联调、签收与重启恢复；报告、调用轨迹与页面截图分别写入 `docs/v5-audit/real-dsh/` 与 `docs/v5-audit/real-dsh-browser/`。

## V5 自动协调（schema v29）

- `SCHEMA_VERSION = 29` 新增 `conversation_coordinator_states` 与 `conversation_coordinator_jobs`（`migrateWorkConversationsV29`）；作业以 `queued/running/completed/failed/canceled`、generation 与 lease token 做持久化和 fencing。
- 团队会话的自动收件人（`mode=auto|coordinator`）提交 `ask`、`investigate`、`plan`、`modify` 目标时创建协调状态与 `route` 作业。协调引擎根据目标选择最少必要仓库，持久化每仓 `selected` 的纳入理由与调查关注点，以及所有未选仓的 `excluded` 理由；被排除仓库不会创建调查作业或执行 attempt。
- 每个入选仓库各创建一个只读 `investigate` 作业与真实只读 attempt。全部调查完成后，`ask`/`investigate` 生成带证据序号与排除理由的协调报告；`plan`/`modify` 创建 `plan` 作业，复用既有 V5 方案解析、依赖与契约校验，生成待授权方案并停到 `awaiting_authorization`，写入仍必须等待用户显式 digest 授权。
- 失败恢复只重试失败作业（`retry_job` 的 `kind=v5_coordinator_job`）：重试单仓 `investigate` 保留此前已完成的调查证据；服务重启会把遗留的 `running` 作业标为 `failed` 并说明“未自动重放”，等待显式重试。引擎容量暂忙时，`route` 作业回到 `queued` 并把目标输入恢复为 `queued`、同步时间线回执后再调度。
- 同一会话已有活动协调工作流或交付未签收时，新的协调目标以 `waiting` 排队，待前一流程完成/交付签收后再激活；尚未授权（`proposed`/`blocked`）的旧方案遇到新的显式 `plan`/`modify` 目标会被标记 `superseded` 并取消其排队/运行作业。取消会话、撤回排队目标或将目标改为定向成员，会取消受影响的协调状态及队列/运行作业。
- 已签收交付上的自动收件人只读追问保持 `toolMode=none`，只读取冻结交付证据，不创建新的协调工作流。协作工作面通过状态条、星图/蜂群摘要显示当前阶段、选仓/排除理由、各仓状态与证据；失败协调作业在门禁面板可重试。

## Windows 后台常驻部署示例

### 方式一：Task Scheduler（无需第三方工具）

```powershell
$action = New-ScheduledTaskAction -Execute "node.exe" `
  -Argument "C:\path\to\Pi-Agent\backend\dist\server.js" `
  -WorkingDirectory "C:\path\to\Pi-Agent\backend"
$trigger = New-ScheduledTaskTrigger -AtLogOn
Register-ScheduledTask -TaskName "RelayControlPlane" -Action $action -Trigger $trigger -Description "RELAY local control plane"
```

### 方式二：NSSM（Windows 服务）

```powershell
nssm install RelayControlPlane "C:\Program Files\nodejs\node.exe" "C:\path\to\Pi-Agent\backend\dist\server.js"
nssm set RelayControlPlane AppDirectory "C:\path\to\Pi-Agent\backend"
nssm set RelayControlPlane AppEnvironmentExtra "RELAY_HOST=127.0.0.1" "RELAY_PORT=4080" "RELAY_DATA_DIR=C:\relay-data"
nssm start RelayControlPlane
```

## 安全与运行护栏

- **仅回环监听**：默认绑定 `127.0.0.1:4080`；不要在无鉴权情况下暴露到局域网或放行 Windows 防火墙入站规则。
- **无 Shell 拼接与进程树终止**：所有子进程经 `cross-spawn` 以 `shell: false` 与 `windowsHide: true` 启动；Windows 终止运行调用 `taskkill /PID <pid> /T /F` 清理整棵进程树，POSIX 使用独立进程组信号。
- **路径隔离**：项目路径禁止符号链接，Worktree 必须位于允许根目录白名单内且禁止建在源仓库内部，Artifact 预览与下载均校验 `realpath` 包含关系，单次预览截断超过 `2MB` 的文本。
- **崩溃与停机恢复**：收到 `SIGINT`/`SIGTERM` 时终止活跃子进程并回收写锁；异常崩溃重启后自动执行 `recoverStaleRuns()` 清理孤儿运行与脏写锁。

## 协作核心（v2）

- 数据库迁移：`PRAGMA user_version` 从 v1 升级到 v2，自动回填 `mission_threads`、`mission_edges` 与既有 runs 的 Turn 字段。
- Mission 创建时自动为每个仓库生成 Thread；协作房间提供依赖边、消息时间线、escalation 收件箱与回合派发。
- 每个 Thread 持久复用 Worktree/分支；每轮结束在 Thread 分支创建 checkpoint commit，`.relay/` 不进入 Diff。
- Turn 启动前写入 `.relay/context.json` 与 `.relay/handoffs/*.md`，并要求 Agent 结束前写入 `.relay/outbox.json`；下一次启动会清理旧 outbox，避免重复消息。
- 下游 work turn 在入边全部冻结前停留在 `pending_dependency`，不占写锁、不启动 CLI。
- 人工验收有出边的 Turn 时必须存在 handoff，否则返回 `EVIDENCE_NOT_READY` + `HANDOFF_REQUIRED`。
- 新增 API：`/missions/:id/collaboration`、`/threads/:id/turns`、`/edges`、`/messages`、`/inbox`、`/inbox/:id/decide` 等。
- `PATCH /runs/:runId/handoff`：冻结前编辑 handoff 标题、摘要与 Markdown 全文，生成新版本并更新 Turn 引用。
- 依赖边状态会同步投影到 `Mission.dependencies`，保证 RailMap 与协作房间一致；新增 `completed` 依赖状态。
- 前端顶部「待确认」与侧栏协作房间显示 pending escalation 数量。
- M4 治理：验收后异构建交叉审查（`requireCrossReview` + 项目 `autoCrossReview`），结论回写 `RunResult.crossReview`；`contractChange` / `stagePromote` / `externalPush` 触发审批挂起，批准后恢复 `waiting`，驳回后 `failed`。

## 当前版本能力边界（M1–M3 实装说明）

- `PI`：`pi --mode json --session-id <id> --approve @<promptFile>`，通过临时 prompt 文件避开 Windows 32K 命令行长度上限；支持结构化事件与 usage；不支持运行中 `guide`/`pause`/`resume`（返回 `422 CAPABILITY_UNSUPPORTED`）。
- `DSH`：默认优先 `dsh-tui dsh --profile headless --json ... -`（未安装 `dsh-tui` 或旧配置 `endpoint: dsh` 时回退 `dsh ...`），任务经 `stdin` 输入，校验退出码与 `final.reason`。V5 只读回合显式 `--permission-mode read-only --approval-policy never`；授权写回合在隔离 worktree 内显式传 `--permission-mode`（所有平台默认 `danger-full-access`，可由 `DSH_PERMISSION_MODE` 覆盖）与 `--approval-policy never`，不会沿用上一轮只读模式。`--session-id` 原生续接已由真实 V5 A02 验证；首版未接入 PTY，不支持运行中 `guide`/`pause`/`resume`（返回 `422 CAPABILITY_UNSUPPORTED`）。
- `OPENCODE`：`opencode run --format json --auto <prompt>`，当前走 CLI JSON 模式而非 `local-api`；不支持运行中 `guide`/`pause`/`resume`，且对单 argv prompt 长度实施安全上限校验（Windows 24KB / POSIX 60KB）。
- **审批与交叉审查**：写锁强制释放（`lockRelease`）保持原事务联动；`contractChange`、`stagePromote`、`externalPush` 通过 `holdForApproval` 挂起运行并生成高风险审批，批准后恢复 `waiting`，驳回后终止。异构建交叉审查在验收后自动创建 `review` Turn，读取 `.relay/reviews/<runId>.patch` 并把结论回写原 Run 的 `crossReview`。
