# Matrix Studio 0.2.0 候选版用户指南

> 面向愿意提前试用的开发者。当前是 **0.2.0 候选版**，不是全功能正式版；暂不承诺代码签名、全部功能可用或所有引擎/供应商组合。

## 默认分发包：0.2.0 RC2（本地构建）

本说明对应的默认分发候选包仅位于仓库本地相对目录，未提供公开下载地址；构建仍未签名。

- 压缩包：`artifacts/desktop/release-0.2.0-rc2/Matrix-Agent_0.2.0_x64-portable.zip`
- 版本：`0.2.0`（Windows x64 便携版）
- 大小：49,148,279 字节
- ZIP SHA-256：`af0687291090bb9a5af61517a76f013d6b128fa65bbe7c00cbd7affcae0d0f68`
- `Matrix Agent.exe`：6,788,096 字节，SHA-256 `70481ab671ff2186ebc29ef6038f48200aa76c531db1e8f3a81d40fb648d4160`

**RC2 验收**：从 ZIP 全新解压后，桌面单实例 9 项检查与窗口冒烟均通过。供应商、真实 Go 和跨仓恢复记录来自 RC1。详见[校验指南](STUDIO_VERIFY.zh-CN.md)。

> **阶段说明**：下方 RC2 压缩包是第五、第六、第七阶段改动前的本地构建，尚不含内置 `relay/cli`、`matrix.cmd`、窗口状态恢复，以及第六阶段的 Forge、本地并行工作树、QuickSwitch 全局搜索与 SSH 远程任务面板，也不含第七阶段的会话级权限与 AI 会话工具调用；当前源码还包含全局默认会话权限设置、全局待处理 AI 工具审批面板、自定义 OpenAI 兼容 HTTP 真实模型工具调用与 `matrix` 会话权限/工具审批 CLI 命令（将进入待构建的下一便携包 `agent-ide-11`）。这些能力位于当前源码，需重新执行桌面准备与便携打包后才会进入新 ZIP。既有 RC2 / agent-ide-09 / agent-ide-10 等历史便携包同样不含本轮能力（`agent-ide-10` 含第七阶段初版，但不含全局默认设置、全局待审批面板、自定义 HTTP 工具调用与新 CLI 命令）。

Matrix Studio（桌面程序名 **Matrix Agent**）是一个本地优先的多项目 AI 协作工作台：把本机 Git 仓库接入项目，在对话里使用真实模型，在工程任务里让本机 PI 或 DSH 先只读规划、经你授权后在隔离 worktree 中修改并留下完整文件证据；还提供手动工作流与审批门、Git 只读比较与受保护切换、协作空间和离线可读记录。当前源码还提供会话级权限、全局默认会话权限设置、全局待处理 AI 工具审批面板，以及 OpenCode Go 与支持工具协议的自定义 OpenAI 兼容 HTTP 真实模型的受限 AI 会话工具调用（默认询问批准，演示 fixture 模型与 PI/DSH 工程任务流程不变）。**签收只冻结交付记录，不会替你合并或推送代码。** 仓库同时提供零新增依赖的 `matrix` CLI（`node bin/matrix.mjs --help`），仅通过现有 REST API 查询与管理项目、会话、任务、审批、会话权限、AI 工具审批及只读 Git/工作树/自动化信息，详见 [Matrix Studio CLI 中文说明](STUDIO_CLI.zh-CN.md)。

## 3 步启动

1. **解压并启动**：把 Windows x64 便携 ZIP 完整解压到可写目录，双击 `Matrix Agent.exe`。需要 WebView2 Runtime 与本机 Git；Node.js 已随包内置。当前候选构建可能未签名，如出现系统安全提示，请按系统或组织流程处理，不要绕过验证。
2. **配置模型或引擎**：外部 CLI 不随包内置。普通对话可选本机已登录的 OpenCode Go，或在设置中接入自己的 OpenAI 兼容 HTTP 供应商；工程任务需本机已安装并登录 PI 或 DSH。设置页会标出未检测到的引擎，并为 OpenCode Go 提供安装、登录和 PATH 指引；PI/DSH 请按各自官方文档安装。
3. **开始使用**：新建会话，显式选择真实模型或工程引擎后发送；也可以先登记一个本地 Git 项目，再发起只读调研或小工程任务。

> **一个已实测的真实案例**：在一个本地 Git 小仓库中，PI 先只读规划，经人工授权后在隔离 worktree 修复 `slugify` 并补齐测试，交付包含完整文件证据；按要求返工新增常量与断言后再次签收，源仓 HEAD 和原始缺陷保持不变。

## 5 分钟上手

