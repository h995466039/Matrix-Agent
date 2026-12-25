# Matrix Studio Agent IDE 架构与路线图

> 基线：`main`（Tauri 2 桌面壳 + Fastify/Node 本地控制面 + React 19 Studio，SQLite v30）。
> 目标：在不放弃多仓会话、计划授权、审批、证据与签收的前提下，补齐与 Orca 对齐的终端、Monaco 编辑器、内嵌浏览器和 SSH 远程能力，使 Matrix Studio 从治理工作台升级为 Agent IDE。
> 本文只描述设计与落地顺序；括号内为现有代码落点，新增文件路径为建议落点。

## 0. 结论与必须最先解决的阻断

当前不是“缺四个 UI 功能”，而是执行边界尚未成立。以下五项未完成前，**不得打开任何新的 IDE 执行器**（`STUDIO_FEATURES.terminal / ssh / browser / editor` 必须保持 `false`）：

| 阻断 | 现状（代码） | 必须达到的目标（P0） |
| --- | --- | --- |
| 代理 token 可自批/改配置 | 全服务共用一个 `RELAY_AUTH_TOKEN`（`backend/src/app.ts`）；`/api/*` 与 `/mcp` 同一权限；`backend/src/control-plane-skill.ts` 与 `backend/src/collaboration/turns.ts` 把同一 token 写入工作树 `.relay/control-plane.json`；MCP 暴露 `decide_approval`、`update_config`、`api_request`、`unlock_project` 等（`backend/src/mcp/tools/`） | 分离 `operator` / `agent` / `service` 主体；代理只能拿按运行签发、短时效、限定 scope 的受限 token；代理调用审批、配置、引擎/供应商、SSH 主机、解锁、工具执行等路由一律 403；MCP 工具按主体裁剪，`api_request` 不得绕过策略；工作树不再出现平台 token |
| 代理子进程继承用户/平台密钥 | PI/DSH/OpenCode 启动普遍传 `env: process.env`（`backend/src/harnesses/drivers.ts`、`backend/src/adapters.ts`、`backend/src/process.ts`、`backend/src/harnesses/probe.ts`）；`backend/src/coordinator-runtime/engine.ts` 仅做局部过滤且放行供应商密钥 | 所有子进程统一经白名单环境构造器：默认不继承任何密钥；不注入 `RELAY_AUTH_TOKEN`、`MATRIX_STUDIO_KEY_*`、SSH/Git 凭据、Cookie、代理口令；仅按本次运行显式注入所选引擎推理所需的最小凭据（优先短期凭据或本地凭据代理） |
| worktree 被当成安全沙箱 | `backend/src/git.ts`、`backend/src/safety.ts` 只保证 worktree 路径合法；`backend/src/studio/locks.ts` 与旧 `projects.writer_lock`、V5 写路径未统一；代理进程与用户同权限，可读其他仓库、`backend/data/relay.db`、home 与网络 | 明确“worktree 仅是工作区布局隔离，不是安全沙箱”，UI/文档不得再宣称安全隔离；P0 禁止把平台凭据放入工作树、统一项目写锁、限制代理可用 API；P1 将代理写/命令执行迁入独立 OS 权限沙箱（低权限账号/AppContainer/Job Object 等）后才允许声明文件与网络范围生效 |
| 日志与记录未统一脱敏 | `backend/src/logs.ts` 的 `RunLogWriter` 原样落盘；`backend/src/conversation/public-text.ts` 只覆盖公开对话输出；`backend/src/studio/tools.ts` 的终端 buffer、浏览器 records、`desktop-backend.log`（`src-tauri/src/lib.rs`）、Fastify 请求日志、诊断日志与错误响应可能带 token/Authorization/Cookie/私钥 | 建立单一脱敏模块与“已知密钥注册表”，在**写入 ring/文件/DB/artifact/SSE/错误响应前**统一脱敏；流式输出保持可稳定前缀；请求日志永不记录认证头、查询串 token、请求正文；日志目录 0700、文件 0600；用金丝雀密钥做自动化扫描 |
| 发布未签名 | `src-tauri/tauri.conf.json` 未配置 Windows 签名；`scripts/package-portable-desktop.mjs` 只生成 SHA-256；`scripts/verify-studio-release.ps1` 的 `-RequireSignature` 是可选参数；`docs/DESKTOP_BUILD.md` 明确未签名 | 便携 EXE 与 NSIS 安装包必须 Authenticode 签名并带时间戳；ZIP/manifest 用发布密钥（minisign/GPG）签名；`verify-studio-release.ps1 -RequireSignature` 成为发版硬门禁并在 CI/发版脚本中强制；密钥不入库、可轮换；未通过签名的构建只能标记为本地开发构建 |

> 威胁模型：要防的是被提示注入/失控的代理 CLI、不可信仓库内容、恶意网页、以及通过浏览器发起的本机/远程攻击。**同一 OS 用户的恶意本地程序不在 P0–P1 的完全防御范围内**；能读同一用户目录的程序仍可能读数据文件，最终靠 P1 独立执行账号/沙箱收敛。

## 1. 目标架构与边界

