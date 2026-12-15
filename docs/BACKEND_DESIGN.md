# RELAY 后端服务设计文档（功能清单 & 接口清单）

> **版本**：v1.0（与当前前端控制平面 `frontend/src/types.ts` 及页面路由完全对齐）  
> **目标栈**：Node.js 24.9+（TypeScript）+ Fastify + 内置 `node:sqlite`（WAL 模式）+ Server-Sent Events（SSE）+ Git Worktree + 本地 Harness CLI 调度  
> **定位**：面向公司本机多仓库协作开发的 **Harness 无关控制平面后端**，统一编排 `DSH`、`OPENCODE`、`PI` 三种编码执行引擎。
>
> **协作模型更新（schema v10）**：跨仓协作的默认入口已调整为「协作空间 → 任务 → System 1 协调员分类 → 仓库分析/步骤提案 → 方案对齐（自动计划修订）→ 步骤执行 → 步骤接受 → 进度同步 → `verify` 回合协同验证」。计划、步骤、接口契约、决策、进度与验证记录见 [`COLLABORATION_SPACES.md`](./COLLABORATION_SPACES.md)；产品与界面重设计见 [`PRODUCT_REDESIGN.md`](./PRODUCT_REDESIGN.md)。本文中的 Mission / Run / Thread / Worktree / Approval 仍是底层执行与审计基础。

---

## 1. 系统整体架构

### 1.1 核心设计原则

1. **任务控制而非聊天窗口**：后端持久化的是结构化的 `Mission`、`Run`、`NodeStep`、`RunEvent`、`ArtifactItem` 与 `Approval`，Harness 只是可替换的执行器。
2. **能力感知控制（Capability-Aware）**：不同 Harness 的控制能力存在差异（如 `PI` 不支持中途注入或暂停/恢复，`DSH` 需通过 PTY 托管并由旁路归一化事件），后端通过能力探针动态声明 `HarnessCapabilities`，对不支持的操作返回明确错误码，而非静默失败。
3. **单仓库单写者互斥锁（One-Writer Lock）**：同一仓库（`projectId`）同一时刻仅允许一个 `Run` 持有写锁并在独立 Git Worktree 中写入；其他任务排队或只读，防止脏写与分支冲突。
4. **证据驱动进度**：后端绝不向前端暴露模型自报百分比，进度严格由 5 阶段 `NodeStep` 状态、真实测试结果、Git Diff 与检查点 Commit 聚合得出。
5. **高风险人工闸口**：写锁强制释放、冻结契约变更、预发槽位晋升、远端推送等操作必须挂起运行并创建 `Approval` 记录，待人工裁决后恢复或阻断。

### 1.2 逻辑分层架构

```text
┌────────────────────────────────────────────────────────────────────┐
│                   RELAY 前端控制平面 (React + Vite)                 │
│   调度总览 · 协作任务 · 运行节点 · 产物中心 · 人工审批 · 仓库 · 配置   │
└───────────────────┬───────────────────────────────▲────────────────┘
                    │ REST API (/api/v1/*)          │ SSE 实时推送 (/api/v1/events/stream)
┌───────────────────▼───────────────────────────────┴────────────────┐
│                    Node.js 控制平面服务 (relay-server)              │
│  ┌─────────────────┐ ┌──────────────────┐ ┌──────────────────────┐ │
│  │ API & SSE 网关   │ │ 编排与状态机引擎  │ │ 审批闸口与策略引擎    │ │
│  │ (鉴权/校验/流控) │ │ (Mission/DAG/Run)│ │ (Autonomy/Triggers)  │ │
│  └────────┬────────┘ └────────┬─────────┘ └──────────┬───────────┘ │
│           └───────────────────┼──────────────────────┘             │
│  ┌────────────────────────────▼──────────────────────────────────┐ │
│  │                Workspace & Writer-Lock 管理器                  │ │
│  │   Git Worktree 生命周期 · 分支模板 · 单写者互斥锁 · Diff/Commit │ │
│  └────────────────────────────┬──────────────────────────────────┘ │
│  ┌────────────────────────────▼──────────────────────────────────┐ │
│  │                Harness Adapter 统一适配层                      │ │
│  │  ┌──────────────┐   ┌──────────────────┐   ┌────────────────┐ │ │
│  │  │ DSH Adapter  │   │ OPENCODE Adapter │   │ PI Adapter     │ │ │
│  │  │ pty-supervisor│  │ local-api (HTTP) │   │ cli-stream     │ │ │
│  │  └──────────────┘   └──────────────────┘   └────────────────┘ │ │
│  └───────────────────────────────────────────────────────────────┘ │
│  ┌───────────────────────────────────────────────────────────────┐ │
│  │                     数据与产物存储层                           │ │
│  │   SQLite / PostgreSQL (元数据/事件) + 本地磁盘 (补丁/日志/胶囊) │ │
│  └───────────────────────────────────────────────────────────────┘ │
└────────────────────────────────────────────────────────────────────┘
```

### 1.3 三种 Harness 适配器规范

后端通过统一接口 `HarnessAdapter` 屏蔽底层差异：

| Harness | 默认接入模式 (`mode`) | 传输协议 / 实现方式 | 默认能力矩阵 (`HarnessCapabilities`) | 典型职责 |
| :--- | :--- | :--- | :--- | :--- |
| `DSH` | `pty-supervisor` | `node-pty` 托管子进程，终端输出旁路解析归一化事件，写入 `stdin` 实现中途引导 | `midRunInput/pause/resume: true`；`structuredEvents/approval/usage: false` | 交互式修复、支持人工中途纠偏 |
| `OPENCODE` | `local-api` | 本地 HTTP/SSE RPC（如 `http://127.0.0.1:4096/v1`）直连会话与工具事件 | 6 项全量支持（`structuredEvents/midRunInput/pause/resume/approval/usage: true`） | 主力实现引擎、默认异构交叉审查引擎 |
| `PI` | `cli-stream` | `child_process.spawn` 启动 CLI，逐行解析 NDJSON 结构化事件流 | `structuredEvents/approval/usage: true`；`midRunInput/pause/resume: false` | 长任务、回放验证、证据审计 |

