import type { FastifyInstance } from 'fastify'
import type { ZodType } from 'zod'
import type { RelayServices } from '../routes/index.js'
import { configView, effectiveHarness, routeSchemas } from '../routes/index.js'
import type {
  ArtifactKind,
  CoordinatorConfig,
  Harness,
  MissionStatus,
  PlatformConfigRuntime,
  RunState,
} from '../types.js'
import { ApiError } from '../errors.js'
import { snapshotAsync, writeNative } from '../engine-config.js'
import { resolveHarnessCommand } from '../command-resolver.js'
import { McpToolError, type JsonObject, type ToolDefinition } from './types.js'
import {
  arrayField,
  booleanField,
  emptySchema,
  enumField,
  integerField,
  numberField,
  objectField,
  stringField,
  type JsonSchema,
} from './schema.js'

const HARNESSES = ['DSH', 'OPENCODE', 'PI'] as const
const RUN_STATES = [
  'running',
  'waiting',
  'blocked',
  'paused',
  'passed',
  'failed',
  'canceled',
  'queued',
  'completed',
] as const
const ARTIFACT_KINDS = [
  'patch',
  'test-report',
  'log',
  'contract',
  'capsule',
  'manifest',
  'handoff',
  'design',
] as const
const MISSION_STATUSES = [
  'live',
  'watching',
  'blocked',
  'queued',
  'planned',
  'completed',
  'canceled',
] as const
const AGENT_ACCENTS = ['amber', 'mint', 'sky', 'coral', 'violet'] as const
const AGENT_ICONS = [
  'bot',
  'code',
  'shield',
  'cpu',
  'sparkles',
  'git-branch',
  'terminal',
  'layers',
] as const
const RELATION_TYPES = ['hierarchy', 'authority', 'dependency', 'interface'] as const
const MEMORY_KINDS = ['fact', 'decision', 'constraint', 'question', 'hypothesis', 'finding'] as const
const MEMORY_STATES = ['open', 'confirmed', 'resolved', 'dismissed'] as const
const INTERFACE_STATES = [
  'proposed',
  'aligned',
  'conflict',
  'frozen',
  'changed',
  'deprecated',
] as const

function parseInput<T>(schema: ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input)
  if (!parsed.success) {
    throw new McpToolError('VALIDATION_ERROR', 'Input validation failed.', {
      issues: parsed.error.issues,
    })
  }
  return parsed.data
}

function requireString(args: JsonObject, key: string): string {
  const value = args[key]
  if (typeof value !== 'string' || !value.trim()) {
    throw new McpToolError('VALIDATION_ERROR', `${key} must be a non-empty string.`)
  }
  return value.trim()
}

function optionalString(args: JsonObject, key: string): string | undefined {
  const value = args[key]
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') {
    throw new McpToolError('VALIDATION_ERROR', `${key} must be a string.`)
  }
  return value.trim() || undefined
}

function optionalBoolean(args: JsonObject, key: string): boolean | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') {
    throw new McpToolError('VALIDATION_ERROR', `${key} must be a boolean.`)
  }
  return value
}

function optionalInteger(args: JsonObject, key: string, fallback?: number): number | undefined {
  const value = args[key]
  if (value === undefined || value === null || value === '') return fallback
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) {
    throw new McpToolError('VALIDATION_ERROR', `${key} must be a number.`)
  }
  return Math.trunc(parsed)
}

function optionalEnum<T extends string>(
  args: JsonObject,
  key: string,
  allowed: readonly T[],
): T | undefined {
  const value = args[key]
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new McpToolError('VALIDATION_ERROR', `${key} must be one of: ${allowed.join(', ')}.`)
  }
  return value as T
}

function objectArg(args: JsonObject, key: string): JsonObject | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new McpToolError('VALIDATION_ERROR', `${key} must be an object.`)
  }
  return value as JsonObject
}

function bounded(value: unknown, maxBytes = 256 * 1024): unknown {
  const serialized = JSON.stringify(value)
  if (serialized === undefined) return value
  if (Buffer.byteLength(serialized) <= maxBytes) return value
  return {
    truncated: true,
    note: `Result exceeded ${maxBytes} bytes and was truncated. Narrow the query or use the REST API for the full payload.`,
    preview: serialized.slice(0, maxBytes),
  }
}

function requireHarness(args: JsonObject, key = 'harness'): Harness {
  const value = requireString(args, key).toUpperCase()
  if (!HARNESSES.includes(value as Harness)) {
    throw new McpToolError('VALIDATION_ERROR', `${key} must be DSH, OPENCODE, or PI.`)
  }
  return value as Harness
}

function messageOf(error: unknown): string {
  if (error instanceof ApiError) {
    const details = error.details === undefined ? '' : ` ${JSON.stringify(error.details)}`
    return `[${error.code}] ${error.message} (${error.messageEn})${details}`
  }
  if (error instanceof McpToolError) {
    const details = error.details === undefined ? '' : ` ${JSON.stringify(error.details)}`
    return `[${error.code}] ${error.message}${details}`
  }
  return error instanceof Error ? error.message : String(error)
}

export interface RelayToolContext {
  services: RelayServices
  app: FastifyInstance
  authToken: string
}

/**
 * Every tool maps to an existing service method or REST route. The control
 * plane does not invent a second set of business rules: whatever the HTTP API
 * enforces (writer locks, approvals, capability ceilings) still applies here.
 */
