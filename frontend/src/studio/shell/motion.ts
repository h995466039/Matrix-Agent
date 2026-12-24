/**
 * Prototype JS-driven motion helpers.
 *
 * The HTML prototype drives its entrances with the Web Animations API instead
 * of CSS classes (see `reveal`, `enterSurface`, `drawBrand` and
 * `animateFork`). These helpers port the same idioms so the React shell keeps
 * the prototype timing/easing while continuing to respect reduced-motion and
 * only animating transform/opacity (plus the SVG stroke draw-in).
 */

export const MOTION_EASE = 'cubic-bezier(.22,1,.36,1)'
export const NAV_MOTION_EASE = 'cubic-bezier(.16,1,.3,1)'
const REDUCED_MOTION_KEY = 'matrix.studio.reducedMotion'

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return true
  const root = document.documentElement
  if (root.hasAttribute('data-reduce-motion')) return true
  try {
    if (window.localStorage.getItem(REDUCED_MOTION_KEY) === '1') return true
  } catch {
    // storage unavailable
  }
  try {
    return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  } catch {
    return false
  }
}

function cancelRunningAnimations(): void {
  if (typeof document === 'undefined' || typeof document.getAnimations !== 'function') return
  try {
    for (const animation of document.getAnimations()) {
      // Cancel pending animations too, not only ones already reporting running.
      animation.cancel()
    }
  } catch {
    // ignore environments without a complete Web Animations implementation
  }
}

let reducedMotionObserverInstalled = false

function installReducedMotionObserver(): void {
  if (
    reducedMotionObserverInstalled ||
    typeof document === 'undefined' ||
    typeof MutationObserver === 'undefined'
  ) {
    return
  }
  const root = document.documentElement
  if (!root) return
  reducedMotionObserverInstalled = true
  const observer = new MutationObserver(() => {
    if (root.hasAttribute('data-reduce-motion')) cancelRunningAnimations()
  })
  observer.observe(root, { attributes: true, attributeFilter: ['data-reduce-motion'] })
}

installReducedMotionObserver()

function animateOnce(
  el: Element,
  id: string,
  frames: Keyframe[],
  options: KeyframeAnimationOptions,
): Animation | null {
  if (typeof (el as HTMLElement).animate !== 'function') return null
  try {
    if (typeof el.getAnimations === 'function') {
      for (const running of el.getAnimations()) {
        if (running.id === id) running.cancel()
      }
    }
    return el.animate(frames, { ...options, id })
  } catch {
    return null
  }
}

function isAnimatingId(el: Element, id: string): boolean {
  if (typeof el.getAnimations !== 'function') return false
  try {
    return el
      .getAnimations()
      .some(
        (animation) =>
          animation.id === id &&
          animation.playState !== 'finished' &&
          animation.playState !== 'idle',
      )
  } catch {
    return false
  }
}

/** Port of prototype `reveal(el, transform, delay, duration)`. */
export function reveal(
  el: Element | null | undefined,
  transform = 'translateY(8px)',
  delay = 0,
  duration = 360,
): Animation | null {
  if (!el || prefersReducedMotion()) return null
  return animateOnce(
    el,
    'studio-reveal',
    [
      { transform, opacity: 0 },
      { transform: 'none', opacity: 1 },
    ],
    { duration, delay, easing: MOTION_EASE, fill: 'backwards' },
  )
}

/** Port of prototype `drawBrand()`: the 36 strand SVG draws in around the ripple. */
export function playBrandDraw(root: ParentNode = document): Animation[] {
  if (prefersReducedMotion()) return []
  const scoped =
    root instanceof Element && root.closest('.brand-art')
      ? '.waves path'
      : '.brand-art .waves path'
  const paths = Array.from(root.querySelectorAll<SVGPathElement>(scoped))
  if (!paths.length) return []
  // NewSession and the shell surface effect can both ask for the draw in the
  // same frame; keep the first running instance instead of restarting it.
  if (paths.some((path) => isAnimatingId(path, 'studio-brand-draw'))) return []
  const animations: Animation[] = []
  paths.forEach((path, index) => {
    const animation = animateOnce(
      path,
      'studio-brand-draw',
      [
        { strokeDasharray: '1 1', strokeDashoffset: 1 },
        { strokeDasharray: '1 1', strokeDashoffset: 0 },
      ],
      {
        duration: 1080,
        delay: 9 * Math.abs(index - 17),
        fill: 'backwards',
        easing: MOTION_EASE,
      },
    )
    if (animation) animations.push(animation)
  })
  return animations
}

