#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write('2.4.3-fake\n')
  process.exit(0)
}
if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write([
    'opencode run [flags] [message...]',
    '--format choice',
    '--session, -s string',
    '--model, -m string',
    '--auto',
    '',
  ].join('\n'))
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

if (prompt.includes('V5_READONLY') || args.includes('--v5-readonly')) {
  emit({ type: 'tool_call', sessionId: 'oc-sess-001', tool: 'read', input: { file: 'src/orders.ts' } })
  emit({ type: 'tool_result', tool: 'read', output: 'read-only repository inspection' })
  emit({ type: 'text', part: { type: 'text', text: '只读调查完成：仓库未修改。' } })
  emit({ type: 'step_finish', part: { reason: 'stop' } })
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
