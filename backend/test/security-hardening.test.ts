import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  authorizeAgentRequest,
  deriveAgentToken,
  isAgentToolAllowed,
  resolveAuthRole,
} from '../src/auth.js'
import { AdapterRegistry } from '../src/adapters.js'
import { createDefaultConfig } from '../src/config-service.js'
import { loadEnvironment } from '../src/env.js'
import { startV5Attempt } from '../src/harnesses/drivers.js'
import { readLogPage, redactRuntimeText, RunLogWriter } from '../src/logs.js'
import { ManagedProcess, runCommandCapture, sanitizeChildProcessEnv } from '../src/process.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

const OPERATOR_TOKEN = 'operator-secret-token-value'
const STUDIO_SECRET = 'studio-key-secret-value'
const PROVIDER_SECRET = 'provider-api-secret-value'

function probeCommand(root: string, name = 'sec-probe'): string {
  const script = path.join(root, `${name}.mjs`)
  fs.writeFileSync(
    script,
    `#!/usr/bin/env node
import fs from 'node:fs'
const args = process.argv.slice(2)
const out = process.env.SECURITY_ENV_PROBE_OUT
if (out) fs.appendFileSync(out, JSON.stringify({ args, env: process.env }) + '\\n')
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n')
const mode = args.includes('--mode') ? args[args.indexOf('--mode') + 1] : ''
const failMessage = 'fatal Authorization: Bearer ${OPERATOR_TOKEN}'
if (mode === 'json') {
  const promptArg = args.find((arg) => arg.startsWith('@'))
  const prompt = promptArg ? fs.readFileSync(promptArg.slice(1), 'utf8') : ''
  if (prompt.includes('BREAK_SECRET')) {
    emit({ type: 'error', message: failMessage })
    process.stderr.write(failMessage + '\\n')
    process.exit(1)
  }
  emit({ type: 'agent_start' })
  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } })
  emit({ type: 'agent_settled', aborted: false })
} else if (args.includes('--format') && args.includes('json')) {
  emit({ type: 'text', part: { messageID: 'm1', type: 'text', text: 'ok' } })
  emit({ type: 'step_finish', part: { reason: 'stop' } })
} else {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const prompt = Buffer.concat(chunks).toString('utf8')
  if (prompt.includes('BREAK_SECRET')) {
    emit({ type: 'error', message: failMessage })
    process.stderr.write(failMessage + '\\n')
    process.exit(1)
  }
  emit({ type: 'session', sessionId: 'sess-sec' })
  emit({ type: 'text', text: 'ok' })
  emit({ type: 'final', sessionId: 'sess-sec', reason: { kind: 'completed' }, text: 'ok' })
}
process.exit(0)
`,
    'utf8',
  )
  if (process.platform === 'win32') {
    const wrapper = path.join(root, `${name}.cmd`)
    fs.writeFileSync(wrapper, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, 'utf8')
    return wrapper
  }
  fs.chmodSync(script, 0o755)
  return script
}

