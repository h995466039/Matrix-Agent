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
import './styles/inbox.css'
import './styles/desktop.css'
import './styles/live-output.css'
import App from './App'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
