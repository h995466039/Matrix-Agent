#!/usr/bin/env node
// Deterministic fake OpenCode CLI used by tests/e2e/studio-session-tools.mjs.
// It reads an `E2E_PLAN:[...]` JSON line from stdin, forwards each step to the
// real Matrix Studio MCP bridge gateway endpoint injected by the adapter, and
// emits OpenCode-compatible JSONL events with real tool results.
import fs from 'node:fs'

const endpoint = (process.env.MATRIX_STUDIO_TOOL_ENDPOINT ?? '').trim().replace(/\/+$/, '')
const sessionID = `ses_fake_${process.pid}`
const trace = process.env.E2E_FAKE_OPENCODE_TRACE

function emit(event) {
  process.stdout.write(`${JSON.stringify({ timestamp: Date.now(), sessionID, ...event })}\n`)
  if (trace) {
    try {
      fs.appendFileSync(trace, `${JSON.stringify({ event: event.type, tool: event.part?.tool })}\n`)
    } catch {
      // Tracing is best-effort test instrumentation only.
    }
  }
}

function readPlan(text) {
  // History is prepended to the prompt; always execute the current (last) plan.
  const line = text
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith('E2E_PLAN:'))
    .pop()
  if (!line) return []
  try {
    const parsed = JSON.parse(line.slice('E2E_PLAN:'.length))
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function resolvePreviousValue(raw, previous) {
  if (typeof raw === 'string') {
    const exact = /^\{\{prev\.([A-Za-z0-9_]+)\}\}$/.exec(raw)
    if (exact) {
      const value = previous?.[exact[1]]
      return value === undefined || value === null ? '' : value
    }
    return raw.replace(/\{\{prev\.([A-Za-z0-9_]+)\}\}/g, (_match, key) => {
      const value = previous?.[key]
      return value === undefined || value === null ? '' : String(value)
    })
  }
  if (Array.isArray(raw)) return raw.map((entry) => resolvePreviousValue(entry, previous))
  if (raw && typeof raw === 'object') {
    return Object.fromEntries(
      Object.entries(raw).map(([key, value]) => [key, resolvePreviousValue(value, previous)]),
    )
  }
  return raw
}

let prompt = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  prompt += chunk
})
process.stdin.on('end', async () => {
  const plan = readPlan(prompt)
  emit({ type: 'step_start', part: { id: 'p-start', type: 'step-start' } })
  let toolsCount = -1
  if (endpoint) {
    try {
      const response = await fetch(`${endpoint}/tools`)
      const body = await response.json()
      toolsCount = Array.isArray(body.tools) ? body.tools.length : -2
    } catch {
      toolsCount = -3
    }
  }
  if (plan.length > 0) {
    emit({
      type: 'text',
      part: { id: 'p-narration', type: 'text', text: '正在执行 E2E 工具调用。' },
    })
  }
  const results = []
  let previousResult = null
  for (const [index, rawStep] of plan.entries()) {
    const step = rawStep && typeof rawStep === 'object' ? rawStep : {}
    const name = typeof step.name === 'string' ? step.name : ''
    const rawArgs = step.arguments && typeof step.arguments === 'object' ? step.arguments : {}
    const args = resolvePreviousValue(rawArgs, previousResult)
    const tool = `studio_${name}`
    emit({
      type: 'tool_use',
      part: { id: `tool-${index}-start`, type: 'tool', tool, state: { status: 'running', input: args } },
    })
    let resultText = ''
    let isError = false
    if (!endpoint) {
      isError = true
      resultText = 'MATRIX_STUDIO_TOOL_ENDPOINT is missing'
    } else if (!name) {
      isError = true
      resultText = 'Missing tool name in E2E_PLAN step'
    } else {
      try {
        const response = await fetch(`${endpoint}/call`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name, arguments: args }),
        })
        if (!response.ok) {
          isError = true
          resultText = `Gateway HTTP ${response.status}`
        } else {
          const body = await response.json()
          resultText = Array.isArray(body.content)
            ? body.content.map((entry) => (typeof entry?.text === 'string' ? entry.text : '')).join('\n')
            : JSON.stringify(body)
          isError = body.isError === true
        }
      } catch {
        isError = true
        resultText = 'Gateway request failed'
      }
    }
    emit({
      type: 'tool_use',
      part: {
        id: `tool-${index}-done`,
        type: 'tool',
        tool,
        state: { status: 'completed', input: args, output: resultText },
      },
    })
    if (!isError) {
      try {
        const parsed = JSON.parse(resultText)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          previousResult = { ...(previousResult ?? {}), ...parsed }
        }
      } catch {
        // Keep the last structured result when this tool returned plain text.
      }
    }
    results.push({ name, isError, resultText })
    if (isError) break
  }
  emit({
    type: 'step_finish',
    part: {
      id: 'p-finish-tools',
      type: 'step-finish',
      reason: plan.length ? 'tool-calls' : 'stop',
      tokens: { input: 120, output: 30, cache: { read: 0, write: 0 } },
    },
  })
  emit({ type: 'step_start', part: { id: 'p-start-answer', type: 'step-start' } })
  const summary = results
    .map((entry) => `[${entry.name}] ${entry.isError ? 'ERROR' : 'OK'}: ${entry.resultText}`)
    .join('\n')
  const finalText = `E2E_DONE tools=${toolsCount}\n${summary.slice(0, 20000)}`
  emit({
    type: 'text',
    part: { id: 'p-final-answer', type: 'text', text: finalText },
  })
  emit({
    type: 'step_finish',
    part: {
      id: 'p-finish-answer',
      type: 'step-finish',
      reason: 'stop',
      tokens: { input: 180, output: 80, cache: { read: 64, write: 0 } },
    },
  })
})