test('derived agent token is scoped away from approvals, authorization, config writes and maintenance', async context => {
  const root = makeTempDir('relay-auth-roles-')
  const instance = await createTestApp(root, { authToken: OPERATOR_TOKEN })
  context.after(instance.close)
  const { app } = instance
  const agentToken = deriveAgentToken(OPERATOR_TOKEN)
  assert.notEqual(agentToken, OPERATOR_TOKEN)
  assert.equal(resolveAuthRole(OPERATOR_TOKEN, OPERATOR_TOKEN), 'operator')
  assert.equal(resolveAuthRole(agentToken, OPERATOR_TOKEN), 'agent')
  assert.equal(resolveAuthRole('wrong-token', OPERATOR_TOKEN), null)
  assert.equal(authorizeAgentRequest('GET', '/api/v1/config').allowed, true)
  assert.equal(authorizeAgentRequest('POST', '/api/v1/missions/MSN-1/messages').allowed, true)
  for (const [method, url] of [
    ['POST', '/api/v1/missions/MSN-1/plan/approve'],
    ['POST', '/api/v1/approvals/APP-1/decide'],
    ['POST', '/api/v1/inbox/MSG-1/decide'],
    ['PUT', '/api/v1/config'],
    ['POST', '/api/v1/config/reset'],
    ['PUT', '/api/v1/engines/PI/config'],
    ['POST', '/api/v1/projects/PRJ-1/unlock'],
    ['POST', '/api/v1/runs/RUN-1/cancel'],
    ['DELETE', '/api/v1/agents/AGT-1'],
  ] as const) {
    assert.equal(authorizeAgentRequest(method, url).allowed, false, `${method} ${url}`)
  }

  const agent = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) =>
    app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${agentToken}` },
      ...(payload === undefined ? {} : { payload }),
    })
  const operator = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) =>
    app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
      ...(payload === undefined ? {} : { payload }),
    })

  assert.equal((await agent('GET', '/api/v1/config')).statusCode, 200)
  assert.equal((await agent('POST', '/api/v1/config/reset')).statusCode, 403)
  assert.equal(
    (await agent('POST', '/api/v1/approvals/APP-1/decide', { decision: 'approved' })).statusCode,
    403,
  )
  assert.equal(
    (await agent('POST', '/api/v1/missions/MSN-1/plan/approve')).statusCode,
    403,
  )
  assert.equal(
    (await agent('PUT', '/api/v1/engines/PI/config', { model: 'x', syncNative: false })).statusCode,
    403,
  )
  assert.equal((await agent('POST', '/api/v1/projects/PRJ-1/unlock')).statusCode, 403)
  assert.notEqual(
    (await agent('POST', '/api/v1/missions/MISSING/messages', { body: 'hello' })).statusCode,
    403,
  )
  assert.equal((await operator('POST', '/api/v1/config/reset')).statusCode, 200)

  // MCP has the same role boundary and filters its catalog for the agent.
  const rpc = async (token: string, method: string, params: unknown, id = 1) => {
    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${token}` },
      payload: { jsonrpc: '2.0', id, method, params },
    })
    assert.equal(response.statusCode, 200, response.body)
    return response.json()
  }
  const agentList = await rpc(agentToken, 'tools/list', {})
  const agentTools = new Map(
    agentList.result.tools.map((tool: { name: string }) => [tool.name, tool]),
  )
  for (const denied of ['update_config', 'decide_approval', 'approve_plan', 'decide_inbox', 'reset_config']) {
    assert.equal(agentTools.has(denied), false, `agent catalog leaked ${denied}`)
  }
  for (const allowed of ['status', 'get_config', 'send_message', 'reply_message', 'api_request']) {
    assert.equal(agentTools.has(allowed), true, `agent catalog missing ${allowed}`)
  }
  assert.equal(isAgentToolAllowed('status', { readOnlyHint: true }), true)
  assert.equal(isAgentToolAllowed('update_config', { destructiveHint: true }), false)

  const status = await rpc(agentToken, 'tools/call', { name: 'status', arguments: {} }, 2)
  assert.equal(status.result.isError, false)
  const deniedCall = await rpc(
    agentToken,
    'tools/call',
    { name: 'update_config', arguments: { autonomyLevel: 'autonomous-audited' } },
    3,
  )
  assert.equal(deniedCall.result.isError, true)
  assert.match(deniedCall.result.content[0].text, /FORBIDDEN/)
  const apiRead = await rpc(
    agentToken,
    'tools/call',
    { name: 'api_request', arguments: { method: 'GET', path: '/api/v1/config' } },
    4,
  )
  assert.equal(apiRead.result.isError, false)
  const apiWrite = await rpc(
    agentToken,
    'tools/call',
    { name: 'api_request', arguments: { method: 'POST', path: '/api/v1/config/reset' } },
    5,
  )
  assert.equal(apiWrite.result.isError, true)
  assert.match(apiWrite.result.content[0].text, /FORBIDDEN/)
  const operatorList = await rpc(OPERATOR_TOKEN, 'tools/list', {}, 6)
  assert.ok(
    operatorList.result.tools.some((tool: { name: string }) => tool.name === 'update_config'),
  )
})

