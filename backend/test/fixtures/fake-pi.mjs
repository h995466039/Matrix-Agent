#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write('1.7.0-fake\n')
  process.exit(0)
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

emit({ type: 'session', version: 3, id: sessionId, cwd: process.cwd() }, true)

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

if (prompt.includes('## Plan alignment round')) {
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
