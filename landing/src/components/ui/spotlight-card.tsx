import * as React from 'react'
import { cn } from '../../lib/utils'

/** Mouse-follow spotlight card (Aceternity UI / shadcn community pattern, MIT). */
export function SpotlightCard({
  className,
  children,
  as: Comp = 'div',
  ...props
}: React.HTMLAttributes<HTMLElement> & { as?: React.ElementType }) {
  const onPointerMove = (event: React.PointerEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    event.currentTarget.style.setProperty('--mx', `${event.clientX - rect.left}px`)
    event.currentTarget.style.setProperty('--my', `${event.clientY - rect.top}px`)
  }
  return (
    <Comp
      onPointerMove={onPointerMove}
      className={cn(
        'spotlight-card rounded-2xl border border-line bg-gradient-to-b from-white/[0.055] to-white/[0.015]',
        className,
      )}
      {...props}
    >
      {children}
    </Comp>
  )
}
