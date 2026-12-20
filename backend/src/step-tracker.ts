import type { NodeStep } from './types.js'

const STEP_TEXT_LIMIT = 240
const STEP_LABEL_LIMIT = 60
const FINAL_TEXT_LIMIT = 32_000

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function clip(value: string, limit: number, keep: 'start' | 'both' = 'start'): string {
  const trimmed = value.trim()
  if (trimmed.length <= limit) return trimmed
  const chars = [...trimmed.slice(0, limit * 2 + 1)]
  if (chars.length <= limit) return trimmed
  if (keep === 'both') {
    const tailLength = Math.floor(limit / 2)
    const tail = [...trimmed.slice(-tailLength * 2)].slice(-tailLength).join('')
    return `${chars.slice(0, limit - tailLength - 1).join('')}…${tail}`
  }
  return `${chars.slice(0, limit).join('')}…`
}

function replyText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  const message = asRecord(value)
  if (!message || (message.role && message.role !== 'assistant')) return ''
  const content = message.text ?? message.content ?? message.delta
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .map((item) => {
      const part = asRecord(item)
      return part?.type === 'text' && typeof part.text === 'string' ? part.text : ''
    })
    .filter((text) => text.trim())
    .join('\n')
    .trim()
}

function valueText(value: unknown, depth = 0): string {
  if (depth > 5) return ''
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value
      .map((item) => valueText(item, depth + 1))
      .filter((text) => text.trim())
      .join('\n')
  }
  const record = asRecord(value)
  if (!record) return ''
  for (const key of [
    'text',
    'content',
    'delta',
    'output',
    'message',
    'result',
    'error',
    'kind',
    'reason',
    'status',
    'phase',
  ]) {
    if (key in record) {
      const text = valueText(record[key], depth + 1)
      if (text.trim()) return text
    }
  }
  return ''
}

function fieldText(value: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    if (!(key in value)) continue
    const item = value[key]
    if (typeof item === 'string' && item.trim()) return item.trim()
    const nested = valueText(item)
    if (nested.trim()) return nested
  }
  return ''
}

function toolName(value: Record<string, unknown>): string {
  for (const key of ['toolName', 'tool_name', 'tool', 'name']) {
    const text = value[key]
    if (typeof text === 'string' && text.trim()) return text.trim()
  }
  for (const key of ['tool', 'function']) {
    const nested = asRecord(value[key])
    const text = nested?.name
    if (typeof text === 'string' && text.trim()) return text.trim()
  }
  return ''
}

function toolId(value: Record<string, unknown>): string | undefined {
  for (const key of ['toolCallId', 'tool_call_id', 'callId', 'call_id', 'id']) {
    const text = value[key]
    if (typeof text === 'string' && text.trim()) return text.trim()
  }
  return undefined
}

function toolDetail(value: Record<string, unknown>): string {
  const source = value.args ?? value.arguments ?? value.input ?? value
  const record = asRecord(source)
  if (record) {
    for (const key of [
      'command',
      'cmd',
      'path',
      'file',
      'filePath',
      'file_path',
      'pattern',
      'query',
      'url',
      'description',
    ]) {
      const text = record[key]
      if (typeof text === 'string' && text.trim()) return clip(text, 160)
    }
    try {
      return clip(JSON.stringify(record), 160)
    } catch {
      return ''
    }
  }
  if (typeof source === 'string') return clip(source, 160)
  return ''
}

