# Matrix Studio CLI（`matrix`）中文说明

`matrix` 是 Agent IDE 当前阶段的最小 CLI 对齐实现：零新增依赖、Node 24+ ESM，只通过现有 Matrix 控制面 REST API 工作，不绕过鉴权、不伪造数据、不调用真实云模型。用于供给脚本、Agent 与 CI 快速查询状态、管理项目、发起 Studio 对话/任务、处理审批与只读检查 Git/工作树/自动化。

> **第六阶段 CLI 范围**：未新增 CLI 命令或选项。Forge（系统 `gh`/`glab` 检测、只读 Issue/Checks、显式确认后创建 PR/MR 及回退链接）、本地并行工作树列表/创建/受控删除与终端选定工作树、QuickSwitch 全局搜索/导航、SSH 远程项目/工作树任务运行（`pi`/`dsh`/`opencode`/`git`/`shell` 白名单、流式输出、取消、退出状态）均为桌面工作台/现有 HTTP API 能力，不在 `matrix` 子命令范围。
>
> **第七阶段 CLI 范围**：同样未新增任何 CLI 命令或选项。会话级权限（`PATCH /api/v1/studio/conversations/:id/session-permission`）、AI 会话工具调用时间线与审批决定（`POST /api/v1/studio/conversations/:id/tool-calls/:callId/decision`）以及本地工具网关桥（`/api/v1/studio/tool-bridge/:token/tools|call`）仅通过桌面工作台/现有 REST API 提供，不在 `matrix` 子命令范围；`matrix` 不能修改会话权限，也不能批准或拒绝 AI 工具调用。只有 OpenCode Go 会话实际调用这些工具，演示/HTTP 文本模型与 PI/DSH 工程任务流程不变。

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
- `matrix.cmd` 与内置 Node 只运行下述现有子命令；第六阶段新增的 Forge、本地工作树写入、QuickSwitch 全局搜索/导航与 SSH 远程任务运行，以及第七阶段新增的会话权限与 AI 会话工具调用/审批都没有对应 CLI 命令。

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
> 第七阶段说明：通过 CLI 新建的会话首条输入固定按 `ask` 执行；`chat` 不提供修改会话权限或处理 AI 工具调用审批的选项，需在桌面工作台或调用对应 REST API 完成（仅 operator 可操作，OpenCode Go 会话才会实际调用工具）。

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

## 能力边界与未实现能力

- **只读/最小对齐范围**：`automations` 与 `project-actions` 仅实现只读；`worktrees` 仅读取会话绑定/尝试或 SSH 主机工作树列表；`git` 仅只读 `status/diff/history`。不提供本地工作树创建/删除、Git 写操作、自动化写入或审批代批伪造。第六阶段能力均不在 CLI 子命令范围：Forge（`gh`/`glab` 检测、Issue/Checks 只读、显式确认后创建 PR/MR 与回退链接）、QuickSwitch 全局搜索与导航、SSH 远程项目/工作树任务运行（含流式输出、取消与退出状态）以及桌面端 remote 项目登记/校验/修改/删除、只读 Git 远端卡与交接包 compare/PR 链接仅在桌面工作台提供；CLI 也不执行本地任务调度、push、合并或创建 PR/MR、联网探测。第七阶段同样没有新增 CLI 命令：会话级权限切换、AI 会话工具调用与“等待批准”决定仅在桌面工作台/REST API 提供，CLI 不暴露会话权限或工具审批入口，也不提供 `full_access` 开关。
- **审批**：`approvals decide` 只能处理服务端存在的审批；`approvals authorize` 必须拿到会话投影中的真实方案摘要，或由调用方显式提供 `--digest`；不会绕过计划依赖/契约校验。
- **流式**：不使用直连 SSE，而是轮询会话投影（默认 250ms）并按回答正文增量打印；`--timeout` 防止无限等待。会话生成失败会显示服务端真实错误并返回非 0。
- **目标解析**：默认 `chat` 目标为目录中的 `model:mdl-chat`（若不存在则取首个支持 reply 的目标）；`task` 必须提供 `--engine` 或 `--target`。目录中没有的目标会明确报错，不会伪造目标或回退到云模型。
- **鉴权**：CLI 不读取/改写后端数据文件，不绕过 `RELAY_AUTH_TOKEN`；缺少或无效 Token 时直接透传 `401/403` 并退出 `1`。
- **版本**：控制面没有独立 `/version` 路由；`status` 报告 CLI 版本与 Studio `protocol`/`catalogRevision`。
- **测试**：`tests/cli/cli.test.mjs` 使用 `node:test` 与本地临时 HTTP mock，覆盖帮助/参数/退出码、Token 与路径脱敏、`status`、`projects`、`chat` 提交/等待/流式/失败/超时、`task`、`approvals`、`worktrees`/`git`、`automations`、`project-actions`；`tests/cli/portable-cli.test.mjs` 使用临时便携目录与本地 mock 验证独立 staged CLI、`matrix.cmd` 及内置 Node 运行；均不访问真实云模型或真实 `4080` 服务。

## 开发与验证

```bash
# 只运行 CLI 测试（本地 mock，无需启动后端）
npm run test:cli

# 等价的 Node 命令
node --test "tests/cli/*.test.mjs"
```

打包时的暂存与便携包生成由 `scripts/prepare-desktop.mjs` 与 `scripts/package-portable-desktop.mjs` 完成（共享布局与 `matrix.cmd` 生成逻辑在 `scripts/portable-cli-layout.mjs`）；关联测试见 `tests/cli/portable-cli.test.mjs`。已存在的旧构建产物（如 `release-0.2.0-rc2`）未包含内置 CLI、第六阶段桌面能力或第七阶段会话权限/AI 会话工具调用，需重新执行准备与打包；当前源码的第七阶段能力不会自动进入历史 `RC2`/`agent-ide-09` 等便携包。
