import type {
  ApprovalTriggers,
  Harness,
  HarnessCapabilities,
  PlatformConfigRuntime,
  HarnessConfigRuntime,
} from './types.js'
import type { RelayDatabase } from './db.js'
import type { RuntimeEnvironment } from './env.js'
import { ApiError } from './errors.js'
import { validateAndCreateWorktreeRoot } from './safety.js'
import { resolveHarnessCommand } from './command-resolver.js'
import { nowIso, parseJson } from './util.js'

export const HARD_CAPABILITIES: Record<Harness, HarnessCapabilities> = {
  PI: {
    structuredEvents: true,
    midRunInput: false,
    pause: false,
    resume: false,
    approval: false,
    usage: true,
  },
  DSH: {
    structuredEvents: true,
    midRunInput: false,
    pause: false,
    resume: false,
    approval: false,
    usage: false,
  },
  OPENCODE: {
    structuredEvents: true,
    midRunInput: false,
    pause: false,
    resume: false,
    approval: false,
    usage: false,
  },
}

export const HARNESS_NAMES: Harness[] = ['DSH', 'OPENCODE', 'PI']
const DEFAULT_MAX_CONCURRENCY = 3

function applyCapabilityCeiling(
  harness: Harness,
  capabilities: Partial<HarnessCapabilities> | undefined,
): HarnessCapabilities {
  const ceiling = HARD_CAPABILITIES[harness]
  return {
    structuredEvents: ceiling.structuredEvents && capabilities?.structuredEvents !== false,
    midRunInput: ceiling.midRunInput && capabilities?.midRunInput === true,
    pause: ceiling.pause && capabilities?.pause === true,
    resume: ceiling.resume && capabilities?.resume === true,
    approval: ceiling.approval && capabilities?.approval === true,
    usage: ceiling.usage && capabilities?.usage !== false,
  }
}

function defaultHarness(
  harness: Harness,
  env: RuntimeEnvironment,
): HarnessConfigRuntime {
  const preferredDsh =
    harness === 'DSH' && resolveHarnessCommand('dsh-tui') !== 'dsh-tui' ? 'dsh-tui' : 'dsh'
  const command = env.commandOverrides[harness] ?? (harness === 'DSH' ? preferredDsh : harness.toLowerCase())
  const notes: Record<Harness, [string, string]> = {
    PI: [
      'CLI JSON 模式，持久 session；不支持运行中引导或暂停。',
      'CLI JSON mode with persistent sessions; no in-run guidance or pause.',
    ],
    DSH: [
      'Headless CLI JSON 模式（优先通过 dsh-tui dsh 透传），任务经 stdin 输入；不支持运行中引导或暂停，需 Node >= 24.9.0。',
      'Headless CLI JSON mode (prefers dsh-tui dsh passthrough); input via stdin. No in-run guidance/pause. Requires Node >= 24.9.0.',
    ],
    OPENCODE: [
      'CLI JSON 模式（--auto）；无 API 级引导/暂停，长提示受命令行长度限制。',
      'CLI JSON mode (--auto). No API-level guide/pause; long prompts are limited by argv size.',
    ],
  }
  return {
    harness,
    enabled: true,
    mode: 'cli-stream',
    endpoint: command,
    provider: '',
    defaultModel: '',
    reasoningEffort: '',
    maxConcurrency: DEFAULT_MAX_CONCURRENCY,
    stallTimeoutSec: 900,
    heartbeatSec: 15,
    capabilities: HARD_CAPABILITIES[harness],
    status: 'offline',
    latencyMs: 0,
    queue: 0,
    lastProbeAt: '',
    notes: notes[harness][0],
    notesEn: notes[harness][1],
    resolvedCommand: resolveHarnessCommand(command),
  }
}

export function createDefaultConfig(env: RuntimeEnvironment): PlatformConfigRuntime {
  return {
    autonomyLevel: 'approve-critical',
    oneWriterPerRepo: true,
    requireCrossReview: true,
    autoContextCapsule: true,
    answerMode: 'engine',
    worktreeRoot: env.worktreesRoot,
    branchTemplate: 'relay/{mission}/{project}/{task}/{runId}',
    liveSimulation: false,
    density: 'comfortable',
    motionMode: 'full',
    approvalTriggers: {
      lockRelease: true,
      contractChange: false,
      stagePromote: false,
      externalPush: false,
    },
    harnesses: HARNESS_NAMES.map((harness) => defaultHarness(harness, env)),
    approvalInterceptionSupport: {
      lockRelease: true,
      contractChange: true,
      stagePromote: true,
      externalPush: true,
    },
  }
}

