import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import type { StudioToolApprovalItem } from '../../types'
import { useStudio, useStudioActions } from '../store'
import {
  SETTINGS_NAV_WIDTH_MIN as NAV_MIN,
  SETTINGS_BENCH_WIDTH_MIN as BENCH_MIN,
  computeStudioLayout,
} from '../pages/settings/settingsUx'
import { clamp } from './utils'
import { playPageEntrance, playSurfaceEntrance, reveal } from './motion'
import {
  getWallpaperSnapshot,
  subscribeWallpaper,
} from '../wallpaper'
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

const TOOLS_SLOT_COMPACT = 340
const TOOLS_SLOT_DESKTOP = 400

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
  startWidth: number
  startX: number
  handle: HTMLDivElement
}

function focusBarButton(action: 'nav' | 'bench') {
  window.requestAnimationFrame(() => {
    document
      .querySelector<HTMLElement>(`#bar [data-action="${action}"]`)
      ?.focus({ preventScroll: true })
  })
}

// Chromium can move Tab to the browser chrome at the ends of a native modal.
// Resolve the innermost dialog at key time so nested confirmations work too.
function keepDialogFocus(event: ReactKeyboardEvent<HTMLDivElement>) {
  if (event.key !== 'Tab' || event.defaultPrevented || !(event.target instanceof HTMLElement)) return
  const dialog = event.target.closest('dialog[open]')
  if (!dialog) return
  const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(
    'button, input, textarea, select, a[href], [tabindex], [contenteditable="true"], summary',
  )).filter((element) =>
    element.tabIndex >= 0 && !element.matches(':disabled') && !element.closest('[inert]') &&
    element.closest('dialog') === dialog && element.checkVisibility({ visibilityProperty: true }),
  )
  const first = focusable[0]
  const last = focusable.at(-1)
  if (!first || !last) return
  if (event.target === (event.shiftKey ? first : last)) {
    event.preventDefault()
    const next = event.shiftKey ? last : first
    next.focus()
  }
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
  const [approvalTarget, setApprovalTarget] = useState<StudioToolApprovalItem | null>(null)
  const navWidth = useStudio((state) => state.navWidth)
  const benchWidth = useStudio((state) => state.benchWidth)
  const fontScale = useStudio((state) => state.fontScale)
  const theme = useStudio((state) => state.theme)
  const wallpaper = useSyncExternalStore(
    subscribeWallpaper,
    getWallpaperSnapshot,
    getWallpaperSnapshot,
  )
  const actions = useStudioActions()
  const {
    tasks: activeTasks,
    dirtyCount,
    closePromptOpen,
    cancelClosePrompt,
    confirmClosePrompt,
  } = useDesktopActivity()

  const narrow = useMediaQuery('(max-width: 830px)')
  const compact = useMediaQuery('(max-width: 1023px)')
  const viewportWidth = useWindowWidth()
  const [addProjectOpen, setAddProjectOpen] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const benchExpanded = expanded && benchOpen && page === 'conversation'

  useLayoutEffect(() => {
    setExpanded(false)
  }, [activeTab, page, benchOpen])

  const barRef = useRef<HTMLElement | null>(null)
  const dragRef = useRef<DragState | null>(null)

  // A responsive drawer is temporary. Returning to desktop restores the pane
  // unless the user explicitly dismissed it.
  useLayoutEffect(() => {
    actions.setBenchCompact(compact)
  }, [compact, actions])

  const previousNarrow = useRef(false)
  useEffect(() => {
    if (narrow && !previousNarrow.current && navOpen) actions.toggleNav(false)
    previousNarrow.current = narrow
  }, [narrow, navOpen, actions])

  useLayoutEffect(() => () => {
    const drag = dragRef.current
    if (!drag) return
    dragRef.current = null
    drag.handle.style.removeProperty('transform')
    if (drag.handle.hasPointerCapture(drag.pointerId)) drag.handle.releasePointerCapture(drag.pointerId)
    document.body.classList.remove('resizing')
  }, [navOpen, benchOpen, benchExpanded, viewportWidth])

  useEffect(() => {
    if (typeof document === 'undefined') return
    document.documentElement.dataset.font = fontScale
    document.documentElement.dataset.textSize = fontScale
  }, [fontScale])

  const {
    navDocked,
    benchDocked,
    navMax,
    effNav,
    benchMax,
    effBench,
  } = computeStudioLayout({
    viewportWidth,
    navOpen,
    benchOpen,
    narrow,
    compact,
    benchExpanded,
    navWidth,
    benchWidth,
  })

  const navSlot = effNav
  // A narrow dock must not squeeze the operation and filter values out of the title bar.
  const toolsSlot = compact ? TOOLS_SLOT_COMPACT : Math.max(TOOLS_SLOT_DESKTOP, benchDocked ? effBench : 0)

  const dragValueFor = (drag: DragState, clientX: number): number => {
    const delta = Math.round(clientX - drag.startX)
    return drag.kind === 'nav'
      ? clamp(drag.startWidth + delta, NAV_MIN, navMax)
      : clamp(drag.startWidth - delta, BENCH_MIN, benchMax)
  }

  const startDrag = (kind: DragState['kind'], event: ReactPointerEvent<HTMLDivElement>, width: number) => {
    if (event.button !== 0 || dragRef.current) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    document.body.classList.add('resizing')
    dragRef.current = { kind, pointerId: event.pointerId, startWidth: width, startX: event.clientX, handle: event.currentTarget }
  }

  // Move only the divider during a drag. Editors and chat reflow once, on release.
  const moveDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const delta = dragValueFor(drag, event.clientX) - drag.startWidth
    drag.handle.style.transform = `translateX(${drag.kind === 'nav' ? delta : -delta}px)`
  }

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    drag.handle.style.removeProperty('transform')
    document.body.classList.remove('resizing')
    if (event.type !== 'pointerup') return
    const width = dragValueFor(drag, event.clientX)
    if (width === drag.startWidth) return
    if (drag.kind === 'nav') actions.setNavWidth(width)
    else actions.setBenchWidth(width)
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

  // Docked controls stay aligned with the title bar while the pane fades in.
  const paneStateRef = useRef({ navOpen, benchOpen })
  useLayoutEffect(() => {
    const previous = paneStateRef.current
    if (previous.navOpen === navOpen && previous.benchOpen === benchOpen) return
    paneStateRef.current = { navOpen, benchOpen }
    const animations: Animation[] = []
    if (!previous.navOpen && navOpen) {
      const nav = document.getElementById('hNav')
      const animation = narrow
        ? reveal(nav, 'translateX(-6px)')
        : reveal(document.getElementById('navTree'), 'none', 0, 150)
      if (animation) animations.push(animation)
      if (narrow) nav?.querySelector<HTMLElement>('button:enabled')?.focus({ preventScroll: true })
    }
    if (!previous.benchOpen && benchOpen) {
      const bench = document.getElementById('hBench')
      const animation = reveal(bench, compact ? 'translateX(6px)' : 'none')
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
    benchExpanded,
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
    benchExpanded,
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
        if (event.defaultPrevented || document.querySelector('#studio-close-confirm[open]')) return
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
        if (document.querySelector('dialog[open], [data-studio-menu], [role="menu"]:not([hidden])')) return
        if (current.benchExpanded) {
          event.preventDefault()
          setExpanded(false)
          return
        }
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
    '--wallpaper-strength': `${wallpaper.opacity / 100}`,
  } as CSSProperties

  return (
    <div
      className="studio-app"
      data-font={fontScale}
      data-theme={theme}
      data-wallpaper={wallpaper.imageUrl ? 'true' : undefined}
      data-wallpaper-opacity={wallpaper.opacity}
      style={appStyle}
      onKeyDown={keepDialogFocus}
    >
      {wallpaper.imageUrl ? (
        <div className="studio-wallpaper" aria-hidden="true">
          <img src={wallpaper.imageUrl} alt="" draggable={false} />
          <span />
        </div>
      ) : null}
      <TitleBar
        barRef={barRef}
        navSlot={navSlot}
        toolsSlot={toolsSlot}
        onAddProject={() => setAddProjectOpen(true)}
      />
      <div id="shell" data-bench-expanded={benchExpanded || undefined}>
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
              onPointerMove={moveDrag}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              onLostPointerCapture={endDrag}
              onDoubleClick={() => actions.setNavWidth(0)}
              onKeyDown={onNavSizerKeyDown}
            />
          </>
        ) : (
          <Nav narrow={narrow} onAddProject={() => setAddProjectOpen(true)} />
        )}
        {page === 'conversation' || activeTab ? (
          <ConversationArea approvalTarget={approvalTarget} onApprovalConsumed={() => setApprovalTarget(null)} />
        ) : null}
        {benchDocked && !benchExpanded ? (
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
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onLostPointerCapture={endDrag}
            onDoubleClick={() => actions.setBenchWidth(0)}
            onKeyDown={onSplitterKeyDown}
          />
        ) : null}
        <WorkbenchPanel expanded={benchExpanded} onToggleExpanded={() => setExpanded((value) => !value)} />
      </div>
      {pageNode ?? <StatusBar />}
      {quickSwitchOpen ? (
        <QuickSwitch dirtyCount={dirtyCount} onAddProject={() => setAddProjectOpen(true)} />
      ) : null}
      {pendingOpen ? <PendingPanel onRevealApproval={setApprovalTarget} /> : null}
      {addProjectOpen ? <AddProjectDialog onClose={() => setAddProjectOpen(false)} /> : null}
      {closePromptOpen ? (
        <CloseConfirmDialog
          tasks={activeTasks}
          onCancel={cancelClosePrompt}
          onConfirm={confirmClosePrompt}
        />
      ) : <Toast />}
    </div>
  )
}
