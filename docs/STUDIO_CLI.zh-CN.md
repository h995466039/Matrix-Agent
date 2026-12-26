# Matrix Studio CLI（`matrix`）中文说明

`matrix` 是 Agent IDE 当前阶段的最小 CLI 对齐实现：零新增依赖、Node 24+ ESM，除本机声明式插件工具链（`matrix plugin`，纯本地文件校验/隔离 dry-run）外只通过现有 Matrix 控制面 REST API 工作，不绕过鉴权、不伪造数据、不调用真实云模型。用于供给脚本、Agent 与 CI 快速查询状态、管理项目、发起 Studio 对话/任务、处理审批、会话权限与 AI 工具审批、只读检查 Git/工作树/自动化，以及创建/校验/检查/隔离测试声明式插件。

> **第六阶段 CLI 范围**：未新增 CLI 命令或选项。Forge（系统 `gh`/`glab` 检测、只读 Issue/Checks、显式确认后创建 PR/MR 及回退链接）、本地并行工作树列表/创建/受控删除与终端选定工作树、QuickSwitch 全局搜索/导航、SSH 远程项目/工作树任务运行（`pi`/`dsh`/`opencode`/`git`/`shell` 白名单、流式输出、取消、退出状态）均为桌面工作台/现有 HTTP API 能力，不在 `matrix` 子命令范围。
>
> **第七阶段 CLI 范围**：新增 `session-permission` 与 `tool-approvals` 子命令（见下文），用于查看/修改会话权限、查看/修改全局默认会话权限，以及列出、批准或拒绝 AI 工具调用审批；写操作均需 operator token，受限 agent token 返回 403。本地工具网关桥（`/api/v1/studio/tool-bridge/:token/tools|call`）仍仅供每代临时 token 的模型工具调用使用，不暴露给 CLI；`chat` 也不内联权限/审批选项。OpenCode Go 与支持工具协议的自定义 HTTP 真实模型（`openai-compatible` Chat Completions 或 `openai-responses` Responses）会实际调用工具；演示 fixture 模型与 PI/DSH 工程任务流程不变。旧 RC2 / agent-ide-09 / agent-ide-10 等历史便携包不含完整的第七阶段 CLI 命令（`agent-ide-10` 含第七阶段初版但不含 `session-permission`/`tool-approvals` 等命令）；`agent-ide-11` 已包含第七阶段能力但无 `openai-responses` 双协议；`agent-ide-12` 已包含双协议、全局默认权限设置、全局待审批面板与通知、自定义 Chat Completions/Responses 工具调用与 CLI 命令，但不含桌面多模态增强；`agent-ide-13` 已包含桌面多模态能力；`agent-ide-14` 已包含「从 Orca 导入」；`agent-ide-15` 已包含插件市场、真实 MCP 客户端与 IDE 测试/调试链路；`agent-ide-16` 已包含 IDE 内嵌 Node Inspector 调试面板、扩展 Orca 迁移、OpenCode v2 工程引擎与自动化真实预检；`agent-ide-17` 包含外部 LSP、空间独立 worktree/fork、目标驱动真实执行、自动化重试/失败事件、Orca 迁移向导、MCP 会话池/资源与提示词、OpenCode 真实任务 stdin 修复与可选签名管线（历史哈希见发布与校验文档）；`agent-ide-18` 为当时最新已构建的历史便携包，额外包含 Java LSP（`jdtls`）、真实 LSP 服务器兼容修复、自定义 RRULE 自动化与前端 SSE 刷新（本轮未新增 CLI 命令；发布校验哈希见发布与校验文档）。

## 安装与运行

仓库根目录已提供 `bin` 入口与脚本：

```bash
# 直接运行（推荐，无需安装）
node bin/matrix.mjs --help
node bin/matrix.mjs --version

# 或通过 npm 脚本
npm run matrix -- --help
npm run matrix -- status

# 需要全局 `matrix` 命令时可在仓库根目录执行 npm link
npm link
matrix --help
```

要求 Node 24 及以上（使用原生 `fetch`、ESM 与顶层 await）。没有新增 npm 依赖。

### Windows 便携包中的 CLI

桌面便携包内置了 `matrix` CLI 与随包 Node 运行时，不需要系统预装 Node.js，也不会修改全局 PATH：

- 解压后根目录提供 `matrix.cmd`，它通过同目录 `relay\node\node.exe` 运行 `relay\cli\bin\matrix.mjs` 并转发全部参数（兼容含空格的路径与 `%*` 参数）。
- 在解压目录打开终端运行 `matrix --help`（cmd.exe）或 `.\matrix.cmd --help`（PowerShell）查看用法；`matrix --version` 读取随包 `relay\cli\package.json` 中的版本号。
- 也可以直接运行 `relay\node\node.exe relay\cli\bin\matrix.mjs --help`。
- 随包 CLI 文件位于 `relay\cli\bin\matrix.mjs`、`relay\cli\cli\`、`relay\cli\package.json` 与 `relay\cli\docs\STUDIO_CLI.zh-CN.md`，不包含仓库 `node_modules`、根 `package.json` 或测试。
- 启动便携桌面应用后，CLI 默认连接 `http://127.0.0.1:4080`；可用 `--base-url` 或 `MATRIX_API_BASE` 指向其它地址。鉴权使用 `--token` 或环境变量 `MATRIX_API_TOKEN`（其次 `RELAY_AUTH_TOKEN`）；Token 不会打印或写入包内文件，请勿保存在共享脚本或日志中。
- `matrix.cmd` 与内置 Node 运行下述子命令，包括第七阶段新增的 `session-permission` 与 `tool-approvals`；第六阶段新增的 Forge、本地工作树写入、QuickSwitch 全局搜索/导航与 SSH 远程任务运行仍没有对应 CLI 命令。

## 全局选项与环境变量

| 选项 | 环境变量 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `--base-url <url>` | `MATRIX_API_BASE` | `http://127.0.0.1:4080` | 控制面地址；仅支持 http/https，可包含 `/api/v1` 前缀 |
| `--token <token>` | `MATRIX_API_TOKEN`，其次 `RELAY_AUTH_TOKEN` | 空 | Bearer Token；只放入 `Authorization` 请求头，**不会打印** |
| `--json` | - | 关闭 | 输出稳定机器可读 JSON |
| `--timeout <秒>` | - | `60` | 单次请求与等待生成完成的超时；支持小数秒 |
| `-h`, `--help` | - | - | 显示总帮助或子命令帮助（如 `matrix chat --help`） |
| `-V`, `--version` | - | - | 显示 CLI 版本（仓库读取根 `package.json`，便携包读取随包 `relay\cli\package.json`） |
| - | `MATRIX_CLI_POLL_MS` | `250` | 轮询会话投影的间隔毫秒数（可选，最小 10） |

所有写请求都会携带 `Content-Type: application/json` 与 `Idempotency-Key`；GET 请求只携带 `Accept` 与必要的 `Authorization`。收到 `SIGINT`/`SIGTERM` 时会中止请求并返回退出码 `130`。

