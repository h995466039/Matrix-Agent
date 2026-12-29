# Matrix Studio 供应商试用指南（中文）

本指南面向首次使用用户，覆盖 **OpenAI 协议供应商**（`openai-compatible` Chat Completions 与 `openai-responses` Responses）的登记、连接测试、模型探测与导入、真实会话回复，以及首次启动时如何连接真实模型、选中导入的模型。

> 说明：本指南按当前最终实现编写。当前支持两种 OpenAI 协议：`openai-compatible`（OpenAI Chat Completions）与 `openai-responses`（OpenAI Responses）；`anthropic`、`gemini`、`ollama` 尚未接入，测试、探测、导入和解析会返回 `422 CAPABILITY_UNSUPPORTED`（“暂不支持协议”）。两种协议都使用 `GET <base>/models` 做连接测试、模型探测与导入，实际会话回复分别调用 `POST <base>/chat/completions` 或 `POST <base>/responses`。下文的 `<NAME>`、`<YOUR_KEY_PLACEHOLDER>` 都是占位符，不要粘贴真实密钥到文档、仓库或设置页。HTTP 供应商确定性主验收（`npm run test:e2e:studio-provider`）只验证本机回环受控 Chat Completions 兼容上游，**不是其他云厂商或第三方网关的验收/兼容承诺**；OpenCode Go 固定模型路径另有本机登录下的真实浏览器与桌面 `--app` 验收（仅 `DeepSeek V4.1 Flash`，不代表其他厂商或其他模型通过）。自定义 HTTP 真实模型的会话工具调用分别要求上游支持 Chat Completions `tools` / `tool_calls` / `role:tool` 或 Responses 扁平 `tools` / `function_call` / `function_call_output` 与对应流式响应；该路径已用 OpenCode Go 的 `DeepSeek V4.1 Flash` 经本机自定义供应商 baseURL `http://127.0.0.1:3425/v1`、模型 `opencode-go/deepseek-v4.1-flash` 与本机环境变量注入密钥，对两种协议分别完成真实模型验证；本轮又用本地代理上的视觉模型 `opencode-go/gemini-4-argon` 与纯文本模型 `deepseek/deepseek-v4-pro` 完成真实多模态、多轮图片历史与桌面综合试用验证（详见 [桌面 Orca 切换真实试用记录](STUDIO_ORCA_SWITCH_TRIAL.zh-CN.md)），均不代表对所有云厂商或第三方网关的兼容承诺。
>
> 命令行：仓库根目录提供零新增依赖的 `matrix` CLI（`bin/matrix.mjs`），可直接执行 `node bin/matrix.mjs --help`（或 `npm run matrix -- --help`）查看用法；支持查询状态、项目/会话、发起 `chat`/`task`、审批处理、`session-permission`（会话权限与全局默认）、`tool-approvals`（列出/批准/拒绝 AI 工具审批）及只读 Git/工作树/自动化。重新打包后的 Windows 便携包内置 `relay/cli` 与根 `matrix.cmd`（使用随包 Node，不依赖系统 Node、不改 PATH）。**第六阶段未新增 CLI 命令**：Forge、工作树创建/删除、QuickSwitch 全局搜索与 SSH 远程任务运行仅桌面工作台提供；**第七阶段已新增 `session-permission` 与 `tool-approvals` CLI 命令**（仅 operator 写入，受限 agent token 返回 403）。本轮重建前的旧版 RC2 / agent-ide-09 等历史便携包不含第七阶段能力（最新重建的 RC2 已包含），`agent-ide-10` 含第七阶段初版但不含全局默认设置、全局待审批面板、自定义 Chat Completions 工具调用与 CLI 新增命令；`agent-ide-11` 已包含第七阶段能力（含自定义 Chat Completions 工具调用与 CLI 命令）但不含 `openai-responses` 双协议；`agent-ide-12` 为上一轮已构建的历史便携包，已包含 `openai-compatible`/`openai-responses` 双协议、全局默认权限、全局待审批面板与通知、双协议自定义工具调用与 CLI 命令，但不含本轮桌面多模态增强（多轮图片历史、图片标注入草稿、已发送图片缩略图、全部模型文本/代码附件内联、视觉能力元数据/启发式探测改进、`studio-multimodal-chat` E2E）；`agent-ide-13` 已包含桌面多模态能力；`agent-ide-14` 已包含「从 Orca 导入」；`agent-ide-15` 已包含插件市场、真实 MCP 客户端与 IDE 测试/调试链路；`agent-ide-16` 已包含 IDE 内嵌 Node Inspector 调试面板、扩展 Orca 迁移、OpenCode v2 工程引擎与自动化真实预检；`agent-ide-17` 包含外部 LSP、空间独立 worktree/fork、目标驱动真实执行、自动化重试/失败事件、Orca 迁移向导、MCP 会话池/资源与提示词、OpenCode 真实任务 stdin 修复与可选签名管线（ZIP SHA-256 `f2f2748a9d45151b80503cdb4e4a99bd8ad2b0d63358933af94521500df7f2a1`）；`agent-ide-18` 为当时最新已构建的历史便携包，额外包含 Java LSP（`jdtls`/`jdt-language-server`）、真实 LSP 服务器 URI/Windows shim 兼容与慢服务器诊断重试、自定义 RRULE 自动化与前端 SSE 刷新（ZIP SHA-256 `62224b851838a749c142af2dd99121bae844f88bf872a262d78044deb6acffd6`）。本轮未新增 CLI 命令；`matrix` CLI 冒烟（`status`、`projects list`、`conversations show`、`session-permission default show`）已在本轮真实桌面综合试用中对同一真实后端通过。边界详见 [Matrix Studio CLI 中文说明](STUDIO_CLI.zh-CN.md)。

## OpenCode Go 本机已登录路径（可选，文本普通回复 + 第七阶段会话工具）

如果你本机已经登录 OpenCode Go，可以不创建 HTTP 供应商、也不在 Studio 重填 API Key，直接通过本机 OpenCode CLI 使用固定云模型：

1. 确认本机已安装 **OpenCode v2**，并在终端执行 `opencode models`，应能看到 `opencode-go/deepseek-v4.1-flash`。
2. 启动 Matrix Studio 后新建会话，在底部收件人选择器（“发给 …，切换对象”）中**显式选择 `DeepSeek V4.1 Flash`**（来源标识为 `OpenCode Go · 本机登录 · 云对话`）。
3. 选中后按云模型使用：发送会经本机 OpenCode CLI 调用 OpenCode Go，消耗你本机登录账号的额度。Studio **不需要、也不接收你在页面重填 API Key**；它只检测 PATH 中是否存在 `opencode` CLI（未检测到 CLI 时该固定目标不会出现在目录中），**不会读取或验证 OpenCode 的登录文件、登录状态或额度**，模型目录检测到 CLI 不等于登录/额度一定可用。模型凭据状态显示 `unverified` 表示“未主动检查”（登录复用本机 OpenCode），不是检查失败或登录验证通过的结论。
4. 如果本机没有 OpenCode CLI：请按官方文档 <https://opencode.ai/docs/go/> 安装 OpenCode v2，然后在 OpenCode 中使用官方 `/connect` 连接 OpenCode Go，并用 `/models` 查看/选择可用模型（例如 `opencode-go/deepseek-v4.1-flash`）；确认本机 CLI 已登录并能在 `opencode models` 看到该模型后，重新打开或刷新 Studio 再显式选择该目标。

使用边界：

- 该目标用于 **OpenCode Go 固定模型 `DeepSeek V4.1 Flash` 的普通回复**（`reply` 路由）：可选附带**受支持的文本/代码附件**（如 `.txt`/`.md`/`.ts`/`.py`，单文件 ≤128 KiB、单轮总计 ≤256 KiB），发送时先上传到本机 Relay，附件正文会作为带标注的用户数据随**当前轮**请求发送给云端模型，不写入时间线或后续历史（该规则同样适用于所有模型路径，见下文“多模态会话”）。发送前请按云端数据边界处理代码内容；**Go 文本模型明确拒绝图片**，也不支持二进制、可执行文件名、PDF/音频/视频或超大附件。当前源码（第七阶段 + 桌面多模态增强，已包含在便携包 `agent-ide-13`）已为该会话启用**会话级权限与 `studio_*` 会话工具调用**：新会话初始默认「询问批准」（可在设置 → 会话权限 调整全局默认，仅影响新会话），可真实操作当前工作台并在需要时于时间线或待处理侧栏（`Ctrl+I`）请求批准；演示 fixture 模型仍为纯文本回复，不创建工具会话。它不是 PI/DSH 本地工程引擎。已支持推理强度 `low`/`medium`/`high`（经 OpenCode Go 模型变体参数传递；不传则使用默认强度）。调用 OpenCode CLI 时使用受控临时工作目录，并覆盖 CLI 的 `TEMP`/`TMP`/`TMPDIR`，避免继承父进程损坏的临时路径。
- 与 **PI/DSH 工程任务**不同：PI/DSH 走本地编码引擎的只读规划、授权与独立工作树执行，而 OpenCode Go 固定模型目标只用于普通 reply 会话（可选会话工具调用，受本会话权限约束），不支持工程任务路由；PI/DSH 工程任务不使用该会话工具网关。OpenCode v2 CLI 在 `opencode --standalone debug agents` 验证有效只读权限（拒绝 edit/shell，仅允许 read/grep/glob/list，且拒绝读取 `.env`/`.env.*`）后，可作为 Studio 工程引擎 `eng-opencode` 与 `harness=OPENCODE` 的 Agent 使用；只读步骤使用 `--standalone` 与内联 v2 `permissions`/v1 `permission` 回退，写步骤在受控 worktree 中执行。v1 或未通过探测的 CLI 仍标记不可用并在提交前拒绝。
- 与 **HTTP 供应商**不同：HTTP 供应商需要你填写 OpenAI 兼容 base URL 并按第 2 节使用 `env:MATRIX_STUDIO_KEY_<NAME>` / `MATRIX_STUDIO_URL_<NAME>`，并由 Studio 直接请求 `/models` 与所选协议的回复端点（`openai-compatible` 为 `/chat/completions`，`openai-responses` 为 `/responses`）；OpenCode Go 目标复用本机已登录的 OpenCode CLI，不经过这些 HTTP 配置与探测流程，也不需要 `MATRIX_STUDIO_KEY_*` 环境变量；自定义 HTTP 供应商的真实（非 fixture）模型在支持对应协议的工具调用与流式响应时，也会经同一工具网关调用 `studio_*` 会话工具（仍受会话权限与审批约束，详见下文与第 3 节）；演示 fixture 模型不创建工具会话、保持纯文本。
- 验收边界：该固定路径已在本机既有 OpenCode Go 登录下完成真实浏览器与桌面便携版 `--app` 验证（两轮可核验回复 `1159`、`258761`，provider tokens 输入/输出为 `259/3`、`362/4`，刷新恢复真实会话且无 fixture 模板；`studio-go-03` 便携 ZIP SHA256 `c2040f901e42a17ec39e4ec9d3703e8c46885c45eb1615f63a84772f8f3f2768`）。这只证明 `DeepSeek V4.1 Flash` 固定模型在本机登录环境下的路径，**不代表其他 OpenCode Go 模型、其他厂商、其他账号/额度或全部平台通过**；实际可用性仍取决于你的 OpenCode v2 安装、登录与额度。上述为早期固定模型路径记录（相关回归：前端 54 项、Studio 后端 96 项通过）；第七阶段会话权限与工具调用的验证见下文专节；本轮真实多模态验证（双协议 + 桌面综合试用）见下文“多模态会话”专节与 [桌面 Orca 切换真实试用记录](STUDIO_ORCA_SWITCH_TRIAL.zh-CN.md)。

## 会话权限与 AI 会话工具调用（第七阶段 + 当前源码）

> OpenCode Go 固定 `DeepSeek V4.1 Flash` 与支持工具协议的自定义 HTTP 真实模型（`openai-compatible` Chat Completions 或 `openai-responses` Responses）会实际调用 `studio_*` 工具；演示 fixture 模型以及 PI/DSH 工程任务不会调用这些会话工具。权限选择器对已有会话都会显示。相关能力在桌面工作台与 REST API 提供，并新增 `matrix session-permission` 与 `matrix tool-approvals` CLI 命令（详见 [CLI 文档](STUDIO_CLI.zh-CN.md)）。

- **四种会话权限**（每个 Studio 会话单独保存，初始默认 `ask`；与 Agent 档案 `permission=read/ask/workspace` 不同，也不替代既有工程任务计划授权/只读隔离）：
  - 询问批准 `ask`：只读工具自动执行；编辑/创建/执行/破坏性工具需人工批准。
  - 接受编辑 `accept_edits`：只读与工作区文件编辑（edit 类）自动；创建/执行/破坏性需批准。
  - 替我批准 `approve_for_me`：只读/编辑/创建/执行自动；破坏性（删除空间、删除文件、删除工作树、删除自动化）需批准。
  - 完全访问 `full_access`：全部 62 个会话工具自动执行，不再逐次确认；UI 使用警示色和高风险标签，**不默认开启**。
