import {
  A,
  B,
  E,
  I,
  Num,
  O,
  S,
  StudioToolError,
  capRedactedText,
  capText,
  defineTool,
  hasArg,
  nullable,
  sanitizeSummaryText,
  summarizeArgs,
  targetKeySchema,
  trimmedStringArg,
  type StudioToolSpec,
  type ToolArgs,
  type ToolRuntime,
} from './executor.js'

function enc(value: string): string {
  return encodeURIComponent(value)
}

// ---------------------------------------------------------------------------
// Shared trim helpers
// ---------------------------------------------------------------------------

function normalizeTarget(raw: unknown): Record<string, unknown> {
  const target = (raw ?? {}) as Record<string, unknown>
  return {
    kind: target.kind,
    id: String(target.id).trim(),
    version: Number(target.version),
  }
}

function resolveOwnerArg(args: ToolArgs, required: boolean): Record<string, unknown> | undefined {
  const raw = hasArg(args, 'owner') ? args.owner : hasArg(args, 'target') ? args.target : undefined
  if (raw === undefined || raw === null) {
    if (required) {
      throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', '必须提供 owner（目标引用：kind/id/version；也可用别名 target）。')
    }
    return undefined
  }
  return normalizeTarget(raw)
}

function normalizeWorkflowSteps(raw: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(raw)) return []
  return raw.map((entry) => {
    const step = entry as Record<string, unknown>
    return {
      id: String(step.id).trim(),
      title: String(step.title).trim(),
      owner: normalizeTarget(step.owner),
      projectId: String(step.projectId).trim(),
      output: step.output,
      ...(Array.isArray(step.dependsOn)
        ? { dependsOn: step.dependsOn.map((value) => String(value).trim()) }
        : {}),
      ...(step.gate !== undefined ? { gate: step.gate } : {}),
    }
  })
}

function summarizeOutputValue(output: unknown, maxLength = 2000): { value: unknown; truncated: boolean } {
  if (output === null || output === undefined) return { value: null, truncated: false }
  if (typeof output === 'string') {
    const capped = capText(output, maxLength)
    return { value: capped.text, truncated: capped.truncated }
  }
  if (typeof output === 'object') {
    let serialized: string
    try {
      serialized = JSON.stringify(output)
    } catch {
      serialized = String(output)
    }
    const capped = capText(serialized, maxLength)
    return { value: capped.text, truncated: capped.truncated }
  }
  return { value: output, truncated: false }
}

function summarizeRunSteps(raw: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(raw)) return []
  return raw.slice(0, 100).map((entry) => {
    const step = (entry ?? {}) as Record<string, unknown>
    const attempts = Array.isArray(step.attempts) ? step.attempts : []
    const lastAttempt = attempts.length > 0 ? (attempts[attempts.length - 1] as Record<string, unknown>) : undefined
    const output = summarizeOutputValue(step.output)
    const error = step.error === null || step.error === undefined ? null : capText(String(step.error), 1500)
    return {
      stepId: step.stepId,
      title: step.title ?? null,
      workerId: step.workerId ?? null,
      owner: step.owner ?? null,
      projectId: step.projectId ?? null,
      dependsOn: Array.isArray(step.dependsOn) ? step.dependsOn : [],
      gate: step.gate ?? false,
      state: step.state,
      output: output.value,
      ...(output.truncated ? { outputTruncated: true } : {}),
      error: error ? error.text : null,
      ...(error?.truncated ? { errorTruncated: true } : {}),
      attemptCount: attempts.length,
      ...(lastAttempt
        ? {
            latestAttemptId: lastAttempt.attemptId ?? null,
            latestAttemptState: lastAttempt.state ?? null,
          }
        : {}),
    }
  })
}

function summarizeWorkflowRun(data: Record<string, unknown>): Record<string, unknown> {
  const summary = data.summary === null || data.summary === undefined ? null : capText(String(data.summary), 4000)
  const error = data.error === null || data.error === undefined ? null : capText(String(data.error), 2000)
  return {
    runId: data.runId,
    workflowId: data.workflowId ?? null,
    definitionVersion: data.definitionVersion ?? null,
    conversationId: data.conversationId ?? null,
    spaceId: data.spaceId ?? null,
    spaceVersion: data.spaceVersion ?? null,
    approval: data.approval ?? null,
    execute: data.execute ?? null,
    preview: Boolean(data.preview),
    previewReason: data.previewReason ?? null,
    executionMode: data.executionMode ?? null,
    state: data.state,
    revision: data.revision,
    summary: summary ? summary.text : null,
    ...(summary?.truncated ? { summaryTruncated: true } : {}),
    error: error ? error.text : null,
    ...(error?.truncated ? { errorTruncated: true } : {}),
    dispatchCount: data.dispatchCount ?? 0,
    steps: summarizeRunSteps(data.steps),
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
    startedAt: data.startedAt ?? null,
    endedAt: data.endedAt ?? null,
  }
}

function summarizeAutomationRun(data: Record<string, unknown>): Record<string, unknown> {
  const error = data.error === null || data.error === undefined ? null : capText(String(data.error), 2000)
  return {
    runId: data.runId,
    automationId: data.automationId,
    definitionVersion: data.definitionVersion,
    trigger: data.trigger,
    state: data.state,
    scheduledAt: data.scheduledAt,
    precheckResult: data.precheckResult ?? null,
    conversationId: data.conversationId ?? null,
    turnId: data.turnId ?? null,
    inputId: data.inputId ?? null,
    schedulerKind: data.schedulerKind ?? null,
    generationId: data.generationId ?? null,
    preview: Boolean(data.preview),
    reused: Boolean(data.reused),
    error: error ? error.text : null,
    ...(error?.truncated ? { errorTruncated: true } : {}),
    steps: summarizeRunSteps(data.steps),
    startedAt: data.startedAt ?? null,
    endedAt: data.endedAt ?? null,
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
  }
}

// ---------------------------------------------------------------------------
// Workflow schemas
// ---------------------------------------------------------------------------

const workflowGateSchema: Record<string, unknown> = {
  description: '可选：门控配置，可传 boolean 或非空字符串（最多 200 字符）。',
  anyOf: [{ type: 'boolean' }, { type: 'string', minLength: 1, maxLength: 200 }],
}

const workflowStepSchema = O(
  '工作流步骤。id 在工作流内唯一；owner 为步骤执行目标；projectId 必须属于运行时会话成员项目；output 为期望产出说明；dependsOn 为前置步骤 ID 数组；gate 可选。',
  {
    id: S('步骤 ID（1–64 字符，工作流内唯一）。', { minLength: 1, maxLength: 64 }),
    title: S('步骤标题（1–200 字符）。', { minLength: 1, maxLength: 200 }),
    owner: targetKeySchema('执行该步骤的目标引用（kind/id/version）。'),
    projectId: S('步骤所属项目 ID。', { minLength: 1, maxLength: 128 }),
    output: S('期望产出说明（1–4000 字符）。', { minLength: 1, maxLength: 4000 }),
    dependsOn: A(S('依赖步骤 ID。', { minLength: 1, maxLength: 64 }), '可选：前置步骤 ID 列表（最多 50 项，默认 []）。', {
      maxItems: 50,
    }),
    gate: workflowGateSchema,
  },
  ['id', 'title', 'owner', 'projectId', 'output'],
)

// ---------------------------------------------------------------------------
// Automation schemas
// ---------------------------------------------------------------------------

const precheckSchema = O(
  '可选：定时任务预检命令配置（command 最多 1000 字符，timeout 1–3600 秒）。',
  {
    command: S('预检命令。', { minLength: 1, maxLength: 1000 }),
    timeout: I('预检超时秒数（1–3600）。', { minimum: 1, maximum: 3600 }),
  },
  [],
)

const SCHEDULES = ['weekdays', 'daily', 'weekly', 'hourly', 'manual', 'custom'] as const
const AT_PATTERN = '^([01]\\d|2[0-3]):[0-5]\\d$'

// ---------------------------------------------------------------------------
// Browser schemas / trims
// ---------------------------------------------------------------------------

const BROWSER_ACTIONS = [
  'navigate',
  'back',
  'forward',
  'reload',
  'refresh',
  'click',
  'dblclick',
  'drag',
  'type',
  'key',
  'shortcut',
  'scroll',
  'inspect',
  'newTab',
  'switchTab',
  'closeTab',
  'close',
  'clearData',
] as const

