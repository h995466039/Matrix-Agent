import type { JsonObject, ToolDefinition } from '../types.js'
import { arrayField, booleanField, enumField, integerField, objectField, stringField } from '../schema.js'
import { routeSchemas } from '../../routes/index.js'
import type { MissionStatus } from '../../types.js'
import type { RelayToolContext } from './shared.js'
import { parseInput, requireString, optionalString, optionalBoolean, optionalEnum, bounded, HARNESSES, MISSION_STATUSES } from './shared.js'

export function missionsTools(context: RelayToolContext): ToolDefinition[] {
  const { services, app, authToken } = context
  const startFields = {
    expectedPlanId: stringField('Reviewed plan id, required for proposal missions.'),
    expectedPlanVersion: integerField('Reviewed plan version, required for proposal missions.'),
    confirmationId: stringField('Bound assignment confirmation id, required for proposal missions.'),
  }

  return [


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
      inputSchema: objectField({ missionId: stringField('Mission id.'), ...startFields }, { required: ['missionId'] }),
      annotations: { destructiveHint: true },
      run: async (args) => ({
        runs: await services.collaboration.startImplementation(requireString(args, 'missionId'), parseInput(routeSchemas.implementation, args)),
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
          ...startFields,
          kind: enumField(routeSchemas.executeMissionAction.shape.kind.unwrap().options, 'Action kind. Required for delivery decisions.'),
          stepId: stringField('Accepted step to reopen for rework_delivery.'),
          reason: stringField('Required rework_delivery reason (up to 2000 characters).'),
        },
        { required: ['missionId', 'actionId'] },
      ),
      annotations: { destructiveHint: true },
      run: (args) =>
        services.collaboration.executeMissionAction(
          requireString(args, 'missionId'),
          requireString(args, 'actionId'),
          parseInput(routeSchemas.executeMissionAction, args),
        ),
    },
  ]
}
