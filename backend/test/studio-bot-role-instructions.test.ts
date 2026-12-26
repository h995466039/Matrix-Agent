import assert from 'node:assert/strict'
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  OPENCODE_GO_AGENT_ID,
  OPENCODE_GO_MODEL_ID,
  OPENCODE_GO_MODEL_REF,
  OpenCodeGoReplyAdapter,
} from '../src/studio/opencode-go-adapter.js'
import {
  buildRoleSystemMessage,
  ReplyAdapterError,
  type ReplyAdapter,
  type ReplyAdapterRequest,
} from '../src/studio/reply-adapter.js'
import { StudioGenerationWorker } from '../src/studio/worker.js'
import { createTestApp, makeTempDir } from './helper.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

const GO_TARGET = { kind: 'model' as const, id: OPENCODE_GO_MODEL_ID, version: 1 }
const FIXED_GO_ARGS = [
  'run',
  '--standalone',
  '--archived',
  '--model',
  OPENCODE_GO_MODEL_REF,
  '--agent',
  OPENCODE_GO_AGENT_ID,
  '--format',
  'json',
]

interface RecordedHttpRequest {
  body: any
}

function key(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
}

function dataOf(response: { statusCode: number; body: string; json: () => any }): any {
  assert.ok(response.statusCode < 400, response.body)
  const body = response.json()
  assert.equal(body.ok, true, response.body)
  return body.data
}

async function write(
  app: TestApp,
  method: 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: Record<string, unknown>,
) {
  return app.inject({
    method,
    url,
    headers: { 'idempotency-key': key(method.toLowerCase()) },
    ...(payload === undefined ? {} : { payload }),
  })
}

async function read(app: TestApp, url: string) {
  return app.inject({ method: 'GET', url })
}

async function startHttpServer(
  context: { after: (fn: () => unknown) => void },
  handler: (body: any, response: http.ServerResponse) => void,
): Promise<{ origin: string; endpoint: string; requests: RecordedHttpRequest[] }> {
  const requests: RecordedHttpRequest[] = []
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      let body: any = text
      try {
        body = text ? JSON.parse(text) : null
      } catch {
        body = text
      }
      requests.push({ body })
      handler(body, response)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  context.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  )
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const origin = `http://127.0.0.1:${address.port}`
  return { origin, endpoint: `${origin}/v1`, requests }
}

function writeSse(response: http.ServerResponse, text: string): void {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`)
  response.write(
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2 } })}\n\n`,
  )
  response.write('data: [DONE]\n\n')
  response.end()
}

async function setupHttpModel(
  app: TestApp,
  context: { after: (fn: () => unknown) => void },
  code = 'role-http-model',
): Promise<{ modelId: string; requests: RecordedHttpRequest[] }> {
  let replySeq = 0
  const server = await startHttpServer(context, (_body, response) => {
    replySeq += 1
    writeSse(response, `HTTP_REPLY_${replySeq}`)
  })
  const provider = dataOf(
    await write(app, 'POST', '/api/v1/studio/providers', {
      name: `Role Test Provider ${code}`,
      protocol: 'openai-compatible',
      endpoint: server.endpoint,
    }),
  ).item
  const model = dataOf(
    await write(app, 'POST', '/api/v1/studio/models', {
      providerId: provider.id,
      code,
      name: code,
      contextWindow: 8192,
      vision: false,
      reasoning: false,
    }),
  ).item
  return { modelId: model.id as string, requests: server.requests }
}

async function createBot(
  app: TestApp,
  payload: Record<string, unknown>,
): Promise<any> {
  const response = await write(app, 'POST', '/api/v1/studio/profiles', {
    kind: 'bot',
    enabled: true,
    ...payload,
  })
  return dataOf(response).item
}

async function updateBot(
  app: TestApp,
  id: string,
  payload: Record<string, unknown>,
): Promise<any> {
  return dataOf(await write(app, 'PATCH', `/api/v1/studio/profiles/${id}`, payload)).item
}

