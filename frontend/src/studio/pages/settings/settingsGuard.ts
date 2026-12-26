import {
  createContext,
  useContext,
  useEffect,
  useSyncExternalStore,
} from 'react'

export interface SettingsDirtySnapshot {
  dirty: boolean
  count: number
  labels: string[]
}

const dirtySources = new Map<string, string>()
let snapshot: SettingsDirtySnapshot = { dirty: false, count: 0, labels: [] }
const listeners = new Set<() => void>()

function publish(): void {
  const labels = Array.from(new Set(dirtySources.values()))
  const next: SettingsDirtySnapshot = {
    dirty: dirtySources.size > 0,
    count: dirtySources.size,
    labels,
  }
  if (
    next.dirty === snapshot.dirty &&
    next.count === snapshot.count &&
    next.labels.length === snapshot.labels.length &&
    next.labels.every((label, index) => label === snapshot.labels[index])
  ) {
    return
  }
  snapshot = next
  for (const listener of listeners) listener()
}

export function setSettingsDirtySource(id: string, label: string, dirty: boolean): void {
  if (dirty) dirtySources.set(id, label)
  else dirtySources.delete(id)
  publish()
}

export function clearSettingsDirtySources(): void {
  if (!dirtySources.size) return
  dirtySources.clear()
  publish()
}

export function subscribeSettingsDirty(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getSettingsDirtySnapshot(): SettingsDirtySnapshot {
  return snapshot
}

export function useSettingsDirtySource(id: string, label: string, dirty: boolean): void {
  useEffect(() => {
    setSettingsDirtySource(id, label, dirty)
  }, [id, label, dirty])
  useEffect(
    () => () => {
      setSettingsDirtySource(id, label, false)
    },
    [id, label],
  )
}

export function useSettingsDirtyState(): SettingsDirtySnapshot {
  return useSyncExternalStore(
    subscribeSettingsDirty,
    getSettingsDirtySnapshot,
    getSettingsDirtySnapshot,
  )
}

export interface SettingsGuardOptions {
  title?: string
  detail?: string
  confirmLabel?: string
}

export interface SettingsGuardValue {
  /** Run the action immediately, or ask before discarding unsaved edits. */
  guard: (action: () => void, options?: SettingsGuardOptions) => void
  /** Whether a dirty editor currently exists (for conditional labels). */
  isDirty: () => boolean
}

export const SettingsGuardContext = createContext<SettingsGuardValue>({
  guard: (action) => action(),
  isDirty: () => false,
})

export function useSettingsGuard(): SettingsGuardValue {
  return useContext(SettingsGuardContext)
}
