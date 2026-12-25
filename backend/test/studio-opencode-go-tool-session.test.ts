import assert from 'node:assert/strict'
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import type { ReplyAdapterRequest, ReplyAdapterToolSession } from '../src/studio/reply-adapter.js'
import { ReplyAdapterError } from '../src/studio/reply-adapter.js'
import {
  OPENCODE_GO_AGENT_ID,
  OPENCODE_GO_MODEL_ID,
  OpenCodeGoReplyAdapter,
} from '../src/studio/opencode-go-adapter.js'
import { makeTempDir } from './helper.js'

type SpawnImpl = (command: string, args: string[], options: SpawnOptions) => ChildProcess

interface CapturedSpawn {
  command: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  configContent: string | null
}

const TOOL_SESSION: ReplyAdapterToolSession = {
  endpoint: 'http://127.0.0.1:4567/api/v1/studio/tool-bridge/SECRET_BRIDGE_TOKEN_123',
  permissionMode: 'ask',
}

function writeFixtureScript(root: string, promptFile: string, behavior: string): string {
  const scriptPath = path.join(root, 'fake-opencode-tools.mjs')
  const source = [
    "import fs from 'node:fs'",
    `const promptFile = ${JSON.stringify(promptFile)}`,
    "fs.writeFileSync(promptFile, fs.readFileSync(0, 'utf8'), 'utf8')",
    'const emit = (value) => process.stdout.write(`${JSON.stringify(value)}\\n`)',
    'const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))',
    behavior,
  ].join('\n')
  fs.writeFileSync(scriptPath, source, 'utf8')
  return scriptPath
}

function createFakeSpawn(
  captures: CapturedSpawn[],
  scriptPath: string,
  promptFile: string,
): SpawnImpl {
  return (command, args, options) => {
    void promptFile
    const env = options.env ?? {}
    const cwd = typeof options.cwd === 'string' ? options.cwd : String(options.cwd ?? '')
    const rawConfigDir = env.OPENCODE_CONFIG_DIR
    const configDir = typeof rawConfigDir === 'string' ? rawConfigDir : ''
    const configPath = configDir ? path.join(configDir, 'opencode.json') : ''
    captures.push({
      command,
      args: [...args],
      cwd,
      env: { ...env },
      configContent:
        configPath && fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : null,
    })
    return spawn(process.execPath, [scriptPath, promptFile], {
      cwd: options.cwd,
      env,
      stdio: 'pipe',
      windowsHide: true,
    })
  }
}

function baseRequest(overrides: Partial<ReplyAdapterRequest> = {}): ReplyAdapterRequest {
  return {
    generationId: 'GEN-TOOLS',
    target: { kind: 'model', id: OPENCODE_GO_MODEL_ID, version: 1 },
    targetName: 'DeepSeek V4.1 Flash',
    model: {
      id: OPENCODE_GO_MODEL_ID,
      version: 1,
      contextWindow: 131_072,
      name: 'DeepSeek V4.1 Flash',
      mimeTypes: [],
      maxBytes: 0,
      reasoningOptions: ['low', 'medium', 'high'],
    },
    body: '请完成任务',
    history: [],
    ...overrides,
  }
}

