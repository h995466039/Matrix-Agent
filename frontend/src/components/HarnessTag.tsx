import type { Harness } from '../types'

interface HarnessTagProps {
  harness: Harness
  count?: number
}

export function HarnessTag({ harness, count }: HarnessTagProps) {
  return (
    <span className={`harness-tag harness-tag--${harness.toLowerCase()}`}>
      <span className="harness-pip" aria-hidden="true" />
      <span>{harness}</span>
      {typeof count === 'number' ? <span className="harness-count">{count}</span> : null}
    </span>
  )
}
