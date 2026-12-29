# Matrix Agent 桌面版打包构建指南（Tauri 2）

本文档说明如何在本机开发、构建并打包 Windows 桌面版安装包与免安装便携 ZIP，以及如何通过 GitHub Actions 构建 macOS DMG。桌面壳只负责窗口、IPC 桥接和托管现有 Node 后端，React 控制台与后端业务代码保持原样。

> macOS 由 `src-tauri/tauri.macos.conf.json` 配置；`npm run desktop:build` 会生成 `.app` 与 `.dmg`，GitHub Actions 分别使用 `macos-15`（arm64）和 `macos-15-intel`（x64）构建双架构包。当前 macOS 产物为 ad-hoc 签名、未公证。

相关文件：

| 路径 | 作用 |
|---|---|
| `src-tauri/tauri.conf.json` | 应用标识、图标、NSIS 打包与资源映射 |
| `src-tauri/tauri.macos.conf.json` | macOS 专用打包目标、最低系统版本与签名配置 |
| `src-tauri/Cargo.toml` / `Cargo.lock` | Rust 依赖锁（Tauri 2.13.x、dialog/notification 插件） |
| `src-tauri/build.rs` | 声明桌面命令清单，生成 ACL 权限 |
| `src-tauri/capabilities/default.json` | 放行 `127.0.0.1:4080` 远程页面与桌面命令 |
| `src-tauri/src/lib.rs` | 窗口创建、后端进程托管、IPC 命令、路径处理 |
| `src-tauri/src/desktop-bridge.js` | 注入 `window.relayDesktop` |
| `scripts/prepare-desktop.mjs` | 暂存安装包资源（后端、前端、生产依赖、Node 运行时） |
| `scripts/package-portable-desktop.mjs` | 组装免安装便携目录、ZIP、manifest 与 SHA-256 |
| `tests/e2e/desktop-portable-smoke.mjs` | 便携版真机验收（内置 Node、便携数据、WebView2、窗口控制、退出清理） |
| `docs/TAURI_DESKTOP.md` | 架构、桥接契约与当前边界 |

---

## 1. 构建环境要求

下表为 Windows 本机构建要求；macOS CI 使用 GitHub 托管 runner 自带的 Xcode Command Line Tools 与 Node 24.9.0。

| 组件 | 要求 | 说明 |
|---|---|---|
| 操作系统 | Windows 10/11 x64 | 支持 NSIS 安装包与免安装便携 ZIP |
| Node.js | `>= 24.9.0`（已验证 25.8.0） | 后端使用内置 `node:sqlite`；打包时该 Node 运行时会被复制进安装包 |
| npm | 随 Node 安装 | 根目录、`backend/`、`frontend/` 依赖均需安装 |
| Rust | stable MSVC 工具链（已验证 1.100.1） | 需要 `rustc`、`cargo`；安装 Rust 时选择 `x86_64-pc-windows-msvc` |
| MSVC 生成工具 | Visual Studio Build Tools（C++ 生成工具 + Windows SDK） | Rust 链接与 `tauri-build` 嵌入资源需要 |
| WebView2 Runtime | Windows 11 自带；Windows 10 需安装 Evergreen Runtime | 运行时依赖；不参与编译 |
| Git | 任意较新版本 | 后端调用本地 `git` 管理 Worktree |

安装依赖：

```powershell
npm install                 # 根目录：@tauri-apps/cli、concurrently
npm run setup               # backend / frontend 依赖
```

桌面 CLI 已固定在根目录 `devDependencies`：`@tauri-apps/cli@^2.13.1`，无需全局安装 `cargo-tauri`。

---

## 2. 构建流水线

