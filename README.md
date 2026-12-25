# Matrix Agent / Matrix Studio — 0.2.0 候选版用户指南

> **当前版本：0.2.0 候选版（面向试用开发者）**。完整说明见 [Matrix Studio 0.2.0 候选版用户指南](docs/STUDIO_RELEASE.zh-CN.md)。当前不是全功能正式版，暂不承诺代码签名、全部功能可用或所有引擎/供应商组合。
>
> **产品价值**：Matrix Studio（桌面程序名 Matrix Agent）是本地优先的多项目 AI 协作工作台——接入本机 Git 仓库，用真实模型对话，让 PI/DSH 先只读规划、经授权后在隔离 worktree 修改并留下完整文件证据；签收只冻结交付记录，不会替你合并或推送。

**3 步启动**

1. 将 Windows x64 便携 ZIP 解压到可写目录，双击 `Matrix Agent.exe`（需 WebView2 Runtime 与本机 Git，Node 与 `matrix` CLI 已内置；根目录 `matrix.cmd` 通过随包 Node 运行 CLI，未签名提示请按系统流程处理，不要绕过验证）。
2. 外部 CLI 不内置：普通对话配置本机 OpenCode Go 登录或自有 OpenAI 协议 HTTP 供应商（Chat Completions 或 Responses），工程任务安装并登录 PI/DSH；设置页会提示缺失引擎并提供 OpenCode Go 安装/登录/PATH 指引。OpenCode 不作为 Studio 本地工程引擎或 Agent 工程 harness 开放（只读隔离未验证，界面与 API 均拒绝将其标为可用工程能力）；OpenCode Go 与支持工具协议的自定义 HTTP 真实模型（`openai-compatible` / `openai-responses`）的普通对话支持会话级权限与 `studio_*` 会话工具调用（新会话默认询问批准且可在设置 → 会话权限 调整全局默认；演示 fixture 模型仍纯文本，PI/DSH 工程任务流程不变）；仅 SSH 远程任务面板的独立白名单包含 `opencode`，该面板未并入本地 Studio 任务调度器。
3. 新建会话显式选择真实模型或工程引擎后发送；或先登记本地 Git 项目再发起只读调研/小工程任务。

> 一个已实测的真实案例：PI 在本地 Git 小仓只读规划，经授权后在隔离 worktree 修复 `slugify` 并补齐测试，交付完整文件证据；返工新增常量与断言后再次签收，源仓 HEAD 和原始缺陷保持不变。
>
> 无免费内置真实模型；OpenCode Go 消耗本人账号额度，附件正文会发往云端；DSH 默认 `workspace-write` 但 Windows ACL 可能导致命令被拒且不会自动提权，详见 [DSH_RUNTIME.md](docs/DSH_RUNTIME.md)。工作台已接入真实 ConPTY/POSIX PTY 终端 + xterm、Monaco 工作区编辑器（文件树、多标签、冲突处理、TS/JSON/CSS 诊断/补全/转到定义/格式化）、基于系统 Edge/Chrome CDP 画布的内嵌浏览器（多标签、持久隔离 profile、元素摘录、Console/Network，仅按精确 origin 允许本地 dev server，拦截下载、4080、私网与元数据地址）以及系统 OpenSSH 的 SSH 工作台（严格 `known_hosts`、连接测试、远程终端/文件读写/Git worktree 增删查看/端口转发，不支持保存密码，管道模式非完整交互 PTY，SSH 工作树未接入本地任务调度执行代理）。对话支持 `@` 项目文件引用、`/` 命令与技能绑定、PNG/JPEG/WebP 图片粘贴拖拽上传与视觉模型纯图发送（Go 文本模型明确拒绝图片）、生成中排队编辑/暂停/继续、任务 steer 与 ArrowUp 召回、对话分支与编辑并重发（创建独立新会话，不修改原会话）；审批支持批准/拒绝 UI；Agent/Bot 档案请求答复写入真实 Studio 会话与回复轮次；自动化支持禁用、超时停止与删除活动运行保护；Diff 支持行内批注、Review 汇总与本地交接包（不自动推送或合并）；内嵌浏览器支持实时 screencast 画面与本地 dev 预览；OpenCode Go 支持 `low`/`medium`/`high` 推理强度并修复受控临时目录与 CLI TEMP 处理；第七阶段新增会话级权限、全局默认会话权限设置、跨会话待处理 AI 工具审批面板，以及 OpenCode Go 与支持工具调用的自定义 HTTP 真实模型（OpenAI Chat Completions 与 OpenAI Responses 双协议）的 AI 会话工具调用（默认询问批准，工具经批准后真实操作工作台；演示 fixture 模型仍保持纯文本）；当前源码的自定义 HTTP 供应商还支持 `openai-compatible` 与 `openai-responses` 双协议（设置 → 供应商可选，连接测试/探测/导入统一使用 `/models`，真实回复分别使用 `/chat/completions` 或 `/responses`）；桌面提供后台通知（含新出现的工具待审批提醒）、活动任务关闭保护与诊断。安全底座包含代理/operator 令牌分离、子进程环境过滤、日志脱敏与非回环强制 token。上述本地工具由能力位控制且仅供本地操作员使用，不是强权限沙箱；外部 MCP 服务器调用/同步、项目测试执行、空间独立 worktree/fork 与受管预检尚未开放（第七阶段的本地 `studio_*` 工具桥不等同于外部 MCP 支持），预演不自动执行，升级前需备份完整 `data/`。

