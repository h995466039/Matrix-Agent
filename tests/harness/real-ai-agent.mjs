#!/usr/bin/env node
// Real-AI E2E adapter: speaks the Agent Session line protocol and forwards
// each user line to the real local OpenAI-compatible proxy (default
// http://127.0.0.1:3425/v1) and prints the real model reply.
import fs from 'node:fs'
import readline from 'node:readline'

const args = process.argv.slice(2)
if (args.includes('--version')) {
  process.stdout.write('real-ai-adapter 1.0.0\n')
  process.exit(0)
}
if (args.includes('--list-models')) {
  process.stdout.write('opencode-go/deepseek-v4.1-flash\n')
  process.exit(0)
}

const BASE_URL = (process.env.REAL_AI_PROXY_URL || 'http://127.0.0.1:3425/v1').replace(/\/+$/, '')
const MODEL = process.env.REAL_AI_MODEL || 'opencode-go/deepseek-v4.1-flash'
const LOG_FILE = process.env.REAL_AI_LOG_FILE || ''
const DUMP_DIR = process.env.REAL_AI_DUMP_DIR || ''
if (DUMP_DIR && process.env.MATRIX_AGENT_SESSION_ID) {
  try {
    fs.mkdirSync(DUMP_DIR, { recursive: true })
    fs.writeFileSync(
      `${DUMP_DIR}/${process.env.MATRIX_AGENT_SESSION_ID}.json`,
      JSON.stringify({
        sessionId: process.env.MATRIX_AGENT_SESSION_ID,
        token: process.env.MATRIX_AGENT_TOKEN ?? null,
        runId: process.env.MATRIX_COLLAB_RUN_ID ?? null,
        role: process.env.MATRIX_COLLAB_ROLE ?? null,
        taskId: process.env.MATRIX_COLLAB_TASK_ID ?? null,
        dispatchId: process.env.MATRIX_COLLAB_DISPATCH_ID ?? null,
      }),
      'utf8',
    )
  } catch {
    // best effort fixture dump
  }
}
const SYSTEM_PROMPT =
  'You are a concise assistant participating in an automated end-to-end verification. ' +
  'Follow explicit output-format instructions such as "Reply with exactly: <TOKEN>". ' +
  'When asked for an exact token, output only that token without quotes or explanation.'

function log(entry) {
  if (!LOG_FILE) return
  try {
    fs.appendFileSync(
      LOG_FILE,
      `${JSON.stringify({
        at: new Date().toISOString(),
        model: MODEL,
        hasRelayAuthToken: Boolean(process.env.RELAY_AUTH_TOKEN),
        hasOperatorToken: Boolean(process.env.OPERATOR_TOKEN),
        hasMatrixAgentToken: Boolean(process.env.MATRIX_AGENT_TOKEN),
        sessionId: process.env.MATRIX_AGENT_SESSION_ID ?? null,
        runId: process.env.MATRIX_COLLAB_RUN_ID ?? null,
        role: process.env.MATRIX_COLLAB_ROLE ?? null,
        ...entry,
      })}\n`,
      'utf8',
    )
  } catch {
    // fixture logging must not break the adapter
  }
}

async function handleLine(rawLine) {
  const line = String(rawLine).replace(/\r$/, '').trim()
  if (!line) return
  if (line === 'exit:0') process.exit(0)
  const started = Date.now()
  try {
    const response = await fetch(`${BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: line.slice(0, 12_000) },
        ],
        max_tokens: 512,
        stream: false,
      }),
      signal: AbortSignal.timeout(120_000),
    })
    const payload = await response.json().catch(() => null)
    const content = String(payload?.choices?.[0]?.message?.content ?? '').trim()
    const oneLine = content.replace(/\s+/g, ' ').trim().slice(0, 2000)
    log({
      ok: response.ok && oneLine.length > 0,
      status: response.status,
      durationMs: Date.now() - started,
      preview: oneLine.slice(0, 120),
    })
    process.stdout.write(`AI: ${oneLine || 'EMPTY_RESPONSE'}\n`)
  } catch (error) {
    log({ ok: false, error: String(error?.message ?? error).slice(0, 200), durationMs: Date.now() - started })
    process.stdout.write(`AI_ERROR: ${String(error?.message ?? error).slice(0, 160)}\n`)
  }
}

let chain = Promise.resolve()
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  chain = chain.then(() => handleLine(line))
})
rl.on('close', () => process.exit(0))
setInterval(() => {}, 60_000)
