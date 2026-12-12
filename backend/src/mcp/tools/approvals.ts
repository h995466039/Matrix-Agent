import type { JsonObject, ToolDefinition } from '../types.js'
import { enumField, objectField, stringField } from '../schema.js'
import { routeSchemas } from '../../routes/index.js'
import type { RelayToolContext } from './shared.js'
import { parseInput, requireString, optionalString, optionalEnum } from './shared.js'

export function approvalsTools(context: RelayToolContext): ToolDefinition[] {
  const { services, app, authToken } = context

  return [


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
  ]
}
