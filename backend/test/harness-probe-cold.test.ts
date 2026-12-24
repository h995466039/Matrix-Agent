import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  createTempGitRepo,
  createTestApp,
  fixtureCommand,
  makeTempDir,
} from './helper.js'

function key(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
}

const GOOD_HELP = `pi - test help
Usage: pi [options]
  --tools <tools>       Comma-separated allowlist
  --no-mcp              Disable built-in MCP support
  --no-extensions       Disable extension discovery
  --session-id <id>     Use an existing session
`

function makeBehaviorPi(
  root: string,
  behavior: { help: string[]; rpcOk?: boolean; hangMs?: number },
): { command: string; statePath: string } {
  const scriptPath = path.join(root, 'behavior-pi.mjs')
  const statePath = path.join(root, 'behavior-pi-state.json')
  const source = `#!/usr/bin/env node
import fs from 'node:fs'
const behavior = ${JSON.stringify(behavior)}
const statePath = ${JSON.stringify(statePath)}
const args = process.argv.slice(2)
const goodHelp = ${JSON.stringify(GOOD_HELP)}
function main() {
function bumpHelp() {
  let state = { help: 0 }
  try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')) } catch {}
  state.help = Number(state.help || 0) + 1
  fs.writeFileSync(statePath, JSON.stringify(state))
  return state.help
}
if (args.includes('--version')) {
  process.stdout.write('1.9.0-probe\\n')
  process.exit(0)
}
if (args.includes('--help')) {
  const count = bumpHelp()
  const mode = behavior.help[Math.min(count - 1, behavior.help.length - 1)] || 'good'
  if (mode === 'timeout') {
    setTimeout(() => {}, 10_000)
    return
  }
  if (mode === 'empty') process.exit(0)
  if (mode === 'missing-mcp') {
    process.stdout.write(goodHelp.replace('--no-mcp', '--other-flag'))
    process.exit(0)
  }
  process.stdout.write(goodHelp)
  process.exit(0)
}
if (args.includes('--mode') && args.includes('rpc')) {
  let buffer = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buffer += chunk
    if (!buffer.includes('\\n')) return
    const ok = behavior.rpcOk !== false
    const response = ok
      ? { id: 'probe-1', type: 'response', success: true, data: { model: null } }
      : { id: 'probe-1', type: 'response', success: false, error: 'test rpc denied' }
    process.stdout.write(JSON.stringify(response) + '\\n')
    process.exit(0)
  })
  setTimeout(() => process.exit(0), 1_000)
  return
}
process.exit(1)
}
main()
`
  fs.writeFileSync(scriptPath, source, 'utf8')
  if (process.platform === 'win32') {
    const wrapperPath = path.join(root, 'behavior-pi.cmd')
    fs.writeFileSync(
      wrapperPath,
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      'utf8',
    )
    return { command: wrapperPath, statePath }
  }
  fs.chmodSync(scriptPath, 0o755)
  return { command: scriptPath, statePath }
}

function behaviorApp(root: string, command: string, probeTimeoutMs = 5_000) {
  return createTestApp(root, {
    probeTimeoutMs,
    commandOverrides: {
      PI: command,
      DSH: fixtureCommand('fake-dsh'),
      OPENCODE: fixtureCommand('fake-opencode'),
    },
  })
}

function readHelpCount(statePath: string): number {
  return Number(JSON.parse(fs.readFileSync(statePath, 'utf8')).help ?? 0)
}

function piDescriptor(response: { statusCode: number; body: string; json: () => any }) {
  assert.equal(response.statusCode, 200, response.body)
  const payload = response.json()
  assert.equal(payload.ok, true, response.body)
  return payload.data.items.find((item: { harness: string }) => item.harness === 'PI')
}

test('cold PI help timeout is retried once and verified flags still grant read-only isolation', async (context) => {
  const root = makeTempDir('relay-probe-pi-cold-timeout-')
  const { command, statePath } = makeBehaviorPi(root, {
    help: ['timeout', 'good'],
  })
  const instance = await behaviorApp(root, command, 700)
  context.after(instance.close)
  const descriptor = piDescriptor(
    await instance.app.inject({ method: 'GET', url: '/api/v1/harnesses?force=1' }),
  )
  assert.equal(descriptor.probe.state, 'ok', JSON.stringify(descriptor))
  assert.equal(descriptor.capabilities.enforcedReadOnly, 'supported')
  assert.equal(descriptor.capabilities.continueNativeSession, 'supported')
  assert.equal(readHelpCount(statePath), 2)
  const evidence = JSON.parse(fs.readFileSync(descriptor.probe.evidenceRef, 'utf8'))
  assert.equal(evidence.helpAttempts, 2)
  assert.equal(evidence.helpTimedOut, false)
  assert.match(evidence.helpExcerpt, /--tools/)
  assert.match(evidence.helpExcerpt, /--no-mcp/)
  assert.match(evidence.helpExcerpt, /--no-extensions/)
  assert.ok(evidence.checks.some((check: { name: string; ok: boolean }) => check.name === 'rpc-get_state' && check.ok))
  assert.ok(evidence.checks.some((check: { name: string; ok: boolean }) => check.name === 'read-only-tool-allowlist' && check.ok))
  assert.ok(evidence.checks.some((check: { name: string; ok: boolean }) => check.name === 'native-session-flag' && check.ok))
})

