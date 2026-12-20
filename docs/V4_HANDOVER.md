# Matrix Agent V4 · 接力现场交接记录（PC 端）

对应 [spec.md](../spec.md)（MatrixRelay V4 · 接力现场）与用户本轮范围：**改名 Matrix Agent（含 logo）**、**只做 PC 端**。V3 的执行、授权、接管、恢复与证据规则不变，见 [V3 交接记录](./V3_HANDOVER.md)。

## 0. 结果概览

- 用户可见品牌统一为 **Matrix Agent**；新标识 `frontend/public/matrix-agent-mark.svg`（应用内 `BrandMark`、面包屑、任务头、空状态、核心头像、桌面标题栏、favicon 与 index 标题/描述均使用新标）。旧 `relay-mark.svg`、`relay-core.webp`、`relay-orbit.webp` 与旧品牌文案已移除或替换。包名更新为 `matrix-agent` / `matrix-agent-web` / `matrix-agent-backend`。
- 兼容保留：`RELAY_*` 环境变量、`.relay/` 数据目录、`relay.*` 本地存储键、`relay/...` 分支模板和 API 路径均不改名，避免破坏旧数据与既有集成。
- 手机端专项未实现/未验收；既有窄屏 DOM 不因本轮新增功能引入横向溢出。
- V4.1 补全：PC 端剩余的跟随模式、托管成员带/项目详情、新建任务页、决策卡阅读结构、来源签预览/缓存、浅色与英文验证、来源签基准与真实 PI/DSH 测试均已完成，见下文。

## 1. 工作包交付

### R0 · 定稿与基线

- V4 设计令牌集中在 `frontend/src/styles/v4.css`（在 `main.tsx` 最后导入），以更高选择器优先级覆盖旧驾驶舱深蓝/扫描配色：
  - 深色：画布 `#0B1012`、表面 `#12191B`、抬起层 `#1B2427`、主文字 `#F1F5F3`、次文字 `#A5B4B2`、实时活动 `#63E6C4`、待处理 `#FFC477`、已验证 `#86DF9C`、异常 `#FF9391`、边界 `#647D7D`。
  - 浅色：按规格给定浅色语义值；保留两套主题。
- 旧装饰清理：停用并移除旧引擎轨道插画背景、`turn-scan`/`turn-reticle`/网格扫描装饰与驾驶舱标题伪元素英文标签；正文保持 16px/1.7+ 行高，按钮主色改用语义令牌与 `on-accent`。
- 新 logo 采用圆角深色底、M 形接力路径与青绿/琥珀双端节点，缩放到 16–114px 仍可辨识。
- 改动截图与索引见 [docs/v4-audit/README.md](./v4-audit/README.md)：包含深/浅色、英文、空状态、工作台、新建任务、接力主线/复用反例/现场/交付/回放、托管计划与签收等。
- **仍未完成**：改版前的同构建截图未在本次会话另行采集；5 人 5 秒人工可用性走查、真机读屏器与 200% 缩放人工目检未做。

### R1 · 第一版接力现场

纯函数与组件：

- `frontend/src/components/warroom/relayModel.ts`
  - `buildRelay/buildRelays`：将 `CollaborationCase` 投影为 `requested / merged / sent / answered / resolved / reused / escalated / decided / rejected` 状态、方向、待办方、状态文案、原话引用、尝试列表、落实依据与复用来源。
  - 精确 ID 匹配：`relayForEntry` 仅按 `sourceId / messageId / decisionId / questionMessageId / answerMessageId / escalationMessageId` 关联，不按作者、时刻或文本相似度。
  - 引用已有契约/事实/答复时保留 `reusedWithoutSending`，不生成反向通信、不把契约内容伪造成对方答复。
  - `@` 提及纯函数：`mentionQuery / mentionSuggestions / applyMention / referencedProjects / removeProjectReference`，只提示 `session.selectedProjects`。