```mermaid
flowchart TB
  subgraph UI["Tauri 桌面壳 (Rust)"]
    Main["主窗口 Studio React<br/>仅持有 operator 会话"]
    Preview["受控预览 WebView<br/>独立 label，无 Tauri 权限"]
    Native["原生确认框/通知/文件对话框"]
  end

  subgraph CP["Node 本地控制面 (Fastify, 唯一权威)"]
    Auth["Principal / Token / Route Policy"]
    Lock["WriteLease 项目写锁 + Fencing"]
    Approve["ActionApproval 人工确认"]
    Gov["会话/计划/证据/签收/多仓治理"]
    Gateway["ToolGateway + 工具 API"]
    Redact["SecretStore + 统一脱敏"]
    DB[(SQLite v31+ / artifacts / redacted logs)]
  end

  subgraph TH["Tool Host (独立子进程, 无平台密钥)"]
    PTY["终端 (node-pty / ConPTY)"]
    SSH["SSH (ssh2)：连接/终端/转发"]
    BR["受控浏览器 (CDP, 独立 profile)"]
    FS["工作区文件 IO/监视"]
  end

  Agent["代理 CLI (PI/DSH/OpenCode)<br/>受限 token，仅 agent API/MCP"] --> Auth
  Main -->|operator token| Auth
  Main --> Gateway
  Native -.确认摘要.-> Approve
  Preview -->|仅预览 URL，不触达控制面| PTY
  Auth --> Lock --> Approve --> Gov
  Gateway --> Gov
  Gateway -->|本地 IPC, 无网络监听| TH
  Gov --> DB
  Redact --> DB
  PTY --> WS["鉴权工具通道 (ticket + WebSocket)"]
  BR --> WS
  WS --> Main

  SSH -->|host key pin| Remote["SSH 远端<br/>remote helper + 远程 worktree (P2)"]
  BR -->|独立 profile/出站策略| Web["本地 dev server / 允许的外部站点"]
```

边界规则：

- **控制面只做授权与状态**：所有权限、锁、审批、证据、交付只由 `backend/src` 判定；Tool Host 只执行已授权的句柄命令，不理解业务规则，也不监听公网端口。
- **Tauri 只做桌面宿主**：窗口、原生确认、主窗口 token 注入、独立预览 WebView、退出清理。Tauri 文件系统/Shell 能力不暴露给远程内容；新预览 WebView 不加入 `src-tauri/capabilities/default.json` 的 `main` 能力集。
- **代理与控制面隔离**：代理只走受限 agent 路由/MCP；不得访问 operator API、控制面静态页面、Tool Host IPC、SQLite、密钥库和工作树内的连接文件。
- **执行层独立**：`backend/src/tool-host/` 作为独立 Node 子进程启动（stdin 管道 JSON-RPC + 随机握手，不监听 TCP），崩溃不拖垮控制面；父进程死亡时由 Job Object/管道断开触发整树清理。P1 若 `node-pty` 在打包 Node 上不可用，可将其替换为 Rust `portable-pty` sidecar，协议不变。
- **功能开关**：`backend/src/studio/catalog.ts` 的 `STUDIO_FEATURES` 增加 `editor`，工具能力按实际执行器探活结果开放；`backend/src/studio/tools.ts` 现有 stub 保留响应语义（`409 ACTION_NOT_AVAILABLE`）作为降级。

## 2. 权限模型

### 2.1 主体、Token 与路由策略

新增 `backend/src/auth/`（`principals.ts`、`tokens.ts`、`policy.ts`、`route-policy.ts`）。

| 主体 | 获取方式 | 能力 | 禁止 |
| --- | --- | --- | --- |
| `operator` | Tauri 启动时生成随机密钥经 stdin/管道交给后端，只注入主窗口（`src-tauri/src/lib.rs` + `desktop-bridge.js`）；浏览器开发态用显式环境变量；仅存哈希，不写盘 | 全量 Studio/治理操作；批准审批与计划授权；配置与供应商；SSH 主机/凭据；创建终端、编辑器保存、Git、浏览器、远程项目；强制解锁 | 不能被代理获取或冒充；敏感操作仍需二次确认 |
| `agent:<attemptId>` | 每次运行/尝试由后端签发，绑定 `cid/spaceId/projectId/worktreeId`、允许操作、路径前缀、`exp`（分钟级）、`jti`；可撤销；存哈希 | 读本会话可见投影与自有证据；提交输入/方案/变更提议；创建 `approval_request`；发布脱敏摘录；受限文件读写（P1 沙箱后） | 审批/决定计划/写配置/改引擎与供应商/管理 Agent 与项目/解锁/SSH 主机与连接/终端输入/浏览器控制/Git push/创建 token/读取其他会话 |
| `service` | Tool Host 启动握手密钥与每次请求 nonce | 仅执行控制面下发的工具命令与回报状态/输出 | 调用 REST/MCP；读取 operator token |
| `remote-helper` | SSH host key 固定 + 连接级 nonce + helper 版本/哈希校验 | 远端 worktree/文件/命令执行（P2） | 自行决定授权、访问远端允许根之外路径 |

落地要求：

- `backend/src/app.ts` 的全局钩子改为统一 `authenticate` + `authorize`；路由注册时声明 `principal: 'operator' | 'agent' | 'any'` 与 scope 规则，未声明的写路由启动即失败（路由清单测试）。认证始终开启，桌面模式不再无鉴权；拒绝非回环 `Host`/跨源请求；token 仅走 `Authorization` 头，SSE/WS 改为短时效一次性 ticket，不接受长期查询串 token。
- 代理 MCP 与 operator MCP 分离：现有 `/mcp` 仅接受 operator；新增仅本机受限入口（如 `/agent-mcp`）按工具级 `agentAllowed` 过滤。`decide_approval`、`update_config`、`api_request`、`unlock_project`、引擎配置、审批/计划决定类工具对代理隐藏且服务层二次拒绝；`api_request` 也必须经过同一 principal 与策略钩子，不能 `app.inject` 绕过。
- `withStudioIdempotency`（`backend/src/studio/routes.ts`）当前 `ACTOR='local'`，改为按 principal + scope 记账；所有审计记录写入 `actorId/principalKind/attemptId`。
- 移除 `.relay/control-plane.json` 中的 token；工作树只保留无密 `.relay/context.json` 与只读 skill。代理如需调用控制面，使用受限 token 与独立地址（token 由运行环境注入或受限文件提供，绝不包含 operator 权限）。

