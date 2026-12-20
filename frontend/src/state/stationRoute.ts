import type { CockpitRequest } from '../types'

export type StationPage = 'now' | 'blueprint' | 'team' | 'deliveries' | 'missions' | 'compose' | 'coordinator' | 'conversations'
export type ManagedView = 'chat' | 'site' | 'delivery'
export type ConversationView = 'team' | 'delivery' | 'activity'
export type ConversationSurface = 'conversation' | 'collaboration'
export type ConversationLens = 'star' | 'swarm' | 'list'
export type RequestTarget = Pick<CockpitRequest, 'kind' | 'id'>
export interface StationRoute {
  page: StationPage
  mission?: string
  space?: string
  agent?: string
  project?: string
  run?: string
  attempt?: number
  brief?: string
  briefRevision?: number
  proposalRevision?: number
  package?: string
  deliveryRevision?: string
  view?: ManagedView
  conversation?: string
  conversationView?: ConversationView
  collabSurface?: ConversationSurface
  collabLens?: ConversationLens
  collabNode?: string
  conversationAt?: string
  inbox?: 'all' | RequestTarget
  invalid?: boolean
}

export function readStationRoute(hash: string): StationRoute | undefined {
  if (!hash || hash === '#' || hash === '#/') return { page: 'conversations' }
  const [rawPath, ...search] = hash.slice(2).split('?')
  if (!hash.startsWith('#/')) return
  let path = rawPath
  let conversation: string | undefined
  if (rawPath === 'conversations') {
    path = 'conversations'
  } else if (rawPath.startsWith('conversations/')) {
    const encoded = rawPath.slice('conversations/'.length)
    if (!encoded || encoded.includes('/') || encoded.length > 128) return { page: 'conversations', invalid: true }
    try {
      conversation = decodeURIComponent(encoded)
    } catch {
      return { page: 'conversations', invalid: true }
    }
    if (!conversation || conversation.length > 128) return { page: 'conversations', invalid: true }
    path = 'conversations'
  }
  if (!['now', 'blueprint', 'team', 'deliveries', 'missions', 'compose', 'coordinator', 'conversations'].includes(path)) return
  const values = new URLSearchParams(search.join('?'))
  const route: StationRoute = { page: path as StationPage }
  const invalid: StationRoute = { page: route.page, invalid: true }
  if (conversation) route.conversation = conversation
  if (route.page === 'conversations') {
    if (values.has('view')) {
      const views = values.getAll('view')
      if (views.length !== 1 || !['team', 'delivery', 'activity'].includes(views[0]!) || !route.conversation) return invalid
      route.conversationView = views[0] as ConversationView
    }
    if (values.has('surface')) {
      const surfaces = values.getAll('surface')
      if (surfaces.length !== 1 || !['conversation', 'collaboration'].includes(surfaces[0]!) || !route.conversation) return invalid
      route.collabSurface = surfaces[0] as ConversationSurface
    }
    if (values.has('lens')) {
      const lenses = values.getAll('lens')
      if (lenses.length !== 1 || !['star', 'swarm', 'list'].includes(lenses[0]!) || !route.conversation) return invalid
      route.collabLens = lenses[0] as ConversationLens
    }
    if (values.has('node')) {
      const nodes = values.getAll('node')
      if (nodes.length !== 1 || !nodes[0]!.trim() || nodes[0]!.length > 128 || !route.conversation) return invalid
      route.collabNode = nodes[0]!.trim()
    }
    if (values.has('at')) {
      const entries = values.getAll('at')
      if (entries.length !== 1 || !entries[0]!.trim() || entries[0]!.length > 128 || !route.conversation) return invalid
      route.conversationAt = entries[0]!.trim()
    }
    if (route.conversationView && (route.collabSurface || route.collabLens || route.collabNode || route.conversationAt)) return invalid
    if (route.collabSurface === 'conversation' && (route.collabLens || route.collabNode)) return invalid
    if ((route.collabLens || route.collabNode) && route.collabSurface !== 'collaboration') return invalid
    return route
  }
  for (const key of ['mission', 'space', 'agent', 'project', 'run', 'brief', 'package', 'deliveryRevision'] as const) {
    if (!values.has(key)) continue
    const entries = values.getAll(key)
    if (entries.length !== 1 || !entries[0].trim() || entries[0].length > 128) return invalid
    route[key] = entries[0]
  }
  for (const key of ['attempt', 'briefRevision', 'proposalRevision'] as const) {
    if (!values.has(key)) continue
    const entries = values.getAll(key)
    if (entries.length !== 1 || !/^[1-9]\d*$/.test(entries[0]) || !Number.isSafeInteger(Number(entries[0]))) return invalid
    route[key] = Number(entries[0])
  }
  if (Boolean(route.run) !== Boolean(route.attempt)) return invalid
  if (route.page === 'coordinator' && (!route.space || route.mission || route.agent)) return invalid
  if (route.project && (!route.run || !route.mission || route.page !== 'missions')) return invalid
  if (route.run && route.page !== 'now' && !route.project) return invalid
  const pinned = route.briefRevision || route.proposalRevision || route.package
  if (pinned && (!route.brief || route.brief === 'new')) return invalid
  if (route.brief && (!route.space || route.page !== 'blueprint')) return invalid
  if (route.deliveryRevision && (!route.mission || route.page !== 'deliveries')) return invalid
  if (values.has('view')) {
    const views = values.getAll('view')
    if (views.length !== 1 || !['chat', 'site', 'delivery'].includes(views[0]!) ||
        !route.mission || route.page !== 'missions') return invalid
    route.view = views[0] as ManagedView
  }
  if (values.has('inbox') || values.has('request')) {
    const kind = values.get('inbox')
    const id = values.get('request')
    if (values.getAll('inbox').length !== 1 || values.getAll('request').length > 1) return invalid
    if (kind === 'all' && id === null) route.inbox = 'all'
    else if (id?.trim() && id.length <= 128 && (kind === 'approval' || kind === 'escalation' || kind === 'decision' || kind === 'delivery')) {
      route.inbox = { kind, id }
    } else return invalid
  }
  return route
}

export function stationHash(route: StationRoute) {
  const values = new URLSearchParams()
  if (route.page === 'conversations') {
    if (route.conversationView) values.set('view', route.conversationView)
    else {
      if (route.collabSurface) values.set('surface', route.collabSurface)
      if (route.collabLens) values.set('lens', route.collabLens)
      if (route.collabNode) values.set('node', route.collabNode)
      if (route.conversationAt) values.set('at', route.conversationAt)
    }
    const suffix = values.size ? `?${values}` : ''
    return route.conversation
      ? `#/conversations/${encodeURIComponent(route.conversation)}${suffix}`
      : `#/conversations${suffix}`
  }
  for (const key of ['space', 'mission', 'agent', 'project', 'run', 'attempt', 'brief', 'briefRevision', 'proposalRevision', 'package', 'deliveryRevision', 'view'] as const) {
    if (route[key]) values.set(key, String(route[key]))
  }
  if (route.inbox === 'all') values.set('inbox', 'all')
  else if (route.inbox) {
    values.set('inbox', route.inbox.kind)
    values.set('request', route.inbox.id)
  }
  return `#/${route.page}${values.size ? `?${values}` : ''}`
}