test('worktree control-plane sidecar contains the derived agent token instead of the operator token', async context => {
  const root = makeTempDir('relay-sidecar-')
  const repo = createTempGitRepo(root)
  const instance = await createTestApp(root, { authToken: OPERATOR_TOKEN })
  context.after(instance.close)
  const { services, app } = instance
  const project = await services.projects.register({
    code: 'WEB',
    name: 'Web',
    path: repo,
    allowedHarnesses: ['PI'],
  })
  const mission = services.missions.create({
    name: 'Sidecar security',
    owner: 'Operator',
    brief: 'Inspect the control-plane sidecar token.',
    intent: 'build',
    projectIds: [project.id],
  })
  const thread = services.collaboration.ensureThreadsForMission(mission.id)[0]!
  const turn = await services.collaboration.createTurn(mission.id, thread.id, {
    kind: 'work',
    task: 'Sidecar probe',
    prompt: 'MODE:NOOP',
    skipCoordinator: true,
  })
  services.runs.tryStart(turn.id)
  let done = services.runs.getRunView(turn.id)
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline && !['completed', 'waiting', 'failed', 'canceled'].includes(done.state)) {
    await new Promise(resolve => setTimeout(resolve, 60))
    done = services.runs.getRunView(turn.id)
  }
  assert.ok(done.worktree, `run state ${done.state}`)
  const sidecar = JSON.parse(
    fs.readFileSync(path.join(done.worktree, '.relay', 'control-plane.json'), 'utf8'),
  )
  assert.equal(sidecar.token, deriveAgentToken(OPERATOR_TOKEN))
  assert.notEqual(sidecar.token, OPERATOR_TOKEN)
  const agentToken = String(sidecar.token)
  const read = await app.inject({
    method: 'GET',
    url: '/api/v1/config',
    headers: { authorization: `Bearer ${agentToken}` },
  })
  assert.equal(read.statusCode, 200)
  const approve = await app.inject({
    method: 'POST',
    url: `/api/v1/missions/${mission.id}/plan/approve`,
    headers: { authorization: `Bearer ${agentToken}` },
  })
  assert.equal(approve.statusCode, 403)
})

