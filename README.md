# Matrix Agent / Matrix Studio — 0.2.0 候选版用户指南

> **当前版本：0.2.0 候选版（面向试用开发者）**。完整说明见 [Matrix Studio 0.2.0 候选版用户指南](docs/STUDIO_RELEASE.zh-CN.md)。当前不是全功能正式版，暂不承诺代码签名、全部功能可用或所有引擎/供应商组合。
>
> **产品价值**：Matrix Studio（桌面程序名 Matrix Agent）是本地优先的多项目 AI 协作工作台——接入本机 Git 仓库，用真实模型对话，让 PI/DSH 先只读规划、经授权后在隔离 worktree 修改并留下完整文件证据；签收只冻结交付记录，不会替你合并或推送。

**3 步启动**

1. 将 Windows x64 便携 ZIP 解压到可写目录，双击 `Matrix Agent.exe`（需 WebView2 Runtime 与本机 Git，Node 已内置；未签名提示请按系统流程处理，不要绕过验证）。
2. 外部 CLI 不内置：普通对话配置本机 OpenCode Go 登录或自有 OpenAI 兼容 HTTP 供应商，工程任务安装并登录 PI/DSH；设置页会提示缺失引擎并提供 OpenCode Go 安装/登录/PATH 指引。OpenCode 目前只用于 OpenCode Go 普通对话，**不作为 Studio 工程引擎或 Agent 工程 harness 开放**（只读隔离未验证，界面与 API 均拒绝将其标为可用工程能力）。
3. 新建会话显式选择真实模型或工程引擎后发送；或先登记本地 Git 项目再发起只读调研/小工程任务。

> 一个已实测的真实案例：PI 在本地 Git 小仓只读规划，经授权后在隔离 worktree 修复 `slugify` 并补齐测试，交付完整文件证据；返工新增常量与断言后再次签收，源仓 HEAD 和原始缺陷保持不变。
>
> 无免费内置真实模型；OpenCode Go 消耗本人账号额度，附件正文会发往云端；DSH 默认 `workspace-write` 但 Windows ACL 可能导致命令被拒且不会自动提权，详见 [DSH_RUNTIME.md](docs/DSH_RUNTIME.md)。工作台已接入真实 ConPTY/POSIX PTY 终端 + xterm、Monaco 工作区编辑器（文件树、多标签、冲突处理、TS/JSON/CSS 诊断/补全/转到定义/格式化）、基于系统 Edge/Chrome CDP 画布的内嵌浏览器（多标签、持久隔离 profile、元素摘录、Console/Network，仅按精确 origin 允许本地 dev server，拦截下载、4080、私网与元数据地址）以及系统 OpenSSH 的 SSH 工作台（严格 `known_hosts`、连接测试、远程终端/文件读写/Git worktree 增删查看/端口转发，不支持保存密码，管道模式非完整交互 PTY，SSH 工作树未接入本地任务调度执行代理）。对话支持 `@` 项目文件引用、`/` 命令与技能绑定、PNG/JPEG/WebP 图片粘贴拖拽上传与视觉模型纯图发送（Go 文本模型明确拒绝图片）、生成中排队编辑/暂停/继续、任务 steer 与 ArrowUp 召回、对话分支与编辑并重发（创建独立新会话，不修改原会话）；审批支持批准/拒绝 UI；Agent/Bot 档案请求答复写入真实 Studio 会话与回复轮次；自动化支持禁用、超时停止与删除活动运行保护；Diff 支持行内批注、Review 汇总与本地交接包（不自动推送或合并）；内嵌浏览器支持实时 screencast 画面与本地 dev 预览；OpenCode Go 支持 `low`/`medium`/`high` 推理强度并修复受控临时目录与 CLI TEMP 处理；桌面提供后台通知、活动任务关闭保护与诊断。安全底座包含代理/operator 令牌分离、子进程环境过滤、日志脱敏与非回环强制 token。上述本地工具由能力位控制且仅供本地操作员使用，不是强权限沙箱；MCP 调用、项目测试执行、空间独立 worktree/fork 与受管预检尚未开放，预演不自动执行，升级前需备份完整 `data/`。

## 快速开始

环境要求：Node.js `>= 24.9.0`（内置 `node:sqlite`）、支持 `git worktree` 的 Git；按需安装本机 `pi` / `dsh-tui`（或 `dsh`）/ `opencode` CLI。

```bash
npm install
npm run setup          # 安装 backend / frontend 依赖
npm start              # 首次启动自动构建，http://127.0.0.1:4080
npm run dev            # 后端 4080 + Vite 5173 开发代理
npm test               # 后端测试 + 前端单元测试、类型检查与 lint
npm run test:acceptance # API + Playwright 验收套件
node bin/matrix.mjs --help # `matrix` CLI 用法（零新增依赖，走现有 REST API）
```

便携版校验、当前 RC2 候选包与演示流程见 [校验指南](docs/STUDIO_VERIFY.zh-CN.md)、[试用快速上手](docs/STUDIO_QUICKSTART.zh-CN.md) 与 [发布演示指引](docs/STUDIO_LAUNCH.zh-CN.md)。桌面打包与跨仓联调/真实引擎回归命令见下文文档索引；真实引擎测试会消耗本机模型额度，默认不纳入确定性测试。`test:real-managed` 与 `test:real-multi` 的报告默认写入 `os.tmpdir()/matrix-agent-audit` 下，可用 `RELAY_REPORT_DIR` 覆盖。

## 文档索引

**当前使用与验收**

- [Matrix Studio 0.2.0 候选版用户指南](docs/STUDIO_RELEASE.zh-CN.md)
- [Matrix Studio 供应商试用指南（快速上手）](docs/STUDIO_QUICKSTART.zh-CN.md)
- [Matrix Studio CLI（`matrix`）中文说明](docs/STUDIO_CLI.zh-CN.md)
- [便携包校验指南](docs/STUDIO_VERIFY.zh-CN.md)
- [Matrix Studio 0.2.0 开发者发布素材与演示指引](docs/STUDIO_LAUNCH.zh-CN.md)
- [DSH Runtime 权限与工作区隔离说明](docs/DSH_RUNTIME.md)

**设计与联调规格**

- [Matrix Studio 前后端联调规格](spec.md)
- [Matrix Studio 离线原型](docs/design/matrix-studio.html)
- [Matrix Studio 风格设计](docs/design/MATRIX_STUDIO_STYLE.md)
- [Matrix Studio 产品设计](docs/design/MATRIX_STUDIO_PRODUCT.md)
- [Matrix Studio 架构设计](docs/design/MATRIX_STUDIO_ARCHITECTURE.md)
- [Matrix Studio 接口设计](docs/design/MATRIX_STUDIO_API.md)
- [Matrix Studio 后端能力清单](docs/design/MATRIX_STUDIO_BACKEND.md)

**工程与运维**

- [RELAY 架构与扩展点](docs/ARCHITECTURE.md)
- [RELAY 后端服务设计](docs/BACKEND_DESIGN.md)
- [RELAY AI 控制面（MCP）](docs/MCP_CONTROL_PLANE.md)
- [桌面版打包构建指南](docs/DESKTOP_BUILD.md)
- [Tauri 桌面壳](docs/TAURI_DESKTOP.md)
