import type { Harness } from './types.js'
import type { RelayDatabase } from './db.js'
import type { RuntimeEnvironment } from './env.js'
import type { ConfigService } from './config-service.js'
import type { EventBus } from './events.js'
import type { AdapterRegistry } from './adapters.js'
import { ApiError } from './errors.js'

export class ProbeService {
  private timer: NodeJS.Timeout | undefined
  private readonly inFlight = new Map<Harness, Promise<ReturnType<ConfigService['harness']>>>()

  constructor(
    private readonly db: RelayDatabase,
    private readonly env: RuntimeEnvironment,
    private readonly config: ConfigService,
    private readonly events: EventBus,
    private readonly adapters: AdapterRegistry,
  ) {}

  start(): void {
    if (this.env.probeOnStart) {
      // Do not await: startup and API readiness must not depend on third-party
      // CLI latency.
      void this.probeAll().catch(() => undefined)
    }
    if (this.env.probeIntervalSec > 0) {
      this.timer = setInterval(() => {
        void this.probeAll().catch(() => undefined)
      }, this.env.probeIntervalSec * 1000)
      this.timer.unref?.()
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  async probeOne(harness: Harness): Promise<ReturnType<ConfigService['harness']>> {
    const existing = this.inFlight.get(harness)
    if (existing) return existing
    const promise = (async () => {
      const config = this.config.harness(harness)
      const result = await this.adapters.probe(harness, config, this.env.probeTimeoutMs)
      const queue = Number(
        (
          this.db
            .prepare(
              "SELECT COUNT(*) AS count FROM runs WHERE harness = ? AND state IN ('queued','running')",
            )
            .get(harness) as { count: number }
        ).count,
      )
      const updated = this.config.updateHarness(harness, {
        status: result.status,
        latencyMs: result.latencyMs,
        queue,
        lastProbeAt: result.lastProbeAt,
        ...(result.version ? { version: result.version } : { version: undefined }),
        ...(result.probeError ? { probeError: result.probeError } : { probeError: undefined }),
        resolvedCommand: result.resolvedCommand,
      })
      if (!result.version) delete updated.version
      if (!result.probeError) delete updated.probeError
      this.events.emit('harness.probed', { harness: updated })
      return updated
    })().finally(() => {
      this.inFlight.delete(harness)
    })
    this.inFlight.set(harness, promise)
    return promise
  }

  async probeAll(): Promise<ReturnType<ConfigService['harness']>[]> {
    const enabled = this.config.get().harnesses.filter((item) => item.enabled)
    return Promise.all(enabled.map((item) => this.probeOne(item.harness)))
  }

  async ensureAvailable(harness: Harness): Promise<ReturnType<ConfigService['harness']>> {
    const current = this.config.harness(harness)
    if (!current.enabled) {
      throw new ApiError(
        503,
        'HARNESS_UNAVAILABLE',
        `${harness} 已在配置中禁用。`,
        `${harness} is disabled in configuration.`,
        { harness },
      )
    }
    const probed = current.status !== 'online' ? await this.probeOne(harness) : current
    if (probed.status === 'offline') {
      throw new ApiError(
        503,
        'HARNESS_UNAVAILABLE',
        `${harness} 探针离线：${probed.probeError ?? '命令不可用'}。`,
        `${harness} probe is offline: ${probed.probeError ?? 'command unavailable'}.`,
        {
          harness,
          status: probed.status,
          probeError: probed.probeError,
          command: probed.resolvedCommand,
        },
      )
    }
    return probed
  }
}