- **全局默认与继承规则**：设置页 **设置 → 会话权限**（section key `permissions`）提供四张单选卡片（询问批准 / 接受编辑 / 替我批准 / 完全访问），点击即保存并显示“当前生效：…”与最后更新时间；保存失败显示错误并保留原选中项；`full_access` 显示高风险警示，支持键盘焦点可见与减少动效。全局默认保存在 SQLite `studio_settings` 的 `default_session_permission` 键，初始默认 `ask`。仅新建会话在创建时复制当前全局默认到自身权限行并用于首条输入的冻结快照；已有会话（含缺少权限行的历史会话）保持自身模式或默认 `ask`，修改全局默认不会改写已有会话。
- **在哪里调整**：已有会话底部输入区的权限 chip 可打开菜单（新建草稿页不显示）。生成中可修改，但仅对下一条消息生效；当前运行中的生成按提交该回合时冻结的权限执行，菜单会提示“当前运行中的回复继续使用「…」，新权限将在下一条消息生效”。已取消、归档、回放或只读会话禁用。
- **批准与审计**：需要批准的调用在时间线显示“等待批准”卡片（工具标题、类别/风险徽标、摘要、参数预览、批准一次/拒绝）；批准后真实执行并更新为运行中→完成/失败，拒绝返回 `TOOL_DENIED` 且不执行；审批默认 10 分钟超时；停止生成或关闭会话会取消未决审批（`TOOL_SESSION_CLOSED`），服务重启会把遗留等待/运行中调用标为已取消并记录 `INTERRUPTED`；重复决定返回 `409 TOOL_CALL_NOT_PENDING`。调用实时写入会话时间线（`sourceType=studio_tool`）并记录 `studio_tool_calls` 脱敏审计（不存原始敏感参数）。
- **待处理面板、计数与通知**：待处理侧栏（`待处理 / Ctrl+I`）新增「AI 工具审批」区，跨会话显示等待批准卡片（会话标题、工具标题、类别/权限徽标、摘要、可展开参数预览、创建/过期时间、批准一次/拒绝），无需打开对应会话即可批准或拒绝；列表在启动与打开面板时加载，SSE `studio_tool` 更新触发刷新，失败显示错误并可重试，过期显示“已过期”。左侧导航待处理按钮与状态栏待处理计数包含待审批 AI 工具调用。新出现的等待工具审批会触发桌面后台通知（会话标题、工具标题/类别与参数摘要），首次快照建立基线去重以避免启动时对已有待审批刷屏；通知送达后 `document.title` 加未读圆点 ●。设置页仍为对话框；390px 窄屏下可先关闭设置，再用 `Ctrl+I` 打开或关闭待处理面板。
- **自定义 HTTP 模型工具调用（双协议）**：Worker 对任意非 fixture 文本模型在存在工具运行时创建每代工具会话（fixture/演示模型不创建会话、保持纯文本）；生产默认 HTTP 网关会探测 loopback `/tools` 可达性，不可达则跳过工具会话；PI/DSH 工程任务仍不使用该网关。工具模式下适配器先 `GET ${toolSession.endpoint}/tools`（最多 62 个 `studio_*` function 工具，不带 Authorization）。`openai-compatible` 路径保持不变：向 `<base>/chat/completions` 发送带嵌套 `tools`（`{type:'function',function:{...}}`）、`tool_choice:'auto'` 与流式 `stream_options.include_usage:true` 的标准请求；解析流式分片（index/id/name/arguments）与非流式 `tool_calls`，回填 assistant `tool_calls` 与 `role:'tool'` 消息。`openai-responses` 路径向 `<base>/responses` 发送：角色/工具系统说明放入 `instructions`，消息放入 `input` 数组（`input_text` / `output_text` / `input_image`），配置推理强度时附带 `reasoning:{effort:'low'|'medium'|'high'}`；工具模式使用扁平 `tools`（`{type:'function',name:'studio_*',description,parameters}`）与 `tool_choice:'auto'`，解析 `function_call` 项（含流式分片 `response.function_call_arguments.delta/done`），下一轮回放 `{type:'function_call',call_id,name,arguments}` 与 `{type:'function_call_output',call_id,output}`。两种协议的多个调用都顺序经 `POST ${endpoint}/call`（去除 `studio_` 前缀）执行；每代最多 12 轮 LLM / 32 次工具调用（超限抛不可重试 `PROVIDER_TOOL_LOOP_LIMIT`）；默认工具循环总超时 15 分钟（显式配置的请求超时则沿用），停止/超时中止上游并取消未决审批；跨轮累计 usage（Responses 从 `response.completed` 读取 `input_tokens`/`output_tokens`/`input_tokens_details.cached_tokens`）；工具结果文本截断至 48000 字符，累计回复文本上限 4 MiB；未知工具返回 `[TOOL_NOT_AVAILABLE]`、非法参数返回 `[TOOL_ARGUMENT_INVALID]`；桥错误脱敏为 `TOOL_BRIDGE_UNAVAILABLE` / `TOOL_BRIDGE_ERROR`，Responses 流内 `response.failed`/错误脱敏为 `PROVIDER_STREAM_ERROR`（均不泄露 endpoint/token/参数/上游响应体）。上游必须支持所选协议的工具调用与流式响应；仍按第 2 节配置 `env:MATRIX_STUDIO_KEY_<NAME>` + `MATRIX_STUDIO_URL_<NAME>` 凭据注入；真实模型验证使用 OpenCode Go 的 `DeepSeek V4.1 Flash`（模型 `opencode-go/deepseek-v4.1-flash`）经本机自定义供应商 baseURL `http://127.0.0.1:3425/v1` 与环境变量注入密钥，对两种协议分别完成真实适配器流式文本+usage 与 Studio API 全流程验证，不是对所有云厂商的通用兼容承诺。
- **工具与边界**：62 个会话工具覆盖当前工作台（概览/搜索/项目/空间/会话、工作区文件、Git 与 worktree、本地命令与终端、Workflow/Automation、Browser、SSH、Forge）。所有真实操作走 Studio 既有 REST 路由/SQLite/子进程/CLI，失败如实返回，不存在假成功。工作区/Git/工作树/终端/本地命令/Forge 等按当前会话成员项目校验（非成员 `TOOL_SCOPE_DENIED`），SSH 受审批门保护。`run_command`/终端/SSH/浏览器/Forge 不是 OS 沙箱；`full_access` 仅跳过本会话工具审批，不扩大工具范围或 operator 管理接口；浏览器沿用既有 URL 策略且不把截图 base64 输入模型；SSH 远程任务仍未并入本地任务调度器。外部 MCP 服务器通过受控 stdio/HTTP 客户端真实检测、同步与调用（仍不等同于本会话内置工具网关，且只能调用已授权工具）。本轮重建前的旧版 RC2 / agent-ide-09 / agent-ide-10 不含第七阶段完整能力（最新重建的 RC2 已包含；`agent-ide-10` 含第七阶段初版但不含全局默认设置、全局待审批面板、自定义 Chat Completions 工具调用与 CLI 新增命令）；`agent-ide-11` 已包含第七阶段能力（含自定义 Chat Completions 工具调用与 CLI 新增命令）但不含 `openai-responses` 双协议；`agent-ide-12` 为上一轮已构建的历史便携包，已包含 `openai-compatible`/`openai-responses` 双协议、全局默认设置、全局待审批面板与通知、双协议自定义工具调用与 CLI 命令，但不含桌面多模态增强；`agent-ide-13` 已包含桌面多模态增强，`agent-ide-14` 已包含「从 Orca 导入」；`agent-ide-15` 已包含插件市场、真实 MCP 客户端与 IDE 测试/调试链路；`agent-ide-16` 已包含 IDE 内嵌 Node Inspector 调试面板、扩展 Orca 迁移、OpenCode v2 工程引擎与自动化真实预检；`agent-ide-17` 包含外部 LSP、空间独立 worktree/fork、目标驱动真实执行、自动化重试/失败事件、Orca 迁移向导、MCP 会话池/资源与提示词、OpenCode 真实任务 stdin 修复与可选签名管线（ZIP SHA-256 `f2f2748a9d45151b80503cdb4e4a99bd8ad2b0d63358933af94521500df7f2a1`）；`agent-ide-18` 为当时最新已构建的历史便携包，额外包含 Java LSP（`jdtls`/`jdt-language-server`）、真实 LSP 服务器 URI/Windows shim 兼容与慢服务器诊断重试、自定义 RRULE 自动化与前端 SSE 刷新（ZIP SHA-256 `62224b851838a749c142af2dd99121bae844f88bf872a262d78044deb6acffd6`）。
- **接口（REST API）**：`GET/PATCH /api/v1/studio/settings/session-permission`（PATCH `{mode}`，需 `Idempotency-Key`，仅 operator，受限 agent token 读写均 `403 FORBIDDEN`，返回 `{defaultSessionPermission:{mode,updatedAt}}`）；`PATCH /api/v1/studio/conversations/:id/session-permission`（`{mode}`，需 `Idempotency-Key`，仅 operator 可改，agent token 403，不推进 conversation revision）；`GET /api/v1/studio/tool-approvals`（返回 `{items,total}`，仅 operator，agent token 403）；`POST /api/v1/studio/tool-approvals/:callId/decision`（`{decision:'approve'|'deny', reason?}`，需 `Idempotency-Key`，仅 operator，自动定位会话）；会话级 `POST /api/v1/studio/conversations/:id/tool-calls/:callId/decision` 保留；网关桥 `/api/v1/studio/tool-bridge/:token/tools` 与 `/call` 仅接受每代临时 token，无效/关闭 token 返回 404。
- **验证**：后端 `npm --prefix backend test`（含新增多模态历史/附件/视觉能力确定性测试，以及既有 Responses 流式/非流式/工具/错误/限额与供应商运行时/目录确定性测试）、前端 `npm --prefix frontend test`（151 项，含协议选项、辅助函数与新增图片标注/附件显示 8 项测试）、CLI `npm run test:cli`（18 项）；`npm run typecheck`、前端 lint 与 `npm run build` 通过。构建后执行桌面多模态 E2E：`node tests/e2e/studio-multimodal-chat.mjs`（`npm run test:e2e:studio-multimodal-chat`），使用真实构建 UI + 真实后端 + 种子 fixture 视觉目标 `图文对话`（`mdl-vision`）并生成 640×400 PNG；Orca 导入验收：`node tests/e2e/studio-orca-import.mjs`（`npm run test:e2e:studio-orca-import`）覆盖合成 Orca profile/OpenCode 配置检测、项目/供应商勾选与 code 编辑、一键导入、重复扫描标记已存在、明文密钥不进入 UI/API 与 1440 浏览器流程（不做移动端校验）；Harness 验收：`node tests/e2e/studio-harness-browser.mjs`（AI 经 `studio_browser_open/action/read/close` 真实操作内嵌 Edge/Chrome 与本地测试页，点击后读取页面状态与 Console 记录）与 `node tests/e2e/studio-harness-bot-automation.mjs`（Bot 档案作为定时任务执行对象，`sessionPermission: full_access` 下按真实调度自动执行 `studio_run_command` 并返回真实 stdout；另有 `backend/test/studio-automation-permission.test.ts`），覆盖图钉+方框+说明标注、标注 PNG 加入草稿、纯图发送、已发送缩略图与查看器、标注已发送图片后上传 201 ready 且校验和不同于原图、文本附件胶囊、后续追问 replies=2、390 浅色无横向溢出与 0 页面/控制台/HTTP 错误；既有供应商/工具/权限/原型/草稿/工作树/Git 交接/冒烟 E2E 已重跑通过（`studio-engineering-held-submit` 需已有 4080 服务，不适用，未声明通过）。`node tests/e2e/studio-session-tools.mjs` 与 `node tests/e2e/studio-permission-settings.mjs`（或 `npm run test:e2e:studio-permission-settings`）运行真实后端/网关/桥与浏览器 E2E：前者使用确定性 fake OpenCode CLI，覆盖权限选择器、审批冻结下一轮生效、创建协作空间、完全访问自动执行命令与创建并关联项目、拒绝无副作用、暗/浅/1440/390、重载待批准恢复、焦点与减少动效；后者覆盖全局默认权限设置 UI/持久化、新会话继承 `full_access` 自动执行工具、已有会话保持原模式、全局待审批计数/桌面通知/跨页批准拒绝、390 浅/深色截图、键盘焦点可见与减少动效。供应商双协议浏览器验收：`npm run test:e2e:studio-provider`（`node tests/e2e/studio-provider-integration.mjs`）覆盖 Chat Completions 回环受控上游的完整会话流程，`npm run test:e2e:studio-provider-responses`（`node tests/e2e/studio-provider-responses.mjs`）覆盖 Responses 协议选择、keyless 回环供应商、`/models` 测试/探测/导入、门控流式 `POST /v1/responses`、usage 与错误脱敏。真实模型验证（均为本机环境/模型，脚本保留在仓库外，不是对所有云厂商或第三方网关的兼容承诺）：早前 `opencode-go/deepseek-v4.1-flash` 对双协议完成适配器流式文本+usage 与 Studio API 全流程；本轮用视觉模型 `opencode-go/gemini-4-argon` 经本地代理 `http://127.0.0.1:3425/v1` 对 `openai-compatible` 与 `openai-responses` 分别验证真实视觉流式+usage、`/models` 自动识别视觉并导入、4 轮对话（图片+提示、无图追问携带历史图、纯图空正文、图文混合附件）均返回 `VISION42` 且 `inputTokens>0`、时间线保留 `attachmentIds` 且不持久化内联文本附件；并用真实构建桌面页面 + 真实后端 + 模型（`gemini-4-argon` 视觉 + `deepseek/deepseek-v4-pro` 纯文本）完成综合试用（供应商添加/测试/探测 46 个模型/导入、标注加入草稿、发送与追问、工具审批与 `Ctrl+I` 全局批准真实创建空间、`full_access` 自动执行 `studio_run_command` 返回真实标记、`matrix` CLI 冒烟、390 浅色无横向溢出，输出 `MATRIX_STUDIO_ORCA_SWITCH_REAL_TRIAL_PASS`），详见 [桌面 Orca 切换真实试用记录](STUDIO_ORCA_SWITCH_TRIAL.zh-CN.md)。

## 多模态会话（桌面，已包含在 `agent-ide-13`）

> 适用于桌面工作台的图片与文本/代码附件输入。视觉能力取决于所选模型与上游；纯文本模型拒绝图片但支持受控文本/代码附件内联；OpenCode Go 固定模型行为不变（文本内联、图片拒绝）。本轮新增确定性与真实验证见本节末尾及 [桌面 Orca 切换真实试用记录](STUDIO_ORCA_SWITCH_TRIAL.zh-CN.md)。

### 支持模型与视觉能力

