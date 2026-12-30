import { useEffect } from 'react'
import './styles/studio-boot.css'

interface BootScreenProps {
  error?: string | null
  phase?: 'loading' | 'connecting' | 'restoring'
  leaving?: boolean
  onRetry?: () => void
  onSkip?: () => void
}

const BOOT_PHASES = [
  { id: 'loading', index: '01', label: '加载界面', detail: 'STUDIO' },
  { id: 'connecting', index: '02', label: '连接本地服务', detail: 'SERVICE' },
  { id: 'restoring', index: '03', label: '恢复工作区', detail: 'WORKSPACE' },
] as const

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

      <header className="studio-boot__topline" aria-hidden="true">
        <span>MATRIX // STUDIO CORE</span>
        <span className="studio-boot__link">
          <i />
          LOCAL INTELLIGENCE LINK
        </span>
      </header>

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
          <span className="studio-boot__eyebrow">
            <i aria-hidden="true" />
            MXR INTELLIGENCE SYSTEM
          </span>
          <h1>Matrix Studio</h1>
          <p>
            {failed
              ? '启动链路未就绪'
              : onRetry
                ? '正在连接本机服务'
                : '正在唤醒桌面工作区'}
          </p>
        </div>
      </section>

      <section
        className={`studio-boot__console${failed ? ' studio-boot__console--error' : ''}`}
        aria-live={failed ? 'assertive' : 'polite'}
      >
        {failed ? (
          <>
            <div className="studio-boot__error-heading">
              <span>CONNECTION INTERRUPTED</span>
              <strong>无法连接 Matrix Studio</strong>
            </div>
            <p className="studio-boot__error" role="alert">{error}</p>
            {onRetry ? (
              <button type="button" className="studio-boot__retry" onClick={onRetry}>
                重新连接
                <span aria-hidden="true">ENTER</span>
              </button>
            ) : null}
          </>
        ) : (
          <>
            <ol className="studio-boot__phases" aria-label="启动阶段">
              {BOOT_PHASES.map((step) => (
                <li key={step.id} aria-current={step.id === phase ? 'step' : undefined}>
                  <span className="studio-boot__phase-index">{step.index}</span>
                  <span className="studio-boot__phase-copy">
                    <b>{step.label}</b>
                    <small>{step.detail}</small>
                  </span>
                  <i aria-hidden="true" />
                </li>
              ))}
            </ol>
            <div className="studio-boot__progress" aria-hidden="true">
              <span />
            </div>
            <div className="studio-boot__status" role="status">
              <span>BOOT SEQUENCE</span>
              <span>{leaving ? '工作区已就绪' : '正在' + BOOT_PHASES.find((step) => step.id === phase)?.label}</span>
            </div>
          </>
        )}
      </section>

      <footer className="studio-boot__footer">
        <span>MATRIX RELAY / SECURE LOCAL SESSION</span>
        {onSkip && !failed && !leaving ? (
          <button type="button" className="studio-boot__skip" onClick={onSkip}>
            跳过启动序列
            <kbd>ESC</kbd>
          </button>
        ) : (
          <span className="studio-boot__footer-mark" aria-hidden="true">MXR—01</span>
        )}
      </footer>
    </main>
  )
}