统一适配器接口（TypeScript 契约）：

```ts
export interface HarnessAdapter {
  readonly harness: 'DSH' | 'OPENCODE' | 'PI'
  probe(config: HarnessConfig): Promise<ProbeResult>
  startRun(ctx: RunExecutionContext): Promise<AdapterRunHandle>
  sendGuidance?(handleId: string, message: string): Promise<void>
  pause?(handleId: string): Promise<void>
  resume?(handleId: string): Promise<void>
  cancel(handleId: string): Promise<void>
  onEvent(listener: (event: NormalizedAdapterEvent) => void): () => void
}
```

---

## 2. 完整功能清单

下表按前端 7 大模块与底层基础设施整理，标注开发优先级（`P0` 核心闭环、`P1` 完整治理、`P2` 增强体验）。

### 2.1 调度总览与实时观测（Overview）

| 编号 | 功能项 | 功能说明 | 优先级 | 后端核心职责 |
| :--- | :--- | :--- | :---: | :--- |
| F-OV-01 | 控制平面聚合快照 | 首页加载活跃任务、运行中节点、待审批数、写锁占用数及当前任务详情 | P0 | 提供聚合引导接口与实时统计 |
| F-OV-02 | 跨仓协作轨道图数据 | 展示任务内各仓库节点、关联运行、5 步进度、跨仓契约依赖边状态（`frozen/active/waiting/blocked`） | P0 | 维护 Mission 依赖图与 Run 状态映射 |
| F-OV-03 | 实时链路遥测面板 | 展示当前聚焦运行的实时活动、测试计数、最近检查点、5 步刻度与最近事件 | P0 | SSE 增量推送步骤、事件与耗时 |
| F-OV-04 | 全局事件播报（Ticker） | 顶部/底部按时间倒序播报跨仓库关键状态变化、审批提交与检查点冻结 | P1 | 写入并广播全局 `TickerEvent` 流 |
| F-OV-05 | 快捷干预入口 | 在总览遥测面板直接发送引导、暂停/恢复或终止当前运行 | P0 | 复用运行控制接口并校验能力矩阵 |

### 2.2 协作任务编排（Missions）

| 编号 | 功能项 | 功能说明 | 优先级 | 后端核心职责 |
| :--- | :--- | :--- | :---: | :--- |
| F-MS-01 | 任务列表与详情 | 查看全部协作任务、任务简报、参与仓库、负责人、活跃与阻断统计 | P0 | 任务 CRUD 与动态聚合统计 |
| F-MS-02 | 新建协作任务 | 填写名称、负责人、涉及仓库、目标与验收说明，创建 `planned` 状态任务 | P0 | 持久化 Mission，自动初始化基础门禁 |
| F-MS-03 | 跨仓契约依赖管理 | 管理仓库间依赖边（`from -> to`）、契约 SHA 冻结状态及阻断联动 | P1 | 依赖状态机维护，审批/检查点变更时自动联动 |
| F-MS-04 | 验收门禁管理 | 维护每个任务的 `AcceptanceGate`（`passed/blocked/pending/observing`） | P1 | 根据关联 Run 测试/审批结果更新门禁状态 |
| F-MS-05 | 任务拆解与派发运行 | 将 Mission 下的子任务绑定到目标仓库与 Harness，创建并启动 `Run` | P0 | 校验仓库允许引擎、分配 Worktree 与写锁 |

### 2.3 运行节点与人工干预（Runs & RunDrawer）

| 编号 | 功能项 | 功能说明 | 优先级 | 后端核心职责 |
| :--- | :--- | :--- | :---: | :--- |
| F-RN-01 | 运行节点检索与排序 | 按关键词、Harness、状态、所属任务筛选，按仓库/任务/引擎/状态/耗时排序 | P0 | 列表查询、过滤与排序 |
| F-RN-02 | 节点概览与元信息 | 展示分支、Worktree 路径、启动时间、已运行耗时、能力标签与阻断原因 | P0 | 实时同步进程状态与 Worktree 元信息 |
| F-RN-03 | 5 步节点进度追踪 | 固定追踪：隔离工作区 → 解析契约 → 实施变更 → 运行验证 → 交叉审查，记录每步耗时与工具调用数 | P0 | 解析 Harness 事件推进 `NodeStep` 状态 |
| F-RN-04 | 执行结果与测试矩阵 | 展示执行摘要、契约影响评估、验收核验清单、测试用例明细与失败堆栈 | P0 | 解析测试框架输出（Vitest/Jest/Pytest 等）结构化入库 |
| F-RN-05 | 异构交叉审查 | 执行完成后自动调度不同于执行方的另一个 Harness 审查 Diff 与契约影响 | P1 | 自动选择异构审查引擎并记录 `CrossReview` |
| F-RN-06 | 实时统一代码差异 | 按变更文件展示增删行数及完整 Unified Diff Hunks | P0 | 在 Worktree 内执行 `git diff` 并解析文件级 Hunks |
| F-RN-07 | 结构化事件与原始 PTY 日志 | 支持结构化事件时间线与原始终端日志切换查看 | P0 | 事件入库 + 原始日志落盘与增量流式推送 |
| F-RN-08 | 中途引导（Guide） | 向支持 `guide` 能力的活跃节点注入约束或纠偏指令 | P0 | 透传至 Adapter，并记录 `signal` 事件 |
| F-RN-09 | 暂停与恢复（Pause/Resume） | 在支持 `pause` 能力的节点挂起或继续执行 | P0 | 调用 Adapter 暂停/恢复并更新运行状态 |
| F-RN-10 | 终止运行（Cancel） | 终止非终态运行，立即释放仓库写锁并保留已有日志与补丁产物 | P0 | 终止子进程/会话、归档产物、释放写锁 |
| F-RN-11 | 重试运行（Retry） | 针对 `blocked/failed/canceled` 节点保留历史事件并重新发起执行 | P0 | 重置当前尝试耗时并重新入队/启动 |
| F-RN-12 | 切换执行引擎（Reassign） | 在非活跃态下将节点移交至仓库允许列表中的其他 Harness，并自动附带上下文胶囊 | P1 | 校验仓库白名单、生成上下文胶囊、更新 `harness` |
| F-RN-13 | 验收证据（Accept Evidence） | 在测试全通过且具备证据能力时，由人工确认并将节点置为 `passed` | P0 | 校验 `testsPassed > 0 && testsFailed === 0`，更新终态与门禁 |

