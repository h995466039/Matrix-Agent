# Matrix Agent V5 · Conversation Native 交接记录

对应 [spec.v5.md](../spec.v5.md)（V5.1 · 2026-12-21）。当前实现已推进到 **schema v29**：M1–M4 的会话入口、宿主队列、PI 路径、多仓依赖调度与契约闭环、上下文冻结、只读审计、团队协作工作面、联调 attempt 与重跑、交付签收/返工/继续修订、人工接管与项目说明、四类待决策、失败作业重试、精确/部分/越界只读回放、首句与输入区附件、Diff 行追问，以及 **V5 自动协调闭环**（自动选仓与排除理由、逐仓只读调查、方案/显式授权衔接、失败单作业重试、重启不重放、顺序排队、未授权方案替代、取消/撤回/改派收口、已签收交付只读追问不新建协调流）均已接入，并保留旧 V2/V4 页面、API、深链与证据链。**真实引擎已验证 PI 1.8.0 的 V5 A01/A02/A04/A06、DSH 0.3.0-rc.3（经 `dsh-tui 0.20.2` 透传）的 V5 全链路（自动协调选仓与排除理由、逐仓只读调查、A01/A02、三仓方案/授权、ORDERS/WEB 真实授权写入、PAY 只读契约核对、联调、签收与重启恢复；含 headed Chrome 实机全链路与 9 张截图），以及 PI/DSH/OpenCode 的真实 smoke（旧执行路径）；OpenCode 的 V5 全链路、真实引擎附件解析、非终态多仓旧任务接手、12 仓/200% 缩放/读屏人工走查尚未完成**，见第 6 节。本文不把未验证能力写成完成。

## 1. 数据与迁移（schema v29）

当前 `SCHEMA_VERSION = 29`，由 `backend/src/migrations.ts` 顺序执行 v24–v29 迁移，只新增表/关联或必要字段，不删除旧表、不改写旧授权与验收事实：

- **v24**：`backend/src/work-conversation/schema.ts` 的 `migrateWorkConversationsV5` 建立 `work_conversations`、`conversation_dispatch_controls`、`conversation_plan_authorizations`、`mission_links`、`work_conversation_members`、`user_input_queue`、`attachments`、`run_attempts`、`run_attempt_steps`、`reconciliation_records`、`harness_bindings`、`joint_test_attempts`、`work_conversation_items`，并为 `runs`、`run_events`、`artifacts`、`sse_events` 补充关联字段。
- **v25**：为 `user_input_queue` 增加 `resolved_recipient`、`target_attempt_id`、`queue_seq`，为 `mission_steps` 增加 `access`，并回填已有队列顺序与收件人。
- **v26**：重建 `user_input_queue` 的 `CHECK` 约束以允许 `requested_action='plan'`，逐行复制旧队列数据，保留唯一键和索引。
- **v27**：为 `mission_interfaces` 增加契约闭环字段：`provider_step_id`、`consumer_step_id`、`delivered_attempt_id`、`delivered_at`、`delivery_evidence`、`verified_attempt_id`、`verified_at`。
- **v28**：`migrateWorkConversationsV28` 为 `joint_test_attempts` 增加 `work_conversation_id`、`delivery_revision_id`、`delivery_digest`、`pid`、`result_digest`、`failure_projects_json`、`manifest_json`；新增 `delivery_revisions`、`delivery_decisions`、`conversation_cases`、`conversation_case_events`、`conversation_project_takeovers`、`conversation_collaboration_snapshots`；补齐联调与交付索引。
- **v29**：`migrateWorkConversationsV29` 新增 `conversation_coordinator_states` 与 `conversation_coordinator_jobs`；保存协调目标、阶段/状态（`routing/investigating/drafting_plan/awaiting_authorization/executing/verifying/delivery/done/failed`）、选仓与排除快照、逐仓调查摘要、关联方案/报告，以及带 project/member/focus/input/lease/generation/error 的可重试作业（`route/investigate/plan/report`）。
- 约束/触发器：`run_attempts` 终结后 `outcome` 冻结且行不可删除；`run_attempt_steps` 不可删除；`reconciliation_records` 完全只追加；`harness_bindings` 同会话/成员/项目至多一个 `active`；`user_input_queue(work_conversation_id, client_id)` 唯一；`mission_links.mission_id` 唯一；`conversation_coordinator_states.goal_input_id` 唯一；`delivery_revisions` 不可删除且 `accepted` 后不可更新；`delivery_decisions`、`conversation_case_events` 只追加；`joint_test_attempts` 终结后冻结且不可删除。
- 迁移测试位于 `backend/test/migration.test.ts` 与 `backend/test/work-conversation.test.ts`，覆盖 v1→current、v25→v26、v26→current（含 v27/v28）以及 schema v29 建表与重复执行幂等，验证旧队列/契约/交付数据保留。

## 2. 后端模块与 API

