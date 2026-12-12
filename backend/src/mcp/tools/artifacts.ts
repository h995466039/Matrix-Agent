import type { JsonObject, ToolDefinition } from '../types.js'
import { enumField, objectField, stringField } from '../schema.js'
import type { ArtifactKind } from '../../types.js'
import type { RelayToolContext } from './shared.js'
import { requireString, optionalString, optionalEnum, bounded, ARTIFACT_KINDS } from './shared.js'

export function artifactsTools(context: RelayToolContext): ToolDefinition[] {
  const { services, app, authToken } = context

  return [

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
  ]
}