### 2.4 产物中心（Artifacts）

| 编号 | 功能项 | 功能说明 | 优先级 | 后端核心职责 |
| :--- | :--- | :--- | :---: | :--- |
| F-AR-01 | 全局产物检索与筛选 | 按关键词（文件名/摘要/SHA-256/RunID）、产物类型（6 类）、仓库、来源节点筛选 | P0 | 产物索引查询与类型分布统计 |
| F-AR-02 | 产物在线预览 | 预览 `patch`、`test-report`、`log`、`contract`、`capsule`、`manifest` 完整文本内容 | P0 | 提供受大小限制的安全文本读取接口 |
| F-AR-03 | 产物下载与校验 | 支持按原文件名下载，附带 SHA-256 摘要、体积与生成时间 | P0 | 文件流下载并计算持久化 `checksum` |
| F-AR-04 | 上下文胶囊自动打包 | 检查点冻结、阻断挂起或切换引擎时自动生成便携式 `capsule` 产物 | P1 | 汇总契约、Diff、测试与最新事件生成 Markdown/JSON 胶囊 |

### 2.5 人工审批与风险闸口（Approvals）

| 编号 | 功能项 | 功能说明 | 优先级 | 后端核心职责 |
| :--- | :--- | :--- | :---: | :--- |
| F-AP-01 | 审批队列与筛选 | 按待审批、已处理、全部查看高/中/低风险请求及附带证据 | P0 | 审批列表查询与待处理计数 |
| F-AP-02 | 风险触发器自动拦截 | 命中写锁释放、契约变更、预发晋升、远端推送时自动挂起节点并生成审批单 | P1 | 策略拦截器监听 Adapter 工具调用/Git 操作 |
| F-AP-03 | 审批裁决与状态联动 | 批准或驳回审批单；批准可解锁/恢复运行并更新依赖与门禁，驳回则阻断运行并保留锁 | P0 | 事务性更新 `Approval`、`Run`、`Project.writerLock` 与 `Mission` 依赖/门禁 |

### 2.6 项目仓库管理（Projects）

| 编号 | 功能项 | 功能说明 | 优先级 | 后端核心职责 |
| :--- | :--- | :--- | :---: | :--- |
| F-PJ-01 | 仓库注册表与状态观测 | 展示本机路径、当前分支、Worktree 根目录、写锁归属、最近提交与活跃节点 | P0 | 扫描本地 Git 仓库状态与活跃运行映射 |
| F-PJ-02 | 仓库路由与策略配置 | 动态切换每个仓库允许使用的 Harness（至少保留 1 个）与自动异构交叉审查开关 | P0 | 持久化仓库配置并即时生效于调度器 |
| F-PJ-03 | Worktree 隔离管理 | 自动创建、清理或复用 `worktreeRoot` 下的隔离工作区，遵循分支命名模板 | P0 | 封装 `git worktree add/remove/prune` |

### 2.7 系统配置与能力探针（Settings）

| 编号 | 功能项 | 功能说明 | 优先级 | 后端核心职责 |
| :--- | :--- | :--- | :---: | :--- |
| F-ST-01 | Harness 接入与路由配置 | 配置 3 种引擎的启用状态、接入模式、本地端点、默认模型、最大并发、卡死超时、心跳间隔、能力覆盖与备注 | P0 | 持久化 `PlatformConfig.harnesses`，热更新调度器限流与超时参数 |
| F-ST-02 | 实时能力与健康探针 | 支持单引擎或全量探针，检测本机命令/端口连通性、延迟（ms）、排队深度与能力支持情况 | P0 | 执行真实本地探测并更新在线状态与延迟 |
| F-ST-03 | 自治等级与全局护栏 | 配置 `observe / approve-critical / autonomous-audited`、单写者锁、强制交叉审查、自动上下文胶囊 | P1 | 调度引擎与审批拦截器读取全局策略 |
| F-ST-04 | 工作区与分支模板 | 配置 `worktreeRoot` 与 `branchTemplate`（支持 `{type}/{mission}/{project}/{task}/{runId}`） | P0 | 路径安全校验与模板渲染 |
| F-ST-05 | 审批触发器与恢复默认 | 开关 4 类审批触发器，支持一键恢复默认配置 | P1 | 配置持久化与默认快照回滚 |
| F-ST-06 | 界面偏好同步（可选） | 语言、信息密度、动效模式、实时遥测开关（前端优先本地持久化，后端可选同步） | P2 | 可存入 `platform_config` 供多端一致 |

---

## 3. 核心状态机与约束规则

### 3.1 Run 生命周期状态机

