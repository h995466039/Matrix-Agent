// Reads and writes the native configuration of the local coding engines.
//
// RELAY does not own the model catalogs: PI, DSH and OpenCode each keep their
// own settings. This module reads those files (and, for OpenCode, the CLI's
// model list) so the console can show the effective provider/model/reasoning
// values instead of guessing. Writes are deliberately conservative: the file is
// backed up first, only the engine-selection keys are touched, and unknown
// keys/comments are left alone.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type {
  EngineConfigInfo,
  EngineModel,
  EngineNativeConfig,
  EngineProvider,
  Harness,
} from './types.js'
import { runCommandCapture } from './process.js'

const REASONING_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

export interface NativeDefaults {
  provider: string
  model: string
  reasoning: string
  configPath?: string
  configPaths: string[]
  warnings: string[]
}

interface EngineSnapshot {
  defaults: NativeDefaults
  providers: EngineProvider[]
  reasoningOptions: string[]
  notes: string[]
  supportsWrite: boolean
  supportsReasoning: boolean
}

interface DshModel {
  id: string
  name: string
  reasoning: string[]
}

interface DshProvider {
  id: string
  models: DshModel[]
}

function emptyDefaults(): NativeDefaults {
  return {
    provider: '',
    model: '',
    reasoning: '',
    configPaths: [],
    warnings: [],
  }
}

function defaultSnapshot(): EngineSnapshot {
  return {
    defaults: emptyDefaults(),
    providers: [],
    reasoningOptions: [...REASONING_ORDER],
    notes: [],
    supportsWrite: false,
    supportsReasoning: false,
  }
}

function homeDir(): string | undefined {
  return process.env.USERPROFILE || process.env.HOME || os.homedir() || undefined
}