## 退出码与输出约定

| 退出码 | 含义 |
| --- | --- |
| `0` | 成功 |
| `1` | API 返回错误、生成失败/终止、等待超时、缺少可操作数据 |
| `2` | 用法错误（未知命令/选项、缺少必填参数、非法枚举、非法 JSON） |
| `3` | 连接失败（拒绝连接、DNS 失败、请求超时） |
| `130` | 用户取消（SIGINT/SIGTERM） |

- 人类模式：简洁中文文本/表格，回答流式输出到 stdout，错误输出到 stderr。
- `--json` 成功（stdout）：

```json
{ "ok": true, "data": { "...": "..." } }
```

- `--json` 失败（stderr）：

```json
{
  "ok": false,
  "error": {
    "code": "VERSION_CONFLICT",
    "message": "会话版本已变化",
    "status": 409,
    "details": { "currentRevision": 9 }
  }
}
```

- **脱敏**：输出与错误文本中的 Token 值、`Bearer ...` 值、常见绝对路径（Windows 盘符/UNC 路径、`/Users`、`/home`、`/srv` 等）以及敏感字段（`token`、`password`、`secret`、`credentialRef` 等）会被替换为 `***` 或 `…/<末级名称>`。`projects`、工作树、证据与错误详情中的绝对路径均不会原样输出。
- 仅使用现有 REST API；服务端 `401/403/400/409/422` 等真实错误会原样显示错误码与消息（经脱敏）。

## 命令与示例

### `status`

调用 `GET /api/v1/health` 与 `GET /api/v1/studio/capabilities`，输出健康状态、Studio 协议版本、目录版本与已启用能力。后端没有单独的 `/version` 路由，因此版本信息由 CLI 版本 + Studio `protocol`/`catalogRevision` 组成。

```bash
node bin/matrix.mjs status
node bin/matrix.mjs status --json --base-url http://127.0.0.1:4080 --token "$MATRIX_API_TOKEN"
```

### `projects list | add`

- `list`：`GET /api/v1/projects`
- `add`：`POST /api/v1/projects`，支持 `--path`、`--name`、`--code`、`--options <JSON对象>`。`--options` 可传后端允许的字段（如 `allowedHarnesses`、`worktreeRoot`、`autoCrossReview`、`policy`），显式 `--path/--code/--name` 优先。

```bash
node bin/matrix.mjs projects list
node bin/matrix.mjs projects add --path F:/work/demo --code DEMO --name "示例项目" --json
node bin/matrix.mjs projects add --path F:/work/demo --code DEMO \
  --options '{"allowedHarnesses":["PI","DSH"],"autoCrossReview":true}'
```

### `conversations list | show <id>`

- `list`：`GET /api/v1/conversations`，支持 `--limit`（1–100）、`--cursor`、`--state`、`--project`、`--q`。
- `show`：`GET /api/v1/conversations/:id`（Studio 装饰后的会话投影），展示成员、Studio 生成状态、方案、工作树绑定与最近条目。

```bash
node bin/matrix.mjs conversations list --limit 10
node bin/matrix.mjs conversations show CNV... --json
```

### `chat`

创建新 Studio 会话或续发 Studio reply：

- 新建：`POST /api/v1/studio/conversations`，`input.route = "reply"`
- 续发：先 `GET /api/v1/conversations/:id` 读取 `conversation.revision`，再 `POST /api/v1/studio/conversations/:id/inputs`（带 `expectedConversationRevision` 与 `Idempotency-Key`）
- 等待：轮询 `GET /api/v1/conversations/:id` 的 `studio.latestGeneration`/`studio.activeGeneration` 与 `studio_reply` 条目，直到终态（`completed`/`failed`/`stopped`/`interrupted`）或 `--timeout`
- 回答：非 `--json` 模式按轮询增量流式打印回答正文；`--json` 输出 `conversationId`、`receipt`、`generation`、`answer`、`state`、`usage`
- 失败：生成 `failed` 时退出码 `1`，显示真实 `error.code/message/retryable`；超时退出码 `1`（`WAIT_TIMEOUT`）；提交 API 错误退出码 `1`

选项：

- `--conversation <id>`：续发已有 Studio 会话
- `--body <文本>`：正文；省略时从 stdin 读取（空 stdin 报用法错误）
- `--target <kind:id[@version]>`：Studio 目标，`kind` 为 `model|engine|agent|bot|team`；也支持只给 id/名称由目录解析
- `--model <id>`：选择模型；目标为 `model` 时切换对应模型目标，其他目标写入 `target.modelId`
- `--reasoning low|medium|high`：推理强度（不传则由后端默认）
- `--project <projectId>`：可重复或逗号分隔，绑定/选择项目
- `--title <标题>`：新建会话标题
- `--timeout <秒>`：等待完成上限

```bash
# 新建并流式打印回答
node bin/matrix.mjs chat --body "用三句话总结这个仓库"

# 续发已有会话并指定模型与推理强度
node bin/matrix.mjs chat --conversation CNV... --model mdl-chat --reasoning high --body "继续"

# 从 stdin 读取并输出 JSON
printf 'hello' | node bin/matrix.mjs chat --json --target model:mdl-chat@1

# 指定引擎目标（需后端目录中存在且可用）
node bin/matrix.mjs chat --target engine:eng-pi@1 --body "你好" --json
```

> 测试使用本地 HTTP mock 覆盖提交、轮询、流式、失败与超时，不调用真实云模型。真实回答取决于本机 Studio 目录中已配置且可用的目标/引擎与凭据。
>
> 第七阶段说明：通过 CLI 新建的会话会复制当前全局默认会话权限（初始默认 `ask`，可用 `matrix session-permission default set --mode <mode>` 修改；仅影响新会话，已有会话保持各自模式）并用于首条输入；`chat` 本身不提供修改会话权限或处理 AI 工具调用审批的选项，可分别使用 `session-permission` 与 `tool-approvals` 子命令（或桌面工作台/REST API，仅 operator 可写，受限 agent token 返回 403）。OpenCode Go 与支持工具协议的自定义 HTTP 真实模型（`openai-compatible` Chat Completions 或 `openai-responses` Responses）会实际调用工具。

### `task`

提交 Studio 工程任务输入（`input.route = "task"`，含 `projectIds`、`intent`、目标引擎）：

- 不带 `--conversation`：`POST /api/v1/studio/conversations`（顶层与 `input` 都带 `projectIds`）
- 带 `--conversation`：读取会话 revision 后 `POST /api/v1/studio/conversations/:id/inputs`
- `--engine pi|dsh|opencode`：从 `GET /api/v1/studio/targets` 解析对应 `engine` 目标（也可用 `--target <kind:id[@version]>`）
- `--intent auto|inspect|plan`（默认 `auto`；后端不支持 `ask`，CLI 会以用法错误拒绝）
- `--project <projectId>`：必填，可重复或逗号分隔
- 仅提交并显示回执，不等待工程执行完成

