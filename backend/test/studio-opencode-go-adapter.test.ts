import assert from 'node:assert/strict'
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { ReplyAdapterRequest } from '../src/studio/reply-adapter.js'
import { ReplyAdapterError } from '../src/studio/reply-adapter.js'
import {
  OPENCODE_GO_AGENT_ID,
  OPENCODE_GO_MODEL_ID,
  OPENCODE_GO_MODEL_REF,
  OPENCODE_TEMP_UNAVAILABLE_CODE,
  OPENCODE_TEMP_UNAVAILABLE_MESSAGE,
  OpenCodeGoReplyAdapter,
} from '../src/studio/opencode-go-adapter.js'
import { makeTempDir } from './helper.js'

const FIXED_ARGS = [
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

type SpawnImpl = (command: string, args: string[], options: SpawnOptions) => ChildProcess

interface CapturedSpawn {
  command: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  configContent: string | null
  workEntries: string[]
  rootMode: number | null
}

function writeFixtureScript(
  root: string,
  promptFile: string,
  behavior: string,
): string {
  const scriptPath = path.join(root, 'fake-opencode.mjs')
  const source = [
    "import fs from 'node:fs'",
    "import path from 'node:path'",
    `const promptFile = ${JSON.stringify(promptFile)}`,
    "const input = fs.readFileSync(0, 'utf8')",
    "fs.writeFileSync(promptFile, input, 'utf8')",
    "const emit = (value) => process.stdout.write(`${JSON.stringify(value)}\\n`)",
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
    const env = options.env ?? {}
    const cwd = typeof options.cwd === 'string' ? options.cwd : String(options.cwd ?? '')
    const rawConfigDir = env.OPENCODE_CONFIG_DIR
    const configDir = typeof rawConfigDir === 'string' ? rawConfigDir : ''
    const configPath = configDir ? path.join(configDir, 'opencode.json') : ''
    const tempRoot = cwd ? path.dirname(cwd) : ''
    captures.push({
      command,
      args: [...args],
      cwd,
      env: { ...env },
      configContent:
        configPath && fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : null,
      workEntries: cwd && fs.existsSync(cwd) ? fs.readdirSync(cwd) : [],
      rootMode:
        tempRoot && fs.existsSync(tempRoot) ? fs.statSync(tempRoot).mode & 0o777 : null,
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
    generationId: 'GEN-OPENCODE-GO',
    target: { kind: 'model', id: OPENCODE_GO_MODEL_ID, version: 1 },
    targetName: 'DeepSeek V4.1 Flash',
    model: {
      id: OPENCODE_GO_MODEL_ID,
      version: 1,
      contextWindow: 16_384,
      name: 'DeepSeek V4.1 Flash',
      mimeTypes: [],
      maxBytes: 0,
      reasoningOptions: ['low', 'medium', 'high'],
    },
    body: '请只回复：OK',
    history: [],
    ...overrides,
  }
}

function assertNoSecrets(value: unknown, secrets: string[]): void {
  const serialized = JSON.stringify(value)
  for (const secret of secrets) {
    assert.ok(!serialized.includes(secret), `leaked secret: ${secret}`)
  }
}

function useTempEnv(
  context: { after: (fn: () => unknown) => void },
  tempDir: string,
): () => void {
  const names = ['TEMP', 'TMP', 'TMPDIR']
  const previous = new Map(names.map((name) => [name, process.env[name]]))
  for (const name of names) process.env[name] = tempDir
  let restored = false
  const restore = () => {
    if (restored) return
    restored = true
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
  context.after(restore)
  return restore
}

const SUCCESS_BEHAVIOR = `
const sessionID = 'ses_fake_opencode_go_123'
const part = (id, type, text) => ({ id, sessionID, messageID: 'msg_1', type, text, time: { start: 1, end: 2 } })
emit({ type: 'step_start', timestamp: 1, sessionID, part: { id: 'p0', sessionID, type: 'step-start' } })
emit({ type: 'reasoning', timestamp: 2, sessionID, part: { id: 'r0', sessionID, type: 'reasoning', text: 'PRIVATE_REASONING_SECRET' } })
const first = JSON.stringify({ type: 'text', timestamp: 3, sessionID, part: part('p1', 'text', '你好') }) + '\\n'
process.stdout.write(first.slice(0, 13))
await sleep(15)
process.stdout.write(first.slice(13))
await sleep(15)
emit({ type: 'text', timestamp: 4, sessionID, part: part('p1', 'text', '你好！') })
await sleep(15)
emit({ type: 'text', timestamp: 5, sessionID, part: part('p2', 'text', '，世界') })
emit({
  type: 'step_finish',
  timestamp: 6,
  sessionID,
  part: {
    id: 'p3',
    sessionID,
    type: 'step-finish',
    reason: 'stop',
    cost: 0,
    tokens: { input: 21, output: 5, reasoning: 7, cache: { read: 3, write: 0 } },
  },
})
`

test('OpenCode Go adapter invokes the fixed CLI safely, streams text, reports real usage and cleans up', async (context) => {
  const root = makeTempDir('relay-opencode-go-adapter-success-')
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const previousRelayCommand = process.env.RELAY_OPENCODE_COMMAND
  const previousInlineConfig = process.env.OPENCODE_CONFIG_CONTENT
  const previousPermission = process.env.OPENCODE_PERMISSION
  const previousConfigDir = process.env.OPENCODE_CONFIG_DIR
  const fakeEnvEntries: Array<[string, string]> = [
    ['MATRIX_STUDIO_KEY_FAKE', 'studio-key-secret-fake'],
    ['matrix_studio_key_lower', 'studio-key-lower-fake'],
    ['MATRIX_STUDIO_URL_FAKE', 'https://studio-url-secret.invalid'],
    ['MaTrIx_StUdIo_UrL_Mixed', 'https://mixed-url-secret.invalid'],
    ['RELAY_AUTH_TOKEN', 'relay-auth-secret-fake'],
    ['OPENCODE_GO_TEST_LOGIN_MARKER', 'keep-cli-login-marker'],
  ]
  const previousFakeEnv = new Map<string, string | undefined>()
  for (const [name] of fakeEnvEntries) previousFakeEnv.set(name, process.env[name])
  process.env.RELAY_OPENCODE_COMMAND = path.join(root, 'must-not-be-used.exe')
  process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ permissions: [] })
  process.env.OPENCODE_PERMISSION = '{"*":"allow"}'
  process.env.OPENCODE_CONFIG_DIR = path.join(root, 'inherited-config')
  for (const [name, value] of fakeEnvEntries) process.env[name] = value
  context.after(() => {
    if (previousRelayCommand === undefined) delete process.env.RELAY_OPENCODE_COMMAND
    else process.env.RELAY_OPENCODE_COMMAND = previousRelayCommand
    if (previousInlineConfig === undefined) delete process.env.OPENCODE_CONFIG_CONTENT
    else process.env.OPENCODE_CONFIG_CONTENT = previousInlineConfig
    if (previousPermission === undefined) delete process.env.OPENCODE_PERMISSION
    else process.env.OPENCODE_PERMISSION = previousPermission
    if (previousConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
    else process.env.OPENCODE_CONFIG_DIR = previousConfigDir
    for (const [name] of fakeEnvEntries) {
      const previous = previousFakeEnv.get(name)
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    }
  })
  const promptFile = path.join(root, 'prompt.txt')
  const scriptPath = writeFixtureScript(root, promptFile, SUCCESS_BEHAVIOR)
  const captures: CapturedSpawn[] = []
  const adapter = new OpenCodeGoReplyAdapter({
    spawnProcess: createFakeSpawn(captures, scriptPath, promptFile),
  })
  const deltas: string[] = []
  const history = [
    { role: 'user' as const, text: '旧问题：1+1=?' },
    { role: 'assistant' as const, text: '旧回答：2' },
  ]
  const body = '请回答 "a; $(echo injected)" 并解释 `2+2`'
  const result = await adapter.generate(
    baseRequest({
      body,
      history,
      reasoningEffort: 'auto',
    }),
    new AbortController().signal,
    (delta) => {
      deltas.push(delta)
    },
  )

  assert.equal(captures.length, 1)
  const captured = captures[0]!
  assert.equal(captured.command, 'opencode')
  assert.deepEqual(captured.args, FIXED_ARGS)
  assert.ok(!captured.args.includes('--auto'))
  assert.ok(!captured.args.includes('--session'))
  assert.ok(!captured.args.includes('--continue'))
  assert.ok(!captured.args.includes(body))
  assert.ok(captured.args.every((arg) => !arg.includes('$(echo injected)')))
  assert.equal(captured.workEntries.length, 0, 'workspace must start as an empty directory')
  assert.ok(!captured.cwd.startsWith(path.resolve(process.cwd())), 'workspace must not be the repository')
  assert.equal(captured.env.OPENCODE_DISABLE_PROJECT_CONFIG, '1')
  assert.equal(captured.env.OPENCODE_DISABLE_AUTOUPDATE, '1')
  assert.equal(captured.env.OPENCODE_CONFIG, undefined)
  assert.equal(captured.env.OPENCODE_CONFIG_CONTENT, undefined)
  assert.equal(captured.env.OPENCODE_PERMISSION, undefined)
  const controlledTempDir = path.join(path.dirname(captured.cwd), 'tmp')
  assert.equal(path.resolve(captured.env.TEMP ?? ''), controlledTempDir)
  assert.equal(path.resolve(captured.env.TMP ?? ''), controlledTempDir)
  assert.equal(path.resolve(captured.env.TMPDIR ?? ''), controlledTempDir)
  const tempEnvKeys = Object.keys(captured.env).filter((name) =>
    ['TEMP', 'TMP', 'TMPDIR'].includes(name.toUpperCase()),
  )
  assert.deepEqual(tempEnvKeys.toSorted(), ['TEMP', 'TMP', 'TMPDIR'])
  const serializedEnv = JSON.stringify(captured.env)
  for (const secret of [
    'studio-key-secret-fake',
    'studio-key-lower-fake',
    'https://studio-url-secret.invalid',
    'https://mixed-url-secret.invalid',
    'relay-auth-secret-fake',
  ]) {
    assert.ok(!serializedEnv.includes(secret), `backend secret leaked to CLI: ${secret}`)
  }
  for (const name of Object.keys(captured.env)) {
    const upper = name.toUpperCase()
    assert.ok(!upper.startsWith('MATRIX_STUDIO_KEY_'), `unfiltered env key ${name}`)
    assert.ok(!upper.startsWith('MATRIX_STUDIO_URL_'), `unfiltered env key ${name}`)
    assert.notEqual(upper, 'RELAY_AUTH_TOKEN')
  }
  assert.equal(captured.env.OPENCODE_GO_TEST_LOGIN_MARKER, 'keep-cli-login-marker')
  for (const loginEnvName of ['USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA']) {
    if (process.env[loginEnvName] !== undefined) {
      assert.equal(
        captured.env[loginEnvName],
        process.env[loginEnvName],
        `${loginEnvName} must stay available for the CLI's own login state`,
      )
    }
  }
  const configDir = captured.env.OPENCODE_CONFIG_DIR
  assert.ok(typeof configDir === 'string' && configDir.length > 0)
  assert.notEqual(configDir, path.join(root, 'inherited-config'))
  assert.notEqual(configDir, captured.cwd)
  assert.equal(path.dirname(configDir!), path.dirname(captured.cwd))
  assert.ok(captured.configContent)
  const config = JSON.parse(captured.configContent!) as any
  assert.deepEqual(config.permissions, [{ action: '*', resource: '*', effect: 'deny' }])
  assert.deepEqual(config.agents[OPENCODE_GO_AGENT_ID].permissions, [
    { action: '*', resource: '*', effect: 'deny' },
  ])
  assert.equal(config.agents[OPENCODE_GO_AGENT_ID].mode, 'primary')
  assert.equal(config.default_agent, OPENCODE_GO_AGENT_ID)
  assert.deepEqual(config.instructions, [])
  assert.equal(config.snapshots, false)
  for (const action of ['tool.use', 'mcp.use', 'skill.use', 'plugin.use']) {
    assert.ok(
      config.policies.some(
        (rule: any) => rule.action === action && rule.resource === '*' && rule.effect === 'deny',
      ),
      `missing deny policy for ${action}`,
    )
  }

  const prompt = fs.readFileSync(promptFile, 'utf8')
  assert.ok(prompt.includes('旧问题：1+1=?'))
  assert.ok(prompt.includes('旧回答：2'))
  assert.ok(prompt.includes(body))
  assert.ok(prompt.indexOf('旧问题：1+1=?') < prompt.indexOf('旧回答：2'))
  assert.ok(prompt.indexOf('旧回答：2') < prompt.indexOf(body))

  assert.deepEqual(deltas, ['你好', '！', '，世界'])
  assert.equal(result.text, '你好！，世界')
  assert.equal(result.requestId, 'ses_fake_opencode_go_123')
  assert.equal(result.usage.inputTokens, 21)
  assert.equal(result.usage.outputTokens, 5)
  assert.equal(result.usage.cachedInputTokens, 3)
  assert.equal(result.usage.contextWindow, 16_384)
  assert.equal(result.usage.source, 'provider')
  assert.ok((result.usage.generationMs ?? 0) > 0)
  assertNoSecrets({ deltas, result }, ['PRIVATE_REASONING_SECRET'])
  assert.equal(fs.existsSync(path.dirname(captured.cwd)), false, 'temporary root must be removed')
  assert.equal(fs.existsSync(captured.cwd), false)
  assert.equal(fs.existsSync(configDir!), false)
})

test('OpenCode Go adapter rejects attachments, unsupported parameters and wrong model without spawning', async () => {
  let spawns = 0
  const adapter = new OpenCodeGoReplyAdapter({
    spawnProcess: () => {
      spawns += 1
      throw new Error('must not spawn')
    },
  })
  const signal = new AbortController().signal
  const cases: Array<{ request: Partial<ReplyAdapterRequest>; code: string }> = [
    {
      request: { model: { ...baseRequest().model, id: 'mdl-other' } },
      code: 'INVALID_REQUEST',
    },
    {
      request: {
        attachments: [
          { id: 'ATT-1', mime: 'image/png', filename: 'a.png', bytes: Uint8Array.from([1, 2, 3]) },
        ],
      },
      code: 'CAPABILITY_UNSUPPORTED',
    },
    {
      request: {
        attachments: [
          { id: 'ATT-2', mime: 'text/plain', filename: 'a.txt', bytes: Buffer.from('hello') },
        ],
      },
      code: 'CAPABILITY_UNSUPPORTED',
    },
    { request: { reasoningEffort: 'extreme' as any }, code: 'INVALID_REQUEST' },
    { request: { reasoningEffort: 'max' as any }, code: 'INVALID_REQUEST' },
    { request: { body: '   ' }, code: 'INVALID_REQUEST' },
  ]
  for (const entry of cases) {
    await assert.rejects(
      () => adapter.generate(baseRequest(entry.request), signal, () => {}),
      (error: unknown) => {
        assert.ok(error instanceof ReplyAdapterError)
        assert.equal(error.code, entry.code)
        assert.equal(error.retryable, false)
        return true
      },
    )
  }
  assert.equal(spawns, 0)
})

test('OpenCode Go adapter maps Studio reasoning effort to CLI model variants and omits suffix for auto', async (context) => {
  const root = makeTempDir('relay-opencode-go-adapter-variants-')
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const promptFile = path.join(root, 'prompt.txt')
  const scriptPath = writeFixtureScript(
    root,
    promptFile,
    `
emit({ type: 'step_start', timestamp: 1, sessionID: 'ses_variant' })
emit({ type: 'text', timestamp: 2, sessionID: 'ses_variant', part: { id: 'p1', type: 'text', text: 'OK' } })
emit({
  type: 'step_finish',
  timestamp: 3,
  sessionID: 'ses_variant',
  part: { id: 'p2', type: 'step-finish', tokens: { input: 4, output: 1, cache: { read: 0 } } },
})
`,
  )
  const captures: CapturedSpawn[] = []
  const adapter = new OpenCodeGoReplyAdapter({
    spawnProcess: createFakeSpawn(captures, scriptPath, promptFile),
  })
  const cases: Array<{ effort: ReplyAdapterRequest['reasoningEffort']; expected: string }> = [
    { effort: undefined, expected: OPENCODE_GO_MODEL_REF },
    { effort: 'auto', expected: OPENCODE_GO_MODEL_REF },
    { effort: 'low', expected: `${OPENCODE_GO_MODEL_REF}#low` },
    { effort: 'medium', expected: `${OPENCODE_GO_MODEL_REF}#high` },
    { effort: 'high', expected: `${OPENCODE_GO_MODEL_REF}#max` },
  ]
  for (const entry of cases) {
    const result = await adapter.generate(
      baseRequest(entry.effort === undefined ? {} : { reasoningEffort: entry.effort }),
      new AbortController().signal,
      () => {},
    )
    assert.equal(result.text, 'OK')
    assert.equal(result.usage.inputTokens, 4)
    assert.equal(result.usage.outputTokens, 1)
    assert.equal(result.usage.source, 'provider')
    const captured = captures.at(-1)!
    assert.equal(captured.args[captured.args.indexOf('--model') + 1], entry.expected)
    const config = JSON.parse(captured.configContent!) as any
    assert.equal(
      config.agents[OPENCODE_GO_AGENT_ID].system,
      'You are a text-only assistant. No tools, files, repositories, or external services are available. Answer the user message directly in plain text.',
    )
    assert.deepEqual(config.permissions, [{ action: '*', resource: '*', effect: 'deny' }])
    assert.equal(fs.existsSync(path.dirname(captured.cwd)), false, 'temporary root must be removed')
  }
  assert.equal(captures.length, cases.length)
  assert.ok(
    !captures[0]!.args.some((arg) => arg.includes('#')),
    'auto/undefined must not append a variant suffix',
  )
})

test('OpenCode Go adapter forces controlled TEMP/TMP/TMPDIR for the CLI even when parent temp is a file', async (context) => {
  const root = makeTempDir('relay-opencode-go-adapter-cli-temp-')
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const dataDir = path.join(root, 'data')
  const badParentTemp = path.join(root, 'temp-is-a-file')
  fs.writeFileSync(badParentTemp, 'not a directory', 'utf8')
  const restoreTemp = useTempEnv(context, badParentTemp)
  const promptFile = path.join(root, 'prompt.txt')
  const scriptPath = writeFixtureScript(
    root,
    promptFile,
    `
const tempValues = [process.env.TEMP, process.env.TMP, process.env.TMPDIR]
if (tempValues.some((value) => !value)) throw new Error('missing controlled temp env')
const resolvedTemps = new Set(tempValues.map((value) => path.resolve(value)))
if (resolvedTemps.size !== 1) throw new Error('TEMP/TMP/TMPDIR must point to one controlled directory')
const opencodeTempDir = path.join(process.env.TEMP, 'opencode')
fs.mkdirSync(opencodeTempDir, { recursive: true })
fs.writeFileSync(path.join(opencodeTempDir, 'probe.txt'), 'ok', 'utf8')
emit({ type: 'text', timestamp: 1, sessionID: 'ses_temp_env', part: { id: 'p1', type: 'text', text: 'TEMP_OK' } })
emit({
  type: 'step_finish',
  timestamp: 2,
  sessionID: 'ses_temp_env',
  part: { id: 'p2', type: 'step-finish', tokens: { input: 6, output: 2, cache: { read: 0 } } },
})
`,
  )
  const captures: CapturedSpawn[] = []
  const adapter = new OpenCodeGoReplyAdapter({
    dataDir,
    spawnProcess: createFakeSpawn(captures, scriptPath, promptFile),
  })
  let result
  try {
    result = await adapter.generate(baseRequest(), new AbortController().signal, () => {})
  } finally {
    restoreTemp()
  }
  assert.equal(result.text, 'TEMP_OK')
  assert.equal(captures.length, 1)
  const captured = captures[0]!
  const workspaceRoot = path.dirname(captured.cwd)
  const controlledTempDir = path.join(workspaceRoot, 'tmp')
  assert.equal(path.resolve(captured.env.TEMP ?? ''), controlledTempDir)
  assert.equal(path.resolve(captured.env.TMP ?? ''), controlledTempDir)
  assert.equal(path.resolve(captured.env.TMPDIR ?? ''), controlledTempDir)
  assert.notEqual(path.resolve(captured.env.TEMP ?? ''), path.resolve(badParentTemp))
  assert.equal(fs.existsSync(controlledTempDir), false, 'workspace tmp/opencode must be cleaned with root')
  assert.equal(fs.existsSync(workspaceRoot), false, 'temporary root must be removed')
  assert.equal(fs.existsSync(badParentTemp), true, 'parent temp file is untouched')
  assert.equal(fs.statSync(badParentTemp).isFile(), true)
})

test('OpenCode Go adapter prefers dataDir/tmp and succeeds even when TEMP is unusable', async (context) => {
  const root = makeTempDir('relay-opencode-go-adapter-datadir-')
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const dataDir = path.join(root, 'data')
  const unusableTemp = path.join(root, 'missing-temp-parent', 'tmp')
  const restoreTemp = useTempEnv(context, unusableTemp)
  const promptFile = path.join(root, 'prompt.txt')
  const scriptPath = writeFixtureScript(
    root,
    promptFile,
    `
emit({ type: 'text', timestamp: 1, sessionID: 'ses_data', part: { id: 'p1', type: 'text', text: 'DATA' } })
`,
  )
  const captures: CapturedSpawn[] = []
  const warnings: unknown[] = []
  const adapter = new OpenCodeGoReplyAdapter({
    dataDir,
    spawnProcess: createFakeSpawn(captures, scriptPath, promptFile),
    logger: { warn: (obj) => warnings.push(obj) },
  })
  try {
    const result = await adapter.generate(
      baseRequest({ reasoningEffort: 'low' }),
      new AbortController().signal,
      () => {},
    )
    assert.equal(result.text, 'DATA')
  } finally {
    restoreTemp()
  }
  assert.equal(captures.length, 1)
  const captured = captures[0]!
  const expectedTempRoot = path.join(dataDir, 'tmp')
  assert.equal(path.dirname(path.dirname(captured.cwd)), expectedTempRoot)
  assert.ok(captured.cwd.startsWith(expectedTempRoot + path.sep))
  assert.equal(fs.existsSync(expectedTempRoot), true)
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(expectedTempRoot).mode & 0o777, 0o700)
    assert.equal(captured.rootMode, 0o700)
  }
  assert.equal(fs.existsSync(path.dirname(captured.cwd)), false, 'temporary root must be removed')
  assert.deepEqual(warnings, [])
})

test('OpenCode Go adapter falls back to os.tmpdir when dataDir/tmp is unusable and sanitizes failure logs', async (context) => {
  const root = makeTempDir('relay-opencode-go-adapter-fallback-')
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const blocker = path.join(root, 'not-a-directory')
  fs.writeFileSync(blocker, 'blocker', 'utf8')
  const fallbackTemp = path.join(root, 'os-temp')
  fs.mkdirSync(fallbackTemp, { recursive: true })
  const restoreTemp = useTempEnv(context, fallbackTemp)
  const promptFile = path.join(root, 'prompt.txt')
  const scriptPath = writeFixtureScript(
    root,
    promptFile,
    `
emit({ type: 'text', timestamp: 1, sessionID: 'ses_fallback', part: { id: 'p1', type: 'text', text: 'FALLBACK' } })
`,
  )
  const captures: CapturedSpawn[] = []
  const warnings: unknown[] = []
  const adapter = new OpenCodeGoReplyAdapter({
    dataDir: blocker,
    spawnProcess: createFakeSpawn(captures, scriptPath, promptFile),
    logger: { warn: (obj) => warnings.push(obj) },
  })
  let result
  try {
    result = await adapter.generate(baseRequest(), new AbortController().signal, () => {})
  } finally {
    restoreTemp()
  }
  assert.equal(result.text, 'FALLBACK')
  assert.equal(captures.length, 1)
  const captured = captures[0]!
  assert.equal(path.dirname(path.dirname(captured.cwd)), fallbackTemp)
  assert.equal(fs.existsSync(path.dirname(captured.cwd)), false)
  assert.equal(warnings.length, 1)
  const logged = JSON.stringify(warnings)
  assert.match(logged, /dataDir/)
  assert.match(logged, /ENOTDIR|EEXIST|ENOENT/)
  assert.ok(!logged.includes(root), 'failure logs must not contain raw paths')
  assert.ok(!logged.includes('blocker'), 'failure logs must not contain raw filesystem messages')
})

test('OpenCode Go adapter reports a clear temp-unavailable error when every candidate fails', async (context) => {
  const root = makeTempDir('relay-opencode-go-adapter-tempfail-')
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const blocker = path.join(root, 'not-a-directory')
  fs.writeFileSync(blocker, 'blocker', 'utf8')
  const restoreTemp = useTempEnv(context, path.join(blocker, 'missing-temp'))
  let spawns = 0
  const warnings: unknown[] = []
  const adapter = new OpenCodeGoReplyAdapter({
    dataDir: blocker,
    spawnProcess: () => {
      spawns += 1
      throw new Error('must not spawn without a temp workspace')
    },
    logger: { warn: (obj) => warnings.push(obj) },
  })
  try {
    await assert.rejects(
      () => adapter.generate(baseRequest(), new AbortController().signal, () => {}),
      (error: unknown) => {
        assert.ok(error instanceof ReplyAdapterError)
        assert.equal(error.code, OPENCODE_TEMP_UNAVAILABLE_CODE)
        assert.equal(error.code, 'OPENCODE_TEMP_UNAVAILABLE')
        assert.equal(error.message, OPENCODE_TEMP_UNAVAILABLE_MESSAGE)
        assert.match(error.message, /无法创建 OpenCode 临时工作目录/)
        assert.match(error.message, /权限|磁盘空间/)
        assert.ok(!/未安装|未登录/.test(error.message))
        return true
      },
    )
  } finally {
    restoreTemp()
  }
  assert.equal(spawns, 0)
  assert.ok(warnings.length >= 1)
  const logged = JSON.stringify(warnings)
  assert.ok(!logged.includes(root), 'failure logs must not contain raw paths')
  assert.match(logged, /ENOENT|ENOTDIR|EEXIST/)
})

test('OpenCode Go adapter rejects pre-aborted signals before spawning', async () => {
  let spawns = 0
  const adapter = new OpenCodeGoReplyAdapter({
    spawnProcess: () => {
      spawns += 1
      throw new Error('must not spawn')
    },
  })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () => adapter.generate(baseRequest(), controller.signal, () => {}),
    (error: unknown) => {
      assert.equal((error as { name?: string }).name, 'AbortError')
      return true
    },
  )
  assert.equal(spawns, 0)
})

