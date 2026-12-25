#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const kind = process.env.FAKE_PRINT_KIND || 'pi'
const stateDir = process.env.FAKE_PRINT_STATE_DIR || path.join(process.env.HOME || process.cwd(), '.fake-print-state')

function writeDump() {
  const dumpPath = process.env.FAKE_PRINT_DUMP_FILE
  if (!dumpPath) return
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
    fs.mkdirSync(path.dirname(dumpPath), { recursive: true })
    fs.writeFileSync(dumpPath, JSON.stringify({ pid: process.pid, kind, args, env }, null, 2), 'utf8')
  } catch {
    // fixture diagnostics only
  }
}

function flagValue(name) {
  const index = args.indexOf(name)
  if (index < 0) return null
  const value = args[index + 1]
  return typeof value === 'string' ? value : null
}

function readStdin() {
  return new Promise((resolve) => {
    let data = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => {
      data += chunk
    })
    process.stdin.on('end', () => resolve(data))
    process.stdin.on('error', () => resolve(data))
  })
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function statePath(name) {
  return path.join(stateDir, `${name}.json`)
}

function readState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function writeState(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value), 'utf8')
}

function summarize(prompt) {
  return String(prompt).replace(/\s+/g, ' ').trim().slice(0, 240)
}

function nextOpencodeId() {
  const counterFile = path.join(stateDir, 'opencode-counter.json')
  const current = readState(counterFile)
  const next = (Number(current?.next) || 1)
  writeState(counterFile, { next: next + 1 })
  return `ses_fake_${next}`
}

async function main() {
  if (args.includes('--version') || args.includes('-v')) {
    process.stdout.write('fake-print-agent 1.2.3\n')
    return
  }
  if (args.includes('--list-models')) {
    process.stdout.write('print-model-a\nprint-model-b\n')
    return
  }
  writeDump()

  let sessionId = null
  let history = []
  let prompt = ''

  if (kind === 'pi') {
    prompt = await readStdin()
    sessionId = flagValue('--session-id')
    if (!sessionId) {
      process.stderr.write('pi fixture: missing --session-id\n')
      process.exit(3)
    }
    const sessionDir = flagValue('--session-dir') || stateDir
    const file = path.join(sessionDir, `${sessionId}.json`)
    const previous = readState(file)
    history = Array.isArray(previous?.history) ? previous.history : []
  } else if (kind === 'claude') {
    prompt = await readStdin()
    const resumeId = flagValue('--resume')
    const newId = flagValue('--session-id')
    if (resumeId) {
      sessionId = resumeId
      const file = statePath(`claude-${resumeId}`)
      const previous = readState(file)
      if (!previous) {
        process.stderr.write(`No conversation found with session ID: ${resumeId}\n`)
        process.exit(3)
      }
      history = Array.isArray(previous.history) ? previous.history : []
    } else if (newId) {
      sessionId = newId
      const file = statePath(`claude-${newId}`)
      if (readState(file)) {
        process.stderr.write(`Session ID already in use: ${newId}\n`)
        process.exit(3)
      }
      history = []
    } else {
      process.stderr.write('claude fixture: missing --session-id/--resume\n')
      process.exit(3)
    }
  } else if (kind === 'opencode') {
    const dashIndex = args.indexOf('--')
    if (dashIndex >= 0) prompt = args.slice(dashIndex + 1).join(' ')
    else if (args.length > 0) prompt = args[args.length - 1]
    const requested = flagValue('--session') || flagValue('-s')
    sessionId = requested || nextOpencodeId()
    history = []
  } else if (kind === 'dsh') {
    prompt = await readStdin()
  } else if (kind === 'gemini') {
    prompt = flagValue('-p') || flagValue('--prompt') || ''
  }

  if (prompt.startsWith('sleep:')) {
    const ms = Number.parseInt(prompt.slice(6), 10) || 100
    await sleep(ms)
  } else if (prompt.startsWith('interrupt:')) {
    const ms = Number.parseInt(prompt.slice(10), 10) || 5000
    await sleep(ms)
  } else if (prompt.startsWith('exit:')) {
    const code = Number.parseInt(prompt.slice(5), 10)
    process.stderr.write(`agent-error: exiting ${Number.isFinite(code) ? code : 1}\n`)
    process.exit(Number.isFinite(code) ? code : 1)
  }

  let responseBody = ''
  if (kind === 'pi') {
    const turns = history.length + 1
    responseBody = `pi-reply session=${sessionId} turns=${turns} history=${history.join(',')} prompt=${summarize(prompt)}`
    history.push(summarize(prompt))
    const sessionDir = flagValue('--session-dir') || stateDir
    writeState(path.join(sessionDir, `${sessionId}.json`), { sessionId, history })
    process.stdout.write(`${responseBody}\n`)
    return
  }
  if (kind === 'claude') {
    const turns = history.length + 1
    responseBody = `claude-reply session=${sessionId} turns=${turns} history=${history.join(',')} prompt=${summarize(prompt)}`
    history.push(summarize(prompt))
    writeState(statePath(`claude-${sessionId}`), { sessionId, history })
    const outputFormat = flagValue('--output-format') || 'text'
    if (outputFormat === 'json') {
      process.stdout.write(
        `${JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: responseBody,
          session_id: sessionId,
        })}\n`,
      )
    } else {
      process.stdout.write(`${responseBody}\n`)
    }
    return
  }
  if (kind === 'opencode') {
    const file = statePath(`opencode-${sessionId}`)
    const previous = readState(file)
    history = Array.isArray(previous?.history) ? previous.history : []
    const turns = history.length + 1
    responseBody = `opencode-reply session=${sessionId} turns=${turns} history=${history.join(',')} prompt=${summarize(prompt)}`
    history.push(summarize(prompt))
    writeState(file, { sessionId, history })
    const format = flagValue('--format') || 'default'
    if (format === 'json') {
      const lines = [
        { type: 'step_start', timestamp: Date.now(), sessionID: sessionId, part: { type: 'step-start' } },
        {
          type: 'text',
          timestamp: Date.now(),
          sessionID: sessionId,
          part: { id: 'prt_fake', type: 'text', text: responseBody },
        },
        { type: 'step_finish', timestamp: Date.now(), sessionID: sessionId, part: { type: 'step-finish' } },
      ]
      process.stdout.write(`${lines.map((line) => JSON.stringify(line)).join('\n')}\n`)
    } else {
      process.stdout.write(`${responseBody}\n`)
    }
    return
  }
  if (kind === 'dsh') {
    process.stdout.write(`dsh-reply prompt=${summarize(prompt)}\n`)
    return
  }
  if (kind === 'gemini') {
    process.stdout.write(`gemini-reply prompt=${summarize(prompt)}\n`)
    return
  }
  process.stdout.write(`unknown-print-kind:${kind}\n`)
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})
