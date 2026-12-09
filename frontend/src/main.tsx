import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/instrument-sans'
import '@fontsource/ibm-plex-mono/400.css'
import '@fontsource/ibm-plex-mono/500.css'
import './styles/tokens.css'
import './styles/ui.css'
import './styles/shell.css'
import './styles/runs.css'
import './styles/artifacts.css'
import './styles/pages.css'
import './styles/settings.css'
import './styles/collaboration.css'
import './styles/spaces.css'
import './styles/inbox.css'
import './styles/desktop.css'
import './styles/live-output.css'
import './styles/command-center.css'
import './styles/redesign.css'
import './styles/relations.css'
import './styles/aether-shell.css'
import './styles/minimal.css'
import App from './App'

try {
  const storedTheme = window.localStorage.getItem('relay.theme')
  document.documentElement.dataset.theme = storedTheme === 'light' ? 'light' : 'dark'
} catch {
  document.documentElement.dataset.theme = 'dark'
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
