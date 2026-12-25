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
  assert.equal(created.statusCode, 422, created.body)
  assert.equal(created.json().error.code, 'CAPABILITY_UNSUPPORTED')
  assert.equal(created.json().error.details.reason, 'read_only_unverified')
  const conversations = await app.inject({ method: 'GET', url: '/api/v1/conversations?limit=20' })
  assert.equal(conversations.statusCode, 200, conversations.body)
  assert.equal(conversations.json().data.items.length, 0, 'rejection must not leave an accepted conversation/input behind')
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

function makeBehaviorOpencode(
  root: string,
  options: { helpOk: boolean; debugAgentsOk?: boolean },
): string {
  const scriptPath = path.join(root, 'behavior-opencode.mjs')
  const debugAgents = JSON.stringify([
    {
      id: 'build',
      name: 'Build',
      mode: 'primary',
      hidden: false,
      permissions: [
        { action: '*', resource: '*', effect: 'allow' },
        { action: '*', resource: '*', effect: 'deny' },
        { action: 'read', resource: '*', effect: 'allow' },
        { action: 'grep', resource: '*', effect: 'allow' },
        { action: 'glob', resource: '*', effect: 'allow' },
        { action: 'list', resource: '*', effect: 'allow' },
        { action: 'read', resource: '*.env', effect: 'deny' },
        { action: 'read', resource: '*.env.*', effect: 'deny' },
        { action: 'read', resource: '*.env.example', effect: 'allow' },
      ],
    },
  ])
  const source = `#!/usr/bin/env node
const args = process.argv.slice(2)
if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write('2.4.3-probe\\n')
  process.exit(0)
}
if (args.includes('run') && args.includes('--help')) {
  process.stdout.write(${JSON.stringify(
    options.helpOk
      ? 'opencode run [flags] [message...]\n--format choice\n--model string\n--auto\n--standalone\n'
      : 'opencode run [flags] [message...]\n--model string\n--auto\n',
  )})
  process.exit(0)
}
if (args.includes('--standalone') && args.includes('debug') && args.includes('agents')) {
  if (${options.debugAgentsOk === true ? 'true' : 'false'}) {
    process.stdout.write(${JSON.stringify(debugAgents)})
    process.exit(0)
  }
  process.exit(1)
}
process.exit(1)
`
  fs.writeFileSync(scriptPath, source, 'utf8')
  if (process.platform === 'win32') {
    const wrapperPath = path.join(root, 'behavior-opencode.cmd')
    fs.writeFileSync(
      wrapperPath,
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      'utf8',
    )
    return wrapperPath
  }
  fs.chmodSync(scriptPath, 0o755)
  return scriptPath
}

