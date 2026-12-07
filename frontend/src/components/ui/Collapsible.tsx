import { ChevronDown } from 'lucide-react'
import { useId, useState } from 'react'
import type { ReactNode } from 'react'

interface CollapsibleProps {
  summary: ReactNode
  meta?: ReactNode
  children: ReactNode
  defaultOpen?: boolean
  className?: string
}

export function Collapsible({
  summary,
  meta,
  children,
  defaultOpen = false,
  className = '',
}: CollapsibleProps) {
  const [open, setOpen] = useState(defaultOpen)
  const panelId = useId()

  return (
    <div className={`collapsible ${open ? 'is-open' : ''} ${className}`.trim()}>
      <button
        type="button"
        className="collapsible__trigger"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((current) => !current)}
      >
        <ChevronDown size={15} aria-hidden="true" className="collapsible__chevron" />
        <span className="collapsible__summary">{summary}</span>
        {meta ? <span className="collapsible__meta">{meta}</span> : null}
      </button>
      {open ? (
        <div id={panelId} className="collapsible__panel">
          {children}
        </div>
      ) : null}
    </div>
  )
}
