# RELAY AI 控制面（MCP）

RELAY 的目标不是「让人点界面」，而是让 AI 能像操作自己的工具一样操作整个控制平面。这个控制面把 RELAY 的全部运行能力与配置能力同时暴露为：

1. **MCP 工具**：`http://127.0.0.1:4080/mcp`（Streamable HTTP）。
2. **REST API**：`http://127.0.0.1:4080/api/v1`（既有接口，全部保留）。
3. **运行时技能**：每个 Worktree 的 `.relay/skills/relay-control/SKILL.md`。
4. **PI 技能与 MCP 注册**：`npm run install:pi` 写入 `~/.pi/agent/mcp.json` 与 `~/.pi/agent/skills/relay-control/SKILL.md`。
5. **MCP prompts**：`operate`、`self_modify`。

MCP 与 REST 共用同一个 Fastify 实例、服务层和 SQLite 数据库，不存在第二套业务规则。写锁、审批触发、能力上限、人工决策队列仍然生效。

## 启动

```bash
npm start                 # 后端 + UI + MCP，同一端口
```

MCP 健康检查（JSON-RPC）：

```bash
curl -s http://127.0.0.1:4080/mcp \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{}}}'
```

设置 `RELAY_AUTH_TOKEN` 后，`/mcp` 与 `/api/` 一样需要 Bearer Token。PI 的全局 MCP 配置由安装器写入 `~/.pi/agent/mcp.json`：

```jsonc
{
  "mcpServers": {
    "relay": {
      "url": "http://127.0.0.1:4080/mcp",
      // 仅当安装时 RELAY_AUTH_TOKEN 已设置才会写入；默认无鉴权时不写
      "headers": { "Authorization": "Bearer ${RELAY_AUTH_TOKEN}" },
      "exposure": "codemode",
      "description": "RELAY multi-repository collaboration control plane. Use only when the task explicitly requires inspecting or changing RELAY itself."
    }
  }
}
```

安装与验证：

```bash
npm run install:pi    # 构建后端并写入 PI 全局 MCP 配置与技能
pi mcp list           # 应显示 relay connected
```

安装器只合并 `relay` 条目，不覆盖其他 MCP server；已有的 `mcp.json` 会先备份为 `mcp.json.relay-bak-<时间>`。Token 通过 `${RELAY_AUTH_TOKEN}` 从环境变量读取，不会写成明文。若 RELAY 启用了鉴权，启动 PI 的 shell 也必须带有同一个 `RELAY_AUTH_TOKEN`（否则 PI 会明确报告变量无法解析）；重新运行安装器会按当前 shell 的 token 状态添加或移除该头。RELAY 端口不是 4080 时，用 `RELAY_URL=http://127.0.0.1:<port> npm run install:pi` 或直接修改 `mcp.json` 的 `url`。交互式 PI 会话中可用 `/mcp` 查看连接、exposure 和工具列表，修改后执行 `/reload`。

PI 中 MCP 工具名为 `mcp__relay__*`，默认以 codemode 暴露：

```js
const status = await tools.mcp__relay__status({})
const spaces = await tools.mcp__relay__list_spaces({})
```

MCP 不可用时直接调用 REST；运行时技能包含 PowerShell 示例。若未安装全局技能，RELAY 还会在 PI 的 Worktree 中写入 `.pi/skills/relay-control/SKILL.md`（PI 以 `--approve` 启动，项目技能会自动加载），并把 `.pi/skills/relay-control/` 加入 `.git/info/exclude`，不会进入 Diff。

### 运行时配置与环境变量

可在运行时通过 `update_config` / `set_engine_config` 修改的设置（自治级别、写锁、审批触发、Worktree、分支模板、引擎 provider/model/reasoning/并发等）都持久化在 SQLite 中。`RELAY_HOST`、`RELAY_PORT`、`RELAY_DATA_DIR`、`RELAY_PI_COMMAND` 等环境变量在进程启动时读取，修改后需要重启 RELAY；MCP 不会尝试热改进程环境。

### 本地 stdio 桥

不支持远程 MCP 的客户端可以使用 stdio 桥：

```bash
node backend/dist/mcp/stdio.js
# 或开发模式
npm run mcp
```

环境变量：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `RELAY_URL` | `http://127.0.0.1:4080` | RELAY 服务地址 |
| `RELAY_MCP_URL` | `<RELAY_URL>/mcp` | 直接覆盖 MCP 端点 |
| `RELAY_AUTH_TOKEN` | 空 | Bearer Token |

## 工具目录

### 系统与配置

| 工具 | 作用 |
|---|---|
| `status` | 计数、活跃运行、引擎状态、自治与审批设置 |
| `bootstrap` | 一次读取 missions/runs/approvals/projects/config/ticker/inbox/agents/spaces 快照 |
| `get_config` / `update_config` / `reset_config` | 平台配置读取、局部合并更新、重置 |
| `list_engines` / `set_engine_config` / `probe_harness` | 引擎原生配置读取、模型切换、健康探测 |

`update_config` 只修改传入字段，`harnesses` 按引擎名合并；`liveSimulation` 始终为 `false`。

### 仓库与智能体

| 工具 | 作用 |
|---|---|
| `list_projects` / `register_project` / `update_project` / `unlock_project` / `probe_project` | 仓库注册、策略、Worktree、写锁 |
| `list_agents` / `create_agent` / `update_agent` / `delete_agent` | 公共智能体档案与人设 |

### 协作空间与任务