function sanitizeConfig(
  incoming: PlatformConfigRuntime,
  current: PlatformConfigRuntime,
  env: RuntimeEnvironment,
): PlatformConfigRuntime {
  if (incoming.liveSimulation) {
    throw new ApiError(
      422,
      'CAPABILITY_UNSUPPORTED',
      '后端不使用模拟执行；liveSimulation 必须为 false。',
      'The backend does not simulate execution; liveSimulation must be false.',
    )
  }
  if (!Array.isArray(incoming.harnesses) || incoming.harnesses.length !== HARNESS_NAMES.length) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      '配置必须包含 DSH、OPENCODE、PI 三项 Harness。',
      'Configuration must contain exactly DSH, OPENCODE, and PI harness entries.',
    )
  }
  const configuredNames = new Set(incoming.harnesses.map((item) => item.harness))
  if (configuredNames.size !== HARNESS_NAMES.length || !HARNESS_NAMES.every((name) => configuredNames.has(name))) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      'Harness 配置必须且只能包含 DSH、OPENCODE、PI。',
      'Harness configuration must contain each of DSH, OPENCODE, and PI exactly once.',
    )
  }
  const worktreeRoot = validateAndCreateWorktreeRoot(
    incoming.worktreeRoot,
    env.allowedWorktreeRoots,
  )

  const harnesses = HARNESS_NAMES.map((harness) => {
    const next = incoming.harnesses.find((item) => item.harness === harness)!
    const previous = current.harnesses?.find((item) => item.harness === harness)
    const command = env.commandOverrides[harness] ?? next.endpoint
    const endpointChanged = !previous || previous.endpoint !== next.endpoint || previous.mode !== next.mode
    return {
      ...next,
      harness,
      endpoint: next.endpoint,
      // Older snapshots store the old default and an explicit 1 identically.
      // Only fill in missing/invalid limits; never raise a saved 1 on upgrade.
      maxConcurrency: Number.isInteger(next.maxConcurrency) && next.maxConcurrency > 0
        ? next.maxConcurrency : DEFAULT_MAX_CONCURRENCY,
      provider: typeof next.provider === 'string' ? next.provider : '',
      defaultModel: typeof next.defaultModel === 'string' ? next.defaultModel : '',
      reasoningEffort:
        typeof next.reasoningEffort === 'string' ? next.reasoningEffort : '',
      // The current adapters are CLI-stream only. Keep persisted configuration
      // honest instead of claiming a PTY/API transport that does not exist.
      mode: 'cli-stream' as const,
      capabilities: applyCapabilityCeiling(harness, next.capabilities),
      status: endpointChanged ? ('offline' as const) : (previous?.status ?? 'offline'),
      latencyMs: endpointChanged ? 0 : (previous?.latencyMs ?? 0),
      queue: previous?.queue ?? 0,
      lastProbeAt: endpointChanged ? '' : (previous?.lastProbeAt ?? ''),
      resolvedCommand: resolveHarnessCommand(command),
      ...(endpointChanged || !previous?.version ? {} : { version: previous.version }),
      ...(endpointChanged || !previous?.probeError ? {} : { probeError: previous.probeError }),
    }
  })

  return {
    ...incoming,
    liveSimulation: false,
    worktreeRoot,
    harnesses,
    approvalInterceptionSupport: {
      lockRelease: true,
      contractChange: true,
      stagePromote: true,
      externalPush: true,
    },
  }
}

export class ConfigService {
  // This object is read on every run view, queue sweep and capability check.
  // Reading and re-resolving three harnesses from SQLite each time dominated
  // listing latency, so keep one immutable snapshot until a write invalidates it.
  private cached: PlatformConfigRuntime | null = null

  constructor(
    private readonly db: RelayDatabase,
    private readonly env: RuntimeEnvironment,
  ) {}

