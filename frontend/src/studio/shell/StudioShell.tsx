import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { useStudio, useStudioActions } from '../store'
import { clamp } from './utils'
import TitleBar from './TitleBar'
import Nav from './Nav'
import StatusBar from './StatusBar'
import Toast from './Toast'
import QuickSwitch from './QuickSwitch'
import PendingPanel from './PendingPanel'
import ConversationArea from '../conversation/ConversationArea'
import WorkbenchPanel from '../bench/WorkbenchPanel'
import {
  AutomationsPage,
  LibraryPage,
  OrchestrationPage,
  SettingsPage,
  SpacesPage,
} from '../pages'
import './shell.css'

const NAV_MIN = 200
const NAV_MAX = 360
const NAV_DEFAULT = 248
const BENCH_MIN = 280
const BENCH_MAX = 680
const BENCH_DEFAULT = 420
const MIN_CENTER = 540
const MIN_BENCH = 340
const RAIL_WIDTH = 48
const NAV_SLOT_FALLBACK = 217
const TOOLS_SLOT_FALLBACK = 277

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(query).matches
      : false,
  )
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mql = window.matchMedia(query)
    const update = () => setMatches(mql.matches)
    update()
    mql.addEventListener('change', update)
    return () => mql.removeEventListener('change', update)
  }, [query])
  return matches
}

function useWindowWidth(): number {
  const [width, setWidth] = useState(() => (typeof window === 'undefined' ? 1440 : window.innerWidth))
  useEffect(() => {
    if (typeof window === 'undefined') return
    let frame = 0
    const onResize = () => {
      if (frame) return
      frame = window.requestAnimationFrame(() => {
        frame = 0
        setWidth(window.innerWidth)
      })
    }
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      if (frame) window.cancelAnimationFrame(frame)
    }
  }, [])
  return width
}

interface DragState {
  kind: 'nav' | 'bench'
  pointerId: number
  width: number
  frame: number
}

