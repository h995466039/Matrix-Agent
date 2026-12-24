# Matrix Agent / Matrix Studio — 0.2.0 候选版用户指南

> **当前版本：0.2.0 候选版（面向试用开发者）**。完整说明见 [Matrix Studio 0.2.0 候选版用户指南](docs/STUDIO_RELEASE.zh-CN.md)。当前不是全功能正式版，暂不承诺代码签名、全部功能可用或所有引擎/供应商组合；旧 04 内部验收记录仅保留在 [04 历史文档](docs/STUDIO_TRIAL_04_RELEASE.zh-CN.md)，不代表本候选版状态。
>
> **产品价值**：Matrix Studio（桌面程序名 Matrix Agent）是本地优先的多项目 AI 协作工作台——接入本机 Git 仓库，用真实模型对话，让 PI/DSH 先只读规划、经授权后在隔离 worktree 修改并留下完整文件证据；签收只冻结交付记录，不会替你合并或推送。

**3 步启动**

1. 将 Windows x64 便携 ZIP 解压到可写目录，双击 `Matrix Agent.exe`（需 WebView2 Runtime 与本机 Git，Node 已内置；未签名提示请按系统流程处理，不要绕过验证）。
2. 外部 CLI 不内置：普通对话配置本机 OpenCode Go 登录或自有 OpenAI 兼容 HTTP 供应商，工程任务安装并登录 PI/DSH；设置页会提示缺失引擎并提供 OpenCode Go 安装/登录/PATH 指引。
3. 新建会话显式选择真实模型或工程引擎后发送；或先登记本地 Git 项目再发起只读调研/小工程任务。

> 一个已实测的真实案例：PI 在本地 Git 小仓只读规划，经授权后在隔离 worktree 修复 `slugify` 并补齐测试，交付完整文件证据；返工新增常量与断言后再次签收，源仓 HEAD 和原始缺陷保持不变。
>
> 无免费内置真实模型；OpenCode Go 消耗本人账号额度，附件正文会发往云端；DSH 默认 `workspace-write` 但 Windows ACL 可能导致命令被拒且不会自动提权，详见 [DSH_RUNTIME.md](docs/DSH_RUNTIME.md)；终端/浏览器/SSH 执行/MCP 调用/项目写入/空间独立工作树等尚未开放，预演不自动执行，升级前需备份完整 `data/`。

---

## 旧版历史内容（V5 / V4 / V3 / V2，非当前 0.2.0 用户指南）

> 以下保留原 README 的 V5/V4/V3/V2 开发、接力与历史设计原文，仅供历史查阅；其中“当前基线”、引擎默认权限、桌面多开与能力清单等表述可能已过时，请勿据此推断 0.2.0 候选版的默认值或对外承诺。旧版 V5 · Conversation Native 基线（schema v29）：`#/` 为会话首页，`#/conversations/:id` 为会话页；实现范围、自动协调闭环、真实 PI/DSH（经 `dsh-tui` 透传）证据、能力矩阵与已知限制见 [V5 交接记录](docs/V5_HANDOVER.md) 与 [V5 审计证据](docs/v5-audit/README.md)。旧 V2/V4 页面与深链保持可用（工作台侧栏「会话」进入 V5 入口）。

Matrix Agent（原 Relay）是一个本地优先的**纯 Web 应用**（另提供可选的 Tauri 2 桌面壳，支持免安装便携 ZIP 与 NSIS 安装包）：后端使用 Node.js + Fastify + 内置 `node:sqlite`，前端使用 React + Vite。它面向本机多仓库并行开发，统一编排 `PI`、`DSH`、`OPENCODE` 三种本地 CLI 编码引擎，并通过「协作空间 → 任务 → 协调员分析分发 → 仓库自决策」推进跨仓库开发，同时保留 Thread / Turn / Handoff、运行日志、Git Worktree、Diff、测试证据与审批能力。环境变量 `RELAY_*`、数据目录内的 `.relay/` 与应用内 `relay.*` 存储键为兼容旧数据保留原名。

Web 运行形态不依赖 Rust、Tauri 或桌面可执行文件；桌面版由 Tauri 壳托管同一 Node 后端。生产模式下 Node 进程同时提供 REST API、SSE 和构建后的 React 控制台。

Matrix Studio 桌面端从[前后端联调规格](spec.md)进入，配套[离线原型](docs/design/matrix-studio.html)、[风格](docs/design/MATRIX_STUDIO_STYLE.md)、[产品](docs/design/MATRIX_STUDIO_PRODUCT.md)、[架构](docs/design/MATRIX_STUDIO_ARCHITECTURE.md)、[接口](docs/design/MATRIX_STUDIO_API.md)和[后端能力清单](docs/design/MATRIX_STUDIO_BACKEND.md)。历史版本见 [V5.1 规格](spec.v5.md)和 [V4 接力现场交接说明](docs/V4_HANDOVER.md)。

### V4 接力现场（PC）

