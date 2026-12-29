#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const args = process.argv.slice(2)
const traceFile = process.env.RELAY_FAKE_PI_TRACE_FILE
const appendTrace = (entry) => {
  if (!traceFile) return
  try {
    fs.appendFileSync(traceFile, `${JSON.stringify(entry)}\n`, 'utf8')
  } catch { /* best effort */ }
}
if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write('1.7.0-fake\n')
  process.exit(0)
}
if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write([
    'pi - fake PI fixture',
    '--mode <text|json|rpc>',
    '--tools <list>',
    '--session-id <id>',
    '--no-session',
    '--no-tools',
    '--no-extensions',
    '--no-mcp',
    '--no-skills',
    '--no-context-files',
    '--no-prompt-templates',
    '--provider <name>',
    '--model <id>',
    '--thinking <level>',
    '--approve',
    '-p, --print',
    '',
  ].join('\n'))
  process.exit(0)
}

const modeIdx = args.indexOf('--mode')
if (modeIdx >= 0 && args[modeIdx + 1] === 'rpc') {
  const sessionArgIdx = args.indexOf('--session-id')
  const rpcSessionId = sessionArgIdx >= 0 && args[sessionArgIdx + 1]
    ? args[sessionArgIdx + 1]
    : `pi-rpc-${Date.now()}`
  const noSession = args.includes('--no-session')
  const noTools = args.includes('--no-tools')
  const readOnly = (() => {
    const toolIdx = args.indexOf('--tools')
    const list = toolIdx >= 0 ? args[toolIdx + 1] ?? '' : ''
    return list.length > 0 && !/(^|,)(write|edit|bash)(,|$)/.test(list)
  })()
  const sessionFile = path.join(os.tmpdir(), 'relay-v5-fake-pi-sessions', `${rpcSessionId}.json`)
  const loadSession = () => {
    if (noSession) return []
    try { return JSON.parse(fs.readFileSync(sessionFile, 'utf8')) } catch { return [] }
  }
  const saveSession = (items) => {
    if (noSession) return
    try {
      fs.mkdirSync(path.dirname(sessionFile), { recursive: true })
      fs.writeFileSync(sessionFile, JSON.stringify(items), 'utf8')
    } catch { /* best effort */ }
  }
  const rpcEmit = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`)
  let streaming = false
  let lastPrompt = ''
  let steered = false
  let settleTimer
  let steerTimer
  const timers = new Set()
  const later = (fn, ms) => {
    const timer = setTimeout(() => { timers.delete(timer); fn() }, ms)
    timer.unref?.()
    timers.add(timer)
    return timer
  }
  const settle = (aborted = false) => {
    if (!streaming) return
    streaming = false
    if (settleTimer) clearTimeout(settleTimer)
    if (steerTimer) clearTimeout(steerTimer)
    rpcEmit({ type: 'agent_end', willRetry: false, aborted })
    rpcEmit({ type: 'agent_settled', aborted })
  }
  const startPrompt = (message) => {
    lastPrompt = message
    appendTrace({ args, prompt: message, noTools, at: new Date().toISOString() })
    const currentInstruction = message.match(/步骤说明：([^\n]+)/)?.[1] ?? message
    steered = false
    streaming = true
    const prior = loadSession()
    const resumed = prior.length > 0
    rpcEmit({ type: 'session', version: 3, id: rpcSessionId, cwd: process.cwd(), resumed })
    rpcEmit({ type: 'agent_start' })
    if (!noTools) {
      const readCallId = `call-read-${Date.now()}`
      rpcEmit({
        type: 'tool_execution_start',
        toolCallId: readCallId,
        toolName: 'read',
        args: { path: 'src/orders.ts' },
      })
      rpcEmit({
        type: 'tool_execution_end',
        toolCallId: readCallId,
        toolName: 'read',
        result: { content: [{ type: 'text', text: 'export function createOrder() { /* fake */ }' }] },
        isError: false,
      })
    }
    const sessionNote = resumed ? ' native-resumed' : ' fresh'
    const writeMode = !noTools && message.startsWith('## Matrix Agent V5 · 已授权执行步骤')
    if (writeMode) {
      if (!currentInstruction.includes('V5_NOOP')) {
        rpcEmit({
          type: 'tool_execution_start',
          toolCallId: `call-edit-${Date.now()}`,
          toolName: 'edit',
          args: { path: 'v5-change.txt' },
        })
        try {
          fs.writeFileSync(
            path.join(process.cwd(), 'v5-change.txt'),
            `V5 authorized change\nAttempt: ${Date.now()}-${process.pid}\nGoal: ${message.split('\n').slice(-1)[0]}\n`,
            'utf8',
          )
        } catch { /* best effort */ }
        rpcEmit({
          type: 'tool_execution_end',
          toolCallId: `call-edit-${Date.now()}`,
          toolName: 'edit',
          result: { content: [{ type: 'text', text: 'Edited v5-change.txt' }] },
          isError: false,
        })
      }
      rpcEmit({
        type: 'tool_execution_start',
        toolCallId: `call-test-${Date.now()}`,
        toolName: 'bash',
        args: { command: 'npm test' },
      })
      rpcEmit({
        type: 'tool_execution_end',
        toolCallId: `call-test-${Date.now()}`,
        toolName: 'bash',
        result: { content: [{ type: 'text', text: 'Tests  2 passed (2)\n' }] },
        isError: false,
      })
    }
    if (!noTools && !writeMode && message.includes('V5_READONLY_WRITE')) {
      const violationFile = 'v5-readonly-write.txt'
      const violationCallId = `call-readonly-write-${Date.now()}`
      rpcEmit({
        type: 'tool_execution_start',
        toolCallId: violationCallId,
        toolName: 'edit',
        args: { path: violationFile },
      })
      try {
        fs.writeFileSync(
          path.join(process.cwd(), violationFile),
          `V5 read-only violation\n${message.split('\n')[0]}\n`,
          'utf8',
        )
      } catch { /* best effort */ }
      rpcEmit({
        type: 'tool_execution_end',
        toolCallId: violationCallId,
        toolName: 'edit',
        result: { content: [{ type: 'text', text: `Wrote ${violationFile}` }] },
        isError: false,
      })
    }
    if (currentInstruction.includes('V5_FAIL_ONCE')) {
      const failOnceMarker = `${traceFile || path.join(os.tmpdir(), 'relay-fake-pi')}.fail-once`
      if (!fs.existsSync(failOnceMarker)) {
        try { fs.writeFileSync(failOnceMarker, '1', 'utf8') } catch { /* best effort */ }
        settle(true)
        return
      }
    }
    if (currentInstruction.includes('V5_FAIL') && !currentInstruction.includes('V5_FAIL_ONCE')) {
      settle(true)
      return
    }
    if (message.includes('只读调查与方案回合') && currentInstruction.includes('V5_SLEEP_ONCE')) {
      const sleepOnceMarker = `${traceFile || path.join(os.tmpdir(), 'relay-fake-pi')}.sleep-once`
      if (!fs.existsSync(sleepOnceMarker)) {
        try { fs.writeFileSync(sleepOnceMarker, '1', 'utf8') } catch { /* best effort */ }
        rpcEmit({
          type: 'message_update',
          assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '正在准备方案…' },
        })
        return
      }
    }
    if (
      (currentInstruction.includes('V5_SLEEP') || currentInstruction.includes('MODE:SLEEP')) &&
      !currentInstruction.includes('V5_SLEEP_ONCE')
    ) {
      rpcEmit({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '正在只读调查仓库…' },
      })
      return
    }
    const slowMatch = currentInstruction.match(/V5_SLOW_(\d+)/)
    if (slowMatch) {
      rpcEmit({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '正在处理…' },
      })
      settleTimer = later(() => finishPrompt(message, sessionNote), Number(slowMatch[1]))
      return
    }
    if (message.includes('V5_STEER')) {
      rpcEmit({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '正在只读调查仓库…' },
      })
      settleTimer = later(() => finishPrompt(message, sessionNote), 1500)
      return
    }
    settleTimer = later(() => finishPrompt(message, sessionNote), 30)
  }
  function finishPrompt(message, sessionNote) {
    if (!streaming) return
    const planBlock = (steps, summary = '三仓协作计划', contracts = []) =>
      `调查完成。\n\`\`\`json v5-plan\n${JSON.stringify({
        summary,
        steps,
        ...(contracts.length ? { contracts } : {}),
      })}\n\`\`\``
    const contractBlocks = (() => {
      const heading = message.search(/^## 跨仓契约\s*$/m)
      if (heading < 0) return []
      const rest = message.slice(heading)
      const nextHeading = rest.slice(2).search(/^## /m)
      const section = nextHeading >= 0 ? rest.slice(0, nextHeading + 2) : rest
      return section
        .split(/^### 契约\s+/m)
        .slice(1)
        .map((part) => {
          const role =
            part.match(/(?:role\s*[=:]\s*|（role=)(provider|consumer)/i)?.[1]?.toLowerCase() ?? ''
          const interfaceId = part.match(/^- interfaceId:\s*(.+)$/m)?.[1]?.trim() ?? ''
          const topic = part.match(/^- topic:\s*(.+)$/m)?.[1]?.trim() ?? ''
          const versionRaw = part.match(/^- version:\s*(\d+)\s*$/m)?.[1] ?? ''
          const checksum = part.match(/^- checksum:\s*([a-fA-F0-9]+)\s*$/m)?.[1]?.trim() ?? ''
          return {
            role,
            interfaceId,
            topic,
            version: Number(versionRaw),
            checksum,
          }
        })
        .filter(
          (contract) =>
            contract.interfaceId &&
            Number.isInteger(contract.version) &&
            contract.version > 0 &&
            contract.checksum,
        )
    })()
    const contractReport = (() => {
      if (!contractBlocks.length || message.includes('V5_CONTRACT_MISSING')) return ''
      const executionPrompt = message.startsWith('## Matrix Agent V5 · 已授权执行步骤')
      const readOnlyPrompt = message.startsWith('## Matrix Agent V5 · 已授权只读核对步骤')
      if (!executionPrompt && !readOnlyPrompt) return ''
      const role = executionPrompt ? 'provider' : 'consumer'
      const selected = contractBlocks.filter((contract) => !contract.role || contract.role === role)
      if (!selected.length) return ''
      const badRevision = message.includes('V5_CONTRACT_BAD_REVISION')
      const forcedFailure = message.includes('V5_CONTRACT_FAIL')
      const contracts = selected.map((contract) => ({
        interfaceId: contract.interfaceId,
        version: badRevision ? contract.version + 1 : contract.version,
        checksum: badRevision
          ? contract.checksum === '0'.repeat(64)
            ? '1'.repeat(64)
            : '0'.repeat(64)
          : contract.checksum,
        result:
          role === 'provider'
            ? forcedFailure
              ? 'failed'
              : 'delivered'
            : forcedFailure
              ? 'failed'
              : 'passed',
        evidence:
          role === 'provider'
            ? forcedFailure
              ? 'fake-pi: contract implementation did not pass verification'
              : 'fake-pi: modified v5-change.txt; npm test 2 passed'
            : forcedFailure
              ? 'fake-pi: checked implementation against contract and found mismatch'
              : 'fake-pi: verified src/orders.ts against delivered contract',
      }))
      const kind = role === 'provider' ? 'v5-contract-delivery' : 'v5-contract-verification'
      return `\n\`\`\`json ${kind}\n${JSON.stringify({ contracts })}\n\`\`\``
    })()
    const wantsPlan = message.includes('只读调查与方案回合')
    let summary = '只读调查完成：已读取仓库文件。'
    if (message.startsWith('## Matrix Agent V5 · 已签收交付只读追问')) {
      summary = '已签收交付只读追问：仅使用冻结交付证据。'
    } else if (noTools) {
      summary = '已直接回答概念问题，未读取仓库或调用工具。'
    } else if (message.startsWith('## Matrix Agent V5 · 已授权只读核对步骤')) {
      summary = '已完成只读核对并提交结论。'
    } else if (message.startsWith('## Matrix Agent V5 · 已授权执行步骤')) {
      summary = '已按授权计划完成修改并运行测试。'
    } else if (message.includes('V5_STEER') && steered) {
      summary = '已根据插话更新调查结论。'
    } else if (message.includes('V5_FILE_MARKER')) {
      summary = '调查结论：src/orders.ts 第 12 行 createOrder 缺少幂等校验。'
    } else if (wantsPlan && message.includes('V5_PLAN_INVALID_MISSING')) {
      summary = planBlock([
        {
          key: 'missing-deps',
          projectCode: 'WEB',
          access: 'write',
          title: '缺少依赖字段',
        },
      ])
    } else if (wantsPlan && message.includes('V5_PLAN_INVALID_CYCLE')) {
      summary = planBlock([
        {
          key: 'cycle-a',
          projectCode: 'WEB',
          access: 'write',
          dependsOn: ['cycle-b'],
          title: '循环 A',
        },
        {
          key: 'cycle-b',
          projectCode: 'WEB',
          access: 'write',
          dependsOn: ['cycle-a'],
          title: '循环 B',
        },
      ])
    } else if (wantsPlan && message.includes('V5_PLAN_PAY_READ')) {
      summary = planBlock(
        [
          {
            key: 'orders-update',
            projectCode: 'ORDERS',
            access: 'write',
            dependsOn: [],
            title: 'ORDERS 更新订单接口',
            description: '按修订契约更新订单接口',
            acceptance: ['订单接口可用'],
          },
          {
            key: 'pay-read',
            projectCode: 'PAY',
            access: 'read',
            dependsOn: [],
            title: 'PAY 只读核对',
            description: '只读核对订单接口契约',
            acceptance: ['只读核对完成'],
          },
        ],
        '三仓契约修订：ORDERS 更新并由 PAY 只读核对',
        [
          {
            topic: '订单接口契约',
            providerProjectCode: 'ORDERS',
            consumerProjectCode: 'PAY',
            providerStepKey: 'orders-update',
            consumerStepKey: 'pay-read',
            content: 'POST /orders returns orderId and idempotencyKey (v2).',
          },
        ],
      )
    } else if (wantsPlan && message.includes('V5_PLAN_SAME_REPO_TWO')) {
      summary = planBlock(
        [
          {
            key: 'web-first',
            projectCode: 'WEB',
            access: 'write',
            dependsOn: [],
            title: 'WEB 第一步',
            description: '独立实现 V5_SLOW_900',
            acceptance: ['第一步完成'],
          },
          {
            key: 'web-second',
            projectCode: 'WEB',
            access: 'write',
            dependsOn: [],
            title: 'WEB 第二步',
            description: '独立实现 V5_SLOW_150',
            acceptance: ['第二步完成'],
          },
        ],
        '同仓步骤串行计划',
      )
    } else if (wantsPlan && message.includes('V5_PLAN_THREE_FAIL_ORDERS')) {
      summary = planBlock(
        [
          {
            key: 'orders-write',
            projectCode: 'ORDERS',
            access: 'write',
            dependsOn: [],
            title: 'ORDERS 写契约（失败）',
            description: '实现订单接口 V5_FAIL',
            acceptance: ['订单接口可用'],
          },
          {
            key: 'web-write',
            projectCode: 'WEB',
            access: 'write',
            dependsOn: [],
            title: 'WEB 独立实现',
            description: '独立前端实现 V5_SLOW_350',
            acceptance: ['页面独立通过'],
          },
          {
            key: 'pay-read',
            projectCode: 'PAY',
            access: 'read',
            dependsOn: ['orders-write'],
            title: 'PAY 只读核对',
            description: '只读核对订单接口契约',
            acceptance: ['只读核对完成'],
          },
        ],
        '三仓失败隔离计划',
        [
          {
            topic: '订单接口契约',
            providerProjectCode: 'ORDERS',
            consumerProjectCode: 'PAY',
            providerStepKey: 'orders-write',
            consumerStepKey: 'pay-read',
            content: 'POST /orders returns orderId and idempotencyKey.',
          },
        ],
      )
    } else if (wantsPlan && message.includes('V5_PLAN_THREE')) {
      summary = planBlock(
        [
          {
            key: 'orders-write',
            projectCode: 'ORDERS',
            access: 'write',
            dependsOn: [],
            title: 'ORDERS 写契约',
            description: '实现订单接口 V5_SLOW_450',
            acceptance: ['订单接口可用'],
          },
          {
            key: 'web-write',
            projectCode: 'WEB',
            access: 'write',
            dependsOn: [],
            title: 'WEB 独立实现',
            description: '独立前端实现 V5_SLOW_450',
            acceptance: ['页面独立通过'],
          },
          {
            key: 'pay-read',
            projectCode: 'PAY',
            access: 'read',
            dependsOn: ['orders-write'],
            title: 'PAY 只读核对',
            description: '只读核对订单接口契约',
            acceptance: ['只读核对完成'],
          },
        ],
        '三仓并行计划',
        [
          {
            topic: '订单接口契约',
            providerProjectCode: 'ORDERS',
            consumerProjectCode: 'PAY',
            providerStepKey: 'orders-write',
            consumerStepKey: 'pay-read',
            content: 'POST /orders returns orderId and idempotencyKey.',
          },
        ],
      )
    } else if (wantsPlan && message.includes('V5_PLAN_EXEC_SLOW')) {
      summary = planBlock(
        [
          {
            key: 'slow-write',
            projectCode: 'WEB',
            access: 'write',
            dependsOn: [],
            title: '慢速写入步骤',
            description: '执行慢速写入 V5_SLEEP',
            acceptance: ['相关测试通过'],
          },
        ],
        '慢速写入计划',
      )
    } else if (wantsPlan && message.includes('V5_PLAN_NOOP')) {
      summary = planBlock(
        [
          {
            key: 'noop-step',
            projectCode: 'WEB',
            access: 'write',
            dependsOn: [],
            title: '无变更写入步骤',
            description: '授权后执行 V5_NOOP，不修改任何文件。',
            acceptance: ['必须产生可验收的提交差异'],
          },
        ],
        '授权写入无变更回归',
      )
    } else if (wantsPlan && message.includes('V5_PLAN_READ_RETRY')) {
      summary = planBlock(
        [
          {
            key: 'read-retry',
            projectCode: 'WEB',
            access: 'read',
            dependsOn: [],
            title: 'Read-only retry step',
            description: 'Read-only check V5_FAIL_ONCE',
            acceptance: ['Read-only check completed'],
          },
        ],
        'Read-only retry plan',
      )
    } else if (wantsPlan && message.includes('V5_PLAN_MARKER')) {
      summary = planBlock(
        [
          {
            key: 'fix-create-order',
            projectCode: 'WEB',
            access: 'write',
            dependsOn: [],
            title: '为 createOrder 增加幂等校验',
            description: '在 src/orders.ts 的 createOrder 中校验幂等键并补充测试。',
            acceptance: ['重复提交返回同一订单', '相关测试通过'],
          },
        ],
        '修复订单创建缺少幂等校验的问题',
      )
    }
    const text = `${summary}${contractReport}${sessionNote}`
    const entries = loadSession()
    entries.push({ role: 'user', text: message, at: new Date().toISOString() })
    entries.push({ role: 'assistant', text, at: new Date().toISOString() })
    saveSession(entries)
    if (message.includes('V5_OUTBOX_MARKER')) {
      const marker = message.match(/RELAY_OUTBOX_JSON:\s*([A-Za-z0-9+/=]+)/)
      if (marker) {
        try {
          fs.mkdirSync(path.join(process.cwd(), '.relay'), { recursive: true })
          fs.writeFileSync(path.join(process.cwd(), '.relay', 'outbox.json'), Buffer.from(marker[1], 'base64').toString('utf8'), 'utf8')
        } catch { /* best effort */ }
      }
    }
    rpcEmit({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text },
    })
    rpcEmit({
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    })
    streaming = false
    rpcEmit({ type: 'agent_end', willRetry: false, aborted: false })
    rpcEmit({ type: 'agent_settled', aborted: false })
  }
  const sendResponse = (id, command, success, extra = {}) => {
    rpcEmit({ ...(id === undefined ? {} : { id }), type: 'response', command, success, ...extra })
  }
  const handle = (record) => {
    const id = record.id
    const command = record.type
    if (command === 'get_state') {
      sendResponse(id, 'get_state', true, {
        data: { isStreaming: streaming, sessionId: rpcSessionId, pendingMessageCount: 0, messageCount: loadSession().length },
      })
      return
    }
    if (command === 'prompt') {
      if (streaming && !record.streamingBehavior) {
        sendResponse(id, 'prompt', false, { error: 'Agent is streaming; specify streamingBehavior.' })
        return
      }
      const disposition = streaming ? 'queued' : 'started'
      sendResponse(id, 'prompt', true, { data: { disposition } })
      const message = String(record.message ?? '')
      if (streaming) return
      startPrompt(message)
      return
    }
    if (command === 'steer') {
      const message = String(record.message ?? '')
      if (message.includes('V5_STEER_REJECT')) {
        sendResponse(id, 'steer', false, { error: 'Steering rejected by fake fixture.' })
        return
      }
      if (message.includes('V5_STEER_DROP')) {
        // Simulate the engine dying after handoff before any response arrives.
        process.exit(9)
        return
      }
      const emitSteerAdoption = () => {
        steered = true
        rpcEmit({ type: 'queue_update', steering: [], followUp: [] })
        rpcEmit({
          type: 'message_start',
          message: { role: 'user', content: [{ type: 'text', text: message }] },
        })
        rpcEmit({
          type: 'message_end',
          message: { role: 'user', content: [{ type: 'text', text: message }] },
        })
      }
      if (message.includes('V5_STEER_FAST_ADOPT')) {
        rpcEmit({ type: 'queue_update', steering: [message], followUp: [] })
        emitSteerAdoption()
        sendResponse(id, 'steer', true, { data: { disposition: 'queued' } })
        return
      }
      rpcEmit({ type: 'queue_update', steering: [message], followUp: [] })
      sendResponse(id, 'steer', true, { data: { disposition: 'queued' } })
      if (streaming) {
        steerTimer = later(() => {
          if (!streaming) return
          if (message.includes('V5_STEER_UNRELATED')) {
            rpcEmit({ type: 'queue_update', steering: [], followUp: [] })
            rpcEmit({
              type: 'tool_execution_start',
              toolCallId: `call-steer-unrelated-${Date.now()}`,
              toolName: 'read',
              args: { path: 'src/orders.ts' },
            })
            rpcEmit({
              type: 'message_update',
              assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '原工具仍在输出，并不代表已采用插话。' },
            })
            return
          }
          emitSteerAdoption()
          rpcEmit({
            type: 'tool_execution_start',
            toolCallId: `call-steer-${Date.now()}`,
            toolName: 'read',
            args: { path: 'src/orders.ts', steer: message },
          })
          rpcEmit({
            type: 'message_update',
            assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: `已收到插话：${message}` },
          })
          if (lastPrompt.includes('V5_SETTLE_ON_STEER')) settleTimer = later(() => finishPrompt(lastPrompt, loadSession().length ? ' native-resumed' : ' fresh'), 80)
        }, 40)
      }
      return
    }
    if (command === 'follow_up') {
      sendResponse(id, 'follow_up', true, { data: { disposition: 'queued' } })
      const message = String(record.message ?? '')
      if (streaming) {
        later(() => {
          if (!streaming) return
          rpcEmit({
            type: 'message_update',
            assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: `后续指令：${message}` },
          })
        }, 40)
      } else {
        startPrompt(message)
      }
      return
    }
    if (command === 'abort') {
      settle(true)
      sendResponse(id, 'abort', true)
      later(() => process.exit(0), 20)
      return
    }
    if (command === 'clear_queue') {
      sendResponse(id, 'clear_queue', true, { data: { steering: [], followUp: [] } })
      return
    }
    sendResponse(id, command, false, { error: `Unknown RPC command: ${String(command)}` })
  }
  const decoder = new (await import('node:readline')).createInterface({ input: process.stdin, crlfDelay: Infinity })
  decoder.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    try { handle(JSON.parse(trimmed)) } catch { /* ignore malformed for fake */ }
  })
  decoder.on('close', () => {
    for (const timer of timers) clearTimeout(timer)
    process.exit(0)
  })
  await new Promise(() => {})
}