### 2.2 项目写锁（统一所有写入口）

现状：`backend/src/studio/locks.ts` 的 `studio_project_locks` 只覆盖 Studio 项目动作/Git，旧 `RunManager` 用 `projects.writer_lock`，V5 尝试另行检查，存在跨会话漏锁。

目标：新增 `backend/src/locks/write-lease.ts`，由同一服务管理并兼容旧列：

- 字段：`projectId, holderKind(conversation|agent|terminal|editor|remote|legacy), holderId, conversationId, leaseUntil, fencingToken(递增), acquiredAt`。
- **写入前必须持锁**：V5 写步骤派发与结算、旧 `RunManager` 预留、Studio `project-actions`、`git/actions`（stage/commit/switch）、编辑器保存、项目内终端输入、受控命令、远端 helper 写入。只读调查/证据读取/Git status 不取锁。
- 终端/编辑器打开即登记为 pending holder 或首次写操作取锁；同一项目已存在其他 holder 时返回 `409 WRITER_LOCK_CONFLICT`，UI 显示持有者并提供只读模式；释放时机为关闭/尝试结算/租约到期。续租失败或 fencing 过期后拒绝落盘。
- `projects.writer_lock` 保留为兼容只读镜像，由统一服务更新；强制解锁仅 operator，必须经审批确认并写审计。

### 2.3 审批确认

- 新增通用 `action_approvals`（`backend/src/approvals/` 或扩展 `ApprovalService`，不破坏旧 `approvals` 表）：`requestedBy(principal)`、`action`、`resource`、`scope`、`argsDigest`、`expectedHead/patchHash/indexDigest`、`expiresAt`、`nonceHash`、`state`、`decidedBy`。
- **申请与确认分离**：代理只能创建申请；只有 operator 能确认，且确认必须绑定不可变摘要与一次性 nonce。桌面端用 Tauri 原生确认框（`Native`）展示目标路径、命令/Diff、网络目标、凭据引用与影响范围；Web 开发态退化为服务端确认页 + 二次输入。确认 token 只由后端校验。
- 必须审批的动作：任何 `decide_approval`/计划授权/签收等既有决定；配置/供应商/引擎与原生配置写入；强制解锁；SSH 主机新增或 host key 变更；端口转发；访问私网/非 localhost 的浏览器目标；写 worktree 之外的路径；Git push/merge；启用/关闭安全功能开关；远程 worktree 创建/删除；读取或注入凭据。
- 审批拒绝、过期或摘要变化后，原确认不可复用；执行前重算摘要（防止 TOCTOU）。代理不能通过 `api_request`、REST 别名、MCP 工具或 UI 隐藏路径自批。

### 2.4 文件、网络与凭据范围

| 范围 | 规则 |
| --- | --- |
| 文件（控制面策略） | 以 canonical realpath 的已登记 worktree/项目根为界；拒绝 `..`、绝对路径、盘符、UNC、符号链接与 Windows junction/reparse point 逃逸；只读与写白名单分离（授权中的 `allowedPaths`）；`.git` 内部（hooks/config/objects）、`.relay` 密钥类文件、数据目录、插件/引擎配置默认只读或拒绝；单文件大小、二进制、行数上限 |
| 文件（强制隔离） | 上述是策略检查，不是沙箱。P1 起代理写入/命令在低权限隔离账号或 AppContainer 内运行，只授予 worktree 读写、源仓只读、无 home/数据目录权限；未启用隔离执行器的机器只能运行“受信任本地引擎”路径并在 UI 明确标注 |
| 网络（代理/工具） | 默认拒绝出站；P1 通过受管出站代理放行显式 host:port/URL 白名单，阻止回环、链路本地、私网与云元数据地址（除非 operator 显式批准）；代理不拿代理口令，由 Tool Host/沙箱注入短期凭证 |
| 网络（浏览器） | 仅 `http/https`；主文档与重定向逐跳校验；默认禁止 `file:`、`chrome:`、`javascript:`、`data:` 顶层导航；默认阻止访问控制面 `127.0.0.1:4080`、私网与元数据地址；本地 dev server 预览需 operator 明确确认端口与目标 |
| 凭据 | operator token 只存在内存/受保护会话；供应商密钥、SSH 私钥/密码、Git 凭据存 OS 凭据库（Windows Credential Manager/DPAPI 等）或加密存储，API 只返回 `configured` 状态与引用；子进程与日志永远拿不到明文平台密钥；`SecretStore` 登记所有已知密钥供脱敏器替换 |

## 3. 终端（本地 PTY / ConPTY 与远程 SSH）

**模块**：`backend/src/tools/terminal/`（服务、PTY 宿主、环境白名单）；路由保留在 `backend/src/studio/tools.ts` 现有 `/api/v1/studio/conversations/:id/terminals...`，实现替换 `controlledExecutorUnavailable`；前端替换 `frontend/src/studio/tools/TerminalWorkbench.tsx` 占位，引入 `@xterm/xterm` + fit addon，接入 `frontend/src/studio/bench/WorkbenchPanel.tsx` 与 `frontend/src/features/studio/p2/P2DockSections.tsx`。

**API**（沿用现有契约，补充流通道）：

