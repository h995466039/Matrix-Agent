import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { makeTempDir } from './helper.js'
import {
  nativeDefaults,
  snapshotAsync,
  writeNative,
} from '../src/engine-config.js'

function withEnv<T>(values: Record<string, string>, callback: () => T): T {
  const previous = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key])
    process.env[key] = value
  }
  try {
    return callback()
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

async function withEnvAsync<T>(
  values: Record<string, string>,
  callback: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key])
    process.env[key] = value
  }
  try {
    return await callback()
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test('PI native config is read, catalogs are exposed and writes create backups', async () => {
  const root = makeTempDir('relay-pi-config-')
  const settingsPath = path.join(root, 'settings.json')
  const modelsPath = path.join(root, 'models.json')
  fs.writeFileSync(
    settingsPath,
    JSON.stringify(
      {
        defaultProvider: 'deepseek',
        defaultModel: 'deepseek-flash',
        defaultThinkingLevel: 'medium',
        modelThinkingLevels: { 'deepseek/deepseek-flash': 'high' },
      },
      null,
      2,
    ),
  )
  fs.writeFileSync(
    modelsPath,
    JSON.stringify(
      {
        providers: {
          deepseek: {
            models: [
              { id: 'deepseek-flash', name: 'DeepSeek Flash', reasoning: true },
              {
                id: 'legacy',
                name: 'Legacy',
                compat: { thinkingFormat: 'reasoning_effort' },
              },
            ],
          },
        },
      },
      null,
      2,
    ),
  )

  await withEnvAsync({ PI_CODING_AGENT_DIR: root }, async () => {
    const defaults = nativeDefaults('PI')
    assert.equal(defaults.provider, 'deepseek')
    assert.equal(defaults.model, 'deepseek-flash')
    assert.equal(defaults.reasoning, 'high')

    const snapshot = await snapshotAsync('PI', 'pi')
    assert.equal(snapshot.native.provider, 'deepseek')
    assert.equal(snapshot.providers[0]?.id, 'deepseek')
    assert.equal(snapshot.providers[0]?.models.length, 2)
    assert.ok(snapshot.reasoningOptions.includes('high'))
    assert.ok(snapshot.native.warnings.some((warning) => warning.includes('thinkingFormat')))

    const notes = writeNative('PI', 'magpie', 'workbuddy/x', 'max')
    assert.ok(notes.some((note) => note.includes('备份')))
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
    assert.equal(settings.defaultProvider, 'magpie')
    assert.equal(settings.defaultModel, 'workbuddy/x')
    assert.equal(settings.defaultThinkingLevel, 'max')
    assert.deepEqual(
      (settings.modelThinkingLevels as Record<string, string>)['magpie/workbuddy/x'],
      'max',
    )
    const models = JSON.parse(fs.readFileSync(modelsPath, 'utf8')) as {
      providers: { deepseek: { models: Array<{ compat?: { thinkingFormat?: string } }> } }
    }
    assert.equal(
      models.providers.deepseek.models[1]?.compat?.thinkingFormat,
      'openai',
    )
    const backups = fs
      .readdirSync(root)
      .filter((name) => name.includes('.relay-bak-'))
    assert.ok(backups.length >= 2)
  })
})

test('DSH native config preserves unrelated YAML and writes selection keys', async () => {
  const root = makeTempDir('relay-dsh-config-')
  const profileDir = path.join(root, 'profiles', 'headless')
  fs.mkdirSync(profileDir, { recursive: true })
  const profilePath = path.join(profileDir, 'cordis.patch.yml')
  fs.writeFileSync(
    profilePath,
    `# keep this comment
- id: llm-pi-ai
  config:
    providers:
      magpie:
        models:
          - id: workbuddy/deepseek-v4.1-flash
            name: DeepSeek Flash
            reasoningEfforts:
              low: low
              high: high
- id: agent-default-model
  config:
    provider: magpie
    model: workbuddy/deepseek-v4.1-flash
    reasoningEffort: high
`,
    'utf8',
  )

  await withEnvAsync({ DSH_HOME: root }, async () => {
    const defaults = nativeDefaults('DSH')
    assert.equal(defaults.provider, 'magpie')
    assert.equal(defaults.model, 'workbuddy/deepseek-v4.1-flash')
    assert.equal(defaults.reasoning, 'high')
    const snapshot = await snapshotAsync('DSH', 'dsh')
    assert.equal(snapshot.providers[0]?.id, 'magpie')
    assert.deepEqual(snapshot.providers[0]?.models[0]?.reasoning, ['low', 'high'])

    writeNative('DSH', 'second', 'second/model', 'low')
    const text = fs.readFileSync(profilePath, 'utf8')
    assert.match(text, /# keep this comment/)
    assert.match(text, /provider: second/)
    assert.match(text, /model: second\/model/)
    assert.match(text, /reasoningEffort: low/)
    assert.ok(
      fs.readdirSync(profileDir).some((name) => name.includes('.relay-bak-')),
    )
  })
})

test('OpenCode native config reads the default model and writes only the model key', () => {
  const root = makeTempDir('relay-opencode-config-')
  const configPath = path.join(root, 'opencode.json')
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        $schema: 'https://opencode.ai/config.json',
        model: 'magpie/workbuddy/hy4std#high',
        agent: { build: { reasoningEffort: 'high' }, plan: { mode: 'primary' } },
      },
      null,
      2,
    ),
  )

  withEnv({ OPENCODE_CONFIG: configPath }, () => {
    const defaults = nativeDefaults('OPENCODE')
    assert.equal(defaults.provider, 'magpie')
    assert.equal(defaults.model, 'workbuddy/hy4std')
    assert.equal(defaults.reasoning, 'high')
    writeNative('OPENCODE', 'second', 'model/x', 'max')
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>
    assert.equal(config.model, 'second/model/x')
    assert.equal((config.agent as { plan: { mode: string } }).plan.mode, 'primary')
    assert.ok(fs.readdirSync(root).some((name) => name.includes('.relay-bak-')))
  })
})