const promptArg = args.find((arg) => arg.startsWith('@'))
let prompt = ''
if (promptArg) {
  prompt = fs.readFileSync(promptArg.slice(1), 'utf8')
} else {
  prompt = args.at(-1) ?? ''
}

const sessionIdx = args.indexOf('--session-id')
const sessionId = sessionIdx >= 0 && args[sessionIdx + 1] ? args[sessionIdx + 1] : 'pi-sess-fake'

function emit(obj, crlf = false) {
  process.stdout.write(`${JSON.stringify(obj)}${crlf ? '\r\n' : '\n'}`)
}
appendTrace({ args, prompt, mode: 'cli', at: new Date().toISOString() })

emit({ type: 'session', version: 3, id: sessionId, cwd: process.cwd() }, true)

if (prompt.startsWith('MatrixRelay PM/1 ')) {
  const kind = prompt.split('\n')[0].split(' ').at(-1)
  const data = JSON.parse(prompt.split('\n').at(-1))
  if (data.goal.includes('PM_SLOW')) await new Promise(resolve => setTimeout(resolve, 30000))
  const result = kind === 'space' ? {
    summary: `空间问题「${data.question}」：${data.facts.map(fact => fact.missionName).join('、')}`,
    evidenceSeqs: data.question === 'PM_INVALID_REF' ? [99999999] : data.facts.slice(0, 4).map(fact => fact.seq),
  } : kind === 'route' ? {
    summary: '根据目标只调查相关项目，暂不修改代码。',
    candidates: data.goal.includes('PM_EMPTY') ? [] : data.projects.filter(project => project.code !== 'IDLE')
      .map(project => ({
        projectCode: data.goal.includes('PM_UNKNOWN') ? 'UNKNOWN' : project.code,
        focus: data.goal.includes(`V5_FLAKY_${project.code}`)
          ? `核实 ${project.code} 的现状和接口约束 V5_FAIL_ONCE`
          : `核实 ${project.code} 的现状和接口约束`,
      })),
    ...(data.phase === undefined
      ? {
          excluded: data.projects.filter(project => project.code === 'IDLE')
            .map(project => ({ projectCode: project.code, reason: '本轮任务不涉及该仓库，暂不纳入只读调查。' })),
        }
      : {}),
  } : {
    summary: kind === 'ask' ? `关于「${data.question}」：当前阶段 ${data.phase}，没有追加任务。`
      : `阶段汇报：${data.phase}，任务状态 ${data.status}，交付状态 ${data.delivery}。`,
    evidenceSeqs: [data.question === 'PM_INVALID_REF' ? 99999999 : data.facts.at(-1)?.seq],
    recommendations: data.decisions?.map(item => ({ id: item.id, advice: '建议保留现有约束，待确认后再继续。' })),
  }
  const text = data.goal.includes('PM_INVALID_JSON') ? 'invalid' : JSON.stringify(result)
  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } })
  emit({ type: 'agent_settled', aborted: false })
  process.exit(0)
}