| 当前状态 | 允许执行的操作 | 目标状态 | 关键副作用 |
| :--- | :--- | :--- | :--- |
| `queued` | 调度启动 / 切换引擎 / 终止 | `running` / `queued` / `canceled` | 启动需抢占仓库写锁并挂载 Worktree |
| `waiting` | 依赖解除或审批通过 / 切换引擎 / 引导 / 终止 | `running` / `blocked` / `canceled` | 审批驳回转 `blocked` |
| `running` | 引导 / 暂停 / 命中审批 / 全部通过 / 失败 / 终止 | `paused` / `blocked` / `passed` / `failed` / `canceled` | 终态或终止时释放仓库写锁 |
| `paused` | 恢复 / 引导 / 切换引擎 / 终止 | `running` / `canceled` | 恢复从当前检查点继续 |
| `blocked` | 审批通过 / 引导 / 重试 / 切换引擎 / 终止 | `running` / `canceled` | 写锁类审批通过时同步释放/转移写锁 |
| `failed` | 重试 / 切换引擎 | `running` / `failed` | 保留历史事件与失败产物，新建尝试周期 |
| `canceled` | 重试 / 切换引擎 | `running` / `canceled` | 保留历史事件 |
| `passed` | 仅只读查看与产物导出 | — | 终态锁定，不可再引导/暂停/取消/重试 |

### 3.2 关键业务不变量

- **单写者约束**：当 `config.oneWriterPerRepo === true` 时，`projects.writerLock` 同一时刻最多指向 1 个 `runId`。新 Run 申请写锁若冲突，自动进入 `queued` 或创建写锁释放审批单。
- **异构交叉审查约束**：当 `config.requireCrossReview === true` 或 `project.autoCrossReview === true` 时，`crossReview.reviewer` 必须 `!== run.harness`，且优先从 `project.allowedHarnesses` 中选择在线且启用调度的引擎。
- **仓库白名单约束**：每个 `Project` 的 `allowedHarnesses` 长度必须 `>= 1`，`reassign` 与 `startRun` 必须校验目标 Harness 在白名单内且 `enabled === true`。

---

## 4. 后端接口清单（REST API）

### 4.1 通用协议规范

- **Base URL**：`http://127.0.0.1:4080/api/v1`（可配置端口，开发期通过 Vite proxy 代理 `/api`）
- **内容格式**：`Content-Type: application/json; charset=utf-8`
- **幂等性**：所有状态变更 `POST`/`PATCH`/`PUT` 请求建议支持请求头 `Idempotency-Key`
- **双语字段**：核心展示对象保留 `xxx`（中文默认）与 `xxxEn`（英文镜像）字段，与 `src/types.ts` 一致；后端自动生成的系统事件同时写入中英双语。
- **统一响应信封**：

```json
// 成功
{
  "ok": true,
  "data": {},
  "serverTime": "2026-12-03T14:45:00.000Z"
}

// 失败
{
  "ok": false,
  "error": {
    "code": "CAPABILITY_UNSUPPORTED",
    "message": "当前执行引擎 PI 不支持暂停或恢复运行。",
    "messageEn": "The PI harness does not support pause or resume.",
    "details": { "runId": "RUN-2307", "harness": "PI", "action": "pause" }
  }
}
```

- **标准业务错误码**：
  - `400 VALIDATION_ERROR`：参数校验失败（如任务名为空、未选仓库、移除最后一个允许引擎）
  - `404 RESOURCE_NOT_FOUND`：任务/运行/产物/审批/仓库不存在
  - `409 WRITER_LOCK_CONFLICT`：目标仓库已被其他运行持有写锁
  - `409 APPROVAL_ALREADY_RESOLVED`：审批单已处理，不可重复裁决
  - `422 INVALID_STATE_TRANSITION`：当前运行状态不允许该操作（如对 `running` 节点执行 `retry` 或 `reassign`）
  - `422 CAPABILITY_UNSUPPORTED`：目标 Harness 未声明对应能力
  - `422 EVIDENCE_NOT_READY`：存在失败测试用例或无通过测试，不允许验收证据
  - `503 HARNESS_UNAVAILABLE`：本地引擎离线或探针失败

---

### 4.2 引导与总览接口

| 方法 | 路径 | 说明 | 请求参数 / Body | 返回数据结构 |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/health` | 控制平面存活与版本探测 | 无 | `{ status: "nominal" \| "degraded", uptimeSec, activeRuns, dbOk }` |
| `GET` | `/bootstrap` | 前端初始化，`runs` 仅包含最近 120 个摘要，不能据此统计全局在途回合 | 无 | `{ missions: Mission[], runs: Run[], approvals: Approval[], projects: Project[], config: PlatformConfig, ticker: TickerEvent[], ... }` |
| `GET` | `/cockpit` | 只读调度快照；运行与排队分计，跨空间持锁者单列，引擎和去重待办保持全局 | `spaceId?` | [`CockpitSnapshot`](../backend/src/cockpit-types.ts)，含 `snapshotSeq`、`coverage`、`runs`、`externalHolders`、`requests`、`resources`、`agents` |
| `GET` | `/ticker` | 获取最近控制平面事件播报 | `?limit=30` | `{ items: TickerEvent[] }` |

---

### 4.3 协作任务接口（Missions）

| 方法 | 路径 | 说明 | 请求参数 / Body | 返回数据结构 |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/missions` | 获取协作任务列表 | `?status=&q=` | `{ items: Mission[] }` |
| `GET` | `/missions/:missionId` | 获取单个任务详情（含依赖与门禁） | 路径参数 `missionId` | `{ mission: Mission, runs: Run[] }` |
| `POST` | `/missions` | 新建协作任务（对齐 `NewMissionPayload`） | `{ name, owner, projectIds: string[], brief }` | `201 { mission: Mission }` |
| `PATCH` | `/missions/:missionId` | 更新任务状态、简报、依赖或门禁 | `{ status?, brief?, dependencies?, gates? }` | `{ mission: Mission }` |
| `POST` | `/missions/:missionId/runs` | 在任务下派发新的运行节点 | `{ projectId, task, taskEn?, harness, branch?, prompt }` | `201 { run: Run, lockAcquired: boolean }` |

