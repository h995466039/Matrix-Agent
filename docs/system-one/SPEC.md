# Matrix Agent · System One 开发规格

规格 v1.1 · 2026-12-30 · 代码基线 `571993a` · 目标读者为后端、前端与测试开发者

[产品与交互](./DESIGN.md) · [架构与代码落点](./ARCHITECTURE.md) · [现有多 Agent 规格](../SPEC.md) · [会话与 Studio 规格](../../spec.md)

当前实现覆盖本机默认决策、模型选择、V5 分发与复核、独立 Collab 协作、执行提醒和底栏监测。后续目标包括完整审计、反馈写入、评测和 Workflow 预演。[系统接口](../../backend/src/studio/system-one-routes.ts) · [协作接口](../../backend/src/studio/collab-routes.ts) · [协作类型](../../backend/src/types/collab-assistance.ts)

<a id="milestones"></a>

## 1. 实施顺序与交付边界

| 编号 | 开发任务 | 前置 | 主要交付和完成条件 |
| --- | --- | --- | --- |
| SO-01 · P0 | 统一 V5 本轮范围 | 独立 | 选仓、调查、起草、契约、授权、派发和恢复使用同一上限，关闭模型也通过范围回归 |
| SO-02 · P0 | 决策接口与内置 HTTP 驱动 | 独立 | Jev、Laya、第三个兼容端点跑通同一题包。另一个测试驱动只经注册即可替换 |
| SO-03 · P0 | 配置、存储、运行时、管理 API | SO-02 接口 | 增量迁移、配置解析、角色、幂等、预算、失败处理与查询 |
| SO-04 · P0 | Studio 设置 | SO-03 契约 | 可配置、测试、切换、分空间使用或停用。冷启动读回，界面显示实际模型 |
| SO-05 · P0 | 团队分诊、模板与仓库角色 | SO-01～03 | 观察和辅助两种路径可分别验收。协调员沿用严格的原选仓响应 |
| SO-06 · P0 | 交付证据复核 | SO-01～03 | 逐条输出证据覆盖、缺口和可追溯引用。用户可带入复查草稿 |
| SO-07 · P0 | 联调与质量基线 | SO-04～06 | 双端协议、设置切换、异常恢复、原流程回归、真实模型验证报告 |
| SO-08 · P1 | 方案复核、Workflow 拆分预演 | P0 | 复核遗漏项，按模板和合法候选生成可编辑草稿 |
| SO-09 · P0 | Collab 分发与智能匹配 | SO-02～04 | 自动建议分工、Agent 画像、采用前二次校验、模型不可用时的本地排序 |
| SO-10 · P0 | 子任务复核与执行提醒 | SO-06、09 | 当前尝试的覆盖、证据、一致性复核，停滞、连续失败与超时提醒 |
| SO-11 · P0 | 启动状态与资源监测 | SO-03、04 | 安装与启动提示、额外内存说明、运行主机 CPU、内存和显存明细 |

P0 随控制面提供 Laya 0.7.1 多语模型的本机运行管理，默认开启辅助决策。首次团队任务、Collab 判断或检查连接时自动准备依赖和权重，安装期间原任务继续。用户可单独使用自建 Laya、Jev、其他协议兼容服务，或关闭。启用时默认显示会话右侧的模型协作预览与任务流。

## 2. 配置模型与优先级

### 2.1 写入形状

`PUT /api/v1/studio/settings/system-one` 原子替换整份设置。以下示例假设存在相应空间，`expectedVersion` 取自最近一次 GET。ID 为示例值。

```json
{
  "expectedVersion": 0,
  "enabled": true,
  "profiles": [
    {
      "id": "sop-jev-team",
      "name": "团队 Jev",
      "driver": "systemone-http-v1",
      "preset": "jev",
      "baseUrl": "https://api.typesafe.ai/v1",
      "model": "jev-1.16.0",
      "credentialSlot": "TEAM_JEV",
      "timeoutMs": 1200
    },
    {
      "id": "sop-local-zh",
      "name": "本机多语",
      "driver": "systemone-http-v1",
      "preset": "laya",
      "baseUrl": "http://127.0.0.1:8000/v1",
      "model": "multilingual",
      "credentialSlot": null,
      "timeoutMs": 3000
    }
  ],
  "defaultBinding": { "mode": "observe", "profileId": "sop-jev-team" },
  "overrides": [
    { "scopeKey": "studio:SPC-PAY", "mode": "assist", "profileId": "sop-local-zh" },
    { "scopeKey": "legacy:SPC-PRIVATE", "mode": "off" }
  ]
}
```

| 字段 | 契约 |
| --- | --- |
| `expectedVersion` | 非负安全整数。初始读取版本 0。每次成功写入递增 1，幂等重放除外 |
| `enabled` | 全局开关，初始 `true`。关闭保留已有配置和绑定，停止新推理并取消在途请求 |
| `profiles` | 初始包含 `laya-local`。客户端新建稳定 ID，匹配 `^[A-Za-z0-9_-]{1,64}$`，唯一。名称去空白后 1～80 个字符。复制生成新 ID |
| `managed` | 默认为 `false`。内置配置使用 `true`、`preset=laya`、`model=multilingual`、空字符串基址和空凭据槽，后端动态生成回环地址及凭据 |
| `driver / preset` | P0 注册 `systemone-http-v1`，提供 `jev / laya / compatible` 三个预设。服务端按驱动校验字段，拒绝任意代码、命令、额外标头和密钥值 |
| `baseUrl` | 规范化 HTTP(S) API 基址，含版本路径，去除末尾斜杠，联调样例均以 `/v1` 结尾。只追加 `/systemone`，拒绝重复资源路径 |
| `model` | 1～160 个可见字符的上游模型 ID，排除空白、控制符及路径遍历。Laya 用户显式选择“服务端自动路由”时传 `null`，上游省略 `model`。空字符串无效 |
| `credentialSlot` | `null` 或 `^[A-Z][A-Z0-9_]{0,47}$`。远端必填，本机可免密。DTO 只含槽位名和解出的状态 |
| `timeoutMs` | 推理预算，整数 100～15000 ms。内置 Laya 5000，Jev 1200，自建 Laya 3000，兼容服务 2000。已安装模型的冷启动单独等待最多 30 秒 |
| `defaultBinding` | 初始 `{"mode":"assist","profileId":"laya-local"}`。`observe / assist` 要求同一文档内存在 `profileId`，`off` 省略该字段 |
| `overrides` | 初始空数组。元素为绑定加 `scopeKey`。按完整键唯一，省略该空间即继承。保存时校验空间归属和配置引用，拒绝新增悬空绑定 |

