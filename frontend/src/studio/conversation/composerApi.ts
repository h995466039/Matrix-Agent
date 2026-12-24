import { p2Api, request, type SkillItem } from '../../features/studio/p2/p2Api'
import {
  sanitizeWorkspaceReferenceHits,
  type WorkspaceReferenceHit,
} from './references'

/**
 * Composer-only runtime API calls. Uses the existing Studio HTTP helpers:
 * project-level workspace search (no conversation required) and the real
 * scoped Skills endpoints.
 */

export async function searchProjectReferenceFiles(input: {
  projectId: string
  query: string
  limit?: number
  signal?: AbortSignal
}): Promise<{ items: WorkspaceReferenceHit[]; truncated: boolean }> {
  const query = input.query.trim()
  if (!input.projectId || !query) return { items: [], truncated: false }
  const params = new URLSearchParams({
    q: query,
    limit: String(Math.max(1, Math.min(20, input.limit ?? 8))),
  })
  const data = await request<{ items?: unknown; truncated?: boolean }>(
    `/studio/projects/${encodeURIComponent(input.projectId)}/workspace/search?${params.toString()}`,
    input.signal ? { signal: input.signal } : undefined,
  )
  return {
    items: sanitizeWorkspaceReferenceHits(data.items, input.limit ?? 8),
    truncated: data.truncated === true,
  }
}

export interface SkillScopeInput {
  conversationId: string | null
  projectIds: string[]
  targetKey?: string | null
}

function scopeQuery(scope: SkillScopeInput, withConversation: boolean): string {
  const params = new URLSearchParams()
  if (withConversation && scope.conversationId) params.set('conversationId', scope.conversationId)
  if (scope.projectIds.length) params.set('projectIds', scope.projectIds.join(','))
  if (scope.targetKey) params.set('target', scope.targetKey)
  const text = params.toString()
  return text ? `?${text}` : ''
}

export async function listComposerSkills(scope: SkillScopeInput): Promise<SkillItem[]> {
  // Same /studio/skills endpoint as p2Api.listSkills, with optional projectIds
  // and target scope included so project/target-scoped skills resolve truthfully.
  if (scope.conversationId) {
    const scoped = await request<{ items?: SkillItem[]; nextCursor?: string | null }>(
      `/studio/skills${scopeQuery(scope, true)}`,
    )
    return Array.isArray(scoped.items) ? scoped.items : []
  }
  const result = await request<{ items?: SkillItem[] }>(
    `/studio/skills${scopeQuery(scope, false)}`,
  )
  return Array.isArray(result.items) ? result.items : []
}

export async function listComposerSkillsWithP2(conversationId: string): Promise<SkillItem[]> {
  const result = await p2Api.listSkills(conversationId)
  return Array.isArray(result.items) ? result.items : []
}

export async function getComposerSkillDetail(
  skillId: string,
  scope: SkillScopeInput,
): Promise<SkillItem> {
  const result = await request<{ item: SkillItem }>(
    `/studio/skills/${encodeURIComponent(skillId)}${scopeQuery(scope, true)}`,
  )
  return result.item
}