function formatDuration(started: number): string {
  const seconds = Math.floor((Date.now() - started) / 1000)
  if (seconds === 0) return '<1s'
  if (seconds < 60) return `${seconds}s`
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

/**
 * Turns engine JSON-lines events into the persistent run steps the console
 * renders. It only records steps the engine actually reported; an engine that
 * emits no recognised event leaves the collection empty.
 */
export class StepTracker {
  private readonly stepsList: NodeStep[] = []
  private readonly started = new Map<string, number>()
  private readonly openTools = new Map<string, number>()
  private lastTool: number | undefined
  private counter = 0
  private finalTextValue: string | undefined

  steps(): NodeStep[] {
    return this.stepsList.map((step) => ({ ...step }))
  }

  finalText(): string | undefined {
    return this.finalTextValue
  }

  finish(state: string): void {
    this.finishActive(state)
  }

  private completeActive(state: string): void {
    const active = this.stepsList
      .map((step, index) => (step.state === 'active' ? index : -1))
      .filter((index) => index >= 0)
    for (const index of active) this.complete(index, state)
  }

  private finishActive(state: string): void {
    this.completeActive(state)
    this.lastTool = undefined
    this.openTools.clear()
  }

  private complete(index: number, state: string, summary?: string): void {
    const step = this.stepsList[index]
    if (!step) return
    const started = this.started.get(step.id)
    if (started !== undefined) {
      step.duration = formatDuration(started)
      this.started.delete(step.id)
    }
    if (step.state === 'active') step.state = state as NodeStep['state']
    else if (state === 'failed') step.state = 'failed'
    if (summary !== undefined && summary.trim()) {
      const clipped = clip(summary, STEP_TEXT_LIMIT)
      step.summary = clipped
      step.summaryEn = clipped
    }
  }

  private push(label: string, labelEn: string, state: NodeStep['state']): number {
    this.completeActive('done')
    this.counter += 1
    const id = `STEP-${this.counter}`
    this.stepsList.push({
      id,
      label,
      labelEn,
      state,
      duration: '',
      toolCalls: 0,
      summary: '',
      summaryEn: '',
    })
    const index = this.stepsList.length - 1
    if (state === 'active') this.started.set(id, Date.now())
    return index
  }

  private pushTool(
    tool: string,
    detail: string,
    callId: string | undefined,
    state: NodeStep['state'],
  ): number {
    const label = tool ? `工具 · ${tool}` : '工具调用'
    const labelEn = tool ? `Tool · ${tool}` : 'Tool call'
    const index = this.push(label, labelEn, 'active')
    const step = this.stepsList[index]
    if (step) {
      step.toolCalls = 1
      const clipped = clip(detail, STEP_TEXT_LIMIT)
      step.summary = clipped
      step.summaryEn = clipped
    }
    if (callId) this.openTools.set(callId, index)
    this.lastTool = index
    if (state !== 'active') {
      this.complete(index, state)
      this.lastTool = undefined
      if (callId) this.openTools.delete(callId)
    }
    return index
  }

  private completeTool(
    callId: string | undefined,
    state: string,
    summary?: string,
  ): void {
    const open = callId ? this.openTools.get(callId) : undefined
    if (callId && open !== undefined) this.openTools.delete(callId)
    const last = this.lastTool
    this.lastTool = undefined
    const fallback = this.stepsList
      .map((step, index) => (step.state === 'active' ? index : -1))
      .filter((index) => index >= 0)
      .pop()
    const index = open ?? last ?? fallback
    if (index !== undefined) this.complete(index, state, summary)
  }

  private pushText(text: string, label: string, labelEn: string): number {
    const index = this.push(label, labelEn, 'done')
    const step = this.stepsList[index]
    if (step) {
      const summary = clip(text, STEP_TEXT_LIMIT)
      step.summary = summary
      step.summaryEn = summary
    }
    return index
  }

  private textStep(text: string, fallback: [string, string], detail = ''): number {
    const trimmed = text.trim()
    let label = fallback[0]
    let labelEn = fallback[1]
    if (trimmed && trimmed.length <= STEP_LABEL_LIMIT * 2 && [...trimmed].length <= STEP_LABEL_LIMIT) {
      label = trimmed
      labelEn = trimmed
    }
    if (trimmed) this.finalTextValue = clip(trimmed, FINAL_TEXT_LIMIT, 'both')
    return this.pushText(trimmed || detail, label, labelEn)
  }

  apply(harness: string, event: Record<string, unknown>): boolean {
    let kind = fieldText(event, ['type', 'event', 'kind']).toLowerCase()
    if (!kind) {
      const part = asRecord(event.part) ?? asRecord(event.data)
      if (part) kind = fieldText(part, ['type']).toLowerCase()
    }
    if (!kind) return false
    switch (harness.toUpperCase()) {
      case 'PI':
        return this.applyPi(kind, event)
      case 'DSH':
        return this.applyDsh(kind, event)
      case 'OPENCODE':
        return this.applyOpenCode(kind, event)
      default:
        return false
    }
  }

  private applyPi(kind: string, event: Record<string, unknown>): boolean {
    switch (kind) {
      case 'agent_start':
        this.push('Agent 启动', 'Agent started', 'active')
        return true
      case 'turn_start':
        this.push('开始回合', 'Turn started', 'active')
        return true
      case 'tool_execution_start': {
        const tool = toolName(event)
        const detail = toolDetail(event)
        this.pushTool(tool, detail, toolId(event), 'active')
        return true
      }
      case 'tool_execution_end': {
        const failed = event.isError === true
        const summary = valueText(event.result ?? event.output)
        this.completeTool(toolId(event), failed ? 'failed' : 'done', summary)
        return true
      }
      case 'message_end': {
        const message = asRecord(event.message) ?? event
        if ((message.role ?? event.role) !== 'assistant') return false
        const stopReason = fieldText(message, ['stopReason'])
        const errorMessage = fieldText(message, ['errorMessage'])
        if (stopReason === 'error' || errorMessage) {
          const summary = errorMessage || 'Engine request failed'
          if (errorMessage) this.finalTextValue = clip(errorMessage, FINAL_TEXT_LIMIT, 'both')
          const index = this.push('引擎失败', 'Engine failed', 'failed')
          const step = this.stepsList[index]
          if (step) {
            const clipped = clip(summary, STEP_TEXT_LIMIT)
            step.summary = clipped
            step.summaryEn = clipped
          }
          return true
        }
        const content = Array.isArray(message.content) ? message.content : []
        const hasTool = content.some((item) => {
          const type = fieldText(asRecord(item) ?? {}, ['type'])
          return ['toolCall', 'tool_call', 'toolResult', 'tool_result'].includes(type)
        })
        if (hasTool || ['toolUse', 'pending', 'deferred', 'aborted'].includes(stopReason)) return false
        const text = replyText(message)
        if (!text) return false
        this.textStep(text, ['助手回复', 'Assistant reply'])
        return true
      }
      case 'agent_end':
        this.push('Agent 结束', 'Agent ended', 'done')
        return true
      case 'agent_settled': {
        const aborted = event.aborted === true
        this.push(
          aborted ? 'Agent 已中止' : 'Agent 已结束',
          aborted ? 'Agent aborted' : 'Agent settled',
          aborted ? 'failed' : 'done',
        )
        return true
      }
      default:
        return false
    }
  }

  private applyDsh(kind: string, event: Record<string, unknown>): boolean {
    switch (kind) {
      case 'status': {
        const phase = fieldText(event, ['status', 'phase', 'stage'])
        const message = fieldText(event, ['message', 'text', 'detail'])
        const lower = phase.toLowerCase()
        const ending =
          lower.endsWith('_end') ||
          lower.endsWith('_finish') ||
          ['end', 'turn_end', 'step_end'].includes(lower)
        if (ending) {
          this.finishActive('done')
          if (message) {
            const label = clip(message, STEP_LABEL_LIMIT)
            this.push(label, label, 'done')
          }
          return true
        }
        const phaseLabels: Record<string, [string, string]> = {
          turn_start: ['开始回合', 'Turn started'],
          step_start: ['开始步骤', 'Step started'],
          turn_end: ['回合完成', 'Turn completed'],
          step_end: ['步骤完成', 'Step completed'],
        }
        let label = '引擎状态'
        let labelEn = 'Engine status'
        if (phaseLabels[lower]) {
          ;[label, labelEn] = phaseLabels[lower]
        } else if (message) {
          label = clip(message, STEP_LABEL_LIMIT)
          labelEn = label
        } else if (phase) {
          label = phase
          labelEn = phase
        }
        this.push(label, labelEn, 'active')
        return true
      }
      case 'tool_call': {
        this.pushTool(toolName(event), toolDetail(event), toolId(event), 'active')
        return true
      }
      case 'tool_result': {
        const summary = valueText(event.output ?? event.result ?? event.content)
        this.completeTool(toolId(event), 'done', summary)
        return true
      }
      case 'text': {
        const text = replyText(event.part ?? event) || replyText(event.message)
        if (!text) return false
        this.textStep(text, ['输出', 'Output'])
        return true
      }
      case 'final': {
        const text = replyText(event) || replyText(event.message)
        const reasonValue = asRecord(event.reason)
        const reason = fieldText(event, ['reason'])
        const reasonKind = (typeof reasonValue?.kind === 'string'
          ? reasonValue.kind
          : ''
        ).toLowerCase()
        const hasError =
          reasonValue?.error !== undefined ||
          event.error !== undefined ||
          !['', 'completed', 'stop', 'success'].includes(reasonKind)
        const failed =
          hasError ||
          ['aborted', 'abort', 'error', 'failed', 'cancel', 'canceled', 'timeout'].includes(
            reason.toLowerCase(),
          )
        const index = this.textStep(
          text,
          failed ? ['引擎失败', 'Engine failed'] : ['最终结果', 'Final result'],
          reason || reasonKind,
        )
        if (failed) {
          const step = this.stepsList[index]
          if (step) step.state = 'failed'
        }
        return true
      }
      default:
        return false
    }
  }

  private applyOpenCode(kind: string, event: Record<string, unknown>): boolean {
    const part = asRecord(event.part) ?? asRecord(event.data) ?? event
    const partType = (typeof part.type === 'string' ? part.type : '').toLowerCase()
    switch (kind) {
      case 'step_start':
      case 'step-start':
        this.push('执行步骤', 'Processing step', 'active')
        return true
      case 'step_finish':
      case 'step-finish': {
        let reason = fieldText(event, ['reason'])
        if (!reason) reason = fieldText(part, ['reason'])
        const failed = [
          'error',
          'failed',
          'abort',
          'aborted',
          'cancel',
          'canceled',
          'timeout',
        ].includes(reason.toLowerCase())
        this.finishActive(failed ? 'failed' : 'done')
        const label = reason ? `步骤完成 · ${reason}` : '步骤完成'
        const labelEn = reason ? `Step finished · ${reason}` : 'Step finished'
        this.push(label, labelEn, failed ? 'failed' : 'done')
        return true
      }
      case 'tool_call':
      case 'tool':
      case 'tool-start':
      case 'tool_start': {
        let tool = toolName(part)
        if (!tool) tool = toolName(event)
        let detail = toolDetail(part)
        if (!detail) detail = toolDetail(event)
        const status = asRecord(asRecord(part.state)?.status)?.status ?? asRecord(part.state)?.status
        const statusText = typeof status === 'string' ? status : ''
        const failed = ['error', 'failed'].includes(statusText)
        const completed = ['completed', 'done', 'success', 'error', 'failed'].includes(
          statusText,
        )
        const state: NodeStep['state'] = failed ? 'failed' : completed ? 'done' : 'active'
        const index = this.pushTool(tool, detail, toolId(event), state)
        if (completed) {
          const output = valueText(asRecord(part.state)?.output)
          this.complete(index, state, output)
        }
        return true
      }
      case 'tool_result':
      case 'tool-result': {
        let summary = valueText(event.output)
        if (!summary) summary = valueText(part.output)
        this.completeTool(toolId(event), 'done', summary)
        return true
      }
      case 'text': {
        const text = replyText(part) || replyText(event)
        if (!text) return false
        this.textStep(text, ['输出', 'Output'])
        return true
      }
      case 'error': {
        const record = asRecord(event.error)
        const summary =
          (typeof record?.message === 'string' ? record.message : '') ||
          (typeof event.message === 'string' ? event.message : '')
        if (summary) this.finalTextValue = clip(summary, FINAL_TEXT_LIMIT, 'both')
        const active = this.stepsList
          .map((step, index) => (step.state === 'active' ? index : -1))
          .filter((index) => index >= 0)
          .pop()
        if (active !== undefined) {
          this.complete(active, 'failed', summary)
        } else {
          const index = this.textStep(summary, ['引擎失败', 'Engine failed'])
          const step = this.stepsList[index]
          if (step) step.state = 'failed'
        }
        return true
      }
      case 'final':
      case 'done':
      case 'result': {
        const text = replyText(event) || replyText(part) || replyText(event.message)
        this.textStep(text, ['最终结果', 'Final result'])
        return true
      }
      default: {
        if (partType === 'tool') return this.applyOpenCode('tool', event)
        if (partType === 'text') return this.applyOpenCode('text', event)
        return false
      }
    }
  }
}