---

### 4.4 运行节点与干预接口（Runs）

| 方法 | 路径 | 说明 | 请求参数 / Body | 返回数据结构 |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/runs` | 获取运行节点列表 | `?missionId=&projectId=&harness=&state=&q=&sort=state&dir=asc` | `{ items: Run[], total: number }` |
| `GET` | `/runs/:runId` | 获取单个运行完整详情（含 5 步、结果、Diff、产物、事件） | 路径参数 `runId` | `{ run: Run }` |
| `GET` | `/runs/:runId/events` | 分页获取结构化事件时间线 | `?afterEventId=&limit=100` | `{ items: RunEvent[], hasMore: boolean }` |
| `GET` | `/runs/:runId/logs` | 获取原始 PTY/CLI 终端日志 | `?offset=0&limit=500` | `{ lines: string[], nextOffset: number }` |
| `GET` | `/runs/:runId/diff` | 实时拉取 Worktree 最新统一代码差异 | 无 | `{ filesTouched, insertions, deletions, diffFiles: DiffFile[] }` |
| `POST` | `/runs/:runId/guide` | 发送中途引导约束（需 `guide` 能力且非终态） | `{ message: string }` | `{ run: Run, event: RunEvent }` |
| `POST` | `/runs/:runId/pause` | 暂停运行（需 `pause` 能力且 `running`） | `{ reason?: string }` | `{ run: Run, event: RunEvent }` |
| `POST` | `/runs/:runId/resume` | 恢复运行（需 `pause` 能力且 `paused`） | 无 | `{ run: Run, event: RunEvent }` |
| `POST` | `/runs/:runId/cancel` | 终止运行并释放写锁（需 `cancel` 能力且非终态） | `{ reason?: string }` | `{ run: Run, event: RunEvent, releasedProjectId?: string }` |
| `POST` | `/runs/:runId/retry` | 重试运行（仅 `blocked/failed/canceled`） | `{ preserveHistory?: boolean }` | `{ run: Run, event: RunEvent }` |
| `POST` | `/runs/:runId/reassign` | 切换执行引擎并生成交接胶囊 | `{ harness: Harness, generateCapsule?: boolean }` | `{ run: Run, event: RunEvent, capsuleArtifact?: ArtifactItem }` |
| `POST` | `/runs/:runId/accept-evidence` | 人工验收证据并关闭为 `passed` | `{ note?: string }` | `{ run: Run, event: RunEvent }` |
| `POST` | `/runs/:runId/capsule` | 手动导出当前运行的上下文胶囊产物 | 无 | `201 { artifact: ArtifactItem }` |

---

### 4.5 产物中心接口（Artifacts）

| 方法 | 路径 | 说明 | 请求参数 / Body | 返回数据结构 |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/artifacts` | 检索产物列表与类型分布统计 | `?kind=&projectCode=&runId=&missionId=&q=` | `{ items: ArtifactItem[], total: number, kindCounts: Record<ArtifactKind, number> }` |
| `GET` | `/artifacts/:artifactId` | 获取产物元数据与文本预览内容 | 路径参数 `artifactId` | `{ artifact: ArtifactItem }` |
| `GET` | `/artifacts/:artifactId/download` | 下载原始产物文件 | 路径参数 `artifactId` | 二进制/文本流，响应头含 `Content-Disposition` 与 `X-Content-SHA256` |

---

### 4.6 人工审批接口（Approvals）

| 方法 | 路径 | 说明 | 请求参数 / Body | 返回数据结构 |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/approvals` | 获取审批队列 | `?state=pending\|resolved\|all&missionId=` | `{ items: Approval[], pendingCount: number }` |
| `GET` | `/approvals/:approvalId` | 获取单条审批详情与关联运行 | 路径参数 `approvalId` | `{ approval: Approval, run?: Run }` |
| `POST` | `/approvals/:approvalId/decide` | 人工裁决审批请求 | `{ decision: "approved" \| "rejected", note?: string }` | `{ approval: Approval, run?: Run, project?: Project, mission?: Mission }` |

> **事务联动说明**：`POST /approvals/:approvalId/decide` 必须在单个数据库事务内完成：更新审批状态 → 更新关联 Run 状态并追加 `approval` 事件 → 若为写锁类审批且批准则释放 `projects.writerLock` → 同步更新关联 `Mission` 的 `dependencies` 与 `gates` 状态 → 广播 SSE 事件。

---

### 4.7 项目仓库接口（Projects）

| 方法 | 路径 | 说明 | 请求参数 / Body | 返回数据结构 |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/projects` | 获取纳管仓库列表（含实时写锁与分支状态） | 无 | `{ items: Project[] }` |
| `POST` | `/projects` | 注册新的本机 Git 仓库 | `{ code, name, nameEn?, path, allowedHarnesses, worktreeRoot?, autoCrossReview?, policy? }` | `201 { project: Project }` |
| `PATCH` | `/projects/:projectId` | 更新仓库允许引擎、自动交叉审查或策略 | `{ allowedHarnesses?, autoCrossReview?, worktreeRoot?, policy? }` | `{ project: Project }` |
| `POST` | `/projects/:projectId/unlock` | 申请或强制释放仓库写锁（遵循审批策略） | `{ force?: boolean, reason?: string, expectedHolderRunId?: string, expectedAttempt?: number, expectedApprovalRequired?: boolean }` | `{ project: Project, approvalCreated?: Approval }` |

---

### 4.8 系统配置与探针接口（Settings & Harnesses）

