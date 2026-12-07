import { useLocale } from '../LocaleContext'
import type { MissionStatus, RunState } from '../types'

interface StatusPillProps {
  state: RunState
  compact?: boolean
}

export function StatusPill({ state, compact = false }: StatusPillProps) {
  const { copy } = useLocale()

  return (
    <span
      className={`status-pill status-pill--${state} ${
        compact ? 'status-pill--compact' : ''
      }`}
    >
      <span className="status-dot" aria-hidden="true" />
      <span className="status-flap" key={state}>
        {copy.states.run[state]}
      </span>
    </span>
  )
}

interface MissionStatusPillProps {
  status: MissionStatus
}

export function MissionStatusPill({ status }: MissionStatusPillProps) {
  const { copy } = useLocale()

  return (
    <span className={`status-pill status-pill--mission-${status}`}>
      <span className="status-dot" aria-hidden="true" />
      <span className="status-flap" key={status}>
        {copy.states.mission[status]}
      </span>
    </span>
  )
}