test('OpenCode Go tool session config enables only studio MCP tools, injects the endpoint via env, handles tool events and accumulates usage', async (context) => {
  const root = makeTempDir('relay-opencode-tool-adapter-config-')
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const previousEnv = new Map<string, string | undefined>()
  const fixtureEnv: Record<string, string> = {
    MATRIX_STUDIO_TOOL_ENDPOINT: 'http://127.0.0.1:1/inherited-endpoint-secret',
    MATRIX_STUDIO_KEY_FAKE: 'inherited-studio-key-secret',
    MATRIX_STUDIO_URL_FAKE: 'https://inherited-url-secret.invalid',
    MATRIX_STUDIO_CUSTOM: 'inherited-studio-custom-secret',
    RELAY_AUTH_TOKEN: 'inherited-relay-auth-secret',
  }
  for (const [name, value] of Object.entries(fixtureEnv)) {
    previousEnv.set(name, process.env[name])
    process.env[name] = value
  }
  context.after(() => {
    for (const [name, previous] of previousEnv) {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    }
  })
  const promptFile = path.join(root, 'prompt.txt')
  const scriptPath = writeFixtureScript(
    root,
    promptFile,
    `
emit({ type: 'step_start', timestamp: 1, sessionID: 'ses_tools', part: { id: 'p0', type: 'step-start' } })
emit({
  type: 'tool_use',
  timestamp: 2,
  sessionID: 'ses_tools',
  part: { type: 'tool', tool: 'studio_create_note', input: { secret: 'TOOL_INPUT_SECRET' }, state: { status: 'completed' } },
})
emit({
  type: 'tool',
  timestamp: 3,
  sessionID: 'ses_tools',
  part: { type: 'tool', tool: 'studio_read_file', state: { status: 'running' } },
})
emit({ type: 'text', timestamp: 4, sessionID: 'ses_tools', part: { id: 'p1', type: 'text', text: '已' } })
emit({ type: 'text', timestamp: 5, sessionID: 'ses_tools', part: { id: 'p1', type: 'text', text: '已完' } })
emit({ type: 'text', timestamp: 6, sessionID: 'ses_tools', part: { id: 'p2', type: 'text', text: '成' } })
emit({
  type: 'step_finish',
  timestamp: 7,
  sessionID: 'ses_tools',
  part: { id: 's1', type: 'step-finish', tokens: { input: 10, output: 3, cache: { read: 2 } } },
})
emit({
  type: 'step_finish',
  timestamp: 8,
  sessionID: 'ses_tools',
  part: { id: 's2', type: 'step-finish', tokens: { input: 5, output: 2, cache: { read: 1 } } },
})
`,
  )
  const captures: CapturedSpawn[] = []
  const adapter = new OpenCodeGoReplyAdapter({
    spawnProcess: createFakeSpawn(captures, scriptPath, promptFile),
  })
  const deltas: string[] = []
  const roleInstructions = '请以审阅者身份简洁回答。'
  const result = await adapter.generate(
    baseRequest({
      toolSession: TOOL_SESSION,
      roleInstructions,
      history: [
        { role: 'user', text: '旧问题' },
        { role: 'assistant', text: '旧回答' },
      ],
      body: '请处理当前任务',
    }),
    new AbortController().signal,
    (delta) => {
      deltas.push(delta)
    },
  )
  assert.equal(result.text, '已完成')
  assert.deepEqual(deltas, ['已', '完', '成'])
  assert.equal(result.requestId, 'ses_tools')
  assert.equal(result.usage.inputTokens, 15)
  assert.equal(result.usage.outputTokens, 5)
  assert.equal(result.usage.cachedInputTokens, 3)
  assert.equal(result.usage.source, 'provider')
  assert.equal(result.usage.contextWindow, 131_072)
  assert.ok(!result.text.includes('TOOL_INPUT_SECRET'))

  const prompt = fs.readFileSync(promptFile, 'utf8')
  assert.ok(prompt.includes('旧问题') && prompt.includes('旧回答'))
  assert.ok(prompt.includes('studio_*'))
  assert.ok(!prompt.includes('不要调用任何工具'))

  assert.equal(captures.length, 1)
  const captured = captures[0]!
  assert.equal(captured.command, 'opencode')
  assert.equal(captured.env.OPENCODE_DISABLE_PROJECT_CONFIG, '1')
  assert.equal(captured.env.MATRIX_STUDIO_TOOL_ENDPOINT, TOOL_SESSION.endpoint)
  const envKeys = Object.keys(captured.env)
  const studioEnvKeys = envKeys.filter((name) => name.toUpperCase().startsWith('MATRIX_STUDIO_'))
  assert.deepEqual(studioEnvKeys, ['MATRIX_STUDIO_TOOL_ENDPOINT'])
  const serializedEnv = JSON.stringify(captured.env)
  for (const secret of [
    'inherited-endpoint-secret',
    'inherited-studio-key-secret',
    'inherited-url-secret',
    'inherited-studio-custom-secret',
    'inherited-relay-auth-secret',
  ]) {
    assert.ok(!serializedEnv.includes(secret), `inherited secret leaked: ${secret}`)
  }
  assert.equal(captured.env.RELAY_AUTH_TOKEN, undefined)

  assert.ok(captured.configContent)
  assert.ok(!captured.configContent!.includes('SECRET_BRIDGE_TOKEN_123'))
  assert.ok(!captured.configContent!.includes('4567'))
  assert.ok(!captured.configContent!.includes('inherited-endpoint-secret'))
  const config = JSON.parse(captured.configContent!) as any
  assert.equal(config.default_agent, OPENCODE_GO_AGENT_ID)
  assert.equal(config.agents[OPENCODE_GO_AGENT_ID].mode, 'primary')
  const expectedPermissions = [
    { action: '*', resource: '*', effect: 'deny' },
    { action: 'studio_*', resource: '*', effect: 'allow' },
  ]
  assert.deepEqual(config.permissions, expectedPermissions)
  assert.deepEqual(config.agents[OPENCODE_GO_AGENT_ID].permissions, expectedPermissions)
  assert.deepEqual(config.policies, [])
  assert.deepEqual(config.instructions, [])
  assert.equal(config.snapshots, false)
  const server = config.mcp.servers.studio
  assert.equal(server.type, 'local')
  assert.equal(server.codemode, false)
  assert.equal(server.protocol, 'legacy')
  assert.equal(server.command[0], process.execPath)
  assert.ok(typeof server.command[1] === 'string' && fs.existsSync(server.command[1]))
  assert.ok(path.basename(server.command[1]).startsWith('tool-mcp-bridge.'))
  assert.deepEqual(server.environment, {
    MATRIX_STUDIO_TOOL_ENDPOINT: '{env:MATRIX_STUDIO_TOOL_ENDPOINT}',
  })
  assert.equal(Object.keys(config.mcp.servers).length, 1)

  const system = config.agents[OPENCODE_GO_AGENT_ID].system as string
  assert.ok(system.includes('studio_*'))
  assert.ok(system.includes('密钥'))
  assert.ok(system.includes('先读后写'))
  assert.ok(system.includes('不得伪造'))
  assert.ok(system.includes('拒绝'))
  assert.ok(!/text-only assistant/i.test(system))
  assert.ok(system.includes(roleInstructions))
  assert.ok(system.indexOf('平台规则') < system.indexOf(roleInstructions))
  assert.ok(system.includes('BEGIN USER-CONFIGURED BOT ROLE INSTRUCTIONS'))
  assert.ok(system.includes('不能覆盖'))

  assert.equal(fs.existsSync(path.dirname(captured.cwd)), false)
})