- `backend/src/work-conversation/service.ts`：WorkConversation 聚合、输入队列状态机、调度控制、恢复核对、计划/授权/授权执行、依赖调度、契约交付/核对、只读审计、上下文冻结、附件生命周期、旧任务 claim，以及 M4 的联调、签收、返工、继续修订、接管、决策与重试动作；同时承载 V5 自动协调状态机（自动选仓、逐仓只读调查、方案/报告作业、失败单作业重试、重启不重放、容量回队、等待/替代/取消收口）。授权写执行必须产生真实提交差异，否则按失败处理且不生成交付；执行提示词不再混入调查/方案阶段的只读原始指令。
- `backend/src/work-conversation/collaboration-store.ts`：交付修订与决定、联调 attempt、协作事项（`conversation_cases`）与事件、项目接管、协作回放快照、四类待决策与失败作业（含 `v5_coordinator_job`）的持久化查询。
- `backend/src/work-conversation/store.ts`：行映射、调度控制追加、会话时间线 Journal（流式正文更新同一 item，`source_key` 幂等）。
- `backend/src/work-conversation/prompts.ts`：直答、只读调查、方案回合、授权执行提示词；写执行明确说明当前步骤已获显式授权、此前调查/方案阶段的只读限制不适用于本步骤；重建上下文明确标注「上下文由 Matrix 重建」；已签收交付只读追问使用冻结交付证据。
- `backend/src/work-conversation/delivery-followup.ts`：把已签收交付的证据、报告、步骤与契约冻结进只读追问提示词；该回合 `toolMode=none`，不读取当前工作树。
- `backend/src/work-conversation/prompt-attachments.ts`：附件归属/校验/内联/截断与不可信数据边界。
- `backend/src/delivery/`：交付门禁与要求（`requirements.ts`、`managed.ts`、`types.ts`）。
- `backend/src/conversation/`：Mission 级公开输出采集（`public-output.ts`）、历史/归档读取与旧回放；不替代 V5 协作快照回放。
- `backend/src/runs/attempt-ledger.ts`：不可变 `run_attempts` / `run_attempt_steps` 账本、lease 续期、`attemptId + generation + leaseToken` fencing、恢复核对 revision CAS。
- `backend/src/dsh-command.ts`：统一解析 DSH transport、版本/help/运行参数；识别 `dsh-tui`（含 `.cmd`/`.js` 路径）并让版本探测、help、V5 执行与旧 adapter 全部走 `dsh-tui dsh ...` 透传。新建配置在检测到本机安装 `dsh-tui` 时优先选择它，未安装时回退 `dsh`；已持久化的旧 `endpoint: dsh` 不会自动迁移。写执行显式传 `--permission-mode`：所有平台默认 `danger-full-access`（可由 `DSH_PERMISSION_MODE` 覆盖）；只读回合始终显式 `--permission-mode read-only --approval-policy never`。
- `backend/src/harnesses/probe.ts`：三态 HarnessDescriptor 握手探测，证据写入 `<dataDir>/harness-probes/<harness>-<digest>.json`；能力在每次探测时重新计算。经 `dsh-tui` 探测时分别记录启动器版本（`dsh-tui --version`）、DSH 运行时版本（`dsh-tui dsh --version`）、`transport=dsh-tui` 与透传 help 证据。
- `backend/src/harnesses/drivers.ts`：V5 执行驱动。PI 使用 `--mode rpc` JSONL；DSH 使用 `dsh-tui dsh --profile headless --json`（未安装 `dsh-tui` 时回退 `dsh --profile headless --json`）；OpenCode 使用 `run --format json`。只读技术隔离分别为 PI `--tools read,grep,find,ls` + 禁用扩展/MCP/skills/context/prompt，DSH `--permission-mode read-only --approval-policy never`（加隔离检出），OpenCode 权限环境仅作为普通限制模式且 descriptor 的 `enforcedReadOnly` 仍为 `unverified`。DSH 写执行始终显式传 `--permission-mode`（默认 `danger-full-access`，可由 `DSH_PERMISSION_MODE` 覆盖）与 `--approval-policy never`，不会沿用上一轮只读模式。
- `backend/src/routes/conversations.ts` / `routes/attachments.ts`：`/api/v1/conversations*`、`/api/v1/inputs*`、`/api/v1/legacy-missions/:id/claim`、`/api/v1/harnesses`、`/api/v1/attachments*`；全部修改路由接入幂等键指纹与 revision/lease/gen CAS。
- SSE：`/api/v1/events/stream` 支持 `conversationId` 与 `after`/`Last-Event-ID` 游标，持久化 `seq` 即 eventId；事件包括 `conversation.updated`、`dispatch.updated`、`input.updated`、`attempt.updated`、`activity.updated`、`item.updated`、`authorization.updated`、`plan.updated`、`recovery.updated`、`attachment.updated`。
- 旧任务接手：`POST /legacy-missions/:id/claim` 校验 `expectedUpdatedAt`、空闲（无在途 Run）、无未完成终结回调、无未结束 takeover、未被链接，并对未完成联调/验证/契约/交付/计划执行等能力 fail-closed；事务内创建会话/成员/唯一 `mission_links(owner=v5)`、回填旧 `conversation_entries` 为只读历史 item、物化暂缓并追加旧决策引用；接手后旧写接口由冻结 hook 拒绝并返回新会话 ID，旧读取与深链保持可用。

### V5 会话动作（`POST /api/v1/conversations/:id/actions`）

`stop_current_run`、`pause_dispatch`、`resume_dispatch`、`cancel`、`include_project`、`reconcile_recovery`、`authorize`、`decide`、`takeover`、`handback`、`project_note`、`retry_job`、`run_joint_test`、`accept_delivery`、`rework`、`continue_revision`。

