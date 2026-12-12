import type { JsonObject, ToolDefinition } from '../types.js'
import { arrayField, booleanField, emptySchema, enumField, objectField, stringField } from '../schema.js'
import { routeSchemas } from '../../routes/index.js'
import type { CoordinatorConfig } from '../../types.js'
import type { RelayToolContext } from './shared.js'
import { parseInput, requireString, optionalBoolean, objectArg, coordinatorSchema } from './shared.js'

export function spacesTools(context: RelayToolContext): ToolDefinition[] {
  const { services, app, authToken } = context

  return [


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
  ]
}
