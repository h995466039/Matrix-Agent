import { useEffect } from 'react'
import { StudioProvider, useStudio } from './store'
import StudioShell from './shell/StudioShell'
import './styles/prototype.css'
import './styles/studio-root.css'
import './styles/orca.css'

const REDUCED_MOTION_KEY = 'matrix.studio.reducedMotion'

/**
 * Prototype `applyAppearance()` sets `data-reduce-motion` on <html> from the
 * saved preference or the system setting. Keep the attribute in sync from the
 * first paint (not only when the Look settings page happens to be open), and
 * cancel any already-running WAAPI animation if motion is turned off.
 */
function cancelRunningAnimations(): void {
  if (typeof document === 'undefined' || typeof document.getAnimations !== 'function') return
  try {
    for (const animation of document.getAnimations()) {
      if (animation.playState === 'running') {
        animation.cancel()
      }
    }
  } catch {
    // ignore environments without a complete Web Animations implementation
  }
}

function syncReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return true
  let stored = false
  try {
    stored = window.localStorage.getItem(REDUCED_MOTION_KEY) === '1'
  } catch {
    // storage unavailable
  }
  let system = false
  try {
    system = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  } catch {
    // matchMedia unavailable
  }
  const reduced = stored || system
  const root = document.documentElement
  if (reduced) root.setAttribute('data-reduce-motion', '')
  else root.removeAttribute('data-reduce-motion')
  root.dataset.motion = reduced ? 'reduced' : 'full'
  if (reduced) cancelRunningAnimations()
  return reduced
}

// Apply before the lazy Studio chunk renders its first effects.
syncReducedMotion()

function StudioBootScreen() {
  const state = useStudio((s) => s)
  const failed = Boolean(state.bootError)
  return (
    <div className="studio-boot" role="status" aria-live="polite">
      <div className="studio-boot__card">
        <span className="studio-boot__mark" aria-hidden="true">
          <svg viewBox="0 0 32 32" width="30" height="30" fill="currentColor">
            <path d="M2 27V10l5-5h3l6 8 6-8h8v17l-5 5h-2V15l-7 9-7-9v12Z" />
          </svg>
        </span>
        <strong>Matrix Studio</strong>
        <span>{failed ? `无法连接本机服务：${state.bootError}` : '正在连接本机服务…'}</span>
        {failed ? (
          <button type="button" onClick={() => window.location.reload()}>
            重新连接
          </button>
        ) : (
          <span className="studio-boot__spinner" aria-hidden="true" />
        )}
      </div>
    </div>
  )
}

function StudioGate() {
  const booted = useStudio((s) => s.booted)
  const bootError = useStudio((s) => s.bootError)
  if (!booted) return <StudioBootScreen />
  if (bootError) return <StudioBootScreen />
  return <StudioShell />
}

export default function StudioRoot() {
  useEffect(() => {
    if (typeof window === 'undefined') return
    const media = window.matchMedia?.('(prefers-reduced-motion: reduce)')
    const onChange = () => {
      syncReducedMotion()
    }
    media?.addEventListener('change', onChange)
    window.addEventListener('storage', onChange)
    // The Look settings page flips the same attribute directly; stop any
    // already-running WAAPI effect as soon as it turns reduced motion on.
    const observer = new MutationObserver(() => {
      if (document.documentElement.hasAttribute('data-reduce-motion')) cancelRunningAnimations()
    })
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-reduce-motion'],
    })
    return () => {
      observer.disconnect()
      media?.removeEventListener('change', onChange)
      window.removeEventListener('storage', onChange)
    }
  }, [])
  return (
    <StudioProvider>
      <StudioGate />
    </StudioProvider>
  )
}
