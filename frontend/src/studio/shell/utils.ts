import type {
  ConversationProjection,
  Project,
  Space,
  StudioTarget,
  WorkConversationListItem,
} from '../../types'
import { isDraftKey, type DraftState } from '../types'
import { cleanTitle } from '../titleText'
import { restoredConversationTurn } from '../conversation/targetPolicy'

export { cleanTitle }

export function preserveComposerFocus(event: { preventDefault: () => void }) {
  if (document.activeElement?.matches('.conv-compose textarea')) event.preventDefault()
}

// Native dialog.close() restores focus, but WebView can reset a textarea caret to zero.
export function rememberTextSelection() {
  const field = document.activeElement
  if (!(field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement)) return
  const { selectionStart, selectionEnd, selectionDirection, value } = field
  if (selectionStart === null || selectionEnd === null) return
  return () => {
    if (field === document.activeElement && field.value === value) {
      field.setSelectionRange(selectionStart, selectionEnd, selectionDirection ?? 'none')
    }
  }
}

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

export function draftTitle(key: string, draft: DraftState | undefined, tabs: string[]): string {
  const summary = cleanTitle(draft?.body)
  if (summary) return summary
  const index = tabs.filter(isDraftKey).indexOf(key)
  return index > 0 ? `新会话 ${index + 1}` : '新会话'
}

export function tabTitle(
  key: string,
  projections: Record<string, ConversationProjection>,
  conversations: WorkConversationListItem[],
  drafts: Record<string, DraftState>,
  tabs: string[],
): string {
  if (isDraftKey(key)) return draftTitle(key, drafts[key], tabs)
  return conversationTitle(key, projections, conversations)
}

export function targetSummary(target: StudioTarget): string {
  if (target.kind === 'model' && target.bio?.includes('fixture 适配器')) {
    return target.defaultModelId === 'mdl-vision' ? '本地演示，可发送文字和图片' : '本地演示，可发送文字'
  }
  return target.bio ?? ''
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

export function resolveScopeProjectIds(input: {
  activeTab: string | null
  draft: DraftState | null
  projection: ConversationProjection | null
  primaryProjectId?: string | null
}): string[] {
  const { activeTab, draft, projection, primaryProjectId } = input
  const ids: string[] = []
  const push = (id: string | null | undefined) => {
    if (id && !ids.includes(id)) ids.push(id)
  }
  const restored = !draft && projection ? restoredConversationTurn(projection) : null
  if (draft && (isDraftKey(activeTab ?? '') || draft.projectScopeKnown !== false)) {
    draft.projectIds.forEach(push)
  } else if (restored?.projectScopeKnown) {
    restored.projectIds.forEach(push)
  } else if (projection) {
    projection.members.forEach((member) => push(member.projectId))
  } else if (primaryProjectId) {
    push(primaryProjectId)
  }
  return ids
}

export function resolveScope(input: {
  activeTab: string | null
  projections: Record<string, ConversationProjection>
  drafts: Record<string, DraftState>
  conversations: WorkConversationListItem[]
  projects: Project[]
  spaces: Space[]
}): ScopeInfo {
  const { activeTab, projections, drafts, conversations, projects, spaces } = input
  const projection = activeTab && !isDraftKey(activeTab) ? projections[activeTab] ?? null : null
  const draft = activeTab ? drafts[activeTab] : null
  const listItem = activeTab && !isDraftKey(activeTab)
    ? conversations.find((item) => item.conversation.id === activeTab)
    : undefined
  const conversation = projection?.conversation ?? listItem?.conversation ?? null
  const space = conversation?.spaceId ? spaces.find((item) => item.id === conversation.spaceId) ?? null : null
  const ids = resolveScopeProjectIds({
    activeTab,
    draft,
    projection,
    primaryProjectId: conversation?.primaryProjectId,
  })

  const projectNames = ids
    .map((id) => {
      const project = projects.find((item) => item.id === id)
      return project ? project.name || project.code : null
    })
    .filter((name): name is string => Boolean(name))

  return {
    title: projectNames.join(' × ') || space?.name || '项目',
    spaceName: space?.name ?? null,
    projectIds: ids,
    projectNames,
  }
}