- `POST /studio/conversations/:id/terminals` `{scope,shell?,hostId?,cols,rows}` → `{terminalId,state,seq}`；`scope` 解析到项目/worktree 时同时校验写锁。
- `GET /studio/conversations/:id/terminals/:tid?after=` → 增量输出与 `nextOffset`、状态；`POST .../actions` `{seq,action:'input'|'resize'|'close',data?,cols?,rows?}` 按 `seq` 去重，过期 409。
- 新增 `POST .../terminals/:tid/ticket` → 一次性 WS ticket；`WS /api/v1/studio/conversations/:id/terminals/:tid/stream` 推送输出/状态，输入仍可走带 seq 的 REST 或 WS 并服务端去重。
- `hostId` 存在时走 SSH 通道（见第 6 节），复用 SSH 连接池但每个窗格独立 channel/PTY 与输出序号。

**数据流**：operator 创建 → 校验会话/scope/写锁/shell 白名单 → Tool Host 以最小环境启动 ConPTY（Windows 默认 `pwsh`/`powershell`，POSIX 默认用户 shell 白名单）→ 输出进入有界 ring（内存/最多 5 MiB 或 5000 行，先脱敏）→ WS 增量推送 → xterm 渲染；输入先做脱敏记录（日志不落明文输入），检查 seq 与锁后写入 PTY。

**进程与清理**：每窗格独立 PTY；Windows 用 Job Object + `taskkill /T /F` 回退（现有 `backend/src/process.ts` 保留），POSIX 用独立进程组；关闭动作先挂断/发送退出信号，超时强杀整树；会话关闭、应用退出（`app.ts onClose` 与 Tauri `RunEvent::Exit`）、Tool Host 崩溃时清理；重启扫描将未关闭终端标记 `lost`，禁止自动重放断线前输入命令，只能由用户新建。

**安全约束**：仅 operator 可创建/输入/调整终端；代理不能创建或驱动终端；终端不是命令沙箱，项目内终端作为写锁 holder 防止与代理并发写；shell 只允许配置白名单，cwd 固定为 canonical worktree；环境白名单排除全部平台密钥与 SSH Agent socket（远程 SSH 认证由后端显式完成）；回放只读且禁用输入；输出/摘录仅内存 ring + 用户主动摘录（经脱敏与 `tool-excerpt` 证据校验）。

## 4. Monaco 编辑器

**现状**：`frontend/src/studio/bench/FileTab.tsx` 只读展示证据文件；`backend/src/studio/scope.ts` 提供 `/studio/conversations/:id/evidence/file(s)`；`WorkbenchPanel.tsx` 只有详情/终端/浏览器/Git 页签，没有可写编辑器。

**模块**：后端新增 `backend/src/studio/editor.ts`（或 `backend/src/tools/workspace/files.ts`），复用 `studio/tools.ts` 的 `resolveScope`、`safeRelativePath`、`StudioLockService`；前端新增 `frontend/src/studio/editor/EditorWorkbench.tsx`，引入 `monaco-editor`（worker 本地打包，不走 CDN，按需加载语言），作为 `WorkbenchPanel`/停靠区新页签，保留 `FileTab` 作为历史证据只读视图。

**API**（新增，挂 `/api/v1`，写操作要求 `Idempotency-Key`）：

- `GET /studio/conversations/:id/workspace/tree?scope=...`：基于 `git ls-files` + 未跟踪文件生成树，限制深度/数量，跳过 `.git`、忽略规则、二进制与超限文件。
- `GET /studio/conversations/:id/workspace/file?scope=...&path=...`：返回 UTF-8 内容、行、字节数、`version`（内容+元数据哈希）、`head`、是否截断/二进制。
- `PUT /studio/conversations/:id/workspace/file` `{scope,path,expectedVersion,expectedHead,content}` → `{path,version,sha256,bytes,head}`；版本不匹配返回 `409 VERSION_CONFLICT`，不覆盖。
- 可选 `POST .../workspace/file/preview` 返回统一 Diff 供确认；实时刷新复用现有 `GET /studio/conversations/:id/git/diff` 与 `studio.tool.updated` 事件（只传定位与状态）。

**数据流**：选择会话/项目/worktree → 树/文件读取 → Monaco 按 `conversationId/projectId/worktreeId/version` 建 model，脏状态仅在前端 → 保存时后端复核 operator、scope、写锁、`expectedHead/version`、路径与符号链接 → 原子写（临时文件 + rename，保留权限）→ 更新版本并写审计/变更记录 → 通知其他窗格与 Git 视图；外部变更经文件监视或下次读取检测，冲突时提供“重新加载/保留本地并重新对比”，禁止静默覆盖。

**安全与清理**：不走 Tauri fs/`file://`，避免绕过控制面；拒绝 `.git` 内部、`.relay` 密钥文件、数据目录、项目根外路径与链接/reparse 逃逸；默认最大读取 2 MiB、保存 2 MiB（单路由 body limit 4 MiB），二进制只读；文件监视器在页签/会话关闭时释放；不自动运行格式化/脚本/LSP 外部进程；引用到草稿/证据的片段必须脱敏；代理写文件不走编辑器 API，只能经计划授权、写锁与证据流程（P1 沙箱内）。

## 5. 内嵌浏览器

### 5.1 Tauri 内嵌 WebView 与本地浏览器 CDP 对比