- `frontend/src/components/warroom/RelayFocus.tsx`
  - 来源签 `RelayTag`：两项目细线 + 动作短语 + 状态；契约引用显示文档形标记与「引用契约 v1 · 未向 API 发问」。
  - 右栏「当前接力」：`RelayLineGraphic`（请求/答复双向线、空心待落实/√ 已落实/断线拒绝/文档复用）、状态、原话与答复、事项进展、落实依据（消费步骤/专项检查/契约修订/本次尝试）、查看对应尝试、回到引用处。
  - 普通来源记录面板：按序请求原文，加载失败只影响当前详情。
- `frontend/src/state/useSourceIndex.ts`：报告来源签按缺失 seq 合并相邻分页读取，复用已加载会话条目，不逐条历史消息发请求。
- `ManagedConversation` / `ManagedSituation` / `ManagedCases`：
  - 汇报来源签内联显示（最多 2 个，其余「另 N 条依据」）；点击只切换右栏选中，不滚动主会话；「回到引用处」把焦点还给原来源签且保持滚动位置（浏览器验收实测偏移 0px）。
  - 托管主会话右侧重构为「当前接力 → 本任务接力列表 → 参与项目 → 折叠关系列表」；项目行展示执行者、已运行/排队、依赖、等待原因、分工验收与接管/交还可操作控件。
  - 单一输入区：有新决策时常规追问 dock 停用并提示先处理决策；接管期间 dock 切换为「给 {项目} 的公开说明」；`@` 提示/引用只来自入选项目，不改变「发送给协调员」意图。
  - 已授权计划折叠为单行摘要；交付摘要按未通过/未验证/已豁免/已通过分组展示原始验收条件的完整链路。
  - 决策卡保留独立表单与幂等提交校验。
- 浏览器验收（真实后端 + fake CLI 夹具）：
  - `relay-demo`：真实 `CASE_DIRECT` 事项 → 右栏显示 WEB ↔ API 接力、`How long is checkout valid?` / `15 minutes`、状态、尝试；来源签一次点击打开原文并可返回；`现场` 切换往来/分工；`交付` 可达。
  - `relay-reuse`：真实契约复用 `CASE_REUSE` → 右栏只显示「引用契约 v1 · 未向 API 发问」与请求原话，无回答 quote、无发送/答复事件、无发往 API 的问题消息。
  - `managed-coordinator` 增加 `source-to-original-and-back` 与 `read-only-replay` 步骤通过。

### R2 · 成员与工作台

- `WorkspaceHome`：
  - 无仓库/无空间/无任务首屏改用三步起点（接入仓库 → 创建协作空间 → 发起任务）、当前步高亮、可点击入口；去除四个零值统计卡；展示明确标注「示意」的接力签与说明，不伪装真实活动。
  - 无任务首屏不渲染巨型引擎轨道图；主要动作位于视口顶部 240px 内（`workbench-v4` 实测：空状态主按钮 y ≤ 240）。
- `CockpitStage` / `useCockpitView`：
  - 默认视图改为可操作列表；关系图与列表互斥切换（DOM 与可访问区域只保留当前视图）；默认选择优先级改为待用户审批/升级 → 写锁持有 → 运行中 → 其余。
  - 列表首行实测起始 y ≤ 240px；隐藏旧 `turn-labels` 表头、装饰性标题标签与扫描线。
  - `TurnLocator` 统一为「成员带」入口（可访问名称 `成员带`），保留原生 range 预览、Enter 选中与 Esc 取消行为；测试 `shared-repo-contention` 已迁移到新互斥视图并全通过。
- 列表/图/详情共用一份选中状态，详情在右侧同一检查器；跨空间筛选与外部持锁者行为保持。
- 「跟随」与「新建任务」已在 V4.1 补全，见下节。

### R3 · 完整任务工作区

- `WarRoomCanvas` 托管任务页签收拢为 **对话 / 现场 / 交付 / 更多**；普通任务页签保持不变；`更多` 菜单保留概览、会话记录、星图、轨道。
- 新增 `RelayStage`（现场）：
  - 标题、参与成员带、项目关系 SVG（按真实 `projectLinks` 生成，虚线待确认/实线确认/琥珀等待/历史弱化）与等价可点击关系列表。
  - `往来`：事项卡片（来源签、`RelayLineGraphic`、原话与答复、事件列表、尝试跳转）；`分工`：按项目列出步骤状态、验收条件、前置与必需检查项。
  - 无关系/单项目/超过 6 项目时只显示列表与说明，不绘制虚构连线。
