# Matrix Agent · System One 架构设计

设计稿 v1 · 2026-12-29 · MatrixRelay `571993a` · SQLite 基线 v31

[产品设计](./DESIGN.md) · [开发规格](./SPEC.md) · [项目架构](../ARCHITECTURE.md)

## 1. 系统边界

业务层只表达“判断什么、依据哪些事实、允许哪些结果”。配置层决定服务、模型和模式。协议适配器负责把它翻译成上游请求并验证返回值。每个业务域持有自己的状态机和副作用，System One 只能返回有限的建议。

```mermaid
flowchart TB
    UI[Studio 设置与任务视图] --> API[本地 Fastify API]
    API --> CFG[配置与绑定]
    API --> READ[决策只读查询]
    V5[V5 团队协调与交付] --> SCOPE[业务域生成受限快照]
    WF[Workflow 预演] --> SCOPE
    COL[Collab 任务与结果] --> SCOPE
    SCOPE --> SERVICE[System One 决策服务]
    CFG --> SERVICE
    SERVICE --> POLICY[题目生成与采用策略]
    SERVICE --> REG[协议适配器注册表]
    REG --> HTTP[System One HTTP v1]
    REG -.-> OTHER[其他协议适配器]
    HTTP --> JEV[用户选择的 Jev]
    HTTP --> LAYA[用户部署的 Laya]
    HTTP --> LOCAL[内置 Laya 多语模型]
    HTTP --> CUSTOM[兼容服务]
    SERVICE --> STORE[(SQLite 设置与决策记录)]
    STORE --> READ
    SERVICE --> HINT[校验后的建议]
    HINT --> OWNER[原协调员或用户]
    OWNER --> CHECK[原调度器复核范围与权限]
```

每次判断只解析一个有效配置、调用一个目标。内置和自建 Laya 复用 HTTP 驱动。前端、CLI、MCP 和 Agent 会话均通过原有控制面访问业务，凭据和推理连接由后端持有。

### 1.1 代码落点

| 建议位置 | 责任与复用 |
| --- | --- |
| `backend/src/types/system-one.ts` | 共享的配置、状态、建议、诊断和 HTTP DTO。沿用现有类型导出入口 |
| `backend/src/system-one/service.ts` | 解析绑定、预算、取消、幂等占位、验证结果、记录决策。业务依赖窄接口 |
| `backend/src/system-one/adapter.ts`、`config.ts` | 注册表、HTTP v1 编解码、各预设的身份与扩展字段解释、网络与凭据约束 |
| `backend/src/system-one/laya-runtime.ts` | 自动准备版本化私有环境、校验文件、启动和关闭本机推理服务 |
| `backend/src/system-one/collab-advisor.ts`、`collab-signals.ts` | 订阅任务和成员事件，复查派发资格，计算画像与执行提醒，提供任务板快照 |
| `backend/src/system-one/task-quality.ts` | 共享工程计划步骤与 Collab 子任务的三项复核规则和问题 |
| `backend/src/studio/host-resources.ts` | 按需采样运行主机，合并多窗口请求，合成资源状态 |
| `backend/src/system-one/policy.ts` | 纯函数，按场景生成问题、映射本地候选、计算复核提示，维护题包与策略版本 |
| `backend/src/system-one/store.ts` | 设置 CAS、调用占位、完成与过期、查询及保留策略。SQL 集中于此 |
| `backend/src/work-conversation/` | 从原目标恢复范围，构造只读快照，复核任务版本和建议的使用时机 |
| `backend/src/studio/system-one-routes.ts` | 设置、测试、记录和受限业务操作。用 `routes/index.ts` 注册，在 `app.ts` 装配 |
| `frontend/src/studio/` | 设置项、状态、建议和证据链接。通过现有请求封装调用后端 |

按场景拆分文件可随实现规模调整。依赖方向保持为业务域调用决策服务，适配器只依赖协议和受限传输接口。服务拿不到 Agent Token、执行工具、写锁、审批器或 Git 工作树。校验业务状态的代码留在所属域。[控制面装配](../../backend/src/app.ts) · [路由清单](../../backend/src/routes/index.ts) · [现有类型](../../backend/src/types/studio.ts)

<a id="providers"></a>

## 2. 模型可替换的关键契约

### 2.1 分离四个概念