| 维度 | Tauri 子 WebView（WebView2/系统 WebView） | 本地 Chromium/Edge + CDP（Tool Host 管理） |
| --- | --- | --- |
| 隔离与 profile | 与应用共享 WebView2 数据目录，Cookie/缓存可能与应用互通；需独立环境与严格导航策略 | 独立 `--user-data-dir`、独立缓存/下载/扩展禁用，可按会话临时 profile 并关闭即删 |
| 自动化与录制 | 无稳定跨平台 CDP；难以读取 Console/Network/DOM 快照与注入选区脚本 | CDP 原生支持导航、截图/串流、Console/Network、DOM/无障碍树、选择器与输入 |
| 安全边界 | 新窗口需从 `capabilities/default.json` 移除权限；仍受应用 WebView 环境与 CSP 影响，远程内容风险高 | 进程隔离，不接触 Tauri IPC；可用代理/启动参数/权限策略限制；需防范 SSRF 与下载 |
| 跨平台与打包 | 复用系统 WebView2，体积小；macOS/Linux 行为差异大 | 需系统 Chrome/Edge 或随包 Chromium（体积大、版本需固定并记录）；CDP 行为一致 |
| 用户登录/交互 | 适合本地可信页面与人工预览，交互顺滑 | 可无头/有头运行，登录态需用户手工配合；适合证据与受控自动化 |
| 崩溃与清理 | 与主 WebView 同宿主，异常可能影响主窗口 | 独立进程可单独击杀与重启，需处理孤儿进程 |
| 结论 | **仅用于 operator 的可信本地预览**（如 `http://127.0.0.1:<devPort>`），无 Tauri 权限、无自动化 | **受控浏览器与 Agent/证据的唯一实现**，承载既有 `/browsers` API 与 Console/Network 记录 |

**选型：混合模式**。主窗口不内嵌任意外部网页；operator 的“预览”页签用 Tauri 独立子 WebView/独立预览窗口（无 capability、独立 profile、URL 由后端签发一次性预览票据并导航拦截）；“受控浏览器”页签用 Tool Host 启动的独立 Edge/Chrome（`playwright-core` 或等价 CDP 客户端，检测并记录浏览器版本；无法找到浏览器时明确报不可用，不静默回退），页面画面通过 CDP screencast 帧 + 鉴权 WebSocket 显示在 Studio 画布，输入事件经同一通道转发。

### 5.2 模块、API、数据流

**模块**：`backend/src/tools/browser/`（进程、CDP 会话、URL 策略、记录收集）；替换 `backend/src/studio/tools.ts` 的浏览器 stub；数据表 `studio_browsers` 已有，增加记录表或分页 JSON 上限。前端替换 `frontend/src/studio/tools/BrowserWorkbench.tsx` 与 `frontend/src/features/studio/p2/P2BrowserSection.tsx` 的不可用占位。

**API**（沿用现有）：

- `POST /studio/conversations/:id/browsers` `{scope,url}` → `{browserId,pageRevision,title,url}`。
- `POST .../browsers/:bid/actions` `{pageRevision,action: navigate|back|forward|refresh|select|comment|close, url?,selector?,comment?}`；每次主文档导航递增 `pageRevision`，陈旧操作 409。
- `GET .../browsers/:bid/records?pageRevision&kind&after` → `{records,nextAfter}`，`kind=console|network|selection|comment`，按 `seq` 增量；新增 `POST .../ticket` + WebSocket 用于 screencast/输入/状态。
- Tauri 预览命令：`preview_open {url, ticket}` / `preview_close`，只接受后端签发的票据，不暴露给远程页面内容。

**数据流**：创建时校验 scope 与 URL 策略 → Tool Host 以脱敏环境启动浏览器、附着 CDP、创建独立上下文 → 页面导航/选择/注释更新 `pageRevision` 与记录（先脱敏再入库）→ Studio 通过 WS 消费画面与记录；截图/记录可经 `tool-excerpt` 进入会话引用。Agent 在 P1 仅能读取经审批的脱敏快照/摘录，不能直接控制浏览器；operator 可操作并手工确认敏感目标。

**进程清理**：关闭时 `Browser.close`/context close 并等待，再终止进程树；删除临时 profile 与下载目录；端口/调试通道释放；会话关闭、应用退出、Tool Host 崩溃均执行清理；重启后浏览器记录标记关闭，不自动恢复页面或重放导航。

**安全约束**：禁止访问 `127.0.0.1:4080`、控制面端口、云元数据与默认私网；重定向与子框架逐跳校验，弹窗与下载默认拒绝（下载仅进临时隔离目录且不作为证据直接引用）；证书错误阻断；禁用扩展、剪贴板/摄像头/麦克风/定位权限、密码保存与自动填充；Cookie/Authorization/查询串中的敏感值在记录与摘要中脱敏；本地 dev server 预览仅 operator 明确确认端口后放行，且仍阻断控制面端口；绝不能让受控网页获得 operator token 或 Tauri IPC。

## 6. SSH 远程

**模块**：`backend/src/tools/ssh/`（`host-service.ts`、`connection-pool.ts`、`auth.ts`、`forward.ts`、`helper-client.ts`）；复用 `backend/src/studio/tools.ts` 中已有 `studio_ssh_hosts / studio_ssh_connections / studio_ssh_forwards` 表与路由，替换 stub。

### 6.1 Host key、Agent 与私钥