```bash
node bin/matrix.mjs task --project PRJ... --engine pi --intent inspect --body "检查登录流程" --json
node bin/matrix.mjs task --conversation CNV... --project PRJ... --target engine:eng-pi@1 --intent plan --body "给出方案"
```

### `approvals`

全部走现有真实接口：

- `approvals list [--state pending|resolved|all] [--mission <missionId>]`：`GET /api/v1/approvals`（默认 `pending`）
- `approvals show <approvalId>`：`GET /api/v1/approvals/:id`
- `approvals decide <approvalId> --decision approved|rejected [--note <文本>]`：`POST /api/v1/approvals/:id/decide`
- `approvals authorize --conversation <id> [--plan-id <id>] [--plan-version <n>] [--digest <摘要>] [--revision <n>]`：
  - 默认读取 `GET /api/v1/conversations/:id` 投影中的 `plan.digest/planId/planVersion` 与 `conversation.revision`
  - 提交 `POST /api/v1/conversations/:id/actions`，`action: "authorize"`
  - 会话没有方案时明确报 `PLAN_NOT_FOUND`，不伪造摘要
- `approvals resolve --conversation <id> --kind case|message|decision|approval --target <targetId> --resolution <文本> [--decision <标签>] [--revision <n>]`：
  - 提交 `POST /api/v1/conversations/:id/actions`，`action: "decide"`

```bash
node bin/matrix.mjs approvals list --state pending
node bin/matrix.mjs approvals decide APR... --decision approved --note "确认释放"
node bin/matrix.mjs approvals authorize --conversation CNV... --json
node bin/matrix.mjs approvals resolve --conversation CNV... --kind approval --target APR... --resolution "同意"
```

### `session-permission`

查看或修改某个 Studio 会话的权限模式，或查看/修改全局默认会话权限（全局默认仅影响新建会话，不会改写已有会话）。所有写操作都会自动携带 `Idempotency-Key`，仅 operator token 可调用；受限 agent token 返回 `403`，CLI 原样显示真实错误。

- `session-permission show --conversation <id>`：读取 `GET /api/v1/conversations/:id` 投影中的 `studio.sessionPermission`，输出当前模式、`activeMode`、`appliesToNextTurn` 与更新时间；缺失/为 null 时按默认 `ask` 说明。
- `session-permission set --conversation <id> --mode ask|accept_edits|approve_for_me|full_access`：`PATCH /api/v1/studio/conversations/:id/session-permission`，正文 `{mode}`，不推进 conversation revision；生成中修改仅对下一条消息生效。
- `session-permission default show`：`GET /api/v1/studio/settings/session-permission`，输出全局默认与 `{defaultSessionPermission:{mode,updatedAt}}`。
- `session-permission default set --mode <mode>`：`PATCH /api/v1/studio/settings/session-permission`，正文 `{mode}`，返回 `{defaultSessionPermission:{mode,updatedAt}}`。
- `session-permission default [--mode <mode>]`：不带 `--mode` 等价于 `default show`，带 `--mode` 等价于 `default set --mode <mode>`。

模式：`ask` 询问批准（只读自动，修改/创建/执行前询问）、`accept_edits` 接受编辑（工作区编辑自动，创建/执行/删除前询问）、`approve_for_me` 替我批准（常规创建/编辑/执行自动，破坏性需确认）、`full_access` 完全访问（全部会话工具自动执行，高风险，CLI 会显示警告，不默认开启）。

```bash
node bin/matrix.mjs session-permission show --conversation CNV...
node bin/matrix.mjs session-permission set --conversation CNV... --mode accept_edits --json
node bin/matrix.mjs session-permission default show --json
node bin/matrix.mjs session-permission default set --mode approve_for_me
node bin/matrix.mjs session-permission default --json
```

### `tool-approvals`

列出并处理 AI 工具调用审批（与旧 `approvals` 工程任务审批分开，适用于真实模型调用 `studio_*` 工具时产生的等待批准请求）。

- `tool-approvals list`：`GET /api/v1/studio/tool-approvals`，返回 `{items,total}`；人类模式输出 CallID、会话、工具、类别/权限、状态、摘要与脱敏参数预览。
- `tool-approvals approve <callId>`：`POST /api/v1/studio/tool-approvals/:callId/decision`，正文 `{decision:"approve", reason?}`。
- `tool-approvals deny <callId>`：同上，`decision:"deny"`。
- `--reason <文本>`：去除首尾空白，最长 500 字符，空白内容不发送；超长或非法参数以退出码 `2` 报用法错误。
- `--conversation <id>`：改用会话级 `POST /api/v1/studio/conversations/:id/tool-calls/:callId/decision`；省略时走全局路由，由服务端按 `callId` 自动定位会话。
- 所有批准/拒绝请求自动携带 `Idempotency-Key`，仅 operator 可调用，受限 agent token 返回 `403`；调用不存在返回 404，非等待状态返回 `409 TOOL_CALL_NOT_PENDING`，CLI 原样显示真实 API 错误（脱敏后）。成功响应返回 `toolCall` 投影。

```bash
node bin/matrix.mjs tool-approvals list
node bin/matrix.mjs tool-approvals approve CALL... --reason "确认创建文件" --json
node bin/matrix.mjs tool-approvals deny CALL... --reason "不需要" --conversation CNV...
```

### `worktrees` 与 `git status|diff|history`（只读）

- `worktrees --conversation <id>`：读取会话投影中的 `bindings` 与 `attempts` 工作树信息（路径脱敏）
- `worktrees --ssh-host <hostId> [--root <路径>] [--path <相对路径>]`：`GET /api/v1/studio/ssh-hosts/:hid/git/worktrees`
- 本地项目并行工作树的列表/创建/受控删除，以及终端启动前选定工作树，仅桌面 Git 工作台/终端提供；CLI 不新增对应命令（`worktrees --ssh-host` 也只是只读列出远程主机工作树，不运行 SSH 远程任务）
- `git status --conversation <id> [--project <id>] [--worktree <id>]`：`GET /api/v1/studio/conversations/:id/git/status`
- `git diff ... [--path <相对路径>]`：`GET .../git/diff`
- `git history ... [--limit N]`：`GET .../git/history`
- 未传 `--project` 时：若会话只有一个成员项目自动使用，否则要求显式 `--project`

```bash
node bin/matrix.mjs worktrees --conversation CNV...
node bin/matrix.mjs worktrees --ssh-host HOST... --json
node bin/matrix.mjs git status --conversation CNV...
node bin/matrix.mjs git diff --conversation CNV... --project PRJ... --path src/index.ts
node bin/matrix.mjs git history --conversation CNV... --limit 10 --json
```

### `automations list`（只读）

`GET /api/v1/studio/automations`，支持 `--limit`（1–100）、`--cursor`。不提供创建、修改、运行或删除；传入其他子命令会以退出码 `2` 明确报错。

