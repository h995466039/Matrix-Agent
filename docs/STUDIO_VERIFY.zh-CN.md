# Matrix Studio 便携包校验（中文）

本说明只读校验发布包，不启动程序、不修改产物；若本机 PowerShell 因执行策略无法直接运行 `.ps1` 脚本，**不要修改机器策略、不要解除文件锁定，也不要绕过执行策略**，按下面手工命令核对即可。

## 分发与构建产物：0.2.0 当前源码

- 仓库提交 `backend/dist` 与 `frontend/dist` 构建产物，**不再跟踪大体积便携 ZIP**；需要桌面便携包时在本机运行 `npm run desktop:portable`，输出位于 `artifacts/desktop/`（默认被 Git 忽略）。
- 便携目录结构为 `Matrix-Agent_<version>_<arch>-portable/`，包含 `Matrix Agent.exe`、`portable.json`、`matrix.cmd`、`README.txt` 与 `relay/`（backend、frontend、node、cli）；构建仍未签名。
- 正式启动不预置演示目录：全新数据目录首次打开显示“连接你的第一个模型”引导，不显示演示角色或演示模式横幅。`RELAY_STUDIO_DEMO_CATALOG=1` 仅用于自动化测试/演示显式启用旧 fixture 演示目录。
- 请仅使用可信来源获取的副本，并在分发前核对 `Matrix Agent.exe` 与目录清单的 SHA-256。

## 最简手工校验（Get-FileHash）

在本机生成的发布目录中打开 Windows PowerShell。若使用便携目录：

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath ".\Matrix-Agent_0.2.0_x64-portable\Matrix Agent.exe"
Get-Content -LiteralPath ".\Matrix-Agent_0.2.0_x64-portable.manifest.json"
```

若按需打包了 ZIP（会额外生成 `.sha256`、`.manifest.json`）：

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath ".\Matrix-Agent_0.2.0_x64-portable.zip"
Get-Content -LiteralPath ".\Matrix-Agent_0.2.0_x64-portable.sha256"
```

逐项核对：

- `Matrix Agent.exe` 的 `Hash` 应等于 `.manifest.json` 中 `executable.sha256`。
- 如生成了 ZIP，其 `Hash` 应同时等于 `.sha256` 第一列的哈希，以及 `.manifest.json` 中 `archive.sha256`。
- `.manifest.json` 中的 `productName`、`version` 应与 `portable.json` 一致。
- 如任一哈希不一致，停止使用该副本，并从可信来源重新获取发布包。

## 完整只读验收脚本（本机允许运行本地脚本时）

仅当本机现有执行策略允许运行本地 `.ps1` 脚本、且已按需生成便携 ZIP 时使用，命令中不要添加 `-ExecutionPolicy Bypass`：

```powershell
powershell.exe -NoProfile -File .\scripts\verify-studio-release.ps1 -Zip .\artifacts\desktop\Matrix-Agent_0.2.0_x64-portable.zip
```

需要强制要求可执行文件具有有效 Authenticode 签名时加 `-RequireSignature`；当前 0.2.0 构建未签名，该选项会按预期失败。如果本地策略拦截了该脚本、未生成 ZIP，或无法在不改动策略的前提下运行，直接使用上面的手工 `Get-FileHash` 校验即可。

## 历史测试记录：仅属于 RC1，不属于 RC2

以下结果为 **RC1** 成包上已完成的主验收，**不适用于重新构建的 RC2，也不得写成 RC2 已通过**：

