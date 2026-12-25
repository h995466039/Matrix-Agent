import fs from 'node:fs'
import path from 'node:path'
import crossSpawn from 'cross-spawn'
import type { RuntimeEnvironment } from '../env.js'
import type { ConfigService } from '../config-service.js'
import type { RelayDatabase } from '../db.js'
import type { Harness, HarnessDescriptor, SupportState } from '../types.js'
import { resolveHarnessCommand } from '../command-resolver.js'
import { dshHelpArgs, dshTransport, dshVersionArgs, isDshTuiCommand } from '../dsh-command.js'
import { opencodeReadOnlyEnv, verifyOpenCodeReadOnlyProbe } from '../opencode-permissions.js'
import { runCommandCapture, sanitizeChildProcessEnv, type CommandCaptureResult } from '../process.js'
import { nowIso, sha256 } from '../util.js'

const HARNESSES: Harness[] = ['PI', 'DSH', 'OPENCODE']
const CACHE_TTL_MS = 60_000
// A cold PI CLI can occasionally leave the first `--help` process lingering
// past its timeout or exit with empty output. Retry once, never unboundedly.
const PI_HELP_MAX_ATTEMPTS = 2

interface ProbeEvidence {
  harness: Harness
  checkedAt: string
  command: string
  executableDigest: string
  version: string
  protocol: string
  protocolVerified: boolean
  checks: Array<{ name: string; ok: boolean; detail: string }>
  transport?: string
  launcherVersion?: string
  runtimeVersion?: string
  rpcResponse?: unknown
  helpExcerpt?: string
  helpAttempts?: number
  helpTimedOut?: boolean
  helpExitCode?: number | null
  error?: string
}

interface CachedDescriptor {
  digest: string
  at: number
  descriptor: HarnessDescriptor
}

function unsupportedAttachments() {
  return {
    input: {
      afterTurn: { file: 'unverified' as SupportState, image: 'unverified' as SupportState },
      steer: { file: 'unverified' as SupportState, image: 'unverified' as SupportState },
    },
    output: { file: 'unverified' as SupportState, image: 'unverified' as SupportState },
  }
}

function baseDescriptor(harness: Harness): HarnessDescriptor {
  return {
    harness,
    version: '',
    executableDigest: '',
    protocol: '',
    capabilities: {
      streaming: 'unknown',
      publicOutput: 'unverified',
      activity: 'unverified',
      nativeSteer: 'unverified',
      nativeFollowUp: 'unverified',
      cooperativeInterrupt: 'unverified',
      continueNativeSession: 'unverified',
      toolApprovals: 'unverified',
      enforcedReadOnly: 'unverified',
      attachments: unsupportedAttachments(),
    },
    hostCapabilities: {
      hostQueue: 'supported',
      hostStop: 'supported',
      dispatchPause: 'supported',
    },
    probe: {
      state: 'stale',
      checkedAt: nowIso(),
    },
  }
}

function executableDigest(command: string): string {
  try {
    if (fs.existsSync(command) && fs.statSync(command).isFile()) {
      return sha256(fs.readFileSync(command))
    }
  } catch {
    // Fall through to hashing the resolved path and command string.
  }
  return sha256(command)
}