| 方法 | 路径 | 说明 | 请求参数 / Body | 返回数据结构 |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/config` | 获取当前平台全局配置 | 无 | `{ config: PlatformConfig }` |
| `PUT` | `/config` | 保存/更新平台全局配置 | `{ config: PlatformConfig }` | `{ config: PlatformConfig }` |
| `POST` | `/config/reset` | 恢复控制平面默认配置 | 无 | `{ config: PlatformConfig }` |
| `POST` | `/harnesses/probe` | 对全部已启用引擎执行健康与能力探针 | 无 | `{ harnesses: HarnessConfig[], probedAt: string }` |
| `POST` | `/harnesses/:harness/probe` | 对单个指定引擎执行探针 | 路径参数 `DSH \| OPENCODE \| PI` | `{ harness: HarnessConfig, probedAt: string }` |

---

## 5. 实时事件流接口（SSE）

前端通过单一长连接订阅控制平面实时变化，替代前端当前的本地模拟定时器：

- **端点**：`GET /api/v1/events/stream?missionId=&runId=`
- **断线重连**：支持标准 HTTP 头 `Last-Event-ID`，服务端按自增事件序号补发断线期间的增量事件。
- **心跳保活**：每 `15s` 发送一次注释帧 `: ping\n\n`。

### 5.1 推送事件类型清单

| SSE `event` 名称 | 触发时机 | `data` 载荷结构 |
| :--- | :--- | :--- |
| `run.updated` | Run 状态、阶段、耗时、当前活动、测试统计或阻断原因变化 | `{ runId, patch: Partial<Run> }` |
| `run.step.updated` | 5 步节点进度中某一步状态、耗时、工具调用数或摘要变化 | `{ runId, step: NodeStep }` |
| `run.event.appended` | 新增结构化事件（工具调用、测试、提交、引导、审批等） | `{ runId, event: RunEvent }` |
| `run.log.chunk` | PTY/CLI 新增原始终端日志行 | `{ runId, lines: string[], offset: number }` |
| `run.diff.updated` | Worktree 代码差异快照刷新 | `{ runId, filesTouched, insertions, deletions, diffFiles: DiffFile[] }` |
| `artifact.created` | 新产物落盘并完成 SHA-256 校验 | `{ artifact: ArtifactItem }` |
| `approval.created` | 风险触发器挂起运行并新建审批单 | `{ approval: Approval, runId }` |
| `approval.decided` | 人工完成审批裁决 | `{ approval: Approval, run?: Run, project?: Project, mission?: Mission }` |
| `project.lock.changed` | 仓库写锁被占用或释放 | `{ projectId, code, writerLock: string \| null, lastActivity: string }` |
| `harness.probed` | 定时心跳或手动探针刷新引擎状态与延迟 | `{ harness: HarnessConfig }` |
| `ticker.emitted` | 产生新的全局播报条目 | `{ item: TickerEvent }` |

---

## 6. 数据持久化与本地磁盘布局

### 6.1 数据库表设计（SQLite WAL / PostgreSQL）

| 表名 | 主键 | 核心字段 | 说明 |
| :--- | :--- | :--- | :--- |
| `projects` | `id` | `code (UNIQUE)`, `name`, `name_en`, `path`, `branch`, `writer_lock`, `allowed_harnesses_json`, `worktree_root`, `auto_cross_review`, `policy`, `last_commit`, `last_activity` | 纳管仓库与写锁真值表 |
| `missions` | `id` | `code (UNIQUE)`, `name`, `name_en`, `status`, `summary`, `brief`, `owner`, `project_ids_json`, `dependencies_json`, `gates_json`, `updated_at` | 跨仓协作任务与依赖/门禁 |
| `runs` | `id` | `mission_id (FK)`, `project_id (FK)`, `task_id`, `task`, `harness`, `state`, `phase`, `branch`, `worktree`, `elapsed_seconds`, `started_at`, `capabilities_json`, `current_activity`, `last_event`, `blocked_reason`, `evidence_summary_json`, `result_json` | 运行实例核心状态与结果 |
| `run_steps` | `(run_id, step_index)` | `id`, `label`, `label_en`, `state`, `duration`, `tool_calls`, `summary`, `summary_en` | 5 步节点进度明细 |
| `run_events` | `seq (AUTO)` | `id`, `run_id (FK)`, `time`, `kind`, `text`, `text_en`, `detail`, `detail_en`, `tool` | 结构化事件流，同时用于 SSE `Last-Event-ID` 补发 |
| `artifacts` | `id` | `run_id (FK)`, `mission_id`, `project_code`, `harness`, `name`, `kind`, `size_bytes`, `checksum_sha256`, `storage_path`, `summary`, `summary_en`, `created_at` | 产物元数据（大文本存磁盘，数据库存路径与校验和） |
| `approvals` | `id` | `run_id (FK)`, `mission_id`, `project_code`, `requested_by`, `risk`, `state`, `title`, `requested_action`, `rationale`, `evidence_json`, `requested_at`, `decided_at`, `decision_note` | 人工审批队列与审计记录 |
| `platform_config` | `key` | `value_json`, `updated_at` | 存储 `PlatformConfig` 单例配置 |

### 6.2 本地磁盘目录规划

```text
/relay/
├── data/
│   └── relay.db                     # SQLite 数据库（开启 WAL 模式）
├── repos/                           # 纳管项目主仓库（或外部路径软链/直接引用）
│   ├── storefront-web/
│   ├── checkout-web/
│   ├── order-api/
│   └── payments-core/
├── worktrees/                       # 每个 Run 独立的 Git Worktree（可由配置 worktreeRoot 指定）
│   └── chk-tax-presentment/
└── artifacts/                       # 按 runId 归档的不可变交付物
    └── RUN-2481/
        ├── presentment.patch
        ├── tax-suite.log
        ├── presentment.contract
        └── raw-pty.log
