import type { TurnKind } from '../types.js'
import type { DirectionMode } from './direction-types.js'

export function directionProtocol(directions: { id: string; text: string; mode: DirectionMode }[]): string[] {
  return [
    '', '### Operator directions',
    ...directions.flatMap(item => [`DIRECTION_ID: ${item.id}`, `${item.mode}: ${JSON.stringify(item.text)}`]),
    'Only if you explicitly adopt a direction shown here or with directionId in the live inbox, include a top-level directionAck in `.relay/outbox.json`.',
    'Use {"id":"the exact direction ID","note":"how this affects your work"} or an array for multiple IDs. Omit when unsure or unable to adopt it.',
    'Preserve required outbox fields and all turn restrictions. A direction does not authorize bypassing approvals or modifying code during a read-only turn.',
  ]
}

/**
 * Per-turn-kind protocol blocks appended to every worktree prompt.
 *
 * Adding a new turn kind is a new entry here (or a new file that extends the
 * registry) — `prepareTurn` never needs to change again.
 */

const VERIFY_PROTOCOL = [
  '',
  '### Verification protocol',
  'Do not modify product code in this turn. Run the repository tests and interface checks.',
  'Before finishing, write `.relay/outbox.json` with this shape:',
  '```json',
  JSON.stringify(
    {
      schemaVersion: 1,
      status: 'completed | failed',
      verification: {
        passed: true,
        summary: 'what was verified',
        checks: [
          { label: 'tests', state: 'passed', detail: '3 passed / 0 failed' },
          { label: 'interface contract', state: 'passed', detail: 'matches owner contract' },
        ],
      },
    },
    null,
    2,
  ),
  '```',
]

const ANALYSIS_PROTOCOL = [
  '',
  '### Analysis protocol',
  'Before finishing, write `.relay/outbox.json` with this shape:',
  '```json',
  JSON.stringify(
    {
      schemaVersion: 1,
      status: 'completed | escalate | failed',
      summary: 'analysis result',
      analysis: {
        involved: true,
        confidence: 'high | medium | low',
        summary: 'why your repository is or is not involved',
        scope: ['concrete implementation scope'],
        steps: [
          {
            title: 'one executable milestone',
            description: 'what this step delivers',
            dependsOn: ['OTHER_REPO'],
            acceptance: ['concrete acceptance criterion'],
            acceptanceChecks: [
              { label: 'concrete acceptance criterion', kind: 'test | artifact | manual', required: true },
            ],
          },
        ],
        interfaces: [
          {
            project: 'PROJECT_CODE',
            topic: 'interface topic',
            expectation: 'what you need from that repository',
            direction: 'provides | consumes | both',
            contract: 'exact concrete interface contract (request/response shape, field names, errors) both sides must implement',
            version: 1,
          },
        ],
        questions: ['question for a human'],
        risks: ['risk worth tracking'],
      },
      messages: [
        {
          to: 'PROJECT_CODE or *',
          type: 'question | answer | decision | note',
          topic: 'short plain headline',
          parentId: 'for answers only: id of the original question; omit otherwise',
          body: 'one point: result, decision, or request. No logs or code.',
          requiresHuman: false,
        },
      ],
    },
    null,
    2,
  ),
  '```',
  'Do not modify code in an analysis turn. Only reference repositories listed in the roster.',
  'Every cross-repository interface must include a concrete `contract` string (not an empty placeholder); both sides must describe the same contract for the interface checksum to align.',
  'List each executable step with concrete `acceptance` criteria; work turns must report the same criteria labels in `selfCheck`.',
]

const WORK_PROTOCOL = [
  '',
  '### Collaboration protocol',
  'Before finishing, write `.relay/outbox.json` with this shape:',
  '```json',
  JSON.stringify(
    {
      schemaVersion: 1,
      status: 'completed | needs_reply | escalate | failed',
      summary: 'what you did',
      handoff: {
        title: 'handoff title',
        kind: 'interface | design | note',
        summary: 'short summary',
        content: 'Markdown full text',
      },
      messages: [
        {
          to: 'PROJECT_CODE or *',
          type: 'question | answer | decision | note',
          topic: 'short plain headline',
          parentId: 'for answers only: id of the original question; omit otherwise',
          body: 'one point: result, decision, or request. No logs or code.',
          requiresHuman: false,
        },
      ],
      selfCheck: [
        {
          label: 'exact acceptance criterion label copied from the step',
          state: 'passed | failed | pending',
          detail: 'evidence such as tests run, command result, or artifact reviewed',
        },
      ],
    },
    null,
    2,
  ),
  '```',
  'Rules: max 20 messages. Every message needs a short `topic` headline. Aim for <= 600 chars and never exceed 1,200 chars per body; handoff content <= 1 MB. Put logs and code in the handoff. Do not put secrets in messages.',
  'For every acceptance criterion listed in this turn, include one `selfCheck` entry whose label matches the criterion exactly. Run the repository tests before reporting passed, and include a handoff when downstream repositories or reviewers need the result.',
]

const TURN_PROTOCOLS: Readonly<Record<string, readonly string[]>> = {
  verify: VERIFY_PROTOCOL,
  analysis: ANALYSIS_PROTOCOL,
  work: WORK_PROTOCOL,
}

/** Fall back to the work protocol for kinds that need no special contract. */
export function turnProtocol(kind: TurnKind | null | undefined): readonly string[] {
  return (kind ? TURN_PROTOCOLS[kind] : undefined) ?? WORK_PROTOCOL
}