### V5 自动协调闭环（schema v29）

- **触发与选仓**：团队会话以自动收件人（`mode=auto|coordinator`）提交 `ask`、`investigate`、`plan`、`modify` 目标时，创建协调状态与 `route` 作业。协调引擎只选择完成目标所需的最少仓库，持久化每仓纳入理由和调查关注点，并为全部未选仓库记录 `excluded` 理由；被排除仓库不创建调查作业或执行 attempt。
- **逐仓只读调查**：每个入选仓库各建一个 `investigate` 作业并驱动隔离 worktree 中的只读 attempt（DSH 显式为 `--permission-mode read-only --approval-policy never`）。调查结果保存摘要、关注点与时间线证据序号；某仓失败只把该仓作业置为失败，其他已完成结果保留。
- **方案与报告**：全部入选仓调查完成后，`ask`/`investigate` 生成带证据和排除理由的协调报告；`plan`/`modify` 创建 `plan` 作业，复用既有方案解析、依赖/循环校验和契约校验，生成待授权方案并进入 `awaiting_authorization`。任何写入仍必须由用户显式授权当前方案 digest，未授权时写 attempt 数为零。
- **失败与重试**：`retry_job` 支持 `kind=v5_coordinator_job`，且只接受 `failed` 作业；路由/方案/报告失败使工作流失败，调查失败只标记该调查作业。重试单仓调查时保留其余已完成调查证据，并清除失败作业的旧输入绑定。服务重启会把遗留的 `running` 协调作业置为 `failed`、在错误中写明“未自动重放”并保留已完成的逐仓证据，等待用户显式重试。
- **容量与顺序**：协调引擎暂时无容量（`CoordinatorBusyError`）时，`route` 作业回到 `queued`，同时把目标输入恢复为 `queued` 并刷新时间线回执，稍后重新调度。同一会话已有活动协调流程或待签收交付时，新协调目标以 `waiting` 入队，前一流程完成/交付签收后自动激活。
- **替代、取消与只读追问**：未授权（`proposed`/`blocked`）的旧方案收到新的显式 `plan`/`modify` 目标时会标记 `superseded`，取消旧流程及其排队/运行作业；取消会话、撤回排队目标或把目标改为定向成员也会取消受影响的协调状态和作业（撤回只影响该目标自己的工作流）。已签收交付上的自动收件人追问保持 `toolMode=none`，只读取冻结交付证据，不创建新协调流。

### M4 关键语义

- **联调 attempt 与重跑**：`run_joint_test` 绑定当前交付修订的 `deliveryRevisionId + digest`，创建持久 `joint_test_attempts`（attempt 序号、pid、manifest、结果摘要、失败项目）。联调未通过/结果未知时 `accept_delivery` 返回 `ACTION_NOT_READY`；重跑必须携带 `previousAttemptId` 且等于最新 attempt，否则 `VERSION_CONFLICT`；旧 attempt 保留为只读历史，不覆盖、不自动重放。
- **交付修订与签收**：步骤完成并验收后生成 `delivery_revisions`（`draft → pending → accepted / rework_requested / superseded`）与交付报告 item（`reportSeq`、`digest`、`actionId`）。`accept_delivery` 必须同时匹配 `deliveryRevisionId`、`digest`、`actionId`、`reportSeq`（以及可选会话 revision），写入只追加的 `delivery_decisions`；已签收修订不可更新/删除，重复签收 409。多仓交付在存在跨仓契约时必须通过最新联调 attempt。
- **返工隔离**：`rework` 针对 `pending` 交付的指定步骤，只重做责任步骤及其下游依赖（例如 ORDERS 返工会重做 ORDERS 与等待其契约的 PAY，不重跑独立 WEB），生成新交付修订，旧交付转 `rework_requested`，旧 attempt/证据不被覆盖；新修订需要重新联调。
- **继续修订与只读追问**：`continue_revision` 冻结已签收交付并创建新 episode/新交付修订（`draft`），旧修订保持 `accepted` 可对照。已签收后普通追问进入“已签收交付只读追问”：`turnMode=answer`、`toolMode=none`，只使用冻结交付证据；不影响旧交付。
- **人工接管**：`takeover` 绑定项目、`expectedImpactRevision` 与会话 revision，写入 `conversation_project_takeovers`（token 仅在接管期间有效）；接管期间该项目的新步骤、联调等动作被阻止，可追加 `project_note`；`handback` 需 token 与当前 impact revision，交还后恢复调度。
- **四类待决策与失败作业**：`decide` 处理 `case | message | decision | approval`，要求 `targetId + resolution` 与可选会话 revision CAS，只追加处理记录；`retry_job` 可重试失败的 `coordinator_job` 或 `run_finalization_job`，旧失败记录保留。
- **只读回放**：领域事务内调用 `captureCollaborationSnapshot` 写 `conversation_collaboration_snapshots`（递增 cursor、label、as_of、projection_json）。`GET /conversations/:id/collaboration?at=<cursor>`：精确快照返回 `coverage=complete`；游标位于两个快照之间时返回最近不晚于 `at` 的快照并标 `coverage=partial` 与 `unavailableReason`；越界返回 409 `REPLAY_CURSOR_OUT_OF_RANGE`，损坏返回 `REPLAY_SNAPSHOT_INVALID`，不自动回退实时。回放投影的 `capabilities` 全部为 false。
- **首句附件与输入区附件**：首句带附件时，前端先以不带 `input` 的创建请求取得空草稿会话，再逐文件上传，最后通过 `/inputs` 一次提交正文与 `attachmentIds`；失败重试复用同一会话与幂等键。输入区支持上传/重试/移除；未送达排队输入可用带 revision 的 `PATCH /inputs/:id` 移除附件；已送达/已引用附件 `DELETE` 返回 409；未引用附件软删并清理 blob。
- **Diff 行追问**：变更卡渲染逐行 unified diff 与行号；点击“就此追问”只把 `diff-line` 引用（path/commit/startLine/patchHash）追加到本地草稿并聚焦输入区，不自动发送；服务端按最新 change 校验并标记过期引用。
- **团队会话从首页默认进入方案**：首页勾选多个仓库创建团队会话时，首句以 `requestedAction='plan'` 提交，只读调查完成后生成待授权方案（`createPlanAfterInvestigation`），不会因自然语言未命中“修改”动词而停留在无方案的调查状态。