```text
npm run build                     tsc 编译 backend/dist；vite 构建 frontend/dist
        │
        ▼
node scripts/prepare-desktop.mjs  生成 src-tauri/resources/（被 .gitignore 忽略）
        │
        ▼
tauri build                       cargo --release 编译 Rust 壳并生成 NSIS
        │
        ├─ 产物 1：src-tauri/target/release/matrix-agent.exe
        └─ 产物 2：src-tauri/target/release/bundle/nsis/Matrix Agent_0.1.0_x64-setup.exe

npm run desktop:portable          tauri build --no-bundle + package-portable-desktop.mjs
        └─ artifacts/desktop/Matrix-Agent_0.1.0_x64-portable/ + .zip + manifest + sha256
```

### 2.1 常用命令

```powershell
# 开发运行（先构建前后端、暂存资源，再启动 tauri dev）
npm run desktop:dev

# 只刷新暂存资源
npm run desktop:prepare

# 完整打包当前平台安装包（Windows NSIS / macOS DMG，推荐）
npm run desktop:build

# Windows 免安装便携 ZIP（不触发 NSIS 工具下载）
npm run desktop:portable
```

> `tauri.conf.json` 没有配置 `beforeBuildCommand`，所以直接执行 `npx tauri build` 前需先手动执行 `npm run build && npm run desktop:prepare`。日常统一使用 `npm run desktop:build`。
>
> 在 macOS 上，`npm run desktop:build` 会合并 `tauri.macos.conf.json`，产物位于 `src-tauri/target/release/bundle/macos/` 与 `src-tauri/target/release/bundle/dmg/`；GitHub Actions 构建时还会对内置 Node 与 `node-pty` 等 Mach-O 资源执行 ad-hoc 签名。
>
> 只编译调试程序、不打安装包时可用：`npx tauri build --debug --no-bundle`（输出 `src-tauri/target/debug/matrix-agent.exe`，运行时读取仓库内 `backend/` 与 `frontend/dist`）。

### 2.2 `desktop:build` 各步骤

1. **`npm run build`**
   - `npm --prefix backend run build`：TypeScript 输出到 `backend/dist`。
   - `npm --prefix frontend run build`：`tsc -b && vite build` 输出到 `frontend/dist`。
2. **`node scripts/prepare-desktop.mjs`**（可加 `--force`）
   - 校验 `backend/dist/server.js`、`frontend/dist/index.html` 存在。
   - `src-tauri/resources/frontend/dist/`：每次全量刷新。
   - `src-tauri/resources/backend/dist/`、`package.json`、`scripts/start-local.mjs`：每次刷新。
   - `src-tauri/resources/backend/node_modules/`：仅复制生产依赖（通过 `npm ls --omit=dev --parseable --all` 列表），**默认只复制一次**；依赖变更后需 `--force` 或删除该目录。
   - `src-tauri/resources/node/node.exe`：复制当前执行脚本的 Node（或 `RELAY_NODE_BIN` 指定路径），**仅在缺失或体积变化时复制**；升级 Node 后可 `--force` 或删除 `resources/node`。
   - 完成后输出暂存体积（当前约 116 MB）。
3. **`tauri build`**
   - Release 编译 `matrix-agent.exe`（LTO、strip、`opt-level = "s"`）。
   - 按 `tauri.conf.json > bundle.resources` 映射进安装包：
     - `resources/backend` → `$INSTALL_DIR/relay/backend`
     - `resources/frontend` → `$INSTALL_DIR/relay/frontend`
     - `resources/node` → `$INSTALL_DIR/relay/node`
   - 调用 NSIS `makensis` 生成当前用户安装包（`installMode: currentUser`，无需管理员权限）。

### 2.3 `desktop:portable` 各步骤

