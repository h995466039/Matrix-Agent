import type { JsonObject, ToolDefinition } from '../types.js'
import { enumField, objectField, stringField } from '../schema.js'
import { routeSchemas } from '../../routes/index.js'
import type { RelayToolContext } from './shared.js'
import { parseInput, requireString, INTERFACE_STATES } from './shared.js'

export function plansTools(context: RelayToolContext): ToolDefinition[] {
  const { services, app, authToken } = context

  return [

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
  ]
}