**第七阶段能力（已包含在历史便携包 `agent-ide-11`；当前源码继续新增自定义 HTTP 供应商双协议与 OpenAI Responses 支持，将进入下一便携包 `agent-ide-12`）**

- **会话级权限与全局默认**：每个 Studio 会话单独保存权限模式（`studio_session_permissions`）。新增全局默认 `default_session_permission`（SQLite `studio_settings`，初始默认 `ask`，不默认 `full_access`）与设置页「会话权限」分区（section key `permissions`，四张单选卡片：询问批准 / 接受编辑 / 替我批准 / 完全访问；点击即保存，显示“当前生效：…”与最后更新时间，失败显示错误并回滚选中项，`full_access` 显示高风险警示，支持键盘焦点可见与减少动效）。仅新建会话在创建时复制当前全局默认到自身权限行并用于首条输入冻结快照（`turn snapshot.sessionPermission`）；已有会话（包括缺少权限行的历史会话）保持各自模式或默认 `ask`，修改全局默认不会改写已有会话。底部输入区仍提供权限 chip 与菜单（新建草稿页不显示），支持「询问批准」（只读自动，编辑/创建/执行/破坏性需批准）、「接受编辑」（只读与工作区文件编辑自动）、「替我批准」（只读/编辑/创建/执行自动，破坏性需批准）、「完全访问」（全部会话工具自动执行，警示色与高风险标签）。生成中可切换，但仅对下一条消息生效；当前运行中的生成继续使用提交该回合时冻结的权限。已取消、归档、回放或只读会话禁用。该权限与 Agent 档案 `permission=read/ask/workspace` 不同，也不替代既有工程任务计划授权与只读隔离。
- **AI 会话工具调用（真实模型）**：固定 `DeepSeek V4.1 Flash` 的 OpenCode Go 会话通过隔离临时 OpenCode 配置启用本地 MCP stdio 桥（server 名 `studio`，模型看到 `studio_*` 工具，仅允许 `studio_*`，禁用内置 shell/edit/read 等其它工具）；临时配置只含环境变量占位符，每代一次性随机 loopback token 经受控环境变量注入，不向 CLI 传递 operator token。自定义 HTTP 供应商（`openai-compatible` 或 `openai-responses`）的真实（非 fixture）模型在支持对应协议的工具调用与流式响应时，也经同一本地工具网关执行 `studio_*` 工具：`openai-compatible` 由 `OpenAICompatibleReplyAdapter` 在工具模式下先 `GET ${toolSession.endpoint}/tools`（最多 62 个 `studio_*` function 工具，不带 Authorization），发送附带嵌套 `tools`（`{type:'function',function:{...}}`）、`tool_choice:'auto'` 与 `stream_options.include_usage:true` 的标准 Chat Completions 请求，解析流式分片与非流式 `tool_calls`，回填 assistant `tool_calls` 与 `role:'tool'` 消息；`openai-responses` 则请求 `POST <base>/responses`，使用 `instructions`、`input` 消息数组（`input_text`/`output_text`/`input_image`）与配置推理强度时的 `reasoning:{effort:'low'|'medium'|'high'}`，工具模式下发送扁平 `tools`（`{type:'function',name:'studio_*',description,parameters}`）与 `tool_choice:'auto'`，解析 `function_call` 项（含流式分片 `response.function_call_arguments.delta/done`），下一轮回放 `{type:'function_call',call_id,name,arguments}` 与 `{type:'function_call_output',call_id,output}`；两种协议都顺序经 `POST ${endpoint}/call`（去除 `studio_` 前缀）执行多个调用。每代最多 12 轮 LLM / 32 次工具调用（超限抛不可重试 `PROVIDER_TOOL_LOOP_LIMIT`），默认工具循环总超时 15 分钟（或供应商显式配置的请求超时），取消/超时中止上游并取消未决审批，跨轮累计 usage（Responses 从 `response.completed` 读取 `input_tokens`/`output_tokens`/`input_tokens_details.cached_tokens`），工具结果文本截断至 48000 字符、累计回复文本上限 4 MiB；未知工具返回 `[TOOL_NOT_AVAILABLE]`、非法参数返回 `[TOOL_ARGUMENT_INVALID]`，桥错误脱敏为 `TOOL_BRIDGE_UNAVAILABLE` / `TOOL_BRIDGE_ERROR`，Responses 流内 `response.failed`/错误脱敏为 `PROVIDER_STREAM_ERROR`（均不泄露 endpoint/token/参数/上游响应体）。Worker 对任意非 fixture 文本模型在存在工具运行时创建每代工具会话；fixture/演示模型不创建会话、保持纯文本；生产默认 HTTP 网关会探测 loopback `/tools` 可达性，不可达则跳过工具会话；PI/DSH 工程任务继续走原有只读规划→人工授权→隔离 worktree 流程，不使用该网关。自定义 HTTP 模型仍需按快速上手配置 `env:MATRIX_STUDIO_KEY_<NAME>` 与 `MATRIX_STUDIO_URL_<NAME>` 凭据注入，上游必须支持所选协议的对应工具调用（Chat Completions 嵌套 `tools` / `tool_calls` / `role:tool` 或 Responses 扁平 `tools` / `function_call` / `function_call_output`）与流式响应；两种协议都使用 `GET <base>/models` 做连接测试/探测/导入（不调用 `/chat/completions` 或 `/responses`），实际回复才调用对应端点。真实模型路径已在本机自定义供应商 baseURL `http://127.0.0.1:3425/v1`、模型 `opencode-go/deepseek-v4.1-flash`（OpenCode Go 的 DeepSeek V4.1 Flash 经本地代理）与用户本机配置经环境变量注入的密钥（密钥未存入仓库）下，对 `openai-compatible` 与 `openai-responses` 分别完成真实适配器流式文本+usage 校验与 Studio API 全流程验证（创建供应商、`/models` 测试、探测、导入模型、需审批的 `create_space` 批准后真实创建并在回复中引用结果、`full_access` 自动执行 `run_command` 并核验真实 stdout 标记）；该验证仅针对此本机环境与模型，不是对所有云厂商或第三方网关的通用兼容承诺。
- **真实操作、时间线与审批**：62 个会话工具覆盖概览/搜索/项目/目标/空间、会话创建与关联、工作区文件读写/搜索/重命名/删除（覆盖已有文件校验 `expectedSha256`）、Git 只读与受控写操作（stage/unstage/commit/create_branch/switch_branch/switch_tree，不含任意 reset/discard）、受控本地 worktree 创建/删除、`run_command`（仅成员项目根或受控 worktree，固定 shell 白名单、超时、输出上限、终止进程树与脱敏）、交互终端、Workflow/Automation、Browser（沿用 URL/SSRF 策略，不返回截图 base64）、SSH（真实系统 OpenSSH）与 Forge（创建 PR/MR 在会话权限门放行后由执行器显式传 `confirm:true`，不自动 push）。所有真实操作都走现有 Studio REST 路由/SQLite/子进程/CLI，失败如实返回，不伪造成功。工具调用实时写入会话时间线（`sourceType=studio_tool`）并记录 `studio_tool_calls` 审计（工具名、分类、状态、权限模式、决定、脱敏参数摘要、`args sha256`、结果预览、错误与耗时等；不存储原始敏感参数）。需批准时时间线出现“等待批准”卡片（工具标题、类别/风险徽标、摘要、参数预览、批准一次/拒绝）；批准后真实执行并更新为运行中→完成/失败，拒绝返回明确 `TOOL_DENIED` 且不执行；审批默认 10 分钟超时；停止生成或关闭会话会取消未决审批（`TOOL_SESSION_CLOSED`），服务重启会把遗留等待/运行中调用标为已取消并记录 `INTERRUPTED`；重复决定返回 `409 TOOL_CALL_NOT_PENDING`。待处理面板（`Ctrl+I` 侧栏）新增「AI 工具审批」区，跨会话汇总等待批准卡片（会话标题、工具标题、类别/权限徽标、摘要、可展开参数预览、创建/过期时间、批准一次/拒绝），无需打开对应会话即可批准或拒绝；列表在启动与打开面板时加载，SSE `studio_tool` 更新触发刷新，过期显示“已过期”，失败显示错误并可重试；左侧导航待处理按钮与状态栏待处理计数包含待审批 AI 工具调用；新出现的等待工具审批会触发桌面后台通知（会话标题、工具标题/类别与参数摘要，首次快照建立基线去重以避免启动时刷屏），通知送达后 `document.title` 加未读圆点 ●。设置页仍为对话框；390px 窄屏下可先关闭设置，再用 `Ctrl+I` 打开或关闭待处理面板。
- **作用域与边界**：工作区/Git/工作树/终端/本地命令/Forge 等按当前会话成员项目校验（非成员返回 `TOOL_SCOPE_DENIED`）；`create_project` 默认自动关联当前会话，`create_space` 可使用任意已注册项目（默认 `exchangeParentDir=<dataDir>/space-exchange`、自动选择可用 agent/engine target，`treeMode` 目前仅 `base`）；SSH 不受成员项目范围限制但受工具审批门。工具目录不暴露审批裁决、config/auth、解锁/删除项目或原始 `api_request` 等管理面。`run_command`/终端/SSH/浏览器/Forge 不是 OS 沙箱；`full_access` 仅跳过本会话工具审批，不扩大工具目录或 operator 管理接口；Workflow/Automation 运行遵循既有调度与审批/引擎能力；浏览器截图不输入文本模型；SSH 远程任务仍未并入本地任务调度器。
- **API 与验证**：`GET/PATCH /api/v1/studio/settings/session-permission`（PATCH `{mode}`，需 `Idempotency-Key`，仅 operator，受限 agent token 读写均 `403 FORBIDDEN`；返回 `{defaultSessionPermission:{mode,updatedAt}}`）；`PATCH /api/v1/studio/conversations/:id/session-permission`（`{mode}`，需 `Idempotency-Key`，仅 operator，agent token 403，不推进 conversation revision）；`GET /api/v1/studio/tool-approvals`（返回 `{items,total}`，仅 operator，agent token 403）；`POST /api/v1/studio/tool-approvals/:callId/decision`（`{decision:'approve'|'deny', reason?}`，需 `Idempotency-Key`，仅 operator，自动定位会话）与会话级 `POST /api/v1/studio/conversations/:id/tool-calls/:callId/decision` 均保留；网关桥 `/api/v1/studio/tool-bridge/:token/tools` 与 `/call` 仅接受每代临时 token，无效/关闭 token 返回 404。验证命令：`npm --prefix backend test`（546 项，含 Responses 流式/非流式/工具/错误/限额与供应商运行时/目录确定性测试）、`npm --prefix frontend test`（143 项，含协议选项/辅助函数测试）、`npm run test:cli`（18 项）；构建后运行 `node tests/e2e/studio-session-tools.mjs` 与 `node tests/e2e/studio-permission-settings.mjs`（或 `npm run test:e2e:studio-permission-settings`；覆盖全局默认权限设置 UI/持久化、新会话继承 `full_access` 自动执行工具、已有会话保持原模式、全局待审批计数/桌面通知/跨页批准拒绝、390 浅/深色截图、键盘焦点可见与减少动效），以及 `node tests/e2e/studio-provider-integration.mjs`（`npm run test:e2e:studio-provider`，Chat Completions 确定性浏览器验收）与 `node tests/e2e/studio-provider-responses.mjs`（`npm run test:e2e:studio-provider-responses`，Responses 确定性浏览器验收：UI 协议选择、keyless 回环、`/models` 测试/探测/导入、门控流式 `POST /v1/responses`、usage 与错误脱敏）；另有真实 OpenCode Go CLI 调用 `studio_get_overview`、真实 OpenCode Go 写入端到端，以及双协议自定义 HTTP 供应商工具调用与真实模型端到端验证（真实验证脚本保留在仓库外）。`matrix` CLI 已提供 `session-permission` 与 `tool-approvals` 命令；`agent-ide-11` 为上一轮已构建的历史便携包，已包含第七阶段能力（全局默认会话权限、全局待审批面板与通知、自定义 Chat Completions 工具调用与 CLI 命令），但不含本轮 `openai-responses` 双协议支持；旧版 RC2 / agent-ide-09 / agent-ide-10 同样不含本轮能力，当前源码需重新打包为下一便携包 `agent-ide-12` 后才包含双协议支持。

