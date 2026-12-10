# RELAY 设计与后续方案存档

- 日期：2026-12-10
- 状态：P0 第一版已落地；P1 性能与渐进加载继续
- 范围：任务意图、协调员动作、单仓对话、渐进式加载与整体性能
- 关联文档：[PRODUCT_REDESIGN.md](./PRODUCT_REDESIGN.md)、[COLLABORATION_NEXUS.md](./COLLABORATION_NEXUS.md)、[MCP_CONTROL_PLANE.md](./MCP_CONTROL_PLANE.md)

## 0. 实施进度（2026-12-10）

已落地：

- 任务意图 `ask / research / build / test / review / coordinate`，新建任务时可选，数据库迁移到 v12。
- `ask` 意图走轻量 `answer` 回合：不读仓库、不建 worktree、不申请写锁、不生成 Diff，问答结束后任务直接完成。
- `research` 意图只跑到仓库分析/调研：完成只读报告后直接结束，不生成计划、不对齐、不实现；`test / review / coordinate` 当前同样先停在只读分析，避免误改代码。
- 协调员动作栏第一版：快照返回 `actions[]`，顶部按动作渲染，不再固定显示“确认开工 / 回放 / 导出”组合。
- 协调员动作执行与审计：`POST /missions/:id/actions/:actionId` 统一执行或记录动作，`mission_action_log` 保存状态；协调中心抽屉展示最近动作。
- 首屏摘要：`GET /missions/:id/collaboration?view=summary` 先返回任务壳、仓库、契约、关系和动作，前端先用摘要绘制，再换完整快照。
- 星图节点预算：超过 72 个可见节点时，每个仓库最多保留 8 个卫星节点，选中/悬停节点始终保留，HUD 显示已折叠数量。
- 问答模式可选：设置里关闭“问答使用真实引擎”后，`ask` 使用本地人设回复，不启动 CLI；调研/开发仍走引擎。
- 沉浸模式：顶部「沉浸」按钮强化星图网格、扫描线、核心呼吸光、关系边流动、HUD 信号和节点入场；遵循减少动效设置。
- 端到端脚本 `npm run test:warroom`：临时 fake CLI 后端 + Playwright，覆盖问答、调研、开发动作、单仓对话和沉浸模式。
- 单仓会话：Nexus 仓库检查器和仓库运行抽屉都有「单独对话」，消息按线程隔离，可直接发问并触发轻量回答。
- 消息抽屉窗口化：默认只渲染最近 80 条，可继续加载更早消息。
- MCP 增加 `ask_repo_thread`，`create_space_task` 支持 `intent`。

下一阶段：

- 消息、运行、证据列表的完整虚拟化，而不只是窗口化。
- Nexus 按视口懒渲染，而不只是节点预算。
- 协调员动作结果回写动作记录详情，并接入任务复盘。
- 本地问答人设支持自定义语气和仓库角色。


## 1. 这份文档怎么用

这不是实现说明，而是下一阶段的产品与技术决策存档。后续继续开发时，先读第 5 节的根因和第 6 节的目标设计，再按第 8 节的阶段拆任务。

当前代码已经具备星图、任务记忆、测试矩阵、合并列车、对抗审查和 What-if 演习。下一阶段不再继续堆面板，而是修正三个更基础的问题：

1. **任务意图**：不是所有需求都需要开发，也不是所有需求都需要扫描代码。
2. **协调员驱动**：顶部动作应由协调员根据任务状态生成，而不是前端写死。
3. **信息节奏**：先给摘要和下一步，再按需展开；单仓对话要成为一等入口。

## 2. 产品定位与原则

RELAY 是单人本地多 Agent 协作工作台，不是多租户平台，也不是单纯的代码生成器。

设计原则：

- **先理解，再行动**：协调员先判断用户在问什么、要什么结果，再决定是否派发仓库。
- **动作来自状态**：界面上的按钮来自协调员生成的行动方案，不是固定模板。
- **最小必要上下文**：问答和调研不读实现代码；只有开发、测试和审查才进入仓库级工作流。
- **渐进披露**：默认只显示结论、风险和下一步；细节通过点击、分页或懒加载展开。
- **每个仓库是一个可对话的对象**：既能群聊，也能单独问某个仓库。
- **所有推演可解释**：人工关系、自动决策、演习状态都要能说清来源，且默认不写数据库。

## 3. 当前实现快照

### 3.1 任务与运行