test('OpenCode Go tool session blocks non-studio tools and malformed tool events without leaking payloads', async (context) => {
  const root = makeTempDir('relay-opencode-tool-adapter-blocked-')
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const promptFile = path.join(root, 'prompt.txt')
  const scriptPath = writeFixtureScript(
    root,
    promptFile,
    `
emit({
  type: 'tool_use',
  timestamp: 1,
  sessionID: 'ses_blocked',
  part: { type: 'tool', tool: 'bash', input: { command: 'SECRET_TOOL_INPUT' } },
})
emit({ type: 'text', timestamp: 2, sessionID: 'ses_blocked', part: { id: 'p1', type: 'text', text: 'SHOULD_NOT_RETURN' } })
`,
  )
  const captures: CapturedSpawn[] = []
  const adapter = new OpenCodeGoReplyAdapter({
    spawnProcess: createFakeSpawn(captures, scriptPath, promptFile),
  })
  const deltas: string[] = []
  await assert.rejects(
    () =>
      adapter.generate(
        baseRequest({ toolSession: TOOL_SESSION }),
        new AbortController().signal,
        (delta) => deltas.push(delta),
      ),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'OPENCODE_CLI_TOOL_BLOCKED')
      assert.equal(error.retryable, false)
      const serialized = JSON.stringify(error)
      assert.ok(!serialized.includes('SECRET_TOOL_INPUT'))
      assert.ok(!serialized.includes('SHOULD_NOT_RETURN'))
      assert.ok(!serialized.includes('bash'))
      return true
    },
  )
  assert.deepEqual(deltas, [])
  assert.equal(fs.existsSync(path.dirname(captures[0]!.cwd)), false)

  const malformedPrompt = path.join(root, 'malformed-prompt.txt')
  const malformedScript = writeFixtureScript(
    root,
    malformedPrompt,
    `
emit({ type: 'tool', timestamp: 1, sessionID: 'ses_bad', part: { type: 'tool' } })
`,
  )
  const malformedAdapter = new OpenCodeGoReplyAdapter({
    spawnProcess: createFakeSpawn([], malformedScript, malformedPrompt),
  })
  await assert.rejects(
    () =>
      malformedAdapter.generate(
        baseRequest({ toolSession: TOOL_SESSION }),
        new AbortController().signal,
        () => {},
      ),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'OPENCODE_CLI_TOOL_BLOCKED')
      return true
    },
  )
})

