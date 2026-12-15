import type { CoordinatorConfig, Mission, MissionIntent, Project, Space } from './types.js'
import type { RelayDatabase } from './db.js'
import type { RuntimeEnvironment } from './env.js'
import {
  configureSpaceExchange,
  ensureSpaceExchange,
  listSpaceExchange,
  readSpaceExchange,
  spaceExchangeLocation,
} from './space-exchange.js'
import type { EventBus } from './events.js'
import type { MissionService } from './services.js'
import { defaultCoordinator } from './coordinator-defaults.js'
import { ApiError, notFound } from './errors.js'
import { makeId, nowIso, parseJson } from './util.js'

interface SpaceTaskCounts {
  taskCount: number
  activeTaskCount: number
}

interface SpaceRow {
  id: string
  code: string
  name: string
  name_en: string
  brief: string
  brief_en: string
  project_ids_json: string
  exchange_dir: string
  coordinator_json: string
  created_at: string
  updated_at: string
}

function parseCoordinator(raw: string | null | undefined): CoordinatorConfig {
  const stored = parseJson<Partial<CoordinatorConfig>>(raw ?? '', {})
  return {
    ...defaultCoordinator(),
    ...stored,
    mode: stored.mode === 'model' ? 'model' : 'rules',
    autoAccept: stored.autoAccept !== false,
    provider: stored.provider ?? '',
    model: stored.model ?? '',
    reasoningEffort: stored.reasoningEffort ?? '',
    instructions: stored.instructions ?? defaultCoordinator().instructions,
    history: Array.isArray(stored.history) ? stored.history : [],
  }
}

export class SpaceService {
  constructor(
    private readonly db: RelayDatabase,
    private readonly events: EventBus,
    private readonly missions: MissionService,
    private readonly env: RuntimeEnvironment,
  ) {}

  list(): Space[] {
    const rows = this.db
      .prepare('SELECT * FROM spaces ORDER BY updated_at DESC')
      .all() as unknown as SpaceRow[]
    const counts = this.loadTaskCounts(rows.map((row) => row.id))
    return rows.map((row) => this.hydrate(row, counts))
  }

  get(spaceId: string): Space {
    const row = this.raw(spaceId)
    if (!row) throw notFound('协作空间', spaceId)
    return this.hydrate(row, this.loadTaskCounts([spaceId]))
  }

  listTasks(spaceId: string): Mission[] {
    this.get(spaceId)
    return this.missions.list({ spaceId })
  }

  listExchangeFiles(spaceId: string, missionId: string) {
    return listSpaceExchange(this.db, this.env, spaceId, missionId)
  }

  readExchangeFile(spaceId: string, missionId: string, projectId: string, name: string) {
    return readSpaceExchange(this.db, this.env, spaceId, missionId, projectId, name)
  }

