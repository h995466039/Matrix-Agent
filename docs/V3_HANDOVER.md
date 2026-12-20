# MatrixRelay V3 交接记录（2026-12-19）

本文对应根目录 [V3 规格](../spec.v3.md) 的 W0–W6 工作包，记录本轮实现范围、修改入口、可复现验证和尚未验证的边界。规格是产品目标，本记录只陈述可核查的代码与测试事实；模拟夹具通过不等于真实引擎已验证。

## 0. 总体状态

- 数据库 schema 升至 **v23**（`backend/src/migrations.ts`）：v22 增加 `project_takeovers`；v23 为 `case_events` 增加专项证据列。
- 本轮新增/补齐：项目接管闭环、协调员上下文覆盖与写入重试、离线档案交付内容、回放隔离、原始验收条件矩阵、硬依赖专项证据、三仓联调门禁、项目关系投影、托管任务持久化回放。
- 既有模块保留：统一调度器、写锁、工作树、终结账本、蓝图/提案、计划确认、交付证据、审批与联调；没有建立第二套调度系统。

## 1. 工作包交接

### W0 · 恢复工程基线（接管）

- 迁移：`migrateTakeovers` 注册为 v22（`project_takeovers`、活动唯一索引、任务终结触发器）。
- 后端：
  - `readManagedSession` 返回 `takeovers`；`submitManagedCommand` 显式分流 `takeover / project_note / handback`，`authorize` 分支不再读取其它命令的 `digest`。
  - `takenOver` 接入 `run-manager.createRun`（拒绝新回合）、`tryStart`/`cockpit-gates.dispatchBlocker`（排队回合在实际获槽前重新检查接管，新增 gate `takeover`）、`cockpit.ts` 投影、`collaboration/plans.ts`（步骤跳过与 `createTurn` 拒绝）、`analysis.maybeDispatchReply`、`verification` 缺失验证派发与 `finalizeVerification`、`turns.maybeScheduleCrossReview`。
  - 取消/完成由触发器结束接管；取消后旧页面提交 `handback/project_note` 返回 409。
- 前端：
  - 参与项目卡片显示执行者、已运行/排队回合、关联依赖、等待原因、接管状态（期间变化、剩余阻塞）；提供「接管此项目」/「交还协调员」。
  - 接管期间唯一主输入框切换为「给 {项目} 的公开说明」，向协调员提问入口不可同时提交；草稿键不含令牌。
  - 交付报告显示原始验收条件逐项结论。
- 测试：`backend/test/takeover.test.ts`（v21→最新幂等迁移、并发接管、令牌不落入记录、排队回合获槽重查、运行中回合不被停止、阻塞时交还「尚未续派」、取消使令牌失效）；`frontend/test/managed-session.test.mjs` 接管命令校验；浏览器验收 `tests/ui/warroom.mjs` 新增 `takeover-handback`（见 §3）。

### W1 · 会话与恢复

- 协调员上下文（`backend/src/coordinator-runtime/protocol.ts`）：
  - 以预算选择事实：未决提问/升级/审批、阻塞阶段和新范围缺口优先保留，其余按最近顺序填充（28 条上限）。
  - 返回 `coverage { throughSeq,total,included,omitted,pinned,partial,coveredFromSeq,coveredToSeq,earliestSeq,latestSeq }`，说明裁剪不得声称「没有风险」；引用必须在本次 `facts` 内。
  - 新增缺口摘要：`gaps.pendingCases / pendingDecisions / stepsNotAccepted / requirementGaps / waitingProjects` 与 `request { goalRevision, planRevision, inputSeq, allowedActions }` 元数据（仍为 PM/1 严格 JSON，不向 PM/1 加新字段）。
- 短时写入失败：`coordinator-runtime/runtime.ts` 模型调用完成后对「入库同一份已验证结果」重试保存，不重复调用模型；临时写入失败期间作业保持 `running`，关闭时最后重试；路由恢复遵守调度暂缓并复用已保存的路由结果。
- 离线档案（`backend/src/archive/mission.ts`）：`DELIVERY.md` 增加交付修订、最近协调员报告、最近人工决定、原始验收条件覆盖、按步骤验收矩阵与产物校验和；`artifacts.json` 带 `deliveryRevision`；托管任务同时生成 `COORDINATOR.md` / `COLLABORATION.md`。
- 回放与长历史：`backend/test/replay.test.ts` 验证 `at` 之后的新答复/产物/签收不会出现在历史投影；`backend/test/conversation-pagination.test.ts` 验证一万条记录按索引分页无缺口；新增 `npm run benchmark:conversation`。

### W2 · 协调员负责与边界