function readJson(file: string): unknown {
  const text = fs.readFileSync(file, 'utf8')
  return JSON.parse(text)
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function writeJson(file: string, value: unknown): void {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function backupStamp(now = new Date()): string {
  const part = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}${part(now.getMonth() + 1)}${part(now.getDate())}-${part(now.getHours())}${part(now.getMinutes())}${part(now.getSeconds())}`
}

function backup(file: string): string {
  const name = path.basename(file) || 'config'
  const base = path.join(path.dirname(file), `${name}.relay-bak-${backupStamp()}`)
  let target = base
  let counter = 1
  while (fs.existsSync(target)) {
    target = `${base}-${counter}`
    counter += 1
  }
  fs.copyFileSync(file, target)
  return target
}

function canonicalReasoning(options: Iterable<string>): string[] {
  const values = new Set<string>()
  for (const option of options) {
    const clean = option.trim().toLowerCase()
    if (clean) values.add(clean)
  }
  const ordered = REASONING_ORDER.filter((key) => values.delete(key))
  return [...ordered, ...[...values].sort()]
}

function ensureCurrentProvider(
  providers: EngineProvider[],
  provider: string,
  model: string,
  reasoning: string[],
): void {
  if (!provider || !model) return
  const existing = providers.find((item) => item.id === provider)
  if (existing) {
    if (!existing.models.some((item) => item.id === model)) {
      existing.models.push({ id: model, name: model, reasoning: [...reasoning] })
    }
    return
  }
  providers.push({
    id: provider,
    models: [{ id: model, name: model, reasoning: [...reasoning] }],
  })
}

export function snapshot(harness: Harness, command: string): EngineConfigInfo {
  const engine =
    harness === 'PI'
      ? piRead()
      : harness === 'DSH'
        ? dshRead()
        : harness === 'OPENCODE'
          ? opencodeRead()
          : defaultSnapshot()
  ensureCurrentProvider(
    engine.providers,
    engine.defaults.provider,
    engine.defaults.model,
    engine.reasoningOptions,
  )
  const native: EngineNativeConfig = {
    provider: engine.defaults.provider,
    model: engine.defaults.model,
    reasoningEffort: engine.defaults.reasoning,
    configPath: engine.defaults.configPath ?? null,
    configPaths: [...engine.defaults.configPaths],
    warnings: [...engine.defaults.warnings],
  }
  return {
    harness,
    native,
    providers: engine.providers,
    reasoningOptions: engine.reasoningOptions,
    notes: engine.notes,
    supportsNativeWrite: engine.supportsWrite,
    supportsNativeReasoning: engine.supportsReasoning,
    override: { provider: '', model: '', reasoningEffort: '' },
  }
}

export function nativeDefaults(harness: Harness): NativeDefaults {
  if (harness === 'PI') return piRead().defaults
  if (harness === 'DSH') return dshRead().defaults
  if (harness === 'OPENCODE') return opencodeRead().defaults
  return emptyDefaults()
}

export function writeNative(
  harness: Harness,
  provider: string,
  model: string,
  reasoning: string,
): string[] {
  if (harness === 'PI') return piWrite(provider, model, reasoning)
  if (harness === 'DSH') return dshWrite(provider, model, reasoning)
  if (harness === 'OPENCODE') return opencodeWrite(provider, model, reasoning)
  throw new Error(`Engine ${harness} does not expose a native config writer.`)
}

// --------------------------------------------------------------------- PI

function piDir(): string | undefined {
  const configured = process.env.PI_CODING_AGENT_DIR
  if (configured) return configured
  const home = homeDir()
  return home ? path.join(home, '.pi', 'agent') : undefined
}

function piRead(): EngineSnapshot {
  const dir = piDir()
  if (!dir) return defaultSnapshot()
  const settingsPath = path.join(dir, 'settings.json')
  const modelsPath = path.join(dir, 'models.json')
  const defaults: NativeDefaults = {
    ...emptyDefaults(),
    configPath: settingsPath,
    configPaths: [settingsPath, modelsPath],
  }

  let settings: Record<string, unknown> = {}
  try {
    settings = asRecord(readJson(settingsPath)) ?? {}
  } catch (error) {
    defaults.warnings.push(`${settingsPath}: ${(error as Error).message}`)
  }
  defaults.provider = asText(settings.defaultProvider)
  defaults.model = asText(settings.defaultModel)
  const modelKey = defaults.provider
    ? `${defaults.provider}/${defaults.model}`
    : defaults.model
  const levels = asRecord(settings.modelThinkingLevels)
  defaults.reasoning =
    asText(levels?.[modelKey]) || asText(settings.defaultThinkingLevel)

  let models: Record<string, unknown> = {}
  try {
    models = asRecord(readJson(modelsPath)) ?? {}
  } catch (error) {
    defaults.warnings.push(`${modelsPath}: ${(error as Error).message}`)
  }

  const providers: EngineProvider[] = []
  const reasoningOptions: string[] = []
  let invalidThinkingFormats = 0
  const providerMap = asRecord(models.providers) ?? {}
  for (const [providerId, entryValue] of Object.entries(providerMap)) {
    const entry = asRecord(entryValue) ?? {}
    const items: EngineModel[] = []
    for (const modelValue of asArray(entry.models)) {
      const model = asRecord(modelValue)
      if (!model) continue
      const id = asText(model.id)
      if (!id) continue
      const name = asText(model.name) || id
      if (asText(asRecord(model.compat)?.thinkingFormat) === 'reasoning_effort') {
        invalidThinkingFormats += 1
      }
      let options: string[] = []
      const thinkingLevelMap = asRecord(model.thinkingLevelMap)
      if (thinkingLevelMap) {
        for (const [level, mapped] of Object.entries(thinkingLevelMap)) {
          if (mapped !== null && mapped !== undefined) options.push(level)
        }
      }
      if (options.length === 0 && model.reasoning === true) {
        options = [...REASONING_ORDER]
      }
      reasoningOptions.push(...options)
      items.push({ id, name, reasoning: canonicalReasoning(options) })
    }
    providers.push({ id: providerId, models: items })
  }
  if (invalidThinkingFormats > 0) {
    defaults.warnings.push(
      `${invalidThinkingFormats} 个 PI 模型使用了不支持的 compat.thinkingFormat='reasoning_effort'；点击“保存到引擎”会自动修复为 'openai'，否则 PI 不会识别这些供应商。`,
    )
  }
  let reasoning = canonicalReasoning(reasoningOptions)
  if (reasoning.length === 0) reasoning = [...REASONING_ORDER]

  return {
    defaults,
    providers,
    reasoningOptions: reasoning,
    notes: [
      'PI 会在每次启动时读取 settings.json 中的 defaultProvider/defaultModel/defaultThinkingLevel。',
      'RELAY 下发时显式追加 --provider/--model/--thinking；保存到引擎会同时写入 settings.json 并修复 models.json 中旧的 thinkingFormat 值。',
    ],
    supportsWrite: fs.existsSync(settingsPath),
    supportsReasoning: true,
  }
}

function normalizePiModels(modelsPath: string): string | undefined {
  if (!fs.existsSync(modelsPath)) return undefined
  const models = asRecord(readJson(modelsPath))
  if (!models) return undefined
  let changed = 0
  const providers = asRecord(models.providers)
  if (providers) {
    for (const entryValue of Object.values(providers)) {
      const entry = asRecord(entryValue)
      if (!entry) continue
      for (const modelValue of asArray(entry.models)) {
        const model = asRecord(modelValue)
        const compat = asRecord(model?.compat)
        if (!compat) continue
        if (compat.thinkingFormat === 'reasoning_effort') {
          compat.thinkingFormat = 'openai'
          changed += 1
        }
      }
    }
  }
  if (changed === 0) return undefined
  const backupPath = backup(modelsPath)
  writeJson(modelsPath, models)
  return backupPath
}

function piWrite(provider: string, model: string, reasoning: string): string[] {
  if (!model) throw new Error('PI model cannot be empty.')
  const dir = piDir()
  if (!dir) throw new Error('Cannot locate the PI agent directory.')
  const settingsPath = path.join(dir, 'settings.json')
  const modelsPath = path.join(dir, 'models.json')
  const notes: string[] = []
  const modelsBackup = normalizePiModels(modelsPath)
  if (modelsBackup) {
    notes.push(
      `PI models.json 的 thinkingFormat 已修复为 openai（备份 ${modelsBackup}）。`,
    )
  }
  const settings = asRecord(readJson(settingsPath))
  if (!settings) throw new Error(`PI settings are not a JSON object: ${settingsPath}`)
  const backupPath = backup(settingsPath)
  if (provider) settings.defaultProvider = provider
  settings.defaultModel = model
  const modelKey = provider ? `${provider}/${model}` : model
  const levels = asRecord(settings.modelThinkingLevels)
  if (levels) {
    if (!reasoning || reasoning === 'default') delete levels[modelKey]
    else levels[modelKey] = reasoning
  } else if (reasoning && reasoning !== 'default') {
    settings.modelThinkingLevels = { [modelKey]: reasoning }
  }
  if (reasoning && reasoning !== 'default') settings.defaultThinkingLevel = reasoning
  writeJson(settingsPath, settings)
  notes.push(`PI 设置已写入 ${settingsPath}（备份 ${backupPath}）。`)
  return notes
}

// -------------------------------------------------------------------- DSH

function dshHome(): string | undefined {
  const configured = process.env.DSH_HOME
  if (configured) return configured
  const home = homeDir()
  return home ? path.join(home, '.dsh') : undefined
}

function lineIndent(line: string): number {
  return line.length - line.trimStart().length
}

function entryBounds(lines: string[], id: string): [number, number] | undefined {
  const start = lines.findIndex((line) => {
    const trimmed = line.trimStart()
    return trimmed.startsWith('- id:') && trimmed.includes(id)
  })
  if (start < 0) return undefined
  const indent = lineIndent(lines[start]!)
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]!
    const trimmed = line.trimStart()
    if (lineIndent(line) <= indent && (trimmed.startsWith('- ') || trimmed.startsWith('-'))) {
      end = index
      break
    }
  }
  return [start, end]
}

function yamlValue(line: string): string {
  const separator = line.indexOf(':')
  if (separator < 0) return ''
  const raw = line.slice(separator + 1)
  const value = raw.split(' #')[0]!.trim()
  return value.replace(/^['"]|['"]$/g, '').trim()
}

function yamlScalar(value: string): string {
  if (!value) return "''"
  if (/^[A-Za-z0-9\-_./[\]]+$/.test(value)) return value
  return `'${value.replace(/'/g, "''")}'`
}

