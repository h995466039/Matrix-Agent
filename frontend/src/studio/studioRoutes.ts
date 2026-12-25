import type { StudioPage } from './types'

/**
 * Pure hash-route helpers for the Studio shell. Kept free of React/DOM so the
 * route contract can be unit-tested with `node --test` and reused by the store.
 */
export interface StudioRouteInfo {
  /** False when the hash is not a recognized Studio route (leave page alone). */
  known: boolean
  page: StudioPage
  hash: string
  workspaceId: string | null
  sessionId: string | null
  runId: string | null
  conversationId: string | null
  settingsSection: string | null
}

export interface StudioHashParams {
  workspaceId?: string | null
  sessionId?: string | null
  runId?: string | null
  conversationId?: string | null
  settingsSection?: string | null
}

const LEGACY_PAGES: readonly StudioPage[] = [
  'spaces',
  'orchestration',
  'automations',
  'library',
  'settings',
]

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

function baseRoute(hash: string, page: StudioPage, known: boolean): StudioRouteInfo {
  return {
    known,
    page,
    hash,
    workspaceId: null,
    sessionId: null,
    runId: null,
    conversationId: null,
    settingsSection: null,
  }
}

/**
 * Parse a location hash such as `#/fleet`, `#/workspaces/SPC-1`,
 * `#/agents/sessions/AGS-1`, `#/collab/RUN-1` as well as the legacy pages and
 * conversation deep links. Unknown hashes are reported as `known: false`.
 */
export function parseStudioHash(rawHash: string | null | undefined): StudioRouteInfo {
  const hash = (rawHash ?? '').trim()
  if (!hash || hash === '#' || hash === '#/') {
    return baseRoute(hash, 'conversation', true)
  }
  const withoutHash = hash.startsWith('#') ? hash.slice(1) : hash
  const [rawPath, ...queryParts] = withoutHash.split('?')
  const query = queryParts.join('?')
  const segments = rawPath
    .split('/')
    .filter(Boolean)
    .map(safeDecode)
  if (segments.length === 0) {
    return baseRoute(hash, 'conversation', true)
  }
  const head = segments[0]!
  const second = segments[1] ?? null

  if (head === 'conversations') {
    return {
      ...baseRoute(hash, 'conversation', true),
      conversationId: second,
    }
  }

  if (head === 'fleet') {
    return baseRoute(hash, 'fleet', true)
  }

  if (head === 'workspaces') {
    return {
      ...baseRoute(hash, 'workspaces', true),
      workspaceId: second,
    }
  }

  if (head === 'agents') {
    if (segments.length === 1) {
      return baseRoute(hash, 'agents', true)
    }
    if (second === 'sessions') {
      return {
        ...baseRoute(hash, 'agents', true),
        sessionId: segments[2] ?? null,
      }
    }
    return baseRoute(hash, 'agents', false)
  }

  if (head === 'collab') {
    return {
      ...baseRoute(hash, 'collab', true),
      runId: second,
    }
  }

  if (head === 'settings') {
    let section = 'look'
    try {
      const params = new URLSearchParams(query)
      const value = params.get('section')
      if (value && value.trim()) section = value.trim()
    } catch {
      section = 'look'
    }
    return {
      ...baseRoute(hash, 'settings', true),
      settingsSection: section,
    }
  }

  if (LEGACY_PAGES.includes(head as StudioPage) && segments.length === 1) {
    return baseRoute(hash, head as StudioPage, true)
  }

  return baseRoute(hash, 'conversation', false)
}

/** Build the canonical hash for a page and optional deep-link identifiers. */
export function studioHashFor(
  page: StudioPage,
  params: StudioHashParams = {},
): string {
  const enc = encodeURIComponent
  switch (page) {
    case 'conversation':
      return params.conversationId
        ? `#/conversations/${enc(params.conversationId)}`
        : '#/conversations'
    case 'workspaces':
      return params.workspaceId
        ? `#/workspaces/${enc(params.workspaceId)}`
        : '#/workspaces'
    case 'agents':
      return params.sessionId
        ? `#/agents/sessions/${enc(params.sessionId)}`
        : '#/agents'
    case 'collab':
      return params.runId ? `#/collab/${enc(params.runId)}` : '#/collab'
    case 'settings': {
      const section = params.settingsSection?.trim() || 'look'
      return `#/settings?section=${enc(section)}`
    }
    default:
      return `#/${page}`
  }
}

/** Whether the page should be treated as a full-page surface (not a conversation). */
export function isStudioPageSurface(page: StudioPage): boolean {
  return page !== 'conversation'
}

/** True for pages that support deep-link identifiers in the hash. */
export function isStudioDeepLinkPage(page: StudioPage): boolean {
  return page === 'workspaces' || page === 'agents' || page === 'collab'
}

export function studioPageLabel(page: StudioPage): string {
  switch (page) {
    case 'conversation':
      return '会话'
    case 'spaces':
      return '协作空间'
    case 'orchestration':
      return '编排'
    case 'automations':
      return '自动化'
    case 'library':
      return '技能库'
    case 'settings':
      return '设置'
    case 'fleet':
      return 'Fleet 舰队'
    case 'workspaces':
      return '工作区'
    case 'agents':
      return 'Agents'
    case 'collab':
      return 'Collab 协作'
    default:
      return page
  }
}
