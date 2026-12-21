# Matrix Agent V5 · Conversation Native

**本地多项目开发团队｜产品、交互、Harness 与高可用开发规格**

版本：5.1 · 2026-12-21 · **schema v29：M1–M4、V5 自动协调闭环与协作工作面已实现并通过 fixture 与浏览器 E2E；真实 PI 与 DSH（经 `dsh-tui` 透传）V5 全链路（含自动协调与 headed Chrome 实机）已验收，其余真实引擎边界见 [V5 交接记录](docs/V5_HANDOVER.md) §5**

> 用户打开一个项目，直接说出问题；需要查代码时，Agent 真的去查；需要修改时，先给出范围和验证方式，获得授权后执行；多个项目需要合作时，团队自动组织起来，但用户始终只需要面对同一条主会话。

V5 不是推倒重来，也不是在 V2/V4 的驾驶舱上继续增加页面。当前项目已经具备真实 PI/DSH 执行、Git Worktree、写锁、计划授权、跨仓协作事项、验证证据、交付门禁、持久化终结账本和回放，这些是本项目的质量底座，必须保留。V5 要修正的是产品层：把内部执行系统藏到一条自然、连续、可控的会话背后。

本规格取代 V4 接力现场作为下一阶段开发基线，但继续遵守 [V3 的四个不可破坏约束](spec.v3.md)：

1. 用户向协调员交办任务、查看结果、做必要决定；项目 Agent 的协作不应迫使用户在多个房间之间中转。
2. 模型提出判断，服务端校验并执行。自然语言、普通追问或 `@` 都不替代计划授权、事项落实和交付签收。
3. 所有结论可追到同一任务下的记录、修订和尝试；未知与未验证不得被写成完成。
4. 只保留一套真实的调度、容量、写锁、工作树、验证和终结事实，界面均投影这些事实。

## 0. 阅读和使用方式

先读 [V5 交接记录](docs/V5_HANDOVER.md) 与 §11。当前仓库已有 **schema v29**：M1–M4 的会话入口、宿主队列、多仓依赖调度与契约闭环、上下文冻结、只读审计、团队协作工作面、联调 attempt 与重跑、交付签收/返工/继续修订、人工接管与项目说明、四类待决策、失败作业重试、精确/部分/越界只读回放、首句与输入区附件、Diff 行追问，以及 **V5 自动协调闭环**（自动选仓与排除理由、逐仓只读调查、方案/显式授权、失败单作业重试、重启不重放、容量回队、顺序等待、未授权方案替代与取消收口）均已接入。真实引擎证据覆盖 PI 1.8.0 的 V5 A01/A02/A04/A06、DSH 0.3.0-rc.3（经 `dsh-tui 0.20.2` 透传）的 V5 全链路（自动协调选仓/排除理由、逐仓只读调查、A01/A02、三仓方案/授权、ORDERS/WEB 真实授权写入、PAY 只读契约核对、联调、签收与重启恢复，见 `docs/v5-audit/real-dsh/report.json`）、headed Chrome 实机全链路（`docs/v5-audit/real-dsh-browser/report.json` 与 9 张截图）、三引擎真实 smoke（旧执行路径）以及本机单服务真实 UI 走查（空状态注册、单仓调查、原生追问、重启恢复、双仓只读方案与星图/蜂群/列表）；OpenCode 的 V5 全链路、真实引擎附件解析、12 仓/200% 缩放/读屏人工走查仍属未验证。§1–§10 是目标和验收条件，不是要求从 M0 重做。后端先看 §2、§4、§5、§7，前端先看 §3、§6、§8，测试按 §9–§10。截图是场景示例，不证明真实执行。

### 评审时识别的风险与当前状态

下表是 2026-12-20 评审时（实现前）识别的风险，保留作为验收线索；当前状态与证据见最后一列及交接记录 §5。

| 优先级 | 评审时发现的风险（实现前） | 要求 | 当前状态 |
|---|---|---|---|
| P0 | `backend/src/work-conversation/service.ts` 的 `collectPublicContext` 从时间线截取最近消息，执行目标另取最近一条修改请求 | 撤回、待发、未核对的输入不进入其他提示词；执行目标绑定授权计划的来源，而非最后一句话（§4.3） | 已修复：`AttemptContextManifest` 上下文冻结 + A17 回归 |
| P0 | `assertSteerSupported` 按会话取最近在途尝试；原稿把查看节点和改收件人绑在一起 | 浏览 PAY 不改写给 ORDERS 的草稿；插话不会误投另一仓或新尝试，停止范围显式可见（§3.4–§3.5） | 已修复：逐目标队列、显式收件人、多目标停止（`v5-collab-ui` E2E） |
| P0 | V5 创建步骤固定写空依赖，`startNextPlanStep` 按整条会话串行；`WorkConversationPlanStep` 尚未传递依赖 | 三仓里两仓能并行，第三仓只等真实上游；契约到达不扩大写权限（§7.2） | 已修复：显式 `dependsOn`、就绪集合并行与 A18/A19 契约闭环 |
| P0 | 旧任务接手后原写入口冻结，V5 团队、联调与交付动作尚未全部可用 | 先核对接手后能否完成剩余工作；不满足则保留原入口和原归属（§8.1） | V5 动作已实现；旧任务仍按能力 fail-closed，非终态多仓接手暂未开放（§8.1、§11） |
| P1 | 最新投影、可更新的时间线与历史回放边界不清；双仓宽屏样例不能证明多仓可用 | 同一时点的三镜头一致，历史只读；多仓、缩放和断线仍能定位阻塞与下一步（§5.7、§6.4） | 已实现快照回放（精确/部分/越界 fail-closed、历史只读）与 760px 响应式；12 仓、200% 缩放、读屏人工走查未完成 |

出现歧义时，按以下顺序判断：

1. 用户能否直接用自然语言继续工作，而不必理解内部任务模型；
2. 当前动作是否准确表达发给谁、何时生效、是否会产生写入；
3. 结果是否有真实执行事实与可核对证据；
4. 服务重启、超时或响应丢失后，是否仍不会误报、丢输入或重复执行有副作用的动作；
5. 引擎不支持的交互是否被诚实禁用，而不是画出假按钮。

## 1. 产品判断与目标

### 1.1 为什么做 V5

调研 DSH、Pi、Codex、Pi Bot、OpenBot 和 OpenBots 后，结论不是选择其中一个替代 Matrix，而是组合它们各自成熟的交互机制，并用 Matrix 已有的协作证据系统约束结果。