- 协作空间（Space）绑定一组仓库和默认协调员配置。
- 在空间内创建任务（Mission）时，当前只提交 `name / brief`，没有意图字段。
- `POST /spaces/:spaceId/tasks` 创建任务后立即调用 `startAnalysis`，为空间内所有仓库派发分析回合。
- 分析回合会要求仓库读取代码、判断是否参与、提出接口和风险；因此即使只是让仓库回复一句 “halo”，也会触发代码扫描。
- 运行回合类型包括 `analysis / align / work / reply / review`，但没有“只回答、不读代码”的轻量类型。

关键位置：

- `backend/src/space-service.ts`：`createTask`
- `backend/src/routes.ts`：创建任务后 `startAnalysis`
- `backend/src/collaboration-service.ts`：分析、计划、派发、跨仓审查
- `backend/src/run-manager.ts`：引擎启动、worktree、日志和证据

### 3.2 界面与动作

- `WarRoomCanvas` 顶部有固定的方案确认、交付完成、回放、导出、新需求等横幅和按钮。
- 这些按钮由前端按 `phase / plan / canApprovePlan` 等条件拼出来，不是协调员输出。
- 协调员已经有 `MissionDecision`，但决策没有转换成统一的“下一步动作列表”。
- Nexus 检查器、侧栏、合并列车、记忆、时间线、What-if 都是独立面板，信息密度高。

关键位置：

- `frontend/src/components/warroom/WarRoomCanvas.tsx`
- `frontend/src/components/warroom/NexusGraph.tsx`
- `frontend/src/App.tsx`

### 3.3 数据加载与渲染

- `GET /missions/:id/collaboration` 一次返回任务、消息、线程、运行、步骤、接口、关系、决策、验证、记忆等完整快照。
- Nexus 会把快照构建成全部节点和边；消息、测试、记忆、证据等列表也会一次性 `map` 渲染。
- 代码 Diff 已经按需加载，但测试项、消息、运行、证据、关系仍可能一次性进入 DOM。
- 页面卡顿不是单一原因：大 JSON、长列表、SVG 节点和重复计算会叠加。

关键位置：

- `backend/src/collaboration-service.ts`：`getSnapshot / collaboration`
- `frontend/src/components/warroom/NexusGraph.tsx`：节点/边构建与检查器
- `frontend/src/components/warroom/WarRoomDrawer.tsx`
- `frontend/src/components/warroom/PortfolioGraph.tsx`

### 3.4 单仓对话现状

- 底部命令栏其实有“全体 / @仓库”选择器，后端也支持带 `toThreadId` 的消息。
- 但它只是一个发送目标，不是“和某个仓库的会话”：没有独立消息视图、未读数、上下文摘要和快捷入口。
- 在 Nexus 里选中仓库后，也没有明显的“私聊这个仓库”动作。
- 因此从产品上可以认为单仓对话尚未支持。

## 4. 已完成能力清单

- 轨道视图与 Nexus 星图双视图，节点拖动、缩放、小地图、层开关和预设。
- 任务记忆（事实、决策、约束、未知数、假设、发现）与 prompt / context 注入。
- 测试矩阵、Flaky 标记与 Flaky 分诊。
- 影响面雷达、字段级契约影响、时间刮擦、仓库掉线和关系剪断 What-if。
- 空间 / 任务 / 仓库舰队总览。
- 合并列车只读推演、契约测试计划、图内指令。
- 自动异构审查与手动对抗审查。
- MCP 控制面：任务、运行、记忆、审查、逃生口 `api_request`。
- 设置控制台：引擎原生配置、审批护栏、worktree、项目路由、主题语言。

## 5. 试用反馈与根因

### 5.1 所有需求都被当成开发任务

**现象**：让各仓库回复 “halo”，系统却派发分析回合并扫描代码。

**根因**：

- 创建任务时没有意图字段。
- 路由层无条件启动仓库分析。
- 分析 prompt 默认要求判断参与范围、接口、风险和实现计划。
- 没有“问答 / 调研 / 开发 / 测试 / 审查”的分流。

**结论**：需要任务意图模型和按意图选择的最小动作链。

### 5.2 顶部动作固定

**现象**：顶部按钮总是方案确认、立即开工、回放、导出、新需求等固定组合。

**根因**：

- 前端根据阶段硬编码按钮。
- 协调员决策没有结构化为可执行动作。
- 没有“本任务当前允许的动作”协议。

**结论**：需要协调员生成 `actions[]`，前端只负责渲染和执行。

### 5.3 信息一次性展示，页面卡顿

**现象**：很多页面一打开就把全部消息、运行、证据、记忆、测试和图画出来，信息过载且卡。