- **自定义 HTTP 供应商双协议（当前源码，将进入 `agent-ide-12`）**：供应商协议支持 `openai-compatible`（OpenAI Chat Completions，`POST <base>/chat/completions`，现有路径与行为不变）与新增 `openai-responses`（OpenAI Responses，`POST <base>/responses`）。设置 → 供应商协议下拉提供 `OpenAI 兼容（Chat Completions）`（默认）与 `OpenAI Responses`；编辑已有供应商会保留受支持协议，历史 `anthropic`/`gemini`/`ollama` 仍不受支持，保存时迁移为默认协议，后端对这三种协议的测试/探测/导入/解析返回 `422 CAPABILITY_UNSUPPORTED`（“暂不支持协议”）；已有 `openai-compatible` 供应商记录保持可用。两种协议统一用 `GET <base>/models` 做连接测试、模型探测、导入与模型探测（不调用 `/responses` 或 `/chat/completions`，实际回复才调用对应端点），凭据规则不变（回环 HTTP 可无密钥或可选环境变量注入；外部 HTTPS 必须 `env:MATRIX_STUDIO_KEY_<NAME>` 且 `MATRIX_STUDIO_URL_<NAME>` 匹配）。`openai-responses` 支持文本与工具模式、SSE 流式与非流式 JSON，使用 `instructions`、`input` 消息数组（`input_text`/`output_text`/`input_image`）与配置推理强度时的 `reasoning:{effort}`，处理 `response.created`、`response.output_text.delta`、`response.output_item.added/done`、`response.function_call_arguments.delta/done`、`response.completed`（读取 `input_tokens`/`output_tokens`/`input_tokens_details.cached_tokens` 并跨轮累计）等事件；`response.failed`/错误脱敏为 `PROVIDER_STREAM_ERROR`。工具模式使用扁平 `tools`（`{type:'function',name:'studio_*',description,parameters}`）与 `tool_choice:'auto'`，解析 `function_call` 项并回放 `{type:'function_call',call_id,name,arguments}` 与 `{type:'function_call_output',call_id,output}`，与 Chat Completions 共用同一审批/权限/工具网关、12 轮/32 次/默认 15 分钟/48000 字符截断/4 MiB 回复文本上限、脱敏错误与取消语义。两种协议都适用于自定义模型的普通回复会话（含挂载网关后的 `studio_*` 工具），fixture 模型保持纯文本，PI/DSH 工程任务流程不变。本轮真实验证仅针对本机环境与模型（见上文）。

