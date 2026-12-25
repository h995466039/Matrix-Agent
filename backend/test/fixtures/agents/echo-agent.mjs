#!/usr/bin/env node
import fs from 'node:fs'
import readline from 'node:readline'

const dumpPath = process.env.FAKE_AGENT_ENV_DUMP_FILE
if (dumpPath) {
  try {
    const keys = Object.keys(process.env).filter(
      (key) =>
        key.startsWith('MATRIX_') ||
        key.startsWith('RELAY_') ||
        key.startsWith('FAKE_') ||
        key === 'OPERATOR_TOKEN' ||
        key === 'UNLISTED_API_KEY' ||
        key === 'HOME' ||
        key === 'USERPROFILE',
    )
    const env = {}
    for (const key of keys) env[key] = process.env[key]
    fs.writeFileSync(dumpPath, JSON.stringify({ pid: process.pid, env }, null, 2), 'utf8')
  } catch {
    // fixture diagnostics only
  }
}

function writeLine(text) {
  process.stdout.write(`${text}\n`)
}

let keepAliveTimer = null
function startKeepAlive() {
  if (keepAliveTimer) return
  keepAliveTimer = setInterval(() => {
    process.stdout.write('.')
  }, 30)
  keepAliveTimer.unref?.()
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (rawLine) => {
  const line = rawLine.replace(/\r$/, '')
  if (line.startsWith('sleep:')) {
    const ms = Number.parseInt(line.slice(6), 10) || 100
    process.stdout.write('.')
    startKeepAlive()
    setTimeout(() => {
      if (keepAliveTimer) {
        clearInterval(keepAliveTimer)
        keepAliveTimer = null
      }
      writeLine(`echo:${line}`)
    }, ms)
    return
  }
  if (line.startsWith('exit:')) {
    const code = Number.parseInt(line.slice(5), 10)
    process.exit(Number.isFinite(code) ? code : 0)
  }
  if (line.startsWith('fail:')) {
    const code = Number.parseInt(line.slice(5), 10)
    process.stderr.write(`agent-error: exiting ${Number.isFinite(code) ? code : 1}\n`)
    process.exit(Number.isFinite(code) ? code : 1)
  }
  if (line.startsWith('bulk:')) {
    const bytes = Number.parseInt(line.slice(5), 10) || 1024
    process.stdout.write(`${'B'.repeat(Math.max(1, bytes))}\n`)
    return
  }
  if (line.startsWith('lines:')) {
    const count = Number.parseInt(line.slice(6), 10) || 10
    const payload = []
    for (let index = 0; index < count; index += 1) payload.push(`line-${index}-${'x'.repeat(20)}`)
    process.stdout.write(`${payload.join('\n')}\n`)
    return
  }
  if (line === 'quiet') return
  if (line === 'env') {
    writeLine(
      [
        `env-relay:${process.env.RELAY_AUTH_TOKEN ? 'LEAKED' : 'absent'}`,
        `env-operator:${process.env.OPERATOR_TOKEN ? 'LEAKED' : 'absent'}`,
        `env-matrix:${process.env.MATRIX_AGENT_TOKEN ? 'present' : 'absent'}`,
        `env-session:${process.env.MATRIX_AGENT_SESSION_ID ?? ''}`,
      ].join(' '),
    )
    return
  }
  writeLine(`echo:${line}`)
})
rl.on('close', () => {
  process.exit(0)
})
// Keep the process alive waiting for input even when stdin is a TTY/pipe.
setInterval(() => {}, 60_000)