- **品牌与视觉**：产品统一更名为 **Matrix Agent**，新标识为 `frontend/public/matrix-agent-mark.svg`；旧 Relay 标识与装饰轨道图已移除。深色/浅色主题改用石墨画布、青绿主色、琥珀待处理、珊瑚失败与翡翠已验证语义色，正文以可读字号与行高优先。
- **当前接力**：托管任务右侧现场先显示「当前接力」——项目双方、定向关系、状态（等待答复 / 待落实 / 已落实 / 已引用 / 已升级 / 已拒绝）、原话与答复、事项进展和落实证据（消费步骤、专项检查、契约修订、本次尝试）。来源只按记录 ID 精确匹配；引用已有契约/资料时明确显示「未向项目发问」，不画出虚构的往返通信。
- **主会话**：汇报的来源签可一次点击在右侧查看原始记录，返回后焦点回到原句、主会话滚动位置与原草稿保持不变；多条来源折叠为「另 N 条依据」。输入区同一时间只保留一个可提交编辑器：正式决策与接管说明分别接替或停用常规追问；`@` 只提示本次入选项目并显示引用标签。
- **工作台与任务导航**：首次接入展示三步起点和一个标注「示意」的接力签，不展示四个零值统计；工作台默认是可操作列表，关系图与列表互斥切换，成员带统一为回合定位带；托管任务一级页签收拢为「对话 / 现场 / 交付 / 更多」，星图、轨道、概览与会话记录仍在更多菜单可达。任务深链支持 `view=chat|site|delivery`。
- **现场、交付与回放**：现场视图提供项目关系图与等价关系列表，以及往来/分工页签；交付页按未通过、未验证、已豁免、已通过分组展示原始验收条件链路；历史回放使用真实记录带，拖动只本地预览，松手或回车才切换历史视图，并保留「回到现在」与只读边界。
- **V4.1 补全（PC）**：右栏可「跟随本次尝试」并固定对象，显示「正在跟随 WEB · 第 N 次」，停止跟随不发送执行命令，出现更新尝试时只提示「已开始第 N 次 · 切换查看」；托管任务页头成员带直接显示至多 5 个入选项目与状态，其余进入可搜索 `+N` 列表；新建任务页以目标输入开始，提供问答/调研/开发与更多类型（测试/审查/协调）、托管说明、提交后果预览和候选/参与仓库的引擎角色展开；决策卡按「要决定什么 → 影响项目 → 建议与依据 → 选项及后果」呈现并支持引用建议到草稿。来源签悬停/聚焦会在右栏作轻量强调，已加载的原文不再重复请求。
- **真实验证**：`RELAY_REAL_ENGINES=1 RELAY_REAL_HARNESSES=PI,DSH npm run test:real-engines` 用本机真实 PI/DSH CLI 跑隔离 work turn；`RELAY_REAL_ENGINES=1 npm run test:real-multi` 驱动真实的双仓只读调研与跨仓开发全流程；`RELAY_REAL_ENGINES=1 npm run test:real-managed` 由真实 PI 协调员（无工具 PM/1 JSON 协议）与真实 PI/DSH 仓库执行者完成最小选仓调研、阶段汇报、真实问答、显式 digest 授权、实现/验证、修订报告门禁与签收。产物见 [真实托管协调员记录](docs/v4-audit/real-managed-coordinator/README.md)、[真实多项目测试记录](docs/v4-audit/real-multi-project/README.md) 与 [真实引擎记录](docs/v4-audit/real-engines/README.md)，验收截图与基准见 [V4 验收索引](docs/v4-audit/README.md)。V5 真实链路使用 `RELAY_REAL_ENGINES=1 npm run test:v5-real-pi`、`RELAY_REAL_ENGINES=1 npm run test:v5-real-dsh` 与 `RELAY_REAL_ENGINES=1 PLAYWRIGHT_CHANNEL=chrome npm run test:v5-real-dsh-browser`。DSH 链路经本机 `dsh-tui` 透传，覆盖自动协调选仓与排除理由、逐仓只读调查、方案/显式授权、ORDERS/WEB 真实授权写入、PAY 只读契约核对、联调、签收与重启恢复（报告见 [V5 DSH 证据](docs/v5-audit/real-dsh/report.json)）；真人 Chrome 同一全链路另见 [V5 Chrome 实机证据](docs/v5-audit/real-dsh-browser/report.json) 与 9 张截图。真实引擎测试消耗本机模型额度，不纳入默认确定性测试；DSH 授权写执行在所有平台默认 `danger-full-access`，可由 `DSH_PERMISSION_MODE` 覆盖，只读回合始终显式 `--permission-mode read-only --approval-policy never`。

### V3 任务主会话、协作事项与交付