if (prompt.includes("RELAY's default collaboration coordinator")) {
  const decisionPath = prompt.match(/write exactly one JSON object to this file:\s*\r?\n(.+)/i)?.[1]?.trim()
  const phase = /Decision phase: dispatch/i.test(prompt)
    ? 'dispatch'
    : /Decision phase: analysis/i.test(prompt)
      ? 'analysis'
      : 'completion'
  let decision =
    phase === 'dispatch' ? 'allow' : phase === 'analysis' ? 'dispatch' : 'approve'
  if (prompt.includes('COORDINATOR_BLOCK')) decision = 'block'
  if (prompt.includes('COORDINATOR_REWORK')) decision = 'rework'
  const reason = `Fake coordinator ${decision}`
  const guidance = 'Continue with the next planned action.'
  const candidates =
    phase === 'analysis'
      ? [
          { project: 'WEB', focus: 'Frontend checkout surface' },
          { project: 'API', focus: 'Checkout endpoints' },
        ]
      : undefined
  if (decisionPath) {
    try {
      fs.writeFileSync(
        decisionPath,
        JSON.stringify({ decision, reason, guidance, ...(candidates ? { candidates } : {}) }, null, 2),
        'utf8',
      )
    } catch {
      // Ignore a missing directory in the fake; stdout fallback still works.
    }
  }
  emit({
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'text',
          text: JSON.stringify({ decision, reason, guidance, ...(candidates ? { candidates } : {}) }),
        },
      ],
    },
  })
  emit({ type: 'agent_settled', aborted: false })
  process.exit(0)
}

