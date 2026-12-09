import type { Route } from './types'

export type NavGroupId = 'workspace' | 'decisions' | 'platform'

export interface NavGroup {
  id: NavGroupId
  defaultRoute: Route
  routes: Route[]
}

// Primary navigation is intentionally small: the five day-to-day mission
// surfaces live inside one workspace, approvals and the inbox share one action
// centre, and repository/engine configuration share one settings surface.
export const navGroups: NavGroup[] = [
  {
    id: 'workspace',
    defaultRoute: 'overview',
    routes: ['overview', 'spaces', 'missions', 'collaboration', 'agents', 'runs', 'artifacts'],
  },
  {
    id: 'decisions',
    defaultRoute: 'approvals',
    routes: ['approvals', 'inbox'],
  },
  {
    id: 'platform',
    defaultRoute: 'settings',
    routes: ['settings', 'projects'],
  },
]

export function navGroupForRoute(route: Route): NavGroup {
  return (
    navGroups.find((group) => group.routes.includes(route)) ?? navGroups[0]
  )
}