1. **看演示说明（约 30 秒）**：首次打开没有外部引擎时会显示离线演示提示；演示/fixture 只用于界面体验，不是真实模型结果，也不提供额度。
2. **发一条真实对话（约 1 分钟）**：在设置 → 模型确认 `DeepSeek V4.1 Flash` 可用后，新建会话并在收件人中显式选择它；可先绑定一个技能，或附带一份小文本/代码文件，再发送问题。
3. **登记项目，试一次 Git 只读操作（约 1 分钟）**：把本地 Git 仓库添加为项目，在 Git 工作台比较两个分支，并查看只读的远端/PR 卡（不联网、不推送）；切分支前会要求确认，脏工作区或确认瞬间变脏都会被拦截。
4. **运行一次工程任务（约 2 分钟）**：本机有 PI 或 DSH 时，新建会话选择引擎和项目范围，切到“按需审批”后提交一个小任务；查看只读规划，点击审阅并授权，等待执行完成，在评审页查看 Diff 和完整文件证据。
5. **理解签收与交付（约 30 秒）**：可请求返工生成新交付版本，再签收或暂不签收；签收只冻结交付记录与证据，变更仍在隔离 worktree/提交中；需要合并时请人工评审后自行合并。Review 可导出本地交接包，但不会自动推送、合并或创建 PR/Issue。
6. **试一次会话权限与工具批准（可选，约 1 分钟）**：本机有 OpenCode Go 或支持 Chat Completions 工具协议的自定义 OpenAI 兼容模型时，可先在 设置 → 会话权限 调整新会话默认权限（初始默认「询问批准」，仅影响随后新建的会话，已有会话不变）；在已有会话底部输入区点击权限 chip 可切换「接受编辑」「替我批准」「完全访问」。让助手读取项目或创建文件，需要批准的操作会在时间线及待处理侧栏（`Ctrl+I`）的「AI 工具审批」区出现“等待批准”卡片，可点击“批准一次”或“拒绝”，无需停留在对应会话页。生成中切换权限仅对下一条消息生效，当前运行沿用原权限。演示 fixture 模型与 PI/DSH 工程任务不会实际调用这些会话工具，详见下文第七阶段说明。

> 命令行：在仓库根目录执行 `node bin/matrix.mjs --help`（或 `npm run matrix -- --help`）查看 `matrix` CLI 子命令；支持 `status`、项目/会话查询、`chat`、`task`、审批处理、`session-permission`（查看/设置会话权限与全局默认）、`tool-approvals`（列出/批准/拒绝 AI 工具审批）与只读 Git/工作树/自动化查看。详见 [Matrix Studio CLI 中文说明](STUDIO_CLI.zh-CN.md)。

## 0.2.0 候选版的改进

