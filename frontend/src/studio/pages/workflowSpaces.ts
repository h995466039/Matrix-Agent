import { useEffect, useState } from 'react'
import {
  listLegacySpaces,
  listStudioSpacesP1,
  type P1LegacySpace,
  type P1StudioSpace,
  type P1WorkflowPlanBody,
} from '../../features/studio/p1/p1Api'
import { useStudioStore } from '../store'
import { errorText } from '../types'

export interface PlanSpace {
  id: string
  version?: number
  projectIds: string[]
}

interface SpaceOption extends PlanSpace {
  name: string
  label: string
  conflict?: boolean
}

// A trip to space management only transfers a draft. Execution always needs a new choice.
export interface WorkflowDraft {
  goal: string
  scopeMode: P1WorkflowPlanBody['scope']['mode']
  selectedProjectIds: string[]
  space?: PlanSpace
  workersMode?: P1WorkflowPlanBody['workers']['mode']
  workerTargetKey?: string
  approval?: P1WorkflowPlanBody['approval']
}

export function studioPlanSpace(space: P1StudioSpace): PlanSpace {
  return { id: space.id, version: space.version, projectIds: space.members.map((m) => m.projectId) }
}

export function samePlanSpace(saved: PlanSpace, live: PlanSpace): boolean {
  return saved.id === live.id && saved.version === live.version &&
    saved.projectIds.length === live.projectIds.length &&
    saved.projectIds.every((id) => live.projectIds.includes(id))
}

function directory(studio: P1StudioSpace[], legacy: P1LegacySpace[]): SpaceOption[] {
  const byId = new Map<string, SpaceOption>()
  for (const item of studio) {
    if (item.archivedAt) continue
    const space = studioPlanSpace(item)
    const trees = item.members.filter((m) => m.treeMode === 'space').length
    const checkout = trees ? `独立树 ${trees}/${space.projectIds.length}` : '主工作树'
    byId.set(item.id, {
      ...space,
      name: item.name,
      label: `${item.name} · v${item.version} · ${checkout}`,
    })
  }
  for (const item of legacy) {
    const other = byId.get(item.id)
    if (other) {
      other.conflict = true
      other.label += ' · ID 冲突'
      continue
    }
    const name = item.name || item.id
    byId.set(item.id, { id: item.id, name, projectIds: item.projectIds ?? [], label: `${name} · 旧版` })
  }
  const options = [...byId.values()]
  const labels = new Set<string>()
  const repeated = new Set<string>()
  for (const option of options) {
    if (labels.has(option.label)) repeated.add(option.label)
    labels.add(option.label)
  }
  for (const option of options) {
    if (repeated.has(option.label)) option.label += ` · ${option.id}`
  }
  return options
}

export function useWorkflowSpaces() {
  const store = useStudioStore()
  const [spaceOptions, setOptions] = useState<SpaceOption[]>([])
  const [spacesError, setError] = useState('')
  const [spacesLoading, setLoading] = useState(true)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    let active = true
    setLoading(true)
    void Promise.allSettled([listStudioSpacesP1(), listLegacySpaces()]).then(([studio, legacy]) => {
      if (!active) return
      const errors = []
      if (studio.status === 'rejected') errors.push('协作空间：' + errorText(studio.reason))
      if (legacy.status === 'rejected') errors.push('旧版空间：' + errorText(legacy.reason))
      setError(errors.join(' · '))
      setOptions(directory(
        studio.status === 'fulfilled' ? studio.value.items : [],
        legacy.status === 'fulfilled' ? legacy.value.items : store.getState().spaces,
      ))
      setLoading(false)
    })
    return () => { active = false }
  }, [store, revision])
  return { spaceOptions, spacesError, spacesLoading, refreshSpaces: () => setRevision((v) => v + 1) }
}
