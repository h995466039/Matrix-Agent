# MatrixRelay 多 Agent / 多项目协作驾驶舱演进蓝图

> 状态：规划基线（2026-12-14）  
> 适用范围：后端事实模型、调度投影、前端工作台、单任务作战室、后续团队治理

## 0. 这份文档解决什么问题

MatrixRelay 已经具备相当完整的单任务协作能力：任务分析、仓库线程、跨仓交接、契约、验证、人工决策、产物和回放都已存在。当前的主要问题不是“缺少另一张图”，而是全局层仍以任务目录和关系拓扑为主，缺少值班和交接所需的统一事实。

本蓝图把后续开发目标定义为：

> **以资源、门槛、参与者、因果链和决策为中心的持续运行控制塔。**

跨任务全量投影应先建立后端事实契约；已有字段足以修复的误报不必等待新接口。前端改造顺序以[驾驶舱实际使用审视](COCKPIT_USAGE_AUDIT.md)和其中的复现场景为准。

相关基线：

- [当前差距审计](COCKPIT_GAPS.md)
- [驾驶舱审视与验收记录](COCKPIT_REVIEW.md)
- [协作星图与现有能力](COLLABORATION_NEXUS.md)
- [后端功能与接口设计](BACKEND_DESIGN.md)
- [架构边界与扩展点](ARCHITECTURE.md)

---

## 1. 当前定位与成熟度

### 1.1 当前产品的准确定位

当前系统更准确地说是：

```text
单任务协作作战室
+ 多空间任务目录
+ Space / Mission / Repository 关系图
+ 本机单操作者调度控制面
```

它还不是：

```text
多 Agent 运行控制塔
+ 跨任务资源调度台
+ 可解释的阻塞因果图
+ 面向值班交接的事故队列
+ 团队级权限与审计系统
```

### 1.2 粗略成熟度

| 能力 | 当前判断 | 说明 |
|---|---:|---|
| 单任务作战室 | 4 / 5 | 协作现场、计划、验证、交付和回放较完整 |
| 多仓任务协作 | 3.5 / 5 | 仓库线程、交接、契约和联调已有闭环 |
| 全局态势 | 2 / 5 | 能看任务和空间，不能完整看资源占用和所有未结束运行 |
| 阻塞因果解释 | 1.5 / 5 | 单任务关系较强，跨任务资源与门槛没有统一表达 |
| Agent 可见性 | 1 / 5 | 主要是默认档案和仓库头像，没有参与者/会话/委派视角 |
| 告警处置 | 2 / 5 | 有线程健康提醒，但不是按根因聚合的事故队列 |
| 深链与全局操作 | 1.5 / 5 | 大多只能进入任务，不能直接定位运行、线程、消息和决策 |
| 团队治理 | 1 / 5 | 单机单操作者 + 可选 Bearer Token，不是多人协作服务 |

### 1.3 三个中心需要迁移

当前系统的三个中心仍然错位：

1. 以 `Mission` 为中心，而不是以“工作项 + 参与者 + 资源” 为中心；
2. 以 `Run.state` 为中心，而不是以“资源 + 门槛 + 租约” 为中心；
3. 以拓扑关系图为中心，而不是以“阻塞因果 + 决策链” 为中心。

因此首页目前适合导航，不适合值班交接。

---

## 2. 必须新增或优化的能力

### P0：先让系统诚实地解释当前调度

#### P0-1 统一全局运行投影

新增只读的 `CockpitSnapshot`，覆盖所有未结束运行，并按 `runId`、`projectId`、`missionId`、`spaceId` 保留唯一身份。

必须解决：

- 不再依赖最近 120 条运行；
- 不再在首页用 `runs.find()` 取第一条；
- 不再在空间全景每仓只保留一条运行；
- 不再让不同页面各自定义“活跃”；
- 每个条目都能定位到具体任务、仓库、线程和运行。

区分实际运行与其他在途状态，按回合而非任务阶段分列：

```text
running      正在占用引擎槽位并执行
queued       已进入调度队列但尚未占用执行槽位
waiting      已创建但等待回复/依赖/审批
paused       已暂停或等待恢复
blocked      已被明确阻断，不会自动前进
terminal     passed / completed / failed / canceled
```

`activeRuns` 不应再作为用户可见的唯一状态字段；如保留，只能作为内部兼容字段。

#### P0-2 结构化调度门槛

调度器当前已经知道很多阻塞原因，但主要写入字符串字段。后续必须把每次判定转换成结构化 `GateResult`，前端不得解析 `currentActivity` 或 `blockedReason` 文案来猜原因。

建议的事实契约：