- **会话级权限管理与全局默认（第七阶段 + 当前源码）**：每个 Studio 会话单独保存权限（`studio_session_permissions`），新增全局默认设置 `default_session_permission`（SQLite `studio_settings`，初始默认 `ask`，不默认 `full_access`）。仅新建会话在创建时复制当前全局默认到自身权限行并用于首条输入的冻结快照（`turn snapshot.sessionPermission`）；已有会话（含缺少权限行的历史会话）保持自身模式或默认 `ask`，修改全局默认不会改写已有会话。设置页新增「会话权限」分区（`Settings → 会话权限`，section key `permissions`），四张单选卡片「询问批准」「接受编辑」「替我批准」「完全访问」点击即保存，显示“当前生效：…”与最后更新时间，失败显示错误并回滚选中项；`full_access` 显示高风险警示，支持键盘焦点可见与减少动效。已有会话底部输入区仍显示权限 chip 与菜单（新建草稿页不显示）：「询问批准」只读工具自动执行，编辑/创建/执行/破坏性需人工批准；「接受编辑」只读与工作区文件编辑（edit 类）自动，创建/执行/破坏性需批准；「替我批准」只读/编辑/创建/执行自动，破坏性（删除空间、删除文件、删除工作树、删除自动化）需批准；「完全访问」全部 62 个会话工具自动执行，UI 用警示色与高风险标签，**不默认开启**。生成中可修改，但仅对下一条消息生效；当前运行中的生成使用提交该回合时冻结的 `turn snapshot.sessionPermission`，菜单提示“当前运行中的回复继续使用「…」，新权限将在下一条消息生效”。已取消、归档、回放或只读会话禁用。该权限与 Agent 档案 `permission=read/ask/workspace` 不同，不替代既有工程任务计划授权与只读隔离。API：`GET/PATCH /api/v1/studio/settings/session-permission`（PATCH `{mode}`，需 `Idempotency-Key`，仅 operator，受限 agent token 读写均 `403 FORBIDDEN`，返回 `{defaultSessionPermission:{mode,updatedAt}}`）；`PATCH /api/v1/studio/conversations/:id/session-permission`（`{mode}`，需 `Idempotency-Key`，仅 operator 可改，agent token 403，不推进 conversation revision），投影 `StudioView.sessionPermission={mode,updatedAt,activeMode,appliesToNextTurn}`。
- **AI 会话工具调用（第七阶段 + 当前源码，真实模型）**：固定 `DeepSeek V4.1 Flash` 的 OpenCode Go 会话通过隔离临时 OpenCode 配置启用本地 MCP stdio 桥（server 名 `studio`，工具对模型暴露为 `studio_*`；仅允许 `studio_*`，禁用内置 shell/edit/read 等其它工具；临时配置只含环境变量占位符，每代一次性随机 loopback token 经受控环境变量注入，不传 operator token）。自定义 OpenAI 兼容 HTTP 供应商的真实（非 fixture）模型在支持 Chat Completions `tools` / `tool_calls` / `role:tool` 与流式响应时，也由 `OpenAICompatibleReplyAdapter` 在工具模式下先 `GET ${toolSession.endpoint}/tools`（最多 62 个 `studio_*` function 工具，不带 Authorization），发送附带 `tools`、`tool_choice:'auto'` 与 `stream_options.include_usage:true` 的标准请求，解析流式分片（index/id/name/arguments）与非流式 `tool_calls`，把 assistant `tool_calls` 与 `role:'tool'` 消息回填上游，并顺序经 `POST ${endpoint}/call`（去除 `studio_` 前缀）执行多个调用；每代最多 12 轮 LLM / 32 次工具调用（超限抛不可重试 `PROVIDER_TOOL_LOOP_LIMIT`），默认工具循环总超时 15 分钟（显式配置供应商请求超时则沿用），取消/超时中止上游并取消未决审批，跨轮累计 usage，工具结果文本截断至 48000 字符；未知工具返回 `[TOOL_NOT_AVAILABLE]`、非法参数返回 `[TOOL_ARGUMENT_INVALID]`，桥错误脱敏为 `TOOL_BRIDGE_UNAVAILABLE` / `TOOL_BRIDGE_ERROR`（不泄露 endpoint/token/参数/上游响应体）。Worker 对任意非 fixture 文本模型在存在工具运行时创建每代工具会话；fixture/演示模型不创建工具会话、保持纯文本；生产默认 HTTP 网关会探测 loopback `/tools` 可达性，不可达则跳过工具会话；PI/DSH 工程任务继续原有只读规划→人工授权→隔离 worktree 流程，不使用该网关。62 个工具覆盖概览/全局搜索/项目/目标/空间、注册/更新项目、创建/更新/归档空间（默认 `exchangeParentDir=<dataDir>/space-exchange`，默认自动选择可用 agent/engine target，`treeMode` 目前仅 `base`）、关联项目、创建会话（可带 `spaceId` 绑定与 `startWith` 首轮目标/消息）、工作区树/读文件/搜索/新建/写文件（覆盖已有文件必须 `expectedSha256` 冲突保护）/重命名/删除、Git status/diff/history/remote 与受控 action（stage/unstage/commit/create_branch/switch_branch/switch_tree；不提供任意 reset/discard）、本地 worktree 列表/创建/受控删除、`run_command`（仅成员项目根或受控 worktree；固定 shell 白名单、超时、输出上限、终止进程树、脱敏）、交互终端、Workflow/Automation、Browser（沿用 URL 策略拦截私网/元数据/控制平面，仅当前已实现动作，不返回截图 base64）、SSH（真实系统 OpenSSH）与 Forge（status/read issue/checks/create PR；创建 PR/MR 在会话权限门放行后由执行器显式传 `confirm:true`，不自动 push；CLI 缺失等真实失败）。所有操作走 Studio 既有 REST 路由/SQLite/子进程/CLI，不存在假成功。自定义 HTTP 模型仍需按快速上手配置 `env:MATRIX_STUDIO_KEY_<NAME>` 与 `MATRIX_STUDIO_URL_<NAME>` 凭据注入，必须支持 Chat Completions 工具协议与流式响应；真实供应商路径已用 OpenCode Go 的 DeepSeek V4.1 Flash 经本机 OpenAI 兼容代理/baseURL 与环境变量注入密钥验证，不是对所有云厂商或第三方网关的通用兼容承诺。
- **时间线、全局待审批与审计（第七阶段 + 当前源码）**：工具调用实时写入会话时间线（activity，`sourceType=studio_tool`）并记录 `studio_tool_calls` 审计（工具名、分类、状态、权限模式、决定、脱敏参数摘要、`args sha256`、结果预览、错误、耗时等；不存原始敏感参数）。需批准时时间线出现“等待批准”卡片（工具标题、类别/风险徽标、摘要、参数预览、批准一次/拒绝）；批准后真实执行并更新为运行中→完成/失败，拒绝返回明确 `TOOL_DENIED` 且不执行；审批默认 10 分钟超时；停止生成或关闭会话会取消未决审批（`TOOL_SESSION_CLOSED`），服务重启会把遗留等待/运行中调用标为已取消并记录 `INTERRUPTED`，不伪装仍运行；重复决定 `409 TOOL_CALL_NOT_PENDING`。待处理侧栏（`Ctrl+I`）新增「AI 工具审批」区，跨会话列出等待批准卡片（会话标题、工具标题、类别/权限徽标、摘要、可展开参数预览、创建/过期时间、批准一次/拒绝），可直接批准或拒绝而无需打开对应会话；列表在启动与打开面板时加载，SSE `studio_tool` 更新触发刷新，过期显示“已过期”，失败显示错误并可重试；左侧导航待处理按钮与状态栏待处理计数包含待审批 AI 工具调用；新出现的等待工具审批会触发桌面后台通知（会话标题、工具标题/类别与参数摘要，首次快照建立基线去重以避免启动时刷屏），通知送达后 `document.title` 加未读圆点 ●。设置页仍为对话框；390px 窄屏下可先关闭设置，再用 `Ctrl+I` 打开或关闭待处理面板。API：`GET /api/v1/studio/tool-approvals`（返回 `{items,total}`，operator，agent token 403）；`POST /api/v1/studio/tool-approvals/:callId/decision`（`{decision:'approve'|'deny', reason?}`，operator，`Idempotency-Key`，自动定位会话）；会话级 `POST /api/v1/studio/conversations/:id/tool-calls/:callId/decision` 保留；网关桥 `GET/POST /api/v1/studio/tool-bridge/:token/tools|call` 仅接受每代临时 token，app 单独放行桥路径且不暴露 operator token，无效/关闭 token 404。
- **第七阶段作用域与边界**：工作区/Git/工作树/终端/本地命令/Forge 等按当前会话成员项目校验（非成员返回 `TOOL_SCOPE_DENIED`）；`create_project` 默认自动关联当前会话，`create_space` 可使用任意已注册项目；SSH 不受成员项目范围限制但受工具审批门；工具目录不暴露审批裁决、config/auth、解锁/删除项目或原始 `api_request` 等管理面。`run_command`/终端/SSH/浏览器/Forge 不是 OS 沙箱；`full_access` 仅影响本会话工具审批，不扩大工具目录范围或 operator 管理接口；Workflow/Automation 运行遵循既有调度与审批/引擎能力；浏览器截图不输入文本模型；SSH 远程任务仍未并入本地任务调度器。`matrix` CLI 已提供 `session-permission` 与 `tool-approvals` 子命令（详见 CLI 文档），Forge/工作树写入/QuickSwitch/SSH 远程任务仍无 CLI 子命令。验证：`npm --prefix backend test`（定向与完整后端套件按验证命令执行）、`npm --prefix frontend test`（138 项）、`npm run test:cli`（18 项），构建后 `node tests/e2e/studio-session-tools.mjs`（真实后端/网关/桥与浏览器 + 确定性 fake OpenCode CLI，覆盖权限选择器、审批冻结下一轮生效、创建协作空间、完全访问自动执行命令/创建项目并关联、拒绝无副作用、暗/浅/1440/390、重载待批准恢复、焦点与减少动效）与 `node tests/e2e/studio-permission-settings.mjs` / `npm run test:e2e:studio-permission-settings`（覆盖全局默认权限设置 UI/持久化、新会话继承 `full_access` 自动执行工具、已有会话保持原模式、全局待审批计数/桌面通知/跨页批准拒绝、390 浅/深色、键盘焦点可见与减少动效），另有真实 OpenCode Go CLI 调用 `studio_get_overview`、真实 OpenCode Go 写入端到端与自定义 HTTP 供应商工具调用端到端的本机验证。旧版 RC2 / agent-ide-09 / agent-ide-10 等历史便携包不含本轮能力（`agent-ide-10` 含第七阶段初版但不含全局默认设置、全局待审批面板、自定义 HTTP 工具调用与 CLI 新命令）；当前源码需重新打包为下一便携包 `agent-ide-11` 后才进入便携 ZIP。
- **Forge CLI 集成（第六阶段）**：仅本地操作员可用。只离线检测系统 `gh`/`glab` 是否安装及版本，不探测或保存登录凭据/Token；支持读取 GitHub / GitLab Issue 与 CI/Checks 状态（只读）；创建 PR/MR 必须先在确认弹层显式确认（请求体 `confirm: true`），确认前不调用创建 API，确认后才通过系统 CLI 真实创建，并避免 CLI 自动 push/fork（`gh --head`、`glab --push=false`），**不会自动 commit、push、merge 或创建 Issue**。系统 CLI 缺失/不在 PATH、未登录或远端不受支持时明确提示，并可回退复制安全的新建 PR 链接或交接 Markdown（不联网、不创建）。
- **本地并行工作树（第六阶段）**：Git 工作台“本地工作树”列出真实 `git worktree`（分支、HEAD、主工作树/受控/未受控、脏状态、锁定与活动使用状态）；可按分支（或名称派生分支）、base 与可选名称创建本地 linked worktree；受控删除必须显式确认并校验 `expectedHead`，只允许删除项目 `worktree_root` 内的受控 linked 工作树，拒绝主工作树、未受控、锁定、失效或仍有活动运行/尝试/终端的工作树；脏工作树需二次确认并显式 `force`（可能永久丢弃未提交改动），删除工作树后保留分支。终端可在启动前选定受控 linked 工作树，在该工作树目录运行。
- **QuickSwitch 全局搜索（第六阶段）**：`Ctrl+K`/快速切换在本地已有条目与服务端真实只读 `GET /api/v1/studio/search` 结果上统一搜索会话、项目、角色与模型（智能体/Bot/团队/引擎/模型）、技能、编排（工作流与编排运行）、自动化与协作空间，支持键盘选择并导航到会话、项目、设置分区或对应页面；服务端结果脱敏、按组与总数限制，查询文本疑似凭据时不返回服务端结果，不调用模型或修改数据。
- **SSH 远程任务运行（第六阶段）**：SSH 工作台新增“运行任务”面板，可在选定远程项目根或远程 Git 工作树中执行受控远程 CLI 任务；引擎白名单固定为 `pi`、`dsh`、`opencode`、`git`（只读参数）与 `shell`，远程路径须位于所选项目根/工作树内，支持流式输出、取消/关闭、超时与真实退出状态，删除项目/主机或服务关闭时清理运行任务。**该面板是独立的远程任务执行入口，尚未合并进本地 Studio 任务调度器（不走本地工程任务的审批/预算调度流程）。**
- 同一目录的便携副本重复启动时，会前置唤醒已有窗口；若 `4080` 被其他程序、其他目录副本或其他版本占用，会明确提示关闭占用后重试，不会接管未知服务或混用数据。
- 设置页补齐未检测到引擎的提示与 OpenCode Go 的安装、登录、PATH 指引。
- 空间独立工作树配置会被明确拒绝：界面禁用，API 也拒绝 `treeMode:"space"`，请使用 `base` 主工作树；工程任务自身的隔离 worktree 与此不是同一功能。
- “用 AI 编排”仍只生成规则预演计划、不自动执行；现在可把预演计划一键导入手动工作流的步骤编辑器，核对目标、项目与执行者并保存定义后，在已打开的会话中手动运行，由受控任务调度器走真实审批流程。
- 重开工程任务会话（刷新或新窗口）时恢复原引擎目标与显式项目范围，不再回退演示目标或展开为全部空间成员。
- Agent 档案显式配置的 harness 在工程任务规划、授权执行与只读重试全链路生效；项目不允许、引擎禁用、只读隔离未验证或本机 CLI 不可用时在提交/受理前明确拒绝。只读权限 Agent 的方案步骤会被降级为只读，授权后也不会获得写步骤。
- Agent 档案 `command/args/cwd` 仅保存与展示，**不用于 V5 执行**（执行始终使用引擎受管命令与隔离 worktree，避免任意命令绕过审批）；`permission=read` 禁止写入。新建 Bot/Agent 未指定模型时解析为当前启用的真实/默认模型，无可用模型时明确拒绝。
- OpenCode CLI 探测可验证 `run --format`，但只读权限环境无法从 CLI 验证；OpenCode 不作为工程引擎/Agent harness 提供（无 `eng-opencode`，设置页不提供 OPENCODE 选项，旧档案目标标记不可用并在提交前拒绝）。OpenCode Go 仍只用于普通回复（第七阶段源码可为该会话启用受权限约束的 `studio_*` 会话工具；自定义 OpenAI 兼容 HTTP 真实模型在支持工具协议时也可调用）；它不是 PI/DSH 本地工程引擎，也不接管工程任务/计划授权流程。
- 对话支持分支与“编辑并重发”：从用户消息或助手回复创建独立新会话并复制到该处，不修改原会话；仅普通 `reply` 对话可分支，含活动生成、附件、工程轮次或私有工具数据时会明确拒绝。
- 审批 UI 明确提供“批准/拒绝”并必填公开说明；Agent/Bot 档案请求答复会创建或复用真实 Studio 会话并写入一轮普通回复，不自动授权工程任务或扩大权限。
- 自动化支持禁用；正式运行按 `timeout_sec` 计算真实耗时，超时会停止底层回复/任务并记为失败；存在活动运行时拒绝删除并返回 `RESOURCE_IN_USE`，避免丢失运行中的任务。
- Diff 支持行内批注与 Review 汇总，并可生成/导出本地 Review 交接包（含摘要、变更、验证证据与签收记录）；交接包与链接仅保存在本机，不联网、不自动推送、合并或创建 PR/Issue。
- OpenCode Go 支持 `low`/`medium`/`high` 推理强度；其临时工作目录优先使用受控数据目录并覆盖 CLI 的 `TEMP`/`TMP`/`TMPDIR`，不继承父进程损坏的临时路径。
- 内嵌浏览器增加 CDP `Page.startScreencast` 实时画面与精确本地 dev 预览；桌面继续提供后台通知与活动任务关闭保护（上一阶段能力已校准）。
- **SSH 远程项目（第五阶段）**：可在 SSH 主机下登记、校验、编辑与删除远程项目（仅本地操作员，名称/代码同主机唯一并带版本检查）。登记时通过固定 SSH 脚本校验：远程路径必须是绝对 POSIX 路径、非根目录且不含 `.`/`..`，若主机配置了允许目录则必须位于其内，且必须是 Git 仓库根（否则返回 `NOT_A_GIT_REPO` 等真实错误）；同时读取真实分支与 status 摘要。选中项目后，远程文件浏览/读写、Git 查看、worktree 增删与远程终端均以该项目根为工作根，终端启动即进入该目录；删除项目会关闭其活动终端。**远程项目/工作树尚未接入本地任务调度远程执行。**
- **Git 远端只读卡与 Handoff 链接（第五阶段）**：Git 工作台新增只读“远端与 PR”卡片，读取本地 `git remote` 配置、本地分支、上游与本地跟踪引用的 ahead/behind（不 fetch/push、不联网、不创建 PR；未 fetch 时 ahead/behind 不代表远端实时状态）；会对远端 URL 去除用户名/密码/Token/查询串并隐藏本地路径或非安全地址，仅对识别为 GitHub/GitLab/Gitea 的安全主机/仓库路径生成 compare 与新建 PR/MR 网页链接，detached HEAD 或不安全地址不生成。链接仅在用户点击时复制或新标签打开。Review 交接包 Markdown 同步记录这些只读远端信息与链接，并明确标注未推送、未创建 PR。
- **Markdown 与 CSV/TSV 预览（第五阶段）**：编辑器对 `.md`/`.mdx` 提供编辑/分栏/预览切换的无依赖安全预览——原始 HTML 始终作为字面文本不解释、不使用 `innerHTML`，链接仅允许 `http(s)`/`mailto`，支持标题、列表/任务列表、引用、表格、代码块复制与分隔线；对 `.csv`/`.tsv` 提供表格视图，支持引号字段、转义引号、内嵌分隔符/换行与 CRLF，超过 500 行或 32 列时截断并提示原始行列数，未闭合引号也会提示。
- **便携包内置 CLI（第五阶段）**：打包流程把零依赖 CLI 暂存到 `relay/cli`（仅入口、模块、版本清单与 CLI 文档，不含仓库 `node_modules` 或测试），并在解压根目录生成 `matrix.cmd`，由随包 `relay\node\node.exe` 运行 `relay\cli\bin\matrix.mjs` 并转发全部参数（含空格路径），不依赖系统 Node、不修改 PATH；便携校验脚本也要求 `matrix.cmd` 与 `relay/cli/*` 条目存在。详见 [STUDIO_CLI.zh-CN.md](STUDIO_CLI.zh-CN.md)。
- **主题与窗口状态（第五阶段）**：外观支持浅色/深色/跟随系统三选一并持久化（`matrix.studio.themeChoice`，兼容旧主题键）；系统模式下监听 `prefers-color-scheme` 实时切换，页面渲染前完成首帧主题解析。桌面把窗口位置、大小与最大化状态保存到数据目录 `window-state.json`（关闭/退出时保存，写入失败不阻塞退出），下次启动恢复；状态经校验并按当前显示器工作区收敛，恢复最小尺寸 1024×680（显示器更小时适配可见区域），损坏或越界状态回退为默认 1440×900 居中。

