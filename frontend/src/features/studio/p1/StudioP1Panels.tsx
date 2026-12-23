import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { getConversationProjectionP1, p1ErrorMessage, type P1Projection } from './p1Api'
import { ErrorNotice, t, type P1Locale } from './p1Ui'
import { EvidencePlanTab } from './EvidencePlanTab'
import { SpacesTab } from './SpacesTab'
import { WorkflowsTab } from './WorkflowsTab'
import { DeliveryTab } from './DeliveryTab'
import './p1.css'

export interface StudioP1PanelProps {
  locale: P1Locale
  conversationId: string
  conversationRevision: number
  onChanged?: () => void | Promise<void>
  onClose?: () => void
}

type P1TabId = 'evidence' | 'spaces' | 'workflows' | 'delivery'

const TABS: Array<{ id: P1TabId; zh: string; en: string }> = [
  { id: 'evidence', zh: '证据 / 计划', en: 'Evidence / Plan' },
  { id: 'spaces', zh: '空间与派生', en: 'Spaces & Fork' },
  { id: 'workflows', zh: '编排 / 自动化', en: 'Workflows / Automations' },
  { id: 'delivery', zh: '交付', en: 'Delivery' },
]

export function StudioP1Panel({
  locale,
  conversationId,
  conversationRevision,
  onChanged,
  onClose,
}: StudioP1PanelProps) {
  const uid = useId()
  const [tab, setTab] = useState<P1TabId>('evidence')
  const [projection, setProjection] = useState<P1Projection | null>(null)
  const [projectionLoading, setProjectionLoading] = useState(false)
  const [projectionError, setProjectionError] = useState('')
  const requestSeq = useRef(0)

  const refreshProjection = useCallback(async (): Promise<void> => {
    const seq = requestSeq.current + 1
    requestSeq.current = seq
    setProjectionLoading(true)
    try {
      const data = await getConversationProjectionP1(conversationId)
      if (requestSeq.current !== seq) return
      setProjection(data)
      setProjectionError('')
    } catch (caught) {
      if (requestSeq.current !== seq) return
      setProjectionError(p1ErrorMessage(caught, locale))
    } finally {
      if (requestSeq.current === seq) setProjectionLoading(false)
    }
  }, [conversationId, locale])

  useEffect(() => {
    setProjection(null)
    void refreshProjection()
    return () => {
      requestSeq.current += 1
    }
  }, [refreshProjection, conversationRevision])

  useEffect(() => {
    if (!onClose) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onClose])

  const notifyChanged = useCallback(async (): Promise<void> => {
    await refreshProjection()
    try {
      await onChanged?.()
    } catch {
      // Host refresh failures must not break the panel action result.
    }
  }, [refreshProjection, onChanged])

  const revision = projection?.conversation.revision ?? conversationRevision
  const dialogLabel = t(locale, 'Matrix Studio P1 面板', 'Matrix Studio P1 panel')

  return (
    <div className="studio-p1-backdrop">
      <div className="studio-p1-panel" role="dialog" aria-modal="true" aria-label={dialogLabel}>
        <header className="studio-p1-head">
          <div className="studio-p1-title">
            <strong>{t(locale, 'Matrix Studio · P1', 'Matrix Studio · P1')}</strong>
            <span className="studio-p1-meta">
              {conversationId} · rev {revision}
              {projectionLoading ? ` · ${t(locale, '刷新中', 'refreshing')}…` : ''}
            </span>
          </div>
          <div className="studio-p1-head-actions">
            <button
              type="button"
              className="studio-p1-btn"
              onClick={() => void refreshProjection()}
              disabled={projectionLoading}
            >
              {t(locale, '刷新投影', 'Refresh projection')}
            </button>
            {onClose ? (
              <button
                type="button"
                className="studio-p1-btn studio-p1-btn--ghost"
                onClick={onClose}
                aria-label={t(locale, '关闭面板', 'Close panel')}
              >
                {t(locale, '关闭', 'Close')}
              </button>
            ) : null}
          </div>
        </header>

        <div className="studio-p1-tabs" role="tablist" aria-label={t(locale, 'P1 功能页签', 'P1 sections')}>
          {TABS.map(item => {
            const selected = tab === item.id
            return (
              <button
                key={item.id}
                id={`${uid}-tab-${item.id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={`${uid}-tabpanel`}
                tabIndex={selected ? 0 : -1}
                className={`studio-p1-tab${selected ? ' is-active' : ''}`}
                onClick={() => setTab(item.id)}
              >
                {t(locale, item.zh, item.en)}
              </button>
            )
          })}
        </div>

        <div
          className="studio-p1-body"
          id={`${uid}-tabpanel`}
          role="tabpanel"
          aria-labelledby={`${uid}-tab-${tab}`}
        >
          {projectionError ? (
            <ErrorNotice
              message={`${t(locale, '会话投影刷新失败：', 'Failed to refresh conversation projection: ')}${projectionError}`}
            />
          ) : null}
          {tab === 'evidence' ? (
            <EvidencePlanTab
              key={conversationId}
              locale={locale}
              conversationId={conversationId}
              projection={projection}
              revision={revision}
              onChanged={notifyChanged}
            />
          ) : null}
          {tab === 'spaces' ? (
            <SpacesTab
              key={conversationId}
              locale={locale}
              conversationId={conversationId}
              projection={projection}
              revision={revision}
              onChanged={notifyChanged}
            />
          ) : null}
          {tab === 'workflows' ? (
            <WorkflowsTab
              locale={locale}
              conversationId={conversationId}
              projection={projection}
            />
          ) : null}
          {tab === 'delivery' ? (
            <DeliveryTab
              key={conversationId}
              locale={locale}
              conversationId={conversationId}
              projection={projection}
              revision={revision}
              onChanged={notifyChanged}
            />
          ) : null}
        </div>
      </div>
    </div>
  )
}

export default StudioP1Panel