```ts
export type Gate =
  | { kind: 'capacity'; harness: Harness; used: number; limit: number }
  | { kind: 'writer_lock'; projectId: string; holderRunId: string }
  | { kind: 'upstream'; edgeId: string; fromRunId?: string }
  | { kind: 'step_dependency'; stepId: string; waitingFor: string[] }
  | { kind: 'approval'; approvalId: string }
  | { kind: 'question'; messageId: string }
  | { kind: 'dispatch_hold'; holdId: string }
  | { kind: 'engine_disabled'; harness: Harness }
  | { kind: 'unknown'; detail: string }

export interface GateResult {
  state: 'open' | 'waiting' | 'blocked'
  gate?: Gate
  checkedAt: string
  hard: boolean
  evidence?: string[]
}
```

每个门槛还应提供等待起点、队列位置、责任对象和下一动作。

#### P0-3 资源占用和争用视图

首页必须一等展示：

- 引擎槽位：使用数、上限、队列数、占用运行；
- 仓库写锁：持有运行、持有任务、持有时长、等待运行；
- 上游门禁：未满足的边、上游运行或交接物；
- 审批和人工问题：责任人、等待时长、影响运行；
- 调度暂缓：暂停范围、创建者、恢复动作。

每个资源条目都要能钻取到具体 `mission/run/thread/message/decision`，而不是只显示“写锁”或“排队”。

#### P0-4 按根因聚合的事故队列

将 `OperationsWatch` 从线程健康列表升级为事故队列。一个根因可以影响多个任务和运行，例如：

```text
API 仓库写锁争用
影响：2 个任务 / 3 个排队运行
持有者：MSN-12 / RUN-88
等待最久：18 分钟
类型：调度器确认的硬阻塞
动作：查看持有者、发送引导、取消、释放锁
```

事故至少包含：

- `incidentId`、根因类型、严重度、首次发生和最近更新时间；
- 受影响的任务、运行、仓库、Agent；
- 硬阻塞或推测影响；
- 当前责任人或待处理动作；
- 可执行动作和动作后的预期影响；
- 是否已确认、忽略、解决及审计记录。

#### P0-5 全局与任务两个逻辑事件范围

现有全局 SSE 可继续复用，先区分投影的范围、游标和刷新策略，不要求浏览器建立两条连接：

```text
全局空间事件流：锁、容量、审批、待办、Agent presence、任务状态
当前任务事件流：消息、回合、步骤、产物、接口、验证
```

事件流必须支持：

- 空间或项目范围；
- `Last-Event-ID` 增量恢复；
- 快照版本或事件游标；
- 最后更新时间；
- 断线、重连和数据过期提示；
- 没有活跃运行时仍能更新待办和审批。

---

### P1：让多 Agent 成为真实的一等对象

#### P1-1 拆分 Agent 四层模型

当前 `CustomAgent`、线程和运行之间的关系不足以表达真实团队。建议拆分：

```text
AgentProfile       全局能力档案、模型、策略、标签
MissionParticipant 某任务中的角色、权限、责任范围
AgentSession       某次持续协作会话、心跳、上下文
Invocation         一次实际引擎调用、成本、工具、输入输出
```

补充字段：

- `role`：coordinator / implementer / reviewer / verifier / researcher；
- `owner` 或 `assignee`：步骤和交付物负责人；
- `delegatedBy`、`delegatedTo`：委派链；
- `scope`：允许访问的仓库、目录、动作；
- `presence`：online / running / idle / waiting / offline；
- `heartbeatAt`、`currentRunId`、`currentTool`；
- `handoffArtifactId`、`lastOutcome`；
- token、时长、失败率和预算消耗。

#### P1-2 允许审查者与被审查者分离

审查者必须是独立参与者，而不是同一线程换一个 harness。步骤需要具备明确 owner 和角色；自动审查、人工复核和验证回合要能分别追踪。

#### P1-3 读写租约

当前所有非 `answer` 回合都可能申请仓库写锁，导致分析、对齐、审查和验证被写者串行阻塞。建议演进为：

```text
work      → write lease
analysis  → read lease
align     → read lease
review    → read lease
verify    → read lease
answer    → no lease
```

只读租约基于不可变 `baseCommit`，允许多读者并行；写租约仍然保持单写者安全。

---

### P1：从关系图升级为统一因果图

统一表达以下关系：

- 任务步骤依赖；
- 线程和交接边；
- 接口契约；
- 共享仓库；
- 引擎容量；
- 写锁和读租约；
- 审批、人工问题和调度暂缓；
- 方向变更和验证失效；
- 跨任务影响。