- **Host key 固定（TOFU + 显式确认）**：首次 `POST /studio/ssh-hosts/:hid/test` 只返回 `{state,fingerprint,algorithm,latencyMs}`，不自动信任；新增 `POST /studio/ssh-hosts/:hid/trust {expectedVersion,fingerprint}` 由 operator 在原生确认框核对指纹摘要后写入 `studio_ssh_hosts.fingerprint`。`POST /ssh-connections` 必须携带与已存值一致的 `fingerprint`；握手时再次比对，任何不匹配（含算法降级）立即阻断并审计，只有 operator 走“更换主机密钥”审批流程才能重信任。禁止 `StrictHostKeyChecking=no`；可选导入系统 known_hosts 时仅展示并逐项确认。算法只启用现代集合（优先 ed25519/ecdsa，禁用 ssh-rsa/SHA1 与弱加密/MAC）。
- **SSH Agent**：优先使用用户显式启用的 SSH Agent（Windows `\\.\pipe\openssh-ssh-agent`，POSIX `SSH_AUTH_SOCK`），由后端/Tool Host 显式连接；代理 CLI 子进程的环境**不**包含 `SSH_AUTH_SOCK`/`SSH_AGENT_PID`，也不可借助转发的 Agent 认证。Agent socket 路径变化或不可用时失败提示，不静默回退明文密码。
- **私钥与密码**：`credentialRef` 只存引用（如 `keychain:ssh/<id>`）；导入私钥/密码写入 OS 凭据库或后端加密存储，权限 0600，API 永不回传；私钥可带 passphrase，内存用完即清零/释放；`ssh2` 在 Tool Host 中直接解析，不落临时明文文件、不写入日志；跳板机 `jump_json` 仅支持已登记主机引用，不支持任意 `ProxyCommand` 文本执行。
- **权限**：SSH 主机增删改/测试/信任/连接/转发全部仅 operator；agent 不可访问这些路由。

### 6.2 Port forwarding

- 仅实现**本地转发**（`-L` 语义）：本地监听必须绑定 `127.0.0.1`，端口为 1–65535 但拒绝 `4080` 与控制面端口，低于 1024 需 operator 显式确认；端口占用返回 `409`；远端目标固定为 SSH 服务端回环（当前 schema 只有 `remotePort`，不扩展任意 remote host），避免把远端内网端口暴露到本地所有网卡。
- 生命周期绑定 `connectionId + conversationId`：`DELETE .../forwards/:fid` 停止监听并释放 SSH channel；连接断开、会话关闭、应用退出自动回收全部转发；重启不自动重建。每个转发记录审计（operator、会话、端口、时间）；前端显示活动状态与占用原因。
- P1 不做远程转发（`-R`）、动态 SOCKS、VPN、X11 转发、Agent forwarding。

### 6.3 Remote worktree（P2）

- 新增工作区提供者抽象 `WorkspaceProvider`：`LocalWorkspaceProvider`（现有 `WorktreeManager`）与 `RemoteSshWorkspaceProvider`。项目增加 `executionTarget: 'local' | 'ssh:<hostId>'`、`remotePath`、`remoteWorktreeRoot`（新增迁移字段，默认 local 保持兼容）；scope 解析在本地控制面完成，路径比较基于远端规范化路径与固定根。
- 在远端安装版本化只读校验的 `relay-helper`（静态二进制优先，按 SHA-256 固定；上传到 `~/.matrix-relay/bin/`，版本/哈希不匹配即拒绝）：通过 SSH `exec` stdio 承载 JSON-RPC，负责目标根内 `git worktree add/remove`、文件读写、受限命令/PTY、Diff/提交采集、进程组与清理。helper 不持有本地 token、不自行授权。
- 数据流：operator 登记远程项目（先确认 host key）→ 会话成员绑定远程 worktree → 控制面统一获取本地写锁并校验审批/计划 → 通过 helper 在远程执行 → 提交、Diff、日志、检查结果流回本地，经脱敏后写入证据与交付；签收仍只冻结本地记录，不自动合并/推送。连接中断把在途尝试标记 `unknown`，恢复时先对账，禁止自动重放命令或写入。
- 清理：连接断开/应用退出通知 helper 终止远程进程组并释放 channel；远程 worktree 只在已签收/已确认无未提交变更或 operator 明确批准后删除；孤儿扫描按 `helper 写入的 pid/startTime` 对账，不误杀复用 PID。
- SSH 连接池按 `hostId + fingerprint + credential version` 复用；任一变化清空旧连接；主机密钥变化使现有连接与转发失效。

## 7. 分阶段路线图与验收

### P0：安全基线（阻断全部清除后才进入 P1）

实施顺序固定：主体与路由策略 → 子进程环境 → 写锁/审批 → 脱敏 → 发布签名；每项独立测试可回归。

验收标准（全部必须自动或脚本化）：

1. **主体**：`operator`/`agent` 路由表全覆盖；代理 token 调用 `POST /api/v1/approvals/:id/decide`、`PUT /config`、`PUT /engines/:h/config`、`POST /projects/:id/unlock`、`/studio/ssh-hosts*`、`/terminals*`、`/browsers*`、`/mcp` 及 `decide_approval/update_config/api_request` 工具均 403/拒绝；代理可读自有会话并创建审批申请；`withStudioIdempotency` 按 principal 隔离；工作树无 `.relay/control-plane.json` token；operator token 不出现在文件/日志/控制面响应。
2. **子进程环境**：设置金丝雀 `RELAY_AUTH_TOKEN`、`MATRIX_STUDIO_KEY_*`、`OPENAI_API_KEY`、`SSH_AUTH_SOCK` 等，用假引擎打印环境；除显式允许的最小推理凭据外全部缺失；PI/DSH/OpenCode/协调员/探针/run-manager 无直接 `process.env` 透传（代码扫描 + 单测）。
3. **写锁与审批**：两个会话同时经 V5、Studio project-actions、Git、终端、编辑器写同一项目，恰有一个成功，其余 409；租约过期后旧 holder 被 fencing 拒绝；强制解锁仅 operator 且需确认；代理无法创建自批记录。
4. **脱敏**：把金丝雀 token、API key、私钥、Cookie、URL 密码注入 stdout/stderr/错误/浏览器 Header/终端输入/artifact；扫描 `data/logs/*`、`relay.db` 文本列、`desktop-backend.log`、SSE 与 API 响应均无明文；流式输出不泄露半截密钥。
5. **真实边界声明**：UI/README/文档移除“worktree 即安全隔离”表述，改为“工作区隔离”；新工具 feature flag 默认关闭；P0 不开放代理终端/浏览器/SSH/写命令。
6. **签名发布**：便携 EXE 与 NSIS 安装包均有有效 Authenticode 签名与时间戳；manifest/ZIP 有发布签名；`scripts/verify-studio-release.ps1 -RequireSignature` 对签名包 PASS、对删签名包 FAIL；`npm run desktop:portable` 在无签名配置时拒绝生成“正式”包；签名公钥与验证步骤入库，私钥只在受控环境/CI 密钥库。