### 已实现的状态机语义

- 输入先写 `accepted`，同事务推进到 `queued`；`requested_timing=auto` 落库时解析一次为 `immediate | after_turn` 并持久化。
- 忙时默认 `after_turn` 走宿主队列；显式 `steer` 仅在当前活动尝试为 PI RPC 且能力握手 `nativeSteer=supported` 时接受，否则 422 `CAPABILITY_UNSUPPORTED`（不静默降级）。PI 原生插话：RPC 确认接收 → `delivered`；只有观察到 `queue_update` 移出队列且 `role=user` 的 `message_start`/`message_end` 文本精确匹配，才迁到 `applied`；可靠拒绝 → `rejected`；进入 `handing_off` 后响应丢失/进程退出 → `unknown`；尝试结束仍无采用证据 → `unknown`，不自动重发。
- 投递租约：领取 `queued → claimed`（generation+1、有限 lease）、外部 I/O 前 CAS 写 `handing_off`；过期 `claimed` 可回到队列，过期/重启遗留 `handing_off` 一律 `unknown`；晚到回调被 leaseToken/generation 拒绝。
- 三种控制分开：`stop_current_run` 先在同一事务写会话 `hold` 并把会话置为 `paused`，再只对点击投影中的精确非空 `attemptIds` 发停止信号（集合不匹配 409）；`pause_dispatch` 不影响当前尝试并可幂等返回当前暂缓；`resume_dispatch` 必须携带当前 `holdId`，已取消会话不能复活；`cancel` 需 `confirm:true` 与当前 revision，未送达输入转 `canceled` 并保留回执，已送达 native 输入无证据时转 `unknown`，在途尝试请求终止。
- 恢复：启动对账所有未终结 `run_attempts`（可确认无写通道/无交接占位/无存活 pid → `interrupted`，否则 `unknown`），`RunState` 合法收敛，`recovery_review_state=unreviewed`；`reconcile_recovery` 只追加 `reconciliation_records` 并递增 `recovery_revision`，`cleanup_required` 保持可再次核对，其余 `resolved`，旧 revision 409，永不自动重试。`unknown` 输入必须人工核对（说明或公开证据引用），核对后旧记录保留且不可再次改写。
- 方案/授权/执行：修改请求先进入只读方案回合；完成后生成 `mission_plans` 版本 + `mission_steps` + 时间线 plan item，授权必须携带当前计划内容 digest（及可选 planId/version/revision），写入 `conversation_plan_authorizations` 并触发授权写执行；写执行在隔离 Worktree 内运行，提交检查点并把 change item 与 test item 写入时间线；源仓库不被修改。新方案版本把旧版本标为 `superseded`，旧 digest 不能授权新内容。
- 多仓依赖调度：方案步骤必须显式返回 `dependsOn`（无依赖写 `[]`）；服务端拒绝缺失、非数组、未知步骤、跨计划、自环、循环和重复步骤。就绪集合由现有调度器按独立项目/成员并行领取，同仓/同成员串行；待处理的只读追问优先于下一步计划执行；排队中的修改请求不会替换已授权执行目标。
- A19 契约闭环：提供方 `write` 步骤必须提交带证据的 `v5-contract-delivery` 报告，消费方 `read` 步骤必须提交 `v5-contract-verification` 报告；只有提供方步骤完成并验收、契约版本/校验和匹配且状态为 `delivered` 时才放行消费方只读核对。缺失/无效/失败报告使对应步骤进入返工并阻断计划；执行或核对期间契约修订变化时旧尝试失败且不覆盖新版本，无关独立仓步骤保持完成。
- 只读审计 fail-closed：`auditReadOnlyAttempt` 对缺少工作树、缺少 `.git`、缺少基线提交、无法读取 HEAD、`git status` 失败均返回 `clean: false`；违规时尝试失败、绑定标记 `lost`、写入恢复/审计时间线；源仓库保持干净。
- 上下文冻结：`AttemptContextManifest` 绑定会话、尝试、成员、项目、`turnMode`、当前输入/已消费留言、公开上下文、附件元数据与当前计划/步骤/绑定契约；完成前重新校验，被篡改时尝试降为 `failed` 并记录“上下文冻结校验失败”。原生插话在 `handed_off` 事务内校验冻结清单，只允许本次插话输入及其附件。