/** Port of prototype `enterSurface()` mini-fork draw-in. */
export function playMiniForkDraw(root: ParentNode = document): Animation[] {
  if (prefersReducedMotion()) return []
  const animations: Animation[] = []
  root.querySelectorAll<SVGPathElement>('.mini-fork path').forEach((path, index) => {
    if (isAnimatingId(path, 'studio-mini-fork')) return
    const animation = animateOnce(
      path,
      'studio-mini-fork',
      [
        { strokeDasharray: '1 1', strokeDashoffset: 1 },
        { strokeDasharray: '1 1', strokeDashoffset: 0 },
      ],
      {
        duration: 510,
        delay: 190 + index * 70,
        fill: 'backwards',
        easing: MOTION_EASE,
      },
    )
    if (animation) animations.push(animation)
  })
  return animations
}

/**
 * CSS `.ev-root > *` staggering already owns mounted engineering views. Skip
 * the extra root reveal while that CSS entrance is in flight, but keep the
 * JS reveal for session switches / returning from full-page overlays where
 * the view stayed mounted and the CSS animation no longer runs.
 */
function hasRunningViewEntrance(el: Element): boolean {
  if (!el.classList.contains('ev-root') || typeof el.getAnimations !== 'function') return false
  try {
    return el.getAnimations({ subtree: true }).some((animation) => {
      const name = (animation as Animation & { animationName?: string }).animationName
      return (
        typeof name === 'string' &&
        name.startsWith('ev-enter') &&
        animation.playState !== 'finished' &&
        animation.playState !== 'idle'
      )
    })
  } catch {
    return false
  }
}

/**
 * Port of prototype `enterSurface()` for a conversation / new-session surface.
 * Called on initial mount and after session/tab/view/lens switches, once the
 * updated DOM is committed.
 */
export function playSurfaceEntrance(root: ParentNode = document): Animation[] {
  if (prefersReducedMotion()) return []
  const animations: Animation[] = []
  const add = (animation: Animation | null | undefined) => {
    if (animation) animations.push(animation)
  }

  for (const animation of playBrandDraw(root)) add(animation)
  for (const animation of playMiniForkDraw(root)) add(animation)

  const pageChildren = Array.from(root.querySelectorAll<HTMLElement>('#page > *'))
  const freshChildren = pageChildren.length
    ? []
    : Array.from(root.querySelectorAll<HTMLElement>('.new-thread > *'))
  const targets = pageChildren.length ? pageChildren : freshChildren
  targets.forEach((el, index) => {
    if (hasRunningViewEntrance(el)) return
    add(reveal(el, 'translateY(12px)', Math.min(index, 4) * 55))
  })

  const handoffs = root.querySelector<HTMLElement>('.handoffs')
  if (handoffs && !targets.some((el) => el === handoffs || el.contains(handoffs))) {
    add(reveal(handoffs, 'translateY(14px)', 220, 540))
  }

  const benchFirst = root.querySelector<HTMLElement>('#hBench:not([hidden]) > :first-child')
  add(reveal(benchFirst, 'translateX(14px)', 55))
  return animations
}

/**
 * Active page transitions. Full page dialogs have `animation: none` in the
 * prototype CSS, so the shell plays a short surface reveal for them instead.
 */
export function playPageEntrance(root: ParentNode = document): Animation | null {
  if (prefersReducedMotion()) return null
  const panel = root.querySelector<HTMLElement>('dialog#panel[open]')
  if (!panel) return null
  if (panel.classList.contains('quick-switch') || panel.classList.contains('side-sheet')) return null
  return reveal(panel, 'translateY(7px) scale(.994)', 0, 220)
}

/** FLIP helper for the sidebar directory disclosure (prototype `toggleList`). */
export function animateNavList(list: Element | null | undefined): Animation | null {
  if (!list || prefersReducedMotion()) return null
  return animateOnce(
    list,
    'studio-nav-list',
    [
      { opacity: 0, transform: 'translateY(-4px)' },
      { opacity: 1, transform: 'none' },
    ],
    { duration: 180, easing: NAV_MOTION_EASE },
  )
}