```bash
node bin/matrix.mjs automations list --limit 20 --json
```

### `project-actions read`（只读）

`GET /api/v1/studio/conversations/:id/project-actions/:actionId`，支持 `--conversation` 与 `--action`（或位置参数动作 ID）。

```bash
node bin/matrix.mjs project-actions read --conversation CNV... --action ACT... --json
```

## P0 多 Agent 协作 CLI（`agents` / `fleet` / `collab` / `browser`）

新增命令组对应本机 Agent 会话、工作区舰队、多 Agent 协作与内嵌浏览器。所有写请求自动生成并携带新的 `Idempotency-Key`；所有输出沿用脱敏规则（Token、`Bearer`、绝对路径与敏感字段不原样输出）。

### Agent 模式与 Operator 模式

- **Operator 模式（默认）**：使用 `--token`，其次 `MATRIX_API_TOKEN`，其次 `RELAY_AUTH_TOKEN`；base URL 取 `--base-url`，其次 `MATRIX_API_BASE`，默认 `http://127.0.0.1:4080`；调用 `/api/v1/studio/...` operator 接口。
- **Agent 会话模式**：当环境变量 `MATRIX_AGENT_SESSION_ID` 与 `MATRIX_AGENT_TOKEN` 都存在，且未显式传 `--token` 时自动启用：
  - Bearer 使用 `MATRIX_AGENT_TOKEN`；base URL 取 `--base-url`，其次 `MATRIX_STUDIO_URL`（若设置），再退至 `MATRIX_API_BASE`/默认地址；
  - `collab`（inbox/send/reply/ask/task/dispatch/gate/run current/show/check）与 `browser` 自动改走 `/api/v1/studio/agent-control/*` 端点；
  - 不会把 `MATRIX_API_TOKEN` / `RELAY_AUTH_TOKEN` 当作 agent token，也不会打印任何 Token；
  - 显式传 `--token` 会强制回到 Operator 模式。
- **Run 选择**：`--run <runId>` 位置（用于 `collab run show/close`）优先，其次 `--run <runId>`，再次环境变量 `MATRIX_COLLAB_RUN_ID`；Agent 模式缺省取当前会话绑定的 Run。`matrix collab run use <runId>` 仅输出当前 Run 上下文 JSON（含 `MATRIX_COLLAB_RUN_ID`），不修改全局配置。
- **超时**：全局 `--timeout <秒>` 仍为单次请求/默认等待超时；`agents send --wait`、`agents wait --timeout <ms>` 与 `collab send --wait --timeout <ms>` 的 `--timeout` 按毫秒解释。`collab inbox --wait <sec>` 按秒解释（上限 25 秒）。

### `matrix agents`

- `agents installed [--refresh] [--include-disabled]`：`GET /api/v1/studio/agent-runtimes`，展示已安装/未安装、版本、认证状态与修复提示。
- `agents models --agent <id>`：`GET /api/v1/studio/agent-runtimes/:agentId/models`。
- `agents profiles list [--agent <id>]`：`GET /api/v1/studio/agent-profiles?agentId=`。
- `agents profiles create --agent <id> --label <标签> [--home-mode default|isolated] [--home-path <路径>] [--env-refs A,B] [--credential-ref <引用名>] [--default]`：`POST /api/v1/studio/agent-profiles`。
- `agents profiles set-default <profileId>`：`PATCH /api/v1/studio/agent-profiles/:pid`，正文 `{isDefault:true}`。
- `agents profiles rm <profileId>`：`DELETE /api/v1/studio/agent-profiles/:pid`。
- `agents launch --agent <id> (--project <id> | --space <id>) [--worktree <路径>] [--mode chat|terminal] [--model <m>] [--effort low|medium|high] [--prompt <文本>] [--title <文本>] [--profile <profileId>] [--worktree-mode reuse|new] [--dedicated-worktree] [--branch <名>] [--base-ref <引用>]`：`POST /api/v1/studio/agent-sessions`；`--json` 数据包含 `sessionId`、`state`、`worktreePath`、`agentId`、`mode`（并附 `session` 原始对象与 `worktreeCreated`）。
- `agents list [--space <id>] [--worktree <路径>] [--state <状态>] [--project <id>] [--agent <id>] [--run <id>] [--q <文本>] [--limit N] [--cursor C]`：`GET /api/v1/studio/agent-sessions`。
- `agents show <sessionId>`：`GET /api/v1/studio/agent-sessions/:sid`。
- `agents read <sessionId> [--after <seq>] [--limit N]`：`GET /api/v1/studio/agent-sessions/:sid/events`。
- `agents send <sessionId> --body <文本> [--client-id <id>] [--timing auto|after_turn|steer] [--wait] [--timeout <ms>]`：`POST /api/v1/studio/agent-sessions/:sid/messages`；`--wait` 轮询会话直至 idle 并输出 `applied`，超时返回 `WAIT_TIMEOUT`，会话提前结束返回 `SESSION_ENDED`。
- `agents wait <sessionId> --until idle|exit [--timeout <ms>]`：`GET /api/v1/studio/agent-sessions/:sid` 轮询；`exit` 等待 `exited/failed/stopped/unknown`；超时返回 `WAIT_TIMEOUT`。
- `agents stop <sessionId>`：`POST /api/v1/studio/agent-sessions/:sid/actions`，正文 `{action:"stop"}`。
- `agents close <sessionId>`：`DELETE /api/v1/studio/agent-sessions/:sid`。
- `agents search <query>`：`GET /api/v1/studio/agent-sessions/search?q=`。

```bash
node bin/matrix.mjs agents installed --json
node bin/matrix.mjs agents launch --agent codex --project PRJ... --mode chat --title "修复回调" --prompt "检查重试逻辑" --json
node bin/matrix.mjs agents list --space SPC... --json
node bin/matrix.mjs agents read AGS... --after 0 --limit 50 --json
node bin/matrix.mjs agents send AGS... --body "继续" --client-id req-1 --wait --json
node bin/matrix.mjs agents wait AGS... --until idle --timeout 30000 --json
node bin/matrix.mjs agents stop AGS...
node bin/matrix.mjs agents close AGS...
```

### `matrix fleet`

`matrix fleet [--since 30m|12h|7d] [--project <projectId>] [--state <状态>] [--agent <agentId>] [--limit N] [--include-archived] [--filter <文本>] [--needs-attention] [--json]`

- 调用 `GET /api/v1/studio/fleet`，参数映射 `since/projectId/state/agentId/limit/includeArchived=1`。
- `--json` 输出 `{generatedAt, workspaces:[{id,name,kind,updatedAt,repos,agents,browsers,collabRuns}], totals}`。
- 人类模式输出统计头 + 工作区/仓库/Agent/状态/需关注/摘要表，并在下方汇总浏览器与 Run；绝对路径与消息摘要经脱敏/截断。
- `--filter` 与 `--needs-attention` 在本地筛选响应并重算 `totals`。