### P1：本地 Agent IDE 闭环（Windows 优先）

分两批交付，每批完成后才打开对应 capability：

- **P1a 执行底座**：Tool Host 进程与进程登记表（`studio_tool_processes`，迁移 v31）、Job Object/进程组清理、WS ticket 通道、统一脱敏接入；写锁接入 V5/终端/编辑器；审批确认原生框；**隔离执行器 MVP**（低权限账号/AppContainer/Job Object + worktree ACL：代理写入/命令不能读 `backend/data/relay.db`、home 密钥、其他仓库，网络仅白名单或默认拒绝）。未通过隔离验收的机器只开放 operator 工具，代理写路径保持“受信任本地引擎 + 明确标注”。
- **P1b 工具能力**：按序开放 终端（本地 PTY/ConPTY）→ Monaco 编辑器 → SSH 主机/连接/本地转发/SSH 终端 → 浏览器（先 Tauri 受控预览，后 CDP 受控浏览器与记录）。每项完成 `STUDIO_FEATURES` 对应开关、执行器探活、前端去占位、E2E 与安全测试后再默认打开。

验收标准：

1. **终端**：Windows ConPTY 起 PowerShell 执行命令、resize、重连、关闭；项目内终端与代理写并发触发锁冲突；环境无平台密钥；输出/摘录脱敏；关闭/崩溃/应用退出后进程树无残留；重启后旧终端 `lost` 且不自动重放命令；SSH 主机终端复用同一 UI。
2. **编辑器**：树/读/改/保存可用；外部修改触发 409 且不丢失本地草稿；`..`/绝对路径/符号链接/junction 逃逸拒绝；`.git` 与密钥类文件拒绝写；无写锁拒绝保存；保存后审计/变更可追溯；Monaco worker 本地加载、CSP 收紧后仍工作；二进制/超限只读。
3. **浏览器**：Tauri 预览仅允许经确认的本地 URL，导航到其他域被阻断，预览页无 Tauri IPC；CDP 浏览器独立 profile，能记录脱敏 Console/Network、选区/注释与 `pageRevision` 冲突；访问 `127.0.0.1:4080`、私网、元数据、`file:`、重定向越界均被阻断；关闭/退出后浏览器进程与 profile 清理干净。
4. **SSH**：首次测试只返回指纹，未确认不能连接；指纹变化硬阻断；Agent 认证可用、私钥/密码仅存凭据库且 API 不回显；本地转发只绑 `127.0.0.1`、占用 409、连接断开/退出回收；代理 token 调 SSH 路由 403；日志无主机密码/私钥/转发敏感内容。
5. **隔离执行器**：沙箱内代理进程读数据目录/home 被拒、写 worktree 外被拒、未授权网络被拒；失败时签名/证据仍一致。

### P2：SSH 远端工作区与强化

- Remote worktree（helper、项目 `executionTarget`、远端锁/证据汇聚、断线对账、远端清理）。
- 多跳/跳板机完善、SSH 连接恢复与长任务重连（仍禁止自动重放）、浏览器持久会话 profile（operator 显式启用、按主机隔离）、会话布局/终端历史恢复（仅 UI 状态）。
- 平台扩展（macOS/Linux 打包与对应沙箱）按需求另行立项；Windows 仍是 P0–P2 验收基线。

验收标准：双仓（本地 + SSH 远程）会话可完成计划授权、写锁、尝试、证据、联调与签收；远端 helper 版本/哈希不符或主机指纹变化拒绝连接；断网/退出后远端无孤儿进程、本地不出现未核对写入；跨平台发布均有签名与校验。

### 风险与缓解

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 同 OS 用户进程直接读数据/凭据 | token 与路径策略形同虚设 | P0 停止夸大隔离并清走工作树秘密；P1 独立低权限账号/AppContainer，密钥入 OS 凭据库；风险登记到发布说明 |
| 操作员 token 被 XSS/恶意页面偷走 | 全权限泄露 | 主窗口 CSP 收紧、远程内容不进主窗口、预览 WebView 无 capability、token 不落盘；敏感操作原生确认 |
| 浏览器 SSRF/本地端口探测 | 访问控制面或内网 | 默认阻断回环/私网/元数据与 4080，逐跳校验重定向，独立 profile，无扩展/下载限制 |
| 符号链接/junction/TOCTOU | 越权读写 | realpath + lstat 拒绝链接/reparse，保存前复验，原子写；P1 沙箱兜底 |
| 进程遗留/孤儿 | 资源泄露或误操作 | Job Object/进程组、工具进程表、启动对账、退出清理；重启不自动重放 |
| `node-pty` 在打包 Node/Windows 原生模块失败 | 终端不可用 | P1 首周做打包 spike；保留 Rust `portable-pty` sidecar 备选，探测失败时 capability 保持关闭 |
| 写锁死锁/租约漂移 | 工作阻塞或并发写 | fencing token、短租约续期、冲突展示持有者、operator 审批强解锁、统一锁测试 |
| SSH Agent/凭据暴露 | 横向移动 | 子进程不继承 `SSH_AUTH_SOCK`，不转发 Agent；私钥/密码凭据库托管；仅 operator 可管主机 |
| 远端 helper 漂移/被替换 | 远程执行被控 | 版本化、SHA-256 固定、host key pin、helper 无本地 token、失败即断开 |
| 签名密钥丢失/泄露、SmartScreen | 无法发布或供应链风险 | 密钥托管与备份、双人/受控环境签名、时间戳、公钥入库验证、轮换预案；未签名仅内部构建 |
| 迁移/回退破坏已有会话 | 数据或交付不可用 | v31 只做增量表/列，旧路由与 v30 数据兼容；功能开关默认关；停写备份后迁移并核对签收记录 |