- **RC1** 桌面单实例 9 项：同目录重复启动唤醒并恢复最小化窗口、关闭后重开草稿恢复、端口 `4080` 被占用或另一目录副本运行时中文提示并正常退出、不同目录副本独立数据隔离、退出清理与端口释放。
- **RC1** 桌面便携窗口冒烟：内置 Node 与便携 `data/logs/webview`、窗口控制、正常关闭退出码 0 与端口/后端清理。
- **RC1** 受控回环 OpenAI 兼容上游集成：真实收到 5 次 `POST /v1/chat/completions`（仅本机回环受控上游的 Chat Completions 路径，不是外部云厂商验收；当前源码的双协议验证见文末，不属于 RC1/RC2）。
- **RC1** 真实 OpenCode Go 固定模型 `DeepSeek V4.1 Flash`：两轮回复 `675`、`85509`，provider tokens 输入/输出 `259/3`、`361/4`，刷新后直接续问。
- **RC1** 包内 Node + 浏览器跨仓恢复会话：暂停提交仅发往 A 仓（`TRIALA`，不含 `TRIALB`）、队列撤回与恢复调度成功，未新增 attempt 或触发引擎调用。

## 当前构建复验与正式启动验收（2026-12-26）

本轮完成以下验收：

- **正式启动引导 E2E**：`node tests/e2e/studio-production-onboarding.mjs`（`npm run test:e2e:studio-onboarding`）在干净生产目录下验证无演示模式/演示模型/演示角色，首次打开显示“连接你的第一个模型”，可打开真实“供应商”设置，检测到本机 OpenCode CLI 时可一键选择 `DeepSeek V4.1 Flash`，并检查 390px 无横向溢出与暗色截图。
- **后端生产目录测试**：`backend/test/studio-production-catalog.test.ts` 验证正式启动不种子化 fixture 模型/目标/角色，并种子化默认真实 HTTP 供应商/模型 `Magpie OpenCode Go` / `DeepSeek V4.1 Flash（Magpie）`（`http://127.0.0.1:3425/v1`、`opencode-go/deepseek-v4.1-flash`、1,000,000 上下文、图文与推理）；旧版纯净演示目录可在重启时迁移到生产目录，已有用户供应商时保留旧数据不误删。
- **便携目录验收**：本机重建 `artifacts/desktop/` 便携目录后，运行 `tests/e2e/desktop-portable-smoke.mjs` 与 `tests/e2e/desktop-portable-single-instance.mjs`；全新生产目录启动直接进入模型配置引导，窗口控制、便携 `data/logs/webview`、同副本唤醒、4080 占用提示、不同目录副本隔离与退出清理均按预期通过。
- **确定性测试**：`npm --prefix frontend test`（264 项）、`npm --prefix backend test`（687 项）、`npm run test:cli`、`npm run typecheck`、前端 lint 与 `npm run build`；演示/fixture 自动化通过 `RELAY_STUDIO_DEMO_CATALOG=1` 显式启用，不属于正式启动行为。
- 当前构建仍未签名，未重跑真实云端模型调用；完整只读发布脚本 `scripts/verify-studio-release.ps1` 面向 ZIP 包，若本机 PowerShell 执行策略拦截，请勿修改策略或绕过，改用上面的 `Get-FileHash` 手工核对。

## 当前源码能力与历史便携包

