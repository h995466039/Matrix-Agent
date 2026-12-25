#!/usr/bin/env node
// Deterministic interactive fake Agent CLI used only by the v31 E2E scripts.
// Supports --version / --list-models probing, line-based chat echo and a
// session-env dump so tests can exercise the session control token surface.
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'

const args = process.argv.slice(2)
if (args.includes('--version')) {
  process.stdout.write('v1.0.0-e2e\n')
  process.exit(0)
}
if (args.includes('--list-models')) {
  process.stdout.write('fake-e2e-model\n')
  process.exit(0)
}

const dumpDir = process.env.FAKE_AGENT_DUMP_DIR
if (dumpDir) {
  try {
    fs.mkdirSync(dumpDir, { recursive: true })
    const sid = process.env.MATRIX_AGENT_SESSION_ID || `pid-${process.pid}`
    fs.writeFileSync(
      path.join(dumpDir, `${sid}.json`),
      JSON.stringify(
        {
          pid: process.pid,
          sessionId: process.env.MATRIX_AGENT_SESSION_ID ?? null,
          token: process.env.MATRIX_AGENT_TOKEN ?? null,
          runId: process.env.MATRIX_COLLAB_RUN_ID ?? null,
          role: process.env.MATRIX_COLLAB_ROLE ?? null,
          taskId: process.env.MATRIX_COLLAB_TASK_ID ?? null,
          dispatchId: process.env.MATRIX_COLLAB_DISPATCH_ID ?? null,
          hasRelayToken: Boolean(process.env.RELAY_AUTH_TOKEN),
        },
        null,
        2,
      ),
      'utf8',
    )
  } catch {
    // fixture diagnostics only
  }
}

const writeLine = (text) => process.stdout.write(`${text}\n`)
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (raw) => {
  const line = raw.replace(/\r$/, '')
  if (line.startsWith('exit:')) {
    process.exit(Number.parseInt(line.slice(5), 10) || 0)
  }
  if (!line.trim()) return
  writeLine(`echo:${line}`)
})
rl.on('close', () => process.exit(0))
setInterval(() => {}, 60_000)