1. **`npm run build`**：与安装版相同，生成 `backend/dist` 与 `frontend/dist`。
2. **`node scripts/prepare-desktop.mjs`**：生成 `src-tauri/resources/` 暂存资源。
3. **`tauri build --no-bundle`**：只编译 release `matrix-agent.exe`，不调用 NSIS / WiX，也不需要下载打包工具。
4. **`node scripts/package-portable-desktop.mjs`**：
   - 校验 release EXE、后端、生产依赖、前端与内置 Node。
   - 输出 `artifacts/desktop/Matrix-Agent_<version>_<arch>-portable/`，包含 `Matrix Agent.exe`、`relay/`、`portable.json` 与 `README.txt`。
   - 用系统 PowerShell `Compress-Archive` 生成 ZIP，并写入 manifest 与 SHA-256。
   - 打包前会拒绝包含 `data/`、`logs/` 的暂存目录；不会打包用户数据或日志。

---

## 3. 构建产物

| 产物 | 路径 | 当前大小 |
|---|---|---|
| 未打包可执行文件 | `src-tauri/target/release/matrix-agent.exe` | 约 6.4 MB |
| NSIS 安装包 | `src-tauri/target/release/bundle/nsis/Matrix Agent_0.1.0_x64-setup.exe` | 约 29.7 MiB |
| 暂存资源（不提交） | `src-tauri/resources/` | 约 116 MB |
| 便携目录（不提交，建议直接使用） | `artifacts/desktop/Matrix-Agent_0.1.0_x64-portable/` | 约 124 MiB |
| 便携 ZIP（按需本地生成，不提交） | `artifacts/desktop/Matrix-Agent_0.1.0_x64-portable.zip` | 约 46 MiB |
| 便携校验文件（本地生成，不提交） | `artifacts/desktop/Matrix-Agent_0.1.0_x64-portable.{manifest.json,sha256}` | 大小与 SHA-256 |

安装包包含：

```text
<安装目录>/
├─ matrix-agent.exe      Tauri 桌面壳
├─ uninstall.exe         卸载程序
└─ relay/
   ├─ node/node.exe       打包的 Node 运行时（当前约 91 MB）
   ├─ backend/            dist、start-local.mjs、package.json、仅生产依赖的 node_modules
   └─ frontend/dist/      构建后的 React 控制台
```

便携包包含：

```text
Matrix-Agent_0.1.0_x64-portable/
├─ Matrix Agent.exe                Tauri 桌面壳
├─ portable.json                   便携模式标记（存在时启用目录内数据与 WebView2 配置）
├─ README.txt                      运行、数据位置、清理与限制
└─ relay/
   ├─ node/node.exe                内置 Node 运行时
   ├─ backend/                     dist、start-local.mjs、package.json、生产依赖
   └─ frontend/dist/               构建后的 React 控制台
```

首次运行后，便携目录会新增 `data/`、`logs/`、`webview/`，不要把这些运行期目录打进发布包。

### 版本号与文件名

- 版本号来自 `src-tauri/tauri.conf.json > version`（当前 `0.1.0`），安装包文件名随之变化。
- 发版时建议同步修改根目录 `package.json > version` 与 `src-tauri/Cargo.toml > package.version`，避免诊断信息不一致。
- 产品名取自 `tauri.conf.json > productName`（当前 `Matrix Agent`）。

### 图标更新

图标源为 `frontend/public/matrix-agent-mark.svg`。重新生成：

```powershell
npx tauri icon frontend/public/matrix-agent-mark.svg --output src-tauri/icons
# 仅需 Windows 桌面时可删除移动端产物：
Remove-Item -Recurse -Force src-tauri/icons/android, src-tauri/icons/ios
```

`tauri.conf.json > bundle.icon` 引用了 `32x32.png`、`128x128.png`、`128x128@2x.png`、`icon.icns`、`icon.ico`。

---

## 4. 运行时数据与进程行为

| 场景 | 前端/API 地址 | 数据目录 | 后端日志 |
|---|---|---|---|
| 开发态（debug 构建） | `http://127.0.0.1:4080/` | 仓库 `backend/data` | 直接输出到启动终端 |
| 安装版（release 构建） | `http://127.0.0.1:4080/` | `%APPDATA%\com.matrixrelay.agent\data` | `%APPDATA%\com.matrixrelay.agent\logs\desktop-backend.log` |
| 便携版（存在 `portable.json`） | `http://127.0.0.1:4080/` | `<便携目录>/data` | `<便携目录>/logs/desktop-backend.log` |