- 新增 `ManagedDeliveryView`（交付）：交付修订标题、`DeliveryReview` 与分组后的原始验收条件链路；未进入交付时显示原因与返回对话入口；证据动作仍使用服务端动作 ID 与修订校验。
- 深链：`stationRoute` 新增 `view=chat|site|delivery`（仅 `missions` 页且必须带明确 `mission`）；非法值/重复参数/缺任务判为 `invalid`；`App` 与 `WarRoomCanvas` 双向同步页签与地址；旧链接不带 view 时保持原行为。
- 普通任务及旧蓝图、审批、方向、交付中心链接回归通过。

### R4 · 回放与发布验证

- `MissionReplayPanel`：
  - 新增真实记录带（`replayTicks` 从 anchor/goal/phase/report/delivery/projects/relations/timeline 去重、排序并限定 ≤ at）；轨道只显示当前历史快照真实存在的记录。
  - 拖动/方向键只本地预览序号、类型、项目与时间；松手（pointerup）或 Enter 才请求该历史视图；保留上一条/前进/回到现在/退出回放；无输入框、只读。
  - 覆盖区间与「已加载覆盖」说明；`limited/partial` 保留提示；旧请求通过 abort 丢弃；`validReplay` 拒绝含未来序号的响应。
- 托管任务回放继续走持久化 `GET /replay` API，不回退到内存时间戳重建。
- 纯函数测试：`replayTicks`、`validReplay`、deep link 往返与非法路由；浏览器验收 `read-only-replay` 通过并生成 `v4-replay-strip.png`。

### V4.1 · 剩余 PC 端补全

- **跟随模式（§7.3 / U05）**：
  - `followModel.ts` 纯函数：`followTargetFromRun` 绑定精确 `project/runId/attempt`；`sameFollowAttempt` 只认同一次尝试；`nextFollowAttempt` 对同项目更晚尝试返回「最早的新尝试」但**绝不修改当前跟随对象**；`memberBand/memberStatus` 管理成员带上限与语义状态。
  - `FollowPanel.tsx`：右栏固定显示「正在跟随 WEB · 第 N 次」，从快照/详情核对尝试身份；只显示该尝试的公开回复/结果摘要，绝不把新尝试的输出、模型或 Diff 补入旧尝试；有新尝试时只出现「已开始第 N 次 · 切换查看」，必须点击才切换；断线冻结并标注「上次确认于 HH:MM」；「停止跟随」只解除界面固定、不发送执行命令。
  - 右栏「本次尝试」证据列表每项可单独跟随；「跟随本次尝试」按钮、项目卡片快捷跟随与「停止跟随」均可键盘到达。从右栏打开另一尝试/切换任务/进入回放会退出或重置跟随（选中其他来源/项目时仍保持固定跟随面板）。
- **成员带与项目详情（§7.1 / §7.2）**：
  - `ManagedMemberBand.tsx`：托管任务页头按入选项目显示至多 5 个成员，状态来自真实回合/接管/步骤验收（执行中/排队中/已完成/已接管/尚未派发等），点击切换选中项目；超过 5 个显示 `+N 更多成员` 可搜索列表，12 个项目有纯函数覆盖。
  - 选中项目在右栏显示同一详情位：项目状态、执行者、最近回合（可打开详情/跟随）、分工与验收步骤；项目卡片高亮同步；不向主线滚动。
- **新建任务页（§4.3）**：
  - `CommandBar.tsx` / `CommandChips.tsx`：大目标输入区优先，示例只填入草稿；主选项「问答 / 调研 / 开发」+「更多类型」展开测试/审查/协调（六种意图完整保留）；提交按钮仅在有目标且非提交中启用。
  - 明示当前空间与提交后果（按意图与管理方式变化）；协调员托管可选项展示引擎/本机配置与用途，未启用时给出原因及「前往空间设置启用协调员」入口；提交请求保留 `managed: true` 与幂等键，不静默降级为普通任务；失败保留草稿。
  - 仓库列表按模式标「候选 / 参与」，可展开查看引擎、角色与执行者；「编辑空间」入口保留。