  initialize(): void {
    this.cached = null
    const existing = this.db
      .prepare("SELECT value_json FROM platform_config WHERE key = 'platform'")
      .get() as { value_json?: string } | undefined
    if (!existing?.value_json) {
      const defaults = createDefaultConfig(this.env)
      this.db
        .prepare(
          "INSERT INTO platform_config(key, value_json, updated_at) VALUES ('platform', ?, ?)",
        )
        .run(JSON.stringify(defaults), nowIso())
      return
    }
    const parsed = parseJson<PlatformConfigRuntime | null>(existing.value_json, null)
    if (!parsed) {
      const defaults = createDefaultConfig(this.env)
      this.db
        .prepare("UPDATE platform_config SET value_json = ?, updated_at = ? WHERE key = 'platform'")
        .run(JSON.stringify(defaults), nowIso())
      return
    }
    // Re-apply hard ceilings on startup so a hand-edited database cannot claim
    // unsupported interactive capabilities.
    const sanitized = sanitizeConfig(
      {
        ...createDefaultConfig(this.env),
        ...parsed,
        harnesses: parsed.harnesses?.length
          ? parsed.harnesses.map((item) => ({ ...item, capabilities: item.capabilities }))
          : createDefaultConfig(this.env).harnesses,
      },
      parsed,
      this.env,
    )
    this.db
      .prepare("UPDATE platform_config SET value_json = ?, updated_at = ? WHERE key = 'platform'")
      .run(JSON.stringify(sanitized), nowIso())
  }

  get(): PlatformConfigRuntime {
    if (this.cached) return this.cached
    const row = this.db
      .prepare("SELECT value_json FROM platform_config WHERE key = 'platform'")
      .get() as { value_json?: string } | undefined
    if (!row?.value_json) throw new Error('Platform configuration is not initialized')
    const config = parseJson<PlatformConfigRuntime | null>(row.value_json, null)
    if (!config) throw new Error('Platform configuration is corrupted')
    const resolved = config.harnesses.map((item) => ({
      ...item,
      provider: typeof item.provider === 'string' ? item.provider : '',
      defaultModel: typeof item.defaultModel === 'string' ? item.defaultModel : '',
      reasoningEffort:
        typeof item.reasoningEffort === 'string' ? item.reasoningEffort : '',
      capabilities: applyCapabilityCeiling(item.harness, item.capabilities),
      resolvedCommand: resolveHarnessCommand(
        this.env.commandOverrides[item.harness] ?? item.endpoint,
      ),
    }))
    this.cached = {
      ...config,
      harnesses: resolved,
      approvalInterceptionSupport: {
        lockRelease: true,
        contractChange: true,
        stagePromote: true,
        externalPush: true,
      },
    }
    return this.cached
  }

  replace(incoming: PlatformConfigRuntime): PlatformConfigRuntime {
    const current = this.get()
    const sanitized = sanitizeConfig(incoming, current, this.env)
    this.db
      .prepare("UPDATE platform_config SET value_json = ?, updated_at = ? WHERE key = 'platform'")
      .run(JSON.stringify(sanitized), nowIso())
    this.cached = null
    return this.get()
  }

  reset(): PlatformConfigRuntime {
    const defaults = createDefaultConfig(this.env)
    this.db
      .prepare("UPDATE platform_config SET value_json = ?, updated_at = ? WHERE key = 'platform'")
      .run(JSON.stringify(defaults), nowIso())
    this.cached = null
    return this.get()
  }

  harness(harness: Harness): HarnessConfigRuntime {
    const config = this.get().harnesses.find((item) => item.harness === harness)
    if (!config) throw new Error(`Unknown harness ${harness}`)
    return config
  }

  approvalRequired(trigger: keyof ApprovalTriggers): boolean {
    const config = this.get()
    if (config.autonomyLevel === 'observe') return true
    return config.approvalTriggers[trigger]
  }

  updateHarness(harness: Harness, patch: Partial<HarnessConfigRuntime>): HarnessConfigRuntime {
    const config = structuredClone(this.get())
    let updated: HarnessConfigRuntime | undefined
    config.harnesses = config.harnesses.map((item) => {
      if (item.harness !== harness) return item
      updated = { ...item, ...patch, harness }
      return updated
    })
    if (!updated) throw new Error(`Unknown harness ${harness}`)
    this.db
      .prepare("UPDATE platform_config SET value_json = ?, updated_at = ? WHERE key = 'platform'")
      .run(JSON.stringify(config), nowIso())
    this.cached = null
    return updated
  }

  setHarnessQueue(harness: Harness, queue: number): void {
    const item = this.harness(harness)
    if (item.queue === queue) return
    this.updateHarness(harness, { queue })
  }
}