if (prompt.includes('## Collaborative verification round')) {
  const verifyProject =
    prompt.match(/Your repository:\s*([A-Z0-9_-]+)/i)?.[1]?.toUpperCase() ?? 'FAKE'
  const verifyFailed =
    prompt.includes('VERIFY_FAIL_API') && verifyProject.includes('API')
  fs.mkdirSync(path.join(process.cwd(), '.relay'), { recursive: true })
  fs.writeFileSync(
    path.join(process.cwd(), '.relay', 'outbox.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        status: 'completed',
        verification: {
          passed: !verifyFailed,
          summary: verifyFailed
            ? 'Repository regression suite failed.'
            : 'Repository and interface checks passed.',
          checks: [
            {
              label: 'tests',
              state: verifyFailed ? 'failed' : 'passed',
              detail: verifyFailed ? '1 failed / 2 passed' : '3 passed / 0 failed',
            },
            {
              label: 'interface contract',
              state: 'passed',
              detail: 'contract matches',
            },
          ],
        },
      },
      null,
      2,
    ),
    'utf8',
  )
  emit({ type: 'agent_start' })
  emit({
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'text',
          text: verifyFailed ? 'Verification failed.' : 'Verification passed.',
        },
      ],
    },
  })
  emit({ type: 'agent_end', willRetry: false })
  emit({ type: 'agent_settled', aborted: false })
  process.exit(0)
}