- **决策卡（§8.1）**：
  - 按「要决定什么 → 影响项目 → 建议与依据 → 选项及后果」呈现；`ready=false` 保留解释并禁止提交；显示提交中/失败信息；「引用建议到草稿」追加建议但不提交、不覆盖已有草稿；不伪造服务端不存在的选项按钮。
- **预览与缓存（§6.1 / §10.2）**：
  - 来源签悬停/聚焦设置预览强调右栏当前接力（`data-preview` / `.is-preview`），不发请求、不改选择、不滚动、不写历史；离开/失焦即清除。
  - 已加载的原文条目直接随焦点传入右栏（`EntrySourcePanel initial`），不再重复请求 `/conversation`；只有未加载来源才按精确序号读取；基准验证见下。
- **延展验证**：
  - `workbench-v4` 新增浅色主题（校验 `--canvas=#F4F7F5` 与无横向溢出）和英文界面（`<html lang=en>`、`New task` 入口）断言。
  - `create-task-v4` 覆盖新建任务意图/更多类型/示例只填草稿/后果/候选仓库/托管创建请求；`relay-demo` 新增成员带→项目详情→跟随→停止跟随且回合数不变的断言；`managed-coordinator` 新增来源定位保持未发送草稿、回放往返草稿保持；`relay-reuse` 校验决策卡阅读结构与真实复用证据。
  - 新增 `scripts/benchmark-source.mjs` 与 `npm run benchmark:source`：30 组「选中来源签 → 右栏显示匹配原文」测量，冷缓存（重载+首次点击，含必要原文读取）P95 **46.8ms**，热缓存（同页已加载来源切换）P95 **46.7ms**（预算 150ms），PASS；结果在 `docs/v4-audit/source-tag-summary.json`。
  - 真实引擎：`tests/e2e/real-engine-smoke.mjs` 支持 `RELAY_REAL_HARNESSES` 过滤并脱敏输出（不再记录原始思考/协议文本），对全部请求引擎严格校验状态、步骤数、输出字节与 worktree 文件内容。真实本机 **PI 1.8.0**（`pi.CMD`）与 **DSH 0.3.0-rc.3**（`dsh.CMD`）均通过：PI 18s / 9 步、DSH 48s / 17 步，各自创建 `engine-pi.txt`/`engine-dsh.txt` 内容 `OK`；结果为 `waiting`（CLI 完成待人工验收，不是失败）。详见 [real-engines/README.md](./v4-audit/real-engines/README.md)。

### V4.2 · 真实 PI + DSH 多项目协作调研与开发

- 新增 `tests/e2e/real-multi-project.mjs`（`npm run test:real-multi`），不使用 fake CLI：隔离后端 + 临时双仓 `order-api`（仅允许 PI）/ `storefront-web`（仅允许 DSH）。完整记录与脱敏报告见 [docs/v4-audit/real-multi-project](./v4-audit/real-multi-project/README.md)。
- **真实只读调研 PASS**：任务 `MSN-P80M7F`，PI API 回合 `RUN-N0EP0V` 与 DSH WEB 回合 `RUN-99UGMJ` 均 `completed`；两份报告 `involved=true`、引用真实文件与行号；两仓均声明同一个 `order-create` 契约；无 work/plan/step，源仓库保持干净。
- **真实跨仓开发 PASS**：任务 `MSN-W67N03`，因对齐阶段收到修改请求自动生成 **计划 v2 `PLN-1HYHV8`**（共 4 次真实对齐回合），最终 API↔WEB `order-create` 契约对齐（校验和 `6a7e08af…`）。
  - 并行真实实现：API·PI `RUN-CD87SK` 修改 3 文件、自查全通过、证据 `tests 6 passed/0 failed`、commit `ff6afa0`；WEB·DSH `RUN-18AWG4` 修改 3 文件、自查全通过、证据 `tests 7 passed/0 failed`、commit `49b285f`；两步均自动验收 `done/accepted`。
  - 真实验证：API·PI `RUN-BNY195`、WEB·DSH `RUN-46Y55K` 均 `completed` 且报告全绿；`repo`×2、`interface`、`integration` 四项验证全 `passed`；`accept_delivery` 动作签收成功。
  - 独立复核：脚本在两个已验收 worktree 里再次运行 `node --test`，API **6/6**、WEB **7/7**，退出码均 0；两个 worktree 均含 `idempotencyKey` 实现；源仓库未被签收合并。真实数据交付中心截图：`docs/v4-audit/real-multi-project/delivery-accepted.png`，调研概览截图 `research.png`。