- 当前源码的自定义 HTTP 供应商支持两种 OpenAI 协议：`openai-compatible`（OpenAI Chat Completions，`POST <base>/chat/completions`）与 `openai-responses`（OpenAI Responses，`POST <base>/responses`）；两者连接测试、模型探测与导入只调用 `GET <base>/models`，不调用 `/responses` 或 `/chat/completions`。凭据规则相同：回环 HTTP 可无密钥或可选 `env:` 注入；外部 HTTPS 必须使用 `env:MATRIX_STUDIO_KEY_<NAME>` 且 `MATRIX_STUDIO_URL_<NAME>` 匹配。历史 `anthropic`/`gemini`/`ollama` 仍不支持（测试/探测/导入/解析返回 `422 CAPABILITY_UNSUPPORTED`，编辑保存时迁移为默认协议）；已有 `openai-compatible` 供应商记录保持原有行为不变。
- 桌面多模态增强已包含在 `agent-ide-13`（ZIP SHA-256 `ba278c117df14da4b742d65c227fe7cfef2a993a34da7ad9bb4a0ca317d4e054`）；`agent-ide-14` 在保留全部多模态能力外新增「从 Orca 导入」（ZIP SHA-256 `54cb68b71b0fa43b0adf9506e2bc55be0f202e473d117ca81c28cced21e0a9a2`）；`agent-ide-15` 已包含插件市场、真实 MCP 客户端与 IDE 测试/调试链路（ZIP SHA-256 `a91aa1ad3a81163e22f35cbccbe40ade6e9d95316f426a8c4c7c9df6e4f65ce6`）；`agent-ide-16` 包含 IDE 内嵌 CDP 调试（连接/暂停/继续/单步/断点/调用栈/作用域变量/表达式求值，仍非 DAP）、Orca 扩展迁移（MCP 服务器/SSH 目标/技能/Bot/常见 RRULE 自动化，默认停用且不复制明文密钥）、OpenCode v2 只读权限探测与 `eng-opencode`/`harness=OPENCODE` 工程引擎、自动化真实预检（失败/超时记为 `precheck_failed` 并阻止正式运行）（ZIP SHA-256 `568c058c499ce627297f4c89f164a77966ace6033946420d0d8ee6d8de69c641`）；`agent-ide-17` 包含外部 LSP、空间独立 worktree/fork、目标驱动真实执行、自动化重试/失败事件、Orca 迁移向导、MCP 会话池/资源与提示词、OpenCode 真实任务 stdin 修复与可选签名管线（ZIP SHA-256 `f2f2748a9d45151b80503cdb4e4a99bd8ad2b0d63358933af94521500df7f2a1`）：包含 `lsp-runtime.ts` 真实 stdio LSP（Python/Go/Rust/TS 诊断/补全/悬停/转到定义，按本机服务器可用）、`treeMode=space` 与 `/forks` 真实独立 Git worktree、`workflow-plans execute=true` 受控调度真实执行与审批门、自动化 `retryMax`/`retryBackoffSec`/`retry_scheduled` 与 `studio.automation.failed`、Orca 导入后启用/探测/测试向导与扩展 RRULE、MCP 有界会话池与 `resources/list|read`/`prompts/list|get`、OpenCode prompt 改经 stdin（真实只读任务 smoke 通过）、打包脚本可选 Authenticode 签名（本机无证书仍为未签名）；`agent-ide-18` 为当时最新已构建的历史便携包，新增 Java LSP（`jdtls`/`jdt-language-server`）、真实 LSP 服务器规范化 URI 与 Windows `.cmd`/`.exe` shim 兼容、慢服务器首轮诊断重试、自定义 RRULE 自动化（`rrule`/`dtstart`，支持月/年/间隔/多日/多时间/COUNT/UNTIL/DST）、自动化前端 SSE 实时刷新与 Orca 导入复杂 RRULE 支持（ZIP SHA-256 `62224b851838a749c142af2dd99121bae844f88bf872a262d78044deb6acffd6`）；`agent-ide-15` 包含技能库「插件市场」（6 个本地声明式插件、启停/卸载保留用户资源）、真实 stdio/HTTP MCP 客户端（probe/sync/tools-call，`mcpClient=true`）与 IDE「项目动作 → 测试与调试」（npm/pytest/go/cargo/自定义裸命令、真实运行/取消/超时/摘要/历史、Node Inspector 调试），并同步更新技能库 MCP 页面文案和原型冒烟测试；以下为历史能力说明：设置 → 从 Orca 导入可只读扫描 Orca `profile-state.db` 的本地 Git 项目与 `~/.config/opencode/opencode.json(c)` 的 `openai-compatible`/`openai-responses` 供应商，支持项目改名/改 code、供应商勾选导入、已存在项跳过与缺陷原因展示；不修改 Orca，不导入/保存明文密钥（仅生成 `env:MATRIX_STUDIO_KEY_<NAME>` 引用并提示设置 `MATRIX_STUDIO_URL_<NAME>`/`MATRIX_STUDIO_KEY_<NAME>` 后重启），不导入会话历史、插件、技能脚本或加密账号凭据。历史便携包 `agent-ide-12` 已包含双协议与完整第七阶段能力但不含桌面多模态增强；`agent-ide-11` 含第七阶段能力但不含 `openai-responses` 双协议；旧版 RC2（本轮重建前）/ agent-ide-09 / agent-ide-10 更早。历史包不会自动获得这些能力；当前 RC2 重建产物的校验哈希与独立复验记录见上文。
- 确定性验证：后端测试（含新增 Orca 导入测试、多模态历史/附件/视觉能力与既有 Responses 流式/非流式/工具/错误/限额及供应商运行时/目录测试）、前端测试（151 项，含协议选项/辅助函数与图片标注/附件显示测试）；`npm run test:e2e:studio-orca-import`（`node tests/e2e/studio-orca-import.mjs`）覆盖桌面端 Orca 配置检测、项目/供应商勾选与 code 编辑、一键导入、重复扫描标记已存在、明文密钥不进入 UI/API；`npm run test:e2e:studio-multimodal-chat`（`node tests/e2e/studio-multimodal-chat.mjs`）覆盖桌面多模态会话（标注加入草稿、纯图发送、已发送缩略图与查看器、标注已发送图片重新上传、文本附件胶囊、后续追问历史图片）；`npm run test:e2e:studio-provider`（`node tests/e2e/studio-provider-integration.mjs`）是本机回环 Chat Completions 确定性浏览器验收，`npm run test:e2e:studio-provider-responses`（`node tests/e2e/studio-provider-responses.mjs`）是本机回环 Responses 确定性浏览器验收（协议选择、keyless 回环、`/models` 测试/探测/导入、门控流式 `POST /v1/responses`、usage 与错误脱敏）；插件/MCP/IDE 验收：`backend/test/studio-plugins.test.ts`（6 项）、`backend/test/studio-mcp-client.test.ts`（4 项）与 `backend/test/studio-skills*.test.ts`、`backend/test/studio-ide-run.test.ts`（含内嵌 Node Inspector 调试集成测试）、`node tests/e2e/studio-plugins.mjs`（插件市场真实构建 UI 安装/启停/卸载/筛选/明暗/390 无溢出）、`node tests/e2e/studio-prototype-smoke.mjs`（含 MCP 真实客户端 UI 状态）；`agent-ide-16` 验收：`backend/test/opencode-permissions.test.ts`、`backend/test/harness-probe-cold.test.ts`（OpenCode v2 只读权限探测与工程引擎开放）、`backend/test/studio-orca-import.test.ts`、`backend/test/studio-workflows.test.ts` 与 `node tests/e2e/studio-orca-import.mjs`；`agent-ide-17`/`agent-ide-18` 验收：`backend/test/studio-lsp.test.ts`（7 项，真实 LSP JSON-RPC 诊断/补全/悬停/定义/Java 会话/权限/清理，含规范化 URI 覆盖）、`backend/test/studio-mcp-client.test.ts` 与 `backend/test/studio-skills*.test.ts`（14 项，会话池/资源/提示词）、`backend/test/studio-spaces.test.ts`（11 项，真实 space/fork worktree 与回滚）、`backend/test/studio-task.test.ts`（space/fork 任务实际使用独立 worktree）、`backend/test/studio-workflows.test.ts`（27 项，目标驱动真实执行/审批门/自动化重试与失败事件/自定义 RRULE 月/年/多日/间隔/COUNT/UNTIL/DST）、`backend/test/studio-orca-import.test.ts`（4 项，简单与复杂自定义 RRULE 导入/拒绝）、`backend/test/studio-opencode-engine.test.ts`（OpenCode 只读任务 stdin/权限）、`node tests/e2e/studio-orca-import.mjs`（含导入后启用 Bot/自动重扫/启用自动化）、全量后端测试（620 项全部通过，0 失败）、本机真实 OpenCode v2.4.4 只读任务 smoke（`REAL_OPENCODE_TASK_SMOKE_PASS`）、本机真实 LSP smoke（`REAL_LSP_SMOKE_PASS`：pyright-langserver Python 与 typescript-language-server TypeScript/JavaScript 诊断/悬停/定义；Java 通过确定性 stdio 夹具验收，本机未安装 JDK 21+/jdtls）、本机真实 Orca 只读扫描（`REAL_ORCA_DRY_RUN_PASS`）、便携包冒烟与单实例校验；Harness/Bot 自动化验收：`backend/test/studio-automation-permission.test.ts`（自动化 `sessionPermission` 持久化、创建/复用会话应用、清理与非法值，以及页面开关持久化 `automation_scheduler_enabled` 后无需环境变量自动按 5000ms tick 触发到期任务并可关闭）、`npm run test:e2e:studio-harness-browser`（`node tests/e2e/studio-harness-browser.mjs`，真实内嵌 Edge/Chrome 经 `studio_browser_open/action/read/close` 完成打开、点击、读取页面/Console 与关闭，并校验 `GET /studio/conversations/:id/browsers` 打开会话列表）及 `npm run test:e2e:studio-harness-bot-automation`（`node tests/e2e/studio-harness-bot-automation.mjs`，Bot 档案作为定时任务执行对象，`full_access` 下自动执行 `studio_run_command` 并返回真实 stdout）；以上均只覆盖桌面端/本地控制面，不做移动端，不做移动端校验。
- 真实模型验证（本机环境，不属于本次 RC2 包内验证或 agent-ide-09/agent-ide-10/agent-ide-11/agent-ide-12/agent-ide-13 包验证）：早前 `opencode-go/deepseek-v4.1-flash` 经本机代理完成 `openai-compatible`/`openai-responses` 流式文本+usage 与 Studio API 工具全流程；`opencode-go/gemini-4-argon`（视觉）与 `deepseek/deepseek-v4-pro`（纯文本）完成真实多模态、多轮历史图片、桌面综合试用（标注、工具审批与 `Ctrl+I` 全局面板、`full_access` 自动执行、CLI 冒烟），输出 `MATRIX_STUDIO_ORCA_SWITCH_REAL_TRIAL_PASS`。该验证仅代表该本机环境与模型，不是对所有云厂商或第三方网关的兼容承诺；真实验证脚本保留在仓库外。**禁令：不做移动端，不做移动端校验**；上述确定性/真实/浏览器验收均只针对桌面端，不包含真机、模拟器或移动端视口验收。

