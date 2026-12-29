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
const BOOT_HOLD_MS = 1350
const BOOT_REDUCED_HOLD_MS = 180
const BOOT_EXIT_MS = 360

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
  const bootError = useStudio((s) => s.bootError)
  const actions = useStudioActions()
  const [minimumElapsed, setMinimumElapsed] = useState(false)
  const [bootVisible, setBootVisible] = useState(true)
  const [leaving, setLeaving] = useState(false)

  useEffect(() => {
    const reduced =
      document.documentElement.dataset.motion === 'reduced' ||
      Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
    const timer = window.setTimeout(
      () => setMinimumElapsed(true),
      reduced ? BOOT_REDUCED_HOLD_MS : BOOT_HOLD_MS,
    )
    return () => window.clearTimeout(timer)
  }, [])

  useEffect(() => {
    if (!booted || bootError || !minimumElapsed || !bootVisible || leaving) return
    setLeaving(true)
  }, [bootError, bootVisible, booted, leaving, minimumElapsed])

  useEffect(() => {
    if (!leaving) return
    const timer = window.setTimeout(() => setBootVisible(false), BOOT_EXIT_MS)
    return () => window.clearTimeout(timer)
  }, [leaving])

  if (!booted || bootError) {
    return (
      <StudioBootScreen
        error={bootError}
        onRetry={actions.boot}
        onSkip={() => setMinimumElapsed(true)}
      />
    )
  }
  if (bootVisible) {
    return (
      <StudioBootScreen
        leaving={leaving}
        onRetry={actions.boot}
        onSkip={() => setMinimumElapsed(true)}
      />
    )
  }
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