- **协调员主会话**：托管任务创建后由协调员的独立模型调用选择参与项目并说明排除理由，形成计划后再由用户显式确认授权；普通追问、“可以”“继续”等文字不会授权开工。`GET /api/v1/missions/{missionId}/coordinator` 返回主会话、待决策、协作事项、接管状态与授权摘要；`POST /api/v1/conversations/{missionId}/commands`（必须带幂等键）接受 `ask`、`retry`、`authorize`、`decide`、`takeover`、`project_note`、`handback`。空间协调员 `GET /api/v1/spaces/{spaceId}/coordinator` 只读问答，不派发任务，不读取其他空间项目。
- **会话记录与回放**：任务 →「会话记录」回看目标、步骤、跨项目往来、公开回复、执行尝试、审批、结果归档、产物和交付决定。`GET /api/v1/missions/{missionId}/conversation?limit=60` 支持互斥的 `before`/`after` 分页；`GET /api/v1/missions/{missionId}/replay?at={seq}` 只返回该条记录之前的事实，不出现之后的答复、产物或签收。托管任务的回放使用同一持久化接口，不依赖浏览器内存快照。
- **项目接管**：参与项目中可查看执行者、在途/排队回合、关联依赖与等待原因，并「接管此项目」；接管只暂停该项目的自动新回合并允许公开补充说明，不会强杀在途进程；交还时重新核对影响修订，仍有待审批/暂缓/待授权时明确记录「已交还，尚未续派」。接管令牌不写入 URL、会话正文、提示词或离线档案，任务取消后旧凭据失效。
- **跨项目协作事项**：授权内的定向请求走 `CollaborationCase` 流程（请求 → 发送 → 答复 → 发起方确认落实），并记录请求、合并、引用、升级、决定和解决事件；无依据的猜测关系只交给协调员升级。硬依赖由 `caseConfirm` 的 `consumerStepId`、`checkId` 与当前尝试的验证证据共同关闭，契约依赖还需匹配 `contractRevision`，任意绿色测试不能替代专项验收。用户决策按根因合并；拒绝不会增加预算、回合或恢复阻塞。
- **目标级交付与验收矩阵**：托管任务交付按原始验收条件逐行核对「验收条件 → 工作包 → 项目 → 尝试 → 检查 → 结论」，未拆分为步骤或尚未通过的原始条件会阻止签收；计划步骤矩阵同时列出。签收还要求当前计划授权、验证摘要、协调员针对本次修订的有效报告、无待决事项/未解决协作事项/在途回合/待完成归档，以及配置为必需时的跨仓联调通过。签收只记录决定，不合并、推送或发布分支。详细接口以 [V3 规格](spec.v3.md) 与 [交接记录](docs/V3_HANDOVER.md) 为准。
- **离线可读档案**：数据目录 `archives/spaces/{spaceId}/missions/{missionId}/` 自动生成 `STATUS.md`、`CONVERSATION.md`、`COORDINATOR.md`、`COLLABORATION.md`、`DELIVERY.md`、`DECISIONS.md`、`artifacts.json` 与 `projects/`。`DELIVERY.md` 列出交付修订、协调员报告、原始验收条件覆盖与校验和；非空间任务使用 `unscoped`。停机时先看 `STATUS.md` 的序号与生成时间，其他文件序号不同表示尚未形成一致快照；产物索引不替代实际文件备份。
- **安全与升级**：记录不转录原始终端、工具载荷或私有推理，展示与档案会遮盖常见凭据但不保证识别所有敏感文本；请保护数据目录并勿把档案提交到仓库。升级前请停服备份数据目录；启动自动迁移到 SQLite v23，旧任务保持只读投影，不补造历史授权或验收证据。

### V2 指挥台

- `Alt+J` 或右上方的指南针打开快捷指挥环；方向键选择，回车进入，Esc 关闭。指挥环只导航，不提交审批或启动执行。输入框和已有对话框保留自己的按键。
- 工作台的「全局引擎轨道」按 PI、DSH、OpenCode 显示实际占用与上限。点击轨道或引擎按钮查看具体调用；「调度回溯」只在当前面板回看本次页面载入后最近 30 帧调度变化，刷新后清空，不是完整审计日志。选中在途回合可展开「协作链路」检查提问、交接与步骤前置的原始记录。
- 「任务蓝图」可先保存需求或按仓库拟定分工。核对工作包与版本差异后确认分工，再单独生成任务、启动只读分析。计划与确认不一致时先核对实际计划、重新确认，再到任务页显式开工。未保存草稿只在本标签页恢复。快速建任务和旧任务保持原流程。
- 「Agent 团队」区分档案、默认仓库和实际调用；「交付中心」按待签收、返工中、已签收查看任务，核对执行尝试、提交、产物校验和及联调修订。签收不合并分支。使用 `#/team`、`#/deliveries`、`#/blueprint`、`#/missions?mission=…` 和 `#/now?space=…&run=…&attempt=…` 可恢复相应工作区或对象。
- 在「任务蓝图」选择工作包后点「复制版本链接」，或在全局待办点「聚焦此项」后复制地址栏。链接只携带定位信息，不带草稿正文。审批、升级和裁决按类型与 ID 核对，已处理项不会替换成下一条。
- 「交付溯源」逐步展示工作包或计划步骤 → 执行回合与尝试 → 提交和产物。点「固定此修订」后复制地址栏；证据变化时，旧链接不显示签收操作。已签收的证据按当时保存的记录展示，旧任务不补造工作包。
- 没有蓝图的旧任务不会补造分工确认或验证摘要。

### 从工作台到交付

1. 在「工作台」接入已有 Git 仓库，确认每个仓库允许的引擎。没有探测记录时会显示「未探测」，可以点击「探测全部引擎」。
2. 创建协作空间，或从仓库列表继续添加。工作台默认显示所有空间；任务中心支持按空间、仓库、状态及关键字筛选。`Ctrl/⌘ + K` 在任务中心聚焦搜索，在任务页聚焦指令输入框。
3. 选择目标空间发起任务。问答、调研等不会进入实现；开发任务在计划就绪后点击「确认计划并开始执行」。在「执行时间线」逐轮检查日志、Diff、产物和消息。
4. 协同验证通过后，在全局待处理或任务概览核对证据。接受交付只记录本轮决定，**不合并代码**。也可以指定步骤、填写原因后退回返工；受影响的下游步骤需要重新验收。
5. 需要纠偏时打开「协作现场」：引用消息「调整方向」，先「预览影响」确认哪些仓库和步骤会受影响，再选择「仅同步」或「确认并重验」。回执按仓库区分已通知、明确确认、执行和测试，不会把收到消息当作采纳。
6. 多仓任务可另配受信联调程序（`RELAY_INTEGRATION_RUNNER`），对每个仓库的当轮提交单独检出后跑端到端检查。首页「线程健康」显示长时间无输出、排队、待答问题、重复提问和回合额度。
7. 跨仓消息的可读性由四层保障：提示词引导、长度与标题硬限制、入库前删除代码块/堆栈/日志、技术词检测与界面提示并把风格反馈注入该仓库下一轮。平台不改写原句含义，术语替换需要本人判断。