**第六阶段已交付能力（仍有效）**

- **Forge（GitHub / GitLab）**：仅本地操作员可检测系统 `gh`/`glab` 的安装与版本（不联网探测登录），读取 Issue 与 CI/Checks 状态（只读），并在确认弹层中显式确认后调用系统 CLI 创建 PR/MR，支持 GitHub PR 与 GitLab MR；也支持目标链接、标题/正文、基准分支与 Draft。不保存任何 token，沿用本机 CLI 自身登录；不会自动 commit、push、merge 或创建 Issue。`gh`/`glab` 不可用、未登录或远端不受支持时明确提示，并可回退为复制新建 PR 链接或交接 Markdown。
- **本地并行工作树**：Git 工作台“本地工作树”卡片列出本机真实 `git worktree`（含主工作树、受控 linked worktree 的分支/HEAD/脏状态/使用中/锁定状态），可按分支、base 与名称创建本地 linked worktree；受控删除需显式确认并校验 HEAD，仅允许删除项目 `worktree_root` 内且无活动运行/尝试/终端的受控 linked 工作树，主工作树、未受控、锁定、失效工作树会被拒绝，脏工作树需二次确认并显式选择强制删除（可能永久丢弃未提交改动，且保留分支）。终端启动前可选定受控 linked 工作树，在所选工作树目录中运行。
- **QuickSwitch 全局搜索**：`Ctrl+K` 打开快速切换，在本地已有条目与服务端真实只读搜索 `GET /api/v1/studio/search` 之上检索会话、项目、角色与模型（智能体/Bot/团队/引擎）、技能、编排（工作流及其运行）、自动化与协作空间，并支持键盘上下选择/回车导航；结果经脱敏与条数限制，疑似凭据查询不返回服务端结果，不伪造条目。
- **SSH 远程任务运行**：SSH 工作台新增“运行任务”面板，可在选定远程项目根或其远程 Git 工作树中运行受控远程 CLI 任务，引擎白名单为 `pi`、`dsh`、`opencode`、`git`（只读参数）与 `shell`，支持流式输出、取消/关闭、超时与真实退出状态；启动与控制操作仅本地操作员可用，远程路径必须在项目根内。该执行入口**独立于本地 Studio 任务调度器，尚未合并进本地任务调度与审批/预算调度链路**。
- **边界**：第六阶段能力（Forge、本地并行工作树写入、QuickSwitch、SSH 远程任务）仍仅桌面工作台/现有 HTTP API 提供，`matrix` CLI 未新增对应命令；第七阶段会话权限与 AI 工具审批已提供 `matrix session-permission` 与 `matrix tool-approvals` 子命令；SSH 远程任务执行为独立面板，本地任务调度不会调度 SSH 远程项目/工作树。仍未代码签名；未实现外部 LSP 与调试器（编辑器仅内置 Monaco TS/JSON/CSS 诊断、补全、转到定义与格式化）；不新增未实测的云模型或外网数据承诺。

