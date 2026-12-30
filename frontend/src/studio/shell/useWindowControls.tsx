import type { MouseEvent } from 'react'
import { Maximize, Minus, Square, X } from 'lucide-react'
import { desktopBridge } from '../../desktop'
import { useStudioActions } from '../store'

export function useWindowControls(onClosePage?: () => void) {
  const actions = useStudioActions()
  const bridge = desktopBridge()
  const canResize = bridge?.toggleMaximize || (typeof document !== 'undefined' && document.fullscreenEnabled)
  const resizeLabel = bridge?.toggleMaximize ? '最大化或还原' : '切换全屏'
  const closeLabel = bridge?.close ? '关闭窗口' : '关闭页面'

  const toggleSize = () => {
    if (bridge?.toggleMaximize) {
      bridge.toggleMaximize()
    } else if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => actions.showToast('无法退出全屏', undefined, 'warn'))
    } else if (document.fullscreenEnabled) {
      void document.documentElement.requestFullscreen().catch(() => actions.showToast('无法进入全屏', undefined, 'warn'))
    }
  }

  const onBarDoubleClick = (event: MouseEvent<HTMLElement>) => {
    const target = event.target as HTMLElement
    if (target.closest('button, .title-tab, .studio-menu')) return
    // Tauri handles double clicks on native drag regions itself.
    if ('__TAURI_INTERNALS__' in window && target.hasAttribute('data-tauri-drag-region')) return
    toggleSize()
  }

  const windowControls = (
    <div className="traffic" role="group" aria-label="窗口控制">
      {bridge?.minimize ? (
        <button type="button" data-name="min" title="最小化" aria-label="最小化" onClick={() => bridge.minimize()}>
          <Minus aria-hidden="true" />
        </button>
      ) : null}
      {canResize ? (
        <button type="button" data-name="max" title={resizeLabel} aria-label={resizeLabel} onClick={toggleSize}>
          {bridge?.toggleMaximize ? <Square aria-hidden="true" /> : <Maximize aria-hidden="true" />}
        </button>
      ) : null}
      {bridge?.close || onClosePage ? (
        <button
          type="button"
          data-name="close"
          title={closeLabel}
          aria-label={closeLabel}
          onClick={bridge?.close ? () => bridge.close() : onClosePage}
        >
          <X aria-hidden="true" />
        </button>
      ) : null}
    </div>
  )
  return { onBarDoubleClick, windowControls }
}