| 工具 | 作用 |
|---|---|
| `list_spaces` / `get_space` / `create_space` / `update_space` | 空间与协调员配置 |
| `list_space_tasks` / `create_space_task` | 空间任务；可选 `intent`（`ask / research / build / test / review / coordinate`），`ask` 走轻量问答 |
| `list_missions` / `get_mission` / `create_mission` / `update_mission` / `cancel_mission` | 任务生命周期 |
| `start_analysis` / `start_implementation` / `dispatch_projects` / `create_mission_run` / `approve_plan` / `launch_mission` | 分析、计划、派发 |
| `get_collaboration` / `get_mission_summary` / `list_decisions` / `resolve_decision` | 驾驶舱快照、轻量摘要与人工决策 |
| `run_mission_action` | 执行或审计协调员动作，结果写入 `mission_action_log` |
| `update_interface` / `freeze_interface` / `retry_step` / `skip_step` / `accept_step` / `rework_step` | 接口契约与步骤控制 |
| `list_mission_memory` / `add_mission_memory` / `update_mission_memory` / `delete_mission_memory` | 任务共享记忆：事实、决策、约束、未知数、假设、发现 |

问答模式通过平台配置 `answerMode` 控制：`engine` 调用真实引擎，`local` 使用本地人设直接回复；调研、开发和测试不受影响。

### 线程、消息与收件箱

`update_thread`、`set_thread_state`、`create_turn`、`create_edge`、`delete_edge`、`create_relation`、`delete_relation`、`list_messages`、`send_message`、`reply_message`、`create_escalation`、`list_inbox`、`decide_inbox`。

### 运行、审批与产物

| 工具 | 作用 |
|---|---|
| `list_runs` / `get_run` / `get_run_logs` / `get_run_diff` / `get_run_events` | 运行观察 |
| `run_action` | cancel / retry / reassign / accept_evidence / create_capsule / update_handoff / guide / pause / resume |
| `request_adversarial_review` | 为已结束的执行回合排入异构对抗审查；默认选择不同于执行方的允许引擎 |
| `ask_repo_thread` | 向单个仓库线程提问，运行轻量 `answer` 回合，不读代码、不建 worktree、不生成 Diff |
| `list_approvals` / `get_approval` / `decide_approval` | 高风险审批 |
| `list_artifacts` / `read_artifact` | 补丁、测试报告、handoff、capsule 等 |
| `get_ticker` / `replay_events` | 活动流与 SSE 事件回放 |

### 逃生口

`api_request` 接受 `{ method, path, query?, body? }`，在进程内调用任意 `/api/v1/...` REST 路径。新增 REST 能力无需等待 MCP 工具更新即可被 AI 使用。

## MCP Resources 与 Prompts

Resources：

- `relay://system/status`
- `relay://system/config`
- `relay://projects`、`relay://spaces`、`relay://agents`、`relay://missions`、`relay://runs`、`relay://inbox`
- `relay://missions/{missionId}`、`relay://missions/{missionId}/collaboration`
- `relay://spaces/{spaceId}`、`relay://projects/{projectId}`、`relay://agents/{agentId}`
- `relay://runs/{runId}`、`relay://runs/{runId}/logs`、`relay://runs/{runId}/diff`
- `relay://skill/relay-control`

Prompts：

- `operate`：给定目标，执行「侦察 → 计划 → 变更 → 观察 → 报告」。
- `self_modify`：给定修改，执行安全自修改流程（隔离 Worktree + 测试 + Diff + 回滚说明）。

## 自控制闭环

1. AI 通过 MCP/REST 读取 `status`、`bootstrap`、空间、任务、运行。
2. AI 创建空间/任务，或直接派发 analysis/work 回合。
3. RELAY 为每个仓库创建隔离 Worktree，把控制面技能写入 `.relay/skills/relay-control/SKILL.md`；未安装全局技能时，PI 回合还会写入项目技能 `.pi/skills/relay-control/SKILL.md`。
4. 仓库智能体在任务明确要求时可以回调 RELAY 控制面，调整配置、创建后续任务或读取其他运行。
5. AI 读取运行日志、Diff、测试证据，处理审批与收件箱，决定通过/返工/重派。
6. 需要修改 RELAY 自身时，把 RELAY 仓库注册为项目，在空间任务中让引擎修改源码；外层操作员只负责最终测试与重启。

## 安全边界

- 只有任务明确要求时才允许仓库智能体调用控制面；运行时技能里写明了这一点。
- 写锁、审批触发、能力上限、人工决策队列由服务层强制执行，MCP 不绕过。
- `cancel_mission`、`run_action(cancel)`、`delete_agent`、`unlock_project(force)`、`decide_approval` 属于破坏性操作，工具带 `destructiveHint`，调用前应确认意图。
- 控制面 Token 不写入日志；`.relay/control-plane.json` 权限为 `0600`，且 `.relay/` 与 `.pi/skills/relay-control/` 不进入 Diff。
- 全局 `~/.pi/agent/mcp.json` 使用 `Bearer ${RELAY_AUTH_TOKEN}`，不保存明文 Token。
- MCP 端点与 REST API 使用同一个 `RELAY_AUTH_TOKEN` 边界。

## 测试

```bash
node --import tsx --test --test-concurrency=1 backend/test/mcp.test.ts
```

覆盖：初始化握手、工具目录、完整「注册仓库 → 建空间 → 建任务 → 分析 → 改配置 → 建/改/删 Agent」闭环、资源、prompts、未知工具、非法 REST 路径、鉴权边界。
