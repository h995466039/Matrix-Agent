# 协作空间模型

- 状态：已实现（schema v10）
- 适用范围：跨仓库协作的默认产品模型
- 关联实现：`backend/src/space-service.ts`、`backend/src/collaboration-service.ts`、`backend/src/coordinator.ts`
- 关系说明：[`superpowers/specs/2026-12-04-cross-repo-collaboration-core-design.md`](./superpowers/specs/2026-12-04-cross-repo-collaboration-core-design.md) 中的 Thread/Turn/Handoff 能力仍作为底层执行与审计机制保留；产品入口改为「协作空间 → 任务 → 协调员分析分发 → 仓库自决策 → 实现」。

## 1. 产品模型

```text
协作空间 Space                         ← 第一层：一组需要协作的仓库
  ├─ 仓库清单（长期固定）
  │    └─ 每个仓库线程 + Harness 是仓库自己的智能体
  ├─ 默认协调员
  └─ 任务 Task（Mission）              ← 第二层：只在空间内创建
       ├─ 协调员分发给各仓库智能体
       ├─ 仓库智能体自决策：是否参与 / 需要和谁对接
       │    └─ 按需拉起公共智能体（独立上下文、可并发）
       ├─ 分析中识别：层级 / 上下级 / 依赖 / 接口关系
       ├─ 协调员汇总计划与关系 DAG
       └─ 人工或协调员启动实现
```

公共智能体（`custom_agents`）不属于空间层级，也不拥有仓库。它们是仓库智能体按需拉起的专项能力池；同一公共智能体可被多个仓库同时拉起，每次调用拥有独立上下文与运行记录。`projects.default_agent_id` 只表示该仓库默认拉起的公共智能体，不改变仓库线程作为仓库智能体的身份。

### 协作空间

协作空间是长期存在的协作边界，只保存：

- 名称与说明
- 参与协作的仓库清单
- 默认协调员配置

空间不直接执行任务。创建任务时，空间把仓库清单和协调员配置快照给任务，之后空间配置变化不会改写进行中的任务。

### 任务

任务是一次具体的协作目标，属于某个空间。

- 初始阶段为 `draft`
- 创建后自动进入 `analyzing`
- 分析完成后进入 `planned`
- 启动实现后进入 `implementing`
- 全部完成或没有仓库参与时进入 `completed`

任务仍然复用现有的 Mission / Thread / Run / Worktree / Artifact / Approval 基础设施。

### 协调员（System 1）

协调员不是逐回合的审批器，也不是规划文本生成器。它是一个**快速分类内核**：

1. 收到任务后，用规则判断需要分析哪些仓库（安全默认：空间内全部仓库）。
2. 给候选仓库派发独立的只读「分析回合」。
3. 对仓库报告做分类：参与 / 不参与、接口 / 冲突、证据是否足够。
4. 生成计划骨架（步骤来自仓库提案，协调员只合并与分类）。
5. 对计划对齐回合的 ack 做分类。
6. 对执行进度做异常分类：正常 / 阻塞 / 需要返工。
7. 对协同验证结果做最终分类：通过 / 失败 / 需要人工。

协调员的实现是 `CoordinatorKernel`，不启动 CLI、不写代码、不做长文分析。每条分类都带 `confidence`、`reason` 和 `evidence`，写入 `mission_decisions`，可以在 UI 决策队列中审计和人工覆盖。

旧的 `CoordinatorService` 仍保留给没有 `space_id` 的历史 Mission；协作空间任务不再走同步 preflight 阻断。

### 仓库自决策

每个仓库收到分析回合后，必须自行回答：

- 本仓库是否真的涉及该任务；
- 如果涉及，实现范围是什么、明确不做什么；
- 需要与其他哪些仓库对接、主题是什么、期望对方提供什么；
- 是否存在需要人工确认的问题或风险。

结论写入 `.relay/outbox.json` 的 `analysis` 字段：

```json
{
  "schemaVersion": 1,
  "status": "completed",
  "summary": "分析结论摘要",
  "analysis": {
    "involved": true,
    "confidence": "high",
    "summary": "为什么参与或不参与",
    "scope": ["具体实现范围"],
    "interfaces": [
      {
        "project": "API",
        "topic": "checkout-api",
        "expectation": "提供 POST /checkout",
        "direction": "consumes"
      }
    ],
    "questions": ["需要人工确认的问题"],
    "risks": ["需要跟踪的风险"]
  }
}
```

