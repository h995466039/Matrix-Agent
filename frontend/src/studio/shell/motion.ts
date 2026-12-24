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

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return true
  const root = document.documentElement
  if (root.hasAttribute('data-reduce-motion')) return true
  try {
    return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  } catch {
    return false
  }
}

function animateOnce(
  el: Element,
  id: string,
  frames: Keyframe[],
  options: KeyframeAnimationOptions,
): Animation | null {
  if (typeof (el as HTMLElement).animate !== 'function') return null
  try {
    for (const running of el.getAnimations()) {
      if (running.id === id) running.cancel()
    }
    return el.animate(frames, { ...options, id })
  } catch {
    return null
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
export function playBrandDraw(root: ParentNode = document): void {
  if (prefersReducedMotion()) return
  const paths = Array.from(root.querySelectorAll<SVGPathElement>('.brand-art .waves path'))
  if (!paths.length) return
  // NewSession owns its own strand draw-in on mount; don't stack a second one.
  if (paths.some((path) => path.getAnimations().some((animation) => animation.id !== 'studio-brand-draw'))) {
    return
  }
  paths.forEach((path, index) => {
    animateOnce(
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
  })
}

/** Port of prototype `enterSurface()` mini-fork draw-in. */
export function playMiniForkDraw(root: ParentNode = document): void {
  if (prefersReducedMotion()) return
  root.querySelectorAll<SVGPathElement>('.mini-fork path').forEach((path, index) => {
    animateOnce(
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
  })
}

/**
 * Port of prototype `enterSurface()` for a conversation / new-session surface.
 * Called on initial mount and after session switches (tab/new-draft changes).
 */
export function playSurfaceEntrance(root: ParentNode = document): void {
  if (prefersReducedMotion()) return
  playBrandDraw(root)
  playMiniForkDraw(root)

  const handoffs = root.querySelector('.handoffs')
  if (handoffs) {
    reveal(handoffs, 'translateY(14px)', 220, 540)
  } else {
    root.querySelectorAll('#page > *, .new-thread > *').forEach((el, index) => {
      reveal(el, 'translateY(12px)', Math.min(index, 4) * 55)
    })
  }

  const benchFirst = root.querySelector('#hBench:not([hidden]) > :first-child')
  reveal(benchFirst, 'translateX(14px)', 55)
}

/**
 * Active page transitions. Full page dialogs have `animation: none` in the
 * prototype CSS, so the shell plays a short surface reveal for them instead.
 */
export function playPageEntrance(root: ParentNode = document): void {
  if (prefersReducedMotion()) return
  const panel = root.querySelector<HTMLElement>('dialog#panel[open]')
  if (!panel) return
  if (panel.classList.contains('quick-switch') || panel.classList.contains('side-sheet')) return
  reveal(panel, 'translateY(7px) scale(.994)', 0, 220)
}

/** FLIP helper for the sidebar directory disclosure (prototype `toggleList`). */
export function animateNavList(list: Element | null | undefined): void {
  if (!list || prefersReducedMotion()) return
  animateOnce(
    list,
    'studio-nav-list',
    [
      { opacity: 0, transform: 'translateY(-4px)' },
      { opacity: 1, transform: 'none' },
    ],
    { duration: 180, easing: NAV_MOTION_EASE },
  )
}
