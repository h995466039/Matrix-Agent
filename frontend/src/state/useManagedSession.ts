import { useEffect, useRef, useState } from 'react'
import { ApiClientError, getManagedSession, getSpaceSession, sendManagedCommand, sendSpaceCommand } from '../api'
import type { ManagedCommand, ManagedSession, SpaceSession } from '../types'
import { mergeManagedPage, pendingReceipt, sessionKey, type CommandReceipt } from './managedSession'
import { conversationUpdates } from './useEventStream'
import { useTabState } from './useTabState'

type Direction = 'earlier' | 'latest'

export function useManagedSession(missionId: string) {
  return useCoordinatorSession(missionId, missionId, getManagedSession, sendManagedCommand)
}

export function useSpaceSession(spaceId: string) {
  return useCoordinatorSession(spaceId, `space:${spaceId}`, getSpaceSession, sendSpaceCommand)
}

function useCoordinatorSession<Session extends ManagedSession | SpaceSession, Command extends ManagedCommand>(
  scopeId: string,
  key: string,
  read: (scopeId: string, before: number | undefined, signal: AbortSignal) => Promise<Session>,
  write: (scopeId: string, command: Command, key: string) => Promise<Session>,
) {
  const [history, setHistory] = useState<Session>()
  const [loading, setLoading] = useState<Direction>()
  const [failed, setFailed] = useState<Direction>()
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<unknown>()
  const [receipt, setReceipt] = useTabState<CommandReceipt | undefined>(`coordinator:${key}:pending-command`, undefined)
  const refresh = useRef<(direction: Direction) => void>(() => {})
  const accept = useRef<(response: Session) => void>(() => {})
  const submitting = useRef(false)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let current: Session | undefined
    let reading = false
    let queued = false
    let timer: number | undefined
    let revision = 0

    const load = async (direction: Direction) => {
      if (signal.aborted) return
      if (reading || submitting.current) {
        if (direction === 'latest') queued = true
        return
      }
      window.clearTimeout(timer)
      queued = false
      reading = true
      const expected = revision
      setLoading(direction)
      try {
        const before = direction === 'earlier' ? current?.entries[0]?.seq : undefined
        const response = await read(scopeId, before, signal)
        if (signal.aborted || expected !== revision) return
        current = mergeManagedPage(key, current, response, direction === 'earlier')
        setHistory(current)
        setFailed(previous => previous === direction ? undefined : previous)
      } catch {
        if (!signal.aborted && expected === revision) setFailed(direction)
      } finally {
        reading = false
        if (!signal.aborted) {
          setLoading(undefined)
          const active = current?.job && current.job.state !== 'failed'
          const delay = queued ? 100 : active || !current ? 1500 : 12_000
          timer = window.setTimeout(() => void load('latest'), delay)
        }
      }
    }
    const notify = () => {
      if (document.hidden || queued) return
      queued = true
      if (!reading && !submitting.current) {
        window.clearTimeout(timer)
        timer = window.setTimeout(() => void load('latest'), 100)
      }
    }
    refresh.current = direction => void load(direction)
    accept.current = response => {
      if (signal.aborted) return
      revision++
      if (current && response.highWater < current.highWater) return
      current = mergeManagedPage(key, current, response)
      setHistory(current)
      setFailed(undefined)
    }
    conversationUpdates.addEventListener(key, notify, { signal })
    if (key.startsWith('space:')) conversationUpdates.addEventListener('space:connected', notify, { signal })
    document.addEventListener('visibilitychange', notify, { signal })
    void load('latest')
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [scopeId, key, read])

  const send = async (command: Command) => {
    if (submitting.current) return false
    submitting.current = true
    setSending(true)
    setError(undefined)
    try {
      const pending = pendingReceipt(command, receipt)
      setReceipt(pending)
      const response = await write(scopeId, command, pending.key)
      accept.current(response)
      setReceipt(undefined)
      return true
    } catch (failure) {
      if (failure instanceof ApiClientError && failure.status >= 400 && failure.status < 500) setReceipt(undefined)
      setError(failure)
      return false
    } finally {
      submitting.current = false
      setSending(false)
      refresh.current('latest')
    }
  }

  return { session: history && sessionKey(history) === key ? history : undefined, loading, failed, sending, send, error,
    load: (direction: Direction) => refresh.current(direction) }
}
