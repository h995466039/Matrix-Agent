import * as React from 'react'
import { cn } from '../../lib/utils'

/** Adapted from Magic UI Marquee (MIT). CSS-driven, pauses on hover. */
export function Marquee({
  children,
  className,
  duration = 36,
}: {
  children: React.ReactNode
  className?: string
  duration?: number
}) {
  return (
    <div className={cn('marquee', className)}>
      <div
        className="marquee-track"
        style={{ ['--marquee-duration' as string]: `${duration}s` }}
      >
        <div className="flex shrink-0 items-center">{children}</div>
        <div className="flex shrink-0 items-center" aria-hidden="true">
          {children}
        </div>
      </div>
    </div>
  )
}
