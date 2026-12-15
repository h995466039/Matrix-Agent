import { useMemo, useRef } from 'react'
import type { CockpitRun, CockpitSnapshot, Space } from '../types'
import { useTabState } from './useTabState'

export type TurnFilter = 'all' | 'running' | 'queued' | 'waiting' | 'paused' | 'blocked'
export type TaskFilter = 'all' | 'live' | 'attention' | 'done'

const initialBoard = { repoId: '', filter: 'all' as TaskFilter, oldest: false, limit: 6, query: '' }

export function turnKey(run: CockpitRun) {
  return `${run.id}:${run.attempt}`
}

export function useCockpitView(snapshot: CockpitSnapshot | null, spaces: Space[]) {
  const [scope, setScope] = useTabState('cockpit:space', '')
  const [filter, setFilter] = useTabState<TurnFilter>('cockpit:filter', 'all')
  const [selection, setSelection] = useTabState('cockpit:turn', '')
  const [mode, setMode] = useTabState<'graph' | 'list'>('cockpit:mode', 'graph')
  const [limit, setLimit] = useTabState('cockpit:limit', 8)
  const [board, setBoard] = useTabState('cockpit:board', initialBoard)
  const scroll = useRef(0)
  const surface = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const spaceId = spaces.some(space => space.id === scope) ? scope : ''
  const scoped = useMemo(() => snapshot?.runs.filter(run => !spaceId || run.spaceId === spaceId) ?? [], [snapshot, spaceId])
  const turns = useMemo(() => filter === 'all' ? scoped : scoped.filter(run => run.state === filter), [scoped, filter])
  const summary = useMemo(() => {
    const counts = { running: 0, queued: 0, waiting: 0, blocked: 0, paused: 0, all: scoped.length }
    for (const run of scoped) {
      if (run.state === 'running' || run.state === 'queued' || run.state === 'waiting' || run.state === 'blocked' || run.state === 'paused') counts[run.state]++
    }
    return counts
  }, [scoped])
  const chooseFilter = (next: TurnFilter, targetSpace = spaceId) => {
    if (targetSpace !== spaceId) {
      setScope(targetSpace)
      setBoard(previous => ({ ...previous, repoId: '', limit: 6 }))
    }
    setFilter(next)
    setLimit(8)
    setSelection('')
    scroll.current = 0
    surface.current?.scrollTo(0, 0)
  }
  const setSpace = (next: string) => chooseFilter('all', next)
  const updateBoard = (changes: Partial<typeof initialBoard>) => setBoard(previous => ({ ...previous, limit: 6, ...changes }))
  return {
    spaceId, setSpace, summary, filter, chooseFilter, turns, selection, setSelection, mode, setMode,
    limit, setLimit, board, updateBoard, scroll, surface, search,
  }
}

export type CockpitView = ReturnType<typeof useCockpitView>
