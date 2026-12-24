/**
 * Pure, browser-safe helpers and wire types for Studio QuickSwitch search.
 * Kept free of import.meta.env so Node unit tests can import it directly.
 */

export type StudioSearchSource = 'demo' | 'real' | 'opencode-go'
export type StudioSearchItemType =
  | 'conversation'
  | 'project'
  | 'target'
  | 'skill'
  | 'automation'
  | 'workflow'
  | 'workflow-run'
  | 'space'

export interface StudioSearchItem {
  type: StudioSearchItemType
  id: string
  name: string
  detail: string
  status: string
  typeLabel: string
  updatedAt?: string | null
  code?: string
  summary?: string
  summaryId?: string | null
  projectCode?: string | null
  projectId?: string | null
  spaceId?: string | null
  branch?: string
  targetKind?: string
  targetKey?: string
  version?: number
  source?: StudioSearchSource
  sourceLabel?: string
  enabled?: boolean
  harness?: string | null
  modelId?: string | null
  modelName?: string | null
  origin?: 'target' | 'profile' | 'model'
  key?: string
  description?: string
  scope?: 'global' | 'project' | 'target'
  scopeLabel?: string
  schedule?: string
  scheduleLabel?: string
  atTime?: string
  weekday?: number | null
  timeZone?: string
  nextRunAt?: string | null
  lastRunAt?: string | null
  state?: string
  stepCount?: number
  workflowId?: string | null
  workflowName?: string | null
  conversationId?: string | null
  archivedAt?: string | null
}

export interface StudioSearchGroup {
  type: string
  label: string
  items: StudioSearchItem[]
}

export interface StudioSearchResponse {
  limit: number
  total: number
  groups: StudioSearchGroup[]
}

export const STUDIO_SEARCH_DEFAULT_LIMIT = 5
export const STUDIO_SEARCH_MAX_LIMIT = 20
export const STUDIO_SEARCH_DEBOUNCE_MS = 150

const ITEM_TYPES = new Set<string>([
  'conversation',
  'project',
  'target',
  'skill',
  'automation',
  'workflow',
  'workflow-run',
  'space',
])

export function buildStudioSearchPath(q: string, limit = STUDIO_SEARCH_DEFAULT_LIMIT): string {
  const params = new URLSearchParams()
  params.set('q', q.trim())
  params.set('limit', String(Math.max(1, Math.min(Math.trunc(limit) || STUDIO_SEARCH_DEFAULT_LIMIT, STUDIO_SEARCH_MAX_LIMIT))))
  return `/studio/search?${params.toString()}`
}

export function studioSearchDedupeKey(item: StudioSearchItem): string {
  switch (item.type) {
    case 'conversation':
      return `conversation:${item.id}`
    case 'project':
      return `project:${item.id}`
    case 'target':
      return `target:${item.targetKind ?? 'model'}:${item.id}`
    case 'skill':
      return `skill:${item.id}`
    case 'automation':
      return `automation:${item.id}`
    case 'workflow':
      return `workflow:${item.id}`
    case 'workflow-run':
      return `workflow-run:${item.id}`
    case 'space':
      return `space:${item.id}`
  }
}

/** QuickSwitch group headings shared with the existing local result buckets. */
export function studioSearchGroupName(item: StudioSearchItem): string {
  switch (item.type) {
    case 'conversation':
      return '最近会话'
    case 'project':
      return '项目'
    case 'target':
      return item.targetKind === 'agent' || item.targetKind === 'bot'
        ? '智能体与 Bots'
        : '模型与引擎'
    case 'skill':
      return '技能'
    case 'workflow':
    case 'workflow-run':
      return '编排'
    case 'automation':
      return '自动化'
    case 'space':
      return '协作空间'
  }
}

export function studioSearchTargetSection(targetKind: string | undefined): string {
  if (targetKind === 'agent') return 'agents'
  if (targetKind === 'bot') return 'bots'
  return 'models'
}

export function studioSearchAliases(item: StudioSearchItem): string[] {
  const aliases: string[] = [item.id, item.typeLabel, item.status]
  if (item.type === 'conversation') {
    if (item.code) aliases.push(item.code)
    if (item.projectCode) aliases.push(item.projectCode)
    if (item.summary) aliases.push(item.summary)
    aliases.push(item.type)
  } else if (item.type === 'project') {
    if (item.code) aliases.push(item.code)
    if (item.branch) aliases.push(item.branch)
    aliases.push('repo project')
  } else if (item.type === 'target') {
    if (item.targetKind) aliases.push(item.targetKind, item.targetKind === 'team' ? 'Team 协作' : item.targetKind)
    if (item.targetKey) aliases.push(item.targetKey)
    if (item.origin === 'profile') aliases.push('profile 档案 角色')
    if (item.origin === 'model') aliases.push('model 模型')
    if (item.source) aliases.push(item.source)
    if (item.sourceLabel) aliases.push(item.sourceLabel)
    if (item.source === 'opencode-go') aliases.push('opencode go')
    if (item.harness) aliases.push(item.harness)
    if (item.modelId) aliases.push(item.modelId)
    if (item.modelName) aliases.push(item.modelName)
  } else if (item.type === 'skill') {
    if (item.key) aliases.push(item.key)
    if (item.scopeLabel) aliases.push(item.scopeLabel)
    aliases.push(item.enabled === false ? '停用 禁用 disabled' : '启用 enabled')
  } else if (item.type === 'automation') {
    if (item.schedule) aliases.push(item.schedule)
    if (item.scheduleLabel) aliases.push(item.scheduleLabel)
    if (item.timeZone) aliases.push(item.timeZone)
  } else if (item.type === 'workflow') {
    if (item.state) aliases.push(item.state)
    aliases.push('workflow orchestration 工作流')
  } else if (item.type === 'workflow-run') {
    if (item.workflowId) aliases.push(item.workflowId)
    if (item.workflowName) aliases.push(item.workflowName)
    if (item.conversationId) aliases.push(item.conversationId)
    if (item.state) aliases.push(item.state)
    aliases.push('run 运行 workflow')
  } else if (item.type === 'space') {
    aliases.push('space 协作空间')
  }
  return aliases.filter((value) => typeof value === 'string' && value.trim().length > 0)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isStudioSearchItem(value: unknown): value is StudioSearchItem {
  if (!isRecord(value)) return false
  return (
    typeof value.type === 'string' &&
    ITEM_TYPES.has(value.type) &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.name === 'string' &&
    typeof value.detail === 'string' &&
    typeof value.status === 'string' &&
    typeof value.typeLabel === 'string'
  )
}

export function isStudioSearchResponse(value: unknown): value is StudioSearchResponse {
  if (!isRecord(value)) return false
  if (typeof value.limit !== 'number' || typeof value.total !== 'number') return false
  if (!Array.isArray(value.groups)) return false
  return value.groups.every(
    (group) =>
      isRecord(group) &&
      typeof group.type === 'string' &&
      typeof group.label === 'string' &&
      Array.isArray(group.items) &&
      group.items.every(isStudioSearchItem),
  )
}
