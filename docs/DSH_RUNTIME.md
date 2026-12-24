# DSH Runtime 权限与工作区隔离说明

本文记录 Matrix Relay 对 DSH（`dsh-tui dsh` 透传或直接 `dsh`）的权限策略、Windows runtime 实测边界，以及工作区隔离不可用时的显式人工配置路径。该策略以 `backend/src/dsh-command.ts` 为准。

## 1. 当前策略

- **默认写入模式：`workspace-write`**（最小工作区写入）。授权写回合传入：
  `--permission-mode workspace-write --approval-policy never --json -`。
- **只读规划保持不变**：只读回合固定传 `--permission-mode read-only --approval-policy never --json -`，不读取写权限配置。
- **审批策略保持 `never`**：headless 没有人工审批通道，模型请求提升权限时直接被拒绝，不会弹出隐式升级，也不会在失败后重试更高权限。
- **禁止失败时自动提升权限**：任何只读/工作区写入失败都不会回退到 `danger-full-access`，不会自动重试，也不会修改用户配置或环境变量。
- **配置值校验**：`DSH_PERMISSION_MODE` 仅允许 `workspace-write`（默认）或显式的人工覆盖值 `danger-full-access`。空值使用默认 `workspace-write`；`read-only` 保留给规划回合，配置到写回合会报错；其它未知值在启动子进程前直接失败并提示合法值。非法配置由 `DshPermissionModeError`（`DSH_INVALID_PERMISSION_MODE`）拒绝。
- **工作区隔离失败的处理**：当 DSH runtime 报出 `SANDBOX_UNAVAILABLE`、`SANDBOX_PREPARATION_FAILED`、`sandbox-local: windows-acl ...`、`SetNamedSecurityInfoW failed`、`workspace grant failed` 或未知 preset 等错误时，Relay 以 fail-closed 方式保留原始错误并追加中文/英文处置说明，明确给出 `docs/DSH_RUNTIME.md` 与人工配置路径；不会静默改成全权限。

## 2. 本机 runtime 实测结果（Windows）

检查日期：2026-12-24。本机安装：

```text
dsh-tui --version          -> @deepseek-harness-tui/dsh-tui 0.20.2 (launcher)
dsh-tui dsh --version      -> 0.3.0-rc.3
dsh --version              -> 0.3.0-rc.3
```

`dsh-tui dsh --profile headless --help` 与 `dsh --profile headless --help` 输出一致，暴露：

```text
--json
--session-id <id>
--permission-mode <preset>
--approval-policy <policy>   (choices: "ask", "never")
--add-dir <path>             (repeatable)
```

`dsh-tui dsh ...` 是到 `dsh --profile headless ...` 的透传；headless profile 由 `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-headless` 组合，base 配置声明了 `read-only` / `workspace-write` / `danger-full-access` 三个权限 preset，并挂载 `dsh-sandbox-local`（Windows 使用 `dsh-sandbox-windows-acl` 受限令牌后端）。

在隔离 `DSH_HOME` 和临时工作区中实际运行结果：

1. `--permission-mode read-only --approval-policy never` 可正常完成只读规划。
2. `--permission-mode workspace-write --approval-policy never`：
   - 文件工具 `write` 可在工作区内创建文件，文件工具受 `workspace-write` 边界约束；
   - `pwsh` 工具在本机隔离目录尝试启动时，Windows ACL 授权失败：
     `sandbox-local: windows-acl workspace grant failed: Win32Error: SetNamedSecurityInfoW failed (Win32 5) ...`（`SANDBOX_PREPARATION_FAILED`），命令未执行；
   - 该失败被原样返回给模型和调用方，模型没有得到 `danger-full-access`，也没有自动升级或重试；
   - 这说明当前 Windows 0.3.0-rc.3 runtime 具备 `workspace-write` 模式及文件工具隔离，但本机目录 ACL 条件下 **shell/进程隔离未能建立**（属于 partial/失败，不能被描述为完整 OS 沙箱）。