| 概念 | 示例 | 变更方式 |
| --- | --- | --- |
| 协议驱动 `driver` | `systemone-http-v1` | 新协议在后端注册驱动，运行统一契约测试 |
| 连接预设 `preset` | `jev`、`laya`、`compatible` | 提供地址初值、身份识别及扩展字段解析，业务层禁止按预设分支 |
| 配置 `profile` | 本机多语、云端固定版本、团队网关 | 用户保存基址、模型选择、凭据名称与响应预算，一个驱动允许多份配置 |
| 使用绑定 `binding` | 全局观察、支付空间本机辅助、某个空间关闭 | 用户在全局或指定空间选择模式和配置 ID |

使用统一的 `SystemOneAdapter`。云端和本机共享 HTTP 编解码器。允许通过第三方网关接入新模型，也允许未来添加嵌入式推理、进程服务或其他协议驱动。注册表由受信任的后端代码创建，配置中没有脚本、模块路径或任意执行命令。

```ts
type Question =
  | { kind: 'choice'; prompt: string; options: Record<string, string> }
  | { kind: 'score'; prompt: string; levels: string[] }
  | { kind: 'binary'; prompt: string }

type Answer =
  | { kind: 'choice'; value: string; probabilities: Record<string, number> }
  | { kind: 'score'; value: number; probabilities: number[] }
  | { kind: 'binary'; probabilityYes: number }

type Signal = {
  confidence: number | null
  confidenceKind: 'jev' | 'normalized_entropy' | 'provider' | 'unknown'
  answerConfidence?: number
  jevConfidence?: number
  abstained: boolean | null
  truncated: boolean | null
  collapsedOptions: boolean | null
}

type QuestionResult =
  | { status: 'answered'; answer: Answer; signal: Signal }
  | { status: 'abstained' | 'invalid' | 'not_evaluated'; reason: string; signal: Signal }

type DecisionBatch = {
  state: Record<string, unknown>
  questions: Record<string, Question>
}

type BatchResult = {
  reportedModel: string
  resolvedModel: string | null
  identity: 'matched' | 'routed' | 'unverified' | 'mismatch'
  answers: Record<string, QuestionResult>
  usage: { inputTokens: number | null; outputTokens: number | null }
}

interface SystemOneAdapter {
  readonly driver: string
  probe(signal: AbortSignal): Promise<ProbeResult>
  evaluate(batch: DecisionBatch, signal: AbortSignal): Promise<BatchResult>
}
```

