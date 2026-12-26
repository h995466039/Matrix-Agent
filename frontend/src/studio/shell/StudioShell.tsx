import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { useStudio, useStudioActions } from '../store'
import { clamp } from './utils'
import { playPageEntrance, playSurfaceEntrance, reveal } from './motion'
import TitleBar from './TitleBar'
import Nav from './Nav'
import StatusBar from './StatusBar'
import Toast from './Toast'
import QuickSwitch from './QuickSwitch'
import PendingPanel from './PendingPanel'
import AddProjectDialog from './AddProjectDialog'
import CloseConfirmDialog from './CloseConfirmDialog'
import { useDesktopActivity } from './useDesktopActivity'
import ConversationArea from '../conversation/ConversationArea'
import WorkbenchPanel from '../bench/WorkbenchPanel'
import {
  AgentsPage,
  AutomationsPage,
  CollabPage,
  FleetPage,
  LibraryPage,
  OrchestrationPage,
  SettingsPage,
  SpacesPage,
  WorkspacesPage,
} from '../pages'
import './shell.css'

// The numbers mirror the prototype's `sizePanes()`/prefs defaults: widths of 0
// in the store mean "auto" and resolve against the current viewport here.
const NAV_MIN = 212
const NAV_MAX = 368
const NAV_PREF_MIN = 228
const NAV_PREF_MAX = 280
const BENCH_MIN = 340
const BENCH_MAX = 740
const BENCH_PREF_MAX = 620
const MIN_CENTER = 540
const RAIL_WIDTH = 48
const NAV_SLOT_FALLBACK = 217
const TOOLS_SLOT_FALLBACK = 360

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

function focusBarButton(action: 'nav' | 'bench') {
  window.requestAnimationFrame(() => {
    document
      .querySelector<HTMLElement>(`#bar [data-action="${action}"]`)
      ?.focus({ preventScroll: true })
  })
}

