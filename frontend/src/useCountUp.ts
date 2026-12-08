import { useEffect, useRef, useState } from 'react'

function motionReduced() {
  if (typeof window === 'undefined') return true
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return true
  return document.querySelector('.app-shell')?.getAttribute('data-motion') === 'reduced'
}

/**
 * Eases a number toward `target` on mount and whenever the target changes.
 * Kept dependency-free so KPI tiles and the delivery dial can share the same
 * cadence without pulling an animation library into the bundle.
 */
export function useCountUp(target: number, duration = 720) {
  const [value, setValue] = useState(0)
  const settled = useRef(0)

  useEffect(() => {
    if (motionReduced()) {
      settled.current = target
      setValue(target)
      return
    }
    const from = settled.current
    if (from === target) {
      setValue(target)
      return
    }
    let frame = 0
    const start = performance.now()
    const tick = (now: number) => {
      const progress = Math.min(1, (now - start) / duration)
      const eased = 1 - (1 - progress) ** 3
      const next = Math.round(from + (target - from) * eased)
      setValue(next)
      if (progress < 1) {
        frame = requestAnimationFrame(tick)
      } else {
        settled.current = target
      }
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [target, duration])

  return value
}
