import type { FastifyInstance } from 'fastify'
import type { PlatformConfigRuntime } from '../types.js'
import { ApiError } from '../errors.js'
import { resolveHarnessCommand } from '../command-resolver.js'
import { snapshotAsync, writeNative } from '../engine-config.js'
import { nowIso } from '../util.js'
import { ok, parseWith, withIdempotency } from './helpers.js'
import { effectiveHarness, configView } from './types.js'
import { harnessSchema, engineConfigSchema, putConfigSchema } from './schemas.js'
import type { RelayServices } from './types.js'

export function registerConfigRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {


  app.get(`${prefix}/config`, async () => {
    return ok({ config: configView(services.config.get()) })
  })



  app.put(`${prefix}/config`, async (request, reply) => {
    const body = parseWith(putConfigSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 200, () => {
      services.config.replace(body.config as PlatformConfigRuntime)
      services.runs.notifyCapacityReleased()
      return { config: configView(services.config.get()) }
    })
  })



  app.post(`${prefix}/config/reset`, async (request, reply) => {
    return withIdempotency(request, reply, services.idempotency, 200, () => {
      const config = configView(services.config.reset())
      services.runs.notifyCapacityReleased()
      return { config }
    })
  })



  app.get(`${prefix}/engines/config`, async () => {
    const config = services.config.get()
    const engines = []
    for (const harnessConfig of config.harnesses) {
      const command = resolveHarnessCommand(
        services.env.commandOverrides[harnessConfig.harness] ?? harnessConfig.endpoint,
      )
      const engine = await snapshotAsync(harnessConfig.harness, command)
      engine.override = {
        provider: harnessConfig.provider,
        model: harnessConfig.defaultModel,
        reasoningEffort: harnessConfig.reasoningEffort,
      }
      engines.push(engine)
    }
    return ok({ engines })
  })



  app.put(`${prefix}/engines/:harness/config`, async (request, reply) => {
    const { harness: rawHarness } = request.params as { harness: string }
    const parsed = harnessSchema.safeParse(rawHarness.toUpperCase())
    if (!parsed.success) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        `未知执行引擎 ${rawHarness}。`,
        `Unknown harness ${rawHarness}.`,
        { harness: rawHarness },
      )
    }
    const harness = parsed.data
    const body = parseWith(engineConfigSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, async () => {
      let notes: string[] = []
      if (body.syncNative) {
        try {
          notes = writeNative(
            harness,
            body.provider ?? '',
            body.model,
            body.reasoningEffort ?? '',
          )
        } catch (error) {
          throw new ApiError(
            400,
            'ENGINE_CONFIG_ERROR',
            `引擎配置写入失败：${error instanceof Error ? error.message : String(error)}`,
            `Engine config write failed: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
      const config = services.config.updateHarness(harness, {
        provider: body.provider,
        defaultModel: body.model,
        reasoningEffort: body.reasoningEffort,
      })
      const command = resolveHarnessCommand(
        services.env.commandOverrides[harness] ?? config.endpoint,
      )
      const engine = await snapshotAsync(harness, command)
      engine.override = {
        provider: config.provider,
        model: config.defaultModel,
        reasoningEffort: config.reasoningEffort,
      }
      return {
        config: configView(services.config.get()),
        engine,
        notes,
      }
    })
  })



  app.post(`${prefix}/harnesses/probe`, async (request, reply) => {
    return withIdempotency(request, reply, services.idempotency, 200, async () => ({
      harnesses: (await services.probes.probeAll()).map(effectiveHarness),
      probedAt: nowIso(),
    }))
  })



  app.post(`${prefix}/harnesses/:harness/probe`, async (request, reply) => {
    const { harness: rawHarness } = request.params as { harness: string }
    const parsed = harnessSchema.safeParse(rawHarness.toUpperCase())
    if (!parsed.success) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        `未知执行引擎 ${rawHarness}。`,
        `Unknown harness ${rawHarness}.`,
        { harness: rawHarness },
      )
    }
    return withIdempotency(request, reply, services.idempotency, 200, async () => ({
      harness: effectiveHarness(await services.probes.probeOne(parsed.data)),
      probedAt: nowIso(),
    }))
  })
}