## 依赖、费用与 DSH 权限

- **运行依赖**：Windows x64 便携版，需要 WebView2 Runtime、本机 Git；工程引擎 PI、DSH 需自行安装、登录并确保在 PATH 中；`opencode` CLI 仅用于 OpenCode Go 普通对话（第七阶段后 OpenCode Go 会话可选择会话权限并调用 `studio_*` 会话工具；自定义 OpenAI 兼容 HTTP 真实模型在支持工具协议时也可调用同一会话工具网关），不作为 Studio 本地工程引擎或 Agent 工程 harness（SSH 远程任务面板有独立白名单，见第六阶段说明，且未并入本地调度）。只运行同一版本的单个实例；升级或切换前先完全退出旧实例。
- **费用**：没有免费内置真实模型。OpenCode Go 复用本机 OpenCode v2 登录，**消耗你本人 OpenCode Go 账号额度**；Studio 只检查 PATH 中是否存在 `opencode` CLI，不验证登录状态、额度或计费，只验证固定模型 `DeepSeek V4.1 Flash` 的普通文本回复（可选会话工具），不是内置工程引擎。HTTP 供应商使用你自备的上游并按其规则计费；连接测试只验证 `/models` 与模型 ID，不代表对其他云厂商或第三方网关的兼容承诺；自定义 HTTP 模型的会话工具调用要求上游支持 Chat Completions `tools` / `tool_calls` / `role:tool` 与流式响应，真实路径仅用 OpenCode Go 的 `DeepSeek V4.1 Flash` 经本地 OpenAI 兼容代理验证，不是通用兼容承诺。`env:` 开头是设置页凭据引用，不是环境变量名。
- **附件边界**：HTTP 供应商的视觉模型支持 PNG/JPEG/WebP 图片粘贴/拖拽上传（单图 8 MiB 上限），可仅发图片；未启用视觉的模型会被拒绝，OpenCode Go 文本模型明确拒绝图片。OpenCode Go 已验证小文本/代码附件；发送时先上传到本机 Relay，再把正文作为用户数据随当前轮发往云端模型，内容会离开本机，请勿发送敏感代码。PDF、二进制、超大文件和多附件组合暂不承诺。
- **DSH 权限**：0.2.0 授权写回合默认 `workspace-write`，已验证文件写入；Windows 上目录 ACL 环境可能导致命令无法建立工作区隔离而被拒绝，程序不会自动提升权限或回退到全权限，请按 [DSH_RUNTIME.md](DSH_RUNTIME.md) 处置。独立 worktree 不等于系统沙箱，不应把本地引擎宣传为强权限隔离。