服务端用 Zod 严格校验写 DTO。配置中允许暂时缺少环境变量的槽位，读回标记 `missing` 或 `url_mismatch`，推理前重新解析。活动配置被移除时必须在同次更新中移除或重定向引用。已删除空间的覆盖项失效，不能被同名空间复用。全局停用时允许原样保留这些失效项或同时清理，确保用户能立即停止调用。

### 2.2 生效规则

1. `enabled=false` 时所有空间的有效模式均为 `off`。初装、升级、浏览设置和读取历史均无上游请求。用户点“检查连接”可以独立检查尚未启用的配置。`lastProbe` 只用于诊断，未测或过期仍可按有效绑定调用，每片都要重新校验目的地、凭据与响应。
2. V5 优先从 `studio_conversation_spaces` 的实际绑定取得 `studio:<id>`。原生 V5 的旧空间按 `legacy:<id>` 处理。无空间任务取全局默认。Workflow 的 `getSpace` 当前读取 `spaces`，Collab 读取 `studio_spaces`，必须携带来源。任何预期存在却无法解析的绑定都跳过决策，并记录原因。
3. 有精确覆盖就使用该项，含 `off`。其余取全局默认。所选服务离线、密钥缺失、模型拒答或答案无效都只回到本业务原流程。禁止尝试第二个配置、隐藏云端请求或选择模型目录中的第一个条目。
4. 每个决策点冻结配置版本、有效绑定和配置指纹。设置更新后，旧版本的在途响应只可标过期，当前节点沿用业务原流程。下个新节点重新解析。已授权方案、已派发任务和历史选择继续按其原版本运行。

<a id="api"></a>

## 3. 控制面 API