**第五阶段已交付能力（仍有效）**

- **SSH 远程项目**：按 SSH 主机登记/校验远程项目（绝对 POSIX 路径、需位于主机允许目录内且为 Git 仓库根，记录默认分支与真实 status）；选中项目后文件浏览读写、Git、worktree 增删、远程终端与远程任务均以该项目根运行。远程项目/工作树**尚未接入本地任务调度远程执行**。
- **Git 远端只读卡与交接包**：读取本地 `git remote`、本地上游与跟踪引用计算 ahead/behind（不 fetch/push/联网，凭据与本地路径脱敏）；对 GitHub/GitLab/Gitea 安全远端生成 compare 与新建 PR 网页链接，仅在点击时复制或打开，**不自动 push、合并或创建 PR**。签收仍只冻结本地交付记录（第六阶段 Forge 的 PR/MR 创建仅在显式确认后由系统 CLI 执行）。
- **编辑器预览**：Markdown 支持安全预览与编辑/分栏/预览切换（原始 HTML 仅作字面文本，不执行脚本，链接仅允许 http(s)/mailto）；CSV/TSV 提供表格视图（支持引号、转义引号与内嵌换行，最多显示 500 行 × 32 列并提示截断）。
- **便携 CLI**：便携包资源含 `relay/cli`，根目录 `matrix.cmd` 用内置 `relay\node\node.exe` 运行，无需系统 Node、不改全局 PATH；详见 [CLI 文档](docs/STUDIO_CLI.zh-CN.md)。
- **主题与窗口**：主题可选浅色/深色/跟随系统并持久化（系统切换时实时跟随，首帧即生效）；桌面恢复上次窗口位置、大小与最大化，越界时按显示器工作区及最小尺寸收敛。

