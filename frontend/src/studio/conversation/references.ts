/**
 * Pure Composer trigger and @ file-reference helpers.
 * No runtime imports so unit tests can load this file directly.
 */

export interface ReferenceProjectLike {
  id: string
  code?: string | null
  name?: string | null
}

export interface WorkspaceReferenceHit {
  path: string
  name: string
  kind: 'file' | 'directory'
  size?: number
}

export interface ComposerTrigger {
  type: 'slash' | 'mention'
  query: string
  start: number
  end: number
}

export function projectLabelForReference(project: ReferenceProjectLike): string {
  const label = (project.code || project.name || '').trim()
  return label
}

/** Must never invent a path: only real server-returned paths become tokens. */
export function buildFileReferenceToken(
  project: ReferenceProjectLike,
  hit: Pick<WorkspaceReferenceHit, 'path'>,
): string | null {
  const label = projectLabelForReference(project)
  const rawPath = typeof hit.path === 'string' ? hit.path.trim().replace(/^\/+/, '') : ''
  if (!label || !rawPath) return null
  if (rawPath.split('/').some((segment) => !segment || segment === '.' || segment === '..')) return null
  return `@${label}/${rawPath}`
}

export function referenceInsertText(token: string): string {
  return `${token} `
}

/**
 * If the typed query starts with the project code/name (`@ORDERS/src`), search
 * that project for the remaining path. Otherwise search every project for the
 * query as-is.
 */
export function referenceQueryForProject(
  query: string,
  project: ReferenceProjectLike,
): string | null {
  const term = query.trim()
  if (!term) return null
  const labels = [project.code, project.name]
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .filter(Boolean)
  const lower = term.toLowerCase()
  for (const label of labels) {
    if (lower.startsWith(`${label.toLowerCase()}/`)) {
      const rest = term.slice(label.length + 1).trim()
      return rest || null
    }
  }
  return term
}

export function sanitizeWorkspaceReferenceHits(
  value: unknown,
  limit = 12,
): WorkspaceReferenceHit[] {
  const max = Math.max(1, limit)
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const result: WorkspaceReferenceHit[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    if (typeof record.path !== 'string' || !record.path.trim()) continue
    if (record.kind !== 'file' && record.kind !== 'directory') continue
    const itemPath = record.path.trim().replace(/^\/+/, '')
    if (!itemPath || itemPath.split('/').some((segment) => !segment || segment === '.' || segment === '..')) {
      continue
    }
    const key = `${record.kind}:${itemPath}`
    if (seen.has(key)) continue
    seen.add(key)
    const name =
      typeof record.name === 'string' && record.name.trim()
        ? record.name.trim()
        : itemPath.slice(itemPath.lastIndexOf('/') + 1)
    result.push({
      path: itemPath,
      name,
      kind: record.kind,
      ...(typeof record.size === 'number' && Number.isFinite(record.size)
        ? { size: record.size }
        : {}),
    })
    if (result.length >= max) break
  }
  return result
}

/** Shared with the Composer textarea trigger sync. */
export function detectComposerTrigger(value: string, caret: number): ComposerTrigger | null {
  const before = value.slice(0, caret)
  const match = /(^|\s)([/@])([^\s/@]*)$/.exec(before)
  if (!match) return null
  const symbol = match[2]
  const query = match[3] ?? ''
  const start = before.length - query.length - 1
  return { type: symbol === '@' ? 'mention' : 'slash', query, start, end: caret }
}