分析回合是只读回合，不要求人工验收，完成后直接归档。

分析报告还可以声明仓库间关系，供任务 DAG 展示：

```json
{
  "relations": [
    {
      "project": "API",
      "type": "depends_on | parent_of | child_of | reports_to | supervises | interface",
      "topic": "checkout-api",
      "detail": "WEB consumes the checkout API owned by API.",
      "confidence": 0.9
    }
  ]
}
```

- `depends_on`：本仓库依赖目标仓库，存储为「本仓库 → 目标」的依赖边。
- `parent_of` / `child_of`：层级关系，规范化为「父层 → 子层」。
- `reports_to` / `supervises`：上下级关系，规范化为「上级 → 下级」。
- `interface`：对等接口关系，方向规范化后双向展示。

这些关系写入 `mission_relations`，与分析阶段产生的 interface 声明和步骤 `dependsOn` 合并。它们只影响 DAG 展示与审计，不替代 `mission_edges` 的调度门禁；人工可以在任务驾驶舱补充或删除关系。

分析结果还可以包含 `steps`，每个步骤是仓库自己提出的可执行里程碑：

```json
{
  "steps": [
    {
      "title": "实现下单接口",
      "description": "新增 /checkout 并接入库存校验",
      "dependsOn": ["WEB"],
      "acceptance": ["单测通过", "契约测试通过"]
    }
  ]
}
```

协调员不会替仓库发明步骤；它只合并各仓库提案、解析依赖、建立 interface 记录。

## 2. 协作闭环

```text
创建任务
  → 分析（仓库只读） 
  → 计划 v1（步骤 + 接口 + ack）
  → 方案对齐（仓库 accept / changes_requested）
  → 启动实现（按步骤调度）
  → 进度同步（步骤状态 / 阻塞 / 决策）
  → 协同验证（仓库 + 接口 + 集成）
  → 完成 / 返工 / 人工裁决
```

### 计划与步骤

- `mission_plans`：计划版本，状态 `proposed / aligning / aligned / superseded`
- `mission_steps`：步骤、负责人、依赖、验收标准、当前状态、进度、关联 Run
- `mission_plan_acks`：每个参与仓库对计划的接受/修改请求
- 步骤按 `dependsOn` 依赖推进；同一仓库同一时刻仍只有一个写回合
- 实现回合是步骤级回合，不再是一个仓库一个巨型回合

### 步骤接受（schema v10）

「运行结束」与「结果被接受」是两个不同事件：

- 实现回合结束时，步骤先进入 `review`，只有接受后才进入 `done`。
- 每个步骤保存 `acceptance_checks_json`：验收标准、测试/交接证据、自检结果。
- work 回合应在 `.relay/outbox.json` 中写 `selfCheck`，报告每条验收标准的结果。
- 自动接受条件：证据分类为 `accept`（测试通过或存在 handoff），且所有必填验收项都有明确自检结果、没有任何失败项；`autoAccept = false` 时一律等待人工。
- 测试失败、缺少证据或自检失败时：步骤停在 `review`，`acceptance_state = rework`，任务进入 `reworking`，下游继续等待。
- 必填验收项没有自检结果时：步骤停在 `review`，等待人工确认或补充证据。
- 人工可以在任务驾驶舱中「接受」或「要求返工」；返工把步骤重置为 `pending` 并重新派发。
- 「跳过」是显式豁免：步骤记为 `canceled + waived`，只有这种状态才满足下游依赖；普通失败/取消不提供依赖输入。
- 协同验证失败时，失败仓库的已接受步骤会退回 `review`，并写回返工原因；接口契约变更会失效消费方已接受的步骤。
- 上游步骤被重试、返工或接口变更时，其下游已接受的步骤会级联失效并回到 `review`；产物保留供重新验收。

### 方案对齐

- 每个参与仓库收到一个轻量 `align` 回合
- 写入 `.relay/outbox.json` 的 `planAck`：
  - `accepted`
  - `changes_requested` + 修改说明
- 全部接受后计划进入 `aligned`，任务进入 `planned`
- 仓库请求修改并提交 `steps` 时，系统自动生成计划 v2（最多 3 个版本）并重新对齐
- 无法自动修订或对齐回合失败时，计划停在 `aligning`，协调员记录 `needs_human` 决策
- 人可以在任务驾驶舱中直接批准当前计划（人工覆盖）