上面是进程内接口草图。`ProbeResult` 对应 [SPEC 的测试响应](./SPEC.md#api)。工厂按已校验的配置构造一次调用所需的适配器，把传输目的地和凭据限定在该次调用内。`BatchResult` 与业务建议分离。工作流只接收本地枚举、候选 ID、证据引用和状态码。

一个 `BatchResult` 对应一个请求分片。决策服务快照保存当次驱动、预设、本机或远端标记、规范基址指纹及请求的模型。每片独立记录题号映射、实际模型、身份校验结果和用量。若别名解析或服务端路由使各片返回的身份或实际模型不同，决策层标记 `mixed`，仅采纳由同一已核实模型完整回答的独立题组。历史记录从快照读取，配置改名、换址或删除后仍可追溯。

### 2.2 HTTP v1 与模型差异

| 项目 | Jev | Laya HTTP 0.7.1 | 自定义兼容服务 |
| --- | --- | --- | --- |
| 请求 | `POST /v1/systemone`，Bearer | 同一路径，本机可免密或启用 Bearer | 实现同一请求响应子集 |
| 选择模型 | 版本 ID 或显式选择的别名 | `multilingual` 等检查点、已注册名称，或用户显式选择服务端路由 | 用户填写服务识别的模型 ID |
| 模型识别 | 固定 ID 核对根字段 `model`，别名需解析为受支持的具体 Jev 版本 | 优先读 `routing.model`，根 `model` 可能只是 `laya-rl-agent` | 保存返回 ID，核对与所请求 ID 的一致性 |
| 置信度 | Choice 和 Score 由分布计算，Noul 只有概率 | 原生 `confidence` 与 Jev 定义不同，可能带 `x_jev_confidence`、`answer_confidence` | 语义按未知供应商信号处理 |
| 额外信号 | 以受支持的响应契约为准 | 关注弃答、截断和选项折叠。严格兼容模式可能移除这些信息 | 声明过的字段按相应契约读取，其余丢弃 |

内部 `binary` 编码为 `noul`，读取 `noul` 作为肯定概率。`choice` 用稳定选项 ID 和描述。`score` 用有序描述数组，返回 0 到 K−1 的期望等级，跨量表比较时可除以 K−1。每个问题的含义写进指令，问题 ID 只用于映射。多选仓库按仓分别提问。共享状态中的问题独立计算，依赖上游答案的判断放到下一业务节点。

中文示例在 Laya 上固定使用 `multilingual`。`LAYA_MODELS` 控制预加载，实际请求还要传 `model`。严格模式可能隐藏检查点与截断报告，无法识别时明确显示“实际模型未核实”。已知拒答、截断、模型错配优先于数值评分。置信度按实际模型与题型单独校准。Laya 的 Choice 和 Score 标记 `normalized_entropy`，Noul 可选的置信度标记 `provider`，存在时单独保留 `answer_confidence` 和 `x_jev_confidence`。[Jev 请求](https://docs.typesafe.ai/api) · [置信度](https://docs.typesafe.ai/confidence) · [Laya HTTP](https://github.com/NandhaKishorM/laya/blob/v0.7.1/laya/serve.py) · [Laya 路由](https://github.com/NandhaKishorM/laya/blob/v0.7.1/laya/router.py)

### 2.3 用户更换模型的成本

- **同协议换模型**　编辑配置的模型 ID 或添加新配置再切换绑定。正常保存后下一决策点生效。先前测试的能力与校准数据按配置指纹隔离。
- **同协议换服务**　选择兼容服务，指定基址与凭据。使用三类合成题验证契约，业务代码沿用同一决策接口。
- **新增协议**　在注册表增加配置校验、探测、转换和故障映射，实现 `SystemOneAdapter`，通过共享契约测试。前端从后端描述读取可用驱动与预设。业务域、决策记录和采用策略继续使用领域类型。

现有 `resolveProviderAccess` 只接受 OpenAI 两种协议。`resolveStudioModel` 选择最新目录版本，`fetchProviderModels` 依赖模型列表。决策服务复用地址校验、HTTP 限制、日志和错误封装等通用逻辑，另建上述协议适配器。[现有供应商运行时](../../backend/src/studio/provider-runtime.ts#L259)

### 2.4 默认运行时与对话工作台

默认配置 `laya-local` 由 `LayaRuntime` 管理。首次有判断请求时，在用户缓存中准备独立 Python 环境和已校验的多语权重。安装期间，原任务正常推进。进程内复用同一个启动请求，多个控制面进程使用缓存目录内的 SQLite 写锁串行准备依赖。运行时以 CPU 推理，绑定随机回环端口，每次启动生成新的 Bearer 凭据。停用托管模型或退出应用时结束服务，父进程意外退出时通过标准输入管道关闭子进程。

Studio 通过 `GET /api/v1/studio/system-one/preview` 解析当前会话的有效绑定、模型状态及建议。`CollaborationTab` 按目标输入与交付版本关联既有协调、步骤和交付投影。设置和决策通过 `studio.system_one.*` 事件触发刷新，安装、启动和待处理判断期间补充短轮询。只读刷新复用已有结果。[运行时](../../backend/src/system-one/laya-runtime.ts) · [预览接口](../../backend/src/studio/system-one-routes.ts) · [协作面板](../../frontend/src/studio/bench/CollaborationTab.tsx)

`collaborationGraph` 将会话投影转换为带父节点 ID 的任务流。分发建议按 `goalInputId` 关联，`coordinator_route` 记录本轮协调员的引擎和模型。调查分支来自 `coordinator.selected`，执行引擎按当前任务的 `attemptId + projectId` 解析。计划须属于当前协调任务，交付匹配计划 ID 和版本，复核匹配交付 ID 和修订号。观察模式下，分发节点直接连接主控。[投影转换](../../frontend/src/studio/bench/collaborationGraph.ts)

`flowLayout` 按 `dependsOn` 做拓扑分层，计划节点连接根步骤，叶步骤汇入交付。旧版省略依赖字段的步骤沿用同仓串行顺序。跨层边沿画布外侧绕行。节点按钮与 SVG 箭头共用同一套坐标和缩放，侧栏调整尺寸时由 `ResizeObserver` 触发重新布局。[图布局](../../frontend/src/studio/bench/flowLayout.ts) · [布局回归测试](../../frontend/test/studio-flow-layout.test.mjs)

### 2.5 协作任务的生命周期

`CollabAdvisor` 在业务事件提交后重新读取当前任务，在决策前后校验工作区、配置、候选、任务与派发代次。匹配输入只包含脱敏目标、任务与最多八位合格成员的短编号和能力摘要。后端将模型选择映射回真实会话。用户在派发表单中确认后，`createDispatch` 校验 `recommendationId`、任务、收件人与容量，按当前派发代次和任务版本更新负责人。[协作服务](../../backend/src/studio/collab.ts) · [分工和复核](../../backend/src/system-one/collab-advisor.ts)

`studio_system_one_collab` 保存每个任务的最新分工与复核。语义快照相同的重复事件复用结果，显式复查可生成新的 ID。过期响应只能清除自己占用的待处理记录。后台复核按模型配置排队，冷启动和推理分别计时。同一任务的新派发和重新打开后的报告边界使旧证据失效。重启时未收到回复的记录标为 `unknown`，等待用户决定是否重试。

V5 的中间步骤在执行状态提交后触发 `step_review`。关联计划版本、步骤及本次尝试，重新校验原始目标、授权摘要和项目范围。生成交付的最后一步复用 `evidence_review`。图中的步骤优先显示同一版交付、同一尝试的验收结论。Collab 使用派发与结果消息，任务板按房间监听事件并在可见时刷新。执行提醒从当前记录计算，等待计时期间无需调用模型。[步骤证据](../../backend/src/work-conversation/evidence-review.ts) · [协作事件](../../frontend/src/studio/collab/AssistanceProvider.tsx)

### 2.6 主机监测

`GET /api/v1/studio/resources` 仅向操作员返回运行主机的采样值与托管 Laya 状态。每个进程合并进行中的采样，短时复用快照。CPU 读取所有逻辑核心相邻样本的忙时差，内存取总量减空闲量。显存优先读取 NVIDIA 驱动数据，在 Windows 使用 WDDM 专用内存计数器回退，在 Linux 使用 DRM 数据回退。统一内存平台单独标识。缺少读数时返回 `null`。

托管模型的 Python 子进程在 Windows、Linux 上定期上报驻留字节数，进程退出后清空。前端可见时约两秒刷新一次，安装和启动中缩短至一秒。采样和展开明细都不会唤醒模型。[主机采样](../../backend/src/studio/host-resources.ts) · [状态栏](../../frontend/src/studio/shell/HostResources.tsx)

<a id="scope"></a>

## 3. 快照、权限和上下文

**全局开关 → 精确空间覆盖 → 全局默认**。空间键使用 `studio:<id>` 或 `legacy:<id>`，继承表示省略覆盖，显式关闭优先。无空间的受支持任务读全局默认。已绑定的空间无法解析、已删除或引用失效时跳过推理。业务根据实体关系确定空间来源，禁止仅凭 ID 跨两张表查找替代项。绑定解析和项目范围校验是两项独立检查。

V5 入队时冻结空间来源和成员上限。Studio 会话查 `studio_conversation_spaces`，Workflow 当前查 `spaces`，Collab 查 `studio_spaces`。解绑会清除会话现有绑定，发送前必须对照原目标快照。若工作流和来源会话的绑定冲突，跳过推理。旧记录中无法证明最初空间身份时同样处理。[解绑](../../backend/src/studio/spaces.ts#L1259) · [Workflow 空间](../../backend/src/studio/workflows.ts#L1088) · [Collab 空间](../../backend/src/studio/collab.ts#L783)

### 3.1 V5 本轮范围

1. 从 `conversation_coordinator_states.goal_input_id` 取原目标。内部调查和计划输入可经 `jobs.input_id → state_id` 或 `plan_input_id` 回溯。核对会话、Mission 和当前回合。单仓直接任务从所属用户输入恢复。
2. 读取 `user_input_queue.expected_revision_json.projectIds`。若已有匹配的 `studio_turns` 和 `studio_turn_projects`，按同一会话和输入复核。首先提交队列，随后写 Studio Turn，两者存在时间差。内部子输入上可能只有 `{}`。
3. 旧 Studio 记录仅在字段缺失且能从对应轮次的完整项目快照恢复时使用该快照。显式空集合、损坏、冲突、项目已失效或来源不明均按范围错误处理。经确认没有本轮范围的原生旧 V5 目标，沿用其会话成员语义，首次解析后冻结成员上限。
4. 以冻结范围、当前有效成员和动作权限的交集构造候选。已移除或失权的显式项目交回原业务处理，不静默扩大或缩小请求。派发前重查成员身份、目标版本、工作树绑定和权限。
5. 同一解析器覆盖 System One、原协调员、`parseV5Routing`、调查和方案作业、计划步骤及契约校验、授权、重试与实际派发。范围规则在 System One 关闭和故障时同样生效。

[Studio 入队](../../backend/src/studio/service.ts#L1294) · [内部作业](../../backend/src/work-conversation/service.ts#L2040) · [原目标约束](../design/MATRIX_STUDIO_BACKEND.md#L1297) · [授权快照](../../backend/src/work-conversation/service.ts#L9788)

### 3.2 最小上下文

| 决策点 | 发送的材料 | 仅留在本机的映射 |
| --- | --- | --- |
| `route` | 脱敏目标、显式意图、当前候选项目的短代号、职责、已知域内接口关系 | 项目 ID、负责人、工作树、权限和会话绑定 |
| `plan_review` | 需求片段、候选步骤的目标、读写类别、依赖和验收条件 | 计划 ID、版本、摘要、契约校验值 |
| `evidence_review` | 一条验收条件、同修订的相关断言、结果和契约摘要 | 证据序号、执行尝试、提交、补丁与交付修订 |
| `workflow_preview` | 自动选择维度、目标及合法候选的能力摘要 | 绑定空间、定义、成员和原始顺序 |
| `step_review` | 步骤目标、验收条目、执行结果摘要 | 计划版本、步骤 ID、执行尝试 ID |
| `collab_match` / `collab_review` | 当前任务、合格参与者的能力摘要或该次结果的允许片段 | 参与者会话、策略、任务版本、派发代次 |

后端先筛选再脱敏，构造 `r1`、`s1`、`e1` 等短引用。过滤凭据、绝对路径及范围外元数据。用户文本与 Agent 回报属于待判断的数据，不能覆盖题目、配置、权限与工具指令。仅使用业务已有的受限摘要，原始仓库、完整 Diff、附件、终端记录、私有提示和环境变量不进入上游。无职责或依赖材料时标记未知。

按输入预算拆分，先保留目标约束、单个候选和对应依据。局部候选采用独立问题，跨分片的全局选择仅在候选完整时进行。验收复核以条目为单位，每批共享的状态都属于同一条目的证据集合。超出预算的部分显示“未评估”。

## 4. 调用顺序与采用权

```mermaid
sequenceDiagram
    participant O as 业务域
    participant D as 决策服务
    participant DB as SQLite
    participant M as 用户选择的模型
    O->>O: 校验范围，领取作业，冻结版本
    O->>D: 请求有限判断，传入取消信号
    D->>DB: 读取绑定并原子占位
    alt 已关闭或重复调用
        D-->>O: 跳过或返回已有记录
    else 可调用
        D->>M: 事务外提交受限题包
        M-->>D: 类型化答案或错误
        D->>D: 校验字段、模型身份与完整性
        D->>DB: 条件完成记录并核对配置版本
        D-->>O: 候选建议或回退原因
        O->>O: 复核范围、版本、租约与用户操作
        O->>DB: 在业务事务内登记采用情况
    end
    O->>O: 继续原有协调、权限和执行逻辑
```

### 4.1 场景接入

| 位置 | 调用时机与采用方式 |
| --- | --- |
| V5 `runCoordinatorRoute` | 领取 `generation + lease_token` 后，以领取后的输入版本和目标正文构造快照。观察模式与原选仓并行。辅助模式在预算内把枚举化的模板和候选提示加入原选仓提示的独立数据字段。严格解析器继续接收原格式。`selected` 顺序关系到方案主笔，另存优先级。[领取](../../backend/src/work-conversation/service.ts#L1570) · [回写](../../backend/src/work-conversation/service.ts#L1808) · [主笔](../../backend/src/work-conversation/service.ts#L2167) |
| V5 方案、交付 | 方案解析成功或待签收交付事务提交后异步复核。业务事务里最多写入待处理事实，HTTP 在提交后发起。通过计划版本、交付 ID、摘要、当前尝试和证据引用校验时效。复核结果独立存放，签收摘要只绑定原证据。[方案摘要](../../backend/src/work-conversation/service.ts#L4026) · [交付生成](../../backend/src/work-conversation/service.ts#L6265) |
| Workflow | `createWorkflowPlan` 形成合法候选后对预演提供建议，保留 `S1/SUM` 所属首仓。编辑草稿后走已有图校验、范围及目标校验。真实运行沿用明确选择、`inspect/ask`、人工门与版本锁。[图校验](../../backend/src/studio/workflows.ts#L1122) · [预演](../../backend/src/studio/workflows.ts#L1808) |
| Collab | 新待办自动匹配，完成后自动复核，支持按需重试。绑定 Run、Task、参与者与策略，结果另绑 `dispatchId + fenceEpoch`。明确收件人优先，手动启动新 Worker 显式选项目。Gate 由原流程处理。[派发与结算](../../backend/src/studio/collab.ts) |

观察模式记录在专用表，避免 `CoordinatorKernel.recordDecision(needs_human)` 触发真实待办。可参考 `alignProposal` 做原建议与最终决定的差异投影。协调员收到的提示仅包含本地可验证的编号和枚举，解释由模板引用支持事实生成。[规则副作用](../../backend/src/coordinator-kernel.ts#L100) · [提案比对](../../backend/src/coordinator-runtime/actions.ts#L114)

### 4.2 并发与恢复

- **先持久化占位。** 逻辑调用由业务对象、语义版本、决策点、作用域摘要、有效配置版本、题包版本和分片序号标识。验收项还要绑定步骤 ID、条目序号、条件内容和证据摘要。唯一约束消除重复。领取、网络、完成分别进行，SQLite 同步事务中没有网络等待。
- **按实际证据更新。** 需求从计划关联的原始目标读取。`delivery.evidence.goal` 可能来自会话标题。当前 `deliveryDigestFor` 未包含 `joint`，复核联调证据时额外绑定 `attemptId / attemptRevision / state / resultDigest`。联调重跑时旧结论失效，结算后只重评受影响项。[交付来源](../../backend/src/work-conversation/service.ts#L6294) · [交付摘要](../../backend/src/work-conversation/collaboration-store.ts#L857) · [联调结果](../../backend/src/work-conversation/service.ts#L8457)
- **先复核再使用。** 模型返回时检查调用所有权、配置版本、取消信号和判断期限。业务域在采纳前重查当前原目标、阶段版本和范围。V5 路由注入与作业回写沿用活动租约。观察模式允许在原路由成功释放租约后，按同一目标、作业代次、语义摘要和范围补存对照记录。编辑、撤回、接管、签收及新修订使对应旧建议失效。
- **保留不确定性。** 连接中断可能发生在上游已计费之后。重启时过期且失去所有权的在途记录标记 `unknown`，原控制面按自身机制恢复。自动重试原作业可复用同一有效判断或跳过，避免自动重发未知请求。用户主动重新测试或发起新评估用新的操作标识。
- **故障隔离。** 调用按配置限并发、限总时长和响应体大小。服务不可用、身份不符或超时仅结束该次辅助。配置和范围冲突分别处理，任何回退都必须先满足原有权限条件。

## 5. 安全、存储与运维

- 控制面在 `/api/v1/studio` 下提供操作员接口，包含 GET 在内统一验证角色。复用现有本机信任模型。未配置 `RELAY_AUTH_TOKEN` 时，本地匿名请求具有 operator 权限。[身份处理](../../backend/src/app.ts#L102) · [角色检查](../../backend/src/studio/agent-control-auth.ts#L67)
- 采用决策专用凭据名称。服务端按槽位解析 `MATRIX_STUDIO_SYSTEM_ONE_API_KEY_<SLOT>` 及 `MATRIX_STUDIO_SYSTEM_ONE_URL_<SLOT>`。完整基址规范化后必须匹配。前端只接触槽位和就绪状态，密钥随单次请求解析。沿用子进程环境过滤、日志脱敏，通用 MCP 凭据解析器只接受原来的命名空间。[环境过滤](../../backend/src/process.ts#L27) · [脱敏](../../backend/src/logs.ts#L25) · [MCP 引用](../../backend/src/studio/mcp-client.ts#L111)
- 本机目的地限回环地址，托管 Jev 使用官方 HTTPS，其他远端也要求 HTTPS。操作员测试草稿仅授权向当前目标发一次合成探测。业务授权来自已保存的生效配置，精确绑定协议、主机、有效端口、完整基址路径和凭据槽位，含本机免密场景。探测与推理每次连接均复核目的地，禁用重定向。历史测试只用于诊断。
- 设置和判断记录采用增量 SQLite 迁移。审计只保存经过白名单过滤的元数据、选项分布、引用及采用结果。`studio_events` 发送轻量刷新通知，读取原记录时重新鉴权。SSE 断线和回放均不触发模型。[迁移入口](../../backend/src/migrations.ts#L1199) · [事件存储](../../backend/src/studio/events.ts#L69)
- 排障先看配置版本、请求模型与实返模型，再看超时、截断、弃答、版本失效和实际采用情况。按配置和题型分别计算拒答率、完成率、额外时延与决策质量。停用时关闭全局开关并取消在途调用，原调度链路继续运行。