| 参考产品 | 借鉴的交互 | 明确不照搬 |
|---|---|---|
| [DSH 0.3.0-rc.3](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/client/ui-conversation/README.zh.md#L149) | 运行中 Enter 排队、互补键插话；队列可编辑、删除、改时机；已结束步骤折叠；计划原位审阅；停止当前轮保留队列 | DSH Web 的插话不是 headless CLI 自动具备的能力；Matrix 必须另行验证控制协议 |
| [Pi 1.8.0](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/rpc-commands.md) | 极简单会话、真实工具活动、原生会话续接；RPC 的 `steer`、`follow_up`、`abort`、`clear_queue`；`agent_settled` 才表示自动工作结束 | Pi 本身不内置团队和计划；`--approve` 是项目信任，不是逐动作批准或沙箱 |
| [Codex App](https://openai.com/index/introducing-the-codex-app/) | 按项目组织线程、多任务并行、内置 Worktree、在 Diff 上评论审阅、Review Queue | 不在 Matrix 内再造一套与任务重复的线程管理；并行仍受现有同仓写锁限制 |
| [Pi Bot](https://github.com/pibotspace/PiBot/blob/f5ceedab2f0f51d4d4e0ae3ea198203f9c91eb29/docs/guide/zh/06-groups.md#L29-L98) | 命名 Bot、单聊与群聊、清晰负责人、执行/只规划、暂停与继续、失败派回原执行者、成果回到原对话 | 不默认外部 Agent 无隔离，不把“我看过了”当作自动通过；Matrix 保留证据门禁 |
| [OpenBot](https://github.com/openbot-hub/openbot/blob/51830d1ccc1726784445dbfd7f3570ab8a51cfd5/docs/architecture/channels-and-messaging.md#L325-L375) | 优先确定性路由，只有下一步才模型路由；成员执行线程与主对话分离；持久 FIFO 队列、停止/恢复/改派、结果未知转人工 | 不让模型在无规则时暗中决定收件人；改派前必须核对旧执行状态 |
| [OpenBots](https://github.com/r2hu1/openbots/blob/0bf6391935c0385f874f90e26b783e70ebf109d/README.md#L41-L89) | 人类可读活动摘要、附件与原位成果预览、可追踪的交付物 | 某些场景运行中禁止继续发送，不足以满足 DSH 式忙时纠偏 |

`Pi Bots`、`Pi Bot`、`OpenBots` 和 `OpenBot` 是不同项目。本规格采用上表固定版本的行为证据；同名仓库不计入结论。

以下是 V5 启动前旧流程的差距，供迁移时对照；当前 V5 路径以 §0、§11 和交接记录为准：

| 现状 | 依据 | V5 要求 |
|---|---|---|
| 新任务默认进入 `build`，托管默认关闭，用户先面对空间、任务和类型 | `frontend/src/state/useCommandComposer.ts:22`、`frontend/src/components/warroom/CommandBar.tsx:23` | 默认直接创建单仓会话；需要团队时再升级，不要求先理解空间和任务 |
| “快速问答”不读仓库，且运行在临时空目录 | `backend/src/collaboration/prompts.ts:106`、`backend/src/run-manager.ts:819` | 普通代码问题进入真实只读调查；纯聊天保留轻量回答 |
| 三引擎都关闭中途输入、暂停和原生会话续接，控制接口返回 422 | `backend/src/config-service.ts:18`、`backend/src/run-manager.ts:1748` | Matrix 先提供持久队列；原生插话/原生会话续接按能力握手开启 |
| 协调员忙时用户追问返回 409 | `backend/src/coordinator-runtime/session.ts:128` | 正常忙时接受并排队，回执说明可编辑、可撤回和预计生效点 |
| `@项目` 只是引用，接管后的公开说明不保证执行 | `frontend/src/components/warroom/ManagedConversation.tsx:195`、`spec.v3.md:110` | 引用与派发使用不同控件和回执；定向请求可形成真实工作回合 |
| 调研、开发、追问、交付修订之间主要通过新建任务连接 | `frontend/src/App.tsx:502`、`backend/src/collaboration/analysis.ts:1308` | 同一会话可持续从调查进入计划、执行、返工与后续修订 |
| 联调运行中状态只在内存，默认集成验证只是仓库检查汇总 | `backend/src/collaboration/joint-tests.ts:74`、`backend/src/collaboration/verification.ts:262` | 每次联调尝试先持久化；中断进入未知；准入只认当前修订的最新尝试 |

### 1.2 目标体验

Matrix Agent 对外是一个**以会话为入口、以 Agent 团队为执行单元、以证据和交付门禁保证质量的本地开发团队**。

- **单仓时像 Codex / DSH / Pi**：选仓库、说问题、看它真实查代码、继续追问、授权修改、看 Diff 和测试。
- **忙时像 DSH**：随时补充；可排队、插话、改时机、撤回、停止本轮；明确知道哪条已送到引擎。
- **多仓时像 Pi Bot / OpenBot**：协调员负责组织，稳定的项目成员各担其责，失败回到原负责人，跨仓问题有明确收件人与证据。
- **交付时仍是 Matrix Agent**：计划修订、显式授权、写锁、Worktree、契约、验证矩阵、交付修订与签收不降级。

### 1.3 成功标准

1. 用户无需创建空间或选择任务类型，即可在 5 秒内从仓库开始会话。
2. 用户说“帮我查为什么重复下单”时，Agent 能在仓库里只读调查并给出文件与行号。
3. 用户能在同一会话里追问、改口、追加要求、停止本轮、恢复调度、授权执行、查看并带回具体 Diff 内容。
4. 多仓开发仍必须经过最少必要项目选择、计划对齐、显式授权、验证和签收。
5. 任意网络中断或服务重启后，已确认输入不丢失，在途执行不误报成功，有副作用动作不被自动重放，旧修订不用于新签收。
6. 界面与 API 展示的每个动作都有真实能力；不能用 fake adapter 的能力证明真实 CLI 已支持。

### 1.4 范围与非目标

本阶段必须交付：

- 独立的产品级 `Conversation` 聚合与兼容迁移；
- 单仓真实代码调查、连续追问、计划与授权链路；
- 持久用户输入队列及停止/暂缓/取消三种控制；
- PI/DSH/OpenCode 能力握手与至少一条真实原生交互及原生会话续接路径试点；
- 多仓团队在统一会话内的路由、协作、返工和交付；
- 执行、终结、归档、联调和交付证据的崩溃恢复；
- PC 端核心路径、键盘操作、当前视觉体系的延续与回归。

不在本次范围：

- 自动合并、推送或发布；
- 同仓并行写；
- 运行中无约束切换模型/思考强度；
- 费用账本、预算雷达和游戏化指标；
- 为多个产品创建独立 UI 皮肤；
- 将未验证的第三方插件行为当成引擎协议；
- 专门的移动端交互重设计。现有窄屏不得新增横向溢出，移动专项另立。

## 2. 领域模型与术语

### 2.1 用户语言与内部实现

用户界面默认使用以下词汇；`Mission`、`Run`、`Thread`、`Turn`、`Case` 只出现在专业操作台和记录详情中。

| 用户看到 | 内部对应 | 规则 |
|---|---|---|
| 会话 | `WorkConversation` | 用户工作的稳定根聚合；承载时间线、成员和当前修订 |
| 项目 | `Project` | 本地 Git 仓库；会话可以先只有一个项目 |
| 成员 | `ConversationMember` + 仓库执行线程 | 逻辑身份稳定；模型/Harness/进程只是本次执行配置 |
| 团队 / 协调员 | `Mission.managed` + `CoordinatorSession` | 多仓协作方式，不是另一个需要单独打开的“房间” |
| 工作回合 | `Run` | 一个逻辑工作回合的调度对象与当前摘要；一次失败重试不会改写已经终结的历史 |
| 执行尝试 | `ExecutionAttempt`（`run_attempts`） | 每次真实进程调用都有不可变 `attemptId`；公开输出、工具活动、Diff、测试和回调都绑定该 ID |
| 执行计划 | `MissionPlan` + `MissionStep` | 只有绑定当前摘要的显式授权才能放行写入 |
| 跨项目请求 | `CollaborationCase` | 请求、答复、落实与升级；送达不等于解决 |
| 验证 / 联调 | `MissionVerification` / `JointTestAttempt` | 绑定计划、仓库提交和 runner 修订 |
| 交付 | `DeliveryRevision` | 已签收修订不可被后续修改覆盖；继续修改生成新修订 |

提交 `@WEB`、`agent/profile` 或执行 `Run`，禁止直接改写成 Plan 授权或 Delivery 签收。

### 2.2 聚合关系

```text
WorkConversation
  ├─ ConversationMember(s)             稳定项目/Agent 身份
  ├─ MissionEpisode(s)                 规划、执行、交付关联的内部任务
  │    ├─ PlanRevision / PlanStep
  │    ├─ Run(s) ──> ExecutionAttempt(s) ──> HarnessBinding / Worktree
  │    ├─ CollaborationCase(s)
  │    ├─ Verification / JointTestAttempt
  │    └─ DeliveryRevision
  ├─ UserInputDelivery(s)              持久输入与投递回执
  ├─ Attachment(s)                     草稿或公开消息附件
  └─ ConversationItem(s)               用户可读时间线投影
```

现有 `missions`、`mission_threads`、`runs`、`mission_steps`、`mission_plans`、`collaboration_cases`、`mission_verifications`、`mission_decisions` 继续作为工作回合、调度与业务证据。`runs` 保留为逻辑工作回合和最新尝试摘要；新增的 `run_attempts` 是其下的不可变执行尝试账本，不是第二套 Run 表。旧重试会递增 `runs.attempt` 并清理当前运行投影，因此任何 V5 事实都不得只依赖被清理的旧投影。产品会话是独立聚合；`mission_links` 将会话与工作回合关联起来。

### 2.3 四种身份不得混用

1. **Matrix 会话 ID**：产品时间线、草稿、队列和深链的稳定身份。
2. **成员 ID**：同一项目角色在会话中的稳定身份；跨尝试保持头像、职责和署名，但实际 Harness/模型必须可核对。
3. **Harness 原生会话 ID**：引擎可用于续接上下文的线索，不是 Matrix 事实源。
4. **执行尝试 ID**：由 `run_attempts.id` 表示的不可变唯一身份；产物、公开输出、Diff、测试、审批和晚到回调都绑定到该 ID。旧数据中的 `(runId, runs.attempt)` 只作兼容映射，不充当新路径的主键。

原生会话只有在相同项目、相同成员、预期 Worktree 和兼容配置下才能续接。丢失、版本不符或落在错误工作树时必须显式开新绑定并提示上下文重建，不能静默假装续接。

## 3. 核心交互

### 3.1 首页与开始会话

首页主区域是最近会话与一个可直接输入目标的大输入区：

- 当前仓库优先；没有仓库时第一步是“接入本地仓库”。
- 用户可在输入区切换可访问仓库；不需要先创建空间、任务或选择“托管”。
- 默认单仓。仓库选择器支持显式多选或「加入本次调查」；这与注册本地仓库不同。用户已选的仓库无需再次确认读取；系统推断出的额外仓库先给出理由，按 §7.2 确认后才加入。
- 输入首句后立即创建会话并记录用户消息；用户收到服务端确认即可进入时间线，不必等模型开始。
- 标题由首句自动生成，用户可重命名。自动标题不改变事实记录。

保留“待处理、交付中心、Agent 团队、操作台”等导航，但它们退到次级区域。点击旧任务仍可打开原详情；V5 为它提供一个会话入口，不把旧 Mission 伪装成已发生完整 V5 生命周期。

### 3.2 自然工作阶段

用户无需先选“问答 / 调研 / 开发”。会话根据请求和当前状态进入以下阶段，并在页头以短标签显示：

| 阶段 | 触发示例 | 实际能力 | 写权限 |
|---|---|---|---|
| 直接回答 | “解释一下什么是幂等键” | 无需仓库工具 | 无 |
| 只读调查 | “为什么重复下单？”、“查一下按钮逻辑” | 在隔离检出上读文件、搜索、必要时运行只读检查 | 无；技术限制写入 |
| 方案 | “给我改造方案”、“先别改代码” | 基于调查产出范围、步骤、风险和验收条件 | 无 |
| 执行 | 用户明确授权当前计划后 | 在 Worktree 中改文件、运行测试 | 仅授权范围 |
| 验证 / 审查 | 步骤完成、用户要求 review、联调触发 | 运行检查和契约核对，反馈责任项目 | 默认无；返工另派 |
| 交付 / 后续修订 | 所有门禁满足、用户签收或继续修改 | 冻结一次交付修订或开启关联修订 | 新修订重新授权 |

“帮我修一下 X”默认进入只读调查和方案，不直接写入。只有当前计划摘要、参与项目和写入范围均与用户确认的一致，服务端才接受 `authorize`。用户说“可以”“继续”不构成通用授权。

用户可显式选择“只读调查 / 只做方案”，该选择只影响本次输入；不得把上一次“只规划”永久藏在全应用状态里导致后续授权误解。`ask` 的常识问题可直接回答，不打开仓库、不启动仓库工具；需要项目事实时才转只读调查。`requestedAction=plan` 只生成待审方案，即使已有授权也不启动写入。

### 3.3 单一输入区与收件人

整个会话只保留一个可提交编辑器；正式决策、计划授权、返工和签收可以接替草稿区或使用独占确认框，但不得同时出现两个可发送正文的区域。

输入区始终以短标签说明：

- **发给谁**：`自动`、`协调员`或具体成员如 `WEB`；
- **何时生效**：`本轮结束后`、`立即插话`或空闲时直接发送；
- **会做什么**：`只读`、`不改代码`、`修改 2 个项目`或`等待授权`；
- **引用内容**：文件、Diff 行、记录序号、项目或附件。

发送按钮文案随状态变化，不只写含糊的“发送”。存在必须用户明确的授权或决策时，普通消息不自动代表它。

#### `@` 与明确派发

- `@` 自动补全项目、文件、会话记录和可选成员。普通 `@WEB` 产生引用标签，不单独派发工作。
- 要定向派活，用户显式选择收件人 `WEB`，或点击消息旁的 **“请 WEB 核查”**。提交前必须把收件人与动作解析为结构化 `requestedAction`（`ask | investigate | plan | modify | message`）并预览“只读追问 / 创建只读调查 / 只做方案 / 请求修改 / 普通留言”；提交后创建独立 `UserInputDelivery` 和可见派发回执。仅输入 `@WEB` 或含糊自然语言时仍按自动收件人与 `ask` 处理，不因文本中出现名称就派活。
- 点击节点、上下键浏览、打开证据、深链与自动跟随只改变查看对象。明确点击“追问 PAY”才将草稿设为 `PAY + ask`，附可移除的步骤或契约引用，聚焦输入区，不发送。契约、步骤和门禁不是收件人；展示“问负责人 X / 问协调员”。如已有不同收件人的非空草稿，先提示“改发给 PAY / 保持原收件人”，取消时所有字段保持原样。手动切换收件人不自动附加所看节点。
- 会话已处于团队阶段时，满足现有授权范围、依赖和预算的只读核查可直接调度；写操作或扩大范围必须进入计划/授权。
- 不满足条件时，系统说明具体原因并提供“先做只读调查 / 纳入新计划”等动作。不能悄悄降级为普通留言。
- 成员回复、协调员回答和用户消息共用时间线，但作者必须清楚；系统不得模拟从未发生的成员发言。

### 3.4 忙时输入与队列

忙碌按**本条输入的实际收件人**判断，不按全会话有没有运行中的成员判断。协调员也有自己的队列。默认约定：

- 空闲时，`Enter` 直接发送，`Shift+Enter` 换行。
- 忙时，`Enter` 默认“本轮结束后”；`Ctrl+Enter`（macOS 为 `Cmd+Enter`）在能力支持时请求“立即插话”。能力不支持时不得静默降级为“本轮结束后”：保留正文并说明原因，由用户重新选择时机。
- 中文输入法组词、`@` 候选、附件上传中和重复快捷键不得误提交。
- 输入区上方常驻队列条，逐条显示正文摘要、收件人、时机、状态和可用操作。

| 时机 | 语义 | 支持前提 | 失败/降级 |
|---|---|---|---|
| 本轮结束后 | 在目标成员当前尝试收尾后、其下一自动步骤前处理，显示“ORDERS 本轮后” | 所有引擎都通过 Matrix 的 `hostQueue` 支持 | 仍受暂缓、依赖、恢复核对与权限约束，不等无关仓库 |
| 立即插话 | 在当前执行的下一个安全边界前交付，不强行中断正在执行的工具 | 引擎握手声明 `nativeSteer=supported` 且当前尝试可接收 | 禁用并说明原因；用户仍可“本轮结束后”或“停止本轮” |
| 改方向 | 优先定向追问或排队；确需停止时明示 §3.5 的范围 | `stop_current_run` 建立暂缓后显式提交新输入并 `resume_dispatch` | 团队停止会影响所有在途尝试，不能暗示只停止选中节点 |

队列中的输入在**尚未送入引擎且未进入交接占位**时可编辑、换时机或撤回。已由引擎确认收到的插话不可编辑或撤回；只有引擎确认接收才显示“已送入当前任务”，只有进入后续活动或可靠采用信号才显示“已应用”。矩阵本地排队不能显示为“Agent 已读”。

协调员或成员忙时仍接受普通追问，不因已有作业直接返回 409。一个队列按目标分组展示，展开可见每条的实际对象、生效边界和等待原因。队列摘要在对话和协作中都可达。目标空闲而有其他成员忙时按空闲处理；暂缓时仍可排队但明确“恢复调度后”。

### 3.5 停止、暂缓与取消

三类控制必须分开命名、分开权限、分开回执：

| 动作 | 当前尝试 | 后续自动调度 | 队列 | 可恢复性 |
|---|---|---|---|---|
| 停止本轮 | 对点击时投影出的目标尝试集合请求终止（单仓为一个，团队为当时全部在途尝试） | **同一事务先**建立暂缓，避免立刻自动启动下一条或新回合 | 保留并显示“已暂缓” | 确认目标尝试终态与租约释放后显示“已停止”；显式“恢复调度”后继续 |
| 暂缓后续 | 不终止当前尝试，让它自然结束 | 立即阻止新的自动回合、派发和联调 | 保留；暂缓期间仍可提交到队列 | “恢复调度”前展示当前修订、等待项和未满足门禁 |
| 取消会话 | 请求终止全部在途尝试 | 永久取消，不再派发 | 已受理/待投递输入均转 `canceled` 并保留只读回执 | 不可恢复执行，历史只读；已送达输入按实际结果收敛为 `applied/rejected/unknown` |

团队控制在两个工作面的会话级区域常驻，不放在某个成员的详情里。显示“停止团队本轮（N 路）”，列出在途对象、将暂缓后续及保留队列。多路时先预览确认，单路也不省略“团队”。没有在途尝试时隐藏停止按钮，仍可暂缓或恢复调度；“取消会话”保留在更多菜单中。选中节点、过滤或折叠不缩小控制范围。

“停止本轮”必须在终止请求前先原子写入持久暂缓，并绑定点击时看到的精确 `attemptId` 集合；不能因旧页面或重试误停随后新建的尝试。“暂缓后续”不动当前尝试，但新输入仍可进入队列；两者都不覆盖既有写锁、容量、接管或授权门禁。“恢复调度”统一使用 `resume_dispatch`，必须绑定当前暂缓 ID；执行前重新检查剩余授权、依赖、容量和等待项，不把恢复调度等同于首次开工或计划授权。

点击“停止本轮”后先显示“停止中”，直到所有目标尝试进入终态且租约释放才显示“已停止”；信号失败或无法确认时显示“停止未确认”，并提供人工核对，不能乐观显示成功。取消会话是不可恢复动作，确认框必须汇总在途尝试、队列条目与未送达附件后果。

只有引擎确实支持 checkpoint/resume 时才出现“暂停进程并从检查点恢复”。当前不支持时，不显示“继续刚才运行中的进程”；可提供的只是上述 Matrix 调度控制与原生会话续接。

### 3.6 结果阅读与 Diff 追问

主时间线优先回答“现在发生了什么、结果是什么、下一步能做什么”：

- 助手回复是主要文字；工具过程默认折叠为一行真实活动摘要。
- 文件变更显示路径、增删行数和所属成员；点击在原位或右栏打开 Diff。
- 测试显示命令入口、通过/失败数量和失败用例；日志可展开。
- 计划、正式决策、交付和故障恢复使用独立卡片，不把它们混进模型长文。
- 内部字段如 `delivery=pending`、`jointCheck=unconfigured` 只在证据详情出现。

Diff 审阅要求：

1. 每份 Diff 绑定 `conversationId + memberId + attemptId + commit + baseCommit + patchHash`。
2. 行号仅供显示；用户可选择一行或一段，点击“就此追问”或“针对这段修改”。
3. 草稿获得结构化上下文引用：项目、文件、修订、行区间、补丁校验和。发送后由服务端核对该修订仍存在，再交给对应成员或协调员。
4. 当前修订变化后，旧行引用标为“已过期”，保留原文供核对，不偷偷映射到新行。
5. 追问默认只读；要求修改时先展示影响文件和是否扩大授权范围。

### 3.7 调查到执行的连续性

以下过程是一条会话中的连续状态，而非四张独立任务卡：

```text
只读调查 → 方案 v1 → 用户授权 v1 → 执行 → 验证 → 交付 v1
      ↑           ↓ 用户改口或补充
      └──── 方案 v2 / 只读补查
```

- 调查结论成为下一步方案的公开上下文，但用户仍需对具体计划显式授权。
- 没有新依赖时，在已授权范围内可继续补充只读核查；扩大项目、写入范围或验收条件会生成方案新修订。
- 交付签收后继续提需求，不原地修改已签收修订：创建 `DeliveryRevision v2` 和关联 MissionEpisode，继承必要的文件和测试上下文，重新走范围授权。
- 会话新任务可以引用旧会话的公开结论、产物和契约；不自动带入旧会话的授权、接管令牌或临时权限。

### 3.8 接收、断线与恢复反馈

- 发送请求时先展示本机“正在提交”，只有服务端持久化后才清空对应草稿。
- 响应丢失时保留草稿与相同 `clientId`；用户重试是幂等核对，不得重复入队。
- 队列、回合、交付和同步各有独立状态。断线时标“上次确认于 HH:mm”，恢复后补读缺失事件。
- 失败必须给对象、阶段、原因和可执行恢复动作；“网络错误”“未知错误”不得替具体诊断。
- 自动重试只用于幂等读取、归档和对账；已可能产生写入的尝试不能因超时自动重放。

## 4. Harness 基础能力

### 4.1 能力描述与握手

Harness 能力不是静态布尔值。Adapter 在对应可执行文件、版本或配置变化后执行一次带超时的握手，结果带版本、协议、探测时间和错误缓存。

```ts
type Support = 'supported' | 'unsupported' | 'unverified'

interface AttachmentSupport {
  file: Support
  image: Support
}

interface HarnessDescriptor {
  harness: 'PI' | 'DSH' | 'OPENCODE'
  version: string
  executableDigest: string
  protocol: string
  capabilities: {
    streaming: 'token' | 'step' | 'final-only' | 'unknown'
    publicOutput: Support
    activity: Support
    nativeSteer: Support
    nativeFollowUp: Support
    cooperativeInterrupt: Support
    continueNativeSession: Support
    toolApprovals: Support
    enforcedReadOnly: Support
    attachments: {
      input: { afterTurn: AttachmentSupport; steer: AttachmentSupport }
      output: AttachmentSupport
      mimeTypes?: string[]
      maxBytes?: number
      maxCount?: number
    }
  }
  hostCapabilities: {
    hostQueue: 'supported'
    hostStop: 'supported'
    dispatchPause: 'supported'
  }
  probe: { state: 'ok' | 'failed' | 'stale'; checkedAt: string; evidenceRef?: string; reason?: string }
  limits?: { promptBytes?: number }
}
```

规则：

- 探测至少校验版本和协议握手，并把真实 probe 报告、进程或脚本摘要写入 `evidenceRef`。`--help` 出现参数只证明有此选项；例如 DSH 续接须用同一隔离目录跑两轮并核对会话身份，只读须在测试检出验证限制实际生效。没有对应行为证据时保持 `unverified`，不因旧交接记录标了 `supported` 而放行。
- `hostCapabilities` 中的 `hostQueue`（本轮结束后排队）、`hostStop`（终止 Matrix 启动的尝试）与 `dispatchPause` 始终由 Matrix 提供，不依赖引擎原生能力；`capabilities` 下的字段才表示引擎握手结果。UI 不应因原生能力缺失而禁用基础排队、停止或暂缓。
- `nativeFollowUp` 只表示引擎能在同一活跃进程中接收回合后追加，不是 Matrix 默认队列的前提；默认“本轮结束后”始终走 Matrix 自有 `hostQueue`，只有核对采用、取消和续接语义后才可用原生 follow-up 加速。
- `continueNativeSession` 指新进程凭原生会话 ID 续接上下文，不是恢复已退出进程的 checkpoint。`unverified` 与 `unsupported` 均不得启用对应动作；`probe.state` 为 `failed/stale` 或可执行文件摘要变化时，原生能力自动回到 `unverified` 并重新探测。
- 实际启动协议也被记录到尝试快照。设置页不能提供后端会强制改回的 PTY/API 假选项。
- DSH 使用本机 profile 时，展示实际生效配置；无法核实用户选的模型时，显示“由本机 profile 决定”，不能展示一个未生效的模型名。
- 所有 UI 动作由能力投影生成；服务端仍作最终能力校验。

### 4.2 引擎接入策略

三个引擎共享 Matrix 的持久输入队列、回合状态、Worktree 和证据规则；原生交互逐引擎、逐版本接入。

| Harness | 基础执行 | 会话续接 | 运行中插话 | 只读调查 |
|---|---|---|---|---|
| PI | 保留 `--mode json` 回退；新交互试点 `--mode rpc` | 原生 `session-id` + 正确绑定校验；以 RPC 确认实际会话身份 | 握手成功后用 `prompt/steer/follow_up/abort/clear_queue`；以 `agent_settled` 判断自动工作结束 | 优先只读工具白名单、禁用项目扩展和 MCP、隔离检出；不能技术限制时不标“只读已隔离” |
| DSH | 经 `dsh-tui dsh --profile headless --json` 透传（未安装 `dsh-tui` 时回退 `dsh`） | 传入并核对 `--session-id`，要求持久化、同工作目录和合规根会话；真实 A01→A02 续接已验证 | headless 不因 Web 文档存在就宣称支持；只有 ACP/SDK/受控桥试点通过后启用 | 只读回合显式 `--permission-mode read-only --approval-policy never` + 隔离检出；授权写回合显式传可写权限模式（所有平台默认 `danger-full-access`，可由 `DSH_PERMISSION_MODE` 覆盖） |
| OpenCode | 保留 `run --format json` | 单独实现、验证原生会话绑定后才启用 | 只有协议明确报告可插话及确认语义时才启用；否则始终“本轮结束后” | 采用其可验证的只读权限边界；能力未验证时按普通限制模式标识 |

`--approve` 只表示用户信任项目资源，不等于单次写入批准，更不等于操作系统沙箱。计划授权由 Matrix 服务端执行；工具级权限由 Harness/OS 技术边界落实，二者都要记录。

### 4.3 Adapter 生命周期

将当前 `backend/src/adapters.ts` 的启动、解析和能力收拢为统一的 Harness 边界，同时保留现有导出作为兼容层：

```text
probe() → descriptor
startAttempt(input, bindingSnapshot) → AttemptHandle
sendSteer?(inputId, text, attachments)
sendFollowUp?(inputId, text, attachments)
interrupt?(attemptId, reason)
status?(binding)
continueSession?(bindingSnapshot, input) → 新建 ExecutionAttempt
```

- 空闲时不常驻模型进程；绑定是逻辑持久，按需在续接时新建的进程中重建。
- 每次子进程调用前先创建不可变 `run_attempts` 行；一次尝试的启动、协议输出、公开输出、工具活动、最终状态和终结回调全部带 `attemptId`。重试永远新建行，不覆盖、删除或重置旧尝试证据。
- 调整或超时后，晚到的旧回调不能写入新尝试；保护使用 `attemptId + generation + leaseToken` 的 fencing，而不只比较 `runId` 或 `runs.attempt`。
- PI RPC 以 `agent_settled` 作为本轮是否仍会自动继续的边界，不能见 `agent_end` 就启动下一队列项。
- DSH 的续接失败要明确显示缺失的持久化、工作目录或根会话，不静默开空会话。
- 引擎原生会话续接与 Matrix 自己的公开上下文重建是两件事。续接失败时可以使用公开摘要和必要文件开新会话，但必须标明“上下文由 Matrix 重建”。
- 只读成员若要用原生会话续接，其隔离检出在 binding 为 `active` 期间必须保持同一路径；每次尝试后删除再重建会破坏续接，必须将 binding 标为 `lost` 并提示上下文重建。

**时间线不是发给模型的收件箱。** 宿主构造提示词时按目标成员冻结上下文清单，绑定 `attemptId`、当前输入 ID 与版本、可见的已采用输入、已确认公开结论、引用、计划来源及契约修订。审计保存来源与版本，不要求公开完整提示词。原生续接同样遵守新增上下文的筛选规则。

- 除本次事务明确领取的输入和同一目标本次实际消费的留言，未投递、撤回、拒绝、结果未知及其他成员未消费的消息均不得进入提示词、自动摘要或附件集合。展示在主时间线不等于已投递。
- 执行只读授权计划冻结的目标与来源，不查询“全会话最近一条修改请求”。普通补充、排队改口或重建上下文都不能替换已授权目标。上述约束在模型调用边界断言，不能只测 UI 文案。

### 4.4 只读、写入与工具批准

阶段权限按以下优先级执行：

1. **计划授权**：哪些项目、文件范围、步骤和验收条件允许修改。
2. **Harness 能力/权限模式**：如何阻止或允许工具调用。
3. **Matrix 工具批准**：若引擎提供逐动作暂停，批准绑定尝试、工具、参数摘要和计划修订。
4. **Worktree 隔离**：写入只落在隔离工作树，源仓库和他人分支不受影响。

只读调查必须具备以下至少一层技术阻止写入，并在必要时叠加：

- 引擎只读工具集合，禁用未知扩展、MCP 和 shell；
- 引擎原生的 read-only/sandbox 模式；
- 容器或独立用户等隔离环境。

仅靠提示词“禁止修改文件”不算技术隔离。即使使用一次性检出，也必须在结束后核对 Diff；发现未经授权的改动时隔离该检出、记录失败，不把它作为已核验结果。

工具批准实现前，不展示“批准后可继续”的虚构流程。已有计划授权与仓库解锁审批继续使用原服务端对象，不合并成含糊的“允许”。

### 4.5 附件与上下文引用

- 文件引用与上传文件是不同对象：引用指向当前提交中的路径；附件属于某条输入或公开消息。
- 每个附件有归属、MIME、大小、校验和、生命周期和访问范围；上传失败或取消不影响已存草稿正文。
- Harness 回复支持图片/文件、接收附件及是否支持插话附件均由 §4.1 的分时机能力描述决定；例如运行中插话不接受图片而“本轮结束后”支持时，必须在对应选择器中禁用并解释原因。
- 附件读取失败或模型不支持时显示明确状态，不把“上传完成”当作“模型已处理”。
- 可用权限、大小和保留策略由设置或环境变量声明，不硬编码在 UI。
- 首句带附件时，先用不带 `input` 的创建请求幂等取得草稿会话 ID，再上传并通过 `/inputs` 一次提交正文和已就绪的附件。草稿不触发调度，不占用最近会话；首次提交成功后显示为正常会话。失败时复用同一 ID，放弃时按保留策略清理未引用附件和空草稿。纯文本仍一次创建并提交首句。

## 5. 持久状态、接口与事件

### 5.1 数据模型

以下为目标逻辑模型。`backend/src/work-conversation/schema.ts` 已建立 v24 基线；对照实际结构只为缺项新增后续版本迁移，不重跑或改写已发布的 v24。字段命名可按项目规范实现，语义不得省略。

**`work_conversations`**

- `id`、`code`、`title`、`space_id?`、`primary_project_id?`
- `kind`：`solo | team`
- `state`：`active | paused | archived | canceled`；其中 `paused` 必须在同一事务由当前调度暂缓投影，不得单独编辑，`canceled` 高于任何暂缓控制；`archived` 只由归档流程写入，重命名不能改变它
- `revision INTEGER NOT NULL DEFAULT 0`（仅标题、状态、调度控制、成员等会话级字段变化时递增，不随流式 item 或子对象进展频繁变化）、`active_mission_id?`、`created_at`、`updated_at`、`archived_at?`、`canceled_at?`

**`conversation_dispatch_controls`**

- `id`（即 API 的 `holdId`）、`work_conversation_id`、`action`：`hold | resume`、`target_hold_id?`、`reason`、`actor`、`created_at`
- 只允许追加。未取消会话的暂缓状态由该会话最新一条控制记录决定；`hold` 后必须由引用它的 `resume` 解除。`stop_current_run`、`pause_dispatch` 写 `hold`，`resume_dispatch` 写 `resume`。
- 对 `owner=v5` 的工作回合，它是唯一调度暂缓事实；调度器、队列分发、协调员回合和联调启动都必须在取得工作的同一 SQLite 事务中检查它，并继续叠加既有写锁、容量、依赖、接管与授权门禁。不得复制到 Mission 级 `dispatch_hold`。

**`mission_links`**

- `work_conversation_id`、`mission_id`、`episode`、`role`（如 primary、delivery revision）
- `owner`：`legacy | v5`，同时决定投影写入、调度控制和领域变更的唯一归属
- 唯一约束保证一个 Mission 只归属一个会话；一个会话可有多个顺序工作回合。`owner` 切换规则见下文。

**`work_conversation_members`**

- `id`、`work_conversation_id`、`project_id`、`custom_agent_id?`、`display_name`、`role_label`、`state`
- 同一会话内项目身份稳定；运行配置不写死为成员身份。

**`user_input_queue`**

- `id`、`work_conversation_id`、`client_id`、`author`
- `body`、`attachment_ids_json`、`recipient_json`、`requested_action`
- `requested_timing`：`auto | steer | after_turn`；接受时解析一次为 `effective_timing`：`immediate | after_turn | steer`，重启后不得重新猜测
- `recipient_json`：`{ mode: 'auto' } | { mode: 'coordinator' } | { mode: 'member', memberId }`；`requested_action`：`ask | investigate | plan | modify | message`
- `resolved_recipient`（协调员或具体成员）、`target_attempt_id?`（插话对象或排队等待的尝试，与最终 `delivered_attempt_id` 不同）、`queue_seq`（会话内稳定入队顺序）。旧待发输入无法唯一还原目标时提示重选，不猜测最近成员。
- `context_refs_json`、`expected_revision_json`
- `state`、`reason`、`revision INTEGER NOT NULL DEFAULT 0`
- 内部投递占位：`delivery_stage`：`idle | claimed | handing_off`、`delivery_method?`：`host_attempt | native_steer | native_follow_up`、`lease_owner?`、`lease_until?`、`lease_token?`、`delivery_generation INTEGER NOT NULL DEFAULT 0`、`handoff_started_at?`
- `delivered_attempt_id?`（指向 `run_attempts.id`）、`retry_of?`、`created_at`、`updated_at`、`delivered_at?`、`applied_at?`、`settled_at?`
- 唯一约束：`(work_conversation_id, client_id)`；同键异内容返回冲突。

**`attachments`**

- `id`、`work_conversation_id`、`author`、`input_id?`、`item_id?`、`filename`、`mime`、`size_bytes`、`checksum_sha256`
- `storage_key`（位于仓库外受控目录）、`state`：`uploading | ready | attached | deleted | failed`、`expires_at?`、`created_at`、`updated_at`
- 未送达输入可由 `PATCH /inputs/:id` 移除附件引用，输入因 `canceled/rejected` 而未送达时其附件也解除引用；它们回到 `ready` 孤立态并可按保留策略过期。已送达或 `unknown` 输入引用不可移除。删除仅软删未引用元数据并清理 blob，不抹掉已送达输入的审计记录。

**`run_attempts`**

- `id`（公开 `attemptId`）、`run_id`、`attempt_no`、`work_conversation_id`、`member_id?`、`project_id`、`binding_id`、`harness`、`protocol`、`engine_version`、`config_snapshot_json`、`worktree`、`base_commit`、`head_commit?`
- `outcome`：`pending | completed | passed | failed | canceled`；`recovery_state`：`none | interrupted | unknown`；`recovery_review_state`：`none | unreviewed | cleanup_required | resolved`（`recovery_state=none` 时为 `none`，否则从 `unreviewed` 开始）；`recovery_revision INTEGER NOT NULL DEFAULT 0`
- `lease_owner?`、`lease_until?`、`lease_token?`、`generation`、`pid?`、`started_at`、`ended_at?`、`last_heartbeat_at?`、`progress_at?`、`last_output_at?`
- 唯一约束：`(run_id, attempt_no)`。进程调用前先创建 `pending` 行；终结后 `outcome` 冻结，重试创建新行。仅租约字段、`recovery_review_state/recovery_revision` 允许后续更新，公开输出、工具活动、步骤与产物本身只追加。

**`run_attempt_steps`**

- `attempt_id`、`step_index`、`step_key`、`label`、`state`、`summary`、`started_at`、`ended_at?`
- 主键 `(attempt_id, step_index)`，只追加。现有 `run_steps` 的 `(run_id, step_index)` 会被重试覆盖，继续仅作旧路径/最新运行投影；V5 步骤、工具摘要与耗时都写入并读取本表，旧记录无法唯一归属时不回填。

**`reconciliation_records`**

- `id`、`work_conversation_id`、`kind`：`input_reconcile | attempt_recovery`、`subject_id`、`subject_revision`（核对前输入 revision 或恢复 revision）、`result`、`note?`、`evidence_refs_json`、`actor`、`created_at`
- 只追加，是人工核对的事实源。`input_reconcile` 的 `subject_id` 是输入 ID、`result` 是 `applied|rejected|canceled`；`attempt_recovery` 的 `subject_id` 是 `attemptId`、`result` 是 `no_side_effect|changes_preserved|cleanup_required`。必须有非空 `note` 或 `evidence_refs_json`，时间线只能投影这些记录。

**`harness_bindings`**

- `id`、`work_conversation_id`、`member_id`、`project_id`、`harness`
- `native_session_id?`、`protocol`、`engine_version`、`config_snapshot_json`、`last_attempt_id?`
- `worktree_path?`、`branch?`、`base_commit?`、`head_commit?`
- `state`：`active | retired | incompatible | lost`；同一 `(work_conversation_id, member_id, project_id)` 至多一个 `active` binding
- `created_at`、`last_used_at`

**`joint_test_attempts`**

- `id`、`mission_id`、`revision`、`attempt`、`generation`、`runner_digest`、`manifest_digest`
- `state`：`queued | running | passed | failed | interrupted | unknown`
- `lease_owner?`、`lease_until?`、`lease_token?`、`result_json?`、`error?`、时间戳
- 唯一约束：`(mission_id, revision, attempt)`。每次联调必须先写 `queued`/`running` 并取得 lease，再执行；晚到写入必须带同一 `attempt + generation + leaseToken`。

**读模型与现有表**

- `work_conversation_items` 是持久化可读时间线，不是业务事实源；至少含 `id`、`work_conversation_id`、`seq`（会话内单调递增）、`kind`（`message|activity|plan|change|test|collaboration|decision|delivery|recovery|system`）、`source_type`、`source_id?`、`source_key`、`author_ref?`、`body?`、`payload_json`、`item_revision`、时间戳。唯一约束 `(work_conversation_id, source_key)` 与 `(work_conversation_id, seq)`；更新流式正文时更新同一 item，不产生一堆半句话。
- `runs` 继续作为工作回合与最新尝试摘要；增加 `work_conversation_id?`、`current_attempt_id?`、`recovery_state`、`interruption_kind` 与有效进展字段，不扩展或改写现有 `RunState`。V5 路径中 `runs` 不再作为不可变尝试证据，其 `current_attempt_id`、状态与进展只在同一事务投影自 `run_attempts`。
- V5 事件、产物、批准令和拒绝记录必须携带 `attempt_id`；`run_events`、`artifacts` 等表增加该关联，V5 路径不得按 `run_id` 清理这些行，步骤写入 `run_attempt_steps`。旧 `run_steps` 与旧事件只按能唯一确定的 `(run_id, attempt)` 兼容映射，不伪造不存在的尝试历史，也不因 V5 重试被删除。
- 现有 `conversations` / `conversation_entries` 是 Mission 级历史投影，名称不得与新产品会话混用。`work_conversation_items` 与 `conversation_entries` 都只是投影，真正事实仍是消息、Run、计划和决策表。
- 每个 Mission 在同一时间只能有一个所有者。`legacy` 继续由现有触发器/旧接口写 `conversation_entries`、读取 `mission_decisions` 中的调度暂缓，V5 只读适配且不得并行写第二套状态；旧 Mission 的只读兼容视图不预先创建 `mission_links`。用户显式接手时，必须在 Mission 空闲、无在途回调、无未完成接管事务时一次完成：创建真实 `WorkConversation` 与唯一 `mission_links`，回填现有记录，若存在当前 Mission 级暂缓则先物化为 `conversation_dispatch_controls`，并在原追加日志写入引用旧 `holdId` 的 `resume` 记录使其失效，再切换 `owner=v5` 并由 `ConversationJournal` 在领域事务里幂等写两项投影。切换后旧触发器和旧写接口拒绝修改，避免双源漂移。
- 旧 Mission 接手时才回填为真实会话投影，不补造新成员、授权、计划或验收；未接手前旧 `missionId` 与深链继续由兼容视图解析。

### 5.2 输入与投递状态机

```text
accepted ──> queued ──> delivered ──> applied
   │            │           ├────────> rejected
   │            │           └────────> unknown ──(人工核对)──> applied | rejected | canceled
   │            ├──────────> rejected
   │            ├──────────> canceled
   │            └──────────> unknown ──(人工核对)──> applied | rejected | canceled
   └──────────> canceled
```

| 状态 | 含义 | 用户可做什么 |
|---|---|---|
| `accepted` | 服务端事务已持久化；尚未安排投递 | 看回执；编辑、换时机、撤回 |
| `queued` | 已安排在本轮结束后、插话或暂缓队列中等待；可带内部投递占位子状态 | 未进入 `claimed/handing_off` 时可编辑、换时机、撤回；展示前面还有几项 |
| `delivered` | 引擎或宿主已确认接收；不保证执行者已理解或采用 | 不能编辑撤回；可显示“已送入当前任务”，不能显示“已应用” |
| `applied` | 已真正进入触发它的尝试/轮次，或引擎给出可核对的采用确认 | 查看对应回复与尝试 |
| `rejected` | 已可靠确认未采用，例如版本/权限/能力校验失败、未启动、引擎明确未读 | 查看具体原因，基于新版本或原内容创建新输入 |
| `canceled` | 送入前由用户/会话取消，或人工核对 `unknown` 后确认未生效并按取消归档 | 保留只读回执 |
| `unknown` | 已进入交接边界，但响应丢失、超时或崩溃使送达/采用无法确定 | 自动流程到此终止，不自动重发；核对后可记录结论，再明确创建新输入 |

关键约束：

- `accepted` 是持久化；`delivered` 区分宿主接手和引擎确认；`applied` 是已纳入具体工作回合或有采用证据。宿主只能显示“已纳入本轮”，不能把创建尝试显示成“模型已读/任务完成”。
- 每次内容修改、状态迁移、投递领取与回执都校验并递增 `revision`；租约续期只更新 `lease_until`，不使前端编辑凭空过期。状态迁移同时校验 `state + revision + delivery_generation + lease_token`，以 SQLite 事务 CAS 完成。
- 所有输入先落 `accepted`，再进入 `queued`；即使空闲也保留这两个语义检查点。`requested_timing=auto` 在落库事务解析为 `immediate`（当前可立即承接）或 `after_turn`（已有工作占用）并保存，恢复后不重新决定。
- 受理时按 §7.4 解析收件人并冻结生效边界；自动路由无法唯一确定时先交协调员，不选择“最近活跃成员”。同一目标的宿主队列按 `queue_seq` 处理，下一自动步骤不能抢跑；`message` 不占执行队头。不同目标可独立推进。编辑收件人或时机时重新校验并返回新边界，不静默改投。
- `steer` 必须带当前目标的 `targetAttemptId`，受理及交接前都校验目标、尝试和能力。尝试已换且确定未交接时，提交返回冲突或已排队项转 `rejected` 并给出重选入口；一旦交接结果不明按 `unknown` 处理。`after_turn` 等目标尝试收尾后另建回合，不要求旧尝试仍在运行；目标退出、上下文过期或存在未核对结果时不得自动改派。
- 领取输入时 `queued` 保持不变，事务写入 `delivery_stage=claimed`、新 `delivery_generation` 和有限租约。尚未开始外部 I/O 的 `claimed` 在租约过期或重启后可安全清租约重领；进入外部交接前必须先原子写 `delivery_stage=handing_off` 与 `handoff_started_at`。此后租约过期或重启一律转 `unknown`，不得重新领取。
- `after_turn` 走宿主 `host_attempt`：同一事务领取输入、冻结提示词快照、创建 `ExecutionAttempt`，可按顺序写 `delivered → applied` 两条迁移记录并最终为 `applied`；若子进程随后未真正运行，失败属于该尝试，输入不会自动回到队列。不得因为启动子进程就声称模型已采用。
- 异步 `native_steer/native_follow_up` 只有引擎确认接收才从 `queued` 转 `delivered`。确认后，只有能归因于该输入的活动或可靠采用信号才转 `applied`，不能用原工具继续输出证明已采用插话；可靠报告未读时转 `rejected`；绑定尝试在无采用证据下终止且无法排除已读时转 `unknown`。`delivered` 永不退回 `queued`，重发创建新输入。
- 收到确认、可靠拒绝或进入 `unknown` 后清空租约并把 `delivery_stage` 置回 `idle`。显式请求 `steer` 而当前引擎/绑定不是 `supported` 时，提交或修改直接返回能力错误，不静默变成 `after_turn`；已接受后在领取前发现能力变化则转 `rejected` 并给出重选时机入口。
- 只有进入 `handing_off` 或已送达但采用状态不明的输入才能进入 `unknown`；刚落库且未尝试的输入不能标未知。`delivered` 后续也可进入 `unknown`。
- `unknown` 对自动流程和写入重试均为终态，持续阻断相关自动续跑。人工核对公开记录、产物与尝试后，通过 `/inputs/:id/reconcile` 追加结论转为 `applied`、`rejected` 或 `canceled`，原记录和核对依据不得删除。重发创建新 input 并以 `retryOf` 指向原记录；同 `clientId` 重试只用于找回已落库回执，不用于重投 `unknown`。
- `requested_action=investigate` 只能形成只读回合；`plan` 只生成方案；`modify` 只能落到当前已授权步骤或进入新计划等待授权；`message` 是会话留言，不自行触发执行回合，可等待同一成员下一回合构造上下文时转 `applied`，未送入前保持“已记录”，不显示成员已读；`ask` 由当前步骤/自动路由决定是否需要只读调查。任何动作都不能直接产生计划授权或交付签收。
- 宿主受理幂等，不承诺外部 CLI 一定收到或只执行一次。未知投递不得自动重放；有副作用的命令要携带业务幂等键。

### 5.3 Conversation API

新增路由集中注册在 `backend/src/routes/conversations.ts`，共享现有鉴权、幂等、压缩和服务层。旧 `/missions/*` 与 `/conversations/:missionId/commands` 保留兼容，新前端只调用新 facade。

| 方法与路径 | 用途 | 关键契约 |
|---|---|---|
| `GET /api/v1/conversations` | 最近会话 | 支持项目、状态、关键词、游标 |
| `POST /api/v1/conversations` | 创建会话 | `Idempotency-Key`；带 `input.clientId` 时原子提交首句并返回实际收件人/动作/时机与回执；首句附件可按 §4.5 先创建空草稿 |
| `POST /api/v1/legacy-missions/:id/claim` | 显式接手旧 Mission | `Idempotency-Key` + 旧视图 `expectedUpdatedAt`；只允许空闲且无待回调和接管的 Mission；一次事务创建会话、唯一链接、回填投影并迁移当前暂缓 |
| `PATCH /api/v1/conversations/:id` | 重命名会话 | 携带当前 `revision`；只改标题，不改事实记录 |
| `GET /api/v1/conversations/:id` | 页面完整投影 | 成员、当前阶段、执行尝试、队列、暂缓 ID、授权、待决策、交付、恢复与附件信息 |
| `GET /api/v1/conversations/:id/collaboration` | 团队现场与回放 | 无参数取实时；`?at=<cursor>` 取 §5.7 截止该游标的只读投影；不得混用旧 Mission 序号 |
| `GET /api/v1/conversations/:id/items` | 时间线 | `before`/`after` 互斥；不因加载旧页改变已加载 item 身份 |
| `POST /api/v1/conversations/:id/inputs` | 发送或排队 | `clientId`、正文、结构化 `recipient`、`requestedAction`、`timing`、`targetAttemptId`（插话必填）、`contextRefs`、`attachmentIds`、可选修订；返回 202、实际对象、生效边界与回执 |
| `PATCH /api/v1/inputs/:id` | 修改未进入交接的输入 | 仅 `accepted/queued` 且 `delivery_stage=idle`；可改正文、收件人、动作、时机、引用与附件；携带 `revision` 做 CAS |
| `DELETE /api/v1/inputs/:id` | 软撤回未进入交接的输入 | 同上范围；不物理删除，转 `canceled` 并保留回执，携带 `revision` |
| `POST /api/v1/inputs/:id/reconcile` | 人工核对 `unknown` 输入 | 仅 `unknown`；携带当前 `revision`、`outcome`：`applied|rejected|canceled`、`note` 或公开 `evidenceRefs`；只记录核对且不重投 |
| `POST /api/v1/conversations/:id/actions` | 明确控制/授权/交付 | 判别联合：`stop_current_run`、`pause_dispatch`、`resume_dispatch`、`cancel`、`include_project`、`authorize`、`decide`、`takeover`、`handback`、`project_note`、`retry_job`、`run_joint_test`、`accept_delivery`、`rework`、`continue_revision`、`reconcile_recovery` |
| `GET /api/v1/harnesses` | 能力探测与版本 | 返回 §4.1 descriptor，不返回仅主观配置的虚假能力 |
| `POST /api/v1/attachments` | 上传草稿附件 | `multipart/form-data`，必须带 `conversationId` 与幂等键；校验作者、大小、MIME、校验和；返回附件 ID 与元数据 |
| `GET /api/v1/attachments/:id`、`GET /api/v1/attachments/:id/content` | 读取元数据与内容 | 仅会话参与者；按安全类型返回，不执行上传内容；读取失败有明确错误 |
| `DELETE /api/v1/attachments/:id` | 清理未引用附件 | 仅 `ready/failed` 且无输入引用；软删元数据并清理 blob。已送达输入引用的附件不可删除 |

所有修改动作要求：

- 幂等键绑定请求体指纹；同键同内容重试返回同一持久回执，同键异内容返回冲突。
- 服务端根据动作校验预期状态、计划 digest、交付修订、接管 token、当前暂缓 ID、尝试 ID 或队列版本。
- `active` 与 `paused` 会话接受新输入，`paused` 只阻止派发不拒绝入队；`canceled` 与 `archived` 只读，新增输入返回明确状态错误。`resume_dispatch` 不能复活已取消会话。
- `stop_current_run` 必须携带点击时投影中的精确非空 `attemptIds`（单仓通常一个，团队为当时全部在途尝试）与 `expectedConversationRevision`；同一事务写入会话暂缓，提交后才向这些 ID 发停止信号。任一 ID 已不再匹配时返回 409，不得转去停止新尝试。回执逐项记录 `requested`，最终 `terminated` 或 `unknown` 由后续事件更新。
- `pause_dispatch` 只追加暂缓、不影响当前尝试，返回 `holdId`；已暂缓时返回当前暂缓作为幂等结果。`resume_dispatch` 必须携带当前 `holdId`，不一致返回 409；解除后按当前授权、依赖、容量与队列重新调度。`stop_current_run` 建立的暂缓也走同一恢复入口，不自动恢复。
- `cancel` 必须带 `confirm: true` 与 `expectedConversationRevision`；在同一事务永久取消会话、把所有未送达输入转 `canceled`，并请求终止全部在途尝试。已送达输入不伪造取消结果，按尝试结果收敛为 `applied/rejected/unknown`；即使终止信号未确认，也不得再派发新工作。
- `include_project` 必须带可访问项目 ID、目的与当前会话 `revision`；事务内添加稳定成员并把 `solo` 升级为 `team`。它只允许扩大只读调查范围，后续写入仍须进入计划并对新范围重新授权。
- `accept_delivery` 必须携带服务端生成的当前 `actionId`、报告序号、交付修订与 digest；控制器重新计算结果，操作对象变化时返回版本冲突，不能仅凭会话级 revision 签收。
- `takeover` / `handback` 继续要求影响修订和一次性接管凭据；`project_note` 绑定具体接管令牌与项目；`retry_job` 只接受当前失败的精确作业 ID；`run_joint_test` 绑定当前交付修订与 digest，重跑时携带旧 `attemptId`，由服务端重新计算门禁并创建新尝试，不覆盖旧结果。
- `reconcile_recovery` 必须携带 `attemptId`、当前 `expectedRecoveryRevision`、`finding`：`no_side_effect | changes_preserved | cleanup_required`、说明与非空公开证据引用。它不得改写历史 `recovery_state`，也不自动重试；同一事务追加 `reconciliation_records`、递增 `recovery_revision` 并更新 `recovery_review_state`。仅 `unreviewed/cleanup_required` 可核对；旧 revision 返回 409。`cleanup_required` 继续阻止写入，清理后可再次核对，其余结论置为 `resolved`，只表示用户可以基于当前计划显式创建新尝试。
- `legacy-missions/:id/claim` 必须校验 §8.1 剩余能力覆盖、`expectedUpdatedAt`、无活跃 Run、无待处理终结/归档回调、无未完成 takeover 且未被其他会话链接；存在旧暂缓时迁移为新 `holdId`。成功后返回新会话、迁移回执和 `holdId`；同幂等键返回同一结果，已接手或被并发修改返回 409 及已有对象 ID。
- `reconcile_input` 在同一事务写 `reconciliation_records`、更新输入状态并递增其 `revision`；同一输入后续重试只允许新建输入，不能再次改写已核对记录。
- 失败响应包含机器码、用户可读原因、对象 ID、当前版本与可选恢复动作。
- 返回持久化回执，不把 HTTP 200 等同于执行完成；异步控制必须提供可投影的命令状态。

### 5.4 事件与读模型

SSE 仍是补读通知，不是唯一事实：

- 复用 `/api/v1/events/stream` 的持久 `seq` 作为 `eventId`，支持 `Last-Event-ID` 或 `after` 游标；客户端发现缺口时调用投影与 items API 对账，不依赖丢失的通知补齐事实。
- 典型事件：`conversation.updated`、`dispatch.updated`、`input.updated`、`attempt.updated`、`activity.updated`、`item.updated`、`authorization.updated`、`case.updated`、`joint.updated`、`delivery.updated`、`recovery.updated`、`attachment.updated`。
- 正文流可合并，但终态与用户动作回执立即发送；重复投递由 item/sourceKey 去重。
- 主对话只接收脱敏公开输出、可读活动与事实状态。原始终端、工具载荷、私有推理和协议 JSON 留在专业诊断层，不进入 `conversation_items`。
- 复用 `backend/src/conversation/public-output.ts` 的公开文本提取、脱敏和合并策略，并把 sink 接入新 Journal。
- 服务端投影提供当前对象、未读边界和阅读锚点建议；焦点与滚动属于客户端。SSE 更新不得抢走焦点、移动正在点击的行或把阅读中的用户拉到底，只有用户主动导航或关闭弹层时才恢复对应焦点。

### 5.5 恢复、lease 与超时

**重启与崩溃**

- 浏览器重连：从服务端投影继续，不丢草稿。
- 后台归档/已是终态的结果：由持久终结账本继续重试，保持幂等。
- 服务启动先对账所有未终结的 `run_attempts`。进程不可恢复，因此现有 `runs.state` 只按合法迁移进入终态：显式取消/停止转 `canceled`，意外失去进程转 `failed`；`run_attempts.outcome` 同步冻结。`recovery_state=interrupted` 仅用于已确认旧进程退出、未遗留交接占位且没有可写通道的尝试；无法确认进程、交接或副作用时记 `unknown`。`runs.recovery_state` 是同事务的最新尝试摘要。
- `recovery_state` 的 `interrupted` 与 `unknown` 都不是 `RunState`，调度器不得把它们当可继续运行状态。对活跃进程必须保存最后确认时间、公开输出、最后有效进展和部分产物引用，不显示成功。`unknown` 阻止自动重试与写入重试，直到通过 `reconcile_recovery` 人工核对；即便核对完成也只允许用户基于当前计划显式新建尝试，旧尝试和 `unknown` 原样保留。
- 只有技术只读、无写工具通道且已确认旧进程退出的 `interrupted` 尝试，才可按队列规则自动或手动重跑；自动重跑仍须创建新 `attemptId`。`recovery_state=unknown` 永不自动重跑。
- 用户队列始终跨重启保留。恢复后先按 §5.2 对账：未进入 `handing_off` 的 `claimed` 释放租约回到队列；`handing_off` 无确认回执的转 `unknown`；`delivered/applied` 保持事实并关联尝试恢复状态，等待核对或新输入。

**Lease 与 fencing**

- 执行终结、归档、协调员报告、联调、输入分发和终结账本都使用持久 lease 或有限时回调；超时后才能重试。
- 写入方携带 `attemptId + generation + leaseToken`；lease 失效、旧页面或旧进程的晚到回调不能覆盖新状态、新尝试或新修订。
- 以 SQLite 事务/CAS 校验 `state + revision`，不能只靠进程内 Map 防重。
- 每次重试、重派、终止或人工核对都产生可追踪决定；同一幂等键重放不重复发信号、不重复写时间线或派发项目回合。

**进展与无输出**

- 分离传输心跳与有效进展。`progress_at` 只在规范化语义事件（模型步骤、工具开始/结束、文件变更、检查开始/结束、公开回复进展等）推进。
- stdout 的无关刷屏、保活和协议噪声不能无限重置无进展超时。
- 分别记录排队时长、首响应时长、最后有效进展、无进展时长和总运行时长。
- 超时进入可解释失败或中断状态；不能仅因为结束码为 0 就判成功。

### 5.6 联调与验证失准防护

- 联调开始前先持久化 `queued → running` 并获取带 `generation` 的 lease；启动对账时，旧 `queued` 可在门禁仍满足时继续调度，旧 `running` 只有在确认进程退出且无副作用可能时才能记 `interrupted`，否则记 `unknown`。两者都保留原 attempt，不沿用上次通过结果。
- `unknown` 联调不得自动重跑或自动签收；人工核对后，或用户明确选择“重新联调”时才创建新 attempt。`interrupted` 也只在门禁重算后由显式动作或正常验证流程新建 attempt。
- 交付门禁检查当前修订**最新一次**联调 attempt：
  - 运行中：明确显示“联调中”，不得借上次通过提前签收；
  - 中断/未知：显示未知，不显示已通过，除非用户显式重新运行并完成；
  - 失败：给出失败检查、快照 commit 与责任项目；
  - 通过：输出绑定 manifest digest 和结果校验和。
- 晚到旧 attempt 结果必须被 fencing 拒绝；即使旧报告内容为 `passed`，也不能修改最新 attempt 或当前门禁。
- “仓库检查汇总（非端到端联调）”继续使用准确名称，不能计作真实端到端联调。需要真实联调的项目必须配置 runner 并开启必需门禁。
- 证据、步骤接受和交付报告在输入提交变化后变为过期；旧动作 ID 返回 409/版本冲突，不签收新内容。

### 5.7 协作投影与只读回放

协作脉搏、星图、蜂群和列表读取同一份 `CollaborationProjection`。一次读取来自同一数据库快照；对话页可只带同游标摘要。实时更新以整份新投影替换旧版，迟到的响应不能覆盖新游标或切换后的会话。

| 对象 | 最小内容与约束 |
|---|---|
| 快照 | `conversationId`、`planRevision?`、`cursor`、`asOf`、`mode: live / replay`、`coverage: complete / partial`。`cursor` 是会话内按协作事实变更单调递增的不可变位置，不等同于会话 `revision`、可更新的 item 序号或 SSE 通知号 |
| 节点 | 稳定 `id`、`kind`（协调员、成员、契约、验证门禁）、业务对象 ID、项目、状态、步骤集合与 `evidenceRefs`。成员 ID 跨重试不变；同仓多个步骤可展开，不把一个成员等同于一个步骤 |
| 步骤 | `stepId`、`memberId`、`access`、`dependsOn`、`blockedBy[]`（原因、来源 ID、解除条件）、`attemptId?`、`evidenceRefs`；区分依赖、权限、容量、锁和待核对，尚未运行时不造尝试 |
| 关系 | 稳定 `id`、`from`、`to`、`kind`（派发、产出、消费、依赖、验证）、`sourceRef` 和状态；契约带 ID、修订、生产和消费步骤。门禁绑定当前修订及最新检查尝试，不从日志文字推边 |
| 活动与动作 | 活动含来源、时间、尝试与公开摘要。可用动作由服务端给出目标、必要版本和禁用原因；用户选中对象、滚动位置和草稿不是调度事实 |

协作关系或状态变更时，在领域事务内追加足以还原该时点的变更记录或快照，只作历史投影，不建第二个调度器。回放只包含 `cursor ≤ at` 时已经发生的事实及当时版本的证据；不能用更新后的 `work_conversation_items` 或当前文件补历史。旧记录缺失时显示“记录不完整”，越界游标明确提示不可用，不回退为实时。未具备可还原记录时隐藏播放控件并说明原因。

进入回放后所有镜头标示“历史回放 · 只读 · HH:mm:ss”，保留实时草稿但禁止发送、派发、授权、调度和签收。只提供查看当时证据、定位和“回到实时”；新事件只增加提示。回到实时先刷新、核对收件人/引用/尝试与权限，不自动执行先前意图。断线与回放分开标示，断线显示最后确认时间，不把缓存快照写成“实时”。

## 6. 前端信息架构与体验规则

### 6.1 壳层

```text
┌────────────────────────────────────────────────────────────────────┐
│ 项目与会话导航          会话标题 / 项目 / 成员 / 对话｜协作         │
├──────────────┬────────────────────────────────────┬────────────────┤
│ ＋ 新建会话   │ 对话：时间线 / 计划 / 成果           │ 上下文抽屉      │
│ 最近会话      │ 协作：星图 / 蜂群 / 列表             │ 检查器 / 证据   │
│              │                                    │ （可收起）      │
│ 项目          │       协作脉搏 / 队列条 / 运行控制   │ 默认不抢焦点    │
│  会话…       │ ┌ 唯一输入区：收件人/模式/引用/发送 ┐│                │
│ ──────────── │ └────────────────────────────────┘   │                │
│ 待处理 交付 团队│                                    │                │
└──────────────┴────────────────────────────────────┴────────────────┘
```

单仓不显示空的协作工作面，但项目选择器始终能「加入本次调查」。服务端确认升级为团队（`kind=team`）后，页头出现一级切换 `对话 | 协作`。对话页其下保留 48–52px 的协作脉搏：说明“谁在做什么、谁在等谁”，可直接进入协作。协作页将摘要并入工具栏，避免重复占高。仅有候选项目、提及另一个仓库或多个角色头像不触发升级。团队无活动时保留入口和上次结果，不播放假进展。

协作工作面包含 `星图 | 蜂群 | 列表` 三个镜头。星图看计划、契约、依赖与验证门禁；蜂群看实时并行、交接与返工；列表提供等价的无图操作和键盘/读屏路径。三者共享 §5.7 投影、选中对象、草稿与行动入口。点击节点只打开检查器；底部始终只有一份共享输入区，浏览不能改派。

右栏只展示当前对象：成员执行状态、Diff、测试、计划、来源记录。即使右栏收起，对话和协作工作面仍能完成查看、追问、授权和交付。

路由：

- `#/`：会话首页；
- `#/conversations/:id`：会话；
- `#/conversations/:id?surface=collaboration&lens=star|swarm|list`：同一会话的协作工作面；`node` 和 `at` 可选，分别恢复选中节点和回放游标。不在 URL 携带草稿、投递对象或授权。首次进入默认星图，再次进入恢复上次镜头；对象已失效则说明原因，不选择其他成员代替；
- `#/conversations/:id?view=team|delivery|activity`：兼容旧深入视图并映射到协作镜头/检查器，不返回“没有协作界面”的降级页；
- 旧 `#/missions?mission=…`、`#/now`、`#/blueprint`、`#/team`、`#/deliveries` 继续可打开并映射到兼容对象，不用静默丢弃查询参数。

### 6.2 会话与协作组件

优先复用现有 React、CSS 变量、来源投影和真实事件，不新增一套 UI 框架。建议新域放在 `frontend/src/features/conversations/`，`App.tsx` 只负责路由与依赖装配。

| 组件 | 职责 | 必须避免 |
|---|---|---|
| `ConversationPage` | 组合投影、时间线、上下文抽屉与唯一输入区 | 再复制一份全局状态或自行推断权限 |
| `ProjectScopeProposal` | 显示建议加入的仓库、目的、只读范围、未选理由，允许选择部分或暂不加入 | 把注册仓库当成同意本次读取；把只读加入当作写授权 |
| `ConversationSurfaceSwitch` | 单仓不显示；团队出现 `对话｜协作` 一级切换与真实摘要 | 用成员头像代替协作入口；单仓强行展示空星图 |
| `CollaborationPulse` | 48–52px 微星图/摘要，展示真实执行、依赖与下一份契约，可直接进入星图 | 只做装饰动画；显示投影中不存在的进度、成员或阻塞 |
| `CollaborationWorkspace` | `星图｜蜂群｜列表` 三镜头共享节点、边、选中对象、回放游标与输入区 | 三个镜头各自拼装状态；切镜头丢草稿或丢失真实阻塞原因 |
| `RelationGraph` | 显示协调员、成员、共享契约与验证门禁；边标签说明派发/交接/依赖；支持筛选、缩放、小地图与节点聚焦 | 无边标签的纯装饰连线；把已阻塞联调画成通过；省略证据入口 |
| `SwarmRunView` | 展示并行执行流、活动摘要、契约交接、阻塞与解锁条件，并可回放到持久事件 | 用模拟粒子/思考过程冒充活动；让并行只读越权写入或绕过门禁 |
| `NodeInspector` | 展示选中节点状态、当前步骤、依赖、最近证据与尝试；动作是追问、看证据、定位会话、请求调整方案 | 在检查器中直接修改真实状态；把旧证据标为当前通过 |
| `CollaborationList` | 按仓库与协调/验证分组；列包含节点与当前活动、状态、依赖门禁、最近证据、操作；↑↓ 浏览、Enter 查看，追问需单独操作 | 导航自动改变收件人；在窄屏或减少动态时丢失关系与操作 |
| `ConversationComposer` | 收件人、时机、上下文、附件、草稿与幂等提交 | 运行中禁用整个输入；提交失败清空正文 |
| `InputQueueStrip` | 每条队列的状态、编辑、撤回、换时机 | 把本地排队显示为已送达 |
| `RunControlBar` | 当前成员/步骤、有效进展、停止本轮、暂缓后续、恢复调度、取消会话 | 用同一“停止”合并三种后果；省略“停止本轮会暂缓后续”的提示 |
| `ConversationTimeline` | 正序记录、未读/回到最新、历史分页与锚点恢复 | 直播增量重复气泡、自动把阅读中用户拉到底 |
| `ActivityGroup` | 将已结束工具过程折叠成真实短摘要 | 展示原始命令输出、JSON 或模拟“思考过程” |
| `ChangeReviewCard` | 文件变更、原位 Diff、行引用与过期修订 | 脱离尝试/commit 呈现代码 |
| `VerificationCard` | 测试、契约、仓库检查和联调的真实分组 | 把仓库检查汇总写成端到端通过 |
| `PlanCard` / `ApprovalCard` | 计划版本、范围变化、步骤、验收、风险、后果与授权动作 | 在主动作区暴露 digest 等内部术语；普通“继续”消息触发授权 |
| `TeamDrawer` | 稳定成员、角色、实际执行配置、阻塞原因 | 将模型档位冒充活动和进展 |
| `RecoveryBanner` | 断线、停止未确认、未知结果、过期修订及人工核对入口；展示原始分类和证据 | 自动重放、自动把未知改成成功或抹去原记录 |

保留 V4 的深/浅色语义、可读字号、来源签/接力线视觉语言和减少动态效果。V5 优先布局仍是会话与真实结果；但团队会话必须把协作作为可进入的一等工作面：页头 `对话｜协作`、协作脉搏、`星图｜蜂群｜列表`、节点检查器和共享输入区缺一不可。关系图、轨道与回放不再主导单仓首屏，也不能从团队会话中被删除或藏到无入口的历史页。视觉与交互基线见 `docs/design/v5-comparison.html`、`docs/design/v5-collaboration.html`、`docs/design/v5-swarm.html` 与 `docs/design/v5-list.html`；稿件只定义布局和语义，不替代真实数据、权限与状态规则。

### 6.3 草稿、阅读位置与并发操作

- 按会话保存一份草稿，包括正文、收件人、时机、动作、引用及已就绪附件 ID，输入变化即在本机保存，刷新或切会话后恢复并重验失效字段。发送回执只清除已确认的草稿版本，不覆盖发送期间输入的新文字。
- `对话｜协作` 与 `星图｜蜂群｜列表` 切换保留选中节点、检查器、回放游标和草稿；`定位到会话` 返回对应时间锚点，不改变收件人。明确追问时添加 `contextRefs`，含 `nodeId` 和适用的 `stepId`、`attemptId`、`contractId`、`contractRevision`，显示为“关于：幂等键契约 v1”等可移除标签。返回实时后失效的引用须重选或移除。
- 流式输出更新已有 item；加载旧页前记录首个可见 item 与像素偏移，插入后恢复。
- 用户上滚、选中文字、展开来源或查看 Diff 时停止自动跟随；新增内容只提示未读。
- 新事件不抢走焦点、不移动正在点击的行。模态确认锁定焦点；关闭后回到原触发位置。
- 多个标签页编辑同一队列条目时使用版本校验；旧页保存得到过期提示，并在冲突恢复区保留其文本，不静默覆盖新版。

### 6.4 键盘、无障碍与性能

- 所有核心动作可用键盘完成；`Tab` 顺序遵循阅读与操作顺序。
- 发送状态、队列接收、停止结果和错误使用合适的 live region 播报；不能每片输出都重复朗读。
- 状态不能只靠颜色；图标、文案和形状共同表达。
- 不支持的原生动作使用可聚焦的 `aria-disabled` 控件或相邻说明，并通过 `aria-describedby` 说明原因；不能用不可聚焦的原生 `disabled` 藏掉解释。按下不支持的 `Ctrl+Enter` 时保留正文、说明原因，不静默改成“本轮结束后”。
- 中文输入法组词期间不发送；`Esc` 只关闭当前一层候选/浮层，不未经确认取消任务。取消会话必须二次确认并列出影响对象。
- 减少动态效果时取消位移和脉冲，保留状态变化。
- 节点、列表行与动作分别可聚焦，读屏能读到项目、当前步骤、状态和阻塞原因。画布放不下时先收起侧栏和检查器，再切换为列表与抽屉；保留上次镜头偏好，不靠裁切或无限缩小字号适配。队列与团队停止始终可达。
- 以 3 仓和 12 仓两档验证：支持按项目聚焦、只看阻塞及追溯上游。聚合后标出隐藏的仓库数、阻塞数和跨组连线；过滤不能把被隐藏的前置条件显示为满足。保留手动平移、缩放与焦点，事件刷新不自动重排整张图。列表可纵向滚动定位所有节点。
- 本地状态反馈目标：点击响应 ≤ 100 ms；正常本机环境持久化入队回执 P95 ≤ 300 ms；已缓存详情切换 P95 ≤ 150 ms；SSE 通知到投影刷新 P95 ≤ 1 s，均不含模型生成耗时。沿用 20 空间、200 在途、1,000 历史的 D10 基准。

## 7. 多仓协作与质量门禁

### 7.1 在保持质量的前提下改善体验

以下规则是产品承诺，不能为“更像聊天”而放松：

- 协调员根据目标选择最少必要项目，并公开说明为何需要或不需要其它项目。
- 写入前有计划、对齐、验收条件和绑定当前计划的显式授权。
- 一项计划中只有存在依赖的步骤等待；互不依赖的工作可并行。
- 同一仓库同一时刻只有一个写入回合；Worktree、写锁和基线提交继续由现有调度器管理。
- 跨仓请求只有在现有契约/事实不足以回答时发起，并包含目的、预期结果、阻塞性和消费步骤。
- 答复不等于落实。契约依赖需匹配修订、消费步骤和专项检查，才可关闭。

### 7.2 从单仓升级为团队

1. 用户能从项目选择器主动加入仓库。系统从单仓调查发现额外依赖时，先在原会话给出建议，例如“退款回调由 PAY 处理，建议只读核对入口与去重表；WEB 不参与服务端回调，本次不读取”。提供“只读加入 PAY / 调整项目 / 暂不加入”。拒绝后继续可做的工作，结论标明未核对范围。
2. 已明确选中的项目直接组织只读调研；新增项目逐项用 `include_project` 校验目的和版本。只读加入本身既不改变原计划，也不授予写入。已有授权仅覆盖原计划中未变化的步骤，独立工作可以继续。新增成员不等于新增计划步骤。
3. 需要写入时进入团队方案：项目、步骤、负责人、依赖、文件范围、验收条件、风险和是否需要联调。
4. 用户确认并授权当前计划版本后才派写回合。将新仓纳入执行计划、扩大写范围、改变依赖或验收条件均生成新计划修订与授权对象。修订取代旧版后停止派发旧版新步骤，在途结果保留原版本，不跨版自动采信。
5. 用户仍停留在同一条会话；页头出现 `对话｜协作` 切换与协作脉搏。协作工作面直接展示协调员、成员、计划步骤、共享契约、依赖、阻塞、尝试与验证门禁，而不是把这些关系压成成员标签或只留在右栏。
6. 协作工作面提供 `星图｜蜂群｜列表` 三种镜头：星图看关系、契约和门禁，蜂群看并行执行、活动流和交接，列表提供键盘/读屏等价路径。三者必须由同一服务端投影派生，保持相同节点 ID、状态、契约修订、阻塞原因和证据引用；切换镜头不新建会话、不丢失选中对象与共享草稿。
7. 图中的节点、边与检查器动作必须可追溯：状态来自持久步骤/尝试，阻塞边绑定真实依赖，契约交付匹配修订与消费步骤，联调门禁只引用当前修订最新尝试。没有证据时显示“未记录/待验证”，不得用动效、粒子或文案补造进度。
8. 协作是团队会话的能力，不要求单仓用户进入星图；窄屏或减少动态模式下可以用列表 + 检查器抽屉替代画布，但不得删除协作入口、状态含义或操作路径。

#### 7.2.1 从依赖到真实执行

1. **先定依赖再授权。** 复用 `mission_steps.depends_on_json`，按计划内稳定步骤 ID 读写。结构化计划要明确 `dependsOn`，无依赖才用 `[]`；不能将缺失字段、未知步骤、跨计划引用、自环或循环默认为空。未核实的旧计划保留原证据，补齐并复核后才可启用并行。摘要覆盖计划来源、步骤 ID、项目、读写模式、允许路径、依赖、契约要求和验收条件；排除动态的尝试 ID、锁、阻塞和证据，避免每次状态更新都要求重新授权。
2. **按就绪集合派发。** 复用 `backend/src/collaboration/plans.ts` 的依赖判断和原有容量、写锁机制，不另建队列。每次完成、交接、恢复或返工后重算就绪集合；同一领取事务校验投递优先级、计划版本、授权、上游验收/显式豁免、契约、暂缓、租约与容量。独立仓可同时领取，同仓写串行，重复事件不重复启动。无就绪项时区分等待、失败和全部完成，不能把“没找到 pending”判为通过。
3. **区分三个结果。** 契约版本匹配只表示输入已就绪；权限、锁等门禁满足才可运行消费步骤；当前消费尝试完成专项检查，且每项必验明确通过，才算落实跨仓事项。契约修订变化时只使受影响的下游证据过期，旧尝试晚到不得解锁新版。
4. **示例口径。** 方案 v1 只允许 ORDERS 写入；PAY 已定位退款入口，等待契约 v1 后仅做只读比对并提交风险结论。若需修改 `PAY/src/refund.ts`，展示“待方案 v2 授权”，不预告自动写入。联调验收区分“修复重复下单”和“复现并记录退款风险”，未修复的退款不能标为已解决。

### 7.3 成员身份与公开交流

- 成员头像、名称和角色来自已有自定义 Agent/仓库默认 Agent；若未配置，使用项目角色名，不虚构人格。
- 每次运行在详情展示实际 Harness、模型/配置快照、版本和尝试 ID。运行中的模型切换不在本版范围。
- 成员公开发言来自真实执行输出或明确的结构化 outbox，不拼接模拟对话。
- 主时间线默认显示结论、责任成员和需要用户动作；技术往来、契约交接与阻塞证据可在协作工作面的节点检查器或列表展开。
- 协调员汇报引用真实记录序号；来源签仍是打开原文的入口。

### 7.4 路由与定向派发

按确定性优先顺序路由：

1. 用户明确选择的收件人和动作；
2. 当前回复/问题绑定的协作事项或步骤；
3. 当前任务唯一的在途负责人；
4. 只有无法由以上规则判断时才由协调员选择最小相关成员。

用户定向请求与内部协作消息都创建可追踪投递：

- 只读核查（`requestedAction=investigate`）：可创建受限 investigation turn，输出带文件、记录和提交证据；不改变计划授权。
- 只做方案（`requestedAction=plan`）：可调查并产出草案，不自动替换正在执行的版本、改变权限或派写回合。
- 请求修改（`requestedAction=modify`）：必须是当前已授权步骤，或先生成方案修订等待授权。
- 普通留言（`requestedAction=message`）：明确标为留言；“已记录”不表示成员已读或会改变行为，也不假造工作回合。
- 因忙碌、预算、未授权或状态受阻未派发时，给出实际门槛与入口，不静默丢弃。
- 收件人与动作由预览后的结构化字段提交；模型只能据确定性规则给出预览，不能仅凭文本中的 `@名称` 暗中决定收件人。

#### 已实现的自动协调闭环（schema v29）

- 团队会话的自动收件人（`mode=auto|coordinator`）提交 `ask`、`investigate`、`plan`、`modify` 时创建持久协调状态（`conversation_coordinator_states`）与作业（`conversation_coordinator_jobs`）。`route` 作业只选择完成目标所需的最少仓库，记录每仓纳入理由/关注点及全部未选仓库的排除理由；被排除仓库不创建调查作业或 attempt。
- 每个入选仓库各自创建只读调查作业并在隔离 worktree 执行，DSH 显式传 `--permission-mode read-only --approval-policy never`。全部调查完成后，`ask`/`investigate` 生成带证据与排除理由的协调报告；`plan`/`modify` 创建 `plan` 作业，复用既有方案解析、依赖/循环校验和契约校验，生成待授权方案并停在 `awaiting_authorization`，授权前写 attempt 为零。
- 只有失败作业可经 `retry_job`（`kind=v5_coordinator_job`）重试；重试某个失败仓库调查时保留其余已完成证据。服务重启把遗留 `running` 作业标记 `failed` 并注明“未自动重放”，保留旧证据等待显式重试；协调引擎容量暂忙时 `route` 作业与目标输入原子回到 `queued` 并重新调度。
- 同一会话已有活动协调流程或待签收交付时，新目标以 `waiting` 入队，前序流程完成/交付签收后自动激活。尚未授权（`proposed`/`blocked`）的旧方案收到新的显式 `plan`/`modify` 目标时标为 `superseded`，取消旧流程的排队/运行作业；取消会话、撤回排队目标或把目标改为定向成员也会取消受影响的协调状态与作业，撤回只影响该目标自己的工作流。
- 已签收交付上的自动收件人只读追问保持 `toolMode=none`，只读取冻结交付证据，不创建新的协调工作流。协作工作面以状态条和星图/蜂群摘要显示阶段、选仓/排除理由、逐仓状态/证据、当前作业/错误；失败的 V5 协调作业在门禁面板可重试。

### 7.5 失败、返工与不中断

- 某仓测试失败时，优先把具体失败派回原负责人/原工作上下文；修好后由原检查角色复验。
- 被失败步骤阻塞的下游等待；无依赖的步骤继续，不被全局暂停。
- 返工保留失败尝试和证据，不复用已失败结果。
- 只有范围、权限、不可逆动作或方案冲突才升级给用户；普通项目问题由协调员组织答复。
- 重试分三类：不重新执行进程的传输/通知重连、创建新 `attemptId` 的重新执行、基于新方案返工。界面不得混写，旧尝试证据不得被重试覆盖。

### 7.6 交付与后续修订

- 交付按原始验收条件逐项映射到步骤、项目、尝试、检查与结论。
- 未覆盖条件、当前必验联调未通过、待决策、未解决协作事项、在途回合和未完成归档都阻止签收。
- 签收只记录用户决定，不自动合并或发布。
- 签收冻结交付物、报告与证据，不冻结未归档会话的问答。保留“基于交付 v1 追问”，只读已签收证据，不读当前工作树、不启动修改、不新建修订；证据不足时直说。要求改动时提示“继续修改”，显式调用 `continue_revision` 后才创建关联 MissionEpisode 与下一交付修订草稿，重新走范围授权。已取消或归档会话仍只读。
- 同一会话展示 `交付 v1 → 请求继续修改 → 方案 v2 → 执行 → 交付 v2`；旧修订、报告和签收证据只读保存，可对照但不会变成当前。

### 7.7 高可用验收矩阵

| 故障点 | 期望行为 |
|---|---|
| 空闲/排队时服务重启 | 会话、草稿、队列、计划和授权保持；恢复后不重复入队 |
| 模型已启动后进程被服务重启打断 | `RunState` 合法进入 `failed/canceled`；`run_attempts.recovery_state` 按证据记 `interrupted` 或 `unknown`；保留公开输出和部分产物；`unknown` 不自动重试 |
| 用户提交输入时网络中断 | 客户端保留草稿与 `clientId`；重试返回同一持久记录 |
| 输入进入 `handing_off` 后崩溃 | 原输入转 `unknown`，不重新领取；人工核对后才能新建输入 |
| SSE 断线后恢复 | 显示最后确认时间；按游标/投影补齐缺失事件一次 |
| 终结/归档回调超时 | 持久 lease 到期后幂等重试；旧回调被 fencing 拒绝 |
| 联调进行中服务崩溃 | 最新 attempt 为中断/未知，门禁不沿用上次通过 |
| 某仓返工后计划/提交变化 | 旧验证、报告、联调和签收动作失效；仅受影响项重验 |
| 协调员忙或调用失败 | 容量暂忙时 `route` 作业与目标输入原子回到 `queued` 后重试；失败只重试失败作业并保留已完成调查；重启遗留 `running` 作业标 `failed`、不自动重放，不重复派发项目工作 |
| 引擎控制能力丢失/升级 | descriptor 失效并重新探测；不支持的动作禁用并说明原因，已提交的显式插话明确拒绝或让用户重选时机，不能沿用旧能力或静默降级 |

## 8. 兼容、迁移与工程边界

### 8.1 渐进迁移

1. 新域先与旧执行层并行接入：单仓 V5 会话创建内部 MissionEpisode 并复用现有 Run/Worktree/证据；用户在首版无需感知 Mission。
2. 数据库迁移只新增表和必要关联，不删除旧表或旧事件，不改写旧授权与验收事实；历史 `(runId, attempt)` 保持可读，不伪装成新增的不可变尝试账本。
3. 旧 Mission 在会话列表显示为“历史任务”，打开后继续使用原详细页；新版详情用只读兼容视图适配，不为浏览操作创建 `mission_links`。未完成旧任务可按原流程继续，也可显式接手创建新会话并完成一次事务迁移，但不能自动迁移授权。
4. 旧 `/api/v1/missions/*`、`/conversations/:missionId/commands`、SSE 事件和深链保持可用；新前端只通过 `POST /legacy-missions/:id/claim` 接手旧任务，不继续扩张旧分支。
   - **先验证可完成，再允许接手。** 旧任务页与 `claim` 事务都按未完成事项检查所需能力（团队调度、返工、联调、签收、恢复等）。不满足时说明缺项、保留“在原流程继续”，服务端返回 `CAPABILITY_UNSUPPORTED`，不得写链接、搬迁暂缓或冻结旧入口。空闲不等于可迁移。
5. 新代码进入独立模块，避免继续把逻辑堆入 `App.tsx`、`WarRoomCanvas.tsx` 和 `run-manager.ts`：
   - `backend/src/work-conversation/`：聚合、调度门禁、队列、附件、投影、命令、人工核对与恢复；
   - `backend/src/work-conversation/collaboration-store.ts`：交付修订与决定、联调 attempt、协作事项、项目接管、回放快照与待决策/失败作业持久化；
   - `backend/src/delivery/`：交付门禁与要求；
   - `backend/src/harnesses/`：descriptor、协议、PI/DSH/OpenCode driver；
   - `backend/src/runs/attempt-ledger.ts`：不可变 `run_attempts`、lease/fencing 与恢复对账；
   - `backend/src/routes/conversations.ts`：新 facade；
   - `backend/src/collaboration/joint-tests.ts`：接持久 attempt，不保留仅内存真相；
   - `frontend/src/features/conversations/`：V5 页面与组件；
   - 现有 `conversation/` 保留为 Mission 级历史/归档服务，不与其混淆。

### 8.2 兼容与测谎规则

- 旧数据缺字段显示“未记录”，不补造 V5 状态。
- 老任务没有成员绑定、原生会话、不可变尝试或联调 attempt 时，不能显示已绑定/可续接/已联调。
- 切换 Mission 所有者时绝不能同时写 `mission_decisions` 暂缓与 `conversation_dispatch_controls`；若任一旧回调尚未结束或存在未完成 takeover，先等待空闲完成迁移。当前 Mission 级暂缓不是阻塞项，按 `claim` 契约原子迁移为会话级暂缓。
- 旧 CSS 类名仅供兼容测试迁移，新测试优先使用可访问名称和稳定 `data-testid`/对象 ID。
- `RELAY_*` 环境变量、`.relay/`、`relay.*` 存储键、API 前缀、幂等键继续兼容；新变量优先 `MATRIX_*` 并提供旧别名，不阻塞本次先复用既有名称。
- V5 会话首页与 M1–M4 路径已实现。旧任务接手仍由 `legacyClaimCapabilities` 按能力 fail-closed：单仓空闲旧任务满足条件时可迁移，非终态多仓、待联调/验证/决策/交付等旧任务继续保留原入口（`team_claim` 尚未开放）。旧入口在等价能力验证前保持可达，不能因首页已切换就自动切写归属。

## 9. 验收场景

### 9.1 端到端场景

| 编号 | 场景 | 必须观察到的事实 |
|---|---|---|
| A01 | 从零进入单仓代码调查 | 选仓库即可发送；不要求空间/任务类型；真实读取仓库并给出文件、行号与结论；源仓库无改动 |
| A02 | 连续追问与只读修订 | 同一成员/逻辑绑定继续回答；M1 验收并明确标注“上下文由 Matrix 重建”，M2 对 `continueNativeSession=supported` 的引擎验收原生续接并如实标注；引用前次结论；新的只读调查仍不修改代码 |
| A03 | 调查转开发 | 调查生成方案；未授权时 0 个写回合；授权当前计划版本并绑定内容摘要后才启动；口头“继续”或 `@WEB` 不触发写入 |
| A04 | 忙时排队与撤回 | 忙时输入立即收到持久回执；未进入 `claimed/handing_off` 前可编辑、改时机、撤回；草稿仅在确认后清除；刷新/重启不丢 |
| A05 | 实时插话能力诚实 | 引擎确认接收才显示“已送入”；观察到进入后续活动或可靠采用信号才显示“已应用”；不支持引擎禁用插话并保留“本轮结束后”选项，`Ctrl+Enter` 不静默降级 |
| A06 | 三种停止控制 | 停止本轮先暂缓再终止精确目标尝试，保留已生成内容与队列，确认终态后才显示“已停止”；暂缓后续让当前结束但不派新回合，仍可入队；取消会话经确认后永久取消，未送达输入保留只读 `canceled` 回执 |
| A07 | Diff 行审阅 | 点击具体文件/行生成绑定 commit、区间和 patchHash 的上下文；修订变化后旧引用标过期 |
| A08 | 定向派发与引用区分 | 普通 `@WEB` 不派活；显式收件人与 `investigate` 产生真实只读回合、成员署名和独立回执；`modify` 未授权时只生成计划修订；不满足权限时说明门槛 |
| A09 | 双仓共同开发与协作工作面 | 协调员选必需项目、计划对齐、显式授权、并行实现、验证与签收；源仓库不自动合并；团队出现 `对话｜协作`，星图/蜂群/列表对成员、契约、阻塞、门禁和证据保持一致；切镜头与刷新不丢草稿、镜头和选中对象 |
| A10 | 失败只返工责任仓 | WEB→API 真实调用失败后只重做责任步骤；独立步骤继续；原负责人/检查角色复验；旧证据失效 |
| A11 | 签收后追问与修改 | 签收 v1 后仍可基于 v1 证据追问，不开启写回合或新修订；显式 `continue_revision` 才生成 v2；v1 报告与签收保持不变；v2 重新经过范围授权和验证 |
| A12 | 运行中崩溃恢复 | 服务重启后在途 `RunState` 合法收敛，`recovery_state` 为 `interrupted` 或 `unknown`；`unknown` 不自动重试；队列保留；公开输出与部分产物可核对 |
| A13 | 联调中断与旧签收 | 新联调 attempt 运行或中断期间门禁保持关闭；旧通过报告不使当前修订可签收；晚到旧回调因 attempt/generation/lease 不匹配被拒绝 |
| A14 | 旧数据与深链兼容 | 旧任务、授权、交付、回放、链接仍可访问；模拟空闲但待联调且 V5 不支持的旧任务，接手被拒且原流程可继续；满足能力后才能原子切换，不继承旧授权 |
| A15 | 键盘、缩放与减少动态 | 核心路径键盘可完成；星图/蜂群可用列表与节点检查器等价访问；中文组词不误发；不可用动作有可读原因；浅/深色、英文、200% 缩放、减少动态无阻断；无新增横向溢出 |
| A16 | 附件生命周期与能力诚实 | 首句带截图，上传失败再试只生成一个会话、一条输入；不清正文；MIME/大小/数量超限在上传或发送前说明；附件按引擎和时机启用；已送达输入引用不可删除 |
| A17 | 基础对话与实际入模 | 纯概念问答不调用仓库工具；只做方案不写入，下一句不继承限制。暂缓时排 A、B、C，撤回 B，再只投 A；断言重建提示词、摘要和附件都不含 B、待发 C 或其他成员留言。执行目标不因最新未投递修改请求改变 |
| A18 | 跨仓范围与定向交互 | 拒绝加入 PAY 时不读 PAY；同意只读后出现协作入口。写给 ORDERS 的草稿在查看 PAY、契约、门禁时不变；明确追问 PAY 才预填目标和引用，不直接发出。旧尝试结束前后竞态不误投，新步骤不抢先于待发追问；团队停止显示实际对象和数量 |
| A19 | 三仓真并行与依赖变更 | 容量充足时 ORDERS 和独立 WEB 的尝试确有时间重叠，PAY 等契约。旧版本交付不放行，新版本只允许计划内只读核对；未经新授权 PAY 写入为零。ORDERS 失败不阻断 WEB。缺失依赖、环及重复领取有反例 |
| A20 | 回放、断线与规模 | 在契约交付前回放，实时已交付也不能在历史提前看到；切镜头保留同一游标，历史不发命令，返回实时重验草稿。断线显示最后确认时间；12 仓、1366×768 与 200% 缩放下能从列表定位跨组阻塞、证据和团队控制 |

### 9.2 确定性测试层

- **后端状态机**：输入全量迁移、`claimed/handing_off` 占位与 CAS、幂等冲突、停止/暂缓/恢复/取消、不可变尝试与步骤、人工核对 revision、lease/fencing、重启对账、旧修订拒签。
- **Adapter 协议**：为 PI RPC、DSH 原生会话续接与 ACP、OpenCode 能力探测提供可控 fake fixture；fixture 只证明 Matrix 处理逻辑，不冒充真实能力。
- **真实引擎**：真实 PI 1.8.0 已跑通 V5 A01/A02/A04/A06（RPC 调查、插话、停止与原生会话续接）；真实 DSH 0.3.0-rc.3（经 `dsh-tui 0.20.2` 透传）已同时作为协调/调查/执行引擎跑通自动选仓→逐仓只读调查→方案→显式授权→ORDERS/WEB 写入→PAY 只读核对→联调→签收→重启恢复，并由 headed Chrome 实机验证同一链路；OpenCode 的 V5 全链路、真实引擎附件解析、非终态多仓旧任务接手、12 仓/200% 缩放/读屏人工走查仍未验证并保持边界标注。
- **浏览器**：Playwright 覆盖 A01–A20 的界面断言、状态文案、焦点、草稿与不可用原因；专门断言单仓只显示加入项目入口、团队切换保留草稿/选中对象、三镜头同一投影、列表键盘路径与减少动态；截图记录深/浅色。并行性、输入实际内容和写入次数须单独核对尝试账本、测试驱动收到的请求及工作树。
- **故障注入**：在响应前/后断开网络、在 `handing_off` 前后 kill -9 近似重启、租约过期后释放旧回调、旧暂缓 ID 重试、联调中途终止、SSE 丢事件。
- **基准**：保留 `benchmark:cockpit`、`benchmark:conversation`、`benchmark:source`，增加输入确认到队列可见与跨重启恢复测量。

现有入口继续作为回归基础：

```powershell
npm run typecheck
npm test
npm run build
npm run test:acceptance
npm run test:v5
npm run test:v5-ui
```

真实引擎另行显式启用（消耗模型额度）：

```powershell
$env:RELAY_REAL_ENGINES = '1'
npm run test:v5-real-pi
npm run test:real-engines
npm run test:real-multi
npm run test:real-managed
```

新测试命令应提供稳定脚本名并有明确文档；默认测试不消耗真实模型额度。任何人不得把 fake CLI 通过、后端 API 成功或含模型名文本的截图，写成“真实前端交互已验证”。

### 9.3 完成定义

一个工作包只有在以下条件全部满足时才完成：

1. 用户可见行为、错误和恢复路径都有服务端事实支撑；
2. 新动作有幂等与版本/权限校验，崩溃和重复投递有测试；
3. `npm test`、相关浏览器场景和真实引擎 smoke 按范围通过；
4. 旧任务、旧 API 和深链回归不退化；
5. 文档列出已验证的真实引擎/版本、未验证项和已知限制；
6. 不靠新面板数量宣称体验完成，必须演示用户从第一句话到实际成果的连续路径。

## 10. 实施顺序

里程碑用于分配验收责任，不要求重做已经有证据的路径。现有 M1 与部分 M2 先做回归和缺口修复，实际下一步见 §11。每个包保持可构建、可运行。

### M0 · 能力探测与架构基线

- 为 PI 1.8.0、DSH 0.3.0-rc.3、OpenCode 当前版本写可复现握手 spike：
  - PI RPC 的 prompt/steer/follow_up/abort/clear_queue、原生会话续接和 `agent_settled`；
  - DSH headless `--session-id` 续接及只读权限实际生效范围；ACP/SDK 是否满足插话另列实验，不提前承诺；
  - OpenCode 当前协议、原生会话续接、只读/插话与附件能力。
- 固化三态 descriptor、分时机附件能力、可复现证据引用、fake fixture 和真实 smoke 报告；给出不支持动作的诚实降级。
- 确定 `work_conversations`、`conversation_dispatch_controls`、`user_input_queue`、`run_attempts`、`run_attempt_steps`、`reconciliation_records`、`harness_bindings`、`work_conversation_items`、`attachments`、`joint_test_attempts` 的迁移与旧模型桥接草案。

### M1 · 单仓会话首个可用切片

目标：用户选一个仓库，说一个需要读代码的问题，得到有文件和行号的回答；可以连续追问；忙时可排队、编辑、撤回、停止本轮、暂缓后续、恢复调度和取消会话；至少 PI 路径真实可用，DSH/OpenCode 不支持的交互明确降级。M1 只依赖宿主队列与宿主停止，不要求原生插话。

交付：

- 新会话聚合、迁移、创建/输入/投影 API；
- 独立会话壳与输入区，不要求空间/任务/托管；
- 真正只读仓库调查与真实工具活动；
- `user_input_queue` 持久状态机与投递占位，编辑/撤回/停止本轮/暂缓后续/恢复调度/取消会话/未知输入核对；
- 会话级调度暂缓与精确目标尝试停止，先写暂缓再发信号；
- PI 真实逻辑绑定与公开上下文续问，并明确标注“上下文由 Matrix 重建”；原生会话续接留到 M2；已有 JSON 执行作为兼容路径；
- 记录停止/重启/网络失败和 A01/A02/A04/A06 测试；崩溃恢复先覆盖宿主队列与 fake 故障注入边界。

验收演示必须以真实 PI 完成；fake 只做故障注入。

### M2 · 连续工作与原生互动

- 调查 → 方案 → 显式授权 → 执行 → 测试/Diff → 追问的连续路径；
- Diff 行上下文引用、过期修订处理；
- PI RPC 原生插话与原生会话续接，DSH 原生会话续接，OpenCode 按实测启用；
- 附件、图片、模型/profile 实际能力诚实展示，含按时机启禁用与删除边界；
- 旧任务兼容入口与显式 `claim` 迁移、授权/交付/深链回归与专业操作台可达；
- 覆盖 A02（原生续接变体）、A03/A05/A07/A15/A16/A17；A14 先验收兼容读取、能力不足时拒绝接手和已覆盖的单仓迁移，多仓成功迁移留到 M4。

### M3 · 会话内的多仓团队

- 单仓升级团队、稳定成员、确定性路由和显式定向派发；先按 §7.2.1 持久化真实计划依赖、校验授权并调度就绪集合；
- 按 §5.7 扩展 `ConversationProjection`/SSE 与协作投影，先跑通列表和节点检查器，再用同一数据实现星图、蜂群与历史回放。列表是开发顺序，不是团队发布终点；
- 团队会话实现 `对话｜协作` 一级切换、协作脉搏、`星图｜蜂群｜列表` 三镜头、节点检查器和唯一共享输入区；单仓不显示协作入口，窄屏/读屏可用列表等价访问；
- 浏览节点只更新检查器。`追问成员` 在本地准备有来源的草稿，`查看证据` 与 `定位到会话` 只读；明确提交追问或请求调整方案才发送命令。历史回放不能触发操作；
- 主对话写结论，协作工作面呈现真实关系与流动；调查、计划、协作事项、决策、接管和交付全部回到同一会话的持久记录；
- 定向请求不因协调员忙而 409；普通 @ 与派发回执不会混淆；
- A09 签收闭环已在 M4 落地；V5 自动协调闭环（自动选仓/排除理由、逐仓只读调查、方案/显式授权衔接、失败单作业重试、重启不重放、顺序等待、未授权方案替代、取消/撤回/改派收口）已实现；真实 DSH（经 `dsh-tui 0.20.2`）三仓 V5 全链路（自动协调、授权写入、契约核对、联调、签收、重启恢复）及 headed Chrome 实机全链路已实测通过，证据见 `docs/v5-audit/real-dsh/report.json` 与 `docs/v5-audit/real-dsh-browser/report.json`；真实 OpenCode V5 全链路仍未实测。

### M4 · 高可用与修订闭环

- 联调 attempt 持久化、lease/fencing、最新 attempt 门禁；
- 无效进展超时、崩溃后 `recovery_state` 为 `interrupted` 或 `unknown`、带 revision CAS 的多次人工核对、队列跨重启恢复；
- 将 A10 的返工隔离、只重做责任仓、原角色复验纳入故障注入和 fencing 回归；
- 签收后新修订 `continue_revision` 与旧证据冻结；
- 完成 A09 的签收闭环、A11–A13 的故障注入与真实引擎验证，再按 A14 开放符合条件的团队接手。

**实现状态（2026-12-21）**：上述联调、恢复、签收、返工、后续修订、人工接管、四类待决策、失败作业重试与只读回放均已落地，由 `backend/test/m4-collaboration.test.ts` 与 `tests/e2e/v5-m4-ui.mjs` 覆盖；V5 自动协调闭环已由 `backend/test/auto-coordinator.test.ts`（9 项）与前端模型测试覆盖，并由真实 DSH 服务/Chrome 链路端到端验证。真实引擎已复验 PI 1.8.0 的 A01/A02/A04/A06、DSH 0.3.0-rc.3（经 `dsh-tui 0.20.2` 透传）的 V5 全链路（自动协调选仓、逐仓只读调查、A01/A02、三仓方案/授权、双仓真实写入、PAY 只读契约核对、联调、签收与重启恢复）、headed Chrome 实机全链路、三引擎 smoke 与本机单服务 UI 走查（空状态注册、单仓调查、原生追问、重启恢复、双仓只读方案/协作镜头）。OpenCode 的 V5 全链路与真实引擎附件解析尚未实测。非终态多仓旧任务接手仍按 A14 fail-closed。

### M5 · 统一与收敛

- 旧入口按使用数据收敛，不删除历史能力；
- 性能、可访问性、英文、浅/深色和长会话验收；
- 文档、迁移说明、升级备份与运维说明；
- 移除被新入口完全替代的重复状态和代码，不以兼容之名长期维护两套授权/执行逻辑。

## 11. 从当前仓库继续开发

当前入口：`backend/src/work-conversation/service.ts`、`backend/src/work-conversation/collaboration-store.ts`、`backend/src/types/work-conversation.ts`、`backend/src/routes/conversations.ts`、`frontend/src/features/conversations/ConversationPage.tsx`、`frontend/src/features/conversations/CollaborationWorkspace.tsx`。先读 [docs/V5_HANDOVER.md](docs/V5_HANDOVER.md) §6 与 §7。当前 schema v29，M1–M4 已落地：宿主队列、PI 路径、多仓依赖调度与契约闭环、上下文冻结、只读审计、团队协作三镜头、联调 attempt/重跑、交付签收/返工/继续修订、人工接管与项目说明、四类待决策、失败作业重试、精确/部分/越界只读回放、首句附件与输入区附件、Diff 行追问，以及 V5 自动协调闭环（自动选仓与排除理由、逐仓只读调查、方案/显式授权、失败单作业重试、重启不重放、容量回队、顺序等待、未授权方案替代与取消收口）。不要另起一套会话、任务或调度器。

验证基线（2026-12-21 本机实测）：

- `npm --prefix backend test`：**275/275** 通过（525.35s）；`npm --prefix backend run test:v5`：**40/40** 通过（113.6s）；`npm --prefix frontend test`：**54/54** 通过；`typecheck`、`lint`、`npm run build` 通过；
- 浏览器 E2E（Chrome + fixture 引擎）：`npm run test:v5-ui`、`npm run test:v5-collab-ui`、`npm run test:v5-m4-ui` 全部通过；
- 真实引擎：`RELAY_REAL_ENGINES=1 npm run test:v5-real-pi` 通过（PI 1.8.0，A01/A02/A04/A06，源仓干净）；`RELAY_REAL_ENGINES=1 npm run test:v5-real-dsh` 通过（经 `dsh-tui 0.20.2` 透传 DSH 0.3.0-rc.3：9 个真实 attempt，自动选仓/三仓逐仓只读调查、A01 34.5s / A02 13.2s 原生续接、方案 `PLN-KB9C3U`/授权 `AUT-7T879Q`、ORDERS `ATT-TFUWMG`+WEB `ATT-7T7JF4` 真实提交与测试、PAY `ATT-RQRWHD` 只读契约核对、联调 `JTA-RWDY99` 7/7、交付 `DLV-KM5FJH` 签收、重启恢复、源仓干净；19 次调用中 10 次运行，8 次只读、2 次 `danger-full-access` 授权写且未设置 `DSH_PERMISSION_MODE`；报告 `docs/v5-audit/real-dsh/report.json`）；`RELAY_REAL_ENGINES=1 PLAYWRIGHT_CHANNEL=chrome npm run test:v5-real-dsh-browser` 通过（headed Chrome `159.0.8154.108`，从首页勾选三仓到自动协调、显式点击授权、真实双仓写入、联调 `JTA-R8W931` 7/7、交付 `DLV-JDP7VE` 签收与重启恢复；`pageErrors=[]`，9 张截图与报告在 `docs/v5-audit/real-dsh-browser/`）；`npm run test:real-engines` 通过（PI/DSH/OpenCode 真实 smoke，旧执行路径）；本机单服务 + Chrome + 真实 PI 1.8.0 实机走查通过（空状态注册、单仓调查 16.9s、原生追问 9.9s、重启恢复、双仓只读方案 37.9s 与星图/蜂群/列表，源仓干净、`pageerror=0`）；真实 PI+DSH 的 V4 多仓/托管报告见 `docs/v4-audit/`。

下一步按风险排序：

1. **真实 OpenCode 的 V5 全链路与真实引擎附件。** DSH 0.3.0-rc.3 经 `dsh-tui` 的 V5 全链路（含只读审计、授权写入、契约核对、联调与签收）已通过；OpenCode 仍需用真实 CLI 跑通 V5 单仓调查、方案、授权、只读审计与原生续接，并验证三引擎真实附件解析（未实测前保持 `unverified`，不得用 fixture 结果替代）。
2. **混合引擎多仓修订闭环。** DSH 三仓授权写入/契约/联调/签收已实测通过；继续用真实 PI + DSH 混合跑通返工隔离、继续修订、中断恢复与旧尝试隔离（当前这些分支由确定性 fixture 覆盖）。
3. **规模与可访问性。** 完成 12 仓、1366×768、200% 缩放、读屏器、浅/深色与英文走查；当前 760px 响应式与双仓星图/蜂群/列表已由 E2E 覆盖。
4. **开放多仓旧任务接手（按 A14）。** 先补团队迁移、暂缓迁移、旧证据冻结与失败回滚测试，再移除 `legacyClaimCapabilities` 中的 `team_claim` 门禁；未完成前继续保留原流程入口。
5. **M5 收敛。** 清理被 V5 替代的重复旧状态与入口，保留历史数据只读兼容。

## 12. 默认决策与待验证项

以下默认决策已确定，开发不需要再次询问：

- 产品根聚合是独立 `WorkConversation`；Mission/Thread/Run 保留为工作回合与调度事实，`run_attempts` 是不可变执行尝试账本。
- 单仓默认，不强制空间；团队是多仓需求出现后的会话能力。
- 默认进入调查/方案，不直接写；显式授权计划后才允许写入。
- DSH 授权写默认传最高权限 `--permission-mode danger-full-access`（所有平台一致，可由 `DSH_PERMISSION_MODE` 覆盖）；只读回合始终显式 `--permission-mode read-only --approval-policy never`，真实 V5 服务与 headed Chrome 链路均已验证。
- 忙时默认“本轮结束后”；即时插话是能力增强，不是基础队列的前提。
- `@` 本身是引用；定向派发需明确收件人/动作并产生独立回执。
- “停止本轮”先暂缓后停止精确目标尝试，不自动恢复调度；“暂缓后续”“恢复调度”“取消会话”各自独立，均有持久回执。
- `owner=v5` 的工作回合只由 `conversation_dispatch_controls` 管暂缓；旧 Mission 才读取 `mission_decisions` 暂缓，切换时原子迁移，不双写。
- 签收后继续修改创建新交付修订，不覆盖旧证据。
- 进入 `handing_off` 或可能产生副作用的未知结果不自动重放；人工核对后旧事实仍保留，写入只能按当前计划显式新建尝试。
- 同一输入 `clientId` 只负责找回原回执；未知或失败后的重试总是新输入并用 `retryOf` 关联。

需要通过 spike 或实测填入 descriptor，不阻塞基础开发的事项：

- PI RPC 在 Windows 中文输入法组词与中断时的边界（原生会话续接与停止已由真实 PI A02/A06 验证）；
- DSH ACP/SDK 是否能提供可信的原生 steer 与中断确认，以及 rc.3/rc.4 的差异（V5 headless 透传下的只读、原生续接、授权写入与签收已由真实 E2E 验证）；
- OpenCode 当前版本是否提供可核对“已采用”的插话信号；
- 各引擎只读限制对不同工具/MCP/网络外溢的真实覆盖范围；
- 图片与附件输入在三个引擎、“本轮结束后”与插话中的精确格式、大小和续接语义；当前 UI 已支持上传/预览/移除，文本附件会内联到提示词，但真实引擎解析能力仍为 `unverified`。

在这些项验证前，规格要求的相应能力字段只能为 `unverified`，明确不支持的写 `unsupported`；不能因第三方文档或另一协议存在而提前标记 `supported`。