### 从全局定位一次等待

有任务后，工作台直接打开「协作总览」。顶栏可按空间、运行中或排队中筛选回合；待办与引擎占用始终是全局口径。点关系节点或列表行，在右侧核对执行者、当前尝试和调度条件。只有确认写锁是当前门槛时才显示「查看持锁回合」。跨空间持有者不计入当前范围的运行数。

需要人工释放时，从仓库管理核对持有者和等待者。**申请解锁可能先停止持锁回合；未批准前仍持锁。** 审批被驳回不会自动恢复原回合，释放后也不保证等待者马上执行。同步失败时可浏览上次快照，但不能确认解锁。协作现场的留言、代答和方向草稿按标签页与目标分开保存；代答不解除暂缓，恢复调度不替代首次开工。

详见[本次审视记录与边界](docs/COCKPIT_REVIEW.md)，其中包含联调程序格式和回执协议。
前端改版请先看[驾驶舱实际使用审视](docs/COCKPIT_USAGE_AUDIT.md)：包含跨空间写锁争用、审批误报、协作现场与手机首屏的实测截图、复跑步骤和验收标准。

V2 历史设计：[可点击设计稿](docs/design/index.html) · [Blueprint 与 Agent HUD 调研](docs/design/research.md) · [接口与状态边界](docs/design/contracts.md)。设计稿可在本地浏览器直接打开，仅使用模拟数据。

## 快速开始

环境要求：

- Node.js `>= 24.9.0`（内置 `node:sqlite`）
- Git（需要支持 `git worktree`）
- 可选：本机安装 `pi` / `dsh-tui`（或 `dsh`）/ `opencode` CLI；若已安装 `dsh-tui`，DSH 默认经 `dsh-tui dsh ...` 透传；只浏览界面或跑测试时可以先用 fake CLI

```bash
npm install
npm run setup          # 安装 backend / frontend 依赖
npm start              # 首次启动自动构建，http://127.0.0.1:4080
```

`npm start` 是**单服务模式**：同一个 Node 进程同时提供 REST API、SSE 与构建后的 React 控制台，默认端口 `4080`，无需再启动前端服务器。首次启动或源码变更后会自动构建，也可以先手动执行 `npm run build`。

打开 <http://127.0.0.1:4080/>。API 与页面同源；健康检查：`GET /api/v1/health`。

### 开发模式

```bash
npm run dev
```

- 后端：<http://127.0.0.1:4080>
- 前端：<http://127.0.0.1:5173>（Vite 将 `/api` 代理到 4080）

### 常用脚本

| 命令 | 作用 |
|---|---|
| `npm run setup` | 安装 backend / frontend 依赖 |
| `npm run dev` | 同时启动后端与 Vite 开发服务器（前端热更新） |
| `npm run build` | 构建后端与前端 |
| `npm start` | 构建（如需）并启动单一服务，UI + API 同端口 |
| `npm test` | 后端测试 + 前端单元测试、类型检查与 lint |
| `npm run typecheck` | 前后端类型检查 |
| `npm run test:acceptance` | API + Playwright 验收套件 |
| `npm run test:console` | 接入、定向草稿、引擎设置、智能体、Web 与嵌入式快捷键 |
| `npm run test:warroom` | 跨空间筛选、消息翻页、问答/调研/开发、产物下载、返工与交付 |
| `npm run benchmark` | 合成数据压测 bootstrap / 空间 / 任务驾驶舱 |
| `npm run benchmark:cockpit` | 构建后运行浏览器 D10：暖启动、回合切换、事件至界面及历史按需加载 |
| `npm run mcp` | 以 stdio 桥接运行中的 RELAY MCP 控制面 |
| `npm run desktop:portable` | 构建 Windows 免安装便携 ZIP（`artifacts/desktop/`，无需安装/NSIS） |
| `npm run desktop:build` | 构建 Windows NSIS 安装包（`src-tauri/target/release/bundle/nsis/`） |
| `npm run desktop:dev` | 构建后以 Tauri 开发窗口运行 |
| `npm run test:desktop-portable -- --app <解压目录>` | 便携版端到端验收（内置 Node、便携数据、WebView2、窗口控制、退出清理） |

Windows 桌面版使用 Rust/Tauri 2 作为窗口壳并托管内置 Node 控制面。日常分发可直接使用 `npm run desktop:portable` 生成的 ZIP：解压到可写目录后双击 `Matrix Agent.exe`，数据、日志与 WebView2 缓存均保留在便携目录内。需要安装器时使用 `npm run desktop:build`。构建、产物与验收细节见 [桌面版打包构建指南](docs/DESKTOP_BUILD.md)，架构与桥接契约见 [Tauri 桌面壳](docs/TAURI_DESKTOP.md)。

## 架构

```text
frontend/ (React/Vite) ── /api/v1 ──> backend/ (Fastify)
                                      ├─ SQLite (WAL)       数据与事件
                                      ├─ SSE                运行日志/状态推送
                                      ├─ Git worktrees      每仓库隔离执行
                                      ├─ local CLI           PI / DSH / OPENCODE
                                      ├─ artifacts          补丁/日志/测试报告/handoff
                                      └─ coordinator        引擎驱动的 dispatch/验收决策
```