- Worktree 根目录默认 `%USERPROFILE%\.relay-worktrees`（沿用 `backend/scripts/start-local.mjs`）。
- WebView2 用户数据目录：安装版为 `%LOCALAPPDATA%\com.matrixrelay.agent\webview`，便携版为 `<便携目录>/webview`。
- 启动顺序：Rust 先探测 4080 → 若已有健康的 RELAY 则复用（不托管、关闭桌面端也不会停止它）→ 否则拉起内置 Node 后端并等待 `/api/v1/health` 就绪 → 再创建 WebView 窗口。
- 退出时：通过 `taskkill /T /F` 结束自己拉起的 Node 子进程树（`RunEvent::Exit`）；复用的外部后端不受影响。
- 若窗口创建或 WebView2 初始化失败，已拉起的后端会被立即结束，不留下孤儿 Node。
- 端口固定 `4080`；若被非 RELAY 程序占用会弹出错误对话框并退出。
- 安装版、便携版与开发态数据库相互独立；如需迁移开发数据，先关闭两端，再备份并复制 `backend/data/relay.db*` 到目标数据目录。

### 新增桌面命令时的同步修改点

1. `src-tauri/src/lib.rs`：实现 `#[tauri::command]` 并加入 `generate_handler!`。
2. `src-tauri/build.rs`：在 `AppManifest::commands(&[...])` 中登记命令名；构建会在 `src-tauri/permissions/autogenerated/` 生成 `allow-<命令短横线形式>` 权限。
3. `src-tauri/capabilities/default.json`：在 `permissions` 中追加对应 `allow-...` 与（如需要）core 权限。
4. `src-tauri/src/desktop-bridge.js`：把命令映射到 `window.relayDesktop`（若属于前端桥接契约）。

---

## 5. 环境变量

| 变量 | 使用阶段 | 作用 |
|---|---|---|
| `TAURI_BUNDLER_TOOLS_GITHUB_MIRROR_TEMPLATE` | 首次打包 | GitHub 工具下载镜像模板，见下方“网络超时” |
| `RELAY_NODE_BIN` | `prepare-desktop.mjs` | 指定要打进安装包的 Node 可执行文件路径（默认 `process.execPath`） |
| `RELAY_REPO_ROOT` | 开发态运行 | 让 debug 版 `matrix-agent.exe` 使用指定仓库根目录 |
| `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` | 运行/自动化 | 例如设为 `--remote-debugging-port=9333`，用 Playwright CDP 连接 WebView2 |
| `RELAY_DESKTOP_DATA_DIR` | release 运行 | 覆盖桌面端数据目录（相对路径按 EXE 所在目录解析） |
| `RELAY_DESKTOP_LOG_DIR` | release 运行 | 覆盖桌面端启动日志目录（相对路径按 EXE 所在目录解析） |
| `RELAY_DESKTOP_WEBVIEW_DIR` | release 运行 | 覆盖 WebView2 用户数据目录（相对路径按 EXE 所在目录解析） |

---

## 6. 首次打包与网络超时处理

