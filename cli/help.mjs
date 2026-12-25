const GENERAL_HELP = `matrix — Matrix Agent 控制面 CLI（Agent IDE 最小对齐）

用法:
  matrix [全局选项] <命令> [选项]
  matrix --help
  matrix --version

全局选项:
  --base-url <url>   控制面地址（默认 env MATRIX_API_BASE 或 http://127.0.0.1:4080）
  --token <token>    Bearer Token（默认 env MATRIX_API_TOKEN / RELAY_AUTH_TOKEN；不会打印）
  --json             输出稳定机器可读 JSON 结果
  --timeout <秒>     请求与等待超时（默认 60）
  -h, --help         显示帮助
  -V, --version      显示版本

命令:
  status                                  健康 + Studio 能力/版本
  projects list                           列出项目
  projects add --path <p> --code <c> [--name <n>] [--options <json>]
  conversations list [--limit N] [--state S] [--project ID] [--q 文本]
  conversations show <id>                 查看会话投影
  chat [--conversation <id>] --body <文本|stdin>
       [--target <kind:id[@version]> | --model <id>] [--reasoning low|medium|high]
  task --project <id> --engine <pi|dsh|opencode> --intent <auto|inspect|plan>
       --body <文本|stdin> [--conversation <id>] [--target <...>] [--model <id>]
  approvals list [--state pending|resolved|all] [--mission <id>]
  approvals show <id>
  approvals decide <id> --decision approved|rejected [--note <文本>]
  approvals authorize --conversation <id> [--plan-id <id>] [--digest <摘要>] [--revision <n>]
  approvals resolve --conversation <id> --kind case|message|decision|approval
       --target <targetId> --resolution <文本> [--decision <标签>] [--revision <n>]
  worktrees --conversation <id> | --ssh-host <hostId> [--root <r>] [--path <p>]
  git status|diff|history --conversation <id> [--project <id>] [--worktree <id>]
  automations list [--limit N] [--cursor C]   （只读）
  project-actions read --conversation <id> --action <actionId>  （只读）
  session-permission show --conversation <id>
  session-permission set --conversation <id> --mode ask|accept_edits|approve_for_me|full_access
  session-permission default show|set [--mode <mode>]   （全局默认仅影响新建会话）
  tool-approvals list
  tool-approvals approve|deny <callId> [--reason <文本>] [--conversation <id>]

退出码:
  0 成功 · 1 API/任务失败 · 2 用法错误 · 3 连接失败 · 130 用户取消

说明:
  - 仅调用现有 REST API，不绕过鉴权，不伪造数据。
  - 输出中的 Token 与绝对敏感路径会被脱敏；--json 错误输出到 stderr。
  - 详细文档见 docs/STUDIO_CLI.zh-CN.md。
`