```bash
node bin/matrix.mjs fleet --since 7d --json
node bin/matrix.mjs fleet --project PRJ... --needs-attention
```

### `matrix collab`

**Run**（写操作在 Agent 模式下仅 operator 可用）：

- `run create --space <spaceId> --title <文本> [--goal <文本>] [--coordinator <agentId>] [--mode chat|terminal] [--model <m>] [--effort low|medium|high] [--worktree-mode new|dedicated|reuse]`：`POST /api/v1/studio/collab/runs`；提供 `--coordinator` 时附带 `coordinator:{agentId,...}` 与 `startCoordinator:true`，返回 `{run, coordinatorSession?}`。
- `run current [--run <id>]`：Operator 读取当前选定 Run 详情；Agent 模式调用 `GET /studio/agent-control/self`（并尽力附带当前 Run 摘要），输出包含 `mode/sessionId/runId/role/source`。
- `run list [--space <id>] [--state <s>] [--limit N] [--cursor C]`：`GET /api/v1/studio/collab/runs`。
- `run show [<runId>] [--run <id>]`：`GET /api/v1/studio/collab/runs/:runId`（Agent 模式使用 inbox 的 run/tasks/dispatches/gates/messages）。
- `run use <runId>`：仅输出上下文 JSON `{runId, variable:"MATRIX_COLLAB_RUN_ID", env:{MATRIX_COLLAB_RUN_ID}, source:"use"}`。
- `run close [<runId>] [--run <id>] [--force]`：默认 `PATCH /studio/collab/runs/:runId {state:"completed"}`；`--force` 发送 `{state:"canceled"}` 并调用 `POST /runId/reset {confirm:true}` 取消活动任务/派发。

**消息**：

- `send --to <sessionId|@coordinator|@broadcast> --kind <ask|reply|handoff|escalate|info|result> --body <文本> [--task <taskId>] [--reply-to <msgId>] [--client-id <id>] [--no-deliver] [--wait] [--timeout <ms>]`：
  - Operator：`POST /studio/collab/runs/:runId/messages`，`to` 转为对象（`@coordinator`→`{kind:"coordinator"}`、`@broadcast`→`{kind:"broadcast"}`、其余→`{kind:"session",sessionId}`），`--no-deliver` 传 `deliver:false`。
  - Agent：`POST /studio/agent-control/collab/messages`，`to` 保留字符串形式，`--wait` 传 `wait:true`（`--no-deliver` 仅 operator 支持）。
  - `--wait`：Operator 轮询目标会话直至 idle，输出 `applied:true` 或离线/超时状态；Agent 模式由服务端等待目标会话 idle（默认 30s，`wait:<秒>` 可指定 1–60s），响应附带 `wait:{waited,timedOut,sessions}`。
- `ask --body <文本> [--task <taskId>] [--client-id <id>]`：等价向 `@coordinator` 发送 `kind:"ask"`。
- `reply <messageId> --body <文本> [--client-id <id>]`：Agent 走 `POST /studio/agent-control/collab/messages/:msgId/reply`；Operator 读取 Run 消息定位原发送方后发送 `kind:"reply"` 与 `replyTo`。
- `inbox [--unread] [--after <cursor>] [--wait <sec>]`：Agent 走 `GET /studio/agent-control/collab/inbox`（`unread=1`、`wait=<sec>` 上限 25）；Operator 聚合 `GET /runs/:runId`、`GET /runs/:runId/messages`，支持轮询等待变化。
- `check [--run <id>]`：Agent 调用 `GET /studio/agent-control/self` + inbox 摘要并输出 `mode/sessionId/runId/role/inbox`；Operator 读取 Run 详情摘要（任务、派发、Gate、未读）。

**任务**：

- `task create --title <文本> [--description <文本>] [--parent <taskId>] [--priority <n>] [--labels a,b] [--assignee <sessionId>]`：Operator `POST /studio/collab/tasks`（正文含 `runId`）；Agent `POST /studio/agent-control/collab/tasks`。
- `task list [--state <s>] [--assignee <sessionId>]`：Operator `GET /studio/collab/runs/:runId/tasks`；Agent `GET /studio/agent-control/collab/tasks`。
- `task show <taskId>`：按 Run 任务列表定位（Operator 无 Run 时尝试单任务路由）；Agent 读取本 Run 任务板。
- `task update <taskId> [--state <s>] [--title <文本>] [--description <文本>] [--priority <n>] [--labels a,b] [--assignee <sessionId>]`：Operator `PATCH /studio/collab/tasks/:taskId`；Agent `PATCH /studio/agent-control/collab/tasks/:taskId`；至少提供一个更新字段。

**派发与 Worker**：

- `dispatch <taskId> --to <sessionId> [--prompt <文本>]`：`mode:"session"`，`recipientSessionId`。
- `dispatch <taskId> --new --agent <agentId> [--mode chat|terminal] [--model <m>] [--effort low|medium|high] [--project <projectId>] [--profile <profileId>] [--worktree-mode dedicated|new|reuse] [--prompt <文本>]`：`mode:"spawn"` + `spawn:{agentId,mode?,model?,effort?,profileId?,projectId?,worktreeMode?}`。
  - Operator `POST /studio/collab/runs/:runId/dispatches`；Agent `POST /studio/agent-control/collab/dispatches`。
- `dispatch list`、`dispatch show <dispatchId>`：Operator 使用 `/studio/collab/runs/:runId/dispatches` 与 `/studio/collab/dispatches/:dispatchId`；Agent 使用 `GET /studio/agent-control/collab/dispatches` 与 `/:dispatchId`（仅绑定 Run 内）。
- `dispatch stop|abandon|release <dispatchId>`：Operator `POST /studio/collab/dispatches/:dispatchId/actions`，Agent `POST /studio/agent-control/collab/dispatches/:dispatchId/actions`，正文 `{action:"stop"|"abandon"|"release"}`；服务端按角色校验（Worker 只能停止自己的派发，Coordinator 可控制本 Run 派发）。
- `worker list [--run <id>]`：Operator `GET /studio/collab/workers`；Agent `GET /studio/agent-control/collab/workers`（仅当前令牌绑定 Run）。
- `worker show <sessionId>`：Operator 读取会话详情并附带 Worker 摘要；Agent 使用 `GET /studio/agent-control/collab/workers/:sessionId`（Worker 仅可查看自身，Coordinator 可查看本 Run Worker）。
- `worker read <sessionId> [--after <seq>] [--limit N]`：Operator `GET /studio/collab/workers/:sessionId/read`；Agent `GET /studio/agent-control/collab/workers/:sessionId/read`（Worker 自身或本 Run Coordinator 可读有界摘要）。
- `worker stop|keep-open|release <sessionId>`：Operator 解析 Worker 当前派发后调用 `POST /studio/collab/dispatches/:dispatchId/actions`，Agent 调用 `POST /studio/agent-control/collab/dispatches/:dispatchId/actions`，动作分别为 `stop`、`keep_open`、`release`；无关联派发时 Operator `stop` 回退为停止会话动作，其余报 `DISPATCH_NOT_FOUND`。