async function createConversation(app: TestApp): Promise<string> {
  return dataOf(
    await write(app, 'POST', '/api/v1/studio/conversations', { title: 'Role instruction test' }),
  ).conversation.id as string
}

async function submitInput(
  app: TestApp,
  conversationId: string,
  payload: Record<string, unknown>,
): Promise<any> {
  return dataOf(
    await write(app, 'POST', `/api/v1/studio/conversations/${conversationId}/inputs`, payload),
  ).receipt
}

async function waitGeneration(
  app: TestApp,
  conversationId: string,
  clientId: string,
  states: string[],
  timeoutMs = 15_000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs
  let last = ''
  while (Date.now() < deadline) {
    const response = await read(
      app,
      `/api/v1/studio/conversations/${conversationId}/receipts?clientId=${encodeURIComponent(clientId)}`,
    )
    last = response.body
    if (response.statusCode === 200) {
      const data = response.json().data
      if (data.generation && states.includes(data.generation.state)) return data
    }
    await delay(20)
  }
  assert.fail(`Timed out waiting for ${states.join('/')}; last=${last}`)
}

function requestMessages(request: RecordedHttpRequest): any[] {
  return Array.isArray(request.body?.messages) ? request.body.messages : []
}

function noToolFields(body: any): void {
  assert.equal(body.tools, undefined)
  assert.equal(body.functions, undefined)
  assert.equal(body.tool_choice, undefined)
}

function baseGoRequest(overrides: Partial<ReplyAdapterRequest> = {}): ReplyAdapterRequest {
  return {
    generationId: 'GEN-ROLE-GO',
    target: { kind: 'bot', id: 'PRF-ROLE', version: 1 },
    targetName: 'Role Bot',
    model: {
      id: OPENCODE_GO_MODEL_ID,
      version: 1,
      contextWindow: 131_072,
      name: 'DeepSeek V4.1 Flash',
      mimeTypes: [],
      maxBytes: 0,
      reasoningOptions: [],
    },
    body: 'USER_BODY_GO',
    history: [],
    ...overrides,
  }
}

interface CapturedSpawn {
  args: string[]
  configContent: string | null
  configDir: string
  prompt: string
}

function createGoFixtureSpawn(
  root: string,
  captures: CapturedSpawn[],
): (command: string, args: string[], options: SpawnOptions) => ChildProcess {
  const scriptPath = path.join(root, 'fake-opencode-role.mjs')
  fs.writeFileSync(
    scriptPath,
    [
      "import fs from 'node:fs'",
      "const input = fs.readFileSync(0, 'utf8')",
      `fs.writeFileSync(${JSON.stringify(path.join(root, 'stdin-prompt.txt'))}, input, 'utf8')`,
      "const sessionID = 'ses_role_fixture'",
      "const emit = (value) => process.stdout.write(`${JSON.stringify(value)}\\n`)",
      "emit({ type: 'text', timestamp: 1, sessionID, part: { id: 'p1', type: 'text', text: 'GO_ROLE_REPLY' } })",
      "emit({ type: 'step_finish', timestamp: 2, sessionID, part: { tokens: { input: 12, output: 3 } } })",
    ].join('\n'),
    'utf8',
  )
  return (command, args, options) => {
    const rawConfigDir = options.env?.OPENCODE_CONFIG_DIR
    const configDir = typeof rawConfigDir === 'string' ? rawConfigDir : ''
    const configPath = configDir ? path.join(configDir, 'opencode.json') : ''
    const configContent =
      configPath && fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : null
    const capture: CapturedSpawn = { args: [...args], configContent, configDir, prompt: '' }
    captures.push(capture)
    const child = spawn(process.execPath, [scriptPath], {
      cwd: options.cwd,
      env: options.env,
      stdio: 'pipe',
      windowsHide: true,
    })
    child.on('close', () => {
      const promptFile = path.join(root, 'stdin-prompt.txt')
      capture.prompt = fs.existsSync(promptFile) ? fs.readFileSync(promptFile, 'utf8') : ''
    })
    return child
  }
}