- 视觉能力探测（`provider-runtime.ts`）优先读取 `/models` 的显式元数据：`vision`/`supports_vision`/`supports_images`/`supportsImages`、`modalities`（含 `modalities.input`）、`architecture.input_modalities`、`input_modalities`、`capabilities.input.image`/`input.image` 等；显式 `false` 或模态列表不含图片时按纯文本处理。
- 元数据缺省时使用保守的模型族启发式：`gpt-4o/4.1/4.5/5/6`、`gemini-*`、`claude-3/4/5`、`grok 4–9` 等判为视觉；`deepseek/deepseek-v4-pro` 等文本族保持纯文本。本机代理返回 `opencode-go/deepseek-v4.1-flash` 与 `opencode-go/gemini-4-argon` 的模态包含 image，`deepseek/deepseek-v4-pro` 仅 `text`。
- 导入后可在 **设置 → 模型 → 编辑** 手动开关“支持图片输入”并重新探测；上游真实能力与画质需自行确认。

### 界面步骤

1. **附加图片/文件**：在会话输入区粘贴、拖入或用文件选择器选择 PNG/JPEG/WebP（默认单图 ≤8 MiB，受模型 MIME/大小与会话附件数限制），可同时附加受支持的文本/代码文件（见下文限制）。视觉模型可纯图发送；纯文本模型/OpenCode Go 会拒绝图片。
2. **待发送预览**：输入区的图片缩略图是预览按钮（`aria-label="预览图片 <文件名>"`，仍可用原 X 按钮移除）；点击打开图片查看/标注对话框。原始待发送图片在标注加入草稿后仍保留。
3. **查看与标注**：查看器为原生 `<dialog>`（焦点圈定/恢复、Esc/背景/关闭、浅/深色、390 宽、减少动效；窗口变化时图片重新适配）。点击“标注”进入标注模式：点击图片放置编号图钉，按住拖动绘制编号方框；右侧列表逐项编辑可选说明或移除，底部“撤销”移除最后一个，“清除”清空全部。
4. **加入草稿**：点击“加入草稿”会把标注后的 PNG（原图自然尺寸、最长边 ≤2048、文件名 `annotated-<basename>.png`）追加到当前草稿附件，并把 `图片标注（<原文件名>）：\nN. <说明>` 说明块追加到输入框正文（不覆盖已有正文；未填写说明时不追加说明块）；**不会自动发送**。新会话草稿在发送时才上传；已有会话的草稿会立即经 `/attachments` 上传（失败显示错误 toast）。
5. **发送与时间线**：发送后用户消息显示需鉴权的图片缩略图按钮（`aria-label="查看图片 <文件名>"`，点击打开同一查看器，可继续标注；元数据缺失时回退 `N 个附件`）与文本附件文件名胶囊；正文与图片同时显示，纯图消息不再显示“（空消息）”。在已发送图片上标注“加入草稿”同样会把新 PNG 上传到当前会话并追加说明（原图保留）。
6. **后续追问与历史图片**：视觉模型在同一会话继续追问（可不带图）时，`thread`/`latest`/`anchor` 历史会携带此前的用户图片：优先取用户条目 payload 的 `attachmentIds`，回退回合快照；Chat Completions 历史使用 `text` + `image_url` 内容数组，Responses 历史使用 `input_text` + `input_image`（工具模式历史也携带）。每用户轮最多 4 张、全历史最多 8 张（保留最新）；仅模型支持的图片 MIME/大小；过期、缺失、已删除或不可读取的历史图片静默跳过，不使新生成失败；历史图片按 1024 token/张估算参与上下文裁剪。纯图历史轮对视觉模型可进入历史（纯文本模型跳过），`anchor` 上下文包含被锚定用户图片；助手回复仍必须非空。纯文本模型保持纯文本历史并跳过图片。
7. **文本/代码附件（全部模型路径）**：自定义 HTTP（`openai-compatible`/`openai-responses`）、fixture 与 OpenCode Go 都会把受支持的文本/代码附件内联到当前用户正文（带标注的用户数据），同一轮可同时混合图片与文本附件。限制：仅受支持的文本/代码 MIME（`text/plain`、`text/markdown`、`application/json`、`application/javascript`、`text/javascript`、`text/css`、`text/csv`、`text/xml`、`application/xml`、`text/x-python`、`text/x-java-source`、`text/x-c`、`text/x-c++`、`text/x-go`、`text/x-rust`、`text/x-shellscript`）；单文件 ≤128 KiB、单轮总计 ≤256 KiB；必须为有效 UTF-8 且不含 NUL/控制字符；可执行文件名（`.exe`/`.bat`/`.cmd`/`.dll`/`.bin` 等）被拒绝。附件正文只进入当前轮请求，不写入时间线用户条目，也不进入后续历史；时间线条目 payload 只保留 `attachmentIds`。OpenCode Go 原有文本内联/图片拒绝行为不变；PDF、二进制、音频、视频仍不支持并拒绝。

### 边界

- 不支持音频/视频/语音听写输入；PDF、二进制、音频、视频附件仍拒绝；文本/代码附件受 MIME、大小、UTF-8 与可执行文件限制。
- 标注仅图钉/方框/文字说明，不含自由画笔、裁剪、旋转或图像编辑；加入草稿不自动发送。
- 含附件的会话仍拒绝对话分支/编辑并重发（独立新会话）；现有粘贴/拖拽/文件选择、纯图发送、后续队列附件与草稿恢复保留。
- 真实视觉/多模态能力取决于上游模型与代理；本机验证仅代表所测模型/环境，不构成对所有云厂商的承诺。

### 验证

- 确定性：后端 `npm --prefix backend test`（含 `backend/test/studio-multimodal-history.test.ts` 与更新后的 `studio-generation.test.ts`；定向多模态/回归套件已通过 53 项及受影响附加测试）、前端 `npm --prefix frontend test`（151 项，其中新增 `frontend/test/studio-image-annotation.test.mjs` 8 项）、CLI `npm run test:cli`（18 项）；`npm run typecheck`、前端 lint 与 `npm run build` 通过。
- 浏览器 E2E：`npm run test:e2e:studio-multimodal-chat`（`node tests/e2e/studio-multimodal-chat.mjs`）通过，覆盖上述标注、加入草稿、纯图发送、已发送缩略图/查看器、已发送图片标注上传（201 ready，校验和不同于原图）、文本附件胶囊、后续追问、390 浅色无溢出与 0 页面/控制台/HTTP 错误；既有供应商/工具/权限/原型/草稿/工作树/Git 交接/冒烟 E2E 已重跑通过。
- 真实模型：`openai-compatible` 与 `openai-responses` 对本地代理（`http://127.0.0.1:3425/v1`，环境变量注入密钥、不入库）的 `opencode-go/gemini-4-argon` 完成视觉+usage、视觉探测导入与 4 轮对话（含历史图片追问、纯图、图文混合）全部返回 `VISION42`；真实桌面综合试用见 [桌面 Orca 切换真实试用记录](STUDIO_ORCA_SWITCH_TRIAL.zh-CN.md)（`MATRIX_STUDIO_ORCA_SWITCH_REAL_TRIAL_PASS`）。

## 插件市场、真实 MCP 与 IDE 测试/调试（桌面，已包含在 `agent-ide-15`）

- **插件市场**：技能库 →「插件市场」标签。内置 6 个本地声明式插件（随包技能与停用 MCP 预设），支持目录搜索/分类/状态筛选、安装、启用/停用、卸载；安装写入插件归属并在技能库/MCP 页可见，卸载只清理未被用户修改的归属资源，保留用户自建/已修改资源。不接受自定义代码、脚本或外链清单，不下载或执行远程代码。
- **真实 MCP 客户端**：技能库 →「MCP 服务器」。配置 stdio（命令+参数）或 HTTP（URL，外部凭据仅支持 `env:MATRIX_STUDIO_KEY_<NAME>`）后可点击「检测连接」/「同步工具」执行真实 `initialize` + `tools/list` 并获取/授权工具；随后在会话中调用已授权工具会真实执行 `tools/call`。stdio 使用脱敏环境、超时与进程树清理；HTTP 支持 JSON/SSE 与 `mcp-session-id`、拒绝跨源重定向。默认超时 5s（`MATRIX_STUDIO_MCP_TIMEOUT_MS` 可调），每次操作使用独立连接。
- **IDE 测试/调试链路**：会话工作台「项目动作」下的「测试与调试」。自动识别 `package.json` 的 `test`/`test:*`、pytest、go test、cargo test 与自定义裸命令，在项目根或受控 linked worktree 中真实运行测试；支持超时、取消、输出增量/上限、通过失败摘要、历史与环境脱敏。调试模式启动真实 Node Inspector（`node --inspect-brk=127.0.0.1:<port> <entry>`）；`agent-ide-16` 起提供内嵌 CDP 调试面板（连接/暂停/继续/单步/断点/调用栈/作用域变量/表达式求值），同时保留 `ws://` 地址供外部 DevTools/VS Code 连接。边界：仍为 Node Inspector/CDP（非 DAP），仅支持显式 JS/MJS/CJS 入口；仍不支持移动端与移动端校验。

## IDE 内嵌调试、扩展 Orca 迁移、OpenCode 工程引擎与自动化预检（桌面，已包含在 `agent-ide-16`）

- **IDE 内嵌 Node 调试**：在「项目动作 → 测试与调试」启动调试运行后，点击「连接调试器」；面板显示真实调用栈、作用域变量、断点（文件+行号）与表达式求值，支持暂停/继续/单步跳过/进入/跳出。后端通过 Node Inspector WebSocket（CDP）连接真实 `node --inspect-brk` 进程，取消/超时/结束会关闭调试连接。边界：仅 Node Inspector/CDP，不是内嵌 DAP，不支持 Python/Go 等调试适配器；无 TypeScript source maps，作用域变量为单层摘要（不展开对象属性），外部 DevTools 仅在未附加内置调试器时可用。
- **扩展 Orca 迁移**：设置 → 从 Orca 导入现在还会扫描 OpenCode MCP 服务器（v1 `mcp` / v2 `mcp.servers`，stdio/http）、Orca SSH 目标、Orca 技能（`SKILL.md`）、Orca Bot 档案与 Orca 自动化（常见 RRULE）。导入的 MCP 服务器、Bot 与自动化默认停用，需人工核对后启用；不复制环境变量/请求头/密码等明文密钥；不导入会话历史、可执行插件脚本或加密账号凭据。注意：Orca 自动化需要映射到已启用的 Bot 与已导入/已存在的项目；若关联 Bot 是本次导入且仍停用，自动化会显示不可导入原因，启用 Bot 后重新扫描即可导入。
- **OpenCode v2 工程引擎**：设置 → 引擎/角色中可选择 `OPENCODE`（探测通过后显示可用）；`eng-opencode` 可作为工程任务引擎。探测通过 `opencode --standalone debug agents` 验证有效 `build` 权限；只读步骤使用 `--standalone` 与内联 v2 `permissions`（拒绝 edit/shell，仅允许 read/grep/glob/list，拒绝 `.env`/`.env.*`），写步骤在受控 worktree 中执行。v1 或未通过探测的 CLI 仍拒绝工程任务。边界：只读隔离由 OpenCode v2 权限系统执行（工具级，不是 OS 沙箱）；本机 OpenCode 全局配置/插件仍属受信任本机软件。
- **自动化真实预检**：自动化配置的 `precheck.command` 会在首个项目根目录以脱敏环境、超时与进程树终止真实执行；退出码非 0 或超时记为 `precheck_failed` 并阻止正式运行，预演仍不执行预检。手动正式运行与定时调度均生效，运行历史显示退出码、耗时与输出摘要。

## 外部 LSP、空间独立 worktree/fork、目标驱动执行、自动化重试与 MCP 资源/提示词（桌面，已包含在 `agent-ide-17`，`agent-ide-18` 扩展 Java LSP 与自定义 RRULE）

