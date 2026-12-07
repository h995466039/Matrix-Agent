import { Minus, Plus } from 'lucide-react'
import { useEffect, useId, useState } from 'react'

interface NumberStepperProps {
  value: number
  min?: number
  max?: number
  step?: number
  label?: string
  onChange: (value: number) => void
}

export function NumberStepper({
  value,
  min = 1,
  max = 999,
  step = 1,
  label,
  onChange,
}: NumberStepperProps) {
  const id = useId()
  const [draft, setDraft] = useState(String(value))

  useEffect(() => {
    setDraft(String(value))
  }, [value])

  const commit = (raw: string) => {
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) {
      setDraft(String(value))
      return
    }
    const next = Math.min(max, Math.max(min, Math.round(parsed)))
    setDraft(String(next))
    if (next !== value) onChange(next)
  }

  const nudge = (direction: 1 | -1) => {
    const next = Math.min(max, Math.max(min, value + direction * step))
    setDraft(String(next))
    if (next !== value) onChange(next)
  }

  return (
    <div className="number-stepper" role="group" aria-label={label}>
      <button
        type="button"
        className="number-stepper__button"
        aria-label={label ? `${label} −` : '−'}
        onClick={() => nudge(-1)}
        disabled={value <= min}
      >
        <Minus size={12} aria-hidden="true" />
      </button>
      <input
        id={id}
        className="number-stepper__input mono"
        type="text"
        inputMode="numeric"
        pattern="[0-9]*"
        value={draft}
        aria-label={label}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={(event) => commit(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowUp') {
            event.preventDefault()
            nudge(1)
          } else if (event.key === 'ArrowDown') {
            event.preventDefault()
            nudge(-1)
          } else if (event.key === 'Enter') {
            event.preventDefault()
            commit((event.target as HTMLInputElement).value)
          }
        }}
      />
      <button
        type="button"
        className="number-stepper__button"
        aria-label={label ? `${label} +` : '+'}
        onClick={() => nudge(1)}
        disabled={value >= max}
      >
        <Plus size={12} aria-hidden="true" />
      </button>
    </div>
  )
}
