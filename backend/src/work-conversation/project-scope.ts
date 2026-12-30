import type { RelayDatabase } from '../db.js'
import { ApiError } from '../errors.js'
import type { ContextRef } from '../types.js'
import { parseJson } from '../util.js'
import type { ConversationRow, InputRow, MemberRow } from './store.js'

export function projectScopeMismatch(): ApiError {
  return new ApiError(
    422,
    'TARGET_SCOPE_MISMATCH',
    '本轮项目范围、负责人或工作树已变化，无法按原目标派发。请核对后重新提交。',
    'The project scope, owner or worktree no longer matches this task. Check the scope and resubmit.',
  )
}

function projectIds(value: unknown): string[] {
  if (
    !Array.isArray(value) || !value.length || new Set(value).size !== value.length ||
    !value.every((id) => typeof id === 'string' && id.trim() && id.trim() === id)
  ) throw projectScopeMismatch()
  return value
}

function parseSnapshot(json: string): Record<string, unknown> {
  const value = parseJson<Record<string, unknown> | null>(json, null)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw projectScopeMismatch()
  return value
}

interface TurnProject {
  project_id: string
  member_id: string | null
  position: number
}

// The Studio turn is committed after V5 accepts the goal. Its absence at enqueue
// is normal. Once present both records must identify the same ordered projects.
function studioProjects(db: RelayDatabase, goal: InputRow): TurnProject[] | null {
  const turn = db.prepare(
    `SELECT id, cid, target_snapshot_json FROM studio_turns WHERE input_id = ? AND route = 'task'`,
  ).get(goal.id) as { id: string; cid: string; target_snapshot_json: string } | undefined
  if (!turn) return null
  if (turn.cid !== goal.work_conversation_id) throw projectScopeMismatch()
  const snapshot = parseSnapshot(turn.target_snapshot_json)
  const ids = projectIds(snapshot.projectIds)
  const rows = db.prepare(
    'SELECT project_id, member_id, position FROM studio_turn_projects WHERE turn_id = ? ORDER BY position',
  ).all(turn.id) as unknown as TurnProject[]
  if (
    ids.length !== rows.length ||
    rows.some((row, index) => row.project_id !== ids[index] || Number(row.position) !== index)
  ) throw projectScopeMismatch()
  return rows
}

export function resolveProjectScope(
  db: RelayDatabase,
  conversation: ConversationRow,
  goal: InputRow,
  listMembers: (ids?: string[]) => MemberRow[],
  worktreeDigest: (member: MemberRow) => string,
): MemberRow[] {
  if (goal.work_conversation_id !== conversation.id) throw projectScopeMismatch()
  const expected = parseSnapshot(goal.expected_revision_json)
  const turn = studioProjects(db, goal)
  const frozen = goal.project_scope_json === null ? null : parseSnapshot(goal.project_scope_json)
  let ids: string[] | undefined
  if ('projectIds' in expected) {
    ids = projectIds(expected.projectIds)
  } else if (turn) {
    ids = turn.map((row) => row.project_id)
  } else if (db.prepare('SELECT 1 FROM studio_conversations WHERE cid = ?').get(conversation.id)) {
    throw projectScopeMismatch()
  } else if (frozen) {
    // Native V5 goals historically meant the entire roster. Take that snapshot
    // once so later additions cannot widen a queued job or a retry.
    ids = projectIds(frozen.projectIds)
  }
  const members = listMembers(ids)
  const requested = ids ?? members.map((row) => row.project_id)
  if (
    !members.length || members.length !== requested.length ||
    (turn && turn.length !== members.length) ||
    members.some((member, index) => {
      const entry = turn?.[index]
      return member.state !== 'active' || member.project_id !== requested[index] ||
        (entry && (entry.project_id !== member.project_id || (entry.member_id && entry.member_id !== member.id)))
    })
  ) throw projectScopeMismatch()
  const refs = parseJson<ContextRef[]>(goal.context_refs_json, [])
  if (
    (goal.resolved_recipient && !members.some((member) => member.id === goal.resolved_recipient)) ||
    refs.some((ref) => ref.projectId && !requested.includes(ref.projectId))
  ) throw projectScopeMismatch()
  const serialized = JSON.stringify({
    conversationId: conversation.id,
    missionId: conversation.active_mission_id,
    goalInputId: goal.id,
    projectIds: requested,
    members: members.map((member) => ({
      id: member.id,
      code: member.project_code,
      agentId: member.custom_agent_id,
      targetKind: member.target_kind,
      targetId: member.target_id,
      targetVersion: member.target_version == null ? null : Number(member.target_version),
      worktreeDigest: worktreeDigest(member),
    })),
  })
  let persisted = goal.project_scope_json
  if (persisted === null) {
    const update = db.prepare(
      'UPDATE user_input_queue SET project_scope_json = ? WHERE id = ? AND project_scope_json IS NULL',
    ).run(serialized, goal.id)
    if (Number(update.changes)) return members
    const current = db.prepare('SELECT project_scope_json FROM user_input_queue WHERE id = ?')
      .get(goal.id) as { project_scope_json: string | null } | undefined
    persisted = current?.project_scope_json ?? null
  }
  if (persisted !== serialized) throw projectScopeMismatch()
  return members
}
