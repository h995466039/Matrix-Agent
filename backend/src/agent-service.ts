import type { RelayDatabase } from './db.js'
import type { EventBus } from './events.js'
import type { AgentAccent, AgentIcon, CustomAgent, Harness } from './types.js'
import { ApiError } from './errors.js'
import { makeId, nowIso, parseJson } from './util.js'

const HARNESSES: Harness[] = ['DSH', 'OPENCODE', 'PI']
const ACCENTS: AgentAccent[] = ['amber', 'mint', 'sky', 'coral', 'violet']
const ICONS: AgentIcon[] = [
  'bot',
  'code',
  'shield',
  'cpu',
  'sparkles',
  'git-branch',
  'terminal',
  'layers',
]

export interface AgentRow {
  id: string
  name: string
  name_en: string
  role: string
  role_en: string
  description: string
  description_en: string
  system_prompt: string
  harness: Harness
  provider: string
  model: string
  reasoning_effort: string
  accent: AgentAccent
  icon: AgentIcon
  tags_json: string
  enabled: number
  builtin: number
  created_at: string
  updated_at: string
  usage_count?: number
  thread_count?: number
  active_invocations?: number
  repo_count?: number
  last_invoked_at?: string | null
}

export interface CreateAgentInput {
  name: string
  nameEn?: string
  role: string
  roleEn?: string
  description?: string
  descriptionEn?: string
  systemPrompt: string
  harness: Harness
  provider?: string
  model?: string
  reasoningEffort?: string
  accent?: AgentAccent
  icon?: AgentIcon
  tags?: string[]
  enabled?: boolean
}

export interface UpdateAgentInput {
  name?: string
  nameEn?: string
  role?: string
  roleEn?: string
  description?: string
  descriptionEn?: string
  systemPrompt?: string
  harness?: Harness
  provider?: string
  model?: string
  reasoningEffort?: string
  accent?: AgentAccent
  icon?: AgentIcon
  tags?: string[]
  enabled?: boolean
}

function cleanTags(tags: string[] | undefined): string[] {
  if (!tags) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of tags) {
    const tag = raw.trim()
    if (!tag) continue
    const key = tag.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(tag.slice(0, 32))
    if (result.length >= 8) break
  }
  return result
}

