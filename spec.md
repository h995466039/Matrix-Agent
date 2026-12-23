# Matrix Studio 桌面工作台 · 前后端联调规格

先用 [§1 的脚本](#start)验证现有服务能否保存和撤回一条输入。接 Studio 时，从 [§5 的能力握手](#studio)开始，用同一个 `conversationId` 跑通模型问答、角色切换、加仓、协作、签收和修订。每次提交都让用户看清发给谁、用哪些项目、何时送达以及谁有权写入。

| 要做的事 | 入口 |
| --- | --- |
| 对照桌面交互、页面和视觉 | [离线 HTML](docs/design/matrix-studio.html) · [风格设计](docs/design/MATRIX_STUDIO_STYLE.md) · [产品设计](docs/design/MATRIX_STUDIO_PRODUCT.md) |
| 分配前后端任务，核对字段与依赖 | [架构设计](docs/design/MATRIX_STUDIO_ARCHITECTURE.md) · [API 设计](docs/design/MATRIX_STUDIO_API.md) · [后端能力清单](docs/design/MATRIX_STUDIO_BACKEND.md) |
| 接真实 V5 | [启动与脚本](#start) · [认证、错误与重试](#http) · [会话、输入与附件](#v5) · [事件与回放](#sync) · [工程动作](#delivery) |
| 接 Studio 提案 | [握手与连续对话](#studio) · [项目、空间与工作树](#workspace) · [工程协作与签收](#delivery) · [模型和角色](#catalog) · [编排与定时](#workflow) · [工具与技能](#tools) |
| 开工与验收 | [组件和后端分工](#owners) · [mock、工程验收与回归](#acceptance) |
| 追溯旧行为 | [原 V5.1 规格全文](spec.v5.md) · [V5 实施交接](docs/V5_HANDOVER.md) · [V5 测试证据](docs/v5-audit/README.md) · [V4 交接](docs/V4_HANDOVER.md) · [V4 验收截图](docs/v4-audit/README.md) |

**现有 V5** 以 `MatrixAgent` 分支 `32bdf57d4900e4de6821d51ffa57c0294b894539` 的 Fastify 路由、共享类型和 SQLite `user_version=29` 为准。已注册 HTTP 路由还需满足本机仓库、引擎和权限条件。V5.1 归档记录原设计，动作入参以现行校验器为准。[注册入口](backend/src/routes/index.ts) · [迁移](backend/src/migrations.ts#L1185) · [类型](backend/src/types/work-conversation.ts) · [实现差异](docs/design/MATRIX_STUDIO_BACKEND.md#actions)

**离线稿** 可直接在浏览器打开，选择场景时在文件地址末尾加 `#new`、`#solo`、`#plan`、`#team`、`#swarm` 或 `#review` 并刷新。偏好和部分配置保存在浏览器，刷新会重置示例会话和运行。命令、模型、网关、项目操作与外部连接均为模拟。对照版本 SHA-256 为 `6af9c11126fe81147380b869e67113e6545a44725d1749a88e9c55e9cc5d9de2`。[场景初始化](docs/design/matrix-studio.html#L8245) · [页面清单](docs/design/MATRIX_STUDIO_BACKEND.md#page)

**客户端** 管理页签、草稿、焦点、字号、快捷键和分栏。显示运行结果时使用服务端投影和证据。

**Studio 提案** 包含下文全部 `/studio/*` 路径、`studio.*` 事件、投影中的 `studio` 与新增校验。先按固定数据 mock，再按能力开关接入。现有 V5 创建会话要求至少一个项目。旧输入路由会按文本改判动作并可能交给会话默认目标。发送失败或握手过期时保留草稿并停止提交，不能将 Studio 请求自动转换为 `/conversations/:id/inputs`。

<a id="start"></a>

## 1. 启动项目并验证现有 V5

在仓库根目录使用 Node.js ≥ 24.9.0、npm 和支持 worktree 的 Git。首次安装后，开发时只需运行最后一行。[根脚本](package.json) · [后端版本](backend/package.json) · [开发代理](frontend/vite.config.ts)

```sh
node --version
git --version
npm install
npm run setup
npm run dev
```

- 开发页打开 `http://127.0.0.1:5173/#/conversations`。Vite 把 `/api` 代理到 `http://127.0.0.1:4080`。会话深链为 `#/conversations/:id`，协作示例为 `#/conversations/:id?surface=collaboration&lens=swarm`。URL 段使用 `encodeURIComponent`，查询串使用 `URLSearchParams`。[页面路由](frontend/src/state/stationRoute.ts)
- 单服务运行 `npm start`，从 `http://127.0.0.1:4080/` 打开。Tauri 调试运行 `npm run desktop:dev`，需要对应平台的 Rust 和 Tauri 构建环境。壳复用 4080 上通过健康探测的服务，端口空闲时拉起 Node，WebView 通过同源 HTTP 访问。窗口和保存文件通过 `window.relayDesktop`，Web 可用下载与剪贴板。[启动器](scripts/launch.mjs) · [桌面壳](src-tauri/src/lib.rs) · [桥接](frontend/src/desktop.ts)
- 默认 API 根为 `http://127.0.0.1:4080/api/v1`。下文路径均相对此根，明确标注的绝对路径除外。前端 `VITE_API_BASE` 默认 `/api/v1`，改为绝对地址时保留该前缀。后端用 `RELAY_HOST`、`RELAY_PORT` 改监听，跨源按 `RELAY_ALLOWED_ORIGINS` 精确匹配协议、主机、端口。[环境参数](backend/src/env.ts) · [前端封装](frontend/src/api.ts#L66)

### 1.1 先确认连到了哪套数据

另开终端。默认本机无令牌时可直接执行下列读取。启用认证的实例按 [§2](#http) 传头。

```sh
curl -sS http://127.0.0.1:4080/api/v1/health
curl -sS http://127.0.0.1:4080/api/v1/projects
curl -sS 'http://127.0.0.1:4080/api/v1/conversations?limit=5'
```

| 首屏调用 | 客户端读取 | 处理 |
| --- | --- | --- |
| `GET /health` | `status,dbOk,uptimeSec,activeRuns` | HTTP 200 也可能 `degraded`。数据库不可用时停写。已探测的启用引擎均离线时独立显示引擎问题 |
| `GET /bootstrap` | `projects,agents,spaces,config,capacity,approvals,inbox` 等 | 先展示登记信息。刷新会话列表另发请求 |
| `GET /projects` | `items[].id,code,path,branch,lastCommit,allowedHarnesses,worktreeRoot,writerLock` | 核实后端机器和测试仓。空列表按 [§6.1](#workspace) 登记 Git 仓 |
| `GET /harnesses` | `items[].probe,protocol,capabilities,hostCapabilities` | 会探测本机 CLI。引擎执行前再核对探测和开关，`force=1` 要求重探 |

### 1.2 可复制的队列联调脚本

下面的脚本通过 Fastify `app.inject` 走已注册的 HTTP 路由。它为每次运行新建一个有初始提交的临时 Git 仓和空数据目录，隔离本机 Relay 环境配置，关闭引擎探测及协调员。先暂缓派发，验证同键重试、编辑和撤回后才恢复。预期工程尝试数为零。先安装 §1 的依赖，在仓库根目录用 Bash 或 zsh 执行。无需启动监听端口。[临时仓工具](backend/test/helper.ts) · [服务入口](backend/src/app.ts#L42)

```sh
(
cd backend || exit 1
node --import tsx --input-type=module <<'JS'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { createRelayApp } from './src/app.ts'
import { createTempGitRepo, makeTempDir } from './test/helper.ts'

const root = makeTempDir('relay-queue-')
console.log('fixture', root)
const repo = createTempGitRepo(root)
const service = await createRelayApp({
  env: {}, dataDir: join(root, 'data'), logger: false,
  probeOnStart: false, probeIntervalSec: 0, coordinatorEnabled: false,
  commandOverrides: { PI: join(root, 'unused-cli') }
})
async function call(method, path, expected, payload, key = randomUUID()) {
  const headers = payload ? { 'content-type': 'application/json', 'idempotency-key': key } : {}
  const response = await service.app.inject({ method, url: '/api/v1' + path, headers, payload })
  const result = response.json()
  assert.equal(response.statusCode, expected, response.body)
  assert.equal(result.ok, true, response.body)
  return result.data
}
try {
  const get = path => call('GET', path, 200)
  assert.equal((await get('/health')).dbOk, true)
  const { project } = await call('POST', '/projects', 201, { code: 'DEMO', path: repo, allowedHarnesses: ['PI'] })
  const created = await call('POST', '/conversations', 201, { projectId: project.id, title: '队列和撤回联调' })
  const path = '/conversations/' + encodeURIComponent(created.conversation.id)
  const action = body => call('POST', path + '/actions', 200, body)
  const paused = await action({ action: 'pause_dispatch', expectedConversationRevision: created.conversation.revision })
  assert.equal(paused.conversation.state, 'paused')
  const message = {
    clientId: randomUUID(), body: '核对订单重试次数', requestedAction: 'investigate', timing: 'after_turn',
    recipient: { mode: 'member', memberId: created.members[0].id }
  }
  const key = randomUUID()
  const send = () => call('POST', path + '/inputs', 202, message, key)
  const { input, receipt } = await send()
  assert.equal(receipt.state, 'queued')
  assert.equal((await send()).input.id, input.id)
  const route = '/inputs/' + encodeURIComponent(input.id)
  const edit = await call('PATCH', route, 200, { revision: input.revision, body: '仅核对首次重试' })
  assert.equal(edit.input.body, '仅核对首次重试')
  const undo = await call('DELETE', route, 200, { revision: edit.input.revision })
  assert.equal(undo.input.state, 'canceled')
  const held = await get(path)
  assert.equal(held.activeHoldId, paused.holdId)
  assert.equal(held.inputs.filter(i => i.clientId === message.clientId).length, 1)
  await action({ action: 'resume_dispatch', holdId: paused.holdId, expectedConversationRevision: held.conversation.revision })
  const view = await get(path)
  assert.equal(view.activeHoldId, null)
  assert.equal(view.attempts.length, 0)
  assert.equal(view.inputs.find(i => i.id === input.id).state, 'canceled')
  console.log({ conversationId: view.conversation.id, inputId: input.id, state: undo.input.state, attempts: 0 })
} finally {
  await service.close()
}
rmSync(root, { recursive: true, force: true })
JS
)
```

成功输出 `state: 'canceled', attempts: 0` 并清理本次临时目录。失败时按第一行 `fixture` 路径查 `data/relay.db` 和日志，核对失败请求的状态码、输入修订与暂停记录。排除原因后从头执行会建全新环境，核对完再移除本次失败的临时目录。要验证浏览器联动和实际引擎交接，使用独立测试服务和测试仓，按 [现有 HTTP 联调示例](docs/design/MATRIX_STUDIO_BACKEND.md#v5-smoke)发调查，再用 [§4](#sync) 的事件和投影检查结算。[队列测试](backend/test/work-conversation.test.ts#L407)

<a id="http"></a>

## 2. 请求、认证和并发处理

### 2.1 Web 与 Tauri 共用的 HTTP 层

`RELAY_AUTH_TOKEN` 为空时默认免认证。配置后，REST、上传、下载和绝对路径 `/mcp` 使用 `Authorization: Bearer <token>`。服务还支持 `X-Relay-Token` 或 `token` 查询参数，放行 OPTIONS 与 `/api/v1/health`。页面优先读非空 `VITE_RELAY_TOKEN`，其次为本机 `relay.token`。原生 EventSource 走 `token` 查询参数。诊断导出、复制深链和错误上报时移除令牌。401 先恢复认证，再按原提交意图重试。[服务端鉴权](backend/src/app.ts#L74) · [事件订阅](frontend/src/api.ts#L1226)

普通请求发 `Accept: application/json`，有 JSON 正文时加 `Content-Type: application/json`。成功外壳包含 `ok,data,serverTime`。时间用 UTC ISO 8601。前端 `request<T>` 返回 `data`，错误抛 `ApiClientError`。事件流和文件内容单独解析。下文示例默认给出完整请求体及响应 `data` 的相关字段，示例 ID、摘要、版本和时间由联调实例替换。

```json
{"ok":true,"data":{"status":"nominal","dbOk":true,"activeRuns":0,"uptimeSec":12},"serverTime":"2026-12-23T10:00:00.000Z"}
```

例如，另一窗口把版本推进到 1，发送 `PATCH /conversations/CNV-A` 和 `{"title":"订单排查","revision":0}` 会收到 HTTP 409。

```json
{
  "ok": false,
  "error": {
    "code": "VERSION_CONFLICT",
    "message": "会话版本已变化，请刷新后再重命名。",
    "messageEn": "The conversation revision is stale.",
    "details": {"conversationId":"CNV-A","expectedRevision":0,"currentRevision":1}
  },
  "serverTime": "2026-12-23T10:01:00.000Z"
}
```

| HTTP / 客户端结果 | 前端处理 | 后端和联调判据 |
| --- | --- | --- |
| 200 / 201 / 202 | 读取数据、保存新对象 ID 或显示已受理 | 生成、工程派发、停止与联调的最终结果以服务端记录为准 |
| 400 `VALIDATION_ERROR` | 若有 `details.issues`，按 `path` 定位表单，否则展示 `message` | 校验字段、JSON 和必填头。纠正请求后重新提交 |
| 404 `RESOURCE_NOT_FOUND` | 刷新目录、项目或会话，保留未发送内容 | 区分资源缺失与握手路由缺失。下载也可能收到 `ARTIFACT_NOT_READABLE` |
| 409 | 取新投影，展示冲突对象、当前版本及待确认差异 | `VERSION_CONFLICT` 重新确认。`ACTION_NOT_READY` 展示 `details.blockers`。队列和幂等另见下文 |
| 413 `REQUEST_TOO_LARGE` / 422 `CAPABILITY_UNSUPPORTED` | 缩小上传整包，或更换用户确认的能力和时机 | 受理前拒绝的请求保留在草稿，受理后失败要写回原输入或尝试 |
| 网络中断、500、`INVALID_RESPONSE` | 显示“待确认”，先查回执或投影，再用原键重试 | 捕获网络错误与非 JSON 响应。旧窗口迟到回执只能落到原会话 |

### 2.2 每次点击冻结一份请求

| 合同 | 现有 V5 | Studio 提案 |
| --- | --- | --- |
| 请求去重 | 创建会话、接手旧 Mission、上传附件必须带 `Idempotency-Key`。其余本文 V5 会话写接口可选，联调统一传 | 所有新增副作用请求必填 1–128 个可见 ASCII 字符。按主体、方法、实际资源路径和键查账 |
| 指纹与重放 | 按 HTTP 方法、无查询串实际路径、去空白键去重。普通正文按解析后的 JSON 序列化取摘要。字段顺序要保持。上传按会话、文件名、MIME、大小和校验和核对 | 摘要覆盖版本、范围、顺序、目标、路线、附件和引用。命中成功记录先返回原回执，再对新操作校验版本。业务结果和回执同事务保存 |
| 结果不明 | 409 `IDEMPOTENCY_IN_PROGRESS` 稍后原键原体重试。`IDEMPOTENCY_KEY_REUSED` 表示内容冲突。成功重放连同原状态码和旧 `serverTime` 返回 | 503 `RETRY_LATER` 遵循 `Retry-After`。写后断线按 `clientId` 查回执。创建时还没有会话 ID 则重放创建键 |
| 输入去重 | `conversationId + clientId` 查重。单发命中内容相同可得 `receipt.idempotentReplay=true`。HTTP 缓存命中则返回最初值。附件检查可能先于查重 | 相同内容只保留一个轮次，不同内容复用 `clientId` 报 409 `CLIENT_ID_CONFLICT`。改发生成新的请求键和 `clientId` |
| 版本 | 改名看 `conversation.revision`，编辑撤回看 `input.revision`，动作按需传 `expectedConversationRevision`。普通输入的 `expectedRevision` 只是参与存储与指纹的对象 | 加仓、续发等带 `expectedConversationRevision`。目标用 `version`，配置改动用 `expectedVersion`，编排按运行 `revision`，授权和签收还要匹配摘要 |

请求前复制正文、目标、版本、项目、引用、附件、时机和尝试，保存待确认记录。收到回执或事件按 `conversationId + clientId` 合并，原草稿仍与提交指纹相同时才清空。超时重放复用整份请求。编辑、撤回、授权、签收发生版本冲突时让用户核对变化并重新决定。V5 幂等与 SSE 记录按 7 天清理，服务启动及每 6 小时执行一次。[幂等处理](backend/src/routes/helpers.ts) · [输入查重](backend/src/work-conversation/service.ts#L4743) · [维护逻辑](backend/src/app.ts#L130)

<a id="v5"></a>

## 3. 现有 V5 从会话到投递

### 3.1 找回会话，开始工作

| 用户动作 | 发出的请求 | 保存结果与下一步 |
| --- | --- | --- |
| 搜索、翻页 | `GET /conversations?q=订单&limit=40`，可带 `projectId,state,cursor` | `items[].conversation.id` 为页签键。沿用筛选和 `nextCursor` 直到 `null`。空会话在产生输入队列记录后才可从最近列表找到 |
| 创建单仓 | `POST /conversations`，正文 `{"projectId":"PRJ-O","title":"订单重试"}` | 201 后保存会话和成员。内嵌 `input` 时可原子发送无附件首句。需先取得成员 ID 或带附件时分两步 |
| 创建多仓 | 同一路径传 `{"projectIds":["PRJ-O","PRJ-P"]}` | 第一仓为主仓，每仓一名成员。`kind=team`，首个 Mission 已存在。多仓首页的首次发言显式请求 `plan` |
| 打开 | `GET /conversations/CNV-A` | `data` 直接是 `ConversationProjection`。读取 `members,missions,inputs,attempts,items,phase,capabilities`，按 `activeMissionId` 找当前工作回合 |
| 改名 | `PATCH /conversations/CNV-A`，正文 `{"title":"订单并发重试","revision":0}` | 200 返回 `conversation`，更新页签和列表。冲突后显示最新标题，保留本地编辑 |
| 接手旧任务 | 从 `GET /missions/:missionId` 取 `mission.updated` 原串，作为唯一字段 `expectedUpdatedAt` POST 到 `/legacy-missions/:missionId/claim` | 200 读 `conversation,members,migratedHoldId,backfilledItems`，旧记录只读。已接手时按 409 的 `details.conversationId` 跳转。在途或能力不足时展示阻断项并保留旧入口 |

单仓创建成功的 `data` 节选如下。`PRJ-O` 是项目，`MEM-O` 是这个会话中的成员，项目默认的 `customAgentId` 可为空。新会话的 `spaceId` 为空。[创建逻辑](backend/src/work-conversation/service.ts#L2319) · [现有首页](frontend/src/features/conversations/ConversationPage.tsx#L689)

```json
{
  "conversation":{"id":"CNV-A","kind":"solo","primaryProjectId":"PRJ-O","activeMissionId":"MSN-A","revision":0,"state":"active"},
  "members":[{"id":"MEM-O","projectId":"PRJ-O","projectCode":"ORDERS","customAgentId":null}],
  "input":null,
  "receipt":null
}
```

### 3.2 发送输入并确认实际时机

`POST /conversations/CNV-A/inputs`。正文去空白后 1–40000 字符，`clientId` 1–200 字符。下面模拟暂缓中给 ORDERS 成员发起调查。

```json
{
  "clientId":"inspect-1",
  "body":"核对订单重试的入口和次数",
  "recipient":{"mode":"member","memberId":"MEM-O"},
  "requestedAction":"investigate",
  "timing":"after_turn",
  "contextRefs":[{"kind":"project","projectId":"PRJ-O"}]
}
```

HTTP 202。用 `input.id` 打开队列操作，用 `resolvedRecipient` 关联派发对象。`receipt.effectiveAt` 允许自然语言，按文本展示。队列位置和编辑能力取最新详情投影。

```json
{
  "conversation":{"id":"CNV-A","state":"paused","revision":1},
  "input":{"id":"INP-A","clientId":"inspect-1","conversationId":"CNV-A","resolvedRecipient":"MEM-O","state":"queued","deliveryStage":"idle","revision":1},
  "receipt":{"recipient":{"mode":"member","memberId":"MEM-O"},"requestedAction":"investigate","requestedTiming":"after_turn","effectiveTiming":"after_turn","effectiveAt":"本轮结束后","state":"queued","idempotentReplay":false}
}
```

- `recipient.mode` 只接受 `auto / coordinator / member`。单仓自动目标通常落到唯一成员。团队自动目标可以触发选仓、调查和报告。指定成员须用此会话的 `members[].id`。团队 `message` 留言必须定向，等待该成员的下一次宿主输入一并交付。
- `requestedAction` 支持 `ask / investigate / plan / modify / message`。默认 `ask` 可能按正文改判为方案或修改。要确定地调查用 `investigate`。需要写入时先审方案再授权。V5 仅部分 PI 场景支持免工具回答。
- `timing=auto` 对忙碌成员通常得到 `after_turn`，空闲时可得 `immediate`。调度还受 hold、接管和同会话在途尝试限制。`steer` 必须携带同会话、同成员的活动 `targetAttemptId`，并通过 PI RPC、活动句柄及 `nativeSteer=supported` 检查。尝试已变返回 409，能力不足返回 422，保留原文供用户改选时机。
- `input.state` 通常从 `accepted` 进入 `queued`。宿主交接可直接到 `applied`。原生插话得到接收确认时为 `delivered`，有采用证据后才为 `applied`。拒绝看 `rejected + reason`。最终执行查 `deliveredAttemptId` 对应的 `attempts[].outcome`。[发送与回执](backend/src/work-conversation/service.ts#L4743) · [能力判定](backend/src/work-conversation/service.ts#L10291) · [插话证据](backend/test/steer-evidence.test.ts)

### 3.3 忙时编辑、撤回与调度控制

| 操作 | 请求体示例 | 结果和并发边界 |
| --- | --- | --- |
| 改排队正文 `PATCH /inputs/INP-A` | `{"revision":1,"body":"只核对首次重试"}` | 200 `{"input":{"id":"INP-A","revision":2,"state":"queued"}}`。沿用原动作。V5 可改派成员、替换引用或附件数组，改派时检查对应自动协调状态 |
| 撤回 `DELETE /inputs/INP-A` | `{"revision":2}` | 200 `{"input":{"id":"INP-A","revision":3,"state":"canceled"}}`。保留原记录，释放关联的未送达附件。正文传版本可参与请求指纹 |
| 核对丢失确认的输入 `POST /inputs/INP-B/reconcile` | `{"revision":4,"outcome":"applied","note":"已核对原引擎采用记录"}` | 仅 `unknown` 可核对。返回 `input,record,conversation`，结果可为 `applied / rejected / canceled`。说明和证据至少给一项。核对后按需要显式发新输入 |

编辑与撤回仅支持 `accepted / queued` 且 `deliveryStage=idle`。已进入 `claimed / handing_off` 时显示正在交接。即使点击时 `input.canEdit` 为真，提交仍可能撞上领取，收到 409 `INPUT_NOT_EDITABLE` 或 `VERSION_CONFLICT` 时回读并显示实际状态。重启后已领取但尚未交接的任务可退回队列，交接结果不明的进入核对。

以下各行均单独 `POST /conversations/CNV-A/actions`，成功 HTTP 200。`action` 与参数同级。取用户确认时的最新值，表内各行是独立例子。[动作校验](backend/src/routes/conversations.ts#L103) · [控制逻辑](backend/src/work-conversation/service.ts#L7970)

| 意图 | 请求体 | 客户端处理 |
| --- | --- | --- |
| 暂缓后续 | `{"action":"pause_dispatch","expectedConversationRevision":0}` | 读 `holdId,conversation.state=paused`。在途继续，仍可排队。已有暂停记录时复用 |
| 停止当前执行 | `{"action":"stop_current_run","attemptIds":["ATT-O","ATT-P"],"expectedConversationRevision":9}` | 精确覆盖当时全部 `activeAttemptIds`，变动报 409。记录 `holdId` 和 `receipt.status=requested`，观察控制条目 `payload.receipts` 与每次尝试的终态。队列保留 |
| 恢复调度 | `{"action":"resume_dispatch","holdId":"HLD-A","expectedConversationRevision":1}` | `holdId` 取详情 `activeHoldId`。成功后 `resumed=true,holdId=null`，重新核验调度条件。旧暂停记录失效则刷新 |
| 永久取消 | `{"action":"cancel","confirm":true,"expectedConversationRevision":11}` | 二次确认后读取 `canceledInputs,attemptedStops`。待发项撤销，已送达待确认项进入核对，原会话只读 |

### 3.4 附件与证据引用

1. 首句带文件时先用 `POST /conversations` 建空会话。按文件创建 `FormData`，依次加 `conversationId` 和 `file`，每个文件单独 `POST /attachments` 并带独立请求键。浏览器生成 multipart boundary。201 返回例如 `{"attachment":{"id":"ATT-F","conversationId":"CNV-A","state":"ready","filename":"retry.txt","sizeBytes":94}}`。
2. 仅把就绪 ID 放入输入的 `attachmentIds:["ATT-F"]`，正文仍必填。发送确认前保留会话 ID、上传键和已成功的 ID，局部失败只重试对应文件。上传元数据 `GET /attachments/:id`，内容 `GET /attachments/:id/content` 返回原始字节，客户端按 Blob 处理。
3. 默认整包 1 MiB 含表单开销，文件配置默认 10 MiB，每次输入和同会话活动文件默认上限均为 20，保留期默认 7 天。先检查 `RELAY_REQUEST_BODY_LIMIT_BYTES` 与 `MATRIX_ATTACHMENT_*`。413 缩小整包。409 `ATTACHMENT_INVALID` 时重查状态、类型、占用和过期时间。移除已排队附件先 PATCH 该输入的完整新数组，再对无引用 `ready / failed` 文件发 `DELETE /attachments/:id`。
4. 文本附件经宿主限长内联，二进制通常只提供路径与元数据。引擎是否支持原生图片须另看探测。`contextRefs` 最多 50 项，`file` 引用带路径，`diff-line` 至少带 `path,commit,startLine,patchHash`。服务标记 `stale` 后回到原补丁重新选行。Studio 扩展引用见 [§6.3](#evidence)。[上传路由](backend/src/routes/attachments.ts) · [宿主组装](backend/src/work-conversation/prompt-attachments.ts)

<a id="sync"></a>

## 4. 时间线、SSE、断线补读与历史回放

### 4.1 现有 V5 的同步顺序

```mermaid
sequenceDiagram
    participant UI as 会话页
    participant API as Fastify
    participant DB as 投影与时间线
    UI->>API: GET /conversations/CNV-A
    API-->>UI: projection 和 itemHighWater
    UI->>API: GET /events/stream?conversationId=CNV-A
    API-->>UI: connected 与留存事件
    UI->>API: 连接建立后刷新投影
    UI->>API: POST /conversations/CNV-A/inputs
    API->>DB: 保存输入与时间线
    par 接收回执
        API-->>UI: 202 input 和 receipt
    and 处理通知
        API-->>UI: input.updated 和 item.updated
    end
    UI->>API: 按会话刷新队列和进展
```

`GET /events/stream?conversationId=CNV-A&after=710` 返回 `text/event-stream`。`id` 是全局事件号，`event` 是事件名，`data` 只含业务载荷，帧末有空行。`: connected`、`: ping` 是注释。只订阅本会话时单传 `conversationId`，再加 `missionId` 或 `runId` 会取交集。以下两帧来自示例控制与计划动作。

```text
id: 713
event: dispatch.updated
data: {"conversationId":"CNV-A","activeHoldId":null,"control":{"id":"HLD-R","action":"resume","conversationId":"CNV-A","targetHoldId":"HLD-A","reason":"恢复调度","actor":"user","createdAt":"2026-12-23T10:03:00.000Z"}}

id: 719
event: plan.updated
data: {"conversationId":"CNV-A","planId":"PL-A","state":"executing","stepId":"S-O"}

```

| 事件名 | 呈现与回读 |
| --- | --- |
| `conversation.updated`、`input.updated`、`item.updated` | 分别看 `conversation.id`、`input.conversationId`、`conversationId + item.id`。会话列表、回执和项目标题按对象更新。旧 Mission 同名事件须先判载荷 |
| `attachment.updated`、`dispatch.updated`、`attempt.updated`、`activity.updated` | 重读文件、`activeHoldId`、活动目标与执行摘要。工具记录按 `attemptId + stepIndex` 定位 |
| `plan.updated`、`authorization.updated`、`decision.updated` | 刷新步骤、授权版、待办及交付门禁。事件可能只带部分字段 |
| `job.updated`、`takeover.updated`、`recovery.updated` | 刷新重试、项目控制和核对记录。当前前端订阅表还需补齐前两项并去掉重复的 `joint.updated` |
| `joint.updated`、`delivery.updated` | 刷新 `jointTest.history,currentDelivery,deliveryGate`。进度和签收绑定当前交付修订 |

### 4.2 四种游标分别保存

| 用途 | 游标与上限 | 补读算法 |
| --- | --- | --- |
| 最近会话 | `nextCursor` 是字符串偏移量，默认 30，上限 100 | 筛选变化重置。顺序变化时重刷首页并按会话 ID 去重 |
| 消息历史 | `GET /conversations/:id/items?after=17&limit=100`，也可单用 `before`。默认 60，上限 200 | 返回 `items,highWater,hasMore,conversationId`，条目按 `seq` 升序。上翻用已加载首项，补新用已接续末项。两种边界均排除自身 |
| SSE | 浏览器同实例重连带 `Last-Event-ID`，优先于 `after` | 单次最多回放 5000 条。过滤后跳号正常，重启可能复用序号。新建 EventSource 时现有封装需扩展 `after`，每次恢复后刷新详情和列表 |
| 协作历史 | `GET /conversations/:id/collaboration?at=8`，`at` 取 `replay.snapshots[].cursor` | 正整数游标。取 `mode,coverage,cursor,asOf,projection`。无 `at` 是实时，`cursor=null`。快照索引取最近 200 个 |

例如已连续加载到 `seq=17`，重连后 `itemHighWater=180`。先查 `after=17&limit=100`。若返回末项 117 且 `hasMore=true`，下一页查 `after=117`。以实际末条推进，遇空页、游标无进展或 `hasMore=false` 停止。旧条目可能原位修改，按 `conversationId + item.id` 合并并选择较高的 `itemRevision`，用详情和原历史页重新覆盖活动条目。Studio 另提案 `GET /studio/conversations/:id/items/:itemId` 精确补单条。

会话页当前在连接打开或收到事件时按 120 ms 合并刷新，前台每 4 秒轮询。切会话时关闭旧订阅、取消旧请求或校验请求代次。缓存键至少包含 `conversationId + live/replay + at`。阅读位置按本机独立保存。回放快照命中为 `complete`，缺点回退较早快照为 `partial`，展示 `asOf` 和覆盖原因。越界显示 409 `REPLAY_CURSOR_OUT_OF_RANGE`。回放禁用发送、上传、排队编辑、审批和工具写操作，实时变化只作提示。返回实时先刷新，失败则停留在原只读画面。[事件路由](backend/src/routes/system.ts) · [回放总线](backend/src/events.ts) · [条目存储](backend/src/work-conversation/store.ts) · [会话页](frontend/src/features/conversations/ConversationPage.tsx)

<a id="studio"></a>

## 5. Studio 提案 · 在一条时间线里切换目标

### 5.1 首屏握手和写入分流

1. 在首屏同时读取现有列表与 `GET /studio/capabilities`。确认 `protocol=1`，对每个按钮求实例开关、会话 `studio.can*`、目标 `routes`、模型和权限的交集。未知或缺失的开关视为关闭。下列为 mock 的一部分，后续场景分别开启相应能力。

   ```json
   {
     "protocol":1,
     "features":{"reply":true,"task":true,"attachProjects":true,"stop":true,"regenerate":true,"directorySearch":true,"evidence":true,"scopedPlan":true,"stepRetry":true},
     "limits":{"projects":20,"body":40000,"refs":50,"attachments":20},
     "catalogRevision":8
   }
   ```

2. 新建页取 `GET /studio/targets?limit=50`，进入会话后带 `conversationId` 重查。可按 `kind,q,cursor` 搜索和翻页。使用 `items[].id,kind,version,name,routes,reason,models,defaultModelId,bindings`。目录版本 `catalogRevision` 改变时重置游标，目标的 `version` 独立用于发送。换目标只影响草稿。
3. 握手返回 404 或未知协议时提供现有 V5 入口，保留 Studio 草稿。401 先认证，网络失败显示重试。已存在对象按服务端协议标记选写入口。新版服务对 Studio 对象的旧式发言、旧加仓及更改路由的旧队列操作返回 409 `STUDIO_PROTOCOL_REQUIRED`。Studio 写旧对象返回 409 `CONVERSATION_MODE_MISMATCH`。
4. 发送时在业务事务中重查版本、能力、身份和权限，原子写入回执、统一时间线、附件、生成或工程输入。提交后广播再调度。出队、重启恢复和实际交接前重复核验。缺能力报 422 `STUDIO_FEATURE_DISABLED`，携带 `details.feature,operation`。关闭能力时冻结相关待派发项，仍提供停止、撤回和核对入口。恢复后由用户明确继续。[提案原始合同](docs/design/MATRIX_STUDIO_BACKEND.md#studio)

| 用户选项 | 发送体 | 后端边界 |
| --- | --- | --- |
| 选择普通模型 | `target.kind=model`，`route=reply` | 目标本身就是模型。`modelId` 省略。只用筛选后的公开材料 |
| Pi / DSH、Agent、Bot 试聊 | 目标 `kind=engine / agent / bot`，可在 `target` 内指定 `modelId` | 验证适配器提供 `reply`。引擎直达还要 `directEngine`。Bot 的文字回复走 `reply`，工具执行各走专用入口 |
| 成员查仓或规划 | `route=task`，`kind=agent / engine`，本条一个项目 | 目录绑定须解析到唯一活动 `memberId`。缺绑定报 422 `TARGET_SCOPE_MISMATCH` |
| Matrix 讨论或多仓工程 | `kind=team,id=matrix`。讨论用 `reply`，工程用 `task` | 工程至少两仓，后端只在本条范围内选仓。协调员决定各自模型。自动协调目标须改选具体成员才能插话 |
| 选择意图 | `ask` 用公开证据，`inspect` 只读调查，`plan` 生成方案，`auto` 为工程变更目标 | `reply` 仅接受 `ask / plan` 与 `timing=auto`，文字方案只展示。工程 `inspect / plan / auto` 映射为 `investigate / plan / modify`。工程 `ask` 无法保证证据隔离时返回 422 `EVIDENCE_ONLY_UNSUPPORTED` |

### 5.2 无仓首发，切到 Agent，再请 Bot 总结

**① 在 `#new` 选普通模型。** 发送 `POST /studio/conversations`，头 `Idempotency-Key: create-18`。有首句且已知附件为空时，创建和受理同进同退。外层 `projectIds` 是关联项目，内层是本轮使用的项目。

```json
{
  "projectIds":[],
  "input":{
    "clientId":"u1","body":"支付回调超时，先看哪两个指标？",
    "target":{"kind":"model","id":"mdl-chat","version":1},
    "route":"reply","projectIds":[]
  }
}
```

201。用 `conversation.id` 替换本地草稿页签的 ID，再订阅该会话并读取 `GET /conversations/CNV-18`。无仓时 `members=[]`，首条普通回答也要进入最近列表。普通生成按 `turnId` 放在原问题下。

```json
{
  "conversation":{"id":"CNV-18","kind":"solo","primaryProjectId":null,"activeMissionId":null,"revision":1},
  "members":[],
  "receipt":{
    "conversationId":"CNV-18","conversationRevision":1,"clientId":"u1","turnId":"T1","userItemId":"I1","userSeq":1,
    "target":{"kind":"model","id":"mdl-chat","version":1},"projectIds":[],"modelId":"mdl-chat","intent":"ask",
    "route":"reply","generationId":"G1","state":"queued","effectiveTiming":"immediate","acceptedAt":"2026-12-23T14:00:01.000Z"
  }
}
```

**② 模型回答后将下一条改发给青禾。** 在同一输入框发 `POST /studio/conversations/CNV-18/inputs`，新键 `send-18-u2`。`thread` 继承当前话题内可用的公开问答，Agent 档案与底层模型按选定版本装载。

```json
{
  "expectedConversationRevision":1,
  "input":{
    "clientId":"u2","body":"上面第二个指标该怎样分段？",
    "target":{"kind":"agent","id":"ag-qh","version":3,"modelId":"mdl-qh"},
    "route":"reply","projectIds":[],"context":{"mode":"thread"}
  }
}
```

HTTP 202 的 `data.receipt` 包含 `{"clientId":"u2","turnId":"T2","generationId":"G2","conversationRevision":2,"route":"reply","state":"queued"}`。在 `item.updated` 到达时替换同 ID 的累计正文。答复可以从 `queued` 直接到 `completed`，也可以经 `streaming` 完成。

**③ 交给简报 Bot。** 等 G2 完成，向同一路径发下一条。202 返回 `T3/G3` 和会话修订 3。此时用户能沿一条时间线回看三个发言对象，工程队列仍为空。

```json
{
  "expectedConversationRevision":2,
  "input":{
    "clientId":"u3","body":"把两个指标及分段方法写成值班简报。",
    "target":{"kind":"bot","id":"bot-release","version":2},
    "route":"reply","projectIds":[],"context":{"mode":"latest"}
  }
}
```

本例假定普通生成完成仅更新条目。真实调用每轮取最新投影修订。若切到仓库任务后再让 Bot 总结，必须保留证据来源仓，并检查 Bot 对这些仓的权限。标题、目标名、实际模型、推理强度与项目均取历史快照。

### 5.3 回执、生成控制和队列竞态

| 用户动作或故障 | 请求 | 预期处理 |
| --- | --- | --- |
| 超时后重开 | `GET /studio/conversations/CNV-18/receipts?clientId=u3` | 200 `{"receipt":{"clientId":"u3","state":"queued"},"generation":{"id":"G3","state":"completed"},"input":null}`。回执记录受理时状态，进度看同级对象。查无记录再原键重试 |
| 仍在生成时发第二条普通消息 | 发送另一 `route=reply` | 409 `GENERATION_BUSY`，保留下一条草稿。工程尝试可与普通生成并行 |
| 停止本次回复 | `POST /studio/conversations/CNV-18/generations/G3/stop`，正文 `{"reason":"已有足够信息"}` | 202 `generation.state=stopping / stopped`，已终结则 200 返回原终态。后端封闭本代输出，远端停止未确认时明示 |
| 重生成 | 同一生成的 `/regenerate` POST `{"expectedConversationRevision":3,"generationRevision":5}` | 仅最新轮次最新终态可重试。202 返回 `generation,conversationRevision`，新生成保留 `turnId=T3,retryOf=G3`，旧回答折叠可查。过期报 409 `GENERATION_STALE` |
| 供应商失联 | 有请求 ID 时后端先查原调用，必要时 POST 同一生成的 `/reconcile`，正文 `{"generationRevision":5,"note":"人工确认放弃等待"}` | 部分输出后断线记 `interrupted`，提交状态不明记 `unknown`。仅后者核对后置 `interrupted`。重新生成需用户决定 |
| 修改待发工程输入 | 沿用 `PATCH /inputs/:inputId`，限定 `{"revision":1,"body":"再核对超时时间"}` 或 `{"revision":1,"timing":"steer","targetAttemptId":"ATT-P"}` | 原目标、模型和范围已冻结。改派先按 [§3.3](#v5) 撤回，确认成功后换新键发新输入。已领取则等待原项结算 |
| 插话时切仓 | 提交、修改与交接均核对 `targetAttemptId`，要求 `thread`、同成员、同模型版本、同话题、同项目和工作树、同授权 | 错尝试先报 409 `ATTEMPT_STALE`。范围或上下文变化报 409 `STEER_CONTEXT_MISMATCH`。交接前才失配则原输入 `rejected`，保留原文供改选 `after_turn` |

服务端用 `studio:turn:<turnId>` 标识普通用户问题，用 `studio:generation:<gid>` 标识答复，工程输入复用 `user_input` 记录。生成期间固定 `item.id,seq`，推送更高的 `itemRevision`。跨页重连时按 [§4](#sync) 补原位更新。`GET /conversations` 拟纳入已有 Studio 轮次或项目操作回执的会话。开启 `directorySearch` 后支持按目标和项目查找，`pending=1` 配合 `pendingCount` 展示筛选范围内跨页去重的待办数。[回执和生成合同](docs/design/MATRIX_STUDIO_BACKEND.md#studio-create)

<a id="workspace"></a>

## 6. 选目录、加入项目与限制上下文

### 6.1 现有 V5 · 登记真实项目

`GET /directories` 从后端用户目录开始。选择子目录后发 `GET /directories?path=%2Fwork%2Forders`，显示 `directory.path,parent,roots,entries,isGitRepo,truncated`。条目 `hasGit` 是标记检查。最终由项目服务验证 Git 仓及规范路径。示例路径替换为后端机器上有初始提交的测试仓。

```json
{"code":"ORDERS","name":"订单服务","path":"/work/orders","allowedHarnesses":["PI","DSH"]}
```

- `POST /projects` 返回 201 `{"project":{"id":"PRJ-O","code":"ORDERS","branch":"main","writerLock":null}}`。重复代码或路径报 409 `RESOURCE_IN_USE`，回读并核对原记录。PAY 同法登记为 `PRJ-P`。`POST /projects/:projectId/probe` 探测允许列表的首个引擎，返回 `harness,status,version,latencyMs`。运行能力另看 `GET /harnesses`。
- 按配置核对 `worktreeRoot`、`RELAY_WORKTREES_ROOT`、`RELAY_ALLOWED_WORKTREE_ROOTS` 和现有写锁。`GET /agents` 查项目默认 Agent，`PATCH /projects/:projectId` 可提交 `{"agentId":"AG-A"}`。只有本会话的 `memberId` 能用于现有定向投递。
- 已有 V5 会话加仓用 `POST /conversations/:id/actions` 和 `{"action":"include_project","projectId":"PRJ-P","purpose":"只读核对退款入口","expectedConversationRevision":1}`。200 回读 `conversation,members`。重复加入仍可能写记录并推进版本，候选只列未加入项目。V5 已有 `GET /spaces` 和 `POST /spaces` 等空间管理，按仓绑定目标和工作树见下节。[项目路由](backend/src/routes/projects.ts) · [目录服务](backend/src/directory-service.ts) · [空间路由](backend/src/routes/spaces.ts)

### 6.2 Studio 提案 · 同一个 CNV-18 加双仓

接 [§5.2](#studio)。启用 `attachProjects`，向 `POST /studio/conversations/CNV-18/projects` 传入新增仓和用途。200 后更新标题栏的项目、成员和默认可选范围，然后重查该会话的目标绑定。

```json
{"expectedConversationRevision":3,"projectIds":["PRJ-O","PRJ-P"],"purpose":"核对订单并发重试和支付回调"}
```

```json
{
  "conversation":{"id":"CNV-18","revision":4,"kind":"team","primaryProjectId":"PRJ-O","activeMissionId":"MSN-18"},
  "members":[{"id":"MEM-18O","projectId":"PRJ-O"},{"id":"MEM-18P","projectId":"PRJ-P"}],
  "addedProjectIds":["PRJ-O","PRJ-P"]
}
```

首仓创建工作回合与成员，第二仓进入团队。先逐个验证路径、存在性、权限和累计上限 20，再在同一事务变更。单仓失败整批回滚，展示 `details.failures`。重复加入全部已存在项目时不增版本。加入成功而下一条发送失败时复用已有成员。执行期间新增仓限只读，未授权旧案需要重算。只缩小一条消息的 `projectIds` 时保留会话关联。

以下是从空间进入或从历史派生的独立分支用例。空间内只按每轮实际参与仓交接。

| 用户动作 | 提案请求 | 结果和权限检查 |
| --- | --- | --- |
| 建立空间 | `POST /studio/spaces`，见下方正文 | 201 `item.id,version,members,exchangeDir`。每仓明确一名启用的 Agent 或引擎。`treeMode=base / space` 为主树或空间独立树 |
| 绑定与退出 | `PUT /studio/conversations/:id/space`，正文 `{"expectedConversationRevision":4,"space":{"id":"SP-1","version":2}}`。退出传 `space:null` | 200 `conversation,members,space`。缺仓整批加入。与当前任务或在途引用冲突报 409 `RESOURCE_IN_USE`。从空间新建时外层传 `space` 并省略 `projectIds` |
| 交换资料 | 沿用 `GET /spaces/:spaceId/tasks/:missionId/exchange`，追加 `/:projectId/:name` 取内容 | 读取 `items` 或 `file,content`。Studio 需将旧交换逻辑接入 V5 准备与成功结算，按本次参与仓发布，重试去重 |
| 从历史分支继续 | `POST /studio/conversations/:id/forks`，正文 `{"expectedConversationRevision":4,"throughSeq":6,"title":"验证另一种退避策略"}` | 201 `conversation,parentId,throughSeq,worktrees`。复制已完成公开内容，从记录的提交建新分支和树，重建成员并重新授权。建树失败清理本次分配的资源 |

```json
{
  "name":"订单与支付",
  "exchangeParentDir":"/work/exchange-root",
  "members":[
    {"projectId":"PRJ-O","target":{"kind":"agent","id":"ag-zy","version":2},"treeMode":"space"},
    {"projectId":"PRJ-P","target":{"kind":"agent","id":"ag-qh","version":3},"treeMode":"space"}
  ]
}
```

服务端派生 `<exchangeParentDir>/<spaceId>/exchange`，校验绝对路径、链接、越界和目录重叠。按 `conversationId + episode` 冻结空间和成员，按轮记 `workspaceSnapshot`，包括空间版本、工作回合、交换目录和逐仓 `projectId,memberId,target,worktreeId,branch,baseCommit`。出队重查树、锁和身份。交换只发布允许的 UTF-8 文本，每仓每任务最多 16 个，每文件 ≤64 KiB，接收方读本次任务副本。[交换目录实现](backend/src/space-exchange.ts) · [新增资源](docs/design/MATRIX_STUDIO_BACKEND.md#desktop-additions)

<a id="evidence"></a>

### 6.3 Studio 提案 · 限定本轮上下文和 Diff 引用

| `context.mode` | 取材和渲染规则 |
| --- | --- |
| `thread` | 当前话题向前取连续公开问答。换收件人只带通过范围筛选的内容 |
| `latest` | 同一工作回合最新控制、方案、证据、交付以及相关问答。Bot 总结应能看见刚完成的签收 |
| `fresh` | 从本条开始新话题，带正文和手选引用。时间线仍能回看旧话题 |
| `anchor` | 同传 `itemId,itemRevision`，取被锚定的已完成公开记录与关联问题。引用失效后要求重选 |

自动历史限来源项目集合完全落在本轮范围内的记录。双仓聚合内容在单仓轮次整体跳过，`projectIds=[]` 只能继承无仓历史和用户提供的有效材料。过滤系统指令、原生私有状态、未确认结果、半成品、原始工具输出和凭据。显式越界时指出待调整引用。切模型或缩小范围后重新建立隔离上下文。

点补丁时发 `GET /studio/conversations/:id/attempts/:aid/diff?path=src%2FcreateOrder.ts&patchHash=…`，读 `baseCommit,commit,patchHash,rows[].oldLine,newLine,kind,text`。新增行选 `new`，删除行选 `old`。选区从 1 开始，闭区间最多 500 行。下例是放入 `input.refs` 的一个元素。

```json
{
  "kind":"diff-line","projectId":"PRJ-O","path":"src/createOrder.ts","attemptId":"ATT-O1",
  "baseCommit":"6b2e514000000000000000000000000000000000","commit":"9fdd011000000000000000000000000000000000",
  "patchHash":"ab12000000000000000000000000000000000000000000000000000000000001",
  "side":"new","startLine":42,"endLine":46
}
```

文件树查会话下 `/evidence/files?projectId=…&commit=…`，选文件再查 `/evidence/file` 并提供 `path,startLine,limit`。实际取文以服务端已登记快照为准。只接受仓内相对路径和有效修订。证据已清理报 410 `EVIDENCE_EXPIRED`。版本变化报 409 `STALE_REFERENCE`，按 `details.invalidRefs[].index` 标明需替换的引用。预估用 `POST /studio/conversations/:id/context/estimate` 和 `{"input":{"body":"","target":{"kind":"model","id":"mdl-chat","version":1},"projectIds":[],"route":"reply"}}` 结构，读 `usage,reservedOutputTokens,remainingTokens,includedItemIds,omittedCount,warnings`。正文或手选材料超预算报 422 `CONTEXT_LIMIT`。在交接及重生成时再次核验。[证据接口](docs/design/MATRIX_STUDIO_BACKEND.md#studio-evidence)

<a id="delivery"></a>

## 7. 从工程计划到交付签收

### 7.1 Studio 提案 · 从同一会话交给 Matrix

接 [§6.2](#workspace)。在 `CNV-18` 选择 Matrix、ORDERS、PAY 和“仅做计划”。向 `POST /studio/conversations/CNV-18/inputs` 发以下正文，服务端把范围限制在两仓，解析为工程协调员。

```json
{
  "expectedConversationRevision":4,
  "input":{
    "clientId":"u4","target":{"kind":"team","id":"matrix","version":1},
    "projectIds":["PRJ-O","PRJ-P"],"route":"task","intent":"plan","timing":"auto",
    "body":"ORDERS 用 shopId 和 requestId 做幂等，验证 20 次并发。PAY 只读，模拟网关重放两次退款回调，记录调用次数和风险。"
  }
}
```

202 后以 `inputId` 关联原有工程队列，`turnId` 关联此轮消息。这个分支返回工程收件人。若只选 PAY 的青禾，目标用 `{"kind":"agent","id":"ag-qh","version":3}`，范围为 `["PRJ-P"]`，查仓意图为 `inspect`，绑定正确时应回显 `{"mode":"member","memberId":"MEM-18P"}`。

```json
{
  "receipt":{
    "conversationId":"CNV-18","conversationRevision":5,"clientId":"u4","turnId":"T4","userItemId":"I8","userSeq":8,
    "target":{"kind":"team","id":"matrix","version":1},"projectIds":["PRJ-O","PRJ-P"],"modelId":null,
    "route":"task","intent":"plan","inputId":"INP-4","recipient":{"mode":"coordinator"},
    "state":"queued","effectiveTiming":"immediate","acceptedAt":"2026-12-23T14:06:00.000Z"
  }
}
```

**现有 V5 的对应路径。** 对已经有两个成员的旧会话，发 `POST /conversations/:id/inputs`，正文 `{"clientId":"v5-goal","recipient":{"mode":"coordinator"},"requestedAction":"plan","body":"调查 ORDERS 下单和 PAY 回调，先给方案"}`。V5 候选来自会话成员。前端观察 `coordinator.phase,selected,excluded,jobs,reportItemSeq`。按项目展示选中或排除理由、只读调查、证据和待授权方案。失败定位 `retryableJobs`，勿重复投递整个目标。[协调器测试](backend/test/auto-coordinator.test.ts)

### 7.2 方案审阅与授权

**现有 V5** 在 `GET /conversations/:id` 读取 `plan.id,version,digest,summary,authorized,steps`。按 `steps[].projectId,access,acceptance,dependsOn,blockedBy,attemptId` 展示负责仓、读写、验收、依赖和阻塞。点“授权”前固定这一帧。若版本、步骤、顺序或契约变化，旧摘要失效。普通发言、提及或授权其他审批项都不能代替方案授权。

**Studio 提案** 仅 `task=true` 可调查并形成待审方案。实际授权与执行还需 `scopedPlan=true`。下列 `studio.planScope` 与计划、契约、基线、受管检查一同参与服务端摘要。左侧列表、星图与蜂群共用一份步骤数据。

```json
{
  "planId":"PL-18","version":1,
  "steps":[
    {
      "stepId":"S-O","projectId":"PRJ-O","baseCommit":"6b2e514000000000000000000000000000000000",
      "access":"write","allowedPaths":["src/createOrder.ts"],"checkIds":["create-order-regression"],
      "environment":"isolated","contractIds":["CT-1"]
    },
    {
      "stepId":"S-P","projectId":"PRJ-P","baseCommit":"91b680d000000000000000000000000000000000",
      "access":"read","allowedPaths":[],"checkIds":["refund-replay"],
      "environment":"mock-gateway","contractIds":["CT-1"]
    }
  ]
}
```

- 退回只读调查用提案 `POST /studio/conversations/CNV-18/plans/PL-18/return`。传 `expectedConversationRevision,planVersion,digest,reason`。仅未授权当前版可退回，200 读 `returnedPlanId,conversation`，旧版 `superseded`，继续补调查或计划。
- 用户确认后沿用现有 `POST /conversations/CNV-18/actions`。以下版本为 mock 中已完成调查后的值。200 读 `plan.authorized,authorization.id,idempotent`，收到 `authorization.updated`、`plan.updated` 后刷新。409 `VERSION_CONFLICT` 重新审阅差异。422 `PLAN_DEPENDENCIES_INVALID / PLAN_CONTRACTS_INVALID` 展示具体依赖或契约问题。

```json
{
  "action":"authorize","planId":"PL-18","planVersion":1,
  "digest":"ac18000000000000000000000000000000000000000000000000000000000001",
  "expectedConversationRevision":8
}
```

```json
{"plan":{"id":"PL-18","authorized":true},"authorization":{"id":"AUTH-18","planId":"PL-18","planVersion":1},"idempotent":false}
```

**并行和交接。** 现有 V5 的计划调度检查本会话内同项目或同成员的在途尝试，并检查队首请求。旧 RunManager 使用 `projects.writer_lock`。跨会话、跨执行入口的统一写锁覆盖需按 Studio 提案验收。[V5 领取条件](backend/src/work-conversation/service.ts#L10009) · [旧写锁](backend/src/run-manager.ts#L2513)

各仓先做只读调查。Studio 提案中授权后的并行步骤须无未解依赖且满足容量、写锁、接管与调度条件。此例 `S-P.dependsOn=["S-O"]`，ORDERS 先交付“相同商户与请求 ID 复用订单 ID”的 CT-1。PAY 收到当前版本和校验和并验证后才形成消费证据。到下一阶段，ORDERS 回归与 PAY 回放若是两个独立就绪步骤，可并行执行。每次尝试按 `attemptId` 单列，边按 `stepId / contractId` 建立。缺少有效 `delivered` 或消费端 `passed` 证据时显示阻断原因。[协议证据示例](docs/design/MATRIX_STUDIO_BACKEND.md#examples) · [计划调度](backend/src/work-conversation/service.ts#L9395)

**文件限制属于 Studio 提案。** 启动和交接检查授权、工作树基线、隔离挂载、契约、受管检查版本和写锁，归档再核准实际变更。若执行器无法保证只改指定文件则报 422 `SCOPE_UNENFORCEABLE`。示例的并发用例由受管夹具提供。需要改测试文件时，将具体路径加入方案再授权。PAY 的空路径集与模拟网关限制贯穿整个尝试。

### 7.3 失败、重试、待决与接管

| 触发 | 现有 V5 `POST /conversations/:id/actions` 请求体 | 响应与页面操作 |
| --- | --- | --- |
| 协调或归档作业失败 | `{"action":"retry_job","kind":"v5_coordinator_job","jobId":"JOB-P","expectedConversationRevision":10}` | 从 `retryableJobs` 原样取 `id,kind`，另支持 `coordinator_job / run_finalization_job`。200 读 `retried,job,conversationView`。保留已通过仓证据 |
| 审批单待决定 | `{"action":"decide","kind":"approval","targetId":"APR-3","decision":"approved","resolution":"同意在隔离环境检查"}` | 按 `decisions` 的 `kind,targetId` 处理。审批用 `approved / rejected`，其他 `case / message / decision` 使用 `accepted / rejected`。读 `rejected,resolution,conversationView`。重复审批报 409 `APPROVAL_ALREADY_RESOLVED` |
| 人工接管 PAY | `{"action":"takeover","projectId":"PRJ-P","expectedImpactRevision":"impact-1"}` | 用 `takeoverTargets[].currentImpactRevision`。200 保存活动 `takeover`。新派发受阻，在途继续，显示影响范围 |
| 留公开说明 | `{"action":"project_note","projectId":"PRJ-P","token":"示例接管令牌","body":"本地已核对回调参数"}` | 令牌只取该活动接管记录，正文显示脱敏内容。返回 `note,takeover`。该动作只传列出的字段 |
| 交还 | `{"action":"handback","projectId":"PRJ-P","token":"示例接管令牌","expectedImpactRevision":"impact-2"}` | 重读当前影响版本，交还后按 `changed` 显示变化并重算派发。令牌或版本过期报 409 |
| 核对中断的尝试 | `{"action":"reconcile_recovery","attemptId":"ATT-O1","expectedRecoveryRevision":1,"finding":"changes_preserved","note":"核对工作树与归档一致"}` | 版本取 `recovery[].attempt.recoveryRevision`。`no_side_effect / changes_preserved` 可解决，`cleanup_required` 继续阻断签收。返回 `attempt,record,conversationView` |

**Studio 提案的只读重试。** PAY 首次模拟回放已按失败结算，用户只重试本步。启用 `stepRetry`，向 `POST /studio/conversations/CNV-18/attempts/ATT-P1/retry` 提交下列请求。写操作中断先核对工作树、重新调查与授权。

```json
{
  "expectedConversationRevision":12,"stepId":"S-P","planId":"PL-18","planVersion":1,
  "digest":"ac18000000000000000000000000000000000000000000000000000000000001",
  "reason":"首次回放超时，保留原订单证据，重新采集网关调用次数"
}
```

202 回执如下。界面继续显示 `ATT-P1`，新尝试 `ATT-P2` 单列。仅复位当前工作回合中目标只读步骤和失效的验证指针，重算交付门禁。结算核对当前 Run、尝试和代次，旧进程迟到输出只进历史。旧尝试返回 409 `ATTEMPT_STALE`，有 hold、接管或恢复阻塞时返回 409 `ACTION_NOT_READY`。

```json
{"retryId":"RT-P2","stepId":"S-P","previousAttemptId":"ATT-P1","state":"queued","conversationRevision":13}
```

### 7.4 验证、返工、签收与修订 · 沿用现有 V5 动作

打开 `#review` 对照交付卡。当前修订从 `currentDelivery` 取，历史修订查 `deliveries[]`。证据读 `evidence.steps,contracts,evidenceItems,verification,joint`。现场、交付报告和签收弹窗均显示同一修订的提交、检查与未解决项。

- 示例 ORDERS 的 20 次并发只创建一笔。PAY 同一 `refundId` 重放两次，若网关被调用两次，应写“已复现重复退款风险”。验收条件为记录风险时可据实完成只读核查。条件为“网关仅一次”时仍判失败，阻止签收。补丁、用例失败、未执行和超时各有独立状态。
- 至少两个不同项目有 `write + done + accepted` 步骤，或 `RELAY_INTEGRATION_REQUIRED=true` 时需要跨仓联调。必需联调要求至少两个已验收写项目和两个有可验证提交的项目。单写仓加 PAY 只读回放时，关闭强制联调即可按可选联调处理。此时一个写项目有可验证提交、Runner 有效且其他启动条件满足，也能发起联调。用 `RELAY_INTEGRATION_RUNNER` 配置执行器。按 `jointTest.required,requiredReason` 标注必需或可选，按 `canRun,canRerun,runner,blockers` 和当前调度状态控制按钮。[门禁实现](backend/src/work-conversation/collaboration-model.ts#L435) · [联调执行器](backend/src/collaboration/joint-runner.ts)
- 以下动作均发 `POST /conversations/:id/actions`。共同字段 `deliveryRevisionId,digest` 取同一个 `currentDelivery.id,digest`，建议携带 `expectedConversationRevision`。动作与额外字段平铺。成功 HTTP 200，刷新 `conversationView`。

| 动作 | 额外参数 | 结果和后续 |
| --- | --- | --- |
| `run_joint_test` | 首次省略 `previousAttemptId`，重跑传 `jointTest.latest.id` | 返回 `attempt,jointTest`。收到 `joint.updated` 后重取 `jointTest.latest,history` 和 `deliveryGate.blockers`。`queued / running` 一律阻断签收。必需联调须当前结果为 `passed`。可选联调的 `stale / failed` 本身不阻断签收。展示失败项目、检查和历次结果 |
| `rework` | `stepId,reason` | 当前 `pending` 且无在途尝试时复位责任步骤、下游和受影响契约。返回 `affectedStepIds,delivery,decision`，旧交付变 `rework_requested` |
| `accept_delivery` | `actionId,reportSeq,reason?` | 绑定最新报告。计划已授权、验证有效、待办与恢复已关闭、无在途并且 `deliveryGate.blockers=[]` 时可签收。返回 `delivery,decision`，冻结证据，完成当前回合 |
| `continue_revision` | `reason` | 已签收、无在途尝试和活动接管后开启新回合。返回 `previousDelivery,missionId,episode,delivery,decision`。保留会话 ID，下一版从 `draft` 开始，发新目标再审方案 |

例如用户确认当前报告为 `DLV-18`，提交下列请求。此处用交付摘要。200 后检查 `{"delivery":{"id":"DLV-18","state":"accepted"},"decision":{"action":"accepted"}}`，随 `delivery.updated` 刷新。409 `VERSION_CONFLICT` 展示新报告供再审，409 `ACTION_NOT_READY` 按 `details.blockers` 引导处理。签收记录用户决定，Git 合并和发布有各自入口。签收后可按 `deliveryFollowup` 的能力用冻结证据追问。[签收逻辑](backend/src/work-conversation/service.ts#L5926) · [操作组件](frontend/src/features/conversations/ConversationActions.tsx)

```json
{
  "action":"accept_delivery","deliveryRevisionId":"DLV-18",
  "digest":"de18000000000000000000000000000000000000000000000000000000000001",
  "actionId":"ACT-18","reportSeq":48,"expectedConversationRevision":17,
  "reason":"签收订单并发修复和支付风险复现记录"
}
```

<a id="catalog"></a>

## 8. 设置、供应商、角色与图片

### 8.1 现有配置边界

- `GET /config` 取有效配置。`PUT /config` 提交完整 `config` 对象。`GET /engines/config` 区分 `native,override,providers,reasoningOptions`。`PUT /engines/:harness/config` 接收 `model,provider?,reasoningEffort?,syncNative?`。原生写入默认开启，现有 `saveEngineConfig` 固定传 `true`。只保存平台覆盖时需扩充客户端并显式传 `false`。
- `GET /harnesses` 对 PI、DSH、OPENCODE 执行探测。`probe.state=ok` 后再看 `enforcedReadOnly,nativeSteer,streaming,attachments`。PI 的原生插话需 RPC 句柄，DSH 忙时优先宿主队列。OpenCode 的强制只读仍为 `unverified`。现有 `POST /agents` 使用 `name,role,systemPrompt,harness` 等字段创建项目 Agent。[配置路由](backend/src/routes/config.ts) · [探测器](backend/src/harnesses/probe.ts) · [Agent 路由](backend/src/routes/agents.ts)

### 8.2 Studio 提案 · 先探测，再开放发送

打开 `#providers`、`#models`、`#agents` 或 `#bots`。设置集合遵循 `GET` 列表 `{items,nextCursor}`、`POST` 新建 201 `{item}`、单项 `PATCH` 200 `{item}`。改动带 `expectedVersion`。以 `studio.catalog.updated` 里的 `catalogRevision` 触发刷新。以下示例均需 `catalogWrite` 等对应开关。

| 操作 | 接口和主要字段 | 页面验证 |
| --- | --- | --- |
| 登记供应商 | `POST /studio/providers`，传 `name,protocol,endpoint,credentialRef?,enabled`。可选 OpenAI 兼容、Anthropic Messages、Gemini、Ollama | 服务只访问批准的地址，凭据由后端按引用读取。设置回显脱敏地址和 `credentialState`。修改连接后重探 |
| 探测目录 | `POST /studio/providers/PV-1/probe`，正文 `{"expectedVersion":2}` | 读取 `probeId,expiresAt,items[].code,name,imported,capabilities`。按能力筛选，已导入项禁选，全选仅作用于可选项 |
| 批量导入 | `POST /studio/providers/PV-1/import`，正文 `{"expectedVersion":2,"probeId":"PB-1","codes":["chat-vision"]}` | 读 `items,skipped,catalogRevision`。按供应商和代码去重。批次过期重探，无法列举时手工登记 |
| 手工声明 | `POST /studio/models`，正文见下 | 读取服务分配的模型 ID 和版本。窗口以 token 整数传。显示单位 1 K 按 1024 换算 |
| 单模型验证 | `POST /studio/models/mdl-vision/probe`，正文 `{"version":1}` | 200 返回 `model,catalogRevision`。声明能力与实测取交集。目录再查 `GET /studio/targets`，失效目标显示原因 |
| 建 Agent 或 Bot | `POST /studio/profiles`，传 `kind,name,bio,glyph,harness,modelId,reasoningEffort?,enabled` | Agent 另设 `command,args,cwd,permission`，权限 `read / ask / workspace`。Bot 另设模板、项目和 `files / images / checks / preview / write`，写入还需文件权限和工程授权 |
| 试聊或停用 | 试聊打开预选目标的空草稿，发送时才进入 [§5](#studio)。停用用单项 PATCH | 本机默认对象、角色默认模型、本轮显式选择分开保存。被空间、任务或在途操作引用时显示 409 `RESOURCE_IN_USE` 的关联项 |

```json
{"providerId":"PV-1","code":"chat-vision","name":"图文排查","contextWindow":131072,"vision":true,"reasoning":true,"enabled":true}
```

### 8.3 Studio 提案 · 多模态与逐轮指标

无会话 ID 时先发 `POST /studio/conversations` 和 `{"projectIds":[]}`。用 [§3.4](#v5) 上传并保存已就绪的图片。向 `POST /studio/conversations/:id/inputs` 发下例，202 后按回执查实际模型、版本与推理强度。能力不兼容时保留图片和草稿，允许换目标或移除。

```json
{
  "expectedConversationRevision":0,
  "input":{
    "clientId":"img-1","body":"","projectIds":[],"route":"reply","attachmentIds":["ATT-PNG"],
    "target":{"kind":"engine","id":"eng-pi","version":2,"modelId":"mdl-vision"},
    "reasoningEffort":"medium"
  }
}
```

样例要求 `reply,directEngine,visionInput,turnReasoning` 已开，适配器和模型已验证对应能力。空正文仅允许带受支持就绪图片的 `reply`。离线页演示 JPEG、PNG、WebP 最多 4 张、每张 ≤8 MiB，真实上限取 HTTP、服务、目标和模型限制交集。服务复查文件签名、解码尺寸、字节和归属，按上传选择顺序交给模型。推理强度优先本轮，其次档案与模型默认值，固定强度省略字段。

例 `generation.usage` 如下。按同一生成 ID 计算上下文 `32768 / 131072 = 25%`、TPS `1000 × 120 / 3000 = 40`、缓存读取命中率 `8192 / 32768 = 25%`。耗时只计有效生成。未完成或缺可靠实测时 TPS、缓存率显示 `—`。确认零命中才显示 `0%`。上下文估算标注 `estimate`。分母缺失或为 0 时显示 `—`。

```json
{"inputTokens":32768,"outputTokens":120,"cachedInputTokens":8192,"generationMs":3000,"contextWindow":131072,"source":"provider"}
```

<a id="workflow"></a>

## 9. Studio 提案 · AI 编排、人工门与定时任务

### 9.1 从目标创建运行，或编辑定义后手动派发

打开 `#orchestration`，或在新会话选择“AI 编排”、输入 `/orchestrate`。先核对目标、来源会话、空间版本、参与仓、执行者和审批方式。此处用独立的 `CNV-W`，该会话已绑定 `SP-1`。没有 ID 的草稿先建空会话。选“只生成计划”令 `execute=false`，审批前的计划预览可编辑。下例选“生成并执行”，服务通过检查后在同一运行里继续。

`POST /studio/workflow-plans`

```json
{
  "conversationId":"CNV-W","goal":"追踪重复退款，核对订单和支付两端并汇总风险",
  "spaceId":"SP-1","spaceVersion":2,
  "scope":{"mode":"selected","projectIds":["PRJ-O","PRJ-P"]},
  "workers":{"mode":"auto"},"approval":"before_summary","execute":true
}
```

202 返回 `{"runId":"WF-R1","revision":1,"state":"planning"}`，输入框上方立刻显示这次运行。按 `runId` 跟踪，切页后从待办、发起会话或后台任务回到同一进度。`scope.mode` 可选 `auto / conversation / all / selected`，执行者 `workers.mode` 可选 `auto / agent / bot / target`，指定对象时传版本化 `target`。`approval` 可选 `auto / before_summary / none`。审批设置只控制编排流转，项目写入仍需 [§7.2](#delivery) 的授权。

- 只生成时进入 `planned`，派发计数为零。手动定义可用 `POST /studio/workflows`，传 `name,owner,spaceId,projectIds,steps`，每步明确 `id,title,owner,projectId,output,dependsOn,gate`。编辑用单项 PATCH 和 `expectedVersion`。服务检查非空步骤、依赖、无环、负责人和范围。图非法返回 422 `WORKFLOW_GRAPH_INVALID`，无人可执行返回 422 `TARGET_SCOPE_MISMATCH`。在途定义锁定。
- 编辑后派发用 `POST /studio/workflows/:wid/runs`，正文 `{"expectedVersion":3,"conversationId":"CNV-W"}`。202 返回 `runId,revision,state,steps`。每次完整重跑新建运行，冻结定义版本、来源会话和空间快照。单步重试仍在原运行内。

### 9.2 追踪并行、答复、重试与审批

本例依赖为“追踪请求 → ORDERS 与 PAY 并行回放 → 审批 → 汇总”。规划中即可读 `GET /studio/workflow-runs/WF-R1`。收到 `studio.run.updated` 后按更高修订重取详情。详细事件通过 `GET /studio/workflow-runs/WF-R1/events?after=14` 续读 `items,nextAfter`。此处 `seq` 只在运行内排序。

```json
{
  "items":[{
    "seq":15,"runId":"WF-R1","revision":7,"kind":"handoff","stepId":"PAY","attemptId":"P1",
    "time":"2026-12-23T14:10:00.000Z","text":"PAY 已接收定位步骤的请求号"
  }],
  "nextAfter":15
}
```

每步按 `stepId + attemptId` 展示输入、消息、工具、结果和错误。领取时复制上游当前成功尝试的 `stepId,attemptId,projectIds,outputId,digest,text`，后继汇总须能追溯两条分支。审批门将原输入与批准意见一起转交。Bot 执行自动步骤须具备对应仓和上游来源仓的权限，并具备 `files,checks`。权限变化则暂停并提示调整。

每次控制都 `POST /studio/workflow-runs/WF-R1/actions`，回读 `runId,revision,state`。以下修订号仅为示例，逐项使用确认时的版本。发生 409 `VERSION_CONFLICT / ATTEMPT_STALE` 时重新读取运行与步骤，提示对象已改变。

| 场景 | 正文 | 必须观察到的结果 |
| --- | --- | --- |
| PAY 在 `waiting_reply` 追问 | `{"revision":8,"action":"message","stepId":"PAY","attemptId":"P1","message":"只用模拟网关"}` | 继续原 P1。运行中补充也记入该次尝试 |
| PAY 超时，点“发送并重试” | `{"revision":10,"action":"retry","stepId":"PAY","attemptId":"P1","message":"沿用原请求号，记录两次响应"}` | 只创建 P2。保留 P1 失败和 ORDERS 已通过结果。P1 迟到输出只进历史 |
| 人工门 `waiting_decision` | `{"revision":14,"action":"approve","stepId":"gate","attemptId":"A1","reason":"同意按现有证据出简报"}` | 批准才放行汇总。改用 `reject` 终止本次运行并保存已完成输出 |
| 暂停与恢复 | `{"revision":9,"action":"pause"}`，恢复时取新版本传 `resume` | 暂缓规划和后续派发，记录在途结果。继续前重查权限、版本与已交接输入 |
| 停止运行 | `{"revision":12,"action":"stop","reason":"重新确认范围"}` | 阻止后继并请求中断在途工作，收到结算后更新终态。仅影响所选运行 |

**汇总到原会话。** 完成后按运行保存的 `conversationId` 打开原草稿，把目标、空间、项目、每步负责人、结论与来源追加到正文。保留原目标和引用。只读会话阻止回填，重新发送前复核来源与范围。点“收起”只改变本机进度条。手动编排允许将结果填到当前草稿。实际发送仍走 [§5](#studio)。[编排接口](docs/design/MATRIX_STUDIO_API.md#studio-workflows)

### 9.3 定时、预检和运行历史

在 `#automations` 创建任务，要求 `automations=true`。`POST /studio/automations` 的示例如下。本例假设 Bot 能读取所选仓并获检查权限。

```json
{
  "name":"工作日回归简报","owner":{"kind":"bot","id":"bot-release","version":2},
  "spaceId":"SP-1","projectIds":["PRJ-O"],"instruction":"汇总最近一次订单回归的失败用例",
  "schedule":"weekdays","at":"09:30","timeZone":"Asia/Shanghai","enabled":true,"timeout":60,"reuse":true
}
```

201 读 `item.id,version,nextRunAt,lastRunAt`。频率可选 `weekdays / daily / weekly / hourly / manual`，周计划另带 `weekday`。按 IANA 时区计算 UTC 触发时刻，手动或停用时 `nextRunAt=null`。服务以 `automationId + scheduledAt` 去重，重启核对租约，执行前重查定义、空间、目标版本、项目与权限。

| 动作 | 预期结果与排查 |
| --- | --- |
| 手动试跑 | `POST /studio/automations/AU-1/runs` 传 `{"expectedVersion":1,"dryRun":true}`，202 读 `runId,state`。重跑再带 `previousRunId`。两者跳过预检，仅生成预览记录。离线稿会写入模拟会话 |
| 计划触发 | 配置的 `precheck` 映射受管检查，超时 1–3600 秒。未配置或退出码 0 继续。非零或超时为 `skipped_precheck`，打开树失败为 `failed`。两者新增会话、轮次均为零 |
| 复用 | `reuse=true` 时核对上次记录和原会话当前收件人、项目列表，并确认同空间、可用且空闲。任一不符另建会话 |
| 核对结果 | `GET /studio/automations/AU-1/runs` 列表，追加 `/:runId` 读详情。展示 `trigger,definitionVersion,state,precheckResult,conversationId,turnId,reused,error`。按实际轮次跳转，保留原失败记录 |

<a id="tools"></a>

## 10. 工具停靠区、Skill 与 MCP

### 10.1 现有 V5 能读到的内容

用 `GET /runs/:runId/events?afterEventId=…` 读事件，`GET /runs/:runId/logs?offset=0&limit=200` 读 `lines,nextOffset`，按行续取。旧 Run 日志与 V5 尝试的诊断输出覆盖不同，缺记录时明确显示不可用。`GET /runs/:runId/diff` 实时计算 `diffFiles`，历史补丁取当时的变更条目和交付证据。`GET /artifacts/:artifactId` 读预览，同路径追加 `/download` 取字节。V5 归属的工程操作经会话动作提交。[运行路由](backend/src/routes/runs.ts) · [产物路由](backend/src/routes/artifacts.ts)

现有绝对路径 `POST /mcp` 是本机 Relay 对外提供的 JSON-RPC 2.0 服务，`npm run mcp` 启动 stdio 转发器。工作台连接外部服务器、发现工具、逐项授权和使用工具结果采用 §10.4 的客户端提案。[入站 MCP](backend/src/mcp/http.ts) · [stdio](backend/src/mcp/stdio.ts)

### 10.2 Studio 提案 · 操作项目、终端、SSH、Git 与浏览器

从 `/run`、`/tools` 或档案“操作项目”进入。选本轮范围内一个仓，核对执行者、目标版本、分支、工作树与操作权限。下表相对路径接在 `/studio/conversations/:id` 下，带 `/studio/` 的全局目录单列。工具按主体和 `scope={conversationId,spaceId,projectId,worktreeId}` 隔离。回放只读。客户端按会话恢复停靠页，句柄失效时提示新建。

回放时禁用所有项目操作。实时会话已签收、当前意图非 `auto` 或 Agent 只读时，仅可查看改动 `changes` 和读文件 `read`，仍须具备相应权限。测试 `test`、启动预览 `preview`、修改 `edit` 和撤销 `undo` 均需 `auto`、可操作的会话及对应的目标、项目和工具权限。[离线稿判定](docs/design/matrix-studio.html#L11493)

客户端发请求前和确认时重查当前意图，切换模式后将旧预览作废。后端按可核验的会话状态、目标版本、项目范围、工具权限和计划授权重新校验。现有提案的请求体未携带意图，服务端如何绑定并核验当前模式待定。

`POST /studio/conversations/CNV-W/project-actions` 打开修改预览。示例假设当前意图为 `auto`，配置文件已在计划授权范围中。

```json
{
  "scope":{"conversationId":"CNV-W","spaceId":"SP-1","projectId":"PRJ-O","worktreeId":"WT-O"},
  "actor":{"kind":"agent","id":"ag-zy","version":2},"action":"edit",
  "expectedHead":"9fdd011000000000000000000000000000000000","path":"src/store.config.ts",
  "change":{"key":"ordersTitle","value":"订单中心"}
}
```

先读 `actionId,state=pending,revision,patchHash,indexDigest,diff`。用户确认后 `POST /project-actions/:actionId/confirm` 传 `revision,patchHash,indexDigest,authorizationId`。修改和撤销 `undo` 均检查行内未提交评论、文件、暂存状态、授权和写锁。冲突返回 409，重新预览。回执以 `actionId` 进入原时间线，展示 `actor,scope,branch,state,summary,toolId`。

| 工具入口 | 请求与回执 | 断线、并发与证据处理 |
| --- | --- | --- |
| `#terminal` | `POST /terminals` 传 `scope,shell,hostId?,cols,rows`，保存 `terminalId,state,seq`。`POST /terminals/:tid/actions` 传 `seq,action,data?,cols?,rows?` | 每个窗格独立输入和历史。`GET /terminals/:tid?after=…` 补输出。输入交接结果不明时先核对，禁止自动重放命令 |
| `#ssh` | 全局 `/studio/ssh-hosts` 保存主机。`POST /studio/ssh-hosts/:hid/test` 传 `expectedVersion`。确认指纹后 `POST /ssh-connections` 传 `scope,hostId,expectedVersion,fingerprint` | 指纹变化时阻断。转发用 `POST /ssh-connections/:cid/forwards` 和 `localPort,remotePort`，本机只绑定回环地址。连接关闭时释放转发，保留已有输出 |
| `#git` | `GET /git/status`、`/git/diff`、`/git/history` 读目标树。`POST /git/actions` 带 `scope,action,expectedHead,indexDigest`，按需带 `paths,patchHash,hunkIds,branch,message` | 选择文件或块后重查补丁摘要，只提交暂存内容。`GET /git/compare` 核对基准与头提交差集，差集有变化时重算 PR 预览并保留手改文案 |
| `#browser` | `POST /browsers` 传 `scope,url`，保存 `browserId,pageRevision`。`POST /browsers/:bid/actions` 带 `pageRevision,action` 和所需的 `selector,comment,url` | 按来源限制导航。页面变化要求重选元素。`GET /browsers/:bid/records` 按 `pageRevision,kind,after` 补 Console 和 Network 的脱敏记录 |

全局 `studio.tool.updated` 仅通知 `conversationId,toolId,state,revision`。用户选定片段后 `POST /tool-excerpts` 传 `scope,toolId,revision,selection`。回执 `excerptId,revision,preview` 生成可移除的引用标签。发送时只传 `{"kind":"tool-excerpt","excerptId":"EX-1","revision":1}`。后端按原会话、作用域和修订重新取脱敏摘录。PTY 二进制通道、选区编码等清单未固定的细节待定。[工具接口](docs/design/MATRIX_STUDIO_API.md#studio-tools)

### 10.3 Studio 提案 · 技能安装和绑定

从左栏技能库或 `/skills` 进入。以 `GET /studio/skills` 按当前会话、目标、项目、搜索条件和游标读 `available,reason`。安装、导入和启用属于配置操作。选择技能后插入可编辑文字，发送才冻结版本。

1. `GET /studio/skills/discover` 列出批准目录中的候选。点安装用 `POST /studio/skills/install` 传 `candidateId,digest`。文件已变化时重新发现。
2. 导入 ≤64 KiB 的 `.md`，`POST /studio/skills/validate` 传 `source,fileName` 或表单 `key,name,description,body`。预览确认后 `POST /studio/skills` 保存。命令名匹配 `^[a-z][a-z0-9-]{0,47}$`。重复命令 409 `SKILL_KEY_CONFLICT`，无效字段 400。保留源码和额外元数据。
3. 选中后发言带 `"skillBindings":[{"id":"SK-1","key":"api-contract","version":2}]`。内置 `skill` 仅接受 `plan / review / test / trace`。删除命令同步移除绑定。发送时验证 ID、命令、版本、启用、项目和目标，失效报 409 `SKILL_CHANGED`，保留原文供重选。

### 10.4 Studio 提案 · 外部 MCP 与撤权

| 步骤 | 接口 | 状态核对 |
| --- | --- | --- |
| 添加服务器 | `POST /studio/mcp-servers`，传 `name,transport,enabled` 和范围。`stdio` 使用受管 `command,args`，`http` 使用获准 `url`，按需传 `credentialRef` | 默认零授权，保存后再探测。凭据只按引用取用 |
| 探测与同步 | `POST /studio/mcp-servers/MC-1/probe` 和 `/sync` 分别传当前 `expectedVersion` | 完成 `initialize` 与 `tools/list` 后读取 `connectionRevision,toolsRevision,tools[].name,inputSchema,allowed`。凭据缺失 422 `MCP_CREDENTIAL_MISSING`，连接失败 502 `MCP_UNREACHABLE` |
| 逐项授权 | `PATCH /studio/mcp-servers/MC-1`，正文 `{"expectedVersion":2,"toolsRevision":4,"allowed":["docs_lookup"]}` | 回读新版本，参数模式变化重新授权。连接身份变化则推进连接修订并清空旧授权 |
| 试用 | `POST /studio/conversations/CNV-W/mcp-calls`，下方为示例请求 | 核对工具名、入参、目标和项目。202 读 `callId,state`。追加 `/:callId` GET 详情。超时且状态不明记 `unknown`，禁止自动重发 |
| 引用 | `POST /studio/conversations/CNV-W/mcp-calls/:callId/excerpts`，传 `revision,selection` | 回执复用 `tool-excerpt`。改参数后清空旧预览。只有显式选择的结果才进入草稿 |

```json
{
  "serverId":"MC-1","expectedVersion":3,"toolsRevision":4,
  "tool":"docs_lookup","arguments":{"query":"退款重试"},
  "target":{"kind":"agent","id":"ag-qh","version":3},"projectIds":["PRJ-P"]
}
```

**撤权复测。** 调用后、引用后、排队后分别用最新 `expectedVersion,toolsRevision` 和 `allowed:[]` 撤权。服务在试用、接收结果、摘录、发送、出队、交接和重生成时复核授权和连接修订。新调用返回 403 `MCP_TOOL_FORBIDDEN`，旧引用返回 409 `STALE_REFERENCE`。阻断未完成的交接，保留已发生记录，提示移除引用或重新授权后重选。更换连接后即使工具同名，也要重新调用并引用。[技能和外部 MCP](docs/design/MATRIX_STUDIO_API.md#studio-library)

<a id="owners"></a>

## 11. 前端组件和后端模块分工

现有文件是复用入口。表中的 Studio 增量按提案拆任务，各功能先用 [§12](#acceptance) 同一组 ID 验证。协议细节查 [API 分册](docs/design/MATRIX_STUDIO_API.md)，进程、存储与恢复查 [架构分册](docs/design/MATRIX_STUDIO_ARCHITECTURE.md)。

| 工作面 | 前端入口与责任 | 后端入口与责任 | 联调交点 |
| --- | --- | --- | --- |
| 客户端外壳 | [路由](frontend/src/state/stationRoute.ts)、[桌面桥](frontend/src/desktop.ts) 管理页签、偏好、焦点、回放入口 | [服务入口](backend/src/app.ts)、[Tauri](src-tauri/src/lib.rs) 处理本机启动、认证和资源访问 | 深链可直达，重启后从投影恢复运行 |
| HTTP 与事件 | [api.ts](frontend/src/api.ts)、[types.ts](frontend/src/types.ts) 统一解包、键、上传、SSE、能力握手和目录 | [系统路由](backend/src/routes/system.ts)、[会话路由](backend/src/routes/conversations.ts)、[事件总线](backend/src/events.ts) 与[共享类型](backend/src/types/work-conversation.ts) | 错误码、事件名、序号、版本在两端一致 |
| 首页、会话与输入 | [ConversationPage](frontend/src/features/conversations/ConversationPage.tsx) 的 ConversationHome、ConversationWorkspace、ConversationComposer、InputQueueStrip、RunControlBar 与[输入逻辑](frontend/src/features/conversations/model.ts) | [会话服务](backend/src/work-conversation/service.ts) 管创建、派发、核对及控制。[日志存储](backend/src/work-conversation/store.ts) 管时间线。新增 Studio 入口按目标桥接 | 确认前保留草稿，回执和事件竞速只合并一次 |
| 附件和 Diff | [AttachmentChip 与 ChangeDiffView](frontend/src/features/conversations/ConversationAttachments.tsx) 管上传、选区和预览 | [附件路由](backend/src/routes/attachments.ts)、[输入组装](backend/src/work-conversation/prompt-attachments.ts)、[运行读取](backend/src/runs/reader.ts) 按来源核验 | 旧引用提示重新选行，失败重传限单文件 |
| 协作与交付 | [CollaborationWorkspace](frontend/src/features/conversations/CollaborationWorkspace.tsx)、[协作投影适配](frontend/src/features/conversations/collabModel.ts)、[DeliveryCard](frontend/src/features/conversations/ConversationActions.tsx) | [门禁](backend/src/work-conversation/collaboration-model.ts)、[快照](backend/src/work-conversation/collaboration-store.ts)、[尝试账本](backend/src/runs/attempt-ledger.ts) | 星图、蜂群、列表与通信指向相同成员、契约和尝试。签收重核报告与门禁 |
| 引擎、角色和模型 | 现有配置读写外新增供应商、目标目录、试聊、指标和模型冲突提示 | [引擎配置](backend/src/engine-config.ts)、[能力探测](backend/src/harnesses/probe.ts)、[角色服务](backend/src/agent-service.ts)，新增版本化目录及普通生成适配器 | 实测能力决定可用项，历史和在途保留原配置 |
| 空间、编排、定时与工具 | 新增空间树、步骤和尝试详情、定时运行历史、技能库、工具句柄与结果引用 | [空间服务](backend/src/space-service.ts)、[资料交换](backend/src/space-exchange.ts) 承接现有部分。提案补调度、工具进程和外部 MCP 客户端 | 以来源会话与项目核对每次交接。撤权后阻止继续调用 |

### 11.1 客户端状态与快捷键

- 页签键从 `localDraftId` 原位切换为 `conversationId`。关闭页签保留草稿，前进后退和重开按 ID 找回。侧栏折叠时保留图标入口。`Ctrl+K` 快速切换，`Ctrl+N` 新会话，`Ctrl+I` 待处理，`Ctrl+B` 和 `Ctrl+Alt+B` 切换两侧栏，macOS 使用对应 ⌘ 和 ⌥。切回会话时按当前窗口请求代次恢复选中节点、工具和阅读位置。
- 当前 V5 草稿键为 `relay.v5.draft.<id 或 home>`，兼容文本与协作 JSON。Studio 拟用 `relay.studio.draft.v1.<id 或 localDraftId>`，保存目标版本、模型、项目、空间、意图、时机、引用、技能版本、附件 ID 和待确认请求。未上传的 File 仅在内存。重启要求重新选择，配额失败保留内存并提示。
- 输入法合成期间跳过快捷键。建议层打开时方向键导航、Tab 或 Enter 选中、Esc 关闭并还焦。普通 Enter 发送，Shift+Enter 换行。`@` 人员表示提及。选择节点追问引起改发时先确认，取消保留原文、引用、目标和光标。`/plan` 和 `/test` 填入模板，实际授权及运行另经显式操作。[键盘与命令](docs/design/MATRIX_STUDIO_BACKEND.md#frontend) · [布局](docs/design/MATRIX_STUDIO_STYLE.md#layout)
- **离线稿** 在输入框按 Ctrl+Enter 或 ⌘+Enter 时调用同一个发送函数。普通聊天、图文等分支可能直接完成普通发送，进入繁忙工程队列的输入才会继续检查能否插话。[键盘入口](docs/design/matrix-studio.html#L6737) · [发送分支](docs/design/matrix-studio.html#L6169)
- **客户端接入** 将 Ctrl+Enter 或 ⌘+Enter 专用于插话。先核对当前成员的活动尝试、原生插话能力、调度和上下文。无活动尝试、未核验或条件不符时拦截按键，保留草稿并提示原因，发送请求数为零。通过后只向核验过的 `targetAttemptId` 提交一次 `steer`。

<a id="acceptance"></a>

## 12. 开发顺序与联调验收

### 12.1 用同一组请求启动 mock

现有仓库提供 [V5 Fastify 测试助手](backend/test/helper.ts)、[PI](backend/test/fixtures/fake-pi.mjs)、[DSH](backend/test/fixtures/fake-dsh.mjs) 和[联调执行器](backend/test/fixtures/fake-joint.mjs)夹具。Studio mock 需要按提案实现，以下为配对顺序。接口沿用 `/api/v1` 与 [§2](#http) 外壳，浏览器测试可拦截对应路径并按请求键保存结果。第一个可复制的 Studio HTTP 客户端示例使用清单中的同协议 mock 地址。[Studio 联调脚本](docs/design/MATRIX_STUDIO_BACKEND.md#studio-smoke)

| 阶段 | 后端或 mock 先提供什么 | 前端同步接什么 | 通过条件 |
| --- | --- | --- | --- |
| P0 接口基线 | v29 路由、空库、含旧会话的测试库。握手分别返回 404、401 和 protocol 1 | 健康、认证、列表、能力、读写分流 | 旧会话可读写。误投旧队列次数为零。权限错误可恢复 |
| P0 普通问答 | `/studio/capabilities`、`/studio/targets`、创建、续发和回执。固定 `mdl-chat,ag-qh,bot-release,matrix` 及 §5 的目录版本 | 目标选择、空仓、生成、停止、引用和重连 | `CNV-18` 前三轮依次为 `T1/G1,T2/G2,T3/G3`。重复帧、响应丢失和重开后每轮仍只有一条当前答案 |
| P0 工程桥接 | 关联 `PRJ-O,PRJ-P`、绑定成员、回执 `INP-4`、队列状态与调查结果 | 附项目、改发、时机、队列和插话 | 变为 `team` 仍使用 `CNV-18`。切换编辑器目标后旧输入仍指向原成员，错仓插话被拒 |
| P0 设置与图片 | 目录探测、禁用、版本更新、图文和固定推理样例 | 模型导入、角色试聊、逐轮配置、纯图与指标 | 批量导入去重，旧版目标要求重选。实测、估算、缺失与零命中可区分 |
| P1 工程验收 | 依赖、计划范围、授权、失败重试、证据、交付与签收 | 方案、星图、蜂群、Diff、尝试、联调、签收与修订 | `S-O` 一次成功，`S-P` 首次超时再重试。旧报告失效，当前交付可按条件签收。继续修订创建新 Mission |
| P1 空间与任务 | 独立树、分支与资料交换，规划、并行和可控时钟 | 绑定、派生、审批、重试、汇总和定时运行历史 | 只生成时零派发，审批前零后继。汇总只进来源草稿。重启后同一计划时刻仅运行一次 |
| P1 / P2 工具与桌面 | 句柄、SSH 指纹、Git 摘要、页面修订、技能和 MCP 授权 | 停靠、分屏、引用、导入、撤权、快捷键和窗口恢复 | 工具结果可溯源，重连命令零重放。切树隔离，撤权后的新调用和旧引用均被拦截 |

### 12.2 每个场景都要复测的异常

| 场景 | 注入条件 | 对账证据 |
| --- | --- | --- |
| 重复请求与乱序 | 同键请求重复，先到 SSE 后到回执，切换页签后才返回旧页 | 按会话、请求键、`clientId`、条目版本核对。原会话单次落库，新草稿保留 |
| 历史与实时 | 补读超过一页、更新旧消息原位正文，选不完整快照，退出时断网 | 消息无漏项、无重复，历史只展示快照内的记录，恢复成功才解锁 |
| 权限、工作树与锁 | 两会话争用同仓，授权后改基线或扩大文件范围，排队后关闭 `scopedPlan` | Studio 验收要求互斥、旧授权失效、停止与核对仍可用。检查实际工作树、尝试记录和拒绝原因 |
| 交付与恢复 | 过期计划摘要、旧签收报告、联调未结束、待清理尝试 | 后端拒绝动作，前端显示当前证据与阻断原因。双写仓用独立 Runner 验证必需联调 |
| 联调门禁 | 同一单写仓先关闭再开启强制联调。另测双写仓和可选联调失败、过期 | 可选时单个有效写仓可启动，强制后单仓受阻。排队和执行中均禁签收。必需联调通过才解除该阻断，可选失败或过期只提示，按 `deliveryGate.blockers` 核对其余门禁 |
| 项目操作 | 回放、已签收、只读 Agent、非 `auto` 意图及修改预览后切换意图 | 回放零项目操作，其余受限场景只开放获准的 `changes / read`。切换意图后旧预览无法确认，写入次数为零 |
| 插话快捷键 | 在普通聊天、无活动尝试、能力未核验及 DSH 不支持时按 Ctrl+Enter 或 ⌘+Enter，再换到已核验的 PI 尝试 | 客户端受限场景零发送，保留正文、附件和引用。PI 正例仅有一个指向当前尝试的 `steer` 请求。离线稿按 §11.1 单独记录 |
| 编排与定时 | 失败步骤重试后旧输出迟到，审批退回，预检超时，原会话已换目标 | 只接受当前尝试。退回后零后续派发。预检失败零新轮次。目标不匹配新建会话 |
| 工具与桌面 | MCP 撤权、占用端口、Git 选块变化、页面跳转、输入法确认、窗口收窄 | 旧结果不可再交接，冲突后重读。输入法确认零误发，焦点能回到触发点 |

### 12.3 现有测试入口与上线证据

| 口径 | 执行与记录 |
| --- | --- |
| 现有 | 根目录 `npm run test:v5` 覆盖指定后端会话、协作、协调测试及前端单测。`npm test` 执行默认全套测试、前端类型检查和 lint。`npm run typecheck` 另核验两端类型。构建用 `npm run build`，按浏览器脚本要求运行 `npm run test:v5-ui`、`npm run test:v5-collab-ui`、`npm run test:v5-m4-ui`。[脚本](package.json) · [浏览器入口](tests/e2e/v5-conversation-ui.mjs) |
| 离线稿 | Playwright 打开本地 HTML 和对应 hash，记录交互前后、按钮状态、焦点、溢出与恢复。完整场景见 [产品分册](docs/design/MATRIX_STUDIO_PRODUCT.md) 与[视觉验收](docs/design/MATRIX_STUDIO_STYLE.md#acceptance) |
| 提案 | 增加上述 mock 与实现后的端到端用例。记录能力快照、请求键、原始状态码、对象版本、SSE 游标、实际投递次数、工作树与交付证据。协议歧义以[后端清单 §6](docs/design/MATRIX_STUDIO_BACKEND.md#studio) 为准 |
| 客户端 | 复核 Web 和 Tauri 的快捷键、缩放、读屏、重启和窗口焦点。Windows 便携版按构建要求执行 `npm run test:desktop-portable`。[桌面构建](docs/DESKTOP_BUILD.md) |

数据库扩展先留存一致的 v29 快照、附件与证据，测试空库和升级库。升级后校验 `PRAGMA foreign_key_check`、`PRAGMA integrity_check` 和关键表计数。旧会话继续用现有协议，显式迁移前核对在途尝试、待决、接管与恢复状态。回退优先关闭开关并保留可读服务。回到旧二进制时先另存升级后数据，再恢复升级前的数据库及对应文件。[迁移与回退](docs/design/MATRIX_STUDIO_ARCHITECTURE.md#migration)

**待定项** 包括首个供应商及适配能力、文件隔离执行器、可复用的受管测试环境、外部工具传输细节和证据保留期。实现前用固定 mock 区分契约测试、离线交互和真实引擎结果，按场景记录通过范围。[待确认默认值](docs/design/MATRIX_STUDIO_BACKEND.md#acceptance)
