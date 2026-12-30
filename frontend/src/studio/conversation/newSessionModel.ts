/**
 * Pure, browser-safe helpers for the fresh NewSession surface.
 * Kept dependency-free so Node unit tests can import this module directly.
 */

export interface RecentConversationEntry {
  id: string
  title: string
  code: string
  projectCode: string
  projectName: string
  branch: string
  updatedAt: string
  state: string
  paused: boolean
}

export interface SelectedProjectInfo {
  id: string
  code: string
  name: string
  branch: string
}

export interface StarterPrompt {
  id: 'inspect-changes' | 'map-entry-points' | 'plan-tests'
  text: string
}

export const RECENT_CONVERSATION_LIMIT = 4

const HIDDEN_CONVERSATION_STATES = new Set(['archived', 'canceled', 'cancelled'])

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

interface CatalogProject {
  id: string
  code: string
  name: string
  branch: string
}

function readProjectCatalog(projects: unknown): CatalogProject[] {
  if (!Array.isArray(projects)) return []
  const result: CatalogProject[] = []
  for (const value of projects) {
    const record = recordOf(value)
    if (!record) continue
    const id = textOf(record.id)
    const code = textOf(record.code)
    if (!id && !code) continue
    result.push({
      id,
      code,
      name: textOf(record.name),
      branch: textOf(record.branch),
    })
  }
  return result
}

function timestampOf(value: string): number {
  if (!value) return Number.NEGATIVE_INFINITY
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY
}

function isHiddenConversation(conversation: Record<string, unknown>): boolean {
  const state = textOf(conversation.state).toLowerCase()
  if (HIDDEN_CONVERSATION_STATES.has(state)) return true
  if (textOf(conversation.archivedAt)) return true
  if (textOf(conversation.canceledAt)) return true
  return false
}

/**
 * Resolve up to 4 most recent real (non-draft, non-canceled/archived)
 * conversations, newest first. Always returns fresh sanitized entries.
 */
export function selectRecentConversations(
  conversations: unknown,
  projects: unknown,
  limit: number = RECENT_CONVERSATION_LIMIT,
): RecentConversationEntry[] {
  const max =
    typeof limit === 'number' && Number.isFinite(limit)
      ? Math.max(0, Math.floor(limit))
      : RECENT_CONVERSATION_LIMIT
  if (max === 0 || !Array.isArray(conversations)) return []

  const catalog = readProjectCatalog(projects)
  const projectsById = new Map<string, CatalogProject>()
  const projectsByCode = new Map<string, CatalogProject>()
  for (const project of catalog) {
    if (project.id && !projectsById.has(project.id)) projectsById.set(project.id, project)
    if (project.code && !projectsByCode.has(project.code)) projectsByCode.set(project.code, project)
  }

  interface Candidate {
    entry: RecentConversationEntry
    time: number
    order: number
  }

  const byId = new Map<string, Candidate>()
  conversations.forEach((rawItem, order) => {
    const item = recordOf(rawItem)
    const conversation = recordOf(item?.conversation)
    if (!item || !conversation) return

    const id = textOf(conversation.id)
    if (!id || id.startsWith('draft:')) return
    if (isHiddenConversation(conversation)) return

    const studio = recordOf(item.studio)
    const studioCodes = Array.isArray(studio?.projectCodes)
      ? studio.projectCodes.map(textOf).filter(Boolean)
      : []
    const primaryProjectId = textOf(item.primaryProjectId) || textOf(conversation.primaryProjectId)
    const primaryProjectCode = textOf(item.primaryProjectCode)

    let project: CatalogProject | null = null
    if (primaryProjectId) project = projectsById.get(primaryProjectId) ?? null
    if (!project && primaryProjectCode) project = projectsByCode.get(primaryProjectCode) ?? null
    if (!project && studioCodes[0]) project = projectsByCode.get(studioCodes[0]) ?? null

    const state = textOf(conversation.state).toLowerCase()
    const updatedAt = textOf(conversation.updatedAt)
    const entry: RecentConversationEntry = {
      id,
      title: textOf(conversation.title) || '未命名会话',
      code: textOf(conversation.code),
      projectCode: project?.code || primaryProjectCode || studioCodes[0] || '',
      projectName: project?.name || '',
      branch: project?.branch || '',
      updatedAt,
      state,
      paused: state === 'paused',
    }
    const candidate: Candidate = { entry, time: timestampOf(updatedAt), order }
    const existing = byId.get(id)
    if (!existing || candidate.time > existing.time) byId.set(id, candidate)
  })

  return Array.from(byId.values())
    .toSorted((left, right) => {
      if (left.time === right.time) return left.order - right.order
      if (left.time === Number.NEGATIVE_INFINITY) return 1
      if (right.time === Number.NEGATIVE_INFINITY) return -1
      return right.time - left.time
    })
    .slice(0, max)
    .map((candidate) => candidate.entry)
}

/** Resolve the draft's selected project ids in order, deduped and sanitized. */
export function resolveSelectedProjects(
  projectIds: unknown,
  projects: unknown,
): SelectedProjectInfo[] {
  if (!Array.isArray(projectIds) || projectIds.length === 0) return []
  const catalog = readProjectCatalog(projects)
  const byId = new Map<string, CatalogProject>()
  for (const project of catalog) {
    if (project.id && !byId.has(project.id)) byId.set(project.id, project)
  }
  const seen = new Set<string>()
  const result: SelectedProjectInfo[] = []
  for (const rawId of projectIds) {
    const id = textOf(rawId)
    if (!id || seen.has(id)) continue
    seen.add(id)
    const project = byId.get(id)
    if (!project) continue
    result.push({
      id: project.id,
      code: project.code,
      name: project.name,
      branch: project.branch,
    })
  }
  return result
}

/** Tailor prompts to the full scope, including conversations without a repository. */
export function buildStarterPrompts(selectedProjects: unknown): StarterPrompt[] {
  const labels: string[] = []
  if (Array.isArray(selectedProjects)) {
    for (const value of selectedProjects) {
      const record = recordOf(value)
      if (!record) continue
      const label = textOf(record.code) || textOf(record.name)
      if (label) labels.push(label)
    }
  }

  if (labels.length >= 2) {
    const count = labels.length
    return [
      { id: 'inspect-changes', text: `检查 ${count} 个项目的当前改动和风险` },
      { id: 'map-entry-points', text: `梳理 ${count} 个项目的调用关系与入口` },
      { id: 'plan-tests', text: `为 ${count} 个项目制定联调与验收计划` },
    ]
  }

  const target = labels[0] ?? ''
  if (target) {
    return [
      { id: 'inspect-changes', text: `检查 ${target} 当前改动和风险` },
      { id: 'map-entry-points', text: `梳理 ${target} 的结构与关键入口` },
      { id: 'plan-tests', text: `为 ${target} 制定实施与验收计划` },
    ]
  }

  return [
    { id: 'inspect-changes', text: '分析报错和排查步骤' },
    { id: 'map-entry-points', text: '解释一段代码' },
    { id: 'plan-tests', text: '拆解需求并安排实施步骤' },
  ]
}
