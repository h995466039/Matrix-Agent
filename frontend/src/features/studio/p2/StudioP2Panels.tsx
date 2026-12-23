import { useEffect, useState } from 'react'
import { t } from './p2Api'
import type { P2Locale } from './p2Api'
import { P2SkillsTab } from './P2SkillsTab'
import { P2McpTab } from './P2McpTab'
import { P2ToolsTab } from './P2ToolsTab'
import './p2.css'

type PanelTab = 'skills' | 'mcp' | 'tools'

const PANEL_TABS: Array<{ key: PanelTab; zh: string; en: string }> = [
  { key: 'skills', zh: '技能 Skills', en: 'Skills' },
  { key: 'mcp', zh: 'MCP', en: 'MCP' },
  { key: 'tools', zh: '工具 Tools', en: 'Tools' },
]

export interface StudioP2PanelProps {
  locale: P2Locale
  conversationId: string
  conversationRevision: number
  onChanged?: () => void | Promise<void>
  onClose?: () => void
}

export function StudioP2Panel({
  locale,
  conversationId,
  conversationRevision,
  onChanged,
  onClose,
}: StudioP2PanelProps) {
  const [tab, setTab] = useState<PanelTab>('skills')

  useEffect(() => {
    if (!onClose) return undefined
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onClose])

  const title = t(locale, 'Studio 技能 · MCP · 工具', 'Studio Skills · MCP · Tools')

  return (
    <div className="studio-p2-backdrop" role="presentation">
      <div
        className="studio-p2-panel"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-testid="studio-p2-panel"
      >
        <header className="studio-p2-header">
          <div className="studio-p2-title">
            <strong>{title}</strong>
            <span className="studio-p2-meta">
              {conversationId} · rev {conversationRevision}
            </span>
          </div>
          {onClose ? (
            <button
              type="button"
              className="studio-p2-close"
              aria-label={t(locale, '关闭', 'Close')}
              title={t(locale, '关闭 (Esc)', 'Close (Esc)')}
              onClick={onClose}
            >
              ×
            </button>
          ) : null}
        </header>

        <div className="studio-p2-tabs" role="tablist" aria-label={title}>
          {PANEL_TABS.map((entry) => (
            <button
              key={entry.key}
              id={`studio-p2-tab-${entry.key}`}
              type="button"
              role="tab"
              aria-selected={tab === entry.key}
              aria-controls={`studio-p2-panel-${entry.key}`}
              className={`studio-p2-tab ${tab === entry.key ? 'studio-p2-is-active' : ''}`}
              data-testid={`studio-p2-tab-${entry.key}`}
              onClick={() => setTab(entry.key)}
            >
              {t(locale, entry.zh, entry.en)}
            </button>
          ))}
        </div>

        <div
          className="studio-p2-body"
          role="tabpanel"
          id={`studio-p2-panel-${tab}`}
          aria-labelledby={`studio-p2-tab-${tab}`}
        >
          {tab === 'skills' ? (
            <P2SkillsTab
              locale={locale}
              conversationId={conversationId}
              conversationRevision={conversationRevision}
              onChanged={onChanged}
            />
          ) : null}
          {tab === 'mcp' ? (
            <P2McpTab
              locale={locale}
              conversationId={conversationId}
              conversationRevision={conversationRevision}
              onChanged={onChanged}
            />
          ) : null}
          {tab === 'tools' ? (
            <P2ToolsTab
              locale={locale}
              conversationId={conversationId}
              conversationRevision={conversationRevision}
              onChanged={onChanged}
            />
          ) : null}
        </div>
      </div>
    </div>
  )
}

export default StudioP2Panel