**决策门**：

- `gate create --title <文本> [--description <文本>] [--task <taskId>] [--options a,b]`：Operator `POST /studio/collab/runs/:runId/gates`；Agent `POST /studio/agent-control/collab/gates`。
- `gate list [--state open|resolved|canceled]`：Operator `GET /studio/collab/runs/:runId/gates`；Agent `GET /studio/agent-control/collab/gates`（旧服务端回退 inbox gates）。
- `gate resolve <gateId> --resolution <文本> [--note <文本>]`：Operator `POST /studio/collab/gates/:gateId/resolve`；Agent `POST /studio/agent-control/collab/gates/:gateId/resolve`（服务端按策略校验权限）。

```bash
node bin/matrix.mjs collab run create --space SPC... --title "支付联调" --coordinator codex --json
export MATRIX_COLLAB_RUN_ID=RUN...
node bin/matrix.mjs collab task create --title "修复重试" --priority 2 --labels api,pay
node bin/matrix.mjs collab dispatch CT... --new --agent claude --mode chat --prompt "完成修复并汇报" --json
node bin/matrix.mjs collab dispatch list
node bin/matrix.mjs collab worker list --json
node bin/matrix.mjs collab send --to @coordinator --kind ask --body "需要确认幂等键策略" --json
node bin/matrix.mjs collab gate create --title "确认上线策略" --options approve,reject
node bin/matrix.mjs collab gate resolve GATE... --resolution approve --note "同意"
# Agent 会话内部（自动使用 MATRIX_AGENT_TOKEN + agent-control 端点）
node bin/matrix.mjs collab inbox --unread --wait 5 --json
node bin/matrix.mjs collab reply MSG... --body "已处理"
```

### `matrix browser`

浏览器会话可通过 `--browser <browserId>` 指定，其次环境变量 `MATRIX_BROWSER_ID`；Agent 模式省略 `--browser` 时自动选择 `GET /api/v1/studio/agent-control/browser` 返回的首个 open 浏览器。Operator 模式必须显式提供 `--browser` 或环境变量。Operator 路由为 `/api/v1/studio/browsers/:bid/*`，Agent 路由为 `/api/v1/studio/agent-control/browser/:bid/*`。

- `browser tabs [--browser <id>]`：读取浏览器详情，输出标签页（活跃标记、标题、URL、加载状态、标注数）。
- `browser snapshot [--browser <id>] [--tab <tabId>] [--depth N] [--max-nodes N]`：`GET .../snapshot`，返回 `{tabId,snapshotRevision,nodes,truncated,...}` 与标注摘要；人类模式树形展示 `@eN` 引用。
- `browser click [--browser <id>] (--ref <@eN> | --selector <css> | --x <n> --y <n>)`：`POST .../actions {action:"click",...}`。
- `browser fill [--browser <id>] (--ref <@eN> | --selector <css>) --value <文本>`：`POST .../actions {action:"fill",...}`。
- `browser navigate [--browser <id>] --url <url>`：`POST .../actions {action:"navigate",url}`。
- `browser screenshot [--browser <id>] [--tab <tabId>] [--out <文件路径>]`：`GET .../screenshot` 二进制；带 `--out` 写入文件并输出元数据；不带 `--out` 且 `--json` 输出 `base64`；否则二进制写到 stdout。
- `browser eval [--browser <id>] --expression <js> [--await-promise]`：`POST .../actions {action:"eval",expression,awaitPromise?}`。
- `browser records [--browser <id>] [--kind all|console|network] [--after N] [--limit N]`：`GET .../records`，输出 Console/Network 记录摘要。
- `browser annotate [--browser <id>] [--tab <tabId>] --body <文本> [--ref <@eN>] [--url <url>]`：`POST .../tabs/:tabId/annotations`，正文 `{body,url?,selectedRef?}`；省略 `--tab` 时取当前活跃标签页。
- `browser downloads [--browser <id>]`：`GET .../downloads`（Operator 与 Agent 路由均支持），输出下载记录（ID、文件名、状态、字节、URL）；人类输出不显示 `targetPath`，不打开或复制下载文件。
- `browser offline on|off [--browser <id>]`：`POST .../actions {action:"setOffline",offline}`，切换本会话离线网络模拟。
- `browser headers set <name:value>... [--browser <id>] | clear [--browser <id>]`：`POST .../actions {action:"setHeaders",headers}`；`set` 整体替换本会话附加请求头（最多 50 个，名称/值校验见后端规则），`clear` 发送空对象 `{}` 清除。值可含 `:`（按第一个冒号分割），禁止 CR/LF/NUL；人类输出只显示请求头名称，不回显值。
- `browser media [--color-scheme dark|light|no-preference] [--reduced-motion reduce|no-preference] [--browser <id>]`：`POST .../actions {action:"setMedia",colorScheme?,reducedMotion?}`，至少提供一项；未提供的项不会写入载荷。
- `browser storage get|set|clear --area local|session --key <k> [--value <v>] [--browser <id>]`：映射到 `storageLocalGet/Set/Clear` 或 `storageSessionGet/Set/Clear` 动作；`set` 的 `--value` 先尝试 `JSON.parse`，成功则发送解析后的 JSON 值（数字/布尔/对象/数组/字符串），失败则按原始字符串发送；`clear` 清空整个存储区域（不需要 `--key`）；值上限 32 KiB，键上限 512 字符。
- `browser device set --width <n> --height <n> [--scale <n>] [--mobile] [--touch] [--user-agent <ua>] [--browser <id>]`：`POST .../actions {action:"setDevice",width,height,deviceScaleFactor?,isMobile?,hasTouch?,userAgent?}`；宽高为 50–8192 整数且必填，`--scale`（`deviceScaleFactor`）范围 0.1–5，`--mobile`/`--touch` 可写 `--mobile=false`/`--touch=false` 显式关闭。
- `browser device clear [--browser <id>]`：先 `GET .../browsers/:bid` 读取当前 `viewport`（读取失败或非法时回退 1280×800），再发送 `setDevice {width,height,deviceScaleFactor:1,isMobile:false,hasTouch:false,userAgent:""}` 重置设备模拟（保留当前视口尺寸）。

