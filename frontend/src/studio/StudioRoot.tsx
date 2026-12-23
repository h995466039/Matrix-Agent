import { StudioProvider, useStudio } from './store'
import StudioShell from './shell/StudioShell'
import './styles/prototype.css'
import './styles/studio-root.css'

function StudioBootScreen() {
  const state = useStudio((s) => s)
  return (
    <div className="studio-boot">
      <div className="studio-boot__card">
        <strong>Matrix Studio</strong>
        <span>{state.bootError ? `无法连接本机服务：${state.bootError}` : '正在连接本机服务…'}</span>
        {state.bootError ? (
          <button type="button" onClick={() => window.location.reload()}>
            重新连接
          </button>
        ) : null}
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
  return (
    <StudioProvider>
      <StudioGate />
    </StudioProvider>
  )
}
