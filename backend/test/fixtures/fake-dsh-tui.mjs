#!/usr/bin/env node
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const fakeDsh = path.join(here, 'fake-dsh.mjs')
const args = process.argv.slice(2)

if (args[0] !== 'dsh') {
  if (args.includes('--version')) {
    process.stdout.write('@deepseek-harness-tui/dsh-tui 0.20.2 (launcher)\n')
    process.exit(0)
  }
  if (args.includes('--help')) {
    process.stdout.write('Usage: dst dsh <native DSH argv...>\n')
    process.exit(0)
  }
  process.stderr.write('dst: expected the dsh passthrough command\n')
  process.exit(2)
}

const forwarded = args.slice(1)
const traceFile = process.env.RELAY_FAKE_DSH_TUI_TRACE_FILE
if (traceFile) {
  try {
    fs.appendFileSync(
      traceFile,
      `${JSON.stringify({ args, forwarded, cwd: process.cwd(), at: new Date().toISOString() })}\n`,
      'utf8',
    )
  } catch {
    // Trace capture is best effort.
  }
}

if (forwarded.includes('--version')) {
  process.stdout.write('0.3.0-rc.3-test\n')
  process.exit(0)
}
if (forwarded.includes('--help')) {
  process.stdout.write(
    [
      'Usage: dsh --profile headless [options] [task...]',
      '  --json',
      '  --session-id <id>',
      '  --permission-mode <preset>',
      '  --approval-policy <policy>',
      '  --add-dir <path>',
      '',
    ].join('\n'),
  )
  process.exit(0)
}

const child = spawn(process.execPath, [fakeDsh, ...forwarded], {
  cwd: process.cwd(),
  env: process.env,
  stdio: 'inherit',
  windowsHide: true,
})
child.once('error', () => process.exit(1))
child.once('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  else process.exit(code ?? 1)
})
