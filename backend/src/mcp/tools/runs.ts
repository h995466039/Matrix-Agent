import type { JsonObject, ToolDefinition } from '../types.js'
import { booleanField, enumField, integerField, objectField, stringField } from '../schema.js'
import { routeSchemas } from '../../routes/index.js'
import type { RunState } from '../../types.js'
import { McpToolError } from '../types.js'
import type { RelayToolContext } from './shared.js'
import { parseInput, requireString, optionalString, optionalBoolean, optionalInteger, optionalEnum, requireHarness, HARNESSES, RUN_STATES } from './shared.js'

export function runsTools(context: RelayToolContext): ToolDefinition[] {
  const { services, app, authToken } = context

  return [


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
        'Cancel, retry a run, retry its result finalization, reassign, accept evidence, create a capsule, update a handoff, or attempt guide/pause/resume. Unsupported interactive actions return the engine capability boundary.',
      inputSchema: objectField(
        {
          runId: stringField('Run id.'),
          action: enumField(
            [
              'cancel',
              'retry',
              'retry_finalization',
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
          case 'retry_finalization':
            return services.runs.retryRunFinalization(runId)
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
  ]
}
