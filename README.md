# RELAY Backend

RELAY 本地多仓库协作控制平面后端，面向本机多仓库并行开发，统一编排与观测 `PI`、`DSH`、`OPENCODE` 三种本地 CLI 编码执行引擎。

- 架构与接口设计：[`BACKEND_DESIGN.md`](./BACKEND_DESIGN.md)
- 后端开发、部署与 Windows 运行指南：[`backend/README.md`](./backend/README.md)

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

打开 <http://127.0.0.1:5173>。首次使用先在「项目仓库」注册本机 Git 仓库，再在「协作任务」创建任务并派发运行。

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