**根因**：

- 快照接口返回全量数据。
- 列表没有虚拟化或分页。
- 图层虽然可以开关，但隐藏层仍然参与部分构建和渲染。
- 首屏没有“摘要 → 详情”的两级结构。

**结论**：需要摘要接口、按需加载、虚拟列表和图层级渲染上限。

### 5.4 不能单独和某个仓库对话

**现象**：只能对全体发消息，或在命令栏里手动选目标，没有真正的单仓会话。

**根因**：

- 产品入口缺失，不是后端完全没能力。
- 消息模型没有以仓库为中心的会话视图。
- Nexus 仓库检查器没有“私聊”动作。

**结论**：需要单仓会话面板、未读状态和从仓库节点直接进入。

## 6. 目标设计

### 6.1 任务意图模型

新增 `MissionIntent`：

```ts
type MissionIntent =
  | 'ask'        // 问答：只回复，不读代码
  | 'research'   // 调研：只读代码与资料，不修改
  | 'build'      // 开发：分析、计划、实现、验证
  | 'test'       // 测试：运行测试、复现、验证
  | 'review'     // 审查：检查现有改动与风险
  | 'coordinate' // 协调：只做拆解、排期和裁决
```

意图来源：

1. 用户在新建任务时选择（默认 `build`）。
2. 协调员可以根据 brief 建议修改，但必须让用户确认。
3. 任务运行中可以人工切换，记录在任务事件里。

意图对应的默认策略：

| 意图 | 是否读代码 | 是否写文件 | 默认回合 | 必要证据 |
|---|---|---|---|---|
| `ask` | 否 | 否 | 轻量 `answer` | 回复文本 |
| `research` | 是，只读 | 否 | `analysis` | 结论、来源、未知数 |
| `build` | 是 | 是 | `analysis → align → work → verify` | Diff、测试、验收 |
| `test` | 是 | 否 | `test / verify` | 测试结果、失败日志 |
| `review` | 是 | 否 | `review` | 风险、反例、契约检查 |
| `coordinate` | 可选 | 否 | 协调员决策 | 计划、动作、待裁决 |

`ask` 的执行方式有两种候选：

- **A. 本地 persona 回复**：不启动引擎，由仓库人设直接生成简短回复。快、无成本，但不是真实 Agent 输出。
- **B. 轻量引擎回合**：新 `turn_kind = 'answer'`，使用独立 prompt，明确禁止读文件、跑命令、写文件；只允许回答。较慢，但保留真实 Agent 身份。

建议先做 B 的可配置版本：默认 `ask` 使用轻量引擎回合；如果引擎不可用再降级到本地 persona。后续可在设置里选择“问答是否调用真实引擎”。

### 6.2 协调员驱动的动作栏

新增任务动作协议：

```ts
interface MissionAction {
  id: string
  kind:
    | 'answer'
    | 'start_analysis'
    | 'approve_plan'
    | 'start_implementation'
    | 'run_verification'
    | 'request_review'
    | 'resolve_blocker'
    | 'open_repo_chat'
    | 'retry_step'
  label: string
  labelEn: string
  tone: 'primary' | 'secondary' | 'danger' | 'ghost'
  enabled: boolean
  reason: string
  reasonEn: string
  payload?: Record<string, unknown>
  source: 'coordinator' | 'system' | 'human'
}
```

快照返回 `actions`。前端顶部动作栏只渲染这些动作；固定按钮退化为空列表时的兜底。

协调员在每次阶段变化后生成动作，例如：

- 方案待确认：`approve_plan`（主）、`request_plan_change`（次）。
- 开发进行中：`open_repo_chat`、`pause_all`、`resolve_blocker`。
- 测试失败：`retry_step`、`open_failed_repo`、`request_review`。
- 全部完成：`export_brief`、`start_retro`、`new_task`。
- `ask` 意图：`answer`、`open_repo_chat`，不出现“确认开工”。

动作必须带 `reason`，让用户知道为什么现在显示这个按钮。

### 6.3 单仓对话

会话范围：

- **任务会话**：所有仓库可见，类似当前群聊。
- **仓库会话**：只和某个仓库的线程对话，默认展示该仓库最近消息、运行摘要和待办。
- **回合上下文**：从某条消息或某个运行继续对话。

交互入口：

- Nexus 仓库节点 / 仓库检查器：`单独对话`。
- 侧栏仓库项：消息图标 + 未读数。
- 底部命令栏：保留 `@仓库`，但选中仓库时切换为仓库会话模式。
- 仓库会话面板：消息流、发送框、当前运行状态、最近 diff/测试摘要、`查看完整运行`。