test('OpenCode Go adapter blocks tool-use events and never forwards provider secrets', async (context) => {
  const root = makeTempDir('relay-opencode-go-adapter-tool-')
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const promptFile = path.join(root, 'prompt.txt')
  const scriptPath = writeFixtureScript(
    root,
    promptFile,
    `
emit({ type: 'step_start', timestamp: 1, sessionID: 'ses_tool', part: { type: 'step-start' } })
emit({ type: 'tool_use', timestamp: 2, sessionID: 'ses_tool', part: { type: 'tool', tool: 'shell', input: { command: 'SECRET_TOOL_INPUT' } } })
emit({ type: 'text', timestamp: 3, sessionID: 'ses_tool', part: { id: 'p1', type: 'text', text: 'SHOULD_NOT_RETURN' } })
emit({ type: 'step_finish', timestamp: 4, sessionID: 'ses_tool', part: { tokens: { input: 1, output: 1 } } })
`,
  )
  const captures: CapturedSpawn[] = []
  const adapter = new OpenCodeGoReplyAdapter({
    spawnProcess: createFakeSpawn(captures, scriptPath, promptFile),
  })
  const deltas: string[] = []
  await assert.rejects(
    () => adapter.generate(baseRequest(), new AbortController().signal, (delta) => deltas.push(delta)),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'OPENCODE_CLI_TOOL_BLOCKED')
      assert.equal(error.retryable, false)
      assertNoSecrets(error, ['SECRET_TOOL_INPUT', 'SHOULD_NOT_RETURN', 'ses_tool'])
      return true
    },
  )
  assert.deepEqual(deltas, [])
  const captured = captures[0]!
  assert.equal(fs.existsSync(path.dirname(captured.cwd)), false)
})