- **外部 LSP**：Monaco 编辑器会检测本机已安装的 `pyright-langserver`/`basedpyright-langserver`/`pylsp`（Python）、`jdtls`/`jdt-language-server`（Java，需 JDT LS 与 JDK 21+）、`gopls`（Go）、`rust-analyzer`（Rust）、`typescript-language-server`（TypeScript/JavaScript），也可用 `MATRIX_STUDIO_LSP_PYTHON_COMMAND`/`_JAVA_COMMAND`/`_GO_COMMAND`/`_RUST_COMMAND`/`_TS_COMMAND` 指定带参数命令（例如 `jdtls -data C:\path`）。提供真实诊断、补全、悬停与转到定义；状态栏显示可用/未安装/配置无效，并给出对应安装提示，不可用时不会伪造结果。边界：不自动安装语言服务器或 JDK；仅单文档同步与 diagnostics/completion/hover/definition，不含 semantic tokens、rename、code actions、formatting、signature help。常用安装：Python `npm i -g pyright` 或 `pip install python-lsp-server`；TypeScript/JavaScript `npm i -g typescript-language-server typescript`；Java 安装 JDK 21+ 与 Eclipse JDT LS 后把 `jdtls` 启动器加入 PATH（或设置 `MATRIX_STUDIO_LSP_JAVA_COMMAND`）。
- **空间独立 worktree 与对话 fork**：编辑空间成员 `treeMode=space` 会创建真实 linked worktree；任务/回复/已授权计划使用该 worktree，缺失时明确失败不回退主工作树。协作空间页「派生当前会话」为每个成员创建独立 worktree（`capabilities.features.fork`）。边界：fork 仅支持可复制的回复会话，含工程任务/私有日志/附件的会话仍拒绝；fork 从提交创建，不复制未提交改动。
- **目标驱动真实执行与自定义 RRULE**：编排页可选择「真实执行（受控调度器）」，必须已有活动会话并校验范围/执行者；`before_summary` 审批门仍等待人工批准，非法/失败场景如实显示。自动化除内置工作日/每天/每周/每小时/仅手动外，还支持「自定义 RRULE」（RFC 5545 `rrule` + 可选 `dtstart`，如 `FREQ=MONTHLY;BYMONTHDAY=1;BYHOUR=9;BYMINUTE=0`、`FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=9;BYMINUTE=0`），支持 YEARLY/MONTHLY/WEEKLY/DAILY/HOURLY、INTERVAL、COUNT、UNTIL、多个 BYHOUR/BYMINUTE、BYDAY、BYMONTHDAY、BYMONTH、BYSETPOS、WKST，按 IANA 时区保持本地时间并跨越 DST。新增 `retryMax`（0–5）与 `retryBackoffSec`（1–3600），失败/预检失败按固定间隔调度 `retry_scheduled` 子运行，禁用或降低重试上限会取消待重试；失败事件 `studio.automation.failed` 与横幅/历史展示，并通过 SSE 实时刷新自动化页面。重试由调度器 tick 执行，定时调度默认仍关闭。
- **Orca 导入后操作与 RRULE**：导入结果下方出现「导入后操作」清单，可逐项启用 MCP/Bot/自动化、探测/同步 MCP 工具、测试 SSH 连接与重新扫描；启用 Bot 后自动重扫使关联自动化可导入。常见简单规则继续映射为 daily/weekdays/weekly/hourly；月/年、INTERVAL>1、每周多日、多 BYHOUR/BYMINUTE、COUNT、UNTIL 等合法 RRULE 以 `custom` 调度原样导入（规范化 rrule，起始时间优先取 Orca `nextRunAt`）；仅远程主机、不支持的频率（如 SECONDLY）、COUNT+UNTIL、非法字段等不可导入并显示原因。
- **MCP 会话池与资源/提示词**：MCP 客户端使用有界会话池（默认 8 个、空闲 60s，配置/凭据变化或禁用/删除会失效，断线重连一次）；MCP 详情页新增「资源与提示词」区域，可列出/读取资源与获取提示词，方法不支持时明确报错。边界：无 OAuth、无 subscribe/logging/sampling/roots/elicitation；重连一次可能造成非幂等工具重复执行。
- **OpenCode 真实任务修复与签名管线**：OpenCode v2 只读任务改用 stdin 传递 prompt，修复外部 prompt 文件被只读策略拒绝的问题（本机 v2.4.4 真实只读任务 smoke 通过）；便携打包支持 `MATRIX_SIGN_CERT_THUMBPRINT` 或 `MATRIX_SIGN_PFX_PATH` 签名环境变量，本机无证书故本次仍为未签名包。

## 从 Orca 导入配置（桌面，已包含在 `agent-ide-14`，`agent-ide-16`/`agent-ide-17`/`agent-ide-18` 扩展）

- 入口：**设置 → 智能与模型 → 从 Orca 导入**。
- 只读扫描来源：
  - Orca profile 数据库：`%APPDATA%/orca/profiles/*/profile-state.db` 的 `projectHostSetups` / `repos` / `projects`（仅 `hostId=local` 的项目）、`sshTargets`、`bots`、`automations`；展示名称、路径、分支、建议 code 与不可导入原因（非 Git 仓库、路径不存在或已在 Matrix 注册）。
  - OpenCode 配置：`~/.config/opencode/opencode.json` / `opencode.jsonc`（以及 `~/.opencode/` 兼容位置）的 `providers` 与 MCP 配置（v1 `mcp` / v2 `mcp.servers`）；识别 `openai-compatible`（`@ai-sdk/openai-compatible` 包或显式协议）与 `openai-responses`（`@ai-sdk/openai` 包或 `openai` 供应商），规范化 `baseURL`，读取顶部 `model`/`small_model` 与 `providers.<name>.models` 作为建议模型；`anthropic` 等不支持协议显示为不可导入。
  - Orca 技能目录：`%APPDATA%/orca/bot-linked-skills/<botId>/skills/<skill>/SKILL.md` 与 `%APPDATA%/orca/skills/<skill>/SKILL.md`。
- 操作：默认勾选可导入项；项目可修改 code（默认由路径名生成，避开已有 code 与候选冲突）；点击「导入所选配置」按候选 ID 调用 `POST /api/v1/studio/import/orca`（operator-only，需 `Idempotency-Key`）。已存在项返回 `skipped`，单项失败不影响其他项；导入后刷新项目、模型目标、MCP/SSH/技能/Bot/自动化列表，重新扫描会把已导入项标为已存在。导入的 MCP 服务器、Bot 与自动化默认停用，需人工核对后启用；Orca 自动化支持常见简单 RRULE 以及月/年/间隔/多日/多时间/COUNT/UNTIL 等合法 RRULE（保留为自定义 RRULE），仅远程主机、非法规则或不支持的频率会显示原因。
- 密钥安全：OpenCode 配置中的明文/环境变量 `apiKey`、MCP 环境变量/请求头、Orca SSH 密码/口令不会返回或写入 Matrix 数据库/日志/UI；后端仅推导 `env:MATRIX_STUDIO_KEY_<NAME>` 引用（`<NAME>` 由 provider key 生成），并提示设置 `MATRIX_STUDIO_URL_<NAME>` 与 `MATRIX_STUDIO_KEY_<NAME>` 后重启应用。导入后的供应商若有凭据缺失会显示真实 `credentialState=missing`，需在供应商页测试连接并探测导入模型。
- 定时任务说明：自动化页面顶部提供「定时自动调度」开关（默认关闭；开启后运行时每 5000ms 检查到期任务，无需设置 `RELAY_STUDIO_RUNTIME_TICK_MS`；若设置了该环境变量则以环境变量为准并禁用页面开关）。新建/编辑定时任务时可在「定时任务会话权限」选择跟随全局默认或 `ask`/`accept_edits`/`approve_for_me`/`full_access`；Bot 定时任务需要无人值守执行命令或浏览器等工具时选择推进更充分的权限（`full_access` 有高风险提示），正式运行会在创建/复用会话上写入该权限。AI 通过 `studio_browser_*` 打开的浏览器会出现在 `GET /studio/conversations/:id/browsers` 列表中，内嵌浏览器工作台会自动接管并显示实时画面/Console/Network。创建/编辑定时任务时可选择「自定义 RRULE」并填写 RFC 5545 规则（例如 `FREQ=MONTHLY;BYMONTHDAY=1;BYHOUR=9;BYMINUTE=0` 或 `FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=9;BYMINUTE=0`），支持 YEARLY/MONTHLY/WEEKLY/DAILY/HOURLY、INTERVAL、COUNT、UNTIL、多 BYHOUR/BYMINUTE、BYDAY、BYMONTHDAY、BYMONTH、BYSETPOS、WKST；按所选 IANA 时区保持本地时间并跨越 DST。自动化运行更新与 `studio.automation.failed` 通过 SSE 实时刷新自动化页面；定时调度仍只在应用运行时触发，应用关闭期间不会执行。
- 边界：不修改或删除 Orca 配置；不导入 Orca 会话历史、可执行插件脚本、加密账号凭据或移动端相关内容；不做移动端实现与移动端校验。

---

## 最短步骤（普通用户先看这里）

1. 启动服务：在项目根目录执行 `npm install`、`npm run setup`、`npm start`，打开 <http://127.0.0.1:4080/>。
2. 准备本机 OpenAI 服务，例如 base URL `http://127.0.0.1:8000/v1`（需实现 `GET /models` 与所选协议的回复端点：`POST /chat/completions` 或 `POST /responses`，详见第 3 节）。
3. 打开 **设置 → 智能与模型 → 供应商** → **添加供应商**：协议选择 **OpenAI 兼容（Chat Completions）**（`openai-compatible`，默认）或 **OpenAI Responses**（`openai-responses`），填服务地址，本机无密钥时凭据引用留空，保存。
4. 依次点击 **测试连接** → **探测模型** → 勾选模型 → **导入所选**；再到 **模型** 页确认已启用并可通过 **探测**。
5. 新建会话，在底部收件对象选择器中明确选中刚导入的模型（徽标显示真实供应商而非“演示”），发送消息验证流式回复；失败会显示失败状态，不会回退为演示文本。
6. 需要快速导航时按 `Ctrl+K` 打开 QuickSwitch，可搜索真实会话、项目、角色/模型、技能、编排、自动化与协作空间；条目只用于打开对应会话/页面/设置，不执行动作。

外部 HTTPS 或有鉴权的本机服务：先按第 2 节配置 Windows 环境变量专有 `key/url` 配对并重启进程，再在供应商页填写 `env:MATRIX_STUDIO_KEY_<NAME>`。

确定性主验收命令（需先 `npm run build`）：`npm run test:e2e:studio-provider`（Chat Completions）与 `npm run test:e2e:studio-provider-responses`（Responses）。它们分别使用本机回环受控 Chat Completions / Responses 兼容上游，不访问真实外部厂商；两种协议的详细说明见上文与第 3、7 节。

---

## 1. 本地无密钥 `/v1` 服务最短验收

适合先在本机验证“配置 → 测试 → 探测 → 导入 → 选中模型 → 真实会话回复”全流程。

### 1.1 启动 Matrix Studio

环境要求：Node.js `>= 24.9.0`（内置 `node:sqlite`）。

```powershell
npm install
npm run setup
npm start
```

打开 <http://127.0.0.1:4080/>。`npm start` 首次启动会自动构建，同一 Node 进程同时提供 API 与页面；健康检查：`GET /api/v1/health`。

### 1.2 本机上游要求

准备一个监听回环地址、提供 OpenAI 兼容接口的本地服务，例如 base URL：

```text
http://127.0.0.1:8000/v1
```

- 只允许回环主机使用 HTTP：`127.0.0.1`、`localhost`、`::1`（含 `127.x.x.x`）；外部地址必须使用 HTTPS。
- 地址需写完整端口与 base 路径，通常以 `/v1` 结尾；后端会去掉末尾多余的 `/`，请求时直接拼接 `/models` 与所选协议的回复端点（`/chat/completions` 或 `/responses`）。
- 地址不能包含用户名、密码、查询串（`?`）或片段（`#`）。
- 本机无密钥服务不需要填写凭据引用；供应商凭据状态显示 **无需凭据**，请求不带 `Authorization`。如果本机服务也校验 Bearer Token，可按第 2 节配置专用环境变量引用。
- 本地上游本身不在 Matrix Studio 内，需自行准备；Matrix Studio 只按上面的 base URL 访问它。

### 1.3 在界面中完成配置

进入 **设置 → 智能与模型 → 供应商**：

1. 点击 **添加供应商**。
2. 协议选择 **OpenAI 兼容（Chat Completions）**（默认）或 **OpenAI Responses**（编辑已有 `openai-compatible` 供应商会保留原协议；历史 `anthropic`/`gemini`/`ollama` 记录保存时会迁移为默认协议）。
3. 名称填写任意可识别名称，例如 `本机测试服务`（避免使用 `demo`、`mock`、`fixture` 等字样，以免被界面按演示来源标记）。
4. 服务地址填写完整 base URL，例如 `http://127.0.0.1:8000/v1`。
5. 凭据引用留空（本机无密钥）；点击 **添加供应商**。
6. 保存后依次执行：
   - **测试连接**：真实请求 `GET <base>/models`，成功显示通过；
   - **探测模型**：真实读取并展示 `GET <base>/models` 返回的模型列表；
   - 在探测结果中勾选要导入的模型，点击 **导入所选**（界面会显示导入数量与跳过的重复项）。
7. 进入 **设置 → 智能与模型 → 模型**：
   - 确认导入的模型 **已启用**；
   - 点击该模型的 **探测**，后端会再次请求 `GET <base>/models`，确认远端模型 ID 仍在列表中；成功为 `通过`，失败会显示原因；
   - 如上游 `/models` 没有返回能力字段，导入后可能显示上下文窗口未知/0、仅文本、不可调推理；可在模型页 **编辑** 手工补充上下文窗口（1–2097152 的整数 tokens）、是否支持图片输入、是否可调推理强度，然后重新探测/使用。也可用 **添加模型** 手动登记模型 ID，但之后仍需模型探测确认远端存在该 ID。

导入完成后界面会刷新全局可选目标，无需重启。

### 1.4 明确选中导入的模型

导入模型会生成一个名为该模型的 `model` 目标，但不会自动替换已有会话/草稿中已经选择的对象。

1. 新建会话（或打开会话），在底部输入区找到收件对象按钮（显示 **发给 …，切换对象**，或类似 `模型` 目标名）。
2. 新空草稿会自动优先使用刚导入的真实模型；也可打开对象选择器，在 **模型** 分组中显式选择它。正式启动不含种子演示目标。
3. 确认选中的对象徽标显示真实来源（例如 `真实 · <供应商名称>`），而不是 `演示`；底部来源横幅显示 **来源：<供应商名称>** 和 **真实模型已启用**。
4. 若一个目标下挂有多个模型，使用输入区下方的 **底层模型** 芯片切换具体模型。
5. 新空草稿在存在已启用的真实模型时默认优先使用真实模型；已有内容或旧会话保留原选择，需要按上面步骤显式切换。

非 fixture 模型的回复由 `StudioGenerationWorker` 通过 `resolveStudioModel` 解析供应商连接，并按供应商协议交给回复适配器：`openai-compatible` 请求真实 `POST <base>/chat/completions`（`OpenAICompatibleReplyAdapter`），`openai-responses` 请求真实 `POST <base>/responses`。上游失败时会话进入失败状态并显示脱敏错误，**不会回退到 fixture 演示回复**；停止生成会中止上游请求并保留已收到的部分文本。当会话存在可用工具会话（真实模型 + 本机工具网关）且上游支持对应协议的工具调用时，适配器进入工具模式，会先读取本地 loopback `GET ${toolSession.endpoint}/tools`，再按所选协议在 `/chat/completions` 或 `/responses` 中携带对应 `tools` / `tool_choice:'auto'`，解析工具调用并顺序经 `POST ${endpoint}/call` 调用 `studio_*` 工具（详见上文专节与第 3.2、3.3 节）；fixture 模型不创建工具会话。

---

## 2. Windows 环境变量引用（外部 HTTPS 或有鉴权的本地服务）

### 2.1 专用 `key/url` 配对规则