export default function StudioShell() {
  const page = useStudio((state) => state.page)
  const activeTab = useStudio((state) => state.activeTab)
  const view = useStudio((state) =>
    state.activeTab ? (state.views[state.activeTab] ?? 'chat') : 'chat',
  )
  const lens = useStudio((state) => state.lens)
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
  const {
    tasks: activeTasks,
    closePromptOpen,
    cancelClosePrompt,
    confirmClosePrompt,
  } = useDesktopActivity()

  const narrow = useMediaQuery('(max-width: 830px)')
  const compact = useMediaQuery('(max-width: 1130px)')
  const viewportWidth = useWindowWidth()
  const [addProjectOpen, setAddProjectOpen] = useState(false)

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
    if (typeof document === 'undefined') return
    document.documentElement.dataset.font = fontScale
    document.documentElement.dataset.textSize = fontScale
  }, [fontScale])

  const navDocked = navOpen && !narrow
  const benchDocked = benchOpen && !compact
  const splitterHidden = !benchOpen || compact

  const navMax = Math.min(
    NAV_MAX,
    Math.max(NAV_MIN, viewportWidth - MIN_CENTER - (splitterHidden ? RAIL_WIDTH : BENCH_MIN)),
  )
  const navPreferred = navWidth > 0 ? navWidth : clamp(viewportWidth * 0.18, NAV_PREF_MIN, NAV_PREF_MAX)
  const effNav = clamp(navPreferred, NAV_MIN, navMax)
  const benchMax = Math.min(
    BENCH_MAX,
    Math.max(BENCH_MIN, viewportWidth - (navDocked ? effNav : RAIL_WIDTH) - MIN_CENTER),
  )
  const benchPreferred = benchWidth > 0 ? benchWidth : Math.min(BENCH_PREF_MAX, viewportWidth * 0.315)
  const effBench = clamp(benchPreferred, BENCH_MIN, benchMax)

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
      actions.setNavWidth(0)
      return
    }
    const delta = event.key === 'ArrowRight' ? 16 : -16
    actions.setNavWidth(clamp(Math.round(effNav) + delta, NAV_MIN, navMax))
  }

  const onSplitterKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home'].includes(event.key)) return
    event.preventDefault()
    if (event.key === 'Home') {
      actions.setBenchWidth(0)
      return
    }
    const delta = event.key === 'ArrowLeft' ? 16 : -16
    actions.setBenchWidth(clamp(Math.round(effBench) + delta, BENCH_MIN, benchMax))
  }

  const leftDrawer = narrow && navOpen
  const rightDrawer = compact && benchOpen
  const drawerOpen = leftDrawer || rightDrawer
  const dismissDrawers = () => {
    if (leftDrawer) actions.toggleNav(false)
    if (rightDrawer) actions.toggleBench(false)
  }

  // Keep background surfaces inert while a rail drawer overlays them. This
  // mirrors prototype `layout()` and keeps keyboard focus inside the drawer.
  useEffect(() => {
    const setInert = (selector: string, value: boolean) => {
      const element = document.querySelector<HTMLElement>(selector)
      if (element) element.inert = value
    }
    setInert('#desk', leftDrawer || rightDrawer)
    setInert('#hNav', rightDrawer)
    setInert('#navRail', leftDrawer || rightDrawer)
    setInert('#benchRail', leftDrawer || rightDrawer)
    setInert('#hBench', leftDrawer)
  }, [leftDrawer, rightDrawer, page, activeTab])

  // Prototype `reveal` on pane open (translateX -18px for nav, +18px for bench).
  const paneStateRef = useRef({ navOpen, benchOpen })
  useLayoutEffect(() => {
    const previous = paneStateRef.current
    if (previous.navOpen === navOpen && previous.benchOpen === benchOpen) return
    paneStateRef.current = { navOpen, benchOpen }
    const animations: Animation[] = []
    if (!previous.navOpen && navOpen) {
      const nav = document.getElementById('hNav')
      const animation = reveal(nav, 'translateX(-18px)')
      if (animation) animations.push(animation)
      if (narrow) nav?.querySelector<HTMLElement>('button:enabled')?.focus({ preventScroll: true })
    }
    if (!previous.benchOpen && benchOpen) {
      const bench = document.getElementById('hBench')
      const animation = reveal(bench, 'translateX(18px)')
      if (animation) animations.push(animation)
      if (compact) bench?.querySelector<HTMLElement>('button:enabled')?.focus({ preventScroll: true })
    }
    return () => {
      for (const animation of animations) animation.cancel()
    }
  }, [navOpen, benchOpen, narrow, compact])

  // Prototype JS-driven surface entrances: initial mount, session/tab switch,
  // page switches and view/lens changes inside the same conversation. Run as a
  // layout effect so the entrance starts on the freshly committed DOM before
  // the first paint (no flash of unanimated content). No cached key guard:
  // dependencies only change on real switches, and StrictMode's setup/cleanup
  // cycle must be able to replay the entrance.
  useLayoutEffect(() => {
    if (page === 'conversation') {
      const animations = playSurfaceEntrance(document)
      return () => {
        for (const animation of animations) animation.cancel()
      }
    }
    const animation = playPageEntrance(document)
    return () => {
      animation?.cancel()
    }
  }, [page, activeTab, view, lens])

  const latestRef = useRef({
    quickSwitchOpen,
    pendingOpen,
    navOpen,
    benchOpen,
    benchTab,
    narrow,
    compact,
    page,
    leftDrawer,
    rightDrawer,
  })
  latestRef.current = {
    quickSwitchOpen,
    pendingOpen,
    navOpen,
    benchOpen,
    benchTab,
    narrow,
    compact,
    page,
    leftDrawer,
    rightDrawer,
  }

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
        if (typeof document !== 'undefined' && document.querySelector('dialog[open]')) return
        if (current.leftDrawer) {
          event.preventDefault()
          actions.toggleNav(false)
          focusBarButton('nav')
          return
        }
        if (current.rightDrawer) {
          event.preventDefault()
          actions.toggleBench(false)
          focusBarButton('bench')
          return
        }
        return
      }

      // Like the prototype, global shortcuts pause while a dialog/panel is open.
      if (
        typeof document !== 'undefined' &&
        (document.querySelector('dialog[open]') ||
          document.querySelector('[data-studio-menu]') ||
          addProjectOpen)
      ) {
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
          if (next && current.leftDrawer) {
            actions.toggleNav(false)
          }
        } else {
          const next = !current.navOpen
          actions.toggleNav(next)
          if (next && current.compact && current.benchOpen) {
            actions.toggleBench(false)
          }
        }
        return
      }
      if (event.code === 'Comma') {
        actions.openSettings('look')
        return
      }
      if (event.code === 'KeyK') {
        actions.setQuickSwitchOpen(true)
        return
      }
      if (event.code === 'KeyI') {
        actions.setPendingOpen(true)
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
        if (current.leftDrawer) actions.toggleNav(false)
        actions.setBenchTab('terminal')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [actions, addProjectOpen])

  let pageNode: ReactNode = null
  if (page === 'settings') pageNode = <SettingsPage />
  else if (page === 'spaces') pageNode = <SpacesPage />
  else if (page === 'orchestration') pageNode = <OrchestrationPage />
  else if (page === 'automations') pageNode = <AutomationsPage />
  else if (page === 'library') pageNode = <LibraryPage />
  else if (page === 'fleet') pageNode = <FleetPage />
  else if (page === 'workspaces') pageNode = <WorkspacesPage />
  else if (page === 'agents') pageNode = <AgentsPage />
  else if (page === 'collab') pageNode = <CollabPage />

  const appStyle = {
    '--studio-bench-width': benchDocked ? `${Math.round(effBench)}px` : undefined,
  } as CSSProperties

  return (
    <div className="studio-app" ref={appRef} data-font={fontScale} data-theme={theme} style={appStyle}>
      <TitleBar
        barRef={barRef}
        navSlot={navSlot}
        toolsSlot={toolsSlot}
        onAddProject={() => setAddProjectOpen(true)}
      />
      <div id="shell">
        <div id="veil" onClick={dismissDrawers} hidden={!drawerOpen} />
        {navDocked ? (
          <>
            <Nav narrow={narrow} width={effNav} onAddProject={() => setAddProjectOpen(true)} />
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
              onDoubleClick={() => actions.setNavWidth(0)}
              onKeyDown={onNavSizerKeyDown}
            />
          </>
        ) : (
          <Nav narrow={narrow} onAddProject={() => setAddProjectOpen(true)} />
        )}
        {(page === 'conversation' || Boolean(activeTab)) ? <ConversationArea /> : null}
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
            onDoubleClick={() => actions.setBenchWidth(0)}
            onKeyDown={onSplitterKeyDown}
          />
        ) : null}
        <WorkbenchPanel />
      </div>
      <StatusBar />
      {pageNode}
      {quickSwitchOpen ? <QuickSwitch /> : null}
      {pendingOpen ? <PendingPanel /> : null}
      {addProjectOpen ? <AddProjectDialog onClose={() => setAddProjectOpen(false)} /> : null}
      {closePromptOpen ? (
        <CloseConfirmDialog
          tasks={activeTasks}
          onCancel={cancelClosePrompt}
          onConfirm={confirmClosePrompt}
        />
      ) : null}
      <Toast />
    </div>
  )
}