- **存储**：单个 SQLite 数据库（默认 `backend/data/relay.db`），WAL 模式；迁移由 `PRAGMA user_version` 管理。
- **前端**：React 19 + Vite；构建产物 `frontend/dist` 由后端静态托管，深链接回退到 `index.html`。
- **实时性与可恢复性**：运行 stdout/stderr 以 `run.log.chunk` 推送；状态、步骤、Diff、协作消息通过 SSE 推送。引擎结束后的协作汇总、handoff 和交付证据由持久化终结账本接管：状态为 `pending` / `running` / `retrying` / `completed`，失败会记录原因并指数退避重试，服务重启会自动接管，控制台可见并支持手动重试，不再依赖易丢失的异步日志。
- Finalization hooks are bounded by a 90-second timeout and a 120-second database lease. A timed-out hook is retried only after its lease expires; the lease fence prevents a late worker from overwriting a newer attempt. The underlying callback cannot be force-cancelled, so idempotent collaboration writes remain required.
- **隔离**：每个运行使用 Git Worktree；`.relay/` 不进入 Diff。
- **引擎配置**：Settings 可读取/写入 PI、DSH、OpenCode 的原生配置（带时间戳备份），并在每次运行中快照 `provider/model/reasoningEffort`。
- **仓库智能体与公共智能体**：仓库线程 + Harness 就是仓库自己的执行智能体；`custom_agents` 保存公共能力池，可在项目注册表中设为某个仓库默认拉起的专项角色。仓库智能体执行任务时按需拉起公共智能体处理专项动作，每次调用上下文隔离，可被多个仓库并发拉起。
- **协调者**：每个 Mission 默认有一个 PI 协调者；派发前返回 allow/block，验收前返回 approve/rework/abstain，决策持久化并可自动验收。
- **仓库关系 DAG**：任务分析回合会识别仓库间的层级、上下级、依赖与接口关系，写入 `mission_relations`，在指挥台与任务驾驶舱以 DAG 展示；调度边仍由 `mission_edges` 独立负责。

### AI 控制面（MCP）

RELAY 把全部能力与配置同时暴露为 MCP 工具、REST API 和运行时技能，因此 AI 可以读取状态、创建/推进任务、管理仓库与智能体、切换引擎模型、处理审批，并让 RELAY 在隔离 Worktree 中修改自己的源码：

- MCP Streamable HTTP：`http://127.0.0.1:4080/mcp`（与 REST 共用服务层和鉴权边界）。
- 工具覆盖：系统/配置、仓库、智能体、空间、任务、计划、步骤、接口、线程、消息、收件箱、运行、审批、产物、事件，并提供 `api_request` 调用任意 `/api/v1` 路径。
- 每个 Worktree 自动获得 `.relay/skills/relay-control/SKILL.md` 与 `.relay/control-plane.json`，仓库智能体可在任务明确要求时回调控制面。
- PI 集成：`npm run install:pi` 会注册全局 `relay` MCP（`~/.pi/agent/mcp.json`，自动备份原配置）、安装 `relay-control` 技能；在 PI 的 codemode 中通过 `tools.mcp__relay__status({})` 等调用。
- MCP prompts：`operate`（端到端操作）与 `self_modify`（安全自修改）。
- 设置 `RELAY_AUTH_TOKEN` 后，`/mcp` 与 `/api/` 使用同一 Bearer Token。

详见 [`docs/MCP_CONTROL_PLANE.md`](docs/MCP_CONTROL_PLANE.md)。

### 协作空间模型

- **协作空间**：长期保存一组可协作的仓库清单和默认协调员；空间本身不执行任务。
- **任务**：在空间内创建，自动继承仓库清单与协调员快照。
- **分析分发**：协调员内核先选出候选仓库，给每个仓库派发只读的「分析回合」。
- **仓库自决策**：每个仓库在 `.relay/outbox.json` 的 `analysis` 中返回是否参与、实现范围、步骤提案、需要与哪些仓库对接、待确认问题。
- **计划与方案对齐**：各仓库提案合并为计划版本；仓库通过 `align` 回合接受或请求修改；冲突（A 需要 B，但 B 声明不参与）进入人工决策队列。
- **步骤执行**：分析完成后按已对齐计划创建步骤级 work 回合，而不是一个仓库一个巨型回合；interface 边不阻塞普通执行。
- **步骤接受**：运行完成不等于结果可用；步骤先进入待验收，证据与自检通过后才释放下游依赖，失败退回返工。
- **进度与协同验证**：步骤进度、接口状态、仓库验证和集成验证进入任务驾驶舱；协调员只做快速分类（通过 / 返工 / 人工）。
- **多仓库派发**：一次派发可以选中多个仓库，默认全选任务关联仓库。
- **System 1 协调员**：规则优先、带置信度和证据、异步、不启动 CLI、不写实现计划；旧 Mission 仍保留 engine-backed coordinator。
- **计划修订**：仓库在方案对齐中请求修改时，自动生成新计划版本并重新对齐（最多 3 版）。
- **接口契约**：接口记录包含 owner、版本、契约内容与 SHA-256，可冻结、可冲突裁决。
- **协同验证**：步骤完成后为参与仓库派发只读 `verify` 回合，汇总仓库、接口与集成验证矩阵。
- **决策闭环**：协调员 `needs_human` 决策进入全局 Inbox，可在任务驾驶舱或收件箱处理。
- **任务记忆**：任务级共享黑板保存事实、决策、约束、未知数、假设与发现；分析回合的问题/风险会自动归档，所有仓库回合在 prompt 和 `.relay/context.json` 中读取同一份记忆。可通过 REST `/missions/:id/memory` 或 MCP `add_mission_memory` 写入。
- **任务意图**：新建任务时可选择问答 / 调研 / 开发 / 测试 / 审查；问答走轻量 `answer` 回合，不扫描代码、不建 worktree、不生成 Diff；调研只做只读分析，完成后直接结束，不进入实现。测试、审查、协调当前也先停在只读分析，不会误改代码。设置里可切换问答使用真实引擎或本地人设。
- **协调员动作**：任务快照返回协调员生成的 `actions[]`，顶部只渲染当前允许的动作（收齐回复、确认方案、导出简报、回放、新任务等），并给出动作原因；服务端动作统一执行并写入动作审计，协调中心抽屉可查看最近记录。
- **渐进加载**：`GET /missions/:id/collaboration?view=summary` 先返回任务壳、仓库、契约、关系和动作，前端先用摘要绘制再换完整快照；星图超过 72 个节点时按仓库折叠卫星节点并显示折叠数量。
- **单仓会话**：从 Nexus 仓库节点或运行抽屉进入「单独对话」，消息按仓库线程隔离，可直接向该仓库提问。
- **测试与影响面**：星图从运行的测试结果聚合测试矩阵，并标记跨运行不稳定测试；不稳定测试会按失败日志给出时序、环境、数据或断言分诊，可一键写入任务记忆。选中仓库可计算经依赖、排程与接口关系传播的下游影响面，还支持仓库掉线、关系/排程边断开的 What-if 演习。仓库检查器还会把最新 Diff 与关联契约字段逐项比对，标出改动触及的字段。
- **合并列车**：按依赖排序的只读合并队列，展示每仓分支、Diff、测试数、契约门禁与跨仓文件冲突；不写库、不自动合并。
- **契约测试计划**：接口检查器从契约内容生成确定性测试计划与 TypeScript / Vitest 骨架，可复制或写入任务记忆。
- **图内指令**：`/` 打开指令条，支持预设、仓库定位、影响面、What-if、建立关系与面板开关。
- **对抗审查**：已结束的执行回合可交给不同引擎做对抗式审查，审查结果回写父运行并在抽屉轮询展示；自动异构审查与手动审查共用同一状态机。
- **舰队总览**：侧栏「空间全景」把空间、任务、仓库放进同一张图，支持过滤、拖拽、缩放，并可一键进入具体任务的 Nexus 星图。
- **任务操作**：步骤可重试/跳过，任务可取消；重启后自动 reconciliation。