每条边明确标记：

```text
hard block       调度器确认，不满足就不能启动
soft impact      分析器或 Agent 推测，需要人工确认
evidence link    证据关联，不构成门禁
history link     历史关系，不影响当前调度
```

解决一个节点后，图上要能预览：

- 哪些运行可以继续；
- 哪些任务仍被其他门槛阻塞；
- 哪些证据需要重新验证；
- 哪些下游接口会失效；
- 哪个 Agent 会接手下一步。

---

### P1：统一待办、深链和全局动作

全局工作台按对象分区，不直接把所有信号相加：

- 待人处理：审批、人工升级、未被升级覆盖的人工决策、待确认交付；
- 仓库协作：仓库间待答、方向回执、交接，不默认要求人处理；
- 运行与风险：失败运行、过期证据、写锁争用、调度暂缓、预算或心跳提醒。正常短队列只展示等待，明确需要人决策时再关联相应待办。

每个待办必须能深链到：

```text
/cockpit?incident=...
/spaces/:spaceId/missions/:missionId/runs/:runId
/missions/:missionId?thread=:threadId&message=:messageId&decision=:decisionId
```

全局层提供查看持有回合、定位原问题和预览影响的入口。代答、裁决、引导、暂缓、恢复、首次开工是不同意图；提交前展示目标，提交后核实结果。批准、驳回、重试、强制解锁不统称为低风险动作，保留相应权限、确认和审批。特别是强制解锁申请可能先停止持锁回合；返回 `approvalCreated` 时提示待审批，不宣称已释放。

---

### P2：团队治理与规模化

如果目标从“本机单人工作台”升级为团队共享控制塔，还需要：

- 用户、团队、角色和空间 / 项目 ACL；
- 短时作用域 Token，避免工作树携带主控制面 Token；
- actor / agent / participant / session / decision / action 完整审计；
- 保存视图、订阅和告警通知；
- 增量快照、虚拟化列表和长历史分片；
- 多实例事件总线和外部数据库迁移路径。

这部分不应和 P0 调度事实混在同一个 PR 中。

---

## 3. 后端事实契约建议

### 3.1 `CockpitSnapshot`

建议新增只读接口：

```text
GET /api/v1/cockpit
GET /api/v1/cockpit?spaceId=...&projectId=...&state=...
```

返回结构示意：

```ts
export interface CockpitRun {
  runId: string
  missionId: string
  missionCode: string
  missionName: string
  spaceId?: string
  projectId: string
  projectCode: string
  threadId?: string
  agentId?: string
  turnKind?: TurnKind
  state: RunState
  gate?: GateResult
  queuedSince?: string
  queuePosition?: number
  waitSeconds: number
  lease?: {
    mode: 'read' | 'write'
    resourceId: string
    since: string
    heartbeatAt?: string
  }
  nextAction?: {
    kind: 'approve' | 'answer' | 'guide' | 'retry' | 'unlock' | 'resume'
    refId: string
  }
  updatedAt: string
}

export interface CockpitResource {
  id: string
  kind: 'engine' | 'writer_lock' | 'read_lease' | 'dependency' | 'approval'
  label: string
  used?: number
  limit?: number
  holderRunIds: string[]
  waitingRunIds: string[]
  affectedMissionIds: string[]
  updatedAt: string
}

export interface CockpitIncident {
  id: string
  kind: string
  severity: 'info' | 'warning' | 'critical'
  hard: boolean
  title: string
  detail: string
  firstSeenAt: string
  updatedAt: string
  runIds: string[]
  missionIds: string[]
  projectIds: string[]
  agentIds: string[]
  nextActions: Array<{ kind: string; refId?: string }>
}

export interface CockpitSnapshot {
  version: string
  generatedAt: string
  cursor?: number
  summary: {
    running: number
    queued: number
    waiting: number
    paused: number
    blocked: number
    pendingActions: number
    incidents: number
  }
  runs: CockpitRun[]
  resources: CockpitResource[]
  incidents: CockpitIncident[]
  agents: Array<{
    id: string
    name: string
    presence: string
    activeRunIds: string[]
    queuedRunIds: string[]
    repoIds: string[]
    lastActivityAt?: string
  }>
  activity: TickerEvent[]
}
```

### 3.2 调度事实持久化

建议新增：

```text
scheduler_decisions
  id, run_id, mission_id, project_id, harness
  checked_at, result, gate_kind, gate_json
  queue_position, waiting_since, actor, created_at

run_leases
  id, run_id, project_id, mode, base_commit
  acquired_at, heartbeat_at, released_at, release_reason
```