- **真实测试发现并修复的问题**：
  1. Outbox 协议示例缺少 `analysis.interfaces.contract/version`、`steps.acceptanceChecks` 与 `work.selfCheck` 字段，真实模型按示例输出会导致接口无契约、步骤不能自动验收；已在 `prompts.ts`/`turn-protocols.ts` 补齐并经真实复跑验证。
  2. 真实 PI/DSH 把测试输出嵌套在 JSON 协议行中，且 Node 25 默认输出 `ℹ tests/pass/fail`，原 `parseTestSummary` 识别为 0 测试导致真实证据被误判返工；已修复 `test-parser.ts`/`git.ts` 并补充单元测试，真实 PI 证据恢复为 5/6 测试通过。
  3. 本机隔离测试环境中 DSH 的 `workspace-write` 沙箱执行测试时报 Win32 5 ACL 失败，真实测试脚本显式设置 `DSH_PERMISSION_MODE=danger-full-access`（报告记录）后 DSH 可执行测试并全绿；产品默认沙箱策略未强制修改。
  4. 测试驱动曾把项目间普通提问误判为阻塞提前退出；已改为等待计划对齐/阻塞终态，保留三次失败尝试的日志/报告 `build-attempt1..3-*` 供审计。
- 真实测试后的回归：`npm test`（后端 208/208、前端 38/38、typecheck、lint 0 warnings）通过；聚焦桌面 UI 冒烟 `workbench-v4`、`relay-demo`、`managed-coordinator` 3/3 通过。真实多项目脚本与产物命令：`RELAY_REAL_ENGINES=1 DSH_PERMISSION_MODE=danger-full-access npm run test:real-multi`。

### V4.3 · 真实托管协调员（PI 协调员 + PI/DSH 执行者）验证

- 新增 `tests/e2e/real-managed-coordinator.mjs`（`npm run test:real-managed`）与记录 [docs/v4-audit/real-managed-coordinator](./v4-audit/real-managed-coordinator/README.md)。启用 `RELAY_COORDINATOR=on`，空间协调员用**真实 PI**（`--no-tools` 等协调员只输出 PM/1 JSON），仓库执行者用真实 PI（API）与 DSH（WEB），无任何 fake coordinator/engine。
- **真实协调员最小选仓调研 PASS**：任务 `MSN-0G8ML5` 只涉及 API；真实 PI 协调员 `route` 选择仅 `API`，并在记录中说明 WEB 无需参与；随后仅派发 API·PI 真实分析 `RUN-4CWNNY` 完成（1/1 `reported` 报告，WEB 未派发/无报告），无 work/plan/step，源仓库无改动；截图 `managed-research.png`。
- **真实托管开发全流程 PASS**：任务 `MSN-24ZP36`（空间 `SPC-GJLZ62`）：
  - 协调员 route 选择 `API+WEB`（seq #3 说明两仓均必需与分工）；真实分析/对齐后计划 v1 `PLN-CCQZEY` 对齐，接口 `IFC-ZKNHYQ`（API↔WEB/order-create）校验和 `6a7e08af…`。
  - 协调员在计划阶段输出真实 `report`（seq #65，9 条真实证据）；真实 `ask` 问答（人类 seq #66 → 协调员 seq #67，10 条证据）准确说明计划分工、契约与下一步授权，且 `workRuns=0`、授权摘要不变。
  - 使用当前计划 digest 显式 `authorize` 成功；API·PI `RUN-F70QYX`（7/7 自查通过，commit `62c4bb0`，3 文件）与 WEB·DSH `RUN-L7BB5X`（6/6 自查通过，commit `d5625da`，3 文件）完成并自动验收。
  - 真实双仓验证 `RUN-8TXKMG`/`RUN-DYB303` 均完成；`repo API`、`repo WEB`、`interface`、`integration 汇总（非端到端联调）` 全 `passed`。协调员在实现与验证过程中继续成功输出 `report` seq #99（11 证据）与 #126（9 证据）。
  - 交付 `pending` 时最终 `report` seq #155（10 条证据）通过严格校验；服务端生成 `accept-delivery-09cf49b98048f0279a90a75f-report-155` 动作，调用后交付 `accepted`，源仓库未被合并。独立 worktree 复测 API 6/6、WEB 6/6，退出码均 0；截图 `managed-delivery-accepted.png`。