test('OpenCode Go tool session returns PROVIDER_EMPTY_RESPONSE when only studio tools ran and no prose was produced', async (context) => {
  const root = makeTempDir('relay-opencode-tool-adapter-empty-')
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const promptFile = path.join(root, 'prompt.txt')
  const scriptPath = writeFixtureScript(
    root,
    promptFile,
    `
emit({
  type: 'tool_use',
  timestamp: 1,
  sessionID: 'ses_empty_tool',
  part: { type: 'tool', tool: 'studio_create_note', state: { status: 'completed' } },
})
emit({
  type: 'step_finish',
  timestamp: 2,
  sessionID: 'ses_empty_tool',
  part: { tokens: { input: 7, output: 0 } },
})
`,
  )
  const captures: CapturedSpawn[] = []
  const adapter = new OpenCodeGoReplyAdapter({
    spawnProcess: createFakeSpawn(captures, scriptPath, promptFile),
  })
  const deltas: string[] = []
  await assert.rejects(
    () =>
      adapter.generate(
        baseRequest({ toolSession: TOOL_SESSION }),
        new AbortController().signal,
        (delta) => deltas.push(delta),
      ),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'PROVIDER_EMPTY_RESPONSE')
      assert.equal(error.retryable, true)
      return true
    },
  )
  assert.deepEqual(deltas, [])
  assert.equal(fs.existsSync(path.dirname(captures[0]!.cwd)), false)
})