  create(input: {
    name: string
    nameEn?: string
    brief?: string
    briefEn?: string
    exchangeParentDir?: string
    projectIds: string[]
    coordinator?: Partial<CoordinatorConfig>
  }): Space {
    const name = input.name.trim()
    const projectIds = this.validateProjectIds(input.projectIds)
    if (!name) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '协作空间名称不能为空。',
        'A collaboration space name is required.',
      )
    }
    const id = makeId('SPC')
    const exchangeDir = configureSpaceExchange(this.db, this.env, id, input.exchangeParentDir)
    const now = nowIso()
    const coordinator = {
      ...defaultCoordinator(),
      mode: 'rules' as const,
      autoAccept: true,
      ...(input.coordinator ?? {}),
    }
    this.db
      .prepare(
        `INSERT INTO spaces(
          id, code, name, name_en, brief, brief_en, project_ids_json,
          exchange_dir, coordinator_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        id,
        name,
        input.nameEn?.trim() || name,
        input.brief?.trim() || '',
        input.briefEn?.trim() || input.brief?.trim() || '',
        JSON.stringify(projectIds),
        exchangeDir,
        JSON.stringify(coordinator),
        now,
        now,
      )
    const space = this.get(id)
    this.events.emit('space.updated', { space }, {})
    return space
  }

  update(
    spaceId: string,
    patch: {
      name?: string
      nameEn?: string
      brief?: string
      briefEn?: string
      exchangeParentDir?: string
      projectIds?: string[]
      coordinator?: Partial<CoordinatorConfig>
    },
  ): Space {
    const row = this.raw(spaceId)
    if (!row) throw notFound('协作空间', spaceId)
    const name = patch.name !== undefined ? patch.name.trim() : row.name
    if (!name) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '协作空间名称不能为空。',
        'A collaboration space name is required.',
      )
    }
    const projectIds =
      patch.projectIds !== undefined
        ? this.validateProjectIds(patch.projectIds)
        : parseJson<string[]>(row.project_ids_json, [])
    const coordinator =
      patch.coordinator !== undefined
        ? { ...parseCoordinator(row.coordinator_json), ...patch.coordinator }
        : parseCoordinator(row.coordinator_json)
    this.db.transaction(() => {
      let exchangeDir: string | null = null
      if (patch.exchangeParentDir !== undefined) {
        const previous = this.raw(spaceId)!.exchange_dir
        exchangeDir = configureSpaceExchange(this.db, this.env, spaceId, patch.exchangeParentDir, previous)
      } else if (patch.projectIds && row.exchange_dir) {
        ensureSpaceExchange(this.db, this.env, spaceId, row.exchange_dir)
      }
      this.db
        .prepare(
          `UPDATE spaces SET name = ?, name_en = ?, brief = ?, brief_en = ?,
           project_ids_json = ?, coordinator_json = ?, exchange_dir = COALESCE(?, exchange_dir),
           updated_at = ? WHERE id = ?`,
        )
        .run(
          name,
          patch.nameEn?.trim() || row.name_en,
          patch.brief !== undefined ? patch.brief.trim() : row.brief,
          patch.briefEn !== undefined
            ? patch.briefEn.trim()
            : patch.brief !== undefined
              ? patch.brief.trim()
              : row.brief_en,
          JSON.stringify(projectIds),
          JSON.stringify(coordinator),
          exchangeDir,
          nowIso(),
          spaceId,
        )
    })
    const space = this.get(spaceId)
    this.events.emit('space.updated', { space }, {})
    return space
  }

  createTask(
    spaceId: string,
    input: {
      name: string
      nameEn?: string
      owner?: string
      brief: string
      briefEn?: string
      intent?: MissionIntent
    },
  ): Mission {
    const space = this.get(spaceId)
    if (space.projectIds.length === 0) {
      throw new ApiError(
        409,
        'SPACE_EMPTY',
        '协作空间还没有仓库，无法创建任务。',
        'The collaboration space has no repositories and cannot create a task.',
        { spaceId },
      )
    }
    if (input.intent !== 'ask' && space.exchangeDir) {
      ensureSpaceExchange(this.db, this.env, spaceId, space.exchangeDir)
    }
    const mission = this.missions.create({
      name: input.name,
      nameEn: input.nameEn,
      owner: input.owner?.trim() || 'Operator',
      brief: input.brief,
      briefEn: input.briefEn,
      intent: input.intent,
      projectIds: space.projectIds,
      spaceId,
    })
    // The space owns the default coordinator. Snapshot it into the task so a
    // later space edit cannot rewrite an in-flight task's decisions.
    this.db
      .prepare('UPDATE missions SET coordinator_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(space.coordinator), nowIso(), mission.id)
    const stored = this.missions.getMissionOnly(mission.id)
    this.events.emitTicker({
      code: stored.code,
      text: `协作空间 ${space.name} 创建任务：${stored.name}`,
      textEn: `Task created in ${space.nameEn}: ${stored.nameEn || stored.name}`,
      missionId: stored.id,
    })
    return stored
  }

  projectsFor(space: Space): Project[] {
    if (space.projectIds.length === 0) return []
    const placeholders = space.projectIds.map(() => '?').join(',')
    const rows = this.db
      .prepare(`SELECT * FROM projects WHERE id IN (${placeholders})`)
      .all(...space.projectIds) as Array<Record<string, unknown>>
    return rows.map((row) => ({
      id: String(row.id),
      code: String(row.code),
      name: String(row.name),
      nameEn: String(row.name_en),
      path: String(row.path),
      branch: String(row.branch),
      writerLock: (row.writer_lock as string | null) ?? null,
      allowedHarnesses: parseJson<Project['allowedHarnesses']>(
        row.allowed_harnesses_json as string,
        [],
      ),
      lastCommit: String(row.last_commit),
      lastActivity: String(row.last_activity),
      policy: String(row.policy),
      policyEn: String(row.policy_en),
      worktreeRoot: String(row.worktree_root),
      autoCrossReview: Number(row.auto_cross_review) === 1,
      ...(row.default_agent_id ? { agentId: String(row.default_agent_id) } : {}),
    }))
  }

  private validateProjectIds(projectIds: string[]): string[] {
    const unique = Array.from(
      new Set(projectIds.map((id) => id.trim()).filter(Boolean)),
    )
    if (unique.length === 0) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '协作空间至少需要一个仓库。',
        'A collaboration space needs at least one repository.',
      )
    }
    for (const projectId of unique) {
      const found = this.db
        .prepare('SELECT id FROM projects WHERE id = ?')
        .get(projectId) as { id: string } | undefined
      if (!found) throw notFound('仓库', projectId)
    }
    return unique
  }

  private loadTaskCounts(spaceIds: string[]): Map<string, SpaceTaskCounts> {
    const counts = new Map<string, SpaceTaskCounts>()
    if (spaceIds.length === 0) return counts
    for (let index = 0; index < spaceIds.length; index += 400) {
      const ids = spaceIds.slice(index, index + 400)
      const placeholders = ids.map(() => '?').join(',')
      const totalRows = this.db
        .prepare(
          `SELECT space_id, COUNT(*) AS count FROM missions
           WHERE space_id IN (${placeholders}) GROUP BY space_id`,
        )
        .all(...ids) as Array<{ space_id: string; count: number }>
      for (const row of totalRows) {
        counts.set(row.space_id, {
          taskCount: Number(row.count),
          activeTaskCount: 0,
        })
      }
      const activeRows = this.db
        .prepare(
          `SELECT space_id, COUNT(*) AS count FROM missions
           WHERE space_id IN (${placeholders})
             AND status NOT IN ('completed','canceled')
             AND phase IN ('analyzing','aligning','planned','implementing','verifying','reworking')
           GROUP BY space_id`,
        )
        .all(...ids) as Array<{ space_id: string; count: number }>
      for (const row of activeRows) {
        const current = counts.get(row.space_id) ?? {
          taskCount: 0,
          activeTaskCount: 0,
        }
        current.activeTaskCount = Number(row.count)
        counts.set(row.space_id, current)
      }
    }
    return counts
  }

  private hydrate(row: SpaceRow, counts?: Map<string, SpaceTaskCounts>): Space {
    const taskCounts = counts?.get(row.id) ?? { taskCount: 0, activeTaskCount: 0 }
    return {
      id: row.id,
      code: row.code,
      name: row.name,
      nameEn: row.name_en,
      brief: row.brief,
      briefEn: row.brief_en,
      projectIds: parseJson<string[]>(row.project_ids_json, []),
      ...spaceExchangeLocation(this.db, this.env, row.id, row.exchange_dir),
      coordinator: parseCoordinator(row.coordinator_json),
      taskCount: taskCounts.taskCount,
      activeTaskCount: taskCounts.activeTaskCount,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  private raw(spaceId: string): SpaceRow | undefined {
    return this.db
      .prepare('SELECT * FROM spaces WHERE id = ?')
      .get(spaceId) as unknown as SpaceRow | undefined
  }
}