function parseDshPatch(text: string): {
  providers: DshProvider[]
  provider: string
  model: string
  reasoning: string
} {
  const lines = text.split(/\r?\n/)
  const providers: DshProvider[] = []
  const bounds = entryBounds(lines, 'llm-pi-ai')
  if (bounds) {
    const [start, end] = bounds
    const providersIndex = lines.findIndex(
      (line, index) => index >= start && index < end && line.trim() === 'providers:',
    )
    if (providersIndex >= 0) {
      const providersIndent = lineIndent(lines[providersIndex]!)
      let index = providersIndex + 1
      while (index < end) {
        const line = lines[index]!
        const indent = lineIndent(line)
        if (line.trim() && indent <= providersIndent) break
        const trimmed = line.trim()
        if (indent === providersIndent + 2 && trimmed.endsWith(':') && !trimmed.startsWith('#')) {
          const providerId = trimmed.slice(0, -1).trim()
          let providerEnd = index + 1
          while (providerEnd < end) {
            const candidate = lines[providerEnd]!
            if (candidate.trim() && lineIndent(candidate) <= indent) break
            providerEnd += 1
          }
          const provider: DshProvider = { id: providerId, models: [] }
          const providerLines = lines.slice(index, providerEnd)
          const modelsOffset = providerLines.findIndex((candidate) => candidate.trim() === 'models:')
          if (modelsOffset >= 0) {
            const modelsIndex = index + modelsOffset
            const modelsIndent = lineIndent(lines[modelsIndex]!)
            let modelIndex = modelsIndex + 1
            while (modelIndex < providerEnd) {
              const modelLine = lines[modelIndex]!
              const modelIndent = lineIndent(modelLine)
              if (modelLine.trim() && modelIndent <= modelsIndent) break
              const modelTrimmed = modelLine.trim()
              if (modelIndent === modelsIndent + 2 && modelTrimmed.startsWith('- id:')) {
                const id = modelTrimmed.slice('- id:'.length).trim()
                let modelEnd = providerEnd
                for (let position = modelIndex + 1; position < providerEnd; position += 1) {
                  const candidate = lines[position]!
                  if (candidate.trim() && lineIndent(candidate) <= modelIndent) {
                    modelEnd = position
                    break
                  }
                }
                const model: DshModel = { id, name: '', reasoning: [] }
                for (let position = modelIndex; position < modelEnd; position += 1) {
                  const trimmedLine = lines[position]!.trimStart()
                  if (trimmedLine.startsWith('name:')) model.name = yamlValue(trimmedLine)
                }
                const reasoningIndex = lines.findIndex(
                  (candidate, position) =>
                    position >= modelIndex && position < modelEnd && candidate.trim() === 'reasoningEfforts:',
                )
                if (reasoningIndex >= 0) {
                  const reasoningIndent = lineIndent(lines[reasoningIndex]!)
                  for (let position = reasoningIndex + 1; position < modelEnd; position += 1) {
                    const reasoningLine = lines[position]!
                    const trimmedReasoning = reasoningLine.trim()
                    if (!trimmedReasoning) continue
                    if (lineIndent(reasoningLine) <= reasoningIndent) break
                    const separator = trimmedReasoning.indexOf(':')
                    if (separator >= 0) {
                      model.reasoning.push(
                        trimmedReasoning
                          .slice(0, separator)
                          .trim()
                          .replace(/^['"]|['"]$/g, ''),
                      )
                    }
                  }
                }
                provider.models.push(model)
                modelIndex = modelEnd
                continue
              }
              modelIndex += 1
            }
          }
          providers.push(provider)
          index = providerEnd
          continue
        }
        index += 1
      }
    }
  }

  let provider = ''
  let model = ''
  let reasoning = ''
  const defaultBounds = entryBounds(lines, 'agent-default-model')
  if (defaultBounds) {
    for (const line of lines.slice(defaultBounds[0], defaultBounds[1])) {
      const trimmed = line.trimStart()
      if (trimmed.startsWith('provider:')) provider = yamlValue(trimmed)
      else if (trimmed.startsWith('model:')) model = yamlValue(trimmed)
      else if (trimmed.startsWith('reasoningEffort:')) reasoning = yamlValue(trimmed)
    }
  }
  return { providers, provider, model, reasoning }
}

function dshRead(): EngineSnapshot {
  const home = dshHome()
  if (!home) return defaultSnapshot()
  const file = path.join(home, 'profiles', 'headless', 'cordis.patch.yml')
  const defaults: NativeDefaults = {
    ...emptyDefaults(),
    configPath: file,
    configPaths: [file],
  }
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    defaults.warnings.push(`${file}: ${(error as Error).message}`)
    return { ...defaultSnapshot(), defaults, supportsWrite: false }
  }
  const parsed = parseDshPatch(text)
  defaults.provider = parsed.provider
  defaults.model = parsed.model
  defaults.reasoning = parsed.reasoning
  const reasoningOptions: string[] = []
  for (const provider of parsed.providers) {
    for (const model of provider.models) reasoningOptions.push(...model.reasoning)
  }
  let reasoning = canonicalReasoning(reasoningOptions)
  if (reasoning.length === 0) reasoning = [...REASONING_ORDER]
  return {
    defaults,
    providers: parsed.providers.map((provider) => ({
      id: provider.id,
      models: provider.models.map((model) => ({
        id: model.id,
        name: model.name || model.id,
        reasoning: model.reasoning,
      })),
    })),
    reasoningOptions: reasoning,
    notes: [
      'DSH 没有模型命令行参数；RELAY 会写入 headless profile 的 agent-default-model 配置。',
      'reasoningEffort 会随 agent-default-model 一起写入，下一次任务生效。',
    ],
    supportsWrite: true,
    supportsReasoning: true,
  }
}

function setYamlKey(
  lines: string[],
  start: number,
  end: number,
  key: string,
  value: string,
): void {
  const blockEnd = Math.min(end, lines.length)
  for (let index = start; index < blockEnd; index += 1) {
    const line = lines[index]!
    if (line.trimStart().startsWith(`${key}:`)) {
      lines[index] = `${' '.repeat(lineIndent(line))}${key}: ${yamlScalar(value)}`
      return
    }
  }
  const configIndex = lines.findIndex(
    (line, index) => index >= start && index < blockEnd && line.trim() === 'config:',
  )
  const insertAt = configIndex >= 0 ? configIndex + 1 : start + 1
  const indent = configIndex >= 0 ? lineIndent(lines[configIndex]!) + 2 : 4
  lines.splice(insertAt, 0, `${' '.repeat(indent)}${key}: ${yamlScalar(value)}`)
}

function dshWrite(provider: string, model: string, reasoning: string): string[] {
  if (!provider || !model) throw new Error('DSH requires both a provider and a model.')
  const home = dshHome()
  if (!home) throw new Error('Cannot locate the DSH home directory.')
  const file = path.join(home, 'profiles', 'headless', 'cordis.patch.yml')
  const text = fs.readFileSync(file, 'utf8')
  const crlf = text.includes('\r\n')
  const lines = text.split(/\r?\n/)
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  let bounds = entryBounds(lines, 'agent-default-model')
  if (!bounds) throw new Error('DSH headless profile has no agent-default-model entry.')
  const backupPath = backup(file)
  setYamlKey(lines, bounds[0], bounds[1], 'provider', provider)
  bounds = entryBounds(lines, 'agent-default-model') ?? [bounds[0], lines.length]
  setYamlKey(lines, bounds[0], bounds[1], 'model', model)
  bounds = entryBounds(lines, 'agent-default-model') ?? [bounds[0], lines.length]
  if (!reasoning || reasoning === 'default') {
    const blockEnd = Math.min(bounds[1], lines.length)
    const index = lines.findIndex(
      (line, position) =>
        position >= bounds![0] &&
        position < blockEnd &&
        line.trimStart().startsWith('reasoningEffort:'),
    )
    if (index >= 0) lines.splice(index, 1)
  } else {
    setYamlKey(lines, bounds[0], bounds[1], 'reasoningEffort', reasoning)
  }
  let output = lines.join(crlf ? '\r\n' : '\n')
  if (text.endsWith('\n')) output += crlf ? '\r\n' : '\n'
  fs.writeFileSync(file, output, 'utf8')
  return [`DSH headless profile 已写入 ${file}（备份 ${backupPath}）。`]
}

// ---------------------------------------------------------------- OpenCode

function opencodePath(): string | undefined {
  const configured = process.env.OPENCODE_CONFIG
  if (configured) return configured
  const base = process.env.XDG_CONFIG_HOME
  if (base) return path.join(base, 'opencode', 'opencode.json')
  const home = homeDir()
  return home ? path.join(home, '.config', 'opencode', 'opencode.json') : undefined
}

function splitModel(value: string): [string, string] {
  const clean = value.split('#')[0] ?? value
  const separator = clean.indexOf('/')
  if (separator < 0) return ['', clean]
  return [clean.slice(0, separator), clean.slice(separator + 1)]
}

function opencodeRead(): EngineSnapshot {
  const file = opencodePath()
  if (!file) return defaultSnapshot()
  const defaults: NativeDefaults = {
    ...emptyDefaults(),
    configPath: file,
    configPaths: [file],
  }
  let config: Record<string, unknown>
  try {
    config = asRecord(readJson(file)) ?? {}
  } catch (error) {
    defaults.warnings.push(`${file}: ${(error as Error).message}`)
    return { ...defaultSnapshot(), defaults, supportsWrite: false }
  }
  const [provider, model] = splitModel(asText(config.model))
  defaults.provider = provider
  defaults.model = model
  defaults.reasoning = asText(
    asRecord(asRecord(config.agent)?.build)?.reasoningEffort,
  )
  return {
    defaults,
    providers: [],
    reasoningOptions: [...REASONING_ORDER],
    notes: [
      'OpenCode 的原生配置只保存默认模型；RELAY 下发时会追加 --model provider/model#reasoning。',
    ],
    supportsWrite: true,
    supportsReasoning: true,
  }
}

export async function opencodeSnapshotAsync(command: string): Promise<EngineSnapshot> {
  const snapshot = opencodeRead()
  const result = await runCommandCapture(command, ['models'], {
    cwd: os.tmpdir(),
    timeoutMs: 8_000,
    maxOutputBytes: 8 * 1024 * 1024,
  })
  if (result.errorCode) {
    snapshot.defaults.warnings.push(`${command}: ${result.errorCode}: ${result.errorMessage ?? 'spawn failed'}`)
    return snapshot
  }
  if (result.timedOut) {
    snapshot.defaults.warnings.push(`${command} did not answer within 8s`)
    return snapshot
  }
  if (result.exitCode !== 0) {
    snapshot.defaults.warnings.push(
      `${command} exited with ${result.exitCode}: ${result.stderr.trim()}`,
    )
    return snapshot
  }
  const providers = new Map<string, EngineModel[]>()
  for (const rawLine of result.stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || !line.includes('/') || /\s/.test(line)) continue
    const [provider, model] = splitModel(line)
    if (!provider || !model) continue
    const models = providers.get(provider) ?? []
    models.push({
      id: model,
      name: model,
      reasoning: [...snapshot.reasoningOptions],
    })
    providers.set(provider, models)
  }
  snapshot.providers = [...providers.entries()].map(([id, models]) => ({ id, models }))
  snapshot.notes.push(`模型目录来自 \`${command} models\`。`)
  return snapshot
}

