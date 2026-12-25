# Matrix Studio 接口文档

代码基线为 `MatrixAgent` 分支 `32bdf57d4900e4de6821d51ffa57c0294b894539`，SQLite v29。**第 1–7 节可按当前路由调用，实际执行取决于本机配置；第 7 节末尾已收录当前源码实现的 Studio 会话权限、全局默认权限设置、AI 工具审批与工具调用契约（含 `/studio/*`）。第 8–16 节其余 Studio 扩展仍为提案，其中尚未实现的 `/studio/*` 接口待实现。** 离线稿中的响应和指标来自模拟数据。

| 要找的内容 | 入口 |
| --- | --- |
| 连接与错误处理 | [HTTP、鉴权、幂等](#http) · [SSE 帧与事件字段](#sse) |
| 工作会话 | [创建、查询、历史、接手](#conversations) · [输入与附件](#inputs) · [16 种动作](#actions) · [类型与状态](#models) |
| 现有依赖 | [系统、项目、Agent、配置、空间、旧任务、Run、证据、审批、MCP](#dependencies) |
| Studio 现有实现 | [会话权限、全局默认设置、AI 工具审批与工具调用](#studio-session-tools) |
| Studio 提案 | [能力与目录](#studio) · [逐轮输入](#studio-input) · [受理、回执、生成与排队](#studio-conversations) · [证据与授权](#studio-evidence) |
| Studio 扩展提案 | [设置、供应商、图文模型](#studio-settings) · [空间和派生](#studio-spaces) · [编排与定时](#studio-workflows) · [技能与 MCP](#studio-library) · [停靠工具](#studio-tools) |

**现有**表示源码已有入口。**离线稿**表示演示数据与模拟行为。**客户端**表示由前端或 Tauri 壳负责。**提案**表示待实现的契约，未确定的路径、字段与回执标为待定。

当前接口以 [路由](../../backend/src/routes/index.ts)、[会话服务](../../backend/src/work-conversation/service.ts) 和 [共享类型](../../backend/src/types/work-conversation.ts) 为准。业务操作见 [产品设计](./MATRIX_STUDIO_PRODUCT.md#conversation)，进程和存储见 [架构设计](./MATRIX_STUDIO_ARCHITECTURE.md)。联调顺序见 [主规格](../../spec.md) 和 [后端能力清单](./MATRIX_STUDIO_BACKEND.md)，历史约定见 V5 规范。

<a id="http"></a>

## 1. HTTP 约定 · 现有

### 地址与凭据

- 除标明根路径的接口外，路径均相对 `/api/v1`。默认 `http://127.0.0.1:4080/api/v1`，Vite 开发代理 `127.0.0.1:5173/api`。`VITE_API_BASE` 自定义地址须含前缀。Tauri WebView 使用 4080 同源服务。跨源请求按 `RELAY_ALLOWED_ORIGINS` 精确匹配，默认允许本机 `127.0.0.1`、`localhost` 的 HTTP 5173 源。
- `RELAY_AUTH_TOKEN` 默认空。有值时 `/api/*` 与根路径 `/mcp` 受保护，放行 OPTIONS 与 `/api/v1/health`。使用 `Authorization: Bearer <token>`，缺 Bearer 时读取 `X-Relay-Token`，查询串 `token` 也能通过鉴权。前端取非空 `VITE_RELAY_TOKEN`，否则读 localStorage 的 `relay.token`。EventSource 通过查询串传令牌。严格校验查询对象的协作回放使用请求头鉴权。[服务钩子](../../backend/src/app.ts) · [前端封装](../../frontend/src/api.ts)
- 路径段按 ID 编码，查询参数用 `URLSearchParams`。表格 GET 字段为 query，其他默认 JSON body，`?` 表示可选。一般 ID 为 trim 后 1–128 字符，修订为非负整数。发送 `Accept: application/json`，有 JSON 正文再加 `Content-Type: application/json`。上传用 FormData。附件、产物下载和事件流按各自格式读取。

### 返回与错误

各表的响应栏展示解包后的 `data`。现有接口默认成功码为 200。标准 JSON 包含 UTC `serverTime`。前端 `request<T>` 返回 `data`，失败抛出 `ApiClientError`，可读 `status / code / message / messageEn / details`，解析失败为客户端码 `INVALID_RESPONSE`。大投影可协商 gzip。以下为同一示例会话重命名成功及重用旧版本时的完整响应。[返回构造](../../backend/src/routes/helpers.ts) · [错误外壳](../../backend/src/errors.ts)

`PATCH /api/v1/conversations/CNV-A1` 的 JSON 正文，假定当前修订为 0。

```json
{"title":"订单回调调查","revision":0}
```

HTTP 200

```json
{
  "ok": true,
  "data": {
    "conversation": {
      "id": "CNV-A1", "code": "CNV-A1", "title": "订单回调调查", "titleEn": "订单回调调查",
      "spaceId": null, "primaryProjectId": "PRJ-ORD", "kind": "solo", "state": "active",
      "revision": 1, "activeMissionId": "MSN-A1",
      "createdAt": "2026-12-23T09:00:00.000Z", "updatedAt": "2026-12-23T09:10:00.000Z",
      "archivedAt": null, "canceledAt": null
    }
  },
  "serverTime": "2026-12-23T09:10:00.002Z"
}
```

另一个窗口用旧版本发起独立改名，HTTP 409。

```json
{
  "ok": false,
  "error": {
    "code": "VERSION_CONFLICT",
    "message": "会话版本已变化，请刷新后再重命名。",
    "messageEn": "The conversation revision is stale.",
    "details": {"conversationId":"CNV-A1","expectedRevision":0,"currentRevision":1}
  },
  "serverTime": "2026-12-23T09:10:01.000Z"
}
```

| HTTP | 常见 `error.code` | 处理 |
| --- | --- | --- |
| 400 | `VALIDATION_ERROR` | 按 `details.issues` 或服务消息修正字段，严格对象拒绝额外键 |
| 401 / 404 | `UNAUTHORIZED / RESOURCE_NOT_FOUND / ARTIFACT_NOT_READABLE` | 检查服务凭据、对象归属、文件是否仍可读 |
| 409 | `VERSION_CONFLICT / CONVERSATION_READ_ONLY / INPUT_NOT_EDITABLE / INVALID_STATE_TRANSITION` | 保留草稿，重读当前对象。授权、停止、解锁和签收须重新核对所见版本 |
| 409 / 422 | `ACTION_NOT_READY / ACTION_NOT_AVAILABLE / CAPABILITY_UNSUPPORTED` 等 | 结合 HTTP 状态、机器码及可选 `details.blockers / recoverActions` 显示阻断项 |
| 413 / 500 | `REQUEST_TOO_LARGE / INTERNAL_ERROR` | 减小整包，内部错误或网络中断先查已受理记录 |

### 幂等与版本

- V5 会话及附件路由中，创建会话、接手旧任务和上传附件强制非空 `Idempotency-Key`，其余写操作可选。旧空间与托管命令另有必填键。缺必填键返回 400。一次逻辑操作保存一个稳定键，失败重试沿用原正文。
- 通用键范围为方法、实际路径（去掉查询串）和 trim 后的键。指纹取原始解析对象 `JSON.stringify(request.body ?? null)` 的 SHA-256，字段与数组顺序有影响。撤回尽量把版本放进正文。上传改用会话、文件名、小写 MIME、大小及内容摘要。成功命中原样返回旧状态码、响应和时间。同键异体报 `409 IDEMPOTENCY_KEY_REUSED`，并发未完成报 `409 IDEMPOTENCY_IN_PROGRESS`。缓存启动时及每 6 小时清除超过 7 天记录。[请求缓存](../../backend/src/services.ts#L1414)
- `(conversationId,clientId)` 另按输入内容去重，指纹含正文、收件人、解析后的动作、时机、目标尝试、上下文、排序后的附件 ID 和 `expectedRevision`，排除 `author`。业务命中返回当前输入及 `receipt.idempotentReplay=true`。内容冲突也报 `IDEMPOTENCY_KEY_REUSED`。附件占用校验更早，忙时目标或后续编辑可能改变已存内容，重试同时保留原请求键和 `clientId`。结果未知时先按投影核对。
- `expectedRevision` 作为任意对象保存并参与输入指纹。并发编辑按实际对象分别传 `revision / expectedConversationRevision / expectedRecoveryRevision / expectedImpactRevision`。发送输入可能只更新会话时间，时间线与队列有各自版本。[服务查重](../../backend/src/work-conversation/service.ts#L4799)

<a id="conversations"></a>

## 2. 创建、查询和回放 · 现有

| 方法与路径 | 请求与条件 | 响应与边界 |
| --- | --- | --- |
| `GET /conversations` | `projectId?` ≤128，`state?` 见第 5 节，`q?` ≤200，`cursor?` ≤40，`limit?` 1–100，默认 30 | `{items:WorkConversationListItem[],nextCursor}`。项目匹配任一成员，关键词匹配双语标题或 code。只列有输入队列记录的会话 |
| `POST /conversations` | 必带幂等键。`{projectId?,projectIds?,title?,input?}` 至少一种项目字段，数组 1–20，标题 ≤200。`input` 用第 3 节 InputBody | 201 `{conversation,members,input,receipt}`，无首条时后两项为 null。未知项目 404，首条与会话一起提交 |
| `GET /conversations/:conversationId` | 无参数，缓存策略 `no-store` | `ConversationProjection`。最近 60 条，历史更多见 `itemsHasMore`。无该会话 404 |
| `PATCH /conversations/:conversationId` | `{title,revision}`，标题 1–200，版本取 `conversation.revision` | `{conversation}`，归并空白并更新双语标题，版本加一。只读或过期 409 |
| `GET /conversations/:conversationId/items` | `before?` 或 `after?` 二选一，非负整数。`limit?` 默认 60，1–200 | `{conversationId,items,highWater,hasMore}`，始终按 `seq` 升序，两游标同传 400 |
| `GET /conversations/:conversationId/collaboration` | 严格 query `at?`，正整数快照游标。省略取实时，时间线窗口 200 | `{conversationId,cursor,asOf,mode,coverage,projection}`。实时 `mode=live,cursor=null`，历史 `mode=replay` |
| `POST /legacy-missions/:missionId/claim` | 必带幂等键，严格正文 `{expectedUpdatedAt}`，原样取 `GET /missions/:missionId` 的 `mission.updated`，1–128 字符 | `{conversation,members,migratedHoldId,legacyHoldId,backfilledItems,alreadyClaimedBy}`，两个 hold 可空，成功时 `alreadyClaimedBy=null` |

**创建**　先取 `projectIds` 再追加 `projectId` 并去重，合并后未再次限制 20。首项为主仓，单仓 `solo`、多仓 `team`，创建活动会话、成员和首个 Mission。初始标题按显式值、首句、默认“新会话”取值，压缩空白，超过 48 字符截断并加省略号。首条 `steer` 报 422，携带 `targetAttemptId` 或非空附件数组报 400。定向或带附件时先建空会话取得 ID，再上传和发送。空会话可凭 ID 重开。[创建逻辑](../../backend/src/work-conversation/service.ts#L2319)

**翻页**　列表按更新时间、创建时间及行号倒序。`nextCursor` 为十进制偏移量字符串，末页 null，非数字按 0 处理。沿用筛选条件，刷新去重。时间线无游标取最新页，向前传首项 `seq` 取严格更早项，向后传末项 `seq` 取严格更新项。按本次方向翻到 `hasMore=false`，全局最大 `highWater` 不能替代分页末项。原位置更新按 `itemRevision` 去重。[条目读取](../../backend/src/work-conversation/store.ts)

**回放**　从 `replay.snapshots` 最近 200 个索引选择 `cursor`。精确命中为 `complete`，区间内缺点取最近的较早快照并标 `partial`，`cursor` 保留请求值，实际时点看 `asOf`。无快照、越界、损坏分别报 `409 REPLAY_UNAVAILABLE / REPLAY_CURSOR_OUT_OF_RANGE / REPLAY_SNAPSHOT_INVALID`。回放的六个写能力关闭，退出先取实时投影。[协作投影](../../backend/src/work-conversation/service.ts#L3057)

**接手**　任务须有项目、尚未链接、无在途 Run、待终结作业或未交还接管。版本过期、重复接手报 `409 VERSION_CONFLICT`，已链接时取 `details.conversationId`。状态不允许报 `409 INVALID_STATE_TRANSITION`，现有能力无法迁移未闭合的多仓、契约或验证流程可报 `422 CAPABILITY_UNSUPPORTED`。成功后旧记录按 `readOnlyHistory` 回填，恢复用迁移后的 hold。原 Mission、旧 commands 和关联 Run 的写口返回 409。[接手校验](../../backend/src/work-conversation/service.ts#L2621) · [归属钩子](../../backend/src/app.ts#L258)

<a id="inputs"></a>

## 3. 输入、排队与附件 · 现有

### InputBody

| 字段 | 约束与语义 |
| --- | --- |
| `clientId, body` | 分别 1–200、1–40000 字符。携带附件时仍需正文 |
| `recipient?` | 严格对象 `{mode:"auto"}`（默认）、`{mode:"coordinator"}` 或 `{mode:"member",memberId}`。定向取本会话 `members[].id`，填错 400 |
| `requestedAction?` | `ask / investigate / plan / modify / message`。默认 ask，服务可据正文提升为计划或修改目标。团队自动目标由协调员选仓。团队留言需指定成员，随该成员后续宿主输入送达 |
| `timing?, targetAttemptId?` | `auto / after_turn / steer`。默认 auto，目标忙通常转 `after_turn`。手动插话必须指定同会话同成员在途尝试，缺目标 400，结束或被替换 409。团队自动目标、缺 PI 活动句柄或缺原生插话能力报 422 |
| `contextRefs?, attachmentIds?` | 严格 `ContextRef` 数组最多 50 个，附件 ID 数组路由最多 100 个，业务限额见下文。附件必须属于本会话且可绑定 |
| `expectedRevision?, author?` | 前者默认空对象，后者最多 120 字符。作者字符串不提供授权。外层输入会剥离未知键，额外附上 `agentId / model / harness` 无法指定引擎 |

`ContextRef.kind` 为 `project / file / diff-line / record / attachment / conversation`。可带 `projectId,path,commit,baseCommit,patchHash,startLine,endLine,seq,attachmentId,conversationId,nodeId,stepId,attemptId,contractId,contractRevision,stale,label`。路径 ≤2048，标签 ≤256，其他字符串 ≤128。行号为正整数，序号与修订为非负整数，`stale` 为布尔值。单独发送及 PATCH 新引用时，项目须属会话，文件须有路径，Diff 行须有 `path,commit,startLine,patchHash` 且结束行不小于起始行。创建首条仅做结构校验。实时投影会标注失效引用。[输入校验](../../backend/src/routes/conversations.ts) · [引用处理](../../backend/src/work-conversation/service.ts#L10325)

| 方法与路径 | 请求与前置条件 | 响应与错误 |
| --- | --- | --- |
| `POST /conversations/:conversationId/inputs` | InputBody，可编辑会话。推荐同时带稳定请求键 | 202 `{conversation,input,receipt}`，只读 409。受理后仍可能因能力或附件被拒绝，查 `input.reason` |
| `PATCH /inputs/:inputId` | `revision` 取当前输入版本，可传 `body,recipient,requestedAction,timing,targetAttemptId,contextRefs,attachmentIds` 的子集 | `{input}`，数组整体替换，空数组清除。仅改正文沿用动作，改派具体成员会取消对应自动协调 |
| `DELETE /inputs/:inputId` | `{revision}`，无正文时可用 `?revision=N` | `{input}`，软撤回为 `canceled`，保留历史并释放未送达附件 |
| `POST /inputs/:inputId/reconcile` | `{revision,outcome,note?,evidenceRefs?}`，`outcome=applied / rejected / canceled`，仅处理 `unknown` | `{input,record,conversation}`，追加 `input_reconcile`。其他状态 `409 RECOVERY_NOT_REVIEWABLE` |

编辑、撤回要求 `accepted / queued` 且 `deliveryStage=idle`。已领取、交接中或已终结报 `409 INPUT_NOT_EDITABLE`，版本竞争报 `409 VERSION_CONFLICT`。输入核对与尝试恢复至少填写非空说明或证据之一，`note` ≤4000，`evidenceRefs` ≤50 个，每个 1–512 字符，均空报 400。核对只登记结论。

向 `POST /api/v1/conversations/CNV-A1/inputs` 发送一条定向调查，假定成员和记录均来自当前投影。示例 ID、时间及版本使用演示值。

```json
{
  "clientId":"client-ord-001",
  "body":"核对退款回调是否会重复入账。",
  "recipient":{"mode":"member","memberId":"MEM-ORD"},
  "requestedAction":"investigate",
  "timing":"after_turn",
  "contextRefs":[{"kind":"record","projectId":"PRJ-ORD","seq":12}]
}
```

HTTP 202 的 `data.receipt` 示例。`effectiveAt` 可能是时间串或说明文字。创建接口首条回执省略 `idempotentReplay`。展示实际收件人取 `input.resolvedRecipient` 或 `coordinator.selected`。

```json
{
  "recipient":{"mode":"member","memberId":"MEM-ORD"},
  "requestedAction":"investigate","requestedTiming":"after_turn","effectiveTiming":"after_turn",
  "state":"queued","effectiveAt":"本轮结束后","idempotentReplay":false
}
```

### 附件

| 方法与路径 | 请求与前置条件 | 响应与错误 |
| --- | --- | --- |
| `POST /attachments` | 必带幂等键与 multipart/form-data。`conversationId` 优先表单字段、其次 query，文件字段 `file`，缺该字段时取首个文件。会话可编辑 | 201 `{attachment}`。成功为 `ready`，空文件 400，业务类型或数量、大小超限 `409 ATTACHMENT_INVALID`，整包过大 413 |
| `GET /attachments/:attachmentId` | 无参数，按全局 HTTP 鉴权 | `{attachment}`，缺失或已删除 404 |
| `GET /attachments/:attachmentId/content` | 无参数，返回原始字节 | `private, no-store` 和 `nosniff`，文本、Markdown、PNG、JPEG、WebP 可内联，其余下载。文件缺失 `404 ARTIFACT_NOT_READABLE` |
| `DELETE /attachments/:attachmentId` | 无正文。仅未绑定输入的 `ready / failed` | `{attachment}`，状态 `deleted`，已占用或上传中 409 |

整包 `RELAY_REQUEST_BODY_LIMIT_BYTES` 默认 1 MiB，含 multipart 开销。业务默认每文件 10 MiB、每次输入及每会话活动附件各 20 个、保留期 7 天。由 `MATRIX_ATTACHMENT_MAX_BYTES / MAX_COUNT / RETENTION_DAYS / MIME_TYPES` 同前缀环境变量控制，兼容 `RELAY_ATTACHMENT_` 前缀。默认允许 `text/plain,text/markdown,application/json,image/png,image/jpeg,image/webp,application/pdf`。首发带附件先建空会话，上传取 `ready` ID，发送 `attachmentIds` 后才绑定。跨会话 404，已过期或其他输入占用 409。当前宿主处理文本可内联预览，二进制传路径和元数据，三种引擎的原生图片能力仍待验证。[附件路由](../../backend/src/routes/attachments.ts) · [环境限制](../../backend/src/env.ts) · [提示构造](../../backend/src/work-conversation/prompt-attachments.ts)

<a id="actions"></a>

## 4. 会话动作 · 现有

`POST /conversations/:conversationId/actions` 接受一个 JSON 对象。下表第一列为 `action` 的值，其他字段与其同级。所有成功响应为 200 且含 `conversation`，表中仅列额外字段。可选 `expectedConversationRevision` 也建议取审阅当时的 `conversation.revision`。从 `decide` 起的九个动作（含交付四项）采用严格对象，额外字段会返回 400。其余动作会剥离未识别键。[动作联合](../../backend/src/routes/conversations.ts#L103) · [分派](../../backend/src/work-conversation/service.ts#L5553)

### 执行控制与计划

| action | 字段与条件 | 额外返回与效果 |
| --- | --- | --- |
| `pause_dispatch` | `expectedConversationRevision?,reason?` | `control,holdId,idempotent`。阻止新派发，在途继续，已有 hold 可复用 |
| `resume_dispatch` | `holdId,expectedConversationRevision?,reason?`，必须为活动 hold | `control,holdId:null,resumed:true`。恢复检查队列，过期 409 |
| `stop_current_run` | `attemptIds,expectedConversationRevision,reason?`。1–100 个 ID，去重后精确匹配全部在途尝试，空数组 400，集合变化 409 | `control,holdId,attempts:[{attemptId,state}],receipt:{status,attemptIds}`。先暂停再请求停止，初始 `requested`。队列保留，跟踪控制条目和尝试终态 |
| `cancel` | `confirm:true,expectedConversationRevision,reason?`。缺确认 400 | `canceledInputs,attemptedStops`。终止会话，未送达项取消，已送达待采用转 `unknown`，请求停止执行，无法恢复 |
| `include_project` | `projectId,purpose,expectedConversationRevision`，目的 1–2000 字符，项目已登记 | `members`。加入只读调查范围并置 `team`。重复项目对成员去重，仍追加记录和推进版本 |
| `authorize` | `digest,planId?,planVersion?,expectedConversationRevision?`，摘要 16–128 字符，计划版本正整数 | `plan,authorization:{id,planId,planVersion,digest,authorizedAt},idempotent`。已匹配的授权可复用，暂缓期间等恢复再派发 |

控制动作 `reason?` ≤2000。停止后跟踪 `sourceKey=control:<holdId>` 的 `payload.receipts`。授权建议提交完整绑定，取同一投影中的 `plan.id / plan.version / plan.digest`。找不到方案报 `422 ACTION_NOT_AVAILABLE`，旧版本或内容变化报 409，依赖或契约无效报 `422 PLAN_DEPENDENCIES_INVALID / PLAN_CONTRACTS_INVALID`。新增仓的写入需新方案授权。

```json
{
  "action":"authorize","expectedConversationRevision":3,"planId":"PLN-A1","planVersion":2,
  "digest":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
}
```

### 决策、接管与恢复

本组成功另含 `conversationView` 完整实时投影。接管 `token` 和 `expectedImpactRevision` 均为 1–256 字符串，令牌错误、重复接管或影响版本变化报 409。

| action | 字段与条件 | 额外返回与效果 |
| --- | --- | --- |
| `reconcile_recovery` | `attemptId,expectedRecoveryRevision,finding,note?,evidenceRefs?`。取 `recovery[].attempt.recoveryRevision`，说明或证据见第 3 节 | `attempt,record`。`no_side_effect / changes_preserved` 解决核对，`cleanup_required` 继续阻断。无恢复事项 422，已解决或版本变化 409 |
| `decide` | `kind,targetId,resolution,decision?,expectedConversationRevision?`，从 `decisions[]` 取前两项。说明 1–4000，决定 ≤200 | `kind,targetId,decision,rejected,resolution,title,body,actor,approval?`。过期待办 409，已决审批 `APPROVAL_ALREADY_RESOLVED` |
| `takeover` | `projectId,expectedImpactRevision,expectedConversationRevision?`，取 `takeoverTargets[].currentImpactRevision` | `takeover,takeovers`。阻止对应项目的后续派发，在途继续 |
| `project_note` | `projectId,token,body`，说明 1–2000，使用活动接管令牌 | `takeover,note:{at,body},takeovers`。追加公开记录 |
| `handback` | `projectId,token,expectedImpactRevision,expectedConversationRevision?`，影响版本取活动接管最新值 | `takeover,takeovers,changed`。对比初始与交还时的影响，重新评估派发 |
| `retry_job` | `kind,jobId,expectedConversationRevision?`，取本回合 `retryableJobs[].kind / id`，作业 ID 1–256 | `job,retryableJobs,retried:true`。作业不存在 404，状态改变 409 |

- `decide.kind` 为 `case / message / decision` 时可传 `accepted / rejected`，省略默认接受。`approval` 必须明确传 `approved / rejected`，否则 400。
- `retry_job.kind` 为 `coordinator_job / v5_coordinator_job` 时要求作业失败，后者要求所属协调流程尚未取消。`run_finalization_job` 允许 `failed / retrying`，标识为 `<runId>:<正整数 attempt>`。协调阶段名 `route / investigate / plan / report` 属于 `coordinator.jobs`。[重试实现](../../backend/src/work-conversation/service.ts#L7305)

### 联调、签收与返工

四项共同提交 `deliveryRevisionId,digest,expectedConversationRevision?`，前两项取同一 `currentDelivery.id / digest`，摘要 16–128 字符。响应均另含 `conversationView`。绑定过期通常报 `409 VERSION_CONFLICT`，门禁拦截报 `409 ACTION_NOT_READY`，可读 `details.blockers`。

| action | 额外字段与条件 | 额外返回与效果 |
| --- | --- | --- |
| `run_joint_test` | `previousAttemptId?` 首次省略，重跑必传 `jointTest.latest.id`。当前 `pending`，调度开放，Runner 有效且 `canRun / canRerun` 允许 | `attempt,jointTest`。异步联调，结果读 `latest.result / error / failureProjects` |
| `accept_delivery` | `actionId,reportSeq,reason?`，序号非负，说明 ≤2000。取 pending 修订的动作和报告，`deliveryGate.blockers` 为空 | `delivery,decision`。签收冻结修订及证据，工作回合完成 |
| `rework` | `stepId,reason`，原因 1–2000，pending 且无在途尝试。步骤须属于该计划 | `delivery,decision,affectedStepIds`。重置责任步骤、下游和受影响契约，原修订转 `rework_requested` |
| `continue_revision` | `reason`，新目标 1–4000。已签收、无在途尝试与活动接管 | `previousDelivery,delivery,decision,missionId,episode`。原会话新回合，生成 draft，重新规划和授权 |

**启动联调**　至少两个不同项目有 `write + done + accepted` 步骤，或 `RELAY_INTEGRATION_REQUIRED=true` 时，`jointTest.required=true`。必需联调要求至少两个已验收写仓，且各仓均有可验证的提交和执行证据。可选联调的项目数门槛为一个有可验证提交的已验收写仓。两种情况均要求当前交付待签收、调度开放、Runner 有效、没有在途联调或其他阻断。按实时投影 `jointTest.canRun / canRerun / blockers` 判断。[联调条件](../../backend/src/work-conversation/collaboration-model.ts#L446) · [启动校验](../../backend/src/work-conversation/service.ts#L7594)

**签收**　`queued / running` 一律阻断签收。必需联调须与当前修订匹配且为 `passed`。可选联调的 `stale / failed` 本身不阻断签收。其余门禁仍检查授权、步骤验收、报告绑定、提交证据、验证、待办、失败作业、接管和恢复，以实时 `deliveryGate.blockers` 为准。旧交付证据取 `deliveries[].evidence`。[签收门禁](../../backend/src/work-conversation/collaboration-model.ts#L577)

<a id="models"></a>

## 5. 会话模型和枚举 · 现有

`ConversationProjection` 的必备字段与可选扩展由前后端共享。以下列出定位、状态和操作需要的字段。ID 作为不透明字符串传递，缓存键加上对象类型，附件和尝试可能使用同一前缀。[完整声明](../../backend/src/types/work-conversation.ts) · [投影组装](../../backend/src/work-conversation/service.ts#L3299)

| 类型或字段 | 定位与内容 | 状态与限制 |
| --- | --- | --- |
| `WorkConversation` | `id,code,title,titleEn,spaceId,primaryProjectId,activeMissionId,revision,createdAt,updatedAt,archivedAt,canceledAt`。空间、主仓、工作回合、归档及取消时间可空 | `kind=solo / team`，`state=active / paused / archived / canceled`。前两者允许收件 |
| `WorkConversationListItem` | `conversation,primaryProjectId,primaryProjectCode,memberCount,pendingInputCount,activeAttemptCount,lastItemPreview,activeHoldId` | 待处理计 accepted、queued、delivered，运行计 pending。末项无正文时预览为 null，否则先将连续空白压成单个空格。超过 160 个 UTF-16 码元时取前 160 个，再追加换行和 `…[truncated]`。[取值](../../backend/src/work-conversation/service.ts#L2314) · [截断](../../backend/src/util.ts#L112) |
| `members[] / missions[]` | 成员含 `id,conversationId,projectId,projectCode,projectName,customAgentId,displayName,roleLabel,state`。工作回合含 `missionId,episode,role,owner` | 成员按仓唯一。`customAgentId` 可空。当前回合取 `conversation.activeMissionId` |
| `phase / capabilities` | `phaseLabel,phaseLabelEn`，以及 `canEdit,canSend,canStop,canPause,canResume,canCancel,reason?` | 阶段类型 `direct-answer / investigate / plan / execute / verify / delivery`。具体动作仍需重验条件 |
| `inputs[]: UserInput` | `id,clientId,body,revision,recipient,resolvedRecipient?,requestedAction,requestedTiming,effectiveTiming,targetAttemptId?,deliveredAttemptId,queueSeq?,queuePosition?,canEdit?,state,reason` 及引用、附件和时间 | 全部 `accepted / queued / delivered / unknown` 加最近 200 个其他状态 `applied / rejected / canceled`，合并后按创建时间升序 |
| `UserInput` 投递 | `effectiveTiming=immediate / after_turn / steer`。`deliveryStage=idle / claimed / handing_off`。`deliveryMethod` 可空或 `host_attempt / native_steer / native_follow_up` | 领取代次看 `deliveryGeneration`，送达看 `deliveredAttemptId`，目标或等待中的尝试看 `targetAttemptId`。`applied` 表示采用，执行结论另读尝试 |
| `items[]: WorkConversationItem` | `id,conversationId,seq,kind,sourceType,sourceId,sourceKey,authorRef,body,payload,itemRevision,createdAt,updatedAt`。来源 ID、作者和正文可空 | `kind=message / activity / plan / change / test / collaboration / decision / delivery / recovery / system`。`itemHighWater` 空时 0，`unreadBoundary` 当前与之相同，`readAnchor` 取末项或 null |
| `attachments[]: AttachmentRecord` | `id,conversationId,author,inputId,itemId,filename,mime,sizeBytes,checksumSha256,state,expiresAt,createdAt,updatedAt` | `uploading / ready / attached / deleted / failed`。投影取最早 100 个未删除项 |
| `attempts[]: RunAttempt` | `id,runId,attemptNo,memberId,projectId,bindingId,harness,protocol,engineVersion,configSnapshot,worktree,baseCommit,headCommit,generation,startedAt,endedAt,progressAt,lastOutputAt` | 最近 100 次，`outcome=pending / completed / passed / failed / canceled`。`activeAttemptIds` 来自这批 pending 项 |
| `bindings[] / recovery[]` | 绑定含 `id,memberId,projectId,nativeSessionId,worktreePath,branch,lastAttemptId` 等。恢复项含 `attempt,records` | 绑定 `active / retired / incompatible / lost`。尝试 `recoveryState=none / interrupted / unknown`，`recoveryReviewState=none / unreviewed / cleanup_required / resolved`，以 `recoveryRevision` 核对 |
| `activeHoldId / dispatchControl` | 当前有效暂停 ID，最新控制含 `id,action,targetHoldId,reason,actor,createdAt` | `hold / resume`。恢复使用活动暂停 ID |
| `coordinator? / plan?` | 协调员含 `goalInputId,phase,selected,excluded,currentJob,jobs,summary,planId,reportItemSeq,error`。方案含 `id,version,state,summary,digest,authorized,authorizationId?,steps` | 作业 `queued / running / completed / failed / canceled`。步骤看 `id,projectId,access,dependsOn,blockedBy,state,attemptId,acceptance,acceptanceState` |
| `cases? / decisions? / retryableJobs?` | 事项按 `id` 查 `events`，决策按 `kind,targetId`，作业按 `kind,id`。接管从 `takeoverTargets? / takeovers?` 取影响版本和令牌 | 事项 `sent / answered / escalated / decided / rejected / resolved`。处理入口见第 4 节 |
| `currentDelivery? / deliveries?` | `id,missionId,episode,revision,planId,planVersion,state,digest,reportSeq,actionId,evidence`。证据含 `steps,contracts,evidenceItems,verification,joint` | `draft / pending / accepted / rework_requested / superseded`。另看 `deliveryDecisions? / deliveryGate? / deliveryFollowup?` |
| `jointTest?` | `required,requiredReason,runner,revision,projects,ready,blockers,state,latest,history,canRun,canRerun`。修订为字符串摘要 | 尝试 `queued / running / passed / failed / interrupted / unknown`。视图还可为 `not_run / unconfigured / not_ready / stale` |
| `replay?` | `mode,cursor,asOf,coverage,latestCursor,snapshots,unavailableReason?` | `snapshots[]` 含 `cursor,label,createdAt`。历史游标只用于回放 |

<a id="sse"></a>

## 6. SSE 事件与重连 · 现有

`GET /events/stream` 返回 `200 text/event-stream`。可传 `conversationId?,missionId?,runId?,after?`，多个作用域取交集，匹配总线的作用域列。HTTP 路由未提供项目过滤。只看会话时单传 `conversationId` 即可。下面的 `id` 是全局 `BroadcastEvent.seq`，`event` 是事件名，`data` 仅序列化业务 `payload`。注释为连接提示和心跳，空行结束一帧。[SSE 路由](../../backend/src/routes/system.ts) · [帧构造](../../backend/src/routes/helpers.ts) · [总线](../../backend/src/events.ts)

```text
: connected

id: 1041
event: activity.updated
data: {"conversationId":"CNV-A1","attemptId":"ATT-A1","stepIndex":1,"state":"completed"}

id: 1045
event: dispatch.updated
data: {"conversationId":"CNV-A1","activeHoldId":null}

: ping

```

| 工作会话事件名 | data 主要字段 | 刷新对象 |
| --- | --- | --- |
| `conversation.updated` | `{conversation}` | 按 `conversation.id` 更新列表与实时投影 |
| `input.updated` | `{input}` | 按 `input.conversationId` 找队列，顺位与可编辑性重取投影 |
| `item.updated` | `{conversationId,item}` | 按条目 ID 和 `itemRevision` 替换，缺项则重读 |
| `attachment.updated` | `{conversationId,attachment}` | 上传状态与草稿 |
| `attempt.updated` | `{conversationId,attempt}` | 尝试结果、插话目标和恢复区 |
| `activity.updated` | `{conversationId,attemptId,stepIndex,state,tool?,summary?}` | 工具开始 running、完成 completed |
| `dispatch.updated` | `{conversationId,activeHoldId?,control?,state?}` | 暂缓、恢复、取消和停止进度 |
| `plan.updated` | `{conversationId,planId,state,version?,digest?,stepId?}` | 完整方案、依赖和步骤 |
| `authorization.updated` | `{conversationId,planId,authorizationId,authorized:true}` | 授权范围 |
| `decision.updated` | `{conversationId,kind,targetId,rejected,resolution}` | 事项、待办与阻断 |
| `takeover.updated` | `{conversationId,takeover,action,changed?,note?}` | 接管、交还或说明 |
| `job.updated` | `{conversationId,jobId,kind,retried:true}` | 重试作业 |
| `recovery.updated` | `conversationId`，按分支给 `inputId / attemptId / jointAttemptId`，可带 `kind,state,attempt,record` | 核对区及证据 |
| `joint.updated` | `{conversationId,missionId,attempt,running}` | 联调历史和签收门禁 |
| `delivery.updated` | `{conversationId,delivery,decision,previous?,missionId?,affectedStepIds?}` | 交付、返工及新回合 |

同名事件须判断载荷。旧 Mission 的 `conversation.updated` 为瞬时 `{missionId,highWater}`，运行另发 `run.event.appended {runId,event}`、`run.updated {runId,patch}` 和瞬时 `run.log.chunk {runId,lines,offset}`。现有前端按事件名监听，未直接监听 `takeover.updated / job.updated`，会话页可依靠随附的会话更新和可见时每 4 秒的投影刷新。`case.updated` 仅在前端预留监听，当前事项按决策与会话刷新。[前端订阅](../../frontend/src/api.ts#L1169) · [旧 Mission 同步](../../backend/src/conversation/sync.ts)

**重连规则**　`Last-Event-ID` 优先于 `after`。补发留存范围内严格大于游标的事件，再转实时广播。无游标从 0 开始并跳过历史日志块，游标高于当前进程序号上界也从 0 开始。单次连接只读一次、最多 5000 条，缺截断标记。持久事件保留约 7 天，瞬时帧共享序号但不落库，过滤后会跳号，重启可能复用尾部瞬时序号。心跳取启用引擎的最小有效 `heartbeatSec`，无有效值时 15 秒。

**客户端**　浏览器从 `MessageEvent.lastEventId` 取全局序号。原生 EventSource 自动重连，重新创建订阅时当前封装未传 `after`。连接后重读投影，按已加载时间线末项 `seq` 逐页补拉 `/items?after=`，已存在的消息按版本覆盖，日志按行偏移另补。回放缓存用 `conversationId + cursor` 隔离。

<a id="dependencies"></a>

## 7. 配套资源 · 现有

### 系统、项目和 Agent

| 方法与路径 | 请求与条件 | 返回与限制 |
| --- | --- | --- |
| `GET /health` | 无参数 | `{status,uptimeSec,activeRuns,dbOk}`。数据库或已探测引擎异常可为 `degraded`。根路径 `GET /health` 另为基础存活检查 |
| `GET /bootstrap` | 无参数 | `{missions,runs,approvals,projects,capacity,threadHealth,config,ticker,inbox,agents,spaces}`。最近 120 个 Run 摘要、30 条 ticker |
| `GET /cockpit`、`GET /ticker` | 前者 `spaceId?`，后者 `limit?` 默认 30，1–200 | `CockpitSnapshot` 或 `{items:TickerEvent[]}` |
| `GET /directories` | `path?` ≤4096，默认服务所在机器的用户目录 | `{directory:{path,parent?,home,roots,entries,isGitRepo,truncated}}`，最多 300 个非符号链接子目录 |
| `GET /projects` | 无参数 | `{items:Project[]}`。读取 `id,code,name,path,branch,lastCommit,writerLock,allowedHarnesses,worktreeRoot,agentId?` |
| `POST /projects` | `{code,path,name?,nameEn?,allowedHarnesses?,worktreeRoot?,autoCrossReview?,policy?,policyEn?}`。绝对 Git 根路径且有提交，code 转大写后符合 `^[A-Z0-9][A-Z0-9_-]{1,31}$` | 201 `{project}`。名称默认 code，引擎默认按 PI、DSH、OPENCODE 顺序。code 或规范路径重复 `409 RESOURCE_IN_USE` |
| `PATCH /projects/:projectId` | `allowedHarnesses,autoCrossReview,worktreeRoot,policy,policyEn,agentId` 的子集 | `{project}`。引擎列表至少一项，Agent 需启用，null 解除绑定 |
| `POST /projects/:projectId/probe` | 无正文，探测允许列表首项 | `{project,harness,status,version,latencyMs,probeError?}` |
| `POST /projects/:projectId/unlock` | `{force?,reason?,expectedHolderRunId?,expectedAttempt?,expectedApprovalRequired?}`，持有者与正整数尝试号成对提交 | `{project,approvalCreated?}`，强制解锁可能进入审批或终止运行。状态变动须重读 |
| `GET /agents`、`GET /agents/:agentId` | 无参数 | `{items:CustomAgent[]}` 或 `{agent}`，为项目档案 |
| `POST /agents`、`PATCH /agents/:agentId` | 新建需 `name,role,systemPrompt,harness`，可选 `nameEn,roleEn,description,descriptionEn,provider,model,reasoningEffort,accent,icon,tags,enabled`，更新取子集 | 201 或 200 `{agent}`。指令 1–20000 字符，标签 ≤8 个，每个 1–32 字符 |
| `DELETE /agents/:agentId` | 无正文，核对仍在使用的任务等引用 | `{removed:true}`，受阻报 `409 RESOURCE_IN_USE` |

项目写锁来自旧 RunManager 的持锁记录。V5 计划步骤另按会话内成员与仓库检查忙碌，跨会话互斥的现状见 [架构 §5](./MATRIX_STUDIO_ARCHITECTURE.md#execution)。[项目路由](../../backend/src/routes/projects.ts) · [档案](../../backend/src/routes/agents.ts) · [参数](../../backend/src/routes/schemas.ts)

### 平台设置与引擎能力

| 方法与路径 | 请求 | 返回与约束 |
| --- | --- | --- |
| `GET /config` | 无参数 | `{config}`，平台覆盖值为空时显示原生默认值 |
| `PUT /config`、`POST /config/reset` | 前者完整 `{config}`，后者可发空对象 | `{config}`，替换或重置平台设置。保留跟随原生设置时先从 `engines[].override` 还原空值 |
| `GET /engines/config` | 无参数 | `{engines}`，每项含 `harness,native,providers,reasoningOptions,notes,supportsNativeWrite,supportsNativeReasoning,override` |
| `PUT /engines/:harness/config` | `{model,provider?,reasoningEffort?,syncNative?}`，model 非空，其余字符串默认空 | `{config,engine,notes}`。`syncNative` 默认 true，会写本机引擎配置。只改覆盖值显式传 false。写回失败 `400 ENGINE_CONFIG_ERROR` |
| `POST /harnesses/probe`、`POST /harnesses/:harness/probe` | 空对象，批量检测启用项或指定单项 | `{harnesses,probedAt}` 或 `{harness,probedAt}`，状态 `online / degraded / offline` |
| `GET /harnesses` | `force?` 取 `1 / true / 0 / false`，前两项强制探测 | `{items:HarnessDescriptor[]}`。V5 按相同可执行摘要缓存 60 秒，含禁用引擎。探测失败亦可返回 200 |

`PlatformConfig` 包含 `autonomyLevel`（observe、approve-critical、autonomous-audited）、`oneWriterPerRepo,requireCrossReview,autoContextCapsule,answerMode,worktreeRoot,branchTemplate,liveSimulation,density,motionMode,approvalTriggers,harnesses`。`liveSimulation=false`，触发器含 `lockRelease,contractChange,stagePromote,externalPush`。引擎 PI、DSH、OPENCODE 各一项，服务归一为 `cli-stream`。每项 `maxConcurrency` 1–32、`stallTimeoutSec` 10–86400、`heartbeatSec` 5–3600。完整替换前读取当前结构。[配置路由](../../backend/src/routes/config.ts) · [归一与校验](../../backend/src/config-service.ts)

`HarnessDescriptor` 含 `harness,version,executableDigest,protocol,probe,capabilities,hostCapabilities,limits?`。`probe` 包含 `state=ok / failed / stale,checkedAt,reason?,evidenceRef?`。能力 `publicOutput,activity,nativeSteer,nativeFollowUp,cooperativeInterrupt,continueNativeSession,toolApprovals,enforcedReadOnly` 及附件支持取 `supported / unsupported / unverified`。`streaming` 取 `token / step / final-only / unknown`。宿主能力为 `hostQueue,hostStop,dispatchPause`。结合平台启用状态、探测结果和当前投影决定操作。插话失败可让用户选择 `after_turn`，强制只读未验证时阻止相应派发。[握手实现](../../backend/src/harnesses/probe.ts)

### 空间与旧 Mission

| 方法与路径 | 请求与前置条件 | 返回 |
| --- | --- | --- |
| `GET /spaces`、`GET /spaces/:spaceId` | 无参数 | `{items}` 或 `{space}` |
| `POST /spaces`、`PATCH /spaces/:spaceId` | 新建 `{name,projectIds,nameEn?,brief?,briefEn?,coordinator?,exchangeParentDir?}`，项目数组非空。更新取子集，已有任务或文件时禁止换交换目录 | 201 或 200 `{space}`。`coordinator` 可含 `enabled,harness,provider,model,reasoningEffort,instructions` |
| `GET /spaces/:spaceId/tasks`、`POST /spaces/:spaceId/tasks` | GET 无参数。POST `{name,brief,nameEn?,briefEn?,owner?,intent?,managed?}`，可触发托管、问答或分析 | `{items}` 或 201 `{mission}` |
| `GET /spaces/:spaceId/tasks/:missionId/exchange` | 限属该空间的任务 | `{items:SpaceExchangeFile[]}` |
| `GET /spaces/:spaceId/tasks/:missionId/exchange/:projectId/:name` | 已发布文件名作为单一路径段 | `{file,content}`，缺失 404 |
| `GET /spaces/:spaceId/coordinator`、`POST /spaces/:spaceId/coordinator/commands` | GET 可传 `before`。POST 需 1–200 字符幂等键，严格正文 `{kind:"ask",text}` 或 `{kind:"retry",jobId}` | `SpaceSession`。问题 1–4000 字符，作业 ID 1–100 |
| `GET /missions`、`GET /missions/:missionId` | 列表 `status?,q?,spaceId?`，详情无参数 | `{items}` 或含 `mission` 的详情，接手取 `mission.updated` |
| `GET /missions/:missionId/conversation`、`GET /missions/:missionId/replay` | 记录可用 `before?` 或 `after?`，`limit?` 默认 60，1–200。回放需正整数 `at` | `ConversationPage` 或 `MissionReplay`。游标独立于工作会话 |
| `GET /missions/:missionId/coordinator`、`GET /missions/:missionId/delivery-report` | 协调会话可带 `before`，交付报告无参数 | `ManagedSession` 或 `DeliveryReport` |
| `POST /conversations/:missionId/commands` | 旧托管命令，幂等键 1–200 字符。严格正文按 `kind=ask / retry / authorize / decide / takeover / project_note / handback` 分支 | `ManagedSession`。已归属 V5 的任务写入报 `409 INVALID_STATE_TRANSITION` |
| `GET /missions/:missionId/joint-tests`、`POST /missions/:missionId/joint-tests` | GET 无参数，POST 传 `{revision}`，64 位小写十六进制 | `JointTestStatus`，POST 发起旧任务联调 |

旧命令中 ask、retry 与空间命令字段一致。authorize 传 `digest`，decide 传 `id,decision,text`，takeover 传 `projectId,revision`，project_note 传 `projectId,token,text`，handback 传 `projectId,token,revision`。令牌为 UUID，修订为 64 位小写十六进制。[旧命令与记录](../../backend/src/routes/missions.ts) · [空间路由](../../backend/src/routes/spaces.ts)

### Run、证据和审批

| 方法与路径 | 请求与条件 | 返回 |
| --- | --- | --- |
| `GET /runs`、`GET /runs/:runId` | 列表选填 `missionId,projectId,harness,state,q,sort,dir,offset,limit,eventLimit,detail`，详情无参数 | `{items,total}` 或 `{run}`。默认 500 条、最多 2000，事件默认 50、最多 500，`detail=false` 取摘要 |
| `GET /runs/:runId/events` | `afterEventId?,limit?` 默认 100，最多 500 | `{items,hasMore}`。游标须属于该 Run，否则 400 |
| `GET /runs/:runId/logs` | `offset?` 默认第 0 行，`limit?` 默认及最大 2000 | `{lines,nextOffset}`，缺少运行日志路径可返回空数组 |
| `GET /runs/:runId/diff` | 读取运行的当前工作树和基线 | `{filesTouched,insertions,deletions,diffFiles}`，会发 `run.diff.updated`，历史验收看冻结证据 |
| `GET /artifacts`、`GET /artifacts/:artifactId` | 列表 `kind?,projectCode?,runId?,missionId?,q?`，详情无参数 | `{items,total,kindCounts}` 或 `{artifact}`。默认预览上限 2 MiB |
| `GET /artifacts/:artifactId/download` | 无参数 | 字节流及 `Content-Disposition / X-Content-SHA256` |
| `GET /approvals`、`GET /approvals/:approvalId` | 列表 `state?` 取 pending、resolved、all，默认 all，`missionId?` | `{items,pendingCount}` 或 `{approval,run?}` |
| `POST /approvals/:approvalId/decide` | `{decision,note?}`，approved 或 rejected | `{approval,project?,run?,mission?}`。V5 待办用会话动作 `decide` |
| `GET /inbox`、`POST /inbox/:messageId/decide` | 列表 `state?` 默认 pending。处理 `{body,decision?}`，answer、approve 或 reject | `{items}` 或 `{escalation,messages}` |

**入站 MCP**　根路径 `POST /mcp` 接收 JSON-RPC 2.0 单条或批量，可带 `Mcp-Session-Id`，响应回传会话头，纯通知可为 202 空响应。初始化后可列出和调用工具、资源或提示。`GET /mcp` 仅发 SSE 心跳，`DELETE /mcp` 回 `{ok:true}`。控制技能资源为 `relay://skill/relay-control`。外部服务器接入见 [第 15 节提案](#studio-library)。[运行路由](../../backend/src/routes/runs.ts) · [产物](../../backend/src/routes/artifacts.ts) · [审批](../../backend/src/routes/approvals.ts) · [MCP](../../backend/src/mcp/http.ts)

<a id="studio-providers"></a>

### Studio 供应商与回复适配器（当前源码，现有）

> 本节记录当前源码已实现的自定义 HTTP 供应商与回复适配器契约，位于 `/api/v1` 下，实际实现以 [Studio 路由](../../backend/src/studio/routes.ts)、[回复适配器](../../backend/src/studio/reply-adapter.ts) 与 [供应商运行时](../../backend/src/studio/provider-runtime.ts) 为准。OpenCode Go 固定模型路径与 PI/DSH 工程任务不受本节协议选择影响。

- **协议与设置页**：自定义 HTTP 供应商 `protocol` 支持 `openai-compatible`（OpenAI Chat Completions，现有路径，默认）与 `openai-responses`（OpenAI Responses）。设置 → 供应商协议下拉提供 `OpenAI 兼容（Chat Completions）`（`openai-compatible`）与 `OpenAI Responses`（`openai-responses`）；编辑已有供应商会保留受支持的协议。历史 `anthropic`、`gemini`、`ollama` 仍不受支持，编辑保存时迁移为默认 `openai-compatible`；后端对这三种协议的测试/探测/导入/解析返回 `422 CAPABILITY_UNSUPPORTED`（“暂不支持协议”）。已有 `openai-compatible` 供应商记录保持原有行为不变。
- **连接测试、探测与凭据**：两种协议都使用 `GET <base>/models` 做连接测试、供应商模型探测、模型导入与模型探测，**不调用 `/chat/completions` 或 `/responses`**；实际会话回复才调用对应协议端点。凭据规则相同：回环 HTTP 可无密钥或可选 `env:` 注入；外部地址必须 HTTPS 并使用 `env:MATRIX_STUDIO_KEY_<NAME>`，且后端存在规范化后完全匹配的 `MATRIX_STUDIO_URL_<NAME>`；请求时带 `Authorization: Bearer <密钥>`，无凭据回环服务不带该头。地址不含用户名/密码/查询串/片段，不跟随重定向。
- **`openai-compatible`（Chat Completions）契约**：`POST <base>/chat/completions`，支持 SSE 流式与非流式 JSON。请求体 `model`、`stream`、`stream_options.include_usage:true`、`messages`（历史与当前输入）、角色说明、推理强度 `reasoning_effort`（仅模型允许且显式选择时），图片消息 `content` 使用 `{type:"text",text}` 与 `{type:"image_url",image_url:{url:"data:<mime>;base64,..."}}`。工具模式发送嵌套 `tools`（`{type:"function",function:{name:"studio_*",description,parameters}}`）与 `tool_choice:"auto"`，解析流式分片与非流式 `tool_calls`，回填 assistant `tool_calls` 与 `role:"tool"` 消息；既有细节见快速上手第 3.2 节。
- **`openai-responses`（Responses）契约**：`POST <base>/responses`，支持 SSE 流式与非流式 JSON。请求使用 `instructions` 承载角色/工具系统说明，`input` 消息数组承载历史与当前输入（消息内容类型 `input_text` / `output_text` / `input_image`），配置推理强度时使用 `reasoning: {effort:"low"|"medium"|"high"}`。流式事件包括 `response.created`、`response.output_text.delta`、`response.output_item.added` / `response.output_item.done`、`response.function_call_arguments.delta` / `response.function_call_arguments.done`、`response.completed`；usage 从 `response.completed` 读取（`input_tokens`、`output_tokens`、`input_tokens_details.cached_tokens`）并跨轮累计；`response.failed` 或流内错误脱敏为 `PROVIDER_STREAM_ERROR`。工具模式发送扁平 `tools`（`{type:"function",name:"studio_*",description,parameters}`）与 `tool_choice:"auto"`，解析 `function_call` 输出项（`call_id` / `name` / `arguments`，支持流式分片参数），经同一本地工具桥执行下一轮回放 `{type:"function_call",call_id,name,arguments}` 与 `{type:"function_call_output",call_id,output}`。
- **工具网关与共用约束**：两种协议都先 `GET ${toolSession.endpoint}/tools` 获取最多 62 个 `studio_*` 工具（不带 Authorization），并顺序经 `POST ${toolSession.endpoint}/call`（去除 `studio_` 前缀）执行调用；共用会话权限/审批、每代最多 12 轮 LLM / 32 次工具调用（超限不可重试 `PROVIDER_TOOL_LOOP_LIMIT`）、默认工具循环总超时 15 分钟（显式配置请求超时则沿用）、工具结果文本截断至 48000 字符、累计回复文本上限 4 MiB、停止/超时中止上游并取消未决审批、脱敏错误 `TOOL_BRIDGE_UNAVAILABLE` / `TOOL_BRIDGE_ERROR`、未知工具 `[TOOL_NOT_AVAILABLE]` 与非法参数 `[TOOL_ARGUMENT_INVALID]`。两种协议都适用于自定义模型的普通回复会话（含挂载网关后的 `studio_*` 会话工具）；fixture/演示模型保持纯文本，PI/DSH 工程任务流程不变。
- **真实验证边界**：本轮在本机自定义供应商 baseURL `http://127.0.0.1:3425/v1`、模型 `opencode-go/deepseek-v4.1-flash`（OpenCode Go 的 `DeepSeek V4.1 Flash` 经本地代理）与用户本机环境变量注入密钥（未存入仓库）下，对两种协议分别完成真实适配器流式文本+usage 校验与 Studio API 全流程（创建供应商、`/models` 测试、探测、导入模型、需审批的 `create_space` 批准后真实创建并在回复中引用结果、`full_access` 自动执行 `run_command` 并核验真实 stdout 标记）。该结果仅针对此本机环境与模型，不是所有云厂商或第三方网关的通用兼容承诺。确定性验证见后端 Responses 流式/非流式/工具/错误/限额与供应商运行时/目录测试（后端 546 项）、前端协议选项/辅助函数测试（前端 143 项）；`npm run test:e2e:studio-provider` 为 Chat Completions 回环确定性浏览器验收，`npm run test:e2e:studio-provider-responses` 为 Responses 回环确定性浏览器验收（覆盖 UI 协议选择、keyless 回环、`/models` 测试/探测/导入、门控流式 `POST /v1/responses`、usage 与错误脱敏）。

<a id="studio-session-tools"></a>

### Studio 会话权限、全局默认设置与 AI 工具调用（第七阶段 + 当前源码，现有）

> 本节记录当前源码已实现的 Studio 会话权限、全局默认权限、AI 工具审批与工具调用契约。OpenCode Go 固定模型（`DeepSeek V4.1 Flash`）与支持工具协议的自定义 HTTP 真实模型（`openai-compatible` Chat Completions 或 `openai-responses` Responses）会实际调用 `studio_*` 工具；演示 fixture 模型不创建工具会话、保持纯文本，PI/DSH 工程任务继续原有只读规划→人工授权→隔离 worktree 流程。以下写操作均走 `/api/v1`，需 `Idempotency-Key`；实际实现以 [Studio 路由](../../backend/src/studio/routes.ts)、[会话工具路由](../../backend/src/studio/session-tool-routes.ts) 与 [工具网关](../../backend/src/studio/session-tools/gateway.ts) 为准。

- **全局默认与会话权限**：全局默认保存在 SQLite `studio_settings` 的 `default_session_permission` 键，初始默认 `ask`（不默认 `full_access`）。仅新建会话在创建时把当前全局默认复制到自身 `studio_session_permissions` 行并用于首条输入的冻结快照 `turn snapshot.sessionPermission`；已有会话（包括缺少权限行的历史会话）保持各自模式或默认 `ask`，修改全局默认不会改写已有会话。每个 Studio 会话在 `studio_session_permissions` 单独保存 `ask / accept_edits / approve_for_me / full_access`；与 Agent 档案 `permission=read/ask/workspace` 及工程任务计划授权/只读隔离无关。权限在提交回合时冻结到回合快照，生成中修改只对下一条消息生效（投影 `activeMode` 为当前冻结运行权限）。审批分类：`ask` 仅只读自动；`accept_edits` 只读+edit 自动；`approve_for_me` 除 destructive 外自动；`full_access` 全部自动（不默认开启）。已取消/归档会话更新被拒绝，回放/只读会话 UI 禁用。

| 方法与路径 | 请求与条件 | 返回与边界 |
| --- | --- | --- |
| `GET /studio/settings/session-permission` | 无参数；仅 operator；受限 agent token 返回 `403 FORBIDDEN` | `{defaultSessionPermission:{mode,updatedAt}}`；未保存过时 `mode=ask,updatedAt=null` |
| `PATCH /studio/settings/session-permission` | 严格 JSON `{mode}`，`mode=ask / accept_edits / approve_for_me / full_access`；必须带 `Idempotency-Key`；仅 operator，受限 agent token 返回 `403 FORBIDDEN` | `{defaultSessionPermission:{mode,updatedAt}}`，写入 `studio_settings` 的 `default_session_permission`；仅影响此后新建会话，不回写已有会话 |
| `PATCH /studio/conversations/:id/session-permission` | 严格 JSON `{mode}`，`mode=ask / accept_edits / approve_for_me / full_access`；必须带 `Idempotency-Key`；仅 operator 可改，agent token 返回 `403 FORBIDDEN`；不推进 `conversation.revision` | `{sessionPermission:{mode,updatedAt,activeMode,appliesToNextTurn}}`；会话投影 `studio.sessionPermission` 同形。生成中 `activeMode` 为冻结的运行权限，`appliesToNextTurn=activeMode!==mode` |
| `GET /studio/tool-approvals` | 无参数；仅 operator；受限 agent token 返回 `403 FORBIDDEN`；响应 `Cache-Control: no-store` | `{items:StudioToolApprovalItem[],total}`，仅 `state=awaiting_approval` 的调用，按创建时间升序。条目含 `callId,conversationId,conversationTitle,tool,name,title,category,state,permissionMode,approvalRequired,summary,argsPreview,generationId,createdAt,expiresAt`（`expiresAt` 按审批超时计算，可空；`summary/argsPreview` 可回退时间线日志或脱敏行字段） |
| `POST /studio/tool-approvals/:callId/decision` | 严格 JSON `{decision:'approve' / 'deny', reason?}`（`reason` trim 后 ≤500）；必须带 `Idempotency-Key`；仅 operator，受限 agent token 返回 `403 FORBIDDEN` | 按 `callId` 自动定位会话并返回 `{toolCall:{id,state,decision}}`（与会话级决定一致）；批准后 `state=running,decision=approved`，拒绝后 `state=denied,decision=denied` 且不执行；调用不存在 404，非等待状态 `409 TOOL_CALL_NOT_PENDING` |
| `POST /studio/conversations/:id/tool-calls/:callId/decision` | 严格 JSON `{decision:'approve' / 'deny', reason?}`（`reason` ≤500），必须带 `Idempotency-Key`；仅 operator，agent token 返回 `403 FORBIDDEN` | `{toolCall:{id,state,decision}}`；批准后 `state=running,decision=approved`，拒绝后 `state=denied,decision=denied` 且不执行；调用不存在或不属于该会话 404，非等待状态 `409 TOOL_CALL_NOT_PENDING`；该会话级入口保留 |

- **待审批汇总与通知（客户端消费）**：`待处理` 侧栏（`Ctrl+I`）的「AI 工具审批」区消费 `GET /studio/tool-approvals`，卡片显示会话标题、工具标题、类别/权限徽标、摘要、可展开参数预览、创建/过期时间与批准一次/拒绝，并可在非对应会话页直接调用 `POST /studio/tool-approvals/:callId/decision`；列表在启动与打开面板时加载，SSE `studio_tool` 更新触发刷新，过期显示“已过期”，失败可重试。左侧导航待处理按钮与状态栏待处理计数包含待审批工具调用；新出现的等待审批触发桌面通知（会话标题、工具标题/类别与参数摘要，首次快照建立基线去重），通知送达后标题加未读圆点 `●`。设置页仍为对话框；390px 窄屏下可先关闭设置，再用 `Ctrl+I` 打开或关闭待处理面板。
- **AI 工具调用与会话工具网关**：OpenCode Go 固定 `DeepSeek V4.1 Flash` 会话通过隔离临时 OpenCode 配置启用本地 MCP stdio 桥（server 名 `studio`，对模型暴露 `studio_*`），仅允许 `studio_*`、禁用内置 shell/edit/read 等工具；临时配置仅含环境变量占位符，每代一次性随机 loopback token 经受控环境变量注入，不传 operator token。自定义 HTTP 供应商的真实（非 fixture）模型在支持对应协议的工具调用与流式响应时，也经同一工具网关执行：`openai-compatible` 由 `OpenAICompatibleReplyAdapter` 在工具模式下先 `GET ${toolSession.endpoint}/tools`（最多 62 个 `studio_*` function 工具，不带 Authorization），发送附带嵌套 `tools`（`{type:'function',function:{...}}`）、`tool_choice:'auto'` 与 `stream_options.include_usage:true` 的标准 Chat Completions 请求，解析流式分片 `tool_calls`（index/id/name/arguments）与非流式 `tool_calls`，把 assistant `tool_calls` 与 `role:'tool'` 消息回填上游；`openai-responses` 向 `POST <base>/responses` 发送 `instructions`、`input`（`input_text`/`output_text`/`input_image`）与配置推理强度时的 `reasoning:{effort}`，工具模式下发送扁平 `tools`（`{type:'function',name:'studio_*',description,parameters}`）与 `tool_choice:'auto'`，解析 `function_call` 项（含流式分片 `response.function_call_arguments.delta/done`），下一轮回放 `{type:'function_call',call_id,name,arguments}` 与 `{type:'function_call_output',call_id,output}`；两种协议都顺序经 `POST ${endpoint}/call`（去除 `studio_` 前缀）执行多个调用。每代最多 12 轮 LLM / 32 次工具调用（超限抛不可重试 `PROVIDER_TOOL_LOOP_LIMIT`），默认工具循环总超时 15 分钟（供应商显式配置请求超时则沿用），中止/超时取消未决审批，跨轮累计 usage（Responses 从 `response.completed` 读取 `input_tokens`/`output_tokens`/`input_tokens_details.cached_tokens`），工具结果文本截断至 48000 字符、累计回复文本上限 4 MiB；未知工具返回 `[TOOL_NOT_AVAILABLE]`、非法参数返回 `[TOOL_ARGUMENT_INVALID]`，桥错误脱敏为 `TOOL_BRIDGE_UNAVAILABLE` / `TOOL_BRIDGE_ERROR`，Responses 流内 `response.failed`/错误脱敏为 `PROVIDER_STREAM_ERROR`（均不泄露 endpoint/token/参数/上游响应体）。Worker 对任意非 fixture 文本模型在存在工具运行时创建每代工具会话；fixture/演示模型不创建会话、保持纯文本；生产默认 HTTP 网关会探测 loopback `/tools` 可达性，不可达则跳过工具会话；PI/DSH 工程任务继续原有流程，不使用该网关。自定义 HTTP 模型仍需 `env:MATRIX_STUDIO_KEY_<NAME>` + `MATRIX_STUDIO_URL_<NAME>` 凭据注入，必须支持所选协议的工具调用与流式响应，两种协议的连接测试/探测/导入都只调用 `GET <base>/models`；真实模型路径已用 OpenCode Go 的 `DeepSeek V4.1 Flash`（模型 `opencode-go/deepseek-v4.1-flash`）经本机自定义供应商 baseURL `http://127.0.0.1:3425/v1` 与环境变量注入密钥，对 `openai-compatible` 与 `openai-responses` 两种协议分别验证适配器流式文本+usage 与 Studio API 全流程，不是对所有云厂商的通用兼容承诺。62 个会话工具覆盖概览/搜索/项目/空间/会话、工作区文件、Git 与 worktree、本地命令与终端、Workflow/Automation、Browser、SSH 与 Forge；所有真实操作调用既有 REST/SQLite/子进程/CLI，失败如实返回。工具分类为 `read / edit / create / execute / destructive`；状态为 `awaiting_approval / running / completed / failed / denied / canceled`，时间线记录为 activity（`sourceType=studio_tool`），审计写入 `studio_tool_calls`（工具、分类、状态、权限模式、决定、脱敏参数摘要、`args_sha256`、结果预览、错误、耗时等），不保存原始敏感参数。审批默认 10 分钟超时；停止生成/关闭会话取消未决调用（`TOOL_SESSION_CLOSED`），服务重启将遗留等待/运行中调用标为 `canceled` 并记 `INTERRUPTED`；执行错误返回如 `TOOL_DENIED`、`TOOL_APPROVAL_TIMEOUT`、`TOOL_SCOPE_DENIED`（非成员项目）等明确错误码。
- **本地工具桥路径**：`GET /studio/tool-bridge/:token/tools` 与 `POST /studio/tool-bridge/:token/call`（call 正文 `{name, arguments}`）仅供本机 MCP stdio 桥与自定义 HTTP 工具模式适配器（Chat Completions / Responses）使用，路径中的每代临时 token 单独放行，不暴露 operator token，也不允许访问其它 API 路由；无效、过期或会话关闭的 token 统一 404。作用域：工作区/Git/工作树/终端/本地命令/Forge 等按当前会话成员项目校验，SSH 受审批门保护；`create_project` 默认关联当前会话，`create_space` 可用任意已注册项目（`treeMode` 支持 `base`/`space`，`space` 创建真实独立 linked worktree）。工具目录不包含审批裁决、config/auth、解锁/删除项目或原始 `api_request` 管理面；`run_command`/终端/SSH/浏览器/Forge 不是 OS 沙箱，`full_access` 仅跳过本会话工具审批，不扩大工具范围或 operator 管理接口；浏览器截图不输入模型，SSH 远程任务仍未并入本地任务调度器。

<a id="studio"></a>

## 8. Studio 能力、对象和版本 · 提案

**以下全部属于提案**，包括复用旧路径时的新增字段和限制。路径仍接 `/api/v1`。HTTP 外壳、鉴权和附件字节沿用第 1、3 节。文中实例仅用于约定请求和回执形状。未给状态码、参数编码或端点的地方按待定处理。[扩展协议原文](./MATRIX_STUDIO_BACKEND.md#studio)

| 方法与路径 | 请求 | 200 的 data |
| --- | --- | --- |
| `GET /studio/capabilities` | 无参数 | `{protocol:1,features,limits:{projects,body,refs,attachments},catalogRevision}`，各开关独立 |
| `GET /studio/targets` | `conversationId?` 用于解析绑定，`kind?,q?,limit?,cursor?`。q ≤100，limit 默认 50、最多 100，不透明游标 | `{catalogRevision,items:Target[],nextCursor}`，末页 null。目录修订变化清游标重查 |

**握手失败**　404 或协议不兼容时可继续操作旧会话并保留 Studio 草稿。401 先恢复鉴权，网络中断允许重试。旧会话调用 Studio 写口报 `409 CONVERSATION_MODE_MISMATCH`，对 Studio 会话用旧接口直接发言、加仓或改投报 `409 STUDIO_PROTOCOL_REQUIRED`。旧解析器会剥离额外字段，禁止将超时请求自动改投旧输入口。

**能力判断**　未知或缺失位按关闭处理。入口、事务、出队及交接时重查。拒绝时 `422 STUDIO_FEATURE_DISABLED`，`details={feature,operation}`，保留待发内容。停用后仍应保留安全退出与核对入口，已成功操作先核对归属再重放。

| 开关 | 开放条件 |
| --- | --- |
| `reply / task / attachProjects` | 新建、改名、上传或探测模型至少有一种发言能力。发送核对本条路线，关联项目另需 attachProjects |
| `stop / regenerate` | 普通生成停止和重生各自检查，重生还要验证 reply、目标及原快照 |
| `directorySearch / evidence / scopedPlan / stepRetry` | 增强检索、证据和预算、限定方案执行、只读重试分别控制。可能放行执行的旧动作也核对 task 与 scopedPlan |
| `catalogWrite / directEngine / turnReasoning / visionInput` | 目录管理、引擎直达、逐轮推理和看图同时检查模型实测能力 |
| `spaceBinding / fork / workflows / automations` | 空间、派生、编排和定时另核对实际项目与路线 |
| `skills / mcpClient / terminal / ssh / git / browser` | 工具独立开启，远程终端同时需 terminal 与 ssh。结果引用另查 evidence |

**对象**　`TargetKey={kind,id,version}`，选择值可另带 `modelId`。`Target` 扩展 `name,bio,harness,routes,reason,defaultModelId,reasoningOptions?,models,bindings,availability?`；Agent 另暴露 `permission,command,args,cwd,launchConfigApplied=false,displayOnlyFields`（启动字段仅展示，不用于 V5 执行），Bot 暴露 `tools,projectIds`（`instructions` 仅保存在档案/后端目标快照，不对外公开）。绑定项 `{projectId,memberId}`，成员可空。模型项含 `id,version,name,routes,stream,canAbort,mimeTypes,maxBytes,contextWindow,reasoningOptions?`。`stream=token / step / final-only`。`routes=[]` 显示禁用原因。过期选择报 `409 TARGET_CHANGED`。`availability.state=unavailable` 的 Agent/引擎（含旧 OPENCODE 档案）不能执行 task。

| kind | 模型选择 | 可用路线与目标解析 |
| --- | --- | --- |
| `model` | 使用模型自身，省略 modelId | 仅 reply |
| `engine`、`agent` | 可选 modelId，省略用对应版本默认值 | reply 要有无工具适配器。Agent 显式 harness 必须被项目允许、平台启用、探针通过且只读隔离已验证（OpenCode 不开放）；提交前拒绝不满足项。task 限一个项目且能解析唯一活动成员。只读 Agent 的写步骤降级为只读或拒绝 |
| `bot` | 可选兼容模型 | 仅 reply。项目工具和编排步骤按独立授权检查 |
| `team` | 固定目标 Matrix，models 为空，省略 modelId | reply 提供分工建议。task 至少两仓，由协调员在本条子集内选仓 |

**写入共约**　新增有副作用请求必传 `Idempotency-Key`，1–128 个可见 ASCII 字符。严格校验各层字段。一般 ID 1–128 字符，新建路径 ID 匹配 `^[A-Za-z0-9_-]{1,100}$`。版本用正安全整数，修订用非负安全整数，显式允许处才接受 null。按主体、方法、实际路径和键先查业务回执再校验修订。同键异体报 `409 IDEMPOTENCY_KEY_REUSED`，短时锁忙可报 `503 RETRY_LATER` 并带 `Retry-After`。同会话 `clientId` 同内容重放，冲突报 `409 CLIENT_ID_CONFLICT`。改发使用新键和新 clientId。

<a id="studio-input"></a>

## 9. StudioInput 与上下文 · 提案

| 字段 | 类型、约束和缺省值 |
| --- | --- |
| `clientId,body` | 1–200 字符与 trim 后 1–40000 字符。纯图 reply 例外见第 12 节 |
| `target,projectIds,route` | 必填。目标为选定的 TargetKey 及允许的模型。项目 0–20 个、唯一有序、限关联集合内，空数组表示本轮无仓。路线 `reply / task` |
| `intent?` | reply 默认 ask，可选 ask 或 plan。task 默认 auto，支持 auto、inspect、plan、ask |
| `timing?,targetAttemptId?` | 默认 auto。reply 仅 auto。task 可选 after_turn 或 steer，只有 steer 要求且允许目标尝试 ID |
| `reasoningEffort?` | `auto / low / medium / high`，校验目标与模型交集。固定推理时省略 |
| `context?` | 默认 `{mode:"thread"}` 取同一话题连续公开记录。latest 加入当前回合最新工程进展，fresh 开新话题，anchor 另带 `itemId,itemRevision` 锚定已完成记录 |
| `refs?,attachmentIds?` | 默认空数组，引用最多 50，按来源和区间去重。附件限本会话 ready，数量取握手、原生能力、后端配置与 100 的最小值 |
| `skill?,skillBindings?` | 内置 `plan / review / test / trace`，plan 配合 intent=plan。自建与导入命令用 `[{id,key,version}]`，启用 skills 后逐项复核 |

`task` 将 `inspect` 映射到只读调查，`plan` 生成待审方案，`auto` 表达变更目标，先调查和规划。`ask` 只用已冻结的公开证据，须强制无工具且隔离私有上下文，无法执行报 `422 EVIDENCE_ONLY_UNSUPPORTED`。目标和仓不匹配报 `422 TARGET_SCOPE_MISMATCH`，路线组合无效报 `422 ROUTE_UNSUPPORTED`，返回 `allowedRoutes`。已签收后仅允许只读对话，继续工程先开新修订。

| `StudioRef.kind` | 其他必填字段 | 校验 |
| --- | --- | --- |
| `project / conversation / mention` | 分别为 `projectId`、`conversationId`、`target:TargetKey` | 本轮项目、当前会话或文字提及。提及保留原收件人 |
| `record / node` | 共用 `itemId,itemRevision`，记录再带 `seq`，节点再带 `nodeId` | 必须指向同会话可见的对应版本 |
| `file` | `projectId,path,commit,startLine,endLine` | 仓内相对路径，1 起闭区间，最多 500 行 |
| `diff-line` | 文件字段加 `attemptId,baseCommit,patchHash,side` | `old / new` 分别对应删除或新增侧，服务按绑定证据重取 |
| `tool-excerpt` | `excerptId,revision` | 重验同会话、来源范围和工具授权 |

自动历史按各条目全部来源仓过滤，越界汇总整条跳过。手选引用越界或过期时 `409 STALE_REFERENCE`，`details.invalidRefs[]` 含 `index,reason,currentRevision?`。剔除最早普通历史与次要进度后仍装不下正文与手选内容时 `422 CONTEXT_LIMIT`。出队才发现失效的输入转 `rejected` 并保留原文。[输入定义](./MATRIX_STUDIO_BACKEND.md#studio-input)

<a id="studio-conversations"></a>

## 10. 创建、回执和生成 · 提案

| 方法与路径 | 请求与条件 | 响应 |
| --- | --- | --- |
| `POST /studio/conversations` | `{title?,projectIds?,space?:{id,version},input?:StudioInput}`。标题 1–200，默认首行前 40 字或“新会话”。绑定空间省略外层项目，否则默认空数组 | 201 `{conversation,members,receipt}`，空建 receipt 为 null、修订 0，带首条修订 1。无仓为 solo，主项目与活动 Mission 为空 |
| `POST /studio/conversations/:id/projects` | `{expectedConversationRevision,projectIds,purpose}`，1–20 仓、累计 ≤20，目的 1–2000 字符 | 200 `{conversation,members,addedProjectIds}`。跳过已有关联，实际新增一次加一版。失败整批回滚，可读 `details.failures` |
| `POST /studio/conversations/:id/inputs` | `{expectedConversationRevision,input:StudioInput}` | 202 `{receipt:StudioReceipt}`，持久化完成 |
| `GET /studio/conversations/:id/receipts` | 必带单值 query `clientId`，使用 URLSearchParams 编码 | 200 `{receipt,generation,input}`。原受理快照与最新状态，后两项可空，未找到 404 |
| `GET /studio/conversations/:id/items/:itemId` | 取已滚出窗口但发生更新的条目 | 200 `{item}`，历史回放仍以所选快照为准 |
| `POST /studio/conversations/:id/generations/:gid/stop` | `{reason?}`，说明 ≤2000 | 202 `{generation}`，进入 stopping 或 stopped。已终结返回 200 原终态 |
| `POST /studio/conversations/:id/generations/:gid/regenerate` | `{expectedConversationRevision,generationRevision}`。仅最新用户轮次的最新终态生成，未知先核对 | 202 `{generation,conversationRevision}`，同 turnId，新 ID 与条目，retryOf 指旧生成。过期 `409 GENERATION_STALE` |
| `POST /studio/conversations/:id/generations/:gid/reconcile` | `{generationRevision,note}`，说明 1–2000，仅 unknown | 200 `{generation}`，人工放弃等待后记 interrupted、作废旧代次 |

创建首条只引用初始项目，排除附件、已有记录和插话。上传、工具、编排等需要 ID 时先建立空会话。暂停、停止中或接管期间加仓报 `409 ACTION_NOT_READY`，签收、取消或归档后拒绝加仓。成功加仓只扩大可读范围。响应丢失时先查回执，尚无 ID 的创建操作用原键原体重试。[创建与回执](./MATRIX_STUDIO_BACKEND.md#studio-create)

示例为已有无仓会话的普通回复。假定该实例目录存在 `mdl-chat` 版本 2，开启 reply，当前会话修订 0。请求 `POST /api/v1/studio/conversations/CNV-B1/inputs` 带 `Idempotency-Key: reply-client-001`。

```json
{
  "expectedConversationRevision":0,
  "input":{
    "clientId":"client-001","body":"请解释幂等回调。",
    "target":{"kind":"model","id":"mdl-chat","version":2},
    "route":"reply","intent":"ask","projectIds":[]
  }
}
```

HTTP 202 的 `data` 示例。工程路线将 `generationId` 换为 `inputId,recipient`，`state` 为 accepted 或 queued，`effectiveTiming` 为 immediate、after_turn 或 steer。两者均可回显 `modelVersion,harness,reasoningEffort`。

```json
{
  "receipt":{
    "conversationId":"CNV-B1","conversationRevision":1,"clientId":"client-001",
    "turnId":"TURN-1","userItemId":"ITEM-1","userSeq":1,
    "target":{"kind":"model","id":"mdl-chat","version":2},
    "projectIds":[],"modelId":"mdl-chat","modelVersion":2,"intent":"ask",
    "acceptedAt":"2026-12-23T10:00:00.000Z","route":"reply",
    "generationId":"GEN-1","state":"queued","effectiveTiming":"immediate"
  }
}
```

**生成**　`Generation` 含 `id,turnId,itemId,retryOf,revision,state,startedAt,endedAt,usage,error`。错误可空或 `{code,message,retryable}`。每会话至多一个 `queued / streaming / stopping` 生成，竞争报 `409 GENERATION_BUSY` 和活动 ID。终态含 `completed / stopped / failed / interrupted`，不明为 `unknown`，优先按供应商请求 ID 查询。重生成复用冻结目标、模型和上下文。停止生成仅影响指定 gid，工程暂停与停止仍用会话动作，取消会话同时收束两条路线。

**工程排队**　按目标 `queueSeq` 顺序派发，与普通生成可并行。旧 `PATCH /inputs/:inputId` 在 Studio 模式只接受 `{revision,body?}` 或 `{revision,timing:"steer",targetAttemptId}`，撤回沿用旧 DELETE。要求 `canEdit=true` 且 idle。改投先确认撤回再新建。插话限同成员、项目和当前尝试，要求 thread 模式，模型、权限、空间与话题边界匹配。尝试替换报 `409 ATTEMPT_STALE`，上下文不兼容报 `409 STEER_CONTEXT_MISMATCH`，能力不足报 `422 CAPABILITY_UNSUPPORTED`。禁止直接向协调员插话。

**扩展读模型**　原列表纳入已受理轮次和项目操作回执。开启 directorySearch 时 `q` 扩展到项目、空间、成员、目标及模型，支持 `pending=1` 和跨页去重的 `pendingCount`。原详情及协作投影可带 `studio`，含 `protocol,activeGeneration,latestGeneration,latestTurnId,canReply,canTask,canAttachProjects,canRegenerate,canStopGeneration,pendingReasons,permissions,planScope`。空仓阶段为 direct-answer。普通时间线用 `studio_user / studio_reply`，在 `payload` 保存目标、范围、模型、轮次、引用等快照。`item.updated` 传累计正文和递增修订，客户端整条覆盖，终态再取投影。

<a id="studio-evidence"></a>

## 11. 证据、上下文与限定授权 · 提案

下表路径均相对 `/studio/conversations/:id`，成功读取为 200。取证据和预算需 `evidence`。仅可读登记快照，拒绝绝对路径、越界链接、目录穿越、二进制源码和越权修订。快照清理后 `410 EVIDENCE_EXPIRED`，历史保留摘要。[证据与门禁](./MATRIX_STUDIO_BACKEND.md#studio-evidence)

| 方法与子路径 | 请求 | 返回 |
| --- | --- | --- |
| `GET /evidence/files` | `projectId,commit,attemptId?,prefix?,cursor?,limit?`，默认 50、最多 100 | `{projectId,commit,items:[{path,sizeBytes,binary,change}],nextCursor}` |
| `GET /evidence/file` | `projectId,commit,path,startLine?,limit?`，从 1 起，默认 200、最多 500 行 | `{projectId,path,commit,lines:[{number,text}],nextLine,truncated,checksumSha256}`，超过 256 KiB 分段或报 413 |
| `GET /attempts/:aid/diff` | `path,patchHash,cursor?,limit?`，最多 500 行 | `{attemptId,projectId,path,baseCommit,commit,patchHash,rows:[{oldLine,newLine,kind,text}],nextCursor}`，缺侧行号 null，种类 context、add、delete |
| `GET /attempts/:aid/records` | `after?` 默认 0，`limit?` 默认 100、最大 500 | `{attemptId,runId,projectId,records,nextAfter,hasMore,complete}`。记录含 `seq,at,kind,tool,command,stream,text,exitCode,durationMs`，类型 tool、log 或 check |
| `POST /context/estimate` | 只读 `{input}`，同 StudioInput，可省略 clientId 且正文可空 | `{usage,reservedOutputTokens,remainingTokens,includedItemIds,omittedCount,warnings}`，未知余量 null |
| `POST /plans/:planId/return` | `{expectedConversationRevision,planVersion,digest,reason}`，仅当前未授权方案，原因 1–2000 | 200 `{conversation,returnedPlanId}`。旧案 superseded，回到调查。过期或已授权 409 |
| `POST /attempts/:aid/retry` | `{expectedConversationRevision,stepId,planId,planVersion,digest,reason}`，原因 1–2000，限当前回合最新已失败只读尝试 | 202 `{retryId,stepId,previousAttemptId,state:"queued",conversationRevision}`。过期或已被替换 `409 ATTEMPT_STALE`，门禁未过 `409 ACTION_NOT_READY` |

`studio.planScope={planId,version,steps}`，步骤冻结 `stepId,projectId,baseCommit,access,allowedPaths,checkIds,environment,contractIds`，环境为 `isolated / mock-gateway`。只读路径为空数组，写步骤列清允许文件。范围纳入 `plan.digest`，用户沿用第 4 节 authorize。开放授权、执行、返工、恢复派发及能重启写入的动作需 task 与 scopedPlan。执行器无法强制范围时 `422 SCOPE_UNENFORCEABLE`。只读重试另需 stepRetry，活动会话、未签收、授权有效且无暂停、接管或恢复阻塞。保留其他步骤证据，写尝试中断需重新调查和授权。

<a id="studio-settings"></a>

## 12. 设置、供应商、图文和指标 · 提案

**集合约定**　以下标记“集合”的资源支持 GET 列表 `{items,nextCursor}`、POST 创建 201 `{item}`、追加 `/:resourceId` 后 GET 详情和 PATCH 更新。更新成功 200 `{item}`，配置持有 `id,version,updatedAt`。编辑、启停、移除时提交 `expectedVersion`，冲突 `409 VERSION_CONFLICT`。删除仅用于明确允许的资源。目录变动另返 `catalogRevision`，拟发 `studio.catalog.updated {catalogRevision}`。客户端保存外观、快捷键、布局和新会话默认目标。原生引擎写回使用第 7 节现有接口。已实现的全局默认会话权限 `GET/PATCH /studio/settings/session-permission` 见[第 7 节](#studio-session-tools)，已实现的自定义 HTTP 供应商/回复适配器契约见[第 7 节](#studio-providers)；以下设置资源仍为提案。[设置与工具协议](./MATRIX_STUDIO_BACKEND.md#desktop-additions)

| 资源与方法 | 请求 | 返回或约束 |
| --- | --- | --- |
| `/studio/profiles` 集合 | `{kind,name,bio,glyph,harness,modelId,reasoningEffort?,template?,enabled}`，kind 为 agent 或 bot。名称 1–40，职责 1–600 | Agent 可含 `command,args,cwd,permission`，权限 read、ask、workspace；`command/args/cwd` 仅展示不用于执行，`permission=read` 强制只读不产生写步骤；Agent `harness` 只开放 PI/DSH（OPENCODE 返回 `422 CAPABILITY_UNSUPPORTED`）。Bot 可含 `tools,projectIds`，模板 blank、review、release、daily；`bio` 仅展示，Bot `instructions` 作为版本化角色指令。未指定 `modelId` 保存时解析可用真实/默认模型，无可用模型返回 `422 MODEL_UNAVAILABLE`。自建项可 DELETE，仍被引用报 `409 RESOURCE_IN_USE` |
| `GET /studio/profiles/:pid/requests` | 指定目标，列表筛选待定 | `{items:[{id,version,projectId,path,question,options,state,conversationId}],nextCursor}` |
| `POST /studio/profiles/:pid/requests/:rid/answer` | `{expectedVersion,optionId}`，复核仓库与文件权限 | `{conversationId,turnId,state}`，一次受理将 pending 转 answered |
| `/studio/providers` 集合 | `{name,protocol,endpoint,credentialRef?,enabled}`。`protocol` 支持 `openai-compatible`（OpenAI Chat Completions，默认）与 `openai-responses`（OpenAI Responses）；历史 `anthropic`/`gemini`/`ollama` 不受支持，测试/探测/导入/解析返回 `422 CAPABILITY_UNSUPPORTED`（“暂不支持协议”），编辑保存时迁移为默认协议 | 受管地址与凭据引用，返回脱敏地址及凭据状态；两种协议连接测试均请求 `GET <base>/models`，返回 `{state,checkedAt,reason}`（真实回复端点 `/chat/completions` 或 `/responses` 见[第 7 节](#studio-providers)） |
| `POST /studio/providers/:pid/probe` | `{expectedVersion}` | `{probeId,expiresAt,items:[{code,name,imported,capabilities}]}` |
| `POST /studio/providers/:pid/import` | `{expectedVersion,probeId,codes}`，批次过期需重探 | `{items,skipped,catalogRevision}`，按 providerId 与 code 去重 |
| `/studio/models` 集合 | `{providerId,code,name,contextWindow,vision,reasoning,reasoningEffort?,enabled}`，远端 code 匹配 `^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,99}$`，显示名 ≤48，窗口单位 token | `GET /studio/models` 返回目录及修订，另分配稳定 modelId。`credentialState=ready / missing / unneeded`，`probe.state=ok / failed / stale` |
| `POST /studio/models/:modelId/probe` | `{version}`，此处使用模型版本 | 200 `{model,catalogRevision}`。可用能力取声明与实测交集，改配置使旧探测失效 |

Bot 工具可选 `files / images / checks / preview / write`，write 同时要求 files。启停与删除复核默认项、空间、任务和在途引用。试聊只预选草稿，实际发送走第 10 节。逐轮强度优先采用显式选择，再取兼容档案或模型默认值。固定推理省略字段，不支持的强度报 `422 CAPABILITY_UNSUPPORTED`。模型、供应商和引擎版本跟随快照。

**图文**　先取会话 ID 并逐张上传。纯图要求 `visionInput=true`、reply、至少一张支持且就绪的图，服务复核归属、签名、尺寸、哈希及大小。离线稿为 JPEG、PNG、WebP，每轮最多 4 张、单张 ≤8 MiB。接入取 HTTP、服务与目标能力限额的交集，保留顺序。以下为附件已就绪后的 `POST /studio/conversations/:id/inputs` 正文。

```json
{
  "expectedConversationRevision":1,
  "input":{
    "clientId":"client-pic-002","body":"","route":"reply","projectIds":[],
    "target":{"kind":"engine","id":"eng-pi","version":2,"modelId":"mdl-vision"},
    "reasoningEffort":"medium","attachmentIds":["ATT-IMG"]
  }
}
```

**Usage**　`{inputTokens,outputTokens,cachedInputTokens,generationMs,contextWindow,source}`，数值可为 null，`source=provider / estimate / unknown`。上下文占用为输入量除以窗口，预留输出单列。完成后仅可信实测值计算 TPS（1000 × 输出 token ÷ 生成毫秒）与缓存命中率（读取缓存 token ÷ 总输入 token）。无可靠数据、计数矛盾或分母为零时用 null，显示“—”。

<a id="studio-spaces"></a>

## 13. 协作空间与派生 · 提案

| 资源与方法 | 请求 | 返回与约束 |
| --- | --- | --- |
| `/studio/spaces` 集合 | `{name,exchangeParentDir,members:[{projectId,target,treeMode}]}`。新建必填本机绝对父目录，至少一仓，每仓唯一启用的 Agent 或引擎 | 空间含 `exchangeDir,version,members`。`treeMode=base / space`，主工作树或空间独立工作树 |
| `PUT /studio/conversations/:id/space` | `{expectedConversationRevision,space}`，绑定传 `{id,version}`，退出传 null | `{conversation,members,space}`。缺仓整批加入，退出恢复原选择。与在途任务冲突 `409 RESOURCE_IN_USE` |
| `DELETE /studio/spaces/:spaceId` | 校验 `expectedVersion`，有在途引用时拒绝 | 归档、解绑并暂停关联调度，保留历史。删除响应体待定 |
| `POST /studio/conversations/:id/forks` | `{expectedConversationRevision,throughSeq,title?}`，限可见且已完成的历史 | 201 `{conversation,parentId,throughSeq,worktrees}`。按记录提交建独立分支与树，失败清理本次新增资源 |

`workspaceSnapshot` 冻结 `spaceId,spaceVersion,missionId,exchangeDir,roster`，每仓含 `projectId,memberId,target,worktreeId,branch,baseCommit`。逐轮仅可缩小范围。交换根为 `<exchangeParentDir>/<spaceId>/exchange`，拒绝链接、越界及目录重叠，有任务或目录非空时改址报 409。交换内容复用第 7 节空间任务读取接口，发布按参与子集和成功尝试核验。[交换边界](./MATRIX_STUDIO_ARCHITECTURE.md#execution)

<a id="studio-workflows"></a>

## 14. 编排、执行流与定时任务 · 提案

| 资源与方法 | 请求 | 返回与约束 |
| --- | --- | --- |
| `POST /studio/workflow-plans` | `{conversationId,goal,spaceId,spaceVersion,scope,workers,approval,execute}`，无 ID 先建空会话 | 202 `{runId,revision,state:"planning"}`。execute 为 false 进入 planned，true 通过检查后自动派发 |
| `/studio/workflows` 集合 | `{name,owner,spaceId,projectIds,steps:[{id,title,owner,projectId,output,dependsOn,gate}]}`，owner 为 TargetKey | 步骤非空、依赖存在且无环，非法 `422 WORKFLOW_GRAPH_INVALID`。在途定义锁定 |
| `POST /studio/workflows/:wid/runs` | `{expectedVersion,conversationId}` | 202 `{runId,revision,state,steps}`，冻结定义版本、来源和空间 |
| `GET /studio/workflow-runs/:rid` | 规划阶段起可读 | `{runId,workflowId?,definitionVersion?,conversationId,state,revision,steps,summary?,error?}` |
| `GET /studio/workflow-runs/:rid/events` | 按 `after` 补读 | `{items,nextAfter}`，事件含 `seq,runId,revision,kind,stepId?,attemptId?,time,text` |
| `POST /studio/workflow-runs/:rid/actions` | `{revision,action,stepId?,attemptId?,message?,reason?}`。动作 message、retry、pause、resume、stop、approve、reject，逐步动作需当前步骤和尝试 | `{runId,revision,state}`，版本或尝试过期报 `409 VERSION_CONFLICT / ATTEMPT_STALE` |
| `/studio/automations` 集合 | `{name,owner,spaceId,projectIds,instruction,schedule,at?,weekday?,rrule?,dtstart?,timeZone,enabled,precheck?,timeout,reuse,retryMax?,retryBackoffSec?,sessionPermission?}` | 含 `nextRunAt,lastRunAt,rrule,dtstart,retryMax,retryBackoffSec,sessionPermission`。定时类型 weekdays、daily、weekly、hourly、manual、custom；custom 使用 RFC 5545 `rrule`（支持 YEARLY/MONTHLY/WEEKLY/DAILY/HOURLY、INTERVAL、COUNT、UNTIL、BYDAY/BYMONTHDAY/BYMONTH/BYHOUR/BYMINUTE/BYSETPOS/WKST 等）与 `dtstart`，按 IANA 时区保持本地时间并处理 DST；手动或停用下一次为 null |
| `POST /studio/automations/:automationId/runs` | `{expectedVersion,dryRun:true,previousRunId?}`，手动试跑与重跑跳过预检 | 202 `{runId,state}`。试跑生成预览记录，正式触发另验权限 |
| `GET /studio/workflows/:wid/runs`、`GET /studio/automations/:automationId/runs` | 两类定义均可查运行列表，追加 `/:runId` 读详情，列表分页参数待定 | 记录 `definitionVersion,trigger,state,startedAt,endedAt,steps,error`，定时另给 `precheckResult,conversationId,turnId,reused` |

**目标策略**　`scope.mode=auto / conversation / all / selected`，conversation 与 selected 另带 projectIds。`workers.mode=auto / agent / bot / target`，指定个人时附 `target:TargetKey`。`approval=auto / before_summary / none`。无匹配执行者报 `422 TARGET_SCOPE_MISMATCH`。工程文件操作仍按第 11 节授权。

**执行流**　步骤含 `stepId,workerId,state,attempts,output`。尝试含 `attemptId,state,inputs,messages,tools,output?,error?`，上游输入冻结 `stepId,attemptId,projectIds,outputId,digest,text`。提问等待 `waiting_reply`，决策等待 `waiting_decision`。重试只新增失败步骤尝试。按 `runId + seq` 去重，拟发 `studio.run.updated {runId,revision,state}`。汇总回原会话的可编辑草稿。

**定时触发**　按 `automationId + scheduledAt` 去重，预检超时 1–3600 秒、默认 60，记录 `exitCode,timedOut,durationMs`。未配置或退出码 0 才继续，失败或超时记 `skipped_precheck`，工作树打不开记 failed。复用会话须上次记录和当前收件人、项目、空间均匹配且会话可用、空闲。时钟字段编码与正式手动触发入口待定。

<a id="studio-library"></a>

## 15. Skills 与外部 MCP · 提案

两类集合共用 `id,version,name,origin,enabled,projectId?,target?,updatedAt`，`origin=builtin / local / import`。项目省略时全局，目标省略时对全部对象适用。列表可传 `q,filter,cursor` 及 `conversationId,target,projectIds` 解析 `available,reason`。范围字段的 query 编码待定。启停用 PATCH，非内置项可 DELETE。项目级项要求本条包含该仓，指定对象须匹配，Bot 访问覆盖全部来源仓且 MCP 需 files。

| 资源与方法 | 请求 | 返回与约束 |
| --- | --- | --- |
| `GET /studio/skills/discover` | 从批准目录发现可安装项 | `{items:[{candidateId,key,name,description,digest}]}`，排除已安装项 |
| `POST /studio/skills/install` | `{candidateId,digest}` | 重查来源及摘要，变化时重新发现。安装回执待定 |
| `/studio/skills` 集合、`POST /studio/skills/validate` | 表单 `{key,name,description,body}` 或 `{source,fileName?}`，与范围配置组合 | 校验返回解析字段与规范化预览。格式错误 400，重名或保留命令 `409 SKILL_KEY_CONFLICT` |
| `/studio/mcp-servers` 集合 | `{name,transport,command?,args?,url?,credentialRef?}` 及范围和开关 | stdio 使用受管程序和参数数组，http 使用批准的 HTTP(S) 地址。新服务器零授权 |
| `POST /studio/mcp-servers/:sid/probe`、`POST /studio/mcp-servers/:sid/sync` | `{expectedVersion}` | `{state,checkedAt,reason?,connectionRevision,toolsRevision,tools}`，工具含 `name,description,inputSchema,allowed`。缺凭据 `422 MCP_CREDENTIAL_MISSING`，不可达 `502 MCP_UNREACHABLE` |
| `PATCH /studio/mcp-servers/:sid` | 授权用 `{expectedVersion,toolsRevision,allowed}`，allowed 为工具名数组 | 返回更新配置。连接身份变化清空授权，新增工具或约束变化需再授权 |
| `POST /studio/conversations/:id/mcp-calls` | `{serverId,expectedVersion,toolsRevision,tool,arguments,target,projectIds}`，按输入 schema 核对 | 202 `{callId,state}`。参数错误 400，撤权 `403 MCP_TOOL_FORBIDDEN` |
| `GET /studio/conversations/:id/mcp-calls/:callId` | 限所属会话 | `{state,revision,preview?,error?}`，结果不明记 unknown，禁止自动重发 |
| `POST /studio/conversations/:id/mcp-calls/:callId/excerpts` | `{revision,selection}` | `{excerptId,revision,preview}`，只传已选脱敏结果。失效报 `409 STALE_REFERENCE` |

技能导入限 ≤64 KiB 的 Markdown。元数据 `name` 映射命令名 `key`，匹配 `^[a-z][a-z0-9-]{0,47}$`。`title` ≤64，缺省使用命令名，`description` 必填且 ≤300，正文 1–32768。保留额外元数据并拒绝重复字段。投递时核验 `skillBindings`，失效报 `409 SKILL_CHANGED`。MCP 结果在发送、排队交接和重生成时重验范围、连接修订及工具授权。[技能与服务器设计](./MATRIX_STUDIO_BACKEND.md#desktop-additions)

<a id="studio-tools"></a>

## 16. 项目动作与停靠工具 · 提案

除全局主机资源外，下表子路径均接在 `/studio/conversations/:id` 后。`scope={conversationId,spaceId,projectId,worktreeId}`，服务复核主体、当前树、分支与权限。无仓终端需独立授权根。回放关闭操作。全局拟发 `studio.tool.updated {conversationId,toolId,state,revision}`，终端输出与浏览器状态使用独立鉴权通道。具体传输、GET 的 scope 编码、动作完整枚举和未列回执待定。会话工具网关、`studio_*` 会话工具与全局 AI 工具审批接口已实现，见[第 7 节](#studio-session-tools)；本节其余项目动作与停靠工具仍为提案。

**项目操作权限**　回放禁用全部项目操作。已签收、非 `auto` 模式或只读 Agent 仅可 `changes / read`。`test / preview / edit / undo` 都要求 `auto`，还需满足对应权限。客户端切换模式时重新计算可用项，发起操作及确认修改或撤销前再次检查，失去资格时禁止提交旧预览。服务端在受理与确认时复核可见的会话状态、目标版本、项目范围及工具权限，写入另验计划授权和文件范围。当前两种请求体均未携带草稿意图，服务端如何绑定并验证模式待定。[操作约束](./MATRIX_STUDIO_BACKEND.md#desktop-additions)

| 方法与资源 | 请求 | 回执与限制 |
| --- | --- | --- |
| `POST /project-actions` | `{scope,actor,action,expectedHead,path?,checkId?,change?}`，actor 为 TargetKey。changes、read、test、preview、edit、undo | 修改或撤销先返回 `{actionId,state:"pending",revision,patchHash,indexDigest,diff}`。change 带 key，修改另带 value。测试与预览使用受管命令 |
| `POST /project-actions/:actionId/confirm` | `{revision,patchHash,indexDigest,authorizationId}`，重验执行对象、授权、文件摘要、暂存状态、工作树和写锁 | 项目动作回执含 `actionId,state,scope,actor,branch,revision,summary,toolId` 并写原会话。冲突 `409 VERSION_CONFLICT` 后重新预览 |
| 全局 `/studio/ssh-hosts` 集合 | `{name,address,port,user,auth,credentialRef?,dir,jump?}`。OpenSSH Host 段由客户端解析，逐项确认 | 系统凭据引用或 SSH Agent，过滤无效端口与重复项。导入忽略 Include、Match，代理命令仅展示 |
| 全局 `POST /studio/ssh-hosts/:hid/test` | `{expectedVersion}` | `{state,fingerprint,latencyMs,reason}`，首次确认指纹，变化阻断 |
| `POST /ssh-connections` | `{scope,hostId,expectedVersion,fingerprint}` | `{connectionId,state}`，按连接 ID 用 DELETE 断开并释放转发 |
| `POST /ssh-connections/:cid/forwards` | `{localPort,remotePort}`，端口 1–65535，本地只绑 127.0.0.1 | `{forwardId,state}`，占用报冲突。按转发 ID 用 DELETE 停止 |
| `POST /terminals` | `{scope,shell,hostId?,cols,rows}`，每窗格独立进程 | `{terminalId,state,seq}`。本机 PTY 或 ConPTY，远程另查 SSH 权限 |
| `GET /terminals/:tid`、`POST /terminals/:tid/actions` | 读传 `after`，写传 `{seq,action,data?,cols?,rows?}`，动作 input、resize、close | 按序补输出、按输入序号去重。重开先核对句柄和交付，禁止断线自动重放命令 |
| `GET /git/status`、`GET /git/diff`、`GET /git/history` | 按 scope 读取工作树 | 返回分支、HEAD、索引摘要、文件、提交或补丁，选块以真实补丁摘要为准 |
| `POST /git/actions` | `{scope,action,expectedHead,indexDigest,paths?,patchHash?,hunkIds?,branch?,message?}` | 切树、建分支、整文件或逐块暂存与取消、提交暂存内容。写前复核授权与锁，冲突 409 后重读 |
| `GET /git/compare` | `scope,base,head` | `{baseCommit,headCommit,commits,files}`，生成可编辑 PR 预览。比较范围改变时重算 |
| `POST /browsers`、`POST /browsers/:bid/actions` | 新建 `{scope,url}`，操作 `{pageRevision,action,url?,selector?,comment?}` | 新建 `{browserId,pageRevision,title,url}`，隔离来源，导航、历史、刷新、选取、注释、关闭。页面改变后重选 |
| `GET /browsers/:bid/records` | `pageRevision,kind,after` | `{records,nextAfter}`，按 seq 查 Console 或 Network，含请求方法、URL、状态、用时与脱敏摘要 |
| `POST /tool-excerpts` | `{scope,toolId,revision,selection}`，选取终端、Git、网页或日志。行评含 `path,patchHash,side,line,comment` | `{excerptId,revision,preview}`。引用用 `tool-excerpt`，排除凭据、Cookie 和未选内容 |

**待冻结事项**　其余供应商协议与逐轮可执行参数、文件级隔离执行器、工具通道的认证与断线续传、各扩展集合未指定的分页和删除回执、证据归档期限。接入时按实际服务声明开放。离线稿的主机、终端、网页、模型响应和任务记录均供交互演示。[桌面稿](./matrix-studio.html) · [接入增量](./MATRIX_STUDIO_BACKEND.md#desktop-additions) · [架构边界](./MATRIX_STUDIO_ARCHITECTURE.md#tools)
