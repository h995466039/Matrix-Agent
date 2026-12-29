import { StrictMode, Suspense, lazy, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/instrument-sans'
import '@fontsource/ibm-plex-mono/400.css'
import '@fontsource/ibm-plex-mono/500.css'
import { PageErrorBoundary } from './components/PageErrorBoundary'
import { initTheme } from './studio/theme'
import StudioBootScreen from './studio/StudioBootScreen'

// Resolve the persisted choice (including live system preference) before the
// lazy React chunk renders, so the first frame already has the right theme.
initTheme()

const StudioRoot = lazy(() => import('./studio/StudioRoot'))
const LegacyRoot = lazy(() => import('./legacyRoot'))

const LEGACY_ROUTES = new Set([
  'now',
  'missions',
  'compose',
  'blueprint',
  'team',
  'deliveries',
  'coordinator',
])

function isLegacyRoute(): boolean {
  try {
    if (window.localStorage.getItem('relay.ui') === 'v5') return true
  } catch {
    // ignore storage failures
  }
  const hash = window.location.hash
  if (!hash || hash === '#' || hash === '#/') return false
  const path = hash.replace(/^#\/?/, '').split('?')[0].split('/')[0]
  return LEGACY_ROUTES.has(path)
}

function RootRouter() {
  const [legacy, setLegacy] = useState(isLegacyRoute)

  useEffect(() => {
    const onHashChange = () => {
      const next = isLegacyRoute()
      if (next !== legacy) {
        setLegacy(next)
        // Legacy and Studio load different global stylesheets; reload cleanly.
        window.location.reload()
      }
    }
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [legacy])

  return (
    <Suspense fallback={legacy ? null : <StudioBootScreen />}>
      {legacy ? <LegacyRoot /> : <StudioRoot />}
    </Suspense>
  )
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <PageErrorBoundary resetKey="root">
      <RootRouter />
    </PageErrorBoundary>
  </StrictMode>,
)
