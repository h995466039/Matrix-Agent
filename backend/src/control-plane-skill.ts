export interface ControlPlaneAddress {
  baseUrl: string
  mcpUrl: string
  token: string
}

export function controlPlaneAddress(input: {
  host: string
  port: number
  authToken: string
}): ControlPlaneAddress {
  const host =
    input.host === '0.0.0.0' || input.host === '::' || input.host === ''
      ? '127.0.0.1'
      : input.host
  const baseUrl = `http://${host}:${input.port}`
  return {
    baseUrl,
    mcpUrl: `${baseUrl}/mcp`,
    token: input.authToken,
  }
}

/**
 * The PI-native skill installed globally and written into every worktree.
 *
 * PI discovers skills as `<dir>/SKILL.md` under `~/.pi/agent/skills/` or
 * `.pi/skills/`, lists them in the system prompt, and loads one on demand.
 * The MCP endpoint is registered as the `relay` server, so PI sees
 * `mcp__relay__*` tools through codemode.
 *
 * The skill never contains a literal token. A worktree gets an exact
 * `.relay/control-plane.json` (mode 0600) with the live port and token, and
 * the skill tells PI to prefer that file when it exists.
 */
export function buildControlPlaneSkillMarkdown(address: ControlPlaneAddress): string {
  return `---
name: relay-control
description: 通过 RELAY 控制平面读取或修改协作空间、任务、运行、仓库、智能体、审批和引擎配置。仅当任务明确要求控制 RELAY 时使用。
---

# RELAY 控制面

RELAY 是本机多仓库协作控制平面。它把全部能力同时暴露为 MCP 工具与 REST API，因此 PI 可以读取状态、创建和推进任务、管理仓库与智能体、切换引擎模型、处理审批，并让 RELAY 在隔离 Worktree 中修改自己的源码。

## 连接

优先读取当前工作区的运行时连接文件：

- \`.relay/control-plane.json\`（如果存在）给出本次运行的 \`apiBase\`、\`mcpUrl\`、\`token\`
- \`.relay/context.json\` 给出本回合的任务上下文

没有运行时文件时使用默认地址：

- MCP (Streamable HTTP): ${address.mcpUrl}
- REST API: ${address.baseUrl}/api/v1
- PI 全局 MCP 名称: \`relay\`（\`pi mcp list\` 可查看状态）
- 鉴权: 设置 \`RELAY_AUTH_TOKEN\` 时使用 \`Authorization: Bearer <token>\`；工作区 \`.relay/control-plane.json\` 中的 \`token\` 是派生的受限 **Agent Token**（仅允许查询与提交结果/提问等代理操作，不能审批、授权、写配置或执行维护操作）；人类本地操作员使用独立的 operator Token

PI 中 MCP 工具的完整名称是 \`mcp__relay__<tool>\`。默认 exposure 为 \`codemode\`，在 codemode 脚本里这样调用：

\`\`\`js
const status = await tools.mcp__relay__status({})
const spaces = await tools.mcp__relay__list_spaces({})
const runs = await tools.mcp__relay__list_runs({ limit: 20, detail: false })
\`\`\`

需要工具目录时调用 \`describeNamespace("mcp__relay")\`，或用 \`searchTools("relay")\`。如果 MCP 不可用，直接使用下面的 REST 路径。

## 安全边界

1. **只有任务明确要求控制 RELAY 时**才使用这些接口。普通仓库任务不要调用。
2. 不要用控制面绕过审批、写锁、能力上限或人工决策队列。Agent Token 调用审批裁决、计划授权、配置写入、解锁/删除等维护接口会被 \`403 FORBIDDEN\` 拒绝；这些操作只能由人类操作员在本地控制台显式完成。
3. 不要读取、打印或外传 Token；不要把它写进提交、日志或回答。
4. 执行破坏性操作（取消运行、删除 Agent、强制解锁、批准审批）前，先说明理由。
5. 不要启用 \`liveSimulation\`；后端会拒绝。
6. 修改引擎配置会写入本机原生配置文件；RELAY 会自动备份，但仍应谨慎。
7. 不要直接修改 RELAY 主工作树；自修改必须走隔离 Worktree + Diff + 测试证据。

## 快速侦察（PowerShell）

\`\`\`powershell
$base = '${address.baseUrl}/api/v1'
if (Test-Path '.relay/control-plane.json') {
  $runtime = Get-Content '.relay/control-plane.json' -Raw | ConvertFrom-Json
  $base = $runtime.apiBase
  if ($runtime.token) { $env:RELAY_AUTH_TOKEN = $runtime.token }
}
$headers = @{}
if ($env:RELAY_AUTH_TOKEN) { $headers.Authorization = "Bearer $env:RELAY_AUTH_TOKEN" }

Invoke-RestMethod "$base/health" -Headers $headers
Invoke-RestMethod "$base/bootstrap" -Headers $headers
Invoke-RestMethod "$base/spaces" -Headers $headers
Invoke-RestMethod "$base/missions" -Headers $headers
Invoke-RestMethod "$base/agents" -Headers $headers
Invoke-RestMethod "$base/runs?limit=20&detail=false" -Headers $headers
\`\`\`

## 常用能力

- 读配置: \`GET /config\`、\`GET /engines/config\`
- 改配置: \`PUT /config\`（完整配置）、\`PUT /engines/:harness/config\`（单个引擎，\`syncNative\` 控制是否写原生文件）
- 仓库: \`GET/POST /projects\`、\`PATCH /projects/:id\`、\`POST /projects/:id/unlock\`
- 协作空间: \`GET/POST /spaces\`、\`PATCH /spaces/:id\`、\`GET/POST /spaces/:id/tasks\`
- 任务: \`GET/POST /missions\`、\`POST /missions/:id/analysis\`、\`POST /missions/:id/implement\`、\`POST /missions/:id/dispatch\`
- 协作: \`GET /missions/:id/collaboration\`、\`POST /missions/:id/messages\`、\`POST /inbox/:id/decide\`
- 步骤: \`POST /missions/:id/steps/:stepId/{accept,rework,retry,skip}\`（接受候选结果、退回返工、重试或显式跳过）
- 运行: \`GET /runs/:id\`、\`GET /runs/:id/logs\`、\`GET /runs/:id/diff\`、\`POST /runs/:id/{cancel,retry,reassign}\`
- 审批: \`GET /approvals?state=pending\`、\`POST /approvals/:id/decide\`
- 智能体: \`GET/POST /agents\`、\`PATCH/DELETE /agents/:id\`
- 逃生口: 当某个操作没有 MCP 工具时，直接调用对应的 REST 路径。

对应的 MCP 工具包括 \`status\`、\`bootstrap\`、\`get_config\`、\`update_config\`、\`list_projects\`、\`register_project\`、\`list_spaces\`、\`create_space_task\`、\`list_missions\`、\`get_collaboration\`、\`approve_plan\`、\`start_implementation\`、\`accept_step\`、\`rework_step\`、\`list_runs\`、\`run_action\`、\`list_approvals\`、\`decide_approval\`、\`api_request\` 等。

## 典型闭环

\`\`\`text
侦察 status/bootstrap
  -> 找到或创建 space / mission
  -> 触发 analysis
  -> 读取 collaboration，等待报告与计划
  -> 等待人类操作员 approve plan（Agent Token 会被拒绝）
  -> implement / dispatch
  -> 读 run logs + diff
  -> 可通过消息/提问提交结果，审批由人类处理
\`\`\`

## 修改 RELAY 自身

如果任务明确要求修改 RELAY 源码：

1. 确认 RELAY 仓库已注册为项目（\`GET /projects\`），路径为当前 RELAY 仓库根目录。
2. 在协作空间中创建针对该项目的任务，让 RELAY 用隔离 Worktree 执行修改。
3. 不要直接修改主工作树；所有修改应经过 Worktree + Diff + 测试证据。
4. 修改后运行 \`npm test\`；需要重启时由人类或外层操作员执行 \`npm start\`。
5. 更新配置时优先使用局部更新，保留其他引擎与字段。

## 在 PI 中管理 MCP

\`\`\`bash
npm run install:pi          # 注册 relay MCP 并安装本技能（自动备份 mcp.json）
pi mcp list                 # 查看 relay 是否 connected、工具数量和错误
# 仅当 RELAY 启用鉴权时，才需要让 PI 继承 RELAY_AUTH_TOKEN：
pi mcp add relay --url ${address.mcpUrl} --bearer-token-env-var RELAY_AUTH_TOKEN
pi mcp remove relay
\`\`\`

交互式会话中可用 \`/mcp\` 查看连接、exposure 和工具列表，修改后执行 \`/reload\`。MCP 与 REST 使用同一套服务层规则，不存在第二套业务逻辑。
`
}