首次执行 `tauri build` 时，Tauri CLI 需要从 GitHub 下载 NSIS 与 `nsis_tauri_utils`，缓存到 `%LOCALAPPDATA%\tauri\`（会出现 `NSIS-3.13`、`NSIS-plugins` 等目录）。在直连 GitHub 不稳定的网络下会失败：

```text
Downloading https://github.com/tauri-apps/binary-releases/releases/download/nsis-3.13/nsis-3.13.zip
failed to bundle project: `timeout: global`
```

设置镜像模板后重试即可：

```powershell
$env:TAURI_BUNDLER_TOOLS_GITHUB_MIRROR_TEMPLATE = 'https://gh-proxy.com/https://github.com/<owner>/<repo>/releases/download/<version>/<asset>'
npm run desktop:build
```

说明：

- 模板占位符 `<owner>`、`<repo>`、`<version>`、`<asset>` 由 CLI 替换；`<version>` 对 WiX 场景是 release tag。
- 已实测 `https://gh-proxy.com/https://github.com/...` 可用；其他镜像可按同格式替换。
- 工具下载并校验一次后会缓存在本机，之后打包不再需要联网下载 NSIS（但首次克隆仓库仍需要 npm install 拉取依赖）。
- 该变量只影响打包工具下载，不影响运行时。

---

## 7. 验收与自检

### 7.1 构建后检查

```powershell
Get-Item 'src-tauri\target\release\matrix-agent.exe'
Get-Item 'src-tauri\target\release\bundle\nsis\Matrix Agent_0.1.0_x64-setup.exe'
```

确认安装包存在且大小正常（当前约 30 MB）；若明显偏小，检查 `src-tauri/resources/` 是否包含 `backend/dist`、`frontend/dist`、`node/node.exe`、`backend/node_modules`。

### 7.2 便携版端到端验收

先执行 `npm run desktop:portable`，再把 ZIP 解压到全新的独立目录（含空格路径也要验证）。`test:desktop-portable` 会检查 4080 / 9333 端口空闲并拒绝复用已有 `data/`、`logs/` 的目录：

```powershell
$dest = "F:\temp\matrix-agent-portable-smoke-$(Get-Date -Format yyyyMMdd-HHmmss)"
Expand-Archive -LiteralPath 'artifacts\desktop\Matrix-Agent_0.1.0_x64-portable.zip' -DestinationPath $dest
npm run test:desktop-portable -- --app "$dest\Matrix-Agent_0.1.0_x64-portable" --out "artifacts\desktop\verify\portable-smoke"
```

验收报告与截图输出到 `--out` 目录。自动检查项：

- `GET /api/v1/health` 返回 `dbOk=true`，内置后端来自解压目录的 `relay\node\node.exe`，父进程是桌面 EXE。
- 便携目录生成 `data\relay.db`、`logs\desktop-backend.log`、`webview\EBWebView`；未创建 `%APPDATA%\com.matrixrelay.agent`。
- WebView2 页面为 `http://127.0.0.1:4080/`，`window.relayDesktop` 完整，自定义标题栏和 V5 首页正常渲染，无 `pageerror`。
- 标题栏最大化/还原、最小化可用；点击关闭后应用退出码为 0，内置 Node 退出且 4080 释放。

也可以手动验收：解压 ZIP → 双击 `Matrix Agent.exe` → 查看 `data/`、`logs/`、`webview/` → 检查窗口控制与标题栏关闭 → 确认无残留 `node.exe ... start-local.mjs`。

### 7.3 安装包冒烟流程（不改动正式数据）

以下流程已在本机完整验证（注意 `/D=` 必须放在最后、路径尽量不含空格且不要加引号）：

```powershell
# 1. 静默安装到临时目录
$setup = 'src-tauri\target\release\bundle\nsis\Matrix Agent_0.1.0_x64-setup.exe'
$dir = 'F:\temp\opencode\ma-install'
Start-Process $setup -ArgumentList '/S', "/D=$dir" -Wait

# 2. 启动安装版并检查健康接口
$app = Start-Process "$dir\matrix-agent.exe" -PassThru
(Invoke-WebRequest -UseBasicParsing http://127.0.0.1:4080/api/v1/health).Content

# 3. 检查数据目录已创建（首次启动）
Get-ChildItem "$env:APPDATA\com.matrixrelay.agent\data"
Get-Content "$env:APPDATA\com.matrixrelay.agent\logs\desktop-backend.log" -Tail 5

# 4. 关闭窗口后确认应用与内置后端都退出（无残留监听 4080）
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'start-local\.mjs' }

# 5. 静默卸载并清理测试数据
Start-Process "$dir\uninstall.exe" -ArgumentList '/S' -Wait
Remove-Item "$env:APPDATA\com.matrixrelay.agent" -Recurse -Force -ErrorAction SilentlyContinue
```

