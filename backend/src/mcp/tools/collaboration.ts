import type { JsonObject, ToolDefinition } from '../types.js'
import { arrayField, booleanField, enumField, integerField, numberField, objectField, stringField } from '../schema.js'
import { routeSchemas } from '../../routes/index.js'
import { directionPreviewSchema, dispatchControlSchema } from '../../collaboration/dispatch-control.js'
import type { RelayToolContext } from './shared.js'
import { parseInput, requireString, optionalInteger, optionalEnum, HARNESSES, RELATION_TYPES, MEMORY_KINDS, MEMORY_STATES } from './shared.js'

export function collaborationTools(context: RelayToolContext): ToolDefinition[] {
  const { services, app, authToken } = context

  return [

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
      name: 'preview_mission_direction',
      title: 'Preview a direction change',
      description: 'Inspect affected steps, repository scope and blockers before asking the operator to confirm revalidation.',
      inputSchema: objectField({
        missionId: stringField('Mission id.'),
        text: stringField('Proposed direction.'),
        messageId: stringField('Optional mission message being discussed.'),
        projectCodes: arrayField(stringField('Project code.'), 'Target repositories. Defaults to all.'),
      }, { required: ['missionId', 'text'] }),
      annotations: { readOnlyHint: true },
      run: args => services.collaboration.previewDirection(requireString(args, 'missionId'), parseInput(directionPreviewSchema, args)),
    },
    {
      name: 'control_mission_dispatch',
      title: 'Steer a development mission',
      description: 'Notify by default, hold dispatch or resume. Revalidation reruns affected steps, including a pending delivery, and requires an explicit operator decision after preview. Never interrupts a running CLI.',
      inputSchema: objectField({
        missionId: stringField('Mission id.'),
        action: enumField(['direct', 'hold', 'resume'], 'Dispatch action.'),
        text: stringField('Direction (required for direct) or reason for holding.'),
        messageId: stringField('Optional mission message being discussed.'),
        projectCodes: arrayField(stringField('Project code.'), 'Target repositories for direct. Defaults to all.'),
        mode: enumField(['notify', 'revalidate'], 'Direction mode for direct. Defaults to notify.'),
        revision: stringField('Revision from preview_mission_direction with identical inputs. Required for revalidate.'),
        holdId: stringField('Required for resume: current mission.dispatchHold.id.'),
      }, { required: ['missionId', 'action'] }),
      annotations: { destructiveHint: true },
      run: args => services.collaboration.controlMission(requireString(args, 'missionId'), parseInput(dispatchControlSchema, args)),
    },
    {
      name: 'list_messages',
      title: 'List collaboration messages',
      description: 'Read mission messages after or before a sequence cursor.',
      inputSchema: objectField({
        missionId: stringField('Mission id.'),
        after: integerField('Only messages with seq greater than this.'),
        before: integerField('Most recent page strictly before this seq, in chronological order.'),
        limit: integerField('Maximum messages (default 200, max 500).'),
      }),
      annotations: { readOnlyHint: true },
      run: (args) => ({
        items: services.collaboration.listMessages(
          requireString(args, 'missionId'),
          optionalInteger(args, 'after', 0) ?? 0,
          Math.min(optionalInteger(args, 'limit', 200) ?? 200, 500),
          optionalInteger(args, 'before'),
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
  ]
}