消息路由：

- 任务会话消息：`mission_id` + 可选 `to_thread_id`。
- 仓库会话消息：固定 `thread_id`，默认 `to_thread_id` 为该线程。
- 轻量问答：`turn_kind = 'answer'`，不启动 worktree，不生成 Diff。
- 需要仓库执行时，再从会话里升级为 `work` 回合，并明确提示会进入写锁和 worktree。

### 6.4 渐进式加载与性能

首屏只加载：

- 任务摘要：名称、意图、阶段、协调员结论、待办数、风险数。
- 动作列表 `actions`。
- 仓库摘要：每个仓库的状态、当前活动、未读数。
- 运行摘要：最近一条运行，不加载全部事件。
- 消息摘要：最近 N 条，不加载全部。

按需加载：

- 打开仓库检查器：加载该仓库的 Diff、测试、接口和最近运行。
- 打开消息面板：分页加载消息和事件。
- 打开记忆 / 证据 / 测试：按分类加载。
- 时间刮擦：只加载当前时间窗。
- 合并列车：按需计算，不进入首屏。

渲染策略：

- 消息、运行、测试、记忆、证据列表使用虚拟滚动或分页。
- Nexus 默认只渲染当前图层节点，隐藏层不建 DOM；节点数超过阈值时按仓库聚类。
- SVG 边和节点使用 memo，避免快照刷新导致全图重绘。
- 快照刷新用增量事件而不是全量替换；至少把 `messages / runs / events` 拆分。
- 首屏目标：`< 150 KB` 摘要 JSON，交互在 1 秒内可见。

### 6.5 数据与 API 方案

数据库迁移 v12：

- `missions.intent TEXT NOT NULL DEFAULT 'build'`
- `missions.action_plan_json TEXT NOT NULL DEFAULT '[]'`
- `missions.intent_source TEXT NOT NULL DEFAULT 'human'`
- `mission_threads.last_message_at TEXT`
- `mission_threads.unread_count INTEGER NOT NULL DEFAULT 0`
- 可选：`mission_actions` 表，记录动作生成、执行和结果，便于审计。

API：

- `POST /spaces/:spaceId/tasks` 增加 `intent`。
- `PATCH /missions/:missionId` 支持修改 `intent`。
- `GET /missions/:missionId/summary`：首屏摘要 + `actions`。
- `GET /missions/:missionId/collaboration?view=summary|full`：兼容现有前端。
- `GET /missions/:missionId/threads/:threadId/messages?cursor=...`：单仓会话分页。
- `POST /missions/:missionId/threads/:threadId/messages`：仓库会话发送。
- `POST /missions/:missionId/actions/:actionId`：执行协调员动作（或继续用现有具体路由，前端映射）。
- `POST /missions/:missionId/runs/:runId/answer`：轻量问答回合（如果采用 B 方案）。

MCP：

- `create_space_task` 增加 `intent`。
- `get_mission_summary` 返回摘要和动作。
- `send_repo_message` / `list_repo_messages`。
- `run_action` 增加 `answer` / `claim_action` 等。

### 6.6 回合类型

现有：`analysis / align / work / reply / review`。

新增建议：

- `answer`：只回答，不读代码、不写文件、不生成 Diff。
- 可选 `ping`：用于测试连通性，返回固定格式的短回复。

`answer` 的 prompt 约束：

```text
你是 <repo> 的仓库智能体。
本轮是问答回合，只回答用户的问题。
禁止读取仓库文件、运行命令、修改文件或生成实现计划。
如果问题需要代码证据，请明确说明需要升级为调研/开发回合。
```

## 7. 交互草图

### 7.1 顶部动作栏

```text
[协调员摘要]
任务意图：问答 · 3 个仓库已回复 · 无代码改动

[收齐回复] [单独问 WEB] [转成调研] [结束任务]
```

### 7.2 仓库对话

```text
┌ 和 API 对话 ─────────────────────────────┐
│ 当前状态：已通过 · 最近运行 RUN-...       │
│ 最近结论：订单校验已补齐                  │
│                                           │
│ 你：给我一个 halo                         │
│ API：halo                                 │
│                                           │
│ [输入消息...]                             │
│ [查看完整运行] [查看 Diff] [升级为开发]   │
└───────────────────────────────────────────┘
```

### 7.3 首屏信息层级

1. 任务意图 + 协调员结论。
2. 当前动作。
3. 仓库状态摘要。
4. 最近消息 / 最近运行。
5. 其余内容按需展开。

