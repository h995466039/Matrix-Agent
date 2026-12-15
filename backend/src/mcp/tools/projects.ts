import type { JsonObject, ToolDefinition } from '../types.js'
import { arrayField, booleanField, enumField, integerField, objectField, stringField } from '../schema.js'
import { routeSchemas } from '../../routes/index.js'
import type { RelayToolContext } from './shared.js'
import { parseInput, requireString, optionalBoolean, optionalEnum, HARNESSES } from './shared.js'

export function projectsTools(context: RelayToolContext): ToolDefinition[] {
  const { services, app, authToken } = context

  return [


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
          expectedHolderRunId: stringField('Confirmed lock holder. Supply together with expectedAttempt.'),
          expectedAttempt: integerField('Confirmed attempt of the lock holder.', { minimum: 1 }),
          expectedApprovalRequired: booleanField('Reject if the force-release approval policy has changed.'),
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
  ]
}
