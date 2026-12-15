#!/usr/bin/env node
// Fake `DSH` CLI. The real DSH reads its prompt from stdin; this one does the
// same so the runner's stdin wiring is exercised.
import './watch-parent.mjs'
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)

if (args.includes('--version') || args.includes('-V')) {
  process.stdout.write('0.2.2-fake\n')
  process.exit(0)
}

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`)
}

const prompt = await readStdin()
const existingIdx = args.indexOf('--session-id')
const sessionId = existingIdx >= 0 && args[existingIdx + 1] ? args[existingIdx + 1] : 'session-dsh-fake-001'

emit({ type: 'session', sessionId })
emit({ type: 'status', message: 'Analyzing repository', turn: 1 })

if (prompt.includes('MODE:BAD_REASON')) {
  emit({ type: 'final', sessionId, reason: { kind: 'aborted' }, text: 'Aborted by policy' })
  process.exit(0)
} else if (prompt.includes('MODE:SLEEP')) {
  process.stderr.write('fake-dsh: sleeping\n')
  const timer = setInterval(() => {}, 1000)
  process.on('SIGTERM', () => {
    clearInterval(timer)
    process.exit(143)
  })
} else {
  fs.writeFileSync(path.join(process.cwd(), 'dsh-change.txt'), `DSH wrote: ${prompt.trim()}\n`, 'utf8')
  // E2E scenarios can ask the fake agent to materialise a realistic change
  // set. The JSON is base64-encoded so it survives stdin/argument quoting.
  const filesMarker = prompt.match(/RELAY_E2E_FILES_JSON:\s*([A-Za-z0-9+/=]+)/)
  if (filesMarker) {
    const files = JSON.parse(
      Buffer.from(filesMarker[1], 'base64').toString('utf8'),
    )
    const cwd = path.resolve(process.cwd())
    for (const [relative, content] of Object.entries(files)) {
      const target = path.resolve(cwd, relative)
      if (target !== cwd && !target.startsWith(`${cwd}${path.sep}`)) continue
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, String(content), 'utf8')
    }
  }
  const outboxMarker = prompt.match(/RELAY_OUTBOX_JSON:\s*([A-Za-z0-9+/=]+)/)
  if (outboxMarker) {
    fs.mkdirSync(path.join(process.cwd(), '.relay'), { recursive: true })
    fs.writeFileSync(
      path.join(process.cwd(), '.relay', 'outbox.json'),
      Buffer.from(outboxMarker[1], 'base64').toString('utf8'),
      'utf8',
    )
  }
  emit({ type: 'tool_call', tool: 'fs_write', input: { file: 'dsh-change.txt' } })
  emit({ type: 'tool_result', tool: 'bash', result: 'Tests  2 passed (2)' })
  emit({ type: 'text', text: 'Applied requested DSH edits.' })
  emit({ type: 'final', sessionId, reason: { kind: 'completed' }, text: 'Done.' })
  process.exit(0)
}
