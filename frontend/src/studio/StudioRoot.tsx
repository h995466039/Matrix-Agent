import { useEffect, useState } from 'react'
import { StudioProvider, useStudio, useStudioActions } from './store'
import StudioBootScreen from './StudioBootScreen'
import StudioShell from './shell/StudioShell'
import './styles/prototype.css'
import './styles/studio-root.css'
import './styles/orca.css'
import './styles/wallpaper.css'
import './styles/nav-refresh.css'

const REDUCED_MOTION_KEY = 'matrix.studio.reducedMotion'
const BOOT_HOLD_MS = 240
const BOOT_EXIT_MS = 120

function prefersReducedMotion(): boolean {
  if (typeof document === 'undefined') return false
  return (
    document.documentElement.dataset.motion === 'reduced' ||
    Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  )
}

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

function StudioGate() {
  const booted = useStudio((s) => s.booted)
  const booting = useStudio((s) => s.booting)
  const bootError = useStudio((s) => s.bootError)
  const actions = useStudioActions()
  const [hold, setHold] = useState<'waiting' | 'elapsed' | 'skipped'>('waiting')
  const [finished, setFinished] = useState(false)
  const skip = prefersReducedMotion() || hold === 'skipped'
  const leaving = booted && !bootError && hold === 'elapsed' && !skip

  useEffect(() => {
    if (skip || hold !== 'waiting') return
    const timer = window.setTimeout(() => setHold('elapsed'), BOOT_HOLD_MS)
    return () => window.clearTimeout(timer)
  }, [hold, skip])

  useEffect(() => {
    if (skip && booted) {
      setFinished(true)
      return
    }
    if (!leaving) return
    const timer = window.setTimeout(() => setFinished(true), BOOT_EXIT_MS)
    return () => window.clearTimeout(timer)
  }, [booted, leaving, skip])

  if (booted && !bootError && (finished || skip)) return <StudioShell />
  return (
    <StudioBootScreen
      error={bootError}
      phase={booting ? 'connecting' : 'restoring'}
      leaving={leaving}
      onRetry={actions.boot}
      onSkip={hold === 'skipped' ? undefined : () => setHold('skipped')}
    />
  )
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