供应商的凭据引用只接受：

```text
env:MATRIX_STUDIO_KEY_<NAME>
```

- `<NAME>` 只能包含 **大写字母、数字、下划线**（`[A-Z0-9_]+`），例如 `MYSTUDIO`。
- 后端进程只读取由同一个 `<NAME>` 推导出的两个环境变量：
  - `MATRIX_STUDIO_KEY_<NAME>`：真实密钥，**只放在后端进程环境变量中**；
  - `MATRIX_STUDIO_URL_<NAME>`：与该供应商服务地址**规范化后完全一致的完整 base URL**。
- 只有两者同时存在、URL 匹配、且供应商地址策略合法时，凭据才可用（`ready`）。否则显示 **缺少凭据**，并在凭据说明中提示缺少哪个变量或不匹配。
- 每个供应商使用独立的 `<NAME>`，不要多个地址复用同一对变量。
- 外部地址只允许 HTTPS；回环地址可用 HTTP，也可选配本组变量。地址匹配按规范化完整 base URL 比较（协议、主机、端口、路径，以及末尾 `/` 归一化），不做前缀匹配。
- 设置页和 API **不接受明文密钥**，也不会回显已保存的密钥；旧的 `keychain:` 等旧引用会保留在数据库中但标记不可用，并提示迁移到上述 env 引用。

示例（占位符，不是真实密钥）：

| 供应商服务地址 | 凭据引用 | 需要设置的环境变量 |
| --- | --- | --- |
| `http://127.0.0.1:8000/v1`（无密钥） | 留空 | 不需要 |
| `https://your-provider.example/v1` | `env:MATRIX_STUDIO_KEY_MYSTUDIO` | `MATRIX_STUDIO_URL_MYSTUDIO=https://your-provider.example/v1`；`MATRIX_STUDIO_KEY_MYSTUDIO=<YOUR_KEY_PLACEHOLDER>` |
| `http://127.0.0.1:8000/v1`（本机要求 Bearer） | `env:MATRIX_STUDIO_KEY_MYLOCAL` | `MATRIX_STUDIO_URL_MYLOCAL=http://127.0.0.1:8000/v1`；`MATRIX_STUDIO_KEY_MYLOCAL=<YOUR_KEY_PLACEHOLDER>` |

### 2.2 在 Windows 用户环境变量中设置

方式一：图形界面

1. 按 `Win + R`，运行 `sysdm.cpl`。
2. 打开 **高级** → **环境变量**。
3. 在 **用户变量** 中点击 **新建**，分别建立：
   - `MATRIX_STUDIO_URL_<NAME>`，值为供应商完整 base URL；
   - `MATRIX_STUDIO_KEY_<NAME>`，值为你的密钥。
4. 确定保存，关闭所有属性窗口。

方式二：PowerShell 写入用户级环境变量（使用占位符替换为你自己的值）：

```powershell
[Environment]::SetEnvironmentVariable(
  'MATRIX_STUDIO_URL_MYSTUDIO',
  'https://your-provider.example/v1',
  'User'
)
[Environment]::SetEnvironmentVariable(
  'MATRIX_STUDIO_KEY_MYSTUDIO',
  '<YOUR_KEY_PLACEHOLDER>',
  'User'
)
```

仅当前终端临时生效（适合本机试用；关闭终端即失效）：

```powershell
$env:MATRIX_STUDIO_URL_MYLOCAL = 'http://127.0.0.1:8000/v1'
$env:MATRIX_STUDIO_KEY_MYLOCAL = '<YOUR_KEY_PLACEHOLDER>'
npm start
```

注意：

- 用户级环境变量修改后，**已经在运行的 Node 后端、终端和桌面应用不会自动获得新值**。必须完全退出当前后端/终端（或桌面应用及托盘进程）再重新启动；`npm start` 需关闭旧终端后重新打开终端执行。桌面版请退出后重新启动。
- 不要把密钥写进仓库、`.env` 文件、供应商名称、地址或凭据引用输入框；本项目只从后端进程环境变量读取，不读取任意其他变量名。
- Windows 用户环境变量对本机同用户进程可读，不是密钥保险库；请使用权限受控的专用密钥，泄露后立即在供应商侧撤销/轮换。
- 新开的终端可用以下命令检查变量是否存在（不要打印密钥内容）：

```powershell
[bool]$env:MATRIX_STUDIO_KEY_MYSTUDIO
[Environment]::GetEnvironmentVariable('MATRIX_STUDIO_URL_MYSTUDIO', 'User')
```

确认环境变量已进入 **启动 Matrix Studio 的那个进程** 后，再到供应商页面填写凭据引用 `env:MATRIX_STUDIO_KEY_MYSTUDIO` 并保存，最后依次测试、探测、导入。测试连接前可先刷新供应商列表确认凭据状态为“已就绪”。

---

## 3. 上游接口要求（`/models` 与 `/chat/completions` 或 `/responses`）

供应商的 base URL 应指向满足以下接口的服务：两种协议都要求 `GET <base>/models`；会话真实回复按供应商协议调用 `POST <base>/chat/completions`（`openai-compatible`）或 `POST <base>/responses`（`openai-responses`）。**测试连接/探测/模型探测只调用 `/models`，不会调用或验证 `/chat/completions` 或 `/responses`**。确定性的浏览器主验收通过 `npm run test:e2e:studio-provider`（Chat Completions 回环受控上游）与 `npm run test:e2e:studio-provider-responses`（Responses 回环受控上游，门控流式 `POST /v1/responses` 与 usage）覆盖两条链路；另有后端/前端确定性测试与本机真实模型验证。不同厂商/代理可能对字段、鉴权或流格式有差异，不能仅凭自称“OpenAI 兼容”就假定已兼容，必须以实际联调结果为准，且本文只承诺已实测的本机环境与模型路径。

### 3.1 `GET <base>/models`

- 请求：`GET <base>/models`，无查询串；有可用凭据时带 `Authorization: Bearer <密钥>`。
- 成功响应：HTTP 2xx、合法 JSON、响应体不超过 1 MiB。支持：
  - 标准 OpenAI 列表：`{ "object": "list", "data": [ { "id": "model-id" }, ... ] }`
  - 或 `{ "models": [ ... ] }`
  - 或直接返回 JSON 数组（元素可为字符串或带 `id`/`model`/`name` 的对象）
- 模型 ID 必须匹配：`^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,99}$`；不匹配的条目会被忽略，重复 ID 去重，最多保留 1000 条。为空列表也是合法响应，但界面会提示未返回可用于导入的模型。
- 可选能力字段（显式元数据优先读取；视觉元数据缺省时用保守模型族启发式兜底，其余保守默认）：
  - 上下文窗口：`context_window`、`contextWindow`、`context_length`、`contextLength`、`max_context_length`、`maxContextLength`、`max_input_tokens`、`maxInputTokens`，也可放在 `capabilities` 对象内；默认 `0`。
  - 图文：顶层或 `capabilities` 内的 `vision`、`supports_vision`、`supportsVision`、`supports_images`、`supportsImages`；`capabilities.input.image` / `input.image`（布尔或含 `supported`/`enabled`/`vision` 的对象）；`modalities`（含 `modalities.input`）、`input_modalities`、`architecture.input_modalities`、`capabilities.input_modalities`、`capabilities.modalities` 中包含 `image`/`vision`。显式 `false` 或模态列表不含图片时视为纯文本（覆盖启发式）；上述元数据均缺失时，保守模型族启发式把 `gpt-4o/4.1/4.5/5/6`、`gemini-*`、`claude-3/4/5`、`grok 4–9` 等判为视觉，`deepseek/deepseek-v4-pro` 等文本族保持 `false`。导入后仍可在模型页手动编辑“支持图片输入”（手动开关有效）。
  - 推理：`reasoning`、`supports_reasoning`、`supportsReasoning`，或 `capabilities.reasoning`；默认 `false`。
- 本机代理实测：`/models` 返回的 `opencode-go/deepseek-v4.1-flash` 与 `opencode-go/gemini-4-argon` 模态包含 image（探测自动标记视觉），`deepseek/deepseek-v4-pro` 仅 `text`（纯文本）。
- 行为限制：不跟随 HTTP 重定向（3xx 直接失败）；默认超时 5 秒，可用后端环境变量 `MATRIX_STUDIO_HTTP_TIMEOUT_MS` 调整（本探测链路限制在 50–60000 ms，需重启）；响应体超过 1 MiB、无效 JSON、缺少模型列表字段都会明确失败。失败原因不包含响应体和密钥。

### 3.2 `POST <base>/chat/completions`（`openai-compatible`，真实会话回复）

- 请求：`POST <base>/chat/completions`，`Content-Type: application/json`，`Accept: text/event-stream`，请求体示例：

```json
{
  "model": "<远端模型 ID，即导入时的 code>",
  "stream": true,
  "stream_options": { "include_usage": true },
  "messages": [
    { "role": "user", "content": "<历史用户输入>" },
    { "role": "assistant", "content": "<历史助手回复>" },
    { "role": "user", "content": "<当前用户输入>" }
  ]
}
```

**工具模式（真实模型 + 会话工具可用时）**　当 Worker 为该代创建了工具会话且本机网关可达时，适配器先 `GET ${toolSession.endpoint}/tools`（本地 loopback 桥，不带 Authorization，最多 62 个 `studio_*` function 工具），随后每个 `/chat/completions` 请求体除上述字段外附带嵌套 `tools`（`{type:'function', function:{name:'studio_*', description, parameters}}`）与 `tool_choice:"auto"`；助手返回的 `tool_calls`（流式分片 index/id/name/arguments 或非流式完整 `tool_calls`）会以 assistant `tool_calls` + `role:"tool"` 消息回填，多个调用经 `POST ${toolSession.endpoint}/call` 顺序执行。每代最多 12 轮 LLM / 32 次工具调用（超限抛不可重试 `PROVIDER_TOOL_LOOP_LIMIT`），默认总超时 15 分钟（或显式配置的请求超时），停止/超时中止上游并取消未决审批，跨轮累计 usage，错误脱敏为 `TOOL_BRIDGE_UNAVAILABLE` / `TOOL_BRIDGE_ERROR`，未知工具/非法参数分别返回 `[TOOL_NOT_AVAILABLE]` / `[TOOL_ARGUMENT_INVALID]`，工具结果文本截断至 48000 字符、累计回复文本上限 4 MiB。上游必须支持 Chat Completions `tools` / `tool_calls` / `role:tool` 与流式响应；演示 fixture 模型不创建工具会话、保持纯文本。

- 有可用凭据时带 `Authorization: Bearer <密钥>`；无凭据本地服务不带该头。
- 历史与上下文：
  - 默认 `thread` 模式携带同一会话中此前公开的 user/assistant 轮次和当前输入；`fresh` 模式在指定轮次形成截断，只发送截断点之后的历史（`fresh` 轮本身及其后）；`anchor` 模式从显式引用的公开历史项开始加载；`latest` 按同样历史规则处理；
  - fixture 演示回复不会作为历史发给真实模型；上一轮失败/停止的记录按公开投影处理；
  - 最多加载当前输入之前的 500 条会话项；若模型 `contextWindow > 0`，按约 `字符数 / 4` 估算 token 并预留 1024 token 做历史裁剪，保留尽可能新的完整用户轮次起点；历史图片另按 1024 token/张估算；
  - 视觉模型的历史图片（已包含在 `agent-ide-13`）：`ReplyAdapterHistoryEntry` 可带历史图片附件；`generation-context.ts` 在 `thread`/`latest`/`anchor` 下从此前用户条目 payload 的 `attachmentIds`（回退回合快照）加载，仅模型支持的图片 MIME/大小，每用户轮最多 4 张、全历史最多 8 张（保留最新）；过期、缺失、已删除或不可读取的图片静默跳过，不使新生成失败；纯图历史轮对视觉模型可进入历史（纯文本模型跳过），`anchor` 上下文包含被锚定用户图片；助手回复仍必须非空。纯文本模型（`mimeTypes` 为空，含 OpenCode Go 固定模型与纯文本自定义模型）保持纯文本历史并跳过图片。历史用户消息带图片时 `messages` 中该条 `content` 为数组：正文非空时先放 `{ "type": "text", "text": "..." }`，每张图片放 `{ "type": "image_url", "image_url": { "url": "data:<mime>;base64,<...>" } }`；工具模式历史同样携带。
  - 用户可在每轮选择推理强度 `low`/`medium`/`high`（`auto` 不发送该字段）；只有模型配置为可调推理时才发送 `reasoning_effort`，否则会被拒绝（`CAPABILITY_UNSUPPORTED`）。
- 图片与文本/代码附件：
  - 仅当模型启用“支持图片输入”时允许图片；默认视觉模型支持 `image/png`、`image/jpeg`、`image/webp`，单文件不超过 8 MiB；未启用视觉的模型、不支持/超限的图片、非受支持附件 MIME，或不属于当前会话/已过期/缺失的附件都会在请求上游前失败（`CAPABILITY_UNSUPPORTED` / `ATTACHMENT_INVALID`）。
  - 当前轮有图片时最后一条用户消息的 `content` 为数组：正文非空时先放 `{ "type": "text", "text": "..." }`，每张图片放 `{ "type": "image_url", "image_url": { "url": "data:<mime>;base64,<...>" } }`；只发图片时正文可为空。
  - 文本/代码附件对所有模型路径（含 `openai-compatible`）均内联进当前用户正文（带标注的用户数据）：仅受支持的文本/代码 MIME、单文件 ≤128 KiB、单轮总计 ≤256 KiB、有效 UTF-8 且无 NUL/控制字符、拒绝可执行文件名；同一轮可混合图片与文本附件；内联正文只进入当前轮请求，不写入时间线用户条目（其 payload 仅保留 `attachmentIds`）或后续历史；OpenCode Go 行为不变（文本内联、图片拒绝）；PDF/二进制/音频/视频仍拒绝。
