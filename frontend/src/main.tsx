import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/instrument-sans'
import '@fontsource/ibm-plex-mono/400.css'
import '@fontsource/ibm-plex-mono/500.css'
import './styles/warroom.css'
import './styles/nexus.css'
import App from './App'
import { PageErrorBoundary } from './components/PageErrorBoundary'
import './styles/workspace.css'
import './styles/cockpit.css'
import './styles/station.css'
import './styles/pc-cinema.css'
import './styles/v4.css'
import './features/conversations/conversations.css'
import './styles/workspace-redesign.css'

try {
  const storedTheme = window.localStorage.getItem('relay.theme')
  document.documentElement.dataset.theme = storedTheme === 'light' ? 'light' : 'dark'
} catch {
  document.documentElement.dataset.theme = 'dark'
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <PageErrorBoundary resetKey="root">
      <App />
    </PageErrorBoundary>
  </StrictMode>,
)