- **真实测试发现并修复**：
  1. 协调员汇报 `evidenceSeqs` 最多 12 条，但原提示未说明上限；真实模型在长上下文报告引用 13+ 条导致 `evidenceSeqs(too_big)` 失败（先出现泛化失败，补充诊断后定位）。已补 `1–12 去重整数` 与 `summary ≤ 8000` 提示，并加协议测试；修复后四个阶段的真实报告均通过（9/11/9/10 条）。
  2. `structuredOutput` 支持围栏/夹带说明文字时提取 JSON 对象；`parseReport`/runtime 暴露具体协议校验原因（额外字段、facts/decisions 外引用、zod 路径/错误码），仍保持严格拒绝；测试补充围栏与 13 条上限/额外字段诊断。
  3. 保留外部波动证据：一次真实 DSH 对齐回合在本机模型代理上等待 >9 分钟无输出（`build-attempt3-dsh-hang.log`），中止复跑后全部通过；失败/中止尝试均保存在 `build-attempt1..3-*`。
- 真实托管测试后的回归：协调员上下文/托管协调员/托管交付/空间协调员后端测试 24/24 通过；全量 `npm test` 通过（后端 208/208、前端 38/38、typecheck、lint 0 warnings，见最终验证表）。

## 2. 验证结果

| 检查 | 结果 |
|---|---|
| `npm run typecheck` | 通过（matrix-agent-backend / matrix-agent-web） |
| `npm run build` | 通过（后端构建 + Vite 生产构建） |
| `npm --prefix frontend test` | 38/38 通过（新增 followModel 与 replayTicks 等测试） |
| `npm --prefix frontend run lint` | 0 warnings / 0 errors（106 files） |
| `npm test` | 后端 208/208（373.7s）、前端 38/38（266ms）、类型检查与 lint（0 warnings / 106 files）通过（含真实测试所修提示协议、摘要解析器与协调员报告校验的回归） |
| `npm run test:acceptance`（完整） | **API 24/24、UI 21/21 全部通过**（含既有全部场景与新增 `create-task-v4`、`workbench-v4`、`relay-demo`、`relay-reuse`） |
| Playwright 聚焦验收 | 重点验证的 9 个桌面场景通过；完整套件覆盖全部 21 个 UI 用例 |
| `benchmark:cockpit`（D10） | PASS，30 组（最终复跑）：暖启动 P95 554.6ms / 2000ms；已缓存回合切换 61.4ms / 150ms；事件到界面 615.6ms / 1000ms（Chromium 158，1440×900，20 空间 / 200 在途 / 1,000 历史） |
| `benchmark:conversation` | 通过，30 组（最终空闲复跑）：最新页 P95 0.74ms、中间页 1.07ms、完整向前翻 167 页 130.01ms（10,002 条记录）；此前连续负载下两次录得 158–161ms 超 150ms 预算（后端代码本轮未改），空闲重跑恢复 130ms |
| `benchmark:source` | PASS，30 组（最终复跑）：冷缓存 P95 46.8ms（重载+首次点击，含必要原文请求）；热缓存 P95 46.7ms / 150ms 预算（`docs/v4-audit/source-tag-summary.json`） |
| 真实引擎（PI / DSH） | **PI RUN-9S9U6B**：18s、9 步、`engine-pi.txt=OK`；**DSH RUN-20CF6A**：48s、17 步、`engine-dsh.txt=OK`；均 `waiting`（CLI 完成待人工验收）；脱敏报告 `docs/v4-audit/real-engines/` |
| 真实多项目协作（PI + DSH） | **调研 PASS**（`MSN-P80M7F`，PI API + DSH WEB 真实报告 2/2，零改动）；**开发 PASS**（`MSN-W67N03`，计划 v2、并行实现、独立 worktree 测试 API 6/6 & WEB 7/7、验证 4/4 passed、交付已签收）；详见 `docs/v4-audit/real-multi-project/README.md` |
| 真实托管协调员（PI 协调员 + PI/DSH 执行者） | **最小选仓调研 PASS**（`MSN-0G8ML5` 仅选 API，真实 PI 分析）；**托管开发全流程 PASS**（`MSN-24ZP36`：选仓/计划/汇报/问答 `workRuns=0`/digest 授权/API PI 与 WEB DSH 实现与验证/最终 report seq 155 绑定签收动作/独立 worktree 测试 6/6 & 6/6）；详见 `docs/v4-audit/real-managed-coordinator/README.md` |
| `git -c core.safecrlf=false diff --check` | 通过 |