test('OpenCode Go adapter sanitizes CLI error events, stderr and non-zero exits', async (context) => {
  const root = makeTempDir('relay-opencode-go-adapter-fail-')
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const promptFile = path.join(root, 'prompt.txt')
  const scriptPath = writeFixtureScript(
    root,
    promptFile,
    `
process.stderr.write('STDERR_SECRET sk-secret-value-123456 authorization=Bearer TOKEN_SECRET\\n')
emit({ type: 'error', timestamp: 1, sessionID: 'ses_fail', part: { error: { message: 'EVENT_SECRET https://secret.example' } } })
process.exitCode = 1
`,
  )
  const captures: CapturedSpawn[] = []
  const adapter = new OpenCodeGoReplyAdapter({
    spawnProcess: createFakeSpawn(captures, scriptPath, promptFile),
  })
  await assert.rejects(
    () => adapter.generate(baseRequest(), new AbortController().signal, () => {}),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'OPENCODE_CLI_FAILED')
      assert.equal(error.retryable, false)
      assertNoSecrets(error, [
        'STDERR_SECRET',
        'EVENT_SECRET',
        'sk-secret-value-123456',
        'TOKEN_SECRET',
        'secret.example',
      ])
      return true
    },
  )
  assert.equal(fs.existsSync(path.dirname(captures[0]!.cwd)), false)
})