/** Spawn a live PI RPC process and verify the JSONL control protocol with get_state. */
function probePiRpc(
  command: string,
  cwd: string,
  timeoutMs: number,
): Promise<{ ok: boolean; response?: unknown; error?: string; stderr?: string }> {
  return new Promise((resolve) => {
    const args = [
      '--mode',
      'rpc',
      '--no-session',
      '--no-tools',
      '--no-extensions',
      '--no-mcp',
      '--no-skills',
      '--no-context-files',
      '--no-prompt-templates',
    ]
    let settled = false
    let buffer = ''
    let stderr = ''
    const child = crossSpawn(command, args, {
      cwd,
      env: sanitizeChildProcessEnv(process.env),
      shell: false,
      windowsHide: true,
      stdio: 'pipe',
    })
    const finish = (result: { ok: boolean; response?: unknown; error?: string; stderr?: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        child.stdin?.end()
      } catch {
        // Already closed.
      }
      setTimeout(() => {
        try {
          if (child.exitCode === null && child.pid) child.kill()
        } catch {
          // Best effort cleanup.
        }
      }, 250).unref?.()
      resolve(result)
    }
    const timer = setTimeout(() => {
      finish({ ok: false, error: `PI RPC handshake timed out after ${timeoutMs}ms`, stderr })
    }, timeoutMs)
    timer.unref?.()
    child.once('error', (error) => finish({ ok: false, error: error.message }))
    child.once('close', (code) => {
      if (!settled) {
        finish({ ok: false, error: `PI RPC exited before responding (code ${code ?? 'null'})`, stderr })
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8').slice(0, 4000)
    })
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '')
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
        if (!line.trim()) continue
        try {
          const record = JSON.parse(line) as Record<string, unknown>
          if (record.type === 'response' && record.id === 'probe-1') {
            finish({
              ok: record.success === true,
              response: record,
              ...(record.success === true ? {} : { error: String(record.error ?? 'get_state failed') }),
            })
          }
        } catch {
          // Ignore non-JSON stdout during handshake; protocol requires JSONL.
        }
      }
    })
    const stdin = child.stdin
    if (!stdin) {
      finish({ ok: false, error: 'PI RPC stdin is unavailable' })
      return
    }
    stdin.on('error', () => undefined)
    stdin.write(`${JSON.stringify({ id: 'probe-1', type: 'get_state' })}\n`)
  })
}

interface PiHelpProbe {
  result: CommandCaptureResult
  text: string
  attempts: number
  ok: boolean
}

/**
 * Capture PI `--help` with a single bounded retry. Only transient failures
 * (timeout, non-zero exit, spawn error or empty output) are retried; a valid
 * non-empty help response is never retried, even when required flags are
 * absent. Callers must still verify every required flag before granting
 * read-only isolation.
 */
async function probePiHelp(
  command: string,
  cwd: string,
  timeoutMs: number,
): Promise<PiHelpProbe> {
  const attemptTimeoutMs = Math.min(timeoutMs, 8_000)
  let last: CommandCaptureResult | null = null
  let lastText = ''
  for (let attempt = 1; attempt <= PI_HELP_MAX_ATTEMPTS; attempt += 1) {
    const result = await runCommandCapture(command, ['--help'], {
      cwd,
      timeoutMs: attemptTimeoutMs,
    })
    const text = `${result.stdout}\n${result.stderr}`
    const ok =
      !result.errorCode &&
      !result.timedOut &&
      result.exitCode === 0 &&
      text.trim().length > 0
    last = result
    lastText = text
    if (ok) return { result, text, attempts: attempt, ok: true }
    // ENOENT/EACCES and similar spawn failures are deterministic; do not retry.
    if (result.errorCode) return { result, text, attempts: attempt, ok: false }
  }
  return {
    result: last as CommandCaptureResult,
    text: lastText,
    attempts: PI_HELP_MAX_ATTEMPTS,
    ok: false,
  }
}