### 进度对齐

- 每个步骤有独立进度记录 `mission_progress`
- 回合完成、验收、失败都会更新步骤状态和百分比
- 协调员对失败/阻塞步骤做 `progress_drift` 分类
- 任务驾驶舱展示步骤板、接口矩阵、决策队列和进度

### 协同验证

- 步骤全部完成或显式豁免后自动进入验证：
- 给每个参与仓库派发一个只读 `verify` 回合，运行完整测试套件（含既有行为回归）、契约检查和变更范围检查，并写 `outbox.verification`
- 仓库验证：使用 verify 回合报告；缺失时回退到测试/handoff 证据
- 接口验证：接口状态已对齐/冻结，且契约内容 checksum 存在
- 集成验证：所有仓库与接口验证通过
- `CoordinatorKernel` 输出 `passed / failed / needs_human`
- 通过则任务完成；未通过进入 `reworking`，失败仓库的已接受步骤退回 `review` 并记录返工原因
- 接口契约内容变更会使消费方已接受的步骤失效，重新进入待验收
- 人工可重试失败步骤或取消任务

### 多仓库派发

`POST /missions/:id/dispatch` 支持一次向多个仓库派发回合：

- `projectIds` 为仓库列表
- `mode` 为 `analysis` 或 `work`
- 每个仓库独立创建 Run，失败项按仓库返回 `errors`，不会中断其他仓库

UI 的派发对话框已改为多选仓库，默认选中任务关联的全部仓库。

## 3. 调度规则

### 分析分发

1. 任务创建后，协调员在后台选择候选仓库。
2. 每个候选仓库创建一个 `turn_kind = 'analysis'` 的 Run。
3. 分析 Run 与普通 Run 一样受仓库写锁与 Harness 并发限制。
4. 分析 Run 不产生 `review_required`；完成后自动 `completed`。

### 参与与对接

- `involved = false`：该仓库不进入实现计划。
- `involved = true`：该仓库进入实现计划。
- 仓库可以声明一个或多个对接关系。
- 双方都参与时，系统创建 `gate = 'interface'` 的边。
- interface 边不阻塞执行，只表达「需要沟通/对齐的接口」。
- 原有的 `gate = 'upstream_passed'` 仍用于需要先后顺序的交接和 handoff 门禁。

### 冲突处理

- A 需要 B 对接，但 B 声明不参与：升级人工裁决。
- 仓库分析回合失败：按保守策略计入参与方，并在计划中记录警告。
- 没有仓库参与：任务直接完成。
- 分析被人工阻塞：任务停在 `planned`，可重新发起分析。

### 实现启动

- 只有 `analysis.state = 'complete'` 且存在计划时才能启动实现。
- 只为计划中的参与方创建 `work` 回合。
- 不参与的仓库线程标记为完成。
- 同一任务已有未结束的实现回合时，拒绝重复启动。

## 4. 数据模型（schema v9）

### `spaces`

| 列 | 说明 |
|---|---|
| `id` / `code` | `SPC-*` |
| `name` / `name_en` | 显示名称 |
| `brief` / `brief_en` | 空间说明 |
| `project_ids_json` | 协作仓库清单 |
| `coordinator_json` | 默认协调员配置 |
| `created_at` / `updated_at` | 时间戳 |

### `missions` 新增

| 列 | 说明 |
|---|---|
| `space_id` | 所属空间，旧任务可为空 |
| `phase` | `draft / analyzing / aligning / planned / implementing / verifying / reworking / completed` |
| `analysis_json` | 分析状态、候选仓库、各仓库报告、计划摘要、协调员理由 |
| `plan_id` | 当前计划版本 |

### `runs` 新增

| 列 | 说明 |
|---|---|
| `analysis_json` | 单个仓库的分析报告快照 |
| `step_id` | 该 Run 对应的协作步骤 |

### 计划与协作状态

| 表 | 作用 |
|---|---|
| `mission_plans` | 计划版本与状态 |
| `mission_steps` | 步骤、依赖、验收、进度、关联 Run；schema v10 增加接受状态、检查清单与接受人 |
| `mission_plan_acks` | 各仓库对计划的接受/修改请求 |
| `mission_interfaces` | 接口主题、owner、版本、契约引用、契约内容/checksum、状态 |
| `mission_decisions` | System 1 分类决策、置信度、证据、来源 |
| `mission_progress` | 步骤级进度与阻塞 |
| `mission_verifications` | 仓库 / 接口 / 集成验证矩阵 |
| `mission_relations` | 分析识别的层级 / 上下级 / 依赖 / 接口关系（DAG） |
| `projects.default_agent_id` | 仓库默认拉起的公共智能体 |
| `custom_agents` | 公共智能体能力池；按调用隔离上下文 |