### 7.4 功能验收点

- [ ] 窗口使用自定义标题栏（无系统标题栏），拖拽区、最小化、最大化/还原、关闭按钮可用
- [ ] 首页正常加载，侧栏、任务、设置等页面可切换（与浏览器访问 `http://127.0.0.1:4080/` 一致）
- [ ] `window.relayDesktop.isDesktop === true`，`window.relayDesktop.platform === 'windows'`
- [ ] 标题栏关闭时存在活动运行会弹出确认；确认后关闭
- [ ] 关闭桌面端后无残留 `node.exe ... start-local.mjs`，4080 端口释放
- [ ] 系统通知（最小化且出现待处理时）与“另存文本”对话框可用（依赖系统通知设置）
- [ ] 安装版首次启动数据落在 `%APPDATA%\com.matrixrelay.agent\data`
- [ ] 便携版首次启动数据落在 `<便携目录>\data`，日志在 `<便携目录>\logs`，WebView2 缓存在 `<便携目录>\webview`
- [ ] 便携版关闭后无残留 `relay\node\node.exe ... start-local.mjs`，4080 与 9333（如启用调试）释放

---

## 8. 常见问题排查

| 现象 | 原因与处理 |
|---|---|
| 打包报 `timeout: global`（下载 NSIS/WiX） | 设置 `TAURI_BUNDLER_TOOLS_GITHUB_MIRROR_TEMPLATE` 后重试；见 §6 |
| 安装版启动弹错误框“port 4080 is already in use…” | 4080 被其他程序占用。用 `Get-NetTCPConnection -LocalPort 4080` 找到占用进程并停止；若占用者是 RELAY 且健康，正常会自动复用，不会报错 |
| 启动后白屏/连接失败，日志在 `desktop-backend.log` | 查看 `%APPDATA%\com.matrixrelay.agent\logs\desktop-backend.log`；开发态看终端输出；优先确认 `backend/dist`、`frontend/dist` 是否最新 |
| 日志出现 `EISDIR ... lstat 'F:'` | Tauri 在 Windows 返回 `\\?\` 扩展路径，Node 模块加载器会错误解析。`lib.rs` 的 `simplify_path()` 已处理；若新增传路径给 Node 的逻辑，务必先规范化 |
| 后端日志 `attempt to write a readonly database` | 检查数据目录/数据库写入权限，或是否有其它进程以不同权限占用 `relay.db`（开发态对应 `backend/data`，安装版对应 `%APPDATA%\com.matrixrelay.agent\data`） |
| 便携版提示 `cannot create data dir ...` / `cannot create WebView2 data dir ...` | 解压位置不可写（例如 Program Files）。改解压到当前用户可写目录（桌面、`D:\Apps` 等） |
| 便携版 WebView2 报 `0x800700AA` / 资源占用 | 便携版使用独立 `<便携目录>\webview`；确认没有用两个进程同时指向同一份解压目录，并确认目录可写。仍失败时关闭该便携实例，备份后删除其 `webview\` 缓存目录再启动 |
| 修改后端依赖后安装版缺包 | `resources/backend/node_modules` 默认只暂存一次，执行 `node scripts/prepare-desktop.mjs --force` 或删除 `src-tauri/resources` 后重打 |
| 升级了 Node 但安装包仍用旧运行时 | 同上，`resources/node/node.exe` 仅在缺失或大小变化时更新，使用 `--force` 或删除该文件 |
| 开发态 `npm run desktop:dev` 源码改了界面没变 | 当前未接 Vite HMR，需重新执行 `npm run desktop:dev` |
| 安装/运行被 SmartScreen 拦截 | 默认便携构建仍未签名；正式分发前配置 Authenticode 签名环境变量后重打：`MATRIX_SIGN_CERT_THUMBPRINT`（当前用户证书存储中的代码签名证书）或 `MATRIX_SIGN_PFX_PATH` + `MATRIX_SIGN_PFX_PASSWORD`，可选 `MATRIX_SIGN_TIMESTAMP_URL`（默认 DigiCert 时间戳）与 `SIGNTOOL_PATH`。`scripts/package-portable-desktop.mjs` 会在打包 ZIP 前对 `Matrix Agent.exe` 签名，并在 manifest 记录 `authenticode`；`verify-studio-release.ps1 -RequireSignature` 可校验签名。未提供证书时仍生成未签名包并明确提示 |
| 目标机器无 WebView2（老 Windows 10） | 安装 WebView2 Evergreen Runtime，或后续在 `bundle.windows.webviewInstallMode` 配置离线/嵌入安装模式 |
| `npx tauri build` 报缺前端产物 | 先执行 `npm run build && npm run desktop:prepare`，或直接用 `npm run desktop:build` |

---

## 9. 发布检查清单与后续优化

发版前：

- [ ] 更新 `src-tauri/tauri.conf.json > version`（并同步 `package.json`、`Cargo.toml` 版本）
- [ ] 如品牌变更，重新生成 `src-tauri/icons`
- [ ] `npm run desktop:build` 成功，记录安装包大小与 SHA-256
- [ ] `npm run desktop:portable` 成功，记录 ZIP 大小与 SHA-256，并按 §7.2 做全新解压验收
- [ ] 在干净的 Windows 机器/虚拟机上执行 §7.2 安装、启动、关闭、卸载流程
- [ ] 在 Apple Silicon 与 Intel macOS 上安装 DMG，验证启动、后端就绪、退出与清理流程
- [ ] 覆盖安装旧版本验证升级路径与 `%APPDATA%\com.matrixrelay.agent\data` 数据保留
- [ ] 安全软件扫描与代码签名校验（配置签名环境变量后执行 `scripts/verify-studio-release.ps1 -RequireSignature`）

当前已知边界与可选优化：

- 暂存资源约 116 MB 的主因是打包了完整 `node.exe`（约 91 MB）；后续可用 esbuild 把后端打成单文件、或仅在目标机无 Node 时安装运行时来减小体积。
- 已提供可选 Authenticode 签名管线，但本机当前未安装代码签名证书，因此本次构建仍为未签名；接入自动更新与崩溃上报前仍需固定签名密钥管理流程。
- 便携版数据、日志与 WebView2 缓存存放在解压目录旁；移动或删除前先退出应用。Worktree 默认仍在 `%USERPROFILE%\.relay-worktrees`，不会随便携目录一起移除。
- 便携 ZIP 由 Windows 自带 PowerShell `Compress-Archive` 生成，使用 Windows 资源管理器或 `Expand-Archive` 解压；文件名含空格，建议用引号处理路径。
- 端口固定 `4080`、远程页面权限白名单固定为 `127.0.0.1:4080` / `localhost:4080`；如需动态端口，应改为 Tauri 自定义协议加载前端并把 API 基址指向本地后端。
- Alt+F4 / 任务栏关闭目前直接退出，不触发前端“仍有运行中节点”确认；可在 Rust `CloseRequested` 中转发给前端补齐。
- macOS 已提供 Apple Silicon / Intel DMG 打包配置，当前为 ad-hoc 签名且未公证；Linux 尚未提供打包配置。
- GitHub Actions 的 `Desktop Release` 使用 `windows-latest` 构建 Windows 包，使用 `macos-15` / `macos-15-intel` 构建双架构 DMG；推送 `v*` 标签时由 `publish-release` 汇总发布。