## 8. 分阶段计划

### P0：先修最影响信任的问题

1. **任务意图选择**：新建任务时可选问答 / 调研 / 开发 / 测试 / 审查，默认开发；持久化到任务。
2. **问答不扫描代码**：`ask` 意图不调用 `startAnalysis`，改为轻量 `answer` 回合或本地 persona 回复。
3. **单仓对话入口**：仓库检查器增加“单独对话”，打开该线程的消息面板，可直接发送。
4. **动态动作栏第一版**：先由协调员输出 `actions`，前端渲染；固定按钮只做兜底。

验收：

- 输入“让各仓库回复 halo”并选择问答，不产生分析回合、不创建 worktree、不生成 Diff。
- 每个参与仓库给出一条回复，任务可以直接结束。
- 顶部只显示“收齐回复 / 单独问某仓 / 转成调研 / 结束任务”。
- 从 API 仓库检查器可以直接发消息并看到回复。

### P1：性能与信息节奏

1. `GET /missions/:id/summary` 首屏摘要接口。
2. 消息、运行、测试、记忆、证据列表分页或虚拟化。
3. Nexus 隐藏层不渲染，节点过多时聚类。
4. 仓库检查器懒加载 Diff、测试和接口。
5. 动作栏只保留最多 4 个主操作，其余收进“更多”。

验收：

- 1000 条消息、500 个运行的任务首屏仍可在 1 秒内交互。
- 打开任务不再一次性请求完整快照。
- 页面滚动和画布拖动无明显卡顿。

### P2：协调员动作闭环

1. 协调员根据意图和阶段生成动作，动作带原因。
2. 动作执行结果回写任务事件和协调员决策。
3. 人工动作和自动动作统一审计。
4. 任务复盘：本任务做了什么、为什么、哪些动作被拒绝。

### P3：协作深化

1. 仓库会话未读数和提醒。
2. 会话内升级：问答 → 调研 → 开发。
3. 按意图选择不同引擎 / 不同 persona。
4. 成本与时长预估：在动作上显示预计影响。

## 9. 验收场景

### 9.1 “halo” 场景

- 新建任务，意图选择“问答”。
- 输入“请每个仓库回复我一个 halo”。
- 不产生代码扫描、worktree、Diff、测试运行。
- 每个仓库返回一条短回复。
- 顶部动作显示“收齐回复 / 转成调研 / 结束”。
- 任务完成后可以查看每个仓库的回复。

### 9.2 单仓对话

- 从 API 仓库节点进入“单独对话”。
- 发送“你现在在做什么？”
- 只收到 API 仓库的回复，不广播到 WEB/JOB。
- 消息面板显示该仓库最近运行和结论。

### 9.3 动态动作

- 方案待确认时，动作栏由协调员给出“确认方案 / 修改方案 / 取消”。
- 开发中失败时，动作栏给出“重试 / 跳过 / 找协调员”。
- 完成后，动作栏不再显示“确认开工”。

### 9.4 性能

- 首屏只请求摘要。
- 消息列表分页加载。
- 隐藏图层不产生 DOM/SVG 节点。
- 打开任务到可交互小于 1 秒。

## 10. 待确认问题

1. `ask` 意图是否需要真实引擎回复，还是允许本地 persona 直接回复？
2. 意图自动识别是否允许协调员直接改，还是必须用户确认？
3. 顶部动作是协调员生成后只读，还是允许用户固定某些常用动作？
4. 单仓会话是否需要独立未读数，还是只做筛选视图？
5. 性能优化先做接口拆分，还是先做前端虚拟化？

## 11. 当前代码索引

- 任务创建与分析：`backend/src/space-service.ts`、`backend/src/routes.ts`
- 协作快照与调度：`backend/src/collaboration-service.ts`
- 运行与 worktree：`backend/src/run-manager.ts`
- 顶部动作与命令栏：`frontend/src/components/warroom/WarRoomCanvas.tsx`
- 星图与检查器：`frontend/src/components/warroom/NexusGraph.tsx`
- 运行抽屉：`frontend/src/components/warroom/WarRoomDrawer.tsx`
- 应用编排：`frontend/src/App.tsx`
- 舰队总览：`frontend/src/components/warroom/PortfolioGraph.tsx`
- 任务记忆：`backend/src/migrations.ts`、`backend/src/collaboration-service.ts`

---

后续继续开发时，优先从 P0 的“意图选择 + 问答不扫描代码 + 单仓对话入口”开始，不要先继续增加新的图表面板。