test('cold PI empty help output is retried once and keeps all original read-only constraints', async (context) => {
  const root = makeTempDir('relay-probe-pi-cold-empty-')
  const { command, statePath } = makeBehaviorPi(root, {
    help: ['empty', 'good'],
  })
  const instance = await behaviorApp(root, command)
  context.after(instance.close)
  const descriptor = piDescriptor(
    await instance.app.inject({ method: 'GET', url: '/api/v1/harnesses?force=1' }),
  )
  assert.equal(descriptor.probe.state, 'ok', JSON.stringify(descriptor))
  assert.equal(descriptor.capabilities.enforcedReadOnly, 'supported')
  assert.equal(readHelpCount(statePath), 2)
  const evidence = JSON.parse(fs.readFileSync(descriptor.probe.evidenceRef, 'utf8'))
  assert.equal(evidence.helpAttempts, 2)
  assert.equal(evidence.helpTimedOut, false)
  assert.match(evidence.helpExcerpt, /--no-mcp/)
})

test('persistent PI help failure stops after two bounded attempts and still blocks read-only tasks', async (context) => {
  const root = makeTempDir('relay-probe-pi-help-blocked-')
  const { command, statePath } = makeBehaviorPi(root, { help: ['empty'] })
  const instance = await behaviorApp(root, command)
  context.after(instance.close)
  const { app } = instance
  const descriptor = piDescriptor(
    await app.inject({ method: 'GET', url: '/api/v1/harnesses?force=1' }),
  )
  assert.equal(descriptor.probe.state, 'ok')
  assert.equal(descriptor.capabilities.enforcedReadOnly, 'unverified')
  assert.equal(descriptor.capabilities.continueNativeSession, 'unverified')
  assert.equal(readHelpCount(statePath), 2)
  const evidence = JSON.parse(fs.readFileSync(descriptor.probe.evidenceRef, 'utf8'))
  assert.equal(evidence.helpAttempts, 2)
  assert.ok(evidence.checks.some((check: { name: string; ok: boolean; detail: string }) =>
    check.name === 'read-only-tool-allowlist' && !check.ok && check.detail.includes('2 attempt')))
  assert.ok(evidence.checks.some((check: { name: string; ok: boolean }) =>
    check.name === 'native-session-flag' && !check.ok))

  const repo = createTempGitRepo(root, 'blocked-readonly-repo')
  const registered = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { code: 'BLOCK', name: 'Blocked', path: repo, allowedHarnesses: ['PI'] },
  })
  assert.equal(registered.statusCode, 201, registered.body)
  const projectId = registered.json().data.project.id as string
  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('blocked-create') },
    payload: {
      projectIds: [projectId],
      input: {
        clientId: key('blocked-input'),
        body: 'Read-only inspection must be blocked when the help probe failed.',
        target: { kind: 'engine', id: 'eng-pi', version: 1 },
        route: 'task',
        intent: 'inspect',
        timing: 'auto',
        projectIds: [projectId],
      },
    },
  })
  assert.equal(created.statusCode, 201, created.body)
  const conversationId = created.json().data.conversation.id as string
  let view: any = null
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const projection = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${conversationId}`,
    })
    assert.equal(projection.statusCode, 200, projection.body)
    view = projection.json().data
    if (view.inputs?.[0]?.state === 'rejected') break
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50))
  }
  assert.equal(view.inputs?.[0]?.state, 'rejected', JSON.stringify(view.inputs))
  assert.match(view.inputs[0].reason, /只读技术隔离尚未验证/)
  assert.equal(view.attempts.length, 0)
  // A cached failed handshake must not keep spawning help probes.
  assert.equal(readHelpCount(statePath), 2)
})

test('valid PI help missing a required flag is not retried and read-only isolation stays unverified', async (context) => {
  const root = makeTempDir('relay-probe-pi-missing-flag-')
  const { command, statePath } = makeBehaviorPi(root, {
    help: ['missing-mcp', 'good'],
  })
  const instance = await behaviorApp(root, command)
  context.after(instance.close)
  const descriptor = piDescriptor(
    await instance.app.inject({ method: 'GET', url: '/api/v1/harnesses?force=1' }),
  )
  assert.equal(descriptor.probe.state, 'ok')
  assert.equal(descriptor.capabilities.enforcedReadOnly, 'unverified')
  assert.equal(descriptor.capabilities.continueNativeSession, 'supported')
  assert.equal(readHelpCount(statePath), 1)
  const evidence = JSON.parse(fs.readFileSync(descriptor.probe.evidenceRef, 'utf8'))
  assert.equal(evidence.helpAttempts, 1)
  assert.ok(evidence.checks.some((check: { name: string; ok: boolean; detail: string }) =>
    check.name === 'read-only-tool-allowlist' && !check.ok && check.detail.includes('--no-mcp')))
})

test('persistent PI help timeout remains unverified after exactly two attempts', async (context) => {
  const root = makeTempDir('relay-probe-pi-timeout-blocked-')
  const { command, statePath } = makeBehaviorPi(root, { help: ['timeout'] })
  const instance = await behaviorApp(root, command, 450)
  context.after(instance.close)
  const descriptor = piDescriptor(
    await instance.app.inject({ method: 'GET', url: '/api/v1/harnesses?force=1' }),
  )
  assert.equal(descriptor.probe.state, 'ok')
  assert.equal(descriptor.capabilities.enforcedReadOnly, 'unverified')
  assert.equal(descriptor.capabilities.continueNativeSession, 'unverified')
  assert.equal(readHelpCount(statePath), 2)
  const evidence = JSON.parse(fs.readFileSync(descriptor.probe.evidenceRef, 'utf8'))
  assert.equal(evidence.helpAttempts, 2)
  assert.equal(evidence.helpTimedOut, true)
})