详细说明见 [`docs/COLLABORATION_SPACES.md`](docs/COLLABORATION_SPACES.md)。

### 界面素材与动效

首页采用轨道中继站主视觉，默认深色，保留浅色和中英文切换。左侧按「空间 → 任务」组织，右侧默认是全局任务中心；进入任务后可在概览、星图和轨道之间切换。图像和字体均由本机服务提供，运行时无需连接生图服务。

- **身份可读**：每个仓库节点显示公共 Agent 徽章、执行引擎、当前活动、代码增删和步骤进度；运行中的活动行带光标，等待人工处理的节点带脉冲与角标。
- **事件驱动动效**：新消息到达时，协调中枢扩散一次脉冲，对应光束与连线加亮，节点短暂闪光；空闲时只保留极轻的雷达扫描和呼吸光。动效用于表达状态变化，而不是装饰页面。
- **协作回放**：有足够消息的任务可以一键回放。回放基于已载入消息与回合的时间戳展示节点、活动文本与连线，并非逐帧录屏，支持拖动进度、1×/2×/4× 速度和空格暂停；回放期间命令栏让位给回放控制条。
- **直接下达指令**：底部命令栏提供受众选择器（全体 / 单个仓库）和 `@仓库` 提及补全；`Ctrl/⌘ + K` 聚焦命令栏，`Enter` 发送、`Shift + Enter` 换行。
- **渐进披露**：节点抽屉分「实时流 / 代码变更 / 产物 / 消息」，可选择历史回合；实时流逐行高亮并自动滚动，消息流带时间轴、身份徽章、正文折叠与「展开全文」。
- **Nexus 星图**：顶部可一键在轨道视图与星图之间切换。星图把协调中枢、仓库、步骤、接口、侦察报告、验证、证据和待裁决放在同一张可拖拽画布上，支持平移缩放、节点持久化、邻域聚焦、手工建立仓库关系 / 排程门禁、连线检查和小地图。
- **信息层与剧本**：星图可按结构、执行、接口、侦察、验证、证据、风险、消息独立开关，并提供「开发 / 调查 / 测试 / 全景」预设，方便从同一张图切换协作视角。
- **任务意图与动作栏**：新建任务时选择问答 / 调研 / 开发 / 测试 / 审查；顶部动作由协调员生成的 `actions[]` 驱动，按钮带原因，不再写死。
- **沉浸模式**：顶部「沉浸」按钮强化星图网格、扫描线、核心呼吸光、关系边流动和 HUD 信号；支持减少动效设置。
- **单仓对话**：仓库检查器和运行抽屉提供「单独对话」，只显示该仓库线程的消息，可直接发问；问答回合不读代码、不建 worktree。
- **合并列车与契约测试**：工具栏「列车」打开只读合并队列，按依赖与门禁排序并标出跨仓文件冲突；接口检查器可生成契约测试计划与 Vitest 骨架。
- **字段级契约影响**：仓库检查器读取最新 Diff，与关联契约的声明字段比对，列出生/消费/归属角色、触及字段与严重度，并可复制成 Markdown 清单。
- **Flaky 分诊**：测试矩阵会显示不稳定测试数量，按失败日志给出时序、环境、数据或断言分诊，并可把分诊结果写成任务记忆发现项。
- **图内指令与对抗审查**：`/` 打开指令条执行定位、影响面、What-if、建立关系等动作；仓库检查器和运行抽屉都可把已结束的执行回合交给另一个引擎做对抗审查。
- **设置控制台**：恢复完整的本地设置，包括 PI / DSH / OpenCode 原生配置识别、provider / model / reasoning 选择、探测与写回、自治护栏、worktree 与分支、审批触发、项目引擎路由、主题语言和本机 MCP 运行信息。
- **窄屏适配**：≤900px 自动收起侧栏；画布可用宽度不足 740px 时切换为纵向仓库卡片栈，避免轨道布局在手机上被压缩。
- **无障碍与降级**：所有动效遵循系统 `prefers-reduced-motion` 与设置中的「减少动效」；状态同时用颜色、文本和位置表达，键盘焦点有明确描边。