## 快速开始

环境要求：Node.js `>= 24.9.0`（内置 `node:sqlite`）、支持 `git worktree` 的 Git；按需安装本机 `pi` / `dsh-tui`（或 `dsh`）/ `opencode` CLI。

```bash
npm install
npm run setup          # 安装 backend / frontend 依赖
npm start              # 首次启动自动构建，http://127.0.0.1:4080
npm run dev            # 后端 4080 + Vite 5173 开发代理
npm test               # 后端测试 + 前端单元测试、类型检查与 lint
npm run test:acceptance # API + Playwright 验收套件
node bin/matrix.mjs --help # `matrix` CLI 用法（零新增依赖，走现有 REST API）
```

便携版校验、当前 RC2 候选包（旧构建，不含第六、七阶段能力；历史包 `agent-ide-11` 已包含第七阶段能力（全局默认权限、全局待审批面板、自定义 Chat Completions 工具调用与 CLI 命令），但不含本轮 `openai-responses` 双协议支持；当前源码将进入下一便携包 `agent-ide-12`，旧包 RC2 / agent-ide-09 / agent-ide-10 / agent-ide-11 均不含本轮双协议能力）与演示流程见 [校验指南](docs/STUDIO_VERIFY.zh-CN.md)、[试用快速上手](docs/STUDIO_QUICKSTART.zh-CN.md) 与 [发布演示指引](docs/STUDIO_LAUNCH.zh-CN.md)。桌面打包与跨仓联调/真实引擎回归命令见下文文档索引；真实引擎测试会消耗本机模型额度，默认不纳入确定性测试。`test:real-managed` 与 `test:real-multi` 的报告默认写入 `os.tmpdir()/matrix-agent-audit` 下，可用 `RELAY_REPORT_DIR` 覆盖。