- 路由严格校验保留并补测：空候选、重复项目、越界项目、多余字段均不派发（`frontend?` 否，`backend/test/coordinator-context.test.ts`）。
- 协调员上下文新增目标/计划修订元数据、等待项目和验收缺口，使汇报可解释每个项目为何等待以及哪些原始条件尚未覆盖。
- 普通追问中的「可以 / 继续 / 好的」不产生授权记录或工作回合（`backend/test/managed-coordinator.test.ts`）。
- 新增 PM/2 目标行动协议的**建议态**校验模块 `backend/src/coordinator-runtime/actions.ts` 与测试 `backend/test/coordinator-actions.test.ts`：校验版本/任务/输入水位/目标与计划修订/允许行动清单/证据引用，生成 `proposed` 提议和 `commandId`，支持与确定性调度结果对照及 `proposed → refused/accepted → dispatched → observed/failed/unknown` 状态流转。**边界**：该模块本轮仅用于建议与对照，尚未接入模型调用或执行任何真实动作。

### W3 · 协作事项与专项证据

- 迁移 v23：`case_events` 新增 `consumer_step_id`、`check_id`、`contract_revision`。
- `OutboxDocument.caseConfirm` 与解析器支持上述可选字段；硬依赖（`blocking`）确认必须满足：
  - 已有答复/决定记录，且存在发起方在消费步骤尝试内读取该事项的 `case_context` 回执；
  - `consumerStepId` 属于本事项关联步骤及发起项目；
  - `checkId` 是该消费步骤的必需验收检查项且未失败；
  - 若存在接口契约依赖，`contractRevision` 必须匹配该依赖版本；
  - `evidenceRefs` 必须是当前运行/尝试内可核实的产物或通过测试的 `run:…`。
- `listCollaborationCases` 暴露专项证据字段；`ManagedCases` 展示来源与事项历史。决策合并、预算拒绝、重复轮次上报等既有行为保持。

### W4 · 目标级交付

- 原始验收条件矩阵（`backend/src/delivery/requirements.ts`）：
  - 来源：蓝图 `brief.acceptance`，或托管任务描述里的显式 `验收条件：…` / `验收标准：…` / `Acceptance: …`（分号或下列表分隔）。
  - 每项列出 `workPackageIds / projectCodes / stepIds / runs(含尝试) / checks / conclusion(passed|failed|unverified|waived) / reason / waiver`；未拆分为步骤的条件保持「未验证」并阻止签收。
  - `managedDeliveryGate` 把未覆盖/未通过条件写入禁用原因；报告通过同一逻辑生成，口头或文字上的「步骤都绿了」不能替代目标核对。
- 三仓联调：新增失败与通过两条三仓验收测试，覆盖必需联调未运行、失败报告阻止签收，以及重新通过并刷新协调员报告后才可签收。
- 已签收仍只记录决定，不合并；旧修订/旧动作仍返回 409。

### W5 · 控制室交互

- 参与项目处新增「项目关系」列表：基于真实计划依赖、调度边、接口契约、已确认关系、事项发送/答复和项目消息投影，显示方向、类型、来源、时间、状态（待确认/已确认/等待/冲突/历史）及证据，排除未选项目；历史关系不做循环动画。
- 托管任务任务页的历史回放改走持久化回放 API（`MissionReplayPanel`），不再依赖浏览器内存时间戳重建；回放为只读、不渲染操作输入框，退出回到当前任务。
- 交付报告界面展示原始验收条件逐项结论、关联项目/工作包、运行尝试、原因与豁免决定。
- 移动端（390px）主会话、接管输入框、关系列表采用容器查询/换行布局；`tests/ui/warroom.mjs` 的托管流程继续在 390px 检查横向溢出。

### W6 · 迁移、验证与发布边界

- 迁移：`SCHEMA_VERSION = 23`，新增列使用幂等 `addColumn`；v1、v17、v21 重放与重复启动测试通过。
- 文档：更新 [README](../README.md) V3 功能、命令、环境变量与升级说明；本文件记录交接与证据。
- 测试与基准证据见下节。

## 2. 本轮执行过的验证