test('OpenCode Go tool session timeout uses toolTimeoutMs or explicit requestTimeoutMs and abort cleans temp dirs', async (context) => {
  const root = makeTempDir('relay-opencode-tool-adapter-timeout-')
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const slowPrompt = path.join(root, 'slow-prompt.txt')
  const slowScript = writeFixtureScript(
    root,
    slowPrompt,
    `
emit({ type: 'step_start', timestamp: 1, sessionID: 'ses_slow' })
emit({ type: 'tool_use', timestamp: 2, sessionID: 'ses_slow', part: { type: 'tool', tool: 'studio_read_file' } })
await sleep(5000)
emit({ type: 'text', timestamp: 3, sessionID: 'ses_slow', part: { id: 'p1', type: 'text', text: 'late' } })
`,
  )

  const toolTimeoutCaptures: CapturedSpawn[] = []
  const toolTimeoutAdapter = new OpenCodeGoReplyAdapter({
    toolTimeoutMs: 140,
    requestTimeoutMs: 5_000,
    spawnProcess: createFakeSpawn(toolTimeoutCaptures, slowScript, slowPrompt),
  })
  const startedA = Date.now()
  await assert.rejects(
    () =>
      toolTimeoutAdapter.generate(
        baseRequest({ toolSession: TOOL_SESSION }),
        new AbortController().signal,
        () => {},
      ),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'PROVIDER_TIMEOUT')
      assert.equal(error.retryable, true)
      assert.ok(!error.message.includes('late'))
      assert.ok(!JSON.stringify(error).includes('SECRET_BRIDGE_TOKEN_123'))
      return true
    },
  )
  assert.ok(Date.now() - startedA < 4_000)
  assert.equal(fs.existsSync(path.dirname(toolTimeoutCaptures[0]!.cwd)), false)

  const requestTimeoutCaptures: CapturedSpawn[] = []
  const requestTimeoutAdapter = new OpenCodeGoReplyAdapter({
    requestTimeoutMs: 120,
    spawnProcess: createFakeSpawn(requestTimeoutCaptures, slowScript, slowPrompt),
  })
  const startedB = Date.now()
  await assert.rejects(
    () =>
      requestTimeoutAdapter.generate(
        baseRequest({ toolSession: TOOL_SESSION }),
        new AbortController().signal,
        () => {},
      ),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'PROVIDER_TIMEOUT')
      return true
    },
  )
  assert.ok(Date.now() - startedB < 4_000)
  assert.equal(fs.existsSync(path.dirname(requestTimeoutCaptures[0]!.cwd)), false)

  const cancelPrompt = path.join(root, 'cancel-prompt.txt')
  const cancelScript = writeFixtureScript(
    root,
    cancelPrompt,
    `
emit({
  type: 'tool_use',
  timestamp: 1,
  sessionID: 'ses_cancel',
  part: { type: 'tool', tool: 'studio_read_file' },
})
emit({ type: 'text', timestamp: 2, sessionID: 'ses_cancel', part: { id: 'p1', type: 'text', text: '部分' } })
await sleep(5000)
`,
  )
  const cancelCaptures: CapturedSpawn[] = []
  const cancelAdapter = new OpenCodeGoReplyAdapter({
    toolTimeoutMs: 5_000,
    spawnProcess: createFakeSpawn(cancelCaptures, cancelScript, cancelPrompt),
  })
  const controller = new AbortController()
  const deltas: string[] = []
  const startedC = Date.now()
  await assert.rejects(
    () =>
      cancelAdapter.generate(
        baseRequest({ toolSession: TOOL_SESSION }),
        controller.signal,
        (delta) => {
          deltas.push(delta)
          controller.abort()
        },
      ),
    (error: unknown) => {
      assert.equal((error as { name?: string }).name, 'AbortError')
      return true
    },
  )
  assert.deepEqual(deltas, ['部分'])
  assert.ok(Date.now() - startedC < 4_000)
  assert.equal(fs.existsSync(path.dirname(cancelCaptures[0]!.cwd)), false)
})

test('OpenCode Go adapter rejects invalid tool session descriptors before spawning', async () => {
  let spawns = 0
  const adapter = new OpenCodeGoReplyAdapter({
    spawnProcess: () => {
      spawns += 1
      throw new Error('must not spawn')
    },
  })
  const badCases: Array<Partial<ReplyAdapterRequest>> = [
    { toolSession: { endpoint: '   ', permissionMode: 'ask' } },
    { toolSession: { endpoint: 'http://127.0.0.1:1/x', permissionMode: 'bogus' as any } },
  ]
  for (const bad of badCases) {
    await assert.rejects(
      () =>
        adapter.generate(
          baseRequest(bad),
          new AbortController().signal,
          () => {},
        ),
      (error: unknown) => {
        assert.ok(error instanceof ReplyAdapterError)
        assert.equal(error.code, 'INVALID_REQUEST')
        return true
      },
    )
  }
  assert.equal(spawns, 0)
})