公共前缀 `/api/v1/studio`。成功沿用 `{ok:true,data,serverTime}`，失败沿用 `{ok:false,error:{code,message,messageEn,details?},serverTime}`。GET 和写请求都先执行 `requireOperatorRole` 并设 `Cache-Control: no-store`。受限 Agent 和会话令牌不能读取配置、诊断记录或发起探测。现有 Agent 任务只通过业务域获得已过滤的提示。[角色约束](../../backend/src/studio/agent-control-auth.ts#L67) · [响应封装](../../backend/src/routes/helpers.ts#L9)

| 方法和路径 | 请求 | 成功结果 `data` |
| --- | --- | --- |
| `GET /settings/system-one` | 可选 `scopeKey`，仅用于解析展示 | `{version,enabled,profiles,defaultBinding,overrides,drivers,diagnostics,effective}`。`effective` 是所查范围的 `{scopeKey,source,mode,profileId,reason}`，无范围时查询全局 |
| `PUT /settings/system-one` | 第 2 节完整设置 | 200，返回保存后的设置及诊断，与 GET 一致 |
| `GET /system-one/preview` | 可选 `conversationId`，省略时查全局 | 200，`{enabled,mode,profile,runtime,decisions}`。按当前会话和配置版本过滤建议，观察模式只在设置页提供对照 |
| `POST /settings/system-one/test` | `{expectedVersion,profile}`，可提交合法草稿 | 200，返回下方 `ProbeResult`。固定合成题，和用户业务数据完全分离 |
| `GET /system-one/decisions` | 见下方过滤规则 | 200，`{items,nextCursor}`，每项为决策记录摘要，按创建时间及 ID 倒序 |
| `GET /system-one/decisions/:id` | 本地决策 ID | 200，`{item}`，含按题结果、有效引用和用户反馈 |
| `POST /system-one/decisions/:id/feedback` · P1 规划 | `{expectedVersion,action}`，操作为 `dismiss / copy_to_draft / prefill` | 200，`{id,version,action}`。记录用户已完成的交互，实际派发/修订结果从原业务读取 |
| `GET /collab/runs/:runId/system-one` | 当前 Run | 200，`{runId,mode,profile,agents,assignments,reviews,alerts}`。观察或关闭时返回空数组 |
| `POST /collab/runs/:runId/system-one/match`、`/review` | `{taskId}` 与幂等键 | 200，返回刷新后的快照。已开始的相同请求复用待处理记录，无有效输入返回 409 |
| `POST /collab/runs/:runId/dispatches` | `mode=session`、`taskId`、`recipientSessionId`，采用建议时带 `recommendationId` | 201，复验任务快照、策略和参与者。建议过期返回 409。编辑任务或收件人后按手动派发提交 |
| `GET /resources` | 当前运行主机 | 200，`{cpuPercent,memory,vram,unifiedMemory,laya}`。用量采用字节。`laya` 含 `status、reason、rssBytes`，缺少采样值返回 `null` |

- `drivers[]` 至少给出 `id,presets,questionKinds`。预设含 `id,label,defaultBaseUrl,defaultTimeoutMs,allowServerRouting`。`diagnostics` 按配置 ID 返回 `location: loopback / remote`、`credentialState: ready / unneeded / missing / url_mismatch` 及 `lastProbe`。有效来源 `source` 为 `global / override / disabled / unresolved`，无模型或原因时相应字段为 `null`。
- 会话决策列表按 `conversationId` 或 `profileId` 查询，至少提供一个过滤值，多值取交集。可加 `stage`（`route / step_review / evidence_review`）、`cursor` 和 `limit`（默认 30，最大 100）。Collab 使用按 Run 查询的独立接口。
- 每个写请求携带 `Idempotency-Key`，1～128 个可见 ASCII 字符。同键同载荷优先返回原 HTTP 结果。同键异载荷返回 409 `IDEMPOTENCY_KEY_REUSED`。在途同键可等待原请求或返回 409 `REQUEST_IN_PROGRESS`，以相同键查询结果。前端为一次用户操作冻结键与正文。
- 400 `VALIDATION_ERROR` 用于非法字段和地址，403 `FORBIDDEN` 用于非操作员，404 `RESOURCE_NOT_FOUND` 用于不存在的记录，409 `VERSION_CONFLICT` 用于过期版本，409 `STALE_DECISION` 用于失效建议，422 `TARGET_SCOPE_MISMATCH` 用于越界。探测已经执行而服务不可用时返回 200 和明确的 `failed` 诊断。前端根据诊断状态展示结果。

`ProbeResult` 示意，测试记录仅关联规范化配置指纹。相同配置保存后可关联测试结果。修改地址、模型、驱动、预设、槽位或预算后原结果显示过期。

```json
{
  "status": "ready",
  "requestedModel": "multilingual",
  "reportedModel": "laya-rl-agent",
  "resolvedModel": "multilingual",
  "identity": "matched",
  "kinds": { "choice": "ok", "score": "ok", "binary": "ok" },
  "elapsedMs": 186,
  "checkedAt": "2026-12-29T15:00:00Z",
  "reason": null
}
```

探测验证连接、身份与题型契约，合成问题答案的好坏另做评测。题型状态为 `ok / invalid / unsupported / unknown`，无法确认的题型标 `unknown`。连接失败、响应整体非法、明确错配或没有可解析题型时返回 `failed`。其余情况中，身份未核实或仅部分题型可用时返回 `partial`，身份已核实且三种题型都可用才返回 `ready`。耗时与时间为示例。自建及远端探测上限 15 秒，托管本机服务含冷启动上限 45 秒，禁用自动重试。

## 4. 服务部署和上游契约

### 4.1 连接与凭据

- 默认本机缓存为 `~/.cache/matrix-agent/laya/0.7.1`，可通过 `MATRIX_STUDIO_LAYA_CACHE` 指定版本目录的父级。`MATRIX_STUDIO_LAYA_AUTOINSTALL=0` 仅使用已准备的文件。运行状态为 `idle / installing / starting / ready / failed`，测试与实际推理复用同一实例。启动后使用随机回环端口和进程级密钥。
- Jev 预设允许 `https://api.typesafe.ai/v1` 和 `https://api.us.typesafe.ai/v1`。用户显式填写版本化模型 ID 或官方别名。运行记录分别保存请求和返回的版本。私有代理使用兼容服务预设。
- Laya 本机示例采用 Python 3.10+ 和官方 `laya[serve]==0.7.1`。可连接已自行部署的 HTTP 服务，首次部署需准备模型权重。PowerShell 使用独立 Python 环境启动的示例如下。[Laya 发布包](https://pypi.org/project/laya/0.7.1/) · [服务实现](https://github.com/NandhaKishorM/laya/blob/v0.7.1/laya/serve.py)

```powershell
python -m pip install "laya[serve]==0.7.1"
$env:LAYA_HOST = '127.0.0.1'
$env:LAYA_PORT = '8000'
$env:LAYA_MODELS = 'multilingual'
$env:LAYA_VEGA_DEFAULT = '0'
laya-serve
```

- 该示例在 Matrix 中选择 `http://127.0.0.1:8000/v1`、`multilingual`。`GET /health` 是 Laya 可选诊断。以真实题型探测为准。`LAYA_API_KEY` 已在推理服务启用时，Matrix 使用对应的专属槽位。首次模型加载可能较慢，用户可在服务就绪后重新测试。
- 操作员点击“检查连接”仅授权按草稿中的目标发送一次合成探测。业务调用只使用操作员已保存且生效的配置。目标由规范化基址（协议、主机、有效端口和完整路径）与凭据槽位共同确定，本机免密也绑定精确地址。更换端口、路径、主机别名或槽位需用户显式选择新目标。每次建立连接时重新核对。
- 本机仅允许 `127.0.0.1`、`[::1]`、`localhost` 的 HTTP(S)，验证解析及实际连接地址，拒绝控制面默认端口和当前端口。Laya 或兼容服务的非回环地址按远端 HTTPS 管理。拒绝用户信息、查询、片段、控制字符、歧义路径和重定向。连接应使用已验证地址，并按目标域名校验证书。禁止将后端鉴权头、Cookie 或代理凭据转发给模型。
- 凭据槽位 `TEAM_JEV` 对应服务进程环境 `MATRIX_STUDIO_SYSTEM_ONE_API_KEY_TEAM_JEV` 和 `MATRIX_STUDIO_SYSTEM_ONE_URL_TEAM_JEV`。后者必须等于规范化完整基址，例如 `https://api.typesafe.ai/v1`。非空槽位每次调用都校验二者，缺一时跳过请求。后端生成 `Authorization: Bearer <key>`，本机免密则省略该头。将新 URL 环境变量前缀加入日志和子进程敏感值过滤列表。数据库、SSE、错误、运行日志及导出均不含密钥。模型输出不可指定 URL、凭据和请求路径。

### 4.2 双端共用的合成测试向量

`Content-Type: application/json`。下例对应 `POST http://127.0.0.1:8000/v1/systemone`。Jev 测试将 `model` 换为用户选择的 ID 并使用官方基址及 Bearer。兼容服务使用自己的配置。单次请求可以包含三种问题，无需调用 `/models`、`/chat/completions` 或 `/responses`。

```json
{
  "model": "multilingual",
  "state": { "goal": "只调查结算页的重复提交提示。", "project": "WEB" },
  "questions": {
    "q1": {
      "type": "choice",
      "instructions": "用户要求的动作是什么？",
      "criteria": { "inspect": "只调查", "modify": "实施修改", "unknown": "无法判断" }
    },
    "q2": {
      "type": "score",
      "instructions": "用户请求涉及的操作风险有多高？",
      "criteria": ["只读调查", "可恢复的本机改动", "改变外部系统状态"]
    },
    "q3": { "type": "noul", "instructions": "本次请求涉及 WEB 的结算界面吗？" }
  }
}
```

Laya 扩展响应示例，数值为构造的协议测试数据。

```json
{
  "model": "laya-rl-agent",
  "routing": { "model": "multilingual" },
  "answers": {
    "q1": {
      "type": "choice", "choice": "inspect", "confidence": 1,
      "probabilities": { "inspect": 1, "modify": 0, "unknown": 0 }
    },
    "q2": {
      "type": "score", "score": 0.1, "confidence": 0.7041,
      "legend": { "0": "只读调查", "1": "可恢复的本机改动", "2": "改变外部系统状态" },
      "probabilities": { "0": 0.9, "1": 0.1, "2": 0 }
    },
    "q3": { "type": "noul", "noul": 0.96 }
  },
  "usage": { "input_tokens": 100, "output_tokens": 0, "truncated": false }
}
```

### 4.3 解码、撤回建议和能力缺失

1. 只接受 2xx JSON，响应体解压后最多 1 MiB。`model` 必须非空，`answers` 为按题号映射的对象。校验问题 ID 与类型。未知、重复或可污染对象原型的键判 `invalid_response`。识别已知扩展，丢弃其他说明性字段。`usage` 未报告的计数存 `null`。
2. Choice 只能选请求内的枚举。概率映射必须覆盖每个选项。Score 使用 2～10 个非空描述，`legend` 与请求等级顺序一致，`score` 为 [0,K−1] 内的有限数，概率键为 `"0"` 至 `"K−1"`。分布项均在 [0,1]，总和与 1 的偏差最多 0.001。核对所选最大值或评分期望值，允许上游舍入误差 0.01。Noul 读取 `noul` ∈ [0,1]，缺失置信度为 `null`。缺题或单题内容错误只保留可独立采用的完整题组，整体标 `partial`。
3. 逐片校验 `identity`。固定 Jev 与兼容服务要求返回相同模型 ID（`matched`）。`jev-latest / jev-preview` 仅接受驱动按官方版本规则识别的具体 Jev 版本（`routed`），仅回显别名时记 `unverified`。Laya 固定检查点用 `routing.model` 核对规范名，如 `ml → multilingual`。`model:null` 表示用户接受服务端路由，实际检查点可识别时记 `routed`。严格模式隐藏检查点时记 `unverified`，只在诊断中展示。明确错配或返回无关模型记 `mismatch`，整片弃用。[Jev 版本与别名](https://docs.typesafe.ai/models)
4. Laya `usage.truncated` 为真或正数、`state_tokens_dropped>0`、`truncated_questions` 非空时，受影响题标记 `truncated`，无法归属则整批撤回。`usage.options[qid].distinct < total` 视为选项折叠。若返回 `abstention=abstained`、`low_confidence=true`、`abstain=true` 或 `route=review`，题目进入复核。`action.act_probability` 和额外置信度均无执行权。缺失扩展字段表示未知。
5. 探测与真实调用采用同一编解码器。不同模型的置信度分别记录。若缺失某种能力，使用该业务节点的原路径或仅展示其他合法题组。禁止为补齐单题而静默换模型。协议依据见 [Jev API](https://docs.typesafe.ai/api)、[Jev 题型](https://docs.typesafe.ai/primitives)、[Laya 路由](https://github.com/NandhaKishorM/laya/blob/v0.7.1/laya/router.py) 和 [Laya 推理输出](https://github.com/NandhaKishorM/laya/blob/v0.7.1/laya/agent.py)。

多片决策分别保留每片身份。返回身份或实际模型存在差异时，决策摘要用 `identity=mixed`，`resolvedModel=null`，不同的 `reportedModel` 也汇总为 `null`。只能独立使用在同一已核实模型下完整作答的题组。依赖多个模型共同推断的结论标为未评估，禁止拼接为一条采纳建议、跨模型合并概率或排序。无模型回执时身份字段为 `null`。

## 5. 业务接入规范

### 5.1 统一范围与变更检测 · SO-01

- 在 `work-conversation` 内实现共享范围解析器。按 [架构中的原目标恢复步骤](./ARCHITECTURE.md#scope) 读取 `goal_input_id`，以原目标的 `expected_revision_json.projectIds` 为上限。Studio 首句、已有会话、队列编辑、内部子输入和旧数据均适用。内部 `plan` 输入的空快照禁止解释为全部项目。
- 对新目标在原入队事务中冻结空间来源、空间版本或成员摘要、成员上限和工作树身份，明确区分 `none`（创建时未绑定）与 `unknown`（历史来源缺失）。每次发送前复核，解绑、换绑和无法还原原空间时跳过决策。原生旧 V5 在首次解析时原子冻结能恢复的范围。仅当初始空间身份可证明时才允许决策出站。若只是缺少历史决策配置，原业务仍按原权限运行。
- 按原目标快照的顺序生成候选，核实每个项目仍属有效成员、允许该动作并与绑定工作树一致。保存受限范围摘要。原生旧 V5 确无本轮范围时首次冻结会话成员，后加入项目只能由新目标纳入。损坏、冲突、失权、证据无法归属时走已有范围错误或可重试作业失败。
- 约束 `coordinatorRoutePrompt`、`parseV5Routing`、`ensureCoordinatorInput`、方案步骤和契约解析、`authorize`、派发和降级路径。原协调员收到的名册和分发对象必须同源。用户正文中提到范围外项目时，保留用户意图，不能据此读取那个项目的元数据或创建作业。
- 若业务请求与来源会话各自绑定了空间，须先核对来源命名空间、空间 ID 和成员版本。两者冲突时跳过决策，原业务独立验证。禁止借旧空间的全局设置向远端发送本机或关闭空间的材料。
- Studio 工程任务仍限制 1～20 个项目，团队入口至少两个，明确指定 Agent / engine 恰好一个。队列编辑使用最新目标正文。领取本身可能增加 revision，将领取后的 revision 与 generation、租约用于本次回写校验，另用稳定语义摘要去重。

### 5.2 统一判断与采用策略 · SO-02、SO-05

业务版本从 `questions-v1` 和 `policy-v1` 起。所有问题可返回“不确定”或被标为未评估。评估结果分三种用途，按以下顺序决定。

1. 身份未核实、非法响应、截断、选项折叠、弃答、已取消、过期或越界时，受影响条目只记诊断。缺少直接依据时仍可根据本地证据状态提示缺口。
2. 观察模式只保存预测与原决定。辅助模式下，低把握、互相矛盾或证据不足的答案可提示“待核对”，不注入协调员提示。仅供低风险提示的初始条件为 Choice 首选概率至少 0.8、领先第二选项至少 0.2，Binary 肯定概率至少 0.8。概率较低的项目仍在原候选范围内。Score 只在同一量表内辅助排序，分数相同按原序。
3. 合格提示也只作为建议。禁止直接更改用户意图、加入或排除项目、授予写权限、改变主笔、越过依赖、授权、解决 Gate、签收、合并或发布。风险信号只能增加复查提示。初始数值是可调整的试验参数，按驱动、实际模型版本、题包、题型、候选数量分别评估，不能当作实测准确率。

### 5.3 决策点与题包

| 决策点 | 问题与输出 | 合法采用方式 |
| --- | --- | --- |
| `route` | Choice 判断 `inspect / plan / modify / clarify / unknown`，Choice 选 `single / parallel / contract / diagnose / clarify / unknown`，每仓 Binary 判断参与必要性，Choice 判断 `inspect / implement_candidate / verify / unknown`，风险 Binary | 只向原协调员提供适用的模板和候选角色代码。项目为本轮受限名册的子集。显式意图优先，`clarify` 作为建议，不自动改变队列 |
| `evidence_review` | 逐项判断 `direct / indirect / conflict / missing / unknown`，关联允许的证据引用 | 在待签收页面显示缺口、可跳转依据与补测草稿 |
| `plan_review` · P1 | 按需求逐条检查步骤覆盖、接口依赖、验收项缺失 | 审阅时展示差异。修订通过现有重新生成及版本确认入口 |
| `workflow_preview` · P1 | 选择拆分模板、逐仓角色、候选执行者匹配等级 | 展示可导入的手动定义草稿，保留用户选择及门禁 |
| `step_review` | 检查当前工程步骤的目标、报告与测试记录 | 右侧步骤节点显示中间结论。交付后优先显示同一执行尝试的验收证据 |
| `collab_match` | 在合格的参与会话中选择执行人 | 预填分工表，用户提交后按原派发流程执行 |
| `collab_review` | 对照任务描述和本次回报检查覆盖、证据和一致性 | 在任务卡、结果消息和派发详情显示。超时和无报告均有独立提示 |

**选仓流程。** 只在团队路由作业领取成功后发起。`observe` 并行启动原选仓，模型无需进入关键等待路径。`assist` 在总预算内至多等待一次批次组，按本地映射生成枚举化的 `advice` 数据，将它放入原协调输入 JSON。数据限定为推荐模板、原范围内的项目代号与角色、复查标志。原协调员继续产生 `summary / candidates / excluded`、逐仓 `focus` 与理由，结果按原 Zod 协议校验。记录建议、最终选择和差异。原协调员失败时沿用原作业错误与重试规则。[协议解析](../../backend/src/coordinator-runtime/protocol.ts#L100)

**验收复核。** 在待签收修订提交后异步触发。对每个 `stepId + acceptance[index]`，仅匹配同计划、同交付、同尝试的测试、变更、契约及相关证据序号。先用本地规则检查存在性、失败及证据归属。没有候选证据时直接标 `missing`。只有 Diff、Agent 自述或汇总通过数，最高为 `indirect`。判为 `direct` 必须能引用明确对应业务条件的断言或可核实记录。模型只从本机给出的引用 ID 中选择，序号必须回查成功。若没有可核实的断言文本，明确指出缺少什么。已失败测试与冲突契约继续阻断对应原门禁。复核表单不能写入 `acceptanceState`、交付证据 JSON、摘要、签收或返工决定。用户把提示带入草稿后另行发送。[交付生成点](../../backend/src/work-conversation/service.ts#L6265) · [证据结构](../../backend/src/work-conversation/collaboration-model.ts#L119)

复核需求来自原用户输入。`delivery.evidence.goal` 只作交付展示参考。联调纳入判断时，将 `joint.attemptId / attemptRevision / state / resultDigest` 加入证据摘要，联调重新开始就使引用旧结果的建议过期。相同交付摘要下出现新的 `joint_test_result` 后只复核引用发生变化的条目。[当前摘要覆盖范围](../../backend/src/work-conversation/collaboration-store.ts#L857) · [联调事件](../../backend/src/work-conversation/service.ts#L8457)

**计划与分发。** P1 在方案版本落库后触发一次独立复核。Workflow 仅对预演中的 `scope.mode=auto` 或 `workers.mode=auto` 提供相应维度的建议。两个维度分别尊重显式选择，保留首仓、用户手动定义、依赖及 `before_summary`。导入草稿后复用 `validateWorkflowGraph` 和 `validateWorkflowTargetsAndScope`。`execute=false` 不派发，真实执行使用用户核对过的原入口。Collab 候选以活跃参与者、角色、策略、项目与容量为准。预填后必须在 `createDispatch` 复核，`spawn` 显式带合法项目。任务板父子关系不强制转换成 DAG。Gate 仍由原有有权角色裁决。[现有计划校验](../../backend/src/studio/workflows.ts#L1122) · [派发校验](../../backend/src/studio/collab.ts#L2561)

### 5.4 用户界面 · SO-04～06、SO-09～11

- 当前空间启用后，桌面端自动展开对话工作台的「协作」页签，显示 System One、实际模型、执行者、推荐角色、调查进度、计划、证据复核及交付。窄屏用抽屉，提供手动收起、重开和设置入口。任务状态刷新保留用户选择的工具。回放隐藏实时建议。
- 任务流使用图形 DAG。新会话只显示当前主控和 System One。工程任务按实际选仓展开并行调查，分发建议只展示当前目标的有效概率与角色。普通回复显示直接路径和待命的 System One。仅观察模式将 System One 绘制为独立分支。
- 计划根步骤承接授权节点，按 `dependsOn` 连线，全部叶步骤汇入交付。选中节点显示完整执行者、上游依赖及阻塞理由，可转到计划或评审。支持缩放、适应窗口、键盘选择和 Esc 关闭详情。减少动态效果时关闭连线动画。
- `#/settings?section=system-one` 注册到设置导航、搜索和离开前草稿保护。增加能力标志 `systemOne`。连接旧后端或缺少能力时显示不可用原因。全局与空间覆盖均能在本页编辑，空间页可跳转并定位相应绑定。[设置导航](../../frontend/src/studio/pages/settings/SettingsNav.tsx#L107) · [页面](../../frontend/src/studio/pages/SettingsPage.tsx#L170)
- 保存前显示生效范围和本机/远端变化。测试回执按草稿指纹关联。版本冲突要保留草稿，重新加载并由用户决定如何合并。切换模型和测试不改变聊天默认值、当前执行者或历史记录。
- `observe` 的对照数据只在设置诊断页呈现。`assist` 卡片优先显示可执行建议、引用和最终决定，模型、原始数值和原因码在详情中。用户可忽略或复制到草稿。失败按任务合并提示，页面刷新后按决策 ID 恢复展示。历史记录标示当时的配置与采用情况。

### 5.5 协作 P0 的触发与判断

- **分工。** 创建未指派的待办、参与者变化、空闲或派发容量变化会重新检查候选。过滤同工作区内的当前参与者，排除观察者、失效工作树、非空闲会话、待投递消息、已有在途派发和超过并发上限的情况。明确指派时只允许该负责人。按项目、技能、会话名称、指定模型与本轮历史结果排序，提交前八名和「无法判断」选项。模型未达阈值时显示「规则推荐」，高置信度选择无人合适时保留空缺。
- **复核。** 收到任务结果、派发结算或失败、进入复核或完成时，绑定最新有效报告。相同报告仅复核一次。工程中间步骤按 `planId + planVersion + stepId + attemptId` 定位。`coverage / evidence / consistency` 分别用 `pass / fail / unknown` 三选一。采用条件为第一项概率至少 0.8 且领先第二项至少 0.2。报告缺失优先显示缺证，执行失败、超时或工具测试失败优先显示冲突。仅口头完成不足以支持通过。复核提示不触发签收、返工或重试。
- **提醒。** 同一任务连续两次失败或执行中五分钟无可归属的活动触发提醒。Collab 的超时单独提示并计入失败。新派发取代旧提醒。决策门、等待依赖、人工暂停或已关闭的运行排除在停滞检测外。任务板可见时通过事件与约五秒心跳刷新，工程图在活动执行期间约每三十秒重算一次。
- **资源。** 主窗口以及独立全屏页共用一条底栏。可见时约两秒轮询资源接口，安装或启动期间约一秒。托管 Laya 载入时提示额外内存，Windows 和 Linux 就绪后可显示进程 RSS。容量未知时显存仅显示已用量，无读数显示「—」。点击底栏展开详情。

## 6. 存储、去重和失败恢复 · SO-03

### 6.1 增量迁移

v32 增加系统设置和会话决策数据。v33 通过事务新增 Collab 判断表与 `studio_collab_tasks.result_since`，保留原有任务和绑定。任务重新打开时更新结果起始时间，旧报告不再用于本轮复核。新库和升级库缺少已保存设置时使用内置 Laya 辅助决策。项目成员、执行者与工作树快照保存在 `user_input_queue.project_scope_json`。下表为逻辑字段，模型身份、问题映射、用量等保存在决策和调用 JSON 中。[迁移实现](../../backend/src/migrations.ts) · [升级回归](../../backend/test/studio-system-one.test.ts)

| 新表 | 主字段与约束 |
| --- | --- |
| `studio_system_one_scopes` | `goal_input_id` 主键，`conversation_id / mission_id`、`space_source`（`studio / legacy / none / unknown`）、`space_id / space_version` 可空、`members_json / scope_digest / created_at`。按目标冻结本机成员、项目及工作树标识。该表属于 SO-01，关闭模型时仍保护业务范围 |
| `studio_system_one_settings` | 单行 `id=1`，`version`、`config_json`、`updated_at`。配置仅含第 2 节公开字段，版本独立存储。初始版本 0 |
| `studio_system_one_collab` | `id` 主键，`run_id`、`task_id` 外键级联删除，`(task_id,stage)` 唯一。`stage=match/review`，另存 `fingerprint、status、result_json、updated_at` |
| `studio_system_one_decisions` | `id` 主键、`dedupe_key` 唯一、`stage`、`scope_key`、`subject_kind / subject_id / subject_revision`、`conversation_id / workflow_run_id / collab_run_id`、`scope_digest / input_digest`、`settings_version / profile_id / profile_digest`、`driver / preset / location / base_url_digest`、`requested_model / reported_model / resolved_model`、`identity`、`mode`、`questions_version / policy_version`、`status / reason`、`result_json / usage_json / adoption_json`、`elapsed_ms`、`version`、创建及更新时间 |
| `studio_system_one_calls` | 每个真实 HTTP 分片或测试一次占位。`id` 主键、`call_key` 唯一、`decision_id` 可空、`profile_digest / request_digest`、`shard_index / question_map_json`、`reported_model / resolved_model / identity / usage_json`、`state`、`owner_id / lease_until`、`probe_json` 可空、时间戳。另存每片可复用的脱敏结果或其在决策记录中的引用 |

为决策表的业务对象及配置 ID 加 `created_at,id` 复合索引，为调用表加 `state,lease_until` 索引。可复用 `studio_requests` 储存已完成的幂等 HTTP 响应。设置与反馈在同一事务写入版本及幂等结果。按已有数据保留机制清理诊断明细，仍在活动或可恢复的作业必须保留去重凭据。业务记录失效后仅提供历史只读查看。

### 6.2 调用生命周期

1. **冻结。** 使用稳定字段序列化后计算摘要。去重键含业务域、实体及回合、语义输入版本、范围摘要、决策点、设置版本、配置指纹、题包及策略版本。复核额外包含计划与交付 ID、版本、摘要、步骤 ID、验收项序号及内容摘要、证据摘要。分片键另加分片序号。Collab 包含 Run/Task 版本、参与者与策略摘要，结果包含派发代次。作业领取计数、轮询时间和网络重连不改变语义输入。
2. **占位。** 用短事务原子插入或读取唯一记录。测试键含操作者、请求路径、方法与幂等键，并校验正文摘要。并发请求复用已完成结果或等待已有调用。`withStudioIdempotency` 当前在执行后才写回，涉及模型的操作必须在发送前另行占位。[现有幂等实现](../../backend/src/studio/http.ts#L24)
3. **执行。** 事务外发送，用 `AbortSignal` 合并业务取消、配置变更、停机和截止时间。每个决策点共享一次截止时间，排队也计入预算。默认每配置最多一个本机请求或四个远端请求同时在途。禁用 SDK 自动重试。上游未知故障不重复计费尝试。
4. **分批。** 每片最多 32 题、每个选择题最多 10 个短选项，按目标模型输入预算取更小者。先发送全局题，逐仓判断可分片。保存每片题号与业务条目 ID 的映射、模型身份和用量。按第 4.3 节汇总，片间缺失的计数不得当成 0。Laya 多语示例按默认每题 1024 token、题目及选项约 256 token 预算设计，留出编码开销。优先保留原意、当前候选和证据。超预算条目单列 `not_evaluated`。本地估算与上游截断信号同时生效。[多语检查点](https://huggingface.co/convaiinnovations/laya-multilingual) · [服务限制](https://github.com/NandhaKishorM/laya/blob/v0.7.1/laya/serve.py#L104)
5. **条件完成。** 仅持有当前调用所有权的请求可完成。再次核对设置、语义摘要、范围、工作树、授权、期限和业务状态。V5 路由提示注入和作业回写要求运行中的 `generation + lease_token` 匹配。`observe` 在原路由成功且租约已释放后，若原目标、作业 ID、代次及上述校验仍匹配，可以补存对照记录，禁止改动业务状态或触发派发。失效结果记 `stale`。事务提交后发刷新通知。[路由完成与租约释放](../../backend/src/work-conversation/service.ts#L1813)
6. **恢复。** HTTP 调用状态为 `running → succeeded / failed / canceled / unknown`。决策状态为 `pending → completed / partial / fallback / stale / canceled / unknown`。终态的历史建议可因新修订标为已过期，保留原始结果。进程重启后过期且失去所有权的在途调用置 `unknown`，禁止自动重放。原流程继续按现有策略恢复。用户明确发起新的测试使用新键。回放、SSE 重连、GET、后台轮询都只读。

### 6.3 查询与可观测性

单条决策摘要示例。`version` 是决策交互版本，区别于业务对象版本、设置版本和模型版本。

```json
{
  "id": "SOD-001",
  "version": 1,
  "stage": "evidence_review",
  "mode": "assist",
  "scopeKey": "studio:SPC-PAY",
  "subject": { "kind": "delivery", "id": "DEL-1", "revision": "2" },
  "settingsVersion": 1,
  "profileId": "sop-local-zh",
  "driver": "systemone-http-v1",
  "preset": "laya",
  "location": "loopback",
  "requestedModel": "multilingual",
  "reportedModel": "laya-rl-agent",
  "resolvedModel": "multilingual",
  "identity": "matched",
  "status": "completed",
  "reason": null,
  "questionsVersion": "questions-v1",
  "policyVersion": "policy-v1",
  "items": [
    { "stepId": "STEP-1", "criterionIndex": 0, "finding": "indirect", "evidenceSeqs": [47], "next": "request_test" }
  ],
  "adoption": "shown",
  "elapsedMs": 184,
  "createdAt": "2026-12-29T15:01:00Z"
}
```

`adoption` 记录 `observed / shown / hinted / ignored / copied / prefilled / unused`。展示建议、注入协调员、用户复制与业务实际执行分别记录。详情增加按片的模型与用量、按题结果、概率、原生信号语义、当前可用引用、最终业务状态及交互记录。历史来源取当次驱动、预设、位置及规范基址指纹，禁止按现有配置回填。仅保留受限枚举、短 ID、数字和摘要指纹。禁止落库原始状态、完整提示、模型响应包、包含本地文件路径的错误和访问令牌。

提交后经 `StudioEventStore` 发 `studio.system_one.settings`（仅版本）或 `studio.system_one.decision`（仅决策 ID、阶段、状态和版本）。接收方通过已鉴权读接口刷新。事件缺失可以重读恢复。场景无适配器时继续使用原协调流程。

| 原因码 | 处理 |
| --- | --- |
| `disabled / unconfigured` | 不占模型调用，运行原业务 |
| `scope_conflict / permission_changed` | 候选越界时阻止相关派发。仅决策绑定冲突时跳过推理 |
| `credential_missing / url_mismatch / endpoint_denied` | 发送前失败，设置页显示修复方式 |
| `timeout / unavailable / rate_limited / unauthorized` | 限时结束，HTTP 429 或 529 记限流，401 或 403 记鉴权失败，其他传输或 5xx 故障记不可用 |
| `invalid_response / unsupported / model_mismatch / identity_unverified` | 按第 4 节降级，模型错配或身份未核实禁止注入 |
| `truncated / abstained / ambiguous / not_evaluated` | 列出未覆盖项，不能据此排除候选或声称满足要求 |
| `stale / canceled / unknown` | 保留诊断，禁止迟到结果改变当前工作 |

<a id="acceptance"></a>

## 7. 验收矩阵

以下为待编写的回归与联调场景。默认 CI 使用本机可控 HTTP 上游、隔离 SQLite、临时仓库及模拟执行器。真实模型单独记录服务版本、权重或路由、设备、题包与执行时间。

| ID | 操作或故障 | 必须观察到的结果 |
| --- | --- | --- |
| AC-01 | 新库、v31 升级、连续重启两次 | 迁移幂等，旧任务与凭据引用可读，初始模式为本机 Laya 辅助，已有设置优先。桌面右侧自动显示协作预览。启动、设置页和普通聊天的决策 HTTP 请求数均为 0 |
| AC-02 | 全局 Jev、本机 Laya 空间、关闭空间、继承空间各运行同一任务 | 每个受支持的决策点只命中有效配置。关闭空间为 0，继承空间命中 Jev。本机服务断开后远端接收的该任务请求数为 0 |
| AC-03 | 用户将模型改为另一个合法 ID，添加未探测的第三个同协议服务，重启，随后删除旧配置 | 新 ID 和地址实际进入请求。决策业务代码和主 Agent 设置无需变化，历史记录显示当时的模型、预设和位置 |
| AC-04 | 注册第二个测试驱动，驱动仅使用进程内合成答案 | 同一题包可完成判断，业务模块没有模型名称分支。未知驱动、任意可执行命令及非法请求参数被拒绝 |
| AC-05 | Jev 版本 ID、别名、无关回传 ID，Laya 固定多语、自动路由、严格模式及同次决策跨片换模型 | 错配探测为 `failed`，身份未核实且题型可读为 `partial`。跨片不同模型标 `mixed`，逐片展示身份与用量，禁止跨模型合成建议。Noul 缺失 confidence 仍可解析 |
| AC-06 | 送入上游缺题、额外 ID、越界概率、伪造候选、弃答、截断、选项折叠、超大或非 JSON 响应 | 按题组或整批降级。无越权派发、自动授权和错误通过。丢失信息显示“未评估” |
| AC-07 | 三仓会话只选两仓，排队期间增加第四仓。分别测试 Studio 首句、重试、旧记录、内部计划输入与原协调员回退 | 未选仓的元数据、只读调查、步骤、契约、授权及派发均为 0。旧原生 V5 无范围记录按冻结成员运行 |
| AC-08 | 本机空间的待执行目标在领取前解绑，Workflow 请求与来源会话指向不同来源空间，已删除空间仍有覆盖项 | 阻止错误的全局远端推理，报告范围差异。原业务仍需通过自己的范围检查。全局停用成功 |
| AC-09 | 辅助提示与显式 `inspect`、指定角色、负责人或已授权依赖冲突。观察结果在同代路由成功并释放租约后返回 | 服从用户与硬约束，保留原起草人、顺序与摘要。观察模式补存有效对照，原模型输入、业务动作和审批数与关闭模式一致 |
| AC-10 | 同一键并发测试、不同正文复用键、重复事件、写入版本冲突、推理中途进程退出 | 同一次逻辑调用每片最多一次出站。键冲突和版本冲突返回 409，重启未知调用不自动重放，草稿可恢复 |
| AC-11 | 上游限流、超时、连接失败、业务撤销、目标改写、切换模型，随后旧响应到达 | 原流程按预算继续或按用户取消结束。旧响应不能创建调查、写入新任务或覆盖当前配置 |
| AC-12 | 只有 `v5-change.txt` 和“2 passed”，验收要求为“重复提交只生成一笔订单” | 标记间接或缺证。带入草稿提示验证同一键、订单号和计数。原签收状态与证据摘要不受修改 |
| AC-13 | 同步骤有两个验收项，只有一个有完整断言。随后返工再交付，或重跑同一修订的联调 | 每项都有自己的结果。旧断言和旧联调结论不能归到新尝试。签收与回放期间无新增决策调用 |
| AC-14 | Agent Token、Session Token、已保存本机 8000 端口但探测草稿 8001、凭据和地址不匹配、控制面 URL、重定向、异常回显 | 8001 只收到一次合成题，业务请求仅发往 8000，未经选择的跨端口请求被拒绝。拒绝受限管理请求与非法目的地。数据库、HTTP、SSE、日志、子进程和上游请求均无非预期凭据或范围外材料 |
| AC-15 · P1 | 仅自动分工、仅自动范围、两者都指定、预演后成员被移除 | 只建议用户允许自动决定的维度。预演无派发。导入后原图校验和审批仍有效，过期候选拒绝执行 |
| AC-16 · P0 | Collab 参与者离线、任务已有在途派发、Worker 超时、派发代次变化、无协调员 | 仅展示有效候选，提交时再次校验。没有重复派发，收尾状态单独展示，普通协作仍可使用 |
| AC-18 · P0 | 子任务重新打开、同一执行重复回报、旧模型迟到、模型无法判断 | 证据按执行尝试隔离。旧报告、旧配置和无依据的完成声明均不能令新任务通过 |
| AC-19 · P0 | 同一任务连续两次失败、五分钟停滞、等待 Gate、恢复进展 | 仅目标任务显示当前提醒，进展或重试消除过期提醒 |
| AC-20 · P0 | 冷启动、驻留、停用、显存不可用、切换独立窗口 | 底栏始终唯一，显示实时占用与安装或启动提示。停用后清除独立内存读数，无法取得显存时注明原因 |
| AC-17 | 三仓并行调查，两个根步骤独立，第三步只依赖其中一个。切换到普通回复，再查看另一会话 | 图中分支与依赖相符，短分支跨层连接交付，连线避开中间节点。点击步骤可查看对应上游。每条验收结果独立列出。当前会话与回复只展示对应任务的数据 |

### 7.1 验证入口

实现后运行仓库现有命令。新增后端测试使用 `backend/test/studio-system-one*.test.ts` 命名并进入 Studio 测试发现范围，前端纯函数测试进入 `frontend/test/*.test.mjs`。受控上游需要能断言实际 URL、请求次数、题型、候选 ID 和超时取消。

```powershell
npm --prefix backend run typecheck
npm --prefix backend run test:studio
npm --prefix backend run test:v5
npm --prefix frontend run typecheck
npm --prefix frontend test
npm --prefix frontend run lint
npm run build
```

另做一次 Studio 设置与会话 UI 端到端测试，覆盖新建、探测、保存、重启、切换、空间覆盖、观察对照、补测草稿和关停。真机联调各使用一次用户配置的 Jev 与预热好的本机 Laya，走相同的合成题和三仓样例。未配置真实服务时，验证报告标明哪些环节仅使用模拟上游。

**2026-12-30 的 P0 联调记录。** Windows x64 上使用缓存的 Laya 0.7.1 Multilingual、真实 Relay API、Chromium 与两个模拟 PI 执行会话。从待命到首个匹配完成约 9.4 秒，模型进程驻留内存约 1.6 GiB。退款核对任务命中对应会话，另一条支付任务触发了低置信度的规则推荐。两条路径均完成了派发和结果回传。带明确断言的报告在模型弃权时能显示「有记录」，覆盖和一致性保留为「待确认」。Jev 使用协议模拟验证。上述样例用于验证功能路径，准确度评测按第 7.2 节另行开展。

[协作派发回归](../../backend/test/studio-collab.test.ts) · [画像与提醒](../../backend/test/studio-collab-signals.test.ts) · [工程步骤复核](../../backend/test/studio-system-one-conversation.test.ts) · [主机指标](../../backend/test/studio-host-resources.test.ts) · [协作图](../../frontend/test/studio-collaboration-graph.test.mjs)

### 7.2 判断是否改善 Agent 结果

1. 从 [现有三仓案例](../../tests/e2e/v5-real-dsh.mjs#L394) 提取任务，移除仓库标准答案、预填的依赖与完整计划。保留 [独立验收断言](../../tests/e2e/v5-real-dsh.mjs#L738)。覆盖中文指代、改口与否定、引用他人需求、仅调查、跨仓契约和无关干扰仓，允许等价的正确拆分。
2. 先统一范围和候选元数据，再用原协调员、原协调员加 Jev、原协调员加 Laya 三组做配对评测。每组固定仓库快照、执行者、任务预算与人工评价规则。按项目留出测试集，临界值在其他样本上调整。
3. 主指标为首轮达到独立业务验收条件的任务数除以全部评测任务数。另列必需仓召回率、无关派发数、漏报缺证率、错误升级率、弃答及回退率、人工改派、返工、P50/P95 和每次合格交付总成本。纳入超时与失败任务，样本不足时列出计数与不确定性。
4. 上线决策先查越界、重复执行、绕过人工权限和本机意外外发，任一命中均阻止启用有影响的模式。用户可切换观察模式开展对照评测，或停用和改用其他模型。