## 3. 前端

- `frontend/src/features/conversations/`：`ConversationPage.tsx`、`CollaborationWorkspace.tsx`、`collabModel.ts`、`model.ts`、`conversations.css`，复用 V4 设计令牌（深/浅色、语义色、可读字号、减少动态效果）。
- 路由：`#/`（以及 `#/conversations`）为会话首页；`#/conversations/:id` 为会话页；团队会话支持 `surface=collaboration&lens=star|swarm|list&node=...` 并保留 `at` 回放游标，非法值保守拒绝。旧 `#/now`、`#/missions?...`、`#/team`、`#/deliveries` 等路由保持原样；无 hash 的根路径仍保留旧工作台以兼容现有回归（`#/` 才进入 V5 首页）。
- 会话首页：选择仓库（不要求空间/任务类型）、多选仓库创建团队会话（默认提交 `plan` 动作）、大输入区原子提交首句、首句附件（先创建空草稿 → 逐文件上传 → 提交正文+附件）、最近会话列表；无仓库时显示「接入本地仓库」，注册弹窗与成功提示在 V5 会话路由内正常挂载并刷新项目列表。
- 会话页：页头标题/重命名、自然阶段标签、状态标签、成员、暂缓标记、实时连接状态；时间线包含用户消息状态、附件 chip 与预览弹窗、成员公开回复、折叠工具活动、恢复卡片、方案卡、变更卡（逐行 Diff + 行号 + “就此追问”）、测试卡、决定/授权卡、交付卡（证据/联调/门禁/决定历史/签收/返工/继续修订）；队列条、运行控制条、上下文抽屉、恢复核对和单一输入区完整保留。
- 输入区：收件人、时机、动作、上下文引用、附件上传/重试/移除、草稿持久化与幂等提交；上传中/失败/未就绪时阻止发送并说明原因；附件能力提示按目标尝试/绑定/当前时机真实显示，自动收件人跨多引擎时汇总各引擎能力，成员未绑定时明确说明；回放/只读时禁用全部输入与操作。
- 团队协作工作面：页头提供“对话 / 协作”切换和协作脉搏；协作面提供星图、蜂群、列表三个镜头，全部来自同一实时投影，不从演示数据造关系：
  - 星图展示仓库成员、计划步骤、真实依赖/契约/阻塞边，支持筛选、仓库过滤、缩放、选中节点与检查器；
  - 自动协调状态条展示阶段/状态、选仓计数与纳入/暂不纳入卡（理由、关注点、调查状态、证据序号）、当前作业/错误与方案入口；星图和蜂群使用同一 `coordinator` 投影展示协调员与选仓摘要；
  - 蜂群按成员展示步骤、尝试、活动流与交接/验证摘要；
  - 列表支持键盘上下选择与检查器定位；
  - 节点“追问”只预填收件人/引用并确认，不自动发送，不覆盖已有正文或选择；草稿、收件人、动作在对话与协作面之间共享并持久化；
  - 多路并行时“停止本轮”列出精确目标尝试，并要求目标全部进入终态后才确认停止。
- 协作与门禁面板：展示四类待决策（case/message/decision/approval）及确认对话框、失败作业（旧协调员作业 / V5 自动协调作业 / 运行终结作业）与重试、人工接管（选择仓库、确认、记录说明、交还）、加入项目；760px 窄屏下压缩布局，保留星图视口与操作入口。
- 回放边界（已实现）：`?at=<cursor>` 从协作快照读取历史投影；顶部显示“历史回放 · 只读”横幅；精确/部分（记录不完整）/越界错误三态明确；回放期间隐藏未来交付证据、禁用授权与输入、保留实时草稿；在对话/协作、镜头切换与刷新后保留 `at`；返回实时先刷新实时投影成功后再清除游标，不自动发送旧草稿；回放错误不回退实时。
- 交付卡：显示当前修订、摘要/步骤/契约/验证证据、联调状态与历史（`运行联调` / `重新联调` 绑定 `previousAttemptId`）、门禁阻断原因、签收说明对话框、返工对话框（选择责任步骤）、继续修订对话框；已签收交付只读展示，“基于交付只读追问”只准备带冻结证据提示的草稿，不自动发送。

## 4. 能力矩阵（真实探测与运行结果）