function allowCatalogCliGate(context: { after: (fn: () => unknown) => void }): void {
  const previous = process.env.RELAY_OPENCODE_COMMAND
  process.env.RELAY_OPENCODE_COMMAND = process.execPath
  context.after(() => {
    if (previous === undefined) delete process.env.RELAY_OPENCODE_COMMAND
    else process.env.RELAY_OPENCODE_COMMAND = previous
  })
}

test('Bot instructions contract is separate from bio, validated, versioned and snapshotted', async (context) => {
  const root = makeTempDir('relay-studio-bot-role-catalog-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const db = services.db

  const columns = db.prepare("PRAGMA table_info('studio_profiles')").all() as Array<{ name: string }>
  assert.ok(columns.some((column) => column.name === 'instructions'), 'instructions column exists')

  const bot = await createBot(app, {
    name: 'Role Contract Bot',
    bio: 'BIO_DISPLAY_ONLY_SECRET should never become a role prompt',
    instructions: '  ROLE_INSTRUCTIONS_V1_SECRET  ',
    modelId: 'mdl-chat',
    template: 'blank',
    tools: ['files'],
  })
  assert.equal(bot.bio, 'BIO_DISPLAY_ONLY_SECRET should never become a role prompt')
  assert.equal(bot.instructions, 'ROLE_INSTRUCTIONS_V1_SECRET')
  const targetV1 = db
    .prepare(
      `SELECT bio, config_json FROM studio_targets
       WHERE kind = 'bot' AND id = ? AND version = 1`,
    )
    .get(bot.id) as { bio: string; config_json: string }
  assert.equal(targetV1.bio, bot.bio)
  const configV1 = JSON.parse(targetV1.config_json)
  assert.equal(configV1.instructions, 'ROLE_INSTRUCTIONS_V1_SECRET')
  assert.deepEqual(configV1.tools, ['files'])
  const publicTargets = dataOf(await read(app, '/api/v1/studio/targets')).items
  const publicBotTarget = publicTargets.find((item: any) => item.kind === 'bot' && item.id === bot.id)
  assert.ok(publicBotTarget)
  assert.equal(publicBotTarget.bio, bot.bio)
  assert.equal(publicBotTarget.instructions, undefined, 'instructions stay private to backend snapshots')

  const bioOnly = await createBot(app, {
    name: 'Bio Only Bot',
    bio: 'BIO_ONLY_NEVER_SYSTEM_PROMPT',
    modelId: 'mdl-chat',
  })
  assert.equal(bioOnly.instructions, null)
  const bioOnlyConfig = JSON.parse(
    (
      db
        .prepare(
          `SELECT config_json FROM studio_targets
           WHERE kind = 'bot' AND id = ? AND version = 1`,
        )
        .get(bioOnly.id) as { config_json: string }
    ).config_json,
  )
  assert.equal(bioOnlyConfig.instructions, null)

  const v2 = await updateBot(app, bot.id, {
    expectedVersion: 1,
    instructions: 'ROLE_INSTRUCTIONS_V2_SECRET',
    bio: 'BIO_CHANGED_NOT_ROLE',
  })
  assert.equal(v2.version, 2)
  assert.equal(v2.instructions, 'ROLE_INSTRUCTIONS_V2_SECRET')
  assert.equal(v2.bio, 'BIO_CHANGED_NOT_ROLE')
  const snapshotV1 = db
    .prepare(
      `SELECT config_json FROM studio_targets
       WHERE kind = 'bot' AND id = ? AND version = 1`,
    )
    .get(bot.id) as { config_json: string }
  const snapshotV2 = db
    .prepare(
      `SELECT config_json FROM studio_targets
       WHERE kind = 'bot' AND id = ? AND version = 2`,
    )
    .get(bot.id) as { config_json: string }
  assert.equal(JSON.parse(snapshotV1.config_json).instructions, 'ROLE_INSTRUCTIONS_V1_SECRET')
  assert.equal(JSON.parse(snapshotV2.config_json).instructions, 'ROLE_INSTRUCTIONS_V2_SECRET')

  const cleared = await updateBot(app, bot.id, { expectedVersion: 2, instructions: null })
  assert.equal(cleared.version, 3)
  assert.equal(cleared.instructions, null)
  const snapshotV3 = db
    .prepare(
      `SELECT config_json FROM studio_targets
       WHERE kind = 'bot' AND id = ? AND version = 3`,
    )
    .get(bot.id) as { config_json: string }
  assert.equal(JSON.parse(snapshotV3.config_json).instructions, null)

  const tooLong = await write(app, 'POST', '/api/v1/studio/profiles', {
    kind: 'bot',
    name: 'Long Instructions Bot',
    bio: 'bio',
    instructions: 'x'.repeat(8001),
  })
  assert.equal(tooLong.statusCode, 400)
  assert.equal(tooLong.json().error.code, 'VALIDATION_ERROR')

  const agentWithInstructions = await write(app, 'POST', '/api/v1/studio/profiles', {
    kind: 'agent',
    name: 'Agent With Role Instructions',
    bio: 'bio',
    harness: 'PI',
    instructions: '  AGENT_ROLE_INSTRUCTIONS_V1  ',
  })
  assert.equal(agentWithInstructions.statusCode, 201, agentWithInstructions.body)
  const agent = agentWithInstructions.json().data.item
  assert.equal(agent.instructions, 'AGENT_ROLE_INSTRUCTIONS_V1')
  const agentTarget = db
    .prepare(
      `SELECT config_json FROM studio_targets
       WHERE kind = 'agent' AND id = ? AND version = 1`,
    )
    .get(agent.id) as { config_json: string }
  assert.equal(JSON.parse(agentTarget.config_json).instructions, 'AGENT_ROLE_INSTRUCTIONS_V1')
})

test('HTTP Bots receive only the selected versioned role instructions, while bio and other roles stay out', async (context) => {
  const root = makeTempDir('relay-studio-bot-role-http-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const { modelId, requests } = await setupHttpModel(app, context)

  const botA = await createBot(app, {
    name: 'HTTP Role A',
    bio: 'BIO_A_DISPLAY_ONLY_NEVER_SYSTEM',
    instructions: 'ROLE_A_V1_ONLY_TOKEN',
    modelId,
    tools: ['files'],
  })
  const botB = await createBot(app, {
    name: 'HTTP Role B',
    bio: 'BIO_B_DISPLAY_ONLY_NEVER_SYSTEM',
    instructions: 'ROLE_B_ONLY_TOKEN',
    modelId,
  })
  const bioOnly = await createBot(app, {
    name: 'HTTP Bio Only',
    bio: 'BIO_C_MUST_NOT_BECOME_SYSTEM',
    modelId,
  })

  const conversationId = await createConversation(app)
  let revision = 0
  const first = await submitInput(app, conversationId, {
    expectedConversationRevision: revision,
    input: {
      clientId: 'http-role-1',
      body: 'USER_TURN_A_V1',
      target: { kind: 'bot', id: botA.id, version: 1 },
      route: 'reply',
      projectIds: [],
    },
  })
  revision = first.conversationRevision
  await waitGeneration(app, conversationId, 'http-role-1', ['completed'])
  assert.equal(requests.length, 1)
  noToolFields(requests[0]!.body)
  const firstMessages = requestMessages(requests[0]!)
  assert.equal(firstMessages[0]?.role, 'system')
  assert.equal(firstMessages[0]?.content, buildRoleSystemMessage('ROLE_A_V1_ONLY_TOKEN'))
  assert.ok(firstMessages[0]?.content.includes('No tools, files, repositories'))
  assert.ok(!JSON.stringify(firstMessages).includes('BIO_A_DISPLAY_ONLY_NEVER_SYSTEM'))
  assert.deepEqual(firstMessages.slice(1), [{ role: 'user', content: 'USER_TURN_A_V1' }])

  const botAV2 = await updateBot(app, botA.id, {
    expectedVersion: 1,
    instructions: 'ROLE_A_V2_ONLY_TOKEN',
  })
  const second = await submitInput(app, conversationId, {
    expectedConversationRevision: revision,
    input: {
      clientId: 'http-role-2',
      body: 'USER_TURN_A_V2',
      target: { kind: 'bot', id: botA.id, version: botAV2.version },
      route: 'reply',
      projectIds: [],
    },
  })
  revision = second.conversationRevision
  await waitGeneration(app, conversationId, 'http-role-2', ['completed'])
  assert.equal(requests.length, 2)
  const secondMessages = requestMessages(requests[1]!)
  assert.equal(secondMessages[0]?.role, 'system')
  assert.equal(secondMessages[0]?.content, buildRoleSystemMessage('ROLE_A_V2_ONLY_TOKEN'))
  assert.ok(!JSON.stringify(secondMessages).includes('ROLE_A_V1_ONLY_TOKEN'))
  assert.deepEqual(secondMessages.slice(1), [
    { role: 'user', content: 'USER_TURN_A_V1' },
    { role: 'assistant', content: 'HTTP_REPLY_1' },
    { role: 'user', content: 'USER_TURN_A_V2' },
  ])

  const third = await submitInput(app, conversationId, {
    expectedConversationRevision: revision,
    input: {
      clientId: 'http-role-3',
      body: 'USER_TURN_B',
      target: { kind: 'bot', id: botB.id, version: 1 },
      route: 'reply',
      projectIds: [],
    },
  })
  revision = third.conversationRevision
  await waitGeneration(app, conversationId, 'http-role-3', ['completed'])
  assert.equal(requests.length, 3)
  const thirdMessages = requestMessages(requests[2]!)
  assert.equal(thirdMessages[0]?.role, 'system')
  assert.equal(thirdMessages[0]?.content, buildRoleSystemMessage('ROLE_B_ONLY_TOKEN'))
  const thirdJson = JSON.stringify(thirdMessages)
  for (const forbidden of [
    'ROLE_A_V1_ONLY_TOKEN',
    'ROLE_A_V2_ONLY_TOKEN',
    'BIO_A_DISPLAY_ONLY_NEVER_SYSTEM',
    'BIO_B_DISPLAY_ONLY_NEVER_SYSTEM',
  ]) {
    assert.ok(!thirdJson.includes(forbidden), `cross-role/bio leak: ${forbidden}`)
  }
  assert.equal(thirdMessages.at(-1)?.role, 'user')
  assert.equal(thirdMessages.at(-1)?.content, 'USER_TURN_B')

  const fourth = await submitInput(app, conversationId, {
    expectedConversationRevision: revision,
    input: {
      clientId: 'http-role-4',
      body: 'USER_TURN_DIRECT_MODEL',
      target: { kind: 'model', id: modelId, version: 1 },
      route: 'reply',
      projectIds: [],
    },
  })
  revision = fourth.conversationRevision
  await waitGeneration(app, conversationId, 'http-role-4', ['completed'])
  assert.equal(requests.length, 4)
  const directMessages = requestMessages(requests[3]!)
  assert.equal(directMessages[0]?.role, 'user', 'direct model must not get a Bot system prompt')
  assert.ok(!directMessages.some((message: any) => message.role === 'system'))
  const directJson = JSON.stringify(directMessages)
  for (const forbidden of ['ROLE_A_V1', 'ROLE_A_V2', 'ROLE_B_ONLY', 'USER-CONFIGURED BOT ROLE']) {
    assert.ok(!directJson.includes(forbidden), `direct model leaked role instructions: ${forbidden}`)
  }

  const otherConversationId = await createConversation(app)
  await submitInput(app, otherConversationId, {
    expectedConversationRevision: 0,
    input: {
      clientId: 'http-role-bio-only',
      body: 'USER_TURN_BIO_ONLY',
      target: { kind: 'bot', id: bioOnly.id, version: 1 },
      route: 'reply',
      projectIds: [],
    },
  })
  await waitGeneration(app, otherConversationId, 'http-role-bio-only', ['completed'])
  assert.equal(requests.length, 5)
  const bioOnlyBody = requests[4]!.body
  noToolFields(bioOnlyBody)
  const bioOnlyMessages = requestMessages(requests[4]!)
  assert.deepEqual(bioOnlyMessages, [{ role: 'user', content: 'USER_TURN_BIO_ONLY' }])
  assert.ok(!JSON.stringify(bioOnlyBody).includes('BIO_C_MUST_NOT_BECOME_SYSTEM'))
  void revision
})

test('OpenCode Go adapter puts Bot role instructions in the temporary agent system prompt without granting tools', async (context) => {
  const root = makeTempDir('relay-studio-bot-role-go-adapter-')
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const captures: CapturedSpawn[] = []
  const adapter = new OpenCodeGoReplyAdapter({
    spawnProcess: createGoFixtureSpawn(root, captures),
  })

  const result = await adapter.generate(
    baseGoRequest({
      roleInstructions: 'GO_ROLE_ONLY_TOKEN',
      history: [{ role: 'user', text: 'PREVIOUS_USER' }],
      body: 'USER_BODY_GO',
    }),
    new AbortController().signal,
    () => {},
  )
  assert.equal(result.text, 'GO_ROLE_REPLY')
  assert.equal(captures.length, 1)
  const captured = captures[0]!
  assert.deepEqual(captured.args, FIXED_GO_ARGS)
  assert.ok(captured.configContent)
  const config = JSON.parse(captured.configContent!)
  const agent = config.agents[OPENCODE_GO_AGENT_ID]
  assert.equal(agent.mode, 'primary')
  assert.ok(agent.system.includes('You are a text-only assistant'))
  assert.ok(agent.system.includes(buildRoleSystemMessage('GO_ROLE_ONLY_TOKEN')))
  assert.ok(agent.system.indexOf('Platform rules (always apply') > agent.system.indexOf('text-only assistant'))
  assert.deepEqual(agent.permissions, [{ action: '*', resource: '*', effect: 'deny' }])
  assert.deepEqual(config.permissions, [{ action: '*', resource: '*', effect: 'deny' }])
  assert.deepEqual(config.instructions, [])
  for (const action of ['tool.use', 'mcp.use', 'skill.use', 'plugin.use']) {
    assert.ok(
      config.policies.some(
        (rule: any) => rule.action === action && rule.resource === '*' && rule.effect === 'deny',
      ),
    )
  }
  assert.equal(config.tools, undefined)
  assert.ok(!captured.prompt.includes('GO_ROLE_ONLY_TOKEN'), 'stdin user prompt must not carry role instructions')
  assert.ok(captured.prompt.includes('PREVIOUS_USER'))
  assert.ok(captured.prompt.includes('USER_BODY_GO'))
  assert.equal(fs.existsSync(path.dirname(captured.configDir)), false, 'temporary config cleaned')

  const second = await adapter.generate(
    baseGoRequest({ body: 'USER_BODY_NO_ROLE' }),
    new AbortController().signal,
    () => {},
  )
  assert.equal(second.text, 'GO_ROLE_REPLY')
  await delay(20)
  assert.equal(captures.length, 2)
  const secondConfig = JSON.parse(captures[1]!.configContent!)
  const secondSystem = secondConfig.agents[OPENCODE_GO_AGENT_ID].system
  assert.equal(secondSystem, 'You are a text-only assistant. No tools, files, repositories, or external services are available. Answer the user message directly in plain text.')
  assert.ok(!secondSystem.includes('USER-CONFIGURED BOT ROLE INSTRUCTIONS'))
  assert.ok(!captures[1]!.prompt.includes('USER-CONFIGURED BOT ROLE INSTRUCTIONS'))
})

test('Go worker resolves role instructions from the exact queued Bot version snapshot and never from the latest profile or bio', async (context) => {
  allowCatalogCliGate(context)
  const root = makeTempDir('relay-studio-bot-role-go-worker-')
  const instance = await createTestApp(root)
  await instance.services.studio.worker.close()
  const requests: ReplyAdapterRequest[] = []
  const spy: ReplyAdapter = {
    name: 'opencode-go-role-spy',
    async generate(request, _signal, onDelta) {
      requests.push(request)
      const text = `GO_SPY_REPLY_${requests.length}`
      await onDelta(text)
      return {
        text,
        requestId: `role-spy-${requests.length}`,
        usage: {
          inputTokens: 10,
          outputTokens: 3,
          cachedInputTokens: 0,
          generationMs: 2,
          contextWindow: request.model.contextWindow ?? null,
          source: 'provider',
        },
      }
    },
  }
  const worker = new StudioGenerationWorker({
    db: instance.services.db,
    events: instance.services.events,
    journal: instance.services.studio.journal,
    opencodeGoAdapter: spy,
  })
  let started = false
  const startWorker = () => {
    if (started) return
    started = true
    worker.start()
  }
  context.after(async () => {
    await worker.close()
    await instance.close()
  })
  const { app } = instance

  // Seed catalog so the fixed Go model row exists for Bot binding, but keep our
  // worker stopped while the first turn is queued against Bot v1.
  dataOf(await read(app, '/api/v1/studio/targets'))
  const bot = await createBot(app, {
    name: 'Go Snapshot Role Bot',
    bio: 'GO_BIO_MUST_NOT_BE_INSTRUCTIONS',
    instructions: 'GO_SNAPSHOT_ROLE_V1',
    modelId: OPENCODE_GO_MODEL_ID,
  })
  const conversationId = await createConversation(app)
  const first = await submitInput(app, conversationId, {
    expectedConversationRevision: 0,
    input: {
      clientId: 'go-role-snapshot-1',
      body: 'FIRST_GO_BODY',
      target: { kind: 'bot', id: bot.id, version: 1 },
      route: 'reply',
      projectIds: [],
    },
  })
  assert.ok(first.generationId)
  // Change the mutable profile after the turn was accepted. The selected v1
  // snapshot must still drive this generation.
  const botV2 = await updateBot(app, bot.id, {
    expectedVersion: 1,
    instructions: 'GO_SNAPSHOT_ROLE_V2',
  })
  assert.equal(botV2.version, 2)
  startWorker()
  const firstResult = await waitGeneration(app, conversationId, 'go-role-snapshot-1', ['completed'])
  assert.equal(firstResult.generation.usage.source, 'provider')
  assert.equal(requests.length, 1)
  assert.equal(requests[0]!.target.kind, 'bot')
  assert.equal(requests[0]!.target.version, 1)
  assert.equal(requests[0]!.roleInstructions, 'GO_SNAPSHOT_ROLE_V1')
  assert.ok(!String(requests[0]!.roleInstructions).includes('GO_SNAPSHOT_ROLE_V2'))
  assert.ok(!JSON.stringify(requests[0]).includes('GO_BIO_MUST_NOT_BE_INSTRUCTIONS'))

  const second = await submitInput(app, conversationId, {
    expectedConversationRevision: first.conversationRevision,
    input: {
      clientId: 'go-role-snapshot-2',
      body: 'SECOND_GO_BODY',
      target: { kind: 'bot', id: bot.id, version: 2 },
      route: 'reply',
      projectIds: [],
    },
  })
  assert.ok(second.generationId)
  await waitGeneration(app, conversationId, 'go-role-snapshot-2', ['completed'])
  assert.equal(requests.length, 2)
  assert.equal(requests[1]!.roleInstructions, 'GO_SNAPSHOT_ROLE_V2')
  assert.ok(!JSON.stringify(requests[1]!.history).includes('GO_SNAPSHOT_ROLE_V1'))

  const direct = await submitInput(app, conversationId, {
    expectedConversationRevision: second.conversationRevision,
    input: {
      clientId: 'go-role-direct',
      body: 'DIRECT_MODEL_BODY',
      target: GO_TARGET,
      route: 'reply',
      projectIds: [],
    },
  })
  assert.ok(direct.generationId)
  await waitGeneration(app, conversationId, 'go-role-direct', ['completed'])
  assert.equal(requests.length, 3)
  assert.equal(requests[2]!.target.kind, 'model')
  assert.equal(requests[2]!.roleInstructions, undefined)
})
