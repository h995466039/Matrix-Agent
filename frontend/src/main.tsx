import { StrictMode, Suspense, lazy, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/instrument-sans'
import '@fontsource/ibm-plex-mono/400.css'
import '@fontsource/ibm-plex-mono/500.css'
import { PageErrorBoundary } from './components/PageErrorBoundary'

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

try {
  const storedTheme = window.localStorage.getItem('relay.theme')
  document.documentElement.dataset.theme = storedTheme === 'light' ? 'light' : 'dark'
} catch {
  document.documentElement.dataset.theme = 'dark'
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
    <Suspense fallback={<div className="studio-boot" aria-busy="true" />}>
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