| Harness | 探测方式与证据 | streaming / publicOutput / activity | nativeSteer | nativeFollowUp | cooperativeInterrupt | continueNativeSession | enforcedReadOnly | toolApprovals | 附件 |
|---|---|---|---|---|---|---|---|---|---|
| PI 1.8.0 | `GET /api/v1/harnesses` 真实启动 `pi --mode rpc ...` 并完成 `get_state` JSONL 握手；证据见 `docs/v5-audit/real-pi/report.json` | token / supported / supported | supported（PI RPC `steer` 响应确认 + `queue_update` 移出队列 + `role=user` 的 `message_start`/`message_end` 精确匹配） | supported（协议具备；默认队列仍走 hostQueue） | supported（RPC `abort` 确认 + 进程终止） | supported（`--session-id`，真实 A02 已验证原生续接） | supported（`--tools read,grep,find,ls` + 禁用 extensions/MCP/skills/context/prompt；真实 A01 验证） | unsupported（`--approve` 仅是项目信任，不作为逐动作批准） | unverified |
| DSH 0.3.0-rc.3（经 `dsh-tui 0.20.2` 透传） | `GET /api/v1/harnesses` 经 `dsh-tui --version`、`dsh-tui dsh --version` 与 `dsh-tui dsh --profile headless --help` 完成双版本/协议握手并记录 `transport=dsh-tui`；真实 V5 E2E 与 headed Chrome 实机通过，证据见 `docs/v5-audit/real-dsh/report.json`、`docs/v5-audit/real-dsh-browser/report.json` 与调用轨迹 | step / supported / supported | unsupported | unsupported | unsupported | supported（`--session-id`；真实 A01→A02 原生续接与 ORDERS 写执行续接均已验证） | supported（`--permission-mode read-only --approval-policy never`；真实自动协调/方案/PAY 均显式只读并审计通过） | unverified | unverified |
| OpenCode 2.4.4 | 版本 + `opencode run --help` 握手；真实 smoke（旧执行路径）通过；未验证原生会话绑定/只读边界 | step / supported / supported | unsupported | unsupported | unsupported | unverified（`--session` 存在但绑定校验未实测，未启用） | unverified（使用隔离检出与受限权限 env，但不标“只读已隔离”） | unsupported | unverified |

`hostCapabilities` 三项（`hostQueue/hostStop/dispatchPause`）对所有引擎始终 `supported`，由 Matrix 自身实现。失败探测会重新回到 `unverified`；可执行文件摘要变化或缓存间过会重新探测。DSH/OpenCode 显式 `steer` 会返回能力错误而非降级。`--help` 暴露参数只证明选项存在；上表中 DSH 的只读隔离、原生续接以及 V5 自动协调/授权写入全链路已由真实 V5 行为验证，`toolApprovals` 与附件解析保持 `unverified`。

## 5. 验证记录（2026-12-21 本机实测）