前端改造可用的开源图标、素材、组件与动效库索引见 [`docs/FRONTEND_RESOURCE_INDEX.md`](docs/FRONTEND_RESOURCE_INDEX.md)。

静态资源与 API 同源托管：`assets/` 使用一年 immutable 缓存，`index.html` 使用 `no-cache`；重新构建后新的 hash 文件无需重启服务即可访问。


## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `RELAY_HOST` / `RELAY_PORT` | `127.0.0.1` / `4080` | 监听地址与端口 |
| `RELAY_INTEGRATION_RUNNER` / `RELAY_INTEGRATION_REQUIRED` | 未配置 / `0` | 受信联调程序；设为 `1` 时多仓签收必须有本轮通过报告，请同时配置程序 |
| `RELAY_DATA_DIR` | `backend/data` | SQLite、worktrees、artifacts、logs 的根目录 |
| `RELAY_DB_PATH` | `<data>/relay.db` | SQLite 路径 |
| `RELAY_WORKTREES_ROOT` | `<data>/worktrees` | Worktree 根目录；`npm start` 启动器会改为 `~/.relay-worktrees` |
| `RELAY_ALLOWED_WORKTREE_ROOTS` | worktree 根 | 额外允许的 Worktree 根（系统 `path.delimiter` 分隔） |
| `RELAY_WEB_DIR` | `frontend/dist` | 前端构建产物目录 |
| `RELAY_PI_COMMAND` / `RELAY_OPENCODE_COMMAND` | `pi` / `opencode` | 覆盖可执行文件路径 |
| `RELAY_DSH_COMMAND` | 优先 `dsh-tui`（已安装时），否则 `dsh` | 覆盖 DSH 可执行路径；指向 `dsh-tui` 时自动通过 `dsh-tui dsh ...` 透传（已持久化的旧 `endpoint: dsh` 不自动迁移） |
| `DSH_PERMISSION_MODE` | 所有平台 `danger-full-access` | DSH 授权写回合的 `--permission-mode`；只读回合固定 `--permission-mode read-only --approval-policy never` |
| `RELAY_PROBE_ON_START` | `true` | 启动时探测 CLI |
| `RELAY_PROBE_INTERVAL_SEC` | `60` | 周期探针间隔；`0` 关闭 |
| `RELAY_AUTH_TOKEN` | 空（关闭） | 设置后除健康检查外 API 需要 Bearer Token；SSE/下载支持 `?token=` |
| `RELAY_ALLOWED_ORIGINS` | `http://127.0.0.1:5173,http://localhost:5173` | 允许的 CORS 来源 |
| `RELAY_COORDINATOR` | `on` | 设为 `off` 关闭默认协调者 |
| `RELAY_LOG_LEVEL` | `info` | Fastify 日志级别 |
| `RELAY_SKIP_BUILD` | 空 | 设为 `1` 时 `npm start` 跳过自动构建（产物必须已存在） |
| `RELAY_FORCE_BUILD` | 空 | 设为 `1` 时 `npm start` 强制重新构建 |

引擎原生配置文件位置：

| 引擎 | 配置 |
|---|---|
| PI | `PI_CODING_AGENT_DIR` 或 `~/.pi/agent/settings.json` + `models.json` |
| DSH | `DSH_HOME` 或 `~/.dsh/profiles/headless/cordis.patch.yml` |
| OpenCode | `OPENCODE_CONFIG` 或 `~/.config/opencode/opencode.json` + `opencode models` |

## API

`GET /api/v1/bootstrap`, `/config`, `/engines/config`, `/projects`, `/directories`（本机目录浏览）, `/spaces`, `/spaces/:id/tasks`, `/agents`, `/missions`, `/missions/:id/collaboration`, `/missions/:id/analysis`, `/missions/:id/decisions`, `/missions/:id/memory`, `/inbox`, `/runs`, `/runs/:id/{logs,diff}`, `/artifacts`, `/approvals`, `/events/stream`（SSE，支持 `Last-Event-ID`）；`PUT /engines/:harness/config` 读取/写入原生引擎配置；`POST` 用于 create space/task、analysis、dispatch（多仓库）、implement、plan/approve、register/create/edge/relation/turn/launch/message/reply/escalation/decide/cancel/retry/retry-finalization/accept、memory、`/missions/:id/runs/:runId/review`（手动异构对抗审查）；`PUT /config` 保存平台设置；`PATCH` 用于 space、mission、thread、handoff、project agent binding、memory；`POST/PATCH/DELETE /agents/:id` 管理公共 Agent 档案，派发载荷可携带 `agentId`。`GET /missions/:id/collaboration` 返回 `relations`、`verifications` 与 `memory` 供星图渲染。`retry-finalization` 只重试结果归档，不会重新运行 Agent。

`guide` / `pause` / `resume` 对 CLI 流式适配器返回 `422 CAPABILITY_UNSUPPORTED`，这是明确的能力边界，不是占位实现。