function mapAgent(row: AgentRow): CustomAgent {
  return {
    id: row.id,
    name: row.name,
    nameEn: row.name_en,
    role: row.role,
    roleEn: row.role_en,
    description: row.description,
    descriptionEn: row.description_en,
    systemPrompt: row.system_prompt,
    harness: row.harness,
    provider: row.provider,
    model: row.model,
    reasoningEffort: row.reasoning_effort,
    accent: row.accent,
    icon: row.icon,
    tags: parseJson<string[]>(row.tags_json, []),
    enabled: Number(row.enabled) === 1,
    builtin: Number(row.builtin) === 1,
    usageCount: Number(row.usage_count ?? 0),
    threadCount: Number(row.thread_count ?? 0),
    activeInvocations: Number(row.active_invocations ?? 0),
    repoCount: Number(row.repo_count ?? 0),
    ...(row.last_invoked_at ? { lastInvokedAt: row.last_invoked_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

const AGENT_AGGREGATES = `
  (SELECT COUNT(*) FROM runs r WHERE r.agent_id = a.id) AS usage_count,
  (SELECT COUNT(*) FROM mission_threads t WHERE t.agent_id = a.id) AS thread_count,
  (SELECT COUNT(*) FROM runs r
    WHERE r.agent_id = a.id
      AND r.state IN ('queued','running','waiting','paused','blocked')) AS active_invocations,
  (SELECT COUNT(DISTINCT r.project_id) FROM runs r WHERE r.agent_id = a.id) AS repo_count,
  (SELECT MAX(r.created_at) FROM runs r WHERE r.agent_id = a.id) AS last_invoked_at
`

export class AgentService {
  constructor(
    private readonly db: RelayDatabase,
    private readonly events: EventBus,
  ) {}

  list(): CustomAgent[] {
    const rows = this.db
      .prepare(
        `SELECT a.*, ${AGENT_AGGREGATES}
         FROM custom_agents a
         ORDER BY a.builtin DESC, a.created_at ASC`,
      )
      .all() as unknown as AgentRow[]
    return rows.map(mapAgent)
  }

  get(agentId: string): CustomAgent {
    const row = this.db
      .prepare(
        `SELECT a.*, ${AGENT_AGGREGATES}
         FROM custom_agents a WHERE a.id = ?`,
      )
      .get(agentId) as unknown as AgentRow | undefined
    if (!row) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', 'Agent 档案不存在。', 'Agent profile was not found.', {
        agentId,
      })
    }
    return mapAgent(row)
  }

  /** Raw row used by dispatch to resolve persona and engine overrides. */
  raw(agentId: string): AgentRow | undefined {
    return this.db
      .prepare('SELECT * FROM custom_agents WHERE id = ?')
      .get(agentId) as unknown as AgentRow | undefined
  }

  requireEnabled(agentId: string): AgentRow {
    const row = this.raw(agentId)
    if (!row) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', 'Agent 档案不存在。', 'Agent profile was not found.', {
        agentId,
      })
    }
    if (Number(row.enabled) !== 1) {
      throw new ApiError(409, 'AGENT_DISABLED', '该 Agent 档案已停用。', 'This agent profile is disabled.', {
        agentId,
      })
    }
    return row
  }

  create(input: CreateAgentInput): CustomAgent {
    const name = input.name.trim()
    const role = input.role.trim()
    const systemPrompt = input.systemPrompt.trim()
    if (!name || !role || !systemPrompt) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        'Agent 名称、角色与人设提示词不能为空。',
        'Agent name, role, and system prompt are required.',
      )
    }
    if (!HARNESSES.includes(input.harness)) {
      throw new ApiError(400, 'VALIDATION_ERROR', '未知执行引擎。', 'Unknown harness.', {
        harness: input.harness,
      })
    }
    const id = makeId('AGT')
    const now = nowIso()
    this.db
      .prepare(
        `INSERT INTO custom_agents(
          id, name, name_en, role, role_en, description, description_en, system_prompt,
          harness, provider, model, reasoning_effort, accent, icon, tags_json,
          enabled, builtin, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        id,
        name,
        (input.nameEn ?? name).trim() || name,
        role,
        (input.roleEn ?? role).trim() || role,
        (input.description ?? '').trim(),
        (input.descriptionEn ?? input.description ?? '').trim(),
        systemPrompt,
        input.harness,
        (input.provider ?? '').trim(),
        (input.model ?? '').trim(),
        (input.reasoningEffort ?? '').trim(),
        input.accent && ACCENTS.includes(input.accent) ? input.accent : 'amber',
        input.icon && ICONS.includes(input.icon) ? input.icon : 'bot',
        JSON.stringify(cleanTags(input.tags)),
        input.enabled === false ? 0 : 1,
        now,
        now,
      )
    const agent = this.get(id)
    this.events.emit('agent.updated', { agentId: id, action: 'created', agent })
    return agent
  }

  update(agentId: string, patch: UpdateAgentInput): CustomAgent {
    const current = this.raw(agentId)
    if (!current) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', 'Agent 档案不存在。', 'Agent profile was not found.', {
        agentId,
      })
    }
    if (patch.name !== undefined && !patch.name.trim()) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Agent 名称不能为空。', 'Agent name cannot be empty.')
    }
    if (patch.role !== undefined && !patch.role.trim()) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Agent 角色不能为空。', 'Agent role cannot be empty.')
    }
    if (patch.systemPrompt !== undefined && !patch.systemPrompt.trim()) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        'Agent 人设提示词不能为空。',
        'Agent system prompt cannot be empty.',
      )
    }
    if (patch.harness !== undefined && !HARNESSES.includes(patch.harness)) {
      throw new ApiError(400, 'VALIDATION_ERROR', '未知执行引擎。', 'Unknown harness.', {
        harness: patch.harness,
      })
    }
    this.db
      .prepare(
        `UPDATE custom_agents SET
          name = ?, name_en = ?, role = ?, role_en = ?, description = ?, description_en = ?,
          system_prompt = ?, harness = ?, provider = ?, model = ?, reasoning_effort = ?,
          accent = ?, icon = ?, tags_json = ?, enabled = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.name !== undefined ? patch.name.trim() : current.name,
        patch.nameEn !== undefined ? patch.nameEn.trim() || current.name : current.name_en,
        patch.role !== undefined ? patch.role.trim() : current.role,
        patch.roleEn !== undefined ? patch.roleEn.trim() || current.role : current.role_en,
        patch.description !== undefined ? patch.description.trim() : current.description,
        patch.descriptionEn !== undefined
          ? patch.descriptionEn.trim()
          : current.description_en,
        patch.systemPrompt !== undefined ? patch.systemPrompt.trim() : current.system_prompt,
        patch.harness ?? current.harness,
        patch.provider !== undefined ? patch.provider.trim() : current.provider,
        patch.model !== undefined ? patch.model.trim() : current.model,
        patch.reasoningEffort !== undefined
          ? patch.reasoningEffort.trim()
          : current.reasoning_effort,
        patch.accent && ACCENTS.includes(patch.accent) ? patch.accent : current.accent,
        patch.icon && ICONS.includes(patch.icon) ? patch.icon : current.icon,
        patch.tags !== undefined ? JSON.stringify(cleanTags(patch.tags)) : current.tags_json,
        patch.enabled === undefined ? current.enabled : patch.enabled ? 1 : 0,
        nowIso(),
        agentId,
      )
    const agent = this.get(agentId)
    this.events.emit('agent.updated', { agentId, action: 'updated', agent })
    return agent
  }

  remove(agentId: string): void {
    const current = this.raw(agentId)
    if (!current) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', 'Agent 档案不存在。', 'Agent profile was not found.', {
        agentId,
      })
    }
    this.db.transaction(() => {
      const active = this.db.prepare(`SELECT thread.mission_id AS missionId FROM mission_threads thread
        JOIN missions mission ON mission.id = thread.mission_id
        WHERE thread.agent_id = ? AND mission.phase NOT IN ('completed','canceled')
          AND (EXISTS (SELECT 1 FROM assignment_missions WHERE mission_id = thread.mission_id)
            OR EXISTS (SELECT 1 FROM coordinator_sessions WHERE mission_id = thread.mission_id)) LIMIT 1`).get(agentId)
      if (active) throw new ApiError(409, 'RESOURCE_IN_USE',
        '未结束的蓝图或托管任务仍在使用该 Agent，请先调整分工或结束任务。',
        'An active blueprint or managed task uses this agent. Reassign it or finish the mission before removal.', active)
      // Runs keep their snapshotted agent name and accent so history stays
      // readable after a profile is retired.
      this.db
        .prepare(`UPDATE mission_threads SET agent_id = NULL, updated_at = ? WHERE agent_id = ?
          AND NOT EXISTS (SELECT 1 FROM assignment_missions WHERE mission_id = mission_threads.mission_id)
          AND NOT EXISTS (SELECT 1 FROM coordinator_sessions WHERE mission_id = mission_threads.mission_id)`)
        .run(nowIso(), agentId)
      this.db.prepare('DELETE FROM custom_agents WHERE id = ?').run(agentId)
    })
    this.events.emit('agent.updated', { agentId, action: 'deleted' })
  }
}