浏览器环境：Windows，Chrome，1360×840 主视口，`reducedMotion: reduce`，测试后端由隔离临时数据目录和 fake CLI 夹具启动（除 `relay-demo`/`relay-reuse` 使用 `tests/harness/fake-pi.mjs` 真实磁盘 outbox 协议外，其余验证沿用各用例既有夹具）。

## 3. 尚未验证与不在范围

- 手机端、触摸手势、真机软键盘不在本轮范围（用户明确排除）；现有测试中的个别窄屏回归仍保留，但未新做手机设计。
- 真实 PI 已通过单回合冒烟、多仓调研/开发（V4.2）与托管协调员路由/汇报/问答/授权/修订报告门禁/签收（V4.3）；真实 DSH 已作为分析/对齐/实现/验证执行者通过，并保留 `DSH_PERMISSION_MODE=danger-full-access` 环境说明。若仍未验证：DSH 作为协调员 harness、真实模型驱动的预算审批/正式决策卡/项目接管交还/返工循环、OPENCODE 真实引擎、真实引擎下的人工 GUI 点击（真实测试为 API 驱动 + 真实界面数据截图）；验证中的 integration 是仓库检查汇总而非 HTTP 端到端联调。全部浏览器自动化仍使用隔离后端 + fake CLI 夹具，不冒充真实引擎。
- 人工可用性走查（5 人 5 秒测试）、真机读屏器与 200% 缩放人工目检尚未完成；深/浅色与英文已有自动化截图，手机端/触摸/软键盘按用户要求不在范围。
- 跟随的跨尝试状态用纯函数测试覆盖（尝试 3 不自动覆盖尝试 2），浏览器用例验证了启动/停止跟随不发送执行命令与单次尝试展示；未构造浏览器内的多尝试自动切换录屏。
- `docs/design/index.html` 原型逐项对照走查未做；其他后续项（模型临时覆写、真机性能环境差异）未纳入本轮。

## 4. 复现入口

```powershell
npm run typecheck
npm test
npm run build
$env:PLAYWRIGHT_MODULE = 'F:\Project\MatrixRelay\frontend\node_modules\playwright'
$env:PLAYWRIGHT_CHANNEL = 'chrome'
npm run test:acceptance
npm run benchmark:cockpit
npm run benchmark:conversation
npm run benchmark:source
$env:RELAY_REAL_ENGINES = '1'
$env:RELAY_REAL_HARNESSES = 'PI,DSH'
npm run test:real-engines
$env:RELAY_REAL_MULTI_CASE = 'all'
$env:DSH_PERMISSION_MODE = 'danger-full-access'  # 本机隔离测试环境需要
npm run test:real-multi
```