async function runProbe(
  harness: Harness,
  env: RuntimeEnvironment,
  config: ConfigService,
  timeoutMs: number,
): Promise<{ descriptor: HarnessDescriptor; evidence: ProbeEvidence }> {
  const harnessConfig = config.harness(harness)
  const command = resolveHarnessCommand(env.commandOverrides[harness] ?? harnessConfig.endpoint)
  const digest = executableDigest(command)
  const checkedAt = nowIso()
  const descriptor = baseDescriptor(harness)
  descriptor.executableDigest = digest
  descriptor.probe.checkedAt = checkedAt
  const evidence: ProbeEvidence = {
    harness,
    checkedAt,
    command,
    executableDigest: digest,
    version: '',
    protocol: '',
    protocolVerified: false,
    checks: [],
  }

  const dshTui = harness === 'DSH' && isDshTuiCommand(command)
  const versionArgs = harness === 'DSH' ? dshVersionArgs(command, 'launcher') : ['--version']
  const versionResult = await runCommandCapture(command, versionArgs, {
    cwd: env.dataDir,
    timeoutMs: Math.min(timeoutMs, 8_000),
  })
  const launcherLine = (versionResult.stdout || versionResult.stderr).trim().split(/\r?\n/)[0]?.trim() ?? ''
  let version = launcherLine
  if (versionResult.errorCode || versionResult.exitCode !== 0 || !launcherLine) {
    descriptor.probe.state = 'failed'
    descriptor.probe.reason =
      versionResult.errorMessage ||
      `Unable to read ${harness} version (exit ${versionResult.exitCode ?? 'null'}).`
    evidence.error = descriptor.probe.reason
    evidence.checks.push({ name: 'version', ok: false, detail: descriptor.probe.reason })
    return { descriptor, evidence }
  }
  if (harness === 'DSH') {
    evidence.transport = dshTransport(command)
    if (dshTui) {
      const runtimeResult = await runCommandCapture(command, dshVersionArgs(command, 'runtime'), {
        cwd: env.dataDir,
        timeoutMs: Math.min(timeoutMs, 8_000),
      })
      const runtimeLine =
        (runtimeResult.stdout || runtimeResult.stderr).trim().split(/\r?\n/)[0]?.trim() ?? ''
      if (runtimeResult.errorCode || runtimeResult.exitCode !== 0 || !runtimeLine) {
        descriptor.probe.state = 'failed'
        descriptor.probe.reason =
          runtimeResult.errorMessage ||
          `Unable to read DSH runtime version through dsh-tui (exit ${runtimeResult.exitCode ?? 'null'}).`
        evidence.error = descriptor.probe.reason
        evidence.checks.push({ name: 'version', ok: false, detail: descriptor.probe.reason })
        return { descriptor, evidence }
      }
      const launcherVersion =
        launcherLine.match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/)?.[0] ?? launcherLine
      version = `dsh-tui ${launcherVersion} / DSH ${runtimeLine}`
      evidence.launcherVersion = launcherLine
      evidence.runtimeVersion = runtimeLine
      evidence.checks.push({ name: 'launcher-version', ok: true, detail: launcherLine })
      evidence.checks.push({ name: 'dsh-tui-passthrough-version', ok: true, detail: runtimeLine })
    } else {
      evidence.runtimeVersion = version
    }
  }
  descriptor.version = version
  evidence.version = version
  evidence.checks.push({ name: 'version', ok: true, detail: version })

  let helpText = ''
  if (harness === 'PI') {
    const help = await probePiHelp(command, env.dataDir, timeoutMs)
    helpText = help.text
    evidence.helpAttempts = help.attempts
    evidence.helpTimedOut = help.result.timedOut
    evidence.helpExitCode = help.result.exitCode
    const rpc = await probePiRpc(command, env.dataDir, Math.min(timeoutMs, 8_000))
    evidence.rpcResponse = rpc.response ?? null
    evidence.helpExcerpt = helpText.slice(0, 4000)
    evidence.protocol = 'pi-rpc-jsonl'
    evidence.protocolVerified = rpc.ok
    evidence.checks.push({
      name: 'rpc-get_state',
      ok: rpc.ok,
      detail: rpc.ok ? 'PI RPC JSONL get_state responded successfully.' : rpc.error ?? 'failed',
    })
    const helpOk = help.ok
    const has = (flag: string) => helpOk && helpText.includes(flag)
    const rpcOk = rpc.ok
    const requiredReadOnlyFlags = ['--tools', '--no-mcp', '--no-extensions']
    const missingReadOnlyFlags = requiredReadOnlyFlags.filter((flag) => !has(flag))
    const readOnlyVerified = helpOk && missingReadOnlyFlags.length === 0
    descriptor.protocol = 'pi-rpc-jsonl'
    descriptor.probe.state = rpcOk ? 'ok' : 'failed'
    if (!rpcOk) descriptor.probe.reason = rpc.error ?? 'PI RPC handshake failed.'
    descriptor.capabilities.streaming = rpcOk ? 'token' : 'unknown'
    descriptor.capabilities.publicOutput = rpcOk ? 'supported' : 'unverified'
    descriptor.capabilities.activity = rpcOk ? 'supported' : 'unverified'
    descriptor.capabilities.nativeSteer = rpcOk ? 'supported' : 'unverified'
    descriptor.capabilities.nativeFollowUp = rpcOk ? 'supported' : 'unverified'
    descriptor.capabilities.cooperativeInterrupt = rpcOk ? 'supported' : 'unverified'
    descriptor.capabilities.continueNativeSession =
      rpcOk && has('--session-id') ? 'supported' : 'unverified'
    descriptor.capabilities.enforcedReadOnly =
      rpcOk && readOnlyVerified ? 'supported' : 'unverified'
    descriptor.capabilities.toolApprovals = 'unsupported'
    evidence.checks.push({
      name: 'read-only-tool-allowlist',
      ok: readOnlyVerified,
      detail: !helpOk
        ? `PI --help did not complete successfully after ${help.attempts} attempt(s)` +
          `${help.result.timedOut ? ' (timed out).' : ` (exit ${help.result.exitCode ?? 'null'}).`}`
        : missingReadOnlyFlags.length > 0
          ? `Required PI read-only help flags missing: ${missingReadOnlyFlags.join(', ')}.`
          : '--tools, --no-mcp and --no-extensions are exposed in PI --help.',
    })
    evidence.checks.push({
      name: 'native-session-flag',
      ok: helpOk && has('--session-id'),
      detail: !helpOk
        ? 'PI --help output unavailable; --session-id cannot be verified.'
        : has('--session-id')
          ? '--session-id is exposed.'
          : '--session-id flag missing.',
    })
  } else if (harness === 'DSH') {
    const help = await runCommandCapture(command, dshHelpArgs(command), {
      cwd: env.dataDir,
      timeoutMs: Math.min(timeoutMs, 8_000),
    })
    helpText = `${help.stdout}\n${help.stderr}`
    evidence.helpExcerpt = helpText.slice(0, 4000)
    evidence.protocol = 'dsh-headless-json'
    const has = (flag: string) => helpText.includes(flag)
    const helpOk = help.exitCode === 0 && has('--json')
    evidence.protocolVerified = helpOk
    evidence.checks.push({
      name: 'headless-help',
      ok: helpOk,
      detail: helpOk ? 'DSH headless exposes JSON stream and session flags.' : 'help output missing --json.',
    })
    descriptor.protocol = 'dsh-headless-json'
    descriptor.probe.state = helpOk ? 'ok' : 'failed'
    if (!helpOk) descriptor.probe.reason = 'DSH headless protocol flags could not be verified.'
    descriptor.capabilities.streaming = helpOk ? 'step' : 'unknown'
    descriptor.capabilities.publicOutput = helpOk ? 'supported' : 'unverified'
    descriptor.capabilities.activity = helpOk ? 'supported' : 'unverified'
    descriptor.capabilities.enforcedReadOnly =
      helpOk && has('--permission-mode') && has('--approval-policy')
        ? 'supported'
        : 'unverified'
    descriptor.capabilities.continueNativeSession =
      helpOk && has('--session-id') ? 'supported' : 'unverified'
    descriptor.capabilities.nativeSteer = 'unsupported'
    descriptor.capabilities.nativeFollowUp = 'unsupported'
    descriptor.capabilities.cooperativeInterrupt = 'unsupported'
    descriptor.capabilities.toolApprovals = 'unverified'
    evidence.checks.push({
      name: 'session-flag',
      ok: has('--session-id'),
      detail: has('--session-id') ? '--session-id is exposed.' : '--session-id flag missing.',
    })
    evidence.checks.push({
      name: 'permission-mode',
      ok: has('--permission-mode'),
      detail: has('--permission-mode') ? '--permission-mode is exposed.' : '--permission-mode missing.',
    })
  } else {
    const help = await runCommandCapture(command, ['run', '--help'], {
      cwd: env.dataDir,
      timeoutMs: Math.min(timeoutMs, 8_000),
    })
    helpText = `${help.stdout}\n${help.stderr}`
    evidence.helpExcerpt = helpText.slice(0, 4000)
    evidence.protocol = 'opencode-run-json'
    const has = (flag: string) => helpText.includes(flag)
    const helpOk =
      !help.errorCode &&
      !help.timedOut &&
      help.exitCode === 0 &&
      has('--format')
    evidence.protocolVerified = helpOk
    evidence.checks.push({
      name: 'run-help',
      ok: helpOk,
      detail: helpOk
        ? 'OpenCode run exposes JSON format.'
        : 'opencode run --help did not verify --format.',
    })
    descriptor.protocol = 'opencode-run-json'
    descriptor.probe.state = helpOk ? 'ok' : 'failed'
    if (!helpOk) {
      descriptor.probe.reason =
        help.errorMessage ||
        (help.timedOut
          ? 'OpenCode run --help timed out.'
          : 'OpenCode run JSON protocol could not be verified (missing run --help --format).')
    }
    descriptor.capabilities.streaming = helpOk ? 'step' : 'unknown'
    descriptor.capabilities.publicOutput = helpOk ? 'supported' : 'unverified'
    descriptor.capabilities.activity = helpOk ? 'supported' : 'unverified'
    // Native steer has no documented confirmation signal in OpenCode CLI; only
    // Matrix host queue is available. Native session binding is not verified.
    descriptor.capabilities.nativeSteer = 'unsupported'
    descriptor.capabilities.nativeFollowUp = 'unsupported'
    descriptor.capabilities.cooperativeInterrupt = 'unsupported'
    descriptor.capabilities.continueNativeSession = 'unverified'
    // OpenCode v2 only applies inline OPENCODE_CONFIG_CONTENT to a private
    // `--standalone` server and uses an ordered `permissions` array. Verify the
    // effective `build` agent policy from `debug agents`; never trust `--help`
    // or prompt-only read-only instructions. v1 CLIs without this verifiable
    // path stay unverified and are rejected before engineering task acceptance.
    const hasStandalone = has('--standalone')
    let readOnlyVerified = false
    let readOnlyDetail =
      'OpenCode CLI help unavailable; read-only isolation cannot be verified.'
    if (helpOk && hasStandalone) {
      const debugAgents = await runCommandCapture(command, ['--standalone', 'debug', 'agents'], {
        cwd: env.dataDir,
        timeoutMs: Math.min(timeoutMs, 10_000),
        env: opencodeReadOnlyEnv(process.env),
      })
      const verification = verifyOpenCodeReadOnlyProbe(debugAgents.stdout)
      const debugOk =
        !debugAgents.errorCode &&
        !debugAgents.timedOut &&
        debugAgents.exitCode === 0 &&
        verification.ok
      readOnlyVerified = debugOk
      readOnlyDetail = debugOk
        ? 'OpenCode v2 --standalone debug agents confirms the effective build policy denies edit/shell and allows only read/grep/glob/list.'
        : debugAgents.errorCode
          ? `OpenCode debug agents failed to start (${debugAgents.errorCode}).`
          : debugAgents.timedOut
            ? 'OpenCode debug agents timed out.'
            : debugAgents.exitCode !== 0
              ? `OpenCode debug agents exited ${debugAgents.exitCode}.`
              : verification.reason ?? 'OpenCode effective permissions could not be verified.'
      evidence.checks.push({
        name: 'debug-agents',
        ok: debugOk,
        detail: readOnlyDetail,
      })
    } else {
      evidence.checks.push({
        name: 'debug-agents',
        ok: false,
        detail: helpOk
          ? 'OpenCode run --help does not expose --standalone; inline read-only config cannot be verified.'
          : 'OpenCode CLI help unavailable; debug agents cannot be verified.',
      })
    }
    descriptor.capabilities.enforcedReadOnly = readOnlyVerified ? 'supported' : 'unverified'
    descriptor.capabilities.toolApprovals = 'unsupported'
    evidence.checks.push({
      name: 'read-only-isolation',
      ok: readOnlyVerified,
      detail: readOnlyDetail,
    })
  }

  return { descriptor, evidence }
}