## agent-ide-19 增补：外部 MCP 工具、自动化后台常驻/取消、SSH 调度与 Orca 插件/历史会话迁移

- **外部 MCP 工具进入模型工具循环**：在会话工具网关中按运行时作用域动态挂载管理员已授权的外部 MCP 工具（`studio_mcp__<server>__<tool>`）。仅挂载 `enabled=1`、凭据就绪、按项目与会话目标范围匹配且工具 `allowed=true` 的服务器工具；名称经确定性清洗并自动消解冲突，最多 64 个，OpenAI Chat Completions / Responses 工具目录上限提升到 126。外部工具复用会话权限审批卡（默认按 `execute` 类别）、`studio_tool_calls` 时间线审计、参数/结果脱敏与超时；同时把脱敏调用摘要写入 `studio_mcp_calls`（含服务端/工具/项目与目标、状态、预览与错误）。未授权/越权/已停用的工具返回 `TOOL_NOT_FOUND` 或 `MCP_TOOL_FORBIDDEN`，不会执行也不会泄漏凭据；`tools_json` 未同步或未授权前不会出现在模型工具列表。验证：`backend/test/studio-external-mcp-tools.test.ts`（真实 stdio MCP 夹具挂载、作用域/目标过滤、审批、密钥脱敏、双审计与自动执行）。
- **自动化后台常驻、启动恢复与运行中取消**：定时自动调度默认开启（`studio_settings.automation_scheduler_enabled` 未设置时为开启；页面开关或 `RELAY_STUDIO_RUNTIME_TICK_MS` 可覆盖）；`GET /studio/automations/runtime` 新返回 `queuedRemoteRuns`、`activeRemoteRuns`、`recovery` 与 `residentDaemon` 状态。`PATCH /studio/automations/runtime` 支持 `residentDaemonEnabled`：开启后由独立无头后端常驻进程（默认 `127.0.0.1:4089`，可用 `RELAY_STUDIO_DAEMON_PORT` 改端口；状态文件 `<dataDir>/studio-automation-daemon.json`、日志 `<logsDir>/studio-automation-daemon.log`；与主后端共享 SQLite 并通过事务派发声明避免重复触发）在桌面窗口/主后端退出后继续调度到期规则；停止开关、幂等启动与进程内不递归启动均有保护。启动时执行 `recoverOnStart`：服务重启前停在 `dispatching` 且无调度回执的运行标记为 `failed` 并说明未启动、不会伪装执行；其他进行中运行按真实底层状态恢复；超过 720 分钟宽限期（另含 120 秒启动宽限）的错过计划记录 `skipped_missed` 并推进到下一次计划，不再补跑。新增 `POST /studio/automations/:automationId/runs/:runId/cancel`（`{reason?}`，`Idempotency-Key`）：取消 `awaiting_approval`/`dispatching`/`queued`/`running`/`retry_scheduled` 运行，停止底层回复生成、撤回排队任务输入或停止在途执行尝试/远程 SSH 任务，并写 `cancel_requested_at` 防止同步覆盖；重复取消幂等，终态返回 409。自动化页面新增取消运行按钮、SSE 事件刷新与恢复/守护状态展示。验证：`backend/test/studio-automation-daemon.test.ts`（控制器启动参数/健康检查/停止/失败/不递归）、`backend/test/studio-automation-ssh.test.ts`（恢复与宽限跳过）与更新后的 `backend/test/studio-workflows.test.ts`、`backend/test/studio-automation-permission.test.ts`。
- **SSH 远程项目/工作树接入 Studio 任务调度**：自动化新增可选 `ssh` 配置（`projectId` 远程项目、`engine` 为 `shell|opencode|pi|dsh`、`worktreeId` 或 `remotePath` 二选一、`approval` 默认 true、`maxConcurrent` 1–10 默认 1）。创建/更新时校验远程项目/主机存在、启用、认证受支持、路径语法与互斥范围；派发前仍由 SSH 运行时校验工作树/路径位于远程项目根目录内。定时/重试运行在该配置要求审批时进入 `awaiting_approval`（不创建 SSH 任务），通过 `POST /studio/automations/:automationId/runs/:runId/approval`（`{action:'approve'|'reject', reason?}`）批准后派发或拒绝取消；手动正式运行视为操作员已批准。每个远程项目按 `maxConcurrent` 控制并发预算，超出的运行进入 `queued` 并由运行时推进循环（FIFO）在槽位释放后自动派发；远程任务失败按既有 `retryMax`/`retryBackoffSec` 调度重试，日志通过运行详情 `sshTask`（状态、退出码、说明与最近 4000 字符输出/截断标记）返回；取消运行会真实取消远程任务。SSH 引擎/启动归属记录为 `automation:<id>`；任务结果不会伪造成功。验证：`backend/test/studio-automation-ssh.test.ts`（作用域校验、审批/拒绝、预算排队、补位、重试、日志、取消与派发失败）。边界：SSH 路由已接入自动化定时调度与手动正式运行；目标驱动/手动工作流步骤仍由本地执行者执行，本轮未新增 SSH 工作流步骤。
- **Orca 插件与历史会话迁移**：Orca 导入新增数据型插件与历史会话候选（只读扫描 `orca/plugins/*` 的 `orca-plugin.json` 与 `agent-session-domain.db`；不修改 Orca 原文件，源库哈希在测试中校验不变）。插件：数据型插件（`execution=data` 且无 `main`）导入为默认停用的本地参考记录（`studio_plugins.manifest_json.source='orca'`、保留贡献声明摘要，出现在插件市场/已安装列表但不会执行 Orca 代码）；含可执行代码的插件（`main` 或非 data execution）拒绝并说明原因；`contributes.mcpServers` 创建停用的 `studio_mcp_servers` 占位并关联插件资源，来源 `env` 值不会复制（仅提示手动配置）。历史会话：只读读取 `agent_session_records`/`journal_items`，仅导入用户/助手文本消息（忽略 reasoning/tool/空消息；每会话最多最近 300 条、单条 20,000 字符、会话总 1.2M 字符，超限截断并标注）；对私钥块、`sk-*`、GitHub PAT、AWS key、Slack token、Bearer 与 `password/secret/token/api_key` 赋值执行脱敏并统计；为每个会话新建 Studio 会话（按工作区路径匹配现有项目则关联），保留时间顺序与 `importedFrom:orca` 元数据；通过 `studio_orca_import_sessions` 去重映射，重复导入返回 `skipped`。导入向导新增插件与历史会话勾选、数量与原因展示；接口 `GET/POST /studio/import/orca` 选择体新增 `plugins`/`sessions`，结果项新增 `pluginId`/`conversationId`。验证：`backend/test/studio-orca-plugins-sessions.test.ts`。
- **便携包与验收**：`agent-ide-19` 未签名便携包位于 `artifacts/desktop/agent-ide-19/`（目录与 ZIP），ZIP SHA-256 为 `a1ce00b19f963fe0aec9a52fc6cf5c3fb48efdf0233d95608573f2d2621678ae`，manifest 中 archive/executable 哈希与本机复算一致且 `authenticode.signed=false`；历史便携包 `agent-ide-11`–`agent-ide-18` 未被覆盖。本机复验：`npm --prefix frontend test`（289 项通过）、`npm --prefix frontend run typecheck`、`npm --prefix frontend run lint`（仅既有 warning）、`npm run build`、便携包冒烟 `desktop-portable-smoke.mjs` PASS、全新解压副本 `desktop-portable-single-instance.mjs` 全部列出的 7 项检查 PASS（SI-00/01/02/03/04/05/08）、真实常驻守护 smoke `REAL_DAEMON_SMOKE_PASS`（经运行中的主后端 PATCH `residentDaemonEnabled=true` 拉起独立无头守护并验证健康检查与停止清理）。浏览器 E2E 复验：`studio-orca-import.mjs`、`studio-prototype-smoke.mjs` 与 `studio-plugins.mjs` 均 PASS。后端新增/更新验收：`backend/test/studio-external-mcp-tools.test.ts`（1 项：真实 stdio MCP 工具挂载、作用域/目标过滤、审批、脱敏、双审计）、`backend/test/studio-automation-ssh.test.ts`（3 项：SSH 配置校验、审批/排队/重试/日志/取消、启动恢复与宽限跳过）、`backend/test/studio-automation-daemon.test.ts`（3 项：守护控制器启动/停止/失败/不递归与运行时开关持久化）、`backend/test/studio-orca-plugins-sessions.test.ts`（1 项：数据插件与历史会话迁移、脱敏、去重与源库只读）、更新 `studio-workflows.test.ts`/`studio-automation-permission.test.ts` 的默认常驻调度断言及 `studio-openai-tool-session.test.ts`/`studio-session-tools-runtime.test.ts` 的目标作用域断言；全量后端 `npm --prefix backend test` 共 716 项：715 通过、1 项按环境跳过、0 失败。