| 检查 | 结果 |
|---|---|
| `npm --prefix backend run typecheck` / `npm --prefix frontend run typecheck` | 通过 |
| `npm --prefix frontend run lint` | 通过（0 warnings / 0 errors） |
| `npm --prefix backend run test:v5` | **40/40 通过**（113.6s），覆盖 `work-conversation.test.ts`、`m4-collaboration.test.ts` 与 `auto-coordinator.test.ts`（9 项自动协调状态机回归） |
| `npm --prefix frontend test` | **54/54 通过**，包含 `collab-model.test.mjs`（自动协调阶段/选仓投影、Diff 解析/过期、附件重验、`at` 路由、追问预填等）与 `conversations.test.mjs`（路由、队列、时机、附件等） |
| `npm --prefix backend test`（全量回归） | **275/275 通过**（525.35s），含 `dsh-tui.test.ts`、`work-conversation.test.ts`、`m4-collaboration.test.ts`、`auto-coordinator.test.ts`（9 项）、`contract-closure.test.ts`、`readonly-audit.test.ts`、`prompt-attachments.test.ts`、`steer-evidence.test.ts`、`migration.test.ts` 等全部既有与新增回归，无失败 |
| `npm run build` | 通过（后端 tsc + 前端 tsc -b + Vite 生产构建；Vite 提示主入口 chunk 超过 500 kB，不影响构建） |
| 本机实机使用走查（`scripts/launch.mjs` 单服务 + Chrome + 真实 PI 1.8.0，无 fake 包装） | **PASS**（2026-12-20T23:40:35Z–23:41:56Z）：V5 首页空状态经 UI 注册仓库 → 真实单仓只读调查 16.9s / 6 条工具活动 → 原生会话追问 9.9s（`contextMode=native`、同一 binding）→ 服务重启后历史与最近会话恢复 → 真实双仓只读方案 37.9s（`PLN-QCQC1D`）→ 星图/蜂群/列表三镜头正常渲染；两源仓均保持干净，`pageerror=0`。本轮实机发现并修复：V5 会话路由漏挂 `RegisterProjectDialog`/`Toast`；`coordinatorEnabled=false` 时协调员运行时误抢重试作业。 |
| `npm run test:v5-ui`（`tests/e2e/v5-conversation-ui.mjs`） | **PASS**：首页→单仓只读调查→忙时排队/编辑→停止本轮暂缓→恢复→暂缓→取消确认→第二会话方案卡→显式授权→隔离变更/测试卡；无页面错误 |
| `npm run test:v5-collab-ui`（`tests/e2e/v5-collaboration-ui.mjs`） | **PASS**：双仓星图/蜂群/列表、筛选、缺失节点、刷新恢复草稿与选择、追问确认不发送、多目标停止、760px 无横向溢出 |
| `npm run test:v5-m4-ui`（`tests/e2e/v5-m4-ui.mjs`，新增） | **PASS**：13 个场景——首句附件（空草稿→上传→`attachmentIds`）、附件预览、三仓方案授权、联调与重新联调（`previousAttemptId`）、签收交付、已签收只读追问+输入区附件上传/删除/发送、已引用附件 DELETE 409、Diff 行追问只生成引用不发送、精确/部分/越界回放与草稿保留/回到实时、人工接管/说明/交还、加入第四个项目、继续修订 v2、返工 v2、四类待决策、失败作业重试、排队附件移除（revision PATCH）；无 `pageerror` |
| `RELAY_REAL_ENGINES=1 npm run test:v5-real-pi` | **PASS**（PI 1.8.0）：A01 13.9s、A02 9.3s（原生续接 `contextMode=native`）、A04、A06 stop 与 pause/resume/cancel；4 个真实 attempt，`sourceClean=true`；报告 `docs/v5-audit/real-pi/report.json`（2026-12-20T18:35:57Z–18:36:48Z） |
| `RELAY_REAL_ENGINES=1 npm run test:v5-real-dsh`（`dsh-tui 0.20.2` → `DSH 0.3.0-rc.3`） | **PASS**（2026-12-21T05:24:29.636Z–05:28:47.615Z）：9 个真实 attempt 全部 `completed`；19 次真实 `dsh-tui` 调用中 10 次为运行调用（1 次自动协调选仓 + 9 次 attempt），全部为 `dsh-tui dsh --profile headless ...` 透传（8 次只读 `--permission-mode read-only`、2 次授权写 `--permission-mode danger-full-access`，均 `--approval-policy never`；进程未设置 `DSH_PERMISSION_MODE`，验证产品默认最高权限）。自动协调选入 ORDERS/WEB/PAY 且无排除仓，三仓只读调查 `ATT-533UNU` / `ATT-E8G3XW` / `ATT-1ZWSD5` 完成；A01 34.5s（`ATT-Z52KER`、`BND-4QTJRP`）→ A02 13.2s 原生续接（`ATT-GDGGQ3`、同 binding、`session-01fd43d2-6bd5-4475-901b-d12f08302986`）；方案 `PLN-KB9C3U`（`IF-0EM0MA`，digest `1f430dfb…`）→ 授权 `AUT-7T879Q`（错 digest 409 `VERSION_CONFLICT`）→ ORDERS `ATT-TFUWMG` 提交 `bcd51515`（`src/orders.js`，真实测试 3/3）、WEB `ATT-7T7JF4` 提交 `f019dab8`（`src/checkout.js`，真实测试 2/2）、PAY `ATT-RQRWHD` 只读核对无提交且契约 `verified` → 联调 `JTA-RWDY99` 7/7 检查通过（`resultDigest=222bb36b…`）→ 交付 `DLV-KM5FJH` 于 `2026-12-21T05:28:46.434Z` 签收（`digest=afb6ccfc…`）；错 digest/actionId/reportSeq/revision 与重复签收均 409；重启后授权、attempt、契约、交付、联调与原生 session 全部恢复；三个源仓始终干净且 HEAD 未变。报告 `docs/v5-audit/real-dsh/report.json`、调用轨迹 `dsh-tui-invocations.jsonl` 与 9 份 `v5-ATT-*.log`（仅有本机缺少 `orca-agent-hooks` 插件的启动 warning） |
| `RELAY_REAL_ENGINES=1 PLAYWRIGHT_CHANNEL=chrome npm run test:v5-real-dsh-browser`（新增） | **PASS**（2026-12-21T05:28:52.914Z–05:32:30.063Z；headed Chrome `159.0.8154.108` + 真实 `dsh-tui 0.20.2 / DSH 0.3.0-rc.3`）：从 V5 首页勾选三仓创建会话 `CNV-S0GQGH`；自动协调 `CCS-Q8W2DJ` 在页面显示 investigating / awaiting_authorization / done，3 仓只读调查（`ATT-J6CTVM` / `ATT-ZBZJAD` / `ATT-JV1ELD`）完成；方案 `PLN-E74RHQ`（digest `fc3d563d…`）点击前未授权，点击“确认并授权计划 v1”后 ORDERS `ATT-3PU15E` 提交 `36d486b2`、WEB `ATT-J3QT5Y` 提交 `7d5f2468`、PAY `ATT-4UJGCQ` 只读核对；联调 `JTA-R8W931` 7/7 通过，交付 `DLV-JDP7VE` 经页面核对后于 `05:32:22.005Z` 签收；重启后页面与投影恢复 `coordinator.phase=done`、方案已授权且 implemented、联调 passed、交付 accepted、三仓选中。共 20 次真实调用，8 次运行（2 次 `danger-full-access` 写、6 次 `read-only`），三源仓各阶段干净，`pageErrors=[]`、`failures=[]`；报告、`ui-actions.json`、调用轨迹与 9 张截图在 `docs/v5-audit/real-dsh-browser/` |
| `RELAY_REAL_ENGINES=1 RELAY_REAL_HARNESSES=PI,DSH,OPENCODE npm run test:real-engines` | **PASS**（真实 CLI，旧执行路径）：PI 16s/9 步、DSH 30s/13 步、OpenCode 49s/15 步，均在真实 worktree 写出 `OK` 文件并有公开输出；报告 `docs/v5-audit/real-engine-smoke/real-engine-smoke.json` |
| 历史 V4 真实多仓/托管报告 | `docs/v4-audit/real-multi-project/summary.json`（真实 PI + DSH 调研与开发、签收）、`docs/v4-audit/real-managed-coordinator/summary.json`（真实 PI 协调员 + PI/DSH 工作器）；**本轮未重跑**，且它们验证的是 V4 托管路径，不等同于 V5 全链路 |