test('OpenCode Go adapter surfaces sanitized actionable provider error details', async (context) => {
  const root = makeTempDir('relay-opencode-go-adapter-details-')
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))

  async function captureFailure(name: string, behavior: string) {
    const caseRoot = path.join(root, name)
    fs.mkdirSync(caseRoot, { recursive: true })
    const promptFile = path.join(caseRoot, 'prompt.txt')
    const scriptPath = writeFixtureScript(caseRoot, promptFile, behavior)
    const adapter = new OpenCodeGoReplyAdapter({
      spawnProcess: createFakeSpawn([], scriptPath, promptFile),
    })
    try {
      await adapter.generate(baseRequest(), new AbortController().signal, () => {})
      assert.fail(`${name} should fail`)
    } catch (error) {
      assert.ok(error instanceof ReplyAdapterError)
      return error
    }
  }

  const modelUnavailable = await captureFailure(
    'no-route',
    `
emit({
  type: 'error',
  timestamp: 1,
  sessionID: 'ses_no_route',
  error: {
    type: 'provider.no-route',
    message: 'Model unavailable: opencode-go/deepseek-v4.1-flash',
  },
})
process.exitCode = 1
`,
  )
  assert.equal(modelUnavailable.code, 'OPENCODE_CLI_MODEL_UNAVAILABLE')
  assert.equal(modelUnavailable.retryable, false)
  assert.match(modelUnavailable.message, /provider\.no-route/)
  assert.match(modelUnavailable.message, /opencode-go\/deepseek-v4\.1-flash/)
  assert.match(modelUnavailable.message, /opencode models/)

  const authFailure = await captureFailure(
    'auth',
    `
process.stderr.write('AUTH_STDERR_SECRET authorization=Bearer TOKEN_SECRET\\n')
emit({
  type: 'error',
  timestamp: 1,
  sessionID: 'ses_auth',
  error: {
    type: 'provider.auth',
    message: 'Reconnect OpenCode Console to continue.',
    status: 401,
    response: { body: JSON.stringify({ error: { message: 'RESPONSE_SECRET sk-very-secret-123456' } }) },
  },
})
process.exitCode = 1
`,
  )
  assert.equal(authFailure.code, 'OPENCODE_CLI_AUTH_FAILED')
  assert.equal(authFailure.retryable, false)
  assert.match(authFailure.message, /provider\.auth/)
  assert.match(authFailure.message, /HTTP 401/)
  assert.match(authFailure.message, /\/connect/)
  assertNoSecrets(authFailure, [
    'AUTH_STDERR_SECRET',
    'TOKEN_SECRET',
    'RESPONSE_SECRET',
    'sk-very-secret-123456',
  ])

  const safeUnknown = await captureFailure(
    'unknown-safe',
    `
emit({
  type: 'error',
  timestamp: 1,
  sessionID: 'ses_unknown',
  error: { type: 'provider.unknown', message: 'Temporary upstream failure' },
})
process.exitCode = 1
`,
  )
  assert.equal(safeUnknown.code, 'OPENCODE_CLI_FAILED')
  assert.match(safeUnknown.message, /provider\.unknown/)
  assert.match(safeUnknown.message, /Temporary upstream failure/)

  const exitWithStderrHint = await captureFailure(
    'exit-hint',
    `
process.stderr.write('STDERR_PATH_SECRET C:\\\\Users\\\\secret\\\\file authentication failed\\n')
process.exitCode = 7
`,
  )
  assert.equal(exitWithStderrHint.code, 'OPENCODE_CLI_AUTH_FAILED')
  assert.match(exitWithStderrHint.message, /退出码 7/)
  assert.match(exitWithStderrHint.message, /\/connect/)
  assertNoSecrets(exitWithStderrHint, ['STDERR_PATH_SECRET', 'C:\\\\Users\\\\secret'])

  const genericExit = await captureFailure('exit-generic', 'process.exitCode = 7')
  assert.equal(genericExit.code, 'OPENCODE_CLI_FAILED')
  assert.match(genericExit.message, /退出码 7/)
  assert.match(genericExit.message, /opencode models/)
})

