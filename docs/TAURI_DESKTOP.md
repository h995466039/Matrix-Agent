# Tauri 桌面壳

桌面壳不改产品功能，也不重写前端：React 控制台保持 1:1，用 Tauri 2 作为桌面宿主，把现有 Node 控制面作为本地后端拉起。支持免安装便携 ZIP 与 NSIS 安装包两种发布形态。

> 完整的构建、打包、验收与故障排查步骤见 [桌面版打包构建指南](DESKTOP_BUILD.md)。

## 结构

```text
src-tauri/
  src/main.rs            桌面入口
  src/lib.rs             后端进程托管、窗口、IPC 命令
  src/desktop-bridge.js  注入 window.relayDesktop
  capabilities/          只放行 127.0.0.1:4080 的远程页面与桌面命令
  tauri.conf.json        窗口/打包配置（NSIS，currentUser）
  icons/                 由 frontend/public/matrix-agent-mark.svg 生成
scripts/prepare-desktop.mjs  为安装包准备 backend dist、生产依赖、frontend dist 与 Node 运行时
scripts/package-portable-desktop.mjs  将 release EXE 与暂存资源组装为免安装目录和 ZIP
tests/e2e/desktop-portable-smoke.mjs  便携包端到端验收（WebView2 / 桥接 / 窗口控制 / 清理）
```

运行形态：

```text
WebView2 ── http://127.0.0.1:4080 ──> Node/Fastify（现有后端：静态 UI + REST + SSE + /mcp）
    │
    └─ window.relayDesktop（由 Tauri 注入）──> Rust 命令：窗口控制 / 另存文本 / 通知
Tauri Rust 宿主 ── 启动并托管 Node 后端子进程，退出时结束子进程树
```

前端已有 `frontend/src/desktop.ts`、`DesktopTitleBar.tsx` 和 `data-tauri-drag-region`，所以桌面壳不需要改 React 代码。

## 开发运行

```bash
npm run desktop:dev
```

该脚本依次执行 `npm run build`（前后端）、`scripts/prepare-desktop.mjs`（准备资源）和 `tauri dev`。

- WebView 直接访问 `http://127.0.0.1:4080/`，与浏览器模式完全同源，SSE、下载、预览、深链接行为不变。
- 开发态优先读取仓库内的 `backend/dist`、`frontend/dist` 和 `backend/data`；启动时使用系统 `node`。
- 如果 4080 上已经有一个健康运行的 RELAY（例如 `npm start` 或另一个窗口），桌面壳会直接复用，不会重复打开 SQLite；该进程不归本次桌面实例管理。
- 如果 4080 被其他程序占用，会弹出错误提示并退出。
- 如果修改了前端/后端源码，需要重新执行 `npm run desktop:dev`（当前尚未接 Vite 热更新）。

## 打包发布

### 免安装版（便携 ZIP）

```bash
npm run desktop:portable
```

该命令依次执行前后端构建、`prepare-desktop.mjs`、`tauri build --no-bundle` 和便携组装，不依赖 NSIS 工具下载。产物在 `artifacts/desktop/`：

- `Matrix-Agent_<version>_<arch>-portable/`：可直接双击运行的便携目录（正式启动使用干净的模型配置引导，不预置演示目录）
- `Matrix-Agent_<version>_<arch>-portable.zip`：按需生成的分发包（大体积文件不再纳入 Git）
- `Matrix-Agent_<version>_<arch>-portable.manifest.json`：大小、文件计数与 SHA-256
- `Matrix-Agent_<version>_<arch>-portable.sha256`：ZIP 校验行

`artifacts/desktop/` 下的便携目录、ZIP、manifest、`.sha256` 与验收输出均默认被 Git 忽略；仓库只提交 `frontend/dist` 与 `backend/dist` 构建产物。分发前请在本机完成便携版端到端验收并核对 `Matrix Agent.exe` 的 SHA-256。

便携目录结构：

```text
Matrix-Agent_0.1.0_x64-portable/
├─ Matrix Agent.exe
├─ portable.json          便携模式标记
├─ README.txt             运行与清理说明
└─ relay/
   ├─ backend/            dist、start-local.mjs、package.json、生产依赖
   ├─ frontend/dist/
   └─ node/node.exe
```