结论：Relay 默认使用 `workspace-write`；在 Windows 上如果 runtime/目录 ACL 无法建立工作区隔离，错误必须清晰暴露并由人工处置，不能静默回退到全权限。当前实现满足该要求。

## 3. 工作区隔离不可用时的处置

### 3.1 推荐：修复 runtime 或改用支持平台

- 确认当前 Windows 用户对工作区和临时目录拥有 Full control（至少可修改 DACL 并写入 SACL/所有者权限），使 `dsh-sandbox-windows-acl` 的 `SetNamedSecurityInfoW` 能成功；或
- 升级/更换 DSH runtime 到已验证支持 Windows ACL 工作区隔离的版本；或
- 在 Linux/macOS 等有完整沙箱后端的平台运行 DSH。
- 修复后保持 `DSH_PERMISSION_MODE` 未设置（或显式设为 `workspace-write`），重启 Relay。

### 3.2 人工显式全权限覆盖（有风险，默认不会自动启用）

只有在操作者明确接受“无文件沙箱”风险时才可显式配置：

```powershell
# 仅对启动 Relay 的进程/服务环境设置，然后重启服务
$env:DSH_PERMISSION_MODE = "danger-full-access"
```

- 该配置使授权写回合传 `--permission-mode danger-full-access --approval-policy never`；`--approval-policy never` 仍会拒绝模型自行请求的权限提升，但 preset 本身已无文件沙箱。
- Relay 仍会在独立临时 worktree 中执行任务以保护源仓库，但 **worktree 不等于沙箱**，不应宣传为强权限隔离。
- 删除该环境变量（或设置为 `workspace-write`）即可回到默认最小写入模式。
- 不要配置 `read-only` 或未知值：写回合会在启动前明确报错。

## 4. 确定性测试与真实回归命令

```powershell
npm --prefix backend run typecheck
cd backend
node --import tsx --test --test-concurrency=1 test/dsh-tui.test.ts
```

真实小型 DSH 规划 → 授权 → 隔离 worktree 写入验证（不覆盖共享 `frontend/dist`，使用隔离临时前端构建、临时后端数据目录与临时源仓库；不要设置 `DSH_PERMISSION_MODE`，以验证产品默认 `workspace-write`）：

```powershell
$env:RELAY_REAL_ENGINES = "1"
$env:RELAY_STUDIO_REAL_HARNESS = "DSH"
# 可选：$env:RELAY_TEST_ROOT = "F:\temp"
node tests/e2e/studio-real-engine.mjs
```

2026-12-24 本机实测通过（未设置 `DSH_PERMISSION_MODE`，使用隔离 `DSH_HOME` 与子进程配置）：

```text
STUDIO REAL ENGINE PASS
harness=DSH  harnessVersion="dsh-tui 0.20.2 / DSH 0.3.0-rc.3"
conversationId=CNV-VDYU2E  planId=PLN-B3J203  authorizationId=AUT-7WPEN4
attemptId=ATT-EENFXN  commit=7ae89e0224f10bf4031d437d03757bb954746091
files=["OK.txt"]  sourceClean=true  SHARED_DIST_UNCHANGED=True
```

只读规划阶段未写源仓（`OK.txt` 不存在），授权后在隔离 worktree 创建 `OK.txt`，临时源仓保持干净且 HEAD 未移动；共享 `frontend/dist` 时间戳未变化。测试未修改用户环境或共享 dist，未打包、未提交。

补充：`tests/e2e/v5-real-dsh.mjs` 与 `tests/e2e/v5-real-dsh-browser.mjs` 现在也断言产品默认写模式为 `workspace-write`。若这些完整链路需要在工作区内执行 shell/测试命令，而当前 Windows host 的 ACL 仍报 Win32 5，应先在测试进程显式设置 `DSH_PERMISSION_MODE=danger-full-access`（人工覆盖）或修复工作区 ACL；Relay 默认仍保持 `workspace-write`，不会自动提升。