test('OpenCode probe reports CLI help success/failure honestly and never grants engineering read-only isolation', async (context) => {
  const root = makeTempDir('relay-probe-opencode-')
  const okInstance = await createTestApp(root, {
    commandOverrides: {
      PI: fixtureCommand('fake-pi'),
      DSH: fixtureCommand('fake-dsh'),
      OPENCODE: makeBehaviorOpencode(root, { helpOk: true }),
    },
  })
  context.after(okInstance.close)
  const okResponse = await okInstance.app.inject({ method: 'GET', url: '/api/v1/harnesses?force=1' })
  assert.equal(okResponse.statusCode, 200, okResponse.body)
  const okDescriptor = okResponse.json().data.items.find((item: { harness: string }) => item.harness === 'OPENCODE')
  assert.equal(okDescriptor.probe.state, 'ok')
  assert.equal(okDescriptor.capabilities.enforcedReadOnly, 'unverified')
  const okEvidence = JSON.parse(fs.readFileSync(okDescriptor.probe.evidenceRef, 'utf8'))
  assert.ok(
    okEvidence.checks.some(
      (check: { name: string; ok: boolean }) =>
        check.name === 'read-only-isolation' && check.ok === false,
    ),
  )

  const targets = await okInstance.app.inject({ method: 'GET', url: '/api/v1/studio/targets?kind=engine' })
  assert.equal(targets.statusCode, 200, targets.body)
  const engineItems = targets.json().data.items as Array<{ id: string; availability?: { state: string; reason?: string | null } }>
  const opencodeEngine = engineItems.find((item) => item.id === 'eng-opencode')
  assert.ok(opencodeEngine, 'OpenCode engine target is seeded')
  assert.equal(opencodeEngine.availability?.state, 'unavailable')
  assert.match(opencodeEngine.availability?.reason ?? '', /OpenCode/)

  // A legacy persisted OPENCODE agent target is exposed as unavailable and
  // rejected before acceptance instead of promising engineering capability.
  const now = new Date().toISOString()
  okInstance.services.db
    .prepare(
      `INSERT INTO studio_targets(
        id, kind, version, name, bio, custom_agent_id, model_ids_json, default_model_id,
        template_ref, config_json, enabled, updated_at
      ) VALUES ('ag-legacy-oc', 'agent', 1, 'Legacy OC', 'legacy', NULL, '["mdl-chat"]', 'mdl-chat',
        NULL, ?, 1, ?)`,
    )
    .run(
      JSON.stringify({
        routes: ['reply', 'task'],
        harness: 'OPENCODE',
        models: [
          {
            id: 'mdl-chat',
            version: 1,
            name: 'fixture',
            routes: ['reply'],
            stream: 'token',
            canAbort: true,
            mimeTypes: [],
            maxBytes: 0,
            contextWindow: 131072,
            reasoningOptions: ['auto', 'low', 'medium', 'high'],
          },
        ],
        permission: 'ask',
      }),
      now,
    )
  const legacyTargets = await okInstance.app.inject({ method: 'GET', url: '/api/v1/studio/targets?kind=agent' })
  const legacyTarget = legacyTargets.json().data.items.find((item: { id: string }) => item.id === 'ag-legacy-oc')
  assert.equal(legacyTarget.availability.state, 'unavailable')
  assert.match(legacyTarget.availability.reason, /OpenCode/)

  const repo = createTempGitRepo(root, 'legacy-opencode-repo')
  const project = await okInstance.app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { code: 'OCOPEN', name: 'OC', path: repo, allowedHarnesses: ['OPENCODE'] },
  })
  assert.equal(project.statusCode, 201, project.body)
  const projectId = project.json().data.project.id as string
  const rejected = await okInstance.app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('oc-rejected') },
    payload: {
      projectIds: [projectId],
      input: {
        clientId: 'oc-legacy-task',
        body: 'OpenCode engineering task must be rejected before acceptance',
        target: { kind: 'agent', id: 'ag-legacy-oc', version: 1 },
        route: 'task',
        intent: 'inspect',
        projectIds: [projectId],
      },
    },
  })
  assert.equal(rejected.statusCode, 422, rejected.body)
  assert.equal(rejected.json().error.code, 'CAPABILITY_UNSUPPORTED')
  assert.equal(rejected.json().error.details.reason, 'read_only_unverified')

  const failRoot = makeTempDir('relay-probe-opencode-fail-')
  const failInstance = await createTestApp(failRoot, {
    commandOverrides: {
      PI: fixtureCommand('fake-pi'),
      DSH: fixtureCommand('fake-dsh'),
      OPENCODE: makeBehaviorOpencode(failRoot, { helpOk: false }),
    },
  })
  context.after(failInstance.close)
  const failResponse = await failInstance.app.inject({ method: 'GET', url: '/api/v1/harnesses?force=1' })
  assert.equal(failResponse.statusCode, 200, failResponse.body)
  const failDescriptor = failResponse.json().data.items.find((item: { harness: string }) => item.harness === 'OPENCODE')
  assert.equal(failDescriptor.probe.state, 'failed')
  assert.match(failDescriptor.probe.reason ?? '', /--format/)
  assert.equal(failDescriptor.capabilities.enforcedReadOnly, 'unverified')
})