- SSE 响应要求（标准流式）：
  - 返回 HTTP 2xx 与 SSE 流（`Content-Type: text/event-stream`；也兼容 `application/json` 的非流式完整响应 `choices[0].message.content`）。
  - 逐行解析 `data:` 事件；支持 LF/CRLF/CR、跨网络分块拆分、注释行（`:` 开头）忽略、多行 `data:` 合并。
  - 增量文本取 `choices[0].delta.content`（字符串或 `{type:"text",text}` 数组）、`choices[0].message.content` 或 `choices[0].text`；`reasoning_content` 不会作为公开回复内容保存。
  - 以 `data: [DONE]` 结束（或流结束且已有完整事件）；最终可带 `choices: []` 的 usage 块。usage 可识别 `prompt_tokens`/`input_tokens`、`completion_tokens`/`output_tokens`，以及 `prompt_tokens_details.cached_tokens`、`input_tokens_details.cached_tokens`、`cached_input_tokens`、`cached_tokens`；请求 ID 取自 `x-request-id`/`openai-request-id`/`request-id` 响应头或流内 `id`。
  - 单个 SSE 行上限 1 MiB，累计回复文本上限 4 MiB；空回复、非法 JSON 事件、流内 `error` 字段、流中断都会失败。默认请求超时 60 秒，并随停止/中止信号取消上游请求；`MATRIX_STUDIO_HTTP_TIMEOUT_MS` 也可调整对话请求超时（本链路限制 50–600000 ms，需重启）。
  - 自动重试：最多 2 次，仅针对可安全重试的建连类网络错误（如 `ECONNREFUSED`、`ENOTFOUND`、`EAI_AGAIN`、`EHOSTUNREACH`、`ENETUNREACH`、`UND_ERR_CONNECT_TIMEOUT`）与 HTTP 429（尊重 `Retry-After`，最长等待 10 秒）。HTTP 500/503 等不会自动重放，也不回退 fixture；失败后由用户在界面重试/重新生成。
- 行为限制：不跟随重定向；错误信息只保留脱敏摘要，不写入上游响应体、重定向目标、Authorization 或密钥到 UI/API/日志/错误；非 2xx 状态分类为 `PROVIDER_AUTH_ERROR`(401/403)、`PROVIDER_NOT_FOUND`(404)、`PROVIDER_RATE_LIMITED`(429)、`PROVIDER_UNAVAILABLE`(408/503)、`PROVIDER_HTTP_ERROR`(其他 5xx)、`PROVIDER_REJECTED`(其他 4xx)、`PROVIDER_REDIRECT_BLOCKED`、`PROVIDER_TIMEOUT` 等。

### 3.3 `POST <base>/responses`（`openai-responses`，真实会话回复）

- 请求：`POST <base>/responses`，`Content-Type: application/json`，`Accept: text/event-stream`；有可用凭据时带 `Authorization: Bearer <密钥>`，无凭据回环服务不带该头。请求体示例：

```json
{
  "model": "<远端模型 ID，即导入时的 code>",
  "stream": true,
  "instructions": "<角色/工具系统说明>",
  "input": [
    { "role": "user", "content": [{ "type": "input_text", "text": "<历史用户输入>" }] },
    { "role": "assistant", "content": [{ "type": "output_text", "text": "<历史助手回复>" }] },
    { "role": "user", "content": [{ "type": "input_text", "text": "<当前用户输入>" }] }
  ]
}
```

- 历史与上下文：与 Chat Completions 相同的 `thread` / `fresh` / `anchor` / `latest` 规则、最多 500 条历史、按模型 `contextWindow` 估算裁剪（历史图片按 1024 token/张计入）、图片/文本附件限制与权限校验；角色/工具系统说明放入 `instructions`；多轮消息放入 `input` 数组（文本 `input_text` / `output_text`，图片 `input_image`）。视觉模型的历史用户消息带图片时该条 `content` 为数组：正文非空时先放 `{ "type": "input_text", "text": "..." }`，每张图片放 `{ "type": "input_image", "image_url": "data:<mime>;base64,<...>" }`（工具模式历史同样携带）；历史图片同样受每用户轮最多 4 张、全历史最多 8 张（保留最新）、仅模型支持 MIME/大小、过期/缺失静默跳过及纯图历史轮限制。纯文本模型保持纯文本历史并跳过图片。当前轮文本/代码附件与 Chat Completions 相同，内联进当前用户正文且不写入时间线或历史。用户选择推理强度 `low`/`medium`/`high` 且模型允许时附带 `reasoning: { "effort": "low" | "medium" | "high" }`（`auto` 不发送）。
- 响应解析：兼容 SSE 流式与 `application/json` 非流式完整响应。流式事件（逐行 `data:` 解析，沿用 Chat Completions 的 LF/CRLF/CR、跨分块拆分、注释与多行 `data:` 规则）包括：
  - `response.created`；
  - `response.output_text.delta`：增量文本；
  - `response.output_item.added` / `response.output_item.done`：记录 `function_call` 等输出项及其 `call_id` / `name` / `arguments`；
  - `response.function_call_arguments.delta` / `response.function_call_arguments.done`：流式 `function_call` 参数分片与完成片段；
  - `response.completed`：完成状态与 usage，读取 `input_tokens`、`output_tokens`、`input_tokens_details.cached_tokens`；
  - `response.failed` 或流内错误：脱敏为 `PROVIDER_STREAM_ERROR`（不泄露上游响应体/密钥/请求头）。
- **工具模式（真实模型 + 会话工具可用时）**　与 Chat Completions 使用同一本地工具网关（先 `GET ${toolSession.endpoint}/tools`，最多 62 个 `studio_*` function 工具，不带 Authorization）。请求体附带扁平 `tools`（`{ "type": "function", "name": "studio_*", "description": "...", "parameters": {...} }`）与 `tool_choice: "auto"`；解析 `function_call` 项（`call_id` / `name` / `arguments`，支持流式分片参数 `response.function_call_arguments.delta` 与 `done`），顺序经 `POST ${toolSession.endpoint}/call`（去除 `studio_` 前缀）执行，下一轮请求回放 `{ "type": "function_call", "call_id": "...", "name": "studio_*", "arguments": "..." }` 与 `{ "type": "function_call_output", "call_id": "...", "output": "..." }`。同样受每代 12 轮 LLM / 32 次工具调用（超限不可重试 `PROVIDER_TOOL_LOOP_LIMIT`）、默认工具循环总超时 15 分钟（显式配置请求超时则沿用）、停止/超时中止上游并取消未决审批、跨轮累计 usage、48000 字符工具结果截断与 4 MiB 累计回复文本上限约束；审批/权限、未知工具 `[TOOL_NOT_AVAILABLE]`、非法参数 `[TOOL_ARGUMENT_INVALID]`、桥错误 `TOOL_BRIDGE_UNAVAILABLE` / `TOOL_BRIDGE_ERROR` 与 Chat Completions 一致，均不泄露 endpoint/token/参数/上游响应体。
- 行为限制：不跟随重定向，错误脱敏，状态码分类为 `PROVIDER_AUTH_ERROR` / `PROVIDER_NOT_FOUND` / `PROVIDER_RATE_LIMITED` / `PROVIDER_UNAVAILABLE` / `PROVIDER_HTTP_ERROR` / `PROVIDER_REJECTED` / `PROVIDER_REDIRECT_BLOCKED` / `PROVIDER_TIMEOUT` 等；空回复、非法 JSON、流内错误、流中断都会失败。上游必须支持 Responses 协议的输入/事件与（启用工具时的）函数调用；演示 fixture 模型不创建工具会话、保持纯文本。

### 3.4 主验收结果（本机回环受控上游，非外部厂商验收）

`npm run test:e2e:studio-provider` 作为 Chat Completions 的确定性浏览器验收（运行前需 `npm run build`）。它启动真实构建的 Studio 页面、真实后端与临时 SQLite，以及临时回环 Chat Completions 兼容上游（实现 `GET /v1/models` 与流式 `POST /v1/chat/completions`），不使用页面请求拦截，也不需要真实密钥；`npm run test:e2e:studio-provider-responses` 则以同样方式启动 Responses 回环上游（`GET /v1/models` + 门控流式 `POST /v1/responses`），覆盖协议下拉选择 `OpenAI Responses`、keyless 回环供应商创建、测试/探测/UI 导入、流式增量与 `usage` 持久化（29/7/3）。Chat Completions 验收内容：

- 通过界面完成供应商创建（无密钥回环）、真实 `GET /v1/models` 测试连接、探测、勾选导入、在会话中显式选择导入模型；
- 受控上游真实收到 **5 次 `POST /v1/chat/completions`**：
  1. 首轮门控 SSE：完成前页面已显示首段增量文本，释放后显示完整真实回复，无 fixture 模板；
  2. 第二轮：请求携带第一轮真实 user/assistant 历史及当前问题；
  3. 取消：点击停止后上游请求被中止，保留已收到的部分文本，迟到分片不覆盖结果；
  4. 上游返回 HTTP 503：生成进入失败状态并显示脱敏错误，无 fixture 兜底回复；
  5. 重试恢复：对失败轮重新生成，沿用同一真实模型并收到成功流式回复。
- 同时验证：刷新页面从临时数据库恢复会话且不重发上游请求；虚构环境变量密钥不出现在上游请求头、浏览器 UI/存储、API 投影、后端日志或数据库文件中。
- 该结果只证明本机回环受控 Chat Completions 路径通过，**不代表任何外部厂商、云服务或第三方网关已验收兼容**；Responses 协议的确定性浏览器验收（`npm run test:e2e:studio-provider-responses`）、后端/前端确定性测试与真实模型验证见上文专节及第 7 节。

---

## 4. 首次启动与模型配置

正式启动使用干净的目录：**不会预置演示模型、演示回复、演示角色或“演示模式”横幅**，也不会自动创建通用对话/图文对话/青禾/发布简报等演示对象。默认会种子化真实 HTTP 供应商 **Magpie OpenCode Go** 与模型 **DeepSeek V4.1 Flash（Magpie）**（`http://127.0.0.1:3425/v1`、远端模型 `opencode-go/deepseek-v4.1-flash`、上下文 1,000,000、图文与推理、内置本地代理默认 key `magpie`），新空草稿自动选中并可直接对话。该默认供应商/模型可在设置中编辑、启停或删除。

若默认模型被停用/删除，首次打开会话页时会显示“连接你的第一个模型”引导：

- 如果本机已有 OpenCode CLI，可直接点击 **使用 DeepSeek V4.1 Flash**（OpenCode Go 本机 CLI）；页面随后显示真实来源横幅与目标，未连接时发送失败会给出具体错误与指引。
- 否则点击 **配置模型供应商** 进入设置 → 供应商，按本文第 1–3 节添加真实 HTTP 供应商并导入模型；也可点击 **从 Orca 导入** 迁移已有配置，或进入模型页查看 OpenCode Go 安装/登录指引。
- 添加并启用真实模型后，新空草稿会自动优先使用真实模型；在对象选择器中可显式切换。来源徽标/横幅会显示供应商名称和当前模型，不再出现“演示模式”。

仅在自动化测试或本地演示时，可通过环境变量 `RELAY_STUDIO_DEMO_CATALOG=1` 显式启用旧 fixture 演示目录（`mdl-chat`、`mdl-vision`、`ag-qh`、`bot-release` 等）。该模式下演示对象会明确标记 **演示**，回复由 `FixtureReplyAdapter` 生成，不访问外部服务；真实模型失败时不会回退到 fixture 模板，旧演示回复也不会作为历史发送给真实上游。正式启动不设置该变量，也不展示演示模式。

---

## 5. 常见错误处理