- 解压到任意可写目录后双击 `Matrix Agent.exe`，无需安装、无需系统 Node.js。
- `portable.json` 存在时，数据、日志与 WebView2 缓存分别落在便携目录的 `data/`、`logs/`、`webview/`；不写入 `%APPDATA%\com.matrixrelay.agent`。
- Worktree 默认仍为 `%USERPROFILE%\.relay-worktrees`（沿用 `start-local.mjs` 规则）；删除便携目录不会删除仓库或 Worktree。
- 可用 `RELAY_DESKTOP_DATA_DIR`、`RELAY_DESKTOP_LOG_DIR`、`RELAY_DESKTOP_WEBVIEW_DIR` 覆盖上述三个位置（相对路径按 EXE 所在目录解析）。
- 验收时请从 ZIP 重新解压到独立目录；不要直接在最终交付的便携目录内运行，以免把 `data/`、`logs/`、`webview/` 带进发布包。

### NSIS 安装版

```bash
npm run desktop:build
```

产物在 `src-tauri/target/release/bundle/nsis/`。安装包资源里包含：

- `relay/backend`：`backend/dist`、`start-local.mjs`、`package.json`、仅生产依赖的 `node_modules`
- `relay/frontend/dist`
- `relay/node/node.exe`（当前开发机的 Node 运行时，避免要求用户机器预装 Node 24.9+）

安装版数据目录与开发态分开：

- 数据：`%APPDATA%\com.matrixrelay.agent\data`（`relay.db`、artifacts、logs 等）
- 启动日志：`%APPDATA%\com.matrixrelay.agent\logs\desktop-backend.log`
- WebView2 配置：`%LOCALAPPDATA%\com.matrixrelay.agent\webview`
- Worktree 默认仍为 `%USERPROFILE%\.relay-worktrees`（沿用 `start-local.mjs` 规则）

## 桥接契约（`window.relayDesktop`）

| 前端调用 | Tauri 命令 | 行为 |
|---|---|---|
| `minimize()` | `desktop_minimize` | 最小化窗口 |
| `toggleMaximize()` | `desktop_toggle_maximize` | 最大化/还原 |
| `close()` | `desktop_close` | 关闭窗口；应用退出时结束托管的 Node 子进程树 |
| `saveTextFile(name, content)` | `desktop_save_text_file` | 原生保存对话框 + 写入文本 |
| `notify(title, body)` | `desktop_notify` | 系统通知（窗口隐藏/最小化且有新待处理时触发） |
| 不注入 `confirmClose` | — | 沿用前端已有的“仍有运行中节点”二次确认逻辑 |
| 不注入 `copyText` | — | 走 WebView 的 `navigator.clipboard` |

## 已知边界与下一步

- **Alt+F4 / 任务栏关闭** 目前直接关闭窗口，不经过前端“仍有运行中节点”确认；标题栏关闭按钮会经过确认。后续可在 Rust 的 `CloseRequested` 事件里转发给前端。
- 端口固定 `4080`，远程页面能力白名单也只放行该端口；若后续要动态端口或去掉 HTTP 同源依赖，可改为 Tauri 自定义协议加载前端并把 API 基址指向本地后端。
- 便携版与安装版各自使用独立 WebView2 数据目录；同一机器上同时运行两个实例时，后启动实例会复用 4080 上已健康运行的 RELAY 后端及其数据。
- 安装包自带 Node 运行时与生产依赖，暂存资源约 116 MB；后续可用 esbuild 把后端打成单文件进一步瘦身。
- 本阶段 Node 后端未变；后续若要迁 Rust 后端，可保持 `http://127.0.0.1:4080` 契约直接替换子进程。
- 打包时 Tauri CLI 会从 GitHub 下载 NSIS / nsis-tauri-utils 工具。如果直连 GitHub 超时，可先设置镜像模板再打包：

  ```powershell
  $env:TAURI_BUNDLER_TOOLS_GITHUB_MIRROR_TEMPLATE = 'https://gh-proxy.com/https://github.com/<owner>/<repo>/releases/download/<version>/<asset>'
  npm run desktop:build
  ```
- 已在 Windows 11 + WebView2（Edge 159）+ Node 25.8 上验证：开发态窗口、桥接 IPC、退出清理；NSIS 安装 → 启动（使用包内 Node 与 `%APPDATA%\com.matrixrelay.agent\data`）→ 关闭清理 → 静默卸载；以及便携 ZIP 全新解压到带空格路径 → 使用包内 Node 与便携 `data/logs/webview` → 页面与桥接加载 → 最大化/还原/最小化 → 标题栏关闭 → 进程退出与 4080 释放。
