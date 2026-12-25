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
  agents installed|models|profiles|launch|list|show|read|send|wait|stop|close|search
  fleet [--since 7d] [--project <id>] [--state <s>] [--agent <id>] [--filter <文本>]
  collab run|send|ask|reply|inbox|check|task|dispatch|worker|gate ...
  browser tabs|snapshot|click|fill|navigate|screenshot|eval|records|annotate|downloads|offline|headers|media|storage|device ...
  plugin create|validate|inspect|test|dev <dir> ...   （声明式插件工具链，不执行代码/不联网）

退出码:
  0 成功 · 1 API/任务失败 · 2 用法错误 · 3 连接失败 · 130 用户取消

说明:
  - 仅调用现有 REST API，不绕过鉴权，不伪造数据。
  - 输出中的 Token 与绝对敏感路径会被脱敏；--json 错误输出到 stderr。
  - Agent 会话模式：同时存在 MATRIX_AGENT_SESSION_ID 与 MATRIX_AGENT_TOKEN 且未显式传 --token 时，
    使用 MATRIX_AGENT_TOKEN 作为 Bearer、MATRIX_STUDIO_URL（若设置）作为控制面地址，
    collab/browser 自动改走 /studio/agent-control/*；不会打印任何原始 Token。
  - collab 缺省 Run 优先取 --run，其次环境变量 MATRIX_COLLAB_RUN_ID；Agent 模式缺省取当前会话绑定的 Run。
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

  agents: `matrix agents installed [--refresh] [--include-disabled] [--json]
matrix agents models --agent <agentId> [--json]
matrix agents profiles list [--agent <agentId>] [--json]
matrix agents profiles create --agent <agentId> --label <标签> [--home-mode default|isolated]
       [--home-path <绝对路径>] [--env-refs A,B] [--credential-ref <引用名>] [--default] [--json]
matrix agents profiles set-default <profileId> [--json]
matrix agents profiles rm <profileId> [--json]
matrix agents launch --agent <agentId> --project <projectId> [--space <spaceId>]
       [--worktree <路径>] [--mode chat|terminal] [--model <id>] [--effort low|medium|high]
       [--prompt <文本>] [--title <文本>] [--profile <profileId>]
       [--worktree-mode reuse|new] [--dedicated-worktree] [--branch <名>] [--base-ref <引用>] [--json]
matrix agents list [--space <spaceId>] [--worktree <路径>] [--state <s>] [--project <id>]
       [--agent <agentId>] [--run <runId>] [--q <文本>] [--limit N] [--cursor C] [--json]
matrix agents show <sessionId> [--json]
matrix agents read <sessionId> [--after <seq>] [--limit N] [--json]
matrix agents send <sessionId> --body <文本> [--client-id <id>] [--timing auto|after_turn|steer]
       [--wait] [--timeout <ms>] [--json]
matrix agents wait <sessionId> --until idle|exit [--timeout <ms>] [--json]
matrix agents stop <sessionId> [--json]
matrix agents close <sessionId> [--json]
matrix agents search <query> [--json]

REST 路径:
  GET/POST /studio/agent-runtimes*、/studio/agent-profiles*
  GET/POST /studio/agent-sessions、GET /:sid、GET /:sid/events、POST /:sid/messages、
  POST /:sid/actions、DELETE /:sid、GET /studio/agent-sessions/search
说明:
  - launch 创建 Agent Session，返回 sessionId/state/worktreePath/agentId/mode 等字段。
  - send --wait 轮询会话直到 idle 或超时（--timeout 毫秒，默认沿用全局超时）；
    输出 applied=true 或报 WAIT_TIMEOUT。
  - wait --until idle 等待 idle；--until exit 等待 exited/failed/stopped/unknown。
  - 所有写请求携带新生成的 Idempotency-Key；消息正文上限 40000 字符。`,

  fleet: `matrix fleet [--since 30m|12h|7d] [--project <projectId>] [--state <状态>]
       [--agent <agentId>] [--limit N] [--include-archived]
       [--filter <文本>] [--needs-attention] [--json]

调用 GET /studio/fleet，返回跨工作区实时摘要：
  {generatedAt, workspaces:[{id,name,kind,updatedAt,repos,agents,browsers,collabRuns}], totals}
人类输出为工作区/仓库/Agent 摘要表并优先标记需关注项；--json 输出稳定结构。
--filter 与 --needs-attention 在本地筛选返回结果。`,

  collab: `matrix collab run create --space <spaceId> --title <文本> [--goal <文本>]
       [--coordinator <agentId>] [--mode chat|terminal] [--model <id>]
       [--effort low|medium|high] [--worktree-mode new|dedicated|reuse] [--json]
matrix collab run current [--run <runId>] [--json]
matrix collab run list [--space <id>] [--state <s>] [--limit N] [--cursor C] [--json]
matrix collab run show [<runId>] [--run <runId>] [--json]
matrix collab run use <runId> [--json]
matrix collab run close [<runId>] [--run <runId>] [--force] [--json]

matrix collab send --to <sessionId|@coordinator|@broadcast> --kind <ask|handoff|escalate|info|result>
       --body <文本> [--task <taskId>] [--reply-to <msgId>] [--client-id <id>]
       [--no-deliver] [--wait] [--timeout <ms>] [--json]
matrix collab ask --body <文本> [--task <taskId>] [--client-id <id>] [--json]
matrix collab reply <messageId> --body <文本> [--client-id <id>] [--json]
matrix collab inbox [--unread] [--after <cursor>] [--wait <sec>] [--json]
matrix collab check [--json]

matrix collab task create --title <文本> [--description <文本>] [--parent <taskId>]
       [--priority <n>] [--labels a,b] [--assignee <sessionId>] [--json]
matrix collab task list [--state <s>] [--assignee <sessionId>] [--json]
matrix collab task show <taskId> [--json]
matrix collab task update <taskId> [--state <s>] [--title <文本>] [--description <文本>]
       [--priority <n>] [--labels a,b] [--assignee <sessionId>] [--json]

matrix collab dispatch <taskId> --to <sessionId> [--prompt <文本>] [--json]
matrix collab dispatch <taskId> --new --agent <agentId> [--mode chat|terminal]
       [--model <m>] [--effort low|medium|high] [--project <projectId>]
       [--profile <profileId>] [--worktree-mode dedicated|new|reuse] [--prompt <文本>] [--json]
matrix collab dispatch list [--run <runId>] [--json]
matrix collab dispatch show <dispatchId> [--json]
matrix collab dispatch stop|abandon|release <dispatchId> [--json]

matrix collab worker list [--run <runId>] [--json]
matrix collab worker show <sessionId> [--json]
matrix collab worker read <sessionId> [--after <seq>] [--limit N] [--json]
matrix collab worker stop <sessionId> [--json]
matrix collab worker keep-open <sessionId> [--json]
matrix collab worker release <sessionId> [--json]

matrix collab gate create --title <文本> [--description <文本>] [--task <taskId>]
       [--options a,b] [--json]
matrix collab gate list [--state open|resolved|canceled] [--json]
matrix collab gate resolve <gateId> --resolution <文本> [--note <文本>] [--json]

Run 选择：
  - 优先 <runId> 位置参数，其次 --run <runId>，再次环境变量 MATRIX_COLLAB_RUN_ID。
  - 人类输出为简洁表格/摘要；--json 输出稳定结构。
模式与路由：
  - Operator 模式（默认）：走 /studio/collab/*（写操作均带 Idempotency-Key）。
  - Agent 模式：同时设置 MATRIX_AGENT_SESSION_ID 与 MATRIX_AGENT_TOKEN 且未显式传 --token 时，
    Authorization 使用 MATRIX_AGENT_TOKEN，base URL 使用 MATRIX_STUDIO_URL（若设置），
    inbox/send/reply/ask/task/dispatch/gate/run current/show/check 走 /studio/agent-control/collab/*；
    run create/close、dispatch stop/abandon/release、worker stop/keep-open/release/read 仅 operator 可用。
  - run use 只输出当前 Run 上下文 JSON（含 MATRIX_COLLAB_RUN_ID），不修改全局配置。
  - send --wait 对定向会话等待其 idle 后返回 applied，并支持 --timeout 毫秒；超时报 WAIT_TIMEOUT。`,

  browser: `matrix browser tabs [--browser <browserId>] [--json]
matrix browser snapshot [--browser <id>] [--tab <tabId>] [--depth N] [--max-nodes N] [--json]
matrix browser click [--browser <id>] (--ref <@eN> | --selector <css> | --x <n> --y <n>) [--json]
matrix browser fill [--browser <id>] (--ref <@eN> | --selector <css>) --value <文本> [--json]
matrix browser navigate [--browser <id>] --url <url> [--json]
matrix browser screenshot [--browser <id>] [--tab <tabId>] [--out <文件路径>] [--json]
matrix browser eval [--browser <id>] --expression <js> [--await-promise] [--json]
matrix browser records [--browser <id>] [--kind all|console|network] [--after N] [--limit N] [--json]
matrix browser annotate [--browser <id>] [--tab <tabId>] --body <文本> [--ref <@eN>] [--url <url>] [--json]
matrix browser downloads [--browser <id>] [--json]
matrix browser offline on|off [--browser <id>] [--json]
matrix browser headers set <name:value>... [--browser <id>] [--json]
matrix browser headers clear [--browser <id>] [--json]
matrix browser media [--color-scheme dark|light|no-preference] [--reduced-motion reduce|no-preference] [--browser <id>] [--json]
matrix browser storage get|set|clear --area local|session --key <k> [--value <v>] [--browser <id>] [--json]
matrix browser device set --width <n> --height <n> [--scale <n>] [--mobile] [--touch] [--user-agent <ua>] [--browser <id>] [--json]
matrix browser device clear [--browser <id>] [--json]

浏览器选择：
  - --browser <browserId>，其次环境变量 MATRIX_BROWSER_ID；Agent 模式缺省取 /studio/agent-control/browser
    返回的首个 open 浏览器。
路由：
  - Operator：GET/POST /studio/browsers/:bid/*（snapshot/records/downloads/screenshot/actions/tabs/:tabId/annotations）。
  - Agent：/studio/agent-control/browser/*（同一工作区校验由服务端执行）。
  - screenshot 带 --out 时保存二进制到文件（--json 仅输出元数据）；不带 --out 且 --json 时输出 base64，
    否则直接向 stdout 输出二进制。写操作（actions/annotations）带 Idempotency-Key。
P1 动作（PATCH/新增子命令，全部 POST .../actions 并生成新的 Idempotency-Key）：
  - downloads：GET .../downloads（只读，不打开/复制下载文件）。
  - offline on|off：action=setOffline {offline}。
  - headers set k:v ...：action=setHeaders {headers}（整体替换本会话附加请求头，最多 50 个）；
    headers clear：action=setHeaders {headers:{}}。人类输出只显示头名称，不打印值。
  - media：action=setMedia {colorScheme?,reducedMotion?}，至少提供一个枚举选项。
  - storage get|set|clear --area local|session --key <k> [--value <v>]：
    action=storageLocalGet/Set/Clear 或 storageSessionGet/Set/Clear；set 的 --value 先尝试
    JSON.parse，失败则按原始字符串发送；clear 清空整个区域（忽略 --key）。
  - device set：action=setDevice {width,height,deviceScaleFactor?,isMobile?,hasTouch?,userAgent?}；
    --mobile/--touch 可写 --mobile=false 显式关闭。
  - device clear：读取当前浏览器 viewport（GET .../browsers/:bid），发送 setDevice
    {width,height,deviceScaleFactor:1,isMobile:false,hasTouch:false,userAgent:""} 重置设备模拟。`,

  plugin: `matrix plugin create <dir> [--template skill|mcp|bundle] [--force] [--json]
matrix plugin validate <dir> [--json]
matrix plugin inspect <dir> [--json]
matrix plugin test <dir> [--json]
matrix plugin dev <dir> [--once] [--json]

声明式插件工具链（SPEC §8.3 P2）：纯本地校验/隔离 dry-run，不联网、不导入或执行任何插件文件。
插件包为目录，包含 matrix-plugin.json：
  {id, name, version, description, resources:{skills?, mcpServers?, workflows?, permissions?}}
  - id：小写字母/数字开头结尾（可含 . _ -，最长 64，禁止 ..）；version 为 semver。
  - 资源仅允许声明式文件：Markdown（技能/SKILL.md、README.md）与 JSON（MCP HTTP/SSE 预设、
    声明式工作流、清单）。拒绝 .js/.mjs/.cjs/.ts/.tsx/.py/.sh/.bat/.cmd/.exe/.dll 等可执行/脚本
    文件、shebang（#!）、未知扩展名、任何符号链接/目录联接、越界/绝对/.. 资源路径与重复/缺失资源。
  - MCP 预设仅允许 key/name/description/transport(http|sse)/url/enabled(false)/requiresSetup，
    禁止 command/args/env/stdio；工作流仅允许 key/name/description/steps 文本步骤。
  - permissions 不允许 fs/net/commands/browser/shell/exec 等代码执行能力。
  - 内容指纹：sha256 over 按路径排序的 "path:size:sha256" 列表（稳定且跨目录复制一致）。

子命令：
  - create：生成脚手架（skill：SKILL.md；mcp：MCP 预设 JSON；bundle：技能+MCP+工作流+README），
    默认拒绝非空目录；--force 仅覆盖/写入脚手架文件，不删除目录内其他文件。
  - validate：严格 schema/路径/资源/可执行内容校验并输出内容指纹与文件哈希。
  - inspect：输出资源列表（技能/MCP 预设/工作流）、权限需求、文件与内容指纹。
  - test：在 os.tmpdir() 临时隔离 dataDir 中模拟 install → enable → uninstall → rollback，
    校验无残留资源且源插件指纹未变化（无网络、无真实数据库）。
  - dev --once：执行一次 validate + dry-run test（稳定退出码 0/1）。
    dev 无 --once：监听目录变化并重复 validate/test（--json 输出逐行事件）；仅校验不启用/不执行插件，
    不调用后端 API；Ctrl+C（SIGINT）干净停止。
  - <dir> 也可通过 --dir <dir> 提供，二者只能选其一。
退出码：0 成功；1 校验/测试失败或目录非空；2 用法错误（非法模板/缺少参数/未知选项）。
校验失败 JSON 错误码为 PLUGIN_INVALID（details.issues 含 code/path/message），dry-run 失败为
PLUGIN_TEST_FAILED；创建到非空目录为 PLUGIN_DIR_NOT_EMPTY。`,
}

export function helpFor(topic) {
  if (topic && COMMAND_HELP[topic]) {
    return `${COMMAND_HELP[topic]}\n\n全局选项: --base-url <url> --token <token> --json --timeout <秒> -h/--help -V/--version\n`
  }
  return GENERAL_HELP
}