| 验证 | 结果 | 备注 |
|---|---|---|
| `npm run typecheck` | 通过 | 后端 `tsc --noEmit`、前端 `tsc -b` |
| `npm --prefix backend run typecheck` | 通过 | 本轮新增/修改后端类型检查 |
| `npm --prefix frontend run typecheck` | 通过 | 含接管、关系、回放、交付界面 |
| `npm --prefix frontend test` | 28/28 通过 | 新增 takeover 命令与项目关系投影断言 |
| `npm --prefix frontend run lint` | 0 warnings / 0 errors | 同时去掉 `managedRelations.ts` 原有排序告警 |
| `backend/test/coordinator-context.test.ts` | 3/3 通过 | 旧未决阻断保留、覆盖统计、路由严格校验 |
| `backend/test/coordinator-actions.test.ts` | 2/2 通过 | PM/2 建议协议校验与状态机 |
| `backend/test/takeover.test.ts` | 5/5 通过 | 模拟仓库与夹具 CLI |
| `backend/test/replay.test.ts` | 2/2 通过 | 历史隔离 |
| `backend/test/conversation-pagination.test.ts` | 1/1 通过 | 10,002 条记录、167 页 |
| `backend/test/conversation-archive.test.ts` | 6/6 通过 | 托管档案修订/报告/条件覆盖/校验和 |
| `backend/test/collaboration-broker.test.ts` | 9/9 通过 | 硬依赖专项证据及既有协作流程 |
| `backend/test/managed-coordinator.test.ts` | 8/8 通过 | 含短时写入失败不重调模型、对话不授权 |
| `backend/test/managed-delivery.test.ts` | 7/7 通过 | 含原始条件覆盖与三仓联调通过/失败 |
| `npm run build` | 通过 | 后端构建 + 前端 Vite 构建 |
| `npm run benchmark:conversation` | 通过（预算 P95 ≤150ms） | 见下表 |
| `npm run benchmark:cockpit`（D10） | 通过：暖启动 P95 234.3ms / 2000ms；缓存切换 61.3ms / 150ms；事件至界面 632.1ms / 1000ms | 30 组，Chrome 158，1440×900 |
| Playwright 聚焦验收 | 通过 | `managed-coordinator|live-collaboration|shared-repo-contention`；`managed-coordinator` 增加接管/交还、只读回放步骤后单独复跑通过 |
| `git -c core.safecrlf=false diff --check` | 通过 | 无空白错误 |
| `npm test` | 通过：后端 208/208、前端 28/28、类型检查与 lint 通过 | 后端约 390s，前端测试约 0.2s，lint 0 warnings |

### 长会话分页基准（`npm run benchmark:conversation`）

环境：Windows `win32 x64 10.0.26300`，Node `v25.8.0`，10,002 条公开记录，167 页，30 组样本：

| 指标 | P95 | 最大 |
|---|---|---|
| 最新页（60 条） | 0.67 ms | 1.20 ms |
| 中间页（60 条） | 1.12 ms | 1.47 ms |
| 从尾部向前翻完全部 167 页 | 109.57 ms | 112.17 ms |

D10 驾驶舱基准环境：Windows `win32 x64 10.0.26300`，Node `v25.8.0`，Chromium `158.0.8127.109`，Intel Core i5-10600KF / 32 GiB，1440×900，20 空间 / 200 在途回合 / 1,000 条历史，30 组样本；暖启动、已缓存回合切换与事件至界面 P95 均低于 V3 预算。

## 3. 浏览器验收记录

- 命令：`PLAYWRIGHT_MODULE=frontend/node_modules/playwright PLAYWRIGHT_CHANNEL=chrome node tests/ui/run-all.mjs --ui-only --filter 'managed-coordinator|live-collaboration|shared-repo-contention'`
- 结果：`SUMMARY api 0 passed, 0 failed · ui 3 passed, 0 failed`（20 个步骤，Chrome，`reducedMotion: reduce`）。
- 补充：在 `tests/ui/warroom.mjs` 的 `managed-coordinator` 中加入 `takeover-handback` 与 `read-only-replay` 步骤并重新构建后单独复跑：`SUMMARY api 0 passed, 0 failed · ui 1 passed, 0 failed`。
- 覆盖：托管选仓/追问/授权/签收/空间只读问答、项目接管与公开说明与交还、会话记录只读回放、实时协作、共享仓库争用与解锁申请。

## 4. 明确未验证或未接入的边界

- **真实 PI / DSH / OpenCode 引擎**：本轮所有自动化均使用本地 fake CLI 夹具和隔离临时仓库/数据库；未使用真实模型密钥或真实用户仓库运行。按规格要求，真实引擎的公开输出、终结、上下文恢复、交付与平台隔离仍需单独验收，不能以夹具通过代替。
- **PM/2 行动协议执行**：`actions.ts` 只实现建议校验、对照与状态机，未接入真实模型调用与自动执行；当前调度仍以 PM/1 + 确定性命令为准。
- **目标修订命令**：托管任务的目标/验收条件在当前实现中通过任务描述（含显式验收条件）与授权摘要绑定；没有新增独立改目标 API，超出授权范围的变更仍须重新确认计划/授权。
- **UI 全量浏览器套件**：仅运行上述聚焦子集；未逐条运行 `tests/ui` 其余用例与真机输入法、读屏器测试。
- **真实跨人/跨机部署**：仍为单机、单写入控制平面；未验证多实例部署或网络分区。