/** Persistent capability handshake descriptors for V5 (GET /api/v1/harnesses). */
export class HarnessHandshake {
  private readonly cache = new Map<Harness, CachedDescriptor>()
  private readonly inFlight = new Map<Harness, Promise<HarnessDescriptor>>()

  constructor(
    private readonly env: RuntimeEnvironment,
    private readonly config: ConfigService,
    private readonly db?: RelayDatabase,
  ) {}

  async list(options: { force?: boolean } = {}): Promise<HarnessDescriptor[]> {
    const descriptors: HarnessDescriptor[] = []
    for (const harness of HARNESSES) {
      descriptors.push(await this.probe(harness, options.force === true))
    }
    return descriptors
  }

  async probe(harness: Harness, force = false): Promise<HarnessDescriptor> {
    const existing = this.inFlight.get(harness)
    if (existing && !force) return existing
    const task = this.probeUncached(harness, force).finally(() => {
      if (this.inFlight.get(harness) === task) this.inFlight.delete(harness)
    })
    this.inFlight.set(harness, task)
    return task
  }

  private async probeUncached(harness: Harness, force: boolean): Promise<HarnessDescriptor> {
    const harnessConfig = this.config.harness(harness)
    const command = resolveHarnessCommand(this.env.commandOverrides[harness] ?? harnessConfig.endpoint)
    const digest = executableDigest(command)
    const cached = this.cache.get(harness)
    if (!force && cached && cached.digest === digest && Date.now() - cached.at < CACHE_TTL_MS) {
      return cached.descriptor
    }
    const { descriptor, evidence } = await runProbe(harness, this.env, this.config, this.env.probeTimeoutMs)
    try {
      const dir = path.join(this.env.dataDir, 'harness-probes')
      fs.mkdirSync(dir, { recursive: true })
      const file = path.join(dir, `${harness}-${digest.slice(0, 12)}.json`)
      fs.writeFileSync(file, JSON.stringify(evidence, null, 2), 'utf8')
      descriptor.probe.evidenceRef = file
    } catch {
      // Evidence persistence is best effort; probe state still reports honestly.
    }
    if (descriptor.probe.state === 'failed') {
      descriptor.capabilities.nativeSteer = 'unverified'
      descriptor.capabilities.nativeFollowUp = 'unverified'
      descriptor.capabilities.cooperativeInterrupt = 'unverified'
      descriptor.capabilities.continueNativeSession = 'unverified'
      descriptor.capabilities.enforcedReadOnly = 'unverified'
    }
    if (harness === 'PI') {
      descriptor.limits = { promptBytes: 512 * 1024 }
    }
    if (this.db) {
      try {
        this.db
          .prepare(
            `INSERT INTO schema_meta(key, value) VALUES (?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          )
          .run(`harness_enforced_readonly_${harness}`, descriptor.capabilities.enforcedReadOnly)
      } catch {
        // Capability persistence is best effort; live probes remain authoritative.
      }
    }
    this.cache.set(harness, { digest, at: Date.now(), descriptor })
    return descriptor
  }
}

export function clearHarnessProbeCacheForTests(): void {
  // Kept for test isolation; caches live per app instance in normal use.
}