function trimBrowserView(rt: ToolRuntime, input: unknown): Record<string, unknown> {
  const view = (input ?? {}) as Record<string, unknown>
  const title = capRedactedText(view.title, 500, rt.authToken).text
  const url = capRedactedText(view.url, 2048, rt.authToken).text
  const tabs = Array.isArray(view.tabs) ? view.tabs.slice(0, 20) : []
  const profile = view.profile as Record<string, unknown> | undefined
  const selected = view.selectedElement as Record<string, unknown> | null | undefined
  let selectedElement: Record<string, unknown> | null = null
  if (selected && typeof selected === 'object') {
    const text = capRedactedText(selected.text, 2000, rt.authToken)
    const outerHTML = capRedactedText(selected.outerHTML, 2000, rt.authToken)
    const attributes: Record<string, string> = {}
    if (selected.attributes && typeof selected.attributes === 'object' && !Array.isArray(selected.attributes)) {
      for (const [key, value] of Object.entries(selected.attributes as Record<string, unknown>).slice(0, 20)) {
        attributes[key] = capRedactedText(value, 500, rt.authToken).text
      }
    }
    selectedElement = {
      tabId: selected.tabId,
      url: capRedactedText(selected.url, 2048, rt.authToken).text,
      title: capRedactedText(selected.title, 500, rt.authToken).text,
      tag: selected.tag,
      text: text.text,
      textTruncated: text.truncated,
      outerHTML: outerHTML.text,
      outerHTMLTruncated: outerHTML.truncated,
      attributes,
      boundingBox: selected.boundingBox ?? null,
      capturedAt: selected.capturedAt ?? null,
    }
  }
  const error = view.error === null || view.error === undefined ? null : capRedactedText(view.error, 800, rt.authToken).text
  return {
    browserId: view.browserId,
    pageRevision: view.pageRevision,
    title,
    url,
    loading: Boolean(view.loading),
    state: view.state,
    canGoBack: Boolean(view.canGoBack),
    canGoForward: Boolean(view.canGoForward),
    viewport: view.viewport ?? null,
    error,
    activeTabId: view.activeTabId ?? null,
    tabs: tabs.map((entry) => {
      const tab = (entry ?? {}) as Record<string, unknown>
      return {
        tabId: tab.tabId,
        title: capRedactedText(tab.title, 500, rt.authToken).text,
        url: capRedactedText(tab.url, 2048, rt.authToken).text,
        active: Boolean(tab.active),
        loading: Boolean(tab.loading),
      }
    }),
    ...(profile
      ? {
          profile: {
            mode: profile.mode,
            scope: profile.scope,
            persistent: Boolean(profile.persistent),
            keepOnClose: Boolean(profile.keepOnClose),
            retained: Boolean(profile.retained),
          },
        }
      : {}),
    selectedElement,
    ...(typeof view.localPreviewOrigin === 'string' && view.localPreviewOrigin
      ? { localPreviewOrigin: view.localPreviewOrigin }
      : {}),
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
    closedAt: view.closedAt ?? null,
  }
}

function trimBrowserRecords(rt: ToolRuntime, records: unknown[]): Array<Record<string, unknown>> {
  return records.map((entry) => {
    const record = (entry ?? {}) as Record<string, unknown>
    if (record.kind === 'console') {
      const text = capRedactedText(record.text, 1000, rt.authToken)
      return {
        seq: record.seq,
        kind: 'console',
        level: record.level,
        text: text.text,
        ...(text.truncated ? { textTruncated: true } : {}),
        url: record.url === null || record.url === undefined ? null : capRedactedText(record.url, 500, rt.authToken).text,
        lineNumber: record.lineNumber ?? null,
        source: record.source,
        timestamp: record.timestamp,
      }
    }
    return {
      seq: record.seq,
      kind: 'network',
      url: capRedactedText(record.url, 1000, rt.authToken).text,
      method: record.method,
      resourceType: record.resourceType ?? null,
      status: record.status ?? null,
      statusText: record.statusText ?? null,
      mimeType: record.mimeType ?? null,
      durationMs: record.durationMs ?? null,
      failed: Boolean(record.failed),
      errorText: record.errorText === null || record.errorText === undefined ? null : capRedactedText(record.errorText, 500, rt.authToken).text,
      redirected: Boolean(record.redirected),
      timestamp: record.timestamp,
    }
  })
}

// ---------------------------------------------------------------------------
// SSH helpers
// ---------------------------------------------------------------------------

function trimSshTask(rt: ToolRuntime, input: unknown, maxOutput = 60_000): Record<string, unknown> {
  const task = (input ?? {}) as Record<string, unknown>
  const output = capRedactedText(task.output, maxOutput, rt.authToken)
  return {
    taskId: task.taskId,
    hostId: task.hostId,
    hostName: task.hostName,
    projectId: task.projectId,
    projectName: task.projectName,
    worktreeId: task.worktreeId ?? null,
    remotePath: task.remotePath,
    engine: task.engine,
    args: Array.isArray(task.args) ? task.args : [],
    state: task.state,
    startedBy: task.startedBy,
    startedAt: task.startedAt,
    endedAt: task.endedAt ?? null,
    exitCode: task.exitCode ?? null,
    signal: task.signal ?? null,
    reason: task.reason ?? null,
    timedOut: Boolean(task.timedOut),
    timeoutMs: task.timeoutMs,
    durationMs: task.durationMs ?? null,
    seq: task.seq,
    next: task.next,
    after: task.after,
    output: output.text,
    outputTruncated: output.truncated,
    truncated: Boolean(task.truncated) || output.truncated,
  }
}

function sshFsQuery(args: ToolArgs, options: { requirePath?: boolean } = {}): Record<string, string> {
  const query: Record<string, string> = {}
  if (options.requirePath) query.path = String(args.path)
  else if (typeof args.path === 'string' && args.path.trim()) query.path = args.path.trim()
  if (typeof args.root === 'string' && args.root.trim()) query.root = args.root.trim()
  if (typeof args.projectId === 'string' && args.projectId.trim()) query.projectId = args.projectId.trim()
  return query
}