**证据边界**：`auto-coordinator.test.ts`、`m4-collaboration.test.ts`、`v5-m4-ui.mjs` 及上述 E2E 中的排除仓、失败重试证据保留、重启不重放、等待/替代/取消、返工/接管/回放/附件等反例使用确定性 fake fixture（`fake-pi`、`fake-dsh`、`fake-opencode`、`fake-joint`），证明的是状态机、持久化、CAS/fencing、UI 投影与交互；真实引擎证据覆盖 PI 1.8.0 的 V5 A01/A02/A04/A06、DSH 0.3.0-rc.3（经 `dsh-tui 0.20.2` 透传）的 V5 全链路（自动选仓/排除理由、逐仓只读调查、A01/A02、三仓方案/授权、双仓真实授权写入、PAY 只读契约核对、联调、签收、重启恢复与源仓干净）与 headed Chrome 同一全链路实机走查、三引擎真实 smoke（旧执行路径）及本机实机走查中的 PI 单仓调查/原生追问/重启恢复/双仓只读方案与协作镜头。**真实 OpenCode 的 V5 全链路、真实引擎附件解析、非终态多仓旧任务接手、12 仓/200% 缩放/读屏人工走查尚未验收**，不得用 fixture 或只读方案结果替代；真实 DSH 的附件解析与 `toolApprovals` 仍为 `unverified`。

## 6. 已知限制与未完成项（诚实边界）

1. **真实引擎覆盖**：真实 V5 证据已覆盖 PI 1.8.0 的 A01/A02/A04/A06 与 DSH 0.3.0-rc.3（经 `dsh-tui 0.20.2` 透传）的自动协调选仓/排除理由、逐仓只读调查、A01/A02、三仓方案/授权、双仓真实写入、PAY 只读契约核对、联调、签收与重启恢复，并由 headed Chrome 实机走查同一链路；A17/A18/A19 的反例、M4 返工/继续修订/接管/回放/附件仍由确定性 fixture 验证。OpenCode 的 V5 会话、只读边界、续接与附件未实测，其 `enforcedReadOnly`、`continueNativeSession` 与附件能力保持 `unverified`。DSH 写执行显式传 `--permission-mode`，所有平台默认 `danger-full-access`，可由 `DSH_PERMISSION_MODE` 覆盖；只读回合始终显式 `read-only --approval-policy never`。真实 E2E 在未设置 `DSH_PERMISSION_MODE` 的进程内核对产品默认 `danger-full-access` 写入与 `read-only` 只读调用；DSH 附件解析与 `toolApprovals` 保持 `unverified`。
2. **自动协调边界**：V5 协调员自动选仓、排除理由、逐仓只读调查、方案生成与显式授权衔接的闭环已落地，并由 `auto-coordinator.test.ts`（9 项）与真实 DSH 服务/Chrome 链路验证；同一会话同时只激活一个协调工作流，后续目标排队到前序流程完成/交付签收，未授权旧方案可由新的显式方案目标替代。自动协调依赖当前可用引擎路由协调调用；引擎无容量时目标回到 `queued`，不重复派发或丢失。
3. **旧任务接手**：单仓空闲旧任务在满足条件时可迁移并冻结旧写入口；非终态多仓旧任务仍被 `team_claim` 拒绝，待联调/验证/决策/交付的旧任务按能力 fail-closed 并保留原流程入口。开放多仓接手前需先补团队迁移与回滚测试（A14）。
4. **附件**：上传/校验/生命周期、提示词内联、首句附件、输入区上传/移除、排队附件移除与预览已实现并由 fixture/E2E 验证；二进制附件不内联，只提供路径与能力说明；真实引擎是否解析附件仍为 `unverified`，运行中插话会拒绝 capability 非 `supported` 的附件。
5. **回放粒度**：V5 回放基于领域事务写入的协作快照（计划提出/授权、输入入队/编辑/撤回、联调、签收/返工、接管、决策等）。没有精确快照的游标会明确显示“记录不完整（partial）”并展示最近不晚于该游标的快照，不伪造精确历史；不会自动回退实时。
6. **规模与可访问性**：760px 响应式、双仓星图/蜂群/列表、减少动态效果已由 E2E 覆盖；12 仓、1366×768、200% 缩放与读屏器人工走查仍未完成（A20 的规模部分）。
7. **M5 收敛**：旧 V2/V4 页面、API 与状态仍保留只读/兼容可达，尚未按使用数据收敛或移除重复入口。

## 7. 复现入口

```powershell
npm run typecheck
npm run build
npm --prefix backend test
npm --prefix frontend test
npm --prefix frontend run lint

$env:PLAYWRIGHT_MODULE = 'F:\Project\MatrixRelay\frontend\node_modules\playwright'
$env:PLAYWRIGHT_CHANNEL = 'chrome'
npm run test:v5-ui
npm run test:v5-collab-ui
npm run test:v5-m4-ui

$env:RELAY_REAL_ENGINES = '1'
npm run test:v5-real-dsh
$env:PLAYWRIGHT_CHANNEL = 'chrome'
npm run test:v5-real-dsh-browser
npm run test:v5-real-pi
$env:RELAY_REAL_HARNESSES = 'PI,DSH,OPENCODE'
$env:RELAY_REPORT_DIR = 'F:\Project\MatrixRelay\artifacts\real-engine-smoke'
npm run test:real-engines
```