## 文档索引

**当前使用与验收**

- [Matrix Studio 0.2.0 候选版用户指南](docs/STUDIO_RELEASE.zh-CN.md)
- [Matrix Studio 供应商试用指南（快速上手）](docs/STUDIO_QUICKSTART.zh-CN.md)
- [Matrix Studio CLI（`matrix`）中文说明](docs/STUDIO_CLI.zh-CN.md)
- [便携包校验指南](docs/STUDIO_VERIFY.zh-CN.md)
- [Matrix Studio 0.2.0 开发者发布素材与演示指引](docs/STUDIO_LAUNCH.zh-CN.md)
- [DSH Runtime 权限与工作区隔离说明](docs/DSH_RUNTIME.md)

**设计与联调规格**

- [Matrix Studio 前后端联调规格](spec.md)
- [Matrix Studio 离线原型](docs/design/matrix-studio.html)
- [Matrix Studio 风格设计](docs/design/MATRIX_STUDIO_STYLE.md)
- [Matrix Studio 产品设计](docs/design/MATRIX_STUDIO_PRODUCT.md)
- [Matrix Studio 架构设计](docs/design/MATRIX_STUDIO_ARCHITECTURE.md)
- [Matrix Studio 接口设计](docs/design/MATRIX_STUDIO_API.md)
- [Matrix Studio 后端能力清单](docs/design/MATRIX_STUDIO_BACKEND.md)

**工程与运维**

- [RELAY 架构与扩展点](docs/ARCHITECTURE.md)
- [RELAY 后端服务设计](docs/BACKEND_DESIGN.md)
- [RELAY AI 控制面（MCP）](docs/MCP_CONTROL_PLANE.md)
- [桌面版打包构建指南](docs/DESKTOP_BUILD.md)
- [Tauri 桌面壳](docs/TAURI_DESKTOP.md)