const COMMAND_HELP = {
  status: `matrix status [--json]

调用 GET /api/v1/health 与 GET /api/v1/studio/capabilities，显示健康状态、
Studio 协议版本、目录版本与已启用能力。`,

  projects: `matrix projects list [--json]
matrix projects add --path <路径> --code <编码> [--name <名称>] [--options <JSON对象>] [--json]

调用 GET /api/v1/projects 与 POST /api/v1/projects。
--options 示例: '{"allowedHarnesses":["PI","DSH"],"worktreeRoot":"F:\\\\worktrees"}'。
输出会脱敏绝对路径。`,

  conversations: `matrix conversations list [--limit N] [--cursor C] [--state active|paused|archived|canceled] [--project <projectId>] [--q <文本>] [--json]
matrix conversations show <id> [--json]

调用 GET /api/v1/conversations 与 GET /api/v1/conversations/:id（Studio 投影）。`,

  chat: `matrix chat [--conversation <id>] --body <文本|stdin> [--target <kind:id[@version]> | --model <id>]
       [--reasoning low|medium|high] [--project <projectId>]... [--title <标题>] [--json] [--timeout <秒>]

创建 Studio 会话或续发 Studio reply（POST /api/v1/studio/conversations 或
POST /api/v1/studio/conversations/:id/inputs），轮询会话投影直到生成完成。
非 --json 模式会流式输出回答文本；--json 输出 receipt/generation/answer/usage。
生成失败或超时返回非 0，并显示真实错误。
默认目标为 Studio 目录中的 mdl-chat 模型目标。`,

  task: `matrix task --project <projectId>... --engine <pi|dsh|opencode> --intent <auto|inspect|plan>
       --body <文本|stdin> [--conversation <id>] [--target <kind:id[@version]> | --model <id>]
       [--reasoning low|medium|high] [--title <标题>] [--json]

提交 Studio task 输入（route=task）。不带 --conversation 时创建新会话，
带 --conversation 时先读取投影 revision 再提交输入。只提交并显示回执，不等待工程执行。`,

  approvals: `matrix approvals list [--state pending|resolved|all] [--mission <missionId>] [--json]
matrix approvals show <approvalId> [--json]
matrix approvals decide <approvalId> --decision approved|rejected [--note <文本>] [--json]
matrix approvals authorize --conversation <id> [--plan-id <id>] [--plan-version <n>] [--digest <摘要>] [--revision <n>] [--json]
matrix approvals resolve --conversation <id> --kind case|message|decision|approval --target <targetId> --resolution <文本> [--decision <标签>] [--revision <n>] [--json]

分别调用现有审批与计划授权接口：
  GET  /api/v1/approvals
  GET  /api/v1/approvals/:id
  POST /api/v1/approvals/:id/decide
  POST /api/v1/conversations/:id/actions  (action=authorize 或 action=decide)
authorize 默认从会话投影读取当前 plan.digest/planId/planVersion 与 conversation.revision。`,

  worktrees: `matrix worktrees --conversation <id> [--json]
matrix worktrees --ssh-host <hostId> [--root <路径>] [--path <相对路径>] [--json]

只读：
  --conversation: 读取会话投影中的 harness bindings 与 attempts 工作树信息。
  --ssh-host:     调用 GET /api/v1/studio/ssh-hosts/:hid/git/worktrees。
不创建或删除工作树；路径会脱敏。`,

  git: `matrix git status --conversation <id> [--project <projectId>] [--worktree <worktreeId>] [--json]
matrix git diff --conversation <id> [--project <projectId>] [--worktree <worktreeId>] [--path <相对路径>] [--json]
matrix git history --conversation <id> [--project <projectId>] [--worktree <worktreeId>] [--limit N] [--json]

只读调用 Studio Git 接口：
  GET /api/v1/studio/conversations/:id/git/status
  GET /api/v1/studio/conversations/:id/git/diff
  GET /api/v1/studio/conversations/:id/git/history
未提供 --project 时，若会话只有一个成员项目会自动使用它。`,

  automations: `matrix automations list [--limit N] [--cursor C] [--json]

只读调用 GET /api/v1/studio/automations。不提供创建、修改、运行或删除能力。`,

  'project-actions': `matrix project-actions read --conversation <id> --action <actionId> [--json]

只读调用 GET /api/v1/studio/conversations/:id/project-actions/:actionId。`,

  'session-permission': `matrix session-permission show --conversation <id> [--json]
matrix session-permission set --conversation <id> --mode ask|accept_edits|approve_for_me|full_access [--json]
matrix session-permission default show [--json]
matrix session-permission default set --mode <mode> [--json]
matrix session-permission default [--mode <mode>] [--json]   （无 --mode 等价 show，有 --mode 等价 set）

查看或修改会话权限模式与全局默认会话权限。仅对真实调用工具的模型生效
（例如 OpenCode Go 与自定义 HTTP 模型）。

模式说明:
  ask             询问批准：只读自动执行，修改、创建与执行前先询问你
  accept_edits    接受编辑：工作区文件编辑自动执行，创建、执行与删除前询问
  approve_for_me  替我批准：常规创建、编辑与执行自动完成，破坏性操作仍需确认
  full_access     完全访问：所有会话工具自动执行，不再逐次确认（高风险，请谨慎使用）

REST 路径:
  GET   /api/v1/conversations/:id                              读取会话投影 studio.sessionPermission
  PATCH /api/v1/studio/conversations/:id/session-permission    更新会话权限（Idempotency-Key，operator only）
  GET   /api/v1/studio/settings/session-permission             读取全局默认权限
  PATCH /api/v1/studio/settings/session-permission             更新全局默认权限（Idempotency-Key，operator only）

说明:
  - PATCH 接口仅 operator 可调用；权限不足时显示真实 API 错误。
  - 全局默认仅影响新建会话，已有会话保持各自权限。
  - 运行中的回复继续使用其冻结的 activeMode，新权限在下一轮（下一条消息）生效。
  - 旧会话缺失或为 null 的 sessionPermission 按默认 ask（询问批准）说明。
  - full_access 会跳过逐次确认并自动执行所有会话工具，存在高风险。`,

  'tool-approvals': `matrix tool-approvals list [--json]
matrix tool-approvals approve <callId> [--reason <文本>] [--conversation <id>] [--json]
matrix tool-approvals deny <callId> [--reason <文本>] [--conversation <id>] [--json]

列出并处理 AI 工具调用审批（与旧 approvals 命令分开）。适用于 OpenCode Go
与自定义 HTTP 模型真实调用工具时产生的待审批请求。

REST 路径:
  GET  /api/v1/studio/tool-approvals
  POST /api/v1/studio/tool-approvals/:callId/decision
  POST /api/v1/studio/conversations/:conversationId/tool-calls/:callId/decision

说明:
  - decision 由 approve/deny 子命令决定；决策接口需 Idempotency-Key，且仅 operator 可调用。
  - --reason 会去除首尾空白，最长 500 字符；空白内容不发送。
  - 未提供 --conversation 时走全局路由，由服务端按 callId 自动定位会话；
    提供 --conversation 时走会话级路由。
  - list 输出中的参数预览会单行截断与脱敏；错误、404/409 返回真实 API 消息与非 0 退出码。`,
}

export function helpFor(topic) {
  if (topic && COMMAND_HELP[topic]) {
    return `${COMMAND_HELP[topic]}\n\n全局选项: --base-url <url> --token <token> --json --timeout <秒> -h/--help -V/--version\n`
  }
  return GENERAL_HELP
}