if (prompt.includes('MODE:SLEEP_ANALYSIS')) {
  emit({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'text_delta',
      contentIndex: 0,
      delta: 'Waiting on long-running analysis',
    },
  })
  process.stderr.write('fake-pi: sleeping during analysis until terminated\n')
  const timer = setInterval(() => {}, 1000)
  process.on('SIGTERM', () => {
    clearInterval(timer)
    process.stderr.write('fake-pi: received SIGTERM\n')
    process.exit(143)
  })
} else if (prompt.includes('## Plan alignment round')) {
  const planVersion = Number(prompt.match(/Plan: v(\d+)/)?.[1] ?? 1)
  const revise = prompt.includes('PLAN_REVISE') && planVersion === 1
  fs.mkdirSync(path.join(process.cwd(), '.relay'), { recursive: true })
  fs.writeFileSync(
    path.join(process.cwd(), '.relay', 'outbox.json'),
    JSON.stringify(
      revise
        ? {
            schemaVersion: 1,
            status: 'completed',
            planAck: {
              state: 'changes_requested',
              note: 'Split the step into a contract change and a UI change.',
              steps: [
                {
                  title: 'Revised step after alignment',
                  description: 'Revised scope from the alignment round.',
                  dependsOn: [],
                  acceptance: ['Tests pass', 'Contract updated'],
                },
              ],
            },
          }
        : {
            schemaVersion: 1,
            status: 'completed',
            planAck: { state: 'accepted', note: 'Plan is workable.' },
          },
      null,
      2,
    ),
    'utf8',
  )
  emit({ type: 'agent_start' })
  emit({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Accepted the plan.' }] },
  })
  emit({ type: 'agent_end', willRetry: false })
  emit({ type: 'agent_settled', aborted: false })
  process.exit(0)
}