`tryStart` 应返回结构化结果，并把每次重要判定追加到 `scheduler_decisions`。UI 不应从日志或文案猜调度原因。

### 3.3 数据层不变量

- 所有非终态运行在 `CockpitSnapshot` 中可定位；
- 一个写租约最多对应一个项目和一个运行；
- 多个读租约可以共享同一不可变 commit；
- 每个 `Gate` 至少有一个可追溯证据或明确标记为 `unknown`；
- 结构化状态和现有展示文案可以并存，但文案不是事实源；
- 资源释放、门槛变化和动作结果都必须产生事件；
- 快照和 SSE 使用同一套状态投影，不能各自实现一套判断。

---

## 4. 前端是否需要优化：需要，而且应先优化信息架构

### 4.1 当前前端的主要问题

当前 UI 的问题不是“页面太少”，而是信息组织仍然围绕单任务：

- 首页首屏以品牌 Hero 和四个总数开场，异常和争用在下方；
- 任务中心只显示任务摘要，不显示完整未结束运行矩阵；
- 空间全景是 Space → Mission → Repository 拓扑，不是运行态势图；
- 节点详情通常只能进入任务，不能直接处置阻塞；
- `agents` 没有进入工作台全局视图；
- `ticker` 已在 bootstrap 返回，但首页没有变成活动流；
- 没有统一 URL 深链，刷新后上下文丢失；
- 多处组件自行 `find/filter` 推断当前运行，导致状态口径分裂。

### 4.2 建议的新首页结构

首页不应继续是“任务目录 + 全屏关系图弹窗”，而应改为持续存在的控制塔：

```text
┌──────────────────────────────────────────────────────────────┐
│ 运行中  排队  等待  阻塞  引擎槽位  写锁  Agent  待处理       │
├───────────────┬──────────────────────────┬───────────────────┤
│ 事故队列       │ 实时运行矩阵 / 因果图     │ 选中对象检查器    │
│ 按根因聚合     │ Space/Mission/Repo/Agent │ 事实 + 证据 + 动作│
│ 影响面/年龄    │ Gate/Lease/Dependency    │                  │
├───────────────┴──────────────────────────┴───────────────────┤
│ 全局活动时间线 / 交接摘要 / 重连与数据新鲜度                 │
└──────────────────────────────────────────────────────────────┘
```

### 4.3 组件重构边界

建议新增或拆分以下前端模块：

```text
frontend/src/state/cockpit.ts
  CockpitSnapshot 类型、过滤、排序、选中对象和游标归并

frontend/src/state/useCockpit.ts
  全局快照请求、空间事件流、重连、最后更新时间、过期状态

frontend/src/components/cockpit/CockpitHome.tsx
  首页布局和布局级快捷键

frontend/src/components/cockpit/CockpitSummaryBar.tsx
  running/queued/waiting/paused/blocked 与资源摘要

frontend/src/components/cockpit/IncidentQueue.tsx
  根因聚合、影响面、责任对象和动作

frontend/src/components/cockpit/RunMatrix.tsx
  可筛选、可排序、可虚拟化的运行矩阵

frontend/src/components/cockpit/ResourceInspector.tsx
  引擎槽位、写锁、租约、门禁和队列

frontend/src/components/cockpit/AgentPresence.tsx
  Agent 当前调用、任务、仓库、心跳和预算

frontend/src/components/cockpit/ActivityTimeline.tsx
  全局 ticker、状态变化、决策和交接摘要

frontend/src/components/cockpit/CausalGraph.tsx
  跨任务资源、门槛和影响链；不是 PortfolioGraph 的简单扩展
```

现有 `WarRoomCanvas`、`NexusGraph` 和 `CollaborationRoom` 继续负责单任务深度视图，不建议一次性重写。

### 4.4 前端行为要求

- 所有状态标签来自 `CockpitSnapshot`，组件不再自行定义“活跃”；
- 事故队列按根因合并，同一资源阻塞多个运行只显示一条主事故；
- 点击事故后右侧检查器显示持有者、证据、影响面和可执行动作；
- 动作执行后显示“预计影响”和实际解锁结果；
- 运行矩阵支持按空间、任务、仓库、Agent、引擎、状态、门槛筛选；
- 所有行可通过 URL 恢复；
- 断线时显示明确的 stale 状态，不继续假装实时；
- 低宽度设备优先显示事故列表和运行矩阵，图形视图降级为可读列表；
- 大数据量时使用虚拟化或分页，不把所有节点一次性渲染进 DOM；
- 支持 reduced motion，关键状态不能只靠颜色或粒子动画表达。

### 4.5 视觉优化方向

建议：

