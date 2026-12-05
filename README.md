# RELAY 本地多仓库协作控制平面

RELAY 面向本机多仓库并行开发，统一编排与观测 `PI`、`DSH`、`OPENCODE` 三种本地 CLI 编码执行引擎，并提供跨仓库的 Thread / Turn / Handoff 协作核心。

- 架构与接口设计：[`BACKEND_DESIGN.md`](./BACKEND_DESIGN.md)
- 跨仓协作核心设计：[`docs/superpowers/specs/2026-12-04-cross-repo-collaboration-core-design.md`](./docs/superpowers/specs/2026-12-04-cross-repo-collaboration-core-design.md)
- 后端开发、部署与 Windows 运行指南：[`backend/README.md`](./backend/README.md)

## 当前能力

- **运行控制**：Mission / Run / 5 步进度 / 真实 Git Worktree / Diff / 测试解析 / 产物 SHA-256 下载。
- **单写者与审批**：每个仓库同时只允许一个写入者；写锁强制释放走人工审批。
- **协作核心（v2）**：Mission 自动生成仓库 Thread；手动依赖边；handoff 冻结后自动放行下游；outbox → 消息时间线；reply Turn；人工 escalation 收件箱；回合/轮次预算。
- **协作治理（v2.1）**：依赖边自动投影为 `Mission.dependencies`（RailMap 同步）；handoff 冻结前可人工编辑并保留版本；顶部/侧栏/全局收件箱待裁决徽标；RunDrawer 协作上下文与按需完整详情；协作房间支持线程目标/角色编辑、消息过滤与主动升级。
- **统一入口**：`POST /missions/:id/runs` 现在作为对应仓库 Thread 的 work Turn 兼容别名；`POST /messages/:id/reply`、人工升级、全局收件箱、旧依赖边同步均已接入。
- **治理闭环（M4）**：验收后按 `requireCrossReview` + 仓库 `autoCrossReview` 自动调度异构 Harness 交叉审查，并把结论写回原 Run 的 `crossReview`；`contractChange` / `stagePromote` / `externalPush` 审批闸口会挂起运行，批准后恢复等待验收，驳回则终止。
- **证据驱动验收**：支持测试证据验收；有下游依赖的 Turn 必须产出 handoff 才能验收。
- **工程护栏**：SQLite v1 → v2 迁移、幂等键、SSE 断线补发、可选 Bearer Token、CORS 白名单、运行列表分页。

## 当前能力边界

- 当前三种 Harness 都通过 CLI 流式协议接入；`DSH` 的 `pty-supervisor`、`OPENCODE` 的 `local-api` 以及运行中 `guide`/`pause`/`resume` 尚未接通，相关 API 会明确返回 `422 CAPABILITY_UNSUPPORTED`，不会记录假成功事件。
- 设置页的接入模式固定为 `cli-stream`；`defaultModel` 目前仅作为路由元数据保存，尚未自动追加到 CLI 参数。自治等级 `observe` 会强制四类审批闸口，其余等级沿用显式触发器配置。
- SQLite 事件/播报/幂等键有保留期清理；SSE 补发单次最多 5000 条，前端不再因原始日志块刷新全量 bootstrap。

## 快速开始

前置依赖：Node.js `>= 24.9.0`（DSH 运行时要求）、Git、可选的本机 `pi` / `dsh` / `opencode` CLI。

### 启动 Web 控制平面

终端 1（后端，默认监听 `127.0.0.1:4080`）：

```bash
cd backend
npm install
npm run build
npm start
```

终端 2（前端，默认监听 `127.0.0.1:5173`，Vite 将 `/api` 代理到后端）：

```bash
cd frontend
npm install
npm run dev -- --host 127.0.0.1 --port 5173
```

打开 <http://127.0.0.1:5173>。首次使用先在「项目仓库」注册本机 Git 仓库，再在「协作任务」创建任务，进入「协作房间」添加依赖边并派发 Turn。

### 可选访问令牌

设置 `RELAY_AUTH_TOKEN` 后，除 `/api/v1/health` 外所有 API 都需要 `Authorization: Bearer <token>`（SSE 与下载链接支持 `?token=`）。前端可通过 `VITE_RELAY_TOKEN` 或浏览器 `localStorage['relay.token']` 提供令牌；CORS 默认仅允许 `http://127.0.0.1:5173` 与 `http://localhost:5173`，可用 `RELAY_ALLOWED_ORIGINS` 覆盖。

### macOS / Linux

```bash
cd backend
npm install
npm run typecheck
npm run build
npm start
```

### Windows 10 / 11 (PowerShell)

```powershell
cd backend
npm install
npm run build
$env:RELAY_HOST = "127.0.0.1"
$env:RELAY_PORT = "4080"
$env:RELAY_DATA_DIR = "C:\relay-data"
npm start
```

启动后默认仅监听 `http://127.0.0.1:4080`，可通过 `GET /api/v1/health` 与 `GET /api/v1/bootstrap` 验证服务状态，并通过 `npm run smoke:cli` 仅做本机 CLI `--version` 探针（不消耗模型额度）。

## HP 多服务演示（1 前端 + 2 后端）

`F:\Project\HP` 下准备了三个独立 Git 仓库，用于模拟真实的前后端协作：

| 仓库 | 角色 | 内容 |
|---|---|---|
| `HP/web-console` | 前端 | 游客结账 UI、金额格式化、结账校验 |
| `HP/order-service` | 后端 B | 创建游客订单、金额汇总 |
| `HP/payment-service` | 后端 C | 支付意图、回调地址 |

三个仓库各自带有 `package.json`、源码、测试和 `contracts/checkout-api.yaml`，`npm test` 均可独立通过。

### 端到端点击测试

在仓库根目录启动后端与前端后，使用 Playwright 驱动真实页面完成：

1. 通过 UI 注册 3 个仓库；
2. 创建 `Guest checkout HP` 任务；
3. 在协作房间添加 `WEB -> ORDERS`、`WEB -> PAYMENTS`；
4. 先派发两个下游 Turn（进入 `pending_dependency`、不占写锁）；
5. 派发 WEB 上游 Turn，产出 handoff；
6. 在 RunDrawer「人工干预」页签验收证据；
7. 验证下游自动启动、依赖边冻结；
8. 制造一个需要人工裁决的 escalation，并在右侧收件箱提交裁决。

```bash
cd frontend
npx playwright install chromium
npm run test:e2e:demo
```

Windows 如使用已有 Chromium，可设置：

```powershell
$env:PLAYWRIGHT_CHROMIUM_EXECUTABLE = "C:\path\to\chrome.exe"
npm run test:e2e:demo
```

脚本要求后端使用全新数据目录，并使用 `backend/test/fixtures/fake-*.cmd` 作为本地 CLI（不消耗模型额度）。截图与日志输出到 `F:\temp\relay-demo`。

## 测试与检查

```bash
cd backend
npm run typecheck
npm test          # 20 个后端测试
npm run build

cd frontend
npm run typecheck
npm run lint
npm run build
```