export default function StudioShell() {
  const page = useStudio((state) => state.page)
  const navOpen = useStudio((state) => state.navOpen)
  const benchOpen = useStudio((state) => state.benchOpen)
  const benchTab = useStudio((state) => state.benchTab)
  const quickSwitchOpen = useStudio((state) => state.quickSwitchOpen)
  const pendingOpen = useStudio((state) => state.pendingOpen)
  const navWidth = useStudio((state) => state.navWidth)
  const benchWidth = useStudio((state) => state.benchWidth)
  const fontScale = useStudio((state) => state.fontScale)
  const theme = useStudio((state) => state.theme)
  const actions = useStudioActions()

  const narrow = useMediaQuery('(max-width: 830px)')
  const compact = useMediaQuery('(max-width: 1130px)')
  const viewportWidth = useWindowWidth()

  const appRef = useRef<HTMLDivElement | null>(null)
  const barRef = useRef<HTMLElement | null>(null)
  const navDragRef = useRef<DragState | null>(null)
  const benchDragRef = useRef<DragState | null>(null)

  // On small viewports the side panes start collapsed into rails/drawers.
  const initialViewport = useRef({ narrow, compact })
  useEffect(() => {
    if (initialViewport.current.narrow) actions.toggleNav(false)
    if (initialViewport.current.compact) actions.toggleBench(false)
  }, [actions])

  // Shrinking the window closes a pane that turns into an overlay drawer.
  const previousMedia = useRef({ narrow, compact })
  useEffect(() => {
    const previous = previousMedia.current
    if (narrow && !previous.narrow && navOpen) actions.toggleNav(false)
    if (compact && !previous.compact && benchOpen) actions.toggleBench(false)
    previousMedia.current = { narrow, compact }
  }, [narrow, compact, navOpen, benchOpen, actions])

  useEffect(() => () => document.body.classList.remove('resizing'), [])

  useEffect(() => {
    if (typeof document !== 'undefined') document.documentElement.dataset.font = fontScale
  }, [fontScale])

  const benchDocked = benchOpen && !compact
  const navDocked = navOpen && !narrow

  const navMax = Math.min(
    NAV_MAX,
    Math.max(NAV_MIN, viewportWidth - MIN_CENTER - (benchDocked ? MIN_BENCH : RAIL_WIDTH)),
  )
  const effNav = clamp(navWidth, NAV_MIN, navMax)
  const benchMax = Math.min(
    BENCH_MAX,
    Math.max(BENCH_MIN, viewportWidth - (navDocked ? effNav : RAIL_WIDTH) - MIN_CENTER),
  )
  const effBench = clamp(benchWidth, BENCH_MIN, benchMax)

  const navSlot = navDocked ? effNav : NAV_SLOT_FALLBACK
  const toolsSlot = benchDocked ? effBench : TOOLS_SLOT_FALLBACK

  const boundsRef = useRef({ navMax, benchMax })
  boundsRef.current = { navMax, benchMax }

  const applyPaneWidth = (kind: DragState['kind'], value: number) => {
    if (kind === 'nav') {
      const nav = document.getElementById('hNav')
      if (nav) nav.style.width = `${value}px`
      barRef.current?.style.setProperty('--nav-slot', `${value}px`)
    } else {
      appRef.current?.style.setProperty('--studio-bench-width', `${value}px`)
      barRef.current?.style.setProperty('--tools-slot', `${value}px`)
    }
  }

  const dragValueFor = (kind: DragState['kind'], clientX: number): number => {
    const bounds = boundsRef.current
    return kind === 'nav'
      ? clamp(clientX, NAV_MIN, bounds.navMax)
      : clamp(window.innerWidth - clientX, BENCH_MIN, bounds.benchMax)
  }

  const startDrag = (kind: DragState['kind'], event: ReactPointerEvent<HTMLDivElement>, width: number) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    document.body.classList.add('resizing')
    const state: DragState = { kind, pointerId: event.pointerId, width, frame: 0 }
    if (kind === 'nav') navDragRef.current = state
    else benchDragRef.current = state
  }

  const moveDrag = (kind: DragState['kind'], event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = kind === 'nav' ? navDragRef.current : benchDragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    drag.width = dragValueFor(kind, event.clientX)
    if (drag.frame) return
    drag.frame = window.requestAnimationFrame(() => {
      const active = kind === 'nav' ? navDragRef.current : benchDragRef.current
      if (!active) return
      active.frame = 0
      applyPaneWidth(kind, active.width)
    })
  }

  const endDrag = (kind: DragState['kind'], event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = kind === 'nav' ? navDragRef.current : benchDragRef.current
    if (!drag) return
    if (drag.frame) {
      window.cancelAnimationFrame(drag.frame)
      drag.frame = 0
    }
    if (event.type === 'pointerup' && Number.isFinite(event.clientX)) {
      drag.width = dragValueFor(kind, event.clientX)
    }
    if (kind === 'nav') navDragRef.current = null
    else benchDragRef.current = null
    document.body.classList.remove('resizing')
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch {
      // ignore pointer capture release failures
    }
    applyPaneWidth(kind, drag.width)
    if (kind === 'nav') actions.setNavWidth(Math.round(drag.width))
    else actions.setBenchWidth(Math.round(drag.width))
  }

  const onNavSizerKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home'].includes(event.key)) return
    event.preventDefault()
    if (event.key === 'Home') {
      actions.setNavWidth(NAV_DEFAULT)
      return
    }
    const delta = event.key === 'ArrowRight' ? 16 : -16
    actions.setNavWidth(clamp(Math.round(effNav) + delta, NAV_MIN, navMax))
  }

  const onSplitterKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home'].includes(event.key)) return
    event.preventDefault()
    if (event.key === 'Home') {
      actions.setBenchWidth(BENCH_DEFAULT)
      return
    }
    const delta = event.key === 'ArrowLeft' ? 16 : -16
    actions.setBenchWidth(clamp(Math.round(effBench) + delta, BENCH_MIN, benchMax))
  }

  const drawerOpen = (narrow && navOpen) || (compact && benchOpen)
  const dismissDrawers = () => {
    if (narrow && navOpen) actions.toggleNav(false)
    if (compact && benchOpen) actions.toggleBench(false)
  }

  const latestRef = useRef({
    quickSwitchOpen,
    pendingOpen,
    navOpen,
    benchOpen,
    benchTab,
    narrow,
    compact,
    page,
  })
  latestRef.current = { quickSwitchOpen, pendingOpen, navOpen, benchOpen, benchTab, narrow, compact, page }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return
      const current = latestRef.current

      if (event.key === 'Escape') {
        if (event.defaultPrevented) return
        if (current.quickSwitchOpen) {
          event.preventDefault()
          actions.setQuickSwitchOpen(false)
          return
        }
        if (current.pendingOpen) {
          event.preventDefault()
          actions.setPendingOpen(false)
          return
        }
        if (current.page === 'conversation') {
          if (current.narrow && current.navOpen) {
            event.preventDefault()
            actions.toggleNav(false)
            return
          }
          if (current.compact && current.benchOpen) {
            event.preventDefault()
            actions.toggleBench(false)
            return
          }
        }
        return
      }

      const modifier = event.ctrlKey || event.metaKey
      if (!modifier) return
      if (event.altKey && event.code !== 'KeyB') return
      if (!['KeyN', 'KeyI', 'KeyK', 'KeyB', 'Comma', 'Backquote'].includes(event.code)) return
      event.preventDefault()
      if (event.repeat) return

      if (event.code === 'KeyB') {
        if (event.altKey) {
          const next = !current.benchOpen
          actions.toggleBench(next)
          if (next && current.narrow && current.navOpen) actions.toggleNav(false)
        } else {
          const next = !current.navOpen
          actions.toggleNav(next)
          if (next && current.compact && current.benchOpen) actions.toggleBench(false)
        }
        return
      }
      if (event.code === 'Comma') {
        actions.openSettings('look')
        return
      }
      if (event.code === 'KeyK') {
        actions.setQuickSwitchOpen(!current.quickSwitchOpen)
        return
      }
      if (event.code === 'KeyI') {
        actions.setPendingOpen(!current.pendingOpen)
        return
      }
      if (event.code === 'KeyN') {
        actions.setQuickSwitchOpen(false)
        actions.setPendingOpen(false)
        actions.newDraft()
        return
      }
      if (event.code === 'Backquote') {
        if (current.benchOpen && current.benchTab === 'terminal') {
          actions.toggleBench(false)
          return
        }
        if (current.narrow && current.navOpen) actions.toggleNav(false)
        actions.setBenchTab('terminal')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [actions])

  const overlayOpen = quickSwitchOpen || pendingOpen
  let pageNode: ReactNode = null
  if (!overlayOpen) {
    if (page === 'settings') pageNode = <SettingsPage />
    else if (page === 'spaces') pageNode = <SpacesPage />
    else if (page === 'orchestration') pageNode = <OrchestrationPage />
    else if (page === 'automations') pageNode = <AutomationsPage />
    else if (page === 'library') pageNode = <LibraryPage />
  }

  const appStyle = {
    '--studio-bench-width': benchDocked ? `${Math.round(effBench)}px` : undefined,
  } as CSSProperties

  return (
    <div className="studio-app" ref={appRef} data-font={fontScale} data-theme={theme} style={appStyle}>
      <TitleBar barRef={barRef} navSlot={navSlot} toolsSlot={toolsSlot} />
      <div id="shell">
        <div id="veil" onClick={dismissDrawers} hidden={!drawerOpen} />
        {navDocked ? (
          <>
            <Nav narrow={narrow} width={effNav} />
            <div
              id="navSizer"
              tabIndex={0}
              role="separator"
              aria-label="调整侧栏宽度"
              aria-orientation="vertical"
              aria-valuemin={NAV_MIN}
              aria-valuemax={Math.floor(navMax)}
              aria-valuenow={Math.round(effNav)}
              onPointerDown={(event) => startDrag('nav', event, effNav)}
              onPointerMove={(event) => moveDrag('nav', event)}
              onPointerUp={(event) => endDrag('nav', event)}
              onPointerCancel={(event) => endDrag('nav', event)}
              onLostPointerCapture={(event) => endDrag('nav', event)}
              onDoubleClick={() => actions.setNavWidth(NAV_DEFAULT)}
              onKeyDown={onNavSizerKeyDown}
            />
          </>
        ) : (
          <Nav narrow={narrow} />
        )}
        {page === 'conversation' || overlayOpen ? <ConversationArea /> : null}
        {benchDocked ? (
          <div
            id="splitter"
            tabIndex={0}
            role="separator"
            aria-label="调整工作台宽度"
            aria-orientation="vertical"
            aria-valuemin={BENCH_MIN}
            aria-valuemax={Math.floor(benchMax)}
            aria-valuenow={Math.round(effBench)}
            onPointerDown={(event) => startDrag('bench', event, effBench)}
            onPointerMove={(event) => moveDrag('bench', event)}
            onPointerUp={(event) => endDrag('bench', event)}
            onPointerCancel={(event) => endDrag('bench', event)}
            onLostPointerCapture={(event) => endDrag('bench', event)}
            onDoubleClick={() => actions.setBenchWidth(BENCH_DEFAULT)}
            onKeyDown={onSplitterKeyDown}
          />
        ) : null}
        <WorkbenchPanel />
      </div>
      <StatusBar />
      {pageNode}
      {quickSwitchOpen ? <QuickSwitch /> : null}
      {pendingOpen ? <PendingPanel /> : null}
      <Toast />
    </div>
  )
}