test('OpenCode Go adapter classifies protocol errors, empty responses, missing binary and unreported usage', async (context) => {
  const root = makeTempDir('relay-opencode-go-adapter-cases-')
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))

  const invalidRoot = makeTempDir('relay-opencode-go-adapter-invalid-')
  context.after(() => fs.rmSync(invalidRoot, { recursive: true, force: true }))
  const invalidPrompt = path.join(invalidRoot, 'prompt.txt')
  const invalidScript = writeFixtureScript(
    invalidRoot,
    invalidPrompt,
    "process.stdout.write('not-json SECRET_LINE\\n')",
  )
  const invalidAdapter = new OpenCodeGoReplyAdapter({
    spawnProcess: createFakeSpawn([], invalidScript, invalidPrompt),
  })
  await assert.rejects(
    () => invalidAdapter.generate(baseRequest(), new AbortController().signal, () => {}),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'PROVIDER_PROTOCOL_ERROR')
      assertNoSecrets(error, ['SECRET_LINE', 'not-json'])
      return true
    },
  )

  const emptyPrompt = path.join(root, 'empty-prompt.txt')
  const emptyScript = writeFixtureScript(
    root,
    emptyPrompt,
    `
emit({ type: 'step_start', timestamp: 1, sessionID: 'ses_empty' })
emit({ type: 'step_finish', timestamp: 2, sessionID: 'ses_empty', part: { tokens: { input: 5, output: 0 } } })
`,
  )
  const emptyAdapter = new OpenCodeGoReplyAdapter({
    spawnProcess: createFakeSpawn([], emptyScript, emptyPrompt),
  })
  await assert.rejects(
    () => emptyAdapter.generate(baseRequest(), new AbortController().signal, () => {}),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'PROVIDER_EMPTY_RESPONSE')
      assert.equal(error.retryable, true)
      return true
    },
  )

  const missingCaptures: CapturedSpawn[] = []
  const missingAdapter = new OpenCodeGoReplyAdapter({
    spawnProcess: (command, args, options) => {
      missingCaptures.push({
        command,
        args: [...args],
        cwd: String(options.cwd ?? ''),
        env: { ...(options.env ?? {}) },
        configContent: null,
        workEntries: [],
      })
      return spawn('definitely-missing-opencode-binary-xyz', [], {
        cwd: options.cwd,
        env: options.env,
        stdio: 'pipe',
        windowsHide: true,
      })
    },
  })
  await assert.rejects(
    () => missingAdapter.generate(baseRequest(), new AbortController().signal, () => {}),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'OPENCODE_CLI_NOT_FOUND')
      assert.equal(error.retryable, false)
      return true
    },
  )
  assert.equal(fs.existsSync(path.dirname(missingCaptures[0]!.cwd)), false)

  const noUsagePrompt = path.join(root, 'nousage-prompt.txt')
  const noUsageScript = writeFixtureScript(
    root,
    noUsagePrompt,
    `
emit({ type: 'text', timestamp: 1, sessionID: 'ses_nousage', part: { id: 'p1', type: 'text', text: 'hello' } })
`,
  )
  const noUsageCaptures: CapturedSpawn[] = []
  const noUsageAdapter = new OpenCodeGoReplyAdapter({
    spawnProcess: createFakeSpawn(noUsageCaptures, noUsageScript, noUsagePrompt),
  })
  const result = await noUsageAdapter.generate(
    baseRequest(),
    new AbortController().signal,
    () => {},
  )
  assert.equal(result.text, 'hello')
  assert.equal(result.usage.source, 'unknown')
  assert.equal(result.usage.inputTokens, null)
  assert.equal(result.usage.outputTokens, null)
  assert.equal(result.usage.cachedInputTokens, null)
})