test('child process environments strip control tokens, Studio secrets and generic credentials', async context => {
  const root = makeTempDir('relay-child-env-')
  const outFile = path.join(root, 'env.jsonl')
  const secrets = {
    RELAY_AUTH_TOKEN: OPERATOR_TOKEN,
    MATRIX_STUDIO_KEY_DEMO: STUDIO_SECRET,
    OPENAI_API_KEY: PROVIDER_SECRET,
  }
  process.env.RELAY_AUTH_TOKEN = OPERATOR_TOKEN
  process.env.MATRIX_STUDIO_KEY_DEMO = STUDIO_SECRET
  process.env.OPENAI_API_KEY = PROVIDER_SECRET
  process.env.SECURITY_ENV_PROBE_OUT = outFile
  process.env.SECURITY_KEEP_ME = 'keep-me-ok'
  process.env.RELAY_FAKE_PROBE_MARKER = 'keep-fixture-seam'
  context.after(() => {
    for (const key of [
      ...Object.keys(secrets),
      'SECURITY_ENV_PROBE_OUT',
      'SECURITY_KEEP_ME',
      'RELAY_FAKE_PROBE_MARKER',
    ]) {
      delete process.env[key]
    }
  })

  const sanitized = sanitizeChildProcessEnv(process.env)
  assert.equal('RELAY_AUTH_TOKEN' in sanitized, false)
  assert.equal('MATRIX_STUDIO_KEY_DEMO' in sanitized, false)
  assert.equal('OPENAI_API_KEY' in sanitized, false)
  assert.equal(sanitized.SECURITY_KEEP_ME, 'keep-me-ok')
  assert.equal(sanitized.RELAY_FAKE_PROBE_MARKER, 'keep-fixture-seam')
  assert.equal(typeof sanitized.PATH === 'string' || typeof sanitized.Path === 'string', true)
  assert.ok(!JSON.stringify(sanitized).includes(OPERATOR_TOKEN))
  assert.ok(!JSON.stringify(sanitized).includes(STUDIO_SECRET))

  const capture = await runCommandCapture(
    process.execPath,
    ['-e', 'process.stdout.write(JSON.stringify(process.env))'],
    { env: process.env, timeoutMs: 5_000 },
  )
  assert.equal(capture.exitCode, 0)
  assert.ok(!capture.stdout.includes(OPERATOR_TOKEN))
  assert.ok(!capture.stdout.includes(STUDIO_SECRET))
  assert.ok(!capture.stdout.includes(PROVIDER_SECRET))

  const managed = new ManagedProcess({
    command: process.execPath,
    args: ['-e', 'process.stdout.write(JSON.stringify(process.env))'],
    cwd: root,
    env: process.env,
    stallTimeoutMs: 5_000,
    maxLineBytes: 1024 * 1024,
  })
  const managedExit = await managed.completion
  assert.equal(managedExit.exitCode, 0)

  const command = probeCommand(root)
  const env = loadEnvironment({
    env: {},
    dataDir: path.join(root, 'data'),
    commandOverrides: { PI: command, DSH: command, OPENCODE: command },
  })
  const adapters = new AdapterRegistry(env)
  for (const config of createDefaultConfig(env).harnesses) {
    const handle = await adapters.get(config.harness).startRun({
      runId: `RUN-${config.harness}`,
      attempt: 1,
      cwd: root,
      tempDir: env.tempDir,
      command,
      prompt: 'ok',
      config,
      provider: '',
      model: '',
      reasoningEffort: '',
      maxLineBytes: env.maxProtocolLineBytes,
      onEvent() {},
      onLog() {},
      onSessionId() {},
      onProcessSpawned() {},
    })
    const result = await handle.completion
    assert.equal(result.outcome, 'success', `${config.harness}: ${result.reason}`)
  }

  const v5 = startV5Attempt({
    attemptId: 'ATT-SEC',
    runId: 'RUN-SEC',
    prompt: 'ok',
    cwd: root,
    tempDir: env.tempDir,
    command,
    harness: 'DSH',
    config: createDefaultConfig(env).harnesses.find(item => item.harness === 'DSH')!,
    provider: '',
    model: '',
    reasoningEffort: '',
    readOnly: true,
    nativeSession: false,
    maxLineBytes: env.maxProtocolLineBytes,
    onEvent() {},
    onLog() {},
    onSessionId() {},
    onProcessSpawned() {},
  })
  const v5Result = await v5.completion
  assert.equal(v5Result.outcome, 'success', v5Result.reason)

  const observed = fs
    .readFileSync(outFile, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { env: Record<string, string> })
  assert.ok(observed.length >= 4)
  for (const entry of observed) {
    assert.equal('RELAY_AUTH_TOKEN' in entry.env, false)
    assert.equal('OPENAI_API_KEY' in entry.env, false)
    for (const key of Object.keys(entry.env)) {
      assert.equal(key.toUpperCase().startsWith('MATRIX_STUDIO_'), false, key)
    }
    assert.ok(!JSON.stringify(entry.env).includes(OPERATOR_TOKEN))
    assert.ok(!JSON.stringify(entry.env).includes(STUDIO_SECRET))
    assert.ok(!JSON.stringify(entry.env).includes(PROVIDER_SECRET))
  }
})