// The CLI catalog is asynchronous; the snapshot route uses this wrapper so the
// OpenCode provider list is populated without blocking the event loop.
export async function snapshotAsync(harness: Harness, command: string): Promise<EngineConfigInfo> {
  if (harness !== 'OPENCODE') return snapshot(harness, command)
  const engine = await opencodeSnapshotAsync(command)
  ensureCurrentProvider(
    engine.providers,
    engine.defaults.provider,
    engine.defaults.model,
    engine.reasoningOptions,
  )
  const native: EngineNativeConfig = {
    provider: engine.defaults.provider,
    model: engine.defaults.model,
    reasoningEffort: engine.defaults.reasoning,
    configPath: engine.defaults.configPath ?? null,
    configPaths: [...engine.defaults.configPaths],
    warnings: [...engine.defaults.warnings],
  }
  return {
    harness,
    native,
    providers: engine.providers,
    reasoningOptions: engine.reasoningOptions,
    notes: engine.notes,
    supportsNativeWrite: engine.supportsWrite,
    supportsNativeReasoning: engine.supportsReasoning,
    override: { provider: '', model: '', reasoningEffort: '' },
  }
}

function opencodeWrite(provider: string, model: string, reasoning: string): string[] {
  if (!model) throw new Error('OpenCode model cannot be empty.')
  const file = opencodePath()
  if (!file) throw new Error('Cannot locate opencode.json.')
  const config = asRecord(readJson(file))
  if (!config) throw new Error(`OpenCode config is not a JSON object: ${file}`)
  const backupPath = backup(file)
  const modelRef = provider ? `${provider}/${model}` : model
  config.model = modelRef
  writeJson(file, config)
  const notes = [`OpenCode 默认模型已写入 ${file}（备份 ${backupPath}）。`]
  if (reasoning && reasoning !== 'default') {
    notes.push(
      `推理强度 ${reasoning} 将在 RELAY 下发时通过 --model ${modelRef}#${reasoning} 应用；OpenCode 原生配置没有等价的全局键。`,
    )
  }
  return notes
}


