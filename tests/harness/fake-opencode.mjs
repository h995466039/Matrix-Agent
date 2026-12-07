#!/usr/bin/env node
// Fake `OPENCODE` CLI. The real one receives the prompt file as its last
// argument; this one writes a change and emits OpenCode-style events.
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)

if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write('2.4.3-fake\n')
  process.exit(0)
}

const promptArg = args.at(-1) ?? ''
const prompt = (() => {
  try {
    return fs.readFileSync(promptArg, 'utf8')
  } catch {
    return promptArg
  }
})()

function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`)
}

if (prompt.includes('MODE:PLAIN_LOG')) {
  process.stdout.write('plain non-json output only\n')
  process.stderr.write('fake-opencode stderr info\n')
  process.exit(0)
}

fs.writeFileSync(
  path.join(process.cwd(), 'opencode-change.txt'),
  `OpenCode wrote: ${prompt.trim()}\n`,
  'utf8',
)
emit({ type: 'tool_call', sessionId: 'oc-sess-001', tool: 'edit', input: { file: 'opencode-change.txt' } })
emit({ type: 'tool_result', tool: 'bash', output: 'Tests  4 passed (4)' })
emit({ type: 'text', part: { type: 'text', text: 'OpenCode changes verified.' } })
emit({ type: 'step_finish', part: { reason: 'stop' } })
process.exit(0)