test('OpenCode v2 probe verifies effective read-only permissions and enables the engineering engine', async (context) => {
  const root = makeTempDir('relay-probe-opencode-v2-')
  const instance = await createTestApp(root, {
    commandOverrides: {
      PI: fixtureCommand('fake-pi'),
      DSH: fixtureCommand('fake-dsh'),
      OPENCODE: makeBehaviorOpencode(root, { helpOk: true, debugAgentsOk: true }),
    },
  })
  context.after(instance.close)
  const { app } = instance
  const response = await app.inject({ method: 'GET', url: '/api/v1/harnesses?force=1' })
  assert.equal(response.statusCode, 200, response.body)
  const descriptor = response.json().data.items.find((item: { harness: string }) => item.harness === 'OPENCODE')
  assert.equal(descriptor.probe.state, 'ok')
  assert.equal(descriptor.capabilities.enforcedReadOnly, 'supported')
  const evidence = JSON.parse(fs.readFileSync(descriptor.probe.evidenceRef, 'utf8'))
  assert.ok(
    evidence.checks.some(
      (check: { name: string; ok: boolean }) => check.name === 'debug-agents' && check.ok === true,
    ),
  )
  assert.ok(
    evidence.checks.some(
      (check: { name: string; ok: boolean }) => check.name === 'read-only-isolation' && check.ok === true,
    ),
  )

  const targets = await app.inject({ method: 'GET', url: '/api/v1/studio/targets?kind=engine' })
  assert.equal(targets.statusCode, 200, targets.body)
  const opencodeEngine = targets.json().data.items.find((item: { id: string }) => item.id === 'eng-opencode')
  assert.ok(opencodeEngine)
  assert.notEqual(opencodeEngine.availability?.state, 'unavailable')

  const profile = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/profiles',
    headers: { 'idempotency-key': key('oc-profile') },
    payload: {
      kind: 'agent',
      name: 'OpenCode 工程代理',
      bio: '使用已验证只读隔离的 OpenCode v2',
      harness: 'OPENCODE',
    },
  })
  assert.equal(profile.statusCode, 201, profile.body)
  assert.equal(profile.json().data.item.harness, 'OPENCODE')

  const repo = createTempGitRepo(root, 'opencode-v2-repo')
  const project = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { code: 'OCV2', name: 'OC v2', path: repo, allowedHarnesses: ['OPENCODE'] },
  })
  assert.equal(project.statusCode, 201, project.body)
  const projectId = project.json().data.project.id as string
  const accepted = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('oc-v2-task') },
    payload: {
      projectIds: [projectId],
      input: {
        clientId: 'oc-v2-task',
        body: 'Inspect the repository with the verified OpenCode engine',
        target: { kind: 'engine', id: 'eng-opencode', version: 1 },
        route: 'task',
        intent: 'inspect',
        projectIds: [projectId],
      },
    },
  })
  assert.ok(accepted.statusCode < 400, accepted.body)
})

test('missing local CLI rejects Studio engineering task before acceptance', async (context) => {
  const root = makeTempDir('relay-probe-cli-missing-')
  const instance = await createTestApp(root, {
    commandOverrides: {
      PI: path.join(root, 'missing-pi-cli'),
      DSH: fixtureCommand('fake-dsh'),
      OPENCODE: fixtureCommand('fake-opencode'),
    },
  })
  context.after(instance.close)
  const { app } = instance
  const repo = createTempGitRepo(root, 'missing-cli-repo')
  const registered = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { code: 'NOCLI', name: 'No CLI', path: repo, allowedHarnesses: ['PI'] },
  })
  assert.equal(registered.statusCode, 201, registered.body)
  const projectId = registered.json().data.project.id as string
  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('missing-cli-task') },
    payload: {
      projectIds: [projectId],
      input: {
        clientId: 'missing-cli-input',
        body: 'Inspect should be rejected before acceptance',
        target: { kind: 'engine', id: 'eng-pi', version: 1 },
        route: 'task',
        intent: 'inspect',
        projectIds: [projectId],
      },
    },
  })
  assert.equal(created.statusCode, 422, created.body)
  assert.equal(created.json().error.code, 'CAPABILITY_UNSUPPORTED')
  assert.equal(created.json().error.details.reason, 'harness_unavailable')
  const conversations = await app.inject({ method: 'GET', url: '/api/v1/conversations?limit=20' })
  assert.equal(conversations.statusCode, 200, conversations.body)
  assert.equal(conversations.json().data.items.length, 0)
})
