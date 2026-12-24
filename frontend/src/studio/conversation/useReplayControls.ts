import { useCallback, useState } from 'react'
import { useStudioActions } from '../store'

export interface ReplayControls {
  busy: number | 'live' | null
  enterReplay: (cursor: number) => Promise<boolean>
  returnLive: () => Promise<boolean>
}

/**
 * Read-only replay controller for the active conversation.
 * Uses the existing store replayAt flag + refreshProjection action; never
 * touches draft state, and restores the live projection on exit.
 */
export function useReplayControls(tabKey: string | null): ReplayControls {
  const actions = useStudioActions()
  const [busy, setBusy] = useState<number | 'live' | null>(null)

  const enterReplay = useCallback(
    async (cursor: number): Promise<boolean> => {
      if (!tabKey || tabKey.startsWith('draft:')) return false
      setBusy(cursor)
      actions.setReplayAt(cursor)
      const next = await actions.refreshProjection(tabKey)
      if (next?.replay?.mode === 'replay') {
        actions.showToast(
          '已进入历史回放 · 只读',
          `游标 c${next.replay.cursor ?? cursor} · 输入与写操作已停用`,
          'ok',
        )
        setBusy(null)
        return true
      }
      actions.setReplayAt(null)
      await actions.refreshProjection(tabKey)
      actions.showToast('无法载入历史回放', '快照可能已失效或超出范围，已保留实时视图。', 'warn')
      setBusy(null)
      return false
    },
    [actions, tabKey],
  )

  const returnLive = useCallback(async (): Promise<boolean> => {
    if (!tabKey || tabKey.startsWith('draft:')) return false
    setBusy('live')
    actions.setReplayAt(null)
    const next = await actions.refreshProjection(tabKey)
    const live = Boolean(next && next.replay?.mode !== 'replay')
    if (live) {
      actions.showToast('已返回实时会话', '草稿与未发送内容保持不变。', 'ok')
    } else {
      actions.showToast('返回实时失败', '请检查本机服务连接后重试；当前页签与草稿不会丢失。', 'error')
    }
    setBusy(null)
    return live
  }, [actions, tabKey])

  return { busy, enterReplay, returnLive }
}
