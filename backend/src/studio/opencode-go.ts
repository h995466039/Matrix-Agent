import fs from 'node:fs'
import path from 'node:path'
import type { StudioModelDescriptor, StudioReasoningEffort } from '../types/studio.js'

export const OPENCODE_GO_PROVIDER = 'opencode-go'
export const OPENCODE_GO_MODEL_ID = 'mdl-opencode-go-deepseek-v41-flash'
export const OPENCODE_GO_REMOTE_MODEL = 'deepseek-v4.1-flash'
export const OPENCODE_GO_MODEL_NAME = 'DeepSeek V4.1 Flash'
export const OPENCODE_GO_TARGET_BIO = 'OpenCode Go · 本机登录 · 云端生成'
export const OPENCODE_GO_CONTEXT_WINDOW = 131_072
export const OPENCODE_GO_REASONING_OPTIONS: StudioReasoningEffort[] = ['low', 'medium', 'high']

/**
 * Built-in default HTTP provider for the local Magpie proxy's OpenCode Go
 * route. This is seeded once into production catalog data so a fresh install
 * can chat immediately without waiting for local OpenCode CLI login.
 */
export const BUILTIN_MAGPIE_OPENCODE_GO = {
  providerId: 'PV-MAGPIE-OPENCODE-GO',
  providerName: 'Magpie OpenCode Go',
  endpoint: 'http://127.0.0.1:3425/v1',
  apiKey: 'magpie',
  modelId: 'mdl-opencode-go-http-deepseek-v41-flash',
  remoteModel: 'opencode-go/deepseek-v4.1-flash',
  modelName: 'DeepSeek V4.1 Flash（Magpie）',
  contextWindow: 1_000_000,
  vision: true,
  reasoning: true,
} as const
export const OPENCODE_GO_CREDENTIAL_REASON =
  '本机 OpenCode Go 登录由 CLI 管理；目录不读取、不验证登录状态。'

export const OPENCODE_GO_LOCKED_MODEL_FIELDS = [
  'name',
  'contextWindow',
  'vision',
  'reasoning',
  'reasoningOptions',
  'reasoningEffort',
] as const

export function isReservedOpencodeGoModelId(modelId: string): boolean {
  return modelId === OPENCODE_GO_MODEL_ID
}

export function opencodeGoModelDescriptor(version = 1): StudioModelDescriptor {
  return {
    id: OPENCODE_GO_MODEL_ID,
    version,
    name: OPENCODE_GO_MODEL_NAME,
    routes: ['reply'],
    stream: 'token',
    canAbort: true,
    mimeTypes: [],
    maxBytes: 0,
    contextWindow: OPENCODE_GO_CONTEXT_WINDOW,
    reasoningOptions: [...OPENCODE_GO_REASONING_OPTIONS],
  }
}

export function opencodeGoTargetConfig(version = 1): Record<string, unknown> {
  return {
    routes: ['reply'],
    reason: null,
    models: [opencodeGoModelDescriptor(version)],
  }
}

export function opencodeGoModelLimits(): Record<string, unknown> {
  return {
    name: OPENCODE_GO_MODEL_NAME,
    contextWindow: OPENCODE_GO_CONTEXT_WINDOW,
    vision: false,
    reasoning: true,
    reasoningEffort: null,
    mimeTypes: [],
    maxBytes: 0,
    routes: ['reply'],
    stream: 'token',
    canAbort: true,
  }
}

function executableExtensions(env: NodeJS.ProcessEnv): string[] {
  if (process.platform !== 'win32') return ['']
  const raw = env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD'
  const extensions = raw
    .split(';')
    .map((entry) => entry.trim())
    .filter(Boolean)
  const all = new Set<string>()
  for (const extension of extensions) {
    all.add(extension)
    all.add(extension.toLowerCase())
  }
  return [...all]
}

function isExecutableFile(file: string): boolean {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile()) return false
    if (process.platform !== 'win32') fs.accessSync(file, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

function commandCandidates(command: string, env: NodeJS.ProcessEnv): string[] {
  const candidates = [command]
  if (process.platform === 'win32' && path.extname(command) === '') {
    for (const extension of executableExtensions(env)) candidates.push(`${command}${extension}`)
  }
  return [...new Set(candidates)]
}

function commandAvailable(command: string, env: NodeJS.ProcessEnv): boolean {
  const trimmed = command.trim()
  if (!trimmed) return false
  if (path.isAbsolute(trimmed) || /[\\/]/.test(trimmed)) {
    const resolved = path.resolve(trimmed)
    return commandCandidates(resolved, env).some((candidate) => isExecutableFile(candidate))
  }
  const directories = (env.PATH ?? env.Path ?? '')
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean)
  const names = commandCandidates(trimmed, env)
  for (const directory of directories) {
    for (const name of names) {
      if (isExecutableFile(path.join(directory, name))) return true
    }
  }
  return false
}

/**
 * Detect only whether an OpenCode CLI executable is present. This never runs
 * the CLI, touches its configuration/auth files, or performs network I/O.
 */
export function isOpencodeCliInstalled(env: NodeJS.ProcessEnv = process.env): boolean {
  const configured = env.RELAY_OPENCODE_COMMAND?.trim()
  return commandAvailable(configured || 'opencode', env)
}