export function createRelayTools(context: RelayToolContext): ToolDefinition[] {
  const { services, app, authToken } = context

  const coordinatorSchema: JsonSchema = objectField(
    {
      enabled: booleanField('Enable coordinator decisions.'),
      mode: enumField(['rules', 'model'], 'Coordinator mode.'),
      autoAccept: booleanField('Automatically accept coordinator approvals.'),
      harness: enumField(HARNESSES, 'Engine used by a model-based coordinator.'),
      provider: stringField('Coordinator provider override.'),
      model: stringField('Coordinator model override.'),
      reasoningEffort: stringField('Coordinator reasoning effort override.'),
      instructions: stringField('Coordinator system instructions.'),
    },
    { description: 'Optional coordinator configuration snapshot.' },
  )

  const harnessPatchSchema: JsonSchema = objectField(
    {
      harness: enumField(HARNESSES, 'Engine to patch.'),
      enabled: booleanField('Enable or disable this engine.'),
      mode: enumField(
        ['cli-stream', 'pty-supervisor', 'local-api'],
        'Adapter execution mode.',
      ),
      endpoint: stringField('CLI command or endpoint.'),
      provider: stringField('Provider override.'),
      defaultModel: stringField('Default model override.'),
      reasoningEffort: stringField('Reasoning effort override.'),
      maxConcurrency: integerField('Maximum parallel runs.'),
      stallTimeoutSec: integerField('Stall timeout in seconds.'),
      heartbeatSec: integerField('Heartbeat interval in seconds.'),
      capabilities: objectField(
        {
          structuredEvents: booleanField('Engine emits structured events.'),
          midRunInput: booleanField('Engine supports mid-run guidance.'),
          pause: booleanField('Engine supports pause.'),
          resume: booleanField('Engine supports resume.'),
          approval: booleanField('Engine supports approval interception.'),
          usage: booleanField('Engine reports usage.'),
        },
        { description: 'Requested capability flags; hard ceilings are still applied.' },
      ),
      notes: stringField('Operator notes (Chinese).'),
      notesEn: stringField('Operator notes (English).'),
    },
    { required: ['harness'] },
  )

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
    // Projects
    // -----------------------------------------------------------------------
    {
      name: 'list_projects',
      title: 'List repositories',
      description: 'List registered Git repositories, branches, writer locks, and engine permissions.',
      inputSchema: objectField({
        refreshGit: booleanField('Read live Git branch/commit state (default true).'),
      }),
      annotations: { readOnlyHint: true },
      run: async (args) => ({
        items: await services.projects.list(optionalBoolean(args, 'refreshGit') ?? true),
      }),
    },
    {
      name: 'register_project',
      title: 'Register repository',
      description:
        'Register a local Git repository as a RELAY project. The path must be a real Git repository without symlinks.',
      inputSchema: objectField(
        {
          code: stringField('2-32 character project code.'),
          name: stringField('Display name. Defaults to the code.'),
          nameEn: stringField('English display name.'),
          path: stringField('Absolute path to the Git repository.'),
          allowedHarnesses: arrayField(
            enumField(HARNESSES, 'Allowed engine.'),
            'Allowed engines. Defaults to all three.',
          ),
          worktreeRoot: stringField('Optional worktree root override.'),
          autoCrossReview: booleanField('Enable automatic cross review.'),
          policy: stringField('Repository policy (Chinese).'),
          policyEn: stringField('Repository policy (English).'),
        },
        { required: ['code', 'path'] },
      ),
      annotations: { destructiveHint: true },
      run: async (args) => {
        const input = parseInput(routeSchemas.registerProject, args)
        const project = await services.projects.register({
          ...input,
          name: input.name ?? input.code,
          allowedHarnesses: input.allowedHarnesses ?? ['PI', 'DSH', 'OPENCODE'],
        })
        return { project }
      },
    },
    {
      name: 'update_project',
      title: 'Update repository',
      description:
        'Update repository engine permissions, worktree root, cross-review flag, policy, or default agent binding.',
      inputSchema: objectField(
        {
          projectId: stringField('Project id.'),
          allowedHarnesses: arrayField(enumField(HARNESSES, 'Allowed engine.'), 'Allowed engines.'),
          autoCrossReview: booleanField('Enable automatic cross review.'),
          worktreeRoot: stringField('Worktree root override.'),
          policy: stringField('Repository policy (Chinese).'),
          policyEn: stringField('Repository policy (English).'),
          agentId: {
            type: ['string', 'null'],
            description: 'Default shared agent profile id, or null to clear.',
          },
        },
        { required: ['projectId'] },
      ),
      annotations: { destructiveHint: true, idempotentHint: true },
      run: (args) => {
        const projectId = requireString(args, 'projectId')
        const body = parseInput(routeSchemas.patchProject, args)
        return { project: services.projects.update(projectId, body) }
      },
    },
    {
      name: 'unlock_project',
      title: 'Release repository write lock',
      description:
        'Release or force-release a repository writer lock. Forced release may create a pending approval when policy requires it.',
      inputSchema: objectField(
        {
          projectId: stringField('Project id.'),
          force: booleanField('Force release even if the holder is active.'),
          reason: stringField('Reason recorded in the audit trail.'),
        },
        { required: ['projectId'] },
      ),
      annotations: { destructiveHint: true },
      run: (args) => {
        const projectId = requireString(args, 'projectId')
        const body = parseInput(routeSchemas.unlockProject, args)
        return services.projects.requestUnlock(projectId, body, services.approvals)
      },
    },
    {
      name: 'probe_project',
      title: 'Probe repository engine',
      description: 'Probe the first allowed (or specified) engine for a repository.',
      inputSchema: objectField(
        {
          projectId: stringField('Project id.'),
          harness: enumField(HARNESSES, 'Engine to probe. Defaults to the first allowed engine.'),
        },
        { required: ['projectId'] },
      ),
      annotations: { readOnlyHint: true },
      run: async (args) => {
        const project = services.projects.get(requireString(args, 'projectId'))
        const harness = optionalEnum(args, 'harness', HARNESSES) ?? project.allowedHarnesses[0] ?? 'PI'
        const result = await services.probes.probeOne(harness)
        return {
          project,
          harness,
          status: result.status,
          version: result.version,
          latencyMs: result.latencyMs,
          probeError: result.probeError,
        }
      },
    },

    // -----------------------------------------------------------------------
    // Agents
    // -----------------------------------------------------------------------
    {
      name: 'list_agents',
      title: 'List agent profiles',
      description: 'List shared agent profiles with usage counts and active invocations.',
      inputSchema: emptySchema(),
      annotations: { readOnlyHint: true },
      run: () => ({ items: services.agents.list() }),
    },
    {
      name: 'create_agent',
      title: 'Create agent profile',
      description:
        'Create a shared agent profile. The profile supplies a persona and engine override when a repository pulls it up.',
      inputSchema: objectField(
        {
          name: stringField('Agent name.'),
          nameEn: stringField('English name.'),
          role: stringField('Role label.'),
          roleEn: stringField('English role label.'),
          description: stringField('Description.'),
          descriptionEn: stringField('English description.'),
          systemPrompt: stringField('System prompt / persona (max 20k chars).'),
          harness: enumField(HARNESSES, 'Engine.'),
          provider: stringField('Provider override.'),
          model: stringField('Model override.'),
          reasoningEffort: stringField('Reasoning effort override.'),
          accent: enumField(AGENT_ACCENTS, 'UI accent.'),
          icon: enumField(AGENT_ICONS, 'UI icon.'),
          tags: arrayField(stringField('Tag.'), 'Up to 8 tags.'),
          enabled: booleanField('Enable the profile (default true).'),
        },
        { required: ['name', 'role', 'systemPrompt', 'harness'] },
      ),
      annotations: { destructiveHint: true },
      run: (args) => ({ agent: services.agents.create(parseInput(routeSchemas.createAgent, args)) }),
    },
    {
      name: 'update_agent',
      title: 'Update agent profile',
      description: 'Patch a shared agent profile. Omitted fields stay unchanged.',
      inputSchema: objectField(
        {
          agentId: stringField('Agent id.'),
          name: stringField('Agent name.'),
          nameEn: stringField('English name.'),
          role: stringField('Role label.'),
          roleEn: stringField('English role label.'),
          description: stringField('Description.'),
          descriptionEn: stringField('English description.'),
          systemPrompt: stringField('System prompt / persona.'),
          harness: enumField(HARNESSES, 'Engine.'),
          provider: stringField('Provider override.'),
          model: stringField('Model override.'),
          reasoningEffort: stringField('Reasoning effort override.'),
          accent: enumField(AGENT_ACCENTS, 'UI accent.'),
          icon: enumField(AGENT_ICONS, 'UI icon.'),
          tags: arrayField(stringField('Tag.'), 'Up to 8 tags.'),
          enabled: booleanField('Enable or disable the profile.'),
        },
        { required: ['agentId'] },
      ),
      annotations: { destructiveHint: true, idempotentHint: true },
      run: (args) => ({
        agent: services.agents.update(
          requireString(args, 'agentId'),
          parseInput(routeSchemas.patchAgent, args),
        ),
      }),
    },
    {
      name: 'delete_agent',
      title: 'Delete agent profile',
      description: 'Delete a shared agent profile. Historical runs keep their snapshotted persona.',
      inputSchema: objectField({ agentId: stringField('Agent id.') }, { required: ['agentId'] }),
      annotations: { destructiveHint: true },
      run: (args) => {
        services.agents.remove(requireString(args, 'agentId'))
        return { removed: true }
      },
    },

    // -----------------------------------------------------------------------
    // Spaces
    // -----------------------------------------------------------------------
    {
      name: 'list_spaces',
      title: 'List collaboration spaces',
      description: 'List collaboration spaces with repository rosters and task counts.',
      inputSchema: emptySchema(),
      annotations: { readOnlyHint: true },
      run: () => ({ items: services.spaces.list() }),
    },
    {
      name: 'get_space',
      title: 'Get collaboration space',
      description: 'Read one collaboration space, including its coordinator snapshot.',
      inputSchema: objectField({ spaceId: stringField('Space id.') }, { required: ['spaceId'] }),
      annotations: { readOnlyHint: true },
      run: (args) => ({ space: services.spaces.get(requireString(args, 'spaceId')) }),
    },
    {
      name: 'create_space',
      title: 'Create collaboration space',
      description:
        'Create a long-lived collaboration space over one or more registered repositories. The space does not execute tasks itself.',
      inputSchema: objectField(
        {
          name: stringField('Space name.'),
          nameEn: stringField('English name.'),
          brief: stringField('Brief.'),
          briefEn: stringField('English brief.'),
          projectIds: arrayField(stringField('Project id.'), 'Repository ids.'),
          coordinator: coordinatorSchema,
        },
        { required: ['name', 'projectIds'] },
      ),
      annotations: { destructiveHint: true },
      run: (args) => {
        const input = parseInput(routeSchemas.createSpace, args)
        const coordinator = objectArg(args, 'coordinator') as Partial<CoordinatorConfig> | undefined
        const space = services.spaces.create({
          ...input,
          ...(coordinator ? { coordinator } : {}),
        })
        return { space }
      },
    },
    {
      name: 'update_space',
      title: 'Update collaboration space',
      description: 'Patch a space name, brief, repository roster, or coordinator configuration.',
      inputSchema: objectField(
        {
          spaceId: stringField('Space id.'),
          name: stringField('Space name.'),
          nameEn: stringField('English name.'),
          brief: stringField('Brief.'),
          briefEn: stringField('English brief.'),
          projectIds: arrayField(stringField('Project id.'), 'Repository ids.'),
          coordinator: coordinatorSchema,
        },
        { required: ['spaceId'] },
      ),
      annotations: { destructiveHint: true, idempotentHint: true },
      run: (args) => {
        const spaceId = requireString(args, 'spaceId')
        const body = parseInput(routeSchemas.patchSpace, args)
        const coordinator = objectArg(args, 'coordinator') as Partial<CoordinatorConfig> | undefined
        return {
          space: services.spaces.update(spaceId, {
            ...body,
            ...(coordinator ? { coordinator } : {}),
          }),
        }
      },
    },
    {
      name: 'list_space_tasks',
      title: 'List space tasks',
      description: 'List missions created inside a collaboration space.',
      inputSchema: objectField({ spaceId: stringField('Space id.') }, { required: ['spaceId'] }),
      annotations: { readOnlyHint: true },
      run: (args) => ({
        items: services.spaces.listTasks(requireString(args, 'spaceId')),
      }),
    },
    {
      name: 'create_space_task',
      title: 'Create space task',
      description:
        'Create a mission in a space, inherit the space roster and coordinator, and optionally start repository analysis immediately.',
      inputSchema: objectField(
        {
          spaceId: stringField('Space id.'),
          name: stringField('Task name.'),
          nameEn: stringField('English name.'),
          owner: stringField('Owner. Defaults to AI Operator.'),
          brief: stringField('Task brief.'),
          briefEn: stringField('English brief.'),
          intent: enumField(
            ['ask', 'research', 'build', 'test', 'review', 'coordinate'],
            'Task intent. Defaults to build.',
          ),
          startAnalysis: booleanField('Start the initial round immediately (default true).'),
        },
        { required: ['spaceId', 'name', 'brief'] },
      ),
      annotations: { destructiveHint: true },
      run: async (args) => {
        const spaceId = requireString(args, 'spaceId')
        const input = parseInput(routeSchemas.createSpaceTask, args)
        const mission = services.spaces.createTask(spaceId, input)
        services.collaboration.ensureThreadsForMission(mission.id)
        const startAnalysis = optionalBoolean(args, 'startAnalysis') ?? true
        if (startAnalysis) {
          setImmediate(() => {
            const start =
              mission.intent === 'ask'
                ? services.collaboration.startAnswerRound(mission.id)
                : services.collaboration.startAnalysis(mission.id)
            void start.catch(() => undefined)
          })
        }
        return {
          mission: services.missions.getMissionOnly(mission.id),
          analysisStarted: startAnalysis && mission.intent !== 'ask',
          answerStarted: startAnalysis && mission.intent === 'ask',
        }
      },
    },

    // -----------------------------------------------------------------------
    // Missions
    // -----------------------------------------------------------------------
    {
      name: 'list_missions',
      title: 'List missions',
      description: 'List collaboration missions with optional status, space, and text filters.',
      inputSchema: objectField({
        status: enumField(MISSION_STATUSES, 'Mission status filter.'),
        q: stringField('Search name, code, brief, or owner.'),
        spaceId: stringField('Only missions in this space.'),
      }),
      annotations: { readOnlyHint: true },
      run: (args) => ({
        items: services.missions.list({
          status: optionalEnum(args, 'status', MISSION_STATUSES) as MissionStatus | undefined,
          q: optionalString(args, 'q'),
          spaceId: optionalString(args, 'spaceId'),
        }),
      }),
    },
    {
      name: 'get_mission',
      title: 'Get mission',
      description: 'Read a mission with its runs, threads, analysis, gates, and relations.',
      inputSchema: objectField(
        {
          missionId: stringField('Mission id.'),
          compact: booleanField('Omit per-repository analysis detail (default false).'),
        },
        { required: ['missionId'] },
      ),
      annotations: { readOnlyHint: true },
      run: (args) => {
        const result = services.missions.get(requireString(args, 'missionId'))
        return bounded(optionalBoolean(args, 'compact') ? { mission: result.mission, runs: result.runs.map((run) => ({ id: run.id, state: run.state, projectCode: run.projectCode, harness: run.harness })) } : result)
      },
    },
    {
      name: 'create_mission',
      title: 'Create mission',
      description:
        'Create a standalone mission across one or more projects. Prefer create_space_task for space-managed work.',
      inputSchema: objectField(
        {
          name: stringField('Mission name.'),
          nameEn: stringField('English name.'),
          owner: stringField('Owner. Defaults to AI Operator.'),
          ownerEn: stringField('English owner.'),
          projectIds: arrayField(stringField('Project id.'), 'Repositories.'),
          brief: stringField('Brief.'),
          briefEn: stringField('English brief.'),
          summary: stringField('Summary.'),
          summaryEn: stringField('English summary.'),
          intent: enumField(
            ['ask', 'research', 'build', 'test', 'review', 'coordinate'],
            'Task intent. Defaults to build.',
          ),
          spaceId: stringField('Optional owning space id.'),
        },
        { required: ['name', 'projectIds', 'brief'] },
      ),
      annotations: { destructiveHint: true },
      run: (args) => {
        const input = parseInput(routeSchemas.createMission, {
          ...args,
          owner: args.owner ?? 'AI Operator',
        })
        const mission = services.missions.create(input)
        const threads = services.collaboration.ensureThreadsForMission(mission.id)
        return { mission: { ...mission, threads } }
      },
    },
    {
      name: 'update_mission',
      title: 'Update mission',
      description: 'Patch mission status, brief, summary, legacy dependencies, or acceptance gates.',
      inputSchema: objectField(
        {
          missionId: stringField('Mission id.'),
          status: enumField(MISSION_STATUSES, 'Mission status.'),
          brief: stringField('Brief.'),
          briefEn: stringField('English brief.'),
          summary: stringField('Summary.'),
          summaryEn: stringField('English summary.'),
          dependencies: arrayField(objectField({}, { additionalProperties: true }), 'Legacy dependency entries.'),
          gates: arrayField(objectField({}, { additionalProperties: true }), 'Acceptance gates.'),
        },
        { required: ['missionId'] },
      ),
      annotations: { destructiveHint: true, idempotentHint: true },
      run: (args) => {
        const missionId = requireString(args, 'missionId')
        const body = parseInput(routeSchemas.patchMission, args)
        if (body.dependencies) {
          services.collaboration.applyLegacyDependencies(
            missionId,
            body.dependencies as Parameters<typeof services.collaboration.applyLegacyDependencies>[1],
          )
        }
        services.missions.update(
          missionId,
          body as Parameters<typeof services.missions.update>[1],
        )
        if (body.dependencies) services.collaboration.syncMissionDependencies(missionId)
        return { mission: services.missions.getMissionOnly(missionId) }
      },
    },
    {
      name: 'cancel_mission',
      title: 'Cancel mission',
      description: 'Cancel a mission and its active runs, recording a reason.',
      inputSchema: objectField(
        {
          missionId: stringField('Mission id.'),
          reason: stringField('Cancellation reason.'),
        },
        { required: ['missionId'] },
      ),
      annotations: { destructiveHint: true },
      run: async (args) => {
        const missionId = requireString(args, 'missionId')
        const body = parseInput(routeSchemas.cancelMission, args)
        await services.collaboration.cancelMission(
          missionId,
          body.reason || 'AI operator canceled the mission.',
        )
        return { mission: services.missions.getMissionOnly(missionId) }
      },
    },
    {
      name: 'start_analysis',
      title: 'Start repository analysis',
      description:
        'Dispatch read-only analysis turns to candidate repositories. Returns immediately after dispatch.',
      inputSchema: objectField({ missionId: stringField('Mission id.') }, { required: ['missionId'] }),
      annotations: { destructiveHint: true },
      run: async (args) => {
        const missionId = requireString(args, 'missionId')
        const result = await services.collaboration.startAnalysis(missionId)
        return {
          analysis: services.missions.getMissionOnly(missionId).analysis,
          runs: result.dispatched,
        }
      },
    },
    {
      name: 'start_implementation',
      title: 'Start implementation',
      description: 'Start step-level implementation for an aligned plan.',
      inputSchema: objectField({ missionId: stringField('Mission id.') }, { required: ['missionId'] }),
      annotations: { destructiveHint: true },
      run: async (args) => ({
        runs: await services.collaboration.startImplementation(requireString(args, 'missionId')),
      }),
    },
    {
      name: 'dispatch_projects',
      title: 'Dispatch mission to repositories',
      description:
        'Dispatch a mission to selected repositories in analysis or work mode, optionally with a shared agent profile.',
      inputSchema: objectField(
        {
          missionId: stringField('Mission id.'),
          projectIds: arrayField(stringField('Project id.'), 'Target repositories.'),
          mode: enumField(['analysis', 'work'], 'Dispatch mode.'),
          task: stringField('Task title.'),
          taskEn: stringField('English task title.'),
          prompt: stringField('Prompt sent to each engine.'),
          harness: enumField(HARNESSES, 'Engine override.'),
          agentId: stringField('Shared agent profile id.'),
        },
        { required: ['missionId', 'projectIds', 'task', 'prompt'] },
      ),
      annotations: { destructiveHint: true },
      run: async (args) => {
        const missionId = requireString(args, 'missionId')
        const body = parseInput(routeSchemas.dispatchProjects, args)
        const result = await services.collaboration.dispatchProjects(missionId, body)
        return { runs: result.runs, errors: result.errors }
      },
    },
    {
      name: 'create_mission_run',
      title: 'Create mission run',
      description:
        'Create and start one turn for a specific repository of a mission. Equivalent to POST /missions/:id/runs.',
      inputSchema: objectField(
        {
          missionId: stringField('Mission id.'),
          projectId: stringField('Project id.'),
          task: stringField('Task title.'),
          taskEn: stringField('English task title.'),
          prompt: stringField('Execution prompt.'),
          harness: enumField(HARNESSES, 'Engine override.'),
          agentId: stringField('Shared agent profile id.'),
        },
        { required: ['missionId', 'projectId', 'task', 'prompt'] },
      ),
      annotations: { destructiveHint: true },
      run: async (args) => {
        const missionId = requireString(args, 'missionId')
        const body = parseInput(routeSchemas.dispatchRun, args)
        return {
          run: await services.collaboration.createTurnForProject(missionId, body.projectId, {
            task: body.task,
            taskEn: body.taskEn,
            prompt: body.prompt,
            harness: body.harness,
            ...(body.agentId ? { agentId: body.agentId } : {}),
          }),
        }
      },
    },
    {
      name: 'approve_plan',
      title: 'Approve mission plan',
      description: 'Approve the current plan version and mark the mission ready for implementation.',
      inputSchema: objectField({ missionId: stringField('Mission id.') }, { required: ['missionId'] }),
      annotations: { destructiveHint: true },
      run: async (args) => ({
        plan: await services.collaboration.approvePlan(requireString(args, 'missionId')),
      }),
    },
    {
      name: 'get_collaboration',
      title: 'Get collaboration snapshot',
      description:
        'Read the full mission cockpit snapshot: plan, steps, interfaces, acks, progress, verification, messages, decisions, and inbox.',
      inputSchema: objectField({ missionId: stringField('Mission id.') }, { required: ['missionId'] }),
      annotations: { readOnlyHint: true },
      run: (args) => ({
        snapshot: bounded(services.collaboration.getSnapshot(requireString(args, 'missionId'))),
      }),
    },
    {
      name: 'get_mission_summary',
      title: 'Get mission summary',
      description:
        'Read a lightweight mission summary with coordinator actions; heavy messages, runs and evidence stay out of the payload.',
      inputSchema: objectField({ missionId: stringField('Mission id.') }, { required: ['missionId'] }),
      annotations: { readOnlyHint: true },
      run: (args) => ({
        snapshot: bounded(
          services.collaboration.getSnapshot(requireString(args, 'missionId'), {
            summary: true,
          }),
        ),
      }),
    },
    {
      name: 'run_mission_action',
      title: 'Run coordinator action',
      description:
        'Execute or audit one coordinator action from the mission summary. View-only actions are recorded and the UI opens the panel.',
      inputSchema: objectField(
        {
          missionId: stringField('Mission id.'),
          actionId: stringField('Action id from the collaboration snapshot.'),
          kind: enumField(
            [
              'wait',
              'open_messages',
              'open_repo_chat',
              'start_analysis',
              'start_research',
              'approve_plan',
              'start_implementation',
              'run_verification',
              'request_review',
              'export_brief',
              'replay',
              'new_task',
            ],
            'Action kind.',
          ),
        },
        { required: ['missionId', 'actionId'] },
      ),
      annotations: { destructiveHint: true },
      run: (args) =>
        services.collaboration.executeMissionAction(
          requireString(args, 'missionId'),
          requireString(args, 'actionId'),
          { kind: args.kind as any },
        ),
    },
    {
      name: 'list_decisions',
      title: 'List coordinator decisions',
      description: 'List coordinator decisions recorded for a mission.',
      inputSchema: objectField({ missionId: stringField('Mission id.') }, { required: ['missionId'] }),
      annotations: { readOnlyHint: true },
      run: (args) => ({
        items: services.collaboration.getDecisions(requireString(args, 'missionId')),
      }),
    },
    {
      name: 'resolve_decision',
      title: 'Resolve mission decision',
      description: 'Resolve a needs_human coordinator decision with an operator note.',
      inputSchema: objectField(
        {
          missionId: stringField('Mission id.'),
          decisionId: stringField('Decision id.'),
          note: stringField('Resolution note.'),
        },
        { required: ['missionId', 'decisionId'] },
      ),
      annotations: { destructiveHint: true },
      run: (args) => {
        const body = parseInput(routeSchemas.resolveDecision, args)
        return {
          decision: services.collaboration.resolveDecision(
            requireString(args, 'missionId'),
            requireString(args, 'decisionId'),
            body.note ?? '',
          ),
        }
      },
    },
    {
      name: 'update_interface',
      title: 'Update interface contract',
      description: 'Patch a mission interface contract, owner, state, or content.',
      inputSchema: objectField(
        {
          missionId: stringField('Mission id.'),
          interfaceId: stringField('Interface id.'),
          topic: stringField('Topic.'),
          ownerProjectCode: stringField('Owner project code.'),
          contractRef: stringField('Contract reference.'),
          contractContent: stringField('Contract content.'),
          state: enumField(INTERFACE_STATES, 'Interface state.'),
        },
        { required: ['missionId', 'interfaceId'] },
      ),
      annotations: { destructiveHint: true, idempotentHint: true },
      run: (args) => {
        const body = parseInput(routeSchemas.updateInterface, args)
        return {
          interface: services.collaboration.updateInterface(
            requireString(args, 'missionId'),
            requireString(args, 'interfaceId'),
            body,
          ),
        }
      },
    },
    {
      name: 'freeze_interface',
      title: 'Freeze interface contract',
      description: 'Freeze an interface contract so dependent repositories can rely on it.',
      inputSchema: objectField(
        {
          missionId: stringField('Mission id.'),
          interfaceId: stringField('Interface id.'),
        },
        { required: ['missionId', 'interfaceId'] },
      ),
      annotations: { destructiveHint: true },
      run: (args) => ({
        interface: services.collaboration.freezeInterface(
          requireString(args, 'missionId'),
          requireString(args, 'interfaceId'),
        ),
      }),
    },
    {
      name: 'retry_step',
      title: 'Retry mission step',
      description: 'Retry a failed or blocked mission step.',
      inputSchema: objectField(
        { missionId: stringField('Mission id.'), stepId: stringField('Step id.') },
        { required: ['missionId', 'stepId'] },
      ),
      annotations: { destructiveHint: true },
      run: async (args) => ({
        step: await services.collaboration.retryStep(
          requireString(args, 'missionId'),
          requireString(args, 'stepId'),
        ),
      }),
    },
    {
      name: 'skip_step',
      title: 'Skip mission step',
      description: 'Skip a mission step, waive its dependencies and advance dependents.',
      inputSchema: objectField(
        { missionId: stringField('Mission id.'), stepId: stringField('Step id.') },
        { required: ['missionId', 'stepId'] },
      ),
      annotations: { destructiveHint: true },
      run: async (args) => ({
        step: await services.collaboration.skipStep(
          requireString(args, 'missionId'),
          requireString(args, 'stepId'),
        ),
      }),
    },
    {
      name: 'accept_step',
      title: 'Accept mission step',
      description:
        'Accept a step candidate result in review. Accepted results release hard dependencies.',
      inputSchema: objectField(
        {
          missionId: stringField('Mission id.'),
          stepId: stringField('Step id.'),
          note: stringField('Acceptance note.'),
        },
        { required: ['missionId', 'stepId'] },
      ),
      annotations: { destructiveHint: true },
      run: async (args) => {
        const body = parseInput(routeSchemas.resolveDecision, args)
        return {
          step: await services.collaboration.acceptStep(
            requireString(args, 'missionId'),
            requireString(args, 'stepId'),
            body.note,
          ),
        }
      },
    },
    {
      name: 'rework_step',
      title: 'Rework mission step',
      description:
        'Return a review, blocked or failed step to execution with a rework note.',
      inputSchema: objectField(
        {
          missionId: stringField('Mission id.'),
          stepId: stringField('Step id.'),
          note: stringField('Rework reason.'),
        },
        { required: ['missionId', 'stepId'] },
      ),
      annotations: { destructiveHint: true },
      run: async (args) => {
        const body = parseInput(routeSchemas.resolveDecision, args)
        return {
          step: await services.collaboration.reworkStep(
            requireString(args, 'missionId'),
            requireString(args, 'stepId'),
            body.note,
          ),
        }
      },
    },
    {
      name: 'launch_mission',
      title: 'Launch mission',
      description: 'Launch pending mission threads using their existing edges and goals.',
      inputSchema: objectField({ missionId: stringField('Mission id.') }, { required: ['missionId'] }),
      annotations: { destructiveHint: true },
      run: async (args) => ({
        runs: await services.collaboration.launchMission(requireString(args, 'missionId')),
      }),
    },

    // -----------------------------------------------------------------------
    // Threads, edges, relations, messages, inbox
    // -----------------------------------------------------------------------
    {
      name: 'update_thread',
      title: 'Update mission thread',
      description: 'Patch a repository thread role, engine, goal, initial task, or agent binding.',
      inputSchema: objectField(
        {
          missionId: stringField('Mission id.'),
          threadId: stringField('Thread id.'),
          role: stringField('Role label.'),
          harness: enumField(HARNESSES, 'Engine.'),
          initialTask: stringField('Initial task.'),
          currentGoal: stringField('Current goal.'),
          agentId: {
            type: ['string', 'null'],
            description: 'Agent profile id, or null to clear.',
          },
        },
        { required: ['missionId', 'threadId'] },
      ),
      annotations: { destructiveHint: true, idempotentHint: true },
      run: (args) => ({
        thread: services.collaboration.updateThread(
          requireString(args, 'missionId'),
          requireString(args, 'threadId'),
          parseInput(routeSchemas.updateThread, args),
        ),
      }),
    },
    {
      name: 'set_thread_state',
      title: 'Complete or reopen thread',
      description: 'Complete a mission thread or reopen a completed thread.',
      inputSchema: objectField(
        {
          missionId: stringField('Mission id.'),
          threadId: stringField('Thread id.'),
          action: enumField(['complete', 'reopen'], 'State transition.'),
        },
        { required: ['missionId', 'threadId', 'action'] },
      ),
      annotations: { destructiveHint: true },
      run: (args) => {
        const missionId = requireString(args, 'missionId')
        const threadId = requireString(args, 'threadId')
        const action = requireString(args, 'action')
        const thread =
          action === 'complete'
            ? services.collaboration.completeThread(missionId, threadId)
            : services.collaboration.reopenThread(missionId, threadId)
        return { thread }
      },
    },
    {
      name: 'create_turn',
      title: 'Create thread turn',
      description: 'Create and start a work, reply, or review turn on an existing thread.',
      inputSchema: objectField(
        {
          missionId: stringField('Mission id.'),
          threadId: stringField('Thread id.'),
          kind: enumField(['work', 'reply', 'review'], 'Turn kind.'),
          task: stringField('Task title.'),
          taskEn: stringField('English task title.'),
          prompt: stringField('Execution prompt.'),
          harness: enumField(HARNESSES, 'Engine override.'),
          triggerMessageId: stringField('Message that triggered this turn.'),
          agentId: stringField('Shared agent profile id.'),
        },
        { required: ['missionId', 'threadId'] },
      ),
      annotations: { destructiveHint: true },
      run: async (args) => ({
        run: await services.collaboration.createTurn(
          requireString(args, 'missionId'),
          requireString(args, 'threadId'),
          parseInput(routeSchemas.createTurn, args),
        ),
      }),
    },
    {
      name: 'ask_repo_thread',
      title: 'Ask a repository thread',
      description:
        'Ask one repository a quick question. Runs a lightweight answer turn without reading code or creating a diff.',
      inputSchema: objectField(
        {
          missionId: stringField('Mission id.'),
          threadId: stringField('Repository thread id.'),
          question: stringField('Question for the repository.'),
        },
        { required: ['missionId', 'threadId', 'question'] },
      ),
      annotations: { destructiveHint: true },
      run: (args) => ({
        run: services.collaboration.askThread(
          requireString(args, 'missionId'),
          requireString(args, 'threadId'),
          requireString(args, 'question'),
        ),
      }),
    },
    {
      name: 'request_adversarial_review',
      title: 'Request adversarial review',
      description: 'Queue a heterogeneous adversarial review for a finished work run.',
      inputSchema: objectField(
        {
          missionId: stringField('Mission id.'),
          runId: stringField('Finished work run id.'),
          reviewer: enumField(HARNESSES, 'Reviewer harness; defaults to a different allowed harness.'),
        },
        { required: ['missionId', 'runId'] },
      ),
      annotations: { destructiveHint: true },
      run: (args) =>
        services.collaboration.requestAdversarialReview(
          requireString(args, 'missionId'),
          requireString(args, 'runId'),
          parseInput(routeSchemas.requestReview, args),
        ),
    },
    {
      name: 'create_edge',
      title: 'Create scheduling edge',
      description: 'Create a scheduling dependency from one thread to another.',
      inputSchema: objectField(
        {
          missionId: stringField('Mission id.'),
          fromThreadId: stringField('Upstream thread id.'),
          toThreadId: stringField('Downstream thread id.'),
        },
        { required: ['missionId', 'fromThreadId', 'toThreadId'] },
      ),
      annotations: { destructiveHint: true },
      run: (args) => ({
        edge: services.collaboration.createEdge(
          requireString(args, 'missionId'),
          requireString(args, 'fromThreadId'),
          requireString(args, 'toThreadId'),
        ),
      }),
    },
    {
      name: 'delete_edge',
      title: 'Delete scheduling edge',
      description: 'Delete a scheduling dependency between threads.',
      inputSchema: objectField(
        { missionId: stringField('Mission id.'), edgeId: stringField('Edge id.') },
        { required: ['missionId', 'edgeId'] },
      ),
      annotations: { destructiveHint: true },
      run: (args) => {
        services.collaboration.deleteEdge(
          requireString(args, 'missionId'),
          requireString(args, 'edgeId'),
        )
        return { removed: true }
      },
    },
    {
      name: 'create_relation',
      title: 'Create repository relation',
      description: 'Record a hierarchy, authority, dependency, or interface relation between repositories.',
      inputSchema: objectField(
        {
          missionId: stringField('Mission id.'),
          fromProjectCode: stringField('Source project code.'),
          toProjectCode: stringField('Target project code.'),
          type: enumField(RELATION_TYPES, 'Relation type.'),
          topic: stringField('Topic.'),
          detail: stringField('Detail.'),
        },
        { required: ['missionId', 'fromProjectCode', 'toProjectCode', 'type'] },
      ),
      annotations: { destructiveHint: true },
      run: (args) => {
        const body = parseInput(routeSchemas.createRelation, args)
        return {
          relation: services.collaboration.createRelation(requireString(args, 'missionId'), {
            ...body,
            source: 'human',
          }),
        }
      },
    },
    {
      name: 'delete_relation',
      title: 'Delete repository relation',
      description: 'Delete a repository relation from a mission.',
      inputSchema: objectField(
        { missionId: stringField('Mission id.'), relationId: stringField('Relation id.') },
        { required: ['missionId', 'relationId'] },
      ),
      annotations: { destructiveHint: true },
      run: (args) => {
        services.collaboration.deleteRelation(
          requireString(args, 'missionId'),
          requireString(args, 'relationId'),
        )
        return { removed: true }
      },
    },
    {
      name: 'list_messages',
      title: 'List collaboration messages',
      description: 'Read mission messages after a sequence cursor.',
      inputSchema: objectField({
        missionId: stringField('Mission id.'),
        after: integerField('Only messages with seq greater than this.'),
        limit: integerField('Maximum messages (default 200, max 500).'),
      }),
      annotations: { readOnlyHint: true },
      run: (args) => ({
        items: services.collaboration.listMessages(
          requireString(args, 'missionId'),
          optionalInteger(args, 'after', 0) ?? 0,
          Math.min(optionalInteger(args, 'limit', 200) ?? 200, 500),
        ),
      }),
    },
    {
      name: 'list_mission_memory',
      title: 'List mission memory',
      description:
        'List the shared mission blackboard: facts, decisions, constraints, open questions, hypotheses and findings.',
      inputSchema: objectField(
        { missionId: stringField('Mission id.') },
        { required: ['missionId'] },
      ),
      annotations: { readOnlyHint: true },
      run: (args) => ({
        items: services.collaboration.listMemory(requireString(args, 'missionId')),
      }),
    },
    {
      name: 'add_mission_memory',
      title: 'Add mission memory',
      description:
        'Record a fact, decision, constraint, open question, hypothesis or investigation finding on the shared mission blackboard.',
      inputSchema: objectField(
        {
          missionId: stringField('Mission id.'),
          kind: enumField(MEMORY_KINDS, 'Memory kind.'),
          title: stringField('Short headline.'),
          body: stringField('Details, evidence or context.'),
          state: enumField(MEMORY_STATES, 'Lifecycle state.'),
          ownerProjectCode: stringField('Repository code this memory belongs to.'),
          confidence: numberField('Confidence from 0 to 1.'),
          pinned: booleanField('Pin to the top of the blackboard.'),
        },
        { required: ['missionId', 'title'] },
      ),
      annotations: { destructiveHint: false },
      run: (args) => ({
        memory: services.collaboration.createMemory(requireString(args, 'missionId'), {
          ...parseInput(routeSchemas.createMemory, args),
          source: 'agent',
        }),
      }),
    },
    {
      name: 'update_mission_memory',
      title: 'Update mission memory',
      description: 'Update or resolve an entry on the shared mission blackboard.',
      inputSchema: objectField(
        {
          missionId: stringField('Mission id.'),
          memoryId: stringField('Memory entry id.'),
          kind: enumField(MEMORY_KINDS, 'Memory kind.'),
          title: stringField('Short headline.'),
          body: stringField('Details, evidence or context.'),
          state: enumField(MEMORY_STATES, 'Lifecycle state.'),
          ownerProjectCode: stringField('Repository code this memory belongs to.'),
          confidence: numberField('Confidence from 0 to 1.'),
          pinned: booleanField('Pin to the top of the blackboard.'),
        },
        { required: ['missionId', 'memoryId'] },
      ),
      annotations: { destructiveHint: true },
      run: (args) => ({
        memory: services.collaboration.updateMemory(
          requireString(args, 'missionId'),
          requireString(args, 'memoryId'),
          parseInput(routeSchemas.patchMemory, args),
        ),
      }),
    },
    {
      name: 'delete_mission_memory',
      title: 'Delete mission memory',
      description: 'Delete an outdated entry from the shared mission blackboard.',
      inputSchema: objectField(
        {
          missionId: stringField('Mission id.'),
          memoryId: stringField('Memory entry id.'),
        },
        { required: ['missionId', 'memoryId'] },
      ),
      annotations: { destructiveHint: true },
      run: (args) => {
        services.collaboration.deleteMemory(
          requireString(args, 'missionId'),
          requireString(args, 'memoryId'),
        )
        return { removed: true }
      },
    },
    {
      name: 'send_message',
      title: 'Send collaboration message',
      description: 'Send a note, question, answer, or decision to a mission thread or all threads.',
      inputSchema: objectField(
        {
          missionId: stringField('Mission id.'),
          toThreadId: stringField('Target thread id. Omit to broadcast.'),
          type: enumField(['handoff', 'question', 'answer', 'decision', 'note'], 'Message type.'),
          body: stringField('Message body.'),
          topic: stringField('Topic.'),
        },
        { required: ['missionId', 'body'] },
      ),
      annotations: { destructiveHint: true },
      run: (args) => ({
        message: services.collaboration.sendHumanMessage(
          requireString(args, 'missionId'),
          parseInput(routeSchemas.sendMessage, args),
        ),
      }),
    },
    {
      name: 'reply_message',
      title: 'Reply to message',
      description: 'Reply to an existing mission message.',
      inputSchema: objectField(
        { messageId: stringField('Message id.'), body: stringField('Reply body.') },
        { required: ['messageId', 'body'] },
      ),
      annotations: { destructiveHint: true },
      run: (args) => ({
        message: services.collaboration.replyToMessage(
          requireString(args, 'messageId'),
          requireString(args, 'body'),
        ),
      }),
    },
    {
      name: 'create_escalation',
      title: 'Escalate to inbox',
      description: 'Create a human escalation for a thread; it appears in the global inbox.',
      inputSchema: objectField(
        {
          missionId: stringField('Mission id.'),
          threadId: stringField('Thread id.'),
          body: stringField('Escalation body.'),
        },
        { required: ['missionId', 'threadId', 'body'] },
      ),
      annotations: { destructiveHint: true },
      run: (args) => ({
        escalation: services.collaboration.createHumanEscalation(
          requireString(args, 'missionId'),
          requireString(args, 'threadId'),
          requireString(args, 'body'),
        ),
      }),
    },
    {
      name: 'list_inbox',
      title: 'List inbox',
      description: 'List pending, resolved, or all human decision inbox items.',
      inputSchema: objectField({
        state: enumField(['pending', 'resolved', 'all'], 'Inbox state (default pending).'),
      }),
      annotations: { readOnlyHint: true },
      run: (args) => {
        const state = optionalEnum(args, 'state', ['pending', 'resolved', 'all'] as const) ?? 'pending'
        const items =
          state === 'all'
            ? services.collaboration
                .getInbox('pending')
                .concat(services.collaboration.getInbox('resolved'))
            : services.collaboration.getInbox(state)
        return { items }
      },
    },
    {
      name: 'decide_inbox',
      title: 'Decide inbox item',
      description: 'Answer or approve/reject a pending inbox escalation.',
      inputSchema: objectField(
        {
          messageId: stringField('Inbox message id.'),
          decision: enumField(['answer', 'approve', 'reject'], 'Decision.'),
          body: stringField('Decision body.'),
        },
        { required: ['messageId', 'body'] },
      ),
      annotations: { destructiveHint: true },
      run: async (args) => {
        const body = parseInput(routeSchemas.decideInbox, args)
        return services.collaboration.decideInbox(requireString(args, 'messageId'), body)
      },
    },

    // -----------------------------------------------------------------------
    // Runs
    // -----------------------------------------------------------------------
    {
      name: 'list_runs',
      title: 'List runs',
      description: 'List engine runs with mission, project, engine, state, text, sort, and pagination filters.',
      inputSchema: objectField({
        missionId: stringField('Mission id.'),
        projectId: stringField('Project id.'),
        harness: enumField(HARNESSES, 'Engine.'),
        state: enumField(RUN_STATES, 'Run state.'),
        q: stringField('Search text.'),
        sort: stringField('Sort field.'),
        dir: enumField(['asc', 'desc'], 'Sort direction.'),
        limit: integerField('Page size (default 100, max 2000).'),
        offset: integerField('Offset.'),
        eventLimit: integerField('Events per run (default 20, max 500).'),
        detail: booleanField('Include run detail (default false for MCP).'),
      }),
      annotations: { readOnlyHint: true },
      run: (args) =>
        services.runs.listRuns({
          missionId: optionalString(args, 'missionId'),
          projectId: optionalString(args, 'projectId'),
          harness: optionalEnum(args, 'harness', HARNESSES),
          state: optionalEnum(args, 'state', RUN_STATES) as RunState | undefined,
          q: optionalString(args, 'q'),
          sort: optionalString(args, 'sort'),
          dir: optionalEnum(args, 'dir', ['asc', 'desc'] as const) as 'asc' | 'desc' | undefined,
          limit: Math.min(optionalInteger(args, 'limit', 100) ?? 100, 2000),
          offset: optionalInteger(args, 'offset', 0) ?? 0,
          eventLimit: Math.min(optionalInteger(args, 'eventLimit', 20) ?? 20, 500),
          detail: optionalBoolean(args, 'detail') ?? false,
        }),
    },
    {
      name: 'get_run',
      title: 'Get run',
      description: 'Read one run with steps, events, output, and approval state.',
      inputSchema: objectField(
        {
          runId: stringField('Run id.'),
          eventLimit: integerField('Number of recent events (default 50, max 500).'),
          detail: booleanField('Include detail (default true).'),
        },
        { required: ['runId'] },
      ),
      annotations: { readOnlyHint: true },
      run: (args) => ({
        run: services.runs.getRunView(requireString(args, 'runId'), {
          eventLimit: Math.min(optionalInteger(args, 'eventLimit', 50) ?? 50, 500),
          detail: optionalBoolean(args, 'detail') ?? true,
        }),
      }),
    },
    {
      name: 'get_run_logs',
      title: 'Read run logs',
      description: 'Read a page of run stdout/stderr logs.',
      inputSchema: objectField(
        {
          runId: stringField('Run id.'),
          offset: integerField('Byte offset (default 0).'),
          limit: integerField('Byte limit (default 8000, max 64000).'),
        },
        { required: ['runId'] },
      ),
      annotations: { readOnlyHint: true },
      run: async (args) => ({
        logs: await services.runs.getLogs(
          requireString(args, 'runId'),
          optionalInteger(args, 'offset', 0) ?? 0,
          Math.min(optionalInteger(args, 'limit', 8000) ?? 8000, 64_000),
        ),
      }),
    },
    {
      name: 'get_run_diff',
      title: 'Read run diff',
      description: 'Read the Git diff and changed-file evidence produced by a run.',
      inputSchema: objectField({ runId: stringField('Run id.') }, { required: ['runId'] }),
      annotations: { readOnlyHint: true },
      run: async (args) => ({ diff: await services.runs.getDiff(requireString(args, 'runId')) }),
    },
    {
      name: 'get_run_events',
      title: 'Read run events',
      description: 'Page through structured run events after an event cursor.',
      inputSchema: objectField(
        {
          runId: stringField('Run id.'),
          afterEventId: stringField('Only events after this id.'),
          limit: integerField('Page size (default 100, max 500).'),
        },
        { required: ['runId'] },
      ),
      annotations: { readOnlyHint: true },
      run: (args) =>
        services.runs.getEventPage(
          requireString(args, 'runId'),
          optionalString(args, 'afterEventId'),
          Math.min(optionalInteger(args, 'limit', 100) ?? 100, 500),
        ),
    },
    {
      name: 'run_action',
      title: 'Act on a run',
      description:
        'Cancel, retry, reassign, accept evidence, create a capsule, update a handoff, or attempt guide/pause/resume. Unsupported interactive actions return the engine capability boundary.',
      inputSchema: objectField(
        {
          runId: stringField('Run id.'),
          action: enumField(
            [
              'cancel',
              'retry',
              'reassign',
              'accept_evidence',
              'create_capsule',
              'update_handoff',
              'guide',
              'pause',
              'resume',
            ],
            'Action.',
          ),
          reason: stringField('Reason for cancel or guide.'),
          message: stringField('Guide message.'),
          preserveHistory: booleanField('Retry preserving history (default true).'),
          harness: enumField(HARNESSES, 'Target engine for reassign.'),
          generateCapsule: booleanField('Generate a capsule on reassign (default true).'),
          note: stringField('Evidence acceptance note.'),
          title: stringField('Handoff title.'),
          summary: stringField('Handoff summary.'),
          content: stringField('Handoff content.'),
        },
        { required: ['runId', 'action'] },
      ),
      annotations: { destructiveHint: true },
      run: async (args) => {
        const runId = requireString(args, 'runId')
        const action = requireString(args, 'action')
        switch (action) {
          case 'cancel':
            return services.runs.cancelRun(
              runId,
              optionalString(args, 'reason') || 'AI operator canceled the run.',
            )
          case 'retry':
            return services.runs.retryRun(
              runId,
              optionalBoolean(args, 'preserveHistory') !== false,
            )
          case 'reassign':
            return services.runs.reassignRun(
              runId,
              requireHarness(args),
              optionalBoolean(args, 'generateCapsule') !== false,
            )
          case 'accept_evidence':
            return services.runs.acceptEvidence(runId, optionalString(args, 'note') || '')
          case 'create_capsule':
            return services.runs.createCapsule(runId)
          case 'update_handoff':
            return services.collaboration.updateHandoff(runId, {
              ...(optionalString(args, 'title') ? { title: optionalString(args, 'title') } : {}),
              ...(optionalString(args, 'summary') ? { summary: optionalString(args, 'summary') } : {}),
              ...(optionalString(args, 'content') ? { content: optionalString(args, 'content') } : {}),
            })
          case 'guide': {
            parseInput(routeSchemas.guide, { message: optionalString(args, 'message') ?? optionalString(args, 'reason') ?? 'guide' })
            const { event } = await services.runs.requireCapability(runId, 'guide')
            return { run: services.runs.getRunView(runId), event }
          }
          case 'pause':
            parseInput(routeSchemas.reason, { reason: optionalString(args, 'reason') })
            {
              const { event } = await services.runs.requireCapability(runId, 'pause')
              return { run: services.runs.getRunView(runId), event }
            }
          case 'resume': {
            const { event } = await services.runs.requireCapability(runId, 'resume')
            return { run: services.runs.getRunView(runId), event }
          }
          default:
            throw new McpToolError('VALIDATION_ERROR', `Unknown run action: ${action}`)
        }
      },
    },

    // -----------------------------------------------------------------------
    // Approvals and artifacts
    // -----------------------------------------------------------------------
    {
      name: 'list_approvals',
      title: 'List approvals',
      description: 'List risky action approvals, optionally filtered by state or mission.',
      inputSchema: objectField({
        state: enumField(['pending', 'resolved', 'all'], 'Approval state (default all).'),
        missionId: stringField('Mission id.'),
      }),
      annotations: { readOnlyHint: true },
      run: (args) =>
        services.approvals.list({
          state:
            (optionalEnum(args, 'state', ['pending', 'resolved', 'all'] as const) as
              | 'pending'
              | 'resolved'
              | 'all'
              | undefined) ?? 'all',
          missionId: optionalString(args, 'missionId'),
        }),
    },
    {
      name: 'get_approval',
      title: 'Get approval',
      description: 'Read one approval and its associated run.',
      inputSchema: objectField(
        { approvalId: stringField('Approval id.') },
        { required: ['approvalId'] },
      ),
      annotations: { readOnlyHint: true },
      run: (args) => services.approvals.get(requireString(args, 'approvalId')),
    },
    {
      name: 'decide_approval',
      title: 'Decide approval',
      description: 'Approve or reject a pending high-risk action.',
      inputSchema: objectField(
        {
          approvalId: stringField('Approval id.'),
          decision: enumField(['approved', 'rejected'], 'Decision.'),
          note: stringField('Decision note.'),
        },
        { required: ['approvalId', 'decision'] },
      ),
      annotations: { destructiveHint: true },
      run: (args) => {
        const body = parseInput(routeSchemas.decideApproval, args)
        return services.approvals.decide(requireString(args, 'approvalId'), body)
      },
    },
    {
      name: 'list_artifacts',
      title: 'List artifacts',
      description: 'List patches, test reports, handoffs, capsules, contracts, and other artifacts.',
      inputSchema: objectField({
        kind: enumField(ARTIFACT_KINDS, 'Artifact kind.'),
        projectCode: stringField('Project code.'),
        runId: stringField('Run id.'),
        missionId: stringField('Mission id.'),
        q: stringField('Search text.'),
      }),
      annotations: { readOnlyHint: true },
      run: (args) =>
        services.artifacts.list({
          kind: optionalEnum(args, 'kind', ARTIFACT_KINDS) as ArtifactKind | undefined,
          projectCode: optionalString(args, 'projectCode'),
          runId: optionalString(args, 'runId'),
          missionId: optionalString(args, 'missionId'),
          q: optionalString(args, 'q'),
        }),
    },
    {
      name: 'read_artifact',
      title: 'Read artifact',
      description: 'Read one artifact, including a bounded text preview of its contents.',
      inputSchema: objectField({ artifactId: stringField('Artifact id.') }, { required: ['artifactId'] }),
      annotations: { readOnlyHint: true },
      run: (args) => bounded(services.artifacts.get(requireString(args, 'artifactId'))),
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
    {
      name: 'api_request',
      title: 'Call any RELAY REST endpoint',
      description:
        'Escape hatch for endpoints not covered by typed tools. Calls the same in-process Fastify app and returns the HTTP status plus parsed envelope. Path must start with /api/v1/.',
      inputSchema: objectField(
        {
          method: enumField(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], 'HTTP method.'),
          path: stringField('API path beginning with /api/v1/.'),
          query: objectField({}, {
            description: 'Query parameters. Values may be strings, numbers, booleans, or arrays.',
            additionalProperties: true,
          }),
          body: objectField({}, {
            description: 'JSON request body.',
            additionalProperties: true,
          }),
        },
        { required: ['method', 'path'] },
      ),
      annotations: { destructiveHint: true, openWorldHint: false },
      run: async (args) => {
        const method = requireString(args, 'method').toUpperCase()
        const apiPath = requireString(args, 'path')
        if (!apiPath.startsWith('/api/v1/')) {
          throw new McpToolError('VALIDATION_ERROR', 'path must begin with /api/v1/.')
        }
        const url = new URL(apiPath, 'http://relay.local')
        const query = objectArg(args, 'query')
        if (query) {
          for (const [key, value] of Object.entries(query)) {
            if (value === undefined || value === null) continue
            if (Array.isArray(value)) {
              for (const item of value) url.searchParams.append(key, String(item))
            } else {
              url.searchParams.set(key, String(value))
            }
          }
        }
        const payload = objectArg(args, 'body')
        const response = await app.inject({
          method: method as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
          url: `${url.pathname}${url.search}`,
          headers: authToken ? { 'x-relay-token': authToken } : {},
          ...(payload === undefined ? {} : { payload }),
        })
        const contentType = String(response.headers['content-type'] ?? '')
        let body: unknown = response.body
        if (contentType.includes('application/json')) {
          try {
            body = response.json()
          } catch {
            body = response.body
          }
        } else {
          body = bounded(response.body)
        }
        if (
          typeof body === 'object' &&
          body !== null &&
          'ok' in body &&
          (body as { ok?: unknown }).ok === false
        ) {
          const error = (body as { error?: { code?: string; message?: string; messageEn?: string; details?: unknown } }).error
          throw new McpToolError(
            error?.code ?? 'API_ERROR',
            `${error?.message ?? 'REST request failed.'} ${error?.messageEn ?? ''}`.trim(),
            error?.details,
          )
        }
        return { statusCode: response.statusCode, body }
      },
    },
  ]
}