## 8. 暂不做的 Orca 能力（禁令）

- **不做移动端，不做移动端校验**：不开发移动端 App、移动端专用页面或专门适配；不把移动端真机、模拟器、移动端视口/响应式专项验收纳入实现与校验范围。只维护桌面端（Windows 优先）与本地控制面；桌面窗口窄宽度布局不等同于移动端支持。
- 云端账号、云同步、多人实时协作、团队 RBAC/SSO 与审计导出（当前只做单机单 operator）。
- VS Code 插件市场、扩展宿主、完整 LSP/调试器/DAP、任意语言服务器与任务系统（Monaco 仅做本地基础编辑/语法高亮与 Git 联动）。
- Dev Container/Kubernetes/完整容器编排；P1 只做最小 OS 沙箱，P2 不扩展为容器平台。
- 代理自主操作交互式终端、浏览器登录态/密码库、自动填写凭据或接管用户浏览器 profile。
- SSH X11 转发、Agent forwarding、远程端口转发（`-R`）、动态 SOCKS/代理、VPN、任意 `ProxyCommand`。
- 浏览器扩展、密码保存/自动填充、绕过证书错误的访问、把受控网页嵌入带 Tauri 权限的主窗口。
- Git push/合并/发布自动化（沿用现有原则：签收只冻结交付，不替你合并或推送）。
- 签名与更新链路完成前的 Tauri 自动更新、崩溃上报/遥测上传、公网暴露控制面（不监听 `0.0.0.0`、不提供隧道）。
- macOS/Linux 打包与全平台沙箱（P2 后再按需立项；当前 Windows 优先）。

## 9. 代码落点与迁移清单

| 领域 | 新增/修改建议 | 说明 |
| --- | --- | --- |
| 主体与策略 | 新增 `backend/src/auth/{principals,tokens,policy,route-policy}.ts`；改 `backend/src/app.ts`、`backend/src/routes/*`、`backend/src/studio/routes.ts`、`backend/src/mcp/{server,tools}`、`backend/src/control-plane-skill.ts`、`backend/src/collaboration/turns.ts` | 强制 principal、去共享 token、拆 operator/agent MCP、消 `.relay/control-plane.json` token |
| 子进程与密钥 | 新增 `backend/src/secrets/{env,store,redact}.ts`；改 `backend/src/harnesses/drivers.ts`、`backend/src/adapters.ts`、`backend/src/process.ts`、`backend/src/harnesses/probe.ts`、`backend/src/run-manager.ts`、`backend/src/coordinator-runtime/engine.ts`、`backend/src/logs.ts`、`backend/src/studio/provider-runtime.ts` | 统一环境白名单、凭据库、脱敏；所有 spawn 不再传 `process.env` |
| 写锁/审批 | 新增 `backend/src/locks/write-lease.ts`、`backend/src/approvals/`；改 `backend/src/studio/locks.ts`、`backend/src/studio/tools.ts`、`backend/src/studio/service.ts`、`backend/src/work-conversation/service.ts`、`backend/src/run-manager.ts`、`backend/src/services.ts` | 统一 V5/旧/Studio/Git/终端/编辑器/远端锁与动作审批 |
| 工具执行层 | 新增 `backend/src/tool-host/`、`backend/src/tools/{terminal,ssh,browser}/`、`backend/src/studio/editor.ts`；改 `backend/src/studio/tools.ts`（保留路由，替换 stub）、`backend/src/studio/catalog.ts`（feature flag）、`backend/src/studio/schema.ts` / `backend/src/migrations.ts`（v31） | 先做 Tool Host 生命周期与进程表，再接入各工具 |
| 桌面壳 | 改 `src-tauri/src/lib.rs`、`src-tauri/src/desktop-bridge.js`、`src-tauri/capabilities/default.json`、`src-tauri/tauri.conf.json` | operator token 注入、独立预览 WebView、原生确认、签名配置；主窗口 CSP 收紧 |
| 前端 | 改 `frontend/src/studio/tools/{TerminalWorkbench,BrowserWorkbench,SshSettings}.tsx`、`frontend/src/studio/bench/WorkbenchPanel.tsx`、`frontend/src/features/studio/p2/*`；新增 `frontend/src/studio/editor/` | xterm、Monaco、SSH/浏览器真实状态；保持现有证据 FileTab 只读 |
| 发布 | 改 `scripts/package-portable-desktop.mjs`、`scripts/verify-studio-release.ps1`、`.github/workflows/*`、`docs/DESKTOP_BUILD.md` | 强制 Authenticode/发布签名与校验门禁 |

兼容与回退：SQLite 从 v30 增量迁移到 v31（新增表/列，不改旧语义）；所有新能力默认关闭；旧 API 路由与既有证据/签收记录保持可读；迁移前备份完整 `data/`，回退时保留 v31 数据副本并按现有“关闭功能 + 只读核对 + 显式恢复”流程处理。
