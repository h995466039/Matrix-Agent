# Matrix Studio 桌面工作台 · 后端能力清单与前后端对接

用户可以先问一句“支付超时怎么查”，再找青禾、加两个项目、请 Matrix 拆分工作，最后让 Bot 写简报。后端用 **同一个 `conversationId` 和一条按 `seq` 排序的时间线** 承接这些操作。每次发送都要明确四件事。

| 维度 | 谁决定 | 在哪查 |
| --- | --- | --- |
| 发给谁 | 当前草稿选模型、引擎、Agent、Bot 或 Matrix | 本条目标快照 `target`，任务另记解析出的 `memberId` 或协调员 |
| 本条可用哪些项目 | 发送时选择，允许空集 | 本条 `projectIds`，排队后沿用 |
| 会话关联了哪些项目 | 通过加仓或绑定空间持久化 | `members[].projectId`，决定可选范围上限 |
| 哪些步骤可以写 | 用户审阅并授权具体方案 | `plan.id + version + digest`、限定范围、运行时校验及证据 |

**基线**　`MatrixAgent` 分支 `32bdf57d4900e4de6821d51ffa57c0294b894539`，SQLite `user_version=29`，HTTP 前缀 `/api/v1`。交互以工作区 [matrix-studio.html](./matrix-studio.html) 为准，SHA-256 `6af9c11126fe81147380b869e67113e6545a44725d1749a88e9c55e9cc5d9de2`。HTML 为离线交互稿。规划、派发、模型回复、工具调用、MCP 连接与项目操作均为本地模拟。可调用性按 [路由](../../backend/src/routes/conversations.ts)、[会话服务](../../backend/src/work-conversation/service.ts)、[迁移](../../backend/src/migrations.ts)、[共享类型](../../backend/src/types/work-conversation.ts) 和 [前端 API](../../frontend/src/api.ts) 判断。

**标记**　**现有** 表示当前代码已有相应入口，实际执行还需探测通过。**部分** 表示已有底座，表中列明需补的能力。**提案** 表示需要实现的契约，含本文全部 `/studio/*` 路径。**客户端** 表示 UI 或桌面壳负责。P0 打通对话和准确投递，P1 打通示例工程验收，P2 补齐体验。

### 按角色查阅