```

---

## 7. 后端安全与稳定性护栏

1. **本地监听限制**：服务默认仅绑定 `127.0.0.1`，不对外网暴露；若未来需局域网访问，再增加 Token/OIDC 鉴权中间件。
2. **路径穿越防护**：所有 `worktreeRoot`、`project.path`、`artifact.storage_path` 必须通过 `path.resolve` 校验位于允许根目录白名单内，禁止任意文件读取。
3. **进程托管与孤儿清理**：记录每个子进程 PID / PGID；后端优雅退出（`SIGINT`/`SIGTERM`）或 Run 超时（`stallTimeoutSec`）时自动清理进程组并回收写锁。
4. **日志与大产物截断**：单次 API 预览默认截断超过 2MB 的文本并提示下载；原始 PTY 日志采用环形缓冲 + 追加落盘，避免内存膨胀。

---

## 8. 后端分阶段实施路线图

| 阶段 | 目标 | 交付内容 | 前端联调方式 |
| :--- | :--- | :--- | :--- |
| **M1 · API 骨架与持久化** | 跑通前后端接口契约 | 搭建 Node.js (Fastify + TypeScript + SQLite)，实现第 4 节全部 REST 接口与初始种子数据，接入 SSE 通道 | 前端将 `src/data.ts` 替换为 `/api/v1/bootstrap` + REST 调用，即可完整操作并持久化 |
| **M2 · Worktree 与单引擎闭环** | 跑通真实代码执行 | 实现 Git Worktree 管理、单写者互斥锁、真实 `git diff` 采集，并率先接入 `OPENCODE`（`local-api`）适配器 | 在页面新建任务、派发运行，实时看到真实文件 Diff 与日志 |
| **M3 · 三引擎全量与产物归档** | 覆盖全部本地 Harness | 补齐 `DSH`（`pty-supervisor`）与 `PI`（`cli-stream`）适配器、能力探针、测试结果解析与 6 类产物 SHA-256 归档 | 系统配置页探针返回真实延迟与能力，产物中心可下载真实补丁与日志 |
| **M4 · 审批闸口与异构审查** | 完成企业级治理闭环 | 实现 4 类风险审批拦截器、自动异构交叉审查调度与上下文胶囊打包交接 | 触发写锁/契约变更自动挂起至审批页，批准后自动恢复推进 |

---

## 9. Implementation Status (M1–M3 Core)

> 以下附录记录当前 `backend/` 实际落地状态，原设计正文保持不变。

- **已实现**：
  - 完整 REST API（第 4.2–4.8 节 `/api/v1/*` 全部端点）、统一响应/错误信封、标准业务错误码与基于 SQLite 的 `Idempotency-Key` 幂等保护。
  - SQLite WAL 持久化（内置 `node:sqlite`，免原生编译）、SSE 实时流（`GET /api/v1/events/stream`，支持 `missionId`/`runId` 过滤、`Last-Event-ID` 断线补发与 15s `: ping`）。
  - Windows 安全的进程与协议层：`cross-spawn`（`shell: false`、`windowsHide: true`）、Windows `taskkill /PID <pid> /T /F` 进程树终止、严格 LF/CRLF JSONL 帧解码与单行上限保护。
  - 真实 Git Worktree 生命周期、单写者互斥锁与排队调度、真实 `git diff` 采集、可解释测试摘要解析、产物落盘与 SHA-256 校验下载、上下文胶囊导出、崩溃重启 `recoverStaleRuns()` 与优雅停机清理。
  - `PI`、`DSH`（headless JSON + stdin）、`OPENCODE`（CLI JSON）三适配器与 `--version` 探针。
  - 写锁强制释放审批：驾驶舱提交 `POST /projects/:projectId/unlock` 时成对传入确认过的 `expectedHolderRunId` 和 `expectedAttempt`，同时传入 `expectedApprovalRequired`。持有者、尝试或策略变化返回 `409 WRITER_LOCK_CONFLICT`，不停止新回合。旧调用方仍可省略这三项。
  - `approvalCreated.state=pending` 表示原回合已停止、仓库仍持锁。待审期间不能重复申请或直接取消回合。`POST /approvals/:approvalId/decide` 在同一事务内复核持锁人及 `approval.holderAttempt`，批准才取消回合并释放写锁；驳回仍持锁且不会自动恢复。后续补位以调度结果为准。
- **能力边界与待后续 M4 补齐**：
  - `DSH` 首版使用 `headless --json`（未启用 `node-pty`），`OPENCODE` 首版使用 `run --format json`（未接入 `local-api`）；三者运行中 `guide`/`pause`/`resume` 均如实声明为不支持并返回 `422 CAPABILITY_UNSUPPORTED`。
  - `contractChange` / `stagePromote` / `externalPush` 自动策略拦截与自动异构交叉审查已在第 10 节完成（M4），`PlatformConfigRuntime.approvalInterceptionSupport` 四项均为 `true`。

---

## 10. Implementation Status (Collaboration v2)

协作核心第一阶段已按 `docs/superpowers/specs/2026-12-04-cross-repo-collaboration-core-design.md` 落地：

- **数据与迁移**：新增 `mission_threads`、`mission_edges`、`mission_messages`；`runs` 增加 `thread_id / turn_index / turn_kind / turn_state / trigger_message_id / parent_run_id / review_required / checkpoint_commit / handoff_artifact_id / outbox_json / delivery_cursor`。`PRAGMA user_version` 1 → 2，自动回填旧 Mission/Project/Dependency/Run。
- **Thread / Turn**：Mission 创建时按仓库生成 Thread；Thread 持久复用 Worktree/分支；每轮结束创建 checkpoint commit；`work / reply / review` 三种 Turn。
- **依赖调度**：`upstream_passed` 边；下游 Turn 在入边全部冻结前为 `pending_dependency`，不占写锁；验收上游并冻结 handoff 后自动转 `queued` 并启动。
- **Handoff / 消息协议**：启动前写入 `.relay/context.json` 与 handoff 全文；要求 Agent 写 `.relay/outbox.json`；消息入 `mission_messages`；`source_key` 幂等；每轮启动清理旧 outbox。
- **人工升级**：`requiresHuman` / `status=escalate` / 轮次上限 / decision 冲突会生成 escalation；`/inbox` 提供待办与裁决；裁决生成 decision 消息并恢复 Thread。
- **API**：`/missions/:id/collaboration`、`/threads/:id/turns`、`/threads/:id/complete|reopen`、`/edges`、`/messages`、`/inbox`、`/inbox/:id/decide`；新增 `thread.updated`、`edge.updated`、`turn.updated`、`collaboration.*` SSE 事件。
- **前端**：新增「协作房间」页面（线程、依赖边、消息时间线、escalation 收件箱、Turn 派发）；RunDrawer 展示 Thread/Turn/验收义务/checkpoint，并按需拉取完整运行详情。
- **加固**：可选 `RELAY_AUTH_TOKEN` + CORS 白名单；Run 列表分页与 bootstrap 事件截断；Mission `completed` 状态；无测试但含 handoff 的 Turn 可验收。
- **v2.1 演进**：依赖边投影到 `Mission.dependencies`（含 `completed` 状态）；`PATCH /runs/:runId/handoff` 支持冻结前编辑并保留版本；RunDrawer handoff 编辑器；Topbar/Sidebar pending escalation 徽标；Playwright 点击测试覆盖编辑、验收、徽标与裁决。
- **M4 治理闭环**：验收后自动选择不同 Harness 创建 `review` Turn，读取 `.relay/reviews/<runId>.patch` 并把结论回写原 Run `crossReview`；`contractChange` / `stagePromote` / `externalPush` 审批闸口通过 `holdForApproval` 挂起运行，`ApprovalService.decide` 支持恢复/驳回，`approvalInterceptionSupport` 四项均生效。
- **验证**：20 个后端测试通过；前端 typecheck/lint/build 通过；HP 三仓库（1 前端 + 2 后端）Playwright 点击测试完成注册、建任务、加边、上下游派发、验收、冻结、escalation 裁决全流程。


## 11. Implementation Status (Convergence 2026-12-05)

- `POST /api/v1/missions/:missionId/runs` is now a compatibility alias that creates a work Turn for the project Thread; a Thread allows at most one unfinished Turn.
- `PATCH /missions/:missionId` with `dependencies` now upserts/deletes `mission_edges` transactionally and re-projects `Mission.dependencies` from the edges.
- Work Turns only require human acceptance when they produce a diff or a handoff. No-op Turns auto-complete; handoff-only Turns remain acceptable. Open questions keep the Turn in `waiting_reply`.
- `POST /messages/:messageId/reply` and `POST /missions/:missionId/escalations` expose human replies and manual escalation; conflicting decisions mark the existing decision `superseded`.
- Artifact filtering and kind counts now include `handoff` and `design`; mission/dependency/run query enums include `completed`.
- Restart recovery preserves `waiting` Runs, resumes `queued` Runs, and only marks orphaned `running` Runs failed.
- Harness slot reservation, approval+run state transitions, SSE heartbeat from config, autonomy `observe` approval forcing, project Git-state caching, operational-data retention, and bounded SSE replay were added.
- The adapter control surface is intentionally explicit: current CLI adapters do not implement mid-run guide/pause/resume, so those routes return `422 CAPABILITY_UNSUPPORTED` rather than appending a fake event. `mode` is persisted as `cli-stream`; `defaultModel` is not yet passed to the CLIs.

## 12. Implementation Status (Command Center & Agent Profiles 2026-12-08)

- **Command Center**：默认工作台改为一体化指挥台，聚合 KPI、多 Agent 看板、控制平面事件流、跨仓拓扑与待办；`Shift+F` 或 Topbar 按钮切换大屏模式（隐藏 Sidebar/Topbar/PageTabs），`Escape` 退出。无 Mission 时同样可用，展示全局运行与 Agent 名册。
- **Agent 档案库**：新增 `custom_agents` 表（`PRAGMA user_version` 3 → 4），字段包含中英文名称/角色/描述、`system_prompt`、默认 `harness/provider/model/reasoning_effort`、`accent/icon/tags/enabled/builtin`；首次迁移种子 4 个内置档案。
- **Agent API**：`GET/POST /agents`、`GET/PATCH/DELETE /agents/:id`；`bootstrap` 返回 `agents`；`agent.updated` 通过 SSE 推送；删除被线程或运行引用的档案时清空引用而不破坏历史。
- **调度集成**：`POST /missions/:id/runs` 和 `POST /threads/:id/turns` 接受 `agentId`；Run 写入 `agent_id/agent_name/agent_name_en/agent_accent/agent_icon` 快照，RunManager 将人设前置到 prompt；显式 `harness` 优先于 Agent 默认引擎；停用 Agent 返回 `409 AGENT_DISABLED`。
- **线程绑定**：`mission_threads.agent_id` 持久化 Agent 绑定，`PATCH /threads/:id` 可切换；协作房间展示 Agent 徽标与选择器。
- **主题与视觉**：由 `frontend/src/styles/workspace.css` 定义双主题，`control.css` 组织全局驾驶舱，`progress.css` 组织交付卡和回合记录。主视觉、透明中枢与内置 Agent 头像由本机托管，动效遵循系统和平台减弱动效偏好。
- **静态托管**：`@fastify/static` 使用通配路由；`assets/` 返回一年 immutable 缓存，`index.html` 返回 `no-cache`。`npm start` 检查前端 `src`、`public`、构建配置和后端源码变化。
- **当前验收**：见[测试计划](../tests/TEST_PLAN.md)和[驾驶舱改造记录](COCKPIT_REVIEW.md)。
