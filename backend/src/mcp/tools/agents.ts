import type { JsonObject, ToolDefinition } from '../types.js'
import { arrayField, booleanField, emptySchema, enumField, objectField, stringField } from '../schema.js'
import { routeSchemas } from '../../routes/index.js'
import type { RelayToolContext } from './shared.js'
import { parseInput, requireString, HARNESSES, AGENT_ACCENTS, AGENT_ICONS } from './shared.js'

export function agentsTools(context: RelayToolContext): ToolDefinition[] {
  const { services, app, authToken } = context

  return [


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
  ]
}
