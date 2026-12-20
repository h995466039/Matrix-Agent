#!/usr/bin/env node
import fs from 'node:fs'

const context = fs.existsSync('.relay/context.json') ? JSON.parse(fs.readFileSync('.relay/context.json', 'utf8')) : undefined
const goal = context?.mission?.brief ?? ''
const isCase = goal.includes('CASE_ESCALATE') || goal.includes('CASE_DIRECT')
const isRequest = context?.project?.code === 'WEB' && context?.turn?.kind === 'work'
const isReply = context?.turn?.kind === 'reply'
if (!isCase || (!isRequest && !isReply) || process.argv.includes('--version')) {
  await import('./fake-pi.mjs')
} else {
  const emit = event => process.stdout.write(`${JSON.stringify(event)}\n`)
  emit({ type: 'session', version: 3, id: `case-${context.turn.runId}`, cwd: process.cwd() })
  const messages = []
  const caseConfirm = []
  if (isRequest) {
    messages.push({ type: 'question', to: goal.includes('CASE_ESCALATE') ? 'MISSING' : 'API', topic: 'Checkout expiry',
      body: 'How long is checkout valid?', reason: 'Validate checkout expiry.', expectedResult: 'Minutes' })
  } else {
    for (const message of context.messages.filter(item => item.requiresReply)) {
      if (!message.caseId || message.reason !== 'Validate checkout expiry.' || message.expectedResult !== 'Minutes') {
        throw new Error('Missing collaboration case details')
      }
      messages.push({ to: message.from, type: 'answer', topic: 'Checkout expiry', body: '15 minutes', parentId: message.id })
    }
    for (const item of context.cases.filter(item => item.answer.includes('15 minutes'))) {
      caseConfirm.push({ caseId: item.caseId, resolution: 'Confirmed checkout lifetime of 15 minutes.', evidenceRefs: [`run:${context.turn.runId}:1`] })
    }
  }
  fs.writeFileSync('.relay/outbox.json', JSON.stringify({ schemaVersion: 1, status: 'completed', messages, caseConfirm }))
  emit({ type: 'agent_start' })
  emit({ type: 'tool_execution_start', toolCallId: 'test-checkout', toolName: 'bash', args: { command: 'npm test' } })
  emit({ type: 'tool_execution_end', toolCallId: 'test-checkout', toolName: 'bash', isError: false,
    result: { content: [{ type: 'text', text: 'Tests  3 passed (3)\n' }] } })
  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Checkout case update.' }] } })
  emit({ type: 'agent_end', willRetry: false })
  emit({ type: 'agent_settled', aborted: false })
}
