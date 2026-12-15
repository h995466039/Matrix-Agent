import type { JsonObject, ToolDefinition } from '../types.js'
import { arrayField, booleanField, emptySchema, enumField, integerField, objectField, stringField } from '../schema.js'
import { routeSchemas, configView, effectiveHarness } from '../../routes/index.js'
import type { PlatformConfigRuntime } from '../../types.js'
import { snapshotAsync, writeNative } from '../../engine-config.js'
import { resolveHarnessCommand } from '../../command-resolver.js'
import { McpToolError } from '../types.js'
import type { RelayToolContext } from './shared.js'
import { parseInput, optionalString, optionalInteger, optionalEnum, objectArg, bounded, requireHarness, messageOf, HARNESSES, harnessPatchSchema } from './shared.js'

export function systemTools(context: RelayToolContext): ToolDefinition[] {
  const { services, app, authToken } = context

  return [

    {
      name: 'status',
      title: 'RELAY status',
      description:
        'Control-plane health, row counts, active run count, engine status, and the current autonomy/security settings.',
      inputSchema: emptySchema(),
      annotations: { readOnlyHint: true },
      run: async () => {
        const config = services.config.get()
        const count = (sql: string): number => {
          const row = services.db.prepare(sql).get() as { count: number } | undefined
          return Number(row?.count ?? 0)
        }
        return {
          serverTime: new Date().toISOString(),
          uptimeSec: Math.floor((Date.now() - services.startedAtMs) / 1000),
          activeRuns: count(
            "SELECT COUNT(*) AS count FROM runs WHERE state IN ('running','queued','waiting','paused')",
          ),
          counts: {
            projects: count('SELECT COUNT(*) AS count FROM projects'),
            spaces: count('SELECT COUNT(*) AS count FROM spaces'),
            missions: count('SELECT COUNT(*) AS count FROM missions'),
            runs: count('SELECT COUNT(*) AS count FROM runs'),
            agents: count('SELECT COUNT(*) AS count FROM custom_agents'),
            pendingApprovals: count(
              "SELECT COUNT(*) AS count FROM approvals WHERE state = 'pending'",
            ),
            pendingInbox: services.collaboration.getInbox('pending').length,
          },
          config: {
            autonomyLevel: config.autonomyLevel,
            oneWriterPerRepo: config.oneWriterPerRepo,
            requireCrossReview: config.requireCrossReview,
            autoContextCapsule: config.autoContextCapsule,
            worktreeRoot: config.worktreeRoot,
            branchTemplate: config.branchTemplate,
            approvalTriggers: config.approvalTriggers,
          },
          harnesses: config.harnesses.map((item) => ({
            harness: item.harness,
            enabled: item.enabled,
            status: item.status,
            provider: item.provider,
            model: item.defaultModel,
            reasoningEffort: item.reasoningEffort,
            maxConcurrency: item.maxConcurrency,
            queue: item.queue,
            lastProbeAt: item.lastProbeAt,
          })),
        }
      },
    },


    {
      name: 'bootstrap',
      title: 'Read dashboard snapshot',
      description:
        'One-call snapshot of missions, recent runs, approvals, projects, config, ticker, pending inbox, agents, and spaces. Use it for reconnaissance before drilling into a specific id.',
      inputSchema: emptySchema(),
      annotations: { readOnlyHint: true },
      run: async () => {
        const projects = await services.projects.list(false)
        return bounded({
          missions: services.missions.list(),
          runs: services.runs.listRuns({ limit: 120, detail: false }).items,
          approvals: services.approvals.list({ state: 'all' }).items,
          projects,
          config: configView(services.config.get()),
          ticker: services.events.listTicker(30),
          inbox: services.collaboration.getInbox('pending'),
          agents: services.agents.list(),
          spaces: services.spaces.list(),
        })
      },
    },


    {
      name: 'get_config',
      title: 'Get platform config',
      description:
        'Read the full RELAY platform configuration, including autonomy, worktree, approval triggers, and each engine.',
      inputSchema: emptySchema(),
      annotations: { readOnlyHint: true },
      run: () => ({ config: configView(services.config.get()) }),
    },


    {
      name: 'update_config',
      title: 'Update platform config',
      description:
        'Partially update RELAY platform configuration. Only supplied fields change; harness entries are merged by engine name. liveSimulation cannot be enabled.',
      inputSchema: objectField({
        autonomyLevel: enumField(['observe', 'approve-critical', 'autonomous-audited'], 'Autonomy level.'),
        oneWriterPerRepo: booleanField('Keep at most one writer run per repository.'),
        requireCrossReview: booleanField('Require cross-repository review.'),
        autoContextCapsule: booleanField('Automatically create context capsules.'),
        answerMode: enumField(['engine', 'local'], 'Quick answer mode: real engine or local persona.'),
        worktreeRoot: stringField('Root directory for Git worktrees.'),
        branchTemplate: stringField('Branch name template.'),
        density: enumField(['comfortable', 'compact'], 'UI density.'),
        motionMode: enumField(['full', 'reduced'], 'UI motion mode.'),
        approvalTriggers: objectField(
          {
            lockRelease: booleanField('Require approval for lock release.'),
            contractChange: booleanField('Require approval for contract changes.'),
            stagePromote: booleanField('Require approval for stage promotion.'),
            externalPush: booleanField('Require approval for external pushes.'),
          },
          { description: 'Partial approval trigger update.' },
        ),
        harnesses: arrayField(harnessPatchSchema, 'Partial engine configuration updates.'),
      }),
      annotations: { destructiveHint: true, idempotentHint: true },
      run: (args) => {
        const current = services.config.get()
        const merged = structuredClone(current) as PlatformConfigRuntime & Record<string, unknown>
        const mergedRecord = merged as unknown as Record<string, unknown>
        const scalarKeys = [
          'autonomyLevel',
          'oneWriterPerRepo',
          'requireCrossReview',
          'autoContextCapsule',
          'answerMode',
          'worktreeRoot',
          'branchTemplate',
          'density',
          'motionMode',
        ] as const
        for (const key of scalarKeys) {
          if (args[key] !== undefined) mergedRecord[key] = args[key]
        }
        const triggers = objectArg(args, 'approvalTriggers')
        if (triggers) {
          merged.approvalTriggers = { ...current.approvalTriggers, ...triggers }
        }
        const patches = args.harnesses
        if (Array.isArray(patches)) {
          for (const raw of patches) {
            if (!raw || typeof raw !== 'object') continue
            const patch = raw as JsonObject
            const harness = String(patch.harness ?? '').toUpperCase()
            const target = merged.harnesses.find((item) => item.harness === harness)
            if (!target) continue
            for (const [key, value] of Object.entries(patch)) {
              if (key === 'harness' || value === undefined) continue
              if (key === 'capabilities' && value && typeof value === 'object') {
                target.capabilities = {
                  ...target.capabilities,
                  ...(value as Record<string, boolean>),
                }
              } else {
                ;(target as unknown as Record<string, unknown>)[key] = value
              }
            }
          }
        }
        const parsed = parseInput(routeSchemas.platformConfig, merged)
        services.config.replace(parsed as PlatformConfigRuntime)
        services.runs.notifyCapacityReleased()
        return { config: configView(services.config.get()) }
      },
    },


    {
      name: 'reset_config',
      title: 'Reset platform config',
      description: 'Reset RELAY platform configuration to defaults.',
      inputSchema: emptySchema(),
      annotations: { destructiveHint: true, idempotentHint: true },
      run: () => {
        const config = services.config.reset()
        services.runs.notifyCapacityReleased()
        return { config: configView(config) }
      },
    },


    {
      name: 'list_engines',
      title: 'List engine configuration',
      description:
        'Read each engine native configuration snapshot (providers, models, reasoning options) and the effective RELAY override.',
      inputSchema: objectField({
        harness: enumField(HARNESSES, 'Only inspect one engine.'),
      }),
      annotations: { readOnlyHint: true },
      run: async (args) => {
        const only = optionalEnum(args, 'harness', HARNESSES)
        const config = services.config.get()
        const engines = []
        for (const harnessConfig of config.harnesses) {
          if (only && harnessConfig.harness !== only) continue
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
        return { engines }
      },
    },


    {
      name: 'set_engine_config',
      title: 'Set engine model',
      description:
        'Set the provider/model/reasoning override for one engine and optionally write it to that engine native config (timestamped backup first).',
      inputSchema: objectField(
        {
          harness: enumField(HARNESSES, 'Engine to configure.'),
          provider: stringField('Provider id. Empty means engine default.'),
          model: stringField('Model id.'),
          reasoningEffort: stringField('Reasoning effort. Empty means engine default.'),
          syncNative: booleanField('Write the native engine config (default true).'),
        },
        { required: ['harness', 'model'] },
      ),
      annotations: { destructiveHint: true, idempotentHint: true },
      run: async (args) => {
        const body = parseInput(routeSchemas.engineConfig, args)
        const harness = requireHarness(args)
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
            throw new McpToolError(
              'ENGINE_CONFIG_ERROR',
              `Engine config write failed: ${messageOf(error)}`,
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
        return { config: configView(services.config.get()), engine, notes }
      },
    },


    {
      name: 'probe_harness',
      title: 'Probe engine health',
      description: 'Probe one engine or all engines and update their online/degraded status.',
      inputSchema: objectField({
        harness: enumField(HARNESSES, 'Probe only this engine.'),
      }),
      annotations: { readOnlyHint: false, idempotentHint: true },
      run: async (args) => {
        const only = optionalEnum(args, 'harness', HARNESSES)
        if (only) {
          const harness = await services.probes.probeOne(only)
          return { harness: effectiveHarness(harness), probedAt: new Date().toISOString() }
        }
        return {
          harnesses: (await services.probes.probeAll()).map(effectiveHarness),
          probedAt: new Date().toISOString(),
        }
      },
    },



    // -----------------------------------------------------------------------
    // Events and generic REST access
    // -----------------------------------------------------------------------
    {
      name: 'get_ticker',
      title: 'Read activity ticker',
      description: 'Read recent cross-system activity events.',
      inputSchema: objectField({
        limit: integerField('Number of events (default 50, max 200).'),
      }),
      annotations: { readOnlyHint: true },
      run: (args) => ({
        items: services.events.listTicker(
          Math.min(optionalInteger(args, 'limit', 50) ?? 50, 200),
        ),
      }),
    },


    {
      name: 'replay_events',
      title: 'Replay control-plane events',
      description: 'Replay retained SSE events after a sequence cursor, optionally scoped to a mission or run.',
      inputSchema: objectField({
        afterSeq: integerField('Only events with seq greater than this (default 0).'),
        missionId: stringField('Mission scope.'),
        runId: stringField('Run scope.'),
        limit: integerField('Maximum events (default 200, max 5000).'),
      }),
      annotations: { readOnlyHint: true },
      run: (args) => ({
        items: services.events.replay(
          optionalInteger(args, 'afterSeq', 0) ?? 0,
          {
            missionId: optionalString(args, 'missionId'),
            runId: optionalString(args, 'runId'),
          },
          Math.min(optionalInteger(args, 'limit', 200) ?? 200, 5000),
        ),
      }),
    },
  ]
}