test('run logs and failure reasons redact operator/agent tokens and secret env values', async context => {
  const root = makeTempDir('relay-log-redact-')
  process.env.MATRIX_STUDIO_KEY_DEMO = STUDIO_SECRET
  context.after(() => {
    delete process.env.MATRIX_STUDIO_KEY_DEMO
  })
  const agentToken = deriveAgentToken(OPERATOR_TOKEN)
  const raw = [
    `operator=${OPERATOR_TOKEN}`,
    `agent=${agentToken}`,
    `studio=${STUDIO_SECRET}`,
    'Authorization: Bearer another-secret-value',
  ].join(' ')
  const redacted = redactRuntimeText(raw, OPERATOR_TOKEN)
  for (const secret of [OPERATOR_TOKEN, agentToken, STUDIO_SECRET, 'another-secret-value']) {
    assert.ok(!redacted.includes(secret), `unredacted ${secret}`)
  }
  assert.match(redacted, /\[REDACTED\]/)

  const historical = path.join(root, 'historical.log')
  fs.writeFileSync(historical, `${raw}\nplain line\n`, 'utf8')
  const page = await readLogPage(historical, 0, 10, OPERATOR_TOKEN)
  assert.equal(page.lines[1], 'plain line')
  assert.ok(!page.lines[0]!.includes(OPERATOR_TOKEN))
  assert.ok(!page.lines[0]!.includes(agentToken))
  assert.ok(!page.lines[0]!.includes(STUDIO_SECRET))

  const writer = new RunLogWriter(path.join(root, 'run.log'), undefined, OPERATOR_TOKEN)
  writer.append(raw)
  await writer.flush()
  const onDisk = fs.readFileSync(path.join(root, 'run.log'), 'utf8')
  for (const secret of [OPERATOR_TOKEN, agentToken, STUDIO_SECRET, 'another-secret-value']) {
    assert.ok(!onDisk.includes(secret), `raw log leaked ${secret}`)
    assert.ok(!writer.recentLines().join('\n').includes(secret))
  }
  const writerPage = await writer.readPage(0, 10)
  assert.ok(writerPage.lines[0]?.includes('[REDACTED]'))
  await writer.close()

  // Adapter failure reasons emitted from CLI output are redacted as well.
  process.env.RELAY_AUTH_TOKEN = OPERATOR_TOKEN
  context.after(() => {
    delete process.env.RELAY_AUTH_TOKEN
  })
  const command = probeCommand(root, 'sec-fail')
  const env = loadEnvironment({
    env: {},
    dataDir: path.join(root, 'data'),
    commandOverrides: { PI: command, DSH: command, OPENCODE: command },
  })
  const adapters = new AdapterRegistry(env)
  const config = createDefaultConfig(env).harnesses.find(item => item.harness === 'PI')!
  const handle = await adapters.get('PI').startRun({
    runId: 'RUN-FAIL',
    attempt: 1,
    cwd: root,
    tempDir: env.tempDir,
    command,
    prompt: 'BREAK_SECRET',
    config,
    provider: '',
    model: '',
    reasoningEffort: '',
    maxLineBytes: env.maxProtocolLineBytes,
    onEvent() {},
    onLog() {},
    onSessionId() {},
    onProcessSpawned() {},
  })
  const result = await handle.completion
  assert.equal(result.outcome, 'failure')
  assert.ok(!result.reason.includes(OPERATOR_TOKEN), result.reason)
  assert.match(result.reason, /\[REDACTED\]/)
})

test('non-loopback listening requires RELAY_AUTH_TOKEN while loopback remains usable without it', () => {
  const dataDir = makeTempDir('relay-host-check-')
  assert.throws(
    () => loadEnvironment({ env: { RELAY_HOST: '0.0.0.0' }, dataDir }),
    /RELAY_AUTH_TOKEN/,
  )
  assert.throws(
    () => loadEnvironment({ env: { RELAY_HOST: '::' }, dataDir }),
    /RELAY_AUTH_TOKEN/,
  )
  const guarded = loadEnvironment({
    env: { RELAY_HOST: '0.0.0.0', RELAY_AUTH_TOKEN: OPERATOR_TOKEN },
    dataDir,
  })
  assert.equal(guarded.host, '0.0.0.0')
  for (const host of ['127.0.0.1', 'localhost', '::1', '[::1]']) {
    const loopback = loadEnvironment({ env: { RELAY_HOST: host }, dataDir })
    assert.equal(loopback.host, host)
  }
})
