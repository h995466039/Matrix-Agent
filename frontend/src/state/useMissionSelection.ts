import { useCallback, useEffect, useState } from 'react'
import type { Mission, Space } from '../types'
import { readStationRoute, stationHash, type StationRoute } from './stationRoute'

export function readNavigation(key: 'relay.page' | 'relay.missionId' | 'relay.spaceId'): string {
  try {
    return window.sessionStorage.getItem(key) ?? (key === 'relay.spaceId' ? '' : window.localStorage.getItem(key) ?? '')
  } catch {
    return ''
  }
}

interface MissionSelectionOptions {
  missions: Mission[]
  spaces: Space[]
}

function initialRoute(): StationRoute {
  const link = readStationRoute(location.hash)
  if (link) return link
  if (readNavigation('relay.page') !== 'task') return { page: 'now' }
  const mission = readNavigation('relay.missionId')
  return { page: mission ? 'missions' : 'compose', mission, space: readNavigation('relay.spaceId') }
}

export function useMissionSelection({ missions, spaces }: MissionSelectionOptions) {
  const [route, setRoute] = useState(initialRoute)
  useEffect(() => {
    const restore = () => setRoute(readStationRoute(location.hash) ?? { page: 'now' })
    window.addEventListener('hashchange', restore)
    return () => window.removeEventListener('hashchange', restore)
  }, [])
  const go = useCallback((next: StationRoute, replace = false) => {
    const hash = stationHash(next)
    if (hash !== location.hash) {
      if (replace) history.replaceState(next.inbox ? history.state : null, '', hash)
      else {
        if (!location.hash) history.replaceState(null, '', stationHash(initialRoute()))
        history.pushState(next.inbox ? { relayInbox: true } : null, '', hash)
      }
    }
    setRoute(next)
  }, [])
  const closeInbox = () => {
    if (history.state?.relayInbox) history.back()
    else go({ ...route, inbox: undefined }, true)
  }
  const selectedMission = missions.find(item => item.id === route.mission)
  const selectedSpace = spaces.find(item => item.id === (selectedMission?.spaceId ?? route.space))
  return { route, go, closeInbox, selectedMission, selectedSpace }
}
