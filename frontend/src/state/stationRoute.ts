import type { CockpitRequest } from '../types'

export type StationPage = 'now' | 'blueprint' | 'team' | 'deliveries' | 'missions' | 'compose'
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
  inbox?: 'all' | RequestTarget
  invalid?: boolean
}

export function readStationRoute(hash: string): StationRoute | undefined {
  const [path, ...search] = hash.slice(2).split('?')
  if (!hash.startsWith('#/') || !['now', 'blueprint', 'team', 'deliveries', 'missions', 'compose'].includes(path)) return
  const values = new URLSearchParams(search.join('?'))
  const route: StationRoute = { page: path as StationPage }
  const invalid: StationRoute = { page: route.page, invalid: true }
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
  if (route.project && (!route.run || !route.mission || route.page !== 'missions')) return invalid
  if (route.run && route.page !== 'now' && !route.project) return invalid
  const pinned = route.briefRevision || route.proposalRevision || route.package
  if (pinned && (!route.brief || route.brief === 'new')) return invalid
  if (route.brief && (!route.space || route.page !== 'blueprint')) return invalid
  if (route.deliveryRevision && (!route.mission || route.page !== 'deliveries')) return invalid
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
  for (const key of ['space', 'mission', 'agent', 'project', 'run', 'attempt', 'brief', 'briefRevision', 'proposalRevision', 'package', 'deliveryRevision'] as const) {
    if (route[key]) values.set(key, String(route[key]))
  }
  if (route.inbox === 'all') values.set('inbox', 'all')
  else if (route.inbox) {
    values.set('inbox', route.inbox.kind)
    values.set('request', route.inbox.id)
  }
  return `#/${route.page}${values.size ? `?${values}` : ''}`
}