## 备份、升级与退出

- **退出**：正常关闭窗口即可释放 `4080` 与内置 Node/WebView2 子进程；备份或升级前请确认旧实例已完全退出。
- **备份**：停机后备份便携目录下完整的 `data/`，至少包含 `relay.db` 及可能存在的 `relay.db-wal`、`relay.db-shm`、附件与 `artifacts/`；`logs/`、`webview/` 与 `data/` 同级，建议保留整个旧目录副本。
- **升级**：把新版本解压到新的可写目录，将备份的完整 `data/` 放入新目录的 `data/` 后启动，后端会执行数据库迁移并保留会话、项目与配置。程序不会自动搬运旧目录数据；草稿在 `webview/` WebView2 缓存或浏览器 localStorage 中，Worktree 默认在用户目录下且不在 `data/` 内，这些不会自动迁移，需要手动核对。

## 当前工作台能力

- **对话与评审**：对话页支持 `@` 引用项目文件、`/` 命令与技能绑定；支持 PNG/JPEG/WebP 图片粘贴/拖拽上传，视觉模型可纯图发送（Go 文本模型明确拒绝图片）；生成中可排队编辑、重排、暂停/继续，任务支持 Ctrl+Enter steer、ArrowUp 召回；支持对话分支与编辑并重发（独立新会话，不修改原会话）；设置页「会话权限」分区可设置新会话默认权限（初始默认询问批准，仅影响新会话）；已有会话底部显示会话权限 chip 与 AI 工具审批卡片（“等待批准”/批准一次/拒绝）；待处理侧栏（`Ctrl+I`）的「AI 工具审批」区跨会话汇总等待批准卡片并可直接批准或拒绝；审批支持批准/拒绝 UI；自动化支持禁用、超时停止与删除活动运行保护；Diff 支持行内批注、Review 汇总与本地交接包（不自动推送/合并），批量引用草稿不会自动发送；桌面提供后台通知、活动任务关闭保护与诊断。
- **CLI**：`matrix`（`bin/matrix.mjs`）零新增依赖，支持 `status`、`projects list|add`、`conversations list|show`、`chat`、`task`、`approvals`、`session-permission show|set|default`、`tool-approvals list|approve|deny`、只读 `worktrees`/`git`、`automations list` 与 `project-actions read`；`--json` 输出稳定 JSON 并脱敏 Token 与路径。Windows 便携包内置 `relay/cli` 与根 `matrix.cmd`（使用随包 Node）。第六阶段能力（Forge、工作树创建/删除、QuickSwitch 全局搜索、SSH 远程任务运行）仍没有新增 CLI 子命令，仅桌面工作台与现有 REST API 提供；第七阶段会话权限与 AI 工具审批已提供 `session-permission` 与 `tool-approvals` 命令（仅 operator 写入，受限 agent token 返回 403）。用法与边界见 [STUDIO_CLI.zh-CN.md](STUDIO_CLI.zh-CN.md)。
- **编辑器与外观**：Markdown 安全预览/分栏、CSV/TSV 表格视图（见上文阶段说明）；主题支持浅色/深色/跟随系统并持久化；桌面恢复上次窗口位置/大小/最大化。
- **安全底座**：代理令牌与 operator 令牌分离；子进程环境过滤；日志脱敏；非回环访问强制 token。

