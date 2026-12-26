import type {
  ConversationProjection,
  Project,
  Space,
  StudioTarget,
  WorkConversationListItem,
} from '../../types'
import { isDraftKey, type DraftState } from '../types'
import { cleanTitle } from '../titleText'

export { cleanTitle }

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false
  const platform = navigator.platform || navigator.userAgent || ''
  return /Mac|iPhone|iPad|iPod/i.test(platform)
}

/** Shortcut label matching the prototype ("Ctrl K" / "⌘K"). */
export function modLabel(key: string): string {
  return isMacPlatform() ? `⌘${key}` : `Ctrl ${key}`
}

export function firstLine(text: string | null | undefined): string {
  const raw = text ?? ''
  const line = raw
    .split('\n')
    .map((part) => part.trim())
    .find(Boolean)
  return line ?? ''
}

export function conversationTitle(
  id: string,
  projections: Record<string, ConversationProjection>,
  conversations: WorkConversationListItem[],
): string {
  const live = projections[id]?.conversation.title?.trim()
  if (live) return cleanTitle(live) || live
  const listed = conversations.find((item) => item.conversation.id === id)?.conversation.title?.trim()
  return listed ? cleanTitle(listed) || listed : '新会话'
}

export function draftTitle(draft: DraftState | null | undefined): string {
  return cleanTitle(draft?.body) || '新会话'
}

export function tabTitle(
  key: string,
  projections: Record<string, ConversationProjection>,
  conversations: WorkConversationListItem[],
  drafts: Record<string, DraftState>,
): string {
  if (isDraftKey(key)) return draftTitle(drafts[key])
  return conversationTitle(key, projections, conversations)
}

export function targetKindLabel(kind: StudioTarget['kind']): string {
  switch (kind) {
    case 'model':
      return '模型'
    case 'engine':
      return '引擎'
    case 'agent':
      return 'Agent'
    case 'bot':
      return 'Bot'
    case 'team':
      return 'Team'
    default:
      return kind
  }
}

export interface ScopeInfo {
  title: string
  spaceName: string | null
  projectIds: string[]
  projectNames: string[]
}

export function resolveScope(input: {
  activeTab: string | null
  projections: Record<string, ConversationProjection>
  drafts: Record<string, DraftState>
  conversations: WorkConversationListItem[]
  projects: Project[]
  spaces: Space[]
  activeProjectFilter: string | null
}): ScopeInfo {
  const { activeTab, projections, drafts, conversations, projects, spaces, activeProjectFilter } = input
  const projection = activeTab && !isDraftKey(activeTab) ? projections[activeTab] ?? null : null
  const draft = activeTab && isDraftKey(activeTab) ? drafts[activeTab] ?? null : null
  const listItem = activeTab && !isDraftKey(activeTab)
    ? conversations.find((item) => item.conversation.id === activeTab)
    : undefined
  const conversation = projection?.conversation ?? listItem?.conversation ?? null
  const space = conversation?.spaceId ? spaces.find((item) => item.id === conversation.spaceId) ?? null : null

  const ids: string[] = []
  const push = (id: string | null | undefined) => {
    if (id && !ids.includes(id)) ids.push(id)
  }
  if (projection) {
    push(conversation?.primaryProjectId)
    projection.members.forEach((member) => push(member.projectId))
    projection.bindings.forEach((binding) => push(binding.projectId))
    projection.attempts.forEach((attempt) => push(attempt.projectId))
  } else if (draft) {
    draft.projectIds.forEach((id) => push(id))
  } else if (conversation) {
    push(conversation.primaryProjectId)
  }

  const filterProject = activeProjectFilter
    ? projects.find((project) => project.code === activeProjectFilter) ?? null
    : null
  if (!ids.length && filterProject) push(filterProject.id)

  const projectNames = ids
    .map((id) => {
      const project = projects.find((item) => item.id === id)
      return project ? project.name || project.code : null
    })
    .filter((name): name is string => Boolean(name))

  return {
    title: space?.name || projectNames.join(' × ') || filterProject?.name || '项目',
    spaceName: space?.name ?? null,
    projectIds: ids,
    projectNames,
  }
}