test('OpenCode Go adapter times out, kills the CLI, cleans temp dirs and propagates abort', async (context) => {
  const root = makeTempDir('relay-opencode-go-adapter-cancel-')
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const slowPrompt = path.join(root, 'slow-prompt.txt')
  const slowScript = writeFixtureScript(
    root,
    slowPrompt,
    `
emit({ type: 'step_start', timestamp: 1, sessionID: 'ses_slow' })
await sleep(5000)
emit({ type: 'text', timestamp: 2, sessionID: 'ses_slow', part: { id: 'p1', type: 'text', text: 'late' } })
`,
  )
  const slowCaptures: CapturedSpawn[] = []
  const slowAdapter = new OpenCodeGoReplyAdapter({
    requestTimeoutMs: 150,
    spawnProcess: createFakeSpawn(slowCaptures, slowScript, slowPrompt),
  })
  const timeoutStart = Date.now()
  await assert.rejects(
    () => slowAdapter.generate(baseRequest(), new AbortController().signal, () => {}),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'PROVIDER_TIMEOUT')
      assert.equal(error.retryable, true)
      assert.ok(!error.message.includes('late'))
      return true
    },
  )
  assert.ok(Date.now() - timeoutStart < 4_500)
  assert.equal(fs.existsSync(path.dirname(slowCaptures[0]!.cwd)), false)

  const cancelPrompt = path.join(root, 'cancel-prompt.txt')
  const cancelScript = writeFixtureScript(
    root,
    cancelPrompt,
    `
emit({ type: 'step_start', timestamp: 1, sessionID: 'ses_cancel' })
emit({ type: 'text', timestamp: 2, sessionID: 'ses_cancel', part: { id: 'p1', type: 'text', text: '部分' } })
await sleep(5000)
`,
  )
  const cancelCaptures: CapturedSpawn[] = []
  const cancelAdapter = new OpenCodeGoReplyAdapter({
    requestTimeoutMs: 5_000,
    spawnProcess: createFakeSpawn(cancelCaptures, cancelScript, cancelPrompt),
  })
  const controller = new AbortController()
  const deltas: string[] = []
  const cancelStart = Date.now()
  await assert.rejects(
    () =>
      cancelAdapter.generate(baseRequest(), controller.signal, (delta) => {
        deltas.push(delta)
        controller.abort()
      }),
    (error: unknown) => {
      assert.equal((error as { name?: string }).name, 'AbortError')
      return true
    },
  )
  assert.deepEqual(deltas, ['部分'])
  assert.ok(Date.now() - cancelStart < 4_500)
  assert.equal(fs.existsSync(path.dirname(cancelCaptures[0]!.cwd)), false)
  await delay(10)
})