### `mission_edges.gate`

新增 `interface`：

- `upstream_passed`：原有先后顺序门禁
- `interface`：平级对接关系，不参与 `pending_dependency` 判定

## 5. API

| 方法 | 路径 | 作用 |
|---|---|---|
| `GET` | `/api/v1/spaces` | 空间列表 |
| `POST` | `/api/v1/spaces` | 创建空间与仓库清单 |
| `GET` | `/api/v1/spaces/:id` | 空间详情 |
| `PATCH` | `/api/v1/spaces/:id` | 修改名称、说明、仓库清单 |
| `GET` | `/api/v1/spaces/:id/tasks` | 空间内任务 |
| `POST` | `/api/v1/spaces/:id/tasks` | 创建任务并自动开始分析 |
| `GET` | `/api/v1/missions/:id/analysis` | 查询分析状态与仓库报告 |
| `POST` | `/api/v1/missions/:id/analysis` | 重新发起分析 |
| `POST` | `/api/v1/missions/:id/dispatch` | 一次向多个仓库派发 analysis/work 回合 |
| `POST` | `/api/v1/missions/:id/plan/approve` | 人工批准当前计划 |
| `POST` | `/api/v1/missions/:id/implement` | 按已对齐计划启动步骤实现 |
| `GET` | `/api/v1/missions/:id/decisions` | 查询协调员分类决策 |
| `POST` | `/api/v1/missions/:id/decisions/:decisionId/resolve` | 标记决策已处理 |
| `PATCH` | `/api/v1/missions/:id/interfaces/:interfaceId` | 更新接口契约/owner/状态 |
| `POST` | `/api/v1/missions/:id/interfaces/:interfaceId/freeze` | 冻结接口契约 |
| `POST` | `/api/v1/missions/:id/relations` | 人工补充仓库关系 |
| `DELETE` | `/api/v1/missions/:id/relations/:relationId` | 删除仓库关系 |
| `POST` | `/api/v1/missions/:id/steps/:stepId/retry` | 重试步骤 |
| `POST` | `/api/v1/missions/:id/steps/:stepId/accept` | 人工接受待验收步骤 |
| `POST` | `/api/v1/missions/:id/steps/:stepId/rework` | 要求步骤返工并重新派发 |
| `POST` | `/api/v1/missions/:id/steps/:stepId/skip` | 跳过步骤（记录依赖豁免） |
| `POST` | `/api/v1/missions/:id/cancel` | 取消任务 |

SSE 新增：

- `analysis.updated`
- `space.updated`
- `plan.updated`
- `step.updated`
- `progress.updated`
- `verification.updated`
- `decision.updated`
- `relation.updated`

## 6. 性能约束

协作空间与任务列表必须保持轻量：

- `/bootstrap` 只返回 Run 摘要：不含 prompt、完整事件、rawLogs。
- Run 详情在打开抽屉时通过 `GET /runs/:id` 获取。
- `run.log.chunk` 不再写入 `sse_events`，只做实时广播；重连后从日志文件分页读取。
- `ConfigService.get()` 带进程内缓存，配置写入时失效。
- Harness 命令解析结果带进程内缓存。
- 协作快照的回合列表同样使用摘要模式。
- `analysis` / `align` 回合使用轻量收尾：不生成 patch、contract、manifest、capsule，也不进入交付验收。
- 服务重启后会执行任务级 reconciliation：重新连接分析、方案对齐、步骤执行和验证阶段，避免任务停在中间态。

这些调整把 `/bootstrap` 从约 2.2 MB / 2.3 秒降到约 290 KB / 20 毫秒量级（本机开发数据）。

## 7. 兼容性

- 旧 Mission 仍可创建和使用，`space_id` 为空时保持原有 launch/thread 行为。
- 原有 `upstream_passed` 边、handoff 冻结、reply turn、escalation 收件箱不回归。
- `mission.phase` 在迁移时按状态回填；旧任务不会被强制纳入空间。