const forgeProjectIdProp = S('可选：本地已注册且属于当前会话成员的项目 ID。', {
  minLength: 1,
  maxLength: 100,
})

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export const orchestrationTools: StudioToolSpec[] = [
  // ----- Workflows ---------------------------------------------------------
  defineTool({
    name: 'create_workflow',
    title: '创建工作流定义',
    description:
      '创建 Workflow 定义（POST /studio/workflows）。必填：name、owner（目标引用 kind/id/version；也可用别名 target）、steps（步骤数组）。每个步骤必填 id、title、owner、projectId、output；可选 dependsOn、gate。可选 spaceId（可 null）、projectIds、goal（可 null）。后端会校验步骤图（非空、唯一 ID、依赖存在且无环）与目标/项目/空间作用域；失败返回真实错误。',
    category: 'create',
    properties: {
      name: S('工作流名称（1–200 字符）。', { minLength: 1, maxLength: 200 }),
      owner: targetKeySchema('工作流所有者目标引用（必填；也可用别名 target）。'),
      target: targetKeySchema('owner 的可选别名（与 owner 二选一即可）。'),
      spaceId: nullable(S('可选：协作空间 ID。', { minLength: 1, maxLength: 128 })),
      projectIds: A(S('项目 ID。', { minLength: 1, maxLength: 128 }), '可选：工作流涉及的项目 ID（最多 20 个）。', {
        maxItems: 20,
      }),
      goal: nullable(S('可选：工作流目标说明（最多 4000 字符）。', { maxLength: 4000 })),
      steps: A(workflowStepSchema, '工作流步骤列表（最多 200 个；空列表/重复 ID/依赖缺失/环由后端校验并返回真实错误）。', {
        maxItems: 200,
      }),
    },
    required: ['name', 'steps'],
    summarize: (args) =>
      `创建工作流「${sanitizeSummaryText(args.name, 60)}」${Array.isArray(args.steps) ? `（${args.steps.length} 步）` : ''}`,
    async handler(args, rt) {
      const owner = resolveOwnerArg(args, true)
      const name = String(args.name).trim()
      if (!name) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'name 不能为空。')
      const body: Record<string, unknown> = {
        name,
        owner,
        steps: normalizeWorkflowSteps(args.steps),
      }
      if (hasArg(args, 'spaceId')) body.spaceId = args.spaceId
      if (hasArg(args, 'projectIds')) body.projectIds = args.projectIds
      if (hasArg(args, 'goal')) body.goal = args.goal
      const data = await rt.request<{ item: Record<string, unknown> }>('POST', '/studio/workflows', { body })
      return { workflow: data.item, id: data.item.id, version: data.item.version, state: data.item.state }
    },
  }),

  defineTool({
    name: 'update_workflow',
    title: '更新工作流定义',
    description:
      '更新 Workflow 定义（PATCH /studio/workflows/:wid）。workflowId 必填；expectedVersion 可选（省略时先读取当前版本再提交，冲突返回真实 VERSION_CONFLICT）。至少提供 name、owner（或 target）、spaceId、projectIds、goal、steps 之一。存在在途运行时后端会锁定编辑；更新会增加版本号并返回最新定义。',
    category: 'edit',
    properties: {
      workflowId: S('工作流 ID。', { minLength: 1, maxLength: 128 }),
      expectedVersion: I('可选：期望的当前版本号；省略时自动读取。', { minimum: 1 }),
      name: S('新的工作流名称（1–200 字符）。', { minLength: 1, maxLength: 200 }),
      owner: targetKeySchema('新的所有者目标引用（可用别名 target）。'),
      target: targetKeySchema('owner 的可选别名。'),
      spaceId: nullable(S('新的协作空间 ID（可传 null 解除）。', { minLength: 1, maxLength: 128 })),
      projectIds: A(S('项目 ID。', { minLength: 1, maxLength: 128 }), '新的项目 ID 列表（最多 20 个）。', {
        maxItems: 20,
      }),
      goal: nullable(S('新的目标说明（最多 4000 字符，可传 null）。', { maxLength: 4000 })),
      steps: A(workflowStepSchema, '新的完整步骤列表（最多 200 个；后端校验依赖图）。', {
        maxItems: 200,
      }),
    },
    required: ['workflowId'],
    summarize: (args) => `更新工作流 ${summarizeArgs(args, ['workflowId', 'name'], 100)}`,
    async handler(args, rt) {
      const workflowId = trimmedStringArg(args, 'workflowId')
      if (!workflowId) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'workflowId 不能为空。')
      let expectedVersion = typeof args.expectedVersion === 'number' ? args.expectedVersion : undefined
      if (expectedVersion === undefined) {
        const current = await rt.getWorkflowItem(workflowId)
        expectedVersion = Number(current.version)
      }
      const body: Record<string, unknown> = { expectedVersion }
      if (hasArg(args, 'name')) body.name = String(args.name).trim()
      const owner = resolveOwnerArg(args, false)
      if (owner) body.owner = owner
      if (hasArg(args, 'spaceId')) body.spaceId = args.spaceId
      if (hasArg(args, 'projectIds')) body.projectIds = args.projectIds
      if (hasArg(args, 'goal')) body.goal = args.goal
      if (hasArg(args, 'steps')) body.steps = normalizeWorkflowSteps(args.steps)
      if (Object.keys(body).length <= 1) {
        throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', '至少提供一个要更新的字段（name/owner/spaceId/projectIds/goal/steps）。')
      }
      const data = await rt.request<{ item: Record<string, unknown> }>(
        'PATCH',
        `/studio/workflows/${enc(workflowId)}`,
        { body },
      )
      return { workflow: data.item, id: data.item.id, version: data.item.version, state: data.item.state }
    },
  }),

  defineTool({
    name: 'run_workflow',
    title: '运行工作流',
    description:
      '在当前会话触发一个已注册 Workflow 的真实运行（POST /studio/workflows/:wid/runs）。workflowId 必填；expectedVersion 可选（省略时先读取最新版本）。conversationId 固定为当前会话；后端校验步骤项目是否属于会话成员、执行目标是否支持受控调度，并立即派发就绪步骤。返回真实 runId/revision/state/steps；不会伪造运行成功，若调度器未接入或校验失败会返回真实错误。',
    category: 'execute',
    properties: {
      workflowId: S('工作流 ID。', { minLength: 1, maxLength: 128 }),
      expectedVersion: I('可选：期望的工作流版本号；省略时自动读取。', { minimum: 1 }),
    },
    required: ['workflowId'],
    summarize: (args) => `运行工作流 ${summarizeArgs(args, ['workflowId'], 80)}`,
    async handler(args, rt) {
      const workflowId = trimmedStringArg(args, 'workflowId')
      if (!workflowId) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'workflowId 不能为空。')
      let expectedVersion = typeof args.expectedVersion === 'number' ? args.expectedVersion : undefined
      if (expectedVersion === undefined) {
        const current = await rt.getWorkflowItem(workflowId)
        expectedVersion = Number(current.version)
      }
      const data = await rt.request<Record<string, unknown>>(
        'POST',
        `/studio/workflows/${enc(workflowId)}/runs`,
        { body: { expectedVersion, conversationId: rt.conversationId } },
      )
      return {
        runId: data.runId,
        revision: data.revision,
        state: data.state,
        preview: Boolean(data.preview),
        executionMode: data.executionMode,
        steps: summarizeRunSteps(data.steps),
      }
    },
  }),

  defineTool({
    name: 'get_workflow_run',
    title: '查看工作流运行',
    description:
      '读取 Workflow 运行详情与状态（GET /studio/workflow-runs/:rid），返回 state/revision/summary/error、步骤状态与输出摘要（步骤输出与错误超长会截断）。runId 必填。',
    category: 'read',
    properties: {
      runId: S('工作流运行 ID（来自 run_workflow 或工作流运行列表）。', { minLength: 1, maxLength: 128 }),
    },
    required: ['runId'],
    summarize: (args) => `查看工作流运行 ${summarizeArgs(args, ['runId'], 80)}`,
    async handler(args, rt) {
      const runId = trimmedStringArg(args, 'runId')
      if (!runId) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'runId 不能为空。')
      const data = await rt.request<Record<string, unknown>>(
        'GET',
        `/studio/workflow-runs/${enc(runId)}`,
      )
      return summarizeWorkflowRun(data)
    },
  }),

  defineTool({
    name: 'workflow_run_action',
    title: '控制工作流运行',
    description:
      '对 Workflow 运行执行控制动作（POST /studio/workflow-runs/:rid/actions）：action 支持 message / retry / pause / resume / stop / approve / reject。revision 可选（省略时先读取最新运行 revision，若过期后端返回 VERSION_CONFLICT）。message 动作需要 stepId + attemptId + message；retry 等动作可能需要 stepId/attemptId（按后端校验）。本工具整体归类 execute（审批门按 execute 处理），但 stop/reject 等动作会真实停止/拒绝运行。',
    category: 'execute',
    properties: {
      runId: S('工作流运行 ID。', { minLength: 1, maxLength: 128 }),
      action: E(['message', 'retry', 'pause', 'resume', 'stop', 'approve', 'reject'], '运行控制动作。'),
      revision: I('可选：期望的运行 revision；省略时自动读取。', { minimum: 0 }),
      stepId: S('可选：目标步骤 ID（message/retry 等动作可能需要）。', { minLength: 1, maxLength: 64 }),
      attemptId: S('可选：目标尝试 ID（message/retry 等动作可能需要）。', { minLength: 1, maxLength: 128 }),
      message: S('可选：发给步骤的消息（message 动作必填）。', { minLength: 1, maxLength: 4000 }),
      reason: S('可选：动作原因（最多 2000 字符）。', { minLength: 1, maxLength: 2000 }),
    },
    required: ['runId', 'action'],
    summarize: (args) =>
      `工作流动作 ${summarizeArgs(args, ['action', 'runId', 'stepId'], 100)}`.trim(),
    async handler(args, rt) {
      const runId = trimmedStringArg(args, 'runId')
      if (!runId) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'runId 不能为空。')
      let revision = typeof args.revision === 'number' ? args.revision : undefined
      if (revision === undefined) {
        const run = await rt.request<Record<string, unknown>>(
          'GET',
          `/studio/workflow-runs/${enc(runId)}`,
        )
        revision = Number(run.revision ?? 0)
      }
      const body: Record<string, unknown> = { revision, action: String(args.action) }
      if (typeof args.stepId === 'string') body.stepId = args.stepId.trim()
      if (typeof args.attemptId === 'string') body.attemptId = args.attemptId.trim()
      if (typeof args.message === 'string') body.message = args.message
      if (typeof args.reason === 'string') body.reason = args.reason
      const data = await rt.request<Record<string, unknown>>(
        'POST',
        `/studio/workflow-runs/${enc(runId)}/actions`,
        { body },
      )
      return {
        runId: data.runId,
        revision: data.revision,
        state: data.state,
      }
    },
  }),

  // ----- Automations -------------------------------------------------------
  defineTool({
    name: 'create_automation',
    title: '创建定时任务',
    description:
      '创建 Studio Automation（POST /studio/automations）。必填：name、owner（目标引用 kind/id/version；可用别名 target）、instruction、schedule（weekdays/daily/weekly/hourly/manual/custom）、at（HH:MM，24 小时制；custom 可省略或使用推导展示时间）、timeZone（IANA 时区名，如 Asia/Shanghai）。可选：spaceId（可 null）、projectIds、weekday（0–7，可 null）、rrule（schedule=custom 时必填，RFC 5545 RRULE，如 FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=9;BYMINUTE=0，支持 YEARLY/MONTHLY/WEEKLY/DAILY/HOURLY、INTERVAL、COUNT、UNTIL、BYDAY、BYMONTHDAY、BYMONTH、BYHOUR、BYMINUTE、BYSETPOS、WKST 等）、dtstart（可选 ISO 时间，缺省为当前时间）、enabled、precheck（{command, timeout} 或 null）、timeout（秒）、reuse。后端校验目标/空间/项目、时区与 RRULE。',
    category: 'create',
    properties: {
      name: S('定时任务名称（1–120 字符）。', { minLength: 1, maxLength: 120 }),
      owner: targetKeySchema('执行目标引用（必填；也可用别名 target）。'),
      target: targetKeySchema('owner 的可选别名（与 owner 二选一即可）。'),
      spaceId: nullable(S('可选：协作空间 ID。', { minLength: 1, maxLength: 128 })),
      projectIds: A(S('项目 ID。', { minLength: 1, maxLength: 128 }), '可选：关联项目 ID（最多 20 个）。', {
        maxItems: 20,
      }),
      instruction: S('任务指令（1–4000 字符）。', { minLength: 1, maxLength: 4000 }),
      schedule: E(SCHEDULES, '调度周期：weekdays / daily / weekly / hourly / manual / custom。'),
      at: S('执行时间 HH:MM（00:00–23:59）；custom 调度可省略。', { minLength: 5, maxLength: 5, pattern: AT_PATTERN }),
      weekday: nullable(I('可选：星期几（0–7），仅 weekly 等调度需要。', { minimum: 0, maximum: 7 })),
      rrule: S('custom 调度的 RFC 5545 RRULE（例如 FREQ=MONTHLY;BYMONTHDAY=1;BYHOUR=9;BYMINUTE=0）。', {
        minLength: 1,
        maxLength: 2048,
      }),
      dtstart: S('可选：custom 调度起始时间（ISO 时间戳，缺省当前时间）。', { minLength: 1, maxLength: 64 }),
      timeZone: S('IANA 时区名（1–64 字符，如 Asia/Shanghai、UTC）。', { minLength: 1, maxLength: 64 }),
      enabled: B('是否启用（默认 true）。'),
      precheck: nullable(precheckSchema),
      timeout: I('运行超时秒数（1–3600）。', { minimum: 1, maximum: 3600 }),
      reuse: B('是否复用上一次会话上下文（默认 false）。'),
    },
    required: ['name', 'instruction', 'schedule', 'timeZone'],
    summarize: (args) =>
      `创建定时任务「${sanitizeSummaryText(args.name, 60)}」${typeof args.schedule === 'string' ? `（${args.schedule} ${typeof args.at === 'string' ? args.at : ''} ${typeof args.timeZone === 'string' ? args.timeZone : ''}）` : ''}`,
    async handler(args, rt) {
      const owner = resolveOwnerArg(args, true)
      const body: Record<string, unknown> = {
        name: String(args.name).trim(),
        owner,
        instruction: args.instruction,
        schedule: args.schedule,
        timeZone: args.timeZone,
      }
      if (hasArg(args, 'at')) body.at = args.at
      if (hasArg(args, 'spaceId')) body.spaceId = args.spaceId
      if (hasArg(args, 'projectIds')) body.projectIds = args.projectIds
      if (hasArg(args, 'weekday')) body.weekday = args.weekday
      if (hasArg(args, 'rrule')) body.rrule = args.rrule
      if (hasArg(args, 'dtstart')) body.dtstart = args.dtstart
      if (hasArg(args, 'enabled')) body.enabled = args.enabled
      if (hasArg(args, 'precheck')) body.precheck = args.precheck
      if (hasArg(args, 'timeout')) body.timeout = args.timeout
      if (hasArg(args, 'reuse')) body.reuse = args.reuse
      const data = await rt.request<{ item: Record<string, unknown> }>('POST', '/studio/automations', { body })
      return { automation: data.item, id: data.item.id, version: data.item.version, enabled: data.item.enabled }
    },
  }),

  defineTool({
    name: 'update_automation',
    title: '更新定时任务',
    description:
      '更新 Automation（PATCH /studio/automations/:id）。automationId 必填；expectedVersion 可选（省略时先读取当前版本）。可更新 name、owner（或 target）、spaceId、projectIds、instruction、schedule、at、weekday、rrule、dtstart、timeZone、enabled、precheck、timeout、reuse；至少提供一个字段。custom 调度使用 rrule/dtstart；更新会校验计划并增加版本号。',
    category: 'edit',
    properties: {
      automationId: S('定时任务 ID。', { minLength: 1, maxLength: 128 }),
      expectedVersion: I('可选：期望的当前版本号；省略时自动读取。', { minimum: 1 }),
      name: S('新的名称（1–120 字符）。', { minLength: 1, maxLength: 120 }),
      owner: targetKeySchema('新的执行目标引用（可用别名 target）。'),
      target: targetKeySchema('owner 的可选别名。'),
      spaceId: nullable(S('新的协作空间 ID（可传 null 解除）。', { minLength: 1, maxLength: 128 })),
      projectIds: A(S('项目 ID。', { minLength: 1, maxLength: 128 }), '新的项目 ID 列表（最多 20 个）。', {
        maxItems: 20,
      }),
      instruction: S('新的任务指令（1–4000 字符）。', { minLength: 1, maxLength: 4000 }),
      schedule: E(SCHEDULES, '新的调度周期。'),
      at: S('新的执行时间 HH:MM。', { minLength: 5, maxLength: 5, pattern: AT_PATTERN }),
      weekday: nullable(I('新的星期几（0–7），可传 null。', { minimum: 0, maximum: 7 })),
      rrule: S('新的 RFC 5545 RRULE（schedule=custom 时使用）。', { minLength: 1, maxLength: 2048 }),
      dtstart: S('新的 custom 调度起始时间（ISO 时间戳）。', { minLength: 1, maxLength: 64 }),
      timeZone: S('新的 IANA 时区名。', { minLength: 1, maxLength: 64 }),
      enabled: B('是否启用（可用于暂停 paused=true 时传 false，或恢复传 true）。'),
      precheck: nullable(precheckSchema),
      timeout: I('运行超时秒数（1–3600）。', { minimum: 1, maximum: 3600 }),
      reuse: B('是否复用上一次会话上下文。'),
    },
    required: ['automationId'],
    summarize: (args) => `更新定时任务 ${summarizeArgs(args, ['automationId', 'name'], 100)}`,
    async handler(args, rt) {
      const automationId = trimmedStringArg(args, 'automationId')
      if (!automationId) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'automationId 不能为空。')
      let expectedVersion = typeof args.expectedVersion === 'number' ? args.expectedVersion : undefined
      if (expectedVersion === undefined) {
        const current = await rt.getAutomationItem(automationId)
        expectedVersion = Number(current.version)
      }
      const body: Record<string, unknown> = { expectedVersion }
      if (hasArg(args, 'name')) body.name = String(args.name).trim()
      const owner = resolveOwnerArg(args, false)
      if (owner) body.owner = owner
      for (const key of [
        'spaceId',
        'projectIds',
        'instruction',
        'schedule',
        'at',
        'weekday',
        'rrule',
        'dtstart',
        'timeZone',
        'enabled',
        'precheck',
        'timeout',
        'reuse',
      ]) {
        if (hasArg(args, key)) body[key] = args[key]
      }
      if (Object.keys(body).length <= 1) {
        throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', '至少提供一个要更新的字段。')
      }
      const data = await rt.request<{ item: Record<string, unknown> }>(
        'PATCH',
        `/studio/automations/${enc(automationId)}`,
        { body },
      )
      return { automation: data.item, id: data.item.id, version: data.item.version, enabled: data.item.enabled }
    },
  }),

  defineTool({
    name: 'delete_automation',
    title: '删除定时任务',
    description:
      '永久删除 Automation（DELETE /studio/automations/:id）。automationId 必填；expectedVersion 可选（省略时先读取当前版本）。有活动运行时后端会返回 RESOURCE_IN_USE 拒绝删除；删除会同时清除历史运行记录。此操作有破坏性，需审批。',
    category: 'destructive',
    properties: {
      automationId: S('定时任务 ID。', { minLength: 1, maxLength: 128 }),
      expectedVersion: I('可选：期望的当前版本号；省略时自动读取。', { minimum: 1 }),
    },
    required: ['automationId'],
    summarize: (args) => `删除定时任务 ${summarizeArgs(args, ['automationId'], 80)}`,
    async handler(args, rt) {
      const automationId = trimmedStringArg(args, 'automationId')
      if (!automationId) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'automationId 不能为空。')
      let expectedVersion = typeof args.expectedVersion === 'number' ? args.expectedVersion : undefined
      if (expectedVersion === undefined) {
        const current = await rt.getAutomationItem(automationId)
        expectedVersion = Number(current.version)
      }
      const data = await rt.request<{ removed: boolean; id: string }>(
        'DELETE',
        `/studio/automations/${enc(automationId)}`,
        { body: { expectedVersion } },
      )
      return { removed: Boolean(data.removed), automationId: data.id ?? automationId }
    },
  }),

  defineTool({
    name: 'run_automation',
    title: '运行定时任务',
    description:
      '手动触发 Automation 运行（POST /studio/automations/:id/runs）。automationId 必填；expectedVersion 可选（省略时先读取当前版本）。dryRun 可选，默认 false：默认发起正式运行（dryRun:false，要求任务 enabled=true）；传 dryRun:true 仅生成预演计划（previewed）。可选 previousRunId、now（ISO 时间）。返回真实 runId/state/preview/conversationId/error 等，不伪造成功。',
    category: 'execute',
    properties: {
      automationId: S('定时任务 ID。', { minLength: 1, maxLength: 128 }),
      expectedVersion: I('可选：期望的当前版本号；省略时自动读取。', { minimum: 1 }),
      dryRun: B('是否仅试运行（默认 false，即正式执行；正式执行要求任务已启用）。', { default: false }),
      previousRunId: S('可选：复用/参考的上一运行 ID。', { minLength: 1, maxLength: 128 }),
      now: S('可选：覆盖当前时间的 ISO 时间戳（仅用于测试/回放）。', { minLength: 1, maxLength: 64 }),
    },
    required: ['automationId'],
    summarize: (args) =>
      `${args.dryRun === true ? '试运行' : '运行'}定时任务 ${summarizeArgs(args, ['automationId'], 80)}`.trim(),
    async handler(args, rt) {
      const automationId = trimmedStringArg(args, 'automationId')
      if (!automationId) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'automationId 不能为空。')
      let expectedVersion = typeof args.expectedVersion === 'number' ? args.expectedVersion : undefined
      if (expectedVersion === undefined) {
        const current = await rt.getAutomationItem(automationId)
        expectedVersion = Number(current.version)
      }
      const body: Record<string, unknown> = {
        expectedVersion,
        dryRun: args.dryRun === true,
      }
      if (typeof args.previousRunId === 'string') body.previousRunId = args.previousRunId.trim()
      if (typeof args.now === 'string') body.now = args.now.trim()
      const data = await rt.request<Record<string, unknown>>(
        'POST',
        `/studio/automations/${enc(automationId)}/runs`,
        { body },
      )
      return summarizeAutomationRun(data)
    },
  }),

  // ----- Browser -----------------------------------------------------------
  defineTool({
    name: 'browser_open',
    title: '打开隔离浏览器',
    description:
      '在当前会话打开一个真实隔离浏览器会话（POST /studio/conversations/:cid/browsers），返回 browserId、state、url、title 等摘要。url 必填（仅 http/https，沿用后端 SSRF/私有网络/控制平面拦截策略，不允许内网或元数据地址，除非后端显式策略允许本地预览）。可选 projectId（必须是会话成员项目，用于 project profile scope 与作用域校验）、worktreeId、profileMode（ephemeral/persistent）、profileScope（conversation/project）、keepProfileOnClose、allowLocalPreview。启动失败（如本机无 Edge/Chrome）会返回真实错误。',
    category: 'execute',
    properties: {
      url: S('要打开的 http/https URL（1–2048 字符）。', { minLength: 1, maxLength: 2048 }),
      projectId: S('可选：会话成员项目 ID（用于项目作用域/profile）。', { minLength: 1, maxLength: 128 }),
      worktreeId: S('可选：受控工作树 ID（需同时提供 projectId）。', { minLength: 1, maxLength: 128 }),
      profileMode: E(['ephemeral', 'persistent'], '可选：浏览器 profile 模式（默认 ephemeral）。'),
      profileScope: E(['conversation', 'project'], '可选：profile 作用域（project 需要 projectId）。'),
      keepProfileOnClose: B('关闭时是否保留 profile。'),
      allowLocalPreview: B('是否允许打开精确的本地回环预览源（受后端策略限制，仍禁止控制平面与元数据地址）。'),
    },
    required: ['url'],
    summarize: (args) => `打开浏览器 ${summarizeArgs(args, ['url', 'projectId'], 120)}`,
    async handler(args, rt) {
      const body: Record<string, unknown> = { url: String(args.url).trim() }
      const projectId =
        typeof args.projectId === 'string' && args.projectId.trim()
          ? rt.requireMemberProject(args.projectId.trim()).projectId
          : undefined
      const worktreeId = typeof args.worktreeId === 'string' && args.worktreeId.trim() ? args.worktreeId.trim() : undefined
      if (worktreeId && !projectId) {
        throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', '提供 worktreeId 时必须同时提供 projectId。')
      }
      if (projectId || worktreeId) {
        body.scope = {
          conversationId: rt.conversationId,
          ...(projectId ? { projectId } : {}),
          ...(worktreeId ? { worktreeId } : {}),
        }
      }
      if (typeof args.profileMode === 'string') body.profileMode = args.profileMode
      if (typeof args.profileScope === 'string') body.profileScope = args.profileScope
      if (typeof args.keepProfileOnClose === 'boolean') body.keepProfileOnClose = args.keepProfileOnClose
      if (typeof args.allowLocalPreview === 'boolean') body.allowLocalPreview = args.allowLocalPreview
      const data = await rt.request<Record<string, unknown>>(
        'POST',
        `/studio/conversations/${enc(rt.conversationId)}/browsers`,
        { body },
      )
      return trimBrowserView(rt, data)
    },
  }),

  defineTool({
    name: 'browser_action',
    title: '执行浏览器动作',
    description:
      '在已打开的浏览器会话上执行真实页面动作（POST .../browsers/:bid/actions）。browserId 与 action 必填。支持的 action：navigate（需 url）、back、forward、reload、refresh、click/dblclick/inspect（需 x,y）、drag（x,y,toX,toY）、type（text）、key/shortcut（key）、scroll（可选 x,y,deltaX,deltaY）、newTab（可选 url）、switchTab（需 tabId）、closeTab（可选 tabId）、close（可选 keepProfile）、clearData。可选 pageRevision 用于并发校验；navigate/newTab 可带 allowLocalPreview。URL 策略与 SSRF 限制沿用后端，不会绕过。返回执行后的页面状态/选中元素摘要（不返回 base64 图片）。',
    category: 'execute',
    properties: {
      browserId: S('浏览器会话 ID（来自 browser_open）。', { minLength: 1, maxLength: 128 }),
      action: E(BROWSER_ACTIONS, '浏览器动作名。'),
      pageRevision: I('可选：期望的页面修订号（过期返回 VERSION_CONFLICT）。', { minimum: 0 }),
      url: S('可选：navigate/newTab 的 http/https URL。', { minLength: 1, maxLength: 2048 }),
      tabId: S('可选：switchTab/closeTab 的标签页 ID。', { minLength: 1, maxLength: 160 }),
      x: Num('可选：点击/拖拽/检查坐标 X。'),
      y: Num('可选：点击/拖拽/检查坐标 Y。'),
      button: E(['left', 'right', 'middle'], '可选：鼠标按键（默认 left）。'),
      toX: Num('可选：drag 终点 X。'),
      toY: Num('可选：drag 终点 Y。'),
      text: S('可选：type 输入的文本（1–4000 字符）。', { minLength: 1, maxLength: 4000 }),
      key: S('可选：key/shortcut 按键名（1–100 字符）。', { minLength: 1, maxLength: 100 }),
      deltaX: Num('可选：scroll 横向滚动量。', { minimum: -100_000, maximum: 100_000 }),
      deltaY: Num('可选：scroll 纵向滚动量。', { minimum: -100_000, maximum: 100_000 }),
      keepProfile: B('close 时是否保留 profile。'),
      allowLocalPreview: B('navigate/newTab 时是否允许本地回环预览源。'),
    },
    required: ['browserId', 'action'],
    summarize: (args) => `浏览器 ${summarizeArgs(args, ['action', 'browserId', 'url'], 110)}`,
    async handler(args, rt) {
      const browserId = trimmedStringArg(args, 'browserId')
      if (!browserId) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'browserId 不能为空。')
      const body: Record<string, unknown> = { action: String(args.action) }
      for (const key of [
        'pageRevision',
        'url',
        'tabId',
        'x',
        'y',
        'button',
        'toX',
        'toY',
        'text',
        'key',
        'deltaX',
        'deltaY',
        'keepProfile',
        'allowLocalPreview',
      ]) {
        if (hasArg(args, key)) body[key] = args[key]
      }
      const data = await rt.request<Record<string, unknown>>(
        'POST',
        `/studio/conversations/${enc(rt.conversationId)}/browsers/${enc(browserId)}/actions`,
        { body },
      )
      return trimBrowserView(rt, data)
    },
  }),

  defineTool({
    name: 'browser_read',
    title: '读取浏览器状态与记录',
    description:
      '只读读取浏览器会话状态（GET .../browsers/:bid）及最近 Console/Network 记录（GET .../records 摘要）。browserId 必填；kind 可选 all/console/network（默认 all）；limit 1–100（默认 20）；after 可选游标。返回 url/title/state/tabs/选中元素文本摘要与 records；不会返回截图 base64 或二进制图片给文本模型。',
    category: 'read',
    properties: {
      browserId: S('浏览器会话 ID。', { minLength: 1, maxLength: 128 }),
      kind: E(['all', 'console', 'network'], '记录类型（默认 all）。'),
      after: I('可选：只读取该序号之后的记录。', { minimum: 0 }),
      limit: I('最多返回的记录条数（1–100，默认 20）。', { minimum: 1, maximum: 100, default: 20 }),
    },
    required: ['browserId'],
    summarize: (args) => `读取浏览器 ${summarizeArgs(args, ['browserId', 'kind'], 90)}`,
    async handler(args, rt) {
      const browserId = trimmedStringArg(args, 'browserId')
      if (!browserId) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'browserId 不能为空。')
      const view = await rt.request<Record<string, unknown>>(
        'GET',
        `/studio/conversations/${enc(rt.conversationId)}/browsers/${enc(browserId)}`,
      )
      const query: Record<string, string | number> = {
        kind: typeof args.kind === 'string' ? args.kind : 'all',
        limit: typeof args.limit === 'number' ? args.limit : 20,
      }
      if (typeof args.after === 'number') query.after = args.after
      const records = await rt.request<{
        records?: unknown[]
        nextAfter?: number
        latestSeq?: number
        dropped?: number
      }>('GET', `/studio/conversations/${enc(rt.conversationId)}/browsers/${enc(browserId)}/records`, {
        query,
      })
      return {
        browser: trimBrowserView(rt, view),
        records: trimBrowserRecords(rt, Array.isArray(records.records) ? records.records : []),
        recordsMeta: {
          nextAfter: records.nextAfter ?? null,
          latestSeq: records.latestSeq ?? null,
          dropped: records.dropped ?? 0,
        },
        note: '不返回截图或二进制图像；页面可见文本/选中元素摘要见 selectedElement。',
      }
    },
  }),

  defineTool({
    name: 'browser_close',
    title: '关闭浏览器会话',
    description:
      '关闭当前会话中的一个浏览器会话并清理进程（DELETE .../browsers/:bid）。browserId 必填；keepProfile 可选（是否保留持久 profile）。返回关闭后的浏览器状态摘要。',
    category: 'execute',
    properties: {
      browserId: S('浏览器会话 ID。', { minLength: 1, maxLength: 128 }),
      keepProfile: B('关闭时是否保留 profile（覆盖默认策略）。'),
    },
    required: ['browserId'],
    summarize: (args) => `关闭浏览器 ${summarizeArgs(args, ['browserId'], 80)}`,
    async handler(args, rt) {
      const browserId = trimmedStringArg(args, 'browserId')
      if (!browserId) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'browserId 不能为空。')
      const query: Record<string, string> = {}
      if (typeof args.keepProfile === 'boolean') query.keepProfile = args.keepProfile ? '1' : '0'
      const data = await rt.request<Record<string, unknown>>(
        'DELETE',
        `/studio/conversations/${enc(rt.conversationId)}/browsers/${enc(browserId)}`,
        { query },
      )
      return trimBrowserView(rt, data)
    },
  }),

  // ----- SSH ---------------------------------------------------------------
  defineTool({
    name: 'ssh_list_hosts',
    title: '列出 SSH 主机',
    description:
      '只读列出已配置的 SSH 主机（GET /studio/ssh-hosts）。返回脱敏主机信息（hostId、name、address、port、user、auth、credentialConfigured、dir、version、supported 等），不包含密码或密钥内容。SSH 主机不属于会话成员项目，但所有写操作/执行工具受审批门保护。',
    category: 'read',
    properties: {},
    required: [],
    summarize: () => '列出 SSH 主机',
    async handler(_args, rt) {
      const data = await rt.request<{ items?: unknown[] }>('GET', '/studio/ssh-hosts')
      return { items: Array.isArray(data.items) ? data.items : [] }
    },
  }),

  defineTool({
    name: 'ssh_list_projects',
    title: '列出 SSH 主机的远程项目',
    description: '只读列出指定 SSH 主机下的远程项目（GET /studio/ssh-hosts/:hid/projects），返回 projectId、name、code、remotePath、enabled、version 等。',
    category: 'read',
    properties: {
      hostId: S('SSH 主机 ID。', { minLength: 1, maxLength: 128 }),
    },
    required: ['hostId'],
    summarize: (args) => `列出远程项目 ${summarizeArgs(args, ['hostId'], 80)}`,
    async handler(args, rt) {
      const hostId = trimmedStringArg(args, 'hostId')
      if (!hostId) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'hostId 不能为空。')
      const data = await rt.request<{ items?: unknown[] }>(
        'GET',
        `/studio/ssh-hosts/${enc(hostId)}/projects`,
      )
      const items = (Array.isArray(data.items) ? data.items : []).map((entry) => {
        const project = (entry ?? {}) as Record<string, unknown>
        return {
          projectId: project.projectId,
          id: project.id,
          hostId: project.hostId,
          name: project.name,
          code: project.code,
          remotePath: project.remotePath,
          defaultBranch: project.defaultBranch ?? null,
          enabled: project.enabled,
          version: project.version,
          createdAt: project.createdAt,
          updatedAt: project.updatedAt,
        }
      })
      return { items }
    },
  }),

  defineTool({
    name: 'ssh_exec',
    title: 'SSH 一次性远程执行',
    description:
      '在指定 SSH 主机上真实执行一次性远程命令（POST /studio/ssh-hosts/:hid/exec）。hostId 与 command 必填；cwd 可选（远端目录，受后端校验）；timeoutMs 可选（100–600000 毫秒）。返回真实 state/exitCode/signal/durationMs/timedOut 及脱敏截断的 stdout/stderr；不会伪造成功。',
    category: 'execute',
    properties: {
      hostId: S('SSH 主机 ID。', { minLength: 1, maxLength: 128 }),
      command: S('远端 shell 命令（1–16000 字符）。', { minLength: 1, maxLength: 16_000 }),
      cwd: S('可选：远端工作目录（1–500 字符）。', { minLength: 1, maxLength: 500 }),
      timeoutMs: I('可选：超时毫秒（100–600000）。', { minimum: 100, maximum: 600_000 }),
    },
    required: ['hostId', 'command'],
    summarize: (args) => `SSH 执行 ${summarizeArgs(args, ['hostId', 'command'], 140)}`,
    async handler(args, rt) {
      const hostId = trimmedStringArg(args, 'hostId')
      if (!hostId) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'hostId 不能为空。')
      const body: Record<string, unknown> = { command: String(args.command) }
      if (typeof args.cwd === 'string' && args.cwd.trim()) body.cwd = args.cwd.trim()
      if (typeof args.timeoutMs === 'number') body.timeoutMs = args.timeoutMs
      const data = await rt.request<Record<string, unknown>>(
        'POST',
        `/studio/ssh-hosts/${enc(hostId)}/exec`,
        { body },
      )
      const stdout = capRedactedText(data.stdout, 30_000, rt.authToken)
      const stderr = capRedactedText(data.stderr, 20_000, rt.authToken)
      return {
        hostId: data.hostId,
        state: data.state,
        exitCode: data.exitCode ?? null,
        signal: data.signal ?? null,
        stdout: stdout.text,
        stderr: stderr.text,
        durationMs: data.durationMs,
        timedOut: Boolean(data.timedOut),
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
        truncated: Boolean(data.truncated) || stdout.truncated || stderr.truncated,
      }
    },
  }),

  defineTool({
    name: 'ssh_start_task',
    title: '启动 SSH 远程任务',
    description:
      '在 SSH 远程项目上启动受控远程任务（POST /studio/ssh-projects/:projectId/tasks）。projectId 为远程项目 ID（不是本地项目），engine 必填（pi/dsh/opencode/git/shell）；prompt 可选（最多 8000 字符）；args 可选（最多 16 个字符串）；worktreeId/remotePath 可选（可 null，受后端受控根校验）；timeoutMs 可选（100–600000）。返回真实 taskId/state/输出游标等，不伪造成功。',
    category: 'execute',
    properties: {
      projectId: S('SSH 远程项目 ID（来自 ssh_list_projects）。', { minLength: 1, maxLength: 100 }),
      engine: E(['pi', 'dsh', 'opencode', 'git', 'shell'], '远程任务引擎。'),
      worktreeId: nullable(S('可选：远程工作树 ID。', { maxLength: 500 })),
      remotePath: nullable(S('可选：远程受控项目内相对/绝对路径。', { maxLength: 500 })),
      prompt: nullable(S('可选：任务提示词（最多 8000 字符）。', { maxLength: 8000 })),
      args: nullable(
        A(S('参数字符串（最多 200 字符）。', { maxLength: 200 }), '可选：额外参数（最多 16 个）。', {
          maxItems: 16,
        }),
      ),
      timeoutMs: I('可选：超时毫秒（100–600000）。', { minimum: 100, maximum: 600_000 }),
    },
    required: ['projectId', 'engine'],
    summarize: (args) =>
      `SSH 任务 ${summarizeArgs(args, ['engine', 'projectId', 'remotePath'], 110)}`.trim(),
    async handler(args, rt) {
      const projectId = trimmedStringArg(args, 'projectId')
      if (!projectId) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'projectId 不能为空。')
      const body: Record<string, unknown> = { engine: String(args.engine) }
      if (hasArg(args, 'worktreeId')) body.worktreeId = args.worktreeId
      if (hasArg(args, 'remotePath')) body.remotePath = args.remotePath
      if (hasArg(args, 'prompt')) body.prompt = args.prompt
      if (hasArg(args, 'args')) body.args = args.args
      if (hasArg(args, 'timeoutMs')) body.timeoutMs = args.timeoutMs
      const data = await rt.request<Record<string, unknown>>(
        'POST',
        `/studio/ssh-projects/${enc(projectId)}/tasks`,
        { body },
      )
      return trimSshTask(rt, data, 30_000)
    },
  }),

  defineTool({
    name: 'ssh_task_status',
    title: '查看 SSH 远程任务状态',
    description:
      '读取 SSH 远程任务的状态与输出（GET /studio/ssh-tasks/:tid?after=）。taskId 必填；after 可选（只返回该游标之后的输出）。返回 state、exitCode、next 游标及脱敏截断输出（最多 60000 字符）。',
    category: 'read',
    properties: {
      taskId: S('SSH 远程任务 ID。', { minLength: 1, maxLength: 128 }),
      after: I('可选：输出游标（非负整数）。', { minimum: 0 }),
    },
    required: ['taskId'],
    summarize: (args) => `查看 SSH 任务 ${summarizeArgs(args, ['taskId', 'after'], 80)}`,
    async handler(args, rt) {
      const taskId = trimmedStringArg(args, 'taskId')
      if (!taskId) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'taskId 不能为空。')
      const query: Record<string, number> = {}
      if (typeof args.after === 'number') query.after = args.after
      const data = await rt.request<Record<string, unknown>>(
        'GET',
        `/studio/ssh-tasks/${enc(taskId)}`,
        { query },
      )
      return trimSshTask(rt, data, 60_000)
    },
  }),

  defineTool({
    name: 'ssh_task_cancel',
    title: '取消 SSH 远程任务',
    description:
      '取消一个正在运行的 SSH 远程任务（POST /studio/ssh-tasks/:tid/cancel，空 body）。taskId 必填。会真实发送取消信号并返回任务最新状态；不会伪造已取消。归类 execute。',
    category: 'execute',
    properties: {
      taskId: S('SSH 远程任务 ID。', { minLength: 1, maxLength: 128 }),
    },
    required: ['taskId'],
    summarize: (args) => `取消 SSH 任务 ${summarizeArgs(args, ['taskId'], 80)}`,
    async handler(args, rt) {
      const taskId = trimmedStringArg(args, 'taskId')
      if (!taskId) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'taskId 不能为空。')
      const data = await rt.request<Record<string, unknown>>(
        'POST',
        `/studio/ssh-tasks/${enc(taskId)}/cancel`,
        { body: {} },
      )
      return trimSshTask(rt, data, 20_000)
    },
  }),

  defineTool({
    name: 'ssh_list_files',
    title: '列出 SSH 远端目录',
    description:
      '只读列出 SSH 主机受控远程工作区目录（GET /studio/ssh-hosts/:hid/fs/list）。hostId 必填；projectId/path/root 可选（需通过后端受控根解析）。返回条目（名称/路径/类型/大小），最多展示 300 项并标记 truncated。',
    category: 'read',
    properties: {
      hostId: S('SSH 主机 ID。', { minLength: 1, maxLength: 128 }),
      projectId: S('可选：远程项目 ID。', { minLength: 1, maxLength: 100 }),
      path: S('可选：远端相对路径。', { maxLength: 500 }),
      root: S('可选：远端受控工作区根路径。', { maxLength: 500 }),
    },
    required: ['hostId'],
    summarize: (args) => `SSH 列目录 ${summarizeArgs(args, ['hostId', 'projectId', 'path'], 100)}`,
    async handler(args, rt) {
      const hostId = trimmedStringArg(args, 'hostId')
      if (!hostId) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'hostId 不能为空。')
      const data = await rt.request<Record<string, unknown>>(
        'GET',
        `/studio/ssh-hosts/${enc(hostId)}/fs/list`,
        { query: sshFsQuery(args) },
      )
      const entries = Array.isArray(data.entries) ? data.entries : []
      return {
        hostId: data.hostId,
        root: data.root,
        path: data.path,
        entries: entries.slice(0, 300),
        truncated: Boolean(data.truncated) || entries.length > 300,
        durationMs: data.durationMs,
      }
    },
  }),

  defineTool({
    name: 'ssh_read_file',
    title: '读取 SSH 远端文件',
    description:
      '读取 SSH 主机受控远程工作区中的文本文件（GET /studio/ssh-hosts/:hid/fs/read）。hostId 与 path 必填；projectId/root 可选（受控根解析）。返回内容、sha256、size 等；内容超过 60000 字符会截断并标记 truncated（sha256 仍是完整文件摘要，ssh_write_file 需要完整内容，不要直接回写截断内容）。',
    category: 'read',
    properties: {
      hostId: S('SSH 主机 ID。', { minLength: 1, maxLength: 128 }),
      path: S('远端文件路径（1–500 字符）。', { minLength: 1, maxLength: 500 }),
      projectId: S('可选：远程项目 ID。', { minLength: 1, maxLength: 100 }),
      root: S('可选：远端受控工作区根路径。', { maxLength: 500 }),
    },
    required: ['hostId', 'path'],
    summarize: (args) => `SSH 读文件 ${summarizeArgs(args, ['hostId', 'path'], 110)}`,
    async handler(args, rt) {
      const hostId = trimmedStringArg(args, 'hostId')
      if (!hostId) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'hostId 不能为空。')
      const data = await rt.request<Record<string, unknown>>(
        'GET',
        `/studio/ssh-hosts/${enc(hostId)}/fs/read`,
        { query: sshFsQuery(args, { requirePath: true }) },
      )
      const content = capText(data.content, 60_000)
      return {
        hostId: data.hostId,
        root: data.root,
        path: data.path,
        content: content.text,
        truncated: content.truncated,
        ...(content.truncated
          ? {
              note: '远端文件内容超过 60000 字符，已截断；ssh_write_file 需要完整内容，不要直接回写截断内容。',
            }
          : {}),
        sha256: data.sha256,
        size: data.size,
        encoding: data.encoding ?? 'utf8',
        durationMs: data.durationMs,
      }
    },
  }),

  defineTool({
    name: 'ssh_write_file',
    title: '写入 SSH 远端文件',
    description:
      '写入 SSH 主机受控远程工作区中的文件（POST /studio/ssh-hosts/:hid/fs/write）。hostId、path、content 必填；expectedSha256 可选（用于并发保护）；projectId/root 可选。路径与受控根由后端校验。归类 execute，因此在 accept_edits 等模式下也需要审批；不会自动绕过确认。',
    category: 'execute',
    properties: {
      hostId: S('SSH 主机 ID。', { minLength: 1, maxLength: 128 }),
      path: S('远端文件路径（1–500 字符）。', { minLength: 1, maxLength: 500 }),
      content: S('完整文件内容（UTF-8，最多 1,000,000 字符）。', { maxLength: 1_000_000 }),
      expectedSha256: nullable(S('可选：期望的当前文件 SHA-256（最多 128 字符，来自 ssh_read_file）。', { maxLength: 128 })),
      projectId: S('可选：远程项目 ID。', { minLength: 1, maxLength: 100 }),
      root: nullable(S('可选：远端受控工作区根路径。', { maxLength: 500 })),
    },
    required: ['hostId', 'path', 'content'],
    summarize: (args) => `SSH 写文件 ${summarizeArgs(args, ['hostId', 'path'], 110)}`,
    async handler(args, rt) {
      const hostId = trimmedStringArg(args, 'hostId')
      if (!hostId) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'hostId 不能为空。')
      const body: Record<string, unknown> = {
        path: String(args.path),
        content: String(args.content),
      }
      if (hasArg(args, 'root')) body.root = args.root
      if (hasArg(args, 'projectId')) body.projectId = args.projectId
      if (hasArg(args, 'expectedSha256')) body.expectedSha256 = args.expectedSha256
      const data = await rt.request<Record<string, unknown>>(
        'POST',
        `/studio/ssh-hosts/${enc(hostId)}/fs/write`,
        { body },
      )
      return {
        hostId: data.hostId,
        root: data.root,
        path: data.path,
        sha256: data.sha256,
        size: data.size,
        encoding: data.encoding ?? 'utf8',
        durationMs: data.durationMs,
      }
    },
  }),

  defineTool({
    name: 'ssh_git_status',
    title: '查看 SSH 远端 Git 状态',
    description:
      '只读读取 SSH 主机受控远程工作区的 Git 状态（GET /studio/ssh-hosts/:hid/git/status）。hostId 必填；projectId/path/root 可选。返回 branch/detached/upstream/ahead/behind/clean/changes 以及脱敏截断的 stdout/stderr 摘要。',
    category: 'read',
    properties: {
      hostId: S('SSH 主机 ID。', { minLength: 1, maxLength: 128 }),
      projectId: S('可选：远程项目 ID。', { minLength: 1, maxLength: 100 }),
      path: S('可选：远端相对路径。', { maxLength: 500 }),
      root: S('可选：远端受控工作区根路径。', { maxLength: 500 }),
    },
    required: ['hostId'],
    summarize: (args) => `SSH Git 状态 ${summarizeArgs(args, ['hostId', 'projectId', 'path'], 100)}`,
    async handler(args, rt) {
      const hostId = trimmedStringArg(args, 'hostId')
      if (!hostId) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'hostId 不能为空。')
      const data = await rt.request<Record<string, unknown>>(
        'GET',
        `/studio/ssh-hosts/${enc(hostId)}/git/status`,
        { query: sshFsQuery(args) },
      )
      const stdout = capRedactedText(data.stdout, 10_000, rt.authToken)
      const stderr = capRedactedText(data.stderr, 4_000, rt.authToken)
      const changes = Array.isArray(data.changes) ? data.changes : []
      return {
        hostId: data.hostId,
        root: data.root,
        path: data.path,
        ok: Boolean(data.ok),
        state: data.state,
        exitCode: data.exitCode ?? null,
        signal: data.signal ?? null,
        stdout: stdout.text,
        stderr: stderr.text,
        durationMs: data.durationMs,
        truncated: Boolean(data.truncated) || stdout.truncated || stderr.truncated,
        branch: data.branch ?? null,
        detached: Boolean(data.detached),
        upstream: data.upstream ?? null,
        ahead: data.ahead ?? 0,
        behind: data.behind ?? 0,
        clean: Boolean(data.clean),
        changes: changes.slice(0, 500),
      }
    },
  }),

  // ----- Forge -------------------------------------------------------------
  defineTool({
    name: 'forge_status',
    title: '查看 Forge 集成状态',
    description:
      '只读检查 Forge（GitHub CLI gh / GitLab CLI glab）集成状态与项目远端信息（GET /studio/forge/status）。projectId 可选：提供时必须是当前会话成员项目；省略时按全局状态读取。只检查 CLI 安装/版本与本地远端配置，不发起网络请求。',
    category: 'read',
    properties: {
      projectId: forgeProjectIdProp,
    },
    required: [],
    summarize: (args) => `查看 Forge 状态 ${summarizeArgs(args, ['projectId'], 80)}`.trim(),
    async handler(args, rt) {
      const query: Record<string, string> = {}
      if (typeof args.projectId === 'string' && args.projectId.trim()) {
        query.projectId = rt.requireMemberProject(args.projectId.trim()).projectId
      }
      return rt.request('GET', '/studio/forge/status', { query })
    },
  }),

  defineTool({
    name: 'forge_read_issue',
    title: '读取 Forge Issue',
    description:
      '只读读取 Forge Issue/PR 信息（POST /studio/forge/issues/read；虽为 POST 但只读）。url 必填（http/https 的 GitHub/GitLab 等 Forge 链接）；projectId 可选（提供时必须是当前会话成员项目）。实际调用本机 gh/glab CLI 读取，CLI 缺失、未登录或网络失败会返回真实错误。',
    category: 'read',
    properties: {
      url: S('Issue/PR 链接（1–2048 字符，不能内嵌凭据）。', { minLength: 1, maxLength: 2048 }),
      projectId: forgeProjectIdProp,
    },
    required: ['url'],
    summarize: (args) => `读取 Forge Issue ${summarizeArgs(args, ['url', 'projectId'], 120)}`,
    async handler(args, rt) {
      const body: Record<string, unknown> = { url: String(args.url).trim() }
      if (typeof args.projectId === 'string' && args.projectId.trim()) {
        body.projectId = rt.requireMemberProject(args.projectId.trim()).projectId
      }
      return rt.request('POST', '/studio/forge/issues/read', { body })
    },
  }),

  defineTool({
    name: 'forge_checks',
    title: '查询 Forge 检查状态',
    description:
      '只读查询 Forge PR/分支的 CI 检查状态（POST /studio/forge/checks）。projectId 可选（提供时必须是当前会话成员项目）；url 可选（指定 PR/分支链接）。至少提供一个更符合预期；实际通过本机 gh/glab CLI 查询，CLI 缺失/未登录/网络失败会如实返回状态或真实错误。',
    category: 'read',
    properties: {
      projectId: forgeProjectIdProp,
      url: S('可选：PR/分支链接（1–2048 字符）。', { minLength: 1, maxLength: 2048 }),
    },
    required: [],
    summarize: (args) => `查询 Forge 检查 ${summarizeArgs(args, ['projectId', 'url'], 100)}`.trim(),
    async handler(args, rt) {
      const body: Record<string, unknown> = {}
      if (typeof args.projectId === 'string' && args.projectId.trim()) {
        body.projectId = rt.requireMemberProject(args.projectId.trim()).projectId
      }
      if (typeof args.url === 'string' && args.url.trim()) body.url = args.url.trim()
      return rt.request('POST', '/studio/forge/checks', { body })
    },
  }),

  defineTool({
    name: 'forge_create_pr',
    title: '创建 Forge PR/MR',
    description:
      '为当前会话成员项目创建 PR/MR（POST /studio/forge/pr/create）。projectId、title、body 必填；base/head/draft/remoteName 可选；conversationId 自动使用当前会话。是否执行由审批门决定，执行器在审批通过后自动填入 confirm:true（模型不需要也不能传 confirm）。不会自动 git push；沿用后端真实校验（仓库/分支/远端/CLI 登录）。gh/glab 缺失、未登录、网络或分支校验失败会返回真实错误，不伪造创建成功。',
    category: 'create',
    properties: {
      projectId: S('必须属于当前会话成员项目的项目 ID。', { minLength: 1, maxLength: 100 }),
      title: S('PR/MR 标题（1–1000 字符）。', { minLength: 1, maxLength: 1000 }),
      body: S('PR/MR 描述正文（最多 40000 字符）。', { maxLength: 40_000 }),
      base: S('可选：目标基础分支。', { maxLength: 200 }),
      head: S('可选：源分支。', { maxLength: 200 }),
      draft: B('可选：是否创建为 Draft PR/MR。'),
      remoteName: S('可选：远端名称（默认 origin）。', { maxLength: 100 }),
    },
    required: ['projectId', 'title', 'body'],
    summarize: (args) =>
      `创建 PR「${sanitizeSummaryText(args.title, 80)}」${typeof args.projectId === 'string' ? `（${args.projectId}）` : ''}`,
    async handler(args, rt) {
      const projectId = rt.requireMemberProject(trimmedStringArg(args, 'projectId')).projectId
      const body: Record<string, unknown> = {
        projectId,
        conversationId: rt.conversationId,
        title: String(args.title),
        body: String(args.body),
        // The gateway has already approved/auto-approved this call; fill the
        // binding confirmation so the model can never bypass it via schema.
        confirm: true,
      }
      if (typeof args.base === 'string') body.base = args.base
      if (typeof args.head === 'string') body.head = args.head
      if (typeof args.draft === 'boolean') body.draft = args.draft
      if (typeof args.remoteName === 'string') body.remoteName = args.remoteName
      return rt.request('POST', '/studio/forge/pr/create', { body })
    },
  }),
]