| 角色 | 阅读顺序 |
| --- | --- |
| Matrix Studio 联调 | [主规格](../../spec.md#studio) → [风格](./MATRIX_STUDIO_STYLE.md) · [产品](./MATRIX_STUDIO_PRODUCT.md) · [架构](./MATRIX_STUDIO_ARCHITECTURE.md) · [接口](./MATRIX_STUDIO_API.md) |
| 产品、任务拆分 | [1 页面清单](#page) → [9 同一会话的完整示例](#examples) → [10 开发顺序与验收](#acceptance) |
| 后端 | [2 现有 HTTP](#http) → [3 现有动作](#actions) → [4 投影与事件](#runtime) → [5 外部依赖与辅助能力](#dependencies) → [6 新协议](#studio) → [7 存储与运行时](#storage) |
| 前端、联调 | [6 字段与错误](#studio) → [8 组件与命令](#frontend) → [9 请求样例](#examples) → [10 联调检查](#acceptance) |

常用定位　[3.9 现有单仓联调](#v5-smoke) · [6.2 发送字段](#studio-input) · [6.3 创建与回执](#studio-create) · [6.7 证据面板](#studio-evidence) · [6.9 设置、空间与开发工具](#desktop-additions) · [9.4 Studio 联调脚本](#studio-smoke) · [10.3 验收矩阵](#validation)

### 五分钟启动入口 · 现有

1. 从仓库根目录启动。准备 Node.js ≥ 24.9.0、npm 和支持 worktree 的 Git。开发模式让 Vite 监听 `127.0.0.1:5173`，把 `/api` 代理到 Fastify 的 `127.0.0.1:4080`。安装过依赖可直接执行最后一行。[启动脚本](../../package.json) · [Vite 配置](../../frontend/vite.config.ts)

   ```sh
   npm install
   npm run setup
   npm run dev
   ```

2. 另开终端核对健康状态和列表。以下命令适用于默认未启用认证的本机实例，启用认证时按第 2 节传 Bearer 头。检查 `data.dbOk`、`data.status` 和 `data.items`，空列表也能开始接 UI。Windows PowerShell 可用 `curl.exe`。

   ```sh
   curl -sS http://127.0.0.1:4080/api/v1/health
   curl -sS 'http://127.0.0.1:4080/api/v1/conversations?limit=5'
   ```

3. 打开 [开发版会话页](http://127.0.0.1:5173/#/conversations)。已有会话可直接取列表中的 `conversation.id` 调试详情。首次工程联调先配置测试仓库和引擎，见 [依赖](#dependencies) 与 [验收](#acceptance)。在浏览器打开本地 HTML，在文件 URL 末尾加下表的 hash 再刷新，可并排检查交互。单服务联调可改用 `npm start` 并访问 [4080](http://127.0.0.1:4080/#/conversations)。

<a id="page"></a>

## 1. 页面与后端能力清单

### 1.1 从桌面稿进入场景

演示 hash 由 `loadExamples()` 和 `Studio.open()` 解析。实际应用使用 `#/conversations` 或 `#/conversations/{id}`。进入会话后由持久化投影决定进度、按钮和证据。[示例入口](./matrix-studio.html#L8245) · [实际路由](../../frontend/src/state/stationRoute.ts)

| 演示入口 | 用户看见什么 | 首次取数或本地状态 | 最低验收 |
| --- | --- | --- | --- |
| 无 hash、`#home` | ORDERS 单仓授权后回归中，可只读邀请 PAY | 详情、计划、当前尝试、变更与检查 | 展开补丁、引用行、追问，切项目后仍能找到这次回归 |
| 标题栏、两侧栏、`Ctrl+K` | 会话页签、后退与前进、跨目录快速切换，侧栏可折叠成图标条 | 打开顺序、草稿、最近会话、项目和成员 | 关闭页签仍可找回草稿，运行中的任务继续。收起两侧栏后仍能打开技能库和工具 |
| `#new`、兼容 `#direct` | 空白会话、模型选择、项目可空 | 本地草稿，提案取能力与目标目录 | 未注册仓库也能完成第一轮并重新打开 |
| `#agent`、`#bot` | 分别预选知远、审查助手，Bot 主页可处理待办 | 目标档案、草稿与关联会话 | 改发保留原文和有效引用，从待办答复可回到对应会话 |
| `#solo` | PAY 单仓只读调查退款回调 | 成员、只读调查结果、快照 | 回放模拟网关需展示范围与结果，可加 ORDERS 重新规划 |
| `#plan` | ORDERS 与 PAY 待授权方案 | `plan.steps`、依赖、契约、权限范围 | 能退回调查，只有最新摘要匹配的授权能放行 |
| `#team` | 双仓并行检查，星图、通信和成员详情 | 同一投影的成员、协调员、依赖与尝试 | 点节点可定位证据，改发前确认 |
| `#swarm` | 同一阶段的蜂群泳道 | 同一投影按项目、尝试和时间排列 | 失败和重试分行，切视图不发消息 |
| `#review` | 订单修复与重复退款风险待签收 | `currentDelivery`、`deliveryGate`、`jointTest` | 可核对最新报告、请求返工、签收和另起修订 |
| `#settings`、`#look`、`#layout`、`#keys`、`#access` | 外观、窗口、快捷键、权限与连接 | 本机偏好与连接状态 | 关闭后能从原入口重开并保留偏好 |
| `#bots`、`#agents`、`#providers`、`#models` | 角色、供应商及模型目录 | 工具范围、启动设置、协议预设与探测样例 | 可试聊、回查活动、设新会话默认对象和各自的默认模型，筛选导入或手动声明模型 |
| `#spaces` | 协作空间、项目成员、工作树、交换目录 | 项目与空间配置、会话绑定 | 可绑定、退出、从空间新建，单条缩小范围，查看分支并派生会话 |
| 侧栏或新会话的“技能库”、`/skills` | 全页切换 Skills 与 MCP 服务器 | 本机技能、模拟服务器、当前对象与项目范围 | 可导入 `SKILL.md`、启停技能、授权并试用工具，回到原会话编辑草稿 |
| `#library`、`#access` 的外部服务 | 设置中的可用数和管理入口 | 技能可用数、模拟连接及已授权工具数 | 从摘要进入对应管理页，改范围后可用数随之更新 |
| 新会话“AI 编排”、`#orchestration`、`/orchestrate` | 目标、依赖图、执行流与逐次派发明细 | 本地规则生成或手动编辑的编排 | 可只生成计划或生成并执行，核对并行交接、答复、审批与重试，汇总到原会话草稿 |
| `#automations`、`#ssh` | 定时任务、SSH 主机 | 触发规则与主机示例 | 模拟计划预检，导入主机并查看转发状态 |
| `#details`、`#terminal`、`#git`、`#browser` | 工作台的四个停靠页 | 当前会话与工作树的模拟状态 | 分屏终端可恢复，Git 可逐块暂存和预览 PR，输出、行评、网页注释与日志可填入草稿 |

### 1.2 按操作拆开发任务

桌面稿中的数据、操作反馈均为本地模拟。下表区分现有 API、客户端行为和拟接入的服务。`:id` 为会话 ID，动作名提交给 `POST /conversations/:id/actions`。除根路径 `/mcp` 外，路径省略 `/api/v1`。代码符号可在 [会话组件](../../frontend/src/features/conversations/ConversationPage.tsx)、[API 封装](../../frontend/src/api.ts) 和 [后端服务](../../backend/src/work-conversation/service.ts) 中定位。

| 操作与优先级 | 状态 | 接口或代码入口 | 补齐后可验收的行为 |
| --- | --- | --- | --- |
| 新建、最近会话、按项目筛选、重命名 P0 | 部分 | `listConversations`、`createConversation`、`renameConversation` | 空仓首发入列表，无输入的上传草稿可恢复，重名按 ID 区分 |
| 会话页签与折叠导航 P1 | 客户端 | `openTabs`、`switchSession`、`togglePane` | 页签按会话或草稿 ID 去重，溢出可选全部标签。关闭仅移出页签条，重开恢复草稿和位置 |
| Ctrl+K 快速切换，Ctrl+I 待处理 P1 | 部分 | 现有列表 `q/projectId`、投影 `decisions/recovery`，拟接目录和运行记录 | 分组查会话、项目、成员、任务节点、模型、技能与工具。待处理可回到请求、后台任务及汇总，见 6.6、8.3 |
| 选模型、Pi、DSH、知远、青禾、审查助手、发布简报、Matrix P0 | 部分 | `/agents`、`/harnesses`、`/engines/config` | 目录显示实际可用性和原因，普通生成可停、重生、复制和引用，见 6.1–6.4 |
| 关联零至多仓、本条缩小范围、单仓邀请协作者 P0 | 部分 | `include_project`、`work_conversation_members` | 先聊天再加仓，首次建立 Mission，邀请仅扩大可读范围，失败整批回退 |
| 输入意图、模板、@、附件 P0 | 部分 | `ContextRef`、`/attachments`、`ConversationComposer` | @ 提及不改收件人，技能与 MCP 工具见 6.9.6，附件按真实上传状态提交，每条发送有目标与项目回执 |
| 流式、队列、编辑撤回、插话、失联恢复 P0 | 部分 | `/events/stream`、`/items`、`/inputs/:inputId`、`InputQueueStrip` | 一条生成原位更新，任务按原目标送达，回执丢失可查可核对 |
| 停止、暂缓、恢复、取消 P0 | 现有工程动作，普通生成属提案 | `RunControlBar`、`stop_current_run`、`pause_dispatch`、`resume_dispatch`、`cancel` | 分别说明终止对象和队列后果，收到请求回执后继续观察终态 |
| 只读、调查、计划、授权、限定写入 P1 | 部分 | `submitInput`、`authorizePlan`、`conversation_plan_authorizations` | 计划摘要绑定项目及步骤，补文件白名单与受控检查，越界阻断交付 |
| 星图、蜂群、通信、列表、节点追问 P1 | 部分 | `getConversationCollaboration`、`buildCollabModel` | 由来源证据还原发送方、接收方、依赖、选仓理由、验收状态和历史尝试 |
| 文件、Diff、工具、终端、检查、上下文用量 P1 | 部分 | `items`、`attempts`、`/runs/:runId/logs`、`/runs/:runId/diff` | 精确到仓库、修订、尝试和行号，区分用量估计与实测，见 6.7 |
| 决策、审批、用户接管和交还 P1 | 现有 | `decide`、`takeover`、`project_note`、`handback` | 决策冲突重读，接管期间冻结受影响派发，交还后重核影响版本 |
| 契约、PAY 超时、只重试 PAY、跨仓联调 P1 | 部分 | `retry_job`、`run_joint_test`、`jointTest.history` | 按失败类型重试，补只读步骤重试，保留首轮超时与已通过订单证据 |
| 签收、返工、签收后追问、修订 P1 | 现有工程动作 | `accept_delivery`、`rework`、`continue_revision` | 签收冻结证据，修订需新计划和新授权，合并与发布独立处理 |
| 历史回放和返回实时 P1 | 现有快照，扩展属提案 | `/collaboration?at=`、`exitReplay` | 回放只展示当时可见内容，返回实时先刷新，失败留在回放 |
| 引擎、模型、连接、权限 P1 | 部分 | `/config`、`/engines/config`、`/harnesses`、入站 `/mcp` | 分清模型目标、Agent 默认值、运行中快照和原生配置写回 |
| 角色管理、供应商、自定义模型与逐轮推理 P0 | 部分 | 现有 `/agents`，提案 `/studio/profiles`、`/studio/providers`、`/studio/models` | 试聊复用发送流程，模型先探测再启用，排队与重生成保留原配置，见 6.9.1 |
| 多模态、TPS、上下文与缓存命中率 P0 | 部分 | `/attachments`、拟增 `Usage` 与 `ReplyAdapter` | 支持图文和纯图，区分真实读数、估算和数据缺失，见 6.9.2 |
| 协作空间、按仓分工、交换目录与会话分支 P1 | 部分 | `/projects`、`/spaces`、`space-exchange.ts` | 绑定、退出或派生会话后，成员、分支与证据仍能按轮追溯，见 6.9.3 |
| 目标编排、手动编排 P1 | 提案 | `/studio/workflow-plans`、`/studio/workflows`、`/studio/workflow-runs` | 并行派发与交接可追溯到尝试，门禁和停止生效，汇总可回到发起会话，见 6.9.4 |
| 定时试跑和运行历史 P1 | 提案 | `/studio/automations` | 可核对计划预检、重跑与对应会话，见 6.9.4 |
| Bot、Agent、会话操作当前项目 P1 | 提案 | `/studio/conversations/:id/project-actions` | 可核对执行对象、仓库、工作树和权限，确认修改或撤销后可查回执，见 6.9.5 |
| 停靠、交互终端、SSH、Git 与受控浏览器 P1/P2 | 客户端与提案 | `/studio/ssh-hosts` 和会话内工具资源 | 重新打开恢复同一作用域的状态，引用保留来源，见 6.9.5 |
| 技能库 · Skills P2 | 客户端与提案 | 本地 `Library`，拟增 `/studio/skills` | 发现、安装、导入、编辑与启停后，命令按项目和目标过滤，发送时重验版本，见 6.9.6 |
| 技能库 · MCP 服务器 P2 | 提案 | 拟增 `/studio/mcp-servers` 和会话内 `/mcp-calls` | 检测连接、同步工具、逐项授权后可试用并引用结果。撤权后阻止调用与旧引用交接，见 6.9.6 |
| 主题、字号、快捷键、分栏、抽屉、窗口控制 P2 | 客户端 | `desktop.ts`、`window.relayDesktop` | 窄窗可操作，回到原会话恢复局部视图、草稿和滚动位置 |

**实施前应先核对的差距**　v29 创建时要求仓库，随即建立 Mission 和成员。`recipient.mode` 仅有 `auto/member/coordinator`，项目的 `CustomAgent.id` 与会话的 `member.id` 分属不同实体。`supportsToolFreeConversation` 只覆盖 PI 的受限路径。现有 `listConversations` 还要求存在 `user_input_queue` 记录，直接把普通回复写进时间线会导致会话从列表消失。[创建和列表](../../backend/src/work-conversation/service.ts#L2236) · [免工具条件](../../backend/src/work-conversation/service.ts#L10317) · [请求校验](../../backend/src/routes/conversations.ts)

<a id="http"></a>

## 2. 当前 HTTP 协议与桌面接入

### 2.1 地址、鉴权与健康状态

§2–§3 按当前 V5（schema 29）已注册的路由描述。下文的相对路径拼到 `API_BASE` 后，动态路径段按 ID 编码，查询参数用 `URLSearchParams`。例如 `GET /conversations` 在默认桌面端对应 `GET http://127.0.0.1:4080/api/v1/conversations`。[路由注册](../../backend/src/routes/index.ts) · [前端请求封装](../../frontend/src/api.ts#L66)

| 环境或入口 | 实际行为 | 桌面接法 |
| --- | --- | --- |
| Tauri 壳 | WebView 加载 `http://127.0.0.1:4080/`。壳探测 `GET /api/v1/health`，HTTP 200 且响应含 `"dbOk"` 即复用已有服务。端口空闲时启动 Node 子进程并指定回环地址和 4080，其他占用报错 | 复用同源 REST 和 EventSource。启动探测只查字段是否出现，页面还要读取其布尔值 |
| 独立后端 | 默认 `127.0.0.1:4080`。主机按 `RELAY_HOST`、`HOST` 取值，端口按 `RELAY_PORT`、`PORT` 取值。存在 Web 构建产物时同源提供 SPA | 独立进程改端口时同步调整开发代理或 API 根地址 |
| Vite | 默认 `127.0.0.1:5173`，把 `/api` 代理至 `http://127.0.0.1:4080` | 前端取 `(import.meta.env.VITE_API_BASE ?? '/api/v1')` 并去掉末尾斜杠。自定义绝对地址须含 `/api/v1` |
| CORS | 无 Origin 放行。有 Origin 时查 `RELAY_ALLOWED_ORIGINS` 逗号分隔的精确列表，默认 `http://127.0.0.1:5173,http://localhost:5173` | 跨源请求需匹配协议、主机、端口。优先走桌面同源或开发代理 |
| REST 鉴权 | `RELAY_AUTH_TOKEN` 默认空。有值时保护 `/api/*` 和 `/mcp`，放行 OPTIONS 与 `/api/v1/health`。接受 `Authorization: Bearer <token>`，缺少 Bearer 时也读 `X-Relay-Token`，或匹配查询参数 `token` | `getAuthToken()` 优先读非空 `VITE_RELAY_TOKEN`，再读 localStorage 的 `relay.token`。JSON、上传、读取附件内容均走 Bearer。401 时检查来源和令牌后再重试 |
| 会话事件 | `GET /api/v1/events/stream?conversationId=…`，响应 `text/event-stream` | `subscribeToEvents` 使用原生 EventSource，启用鉴权时附加 `token` 查询参数。订阅、断线补读及事件序号见 §4 |

`GET /api/v1/health` 返回 `{status, uptimeSec, activeRuns, dbOk}`。`activeRuns` 统计 `running / queued / waiting / paused` 的 Run。数据库查询失败，或有启用引擎已探测且启用引擎均离线时，`status="degraded"`，HTTP 仍可为 200。根路径 `GET /health`（省略前缀）走另一处理器，查询成功固定报 `nominal`。页面初始化另取 `GET /bootstrap` 获取项目、Agent、配置等，详见 §5。[桌面启动](../../src-tauri/src/lib.rs#L207) · [窗口](../../src-tauri/src/lib.rs#L407) · [Vite](../../frontend/vite.config.ts) · [环境变量](../../backend/src/env.ts#L89) · [鉴权与 CORS](../../backend/src/app.ts#L66) · [系统路由](../../backend/src/routes/system.ts)

### 2.2 请求与响应

普通请求发 `Accept: application/json`。有 JSON 请求体时加 `Content-Type: application/json`，无请求体时省略。附件上传由 `FormData` 设置 boundary。本章 REST 接口除事件流和文件字节外，成功外壳为 `{ok:true,data,serverTime}`，失败外壳为 `{ok:false,error:{code,message,messageEn,details?},serverTime}`。`serverTime` 使用 UTC ISO 8601。下文返回值均指 `data` 层。[响应构造](../../backend/src/routes/helpers.ts) · [错误封装](../../backend/src/errors.ts#L100)

以下是按实现填写的完整响应示例，ID、时间和版本用于演示。创建空会话的请求示例为 `POST /conversations`，请求头含 `Idempotency-Key: studio-create-721`，正文如下。

```json
{"projectId":"PRJ-4AK7X2","title":"检查订单接口"}
```

HTTP 201 返回会话和本次创建的成员。首条定向输入可直接用这里的 `members[0].id`。

```json
{
  "ok": true,
  "data": {
    "conversation": {
      "id": "CNV-3WN7KS", "code": "CNV-3WN7KS", "title": "检查订单接口", "titleEn": "检查订单接口",
      "spaceId": null, "primaryProjectId": "PRJ-4AK7X2", "kind": "solo", "state": "active",
      "revision": 0, "activeMissionId": "MSN-4FMP7X",
      "createdAt": "2026-12-23T10:00:00.000Z", "updatedAt": "2026-12-23T10:00:00.000Z",
      "archivedAt": null, "canceledAt": null
    },
    "members": [{
      "id": "MEM-T9K4MH", "conversationId": "CNV-3WN7KS", "projectId": "PRJ-4AK7X2",
      "projectCode": "ORDERS", "projectName": "订单服务", "customAgentId": null,
      "displayName": "订单服务", "roleLabel": "ORDERS", "state": "active",
      "createdAt": "2026-12-23T10:00:00.000Z", "updatedAt": "2026-12-23T10:00:00.000Z"
    }],
    "input": null,
    "receipt": null
  },
  "serverTime": "2026-12-23T10:00:00.002Z"
}
```

若另一个窗口已把会话版本推进到 1，此时发送 `PATCH /conversations/CNV-3WN7KS`，正文为 `{"title":"订单字段","revision":0}`，HTTP 409 响应为下例。

```json
{
  "ok": false,
  "error": {
    "code": "VERSION_CONFLICT",
    "message": "会话版本已变化，请刷新后再重命名。",
    "messageEn": "The conversation revision is stale.",
    "details": {"conversationId":"CNV-3WN7KS","expectedRevision":0,"currentRevision":1}
  },
  "serverTime": "2026-12-23T10:01:00.000Z"
}
```

| HTTP | 常见 `error.code` 或结果 | 前端处理 |
| --- | --- | --- |
| 200 / 201 / 202 | 普通读取或动作成功 / 创建会话及上传成功 / 输入已受理 | 读取 `data`。输入、停止、联调的最终结果再查投影 |
| 400 | `VALIDATION_ERROR` | 表单校验可读 `details.issues[].path/message`，缺头、语义错误、无效 JSON 也可能只有双语消息 |
| 401 / 404 | `UNAUTHORIZED` / `RESOURCE_NOT_FOUND`、`ARTIFACT_NOT_READABLE` | 恢复鉴权或更新对象列表。附件内容失败也读 JSON 错误 |
| 409 | `VERSION_CONFLICT`、`INPUT_NOT_EDITABLE`、`CONVERSATION_READ_ONLY`、`INVALID_STATE_TRANSITION`、`ATTACHMENT_INVALID`、幂等及回放冲突 | 保留草稿，按对象 ID 重读。冲突时展示当前状态和可用操作 |
| 409 / 422 | `ACTION_NOT_AVAILABLE`、`RECOVERY_NOT_REVIEWABLE` 等随分支变化。门禁未过常见 409 `ACTION_NOT_READY`。能力缺失常见 422 `CAPABILITY_UNSUPPORTED` | 以状态码和机器码共同判断。按存在性读取 `details.blockers`、`recoverActions`、`currentDigest` 等，保留服务端消息兜底 |
| 413 / 500 | `REQUEST_TOO_LARGE` / `INTERNAL_ERROR` | 413 缩小整包。500 或连接中断时先对账，再按原意图重试 |

`frontend/src/api.ts` 的 `request<T>` 解包到 `data`，失败抛 `ApiClientError`，带 `status/code/message/messageEn?/details?`。解析非 JSON 失败会产生客户端码 `INVALID_RESPONSE`。直接使用 `fetch` 时自行检查 HTTP 和 `ok`。网络错误与中止也需单独捕获。[客户端](../../frontend/src/api.ts#L88) · [服务端异常映射](../../backend/src/app.ts#L313) · [重命名冲突](../../backend/src/work-conversation/service.ts#L3009)

### 2.3 幂等、版本与并发重试

| 标识 | 何时携带 | 实际作用 |
| --- | --- | --- |
| `Idempotency-Key` 必填 | `POST /conversations`、`POST /legacy-missions/:missionId/claim`、`POST /attachments` | 缺失或去空白后为空返回 400 `VALIDATION_ERROR` |
| `Idempotency-Key` 可选 | §3 其余写接口，含重命名、发输入、修改、撤回、核对、动作和删除附件 | 省略或空串即直接执行。前端 `submitConversationInput / conversationAction / deleteAttachment` 可传 key。重命名和修改、撤回、核对输入的现有封装未暴露该参数 |
| `clientId` 必填 | `POST /conversations` 的 `input` 若存在，以及 `POST /conversations/:conversationId/inputs` | 每个逻辑输入一个稳定 ID，唯一范围是 `(conversationId, clientId)`。跨会话创建靠上面的请求头去重 |
| `revision` / `expectedConversationRevision` | 改名用 `conversation.revision`，操作输入用 `input.revision`，动作按 §3 的字段表取值 | 服务端按对象做版本比较。提交输入会更新会话时间，未必推进会话版本。投影、时间线、输入各有自己的版本或序号 |
| `expectedRevision` | 发送输入可选，任意 JSON 对象，默认 `{}` | 存储并参与输入指纹。发送路径未将其作为会话版本前置条件。接手、恢复、接管、授权和签收另有专用条件 |

1. 请求头按 `HTTP 方法 + 实际路径（去查询串）+ trim 后的 key` 查重。普通指纹取解析后、Zod 清理前的 `JSON.stringify(request.body ?? null)` 的 SHA-256。字段顺序、额外字段和数组顺序都可能影响命中。仅通过查询串传撤回版本时，版本未进入指纹，宜传 JSON 正文。上传另取 `conversationId, filename, mime（小写）, size, checksum`，boundary 变化可重放。
2. 同键同体成功重试返回原状态码及完整旧响应，含旧 `serverTime` 和回执。处理中返回 409 `IDEMPOTENCY_IN_PROGRESS`，稍后用原键原体重试。同键异体返回 409 `IDEMPOTENCY_KEY_REUSED`。执行抛错时清除未完成占位。服务启动及每 6 小时按 `created_at` 清理超过 7 天的记录。
3. 仅当请求进入 `submitInput` 时才进行第二层去重。指纹含去空白正文、收件人、解析后的动作、请求时机、目标尝试、上下文、排序后的附件 ID 和 `expectedRevision`，排除 `author`。匹配时返回当前输入且 `receipt.idempotentReplay=true`，差异返回 409 `IDEMPOTENCY_KEY_REUSED`。HTTP 缓存命中时沿用原回执的布尔值。
4. 附件占用校验早于 `clientId` 查重，忙时后端可能自动填入 `targetAttemptId`，编辑也会改变存量内容。仅靠 `clientId` 重发可能遇到 `ATTACHMENT_INVALID` 或指纹冲突。发送时同时保留原 key、原请求体和原 `clientId`，同一提交串行重试。结果不明先按 `clientId` 对账，已进入 `unknown` 的输入走核对流程。
5. 遇到 `VERSION_CONFLICT`，重新取投影并展示差异，等用户按新对象重新确认后生成新请求键。授权摘要、停止目标集合、接管影响修订、签收标识都取自用户确认的同一帧，避免自动套用到更新后的任务。

[幂等中间逻辑](../../backend/src/routes/helpers.ts#L83) · [存储](../../backend/src/services.ts#L1414) · [保留期](../../backend/src/app.ts#L130) · [输入唯一约束](../../backend/src/work-conversation/schema.ts#L110) · [输入指纹](../../backend/src/work-conversation/service.ts#L485) · [发送与查重](../../backend/src/work-conversation/service.ts#L4743)

<a id="actions"></a>

## 3. 现有会话、调度与交付接口

路径前缀沿用 §2。`?` 后缀表示可选字段，其余请求字段必填。下文 ID 默认是去首尾空白的 1–128 字符串，数值型版本默认是非负整数，另有限制时单列。GET 参数走查询串，其余参数默认走 JSON 正文。前端对应的 V5 函数从 `newClientKey` 起可查。[路由及参数](../../backend/src/routes/conversations.ts) · [共享类型](../../backend/src/types/work-conversation.ts) · [前端 API](../../frontend/src/api.ts#L1261)

### 3.1 会话列表、创建、接手与标题

| 方法与路径 | 参数 | 响应与页面操作 |
| --- | --- | --- |
| `GET /conversations` | `projectId?` 最长 128，`state?` 取 `active / paused / archived / canceled`，`q?` 最长 200，`cursor?` 最长 40，`limit?` 1–100 默认 30 | 200 `{items: WorkConversationListItem[], nextCursor: string \| null}`。左栏用 `listConversations`，分页沿用筛选条件 |
| `POST /conversations` | `projectId?`、`projectIds?`（1–20 个 ID）至少提供一种，`title?` 最长 200，`input?` 见 §3.3。必带幂等键 | 201 `{conversation,members,input,receipt}`，后两项可为 `null`。`createConversation` 成功后保存会话 ID 再切换页面 |
| `POST /legacy-missions/:missionId/claim` | 严格对象 `{expectedUpdatedAt}`，将 `GET /missions/:missionId` 返回的 `data.mission.updated` 原字符串赋给 `expectedUpdatedAt`，1–128 字符。错传字段返回 400。必带幂等键。[字段映射](../../backend/src/services.ts#L975) | 200 `{conversation,members,migratedHoldId,legacyHoldId,backfilledItems,alreadyClaimedBy}`。两个 hold ID 可空，回填数为整数，成功时 `alreadyClaimedBy=null`。当前 `api.ts` 无独立接手函数 |
| `PATCH /conversations/:conversationId` | `{title,revision}`，标题 1–200，取当前 `conversation.revision` | 200 `{conversation}`。`renameConversation` 更新双语标题并递增版本，连续空白合并。只读或版本失配返回 409 |

- **最近会话**按成员项目过滤，`q` 匹配 `title/titleEn/code`，按 `updatedAt`、创建时间和行号倒序。游标是十进制偏移量字符串，非数字从 0 开始，末页为 `null`。列表项含 `conversation, primaryProjectId, primaryProjectCode, memberCount, pendingInputCount, activeAttemptCount, lastItemPreview, activeHoldId`。待处理数统计 `accepted / queued / delivered`，在途数统计 `outcome=pending`，预览截取最近条目正文。必须有输入队列记录才会列出，空草稿和仅回填旧历史的会话可用 ID 直达。[列表实现](../../backend/src/work-conversation/service.ts#L2236) · [草稿测试](../../backend/test/work-conversation.test.ts#L2255)
- **项目与成员**按 `projectIds` 在前、`projectId` 在后的顺序去重，首项为主仓。数组本身限 20，合并后未再限 20。每项必须能查到注册项目，否则 404。一个项目创建 `solo`，多个创建 `team`。服务端创建 `active` 会话、首个工作回合和一仓一成员，读取项目默认 Agent 生成 `customAgentId/displayName/roleLabel`。标题依次取显式标题、首句、`新会话`，压缩空白，超 48 字符取前 48 个加省略号。[建会话](../../backend/src/work-conversation/service.ts#L2319)
- **首句**可同事务入队。此时传 `steer` 返回 422，传 `targetAttemptId` 或非空 `attachmentIds` 返回 400。`memberId` 必须属于刚创建的成员。定向发送或首句带附件时先创建空会话，取返回的 `members[].id`，按需上传，再发 `/inputs`。当前首页单仓显式发 `ask`，多仓显式发 `plan`。[现有首页提交流程](../../frontend/src/features/conversations/ConversationPage.tsx#L689)
- **旧任务接手**要求项目存在，任务未链接，且无 `queued/running/paused/blocked/waiting` 的 Run、未完成的终结作业或未结束的项目接管。已链接或时间戳过期返回 409 `VERSION_CONFLICT`，前者附 `details.conversationId`。在途、未收尾、无项目等返回 409 `INVALID_STATE_TRANSITION`。非终态多仓、待联调、验证返工、契约、决策、人工问题、计划执行或交付未闭合时可返回 422 `CAPABILITY_UNSUPPORTED`，展示 `details.missingCapabilities / blockers / recoverActions` 并保留旧入口。[接手校验](../../backend/src/work-conversation/service.ts#L2621) · [迁移能力检查](../../backend/src/work-conversation/service.ts#L2886)
- **接手成功**回填 `readOnlyHistory` 条目，迁移旧 hold，后续恢复使用 `migratedHoldId` 或投影 `activeHoldId`。旧路由 `/missions/:missionId/*`、`/conversations/:missionId/commands` 和关联 `/runs/:runId/*` 的写操作会被拦截并返回 409 `INVALID_STATE_TRANSITION`，按 `details.conversationId` 跳转。旧深链可读。[冻结钩子](../../backend/src/app.ts#L255) · [接手测试](../../backend/test/work-conversation.test.ts#L862)

### 3.2 实时投影、时间线与协作回放

| 方法与路径 | 参数与边界 | 200 的 `data` |
| --- | --- | --- |
| `GET /conversations/:conversationId` | 无分页参数。`Cache-Control: no-store`，客户端接受 gzip 且序列化响应至少 32 KiB 时压缩 | 直接返回 `ConversationProjection`。`getConversationProjection` 用于切换会话、刷新与断线对账 |
| `GET /conversations/:conversationId/items` | `before?`、`after?` 非负整数，互斥，`limit?` 1–200 默认 60。`no-store` | `{conversationId,items,highWater,hasMore}`。`getConversationItems` 用于上翻、补页 |
| `GET /conversations/:conversationId/collaboration` | 只接受 `at?` 正安全整数。缺省取实时现场。`no-store` | `{conversationId,cursor,asOf,mode,coverage,projection}`。`getConversationCollaboration` 后取 `.projection`。实时为 `live / complete` 且 `cursor=null` |

| 投影字段 | 页面取值与限制 |
| --- | --- |
| `conversation, members, missions` | 标题、成员选择与工作回合。`missions[]` 记录 `missionId,episode,role,owner`，用 `conversation.activeMissionId` 定位当前回合。续修可变更工作回合，URL 仍使用会话 ID |
| `phase, phaseLabel, phaseLabelEn, capabilities` | 阶段文案用服务端标签。`canEdit / canSend / canStop / canPause / canResume / canCancel / reason?` 管控全局操作。`active / paused` 允许发送，`archived / canceled` 为只读。操作输入另看 `input.canEdit` |
| `inputs, activeHoldId, dispatchControl` | 所有 `accepted / queued / delivered / unknown` 加最近 200 条其他输入，整体按创建时间升序。入队位置 `queuePosition` 从 1 开始。`dispatchControl` 是最近一次 hold 或 resume，当前暂缓以 `activeHoldId` 为准 |
| `attempts, activeAttemptIds, bindings, recovery` | 最近 100 次执行尝试，按开始时间倒序，提取其中 `pending` 的 ID 和有恢复状态的 `{attempt,records}`。`bindings` 按 `lastUsedAt` 倒序，含会话、成员、项目、引擎、原生会话及配置快照 |
| `items, itemHighWater, itemsHasMore, unreadBoundary, readAnchor` | 普通投影取最近 60 条，协作实时与保存的快照取最近 200 条。`unreadBoundary` 当前等于条目最高序号，`readAnchor` 指向末项 `{itemId,seq}` 或为空。两者不足以计算个人已读进度 |
| `attachments, cases, decisions, takeovers, takeoverTargets, retryableJobs` | 附件取创建时间升序前 100 个未删记录。其余用于协作事项、待决策、接管和失败作业面板。动作以最新目标 ID 为准 |
| `coordinator, plan` | 两者均可为空。协调视图含 `phase/state/goalInputId/selected/excluded/jobs/currentJob/reportItemSeq/planId/error` 等。计划含 `id/version/summary/state/digest/authorized/steps`。依赖图取 `steps[].dependsOn/blockedBy/access/attemptId` |
| `deliveries, currentDelivery, deliveryDecisions, deliveryGate, jointTest?, deliveryFollowup, replay` | 当前交付、历史证据、门禁、联调、只读追问与回放游标。`deliveryGate.enabled` 只表示已有方案或交付。签收条件见 §3.6 |

时间线 `seq` 在会话内排序。默认取最新页，`before=N` 取严格小于 N 的最近一页，`after=N` 取严格大于 N 的最早一页，响应始终升序。向前翻用已加载首条的 `seq`，向后补用当前页末条的 `seq`。`highWater` 是该会话全局最大条目序号，仍有下一页时直接跳到它会漏项。条目用 `id` 或同会话 `sourceKey` 合并，优先较新的 `itemRevision`。流式正文原位变化时仅查 `after` 会漏掉旧项更新。[时间线分页与写入](../../backend/src/work-conversation/store.ts#L384) · [投影组装](../../backend/src/work-conversation/service.ts#L3299)

回放时传 `replay.snapshots[].cursor`，可选范围按最近 200 个索引计算。精确命中、部分覆盖、越界错误与返回实时的处理见 §4.4。[回放服务](../../backend/src/work-conversation/service.ts#L3057) · [快照索引](../../backend/src/work-conversation/collaboration-store.ts#L813)

### 3.3 发送、编辑、撤回与核对输入

`POST /conversations/:conversationId/inputs` 和创建时的 `input` 使用下列请求类型。`recipient`、单个 `contextRefs` 元素按严格对象校验，未知键返回 400。创建与发送的外层对象会剥离未声明键。当前收件人绑定会话成员，外层附传 `agentId / botId / model / harness` 无法切换实际执行者。[输入校验](../../backend/src/routes/conversations.ts#L8)

```ts
type Recipient =
  | { mode: 'auto' }
  | { mode: 'coordinator' }
  | { mode: 'member', memberId: string }

type InputBody = {
  clientId: string                    // 1–200
  body: string                        // 1–40000，带附件也必填
  recipient?: Recipient               // 默认 { mode: 'auto' }
  requestedAction?: 'ask' | 'investigate' | 'plan' | 'modify' | 'message'
  timing?: 'auto' | 'steer' | 'after_turn'
  targetAttemptId?: string            // 新发 steer 必填
  contextRefs?: ContextRef[]          // 最多 50
  attachmentIds?: string[]            // 路由最多 100，另受附件配置限制
  expectedRevision?: Record<string, unknown>
  author?: string                     // 最长 120，默认为 user，现有前端类型未声明
}
```

| `ContextRef` 参数 | 校验与用途 |
| --- | --- |
| `kind` | 必填，取 `project / file / diff-line / record / attachment / conversation`。其余字段在路由层均可选 |
| `projectId, attachmentId, conversationId, nodeId, stepId, attemptId, contractId, commit, baseCommit, patchHash` | 每个最长 128。普通发送及修改引用时若指定非空 `projectId`，须是当前会话成员项目 |
| `path, startLine, endLine` | 路径最长 2048，行号为正整数。`file` 需要路径，`diff-line` 需要 `path, commit, startLine, patchHash`，如有 `endLine` 则须大于等于 `startLine` |
| `seq, contractRevision, stale, label` | 前两项为非负整数，`stale` 为布尔，`label` 最长 256。引用附件和传附件内容分别用 `contextRefs` 和 `attachmentIds` |

首句内嵌路径只做引用结构校验。单发及 PATCH 新引用另做上表的项目、路径、行号语义校验，失败返回 400。实时投影会按最新变更和尝试标记 `stale`，例如同仓最新 change 的提交或补丁摘要已变。发送前让用户重新定位过期引用。[引用处理](../../backend/src/work-conversation/service.ts#L10325)

| 方法与路径 | 请求 | 响应与限制 |
| --- | --- | --- |
| `POST /conversations/:conversationId/inputs` | `InputBody` | 202 `{conversation,input,receipt}`。`submitConversationInput` 回执到达后按 `clientId` 合并本地消息。无效成员 400，只读会话 409 |
| `PATCH /inputs/:inputId` | `revision` 必填。可传 `body, recipient, requestedAction, timing, targetAttemptId, contextRefs, attachmentIds` | 200 `{input}`。`patchConversationInput` 整体替换传入的数组，`[]` 可清空。仅改正文沿用已存动作，传 `requestedAction` 时重新解析。改派至具体成员会取消对应活动或等待中的自动协调 |
| `DELETE /inputs/:inputId` | 正文 `{revision}`，无正文时可用 `?revision=N` | 200 `{input}`。`deleteConversationInput` 软撤回至 `canceled`，保留正文与回执，释放未送达附件，取消相应排队协调流程 |
| `POST /inputs/:inputId/reconcile` | `revision, outcome, note?, evidenceRefs?`。`outcome` 取 `applied / rejected / canceled` | 200 `{input,record,conversation}`。`reconcileConversationInput` 仅处理 `unknown`，追加 `record.kind=input_reconcile` 并递增输入版本。其他状态 409 `RECOVERY_NOT_REVIEWABLE` |

编辑和撤回均要求 `accepted / queued` 且 `deliveryStage=idle`。已领取 `claimed`、交接中 `handing_off` 或已终结时返回 409 `INPUT_NOT_EDITABLE`，版本失配或提交时竞争返回 409 `VERSION_CONFLICT`。输入核对和 §3.5 的尝试恢复都要求至少一项非空说明或证据，`note` 最长 4000，`evidenceRefs` 最多 50 条，每条 1–512 字符，缺证据且说明空返回 400。核对只登记结果，重新投递需新输入。[修改与撤回](../../backend/src/work-conversation/service.ts#L5145) · [人工核对](../../backend/src/work-conversation/service.ts#L5443)

**收件人、动作和时机**

- `solo` 中 `auto / coordinator` 通常解析为唯一成员。`team` 中两者都可触发自动选仓，`ask / investigate` 汇总调查报告，`plan / modify` 走只读调查和方案。新目标可等待上一个流程，显式方案或修改目标可替代仍处于 `proposed / blocked` 的协调流程。已签收交付的自动追问走主成员的冻结证据路径。[选仓状态](../../backend/src/work-conversation/service.ts#L747) · [协调测试](../../backend/test/auto-coordinator.test.ts)
- `member` 必须传本会话 `members[].id`。`message` 是给成员的留言，团队留言必须定向。它随同成员的后续宿主输入交付，单独留言不会启动一次执行。`ask` 为默认值，服务端可按正文改判为 `plan` 或 `modify`。修改请求先生成待授权方案，普通文本和 @ 提及都无法授予写权限。[动作判定](../../backend/src/work-conversation/service.ts#L10291) · [留言合入](../../backend/src/work-conversation/service.ts#L10525)
- `timing` 默认 `auto`。定向成员有在途尝试或活动的非留言输入时解析成 `after_turn`，否则为 `immediate`。显式 `after_turn` 也走宿主队列。自动协调通常先取 `immediate`，协调流程需要等待时可转 `after_turn`。暂缓、接管和容量仍会延迟实际启动。[时机解析](../../backend/src/work-conversation/service.ts#L4692) · [调度顺序](../../backend/src/work-conversation/service.ts#L10188)
- `steer` 指向同会话、同成员的 `pending` 尝试，目标缺失返回 400，目标失配或已结束返回 409。自动协调目标缺少单一执行对象，或当前绑定缺少 PI RPC 协议、活动句柄、成功探测及 `nativeSteer=supported` 时返回 422 `CAPABILITY_UNSUPPORTED`。保留正文并让用户选择 `after_turn`。[插话校验](../../backend/src/work-conversation/service.ts#L4613)

**回执与状态**由 `receipt` 和投影共同呈现。`receipt` 含 `recipient, requestedAction, requestedTiming, effectiveTiming, state, effectiveAt`，独立发输入另含 `idempotentReplay`。`recipient` 可仍为 `auto`，已解析成员看 `input.resolvedRecipient`，协调进展看 `coordinator.selected`。`effectiveAt` 可能是时间串、`本轮结束后` 或 `当前执行的下一个安全边界`，按文本展示。[回执实现](../../backend/src/work-conversation/service.ts#L5116)

新输入通常在同一事务从 `accepted` 进入 `queued`。宿主交接可在同一事务推进至 `applied`，执行结果另看 `attempts[].outcome`。原生插话收到确认后为 `delivered`，验证实际采用后为 `applied`，明确拒绝为 `rejected`。已交接但失去确认的输入可能转 `unknown`。重启时 `queued + claimed` 可释放回队，遗留 `handing_off` 或 `delivered` 进入核对。`targetAttemptId` 是目标或等待对象，实际送达关联 `deliveredAttemptId`。[宿主交接](../../backend/src/work-conversation/service.ts#L11043) · [重启恢复](../../backend/src/work-conversation/service.ts#L13557) · [采用证据测试](../../backend/test/steer-evidence.test.ts)

### 3.4 会话动作、停止与调度

`POST /conversations/:conversationId/actions` 统一由 `conversationAction(conversationId, payload, key?)` 发送。正文是单个带 `action` 的对象，其余字段与 `action` 同级。§3.4–§3.6 列出当前支持的 16 种动作。成功均返回 HTTP 200，响应均有 `conversation`，表格列出其余 `data` 字段。`conversationView` 表示完整实时投影。`expectedConversationRevision` 取 `conversation.revision`，可选时也可传入做并发保护。下表 `reason?` 最长 2000 字符。[参数联合](../../backend/src/routes/conversations.ts#L103) · [服务分派](../../backend/src/work-conversation/service.ts#L5553)

| `action` | 除 `action` 外的请求字段 | 条件、效果与返回字段 |
| --- | --- | --- |
| `stop_current_run` | `attemptIds, expectedConversationRevision, reason?` | 1–100 个尝试 ID，去重后须精确覆盖本会话全部在途执行尝试。集合为空、遗漏或变化时拒绝。先追加 hold 并置 `paused`，再请求终止，保留队列。返回 `control,holdId,attempts:[{attemptId,state}],receipt:{status,attemptIds}`，初始状态 `requested` |
| `pause_dispatch` | `expectedConversationRevision?, reason?` | 在途尝试继续，新派发与新联调暂缓，仍可入队。返回 `control,holdId,idempotent`。版本校验通过且已有 hold 时复用它，`idempotent=true` |
| `resume_dispatch` | `holdId, expectedConversationRevision?, reason?` | 用最新 `activeHoldId`，过期或已解除返回 409。写 `resume` 控制，将状态改为 `active` 并重新调度。返回 `control,holdId:null,resumed:true` |
| `cancel` | `confirm:true, expectedConversationRevision, reason?` | 缺显式确认返回 400。永久取消，`accepted/queued` 转 `canceled`，`delivered` 转 `unknown`，取消排队及运行中的协调作业并请求停止在途执行。返回 `canceledInputs,attemptedStops:[{attemptId,state}]`。计数只含被取消的未送达输入 |
| `include_project` | `projectId, purpose, expectedConversationRevision`，目的 1–2000 字符 | 注册项目须存在。新增成员并更新关联工作回合的项目列表，写入只读调查目的，切换为 `team`，返回 `members`。重复项目也会记日志、将会话置为 `team` 并递增版本，成员按项目去重。前端只列尚未加入的项目 |
| `authorize` | `digest, planId?, planVersion?, expectedConversationRevision?`，摘要 16–128 字符，计划版本正整数 | 授权绑定特定方案内容。返回 `plan,authorization:{id,planId,planVersion,digest,authorizedAt},idempotent`。已授权且摘要仍匹配时可复用授权 |

**停止确认**应固定点击时的 `activeAttemptIds` 和会话版本。空数组在路由返回 400，服务端发现当前集合为空或不匹配返回 409 `VERSION_CONFLICT`。跟踪 `sourceKey=control:<holdId>` 条目的 `payload.receipts[]` 和原尝试的 `outcome`，全部终结后再更新控制条。`stop_current_run` 与 `pause_dispatch` 共用 `resume_dispatch`，恢复后仍检查授权、依赖、锁、接管和容量。`cancel` 后不能恢复。[调度控制](../../backend/src/work-conversation/service.ts#L7970) · [终止回执](../../backend/src/work-conversation/service.ts#L12763) · [队列与停止测试](../../backend/test/work-conversation.test.ts#L407)

**授权确认**页展示版本、摘要、项目、步骤的读写范围、依赖与验收标准。发送 `plan.id → planId`、`plan.version → planVersion`、`plan.digest → digest`。摘要绑定工作回合、计划身份与版本、摘要文字、来源输入、步骤内容及顺序、依赖和契约版本与校验值。服务端可按显式 `planId` 在当前工作回合内查找方案，未传时优先有未完成步骤的已授权或执行中的方案，否则取最新版本。[计划摘要](../../backend/src/work-conversation/service.ts#L3554) · [方案选择](../../backend/src/work-conversation/service.ts#L4500)

找不到方案返回 422 `ACTION_NOT_AVAILABLE`。已被替代、摘要或版本失配、旧版依赖未记录、授权后内容变化均可返回 409 `VERSION_CONFLICT`。依赖或契约无效分别返回 422 `PLAN_DEPENDENCIES_INVALID`、`PLAN_CONTRACTS_INVALID`，可展示 `details.issues`。新授权记录执行范围并触发调度，暂停期间可授权，执行需等恢复。新增项目只扩展调查范围，写入该项目需纳入新方案并重新授权。[加入项目](../../backend/src/work-conversation/service.ts#L8359) · [授权实现](../../backend/src/work-conversation/service.ts#L9134) · [错误摘要与重复授权测试](../../backend/test/work-conversation.test.ts#L700)

### 3.5 决策、重试、接管与恢复

| `action` | 除 `action` 外的请求字段 | 条件、效果与返回字段（另含 `conversation`） |
| --- | --- | --- |
| `decide` | `kind, targetId, resolution, decision?, expectedConversationRevision?`，公开说明 1–4000，决定最长 200 字符 | 取 `decisions[]` 的 `kind + targetId`。返回 `kind,targetId,decision,rejected,resolution,title,body,actor,approval?,conversationView`。已处理的审批返回 409 `APPROVAL_ALREADY_RESOLVED`，其他过期待决项通常返回 409 `VERSION_CONFLICT` |
| `retry_job` | `kind, jobId, expectedConversationRevision?`，作业 ID 1–256 字符 | 取 `retryableJobs[].kind` 和 `.id`，须属于当前工作回合。返回 `job,retryableJobs,retried:true,conversationView`。`job` 可能只有 `id,kind,label`，最新进展看投影 |
| `takeover` | `projectId, expectedImpactRevision, expectedConversationRevision?` | 取 `takeoverTargets[].projectId/currentImpactRevision`，须属于当前会话且未被接管。阻止该项目后续派发，运行中的尝试继续。返回 `takeover,takeovers,conversationView` |
| `project_note` | `projectId, token, body`，公开说明 1–2000 字符 | 取活动接管对象的 `token`。追加脱敏公开记录，返回 `takeover,note:{at,body},takeovers,conversationView`。此动作用接管凭据校验，额外会话版本字段会触发 400 |
| `handback` | `projectId, token, expectedImpactRevision, expectedConversationRevision?` | 使用当前接管令牌和重新核对的影响修订。交还后重新评估调度。返回 `takeover,takeovers,changed,conversationView`，顶层 `changed` 表示接管初始与交还时的影响修订是否不同 |
| `reconcile_recovery` | `attemptId, expectedRecoveryRevision, finding, note?, evidenceRefs?` | 用 `recovery[].attempt.id/recoveryRevision`，说明或证据见 §3.3。返回 `attempt,record,conversationView`，`record.kind=attempt_recovery`。输入核对另用 `/inputs/:inputId/reconcile` |

- **决定值**随对象类型变化。`case` 须属于会话且尚未进入 `resolved/rejected/decided`。`message` 须为 `pending` 且需要人工或有主题。`decision` 接受 `needs_human/pending`。这三类建议明确传 `accepted` 或 `rejected`，服务端将 `reject/rejected/deny/declined/decline` 视为拒绝，省略时默认 `accepted`。`approval` 须为 `pending` 且必须给出 `approved` 或 `rejected`，缺失或其他值返回 400。[决定分支](../../backend/src/work-conversation/service.ts#L6693)
- **重试**前查看作业状态。`coordinator_job` 和 `v5_coordinator_job` 要求 `failed`，后者还要求所属协调流程未取消，单仓调查重试保留其他仓已完成的证据。`run_finalization_job` 接受 `failed/retrying`，ID 格式 `<runId>:<正整数 attempt>`。归档重试最终按 Run 的当前尝试执行。状态已变更返回 409，找不到返回 404。协调视图的 `route/investigate/plan/report` 是子任务阶段，重试请求用 `retryableJobs` 的作业种类。[重试分支](../../backend/src/work-conversation/service.ts#L7305) · [归档处理](../../backend/src/run-manager.ts#L1169)
- **接管凭据**取自活动接管记录。`token` 和 `expectedImpactRevision` 都是 1–256 字符串。后者随计划、步骤、尝试、契约、协作事项、暂停状态等变化。令牌错误、重复接管、影响修订变化均可返回 409 `VERSION_CONFLICT`。刷新后重新核对，交还使用最新 `currentImpactRevision`。`takeover.token` 仅用于对应活动接管。[影响计算](../../backend/src/work-conversation/collaboration-store.ts#L462) · [接管与交还](../../backend/src/work-conversation/service.ts#L6994)
- **恢复核对**以尝试为单位。`recoveryState=none` 返回 422 `RECOVERY_NOT_REVIEWABLE`。仅 `recoveryReviewState=unreviewed/cleanup_required` 可处理，已解决或版本过期返回 409。`finding` 为 `cleanup_required` 时继续阻断签收，可再次核对。`no_side_effect / changes_preserved` 置 `resolved`。原恢复状态留存，核对版本递增，追加记录后由用户决定后续操作。[恢复分支](../../backend/src/work-conversation/service.ts#L8452) · [账本](../../backend/src/runs/attempt-ledger.ts#L434) · [核对测试](../../backend/test/work-conversation.test.ts#L1247)

### 3.6 联调、签收、返工与继续修订

以下四个请求都必须带 `deliveryRevisionId=currentDelivery.id` 和 `digest=currentDelivery.digest`（16–128 字符），均可再带 `expectedConversationRevision`。四种响应都含 `conversation,conversationView`。展示交付时用 `currentDelivery.evidence` 中的 `steps,contracts,evidenceItems,verification,joint`，查看历史签收依据用 `deliveries[]` 对应修订保存的证据。交付摘要覆盖方案、步骤、契约、公开证据与验证，动态联调结果另做门禁检查。[交付摘要](../../backend/src/work-conversation/collaboration-store.ts#L857) · [投影](../../backend/src/work-conversation/service.ts#L3390)

| `action` | 其余请求字段 | 条件、效果与其余返回字段 |
| --- | --- | --- |
| `run_joint_test` | `previousAttemptId?`，首次省略，重跑必填 `jointTest.latest.id` | 当前回合的 `pending` 交付，调度开放，Runner 有效，有可验证项目提交，通过联调门禁且无其他排队或运行中联调。返回 `attempt,jointTest`，创建新联调尝试后异步执行，结果看 `jointTest.latest.result/error/failureProjects` |
| `accept_delivery` | `actionId, reportSeq, reason?`。序号为非负整数，说明最长 2000 字符 | 从同一份 `pending` 交付取 `actionId/reportSeq`。校验四个绑定值并重算签收门禁。返回 `delivery,decision`，冻结证据，交付变为 `accepted`，当前工作回合完成，后续可基于已签收证据只读追问 |
| `rework` | `stepId, reason`，原因 1–2000 字符 | 当前回合 `pending` 交付，无在途执行尝试。步骤必须属于该计划，否则 404。重置责任步骤、下游依赖及受影响契约，原修订转 `rework_requested`，按原授权范围重新调度。返回 `delivery,decision,affectedStepIds` |
| `continue_revision` | `reason`，新修改目标 1–4000 字符 | 当前交付须为 `accepted`，无在途执行尝试及活动接管。返回 `previousDelivery,delivery,decision,missionId,episode`。在原会话创建新工作回合和下一版 `draft`。另发输入生成新方案，复核后授权 |

**联调按钮**取 `jointTest.canRun / canRerun`，再检查会话可写、非暂停、无 hold。至少两个不同项目有 `write + done + accepted` 步骤，或 `RELAY_INTEGRATION_REQUIRED` 开启时，联调为必需项。必需联调要求至少两个已验收写项目和两个有可验证提交的项目。可选联调只要有一个可验证的写项目提交、Runner 有效且其他启动条件齐全即可启动。`jointTest.state=stale` 表示最新联调与本次修订或环境失配。重跑遗漏、错传或首次多传 `previousAttemptId` 均返回 409 `VERSION_CONFLICT`。[联调条件](../../backend/src/work-conversation/collaboration-model.ts#L435) · [执行入口](../../backend/src/work-conversation/service.ts#L7594)

签收按钮要求当前 `pending`、会话可写、`deliveryGate.blockers` 为空。门禁检查方案授权和完成、步骤完成且已验收或豁免、报告与摘要一致、写步骤的执行与提交证据、验证结果、待决事项、在途尝试、失败作业、接管和恢复核对。收到 `joint.updated` 时刷新 `jointTest` 和 `deliveryGate.blockers`。`queued / running` 一律阻断签收，必需联调还须当前结果为 `passed`。可选联调的 `stale / failed` 本身不阻断签收，仍展示过期原因或失败检查。绑定失配返回 409 `VERSION_CONFLICT`，门禁未满足返回 409 `ACTION_NOT_READY`，可展示 `details.blockers`。无当前交付时签收返回 409 `ACTION_NOT_AVAILABLE`。[签收门禁](../../backend/src/work-conversation/collaboration-model.ts#L328) · [联调签收条件](../../backend/src/work-conversation/collaboration-model.ts#L577) · [签收](../../backend/src/work-conversation/service.ts#L5926) · [返工](../../backend/src/work-conversation/service.ts#L6145) · [继续修订](../../backend/src/work-conversation/service.ts#L6426) · [现有操作面板](../../frontend/src/features/conversations/ConversationActions.tsx#L253)

以下 JavaScript 只生成请求体。传入用户确认时的投影，授权与签收分别对应不同阶段。

```js
function authorizeBody(view) {
  const plan = view.plan
  if (!plan || plan.authorized || !view.capabilities.canEdit) throw new Error('请重新核对计划')
  return {
    action: 'authorize', planId: plan.id, planVersion: plan.version, digest: plan.digest,
    expectedConversationRevision: view.conversation.revision
  }
}

function acceptBody(view) {
  const delivery = view.currentDelivery
  if (!view.capabilities.canEdit || delivery?.state !== 'pending' || view.deliveryGate?.blockers.length !== 0) {
    throw new Error('请核对当前交付和阻断原因')
  }
  return {
    action: 'accept_delivery', deliveryRevisionId: delivery.id, digest: delivery.digest,
    actionId: delivery.actionId, reportSeq: delivery.reportSeq,
    expectedConversationRevision: view.conversation.revision
  }
}
```

### 3.7 附件与引擎能力

| 方法与路径 | 请求 | 响应与界面操作 |
| --- | --- | --- |
| `POST /attachments` | 必带幂等键和 `multipart/form-data`。`conversationId` 优先取表单字段，缺失时取查询串。单文件字段名 `file`，服务优先选该字段，否则取首个文件 | 201 `{attachment}`。`uploadAttachment` 返回内层记录。会话须可编辑，上传成功为 `ready`，把 `id` 加入当前草稿的 `attachmentIds`。按文件保留上传键 |
| `GET /attachments/:attachmentId` | 无正文 | 200 `{attachment}`。读元数据，已删或不存在返回 404。当前 `api.ts` 无单独元数据读取函数 |
| `GET /attachments/:attachmentId/content` | 无正文，可发 `Accept: */*` | 200 原始字节，`fetchAttachmentContent` 返回 Blob。服务端设置 `nosniff`、`private, no-store`。纯文本、Markdown、PNG、JPEG、WebP 用 `inline`，其余按 `attachment` 下载。文件缺失返回 404 `ARTIFACT_NOT_READABLE` |
| `DELETE /attachments/:attachmentId` | 无正文，幂等键可选 | 200 `{attachment}`，`state=deleted`。`deleteAttachment` 仅能移除无输入引用的 `ready / failed` 记录。已引用或上传中返回 409 `ATTACHMENT_INVALID`。待发输入先 PATCH 移除引用 |
| `GET /harnesses` | `force?` 允许 `1 / true / 0 / false`，前两种强制重探 | 200 `{items: HarnessDescriptor[]}`。`getHarnessDescriptors(force)` 查询 PI、DSH、OPENCODE。默认复用同引擎在途探测和相同可执行摘要的 60 秒内存缓存 |

`AttachmentRecord` 含 `id,conversationId,author,inputId,itemId,filename,mime,sizeBytes,checksumSha256,state,expiresAt,createdAt,updatedAt`。服务端取文件基础名，清理控制符与分隔符，最多保留 180 字符。空文件返回 400。跨会话引用返回 404，已过期、已被其他输入占用、类型或业务限额不符返回 409 `ATTACHMENT_INVALID`。上传后只有真正发出 `attachmentIds` 才会绑定输入。[附件路由](../../backend/src/routes/attachments.ts#L67) · [附件服务](../../backend/src/work-conversation/service.ts#L4932) · [附件测试](../../backend/test/work-conversation.test.ts#L977)

| 限制 | 当前默认值和行为 |
| --- | --- |
| 整包大小 | Fastify `RELAY_REQUEST_BODY_LIMIT_BYTES` 默认 1 MiB，范围 1 KiB–16 MiB，含 multipart 开销。先于单文件限制生效，超过整包限制返回 413 |
| 文件与数量 | `MATRIX_ATTACHMENT_MAX_BYTES` 默认 10 MiB。`MATRIX_ATTACHMENT_MAX_COUNT` 默认 20，同时限制单次输入附件数、同会话 `uploading + ready + attached` 记录总数。`MATRIX_ATTACHMENT_RETENTION_DAYS` 默认 7，引用时检查 `expiresAt` |
| MIME | `MATRIX_ATTACHMENT_MIME_TYPES` 默认 `text/plain,text/markdown,application/json,image/png,image/jpeg,image/webp,application/pdf`。小写后精确匹配。上述四个 `MATRIX_ATTACHMENT_*` 配置均可回退读取同后缀 `RELAY_ATTACHMENT_*` |
| 附件到模型 | 宿主文本默认单个内联最多 64 KiB、合计 128 KiB，超限提供截断预览及路径。二进制只传路径和元数据，原生能力为 `unverified`。运行中插话若带未支持的附件，入队后还可能转 `rejected` |

引擎描述含 `harness,version,executableDigest,protocol,probe,capabilities,hostCapabilities,limits?`。`probe` 返回 `state,checkedAt,reason?,evidenceRef?`。原生能力按 `supported / unsupported / unverified` 展示，读取 `nativeSteer, nativeFollowUp, continueNativeSession, cooperativeInterrupt, enforcedReadOnly` 和 `attachments.input.afterTurn/steer`。流式粒度另读 `capabilities.streaming`，宿主队列、停止和暂缓看 `hostCapabilities.hostQueue/hostStop/dispatchPause`。[限额](../../backend/src/env.ts#L105) · [附件拼装](../../backend/src/work-conversation/prompt-attachments.ts) · [执行中附件校验](../../backend/src/work-conversation/service.ts#L13006) · [能力探测](../../backend/src/harnesses/probe.ts#L251)

普通成员回合按项目 `allowedHarnesses` 顺序选择第一个受支持且已启用的引擎，取全局引擎配置或原生默认值，再检查握手结果和只读能力。PI 对应 `pi-rpc-jsonl`，DSH 对应 `dsh-headless-json`，OPENCODE 对应 `opencode-run-json`。当前 OPENCODE 的 `enforcedReadOnly` 为 `unverified`，握手成功仍无法通过该只读派发检查。已签收后的冻结证据追问还要求 PI 的无工具路径。投影中检查 `input.state/reason` 以显示受理后的拒绝原因。[引擎选择](../../backend/src/work-conversation/service.ts#L10406) · [宿主执行检查](../../backend/src/work-conversation/service.ts#L10665)

### 3.8 规范与当前实现的差异

| 联调点 | 当前请求或判定依据 |
| --- | --- |
| 修改动作的幂等键 | §2.3 列出的三个入口强制检查，其余 §3 写接口可省。`expectedRevision` 也未提供通用版本保护 |
| 旧任务接手、加入项目 | 接手回执字段为 `migratedHoldId / legacyHoldId`。`include_project` 的并发字段为 `expectedConversationRevision`，仅传 `revision` 会校验失败 |
| 联调重跑、失败重试 | 重跑字段为 `previousAttemptId`。归档作业在 `retrying` 时也可请求重试。强制联调按验收写项目数和环境配置判断 |
| 恢复核对 | 规范要求说明与非空证据，服务端校验为两者至少一项。输入核对用独立 POST 路径，`reconcile_input` 未注册为动作 |
| 附件归属 | 上传作者由服务填 `user`，校验和由服务计算。元数据和内容读取按附件 ID 查找，使用全局 HTTP 鉴权，当前处理器未单独校验参与者身份 |
| 严格对象 | `decide, takeover, handback, project_note, retry_job, run_joint_test, accept_delivery, rework, continue_revision` 会拒绝额外字段。其余动作会剥离未识别字段，统一追加无关参数可能被拒绝或忽略 |

规范 §5.3 · 交接记录 · [动作校验](../../backend/src/routes/conversations.ts#L103) · [协作动作测试](../../backend/test/m4-collaboration.test.ts)

<a id="v5-smoke"></a>

### 3.9 可复制的单仓联调起点

本地控制面已有注册项目时，在 Node.js ≥ 24.9.0 的终端中运行。示例默认取第一个项目，也可用环境变量 `STUDIO_PROJECT_CODE` 选择项目。启用鉴权时从当前进程的 `RELAY_AUTH_TOKEN` 读取令牌。脚本创建真实会话，先暂停调度，再向该仓成员发送 `message` 留言并读取投影。可在队列检查回执，全程无需启动模型或授权代码写入。重新运行会生成新键和新会话。[项目读取](../../backend/src/routes/projects.ts#L22) · [输入示例测试](../../backend/test/work-conversation.test.ts#L407)

```bash
node --input-type=module <<'JS'
import { randomUUID } from 'node:crypto'

const base = 'http://127.0.0.1:4080/api/v1'
const token = process.env.RELAY_AUTH_TOKEN
async function api(path, body, key) {
  const response = await fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      Accept: 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(body ? { 'Content-Type': 'application/json', 'Idempotency-Key': key } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  })
  const result = await response.json()
  if (!response.ok || !result.ok) throw new Error(JSON.stringify(result.error))
  return result.data
}

const { items } = await api('/projects')
const code = process.env.STUDIO_PROJECT_CODE
const project = code ? items.find(item => item.code === code) : items[0]
if (!project) throw new Error('请先在本地登记项目，或核对 STUDIO_PROJECT_CODE')
const draft = await api('/conversations', { projectId: project.id, title: '工作台联调' }, randomUUID())
const path = '/conversations/' + encodeURIComponent(draft.conversation.id)
const member = draft.members.find(item => item.projectId === project.id)
if (!member) throw new Error('未获得本仓会话成员')
const paused = await api(path + '/actions', {
  action: 'pause_dispatch', expectedConversationRevision: draft.conversation.revision,
  reason: '检查定向留言和队列投影'
}, randomUUID())
const sent = await api(path + '/inputs', {
  clientId: randomUUID(), body: '请将此条保留为联调留言。',
  recipient: { mode: 'member', memberId: member.id },
  requestedAction: 'message', timing: 'after_turn'
}, randomUUID())
const view = await api(path)
const queued = view.inputs.find(item => item.id === sent.input.id)
if (view.activeHoldId !== paused.holdId || queued?.state !== 'queued' || queued.resolvedRecipient !== member.id) {
  throw new Error('请刷新会话，核对暂停状态、收件人与队列')
}
console.log({ conversationId: view.conversation.id, holdId: view.activeHoldId,
  receipt: sent.receipt, inputId: queued.id, queuePosition: queued.queuePosition })
JS
```

运行后会话为 `paused`，`receipt.effectiveTiming` 为 `after_turn`，留言的 `state` 为 `queued`。可用返回的会话 ID 重读投影，取该输入的当前版本调用 `DELETE /inputs/:inputId` 撤回。

<a id="runtime"></a>

## 4. 事件、读模型与前端同步

工作台按 `conversationId` 保存会话状态。左栏取会话列表，主线程、队列、协作图和交付抽屉共享一份 `ConversationProjection`。SSE 通知前端哪些数据有变，写操作的结果以服务端回执和刷新后的投影为准。前端直接复用后端类型，新增字段先更新共享契约。[会话类型](../../backend/src/types/work-conversation.ts) · [前端类型入口](../../frontend/src/types.ts) · [现有会话页](../../frontend/src/features/conversations/ConversationPage.tsx)

### 4.1 SQLite v29 与标识符

启动时检查 `PRAGMA user_version` 并逐版迁移。v24 引入工作会话，v25 增补投递目标、排队序号和步骤权限，v26 支持 `plan` 输入，v27 绑定契约两端，v28 增补交付、联调、接管和回放，v29 增补自动协调。旧 `conversations / conversation_entries` 服务 Mission 记录，V5 时间线写入 `work_conversation_items`。[迁移入口](../../backend/src/migrations.ts) · [V5 表和触发器](../../backend/src/work-conversation/schema.ts) · [基础表](../../backend/src/db.ts)

| 实体与表 | 关系、约束 | 对接时使用的值 |
|---|---|---|
| `work_conversations` | `id` 主键，`code` 唯一。`kind` 为 `solo / team`，`state` 为 `active / paused / archived / canceled` | `primaryProjectId / spaceId / activeMissionId` 可空。新会话必须选仓，主仓取去重后的首个项目。改名及会话动作使用 `conversation.revision` |
| `work_conversation_members` → `projects` | 每个会话每个项目最多一名成员。新建或加入时复制默认 Agent 的标识、名称和角色 | 用 `member.id` 投递，用 `projectId` 关联仓库，用 `projectCode` 展示。`customAgentId` 是可空的档案引用 |
| `mission_links` → `missions` | 一个 Mission 只能归属一个工作会话，`owner` 为 `v5 / legacy`。同一会话可有多轮 `episode` | 当前轮取 `activeMissionId`，历史轮查 `missions[].{missionId,episode,role,owner}`。继续修订可换 Mission，保留会话 ID |
| `user_input_queue` | `(work_conversation_id,client_id)` 唯一。正文、收件人、时机、附件、上下文和 `expectedRevision` 等参与输入指纹 | `clientId` 关联本地待发记录。`input.id` 定位队列项，用 `input.revision` 编辑、撤回或核对。`expectedRevision` 是记录对象，单独的操作版本仍需传入 |
| `conversation_dispatch_controls` | 每次 `hold / resume` 记录原因、操作者和时间。恢复记录的 `targetHoldId` 指向暂停记录 | 调度取最新控制记录及 `activeHoldId`。会话仍可在暂停调度时接收排队输入 |
| `work_conversation_items` | 每个会话内 `source_key` 和 `seq` 各自唯一。新项取最大序号加一。同一来源更新原行，`itemRevision` 递增 | `item.id` 作列表键，`seq` 排序和引用，`sourceType + sourceId` 回查领域对象。更新可能只改正文或载荷 |
| `attachments` | 必属一个会话，可关联 `input_id / item_id`。状态为 `uploading / ready / attached / deleted / failed` | 客户端保存 `id,filename,mime,sizeBytes,checksumSha256,state,expiresAt`。存储键留在服务端 |
| `runs` → `run_attempts` → `run_attempt_steps` | `(run_id,attempt_no)` 唯一，步骤主键 `(attempt_id,step_index)`。运行可有 `current_attempt_id`。尝试和步骤禁删，结算后锁定 `outcome` | `runId` 查运行，`attempt.id` 定位一次实际执行。`stepIndex` 是工具活动序号，计划步骤用 `stepId`。`run_events / artifacts` 的 `attempt_id` 可空 |
| `harness_bindings` | 每个 `(会话,成员,项目)` 只允许一个 `active` 绑定，还可能为 `retired / incompatible / lost` | `bindingId` 关联引擎、协议、版本、配置快照、原生会话与工作树。`nativeSessionId` 可空。切引擎或失去绑定后读取回复的 `contextMode` |
| `reconciliation_records` | 按 `kind,subjectId,subjectRevision` 记录核对依据、决定、操作者。仅追加 | `input_reconcile` 对应输入，`attempt_recovery` 对应执行尝试。恢复核对取 `attempt.recoveryRevision` |
| `conversation_coordinator_states / conversation_coordinator_jobs` | `goal_input_id` 唯一。一个目标可产生多个 `route / investigate / plan / report` 作业 | `coordinator.id` 标识目标流程，`jobs[].id` 用于重试，`inputId / attemptId` 可空。后台的租约和 `generation` 用来排除过期回调 |
| `mission_plans / mission_steps / mission_interfaces` | 方案含有序步骤及依赖。契约连接 `provider_step_id / consumer_step_id`，记录交付和验证的尝试 | `conversation_plan_authorizations` 按会话、Mission、方案、版本、摘要和范围记授权。绑定 `plan.id / version / digest`，契约另有 `id / version / checksum` |
| `conversation_cases / conversation_case_events` | 事项记录请求方、目标、阻塞、关联步骤及证据，事件仅追加 | `cases[].state` 为 `sent / answered / escalated / decided / rejected / resolved`。待处理动作从 `decisions[].kind + targetId` 取目标 |
| `conversation_project_takeovers` | 每个会话中的项目最多一条未交还记录，`token` 唯一 | `takeoverTargets` 给出当前影响版本。接管后再取 `takeovers[].currentImpactRevision` 和对应令牌，交还后查看 `changed / finalRevision` |
| `delivery_revisions / delivery_decisions` | 修订号分别在会话内和 Mission 内唯一。修订禁删，`accepted` 冻结，决策仅追加 | `currentDelivery.id / revision / digest` 指定交付。`reportSeq` 指向会话时间线，`actionId` 标识签收动作。决策为 `accepted / rework / continue_revision` |
| `joint_test_attempts` | `(mission_id,revision,attempt)` 唯一。`passed / failed / interrupted / unknown` 终态冻结 | `jointTest.revision` 是字符串摘要。`latest.id` 标识一次联调，`latest.attempt` 是该摘要下的次数。与成员执行尝试分开索引 |
| `conversation_collaboration_snapshots` | `(work_conversation_id,cursor)` 唯一，记录 `as_of,projection_json,label`，只追加 | `replay.snapshots[].cursor` 供历史查看。事件总线另存 `sse_events`，两者独立编号 |

所有业务 ID 按不透明字符串传递。附件和执行尝试都可能以 `ATT-` 开头，缓存键应含对象类型。`conversation.revision` 只在部分操作时增加，判定时间线或队列变化还需各自版本。[会话服务](../../backend/src/work-conversation/service.ts) · [尝试账本](../../backend/src/runs/attempt-ledger.ts)

### 4.2 读模型和页面绑定

| 界面 | 读取范围与结构 | 渲染、操作依据 |
|---|---|---|
| 左栏与快速切换 | `listConversations` → `WorkConversationListItem[]`。只列已有输入的会话。`q` 匹配 `title / titleEn / code`，`projectId` 匹配任一成员项目 | 展示 `memberCount,pendingInputCount,activeAttemptCount,lastItemPreview,activeHoldId`。预览取末项正文，缺失或为空串时返回 `null`。连续空白压成一个空格，超过 160 个 UTF-16 码元时截取前 160 个，再追加换行和 `…[truncated]`。跨项目名、成员名和模型的搜索需另合并项目和档案结果。[列表映射](../../backend/src/work-conversation/service.ts#L2314) · [截断函数](../../backend/src/util.ts#L112) |
| 会话头 | `getConversationProjection` → `conversation,members,missions,phase,phaseLabel,phaseLabelEn`。普通投影最近 60 个 `items` | 顶层阶段通常为 `investigate / plan / execute / verify / delivery`。类型另含 `direct-answer`。团队的选仓、分析、等待授权等细节取 `coordinator.phaseLabel` |
| 输入框和队列 | `inputs` 含所有 `accepted / queued / delivered / unknown` 和最近 200 条其他状态，合并后按创建时间升序。`attachments` 取最早 100 条未删除记录 | 左栏待处理数只计前三种状态。队列另显示 `unknown` 待核对。按 `queuePosition` 标明顺位，附件可按已知 ID 取内容。记录窗口外的数据可能仍存在 |
| 控制条 | `capabilities.{canEdit,canSend,canStop,canPause,canResume,canCancel,reason}`，`activeHoldId,dispatchControl,activeAttemptIds` | `active / paused` 可编辑和发送。暂停新派发取 `canPause`，停止当前执行取 `canStop` 和精确尝试集合。恢复使用有效 hold。归档、取消和回放置为只读 |
| 成员运行详情 | `attempts` 最新 100 次，按 `startedAt` 倒序。`activeAttemptIds` 从这批 `pending` 中提取。`bindings` 按最近使用排序 | 展示 `harness,protocol,engineVersion,worktree,baseCommit,headCommit,startedAt,endedAt,progressAt,lastOutputAt`。运行时钟按时间戳推算，心跳只代表进程活性 |
| 协调员 | `coordinator.goalInputId,selected,excluded,summary,currentJob,jobs,planId,reportItemSeq,error` | `selected[]` 给出 `projectId,memberId,focus,reason,status,inputId,attemptId,summary,evidenceSeqs`。排除项保留理由。作业状态取 `queued / running / completed / failed / canceled` |
| 审批与待办 | `plan.authorized,authorizationId,steps[]`，`decisions[],cases[],retryableJobs[],recovery[]` | 区分方案授权、事项决策、失败作业重试、恢复核对。`decisions[].kind` 为 `case / message / decision / approval`。`blocking` 用于提示，签收条件以投影的阻塞项为准 |
| 人工接管 | `takeoverTargets[],takeovers[]` | 展示 `active,blocked,runningAttemptIds,queuedInputCount,notes`。已接管项目暂缓后续执行，交还后刷新方案及影响版本 |
| 交付与验收 | `deliveries,currentDelivery,deliveryDecisions,deliveryGate,jointTest,deliveryFollowup` 均按可选字段处理 | 交付状态有 `draft / pending / accepted / rework_requested / superseded`。`deliveryGate.enabled` 表示存在方案或交付。签收还需实时、当前 `pending`、报告及动作标识齐全且 `blockers` 为空。已签收后依据 `deliveryFollowup.available` 和引擎能力呈现追问 |

**输入与执行分开显示。** `requestedAction` 支持 `ask / investigate / plan / modify / message`，`ask` 可能按正文归为方案或修改。`requestedTiming` 取 `auto / after_turn / steer`，服务端在 `receipt.effectiveTiming` 给出 `immediate / after_turn / steer`。团队自动目标通常交给协调员，明确成员时按该成员的忙闲状态排队。已签收交付的团队自动追问转主成员。`message` 是随匹配成员后续回合带入的留言，团队留言需指定成员。[调度实现](../../backend/src/work-conversation/service.ts) · [输入框状态](../../frontend/src/features/conversations/model.ts)

| 观察到的状态 | 服务端语义 | 前端动作 |
|---|---|---|
| `accepted → queued` | 受理后入队，普通提交常直接返回 `queued`。`queueSeq` 为持久顺序，`queuePosition` 从 1 排列已受理及排队项 | 展示 `resolvedRecipient,targetAttemptId,reason`。仅在实时、会话允许编辑、该项 `canEdit` 且 `deliveryStage=idle` 时编辑或撤回 |
| `idle → claimed → handing_off` | 这是投递阶段，`deliveryGeneration` 随领取变化。交接前过期可释放，交接后去向不明会进入核对流程 | 排队位置只表达顺序。成员忙闲、接管、插话优先级、步骤依赖均影响实际启动时间 |
| `delivered → applied` | `host_attempt` 可在一次事务内送达并采用，协调目标可直接转为采用，容量忙时可重新排队。`native_steer` 需等引擎采用证据。类型还预留 `native_follow_up` | 分别展示 `deliveredAt,deliveredAttemptId,appliedAt`。是否完成工作看 `attempt.outcome`，普通 `after_turn` 走宿主队列 |
| `rejected / canceled / unknown` | 前两项为拒绝或撤回、取消。`unknown` 可能来自交接超时、重启、插话缺少采用证据 | 展示原因，保留原文。`unknown` 由用户核对为 `applied / rejected / canceled`，自动重试可能重复执行 |
| `attempt.outcome` | `pending` 进行中，`completed / passed / failed / canceled` 已结算。`recoveryState` 为 `none / interrupted / unknown` | 恢复复核状态另取 `recoveryReviewState`，`unreviewed / cleanup_required` 进入待办，`resolved` 展示处理记录。读取 `recovery[].records` 查看证据 |

### 4.3 时间线、协作镜头和证据

`WorkConversationItem` 以 `kind` 选择组件，再按 `sourceType` 解读 `payload`。`body,authorRef,sourceId` 可空，`payload` 在契约中是 `Record<string,unknown>`，缺字段时回退到正文和来源。以下为紧凑的时间线单项示例，ID 为示例值。[时间线读写](../../backend/src/work-conversation/store.ts) · [交付证据组装](../../backend/src/work-conversation/collaboration-model.ts)

```json
{
  "id": "ITM-R6AT94", "conversationId": "CNV-7B6A91", "seq": 17,
  "kind": "activity", "sourceType": "attempt_activity", "sourceId": "ATT-4G2H3N",
  "sourceKey": "attempt:ATT-4G2H3N:activity:1", "authorRef": "member:MEM-B346AE",
  "body": "读取 src/orders.ts", "itemRevision": 1,
  "payload": {"attemptId":"ATT-4G2H3N","stepIndex":1,"tool":"read","state":"completed","summary":"读取 src/orders.ts","compact":true},
  "createdAt": "2026-12-01T10:00:00.000Z", "updatedAt": "2026-12-01T10:00:01.000Z"
}
```

| 类型与典型来源 | 展示与联动 |
|---|---|
| `message` · `user_input / attempt_reply` | 用户项按 `payload.inputId,clientId,status,revision` 匹配回执。公开回复按 `attemptId,group` 聚合，`contextMode=native / rebuilt` 标示续接或重建。服务端已经合并文本，收到同一项时替换正文 |
| `activity / system` | `attempt_activity` 用 `attemptId + stepIndex` 串起工具开始和结束。`member_include / dispatch_control` 等系统项保留成员范围和调度变更的原因 |
| `plan / collaboration / decision` | 从 `plan_proposal,plan_authorization,coordinator_route,coordinator_report,contract_delivery,contract_verification,conversation_decision` 等来源定位方案、分工、契约与决策记录。按实际 `kind` 分组 |
| `change` · `attempt_change` | 读取 `projectId,planId,stepId,attemptId,commit,baseCommit,patchHash,files,patch`。`files[]` 提供 `path,additions,deletions,status`。时间线补丁最多约 20 万字符，哈希来自截断前的补丁 |
| `test` · `attempt_test` | 工具返回能解析的结果才生成 `passed,failed,total,summary`。缺少记录时显示“未记录”。端到端结果取 `jointTest.latest.result.checks`，按 `failureProjects` 关联失败仓库 |
| `delivery / recovery` | `currentDelivery.evidence` 为 `DeliveryEvidenceV5`，内部格式 `version=1`。用 `steps[].evidenceItemSeqs` 关联 `evidenceItems[].seq`，按 `contracts[]` 查提供和验证的尝试，`verification.checks` 查汇总，`joint` 是联调摘要。证据摘录正文最多 6,000、补丁最多 60,000 字符。恢复记录按输入或尝试 ID 追溯 |

| [样稿](./matrix-studio.html)镜头 | 实际前端映射 | 数据来源与空态 |
|---|---|---|
| 星图 `map` | `lens=star`，`StarGraph` | `buildCollabModel` 生成 `member:<memberId>` 与 `step:<stepId>` 节点。按项目关联成员，`dependsOn` 形成上游到下游的边，`blockedBy` 补充阻塞原因。无步骤先展示成员和选仓结果。契约、检查卡可从证据派生 |
| 蜂群泳道 `swarm` | `lens=swarm`，`SwarmRunView` | 按成员列出当前步骤、尝试和最新活动，使用 `startedAt / endedAt` 定位时间，未分配步骤单列。缺失时间或依赖时保留未知状态 |
| 通信 `people` | 现有镜头枚举缺此项 | 可用 `cases[].events`、`decisions`、协调员报告和 `items` 中的协作、留言、决策记录聚合。成员间独立聊天室和已读回执仍缺接口 |
| 列表 `list` | `lens=list`，`CollaborationList` | `listGroups` 按成员及未分配分组。检查器共用 `nodeById`、证据和上游关系。依赖缺失、自引用、环和已有阻塞分别呈现 |

团队视图可深链到 `#/conversations/CNV-7B6A91?surface=collaboration&lens=star&node=step%3ASTP-6K3J7W&at=8`。移除 `at` 后回到实时。节点追问从所属成员构造 `recipient`，无所属成员时转协调员。`contextRefs` 中的 `record` 可带 `conversationId,projectId,nodeId,stepId,attemptId,seq`。引用 Diff 行时传 `path,commit,patchHash,startLine`，行号从 1 起，`endLine` 可选。投影标 `stale` 时让用户重新选取修订。[协作模型与路由](../../frontend/src/features/conversations/collabModel.ts) · [协作组件](../../frontend/src/features/conversations/CollaborationWorkspace.tsx)

### 4.4 游标与回放

| 数据域 | 游标与排序 | 补取规则 |
|---|---|---|
| 会话列表 | `nextCursor` 为字符串偏移量或 `null`，按更新时间、创建时间、行号倒序。默认 30，上限 100 | 原样带回 `cursor`。有新会话或顺序变化时重刷首屏并按会话 ID 去重，过滤条件改变时重置 |
| 会话时间线 | `GET /conversations/:conversationId/items` → `{conversationId,items,highWater,hasMore}`。`before / after` 二选一，非负整数。默认 60，范围 1–200 | 无游标取最近一页，`before` 取严格更早，`after` 取严格更新，返回均按 `seq` 升序。向前翻用首项序号，向后补用末项序号。`hasMore` 只表示当前方向还有记录 |
| 会话高水位 | `itemHighWater` 与分页的 `highWater` 均取本会话最大 `seq`，空时 0。`itemsHasMore` 表示投影之外仍有旧项 | `unreadBoundary` 当前等于高水位，`readAnchor` 为末项 `{itemId,seq}` 或 `null`。个人阅读位置需客户端另存。原项更新不推高水位 |
| 事件总线 | `Last-Event-ID / after` 指全局 SSE 序号。作用域过滤和瞬时事件都会产生跳号 | 连接恢复后重新读取投影。SSE 序号与 `item.seq`、Mission 记录的 `highWater` 各自计数 |
| 协作快照 | `GET /conversations/:conversationId/collaboration?at=8`。`at` 是本会话正整数快照游标。可选范围取最近 200 条 `replay.snapshots`，回传顺序从早到晚 | 省略 `at` 返回 `mode=live,cursor=null`。实时协作与写入历史快照时的时间线窗口均为最近 200 项。`latestCursor` 可空 |
| 运行证据 | 运行事件分页带最后一条 `RunEvent.id`，日志带 `nextOffset`，列表按 `offset` | 按 `runId` 分别保存，日志偏移单位为行。回放只展示所选快照所含证据 |

回放返回 `{conversationId,cursor,asOf,mode,coverage,projection}`。命中指定快照为 `complete`，区间内缺点取最近的较早快照并标 `partial`。此时 `cursor` 仍为请求值，显示 `asOf` 和 `projection.replay.unavailableReason`。历史快照列表只显示至请求时点的项，`latestCursor` 仍指当前最新。无快照、越界、损坏分别返回 409 `REPLAY_UNAVAILABLE / REPLAY_CURSOR_OUT_OF_RANGE / REPLAY_SNAPSHOT_INVALID`。[快照查询](../../backend/src/work-conversation/collaboration-store.ts) · [回放测试](../../backend/test/m4-collaboration.test.ts)

回放投影将六个 `capabilities` 开关全部关闭。前端进入历史路由即禁用发送、上传、队列编辑、审批、接管、重试、历史翻页及所有写入口。实时订阅可继续刷新独立缓存并显示“有新进展”。退出回放先刷新实时投影，成功后解除只读。回放只影响这次读取，独立写请求仍由服务端按实时状态校验。

### 4.5 SSE 线协议与事件表

`GET /api/v1/events/stream?conversationId=CNV-7B6A91&after=1038` 返回 `200 text/event-stream`。可选过滤项为 `conversationId,missionId,runId`，同时提供时取交集。过滤检查事件的作用域列，`payload` 中存在同名值也可能没有对应的作用域。当前 HTTP 路由未接入 `projectId` 过滤。只看一个会话时单传 `conversationId`，避免漏收仅带会话作用域的事件。[流路由](../../backend/src/routes/system.ts) · [帧格式与过滤](../../backend/src/routes/helpers.ts) · [事件总线](../../backend/src/events.ts)

```text
: connected

id: 1041
event: activity.updated
data: {"conversationId":"CNV-7B6A91","attemptId":"ATT-4G2H3N","stepIndex":1,"state":"completed"}

id: 1045
event: dispatch.updated
data: {"conversationId":"CNV-7B6A91","activeHoldId":null}

: ping

```

每帧以空行结束，`id` 对应 `BroadcastEvent.seq`，`event` 对应 `type`，`data` 只序列化 `payload`。其余内部字段 `createdAt,missionId,projectId,runId,conversationId` 仅在业务载荷本身带出时可见。首行及心跳是注释。心跳取已启用引擎的最小有效 `heartbeatSec`，无有效值时为 15 秒。浏览器按事件名注册 `addEventListener`，从 `MessageEvent.lastEventId` 读序号。

| 工作会话事件 | `data` 中的主要字段 | 前端处理 |
|---|---|---|
| `conversation.updated` | `{conversation:WorkConversation}` | 更新摘要，按 `conversation.id` 刷新投影和列表。旧 Mission 同名事件另见下表 |
| `input.updated` | `{input:UserInput}` | 按 `input.conversationId` 归属。`queuePosition / canEdit` 是投影计算值，重新读取 |
| `item.updated` | `{conversationId,item:WorkConversationItem}` | 按项 ID 和 `itemRevision` 合并。缺项或载荷异常时重新拉取 |
| `attachment.updated` | `{conversationId,attachment:AttachmentRecord}` | 刷新上传、删除状态和草稿引用 |
| `attempt.updated` | `{conversationId,attempt:RunAttempt}` | 刷新运行卡、插话目标和恢复区 |
| `activity.updated` | `{conversationId,attemptId,stepIndex,state,tool?,summary?}` | 开始时 `running`，结束时 `completed` 可省略工具和摘要 |
| `dispatch.updated` | `{conversationId,activeHoldId?,control?,state?}` | 可能只有会话 ID，取消时可带 `state=canceled`。重取有效暂停记录 |
| `plan.updated` | `{conversationId,planId,state,version?,digest?,stepId?}` | 重新读取完整步骤、依赖和授权版本 |
| `authorization.updated` | `{conversationId,planId,authorizationId,authorized:true}` | 刷新方案和可执行步骤 |
| `decision.updated` | `{conversationId,kind,targetId,rejected,resolution}` | 刷新 `cases / decisions / deliveryGate` |
| `takeover.updated` | `{conversationId,takeover,action,changed?,note?}` | `action` 为 `takeover / handback / project_note`。刷新受影响项目和队列 |
| `job.updated` | `{conversationId,jobId,kind,retried:true}` | 刷新失败作业与协调员进展 |
| `recovery.updated` | 带 `conversationId`，按对象带 `inputId / attemptId / jointAttemptId`，可有 `kind,state,attempt,record` | `state=unknown` 进入核对区。按对象重新取状态和证据 |
| `joint.updated` | `{conversationId,missionId,attempt:JointTestAttempt,running}` | 同步联调历史、修订和签收阻塞原因 |
| `delivery.updated` | `{conversationId,delivery,decision,previous?,missionId?,affectedStepIds?}` | 同步签收、返工范围、下一轮 Mission 和交付修订 |

其他事件在总线和旧工作面复用。按过滤条件订阅时只会收到匹配作用域的部分，公共事件名要校验载荷结构。[现有订阅函数](../../frontend/src/api.ts) · [全局事件处理](../../frontend/src/state/useEventStream.ts)

| 作用域 | 事件名和数据用途 |
|---|---|
| 运行 | `run.updated` 带 `{runId,patch}`，`run.event.appended` 带 `{runId,event}`，另有 `run.step.updated / run.finalization.updated / run.diff.updated / artifact.created`。`run.log.chunk` 的 `{runId,lines,offset}` 仅实时发送 |
| 配置与项目 | `project.created / project.lock.changed / harness.probed / agent.updated / space.updated / ticker.emitted / approval.created / approval.decided`。`coordinator.capacity` 和 `space.coordinator.changed` 是瞬时通知 |
| Mission | 同名瞬时 `conversation.updated` 带 `{missionId,highWater}`。另有 `analysis.updated / analysis.failed / plan.updated / step.updated / progress.updated / verification.updated / joint.updated / decision.updated / interface.updated / mission.canceled` |
| 线程与交接 | `thread.updated / edge.updated / turn.updated / relation.updated / memory.updated / collaboration.message / collaboration.escalation / collaboration.escalation.resolved / collaboration.handoff.frozen / collaboration.handoff.updated / collaboration.protocol_warning / collaboration.risk_gate` |
| 任务编排 | `brief.updated / proposal.updated / proposal.materialized / assignment.confirmed` |

`Last-Event-ID` 请求头优先于 `after`。服务端先按序补发严格大于游标的留存事件，再接实时流。无游标从 0 开始，跳过历史日志块。超出当前进程序号上界时从 0 重放。单次连接只查一次，最多 **5,000** 条，没有滚动补齐和截断标记。启动时及每 6 小时清理超过 7 天的 SSE 与请求幂等记录、超过 30 天的 ticker。瞬时事件共享编号但不入库，重启后尾部序号可能被复用。[维护逻辑](../../backend/src/app.ts) · [旧 Mission 同步](../../backend/src/conversation/sync.ts)

### 4.6 客户端现状与同步步骤

| 场景 | 现有客户端 | 接入新工作台时的处理 |
|---|---|---|
| 首屏、事件到达 | 会话页先取 40 条会话，读取选中投影和首次能力描述。`subscribeToEvents(handlers,{conversationId})` 在打开连接和收到事件时合并 120 ms 内的刷新，重新取投影和列表。页面可见时每 4 秒刷新投影 | 首次快照与订阅可能交错，连接打开后用新快照校准。左栏跨会话更新还需独立刷新列表。引擎配置变化后重新取能力，更新页内缓存 |
| 重连和去重 | `EventSource` 在同一实例上自动重连。现有封装的 `scope` 只接三个 ID，手动重建连接会丢掉实例保存的游标。会话页按通知刷新，旧 `useEventStream` 另用 Mission 快照水位 | 需跨实例续传时给封装补 `after` 参数。每个作用域单独保存最近的事件 ID，在本次连接中去重。重连、后台恢复、服务重启或批量积压后重取投影和列表，允许服务重启后序号回退 |
| 历史缺口 | `loadOlder` 用 `before=最小seq&limit=50`，`mergeHistoryItems` 按 ID 合并并按 `seq` 排序。最近窗口随刷新替换 | 记录已覆盖的连续区间。若上次连续到 17、最新水位 180，先 `after=17&limit=100`，若末项为 117 则继续 `after=117`。遇 `hasMore=false` 或无新项结束。保留移出最近窗口的项。旧项原地变更要用事件或重读原分页补齐，合并时取较高 `itemRevision` |
| 切换会话或回放 | 会话页关闭旧订阅并清理定时器。实时和回放请求分别用递增序号与会话 ID 拦截迟到结果。历史分页请求还缺同等校验 | 以 `conversationId + live/replay + at` 隔离缓存。切换时取消旧请求或校验请求代次，列表、旧页、回执也校验归属。在回放中仅提示实时变化，同序号的新版本也需计入 |
| 乐观发送 | 输入框按草稿指纹复用内存中的 `clientId` 和 `Idempotency-Key`，成功才清空，失败保留草稿。现有指纹未包含插话目标 | 用 `(conversationId,clientId)` 渲染一条本地“提交中”，收到 `input` 或 `user_input` 后合并。网络重试沿用完整原请求和双键。更改正文、目标尝试、引用或附件时创建新请求。`409` 先刷新并重核版本，`unknown` 转人工核对。审批、签收和停止等回执成功后再更新状态 |
| 事件覆盖 | 现有订阅数组重复注册 `joint.updated`，注册的 `case.updated` 在当前会话服务中无对应发送点。`takeover.updated / job.updated` 未注册，另缺 `analysis.failed / collaboration.risk_gate / brief.updated / proposal.updated / proposal.materialized / assignment.confirmed` | 订阅名取并集去重，按需补齐。事项决策同时关注 `decision.updated`、`item.updated` 和 `conversation.updated`。连接状态与最近一次成功刷新时间分开呈现 |

核对实现可定位 [请求与事件封装](../../frontend/src/api.ts)、[会话页](../../frontend/src/features/conversations/ConversationPage.tsx)、[会话测试](../../backend/test/work-conversation.test.ts) 和 [协调员测试](../../backend/test/auto-coordinator.test.ts)。

<a id="dependencies"></a>

## 5. 外部依赖与工作台配套接口

以下业务路径相对 `/api/v1`，列出成功响应的 `data`。`—` 表示 [frontend/src/api.ts](../../frontend/src/api.ts) 暂无该调用的独立封装。带 `?` 的字段可省略。辅助路由的请求结构参见 [Zod 校验](../../backend/src/routes/schemas.ts) 和 [领域类型](../../backend/src/types/domain.ts)。

### 5.1 首屏、项目和成员

| 方法与路径 | 请求与响应 | 前端函数及限制 |
|---|---|---|
| `GET /health` | `{status,uptimeSec,activeRuns,dbOk}`。`status` 为 `nominal / degraded` | —。检查 `dbOk` 和引擎探测。另有绝对路径 `GET /health` 只做基础存活检查 |
| `GET /bootstrap` | `{missions,runs,approvals,projects,capacity,threadHealth,config,ticker,inbox,agents,spaces}` | `getBootstrap`。取登记时的 Git 信息、最多 120 个运行摘要、30 条 ticker 和待办。容量按引擎聚合，含协调员占用。会话列表仍需另取 |
| `GET /cockpit?spaceId=…` | 可省略空间，返回 `CockpitSnapshot` | `getCockpit`，旧工作面总览，客户端超时 8 秒 |
| `GET /ticker?limit=30` | 范围 1–200，返回 `{items:TickerEvent[]}` | —。新事件在前 |
| `GET /directories?path=…` | 省略路径从用户目录开始，返回 `{directory:{path,parent?,home,roots,entries,isGitRepo,truncated}}` | `listDirectories`。后端所在机器的目录，路径最多 4,096 字符。列出至多 300 个非符号链接子目录，条目含 `name,path,hidden,hasGit`。`hasGit` 只检查 `.git` 标记 |
| `GET /projects` | `{items:Project[]}`，含 `id,code,name,path,branch,lastCommit,writerLock,allowedHarnesses,worktreeRoot,agentId?` 等 | —。刷新 Git 状态有 5 秒缓存，首屏也可从 `getBootstrap` 获取 |
| `POST /projects` | `{code,path,name?,nameEn?,allowedHarnesses?,worktreeRoot?,autoCrossReview?,policy?,policyEn?}` → `201 {project}` | `registerProject` 要求传 `name,allowedHarnesses`。服务端缺省名称取 code，缺省顺序 `PI,DSH,OPENCODE`。code 转大写，匹配 `^[A-Z0-9][A-Z0-9_-]{1,31}$`。重复 code 或规范路径返回 409 `RESOURCE_IN_USE` |
| `PATCH /projects/:projectId` | 可部分传 `allowedHarnesses,autoCrossReview,worktreeRoot,policy,policyEn,agentId` → `{project}` | `updateProject` 暂未暴露两个 policy 字段。引擎数组至少一项，`agentId=null` 取消绑定。档案需存在并启用 |
| `POST /projects/:projectId/probe` | 空请求 → `{project,harness,status,version,latencyMs,probeError?}` | —。只探测允许列表的第一项，项目注册时另做 Git 校验 |
| `POST /projects/:projectId/unlock` | `{force?,reason?,expectedHolderRunId?,expectedAttempt?,expectedApprovalRequired?}` → `{project,approvalCreated?}` | `unlockProject`。持锁运行 ID 和正整数尝试号成对提交。强制解锁可能触发审批或终止运行。展示实际返回的审批单 |
| `GET /agents`、`GET /agents/:agentId` | 分别返回 `{items:CustomAgent[]}`、`{agent}` | `getAgents`、—。档案含名称、角色、引擎、启用状态、模型、指令和使用统计。当前会话成员从 `projection.members` 取 |
| `POST /agents`、`PATCH /agents/:agentId` | 新建必传 `name,role,systemPrompt,harness`，可传 `nameEn,roleEn,description,descriptionEn,provider,model,reasoningEffort,accent,icon,tags,enabled`。更新取子集 → `{agent}` | `createAgent / updateAgent`。新建 201。`systemPrompt` 上限 20,000 字符，最多 8 个标签，每个 1–32 字符 |
| `DELETE /agents/:agentId` | `{removed:true}` | `deleteAgent`。活跃蓝图或托管任务仍引用时可返回 409 `RESOURCE_IN_USE` |

样稿中的“无项目”可以保留为本地草稿。首次创建服务端会话要选择已登记仓库，现有 `include_project` 扩大只读调查范围，写入范围随新方案授权。项目 `agentId` 决定加入时的成员档案。成员执行时，服务沿项目 `allowedHarnesses` 顺序选第一个全局 `enabled` 的引擎，再做能力握手。握手失败会拒绝输入或使步骤失败。要换引擎需更新项目配置并刷新能力，单换头像或档案不能保证实际引擎随之切换。[项目路由](../../backend/src/routes/projects.ts) · [目录浏览](../../backend/src/directory-service.ts) · [项目服务](../../backend/src/services.ts) · [成员档案](../../backend/src/agent-service.ts)

### 5.2 引擎、模型和设置

| 方法与路径 | 请求与响应 | 前端函数及限制 |
|---|---|---|
| `GET /config` | `{config:PlatformConfig}`。每个 Harness 的 `provider,defaultModel,reasoningEffort` 优先显示平台覆盖，空值回落到本机配置 | —。首屏可取 `getBootstrap` 返回的 `config`。区分原生值和覆盖值时读取 `/engines/config` |
| `PUT /config`、`POST /config/reset` | 前者提交完整 `{config}`，后者发 `{}`，均返回 `{config}` | `saveConfig / resetConfig`。全量替换，修改部分设置也要保留其余字段。保留跟随原生配置的语义时，从 `engines[].override` 还原对应空值。重置作用于平台配置 |
| `GET /engines/config` | `{engines:EngineConfigInfo[]}`，每项含 `harness,native,providers,reasoningOptions,notes,supportsNativeWrite,supportsNativeReasoning,override` | `getEngineConfigs`。模型选择器读取 `providers[].models[]` 的 `id,name,reasoning`，显示 `native.warnings`。OpenCode 目录查询会运行 `opencode models` |
| `PUT /engines/:harness/config` | `{model,provider?,reasoningEffort?,syncNative?}` → `{config,engine,notes}`。`model` 必填，`syncNative` 默认 true | `saveEngineConfig` 固定传 true，会备份并改写本机引擎配置。只写平台覆盖须显式传 false 并扩展前端封装。原生写失败返回 400 `ENGINE_CONFIG_ERROR` |
| `POST /harnesses/probe`、`POST /harnesses/:harness/probe` | `{}` → `{harnesses,probedAt}` 或 `{harness,probedAt}`。批量只探测已启用引擎 | `probeHarnesses(harness?)`。版本命令失败或超时为 `offline`，成功但缺少可解析版本为 `degraded`，解析成功为 `online` |
| `GET /harnesses?force=1` | `force` 可省略，支持 `1 / true / 0 / false`。返回 `{items:HarnessDescriptor[]}` | `getHarnessDescriptors(force)`。按 PI、DSH、OPENCODE 顺序实际探测，包括禁用项。相同可执行文件摘要缓存 60 秒，强制刷新会重新探测。按钮需同时检查启用状态和执行能力 |

`PlatformConfig` 包含 `autonomyLevel,oneWriterPerRepo,requireCrossReview,autoContextCapsule,answerMode,worktreeRoot,branchTemplate,liveSimulation,density,motionMode,approvalTriggers,harnesses`。`liveSimulation` 必须为 false。`approvalTriggers` 含 `lockRelease,contractChange,stagePromote,externalPush`。每种引擎必须恰好出现一次，服务端将模式归一为 `cli-stream`。`maxConcurrency` 为 1–32，`stallTimeoutSec` 为 10–86,400，`heartbeatSec` 为 5–3,600，初始值分别为 3、900、15。平台 `capabilities.midRunInput / pause / resume / approval` 受旧适配器上限约束。V5 插话和中断按钮读取 `HarnessDescriptor`。[配置路由](../../backend/src/routes/config.ts) · [配置服务](../../backend/src/config-service.ts) · [有效值映射](../../backend/src/routes/types.ts)

**能力判定。** `probe.state` 有 `ok / failed / stale`，读取 `checkedAt,reason?,evidenceRef?` 解释失败。各能力取 `supported / unsupported / unverified`，仅在握手为 `ok` 且所需项为 `supported` 时开放对应操作。三种引擎的 `hostCapabilities` 都声明 `hostQueue,hostStop,dispatchPause`，具体仍看会话的 `can*`。能力握手检查版本和协议，模型凭据、余额和实际执行结果要看本次运行回执。当前代码按探测结果准入，未定义三种 CLI 的最低语义版本。[V5 探测](../../backend/src/harnesses/probe.ts) · [V5 驱动](../../backend/src/harnesses/drivers.ts) · [基础探针](../../backend/src/probe-service.ts)

| 本机依赖 | 协议与权限 | 续接、降级及模型来源 |
|---|---|---|
| PI · `pi` | `pi-rpc-jsonl`。`--mode rpc` 发送 `get_state`，成功后标 `streaming=token`。强制只读还要求帮助信息包含 `--tools / --no-mcp / --no-extensions`。只读工具限 `read,grep,find,ls`。无工具回合传 `--no-tools` | 原生 `steer / follow_up`、协作中断标支持，续接看 `--session-id`。工具审批标不支持。描述符给出 `limits.promptBytes=524288`。`PI_CODING_AGENT_DIR` 默认 `~/.pi/agent`，读取 `settings.json / models.json`，保存时还可能修正旧的 `thinkingFormat` |
| DSH · `dsh-tui dsh` 或 `dsh` | `dsh-headless-json`。新配置优先解析 `dsh-tui`，分别检查启动器和运行时版本。`--profile headless --help` 需有 `--json`，读取还需 `--permission-mode / --approval-policy`。只读传 `read-only`，授权写默认 `danger-full-access`，可用 `DSH_PERMISSION_MODE` 覆盖。两者均传 `--approval-policy never --json -` | `streaming=step`，续接看 `--session-id`。原生插话、后续输入、协作中断标不支持，工具审批未验证。用宿主排队和停止。`DSH_HOME` 默认 `~/.dsh`，模型取 `profiles/headless/cordis.patch.yml` 的 `agent-default-model`。原生写需同时传 provider 与 model，V5 成员驱动未传模型参数 |
| OpenCode · `opencode` | `opencode-run-json`。`run --help` 需提供 `--format`，运行用 `run --format json`，写步骤加 `--auto`。`streaming=step`。强制只读、续接未验证 | 常规 V5 调查及只读步骤会被只读能力检查拦下。无原生插话、后续输入、协作中断或工具审批。依次查 `OPENCODE_CONFIG`、`XDG_CONFIG_HOME/opencode/opencode.json`、`~/.config/opencode/opencode.json`。原生仅写默认模型，推理强度通过命令参数传递 |

- 立即插话要求目标仍是所选成员的 `pending` 尝试，协议为 `pi-rpc-jsonl` 且有运行句柄。明确选取目标并提交 `targetAttemptId`。目标已更换时刷新，能力不支持时保留草稿，让用户选择“本轮结束后”。PI 的概念直答和签收后追问需无工具能力，签收后追问还要检查 `deliveryFollowup`。V5 协调员选仓从成员项目取首个可选引擎，显式传 `requireEnabled:false`，`RELAY_COORDINATOR` 不能用作这个流程的总开关。
- 三种描述符的 `attachments.input.afterTurn / steer` 与 `output` 中 `file / image` 当前均为 `unverified`。宿主校验输入附件的归属、大小和校验和，文本默认每文件最多内联 64 KiB、总计 128 KiB，非文本走 `path_only`。上传成功只说明已存储。[附件组装](../../backend/src/work-conversation/prompt-attachments.ts)
- 样稿中的 `/model` 列出模型，`/engine` 可直接选择 Pi、DSH。当前保存目标是平台或引擎默认值，逐条输入选择任意云模型、增删通用供应商和管理其密钥仍缺接口。`/agent` 可选会话成员，`/team` 可选协调员，`/bot`、定时任务和技能库的启停、运行历史仍缺独立资源。会话投影缺少样稿中逐轮的上下文占比、TPS 与缓存命中率。PI 的 V5 调用显式关闭技能、MCP、扩展、上下文文件和提示模板。[本机配置读写](../../backend/src/engine-config.ts) · [DSH 命令](../../backend/src/dsh-command.ts)

### 5.3 文件、Diff、日志、测试与审批

| 方法与路径 | 请求与响应 | 前端函数及限制 |
|---|---|---|
| `GET /runs` | 可传 `missionId,projectId,harness,state,q,sort,dir,offset,limit,eventLimit,detail` → `{items,total}` | —。默认更新时间倒序，`limit` 默认 500、最多 2,000。`eventLimit` 默认 50、最多 500。`detail=false` 取运行摘要。通过 `attempt.runId` 对齐会话证据 |
| `GET /runs/:runId` | `{run}`，含运行状态和证据 | `getRun`。执行历史与恢复结论优先取 V5 的 `attempts / recovery` |
| `GET /runs/:runId/events` | `afterEventId?,limit?` → `{items:RunEvent[],hasMore}`，默认 100、最多 500 | —。按运行事件顺序正向补取。游标不属于当前运行时返回 400 `VALIDATION_ERROR` |
| `GET /runs/:runId/logs` | `offset=0&limit=2000` → `{lines:string[],nextOffset}`。从第 0 行起，每页 1–2,000 行 | `getRunLogs`。可按 `runId` 订阅 `run.log.chunk`，按行偏移去重、补缺。无日志路径或文件缺失可返回空数组 |
| `GET /runs/:runId/diff` | `{filesTouched,insertions,deletions,diffFiles:[{path,status,additions,deletions,hunks}]}` | `getRunDiff`。按运行工作树和基线实时计算，会发 `run.diff.updated`，收到该事件后避免循环请求。查看历史修订用当时的 `attempt_change` 或交付证据 |
| `GET /artifacts` | 可传 `kind,projectCode,runId,missionId,q` → `{items,total,kindCounts}` | —。`kind` 支持 `patch / test-report / log / contract / capsule / manifest / handoff / design`。列表无分页，`kindCounts` 忽略所选类型过滤 |
| `GET /artifacts/:artifactId` | `{artifact}`，读取 `content,binary?,previewTruncated?,checksum` | `getArtifact`。默认预览上限 2 MiB，二进制文件显示下载入口 |
| `GET /artifacts/:artifactId/download` | 直接返回字节流、`Content-Disposition` 和 `X-Content-SHA256` | `downloadArtifactFile` 返回 `{name,blob}`，`downloadArtifact` 返回 Blob。`artifactDownloadUrl` 可生成带 token 的 URL |
| `GET /approvals`、`GET /approvals/:approvalId` | 列表按 `state=pending / resolved / all` 和 `missionId?` 过滤，默认 all，返回 `{items,pendingCount}`。详情 `{approval,run?}` | —。首屏已有 `bootstrap.approvals`。`pendingCount` 按 Mission 范围统计，独立于状态过滤 |
| `POST /approvals/:approvalId/decide` | `{decision,note?}`，`decision` 取 `approved / rejected` → `{approval,project?,run?,mission?}` | `decideApproval`。用于审批单，按 `triggerType` 呈现风险与证据。V5 待办从 `projection.decisions` 进入会话 `decide` 动作，方案写授权用 `authorize` |
| `GET /inbox`、`POST /inbox/:messageId/decide` | 列表按 `state=pending / resolved / all` 取 `{items}`，默认 pending。处理传 `{body,decision?}`，可选 `answer / approve / reject`，返回 `{escalation,messages}` | `getInbox / decideInbox`。旧 Mission 的人工升级消息使用 `messageId` |

V5 成员驱动把诊断行写入 `<logs>/v5-<attemptId>.log`，创建运行时没有同时登记 `runs.log_path`。`run.log.chunk` 来自旧 `RunManager`。工作台的“终端”当前只能接已有运行日志和活动摘要，尚缺 V5 诊断日志读取、交互式 PTY、输入命令、调整终端尺寸等接口。`/directories` 只浏览目录，仓库任意文件树和按提交读取源码也缺独立路由。可展示已经捕获的补丁、产物和附件，引用 `file` 只传上下文定位信息。[运行路由](../../backend/src/routes/runs.ts) · [日志和 Diff 读取](../../backend/src/runs/reader.ts) · [产物路由](../../backend/src/routes/artifacts.ts) · [审批路由](../../backend/src/routes/approvals.ts) · [收件箱](../../backend/src/routes/collaboration.ts)

**联调程序。** 当前方案中，至少两个不同项目已有 `access=write,state=done,acceptanceState=accepted` 的步骤，或 `RELAY_INTEGRATION_REQUIRED=true` 时，V5 交付要求真实联调。强制开启时单仓仍会遇到至少两个项目的证据门槛。界面看 `jointTest.required,requiredReason,runner,blockers,canRun,canRerun,state,latest,history`。签收检查 `deliveryGate.blockers`。`unconfigured / not_ready / not_run / stale` 需与实际执行状态区分。[门禁](../../backend/src/work-conversation/collaboration-model.ts) · [联调执行器](../../backend/src/collaboration/joint-runner.ts)

1. `RELAY_INTEGRATION_RUNNER` 指向可读普通文件的绝对路径，扩展名 `.js / .mjs / .cjs`。工作台提交会话的 `run_joint_test` 动作。联调修订绑定会话、交付 ID 与摘要、项目提交列表、执行器摘要和是否必需。
2. 后端在 `<tmp>/joint-*` 按提交快照检出本地仓库，以精简环境执行 `node <runner> <manifest.json>`。清单含 `revision,missionId,projects[]`，每个项目给出 `code,runId,attemptId,commit,directory`。执行器读取 `process.argv[2]`，在各项目 `directory` 中执行检查，完成后清理临时目录。
3. 执行器在 120 秒内退出，标准输出仅写一个 JSON 对象，捕获上限 128 KiB。原样返回清单中的 `revision`，提供 1–100 个 `checks`，`name` 长度 1–150，`detail` 至多 500 字符。退出码 0 且全部通过才算成功。失败检查的名称或详情中写明项目代码可帮助归属失败仓库。下例的修订值需替换为实际输入。

```json
{
  "revision": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "checks": [{"name":"ORDERS + PAY 退款回调","passed":true,"detail":"重复回调仅入账一次"}]
}
```

### 5.4 可选的空间、旧任务与 MCP

| 方法与路径 | 输入输出 | 前端函数及使用边界 |
|---|---|---|
| `GET /spaces`、`GET /spaces/:spaceId` | `{items:Space[]}`、`{space}` | `getSpaces`、—。可复用项目集合，空间 ID 和会话 ID 各自保存 |
| `POST /spaces`、`PATCH /spaces/:spaceId` | 创建传 `{name,projectIds,nameEn?,brief?,briefEn?,coordinator?,exchangeParentDir?}`，项目列表非空。更新取子集 → `{space}` | `createSpace / updateSpace`。协调员可配 `enabled,harness,model,provider,reasoningEffort,instructions` |
| `GET /spaces/:spaceId/tasks`、`POST /spaces/:spaceId/tasks` | 列表 `{items}`。创建传 `{name,brief,managed?,intent?,nameEn?,briefEn?,owner?}` → `201 {mission}` | —、`createSpaceTask`。创建可能触发真实问答或分析，`managed` 走托管任务流程 |
| `GET /spaces/:spaceId/tasks/:missionId/exchange` | `{items:SpaceExchangeFile[]}`。同路径追加 `/:projectId/:name` 后 GET 返回 `{file,content}` | `getExchangeFiles / readExchangeFile`。限已有任务交换文件 |
| `GET /spaces/:spaceId/coordinator`、`POST /spaces/:spaceId/coordinator/commands` | 读可带 `before`。写传 `{kind:"ask",text}` 或 `{kind:"retry",jobId}`，需 `Idempotency-Key`。均返回 `SpaceSession` | `getSpaceSession / sendSpaceCommand`。空间协调员有独立会话与开关 |
| `GET /missions/:missionId/conversation`、`GET /missions/:missionId/replay` | 记录可带 `before / after` 之一和 `limit` → `ConversationPage`。回放需正整数 `at` → `MissionReplay` | `getMissionConversation / getMissionReplay`。读取旧 Mission 档案，使用旧记录的游标 |
| `GET /missions/:missionId/coordinator`、`GET /missions/:missionId/delivery-report` | `before?` 对应托管会话分页，分别返回 `ManagedSession / DeliveryReport` | `getManagedSession / getManagedDeliveryReport`。旧 `POST /conversations/:missionId/commands` 接收 `ManagedCommand`，`sendManagedCommand` 需传请求幂等键 |
| `GET /missions/:missionId/joint-tests`、`POST /missions/:missionId/joint-tests` | GET 取 `JointTestStatus`，POST 需 `{revision}`，64 位小写十六进制 | `jointTests(missionId,revision?)`。传修订值会启动旧任务联调 |

当 `mission_links.owner=v5`，服务拦截相应 `/missions/:missionId/...`、`/runs/:runId/...` 与 `/conversations/:missionId/commands` 的写请求，返回 409 `INVALID_STATE_TRANSITION`，从 `error.details.conversationId` 切回会话操作。[归属校验](../../backend/src/app.ts) · [空间路由](../../backend/src/routes/spaces.ts) · [任务路由](../../backend/src/routes/missions.ts)

**现有入站服务**　Relay 作为 MCP 服务器，入口为绝对路径 `/mcp`，与 REST 共用后端鉴权。`POST /mcp` 接受 JSON-RPC 2.0 单条或批量，请求可带 `Mcp-Session-Id`，响应回传会话头，纯通知可能为 202 空响应。`initialize` 后可用 `tools/list / tools/call`、`resources/list / resources/read`、`prompts/list / prompts/get` 与 `ping`。`GET /mcp` 只提供每 25 秒的 SSE 心跳，`DELETE /mcp` 返回 `{ok:true}`。`npm run mcp` 启动 stdio 转发器，`RELAY_MCP_URL` 可直接指定端点，或按 `RELAY_URL / RELAY_PORT` 组成地址。现有 `relay://skill/relay-control` 是单个控制面技能资源。[MCP HTTP](../../backend/src/mcp/http.ts) · [方法分派](../../backend/src/mcp/server.ts) · [stdio](../../backend/src/mcp/stdio.ts)

**拟接入外部服务器**　技能库需要 Relay 作为 MCP 客户端，管理外部 stdio 或 HTTP 连接、发现工具、授权并调用。输入框的 `/mcp` 打开工具选择器，服务端需另建 6.9.6 的资源与调用接口。

### 5.5 运行依赖和本地联调

| 依赖与必需范围 | 实际要求 | 验证、故障和存储 |
|---|---|---|
| Web 后端必需 | Node.js `>=24.9.0`，内置 `node:sqlite` 的 `DatabaseSync`。Fastify 5、Zod 3、cross-spawn 等随 npm 安装 | SQLite 文件启用 WAL、外键、5 秒 busy timeout。数据目录需可写。`/api/v1/health` 检查 `dbOk`。`degraded` 可由数据库异常或已探测的启用引擎都不在线引起 |
| Web 构建必需 | npm，前端 React 19、Vite 8、TypeScript。浏览器或 WebView 需支持 `fetch,EventSource,AbortSignal` | 生产由后端托管 `frontend/dist`。开发 Vite 监听 `127.0.0.1:5173`，仅将 `/api` 代理到 `127.0.0.1:4080`。MCP 直连后端 |
| 注册、调查、修改、联调 | PATH 可执行 Git，具备 `worktree` 支持。仓库路径须为绝对路径、非符号链接的 Git 工作树根目录，至少一次提交。写步骤需要可提交的 Git 身份 | 拒绝非仓库、子目录和越界工作树。V5 常用 `matrix/v5/...` 分支，按成员绑定创建或复用隔离工作树。只读回合结束检查 HEAD 和文件变化，违规隔离绑定。写步骤在工作树提交并收集差异，缺可验收提交差异会失败 |
| 真实模型调用 | 至少一个项目允许且通过所需能力校验的 CLI，已配置其模型访问方式。按模型来源决定网络和凭据要求 | 浏览已有记录可在引擎离线时进行。用 `/harnesses`、投影里的 `bindings / attempts` 和输入拒绝原因排查。联调执行器只在以上门禁或主动运行时需要 |
| Windows 桌面运行，可选 | 当前分发目标 Windows 10/11 x64、WebView2 Runtime。Tauri 2 发布包携带 Node、后端生产依赖和前端构建结果。Git 与实际引擎另行提供 | 固定访问 `http://127.0.0.1:4080/`。探测 `/api/v1/health` 返回 HTTP 200 且含 `dbOk` 字段时复用已有后端，沿用该进程的数据目录。端口被其他服务占用时启动失败。退出清理自己拉起的进程树 |
| Windows 桌面构建，可选 | `Cargo.toml` 声明 Rust `1.77.2`，实际构建按依赖锁用 stable MSVC、Visual Studio C++ Build Tools 和 Windows SDK。`Cargo.lock` 锁定 Tauri `2.13.1`，npm CLI 声明 `^2.13.1` | `npm run desktop:dev` 启动调试壳，`npm run desktop:build` 生成当前用户 NSIS 安装包，`npm run desktop:portable` 生成便携 ZIP。打包默认复制当前 Node，可用 `RELAY_NODE_BIN` 指定 |

参考 [项目脚本](../../package.json) · [后端依赖](../../backend/package.json) · [前端依赖](../../frontend/package.json) · [Git 工作树](../../backend/src/git.ts) · [Tauri 清单](../../src-tauri/Cargo.toml) · [桌面启动](../../src-tauri/src/lib.rs) · [Windows 构建说明](../DESKTOP_BUILD.md)。

| 配置位置 | 默认值与覆盖方式 |
|---|---|
| 服务与界面 | `RELAY_HOST / RELAY_PORT` 默认 `127.0.0.1 / 4080`，也读 `HOST / PORT`。`RELAY_WEB_DIR` 默认 `frontend/dist`。`VITE_API_BASE` 默认 `/api/v1`。`RELAY_ALLOWED_ORIGINS` 逗号分隔，默认允许 `127.0.0.1` 和 `localhost` 的 HTTP 5173 源 |
| 数据 | `RELAY_DATA_DIR` 默认 `backend/data`。`RELAY_DB_PATH / RELAY_ARTIFACTS_DIR / RELAY_LOGS_DIR / RELAY_TMP_DIR` 分别默认根下 `relay.db / artifacts / logs / tmp`。附件在 `attachments/<id>.bin`，握手证据在 `harness-probes` |
| 工作树 | 直接开发启动时 `RELAY_WORKTREES_ROOT` 默认为数据根下 `worktrees`。`npm start` 和桌面走 `start-local.mjs`，缺省改用 `~/.relay-worktrees`。允许根包含配置根和家目录约定根，`RELAY_ALLOWED_WORKTREE_ROOTS` 按系统路径分隔符扩充。已登记项目还保存各自的 `worktreeRoot` |
| 引擎与探测 | `RELAY_PI_COMMAND / RELAY_DSH_COMMAND / RELAY_OPENCODE_COMMAND` 覆盖配置的 `endpoint`。基础探测 `RELAY_PROBE_ON_START=true`、`RELAY_PROBE_INTERVAL_SEC=60`，间隔 0 关闭定时探测。`RELAY_PROBE_TIMEOUT_MS=10000`，V5 握手的单项命令另限 8 秒。`RELAY_MAX_PROTOCOL_LINE_BYTES` 默认 1 MiB |
| 文件与请求 | `RELAY_REQUEST_BODY_LIMIT_BYTES` 默认 1 MiB，`RELAY_ARTIFACT_PREVIEW_BYTES` 默认 2 MiB。附件读取 `MATRIX_ATTACHMENT_MAX_BYTES / MATRIX_ATTACHMENT_MIME_TYPES / MATRIX_ATTACHMENT_RETENTION_DAYS / MATRIX_ATTACHMENT_MAX_COUNT`，兼容对应 `RELAY_ATTACHMENT_*`，默认 10 MiB、允许文本/Markdown/JSON/PNG/JPEG/WebP/PDF、7 天、20 个。multipart 整包还会先经过请求体上限，默认可上传的单文件要小于 1 MiB |
| 桌面存储 | 安装版数据和宿主日志位于 `%APPDATA%/com.matrixrelay.agent/data` 与同级 `logs/desktop-backend.log`，WebView2 缓存在 `%LOCALAPPDATA%/com.matrixrelay.agent/webview`。便携版以 EXE 旁 `portable.json` 识别，使用同级 `data / logs / webview`。发布版可用 `RELAY_DESKTOP_DATA_DIR / RELAY_DESKTOP_LOG_DIR / RELAY_DESKTOP_WEBVIEW_DIR` 覆盖 |
| 界面偏好与桥接 | `localStorage` 保存 `relay.theme / relay.uiScale / relay.v5.draft.<会话ID或home> / relay.v5.collab.<会话ID>`。`window.relayDesktop` 注入 `isDesktop,platform,minimize,toggleMaximize,close,saveTextFile,notify`。浏览器使用剪贴板和 Blob 下载等回退路径 |

`RELAY_AUTH_TOKEN` 默认空。前端优先使用构建时 `VITE_RELAY_TOKEN`，其次为本地 `relay.token`。Vite 变量会进入客户端资源，发布包应移除真实令牌。事件流 URL、下载链接、接管令牌、本机配置与备份、草稿、探测证据、命令输出和补丁都可能含敏感信息。诊断与导出需遮盖令牌，按需摘取必要内容，避免把含 token 的地址写入分享链接或错误追踪。[环境配置](../../backend/src/env.ts) · [本地启动脚本](../../backend/scripts/start-local.mjs) · [桌面桥](../../src-tauri/src/desktop-bridge.js) · [前端桥与降级](../../frontend/src/desktop.ts)

**本地联调顺序**

1. 仓库根目录执行 `node --version` 和 `git --version`，依次执行 `npm install`、`npm run setup` 安装根、后端和前端依赖。
2. 单服务执行 `npm start`，按需构建后访问 `http://127.0.0.1:4080/`。需要热更新时选择 `npm run dev`，页面从 `http://127.0.0.1:5173/` 打开。桌面调试选择 `npm run desktop:dev`。
3. 先读 `GET /api/v1/health` 和 `GET /api/v1/bootstrap`，核对数据目录对应的项目列表与有效配置。打开会话页时确认 `GET /api/v1/harnesses` 返回目标协议、版本和能力。探测会调用本机 CLI。
4. 用已有会话比对 `items`、队列、SSE 和回放。需要验证写流程时按第 3 节提交输入和授权，核对实际工作树、提交、契约、检查及阻塞原因。确定性用例入口为 `npm run test:v5`，另有 `npm run test:v5-ui`、`npm run test:v5-collab-ui`、`npm run test:v5-m4-ui` 浏览器脚本。

<a id="studio"></a>

## 6. 统一会话扩展协议 · 提案

本节到第 10 节的新增字段、状态码、默认值、限额和路径供双方冻结契约。现有 HTTP、动作、认证和响应外壳沿用第 2–5 节，下面的响应类型默认指 `data`。新增处理器继续挂在 `/api/v1` 下。示例中的 `:id`、`:gid`、`:aid` 分别代表会话、普通生成、工程尝试，均按 URL 段编码。

### 6.1 能力握手与可发送目录 · P0

先调 `GET /studio/capabilities`。200 示例为完整 mock 响应，表示这个测试实例支持以下开关。服务按已实现能力返回，每个开关独立判断。

```json
{
  "ok": true,
  "data": {
    "protocol": 1,
    "features": {
      "reply": true, "task": true, "attachProjects": true,
      "stop": true, "regenerate": true, "directorySearch": true,
      "evidence": true, "scopedPlan": true, "stepRetry": true,
      "catalogWrite": true, "directEngine": true, "turnReasoning": true, "visionInput": true,
      "spaceBinding": true, "fork": true, "workflows": true, "automations": true,
      "skills": true, "mcpClient": true,
      "terminal": true, "ssh": true, "git": true, "browser": true
    },
    "limits": {"projects": 20, "body": 40000, "refs": 50, "attachments": 20},
    "catalogRevision": 8
  },
  "serverTime": "2026-12-23T14:00:00.000Z"
}
```

- 404 或 `protocol` 不支持时切回现有工程入口，恢复旧会话读写。保留 Studio 草稿并提示升级。401 进入认证，网络失败允许重试。未知或缺失开关按关闭处理。收到写入超时、错误或握手失败时禁止把原文改投 `/conversations/:id/inputs`，旧版输入顶层的 Zod 对象会剥掉未声明字段，可能按 `auto` 投递。[现有输入解析](../../backend/src/routes/conversations.ts#L68)
- 新服务用持久化标记区分旧会话与 Studio 会话。旧会话走第 2–3 节。对 Studio 会话，旧的直接发言、`include_project` 及会改变路由的旧队列修改返回 `409 STUDIO_PROTOCOL_REQUIRED`。详情、时间线与回放继续可读，其余写入受下面的能力约束。旧会话直接调用 Studio 写接口返回 `409 CONVERSATION_MODE_MISMATCH`。升级已有会话见第 7 节。

**服务端开关**　以下规则只约束带 Studio 标记的会话及新建 Studio 请求。未升级 V5 对象继续按第 2–5 节处理。服务端仅在所需开关明确为 `true` 时放行。先鉴权并核对资源归属，同键同体命中已成功操作时原样返回回执。新请求在入口、写事务内、出队和最终交接前重查能力，包括旧 `/actions`、`/inputs`、附件接口及后台重试。未知、缺失或关闭均返回 `422 STUDIO_FEATURE_DISABLED`，`details={feature,operation}`。前端保留草稿、刷新握手与投影、禁用受影响动作并显示原因。

| 所需能力 | 生效范围 |
| --- | --- |
| `reply` 或 `task` | 至少一项才能新建空会话、改名、上传附件或探测模型。发送按本条 `route` 要求对应开关。立即生成与重生成还要查模型可用性，重生成另需 `regenerate` |
| `attachProjects` | 新建时关联非空项目或追加项目，另需至少一种可用发言能力 |
| `task` | 工程输入、队列修改、调查和计划。授权、执行、返工、恢复等动作还按 6.8 校验 `scopedPlan`。只读步骤重试另需 `stepRetry` |
| `directorySearch / evidence` | 分别控制增强搜索和证据明细、上下文预估。保留原有列表、公开投影、历史和回执查询 |
| `stop` | 控制普通生成停止接口是否可用，独立于 `reply`。保留服务已支持的安全退出操作，包括工程停止、暂缓、撤回、取消、清理与核对，仍需状态和版本校验 |
| `catalogWrite / directEngine / turnReasoning / visionInput` | 分别控制目录写入及供应商探测、引擎直达、逐轮强度、原生图片输入。仍需校验模型与适配器能力 |
| `spaceBinding / fork / workflows / automations` | 分别控制空间成员及绑定、派生会话、编排和定时任务。关联仓库另需 `attachProjects`，实际执行按对应路线校验 |
| `skills / mcpClient` | 分别控制技能目录和版本绑定、外部 MCP 连接与调用。工具结果加入会话另需 `evidence`，见 6.9.6 |
| `terminal / ssh / git / browser` | 各工具独立开关，SSH 终端同时要求 `terminal` 和 `ssh`。工具引用同时校验来源开关及 `evidence` |

**目标目录**　前端用 `GET /studio/targets` 取目录。可选 `conversationId` 用于解析成员，`kind` 限 `model/engine/agent/bot/team`，`q` 最多 100 字，按名称、别名、简介、项目代码或引擎搜索。`limit` 默认 50、最大 100，`cursor` 为服务端返回的不透明值。200 返回 `{catalogRevision, items: Target[], nextCursor: string | null}`。目录变更后清游标重查，遇到禁用项展示 `reason`。

```ts
type ReasoningEffort = 'auto' | 'low' | 'medium' | 'high'
type TargetKind = 'model' | 'engine' | 'agent' | 'bot' | 'team'
type Route = 'reply' | 'task'
type TargetKey = { kind: TargetKind; id: string; version: number }
type SelectedTarget = TargetKey & { modelId?: string }
type Target = TargetKey & {
  name: string
  bio: string
  harness: 'PI' | 'DSH' | 'OPENCODE' | null
  routes: Route[]
  reason: string | null
  defaultModelId: string | null
  reasoningOptions?: ReasoningEffort[]
  models: Array<{
    id: string
    version: number
    name: string
    routes: Route[]
    stream: 'token' | 'step' | 'final-only'
    canAbort: boolean
    mimeTypes: string[]
    maxBytes: number
    contextWindow: number | null
    reasoningOptions?: ReasoningEffort[]
  }>
  bindings: Array<{ projectId: string; memberId: string | null }>
}
```

| 类型 | ID 来源与展示 | 可用范围和模型 |
| --- | --- | --- |
| `model` | 模型目录的稳定别名，如 `mdl-chat` | 仅 `reply`，使用自身，`models` 一项，禁止再传 `modelId` |
| `engine` | 目录 ID 如 `eng-pi`、`eng-dsh`，显示 Pi、DSH | 直达引擎，按实际可用的无工具回复、成员任务和模型能力开放，见 6.9.1 |
| `agent` | 如 `ag-qh`，可引用已启用的 `CustomAgent`。知远、青禾是展示名 | 有聊天适配器才开放 `reply`。工程目标从 `bindings` 中按项目精确解析当前会话成员，`memberId=null` 表示尚未加入 |
| `bot` | 内置或受管的版本化模板，如 `bot-release`、`bot-review` | 仅 `reply`，只用公开上下文生成简报或审查建议 |
| `team` | `matrix`，展示为 Matrix | `reply` 产生只读分工建议，`task` 调协调员，后端决定各角色模型，`models=[]`、`defaultModelId=null`，禁止传 `modelId` |

`routes=[]` 表示整项不可投递。引擎、Agent 与 Bot 可选 `modelId`，省略则用对应版本的 `defaultModelId`。非团队目标取目标、模型与实例开关的交集，再校验项目和原生引擎。目录版本随模型、模板、项目绑定、选项或能力变化递增，`target.version` 是该目标的配置版本。排队和回复展示按发送时快照，过期选择返回 `409 TARGET_CHANGED`。模型名称、引擎版本、项目代码和 hash 示例均由真实目录与证据替换。

<a id="studio-input"></a>

### 6.2 一条消息的输入合同 · P0

新增写入体的每层都做严格校验。身份由后端确定。除单列字段外，ID 为去空白后 1–128 字符的不透明串。新生成且作为路径段的 ID 限 `^[A-Za-z0-9_-]{1,100}$`，适配本机 Fastify 路由参数默认上限 100。版本为正安全整数，修订号为非负安全整数，时间为 UTC ISO 8601。字段只在显式允许时接收 `null`。数组用唯一 ID，保留项目次序。文本按 Zod 字符串长度校验，HTTP 总字节上限仍生效。

```ts
type Intent = 'auto' | 'ask' | 'inspect' | 'plan'
type TurnContext =
  | { mode: 'thread' | 'latest' | 'fresh' }
  | { mode: 'anchor'; itemId: string; itemRevision: number }

type SourceRange = {
  projectId: string
  path: string
  commit: string
  startLine: number
  endLine: number
}
type StudioRef =
  | { kind: 'project'; projectId: string }
  | { kind: 'conversation'; conversationId: string }
  | { kind: 'mention'; target: TargetKey }
  | { kind: 'record'; itemId: string; itemRevision: number; seq: number }
  | { kind: 'tool-excerpt'; excerptId: string; revision: number }
  | { kind: 'node'; nodeId: string; itemId: string; itemRevision: number }
  | ({ kind: 'file' } & SourceRange)
  | ({ kind: 'diff-line'; attemptId: string; baseCommit: string; patchHash: string;
       side: 'old' | 'new' } & SourceRange)

type StudioInput = {
  clientId: string
  body: string
  target: SelectedTarget
  reasoningEffort?: ReasoningEffort
  projectIds: string[]
  route: Route
  intent?: Intent
  timing?: 'auto' | 'after_turn' | 'steer'
  targetAttemptId?: string
  context?: TurnContext
  refs?: StudioRef[]
  attachmentIds?: string[]
  skill?: 'plan' | 'review' | 'test' | 'trace'
  skillBindings?: Array<{ id: string; key: string; version: number }>
}
```

| 字段 | 约束与默认值 |
| --- | --- |
| `clientId / body` | 客户端生成 1–200 字符 ID。正文 trim 后 1–40000，模板填入后同样校验。纯图回复可传空串，条件见 6.9.2 |
| `reasoningEffort` | 可选，取当前目标与模型共同支持的档位。固定推理省略，显式传入不支持值返回 `422 CAPABILITY_UNSUPPORTED` |
| `target / projectIds / route` | 三者必传。项目 0–20 个，必须是关联集合的子集。`[]` 明确本条无仓。前端按目标、意图和范围生成本条路由，后端重新校验 |
| `intent / timing` | 省略时 `reply` 默认 `ask`，`task` 默认 `auto`。时机默认 `auto`。仅 `steer` 要求且允许传 `targetAttemptId` |
| `context / refs` | 缺省 `{mode:'thread'}`、`[]`。引用最多 50，重复引用按来源标识和区间拒绝，校验规则见 6.5 |
| `attachmentIds` | 缺省 `[]`。上限取握手、原生能力、后端配置和 100 的最小值。引用本会话上传就绪的附件，每次校验 MIME、内容大小、状态及所属人 |
| `skill` | 可省略，记录已选模板。服务端只接受枚举，正文保留用户最终编辑的内容。`plan` 与 `intent=plan` 配套 |
| `skillBindings` | 开启 `skills` 后，按命令名绑定所选技能的稳定 ID 和版本。支持多个，缺省为空。旧 `skill` 枚举仍限上列内置模板，自建与导入项仅传绑定，见 6.9.6 |

**按轮决策**　同一页面、同一输入框。用户选目标、意图和本条范围，前端据此填写消息字段 `route`，每次发送重新计算。无仓、普通模型、Bot 和只读追问默认 `reply`。明确选择项目调查、项目计划、按需审批或补充当前任务时，展示本次将触达的成员和仓库，按下表生成 `task`。忙时显示排队或插话。服务端拒绝不兼容组合，不能因关键词、第一成员或最近一次执行擅自改投。[示例意图菜单](./matrix-studio.html#L5802)

| 组合 | 处理方式 | 实际副作用 |
| --- | --- | --- |
| `reply`，目录允许的任一对象，零或多仓 | `ask` 或 `plan`，仅 `timing=auto`。可读已筛选的公开历史、用户提供的附件和经校验的引用 | 生成一条答复，文本计划没有授权入口。无 CLI 工具调用、仓库写入或工程队列操作 |
| `task + agent` 或 `task + engine` | 一个项目且目标在该项目有唯一活动成员，解析 `{mode:'member',memberId}`。团队会话中也按这个项目投递 | 仅向该成员投递。缺绑定或范围错配返回 `422 TARGET_SCOPE_MISMATCH` |
| `task + team` | 至少两仓，解析 `{mode:'coordinator'}`，选仓、调查、规划、子输入和报告都按本条项目集合过滤 | 返回实际参与与排除原因。拒绝直接 `steer`，需改发具体成员 |
| `task` 意图 | `inspect → investigate` 只读调查。`plan → plan` 生成待审方案。`auto → modify` 表达变更目标，先调查、再规划，执行前另查授权 | 受限适配层写入 V5。`ask` 仅按下述证据规则处理，跳过 `resolveRequestedAction` 文本提升 |
| `task` 无仓、模型或 Bot，或 `reply + inspect/steer` | `422 ROUTE_UNSUPPORTED` 并返回 `allowedRoutes` | 保留草稿，由用户调整后再送 |
| 已签收、暂停、取消、归档和回放 | 已签收仅允许只读对话，开启新修订后才能再发任务。暂停时工程输入排队。取消、归档和回放界面关闭写操作 | 回放取历史快照，服务端对写入始终复核实时状态。Studio 写入拒绝携带 `at`，普通文本无法触发授权 |

**只读追问**　`ask` 限已有公开证据、明确提交的附件与已冻结引用。服务端禁止查当前仓库、启动调查、增加工具权限，或把“改一下”提升为 `plan/modify`。默认选择 `reply + ask`。若明确要求在当前工程成员队列追问，`task + ask` 必须能强制无工具、仅用冻结证据且隔离既往私有上下文。做不到时返回 `422 EVIDENCE_ONLY_UNSUPPORTED`，提示用户确认改发普通证据回复，或重新选择 `inspect` 调查。普通 V5 的 `ask` 可能触发工具，不能直接委托给默认处理逻辑。[现有免工具判定](../../backend/src/work-conversation/service.ts#L10704)

<a id="studio-create"></a>

### 6.3 创建、附项目、发言与回执 · P0

所有新增有副作用的请求必传 `Idempotency-Key`，取 1–128 个可见 ASCII 字符。新增 JSON 接口使用 `Content-Type: application/json`。普通读取和上下文预估不产生业务写入。下表的 `conversation`、`members` 沿用第 4 节类型。

| 方法与路径 | 请求 | 首次成功 |
| --- | --- | --- |
| `POST /studio/conversations` | `{title?,projectIds?,space?:{id,version},input?:StudioInput}`，标题 1–200 字，默认取首行前 40 字，空白会话先用“新会话”。绑定空间时取空间成员仓并省略 `projectIds`，其他情况外层项目默认 `[]` | 201 `{conversation,members,receipt:StudioReceipt 或 null}`，初始 `revision=0`，有首条输入时为 1。创建和首条一起提交或一起回滚 |
| `POST /studio/conversations/:id/projects` | `{expectedConversationRevision,projectIds,purpose}`，新增项目 1–20 个，累计 ≤20，目的 1–2000 字 | 200 `{conversation,members,addedProjectIds}`。已加入的项目跳过，整批空操作不加版本，实际新增一次只加 1 |
| `POST /studio/conversations/:id/inputs` | `{expectedConversationRevision,input:StudioInput}` | 202 `{receipt:StudioReceipt}`，持久化完成，`receipt.conversationRevision` 为接受后的版本 |
| `GET /studio/conversations/:id/receipts?clientId=…` | 已知会话 ID 后查发言结果。必填单值 `clientId`，按提交时的 1–200 字符校验。用 `new URLSearchParams({clientId})` 编码，保留加号、斜杠和中文等字符 | 200 `{receipt, generation:Generation 或 null, input:UserInput 或 null}`。回执保留受理时快照，后两项给出最新状态，找不到返回 404 |

```ts
type ReceiptBase = {
  conversationId: string
  conversationRevision: number
  clientId: string
  turnId: string
  userItemId: string
  userSeq: number
  target: TargetKey
  projectIds: string[]
  modelId: string | null
  modelVersion?: number | null
  harness?: Target['harness']
  reasoningEffort?: ReasoningEffort | null
  intent: Intent
  acceptedAt: string
}
type StudioReceipt = ReceiptBase & (
  | { route: 'reply'; generationId: string; state: 'queued'; effectiveTiming: 'immediate' }
  | { route: 'task'; inputId: string; recipient: ConversationRecipient;
      state: 'accepted' | 'queued'; effectiveTiming: EffectiveTiming }
)
```

1. 新建时可无项目、无首条输入。无仓 `kind='solo'`，`primaryProjectId=activeMissionId=null`，成员、任务和执行尝试为空。与创建一起提交的首条输入只能引用初始关联内的项目，禁止带附件 ID、已有记录或插话。上传附件、调用 MCP 工具、生成编排或首次操作项目前，若草稿尚无 `conversationId`，先创建空会话并把 ID 绑定到草稿。已有 ID 时复用该会话。附件按第 2–5 节上传，就绪后提交 `inputs`。创建成功而上传失败时保留会话 ID、各文件上传键和已就绪记录。
2. 首次关联项目时用与现有 `createConversation` 一致的 Mission、`mission_links(episode=1,owner='v5')`、项目默认 Agent 和成员建模。绑定空间时按 6.9.3 选用空间成员配置。首个项目成为主项目。只读加入第二仓时改 `kind='team'`，更新当前 Mission 项目集合与时间线，主项目不漂移。仅切本条 `projectIds` 不增删成员。当前 `includeProject` 会直接设置团队类型，应抽出可复用的成员创建及事务逻辑。[建仓逻辑](../../backend/src/work-conversation/service.ts#L2396) · [加入项目](../../backend/src/work-conversation/service.ts#L8360)
3. 加仓先逐个核对存在性、访问权、有效路径和上限。写事务内重查版本、成员、计划状态和绑定。任一失败整批回滚，`details.failures[]` 给 `{projectId,code,message}`。已签收、取消或归档时拒绝，暂停、停止中或接管中返回 `409 ACTION_NOT_READY`。已有执行只认原计划。执行中加仓只能增加只读上下文，额外检查须有明确授权。未授权旧案标记过期，重新规划。若附项目请求已成功而下一条消息失败，保留项目和草稿，仅重试发送。
4. 新建、附项目、接受输入均在本地事务落库后再启动后台工作。普通回复与工程投递都按 `userSeq` 占据时间线中的位置。任务关联唯一 `inputId` 并复用现有 `user_input` 条目，普通回复关联 `generationId`。后续用户点击复制、展开面板、切换目标均不新建输入。

**并发和断线**　优先按调用主体、方法、实际资源路径和幂等键查账，再比修订号。规范化请求摘要覆盖原始语义、路线、目标版本、项目顺序、引用、附件和预期版本。相同键同体返回原状态码与原业务响应，不同体返回 `409 IDEMPOTENCY_KEY_REUSED`。并发同键由唯一约束串行化，短时锁忙可返 `503 RETRY_LATER` 与 `Retry-After`。同会话相同 `clientId` 的输入再做一次去重，内容相同返回原回执，冲突返回 `409 CLIENT_ID_CONFLICT`。无会话 ID 时提交的创建请求，重试必须复用创建键。取得回执前持久化待确认请求与键，重开后先查回执，缺失时以相同键和原始请求重试。改内容或确认改发用新键和新 `clientId`。服务端不能把“查无记录”当作先前操作已取消。

### 6.4 生成、工程排队与停止 · P0

```ts
type GenerationState = 'queued' | 'streaming' | 'stopping' | 'completed'
  | 'stopped' | 'failed' | 'interrupted' | 'unknown'
type Usage = {
  inputTokens: number | null
  outputTokens: number | null
  cachedInputTokens: number | null
  generationMs: number | null
  contextWindow: number | null
  source: 'provider' | 'estimate' | 'unknown'
}
type Generation = {
  id: string
  turnId: string
  itemId: string
  retryOf: string | null
  revision: number
  state: GenerationState
  startedAt: string | null
  endedAt: string | null
  usage: Usage
  error: {code: string; message: string; retryable: boolean} | null
}
```

| 方法与资源 | 请求体 | 对应的响应和约束 |
| --- | --- | --- |
| `POST /studio/conversations/:id/generations/:gid/stop` | `{reason?}`，最多 2000 字 | 202 `{generation}`，目标进入 `stopping`，待执行可直接 `stopped`。已终结返回 200 原终态。按不可复用 `gid` 精确中断，避开流式版本竞争 |
| `POST /studio/conversations/:id/generations/:gid/regenerate` | `{expectedConversationRevision,generationRevision}` | 202 `{generation,conversationRevision}`，新 `id/itemId`，同一 `turnId`，`retryOf=:gid`。只允许最新用户轮次的最新终态生成，未知状态先核对，其他返回 `409 GENERATION_STALE` |
| `PATCH /inputs/:inputId` · 现有路径加校验 | Studio 工程输入仅允许 `{revision,body?}` 或 `{revision,timing:'steer',targetAttemptId}` | 200 `{input}`，仅 `canEdit=true` 且仍在 `idle` 时可改。重新验证冻结作用域与目标，记录编辑历史，同步原消息。改发需先撤回确认，再新建输入 |
| `DELETE /inputs/:inputId` · 现有 | `{revision}` | 200 `{input}`，只撤回允许编辑的工程输入。已交接的输入按第 3 节核对结果 |

- 普通回复每会话最多一个活动生成。`queued → streaming → completed`，供应商只返回终稿时可由 `queued` 直达 `completed`。正在生成可编辑下一条草稿，第二个 `reply` 返回 `409 GENERATION_BUSY` 和活动 ID。重生成复用原问题、目标、模型、引用与冻结上下文，不能重新拼接后来的消息。原回答和失败记录仍可回放，默认折叠旧版本。已撤销目标、模型下线或快照不可用时明确提示改发。
- 工程执行和普通生成可并行。项目成员忙时，发给该成员的任务按该目标的 `queueSeq` 顺序出队，暂缓时保留。发给其他成员按其容量处理，Bot、普通问答和无仓讨论独立生成。时间线按服务端接受顺序排，迟到回复按 `turnId` 关联。任务是否送达用 `UserInput.state`，模型流是否结束用 `Generation.state`。选了 `after_turn` 时等待目标当前轮结束，无在途轮次时按回执显示实际时机。
- 插话复用同一成员尝试的活动进程，无法清空它已经见过的上下文。首次提交、PATCH 改为插话、实际交接都执行下面的校验。`delivered` 仍需采用证据。对 `unknown` 走核对，禁止后台再投递一份。[当前交接实现](../../backend/src/work-conversation/service.ts#L13016)
- 工程暂缓与停止通过 `pause_dispatch / stop_current_run`，恢复用 `resume_dispatch` 和当前 `holdId`。生成中断只影响对应 `gid`。`cancel` 经确认后同时停止 Studio 普通生成、关闭工程派发、取消未送达项并保留历史，服务端拒绝取消后迟到的输出覆盖终态。工程步骤重试见 6.8。

**插话校验顺序**

1. 先按 `conversationId + targetAttemptId` 查活动尝试，核对成员和项目。错成员、错仓、尝试替换或已结束先报 `409 ATTEMPT_STALE`。再查 `pending`、活动句柄、无暂缓、已验证的原生插话能力和附件支持，能力不符报 `422 CAPABILITY_UNSUPPORTED`。
2. 仅允许 `context.mode=thread`。以实际子尝试的冻结快照为准，逐一比较目标 ID 与版本、模型 ID 与版本、推理强度、空间及工作树、有效项目集合、允许的上下文来源范围与话题边界。意图必须与当前尝试兼容，执行补充须匹配相同授权、计划摘要和步骤，禁止扩权。只读追问不能注入可查仓或可写的进程。新增引用和附件也必须在冻结边界内。
3. `fresh/anchor/latest`、换模型、范围收窄或扩大、话题变化、意图或授权不兼容、缺少冻结证明均返回 `409 STEER_CONTEXT_MISMATCH`。前端保留输入，供用户选择本轮结束后以 `after_turn` 开新回合或改发 `reply`。交接前才发现失配时将输入置 `rejected`，写入同一错误码。PATCH 拒绝时保留原队列项，改发前先撤回。

### 6.5 显式上下文、跨目标历史与引用 · P0

**先筛选，再组装，再冻结。** 以本次受理前的公开时间线为上界，包含用户正文、已完成的公开回复、方案摘要、已确认的运行结果、契约与交付记录。排除系统提示词、原生会话私有状态、未送达补充、流式半句、未核对结果、凭据、原始工具输出和其他会话。只有用户明确选择的附件再读取内容。消息时间线仍可完整浏览。

| `context.mode` | 组装规则 | 示例 |
| --- | --- | --- |
| `thread` | 默认从当前话题最后一轮向前取连续可见记录，按时序还原。优先保留最近回答与对应问题 | 从模型切到青禾说“再详细一点”，能接上同一话题 |
| `latest` | 按提交时的当前 episode 查最新计划、控制状态、步骤、证据和交付事件，同时纳入最近的相关问答。服务端记录来源版本 | 用户没有新发言但刚完成签收，Bot 的“汇总最新进展”应含签收结果 |
| `fresh` | 从本轮起设新话题边界，本轮使用正文和手选引用，后续 `thread` 从此处开始 | 同一会话转谈事件循环，回答不会沿用退款事故 |
| `anchor` | 定位同一会话中对应版本的已完成记录，取关联问题与该记录，按需附显式引用 | “刚才第 2 点”可锚定一条较早的模型回答 |

- 每个条目的来源项目集合取产生它的本轮范围和引用来源的并集，工程报告保留实际关联项目。自动上下文仅包含来源为无仓或完全落在本条范围内的记录。多仓聚合内容若超范围，整条跳过。`projectIds=[]` 只能带无仓历史与用户自行提供的内容。缩小范围时可提示被省略的条目数。显式引用越界直接报错。跨仓摘要需要保留双仓范围或由用户重新选择。
- 切收件人只继承通过筛选的公开上下文，当前 Agent/Bot 的指令从受管版本加载。切换模型或项目时重算预算，原生会话续接也要核对 6.4 的目标、模型版本、话题、权限和上下文边界。`fresh/anchor/latest`、跨目标或改变范围需新建隔离上下文，避免旧会话缓存绕过筛选。
- `record` 验证 `itemId + itemRevision + seq`，`node` 校验节点仍存在并对应历史条目，`conversation` 只允许当前 ID。`mention` 解析显示名，仅作为提及。`file/diff-line` 限仓内相对路径，行号从 1 起、闭区间、最多 500 行。Diff 同时复核 `attemptId + baseCommit + commit + patchHash + side`，删除行用 `old`，新增行用 `new`。由服务端从证据重取片段。客户端传入的标签和摘录不能替代校验。
- 入队、实际交接和重生成均校验来源可用性。旧版本失效时返回 `409 STALE_REFERENCE` 与 `details.invalidRefs[]` 中的 `{index,reason,currentRevision?}`，前端标红待换引用。异步出队发现失效时把工程输入置 `rejected` 并写明原因，保留原文供重新提交。快照冻结来源 ID、版本、内容摘要、必要的脱敏摘录及截断信息。预算不足先裁最早普通历史，再裁非必要进展。手选引用或当前正文无法容纳时返回 `422 CONTEXT_LIMIT`，提示可删减的引用及剩余预算。

### 6.6 列表、详情、历史与增量 · P0 / P1

**扩展现有读模型**　`GET /conversations/:id` 与 `/collaboration` 的 `projection` 共用可选 `studio`，时间线沿用 `WorkConversationItem`。旧响应缺字段时保持原逻辑。新增 `GET /studio/conversations/:id/items/:itemId` 用于补回已滚出最近一页却发生更新的旧条目，返回 200 `{item}`。历史回放只消费该快照中的条目，缺失时提示覆盖不足。

```ts
type StudioView = {
  protocol: 1
  activeGeneration: Generation | null
  latestGeneration: Generation | null
  latestTurnId: string | null
  canReply: boolean
  canTask: boolean
  canAttachProjects: boolean
  canRegenerate: boolean
  canStopGeneration: boolean
  pendingReasons: Array<'authorize' | 'decision' | 'failure' | 'recovery' | 'delivery'>
  permissions: Array<{
    projectId: string
    access: 'read' | 'write'
    planId: string | null
    allowedPaths: string[]
    reason: string
  }>
  planScope: PlanScope | null
}
```

- 空仓、仅对话或尚无项目任务的 Studio 对象使用现有 `phase='direct-answer'` 与对应标签，任务开始后回归工程投影。`inputs` 仅含工程队列。`studio` 中的能力由服务端给出并与目标能力取交集。回放、归档、取消时所有写开关关闭。`activeGeneration` 可与 `activeAttemptIds` 同时存在，后者只记录工程尝试。
- `GET /conversations` 的可见条件扩展到“已有 V5 输入、已受理 Studio 轮次或已有 6.9.5 的项目操作回执”。Studio 列表行追加 `studio:{lastTargetName,projectCodes,activeGenerationId,pendingReasons}`。兼容旧分页与过滤。握手 `directorySearch=true` 时 `q` 额外匹配空间名、项目代码、项目名、成员、历史目标与模型名，支持 `pending=1`。`data.pendingCount` 统计本次 `q/projectId/state` 筛选后所有页的待处理会话数，按 ID 去重。搜索不扫正文和原始日志。受理输入或状态变化后刷新，草稿状态从客户端叠加。
- 普通问题用 `kind='message',sourceType='studio_user',sourceKey='studio:turn:<turnId>'`。答案用 `sourceType='studio_reply',sourceKey='studio:generation:<gid>'`。`payload` 提供 `turnId,clientId,route,target,targetName,modelId,projectIds,refs,attachmentIds,contextMode`，答案再带 `generation`。工程输入补同样的路由快照并保留 `inputId`。`authorRef` 区分用户与实际发言者，展示名使用历史快照。
- 普通生成创建即预留一条答案。服务端按时间或字节合并后，用固定 `sourceKey` 覆盖累计正文，`itemRevision` 递增。通过已存在的 `item.updated` 发送 `{conversationId,item}`，开头、终态和列表变化补 `conversation.updated`。公开正文完整替换，客户端按 `(conversationId,item.id,itemRevision)` 去重，重复帧不会重复拼字。更新正文无需每个 token 都增加会话修订。终态与控制动作进入回放快照。参见 [ConversationJournal](../../backend/src/work-conversation/store.ts#L417)。
- 事件 ID、时间线 `seq`、快照 `cursor` 三者独立。断线后按 SSE 游标重连，同时拉最新投影和 `/items?after=` 缺口，逐页至 `hasMore=false`。原位更新的 `seq` 不变，额外按已知活动条目 ID 重取或从投影覆盖。历史快照和实时数据分缓存，返回实时先确认最新版本。全局 SSE 序号在过滤后可以跳号，不能据此补造本会话消息。

<a id="studio-evidence"></a>

### 6.7 文件、Diff、终端记录与上下文预算 · P1

下列拟增接口均接在 `/studio/conversations/:id` 后，读成功为 200。路径与项目必须在会话授权的可见证据范围内，工作台读取只允许已登记的快照和日志。组件先用现有变更、检查与轨迹投影，缺明细再按需加载。

| 方法与子路径 | 请求与约束 | 响应字段 |
| --- | --- | --- |
| `GET /evidence/files` | 必传 `projectId,commit`，可带 `attemptId,prefix,cursor,limit`，默认 50，最多 100 | `{projectId,commit,items:[{path,sizeBytes,binary,change}],nextCursor}`，`change` 可空，支持调查快照与已归档修订 |
| `GET /evidence/file` | `projectId,commit,path` 必传，`startLine` 默认 1，`limit` 默认 200、最大 500 | `{projectId,path,commit,lines:[{number,text}],nextLine,truncated,checksumSha256}`，末页 `nextLine=null`，超出 256 KiB 分段或返回 `413 EVIDENCE_TOO_LARGE` |
| `GET /attempts/:aid/diff` | 必传 `path,patchHash`，可带 `cursor,limit`，最多 500 行 | `{attemptId,projectId,path,baseCommit,commit,patchHash,rows:[{oldLine,newLine,kind,text}],nextCursor}`，缺侧行号为 `null`，`kind` 为 `context/add/delete` |
| `GET /attempts/:aid/records` | 可带 `after`，默认 0，`limit` 默认 100、最大 500 | `{attemptId,runId,projectId,records:[{seq,at,kind,tool,command,stream,text,exitCode,durationMs}],nextAfter,hasMore,complete}`。工具、命令、通道、退出码、用时可空，`kind` 为 `tool/log/check`，`stream` 为 `stdout/stderr` |
| `POST /context/estimate` | 只读预估。请求 `{input}`，结构同 `StudioInput`，允许草稿正文为空并省略 `clientId` | `{usage:Usage,reservedOutputTokens,remainingTokens,includedItemIds,omittedCount,warnings}`。未知余量传 `null`，`warnings` 为字符串数组 |

1. 终端面板切换 `projectId + attemptId`，工具记录关联到 `record.seq`，日志转义控制字符并脱敏。遇到仅有 Run 级日志且归属不明时展示“本次记录不可用”。检查结果缺失显示“待验证”，用例失败、调用超时、风险复现与未运行分别呈现。这里读取历史记录，交互式终端另接 6.9.5 的会话句柄。
2. 只接受当前会话内登记的完整提交标识与仓内相对路径。Windows 盘符、UNC、`..`、绝对路径、跨根链接、二进制内容和越权修订拒绝读取。快照已清理返回 `410 EVIDENCE_EXPIRED`，历史条目仍展示存档摘要。回放中只用冻结证据，缺页时展示原因。
3. 编辑时按目标、范围、正文和引用做短防抖，旧请求取消或按指纹丢弃。显示百分比为已计输入量除以上下文窗口，预留输出另列。缺窗口或缺用量显示未知。`source=estimate` 标注估算，完成后有供应商数据再显示实测。预估接口只计数，不调用生成、排队或读取新工作树。

### 6.8 文件级授权、只读重试与重新派发 · P1

**执行门禁**　只有 `task=true` 且 `scopedPlan=true` 才能授权或启动已授权步骤。仅 `task=true` 时可以只读调查、生成或退回方案，`auto` 最多推进到待审。服务端拦截 `authorize / rework / resume_dispatch / continue_revision / run_joint_test / retry_job` 等可能重开执行的动作和可放行写入的决定，也拦截插话、旧作业重试或自动调度对已授权步骤的交接。返回 6.1 的 `STUDIO_FEATURE_DISABLED`。停止、撤回与核对只完成各自操作，不能顺带重启派发。关闭能力后的在途处理见 7.1。

现有 `authorize` 使用服务端计划摘要。示例还明确到“只修改 `src/createOrder.ts`，PAY 在隔离环境中用模拟网关回放”。需要把这些限制纳入计划生成、授权和执行三处。Studio 计划投影增加以下 `studio.planScope`，由后端构造并纳入同一个 `plan.digest`。授权仍提交第 3 节的 `authorize`。工程写入前要求 `scopedPlan=true` 且范围完整。

```ts
type PlanScope = {
  planId: string
  version: number
  steps: Array<{
    stepId: string
    projectId: string
    baseCommit: string
    access: 'read' | 'write'
    allowedPaths: string[]
    checkIds: string[]
    environment: 'isolated' | 'mock-gateway'
    contractIds: string[]
  }>
}
```

- `read` 的 `allowedPaths=[]` 表示禁止写项目文件。`write` 必须列出明确仓内相对文件。`checkIds` 解析为受管命令和测试夹具，冻结其版本摘要。启动前核对 base、授权、计划版本、契约、锁、隔离环境和引擎能力，执行时限制可写挂载与外部访问，归档时再核对实际变更路径。执行器无法强制范围时拒绝并返回 `422 SCOPE_UNENFORCEABLE`，不能只凭提示词承诺限定写入。超范围记录违规、保留证据、阻断签收。新增文件、换基线、访问级别或检查变化均需新摘要和再授权。
- “继续只读调查”用 `POST /studio/conversations/:id/plans/:planId/return`，请求 `{expectedConversationRevision,planVersion,digest,reason}`，原因 1–2000 字。仅当前未授权计划可退回。200 `{conversation,returnedPlanId}`，原计划转 `superseded`，阶段回到调查，记录原因。后续用新 `task + inspect/plan` 发言补充要求。过期或已授权时返回 `409 VERSION_CONFLICT`。
- “仅重试 PAY”用 `POST /studio/conversations/:id/attempts/:aid/retry`，请求 `{expectedConversationRevision,stepId,planId,planVersion,digest,reason}`，原因 1–2000 字。要求会话 `active`、当前 Mission 与 episode、未签收、授权仍有效且无暂缓、接管或待恢复事项。只允许该计划该步骤最新一次已失败的只读尝试，包括已按失败结算的超时或已确认停止。历史 episode、已通过、未结算或已被替换的尝试返回 `409 ATTEMPT_STALE`，门禁未满足返回 `409 ACTION_NOT_READY`。成功返回 202 `{retryId,stepId,previousAttemptId,state:'queued',conversationRevision}`。
- 写入中止后先完成恢复核对，再按最新工作树重新调查、规划和授权。“重新派发”对只读步骤复用上述重试，对写步骤引导新计划。协调作业失败用 `retry_job`，联调重跑用 `run_joint_test`，待签收方案返工用 `rework`。运行级旧接口 `/runs/:runId/retry` 与 `/missions/:missionId/steps/:stepId/retry` 继续执行 V5 所有权校验，避免绕过会话级门禁。

**只读重试的原子状态变更**

1. 一个 CAS 事务内重查会话修订、活动 episode、步骤当前 `run_id` 与目标尝试、失败状态、授权摘要、上游提交和契约版本。用原尝试唯一键登记重试，受影响行数不符整批回滚。同键同体重放原回执，不重复派发。
2. 只复位目标 `mission_steps` 行。`state='pending',acceptance_state='pending',progress=0,run_id=NULL,acceptance_note='',accepted_at=NULL,accepted_by=NULL`。清除该消费步骤失效的验证指针，必要时契约从 `verified` 回到 `delivered`。保留 ORDERS 上游交付、旧尝试、日志和核对记录。按依赖、契约和全部步骤重算计划状态与交付门禁，撤销旧报告可签收资格，更新投影、时间线与会话修订后提交。[现有步骤复位](../../backend/src/work-conversation/service.ts#L6304) · [计划重算](../../backend/src/work-conversation/service.ts#L9457)
3. 复用计划调度器领取待执行步骤。出队及交接再查当前授权、契约、能力、依赖、写锁和重试记录。领取事务绑定新 Run、尝试和代次，时间线保留 `retryId,previousAttemptId`。结算只允许仍匹配该步骤的 `run_id + attemptId + generation` 写当前结果及验收。旧进程迟到只留历史，不能覆盖新证据。通过后重新生成报告并计算门禁。[可调度步骤](../../backend/src/work-conversation/service.ts#L9395) · [步骤结算](../../backend/src/work-conversation/service.ts#L11932)

<a id="desktop-additions"></a>

### 6.9 设置、空间与开发工具 · 接入增量

**离线边界**　浏览器允许时，页面在本机保存偏好、目标目录、空间、编排和定时任务定义、技能及模拟 MCP 服务器配置。刷新后会话、页签、运行记录、工具结果和模拟文件状态重置。探测读取协议样例，图片只读尺寸和缩略图，回复、指标、命令、连接与远端操作均为模拟。定时任务由用户点击触发。下文均为拟议接口，省略 `/api/v1`，沿用 6.1 的能力位和 6.3 的幂等键。

**通用读写**　下文的集合支持 `GET` 列表 `{items,nextCursor}` 和 `POST` 新建，单项 `/:resourceId` 支持 `GET/PATCH`。配置写入成功返回 `{item}`，新建 201、修改 200。记录带 `id,version,updatedAt`，编辑、启停或移除带 `expectedVersion`，冲突报 `409 VERSION_CONFLICT` 并回读。配置、历史版本和任务状态持久化，事件只带定位字段和修订号，断线重连按 ID 重读。目录变化另返回 `catalogRevision`，通过拟增的 `studio.catalog.updated {catalogRevision}` 刷新目标和能力。

#### 6.9.1 Bot、Agent、供应商与模型 · P0

| 入口 | 拟接入资源与关键字段 | 前端和服务端约束 |
| --- | --- | --- |
| 新建、编辑、试聊 | `/studio/profiles` 集合，`{kind:agent 或 bot,name,bio,glyph,harness,modelId,reasoningEffort?,template?,enabled}`。Bot 可选 `blank/review/release/daily` | 名称 1–40 字，职责 1–600 字。试聊打开预选该目标的空草稿，发送才创建轮次，可返回原会话。启停用 PATCH，删除自建项用 DELETE，保留历史快照。内置知远、青禾锁定名称和引擎，内置 Bot 可停用 |
| 默认对象与默认模型 | 客户端保存新会话默认目标的 ID，可选一个启用的 Bot、Agent 或模型。引擎、角色各自按版本更新 `defaultModelId` | 显式选择优先。新建 Bot/Agent 未指定 `modelId` 时在保存时解析当前启用的真实/默认模型（不默认选择计费的 OpenCode Go），没有可用模型时保存前返回 `422 MODEL_UNAVAILABLE`；提交前再次校验模型存在且启用。停用或删除默认对象前须改选或取消。模型兼容性按 6.1 复核，历史与在途轮次沿用原快照 |
| Bot 工具与项目 | 档案增 `{tools,projectIds}`，工具选 `files/images/checks/preview/write`，分别控制文件与项目引用、看图、运行检查、启动预览和项目写入 | 空项目集仅用对话内容。按本条项目、引用来源与档案范围交叉校验，图片另查模型能力。写入同时要求 `files`。超范围保留草稿并提示调整 |
| Agent 启动设置 | 档案增 `{command,args,cwd,permission}`，权限选 `read/ask/workspace`；`command/args/cwd` 为**仅展示字段**（`launchConfigApplied=false`），实际执行只用所选引擎的受管命令与隔离 worktree | 页面明确标注启动字段仅展示，不允许任意命令绕过审批。`permission=read` 的 Agent 规划结果强制降级为只读步骤，授权后执行仍强制只读，不产生写步骤。Agent 显式 harness 在规划、授权执行和只读重试全链路透传；项目不允许、引擎禁用、只读隔离未验证或 CLI 不可用时在提交/受理前拒绝。`harness=OPENCODE` 在 OpenCode v2 探测通过 `--standalone debug agents` 验证有效只读权限后开放（`eng-opencode` 与 OPENCODE Agent 可用；只读步骤使用 `--standalone` + 内联 v2 `permissions`/v1 `permission` 回退）；v1 或未验证时仍标记不可用并在提交前拒绝。 |
| Agent 落库 | 复用 5.1 现有 `/agents` 服务，按 `customAgentId` 关联 `studio_targets`。`bio` 仅展示，不映射为系统提示；Bot `instructions` 才作为版本化角色指令随回复发送，不授予工具、文件、项目或外部服务权限 | 一次事务保存档案与目标版本。Bot 保存版本化模板与工具范围。两种入口都要检查项目、空间、流程、定时任务和在途引用，停用、删除受阻返回 `409 RESOURCE_IN_USE` 及关联项，保留当前配置 |
| 连接管理 | `/studio/providers` 集合，`{name,protocol,endpoint,credentialRef?,enabled}`。按 OpenAI 兼容、Anthropic Messages、Google Gemini、Ollama 预填地址。测试连接返回 `{state,checkedAt,reason}`，改配置后失效 | 后端仅允许已批准的服务地址，限制重定向、超时与响应体。凭据用系统凭据库的引用，地址禁含凭据、查询串或片段。只回显脱敏地址与 `credentialState`，离线页的模拟状态不能作为凭据 |
| 探测与勾选 | `POST /studio/providers/:pid/probe {expectedVersion}` → `{probeId,expiresAt,items:[{code,name,imported,capabilities}]}`。`POST /studio/providers/:pid/import {expectedVersion,probeId,codes}` → `{items,skipped,catalogRevision}` | 按 ID、图文和推理能力筛选，全选仅影响当前可选结果。提交全部已勾选项，校验版本和批次，过期要求重探。事务按 `providerId + code` 去重，已导入项禁选。供应商缺少枚举接口时转手动声明 |
| 手动声明、调整 | 扩展 7.2 的 `/studio/models` 集合，`{providerId,code,name,contextWindow,vision,reasoning,reasoningEffort?,enabled}`。远端 `code` 匹配 `^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,99}$`，显示名 ≤48 字，另分配 URL 安全的 `modelId` | 示例窗口 1–2048 K，契约用 token 整数，建议 1 K 按 1024 换算。保存声明后按 7.2 做单模型探测，可用能力取声明与实测的交集。供应商和模型启停、移除同样校验引用 |

**助手待办与活动**　侧栏和 Bot 主页按目标 ID 关联会话、草稿与 6.9.4 的任务。从侧栏新建 Bot 会话时，继承本条范围内且该 Bot 可访问的项目与工作树定位。Ctrl+I 汇集 6.6 的待处理会话、Bot 请求和需要介入的任务，按来源类型和 ID 去重。点任务回到对应步骤或运行记录。离线稿的“后台任务”列出全部规划中、运行中和已暂停的编排。“最近完成的 AI 编排”最多展示四条，点开可看汇总。每条编排只保留当前运行。

拟增 `GET /studio/profiles/:pid/requests`，返回 `{items:[{id,version,projectId,path,question,options,state,conversationId}],nextCursor}`。审查助手的“发布说明缺少回滚步骤”需要可读 `STORE / README.md`。选择“补充回滚步骤”或“只列风险”后，`POST /studio/profiles/:pid/requests/:rid/answer {expectedVersion,optionId}` 复核范围、受理一轮回复并将 `pending` 更新为 `answered`，返回 `{conversationId,turnId,state}`。重复提交只产生一轮，已处理项可继续会话。答复只生成建议。

`/engine` 直接选择 Pi 或 DSH，协议用 `kind=engine` 和目录返回的 ID，`harness` 分别为 `PI/DSH`。示例允许直接引擎、自建 Agent 和 Bot 选择自定义模型，知远与青禾限内置候选。接入时按引擎、模型版本、协议、项目许可和运行模式求交集。普通回复要求经验证的无工具适配器。工程派发须有唯一绑定成员和可强制执行的模型参数。DSH 现有 V5 驱动未传逐轮模型，能力未验证时返回 `422 CAPABILITY_UNSUPPORTED`，保留选择与草稿。切换本轮目标和模型只修改草稿，原生配置只走 5.2 的显式保存操作。

#### 6.9.2 逐轮推理、多模态与指标 · P0

- `reasoningEffort` 选 `auto/low/medium/high`。优先用本轮显式值，再用兼容的档案设置、模型默认值。模型 `reasoningOptions=[]` 表示固定推理，隐藏调节按钮且省略强度字段。未知能力按关闭处理。Matrix 取协调员支持的选项，成员单独解析。服务端校验并冻结 `target,modelId,modelVersion,harness,reasoningEffort`，在回执与消息载荷回显。排队和重生成使用原快照，插话时连同空间与工作树一并核对，失配走 6.4。
- 示例图文或纯图每条最多 4 张 JPEG、PNG、WebP，单张 ≤8 MiB，本地缩略图最长边 320 像素。接入时复用已有会话，无 ID 则先建空会话 → 逐张 `POST /attachments` → 收到同会话 `ready` ID → `POST /studio/conversations/:id/inputs`。纯图以 `body:""` 和非空 `attachmentIds` 发送，预览标题可取首张文件名。仅在 `visionInput=true`、`route=reply` 且至少一张受支持图片就绪时放行空正文。切去文本模型时保留图片并提示换回或移除。
- 后端校验归属、文件签名、解码尺寸、MIME、哈希和实际字节，数量与大小取服务、目标、模型及 HTTP 限额交集，含图片的回复按附件顺序交给适配器。附件按 7.1 与用户条目同事务绑定，`context_json` 保留顺序、ID 和校验和。重生成重新验权，失效时要求重传。v29 仍要求正文，默认 multipart 整包仅 1 MiB，三种引擎原生图片输入均待验证，详见 3.7。

拟接入的纯图请求示例假定目录已经验证 Pi 与所选模型支持图像、无工具回复及中档推理，附件属于本会话。上传成功后向 `POST /studio/conversations/:id/inputs` 提交以下内容。

```json
{"expectedConversationRevision":0,"input":{"clientId":"pic-1","body":"","route":"reply","projectIds":[],"target":{"kind":"engine","id":"eng-pi","version":2,"modelId":"mdl-vision"},"reasoningEffort":"medium","attachmentIds":["ATT-1"]}}
```

| 状态栏 | 来源与算法 | 缺数或流式处理中 |
| --- | --- | --- |
| 上下文 | 草稿调 6.7 的 `/studio/conversations/:id/context/estimate`，含历史、引用、图片和指令。完成后取该生成的 `inputTokens / contextWindow`，展示百分比。输出预留量单列 | 估算标 `source=estimate`，窗口或用量未知时显示 `—` |
| TPS | 按同一 `generationId` 记录供应商输出 token 与有效生成毫秒数，`1000 × outputTokens / generationMs`。计时限定生成阶段，排除排队与首字等待 | 无可靠计时或计数、生成未完成时用 `null` |
| 缓存命中率 | 适配器将供应商缓存读取量映射为 `cachedInputTokens`，总输入 `inputTokens` 含缓存读取量。命中率为两者之比，显示为百分比 | 缓存写入量另计。缺少读取数据用 `null`，确认零命中才显示 `0%` |

最终的 `Usage` 随 `item.updated` 和详情投影回传。分母为零、来源不明或计数矛盾时对应比率为 `null`，UI 显示 `—`。切目标或重生成后按轮次和生成 ID 选择指标，多成员分别展示。只有供应商实测值参与 TPS 与命中率计算。

#### 6.9.3 协作空间、会话分支和交换目录 · P1

**现有 v29**　5.4 的 `/spaces` 支持建、查、改空间和读取任务交换文件。新建 V5 会话及 Mission 的 `space_id` 均写 NULL，接手旧 Mission 时才可能带入空间。现有空间路由缺少按仓配置负责人和树、绑定当前会话及移除入口。[空间路由](../../backend/src/routes/spaces.ts#L23) · [V5 新建](../../backend/src/work-conversation/service.ts#L2420) · [接手](../../backend/src/work-conversation/service.ts#L2739)

1. 先用 5.1 的 `/directories` 和 `/projects` 登记仓库，默认分支以 Git 实测为准。拟增 `/studio/spaces` 集合，复用现有空间服务，将 `{name,exchangeParentDir,members:[{projectId,target:TargetKey,treeMode}]}` 原子保存。Studio 新建时必填交换父目录 `exchangeParentDir`，要求本机绝对路径。至少一个项目，每仓一名启用的 Agent 或引擎，`treeMode=base/space` 对应主工作树或空间独立工作树。响应含 `exchangeDir,version,members`，空间图按真实成员与树定位。旧空间改动也要推进版本。
2. 6.3 新建会话允许附 `space:{id,version}`，初始项目取该版本的成员仓。绑定当前会话或退出用 `PUT /studio/conversations/:id/space {expectedConversationRevision,space}`，退出传 `space:null`，返回 `{conversation,members,space}`。事务内核对版本和范围，绑定缺仓按 6.3 整批关联，退出恢复原选择。绑定只决定可选范围，写入另走 6.8。移除空间用 `DELETE /studio/spaces/:spaceId`，先展示受影响的会话与任务，在途有引用时拒绝，确认后归档空间、解绑、暂停关联调度并保留历史。
3. 逐轮 `projectIds` 只能在生效范围内缩小。空间内发送给 Matrix 时，`Studio.capture` 按参与仓记录当前分支与工作树路径。回放使用快照中的选中仓和各仓工作树。接入时将每轮记录映射为服务端 `workspaceSnapshot={spaceId,spaceVersion,missionId,exchangeDir,roster:[{projectId,memberId,target,worktreeId,branch,baseCommit}]}`，与 `StudioInput.route` 分开。写入 `work_conversations.space_id`，建任务时写 `missions.space_id`。按 `conversationId + episode` 冻结任务的空间和成员，每轮再冻结实际子集。配置变更只影响后续绑定，换空间或成员与当前任务冲突时报 `409 RESOURCE_IN_USE`，新任务用独立 Mission。出队重查树、锁和身份。
4. 派生会话用 `POST /studio/conversations/:id/forks {expectedConversationRevision,throughSeq,title?}` → 201 `{conversation,parentId,throughSeq,worktrees}`。记录来源和可返回的父会话，按 6.5 复制可见且已完成的公开讨论。新会话按仓从记录的提交创建独立 Git 分支与工作树，重建成员，写操作重新申请授权。父会话的队列、私有上下文、写锁和工具进程只归原会话。建树失败清理本次新建资源，重试按原键核对。

**目录与任务交接**　Studio 只提交父路径，服务端计算 `<exchangeParentDir>/<spaceId>/exchange`。拒绝链接、越界及与仓库、工作树、其他空间重叠的路径。v29 的 `POST /spaces` 允许省略父目录，已有空间可继续使用默认 `<dataDir>/spaces/<spaceId>/exchange`。编辑省略该字段时沿用已存路径，已有任务或目录非空时改位置返回 `409 RESOURCE_IN_USE`。[路径校验](../../backend/src/space-exchange.ts#L106) · [目录变更](../../backend/src/space-exchange.ts#L169)

空间图以该空间最近一轮有参与仓的记录为准。选中参与仓时显示“上次任务”，接收方为该轮其余参与仓。缺少记录或选中仓未参与该轮时显示“全空间示例”，仅预览路径。实际交接按每轮冻结的参与仓投递，单仓任务没有其他接收方。

旧协作按 `missions.space_id + project_ids_json` 限定任务和仓，跳过 `ask`。在工作树 `.relay/share` 记录发布基线，其他仓的资料复制到 `.relay/shared/<projectId>/` 只读使用。成功运行后仅发布变动的 UTF-8 文本到 `<exchangeDir>/<missionId>/<projectId>/<name>`，允许 `md/txt/json/csv/yaml/yml`，每文件 ≤64 KiB，每任务每仓 ≤16 个，最多扫描 128 项。Studio 需在 V5 的准备与成功结算处接入相同约束，按冻结子集过滤副本，清理旧任务残留，失败重试防止重复发布。前端沿用 5.4 的交换列表与内容接口。[准备与发布](../../backend/src/space-exchange.ts#L380) · [旧准备入口](../../backend/src/collaboration/turns.ts#L837) · [旧发布入口](../../backend/src/collaboration/turns.ts#L168)

#### 6.9.4 编排与定时任务 · P1

**离线演示**　“用 AI 编排”按目标关键词、本机目录和空间成员生成步骤，计时器分段展示规划、交接与结果。手动编排可模拟回收。页面允许模拟追问、失败和审批，切换会话或编排后仍按原运行推进。`matrix.studio.jobs.v1` 只保存定义，运行、尝试与原会话关联留在内存。接入时由服务端持久化计划、运行和事件，选中的页签只决定显示内容。

| 入口 | 拟接入资源 | 状态与依赖 |
| --- | --- | --- |
| 按目标生成计划 | `POST /studio/workflow-plans {conversationId,goal,spaceId,spaceVersion,scope,workers,approval,execute}` → 202 `{runId,revision,state:'planning'}` | 无会话 ID 时先按 6.3 建空会话。解析非空目标和空间范围，匹配有权限的执行者，生成带版本的编排。`execute=false` 进入 `planned` 待编辑或派发，`true` 通过检查后在同一运行自动派发 |
| 编排编辑 | `/studio/workflows` 集合，`{name,owner:TargetKey,spaceId,projectIds,steps:[{id,title,owner,projectId,output,dependsOn,gate}]}`，生成项另存 `goal` | 校验非空步骤、依赖存在、无环、项目与目标有效。在途定义锁定，待派发项可改步骤、负责人、依赖与决策门。“填入草稿”和“给负责人拟稿”仅带入目标、范围和文字 |
| 分轮派发 | `POST /studio/workflows/:wid/runs {expectedVersion,conversationId}` → 202 `{runId,revision,state,steps}`。运行冻结定义版本、来源会话与空间快照 | 按有向无环图（DAG）并行派发就绪步骤，执行者提问进入 `waiting_reply`，人工门进入 `waiting_decision`。仅成功输出或已批准的门放行后继。整次重跑另建运行 |
| 补充与控制 | `POST /studio/workflow-runs/:rid/actions {revision,action,stepId?,attemptId?,message?,reason?}`，支持 `message/retry/pause/resume/stop/approve/reject`，返回 `{runId,revision,state}` | 逐步动作必带当前 `stepId,attemptId`。冲突报 `409 VERSION_CONFLICT` 或 `409 ATTEMPT_STALE` 并重读。暂停与停止作用于指定运行 |
| 执行流与汇总 | `GET /studio/workflow-runs/:rid` 返回 `{runId,workflowId?,definitionVersion?,conversationId,state,revision,steps,summary?,error?}`。同路径追加 `/events?after=…` 按序补读 `{items,nextAfter}` | 规划中即可读取。`studio.run.updated` 提醒按运行和修订刷新。完成后由用户按发起时的 `conversationId` 回填可编辑汇总，原会话只读时阻止回填 |
| 定时任务 | `/studio/automations` 集合，`{name,owner,spaceId,projectIds,instruction,schedule,at?,weekday?,rrule?,dtstart?,timeZone,enabled,precheck?,timeout,reuse,retryMax?,retryBackoffSec?,sessionPermission?}`。返回 `nextRunAt,lastRunAt,rrule,dtstart,retryMax,retryBackoffSec,sessionPermission` | 支持 `weekdays/daily/weekly/hourly/manual/custom`；`custom` 使用 RFC 5545 `rrule` 与 `dtstart`（YEARLY/MONTHLY/WEEKLY/DAILY/HOURLY、INTERVAL、COUNT、UNTIL、多 BYDAY/BYHOUR/BYMINUTE、BYMONTHDAY/BYMONTH/BYSETPOS/WKST 等）。按本地时间与 IANA 时区计算下一次 UTC 时间并处理 DST，手动或停用返回 `null`。按 `automationId + scheduledAt` 去重，重启核对租约，派发前复核版本、空间、能力和权限；失败/预检失败可按 `retryMax`/`retryBackoffSec` 调度唯一重试并发出 `studio.automation.failed`（前端 SSE 实时刷新） |
| 计划预检 | `precheck` 在真实服务映射为受管检查，`timeout` 为 1–3600 秒，默认 60。记录 `{exitCode,timedOut,durationMs,command,cwd,stdout,stderr,outputTruncated,signal,error}` | 正式运行（手动/定时）在首个项目根目录以脱敏环境、超时与进程树终止真实执行预检；未配置或退出码为 0 且未超时才继续。非零、超时或无法启动记 `precheck_failed`，均无新增会话或轮次；预演不执行预检 |
| 试跑、重跑 | `POST /studio/automations/:automationId/runs {expectedVersion,dryRun:true,previousRunId?}` → 202 `{runId,state}` | 手动试运行和手动重跑跳过预检。离线页把成功结果写入模拟会话。接入时试跑仅生成预览记录，正式触发另核对执行权限 |
| 运行历史 | 两类定义在各自 `/:resourceId/runs` 上 GET 列表，追加 `/:runId` 读详情。记录 `definitionVersion,trigger,state,startedAt,endedAt,steps,error`，定时任务另含 `precheckResult,conversationId,turnId,reused` | `reuse=true` 时，同时核对上次运行记录和原会话当前的收件人及项目列表。两者均与任务匹配、原会话仍在同一空间且可用、空闲才续写，否则新建。按轮次定位结果。`studio.run.updated {runId,revision,state}` 通知刷新，迟到事件按修订丢弃 |

**从目标到派发**　`scope.mode` 取 `auto/conversation/all/selected`，分别在已选空间内自动选仓、沿用会话范围、取全部或显式指定。`conversation/selected` 另带 `projectIds`。`workers.mode` 取 `auto/agent/bot/target`，指定个人时带 `target:TargetKey`。`approval` 取 `auto/before_summary/none`，对应按目标审批、汇总前审批、全程自动。规划器可调用受管模型或采用本地规则，输出须经服务端校验。依赖图非法返回 `422 WORKFLOW_GRAPH_INVALID`，无合适执行者返回 `422 TARGET_SCOPE_MISMATCH`。受理后发现错误则写入运行的 `error`，保留目标供修订。

**尝试与交接**　每步保存 `{stepId,workerId,state,attempts,output}`，每次派发追加 `{attemptId,state,inputs,messages,tools,output?,error?}`。调度器在领取时冻结 `inputs[]` 的 `{stepId,attemptId,projectIds,outputId,digest,text}`，只读上游当前成功尝试的输出。例子中，定位请求后 ORDERS 和 PAY 并行回放，汇总步骤同时接收两条结果。若中间设决策门，继续传递该门收到的输入及批准意见。`result.md` 归入尝试结果，工程写入另按 6.8 授权。

**执行流**　事件记 `{seq,runId,revision,kind,stepId?,attemptId?,time,text}`，覆盖规划、派发、上游交接、增量、提问、答复、批准、失败、重试、控制和完成。前端按 `runId + seq` 去重，按 `stepId + attemptId` 展示消息、工具与结果。断线后按游标补读并核对最新修订。只有当前运行、步骤和尝试可结算，迟到输出保留在历史。

- 答复使原尝试继续。运行中可补充指令，失败后补充留给下次派发。“发送并重试”在同一请求用 `retry` 携带 `message`。重试只给失败步骤新增尝试，沿用有效输入与补充指令。保留首轮失败和并行分支成功记录。
- 暂停冻结规划与新派发，在途结果先记录，继续时复核版本、权限与已交接集合。停止请求阻止后继并请求中断在途执行，核对回执后标记终态。批准才放行，退回结束本次运行。停止、退回均保留已完成的输出。
- 原会话输入框上方显示编排状态、进度和当前步骤，点进度回到运行或汇总。收起进度只隐藏该运行的提示。“汇总到原会话”把目标、各步负责人、项目与结论追加至原草稿，由用户确认发送。离线稿遇到已有会话、草稿、指定目标、引用或项目范围时，仅追加带来源空间和项目的汇总，保留原目标、引用与项目。手动编排可汇总到当前草稿。接入时发送前再核对来源范围。

**执行权限**　派发与交接前复核执行对象和模型。编排中 Bot 的非人工步骤要求 `files`、`checks` 和所在仓访问权。自动编排还要覆盖所有上游输入的来源仓，经过审批仍保留来源。普通模型和 Bot 发言走 `reply`，步骤工具由调度器独立检查。定时任务要求 Bot 可访问全部所选仓且启用 `files`，配置预检或指令涉及测试、回归、运行检查时另需 `checks`。权限失效时暂停派发，提示调整配置，仍可停止。

#### 6.9.5 停靠区与开发工具 · P1 / P2

客户端按会话保存当前页、分栏、滚动、标签和选中仓，收起后用工作台入口、Ctrl+Alt+B 或对应页重新打开。服务端按主体与 `scope={conversationId,spaceId,projectId,worktreeId}` 隔离资源，路径由已登记的工作树解析，核对分支和权限。“操作项目”要求先选仓。无仓终端需独立授权根目录。重开先查句柄及修订，已退出或过期时提示新建。回放只读，实时工具限用户显式操作。下列会话内子路径接在 `/studio/conversations/:id` 后。

**从会话操作当前项目**　从输入框、Bot 主页或角色档案打开“操作项目”。档案入口使用该角色执行，保留原草稿和收件人。选择本条范围内的一个仓，核对工作树、分支与权限。直选模型时使用本地工具。项目动作独立提交，普通 `reply` 和工程 `task` 仍按 6.2 路由。

**离线交互**　输入 `/run` 或 `/tools` 打开面板。草稿没有引用、附件或正在处理的图片时，页面会去掉首尾空白，精确匹配以下短句。其他正文走原发送流程。

| 完整输入 | 示例动作 |
| --- | --- |
| “查看项目改动”“查看改动”或 `git status` | 打开 Git，查看当前工作树状态 |
| “读取文件” | 在终端显示 `src/store.config.ts` |
| “运行测试”或 `npm test` | 显示两项示例测试的模拟结果 |
| “启动预览”或 `npm run dev` | 打开模拟浏览器，可回看终端输出 |
| “修改配置”或“修改页面标题” | 打开配置编辑器 |
| “关闭在线退款”或“打开在线退款” | 预览开关变更 |

读取与修改限模拟文件 `src/store.config.ts`。可改商店、订单页、收款页标题（1–48 字符）或在线退款开关。修改、撤销都要预览 Diff 并确认。预览和确认时都检查目标块的行内评论，有未提交内容时保留评论，提示先处理。撤销将选中字段还原到当前提交的值。若该块已暂存，预览会提示本次操作将取消该块暂存。确认后可在 Git 和终端核对变更，有预览权限时同时打开对应页面。回执标出执行者、操作、项目、分支、结果和工具入口，切换工作树后须先切回才能重开。

**拟议接入**

1. 首个项目操作前若无会话 ID，先按 6.3 建空会话并关联所选仓。`POST /project-actions {scope,actor,action,expectedHead,path?,checkId?,change?}` 以 `actor:TargetKey` 锁定对象版本。查看改动、读文件、测试、预览依次取 `changes/read/test/preview`。回放禁用全部项目操作。已签收、非 `auto` 模式或只读 Agent 仅允许有权限的 `changes / read`。`test / preview / edit / undo` 均要求 `auto`、可操作的会话及对应的能力和权限。前端提交和确认前重查意图，切换模式后旧预览作废。后端重查可核验的会话状态、6.1 的对应能力、本轮范围、档案权限和相关授权。提案请求体未携带意图，服务端的模式绑定来源待定。`#solo` 和双仓示例中的 PAY 同样只读，普通新会话中的 PAY 可按权限修改。Bot 另查 6.9.1 的项目与工具权限。测试、预览用受管命令。
2. 修改 `edit` 或撤销 `undo` 先生成 Diff，返回 `{actionId,state:'pending',revision,patchHash,indexDigest,diff}`。`change` 含 `key`，修改另传 `value`。取消即丢弃预览。确认用 `POST /project-actions/:actionId/confirm {revision,patchHash,indexDigest,authorizationId}`，绑定 6.8 的计划、文件范围与授权。重查执行对象、范围、工作树、文件摘要、暂存状态及写锁。版本冲突返回 `409 VERSION_CONFLICT` 并要求重新预览。
3. 将 `{actionId,state,scope,actor,branch,revision,summary,toolId}` 作为回执写入原会话时间线，按动作 ID 去重。首个操作也让会话进入 6.6 的最近列表。重开工具时核对会话、空间、项目与工作树，恢复原作用域的视图。

| 入口 | 拟接入接口和数据 | 实际依赖与失败边界 |
| --- | --- | --- |
| SSH 主机与导入 | 全局 `/studio/ssh-hosts` 集合，`{name,address,port,user,auth,credentialRef?,dir,jump?}`。客户端解析粘贴的 OpenSSH `Host` 段，勾选有效项后逐项保存 | 忽略 `Include/Match`，过滤重复目标和无效端口。密钥路径映射到受管凭据，代理命令仅展示。跳板主机与代理命令互斥 |
| 连接与转发 | `POST /studio/ssh-hosts/:hid/test {expectedVersion}` → `{state,fingerprint,latencyMs,reason}`。`POST /ssh-connections {scope,hostId,expectedVersion,fingerprint}` → `{connectionId,state}`。再向 `/ssh-connections/:cid/forwards` 提交 `{localPort,remotePort}`，返回 `{forwardId,state}` | 接入 SSH Agent 或受管密钥，初次确认指纹，变更阻断。本地仅绑定 `127.0.0.1`，端口 1–65535，已占用返回冲突。按 ID 用 DELETE 停止转发或断开连接。断开释放转发，保留终端输出 |
| 交互终端 | `POST /terminals {scope,shell,hostId?,cols,rows}` → `{terminalId,state,seq}`。`GET /terminals/:tid?after=…` 补输出，`POST /terminals/:tid/actions` 传 `{seq,action,data?,cols?,rows?}`，动作 `input/resize/close` | 本机 PTY、Windows ConPTY 与 PowerShell，远程按主机 ID 建 SSH 通道。标签可向右或向下分屏，每窗格独立进程、草稿、历史与输出序号。搜索与清屏只改视图。恢复标签先核对句柄。按输入序号去重，断线核对交付，禁止自动重放命令 |
| Git 与工作树 | `GET /git/status`、`GET /git/diff`、`GET /git/history` 按作用域取 `{branch,head,indexDigest,files,commits}` 或补丁。`POST /git/actions {scope,action,expectedHead,indexDigest,paths?,patchHash?,hunkIds?,branch?,message?}` | 支持切树、建分支、整文件或逐块暂存和取消暂存。按补丁摘要校验选块，只提交暂存内容。写前复核目标树、授权与写锁，冲突 409 后重读。终端操作后同步状态 |
| 行评与 PR 预览 | 行评带 `path,patchHash,side,line,comment`。拟用 `GET /git/compare` 按 `scope,base,head` 取 `{baseCommit,headCommit,commits,files}` | 按分支间新增提交生成标题和说明，可编辑、标记草稿并填入对话。重选目标分支或提交集合变化时重算差集，旧预览失效，保留手改文案。无新增提交时禁用预览。页面只预览 PR |
| 受控浏览器 | 每标签 `POST /browsers {scope,url}` → `{browserId,pageRevision,title,url}`，`POST /browsers/:bid/actions {pageRevision,action,url?,selector?,comment?}`，支持导航、前进、后退、刷新、选取、注释和关闭 | 离线页操作虚拟订单与支付页。接入时隔离浏览上下文、限制来源与跳转。注释绑定页面修订、来源、选择器与脱敏文本，过期要求重选 |
| Console 与 Network | `GET /browsers/:bid/records` 按 `pageRevision,kind,after` 补取 `{records,nextAfter}`，按 `seq` 定位消息或请求的 `method,url,status,durationMs` 和脱敏摘要 | 切页与恢复标签时按浏览器和页面修订读取。用户选中日志或请求后按下述摘录流程引用 |

终端输出和浏览器状态经鉴权的专属通道传输。全局事件 `studio.tool.updated` 只发 `{conversationId,toolId,state,revision}`。示例把所选内容填入草稿。接入时，用户选中终端输出、Git 片段、行评、网页元素、注释或日志后，`POST /tool-excerpts {scope,toolId,revision,selection}` 生成可核验的脱敏摘录，返回 `{excerptId,revision,preview}`。发送时用 `StudioRef.kind=tool-excerpt`，按 6.5 再验同会话、范围和有效性。摘录排除凭据、Cookie 和未选择的日志。

#### 6.9.6 技能库 · Skills 与 MCP 服务器 · P2

**全页入口**　从侧栏打开技能库，在 Skills 与 MCP 服务器之间切换。设置页展示当前会话可用数量。两类目录均可搜索，按已安装、当前可用、项目级、已停用筛选。Skills 另有“可安装”。离线页用 `matrix.studio.library.v1` 保存目录、启停、范围与工具授权。刷新发现只读取内置样例，导入只读取用户选择的文件。连接测试、工具同步和执行使用文档与工作项样例，全程在页面内完成。

**范围与版本**　两类配置共用 `{id,version,name,origin,enabled,projectId?,target?,updatedAt}`。`origin=builtin/local/import`，省略项目表示全局，省略 `target:TargetKey` 表示全部对象。设置按 6.9 的通用读写保存，启停用 PATCH，删除非内置项用 DELETE。列表可传 `q,filter,cursor`，按 `conversationId,target,projectIds` 解析可用性，返回 `available,reason`。项目级项要求本条包含该仓，指定对象须启用且匹配，Bot 须能访问本条全部项目，使用 MCP 工具另需 `files`。

| 入口 | 拟接入资源与数据 | 校验与失败处理 |
| --- | --- | --- |
| 发现与安装 | `GET /studio/skills/discover` → `{items:[{candidateId,key,name,description,digest}]}`。`POST /studio/skills/install {candidateId,digest}` | 服务端仅读取批准目录内的 `SKILL.md`，排除已安装项。安装前校验来源和摘要，变化后重新发现 |
| 新建、导入与编辑 | `/studio/skills` 集合。表单 `{key,name,description,body}` 或源码 `{source,fileName?}` 二选一，`POST /studio/skills/validate` 返回解析字段和规范化预览 | 原文与版本一起保存。内置命令名固定。重复或占用保留命令返回 `409 SKILL_KEY_CONFLICT`，解析失败返回 `400 VALIDATION_ERROR` 并标出字段 |
| 添加服务器 | `/studio/mcp-servers` 集合，`{name,transport,command?,args?,url?,credentialRef?}`，另带范围和开关 | `stdio` 用受管程序和参数数组，`http` 用已批准的 HTTP(S) 地址。凭据由系统凭据库解析，地址、参数和事件禁带明文密钥。新服务器默认零授权 |
| 检测与同步 | `POST /studio/mcp-servers/:sid/probe` 和 `POST /studio/mcp-servers/:sid/sync` 各带 `{expectedVersion}`，返回 `{state,checkedAt,reason?,connectionRevision,toolsRevision,tools}`。工具含 `{name,description,inputSchema,allowed}` | MCP 客户端建立进程或 HTTP 会话，完成 `initialize` 后按 `tools/list` 同步。缺凭据报 `422 MCP_CREDENTIAL_MISSING`，连接失败报 `502 MCP_UNREACHABLE`，可修改后重测。停用时释放连接 |
| 逐项授权 | `PATCH /studio/mcp-servers/:sid {expectedVersion,toolsRevision,allowed}`，`allowed` 为授权工具名数组 | 连接身份改变时递增 `connectionRevision` 并清空授权。同步只保留仍匹配的工具，新增或参数约束变化须重新授权。版本冲突回读 |
| 试用与调用 | `POST /studio/conversations/:id/mcp-calls {serverId,expectedVersion,toolsRevision,tool,arguments,target,projectIds}` → 202 `{callId,state}`。追加 `/:callId` 用 GET 查询 `{state,revision,preview?,error?}` | 调用前核对归属、连接、工具授权和 `inputSchema`。无会话 ID 时先按 6.3 建空会话。参数错误返回 `400 VALIDATION_ERROR`。执行 `tools/call`，超时或断线且结果不明记 `unknown`，禁止自动重发 |
| 加入会话 | `POST /studio/conversations/:id/mcp-calls/:callId/excerpts {revision,selection}` 复用 6.9.5 的 `tool-excerpt` 回执。摘录保存来源会话、项目、对象、服务器、连接修订、工具及授权版本 | 仅展示脱敏预览，改参数后清空旧预览。撤权后调用报 `403 MCP_TOOL_FORBIDDEN`，失效引用报 `409 STALE_REFERENCE`。保留草稿供移除或重新授权后重选 |

**技能格式**　支持粘贴源码或导入 ≤64 KiB 的 `.md` 文件。两行 `---` 之间为单行元数据，`name` 对应命令名 `key`，取 `^[a-z][a-z0-9-]{0,47}$`。`title` 为显示名，省略时取命令名，最长 64 字。`description` 必填，最长 300 字。下方 Markdown 指令 1–32768 字。拒绝重复字段，表单与源码切换须保留额外元数据。

**离线稿的连接变更**　修改传输方式、启动命令、参数、地址或模拟工具集会改变连接身份。即使重新授权同名工具，也须重新选择工具、执行并加入新结果。只切换服务器启停或单个工具授权时，恢复开关后，原引用通过范围与连接检查即可继续使用。

**草稿与撤权**　选技能时插入可编辑文字并记录 `skillBindings`。服务端核对 ID、命令名、版本、启停、项目与目标，失效返回 `409 SKILL_CHANGED`，提示移除命令或重新选择。试用工具、接收结果、加入会话、发送、出队、实际交接和重生成均重查连接修订、适用范围与授权。授权撤销后停止后续交接，历史尝试可查。全局事件仅通知目录修订或调用状态，详细结果限原会话按 ID 读取。

**建议联调**　用本地 fixture 串行验证探测重复导入、手建图文模型、直接 Pi 或 DSH 试聊和固定推理。注入纯图、超限、切模型、缓存为零及缺指标。双仓绑定后缩小范围并派生会话，检查目录、任务副本、树和工具状态的隔离。编排按 10.3 测并行交接、门禁和重试。用本地技能样例和模拟 MCP 客户端测导入、工具同步与撤权。定时器使用可控时钟，核对试跑、停用、跨时区与重启去重。再模拟收起重开、进程退出、SSH 指纹变化、Git 并发修改和浏览器越界跳转。

<a id="storage"></a>

## 7. 存储、模型适配器和迁移 · 提案

### 7.1 SQLite 增量设计

建议以 v29 的下一空闲迁移号交付下表，当前候选 v30。沿用 `work_conversations`、`work_conversation_members`、`mission_links`、`work_conversation_items`、`user_input_queue`、`attachments`、`run_attempts`、授权及交付表。下表 `cid` 均指向 `work_conversations.id`。ID 与时间用 TEXT，计数与版本用 INTEGER，JSON 用 TEXT 并做版本化严格校验。`?` 表示可空，其他列非空。历史凭证使用外键限制删除，活动状态用带版本的条件更新。[现有 schema](../../backend/src/work-conversation/schema.ts) · [持久化入口](../../backend/src/db.ts)

| 拟新增表 | 关键列 | 约束、索引和生命周期 |
| --- | --- | --- |
| `studio_conversations` | `cid PK, protocol, created_at, upgraded_at?` | 标记为 Studio 协议，避免从成员数或消息类型推断。未升级的旧库记录缺此行 |
| `studio_targets` | `id,kind,version,name,bio,custom_agent_id?,model_ids_json,default_model_id?,template_ref?,config_json,enabled,updated_at` | PK `(kind,id,version)`，`custom_agent_id` 关联现有 Agent，模型 ID 引用已登记版本。新版本追加，旧版停用仍可展示。索引 `(enabled,kind,name)` |
| `studio_models` | `id,version,provider,remote_model,endpoint_ref,credential_ref?,limits_json,probe_json,enabled,updated_at` | PK `(id,version)`。按实例保存模型别名，模型配置变更同步提升受影响目标版本及目录修订 |
| `studio_turns` | `id PK,cid,client_id,request_digest,route,intent,user_item_id,input_id?,target_kind,target_id,target_version,target_snapshot_json,context_json,refs_json,receipt_json,created_at` | 唯一 `(cid,client_id)`、`user_item_id`、非空 `input_id`。目标复合 FK，用户条目 FK 指向 journal，`input_id` FK 指向工程队列且仅 `task` 非空。索引 `(cid,created_at,id)` 和 `(target_id,cid)` |
| `studio_turn_projects` | `turn_id,project_id,position,member_id` | FK 分别指向轮次、项目、会话成员。PK `(turn_id,project_id)`，唯一 `(turn_id,position)`。写入时验证同会话和项目。无仓为零行 |
| `studio_generations` | `id PK,cid,turn_id,item_id,retry_of?,state,revision,lease_owner?,lease_until?,lease_epoch,provider_request_id?,usage_json?,error_json?,created_at,started_at?,ended_at?` | `turn_id`、`item_id` 和 `retry_of` 分别指向轮次、唯一答案条目和上一生成。仅 `reply` 可建。对活动状态 `queued/streaming/stopping` 建 `cid` 部分唯一索引。索引 `(state,lease_until)`，终态禁止改写正文 |
| `studio_requests` | `actor,method,path,key,request_digest,status,response_json,cid?,created_at` | PK `(actor,method,path,key)`，与业务事务一同写成功回执，索引 `(cid,created_at)`。本地单用户取固定主体 ID。首版与会话同生命周期保留创建键与写入回执 |
| `studio_plan_scopes` | `plan_id PK,cid,version,scope_json,digest,created_at` | FK 至 `mission_plans.id`，内容不可变。仅由服务端计划生成写入，授权快照也存对应范围 |
| `studio_step_retries` | `id PK,cid,mission_id,episode,step_id,previous_attempt_id,attempt_id?,generation?,plan_id,plan_digest,state,reason,created_at,updated_at` | 前后尝试 FK 至 `run_attempts.id`，原尝试唯一。校验 Mission、episode、计划与步骤归属。`queued/running/completed/failed/canceled`，队列索引 `(state,created_at)` |
| `studio_evidence` | `id PK,cid,project_id,attempt_id?,kind,commit_id,path,checksum,storage_key,metadata_json,created_at,expires_at?` | 项目、尝试 FK。类型 `file/diff/records`。索引 `(cid,project_id,commit_id,path)` 与 `(attempt_id,kind)`。内容按摘要存入受管目录，过期保留摘要和失效时间 |

- `target_snapshot_json` 固定显示名、模型别名及版本、引擎配置摘要、推理强度、模板版本、已解析路由和 `workspaceSnapshot`。`context_json` 固定模式、话题边界、历史上界、来源条目版本、公开摘录、截断与附件校验和。任务仍在 `user_input_queue` 保存正文与队列状态，扩展引用在转入现有 `ContextRef` 前由服务端解析，新增 `mention/node/side` 信息留在快照并用于构造受控提示。协调员子任务通过 `goal_input_id` 回溯同一范围，禁止重取全部会话成员作为新候选。
- 每个工程子尝试在 `run_attempts.config_snapshot_json` 单独冻结 `target,modelId,modelVersion,reasoningEffort,workspaceSnapshot,projectIds,contextScope,topicId,intent,authorizationId,planDigest,stepId`。`topicId` 取当前话题首个 `turnId`，`contextScope` 记录实际可见来源、工具和访问级别。未授权调查的授权字段为空。插话按子尝试的边界比对，不能拿 Matrix 父任务的多仓范围替代。
- 普通附件沿用 `attachments.item_id` 关联用户条目，`input_id=null`，工程附件沿用队列输入与条目。提交时同事务把 `ready` 转 `attached`。删除、过期回收和权限判断需兼容两种归属。上传后未发送的空会话可从本地草稿 ID 恢复，清理仅针对过期未绑定附件，保留已发送历史。
- 写路径按“查幂等记录 → 校验和预取 → 事务内重查版本与可变依赖 → 写轮次、队列或生成、附件、时间线、修订、回执 → 提交 → 广播和调度”执行。外部调用不占数据库写事务。现有 `withIdempotency` 单独完成缓存，新增写入还要保证提交后、响应前崩溃可从业务回执恢复。journal 在事务内可用 `emit:false`，提交后发事件。重启扫描 `queued` 和到期租约，客户端靠投影补漏。
- 热关闭能力后冻结受影响的未交接工程项和计划调度，释放未交接租约，追加可用现有 `resume_dispatch` 解除的 hold，保留队列并标注 `STUDIO_FEATURE_DISABLED`。未交接普通生成转 `failed` 并保留问题。在途操作若仍有安全隔离，允许收尾归档，禁止启动下一步。隔离已失效则请求停止，结果不明转核对。重启扫描同样执行能力检查。重新开启后先刷新能力与投影，工程项由用户显式恢复并重查原始范围和授权，失败生成由用户重新生成，禁止自动复制提交。

### 7.2 普通模型、引擎、Agent 和 Bot 的执行边界

工程任务继续复用原 Harness 和工作树。普通回复增加独立适配器端口。可先接一个确定性本地 fixture，再按已配置供应商实现流式接口。配置中的 `endpoint_ref` 和 `credential_ref` 仅由后端解析为已登记的服务地址和凭据，例如操作系统凭据库别名或部署时注入的变量名。普通前端视图、公开事件、日志及错误只暴露模型别名、可用状态与脱敏原因，受权设置页另读脱敏配置。

```ts
type ModelRef = { modelId: string; version: number }
type ModelEvent =
  | { type: 'accepted'; requestId: string }
  | { type: 'delta'; text: string }
  | { type: 'usage'; usage: Usage }
  | { type: 'done' }
  | { type: 'error'; code: string; retryable: boolean; message: string }
interface ReplyAdapter {
  probe(model: ModelRef, signal: AbortSignal): Promise<{
    ready: boolean
    reason?: string
    capabilities: Target['models'][number]
  }>
  lookup?(model: ModelRef, requestId: string, signal: AbortSignal): Promise<
    | { state: 'pending' | 'unknown' | 'failed' | 'stopped' }
    | { state: 'completed'; text: string; usage: Usage }
  >
  generate(request: {
    generationId: string
    model: ModelRef
    harness?: Target['harness']
    reasoningEffort?: ReasoningEffort
    instructions: string
    messages: Array<{role: 'user' | 'assistant'; text: string}>
    attachments: Array<{mime: string; bytes: Uint8Array}>
    outputLimit: number
  }, signal: AbortSignal): AsyncIterable<ModelEvent>
}
```

1. 用 `GET /studio/models` 返回 `{items:[{id,name,version,provider,enabled,credentialState,probe}],nextCursor,catalogRevision}`。`credentialState` 取 `ready/missing/unneeded`，`probe` 包含 `state=ok/failed/stale,checkedAt,reason`，后两项可空。`POST /studio/models/:modelId/probe` 带 `{version}` 和幂等键，200 返回 `{model,catalogRevision}`。目录管理按 6.9.1 扩充供应商、模型声明与探测导入，列表另返回 `providerId,code,contextWindow,vision,reasoning,reasoningEffort`。原生引擎配置写回走第 5 节明确的配置接口。
2. 探测记录流式粒度、可中断性、上下文窗口、附件 MIME 和大小。建议缓存 5 分钟，改配置立即失效。失败目标仍可见并给原因。发言前再次核对版本和禁用状态。会话内更换引擎、Agent 或 Bot 的底层模型仅影响后续发送，执行中的目标锁定当前版本。已入队、重生成和状态查询均用快照中的 `modelId + version` 解析 `studio_models`。禁用或版本不可用时明确失败，禁止回退到最新配置。
3. 工作者通过租约和 `lease_epoch` 领取生成。增量和终态仅由匹配代次的持有者更新，停止后拒绝新正文。建议首字 30 秒、空闲 60 秒超时，可由供应商能力调整。供应商支持幂等时复用 `generationId` 作为请求标识。仅在确定尚未受理的临时失败或供应商保证去重时自动重试，最多两次，遵守限流等待。部分输出后断线保留已写内容，记 `interrupted`。供应商给出请求 ID 时，适配器立即发 `accepted` 事件，宿主在继续消费输出前按租约持久化 `provider_request_id`。无法判定提交状态时记 `unknown`。
4. 有请求 ID 且适配器支持 `lookup` 时查询原请求。`pending` 延后核对，`completed` 以供应商完整结果替换，`failed/stopped` 据实结算。核对先查最新代次和停止状态，禁止迟到正文覆盖终态。缺请求 ID、无查询能力或仍为 `unknown` 时转人工。`POST /studio/conversations/:id/generations/:gid/reconcile` 接收 `{generationRevision,note}`，说明 1–2000 字。仅针对 `unknown`，人工确认放弃等待后返回 200 `{generation}`，状态为 `interrupted`，写核对记录并作废旧代次。再次生成是明确的新请求。引擎无法物理中断时标明“已停止接收，远端执行状态待确认”，禁止把关闭网络连接显示为远端已撤销。
5. 内置 Bot 生成文字，支持图片的底层模型按 6.9.2 读取用户输入。编排、定时启停、试跑与运行记录使用 6.9.4 的独立资源。
6. 技能仅把用户编辑后的指令和已验证版本带入本轮，导入与启用均不执行脚本。外部 MCP 由 6.9.6 的受管客户端独立调用。对话适配器只接收已选择、通过范围校验的结果摘录。编排审批、技能启用和工具授权均不能授予工程写权限。

### 7.3 兼容旧库与回滚

1. 升级前停写并备份一致的 SQLite 快照及附件、证据目录。迁移中保留 v29 的枚举与所有原行，新增表、索引与约束，最后更新 `user_version`。运行 `PRAGMA foreign_key_check` 与 `PRAGMA integrity_check`，比较会话、时间线、附件、授权和签收数量。测试空库、含旧数据的库、失败后重启。
2. 旧对象初始沿用旧路由。需原地升级时，可在迁移工具中逐会话检查无在途尝试、未决输入、未恢复作业、待决审批或接管，显式登记 `studio_conversations` 并保留原 ID。历史输入按旧 `recipient` 展示，缺来源项目证据的条目只可浏览，禁止自动注入模型。旧授权只约束原有流程，升级后新增写入须有完整范围。
3. 回退优先关闭高阶开关，保留懂得 Studio 标记的服务版本提供只读历史。需退至 v29 二进制时，先停止调度、保留升级后数据副本，再恢复升级前的库及对应目录。升级后新消息需从副本导出或前向修复，直接降低版本号会破坏新对象识别。开关、数据库迁移与前端版本分别测试，尤其覆盖新版前端连接旧服务。

<a id="frontend"></a>

## 8. 前端接入与交互映射

### 8.1 沿用现有入口

| 现有文件与可复用逻辑 | 拟改动 | 联调断言 |
| --- | --- | --- |
| [App.tsx](../../frontend/src/App.tsx) 和 [stationRoute.ts](../../frontend/src/state/stationRoute.ts) | 保留 `#/conversations/:id?surface=collaboration&lens=swarm`、`node`、`at`。通信面板先作为本地筛选，需分享链接时再扩展 lens 枚举 | 切换面板、后退前进、改视角都使用原会话 ID，非法回放游标不给写入口 |
| [api.ts](../../frontend/src/api.ts) 与 [types.ts](../../frontend/src/types.ts) | 复用 `request<T>`、`newClientKey`、错误映射与事件订阅。新增 `getStudioCapabilities / listStudioTargets / createStudioConversation / attachStudioProjects / submitStudioInput / getStudioReceipt / stopGeneration / regenerateGeneration` | API_BASE 默认含 `/api/v1`，只传 `/studio/...`，调用方收到解包后的 `data`。新 DTO 与后端共享，客户端不推测引擎能力 |
| [ConversationPage.tsx](../../frontend/src/features/conversations/ConversationPage.tsx) 内 `ConversationHome` | 移除 Studio 对首个项目的隐式依赖。仅当无会话 ID 且首发无附件时原子创建并发送。附件、MCP 工具、编排或首个项目操作可先建空会话，后续复用 ID | 无仓可发，项目创建失败保留原草稿。成功以服务器返回 ID 导航 |
| 同文件 `ConversationPage / ConversationWorkspace` | 沿用 `refreshList / refreshProjection / loadOlder / exitReplay` 和连接指标。分离模型目录、投影、原生探测的错误 | 模型暂不可用仍能看历史，旧会话的慢请求无法覆盖新会话 |
| 同文件 `ConversationComposer / InputQueueStrip / RunControlBar` 和 [model.ts](../../frontend/src/features/conversations/model.ts) | 在 `composerView / targetAttemptForRecipient / steerCapability / inputCanEdit` 外增加本条路线、范围与版本校验 | 单仓、团队、暂停、DSH 和 PI 的送达方式可区分。控制按钮标清目标和后果 |
| [collabModel.ts](../../frontend/src/features/conversations/collabModel.ts) 与 [CollaborationWorkspace.tsx](../../frontend/src/features/conversations/CollaborationWorkspace.tsx) | 复用 `buildCollabModel / askTargetForNode / StarGraph / SwarmRunView / NodeInspector / CollaborationList`，补通信记录筛选 | 以 `memberId,stepId,attemptId,contractId` 连边，缺依赖时显示原因，避免从消息相邻关系推断因果 |
| [ConversationAttachments.tsx](../../frontend/src/features/conversations/ConversationAttachments.tsx) 与 `TimelineItem` | 复用 `AttachmentChip / ChangeDiffView`，补普通生成状态、旧生成折叠和 Diff 左右侧引用 | 上传失败可重试单文件，二进制按类型预览，复制时保留代码与换行 |
| [ConversationActions.tsx](../../frontend/src/features/conversations/ConversationActions.tsx) | 接 `DeliveryCard / JointTestDetails / CoordinationPanels / DeliveryDraftNotice` 和第 3 节动作，增加限定范围展示 | 按服务端阻塞原因禁用，旧报告点击时弹出新版本供复核 |
| [desktop.ts](../../frontend/src/desktop.ts) 和 [Tauri 桥](../../src-tauri/src/desktop-bridge.js) | 使用 `window.relayDesktop` 操作窗口、保存和桌面通知。浏览器按能力隐藏原生操作，WebView2 内保留快捷键与焦点 | 重启可恢复偏好，关闭窗口后端生命周期遵循桌面壳，剪贴板失败仍可手动选中 |

### 8.2 命令与引用逐项映射

`/` 与 `@` 操作当前光标前的 token。选择建议可编辑草稿或打开对应面板，发送以结构化字段为准。手输技能命令须位于消息开头。发送或入队时，冻结已识别技能的 ID 和版本。显式选择的技能可在正文中组合使用。删除命令或将其改写为代码块、普通路径时，清除对应绑定。代码和路径按原文保留。模板文字可参见 [skills](./matrix-studio.html#L2992) 及 [commands](./matrix-studio.html#L7976)。

| 输入 | 客户端效果 | 服务端收到什么 |
| --- | --- | --- |
| `/model` | 打开模型分组，更换直接对话目标 | 选择后 `target.kind=model,route=reply`。引擎、Agent、Bot 底层模型由独立选择框设置 `modelId` |
| `/engine` | 直接选择 Pi 或 DSH，可改用兼容的自定义模型 | `target.kind=engine`，按目录能力选 `route` 和 `reasoningEffort` |
| `/agent` | 筛选知远、青禾等，保留项目选择 | `target.kind=agent`，普通对话或绑定成员任务按 6.2 决策 |
| `/bot` | 选择审查助手、发布简报 | `target.kind=bot,route=reply`，汇总进展选 `context.mode=latest` |
| `/team` | 切 Matrix，仓库不足时仍可讨论 | `target.kind=team`。工程任务前先显式加入项目，再选多仓范围 |
| `/project` | 选择无项目、单仓或多仓 | 新关联提交 `projects`。当前消息只写 `projectIds`，清空范围并不会移除已关联成员 |
| `/run`、`/tools` | 展开“操作项目”，选择本条范围内的仓，核对执行者和分支 | 单独提交 6.9.5 的项目动作，按目标与项目复核工具权限 |
| `/orchestrate` | 选中命令或提交以该命令开头的正文，打开“用 AI 编排”。取余下草稿，空时回查最近发言或任务目标 | 先核对空间、项目、执行者和审批方式，点击“只生成计划”或“生成并执行”后调用 6.9.4，保留发起会话 |
| `/skills`、自定义技能如 `/api-contract` | 前者打开 Skills 全页，选择可用技能将命令与指令插入光标处 | 发送最终正文与 `skillBindings`，不自动派发任务 |
| `/mcp` | 选择当前可用的授权工具，填参数、试用并预览 | 单独调用 6.9.6 的 `/mcp-calls`。点“加入会话”后才附摘录。仅含 MCP 结果时，离线稿用“查看 MCP 工具结果”作正文 |
| `/plan` | 插入拆解模板，切“仅做计划” | `skill=plan,intent=plan`。普通回复为文字草案，工程路线才形成可审方案。签收后走修订入口 |
| `/review` | 插入审查边界，按需引用 Diff | `skill=review` 和引用。默认只读答复，单独触发运行级审查需另行操作 |
| `/test` | 插入边界与缺失用例模板 | `skill=test`，生成建议。实际检查由计划或联调动作触发 |
| `/trace` | 插入追踪调用链模板 | `skill=trace`，可用公开记录回答。要查仓库时明确选择 `task + inspect` |
| `/help` | 展示命令和快捷键 | 客户端处理 |
| `/new` | 保留旧草稿并打开全新草稿 | 无会话 ID 且无附件时，首发与创建同事务。上传、MCP 调用、编排或项目操作若已建会话，首发复用该 ID |
| `/clear` | 二次确认，清当前正文、引用和未发送附件选择，保留目标 | 本地处理。已上传未使用文件可按现有删除接口清理，保留历史 |
| `@` 人、Bot、团队 | 增加提及标签 | `refs[].kind=mention`，不改目标 |
| `@` 技能或 MCP 工具 | 选技能插入命令与指令，选工具打开参数表单 | 分别沿用 `skillBindings` 和 `tool-excerpt`，选择工具本身不会调用 |
| `@` 会话、消息、回复、节点 | 生成可移除的证据标签 | `conversation/record/node`，按真实 ID 与版本验证 |
| `@` 项目、文件、Diff 选区与附件按钮 | 限定候选、Shift 扩展选区、移除越界引用后才能缩小范围 | `project/file/diff-line` 或 `attachmentIds`。示例普通文件引用文件名，图片本地缩略预览。实际按上传就绪回执 |

### 8.3 草稿、键盘与实时更新顺序

1. **启动**　健康检查、读取项目列表与能力握手，按可用性取目标和引擎信息。建立会话级 `subscribeToEvents` 后再刷新投影。沿用 `ConversationPage` 的 120 ms 合并刷新与页面可见时 4 秒兜底轮询。重连时执行 6.6 的补读。滚动离底时保留阅读位置，累加本地未读并给“回到最新”。
2. **草稿**　现有 `relay.v5.draft.<id 或 home>` 可含纯文本或协作 JSON。Studio 用单独版本键 `relay.studio.draft.v1.<id 或 localDraftId>`，保存正文、目标、模型、推理强度、空间版本、范围、技能版本绑定、引用、附件 ID、意图、时机、上下文模式及待确认发送键。迁移旧草稿先经 `parseCollabDraft`，失效目标要求重选。未上传的 `File` 只在内存，重启提示重选。配额失败保留内存并提示。草稿导航与已提交的发送请求分开，重试需按原指纹。
3. **改发与焦点**　节点“追问”在已有内容且目标变化时先确认。取消保留原目标、引用和光标，确认后切 `ask`、加入节点引用并重查范围。主动点击目标选择器时保留原文和有效引用，提示当前对象。回放和实时草稿分开，返回实时后再校验附件与引用。
4. **键盘**　Enter 发送，Shift+Enter 换行，客户端接入时 Ctrl+Enter 仅用于已验证的插话。无活动尝试或未通过能力检查时保留草稿，零发送。中文输入法合成期间跳过快捷键。建议层开启时 ↑/↓ 导航、Tab 或 Enter 选中、Esc 收起并恢复光标，禁止同次按键继续发送。Ctrl+K 快速切换，Ctrl+N 新会话，Ctrl+I 待处理，Ctrl+逗号 设置，Ctrl+B 左侧栏，Ctrl+Alt+B 右侧栏，Ctrl+反引号 终端。macOS 用 ⌘ 和 ⌥ 对应 Ctrl 和 Alt。快速切换中 ↑/↓ 选择，Enter 打开，Esc 退出。技能库编辑时 Ctrl+S 保存。抽屉收起后回焦触发按钮。
5. **发送与换页**　提交时复制不可变快照。乐观气泡按 `clientId` 对账，收到服务端条目后替换，只有当前草稿指纹仍匹配才清空。切页清理旧视图订阅，按会话和运行 ID 隔离返回结果。生成与编排由服务端继续。清理事件监听与轮询，防止双开窗口或 React 重挂载造成重复投递。主题、字号、侧栏宽度、折叠与减弱动画偏好只留本机。
6. **页签与折叠**　标题栏用 `conversationId` 或 `localDraftId` 标识页签，首次创建成功后原位替换 ID。页签聚焦时 ←/→、Home、End 切换，Delete 关闭。关闭当前项时选相邻页签，全部关闭后进入新草稿。溢出时从“更多”查看所有标签。Bots、项目、最近会话、Agents 可分别折叠，短窗通过“查看全部”访问余项。两侧收起后保留图标入口，窄窗用抽屉。
7. **快速切换**　合并本地草稿、工作台与设置入口，以及 6.6 的会话搜索、项目与目标目录、编排节点、自动化、模型与供应商、可用技能和已授权工具。按类型分组，用类型和稳定 ID 保存选择。运行刷新时保留焦点与滚动位置。选择节点直达步骤，选择技能或工具打开对应详情。

<a id="examples"></a>

## 9. 同一会话的请求、响应与联调样例

以下是**提案的固定测试数据**，用于写 mock。第 9.3 节标有“现有”的动作体沿用已注册接口。项目代码 ORDERS、PAY 对应 ID `PRJ-O`、`PRJ-P`，成员知远和青禾分别为 `MEM-O`、`MEM-P`。每次写操作使用独立幂等键。真实调用取最新响应中的 ID、版本和完整摘要。工程任务的后台活动也能改变版本，实例数字仅描述一组固定事件。

### 9.1 模型 → 青禾 → Matrix → Bot → 继续聊天

**① 无仓首发。** `POST /studio/conversations`，`Idempotency-Key: create-c42`。

```json
{
  "projectIds": [],
  "input": {
    "clientId": "q1", "body": "支付超时怎么查？",
    "target": {"kind": "model", "id": "mdl-chat", "version": 1},
    "projectIds": [], "route": "reply"
  }
}
```

201，完整响应。随后订阅 `GET /events/stream?conversationId=CNV-42` 并读取 `GET /conversations/CNV-42`。首条提问 `ITM-1` 保留，`G-1` 对应的答案 `ITM-2` 在同一序号原位增长。

```json
{
  "ok": true,
  "data": {
    "conversation": {
      "id": "CNV-42", "code": "CNV-42", "title": "支付超时怎么查？", "titleEn": "支付超时怎么查？",
      "spaceId": null, "primaryProjectId": null, "kind": "solo", "state": "active",
      "revision": 1, "activeMissionId": null,
      "createdAt": "2026-12-23T14:00:01.000Z", "updatedAt": "2026-12-23T14:00:01.000Z",
      "archivedAt": null, "canceledAt": null
    },
    "members": [],
    "receipt": {
      "conversationId": "CNV-42", "conversationRevision": 1,
      "clientId": "q1", "turnId": "T-1", "userItemId": "ITM-1", "userSeq": 1,
      "target": {"kind": "model", "id": "mdl-chat", "version": 1},
      "projectIds": [], "modelId": "mdl-chat", "intent": "ask",
      "route": "reply", "generationId": "G-1", "state": "queued", "effectiveTiming": "immediate",
      "acceptedAt": "2026-12-23T14:00:01.000Z"
    }
  },
  "serverTime": "2026-12-23T14:00:01.006Z"
}
```

**② 改发青禾。** 等 `G-1` 完成后 `POST /studio/conversations/CNV-42/inputs`。`ag-qh` 是目标目录对象。此时成员仍为空，202 回执的 `turnId=T-2,generationId=G-2,conversationRevision=2`，普通对话可继续讨论网关等待和上游耗时。

```json
{
  "expectedConversationRevision": 1,
  "input": {
    "clientId": "q2", "body": "沿着这个请求，怎么区分网关和上游超时？",
    "target": {"kind": "agent", "id": "ag-qh", "version": 3, "modelId": "mdl-qh"},
    "projectIds": [], "route": "reply", "context": {"mode": "thread"}
  }
}
```

**③ 关联双仓。** `POST /studio/conversations/CNV-42/projects`。200 返回 `addedProjectIds=["PRJ-O","PRJ-P"]`，`conversation.revision=3`、`kind=team`、`activeMissionId=MSN-1` 和 `members=[MEM-O,MEM-P]` 对应的成员对象。另测先加 ORDERS，再加 PAY，第一次为 `solo`，第二次为 `team`。

```json
{
  "expectedConversationRevision": 2,
  "projectIds": ["PRJ-O", "PRJ-P"],
  "purpose": "核对订单重试与支付超时的时间线"
}
```

**④ 同一输入接口依次提交三条。** 下列数组供测试循环使用，每个元素单独 POST 到 `/studio/conversations/CNV-42/inputs`，上轮完成后再发下一条。固定样例中，普通生成完成只更新条目与列表时间，会话修订随接受请求递增。预期依次得到 `T-3/G-3` 的分工建议、`T-4/G-4` 的讨论简报、`T-5/G-5` 的新话题回答。最后一轮收窄到无仓，两个会话成员仍在。

```json
[
  {
    "expectedConversationRevision": 3,
    "input": {
      "clientId": "q3", "body": "Matrix，按两个项目拆分排查路径，只讨论。",
      "target": {"kind": "team", "id": "matrix", "version": 1},
      "route": "reply", "projectIds": ["PRJ-O", "PRJ-P"]
    }
  },
  {
    "expectedConversationRevision": 4,
    "input": {
      "clientId": "q4", "body": "把刚才的分工整理成一段简报。",
      "target": {"kind": "bot", "id": "bot-release", "version": 2},
      "route": "reply", "projectIds": ["PRJ-O", "PRJ-P"], "context": {"mode": "latest"}
    }
  },
  {
    "expectedConversationRevision": 5,
    "input": {
      "clientId": "q5", "body": "换个话题，解释一下事件循环。",
      "target": {"kind": "model", "id": "mdl-chat", "version": 1},
      "route": "reply", "projectIds": [], "context": {"mode": "fresh"}
    }
  }
]
```

### 9.2 ORDERS 修复与 PAY 只读联调

**⑤ 切到工程。** 同一路径发 `q6`，显示“Matrix · ORDERS + PAY · 仅做计划”。工程入口仍然是 `CNV-42`。协调器只允许从这两个项目选仓。若 PAY 被排除，在计划中说明理由并退回补充，禁止界面自行补出 PAY 已执行记录。

```json
{
  "expectedConversationRevision": 6,
  "input": {
    "clientId": "q6", "route": "task", "intent": "plan", "timing": "auto",
    "target": {"kind": "team", "id": "matrix", "version": 1},
    "projectIds": ["PRJ-O", "PRJ-P"], "context": {"mode": "fresh"},
    "body": "修复 ORDERS 重复下单。按 shopId 和 requestId 去重，补并发回归。PAY 只读，在模拟网关重放两次退款回调并记录风险。"
  }
}
```

202，新的发言回执。若响应丢失，用 `new URLSearchParams({clientId:"q6"})` 构造查询串，发送 `GET /studio/conversations/CNV-42/receipts?clientId=q6`。`input.state` 看当前处理进度，`receipt.state` 留存受理时状态。

```json
{
  "ok": true,
  "data": {
    "receipt": {
      "conversationId": "CNV-42", "conversationRevision": 7, "clientId": "q6",
      "turnId": "T-6", "userItemId": "ITM-12", "userSeq": 12,
      "target": {"kind": "team", "id": "matrix", "version": 1},
      "projectIds": ["PRJ-O", "PRJ-P"], "modelId": null, "intent": "plan",
      "route": "task", "inputId": "IN-6", "recipient": {"mode": "coordinator"},
      "state": "queued", "effectiveTiming": "immediate", "acceptedAt": "2026-12-23T14:05:00.000Z"
    }
  },
  "serverTime": "2026-12-23T14:05:00.003Z"
}
```

**⑥ 审阅限定范围。** 等 `coordinator.phase=awaiting_authorization`，读取投影并展示 `plan.id=PL-1,version=1` 的摘要和 `studio.planScope`。以下是提案字段的独立对象。`S-P` 在 `plan.steps` 中记录 `dependsOn=["S-O"]`。`CT-1` 表达相同商户及请求号对应同一订单 ID，版本 1，交接后再开始 PAY 检查。

```json
{
  "planId": "PL-1", "version": 1,
  "steps": [
    {
      "stepId": "S-O", "projectId": "PRJ-O", "baseCommit": "6b2e514000000000000000000000000000000000",
      "access": "write", "allowedPaths": ["src/createOrder.ts"], "checkIds": ["create-order-regression"],
      "environment": "isolated", "contractIds": ["CT-1"]
    },
    {
      "stepId": "S-P", "projectId": "PRJ-P", "baseCommit": "91b680d000000000000000000000000000000000",
      "access": "read", "allowedPaths": [], "checkIds": ["refund-replay"],
      "environment": "mock-gateway", "contractIds": ["CT-1"]
    }
  ]
}
```

本例假设并发用例由受管测试夹具提供。若需修改仓库中的测试文件，应先补具体文件到方案并重新审阅。PAY 的“只读回放”是使用模拟网关的项目步骤。界面上的“历史回放”读取冻结快照。第 3.6 节的 `run_joint_test` 是另一项交付门禁，有独立执行器和提交要求。这里仅一个写项目，固定测试关闭强制联调，不能把 PAY 回放冒充双写仓联调报告。

### 9.3 授权、失败重试、签收与修订

**⑦ 授权。现有动作体，提案增加范围核验。** `POST /conversations/CNV-42/actions`。用户核对后点击授权。200 回读 `authorization.id,plan.authorized` 和运行投影。ORDERS 形成 `ATT-O1` 与变更，PAY 形成 `ATT-P1`，出现超时也保留本次尝试。

```json
{
  "action": "authorize", "planId": "PL-1", "planVersion": 1,
  "digest": "da11000000000000000000000000000000000000000000000000000000000001",
  "expectedConversationRevision": 10
}
```

**⑧ 仅重试 PAY。提案。** `POST /studio/conversations/CNV-42/attempts/ATT-P1/retry`。202 回执返回 `retryId=RT-P2`，事务只将 `MSN-1` 的 `S-P` 复位为 `pending/pending`，保留 `S-O` 的验收和契约交付。新尝试为 `ATT-P2`，旧 `ATT-P1` 仍可查。订单侧 20 次并发仅写 1 笔，3/3 检查通过。支付侧同一 `refundId` 重放 2 次，网关调用 2 次，报告标记“已复现风险”。此处只读步骤验收目标是记录准确可复现的结果，若验收条件为“只调用 1 次”则仍失败，阻止签收。

```json
{
  "expectedConversationRevision": 15, "stepId": "S-P", "planId": "PL-1", "planVersion": 1,
  "digest": "da11000000000000000000000000000000000000000000000000000000000001",
  "reason": "第二次回调超时，沿用相同订单契约重新记录模拟网关调用"
}
```

**契约交接证据 · 现有解析格式。** 下列两块分别放在 ORDERS 提供方 `ATT-O1` 和 PAY 消费方 `ATT-P2` 的公开回答末尾。它们是引擎输出，页面从交付投影和时间线读取。样例将 `CT-1` 的冻结正文设为 `同一商户、同一请求号复用订单 ID。`，UTF-8 编码且无换行。版本与校验和逐字取自授权要求。[实际提示](../../backend/src/work-conversation/prompts.ts#L279) · [解析器](../../backend/src/work-conversation/service.ts#L422) · [引擎夹具](../../backend/test/fixtures/fake-pi.mjs#L278)

```json v5-contract-delivery
{
  "contracts": [{
    "interfaceId": "CT-1", "version": 1,
    "checksum": "9ab59c412c9efd05ae38086f0c59ba57326b14ba74a1c692230380023d6ef08c",
    "result": "delivered", "evidence": "ATT-O1 在 createOrder.ts 按商户和请求号去重，20 次并发只创建一笔订单 O-72。"
  }]
}
```

```json v5-contract-verification
{
  "contracts": [{
    "interfaceId": "CT-1", "version": 1,
    "checksum": "9ab59c412c9efd05ae38086f0c59ba57326b14ba74a1c692230380023d6ef08c",
    "result": "passed", "evidence": "ATT-P2 只读核对两次通知，对应同一商户和请求号，订单 ID 均为 O-72。"
  }]
}
```

每条必需的契约都要有对应项及非空 `evidence`。提供方缺少有效 `delivered` 时步骤需返工，PAY 的依赖仍被阻塞。消费方缺证据、报告无效或返回 `failed` 时无法通过验收。当前契约内容、版本或步骤绑定变化会使旧尝试失效。`CT-1` 核对通过仅证明订单映射一致，退款网关重复调用的风险另外列入检查与交付证据。[消费侧校验](../../backend/src/work-conversation/service.ts#L12035) · [提供侧校验](../../backend/src/work-conversation/service.ts#L12296)

**⑨ 签收与修订。现有动作体。** 以下数组的两个元素分别在两次用户确认后 POST 到 `/conversations/CNV-42/actions`。前一个只在 `currentDelivery.id=DLV-1,state=pending` 且 `deliveryGate.blockers=[]` 时发送，并核对 `actionId/reportSeq/digest`。返回 `delivery.state=accepted` 后可继续只读追问。第二次确认后返回 `missionId=MSN-2,episode=2,delivery.state=draft`，新 `DLV-2` 需要重新提交计划、明确 PAY 写文件与授权。`DLV-1` 保留原始证据。

```json
[
  {
    "action": "accept_delivery", "deliveryRevisionId": "DLV-1",
    "digest": "de11000000000000000000000000000000000000000000000000000000000001",
    "actionId": "ACT-1", "reportSeq": 51, "expectedConversationRevision": 18,
    "reason": "签收订单修复，已记录退款风险"
  },
  {
    "action": "continue_revision", "deliveryRevisionId": "DLV-1",
    "digest": "de11000000000000000000000000000000000000000000000000000000000001",
    "expectedConversationRevision": 19,
    "reason": "单独修订 PAY 退款去重。相同 refundId 两次回放只能调用网关一次，核对订单和金额。"
  }
]
```

**反例。提案。** 假设在 `ATT-O1` 运行中用户改选 PAY，却仍带上 ORDERS 的插话对象。提交如下请求，服务端应返回冲突，保持两路任务原状。成员和目标匹配后还需复核引擎插话能力。

```json
{
  "expectedConversationRevision": 12,
  "input": {
    "clientId": "q-wrong", "body": "改成只回放两次。",
    "target": {"kind": "agent", "id": "ag-qh", "version": 3},
    "projectIds": ["PRJ-P"], "route": "task", "intent": "ask",
    "timing": "steer", "targetAttemptId": "ATT-O1"
  }
}
```

```json
{
  "ok": false,
  "error": {
    "code": "ATTEMPT_STALE", "message": "插话目标与当前成员或项目不匹配。",
    "messageEn": "Steering target does not match the selected member or project.",
    "details": {"targetAttemptId": "ATT-O1", "memberId": "MEM-P", "projectId": "PRJ-P"}
  },
  "serverTime": "2026-12-23T14:10:00.000Z"
}
```

<a id="studio-smoke"></a>

### 9.4 可复制的 Studio 联调序列 · 提案

供已实现扩展或启动同协议 mock 后使用。Node.js ≥ 24.9.0，终端用 Bash 或 zsh。测试目录首页（前 100 项）需至少一个可回复模型，正式客户端按 `nextCursor` 翻页。示例使用本机实例和第一个可回复的模型，创建一条测试会话，检查重试去重并查询最终结果。只运行现有 v29 时改用 [3.9 单仓联调](#v5-smoke)。

```bash
node --input-type=module <<'JS'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
const base = 'http://127.0.0.1:4080/api/v1'
const token = process.env.RELAY_AUTH_TOKEN
async function api(path, body, key) {
  const response = await fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      Accept: 'application/json',
      ...(token ? {Authorization: 'Bearer ' + token} : {}),
      ...(body ? {'Content-Type': 'application/json', 'Idempotency-Key': key} : {})
    },
    body: body ? JSON.stringify(body) : undefined
  })
  const result = await response.json()
  if (!response.ok || !result.ok) throw new Error(result.error?.code || String(response.status))
  return result.data
}
const caps = await api('/studio/capabilities')
if (caps.protocol !== 1 || !caps.features.reply) throw new Error('普通对话能力不可用')
const {items} = await api('/studio/targets?kind=model&limit=100')
const model = items.find(item => item.routes.includes('reply'))
if (!model) throw new Error('请在测试目录提供可用模型')
const target = {kind: model.kind, id: model.id, version: model.version}
const input = {clientId: randomUUID(), body: '支付超时怎么查？', projectIds: [], target, route: 'reply'}
const key = randomUUID()
const created = await api('/studio/conversations', {input}, key)
const replay = await api('/studio/conversations', {input}, key)
if (created.receipt.turnId !== replay.receipt.turnId) throw new Error('重复创建了轮次')
const path = '/conversations/' + encodeURIComponent(created.conversation.id)
const query = new URLSearchParams({clientId: input.clientId})
for (let i = 0; i < 60; i++) {
  const {generation} = await api('/studio' + path + '/receipts?' + query)
  if (generation.endedAt) break
  await delay(500)
}
const view = await api(path)
const answer = view.items.find(item => item.id === view.studio.latestGeneration?.itemId)
if (!answer?.body || view.studio.latestGeneration.state !== 'completed') {
  throw new Error('请检查生成状态或延长等待时间')
}
console.log({conversationId: view.conversation.id, itemId: answer.id, seq: answer.seq})
JS
```

<a id="acceptance"></a>

## 10. 开发顺序、联调和验收

### 10.1 首批任务与交付依赖

| 顺序 | 后端交付 | 前端可并行工作 | 完成条件 |
| --- | --- | --- | --- |
| A · P0 契约 | 冻结 6.1–6.4 的 DTO、错误、示例和能力位。新增 Studio 路由、严格校验与旧写保护 | 以 9.1 的首轮和 9.3 的冲突响应实现 mock，旧版 404 走兼容入口 | 两端用同一份 fixture 校验成功与错误分支 |
| B · P0 持久化，依赖 A | 新增迁移、无仓创建、附项目事务、幂等账本、目录查询与读投影 | 首页、对象选择器、项目范围、草稿持久化、搜索和列表 | 无仓首发可检索，重启仍能打开，加入项目不换会话 |
| C · P0 普通生成，依赖 B | fixture 适配器、公开历史筛选、流式 journal、租约、停止、重生成和恢复 | 增量合并、复制引用、断线恢复、模型不可用提示 | 通过第 9.4 节及跨目标测试，重复帧不重字 |
| D · P0 工程桥接，依赖 B | 解析成员、限制协调员候选、复用投递队列、冻结项目与目标、校验插话 | 排队、编辑撤回、当前执行与新消息分别显示 | 两仓并行期间不会误插话，旧 v29 回归通过 |
| E · P1 可审阅执行，依赖 C、D | 文件范围、隔离执行、证据归档、只读重试与交付门禁 | 节点追问、通信、Diff、终端、检查、方案退回及修订 | 完成 9.2–9.3，失败路径保留独立证据 |
| F · P0 目录与多模态，依赖 C、D | 6.9.1–2 的供应商、模型、角色与指标 | 自定义目标、推理强度、图片预览 | 直接选引擎可核对实际模型，图文和纯图均验证原生支持 |
| G · P1/P2 空间与工具，依赖 E、F | 6.9.3–6 的空间成员、任务调度、工具通道、技能目录与外部 MCP 客户端 | 空间图、会话分支、目标编排、定时、SSH、停靠区和技能库全页 | 通过 6.9 的建议联调，工具与运行记录按会话和工作树隔离 |
| H · P1/P2 桌面联调，依赖 G | 模型和引擎探测、资源清理、迁移回退演练 | 页签、快速切换、快捷键、折叠、抽屉、外观与连接状态 | Windows 安装版或便携版复核重启、离线、缩放和焦点 |

### 10.2 可复现的 mock 与联调步骤

1. **现有基线。** 在隔离的测试数据目录配置两个有初始提交的 Git 仓库，分别注册 ORDERS、PAY。沿用 [会话测试](../../backend/test/work-conversation.test.ts)、[协调器测试](../../backend/test/auto-coordinator.test.ts) 与 [协作交付测试](../../backend/test/m4-collaboration.test.ts) 的临时目录和 CLI fixture。现有脚本 `npm run test:v5` 验证这些服务及前端单测。`npm test` 用于完整默认回归。
2. **先测普通模型。** 测试进程注入 `ReplyAdapter` fixture，按 9.1 目录 ID 返回固定模型和角色。依次发三段中英文增量、用量和结束事件。额外模式覆盖首字超时、部分输出断线、重复片段、停止后迟到输出、模型下线和附件拒绝。断言 SDK 入参的历史来源与本轮范围，检查目标切换后没有原生私有上下文。
3. **再测工程。** 用 [fake PI](../../backend/test/fixtures/fake-pi.mjs)、[fake DSH](../../backend/test/fixtures/fake-dsh.mjs) 和 [fake joint](../../backend/test/fixtures/fake-joint.mjs) 复用已有协议。为第 9 节补专用场景夹具，按阶段发出“ORDERS 通过 → PAY 超时 → 只重试 PAY → 风险已复现”。双写仓联合验证另建两个已验收提交的正例和过期摘要反例。检查数据库、工作树、会话投影、事件和页面一致。
4. **浏览器与桌面。** 构建后按项目测试环境运行 `npm run test:v5-ui`、`npm run test:v5-collab-ui`、`npm run test:v5-m4-ui`。新增 Studio 场景覆盖下表。Windows 另执行 `npm run test:desktop-portable` 所需的便携版验证。命令为开发阶段验收入口，现有脚本覆盖范围以仓库测试为准。[项目脚本](../../package.json) · [桌面构建](../DESKTOP_BUILD.md)
5. **编排与技能库。** 用可控时钟和固定计划模拟并行交接，用本地 `SKILL.md` 样例、模拟 stdio 与 HTTP 客户端验证工具目录和授权。分别记录派发、调用、草稿与会话轮次数，重复点击或重连后核对同一回执。

<a id="validation"></a>

### 10.3 错误处理与验收矩阵

下表新增错误码供 Studio 实现加入 [ApiError](../../backend/src/errors.ts)，现有路由仍按第 2–5 节返回。错误响应至少包含可展示提示和稳定代码。异步失败已返回 202 时，结果写入 `generation.error`、`input.reason` 或相应运行、工具调用的 `error` 并触发增量更新。

| 场景 | 操作或故障注入 | 必须观察到的结果 |
| --- | --- | --- |
| 旧客户端、新客户端交叉 | 旧服务握手 404，或旧写入访问 Studio 对象 | 新前端保留草稿。新服务返回 409 `STUDIO_PROTOCOL_REQUIRED`，工程队列零新增 |
| 开关关闭或缺失 | 保留 `task=true`，将 `scopedPlan` 关闭、缺省或设为未知，分别测试旧动作直调、已排队项和重启恢复 | 调查和计划可用，授权、返工、恢复与执行交接返回或记录 `STUDIO_FEATURE_DISABLED`。同键原回执仍可查，停止与核对可用。重开后需显式恢复 |
| 鉴权、离线、探测 | 错误令牌、关闭后端、禁用目标、切换配置版本 | 401 提示认证，离线允许重试，失效目标 409 `TARGET_CHANGED`，禁止静默切换模型 |
| 无仓与错误参数 | 无仓首发，无图片的空正文、未知字段、无仓任务 | 正例无 Mission、成员和 Run。错误参数 400 `VALIDATION_ERROR`，非法路由 422 `ROUTE_UNSUPPORTED` |
| 并发与回执丢失 | 受理后断开，同键同体重试，双窗口不同正文复用键 | 只生成一个轮次和一条回答。409 `IDEMPOTENCY_KEY_REUSED / CLIENT_ID_CONFLICT` 后保留编辑，不覆盖已提交内容 |
| 长 ID 回执 | 分别用 101、200 字符和含 `+ / ? # & % = 中文` 的 `clientId` 发送，再用 `URLSearchParams` 查询 | 原 ID 与回执精确一致。201 字符拒绝并返回 400。所有新路径 ID 均为 URL 安全字符且不超过 100 字符 |
| 关联失败 | 双仓一仓无效、同项目重复加入、两窗同时加仓 | 非法项目整批无新增，409 `VERSION_CONFLICT` 时刷新。重复合法请求无额外成员、Mission 或加仓条目 |
| 最新进展与新话题 | 最新事件为授权或签收，随后“总结”，再切换话题 | `latest` 含最新状态与来源。`fresh` 回答只依赖新问题和手选内容。无仓消息不继承项目证据 |
| 节点改发 | 有正文和附件时点另一成员追问，分别取消与确认 | 取消保留原草稿，确认仅改目标与节点引用，不自动发送。范围冲突要求调整 |
| 队列作用域 | 排队 ORDERS，编辑器切 PAY 或无项目，随后编辑、恢复、交接 | 已排队项仍投 ORDERS。被领取后编辑返回 409 `INPUT_NOT_EDITABLE`，修订不符刷新 |
| 允许插话与上下文冲突 | 同一 PI 子尝试、成员、模型版本、话题和作用域用 `thread` 补充相同授权步骤。再试 `fresh/anchor/latest`、换模型、缩范围或缺快照 | 前者只送一次，后者在提交、PATCH 和交接检查分别触发 `STEER_CONTEXT_MISMATCH`，改用新回合需用户选择 |
| 证据追问 | `ask` 里写“帮我修复”，给可查仓的原生活动进程尝试插话 | 只用已冻结证据。独立工程追问无法保证时 `EVIDENCE_ONLY_UNSUPPORTED`，当前进程不兼容时拒绝插话，零新增工具调用 |
| 误插话 | 客户端无活动尝试、能力未核验或 DSH 不支持时按 Ctrl+Enter 或 ⌘+Enter。另用接口提交错仓或不支持的插话 | 客户端保留原文和附件，零发送。接口直调时先校验目标，错配返回 409 `ATTEMPT_STALE`，能力不足返回 422 `CAPABILITY_UNSUPPORTED` |
| 引用、附件 | 变更摘要过期、文件越界、跨会话附件、multipart 超限 | 409 `STALE_REFERENCE` 指明失效项，越界路径拒绝，跨会话对象 404，整包超过默认 1 MiB 返回 413 |
| 流式、切页、断线 | 重复、乱序、漏帧、旧回复原位更新，切到另一会话再返回 | 一条答案按最新版本替换，旧会话数据不串页。重连补投影和条目，缺历史时以服务端记录为准 |
| 停止与重生 | 活动回复再发、停止后重生、晚到旧结果、工程并行运行 | 第二个普通生成 409 `GENERATION_BUSY`。原回答保存，新回答独立 ID，旧输出不能覆盖，工程继续 |
| 任务控制 | 暂缓后继续、停止时在途集合变化、取消后再发 | 暂缓保留在途，停止集合变化 409，等待所有停止回执。取消后 `CONVERSATION_READ_ONLY` |
| PAY 重试竞争 | 双击重试，注入旧尝试晚到成功、旧 episode 和签收后重试，去掉一条契约证据 | 仅新记录可结算。旧请求拒绝，ORDERS 保留通过记录，缺有效证据不能签收 |
| 供应商中断 | 收到 `accepted` 后中断，分别模拟查询可用、缺失请求 ID 与缺少 `lookup` | 前者按冻结配置核对原请求，后两种人工核对，避免重复计费请求 |
| 越权、失败和签收 | 过期授权、写未批准文件、PAY 失败、旧报告签收 | 摘要失配 409，越权和门禁失败阻断交付。PAY 重试保留首轮及 ORDERS 证据，修订重新授权 |
| 只读回放 | 进入早期快照，实时流更新，尝试快捷键发言、点击授权、返回实时失败 | 只显示快照证据。回放无写请求，实时进展可提示，刷新成功后才恢复编辑 |
| 助手待办与默认值 | 关闭审查助手的文件读取，再恢复并双击答复。更改默认对象、默认模型和 Agent 启动目录 | 越权时可返回设置。有效答复只开一轮，待处理项消失，可继续会话。新草稿使用新默认值，旧轮次可查原配置 |
| 当前项目操作 | 从 Bot、Agent 和输入框查看改动、读文件、测试和预览。修改商店标题，先取消，再确认并撤销。另试只读、越权、预览后换仓和变更暂存状态 | 写前可核对差异，已取消或过期的预览无写入。回执定位到原会话与工作树。Git、终端和浏览器显示同一变更，撤销只恢复选中字段 |
| 项目范围与评论 | 分别在 `#solo`、双仓示例和普通新会话中操作 PAY。在修改或撤销目标块的预览前、确认前输入行评 | 示例 PAY 只读，普通会话按实际授权操作。待处理的评论保留，当前操作暂停 |
| 分支快照与 PR | 在普通会话中请 Matrix 分工，展开协作图后切换工作树。另用有任务快照的会话回放历史。重选 PR 目标并比较提交 | 先前分工消息保留发送时的分支标签与项目范围。“项目范围”和展开的协作图立即显示新分支。历史回放显示快照中的工作树。PR 按新目标重算，保留手改文案，差集为空时禁用预览 |
| 目标编排与并行交接 | `/orchestrate` 先只生成计划，检查步骤和依赖，再生成并执行跨仓排查。切换页签，收起进度，从待处理重开 | 只生成时零派发。执行时两仓并行，后继按成功尝试读取上游输入。汇总仅追加到原草稿，保留指定目标、引用和项目。其他会话无新增消息 |
| 尝试与控制 | 让一步追问、失败并重试，重放旧输出。暂停后继续，分别测试批准、退回与停止 | 答复续接原尝试，仅失败步骤获得新尝试。旧输出不覆盖，审批前后继等待，批准后收到上游证据和决策。退回或停止后无新增派发 |
| 自动化 | 模拟预检非零、超时、工作树失败，再手动重跑 | 跳过和失败可区分，均无新增轮次。手动重跑可定位结果 |
| 技能安装与范围 | 发现并安装、导入含重复命令或错误元数据的文件。选用项目级技能后改指令、停用、换项目或收件人 | 无效导入保留编辑内容，命令与 `@` 候选按范围更新。过期绑定阻止发送，重新选择后可编辑正文 |
| MCP 连接与撤权 | 模拟凭据缺失、连接中断、工具变化。授权后从 `/mcp` 和 `@` 试用，改参数，再在引用后或排队时撤权 | 失败提示可重测，新增工具需授权。改参数清除旧结果，未选择的结果不进会话。撤权后调用与交接受阻，重连不重复调用。更换连接后旧结果失效，须重选 |
| Bot 派发与会话复用 | 移除 Bot 的项目、文件或检查权限。恢复后开启复用，在上次会话中换收件人或调整范围，再触发任务 | 所需权限不足时阻止派发并展示原因。任务配置与上次记录相同但原会话已变更时另开会话 |
| 工具联动 | 导入重复主机、添加同端口转发后断线。切分终端并恢复，逐块提交并预览 PR，引用网页注释与请求 | 冲突有提示，断线回收转发。窗格历史独立，未暂存块保留，PR 仅含分支差集，引用可核对来源与修订 |
| 桌面输入 | 中文合成 Enter、建议层 Tab、窄窗 Esc、Ctrl+N 后返回草稿 | 无重复提交，焦点可回到输入框，窗口重启后偏好和有效草稿可恢复 |
| 页签、折叠与快速切换 | 开多个草稿，缩窄窗口、关闭当前页签，折叠两侧栏。Ctrl+K 搜索草稿、编排节点和已授权工具 | “更多”可访问溢出页签，重开草稿恢复原文。图标条仍可操作，键盘选中结果能到达对应步骤或工具详情 |

### 10.4 开工前需确认的默认值

| 决策 | 本文采用的可开发默认值 | 影响 |
| --- | --- | --- |
| 供应商和模型 | 从设置页登记供应商，勾选导入或手工声明模型，普通生成先接一个适配器。示例名称与版本仅作测试数据 | 需确定首个供应商协议、上下文窗口、附件和取消能力 |
| 对话与任务边界 | 同页按本条的目标、意图和项目范围确定投递，发送前可核对。普通 Matrix 输出分工建议 | 若要求每次 Matrix 发言都启动多个模型，需另定并发、失败聚合和计量 |
| 证据与权限 | 同一台设备、本地工作台认证。跨设备共享、用户级 ACL 和长期归档策略待定 | 先按会话与项目归属、快照精确校验。启用多用户前另补主体隔离 |
| 隔离和联调环境 | 首批目标是限定文件、受管夹具和模拟网关。生产网关不参与退款样例 | 需选择可强制文件范围的执行器、确认测试仓路径与命令、明确风险记录是否满足本次验收 |
| 扩展上线 | 新建对象先开，旧会话逐条升级。操作键按会话保留，证据保留期由部署配置 | 上线前测数据量、清理和备份恢复，并核对回退后新增历史的访问方式 |