if (prompt.includes('## Repository analysis round')) {
  const projectCode =
    prompt.match(/Your repository:\s*([A-Z0-9_-]+)/i)?.[1]?.toUpperCase() ?? 'FAKE'
  const involved = !projectCode.includes('SKIP')
  const interfaces = projectCode.includes('WEB')
    ? [
        {
          project: 'API',
          topic: 'checkout-api',
          expectation: 'Provide POST /checkout',
          direction: 'consumes',
          contract: 'POST /checkout { cartId } -> { orderId }',
          version: 1,
        },
      ]
    : projectCode.includes('API')
      ? [
          {
            project: 'WEB',
            topic: 'checkout-api',
            expectation: 'Send the cart payload',
            direction: 'provides',
            contract: 'POST /checkout { cartId } -> { orderId }',
            version: 1,
          },
        ]
      : []
  fs.mkdirSync(path.join(process.cwd(), '.relay'), { recursive: true })
  fs.writeFileSync(
    path.join(process.cwd(), '.relay', 'outbox.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        status: 'completed',
        summary: involved
          ? `${projectCode} is involved in the checkout task.`
          : `${projectCode} is not involved in the checkout task.`,
        analysis: {
          involved,
          confidence: 'high',
          summary: involved
            ? `${projectCode} owns part of the checkout flow.`
            : `${projectCode} has no checkout surface.`,
          scope: involved ? [`Implement the ${projectCode} side of checkout`] : [],
          steps: involved
            ? [
                {
                  title: `Implement ${projectCode} checkout slice`,
                  description: `Deliver the ${projectCode} part of the checkout task.`,
                  dependsOn:
                    prompt.includes('STEP_SEQUENCE') && !projectCode.includes('API')
                      ? ['API']
                      : [],
                  acceptance: ['Tests pass', 'Interface contract aligned'],
                },
              ]
            : [],
          interfaces,
          relations: involved
            ? projectCode.includes('WEB')
              ? [
                  {
                    project: 'API',
                    type: 'depends_on',
                    topic: 'checkout-api',
                    detail: 'WEB consumes the checkout API owned by API.',
                    confidence: 0.9,
                  },
                ]
              : [
                  {
                    project: 'WEB',
                    type: 'supervises',
                    topic: 'checkout flow',
                    detail: 'API owns the contract WEB consumes.',
                    confidence: 0.8,
                  },
                ]
            : [],
          questions: [],
          risks: [],
        },
      },
      null,
      2,
    ),
    'utf8',
  )
  emit({ type: 'agent_start' })
  emit({
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: `Analyzed ${projectCode} involvement.` }],
    },
  })
  emit({ type: 'agent_end', willRetry: false })
  emit({ type: 'agent_settled', aborted: false })
  process.exit(0)
}

