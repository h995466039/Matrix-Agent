import { useMemo, useState } from 'react'
import type { Mission, Space } from '../types'

function readStoredMissionId(): string {
  try {
    return window.localStorage.getItem('relay.missionId') ?? ''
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
  const [selectedSpaceId, setSelectedSpaceId] = useState('')
  const [selectedMissionId, setSelectedMissionId] = useState(readStoredMissionId)

  const selectedSpace = useMemo(() => {
    const explicitlySelected = missions.find((m) => m.id === selectedMissionId)
    if (explicitlySelected && !explicitlySelected.spaceId) return undefined
    return spaces.find((s) => s.id === selectedSpaceId) ?? spaces[0]
  }, [missions, selectedMissionId, selectedSpaceId, spaces])

  const scopedMissions = useMemo(
    () =>
      selectedSpace
        ? missions.filter((m) => m.spaceId === selectedSpace.id)
        : missions,
    [missions, selectedSpace],
  )

  const selectedMission =
    scopedMissions.find((m) => m.id === selectedMissionId) ?? scopedMissions[0]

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