```bash
node bin/matrix.mjs browser tabs --browser BRW... --json
node bin/matrix.mjs browser snapshot --browser BRW... --depth 8 --json
node bin/matrix.mjs browser fill --browser BRW... --ref @e12 --value "hello"
node bin/matrix.mjs browser click --browser BRW... --ref @e13
node bin/matrix.mjs browser navigate --browser BRW... --url https://example.com
node bin/matrix.mjs browser screenshot --browser BRW... --out ./shot.png
node bin/matrix.mjs browser eval --browser BRW... --expression "document.title"
node bin/matrix.mjs browser records --browser BRW... --kind network --limit 50 --json
node bin/matrix.mjs browser annotate --browser BRW... --tab TAB... --body "检查登录按钮" --ref @e12
node bin/matrix.mjs browser downloads --browser BRW... --json
node bin/matrix.mjs browser offline on --browser BRW...
node bin/matrix.mjs browser headers set "X-Debug: 1" "Authorization: Bearer ..." --browser BRW...
node bin/matrix.mjs browser headers clear --browser BRW...
node bin/matrix.mjs browser media --color-scheme dark --reduced-motion reduce --browser BRW...
node bin/matrix.mjs browser storage set --area local --key theme --value '{"dark":true}' --browser BRW...
node bin/matrix.mjs browser storage get --area local --key theme --browser BRW... --json
node bin/matrix.mjs browser storage clear --area session --browser BRW...
node bin/matrix.mjs browser device set --width 390 --height 844 --scale 2 --mobile --touch --browser BRW...
node bin/matrix.mjs browser device clear --browser BRW...
```

### `matrix plugin`（声明式插件工具链）

`matrix plugin` 是本机纯文件系统工具链（SPEC §8.3 P2），**不联网、不调用后端 API、不导入/执行任何插件文件**，也不修改真实 `dataDir` 或数据库。插件包是目录，根目录必须包含 `matrix-plugin.json`：

```json
{
  "id": "acme-review-kit",
  "name": "Acme Review Kit",
  "version": "1.2.3",
  "description": "声明式审查技能与 MCP 预设",
  "resources": {
    "skills": ["skills/diff-review/SKILL.md"],
    "mcpServers": ["mcp/api-docs.json"],
    "workflows": ["workflows/review.json"],
    "permissions": ["skills:install", "mcp:preset", "workflows:install"]
  }
}
```

校验规则（严格模式）：

- `id`：小写字母/数字开头与结尾，可含 `. _ -`，最长 64，不能含 `..`；`version`：semver（如 `1.2.3`）；`name` 1–100 字符、`description` 1–500 字符；未知字段、缺失字段与类型错误均拒绝。
- 仅允许声明式文件：根清单 `matrix-plugin.json`、Markdown（`.md`，技能需含一级标题 `# 标题`，可包含 `SKILL.md`/`README.md`）与 JSON（`.json`）。拒绝 `.js/.mjs/.cjs/.jsx/.ts/.tsx/.py/.sh/.bat/.cmd/.ps1/.exe/.dll/.so/.jar` 等可执行/脚本扩展名、未知扩展名、含 shebang（`#!`）文件、单文件超过 256 KiB（清单 64 KiB）、总大小超过 1 MiB、超过 100 个文件或超过 8 层目录。
- 任意位置（含目录联接）的符号链接均拒绝；资源路径必须是插件目录内的相对路径，禁止绝对路径、盘符/冒号、空段、`.`、`..` 与重复路径；引用资源必须存在且类型匹配（技能 `.md`、MCP 预设/工作流 `.json`）。
- MCP 预设 JSON 仅允许 `key/name/description/transport(http|sse)/url/enabled/requiresSetup`，`url` 仅允许 http/https 且不能内嵌用户名/口令，`enabled` 不能为 `true`；拒绝 `command/args/env` 等 stdio 可执行字段。工作流 JSON 仅允许 `key/name/description/steps`，步骤为非空文本数组。
- `permissions` 不允许暗示代码执行能力的 `fs/net/commands/browser/shell/exec/process/code` 前缀。
- 内容指纹：`sha256:` + 对所有普通文件按 POSIX 相对路径排序后的 `${path}:${size}:${fileSha256}` 列表（换行连接）计算 SHA-256；跨目录复制保持稳定，文件内容变化即改变。

子命令：

- `matrix plugin create <dir> [--template skill|mcp|bundle] [--force] [--json]`：生成脚手架。`skill` 生成 `matrix-plugin.json` + `skills/demo-skill/SKILL.md` + `README.md`；`mcp` 生成清单 + `mcp/example.json`（停用 HTTP MCP 预设）+ `README.md`；`bundle` 同时包含技能、MCP 预设、声明式工作流与清单。默认拒绝已存在且非空的目录（退出码 `1`，错误码 `PLUGIN_DIR_NOT_EMPTY`）；`--force` 仅写入/覆盖脚手架文件，不删除目录内其他文件。目标目录不存在时递归创建；不写任何可执行文件。
- `matrix plugin validate <dir> [--json]`：校验 manifest schema、路径、资源内容与可执行文件并输出内容指纹与每个文件的 SHA-256；校验失败退出码 `1`，错误码 `PLUGIN_INVALID`，JSON 错误 `details.issues[]` 含 `{code,path,message}`（如 `MANIFEST_SCHEMA`、`MANIFEST_MISSING`、`EXECUTABLE_FILE`、`EXECUTABLE_CONTENT`、`PATH_TRAVERSAL`、`SYMLINK_NOT_ALLOWED`、`RESOURCE_INVALID`、`UNSAFE_PERMISSION`）。人类输出逐条列出问题路径与原因。
- `matrix plugin inspect <dir> [--json]`：校验通过后输出插件元数据、将创建/引用的技能、MCP 预设、工作流、权限需求、文件列表与内容指纹。
- `matrix plugin test <dir> [--json]`：在 `os.tmpdir()` 下创建隔离临时 `dataDir`，dry-run 模拟 `validate → install → enable → uninstall → rollback`，校验每个文件哈希、启用状态写入/回读、卸载后无残留资源且源插件目录指纹未变化；临时目录结束时清理，不联网、不使用真实数据库/后端。失败时返回 `PLUGIN_INVALID`（校验问题）或 `PLUGIN_TEST_FAILED`（dry-run 步骤失败）。
- `matrix plugin dev <dir> [--once] [--json]`：`--once` 执行一次 validate + dry-run test（稳定退出码：通过 `0`，校验/测试失败 `1`，用法错误 `2`）；不带 `--once` 时进入 watch 模式，监听目录文件变化（递归 `fs.watch`，不可用时回退轮询）并在 150ms 防抖后重新 validate/test，`--json` 每次事件输出一行 JSON（`event:"plugin-dev"`、`type:"check"` 等）。watch 模式仅校验/隔离测试，**不会自动安装、启用或执行插件**，也不调用 operator-only 后端热重载 API；按 `Ctrl+C`（`SIGINT`）或 `SIGTERM` 干净关闭监听并退出 `0`。
- `<dir>` 也可通过 `--dir <dir>` 提供，但不能同时使用位置参数与 `--dir`。

```bash
# 创建并校验/检查脚手架（纯本地）
node bin/matrix.mjs plugin create ./my-plugin --template skill --json
node bin/matrix.mjs plugin validate ./my-plugin --json
node bin/matrix.mjs plugin inspect ./my-plugin --json
node bin/matrix.mjs plugin test ./my-plugin --json
node bin/matrix.mjs plugin dev ./my-plugin --once --json

# 监听变化持续校验与隔离 dry-run（Ctrl+C 停止；不启用、不执行插件）
node bin/matrix.mjs plugin dev ./my-plugin
```

