import * as React from 'react'
import { cn } from '../../lib/utils'

export function Badge({
  className,
  children,
  ...props
}: React.HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-2 rounded-full border border-ink/12 bg-card px-3 py-1.5 font-mono text-[11px] tracking-[0.02em] text-ink-2',
        className,
      )}
      {...props}
    >
      {children}
    </span>
  )
}