MCP 端点 `POST /mcp` 接受 JSON-RPC 2.0（`initialize`、`tools/list`、`tools/call`、`resources/list`、`resources/read`、`prompts/list`、`prompts/get`、`ping`），`GET /mcp` 提供 SSE 心跳。工具目录见 [`docs/MCP_CONTROL_PLANE.md`](docs/MCP_CONTROL_PLANE.md)。

## 测试

```bash
npm --prefix backend run typecheck
npm --prefix backend test
npm --prefix frontend run typecheck
npm --prefix frontend run lint
npm --prefix frontend run build
```

验收套件（需要 Playwright Chromium）：

```bash
npm run build
npm --prefix frontend exec -- playwright install chromium
npm run test:acceptance
```

已有 Chrome 时可设置 `PLAYWRIGHT_CHANNEL=chrome` 代替下载 Chromium。验收使用临时 Git 仓库和模拟 CLI；[运行方法及隔离范围](tests/ui/README.md)。

可选参数：

```bash
node tests/ui/run-all.mjs --api-only
node tests/ui/run-all.mjs --ui-only
node tests/ui/run-all.mjs --filter approval
node tests/ui/run-all.mjs --headed
```

真实引擎冒烟（会消耗额度，需先完成 CLI 登录/密钥配置）：

```bash
RELAY_REAL_ENGINES=1 npm run test:v5-real-pi
RELAY_REAL_ENGINES=1 npm run test:v5-real-dsh
RELAY_REAL_ENGINES=1 PLAYWRIGHT_CHANNEL=chrome npm run test:v5-real-dsh-browser
RELAY_REAL_ENGINES=1 node tests/e2e/real-engine-smoke.mjs
```

`test:v5-real-dsh` 需要本机已安装 `dsh-tui`（默认查找 npm 全局目录，可用 `RELAY_DSH_TUI_LAUNCHER` 指定其 `bin/dsh-tui.js`），并通过透明 shim 核对每次调用均经 `dsh-tui dsh ...` 透传；报告与调用轨迹写入 `docs/v5-audit/real-dsh/`。`test:v5-real-dsh-browser` 以 headed Chrome 驱动同一真实后端与 `dsh-tui`，从 UI 创建三仓会话并核验自动协调状态条、星图/蜂群投影、显式授权、真实写入、签收与重启恢复；报告、调用轨迹、UI 动作记录与 9 张截图写入 `docs/v5-audit/real-dsh-browser/`。

## 性能

- **Shell 批量化**：Mission 列表的活跃运行、阻塞运行、待审批、线程和关系改为批量查询，避免任务数量增长后的 N+1。
- **空间计数批量化**：空间列表的任务数与进行中任务数改为 GROUP BY 汇总。
- **列表摘要**：`/bootstrap` 与 `/missions` 保留分析统计和计划参与方，但不携带完整仓库报告；任务驾驶舱打开时从协作快照读取完整分析。
- **大响应压缩**：`/bootstrap`、`/missions` 和协作快照在请求声明 `Accept-Encoding: gzip` 时压缩；合成数据下 bootstrap 从约 1.4 MB 降到约 32 KB。
- **前端按路由拆包**：任务画布、空间全景和星图通过 `React.lazy` 按需加载；旧主视觉原画保存在 `docs/archive/art`，不再打入生产包。
- **查询索引**：schema v10 增加 steps 接受状态字段，v9 已包含 missions、runs、approvals、mission_relations 的列表/聚合索引。

`npm run benchmark` 默认创建 36 个空间、240 个任务、720 个线程、1440 个运行和 720 条关系的临时数据库，不会触碰 `backend/data`。

`npm run benchmark:cockpit` 使用另一套隔离数据：20 个空间、200 个在途回合、1,000 条历史。默认每项 30 组，输出机器和浏览器版本、原始样本与 P95。运行摘要按批次加载步骤和本次尝试的产物，不预取全量事件。复跑和测量口径见 [D10 验收说明](tests/ui/README.md#d10-cockpit-performance)。

## 安全边界

- 默认仅监听回环地址；不要在无鉴权时暴露到局域网。
- 所有子进程通过 `cross-spawn` 以 `shell: false`、`windowsHide: true` 启动；Windows 终止运行使用 `taskkill /T /F`。
- 项目路径、Worktree、Artifact 预览/下载均校验真实路径包含关系；项目路径禁止符号链接。
- 异常退出后重启会清理孤儿运行、写锁与伪造的历史测试计数。

产品重设计见 [`docs/PRODUCT_REDESIGN.md`](docs/PRODUCT_REDESIGN.md)；当前差距见 [`docs/COCKPIT_GAPS.md`](docs/COCKPIT_GAPS.md)；驾驶舱演进蓝图见 [`docs/COCKPIT_EVOLUTION_BLUEPRINT.md`](docs/COCKPIT_EVOLUTION_BLUEPRINT.md)；协作模型见 [`docs/COLLABORATION_SPACES.md`](docs/COLLABORATION_SPACES.md)；星图与多项目 Agent 协作能力见 [`docs/COLLABORATION_NEXUS.md`](docs/COLLABORATION_NEXUS.md)；下一阶段设计与待办存档见 [`docs/DESIGN_ARCHIVE.md`](docs/DESIGN_ARCHIVE.md)；AI 控制面见 [`docs/MCP_CONTROL_PLANE.md`](docs/MCP_CONTROL_PLANE.md)；后端设计见 [`docs/BACKEND_DESIGN.md`](docs/BACKEND_DESIGN.md) 与 [`docs/superpowers/specs/2026-12-04-cross-repo-collaboration-core-design.md`](docs/superpowers/specs/2026-12-04-cross-repo-collaboration-core-design.md)。