退出码：`0` 成功；`1` 校验/测试失败、目录非空、目录不可读；`2` 用法错误（未知子命令/选项、非法 `--template`、缺少目录）。JSON 成功输出 `{ok:true,data}`，失败输出 `{ok:false,error:{code,message,details?}}` 到 stderr；`plugin test` / `plugin dev --once` 的异步或事件输出均不包含 Token 或网络请求。

## 能力边界与未实现能力

- **只读/最小对齐范围**：`automations` 与 `project-actions` 仅实现只读；`worktrees` 仅读取会话绑定/尝试或 SSH 主机工作树列表；`git` 仅只读 `status/diff/history`。不提供本地工作树创建/删除、Git 写操作、自动化写入或审批代批伪造。第六阶段能力均不在 CLI 子命令范围：Forge（`gh`/`glab` 检测、Issue/Checks 只读、显式确认后创建 PR/MR 与回退链接）、QuickSwitch 全局搜索与导航、SSH 远程项目/工作树任务运行（含流式输出、取消与退出状态）以及桌面端 remote 项目登记/校验/修改/删除、只读 Git 远端卡与交接包 compare/PR 链接仅在桌面工作台提供；CLI 也不执行本地任务调度、push、合并或创建 PR/MR、联网探测。第七阶段已新增 `session-permission` 与 `tool-approvals` 命令（支持查看/设置会话权限、查看/设置全局默认权限、列出/批准/拒绝 AI 工具审批）；CLI 不暴露本地工具网关桥（`/api/v1/studio/tool-bridge/:token/tools|call`），`chat` 也不内联权限或审批选项。所有写操作仅 operator 可调用，受限 agent token 返回 `403`；`full_access` 可通过 `session-permission` 显式设置并会显示高风险警告。
- **声明式插件工具链边界**：`matrix plugin create/validate/inspect/test/dev` 仅操作本地声明式插件目录（`matrix-plugin.json` + Markdown/JSON），拒绝可执行文件、shebang、符号链接与越界路径，不下载/不联网/不执行任何插件代码、不修改真实 `dataDir` 或数据库；`plugin test` 只在 `os.tmpdir()` 临时隔离目录中模拟安装/启用/卸载/回滚；`plugin dev` watch 模式只重复本地 validate/test，不自动启用插件、也不调用后端 operator-only 热重载 API（无后端热重载副作用）。未来代码插件（fs/net/commands/browser 权限清单、独立 worker/沙箱、`--approve` 权限提升确认等）不在本阶段与 CLI 范围。
- **审批**：`approvals decide` 只能处理服务端存在的审批；`approvals authorize` 必须拿到会话投影中的真实方案摘要，或由调用方显式提供 `--digest`；不会绕过计划依赖/契约校验。
- **流式**：不使用直连 SSE，而是轮询会话投影（默认 250ms）并按回答正文增量打印；`--timeout` 防止无限等待。会话生成失败会显示服务端真实错误并返回非 0。
- **目标解析**：默认 `chat` 目标为目录中的 `model:mdl-chat`（若不存在则取首个支持 reply 的目标）；`task` 必须提供 `--engine` 或 `--target`。目录中没有的目标会明确报错，不会伪造目标或回退到云模型。
- **鉴权**：CLI 不读取/改写后端数据文件，不绕过 `RELAY_AUTH_TOKEN`；缺少或无效 Token 时直接透传 `401/403` 并退出 `1`。
- **版本**：控制面没有独立 `/version` 路由；`status` 报告 CLI 版本与 Studio `protocol`/`catalogRevision`。
- **测试**：`tests/cli/cli.test.mjs` 使用 `node:test` 与本地临时 HTTP mock，覆盖帮助/参数/退出码、Token 与路径脱敏、`status`、`projects`、`chat` 提交/等待/流式/失败/超时、`task`、`approvals`、`session-permission`（会话/全局默认查看与设置、幂等键、403）、`tool-approvals`（列表、批准/拒绝、全局与会话路由、`--reason` 校验、脱敏、403）、`worktrees`/`git`、`automations`、`project-actions`（CLI 共 18 项）；`tests/cli/portable-cli.test.mjs` 使用临时便携目录与本地 mock 验证独立 staged CLI、`matrix.cmd` 及内置 Node 运行；均不访问真实云模型或真实 `4080` 服务。

## 开发与验证

```bash
# 只运行 CLI 测试（本地 mock，无需启动后端）
npm run test:cli

# 等价的 Node 命令
node --test "tests/cli/*.test.mjs"
```

打包时的暂存与便携包生成由 `scripts/prepare-desktop.mjs` 与 `scripts/package-portable-desktop.mjs` 完成（共享布局与 `matrix.cmd` 生成逻辑在 `scripts/portable-cli-layout.mjs`）；关联测试见 `tests/cli/portable-cli.test.mjs`。本轮重建前的旧版 RC2（`release-0.2.0-rc2` 旧包）未包含内置 CLI、第六阶段桌面能力或第七阶段能力；2026-12-26 已用当前源码重新打包 `release-0.2.0-rc2`，最新 RC2 已包含内置 `relay/cli`、`matrix.cmd`、第六/七阶段能力及最新会话页/设置页优化。历史包 `agent-ide-09` 不含第七阶段，`agent-ide-10` 含第七阶段初版但不含 `session-permission`/`tool-approvals` 命令、全局默认设置、全局待审批面板与自定义 HTTP 工具调用；`agent-ide-11` 已包含上述第七阶段能力与自定义 Chat Completions 工具调用，但不含 `openai-responses` 双协议支持；`agent-ide-12` 已包含双协议与第七阶段完整能力及现有 CLI 内建，但不含桌面多模态增强；`agent-ide-13` 已包含当前 CLI 与桌面多模态增强；`agent-ide-14` 已包含「从 Orca 导入」；`agent-ide-15` 已包含插件市场、真实 MCP 客户端与 IDE 测试/调试链路；`agent-ide-16` 已包含 IDE 内嵌 Node Inspector 调试面板、扩展 Orca 迁移、OpenCode v2 工程引擎与自动化真实预检；`agent-ide-17` 包含外部 LSP、空间独立 worktree/fork、目标驱动真实执行、自动化重试/失败事件、Orca 迁移向导、MCP 会话池/资源与提示词、OpenCode 真实任务 stdin 修复与可选签名管线（历史哈希见发布与校验文档）；`agent-ide-18` 为当时最新已构建的历史便携包，额外包含 Java LSP（`jdtls`）、真实 LSP 服务器兼容修复、自定义 RRULE 自动化与前端 SSE 刷新（本轮未新增 CLI 命令；发布校验哈希见发布与校验文档）；旧版 `RC2` 与历史 `agent-ide-09`/`agent-ide-10`/`agent-ide-11` 不会自动获得这些能力；最新重建的 RC2 已包含上述当前 CLI 与能力。