| 现象/错误 | 处理 |
| --- | --- |
| `VALIDATION_ERROR`：凭据引用格式错误 / 不接受明文密钥 | 只填写 `env:MATRIX_STUDIO_KEY_<NAME>`；不要把 `sk-...`、Bearer token 或旧式 `keychain:...` 填进新建供应商。外部 HTTPS 必须填凭据引用。 |
| 提示“旧凭据引用不可用；请迁移…” | 数据库中保留了旧的 `keychain:`/旧格式引用但不可用；编辑供应商，改为 `env:MATRIX_STUDIO_KEY_<NAME>`，并在后端设置匹配的 `MATRIX_STUDIO_URL_<NAME>` 与 `MATRIX_STUDIO_KEY_<NAME>` 后重启进程。 |
| `缺少环境变量 MATRIX_STUDIO_URL_<NAME>` 或“与供应商地址不一致” | 检查 Windows 用户/进程环境变量是否已进入启动的 Node 进程；确认 URL 与供应商 base URL 规范化后完全一致（协议、主机、端口、路径，通常含 `/v1`），末尾 `/` 会被归一化；不含 `?`/`#`/用户名密码；外部必须 HTTPS。修改环境变量后必须重启后端/桌面应用。 |
| 凭据状态“已就绪”但测试显示 HTTP 401/403 | 凭据引用与环境变量配对正确只代表已登记并可匹配；密钥本身可能错误/过期或服务要求不同鉴权。更新 `MATRIX_STUDIO_KEY_<NAME>` 后重启进程再测试；不要把密钥写入设置页。 |
| 会话生成失败 `PROVIDER_AUTH_ERROR` / `PROVIDER_NOT_FOUND` / `PROVIDER_REJECTED` | 上游拒绝鉴权、地址或模型不存在、或返回其他 4xx；检查 `/models` 是否仍可用、模型 ID、密钥与上游地址。此类失败不可自动重试，也不回退 fixture。 |
| 会话生成失败 `PROVIDER_HTTP_ERROR` / `PROVIDER_UNAVAILABLE`（含 503） | 上游返回 5xx/503 或超时；预览中不会伪造成功或模板回复。确认上游恢复后在界面重试/重新生成，会创建新的 generation 再次请求真实模型。 |
| `PROVIDER_RATE_LIMITED`（429） | 适配器会自动重试最多 2 次并遵守 `Retry-After`（上限 10 秒）；仍失败则停止并显示错误。 |
| `PROVIDER_REDIRECT_BLOCKED` | 上游返回 3xx 重定向被拒绝且目标不会收到请求；请把供应商地址改成最终 base URL，不要依赖重定向。 |
| `PROVIDER_TIMEOUT` / `PROVIDER_NETWORK_ERROR` / `PROVIDER_STREAM_INTERRUPTED` | 检查本机/上游服务可用性、DNS/端口与网络；确认 `MATRIX_STUDIO_HTTP_TIMEOUT_MS` 配置适合当前响应速度；流中断会保留已有错误信息但不会产生完成回复。 |
| 会话生成失败空回复 / SSE 协议错误 / 内容过大 | `openai-compatible` 确认 `POST /chat/completions` 返回标准 SSE，`choices[0].delta.content` 为非空文本，不能发送 `error` 事件；`openai-responses` 确认 `POST /responses` 返回标准 Responses 事件（`response.output_text.delta`、`response.completed` 等），`response.failed`/错误会被脱敏为 `PROVIDER_STREAM_ERROR`；两种协议均为单行不超过 1 MiB、累计回复不超过 4 MiB。 |
| 图片输入失败 `CAPABILITY_UNSUPPORTED` / `ATTACHMENT_INVALID` | 仅支持图片（默认 `image/png`/`image/jpeg`/`image/webp`，单张不超过 8 MiB），且模型必须启用“支持图片输入”；普通文本/PDF/音频等附件会在请求上游前失败。检查附件属于当前会话、状态正常且未过期；如上游 `/models` 未声明视觉能力，可在模型页编辑启用后重试。 |
| `CAPABILITY_UNSUPPORTED` / “暂不支持协议” | 当前支持 `openai-compatible`（OpenAI Chat Completions）与 `openai-responses`（OpenAI Responses）；Anthropic/Gemini/Ollama 尚未接入，后端对其测试/探测/导入/解析返回 `422 CAPABILITY_UNSUPPORTED`。若上游实际提供 OpenAI Chat Completions 或 Responses 接口，请新建供应商或编辑历史记录选择对应协议后重新探测；历史 `anthropic`/`gemini`/`ollama` 供应商保存时会迁移为默认协议 `openai-compatible`。 |
| 测试连接 HTTP 404 | 检查 base URL 是否填了完整路径（通常 `.../v1`）；测试请求的是 `GET <base>/models`，不要填到 `/chat/completions` 或包含查询串。 |
| 测试/探测超时 | `/models` 探测默认 5 秒超时；确认本地上游已启动且端口正确，或临时提高 `MATRIX_STUDIO_HTTP_TIMEOUT_MS`（探测上限 60000 ms，重启生效）。不要依赖重定向。 |
| 响应无效 JSON / 缺少模型列表 / 超过大小限制 | 确认 `GET /models` 返回 2xx 与合法 JSON（`data`/`models` 数组或数组），且响应体小于 1 MiB；模型 ID 只允许字母、数字及 `_ . : / -`，且首字符为字母或数字。 |
| 探测成功但导入为空/全部跳过 | 导入按 `供应商 + 模型 ID` 去重；已导入模型会标记“已导入”并跳过。若探测列表为空，检查上游是否加载模型以及是否需要鉴权。 |
| 模型探测失败“供应商模型列表中未找到 `<code>`” | 上游 `/models` 当前必须仍包含该精确 ID；重新探测供应商确认列表，必要时编辑模型修正模型 ID 或重新导入。 |
| 模型解析失败 `MODEL_UNAVAILABLE` / 供应商停用 / 凭据不可用 | 确认模型和供应商均已启用、凭据状态不是“缺少凭据”；fixture 模型不会被真实供应商运行时解析；外部 HTTPS 地址需与 `MATRIX_STUDIO_URL_<NAME>` 匹配。 |
| `409 VERSION_CONFLICT` / 探测批次已过期或失效 | 配置在探测后被修改、版本变化或批次过期（5 分钟）；刷新页面，重新探测后重新导入。 |
| 供应商删除失败 `RESOURCE_IN_USE` | 仍有模型引用该供应商。可先停用供应商/模型；当前接口不提供强制级联删除，保留记录或迁移模型后再处理。 |
| 导入成功但会话仍找不到模型 | 在会话底部“切换对象”中显式选择导入的模型；确认供应商和模型均为“已启用”，模型探测通过。导入后已刷新目标，必要时刷新页面。若使用旧测试数据目录仍看到演示对象，可删除旧数据目录后重启，或不要设置 `RELAY_STUDIO_DEMO_CATALOG=1`。 |

---

## 6. 数据位置与备份

- Web / `npm start` / `npm run dev` 默认数据根目录：`backend/data`（相对于项目根目录）。
  - SQLite 数据库：`backend/data/relay.db`
  - 其他运行时数据：附件存储、`artifacts/`、`logs/`、`tmp/` 等位于同一数据根目录下。
- 可用 `RELAY_DATA_DIR` 覆盖数据根目录，用 `RELAY_DB_PATH` 覆盖数据库路径；`npm start` 启动器默认把 Worktree 根设为 `%USERPROFILE%\.relay-worktrees`（可用 `RELAY_WORKTREES_ROOT` 覆盖）。
- Windows 便携桌面版：数据与日志在解压目录下的 `data\`、`logs\`（由便携标记文件决定）；安装后的桌面版使用 Tauri 应用数据目录，具体以该进程收到的 `RELAY_DATA_DIR` / 日志为准。
- 供应商数据库记录保存的是名称、协议、脱敏/服务地址、环境变量**引用名**与状态，不保存真实密钥值；真实密钥只存在于后端进程环境变量中。日志、探测批次、附件和会话数据仍可能包含请求内容/模型输出，请按隐私数据保护。
- 升级前请停止服务并备份整个数据目录（至少 `relay.db` 及伴随的 SQLite WAL/SHM 文件）；不要提交数据目录到仓库。

---

## 7. 试用范围与已知边界

近期已接入并校准的能力（与真实供应商主验收相互独立）：

- 对话分支与“编辑并重发”：从消息创建独立新会话并预填正文/目标/项目范围，不修改原会话，不会自动发送；
- 审批 UI 明确提供“批准/拒绝”（需填写公开说明）；Agent/Bot 档案请求答复会写入真实 Studio 会话与回复轮次，不自动授权工程任务；
- 自动化支持禁用；正式运行按 `timeout_sec` 计时，超时停止底层工作并记为失败；存在活动运行时拒绝删除；
- Diff 行内批注与 Review 本地交接包：可导出摘要、变更、验证证据与签收记录，不联网、不自动推送/合并或创建 PR/Issue；
- 内嵌浏览器实时 CDP screencast 画面与精确本地 dev 预览；桌面后台通知与活动任务关闭保护；OpenCode Go 推理强度与受控临时目录/CLI TEMP 修复；
- SSH 远程项目登记/校验，选中后文件、Git、worktree 与远程终端按项目根运行；SSH 工作台新增独立的“运行任务”面板，可在远程项目根或远程工作树中运行白名单引擎 `pi`/`dsh`/`opencode`/`git`（只读参数）/`shell`，支持流式输出、取消/关闭与真实退出状态；**该执行入口尚未合并进本地 Studio 任务调度器，不走本地工程任务审批/预算链路**；
- Forge（仅本地操作员，交付页）：离线检测系统 `gh`/`glab` 安装与版本，不保存 Token；只读读取 GitHub/GitLab Issue 与 Checks；创建 PR/MR 必须在确认弹层显式确认后才真实调用系统 CLI，不自动 commit/push/merge；`gh`/`glab` 不可用或远端不受支持时明确提示，并可复制回退的新建 PR 链接或交接 Markdown；
- 本地并行工作树（Git 工作台）：列出真实 `git worktree`，按分支/base 创建本地 linked worktree，受控删除须显式确认并校验 HEAD，仅限受控工作树且拒绝主工作树/锁定/使用中/未受控项，脏工作树需二次确认并显式强制删除（可能丢失未提交改动，分支保留）；终端可在启动前选定受控 linked 工作树；
- QuickSwitch 全局搜索（`Ctrl+K`）：结合本地条目与服务端只读搜索真实会话、项目、角色/模型、技能、编排（工作流与运行）、自动化与协作空间，支持键盘导航；结果脱敏并限量，不伪造条目或执行命令；
- Git 远端只读卡与 Review 交接包：读取本地 `git remote`/上游并脱敏，仅为 GitHub/GitLab/Gitea 安全地址生成 compare 与新建 PR 链接，点击时复制/打开，不自动 fetch、push、合并或创建 PR（Forge 创建 PR/MR 是独立的显式确认动作）；
- 编辑器 Markdown 安全预览/分栏（原始 HTML 作为文本、仅允许 http(s)/mailto 链接）与 CSV/TSV 表格视图（最多 500 行 × 32 列并提示截断）；
- 主题浅色/深色/跟随系统持久化并实时响应系统切换；桌面恢复窗口位置、大小与最大化（越界自动收敛）；
- `matrix` CLI 入口 `node bin/matrix.mjs --help`，详见 [STUDIO_CLI.zh-CN.md](STUDIO_CLI.zh-CN.md)；重新打包后的便携包提供根 `matrix.cmd` 与内置 Node。第六阶段 Forge/工作树写入/QuickSwitch/SSH 远程任务仍无 CLI 命令，仅桌面工作台与现有 REST API 可用；第七阶段已新增 `session-permission` 与 `tool-approvals` CLI 命令（仅 operator 写入，受限 agent token 返回 403）；当前构建未签名（已提供可选签名管线）；SSH 远程任务尚未并入本地任务调度；外部 LSP 已按本机语言服务器接入（Python/Java/Go/Rust/TypeScript/JavaScript，未安装时明确不可用），仍无内嵌 DAP 多语言断点调试界面（IDE 调试为 Node Inspector/CDP）。

本次已接入真实请求并通过主验收的范围：

- OpenAI 协议供应商（`openai-compatible` Chat Completions 与 `openai-responses` Responses）的新增/编辑/启停、协议选择/保留与历史协议迁移，地址规范化与本地/外部策略校验；
- 本地无密钥回环 HTTP base URL（`127.0.0.1`/`localhost`/`::1`，通常以 `/v1` 结尾）；
- Windows 环境变量凭据引用 `env:MATRIX_STUDIO_KEY_<NAME>` 与 `MATRIX_STUDIO_URL_<NAME>` 的配对、状态显示与迁移提示；
- `GET /models` 连接测试、供应商模型探测、导入所选模型、模型探测；
- 首次启动的“连接你的第一个模型”引导、在模型目录和会话对象选择器中选择真实目标，以及正式启动不出现演示模式；
- 真实模型会话回复：`StudioGenerationWorker` 对非 fixture 模型解析供应商连接并按协议调用 `POST <base>/chat/completions` 或 `POST <base>/responses`，支持流式增量显示、历史上下文、图片附件、推理强度、停止取消保留部分文本、上游失败无 fixture 兜底、失败后重试恢复、刷新恢复持久化、错误与凭据脱敏。`npm run test:e2e:studio-provider` 在本机回环受控 Chat Completions 上游验收 `/chat/completions` 路径通过（上游真实收到 5 次 POST），`npm run test:e2e:studio-provider-responses` 在本机回环受控 Responses 上游验收 `/responses` 路径通过（门控流式事件、增量渲染、usage 29/7/3、62 个扁平工具与凭证/错误脱敏），后端确定性测试另覆盖 Responses 流式/非流式/工具/错误/限额与供应商运行时/目录，前端测试覆盖协议选项/辅助函数，并有本机真实模型双协议端到端验证：baseURL `http://127.0.0.1:3425/v1`、模型 `opencode-go/deepseek-v4.1-flash`、本机环境变量注入密钥，两种协议分别验证适配器流式文本+usage，以及 Studio API 全流程（创建供应商、`/models` 测试、探测、导入模型、需审批的 `create_space` 批准后真实创建并在回复中引用结果、`full_access` 自动执行 `run_command` 并核验真实 stdout 标记）。该验证只针对此本机环境与模型，不是对所有云厂商的兼容承诺；验证脚本保留在仓库外。启用会话工具的真实模型另由后端定向测试与本地真实模型端到端验证覆盖双协议本地工具桥调用。

明确不在本次“真实供应商验收”承诺内或存在边界：

