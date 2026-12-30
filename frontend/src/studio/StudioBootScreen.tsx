import { useEffect } from 'react'
import './styles/studio-boot.css'

interface BootScreenProps {
  error?: string | null
  phase?: 'loading' | 'connecting' | 'restoring'
  leaving?: boolean
  onRetry?: () => void
  onSkip?: () => void
}

const BOOT_STATUS = {
  loading: '正在加载界面…',
  connecting: '正在连接本机服务…',
  restoring: '正在恢复工作区…',
}

export default function StudioBootScreen({
  error,
  phase = 'loading',
  leaving = false,
  onRetry,
  onSkip,
}: BootScreenProps) {
  const failed = Boolean(error)

  useEffect(() => {
    if (!onSkip || failed || leaving) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.repeat) return
      event.preventDefault()
      onSkip()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [failed, leaving, onSkip])

  return (
    <main
      className={`studio-boot${failed ? ' is-error' : ''}${leaving ? ' is-leaving' : ''}`}
      data-state={failed ? 'error' : leaving ? 'leaving' : 'starting'}
      data-tauri-drag-region
    >
      <div className="studio-boot__ambient" aria-hidden="true">
        <span className="studio-boot__grid" />
        <span className="studio-boot__scan" />
        <span className="studio-boot__glow" />
        <span className="studio-boot__vignette" />
      </div>

      <section className="studio-boot__stage" aria-label="Matrix Studio 启动画面">
        <div className="studio-boot__reactor" aria-hidden="true">
          <span className="studio-boot__ring studio-boot__ring--outer" />
          <span className="studio-boot__ring studio-boot__ring--middle" />
          <span className="studio-boot__ring studio-boot__ring--inner" />
          <span className="studio-boot__ticks" />
          <span className="studio-boot__sweep" />
          <span className="studio-boot__axis studio-boot__axis--x" />
          <span className="studio-boot__axis studio-boot__axis--y" />
          <span className="studio-boot__core">
            <img
              src="/matrix-agent-mark.svg"
              alt=""
              width={54}
              height={54}
              draggable={false}
            />
          </span>
        </div>

        <div className="studio-boot__identity">
          <h1>Matrix Studio</h1>
          {failed ? (
            <div className="studio-boot__failure" role="alert">
              <strong>无法连接 Matrix Studio</strong>
              <p className="studio-boot__error">{error}</p>
              {onRetry ? (
                <button type="button" className="studio-boot__retry" onClick={onRetry}>
                  重新连接
                </button>
              ) : null}
            </div>
          ) : (
            <p className="studio-boot__status" role="status">
              {leaving ? '工作区已就绪' : BOOT_STATUS[phase]}
            </p>
          )}
        </div>
      </section>

      {onSkip && !failed && !leaving ? (
        <button type="button" className="studio-boot__skip" onClick={onSkip}>
          跳过动画
          <kbd>Esc</kbd>
        </button>
      ) : null}
    </main>
  )
}
