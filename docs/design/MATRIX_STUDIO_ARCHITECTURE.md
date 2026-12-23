# Matrix Studio 架构设计

一条会话可以从咨询开始，随后关联 ORDERS 和 PAY、审阅方案、检查运行证据，最后签收。贯穿这些操作的是 `conversationId`。用户切换收件人、工作树或观察视图时，需要保留原轮次的来源、执行权限和证据。

本文以 `MatrixAgent` 分支 `32bdf57d4900e4de6821d51ffa57c0294b894539`、SQLite v29 为代码基线。第 1–5 节描述现有服务、客户端与离线稿的边界，第 6–8 节为 Studio 提案。交互依据见 [桌面稿](./matrix-studio.html)，核心对象见 [产品设计](./MATRIX_STUDIO_PRODUCT.md#objects)，界面约束见 [风格说明](./MATRIX_STUDIO_STYLE.md#layout)。

| 开发问题 | 定位 |
| --- | --- |
| 桌面程序启动了什么，页面状态存在哪里 | [运行边界](#runtime) · [客户端](#client) · [数据模型](#storage) |
| 一条消息如何交接，运行中断后谁负责恢复 | [队列与恢复](#dispatch) · [工作树、审批和验收](#execution) |
| 如何加入无仓回复、新工具和后台任务 | [Studio 适配](#studio) · [空间与工具](#tools) · [迁移与回退](#migration) |
| 查请求、响应或启动联调 | [接口文档](./MATRIX_STUDIO_API.md) · [联调入口](../../spec.md) · [V5 历史规范](../../spec.v5.md) |

<a id="runtime"></a>

## 1. 运行边界 · 现有

```mermaid
flowchart TB
  Web[浏览器与 Vite 开发代理] --> UI[React 会话页]
  Shell[Tauri 窗口与进程管理] --> View[WebView]
  View --> UI
  Shell -->|健康探测或启动| Server[Fastify 本地服务]
  UI -->|REST 与附件| Server
  MCP[外部 MCP 客户端] -->|入站 JSON-RPC| Server
  Server --> V5[WorkConversationService]
  Server --> Legacy[旧 Mission 与 RunManager]
  V5 --> DB[(SQLite v29)]
  Legacy --> DB
  V5 --> Git[Git 工作树与证据目录]
  V5 --> Driver[Harness 握手与 CLI 驱动]
  Driver -->|在工作树内运行| CLI[PI · DSH · OpenCode]
  CLI -->|协议记录与公开输出| V5
  V5 --> Bus[EventBus]
  Legacy --> Bus
  Bus -->|持久事件| DB
  Bus -->|SSE| UI
```

- **Web**　开发态 React 19 + TypeScript 由 Vite 8 在 `127.0.0.1:5173` 提供，`/api` 转到 `127.0.0.1:4080`。构建后 Fastify 5 同源提供 `frontend/dist`。浏览器和 WebView 复用 `fetch`、`EventSource` 与 `/api/v1`。Node.js 至少 24.9.0，后端使用内置 `node:sqlite`。[启动脚本](../../package.json) · [Vite](../../frontend/vite.config.ts) · [后端依赖](../../backend/package.json)
- **桌面**　Tauri 2 启动时探测 `GET /api/v1/health`。HTTP 200 且正文含 `dbOk` 即复用服务，端口空闲则拉起 Node 子进程，其余占用报错。前端仍需判断 `dbOk` 的值与 `status`。壳退出时清理自己启动的进程。`window.relayDesktop` 提供窗口控制、平台与版本信息、保存文本和通知。发布包带 Node 与 Web 构建，Git 和引擎需要本机可执行。[桌面进程](../../src-tauri/src/lib.rs) · [桥接脚本](../../src-tauri/src/desktop-bridge.js) · [打包](../DESKTOP_BUILD.md)
- **服务**　`app.ts` 组装配置、项目、空间、审批、运行管理、会话服务和总线，注册 Zod 校验的 REST 路由及根路径 `/mcp`。启用 `RELAY_AUTH_TOKEN` 后，REST 使用 Bearer，原生 EventSource 通过 `token` 查询参数认证。可配置允许来源。当前认证以本机服务为单位，租户与用户级权限仍待设计。[应用装配](../../backend/src/app.ts) · [路由](../../backend/src/routes/index.ts) · [HTTP 契约](./MATRIX_STUDIO_API.md#http)
- **离线稿**　`loadExamples()`、`Studio`、`Library` 和页面定时器演示流程。允许本机存储时会记住偏好、目录、任务定义等。刷新会重新装载样例、会话、页签和模拟结果。桌面稿中的运行状态、命令、模型和连接由示例生成。[页面入口](./matrix-studio.html) · [场景对照](./MATRIX_STUDIO_BACKEND.md#page)

<a id="client"></a>

## 2. 客户端状态与更新路径 · 现有

| 状态 | 持有者与恢复方式 |
| --- | --- |
| 当前会话与查看位置 | URL `#/conversations` 或 `#/conversations/{id}`。协作链接可带 `surface=collaboration&lens=star&node=…&at=8`。`lens` 支持 `star / swarm / list`，`at` 指协作快照。由 [stationRoute.ts](../../frontend/src/state/stationRoute.ts) 解析 |
| 项目、平台配置、已有角色和空间 | 壳层从 `GET /bootstrap` 取得目录、容量和最近 Run 摘要。会话列表另取 `GET /conversations`。网络请求与错误转换集中在 [api.ts](../../frontend/src/api.ts) |
| 实时会话 | [ConversationPage](../../frontend/src/features/conversations/ConversationPage.tsx) 持有列表、实时投影、前翻页、加载与错误状态。请求序号和目标会话 ID 用于丢弃过期投影。写入由服务端校验，动作完成后重读 |
| 草稿与协作视图 | 新建页文本尽力写入 localStorage。已建会话按 ID 存草稿、镜头和节点，重开核对成员、附件和引用。当前发送键保存在组件引用中，页面重载可能丢失。[草稿与视图模型](../../frontend/src/features/conversations/collabModel.ts) |
| 节点、依赖、运行泳道 | `buildCollabModel` 从同一投影派生。按成员、项目、步骤和尝试关联证据。切镜头只改查看方式。[协作工作区](../../frontend/src/features/conversations/CollaborationWorkspace.tsx) |
| 授权、接管、交付和附件 | 读 `plan / decisions / recovery / takeovers / currentDelivery / deliveryGate`。提交时固定被审阅对象的版本与摘要。附件上传成功后先挂草稿，发送才绑定输入。[动作面板](../../frontend/src/features/conversations/ConversationActions.tsx) · [附件](../../frontend/src/features/conversations/ConversationAttachments.tsx) |

**更新顺序**　进入会话先取投影，另订阅带 `conversationId` 的事件流。连接建立或收到已订阅事件时，页面在 120 ms 内合并刷新列表与投影。页面可见时每 4 秒刷新一次投影。当前 `subscribeToEvents` 的名单遗漏 `takeover.updated / job.updated`，同批 `conversation.updated` 和轮询仍会带回状态。读取旧页使用 `items?before=`，每次传当前最小 `seq`。[会话订阅](../../frontend/src/features/conversations/ConversationPage.tsx) · [事件名单](../../frontend/src/api.ts) · [线协议](./MATRIX_STUDIO_API.md#sse)

**回放**　`GET /conversations/:conversationId/collaboration?at=…` 装入独立历史投影。页面只展示该时点可见的条目，关闭发言、编辑、上传、审批等写入口。实时刷新可提示新进展。退出时先刷新实时投影，读取失败继续保留回放。其他窗口仍由服务按实时对象版本校验。

<a id="storage"></a>

## 3. 持久数据与身份 · 现有

文件数据库开启外键、WAL、`synchronous=NORMAL` 和 5 秒 busy timeout。`RelayDatabase.transaction` 外层用 `BEGIN IMMEDIATE`，嵌套用保存点。回调同步执行，网络请求、CLI 和 Git 准备应安排在事务外，返回后在事务里重查版本。启动先建基础表，再按 `PRAGMA user_version` 逐版迁移。v24 引入工作会话，v25–27 补投递、计划和契约，v28 加交付与回放，v29 加自动协调。[数据库入口](../../backend/src/db.ts) · [迁移](../../backend/src/migrations.ts) · [会话 schema](../../backend/src/work-conversation/schema.ts)

| 数据组 | 关系与约束 | 代码入口 |
| --- | --- | --- |
| 会话与项目 | `work_conversations` 为主记录。每个 `work_conversation_members` 成员属于会话中的一个项目，`(会话,项目)` 唯一。项目默认 `customAgentId` 指向档案，投递用成员 `id` | [会话服务](../../backend/src/work-conversation/service.ts) |
| 工作回合 | `mission_links` 保存 `missionId / episode / owner`，一个 Mission 只能归属一个会话。`activeMissionId` 指向当前回合，签收后可另开修订。旧 Mission 的 `conversations / conversation_entries` 有独立序号 | [旧记录读取](../../backend/src/conversation/reader.ts) |
| 输入与对话 | `user_input_queue` 以 `(会话,clientId)` 去重。`work_conversation_items` 同会话内 `source_key` 与 `seq` 分别唯一，同源覆盖原行并递增 `itemRevision`。附件在 `attachments` 记录状态和校验和 | [ConversationJournal](../../backend/src/work-conversation/store.ts) |
| 派发与协调 | `conversation_dispatch_controls` 追加 hold 与 resume。`conversation_coordinator_states` 关联目标输入，`conversation_coordinator_jobs` 记录选仓、调查、计划和报告。`conversation_project_takeovers` 限每会话每仓一个活动接管 | [调度与协调](../../backend/src/work-conversation/service.ts) |
| 尝试与恢复 | `runs` 下按 `attempt_no` 保留 `run_attempts`，活动记录在 `run_attempt_steps`。`harness_bindings` 每个会话、成员及项目组合最多一个活动绑定。`reconciliation_records` 只追加 | [尝试账本](../../backend/src/runs/attempt-ledger.ts) |
| 计划与验收 | `mission_plans / mission_steps / mission_interfaces` 对应计划、步骤及两端契约。`conversation_plan_authorizations` 记录授权摘要和范围。`delivery_revisions / delivery_decisions` 保存交付与决定，已签收修订冻结。`joint_test_attempts` 独立计次 | [协作存储](../../backend/src/work-conversation/collaboration-store.ts) |
| 回放与同步 | `conversation_collaboration_snapshots` 以 `(会话,cursor)` 只追加。`sse_events` 保存可重放事件。常规 HTTP 幂等记录在 `idempotency_keys`。后两表启动时及每 6 小时按创建时间清理超过 7 天的数据 | [事件总线](../../backend/src/events.ts) · [维护任务](../../backend/src/app.ts) |

`conversation.revision` 控制会话操作，`input.revision` 控制排队项，`itemRevision` 控制正文覆盖。会话的 `seq`、全局 SSE 的 `id`、历史快照的 `cursor`、日志行 `offset` 各自递进。原位更新沿用 `seq`，仅补拉新序号会漏掉正文变化。队列确认看 `input.state`，执行结论看 `attempt.outcome`，用户签收看 `currentDelivery.state`。

默认 `RELAY_DATA_DIR` 为 `backend/data`，含 `relay.db`、`attachments/<id>.bin`、`artifacts`、`logs`、`tmp` 和探测证据。直接开发启动默认用其下 `worktrees`，本地启动脚本默认改用 `~/.relay-worktrees`。桌面发布版和便携版另选数据目录，复用服务时沿用其实际路径。[环境解析](../../backend/src/env.ts) · [本地启动脚本](../../backend/scripts/start-local.mjs) · [桌面目录与部署参数](./MATRIX_STUDIO_BACKEND.md#dependencies)

<a id="dispatch"></a>

## 4. 一次送达与重启恢复 · 现有

下图追踪已建会话中的定向调查。后台调度和 SSE 可能早于客户端收到 HTTP 回执，前端按同一 `clientId` 关联暂存输入。

```mermaid
sequenceDiagram
  participant U as 会话页
  participant S as 会话服务
  participant D as SQLite
  participant H as Harness 与 Git
  U->>S: POST inputs，指定成员与 clientId
  S->>D: 查重、核对范围并写输入和用户条目
  D-->>S: 提交成功
  S-->>U: 202，回传输入和时机
  S->>D: 按顺位领取，校验 hold 与接管
  S->>H: 探测能力，准备成员工作树
  S->>D: 复核租约，建 Run 和尝试，记录采用
  S->>H: 启动只读进程
  loop 活动与公开输出
    H-->>S: 协议记录
    S->>D: 按来源更新条目及修订
    S-->>U: SSE 通知
  end
  S->>H: 检查 HEAD 和文件变化
  S->>D: 按尝试代次结算并留证
  U->>S: 重读投影和待办
```

**受理与选仓**　相同 HTTP 请求键可命中旧回执，进入服务后另按 `clientId` 与输入指纹查重。现有通用幂等缓存和业务提交分开写，进程异常时可能留下处理中占位，恢复须先核实已落库输入。单仓通常投给唯一成员。多仓自动目标由协调作业记录入选与排除原因并创建子输入。`ask / investigate` 可汇总报告，`plan / modify` 可形成待审方案。独立 `message` 留给该成员后续宿主输入一起交接。[幂等封装](../../backend/src/routes/helpers.ts) · [协调状态](../../backend/src/work-conversation/service.ts#L747) · [输入契约](./MATRIX_STUDIO_API.md#inputs)

**排队**　`dispatchChains` 在同一进程按会话串行安排调度检查。开放派发时先处理插话，再看各成员队首的只读追问、已授权且依赖就绪的步骤及后续输入。普通输入按 `queue_seq`、创建时间和行号排序，跳过忙碌或被接管的目标。暂停保留队列，停止当前运行先设置 hold 再请求终止，恢复须匹配活动 hold。取消使会话进入终态。[调度顺序](../../backend/src/work-conversation/service.ts#L10188)

**交接**　宿主可在建立尝试的事务里将输入推进到 `applied`。PI 插话先核对活动句柄、成员和能力，再从 `claimed` 转 `handing_off`，收到确认转 `delivered`，取得协议采用证据才转 `applied`。编辑与撤回只开放给 `accepted / queued` 且 `deliveryStage=idle` 的输入。[宿主交接](../../backend/src/work-conversation/service.ts#L11043) · [PI 证据](../../backend/src/work-conversation/service.ts#L11680)

**重启**　活动尝试以 60 秒租约运行，每 10 秒尝试续租并记心跳。账本用持有者、租约凭据和代次拒绝过期结算。服务启动执行 `recoverInterrupted`，再对最近更新的至多 100 个活动或暂停会话安排调度检查，每秒检查过期租约。心跳、协议输出和业务进展分别记录。[启动](../../backend/src/work-conversation/service.ts#L546) · [续租](../../backend/src/work-conversation/service.ts#L11433) · [重启核对](../../backend/src/work-conversation/service.ts#L13465)

| 中断位置 | 恢复后的处理 |
| --- | --- |
| `accepted` 或 `queued + claimed` | 前者转入队列，后者释放领取状态，按原对象继续等待 |
| `handing_off` 或已 `delivered` 的插话 | 结果标为 `unknown`，用户核实后提交输入核对记录。再次交付要新建输入 |
| 重启时仍 `pending` 的成员尝试 | 已知只读、进程退出且无交接疑点时记 `interrupted`，写通道、进程仍活跃或交接存疑时记 `unknown`。旧绑定转 `lost`，保留工作树和公开证据 |
| 需复核的尝试 | `reconcile_recovery` 记录无副作用、变更已保留或待清理。待清理继续阻断签收。输入和尝试分别核对 |
| 协调、运行归档或联调中断 | 从 `retryableJobs` 取具体作业及类型，联调从 `jointTest.latest` 取上次尝试。重新派发前核对当前回合、结果和门禁 |

<a id="execution"></a>

## 5. 工程执行与验收 · 现有

### 5.1 CLI、工作树与写锁

项目登记验证绝对 Git 根目录及已有提交。V5 在允许的根目录下按成员绑定创建或复用 Git Worktree，记录分支、基线、引擎版本、协议、配置和可选原生会话 ID。普通成员按项目 `allowedHarnesses` 顺序选择第一个启用项。基础探测给出在线状态，V5 握手另查协议与能力。[Git 管理](../../backend/src/git.ts) · [探测](../../backend/src/harnesses/probe.ts) · [驱动](../../backend/src/harnesses/drivers.ts)

| 驱动 | 执行边界 |
| --- | --- |
| PI · `pi-rpc-jsonl` | RPC 及能力通过后可用原生插话。只读工具列表限 `read,grep,find,ls`，关闭扩展和 MCP。特定概念问答和签收后追问可用无工具模式 |
| DSH · `dsh-headless-json` | 依赖 JSON 和权限参数，按步骤报告。后续输入走宿主队列。当前 V5 驱动未向 DSH 传逐轮模型参数 |
| OpenCode · `opencode-run-json` | 探测 `run --help` 和格式支持。当前强制只读能力为 `unverified`，会被需要它的派发拦截 |

**仓级互斥的覆盖范围**　旧 `RunManager` 在预留非轻量运行时按 `oneWriterPerRepo` 与持有者状态条件更新 `projects.writer_lock`。项目解锁核对持锁 Run、尝试号及审批策略，可能先建立审批或终止进程。V5 计划步骤在当前会话内检查 `pending` 成员和项目，直接插入运行与尝试。这条路径缺少旧运行管理器的跨会话仓级锁领取。Studio 放行工程写、Git 写入及项目修改前，需要统一校验持锁者。[旧运行预留](../../backend/src/run-manager.ts#L722) · [锁操作](../../backend/src/run-manager.ts#L2510) · [V5 运行创建](../../backend/src/work-conversation/service.ts#L10009) · [解锁服务](../../backend/src/services.ts#L410)

### 5.2 计划授权、审批和证据

1. 显式 `investigate` 返回只读调查结果，多仓自动协调时汇总报告。解析后的动作是 `plan` 或 `modify` 时才进入方案阶段。授权以 `planId + planVersion + digest` 绑定工作回合、来源、步骤及顺序、依赖、契约版本和校验值。调度器重算摘要，依赖不完整或契约变化时阻止派发。现有 `read / write` 限定步骤访问级别，文件级强制隔离见 [Studio 提案](#studio)。[协调分支](../../backend/src/work-conversation/service.ts#L2066) · [成员回合](../../backend/src/work-conversation/service.ts#L10861) · [步骤派发](../../backend/src/work-conversation/service.ts#L9537)
2. 待办经 `decide` 处置，接管凭 `expectedImpactRevision` 冻结该仓后续派发，在途运行继续。交还须提交接管令牌和最新影响版本。接手旧任务后由 `mission_links.owner=v5` 确定写入口，旧任务和相关 Run 的写请求由 HTTP 钩子拦截。[归属检查](../../backend/src/app.ts#L258) · [会话动作](./MATRIX_STUDIO_API.md#actions)
3. 尝试结束时核查上下文。只读回合检查 HEAD 与文件状态，违规会记录风险并隔离绑定。写步骤在工作树中尝试提交，比较基线和 HEAD，记录文件、增删数、补丁摘要和内容。未形成可验收提交差异时按失败结算。工具活动、检查结果和变更均能追溯到尝试。[结算](../../backend/src/work-conversation/service.ts#L12454)
4. 交付把步骤、契约、尝试、提交、检查和公开记录固化到修订。至少两个不同项目有已完成且验收通过的写步骤，或启用 `RELAY_INTEGRATION_REQUIRED` 时，联调为必需项。此时至少需要两个已验收写仓，各仓均需可验证的提交与执行证据。可选联调只需一个满足证据要求的写仓，例如 ORDERS 写、PAY 只读且未强制联调。两者均需当前交付待签收、调度开放、Runner 有效且无在途联调或其他阻断。以实时 `jointTest.canRun / canRerun / blockers` 为准。Runner 在临时目录按提交准备快照，以 Node 执行登记的脚本并校验返回修订及检查结果。[联调条件](../../backend/src/work-conversation/collaboration-model.ts#L446) · [Runner](../../backend/src/collaboration/joint-runner.ts)
5. 联调处于 `queued / running` 时一律阻断签收。必需联调要求当前修订通过，可选联调的 `stale / failed` 本身不阻断签收。签收重算 `deliveryGate.blockers`，核对 `deliveryRevisionId / digest / actionId / reportSeq` 后冻结证据。返工重置目标步骤及受影响下游。签收后修订建立新 Mission 和 episode，重新规划与授权。合并、推送、发布分别需要独立操作。[签收门禁](../../backend/src/work-conversation/collaboration-model.ts#L577)

### 5.3 空间交换与日志

旧空间任务基于 `missions.space_id` 和项目快照，跳过 `ask`。运行前记录 `.relay/share` 基线，把其他参与仓的发布物复制到 `.relay/shared/<projectId>/`。成功后只发布变动的 UTF-8 文本到 `<exchangeDir>/<missionId>/<projectId>/<name>`。扩展名限 md、txt、json、csv、yaml、yml，每文件 64 KiB，每任务每仓最多 16 个，扫描上限 128 项。现有新建 V5 会话和 Mission 的 `space_id` 初值为空，交换流程接在旧协作回合。[交换规则](../../backend/src/space-exchange.ts) · [旧回合](../../backend/src/collaboration/turns.ts)

V5 诊断行写入 `logs/v5-<attemptId>.log`，此处创建的 Run 未同步设置 `log_path`。旧 `GET /runs/:runId/logs` 可能读到空结果。实时 Diff 基于当前工作树，历史证明优先取对应变更条目和冻结交付。交互式终端与逐尝试日志查询见 [拟增工具](#tools)。[诊断输出](../../backend/src/work-conversation/service.ts#L11447) · [运行读取](../../backend/src/runs/reader.ts)

<a id="studio"></a>

## 6. 同一会话内的普通回复与工程投递 · 提案

### 6.1 改动落点

沿用本机 Fastify 进程、数据库、会话 ID 和时间线。服务通过 `studio_conversations` 的持久标记判定协议。实例能力、会话状态、收件人能力和用户本条选择共同决定哪些操作可执行。[能力与路由](./MATRIX_STUDIO_API.md#studio)

```mermaid
flowchart TD
  Draft[草稿与待确认请求] --> Resolve[核对目录、意图、范围与引用]
  Resolve --> Accept[事务写轮次、快照、回执与用户条目]
  Accept -->|reply| Gen[普通生成队列]
  Accept -->|task| Task[受限工程输入]
  Gen --> Adapter[ReplyAdapter 无工具回复]
  Task --> Member[V5 成员或协调员]
  Member --> Gate[计划、授权、写锁与隔离]
  Gate --> Attempt[CLI 尝试与检查]
  Adapter --> Journal[同一会话的公开时间线]
  Member --> Journal
  Attempt --> Journal
  Journal --> Read[实时投影、历史快照与 SSE]
```

| 模块 | 新职责与复用点 |
| --- | --- |
| `frontend/src/features/conversations` 与 `state` | 页签按草稿或会话 ID 去重，分开保存草稿、阅读锚点、停靠布局和任务进展。关闭页签只移除视图。发送前持久化请求、键及已完成上传，收到回执仅清除对应提交版本，保留发送期间的新编辑 |
| `frontend/src/api.ts` 与共享类型 | 扩展握手、目标、回执、代次控制和按条目查证据的调用。新增 DTO 与 [现有共享类型](../../backend/src/types/work-conversation.ts) 一样保持浏览器可用。订阅新增事件，按修订合并，回放只读缓存独立 |
| `backend/src/routes` 与会话服务 | 新增严格的 Studio 路由及解析层。复用项目、成员和日志写入事务。旧服务握手 404 或协议不匹配时开放旧对象入口，保留 Studio 草稿。禁止超时后将消息改投旧接口，旧解析器会忽略目标字段 |
| 目录、上下文与适配器 | 新增版本化目标和模型目录、上下文装配与 `ReplyAdapter`。集中解析受管凭据和引擎配置，逐轮模型选择留在快照，写回原生配置走单独的显式设置操作 |
| 工程执行 | 在 `work-conversation` 受理、选仓、出队和交接各处复核子集。复用计划、尝试账本及证据模型，补跨会话锁、文件白名单和受管检查。禁止从当前所有成员重新扩大目标范围 |

### 6.2 受理事务与发送策略

1. 创建时可无项目，先保持 `activeMissionId=null`。首次关联项目时同事务创建 Mission、链接和成员。绑定空间按空间版本解析项目。加入第二仓只扩展可选范围，保持主仓，写步骤仍由计划授权。创建和首条发言一起提交。附件上传、工具操作需要先取得会话 ID。
2. 每轮明确 `target / route / intent / projectIds`。模型与 Bot 走 `reply`，引擎或 Agent 的单仓任务命中唯一成员，Matrix 的多仓 `task` 交协调员。普通 `ask` 使用公开证据。工程 `ask` 要求强制无工具并隔离原生上下文，无法做到时拒绝。提及只形成引用。默认模型、推理强度和图片支持由目标版本与实测能力确定。
3. 按 `thread / latest / fresh / anchor` 选取历史，先按来源仓过滤，再装配正文、明确选中的附件与引用。跨仓汇总须整体落在本轮范围内。排除私有提示、待核对结果、原始工具输出与凭据。快照冻结话题、历史上界、来源版本、摘录、附件校验和、目标与模型版本、工作树和权限。回放用历史数据。切换目标、范围或话题需隔离上下文。
4. 按主体、方法、资源路径和请求键查回执。事务内重查会话修订、目标、引用和可用能力，写轮次、用户条目、附件绑定、工程队列或普通生成、会话修订和业务回执。提交后再广播和调度。响应丢失时，已有会话按 `clientId` 查账，创建响应丢失用原键原体重试。冲突保留草稿供重新确认。[输入与回执](./MATRIX_STUDIO_API.md#studio-input)

### 6.3 两种后台工作

**普通生成**　每个会话最多一个活动生成。工作者按 `lease_epoch` 领取，`ReplyAdapter.probe / generate / lookup?` 对接供应商。先存供应商请求 ID，再消费增量。答案预留一个条目，累计正文按相同来源覆盖并递增 `itemRevision`。停止按 `generationId` 指定，重生成沿用原问题与快照，新建答案并指向旧生成。部分输出中断时保留内容，提交结果不明时标为 `unknown`，查询供应商或人工核对后再决定重生。只有明确未受理或供应商保证去重时才安全重试。[适配器与恢复](./MATRIX_STUDIO_BACKEND.md#storage)

**工程输入**　普通生成和工程任务可并行。工程按目标顺位出队，尝试单独冻结子项目、目标、模型、推理强度、话题、工具边界、步骤和授权。插话只交给同一活动成员的同一尝试，复核该尝试的全部范围和能力。上下文变化时保留原文，供用户选择下一轮。停止生成、停止工程和暂停派发各自限定作用对象，确认取消会话则同时收束两条路径。

**实时补齐**　重连时恢复 SSE 并重取实时投影，按上次连续收到的 `seq` 逐页补拉新条目。原位更新按 `(conversationId,item.id,itemRevision)` 替换，滚出窗口的活动条目按 ID 重取。列表条件扩展到已受理的 Studio 轮次与项目操作回执，无输入草稿靠本地保存的 ID 恢复。

<a id="tools"></a>

## 7. 空间、执行与工具权限 · 提案

**项目操作**　回放禁用全部操作。已签收、非 `auto` 模式或只读 Agent 仅可 `changes / read`。`test / preview / edit / undo` 都要求 `auto` 及相应权限。客户端切换模式、发起操作和确认变更时均重查条件。服务端在受理和确认时复核可见的状态、执行对象、范围与工具权限，写入另验计划授权、工作树和写锁。提案中的请求体未携带草稿意图，服务端绑定及验证模式的来源待定。[项目动作接口](./MATRIX_STUDIO_API.md#studio-tools)

| 场景 | 资源归属与准入条件 | 中断或冲突 |
| --- | --- | --- |
| 空间与派生 | `conversationId + episode` 固定空间版本、成员和交换目录，每轮另存参与子集、工作树、分支和基线。准备与成功结算沿用第 5.3 节的交换规则，清理旧副本，按来源去重。派生只复制已完成的可见记录，按提交建独立分支与树 | 在途范围冲突拒绝换空间。派生建树失败只清理本次新资源。新会话重建成员，写操作重新授权 |
| 计划与项目操作 | 将 `baseCommit / access / allowedPaths / checkIds / environment / contractIds` 纳入方案摘要。ORDERS 仅放行约定文件，PAY 在模拟网关只读回放。启动前核对授权、依赖、跨会话锁与受管检查版本，执行期限制写挂载和外部访问，归档复核真实差异 | 无法强制范围时拒绝启动。违规留证并阻断签收。只读失败仅重置目标步骤并另建尝试，保留上游提交。写入中断先核对，再调查、规划和授权 |
| 目标与手动编排 | 冻结定义、发起会话和空间版本。后端按无环依赖图派发就绪步骤，交接仅使用当前成功尝试的输出及来源。审批门放行后继，工程写权限另查方案。汇总回到原会话草稿 | 按 `runId + stepId + attemptId` 核对回调。失败步骤单独重试，旧结果只存历史。暂停冻结新派发，停止等待在途回执 |
| 定时任务 | 按 IANA 时区计算 UTC 触发时刻，`automationId + scheduledAt` 唯一。正式触发先验权限、范围和工作树，运行受管预检。复用需上次记录、现有收件人、项目、空间及空闲状态吻合 | 重启核对租约。预检非零或超时记跳过，打开工作树失败记失败。手动试跑只记预览 |
| 技能与 MCP | Skill 按命令名、版本、项目与目标校验，插入可编辑指令。现有入站 `/mcp` 之外新增受管出站客户端。新连接默认零工具授权，按工具输入结构逐项批准，仅选中且脱敏的结果可被引用 | 连接身份变化清空授权，工具约束变化重新授权。调用、取结果、出队和重生成均重验，撤权阻断旧摘录交接。结果不明禁止自动重发 |
| 终端与 SSH | 后端按主体和 `conversationId / spaceId / projectId / worktreeId` 隔离句柄。每个分屏有独立 PTY 和输出序号。凭据库或 SSH Agent 管理认证，确认主机指纹，转发限回环地址 | 恢复先查进程、序号、连接和指纹。已失效则重新建立，断线待核对的命令禁止自动重放 |
| Git 与浏览器 | 选块或项目修改预览绑定 HEAD、索引摘要、补丁及范围，确认时重验锁与授权。PR 生成可编辑预览。浏览器隔离来源，选区、日志和注释绑定页面修订 | 索引改变须重预览，跳转后重选元素。工具内容走专用鉴权通道，全局事件只传定位字段与状态 |

接口按资源查阅。[空间](./MATRIX_STUDIO_API.md#studio-spaces) · [编排与定时](./MATRIX_STUDIO_API.md#studio-workflows) · [技能与 MCP](./MATRIX_STUDIO_API.md#studio-library) · [停靠工具](./MATRIX_STUDIO_API.md#studio-tools)

<a id="migration"></a>

## 8. 增量迁移与失败回退 · 提案

复用现有表和枚举，从下一空闲迁移号开始，v30 为候选。各批次独立开关，先建立服务端约束，再开放客户端入口。下表为新增存储建议，详细列、索引与外键见 [增量设计](./MATRIX_STUDIO_BACKEND.md#storage)。

| 批次 | 新增持久化边界 | 验收与回退条件 |
| --- | --- | --- |
| P0 目录、无仓对话与回执 | `studio_conversations` 标记协议，`studio_targets / studio_models` 按版本追加，`studio_requests` 随业务事务记结果。`studio_turns` 唯一约束会话与 clientId，`studio_turn_projects` 保序。`studio_generations` 对每会话活动状态设部分唯一索引。普通附件绑定用户条目，工程附件同时绑定输入 | 空仓首发可回查，响应丢失只产生一个轮次。关闭生成后仍可读历史、停止或核对。旧会话沿旧入口操作 |
| P1 项目、交付和空间 | `studio_plan_scopes` 持久化授权范围，`studio_step_retries` 对原尝试唯一，`studio_evidence` 登记受管快照和有效期。空间、编排与定时需持久化版本、运行、租约及事件，具体表结构待定 | 双仓并发、仅 PAY 重试、旧尝试迟到、工作树变化和撤权时均可追溯。关闭写能力后冻结后继派发 |
| P1/P2 停靠区与技能库 | 持久化项目动作、受管目录、工具授权版本及摘录来源，连接句柄由宿主管理。工具专用通道形式与归档期限待定 | 进程退出、主机指纹变化和 MCP 授权撤回后阻止使用失效句柄与旧授权 |

**升级**　停写并备份一致的 SQLite 快照及关联附件、证据和工作树映射。事务建表、约束和索引，最后更新 `user_version`。失败回滚后复查版本，成功执行 `PRAGMA foreign_key_check`、`PRAGMA integrity_check`，核对会话、条目、附件、授权和已签收修订数量。覆盖空库、含 v29 旧数据的库和中断重启。

**旧对象**　仅在无在途尝试、未决输入、待接管交还、审批和恢复事项时逐会话显式升级。保留原 ID、旧收件人与证据，缺来源的历史仅供阅读。升级后新增写入须有完整范围。新前端连旧服务时保留 Studio 草稿，旧客户端连新服务时由后端拒绝可能丢失 Studio 路由信息的写入。

**热关闭**　停止接受受影响的新操作，未交接工程输入释放租约、追加 hold，保留队列。未交接生成以失败收束。仍能隔离的在途工作只做收尾归档，隔离失效时请求停止，存疑时进入核对。重新启用后由用户显式恢复，服务重新检查权限和范围。

**版本回退**　优先关闭功能并保留能识别协议标记的只读服务。若须回退 v29 二进制，先停调度并保存升级后的完整数据副本，再恢复升级前的库和配套目录。新增历史从副本导出或通过前向修复找回。仅改 `user_version` 会让旧服务误判新对象。
