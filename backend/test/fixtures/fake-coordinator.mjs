#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const emit = event => process.stdout.write(JSON.stringify(event) + '\n')
const harness = args.includes('--mode') ? 'PI' : args.includes('--profile') ? 'DSH' : 'OPENCODE'
const prompt = fs.readFileSync(harness === 'PI' ? args.at(-1).slice(1) : 0, 'utf8')
const overlay = args.includes('--patch') ? JSON.parse(fs.readFileSync(args[args.indexOf('--patch') + 1], 'utf8')) : undefined
const observed = {
  args, harness, overlay, prompt, directory: process.cwd(),
  leaked: Object.keys(process.env).filter(key => /^(RELAY_|GIT_|MCP_|INIT_CWD|npm_package_)/i.test(key)),
  permission: process.env.OPENCODE_PERMISSION,
  config: process.env.OPENCODE_CONFIG_CONTENT,
}

if (prompt === 'sleep') {
  fs.writeFileSync(path.join(import.meta.dirname, 'started.json'), JSON.stringify(observed))
  setInterval(() => {}, 1000)
} else {
  process.stderr.write('sensitive diagnostic detail\n')
  emit({ type: 'thinking', text: 'private reasoning' })
  emit({ type: 'text', role: 'user', text: 'private question' })
  if (prompt === 'tool') emit({ type: 'tool_call', tool: 'example' })
  const reply = JSON.stringify(observed)
  if (harness === 'PI') {
    emit({ type: 'message_end', message: { role: 'assistant', content: 'superseded' } })
    emit({ type: 'message_end', message: { role: 'assistant', content: [
      { type: 'thinking', text: 'private' }, { type: 'text', text: reply },
    ] } })
    if (prompt === 'truncated') emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'length' } })
    if (prompt === 'proposed tool') emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'toolCall' }] } })
    if (prompt !== 'no final') emit({ type: 'agent_settled' })
  } else if (harness === 'DSH') {
    emit({ type: 'text', text: 'superseded' })
    emit({ type: 'final', reason: { kind: 'completed' }, text: reply })
  } else {
    emit({ type: 'text', part: { messageID: 'first', type: 'text', text: 'superseded' } })
    emit({ type: 'text', part: { messageID: 'second', type: 'text', text: reply } })
    emit({ type: 'step_finish', part: { reason: prompt === 'truncated' ? 'length' : 'stop' } })
  }
  if (prompt === 'bad exit') process.exitCode = 9
}
