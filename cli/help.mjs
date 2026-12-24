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
}

export function helpFor(topic) {
  if (topic && COMMAND_HELP[topic]) {
    return `${COMMAND_HELP[topic]}\n\n全局选项: --base-url <url> --token <token> --json --timeout <秒> -h/--help -V/--version\n`
  }
  return GENERAL_HELP
}