if (prompt.includes('MODE:SLEEP')) {
  emit({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'text_delta',
      contentIndex: 0,
      delta: 'Waiting on long-running task',
    },
  })
  process.stderr.write('fake-pi: sleeping until terminated\n')
  const timer = setInterval(() => {}, 1000)
  process.on('SIGTERM', () => {
    clearInterval(timer)
    process.stderr.write('fake-pi: received SIGTERM\n')
    process.exit(143)
  })
} else if (prompt.includes('MODE:FAIL')) {
  process.stderr.write('fake-pi: fatal simulated error\n')
  emit({ type: 'error', message: 'Simulated PI failure' })
  process.exit(1)
} else if (prompt.includes('MODE:ABORTED')) {
  emit({ type: 'agent_settled', aborted: true })
  process.exit(0)
} else if (prompt.includes('MODE:NOOP')) {
  emit({ type: 'agent_start' })
  emit({ type: 'agent_end', willRetry: false })
  emit({ type: 'agent_settled', aborted: false })
  process.exit(0)
} else {
  const targetFile = path.join(process.cwd(), 'pi-change.txt')
  fs.writeFileSync(targetFile, `Updated by fake-pi\nPrompt: ${prompt.trim()}\n`, 'utf8')
  if (prompt.includes('MODE:CONTRACT_CHANGE')) {
    const contractDir = path.join(process.cwd(), 'contracts')
    fs.mkdirSync(contractDir, { recursive: true })
    fs.writeFileSync(
      path.join(contractDir, 'checkout-api.yaml'),
      'openapi: 3.0.0\ninfo:\n  title: Changed contract\n  version: 1.1.0\n',
      'utf8',
    )
  }
  const outboxMarker = prompt.match(/RELAY_OUTBOX_JSON:\s*([A-Za-z0-9+/=]+)/)
  if (outboxMarker) {
    fs.mkdirSync(path.join(process.cwd(), '.relay'), { recursive: true })
    fs.writeFileSync(
      path.join(process.cwd(), '.relay', 'outbox.json'),
      Buffer.from(outboxMarker[1], 'base64').toString('utf8'),
      'utf8',
    )
  } else if (prompt.includes('Acceptance criteria (report each result in outbox.selfCheck):')) {
    const block = prompt.split('Acceptance criteria (report each result in outbox.selfCheck):')[1] ?? ''
    const criteria = []
    for (const line of block.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) {
        if (criteria.length) break
        continue
      }
      if (!trimmed.startsWith('- ')) break
      criteria.push(trimmed.slice(2))
    }
    const failSelfCheck = prompt.includes('MODE:SELFCHECK_FAIL')
    fs.mkdirSync(path.join(process.cwd(), '.relay'), { recursive: true })
    fs.writeFileSync(
      path.join(process.cwd(), '.relay', 'outbox.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          status: 'completed',
          summary: 'Step completed by fake PI.',
          selfCheck: criteria.map((label, index) => ({
            label,
            state: failSelfCheck && index === 0 ? 'failed' : 'passed',
            detail: failSelfCheck && index === 0 ? 'Self-check failed.' : 'Verified by fake PI.',
          })),
        },
        null,
        2,
      ),
      'utf8',
    )
  }
  emit({
    type: 'agent_start',
  })
  emit({
    type: 'tool_execution_start',
    toolCallId: 'call-edit-1',
    toolName: 'edit',
    args: { path: 'pi-change.txt' },
  }, true)
  if (prompt.includes('MODE:EXTERNAL_PUSH')) {
    emit({
      type: 'tool_execution_start',
      toolCallId: 'call-push-1',
      toolName: 'bash',
      args: { command: 'git push origin main' },
    })
  }
  emit({
    type: 'tool_execution_end',
    toolCallId: 'call-edit-1',
    toolName: 'edit',
    result: { content: [{ type: 'text', text: 'Edited pi-change.txt' }] },
    isError: false,
  })
  if (!prompt.includes('MODE:NO_TESTS')) {
    emit({
      type: 'tool_execution_start',
      toolCallId: 'call-bash-1',
      toolName: 'bash',
      args: { command: 'npm test' },
    })
    emit({
      type: 'tool_execution_end',
      toolCallId: 'call-bash-1',
      toolName: 'bash',
      result: {
        content: [
          {
            type: 'text',
            text: prompt.includes('MODE:TEST_FAIL')
              ? 'FAIL src/example.test.ts\n  ✓ adds tax\n  ✗ handles zero\nTests  1 failed | 2 passed (3)\n'
              : 'PASS src/example.test.ts\n  ✓ adds tax\n  ✓ handles zero\n  ✓ rounds cents\nTests  3 passed (3)\n',
          },
        ],
      },
      isError: false,
    })
  }
  emit({
    type: 'message_update',
    usage: { input: 120, output: 45, totalTokens: 165 },
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Completed fake PI run.' },
  })
  emit({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Completed fake PI run.' }] },
  })
  emit({ type: 'agent_end', willRetry: false })
  emit({ type: 'agent_settled', aborted: false })
  process.exit(0)
}