1. 空库保留引导，有任务时收起 `orbit-hero`，把首屏空间让给待人处理、资源和运行；
2. 保留星图作为“探索和解释视图”，不要让它承担主控制入口；
3. 用稳定的状态色和图标表示 running / queued / waiting / blocked / paused；
4. 将“影响任务数、等待时长、持有者、下一动作”作为节点主信息；
5. 为所有状态提供中英文文本，不使用纯装饰性 “active” 或 “live”；
6. 增加数据新鲜度、事件游标和断线标记；
7. 将“打开任务”降级为次级动作，把直接处置放到一级动作区；
8. 同一对象在首页、空间图和任务页使用相同颜色、标签和 URL 语义。

---

## 5. 分阶段开发路线

### 第一个垂直切片：调度事实，不改调度策略

目标：让现有调度器能够解释自己，而不是先改变并发策略。

交付：

1. `GateResult` 类型和结构化 gate 计算；
2. `scheduler_decisions` 表；
3. `CockpitSnapshot` 只读查询；
4. `GET /api/v1/cockpit` 及类型客户端；
5. 首页顶部摘要 + 基础运行矩阵 + 写锁/容量检查器；
6. 运行项点击定位到任务、线程和运行抽屉；
7. 同一资源多任务争用的后端和 UI 测试。

验收场景：

```text
3 个仓库、2 个任务
同一仓库发生写锁争用
一个任务等待上游交接
一个任务等待人工审批
```

必须满足：

- 所有未结束运行可见；
- `running/queued/waiting/paused/blocked` 清晰区分；
- 持锁者、队列位置、等待时长正确；
- 点击阻塞项可进入具体运行和门槛；
- 处理后自动反映解锁或继续等待原因；
- 不依赖最近 120 条运行或某个任务的第一条运行。

### P0.2：控制塔首页 v1

- 事故队列按根因聚合；
- 引擎槽位和写锁占用者可钻取；
- 全局事件流与当前任务事件流分离；
- 待办计数统一；
- 增加最后更新时间和 stale 状态；
- 支持低风险全局动作。

### P1.1：Agent 与租约

- AgentProfile / MissionParticipant / AgentSession / Invocation；
- 步骤 owner、审查者和委派链；
- read lease / write lease；
- Agent presence、预算和交还物；
- 空间图增加 Agent 节点和调用边。

### P1.2：统一因果和交接

- 跨任务接口、锁争用和影响链；
- hard block / soft impact 标注；
- 解决后的解锁影响预览；
- 交接摘要和“自上次查看以来”变化。

### P1.3：深链、批量和治理准备

- URL 状态恢复；
- 批量确认、暂停、重试和引导；
- 统一审计链；
- 预留空间 / 项目 ACL。

### P2：规模化与团队化

- 增量快照和长历史；
- 事件总线外置；
- 多实例部署；
- 用户、团队、权限、订阅和通知；
- 真实引擎小样本协议遵从性测试。

---

## 6. 验收指标

### 数据正确性

- 100% 未结束运行可从全局快照定位；
- 同一运行在首页、空间图和任务页状态一致；
- 资源占用者与数据库写锁 / 租约一致；
- 阻塞原因结构化率 100%，未知原因明确标记；
- 待办总数在全局、任务和仓库视图一致。

### 操作闭环

- 从事故进入具体运行不超过 2 次点击；
- 低风险事故可在全局直接处置；
- 每个动作显示成功、失败或仍被哪一道门槛阻塞；
- 处理后 2 秒内通过事件流或增量快照反映状态变化。

### 实时性与韧性

- 断线后可以使用 `Last-Event-ID` 恢复；
- 无活跃运行时，审批、待答复、锁和 Agent 状态仍能更新；
- 数据超过约定新鲜度后显式显示 stale；
- 长历史和多空间数据不阻塞首屏。

### 前端可用性

- 320–1440 px 下事故和运行矩阵可读；
- 键盘可完成筛选、定位和常用动作；
- 关键状态不只依赖颜色；
- reduced motion 下不丢失状态和事件含义；
- 大于 500 个运行或节点时不出现明显卡顿。

---

## 7. 明确暂不做的事

以下内容不应阻塞第一阶段：

- 自动合并、推送或发布；
- 让 Agent 自主改变调度策略；
- 把所有关系都交给模型推断；
- 用动画掩盖缺失的调度事实；
- 在没有参与者模型之前增加更多 Agent 头像；
- 在单机控制面稳定前引入复杂的云端多租户。

先把“谁在做什么、为什么停、谁该处理、处理后影响谁”做成可验证事实，再扩展自动化。