## 暂未开放或仅有限支持

- **本地工具（仅本地操作员）**：提供真实 ConPTY/POSIX PTY 终端 + xterm（启动前可选定受控 linked 工作树）；Git 工作台可列出/创建/受控删除本地并行工作树；交付页的 Forge 面板可检测系统 `gh`/`glab`、只读读取 Issue/Checks，并在显式确认后通过系统 CLI 创建 PR/MR（不保存 Token、不自动 push）；Monaco 工作区编辑器支持文件树、新建/重命名/删除、多标签、冲突处理、TS/JSON/CSS 诊断/补全/转到定义/格式化；内嵌浏览器通过系统 Edge/Chrome 的 CDP 画布实现（非原生嵌入式），支持多标签、持久隔离 profile、元素摘录、Console/Network，并按精确 origin 显式允许本地 dev server，拦截下载、4080、私网与元数据地址。终端/编辑器/浏览器/SSH 由 `STUDIO_FEATURES.terminal/editor/browser/ssh` 等能力位控制；Forge、工作树写入与 SSH 远程任务的启动/控制仅本地操作员 token 可用，不是系统级强沙箱；不暴露为代理 MCP 工具。
- **SSH 工作台**：使用系统 OpenSSH 客户端，严格校验 `known_hosts`，不支持保存密码（管道模式不是完整交互 PTY）；支持真实连接测试、远程项目登记/校验、远程终端、远程文件浏览读写、远程 Git worktree 查看与增删、端口转发、以及在远程项目/工作树中运行受控远程任务（“运行任务”面板，引擎白名单 `pi`/`dsh`/`opencode`/`git`（只读）/`shell`，流式输出、取消/关闭、超时与真实退出状态）。选中远程项目后文件/Git/worktree/终端/远程任务按该项目根运行。**远程任务仍是独立面板，SSH 远程项目与工作树尚未接入本地任务调度器的远程执行（不经过本地工程任务审批/预算调度）**。**外部 MCP 服务器仍仅支持配置**：保存、查看、启停服务器配置，客户端关闭且工具为 0；探测、同步、授权与调用未开放（第七阶段的本地 `studio_*` 工具桥用于 OpenCode Go 与支持工具协议的自定义 OpenAI 兼容 HTTP 真实模型会话，不等同于外部 MCP 支持）。
- **未开放执行器**：项目测试/预览/撤销、空间独立工作树与 fork 仍未接入真实执行器（界面禁用或后端拒绝，不会伪造结果）；项目文件编辑由 Monaco 工作区编辑器提供，项目测试执行尚未开放。
- **仅预演**：AI 目标编排只生成规则预演计划，不派发、不调用模型；自动化试运行也只生成预演记录，需导入手动工作流或手动正式运行后才会真实执行。
- **其他边界**：当前构建**未代码签名**；**SSH 远程任务尚未合并进本地 Studio 任务调度器**（本地任务调度不会调度 SSH 远程项目/工作树，也不会走本地审批/预算链路）；**未接入外部 LSP 或调试器**（编辑器仅使用 Monaco 内置 TS/JSON/CSS 诊断、补全、转到定义与格式化，Markdown/CSV/TSV 仅本地预览，无外部语言服务器或断点调试）。空间派生/独立工作树未实现；受管预检执行器未接入，自动化预检会明确跳过；定时自动触发默认关闭，需由后端环境变量 `RELAY_STUDIO_RUNTIME_TICK_MS` 显式启用且无界面开关。签收与交接包不合并、不推送、不创建 PR；Git 远端卡只读且不 fetch/push；Forge 仅在显式确认后调用系统 `gh`/`glab` 创建 PR/MR，不保存 Token、不自动 push/merge；CLI 已提供 `session-permission` 与 `tool-approvals` 子命令，但仍没有 Forge、工作树写入、QuickSwitch、SSH 远程任务命令。会话权限与 AI 工具调用对 OpenCode Go 与支持 Chat Completions 工具协议的自定义 OpenAI 兼容 HTTP 真实模型生效；演示 fixture 模型仍为纯文本，PI/DSH 工程任务仍走原有流程；`full_access` 不扩大工具范围或管理接口，相关工具也不是 OS 沙箱；旧 RC2 / agent-ide-09 / agent-ide-10 等历史便携包不含本轮能力（`agent-ide-10` 含第七阶段初版但不含全局默认设置、全局待审批面板、自定义 HTTP 工具调用与 CLI 新命令），需重新打包当前源码到下一便携包 `agent-ide-11`。不承诺全部工具、全部协议/模型或所有附件类型可用；未实测的云模型、外部厂商或外网数据不在本文承诺内。
