import { Minus, Square, X } from 'lucide-react'
import { useLocale } from '../LocaleContext'
import { desktopBridge } from '../desktop'
import { BrandMark } from './BrandMark'

interface DesktopTitleBarProps {
  activeRuns: number
  onRequestClose: () => void
}

export function DesktopTitleBar({ activeRuns, onRequestClose }: DesktopTitleBarProps) {
  const { t } = useLocale()
  const bridge = desktopBridge()
  if (!bridge) return null

  return (
    <div className="desktop-titlebar" data-tauri-drag-region>
      <span className="desktop-titlebar__brand" data-tauri-drag-region>
        <BrandMark size={16} />
        MATRIX AGENT
      </span>
      <span className="desktop-titlebar__title" data-tauri-drag-region>
        {t('多项目 AI 协作工作台', 'Multi-project AI collaboration')}
      </span>
      <span className="desktop-titlebar__spacer" data-tauri-drag-region />
      {activeRuns > 0 ? (
        <span className="desktop-titlebar__active">
          {t(`${activeRuns} 个活动节点`, `${activeRuns} active runs`)}
        </span>
      ) : null}
      {bridge ? (
        <div className="desktop-titlebar__controls">
          <button
            type="button"
            className="desktop-titlebar__button"
            aria-label={t('最小化', 'Minimize')}
            onClick={() => bridge.minimize()}
          >
            <Minus size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="desktop-titlebar__button"
            aria-label={t('最大化或还原', 'Maximize or restore')}
            onClick={() => bridge.toggleMaximize()}
          >
            <Square size={10} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="desktop-titlebar__button is-close"
            aria-label={t('关闭窗口', 'Close window')}
            onClick={onRequestClose}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      ) : (
        <span className="desktop-titlebar__preview">
          {t('浏览器预览', 'Browser preview')}
        </span>
      )}
    </div>
  )
}
