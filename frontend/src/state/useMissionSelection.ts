import { useMemo, useState } from 'react'
import type { Mission, Space } from '../types'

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

/**
 * Selection domain: which space and mission are open, plus the derivations the
 * sidebar/canvas need. Kept together so App never recomputes them by hand.
 */
export function useMissionSelection({ missions, spaces }: MissionSelectionOptions) {
  const [selectedSpaceId, setSelectedSpaceId] = useState(() => readNavigation('relay.spaceId'))
  const [selectedMissionId, setSelectedMissionId] = useState(() => readNavigation('relay.missionId'))

  const selectedMission = missions.find(mission => mission.id === selectedMissionId)
  const spaceId = selectedMissionId ? selectedMission?.spaceId : selectedSpaceId
  const selectedSpace = spaces.find(space => space.id === spaceId)

  const scopedMissions = useMemo(
    () =>
      selectedSpace
        ? missions.filter((m) => m.spaceId === selectedSpace.id)
        : missions,
    [missions, selectedSpace],
  )

  return {
    selectedSpaceId,
    setSelectedSpaceId,
    selectedMissionId,
    setSelectedMissionId,
    selectedSpace,
    scopedMissions,
    selectedMission,
  }
}
