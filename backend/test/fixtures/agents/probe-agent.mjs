#!/usr/bin/env node
import fs from 'node:fs'

const args = process.argv.slice(2)
const modeIdx = args.indexOf('--mode')
const mode = (modeIdx >= 0 && args[modeIdx + 1]) || process.env.FAKE_PROBE_MODE || 'version'
const marker = process.env.FAKE_PROBE_MARKER
if (marker) {
  try {
    fs.writeFileSync(marker, args.join(' '), 'utf8')
  } catch {
    // ignored by fixture
  }
}
const write = (text) => process.stdout.write(text)

if (args.includes('--list-models')) {
  if (mode === 'modelfail' || mode === 'fail') {
    process.stderr.write('Error: not logged in. Models are unavailable.\n')
    process.exit(2)
  }
  if (mode === 'modeljson') {
    write(JSON.stringify([{ id: 'json-model-a' }, { id: 'json-model-b' }]) + '\n')
    process.exit(0)
  }
  if (mode === 'empty') {
    process.exit(0)
  }
  write('model-alpha\nmodel-beta\nmodel-gamma\n')
  process.exit(0)
}

if (mode === 'timeout') {
  setInterval(() => {}, 1000)
} else if (mode === 'hang-brief') {
  setTimeout(() => {
    write('fake-agent 1.2.3\n')
    process.exit(0)
  }, 80)
} else if (mode === 'fail') {
  process.stderr.write('Error: not logged in. Please run fake-agent login.\n')
  process.exit(3)
} else if (mode === 'fail-plain') {
  process.stderr.write('fatal: broken installation\n')
  process.exit(2)
} else if (mode === 'empty') {
  process.exit(0)
} else if (mode === 'noisy') {
  write('v9.9.9\n' + 'x'.repeat(70_000) + '\n')
  process.exit(0)
} else {
  write('fake-agent 1.2.3\n')
  process.exit(0)
}
