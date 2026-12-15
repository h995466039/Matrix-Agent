import { useMemo, useSyncExternalStore, type SetStateAction } from 'react'

const fallback = new Map<string, string | null>()
const listeners = new Set<() => void>()

function subscribe(notify: () => void) {
  listeners.add(notify)
  return () => { listeners.delete(notify) }
}

function read(key: string) {
  if (fallback.has(key)) return fallback.get(key) ?? null
  try { return sessionStorage.getItem(key) } catch { return null }
}

function parse<Value>(raw: string | null, initial: Value): Value {
  if (raw === null) return initial
  try { return JSON.parse(raw) as Value } catch { return initial }
}

export function useTabState<Value>(name: string, initial: Value) {
  const key = `relay:v1:${name}`
  const raw = useSyncExternalStore(subscribe, () => read(key))
  const value = useMemo(() => parse(raw, initial), [raw, initial])
  const update = (next: SetStateAction<Value>) => {
    const result = typeof next === 'function'
      ? (next as (current: Value) => Value)(parse(read(key), initial))
      : next
    const encoded = result === initial ? null : JSON.stringify(result)
    try {
      if (encoded === null) sessionStorage.removeItem(key)
      else sessionStorage.setItem(key, encoded)
      fallback.delete(key)
    } catch { fallback.set(key, encoded) }
    for (const notify of listeners) notify()
  }
  return [value, update] as const
}