- Anthropic Messages、Gemini、Ollama 等其它协议未接入，会明确返回 `422 CAPABILITY_UNSUPPORTED`（“暂不支持协议”）；当前可用协议为 `openai-compatible` 与 `openai-responses`，不要把未支持的协议当作可用供应商。
- 主验收使用 **本机回环受控兼容上游**，不是任何外部厂商、云服务、代理或第三方网关的验收；不对其兼容性、配额、计费、数据合规与模型质量做保证或背书。请以实际配置后“测试连接/探测/模型探测”和真实联调结果为准。
- 测试/探测只验证 `GET <base>/models` 与模型 ID 存在，不会调用 `/chat/completions` 或 `/responses`；真实对话还依赖上游正确实现第 3.2 节的 `/chat/completions` 契约或第 3.3 节的 `/responses` 契约（含对应流式事件/工具协议）。上下文窗口、视觉、推理能力字段仅作配置/展示与请求参数依据，上游真实能力与生成质量需自行确认。
- 附件支持 PNG/JPEG/WebP 图片（单张 8 MiB 上限且模型启用视觉，可粘贴/拖拽/选择上传并纯图发送）与受控文本/代码附件（单文件 ≤128 KiB、单轮总计 ≤256 KiB、受支持 MIME、有效 UTF-8、无 NUL/控制字符、拒绝可执行文件名；正文内联进当前轮且不写入时间线或后续历史，对自定义 HTTP、fixture 与 OpenCode Go 均生效）；OpenCode Go 文本模型与纯文本模型明确拒绝图片，视觉模型的多轮历史按限制携带此前图片（每用户轮最多 4 张、全历史最多 8 张）。PDF、二进制、音频、视频仍不支持；多模态图片理解能力取决于上游实现。
- 无工具会话时，HTTP 对话解析仅处理文本内容与 usage；Chat Completions 的 `reasoning_content` 不展示不落库；非标准 SSE/非流式响应可能无法兼容。真实模型启用会话工具后，`openai-compatible` 按标准 Chat Completions 嵌套 `tools` / `tool_calls` / `role:tool` 协议处理工具调用（详情见上文专节与第 3.2 节），`openai-responses` 按 Responses 扁平 `tools` / `function_call` / `function_call_output` 协议处理工具调用（详情见第 3.3 节）；上游必须实现所选协议的工具协议与流式响应，非标准扩展、其他工具协议或未实测云厂商不在兼容承诺内。OpenCode Go 的会话工具（`studio_*`）走独立本机 MCP 桥与权限审批，不经过该 HTTP 协议。
- 工作区中其它 Studio 模块（项目动作、终端、编辑器、浏览器、SSH、Forge、MCP、工作流、自动化、QuickSwitch 等）有各自独立的实现边界，不属于本指南的供应商试用验收范围；其中终端为真实 ConPTY/POSIX PTY + xterm（可选定受控工作树），Monaco 工作区编辑器支持文件树、多标签、冲突处理、TS/JSON/CSS 诊断/补全/转到定义/格式化及 Markdown 安全预览/分栏、CSV/TSV 表格视图，内嵌浏览器是系统 Edge/Chrome 的 CDP 画布（非原生嵌入式），SSH 使用系统 OpenSSH 并严格校验 `known_hosts`（不支持保存密码，支持远程项目登记/校验并按项目根运行文件/Git/worktree/终端，以及独立的 SSH 远程任务面板：引擎白名单 `pi`/`dsh`/`opencode`/`git`（只读）/`shell`，流式输出/取消/真实退出状态；该远程任务尚未合并进本地 Studio 任务调度器，本地任务调度不会调度 SSH 远程项目/工作树）。本地并行工作树支持列表/创建/受控删除，终端可选择受控工作树；交付页 Forge 集成仅本地操作员可用，检测系统 `gh`/`glab`、只读读取 Issue/Checks、显式确认后创建 PR/MR，不保存 Token、不自动 push/merge；QuickSwitch 搜索真实会话/项目/角色/技能/编排/自动化/空间但不执行动作。第七阶段的会话权限与 AI 会话工具调用对 OpenCode Go 与支持工具协议的自定义 HTTP 真实模型（`openai-compatible` Chat Completions 或 `openai-responses` Responses）生效（默认询问批准，新会话默认权限可在设置 → 会话权限 调整），演示 fixture 模型仍纯文本，PI/DSH 工程任务流程不变；相关工具不是 OS 沙箱，`full_access` 不扩大工具范围或管理接口。`matrix` CLI 已新增第七阶段 `session-permission` 与 `tool-approvals` 命令，第六阶段 Forge/工作树写入/QuickSwitch/SSH 远程任务仍无 CLI 命令。当前构建未签名（已提供可选 Authenticode 签名管线，需自备证书）；已接入按本机语言服务器可用的外部 LSP（Python/Java/Go/Rust/TypeScript/JavaScript 诊断/补全/悬停/转到定义；不自动安装服务器，Java 需本机 JDK 21+ 与 jdtls，仍无内嵌 DAP 多语言断点调试界面；IDE 调试为真实 Node Inspector/CDP，可外接 DevTools/VS Code）；空间独立 worktree 与回复会话 fork 已提供真实 Git worktree；自动化支持内置周期与自定义 RRULE（月/年/间隔/多日/多时间/COUNT/UNTIL）、预检/重试、SSE 事件刷新与目标驱动真实执行；外部 MCP 调用/同步/资源/提示词与项目测试执行已分别由 MCP 客户端和 IDE 测试/调试链路提供。本轮重建前的旧版 RC2 / agent-ide-09 / agent-ide-10 不含第七阶段完整能力（最新重建的 RC2 已包含；`agent-ide-10` 含第七阶段初版），`agent-ide-11` 已包含第七阶段完整能力但不含 `openai-responses` 双协议支持；`agent-ide-12` 已包含双协议与完整第七阶段能力但不含桌面多模态增强；`agent-ide-13` 已包含桌面多模态增强；`agent-ide-14` 已包含「从 Orca 导入」；`agent-ide-15` 已包含插件市场、真实 MCP 客户端与 IDE 测试/调试链路；`agent-ide-16` 已包含 IDE 内嵌 Node Inspector 调试面板、扩展 Orca 迁移、OpenCode v2 工程引擎与自动化真实预检；`agent-ide-17` 包含外部 LSP、空间独立 worktree/fork、目标驱动真实执行、自动化重试/失败事件、Orca 迁移向导、MCP 会话池/资源与提示词、OpenCode 真实任务 stdin 修复与可选签名管线（ZIP SHA-256 `f2f2748a9d45151b80503cdb4e4a99bd8ad2b0d63358933af94521500df7f2a1`）；`agent-ide-18` 为当时最新已构建的历史便携包，额外包含 Java LSP（`jdtls`/`jdt-language-server`）、真实 LSP 服务器 URI/Windows shim 兼容与慢服务器诊断重试、自定义 RRULE 自动化与前端 SSE 刷新（ZIP SHA-256 `62224b851838a749c142af2dd99121bae844f88bf872a262d78044deb6acffd6`）。

## agent-ide-19 增补：外部 MCP 工具、自动化后台常驻/取消、SSH 调度与 Orca 插件/历史会话迁移

- **外部 MCP 工具进入模型工具循环**：在会话工具网关中按运行时作用域动态挂载管理员已授权的外部 MCP 工具（`studio_mcp__<server>__<tool>`）。仅挂载 `enabled=1`、凭据就绪、按项目与会话目标范围匹配且工具 `allowed=true` 的服务器工具；名称经确定性清洗并自动消解冲突，最多 64 个，OpenAI Chat Completions / Responses 工具目录上限提升到 126。外部工具复用会话权限审批卡（默认按 `execute` 类别）、`studio_tool_calls` 时间线审计、参数/结果脱敏与超时；同时把脱敏调用摘要写入 `studio_mcp_calls`（含服务端/工具/项目与目标、状态、预览与错误）。未授权/越权/已停用的工具返回 `TOOL_NOT_FOUND` 或 `MCP_TOOL_FORBIDDEN`，不会执行也不会泄漏凭据；`tools_json` 未同步或未授权前不会出现在模型工具列表。验证：`backend/test/studio-external-mcp-tools.test.ts`（真实 stdio MCP 夹具挂载、作用域/目标过滤、审批、密钥脱敏、双审计与自动执行）。
- **自动化后台常驻、启动恢复与运行中取消**：定时自动调度默认开启（`studio_settings.automation_scheduler_enabled` 未设置时为开启；页面开关或 `RELAY_STUDIO_RUNTIME_TICK_MS` 可覆盖）；`GET /studio/automations/runtime` 新返回 `queuedRemoteRuns`、`activeRemoteRuns`、`recovery` 与 `residentDaemon` 状态。`PATCH /studio/automations/runtime` 支持 `residentDaemonEnabled`：开启后由独立无头后端常驻进程（默认 `127.0.0.1:4089`，可用 `RELAY_STUDIO_DAEMON_PORT` 改端口；状态文件 `<dataDir>/studio-automation-daemon.json`、日志 `<logsDir>/studio-automation-daemon.log`；与主后端共享 SQLite 并通过事务派发声明避免重复触发）在桌面窗口/主后端退出后继续调度到期规则；停止开关、幂等启动与进程内不递归启动均有保护。启动时执行 `recoverOnStart`：服务重启前停在 `dispatching` 且无调度回执的运行标记为 `failed` 并说明未启动、不会伪装执行；其他进行中运行按真实底层状态恢复；超过 720 分钟宽限期（另含 120 秒启动宽限）的错过计划记录 `skipped_missed` 并推进到下一次计划，不再补跑。新增 `POST /studio/automations/:automationId/runs/:runId/cancel`（`{reason?}`，`Idempotency-Key`）：取消 `awaiting_approval`/`dispatching`/`queued`/`running`/`retry_scheduled` 运行，停止底层回复生成、撤回排队任务输入或停止在途执行尝试/远程 SSH 任务，并写 `cancel_requested_at` 防止同步覆盖；重复取消幂等，终态返回 409。自动化页面新增取消运行按钮、SSE 事件刷新与恢复/守护状态展示。验证：`backend/test/studio-automation-daemon.test.ts`（控制器启动参数/健康检查/停止/失败/不递归）、`backend/test/studio-automation-ssh.test.ts`（恢复与宽限跳过）与更新后的 `backend/test/studio-workflows.test.ts`、`backend/test/studio-automation-permission.test.ts`。
- **SSH 远程项目/工作树接入 Studio 任务调度**：自动化新增可选 `ssh` 配置（`projectId` 远程项目、`engine` 为 `shell|opencode|pi|dsh`、`worktreeId` 或 `remotePath` 二选一、`approval` 默认 true、`maxConcurrent` 1–10 默认 1）。创建/更新时校验远程项目/主机存在、启用、认证受支持、路径语法与互斥范围；派发前仍由 SSH 运行时校验工作树/路径位于远程项目根目录内。定时/重试运行在该配置要求审批时进入 `awaiting_approval`（不创建 SSH 任务），通过 `POST /studio/automations/:automationId/runs/:runId/approval`（`{action:'approve'|'reject', reason?}`）批准后派发或拒绝取消；手动正式运行视为操作员已批准。每个远程项目按 `maxConcurrent` 控制并发预算，超出的运行进入 `queued` 并由运行时推进循环（FIFO）在槽位释放后自动派发；远程任务失败按既有 `retryMax`/`retryBackoffSec` 调度重试，日志通过运行详情 `sshTask`（状态、退出码、说明与最近 4000 字符输出/截断标记）返回；取消运行会真实取消远程任务。SSH 引擎/启动归属记录为 `automation:<id>`；任务结果不会伪造成功。验证：`backend/test/studio-automation-ssh.test.ts`（作用域校验、审批/拒绝、预算排队、补位、重试、日志、取消与派发失败）。边界：SSH 路由已接入自动化定时调度与手动正式运行；目标驱动/手动工作流步骤仍由本地执行者执行，本轮未新增 SSH 工作流步骤。
- **Orca 插件与历史会话迁移**：Orca 导入新增数据型插件与历史会话候选（只读扫描 `orca/plugins/*` 的 `orca-plugin.json` 与 `agent-session-domain.db`；不修改 Orca 原文件，源库哈希在测试中校验不变）。插件：数据型插件（`execution=data` 且无 `main`）导入为默认停用的本地参考记录（`studio_plugins.manifest_json.source='orca'`、保留贡献声明摘要，出现在插件市场/已安装列表但不会执行 Orca 代码）；含可执行代码的插件（`main` 或非 data execution）拒绝并说明原因；`contributes.mcpServers` 创建停用的 `studio_mcp_servers` 占位并关联插件资源，来源 `env` 值不会复制（仅提示手动配置）。历史会话：只读读取 `agent_session_records`/`journal_items`，仅导入用户/助手文本消息（忽略 reasoning/tool/空消息；每会话最多最近 300 条、单条 20,000 字符、会话总 1.2M 字符，超限截断并标注）；对私钥块、`sk-*`、GitHub PAT、AWS key、Slack token、Bearer 与 `password/secret/token/api_key` 赋值执行脱敏并统计；为每个会话新建 Studio 会话（按工作区路径匹配现有项目则关联），保留时间顺序与 `importedFrom:orca` 元数据；通过 `studio_orca_import_sessions` 去重映射，重复导入返回 `skipped`。导入向导新增插件与历史会话勾选、数量与原因展示；接口 `GET/POST /studio/import/orca` 选择体新增 `plugins`/`sessions`，结果项新增 `pluginId`/`conversationId`。验证：`backend/test/studio-orca-plugins-sessions.test.ts`。
- **便携包与验收**：`agent-ide-19` 未签名便携包位于 `artifacts/desktop/agent-ide-19/`（目录与 ZIP），ZIP SHA-256 为 `a1ce00b19f963fe0aec9a52fc6cf5c3fb48efdf0233d95608573f2d2621678ae`，manifest 中 archive/executable 哈希与本机复算一致且 `authenticode.signed=false`；历史便携包 `agent-ide-11`–`agent-ide-18` 未被覆盖。本机复验：`npm --prefix frontend test`（289 项通过）、`npm --prefix frontend run typecheck`、`npm --prefix frontend run lint`（仅既有 warning）、`npm run build`、便携包冒烟 `desktop-portable-smoke.mjs` PASS、全新解压副本 `desktop-portable-single-instance.mjs` 全部列出的 7 项检查 PASS（SI-00/01/02/03/04/05/08）、真实常驻守护 smoke `REAL_DAEMON_SMOKE_PASS`（经运行中的主后端 PATCH `residentDaemonEnabled=true` 拉起独立无头守护并验证健康检查与停止清理）。浏览器 E2E 复验：`studio-orca-import.mjs`、`studio-prototype-smoke.mjs` 与 `studio-plugins.mjs` 均 PASS。后端新增/更新验收：`backend/test/studio-external-mcp-tools.test.ts`（1 项：真实 stdio MCP 工具挂载、作用域/目标过滤、审批、脱敏、双审计）、`backend/test/studio-automation-ssh.test.ts`（3 项：SSH 配置校验、审批/排队/重试/日志/取消、启动恢复与宽限跳过）、`backend/test/studio-automation-daemon.test.ts`（3 项：守护控制器启动/停止/失败/不递归与运行时开关持久化）、`backend/test/studio-orca-plugins-sessions.test.ts`（1 项：数据插件与历史会话迁移、脱敏、去重与源库只读）、更新 `studio-workflows.test.ts`/`studio-automation-permission.test.ts` 的默认常驻调度断言及 `studio-openai-tool-session.test.ts`/`studio-session-tools-runtime.test.ts` 的目标作用域断言；全量后端 `npm --prefix backend test` 共 716 项：715 通过、1 项按环境跳过、0 失败。
