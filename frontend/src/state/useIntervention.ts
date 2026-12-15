import { useTabState } from './useTabState'

export type Intervention = { kind: 'reply'; messageId: string } | { kind: 'direct'; messageId?: string }
export interface InterventionDraft {
  text: string
  selection: string[] | null
}

const emptyDrafts: Record<string, InterventionDraft & Intervention> = {}
const blank = { text: '', selection: null }

export function interventionKey(edit: Intervention) {
  return `${edit.kind}:${edit.messageId ?? ''}`
}

export function useIntervention(missionId: string) {
  const [active, select] = useTabState<Intervention | null>(`mission:${missionId}:editor`, null)
  const [drafts, update] = useTabState(`mission:${missionId}:interventions`, emptyDrafts)
  const key = active && interventionKey(active)
  const others = Object.entries(drafts).filter(([id]) => id !== key).map(([, draft]): Intervention =>
    draft.kind === 'reply' ? { kind: 'reply', messageId: draft.messageId } : { kind: 'direct', messageId: draft.messageId })
  const draft: InterventionDraft = (key && drafts[key]) || blank
  const save = (changes: Partial<InterventionDraft>) => {
    if (!key || !active) return
    const next = { ...active, ...draft, ...changes }
    update(current => {
      const result = { ...current }
      if (next.text || next.selection) result[key] = next
      else delete result[key]
      return Object.keys(result).length ? result : emptyDrafts
    })
  }
  const close = () => select(current => current && interventionKey(current) === key ? null : current)
  const discard = () => {
    if (!key) return
    update(current => {
      const result = { ...current }
      delete result[key]
      return Object.keys(result).length ? result : emptyDrafts
    })
    close()
  }
  return { active, select, close, discard, draft, save, others }
}

export type InterventionState = ReturnType<typeof useIntervention>
