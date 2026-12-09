import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Clock3, MessageSquare, RefreshCw } from 'lucide-react'
import { decideInbox, getInbox, subscribeToEvents } from '../api'
import type { InboxItem } from '../types'
import { useLocale } from '../LocaleContext'
import { formatTimestamp } from '../utils'

type InboxFilter = 'pending' | 'resolved' | 'all'

interface InboxProps {
  onOpenMission: (missionId: string) => void
  onChanged: () => void
}

export function Inbox({ onOpenMission, onChanged }: InboxProps) {
  const { locale, t } = useLocale()
  const [filter, setFilter] = useState<InboxFilter>('pending')
  const [items, setItems] = useState<InboxItem[]>([])
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const response = await getInbox(filter)
      setItems(response.items)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [filter])

  useEffect(() => {
    void load()
  }, [load])

  const refreshTimerRef = useRef<number | null>(null)
  useEffect(() => {
    const unsubscribe = subscribeToEvents({
      onEvent: (type) => {
        if (
          type !== 'collaboration.escalation' &&
          type !== 'collaboration.escalation.resolved' &&
          type !== 'decision.updated'
        ) {
          return
        }
        if (refreshTimerRef.current !== null) {
          window.clearTimeout(refreshTimerRef.current)
        }
        refreshTimerRef.current = window.setTimeout(() => {
          refreshTimerRef.current = null
          void load()
        }, 500)
      },
    })
    return () => {
      unsubscribe()
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current)
        refreshTimerRef.current = null
      }
    }
  }, [load])

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(null), 4000)
    return () => window.clearTimeout(timer)
  }, [notice])

  const submit = async (item: InboxItem) => {
    const body = (drafts[item.id] ?? '').trim()
    if (!body) return
    setBusy(item.id)
    setError(null)
    try {
      await decideInbox(item.id, { decision: 'answer', body })
      setDrafts((current) => {
        const next = { ...current }
        delete next[item.id]
        return next
      })
      setNotice(t('裁决已提交，相关线程已恢复。', 'Decision submitted; the thread was resumed.'))
      await load()
      onChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="page inbox-page">
      <header className="page-header inbox-page-header">
        <div>
          <div className="page-kicker">{t('人工裁决', 'Human decisions')}</div>
          <h1 className="page-title">{t('待确认收件箱', 'Decision inbox')}</h1>
          <p className="page-subtitle">
            {t(
              '集中处理跨仓协作升级、接口冲突、协调员待裁决分类与轮次预算请求。',
              'Resolve cross-repository escalations, interface conflicts, coordinator decisions that need a human, and budget requests in one place.',
            )}
          </p>
        </div>
        <div className="inbox-header-actions">
          <div className="segmented" role="group" aria-label={t('收件箱状态', 'Inbox state')}>
            {(['pending', 'resolved', 'all'] as const).map((state) => (
              <button
                key={state}
                type="button"
                className={filter === state ? 'is-active' : ''}
                onClick={() => setFilter(state)}
              >
                {state === 'pending'
                  ? t('待处理', 'Pending')
                  : state === 'resolved'
                    ? t('已处理', 'Resolved')
                    : t('全部', 'All')}
              </button>
            ))}
          </div>
          <button className="button button--sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={14} aria-hidden="true" />
            {t('刷新', 'Refresh')}
          </button>
        </div>
      </header>

      {error ? (
        <div className="inline-alert is-danger" role="alert">
          <span>{error}</span>
        </div>
      ) : null}
      {notice ? (
        <div className="inline-alert is-success" role="status">
          <Check size={16} aria-hidden="true" />
          <span>{notice}</span>
        </div>
      ) : null}

      {loading ? (
        <div className="panel inbox-state">{t('正在载入收件箱…', 'Loading inbox…')}</div>
      ) : items.length === 0 ? (
        <div className="empty-state inbox-state" role="status">
          <MessageSquare size={22} aria-hidden="true" />
          <strong>{t('没有待处理事项', 'Nothing to decide')}</strong>
          <p>
            {t(
              '协作升级、接口冲突和需要人工的协调员分类会出现在这里。',
              'Collaboration escalations, interface conflicts and coordinator decisions that need a human appear here.',
            )}
          </p>
        </div>
      ) : (
        <ol className="inbox-list">
          {items.map((item) => {
            const pending = item.state === 'pending'
            const context = item.context as
              | { reason?: string; decisionId?: string }
              | undefined
            return (
              <li key={item.id} className={`panel inbox-card is-${item.state}`}>
                <div className="inbox-card__head">
                  <span className="chip">{item.missionCode}</span>
                  <strong>{item.missionName}</strong>
                  <span className="state-pill is-escalated">{item.type}</span>
                  {context?.reason ? (
                    <span className="chip">{context.reason}</span>
                  ) : null}
                  {item.threadRole ? <span className="chip">{item.threadRole}</span> : null}
                  <span className="inbox-card__time">
                    <Clock3 size={13} aria-hidden="true" />
                    {formatTimestamp(item.waitingSince, locale)}
                  </span>
                </div>
                <p className="inbox-card__body">{item.body}</p>
                <div className="inbox-card__meta">
                  <span className="mono">{item.id}</span>
                  {item.topic ? <span className="message-topic">#{item.topic}</span> : null}
                  <button
                    className="text-button"
                    onClick={() => onOpenMission(item.missionId)}
                  >
                    {t('打开协作房间', 'Open collaboration room')}
                  </button>
                </div>
                {pending ? (
                  <div className="inbox-card__decision">
                    <textarea
                      rows={3}
                      value={drafts[item.id] ?? ''}
                      onChange={(event) =>
                        setDrafts((current) => ({ ...current, [item.id]: event.target.value }))
                      }
                      placeholder={t('给出裁决或答复…', 'Provide a decision or answer…')}
                    />
                    <button
                      className="button button--primary"
                      disabled={busy !== null || !(drafts[item.id] ?? '').trim()}
                      onClick={() => void submit(item)}
                    >
                      <Check size={14} aria-hidden="true" />
                      {t('提交裁决', 'Submit decision')}
                    </button>
                  </div>
                ) : null}
              </li>
            )
          })}
        </ol>
      )}
    </div>
  )
}
