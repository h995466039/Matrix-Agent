import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from 'react'
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  CircleAlert,
  Clock,
  Folder,
  FolderPlus,
  Funnel,
  Layers,
  LoaderCircle,
  MessageSquare,
  Minus,
  Moon,
  PanelLeft,
  Pause,
  PenLine,
  Plus,
  Search,
  ShieldAlert,
  Square,
  Sun,
  X,
} from 'lucide-react'
import { useStudio, useStudioActions, useStudioStore } from '../store'
import { closedDraftKeys } from '../conversation/targetPolicy'
import { findTarget, formatShortTime, isDraftKey } from '../types'
import {
  SESSION_STATUS_META,
  deriveSessionStatus,
  pendingApprovalCountsById,
  type SessionStatus,
} from './sessionStatus'
import { modLabel, preserveComposerFocus, resolveScope, tabTitle } from './utils'

interface DesktopBridge {
  minimize?: () => void
  toggleMaximize?: () => void
  close?: () => void
}

function getDesktopBridge(): DesktopBridge | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as unknown as { relayDesktop?: DesktopBridge }).relayDesktop
}

function hasTauriDragRegionRuntime(): boolean {
  if (typeof window === 'undefined') return false
  const internals = (window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__']
  return Boolean(internals)
}

function findTabButton(key: string | null): HTMLButtonElement | null {
  if (typeof document === 'undefined') return null
  if (!key) return document.querySelector<HTMLButtonElement>('#bar .title-tab.current [role="tab"]')
  const buttons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('#bar .title-tab [role="tab"]'),
  )
  return buttons.find((button) => button.getAttribute('data-name') === key) ?? null
}

function onMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]'))
  if (!items.length) return
  event.preventDefault()
  const index = items.indexOf(document.activeElement as HTMLElement)
  let next = index
  if (event.key === 'ArrowDown') next = index < 0 ? 0 : (index + 1) % items.length
  else if (event.key === 'ArrowUp') next = index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length
  else if (event.key === 'Home') next = 0
  else next = items.length - 1
  items[next]?.focus({ preventScroll: true })
}

interface TabHistoryState {
  back: string[]
  forward: string[]
  current: string | null
}

function useTabHistory(activeKey: string | null, setActiveTab: (key: string) => void) {
  const [history, setHistory] = useState<TabHistoryState>(() => ({
    back: [],
    forward: [],
    current: activeKey,
  }))

  useEffect(() => {
    setHistory((prev) => {
      if (prev.current === activeKey) return prev
      return {
        back: prev.current ? [...prev.back, prev.current].slice(-40) : prev.back,
        forward: [],
        current: activeKey,
      }
    })
  }, [activeKey])

  const goBack = useCallback(() => {
    if (!history.back.length) return
    const target = history.back[history.back.length - 1]
    setHistory({
      back: history.back.slice(0, -1),
      forward: history.current ? [history.current, ...history.forward].slice(0, 40) : history.forward,
      current: target,
    })
    setActiveTab(target)
  }, [history, setActiveTab])

  const goForward = useCallback(() => {
    if (!history.forward.length) return
    const target = history.forward[0]
    setHistory({
      back: history.current ? [...history.back, history.current].slice(-40) : history.back,
      forward: history.forward.slice(1),
      current: target,
    })
    setActiveTab(target)
  }, [history, setActiveTab])

  return {
    canBack: history.back.length > 0,
    canForward: history.forward.length > 0,
    goBack,
    goForward,
  }
}

function TabStatusIndicator({ status }: { status: SessionStatus }) {
  if (status === 'idle') return null
  const meta = SESSION_STATUS_META[status]
  const Icon =
    status === 'running'
      ? LoaderCircle
      : status === 'failed'
        ? CircleAlert
        : status === 'approval'
          ? ShieldAlert
          : Pause
  return (
    <span
      className="title-tab-status"
      data-state={status}
      data-tone={meta.tone}
      role="img"
      aria-label={meta.label}
      title={meta.label}
    >
      <Icon
        size={12}
        aria-hidden="true"
        className={status === 'running' ? 'studio-spin' : undefined}
      />
    </span>
  )
}

interface TitleBarProps {
  barRef: RefObject<HTMLElement | null>
  navSlot: number
  toolsSlot: number
  onAddProject?: () => void
}

export default function TitleBar({ barRef, navSlot, toolsSlot, onAddProject }: TitleBarProps) {
  const tabs = useStudio((state) => state.tabs)
  const activeTab = useStudio((state) => state.activeTab)
  const projections = useStudio((state) => state.projections)
  const conversations = useStudio((state) => state.conversations)
  const drafts = useStudio((state) => state.drafts)
  const closedDrafts = useMemo(() => closedDraftKeys(drafts), [drafts])
  const { editorBuffers } = useStudioStore()
  useSyncExternalStore(editorBuffers.subscribe, editorBuffers.getDirtyCount)
  const targets = useStudio((state) => state.targets)
  const projects = useStudio((state) => state.projects)
  const spaces = useStudio((state) => state.spaces)
  const activeProjectFilter = useStudio((state) => state.activeProjectFilter)
  const pendingToolCalls = useStudio((state) => state.pendingToolCalls)
  const navOpen = useStudio((state) => state.navOpen)
  const benchOpen = useStudio((state) => state.benchOpen)
  const theme = useStudio((state) => state.theme)
  const actions = useStudioActions()
  const approvalCounts = useMemo(
    () => pendingApprovalCountsById(pendingToolCalls),
    [pendingToolCalls],
  )

  const [menu, setMenu] = useState<'tabs' | 'projects' | null>(null)
  const centerRef = useRef<HTMLDivElement | null>(null)
  const tabsRef = useRef<HTMLDivElement | null>(null)
  const moreRef = useRef<HTMLButtonElement | null>(null)
  const pendingTabFocusRef = useRef<{ key: string; timer: number } | null>(null)

  const { canBack, canForward, goBack, goForward } = useTabHistory(activeTab, actions.setActiveTab)

  // Keyboard tab switching focuses the tab strip. A destination draft mounts
  // Composer with autoFocus (its own requestAnimationFrame), which would steal
  // focus to #message and break continuous ArrowLeft/ArrowRight navigation.
  // While a keyboard switch is settling, bounce that specific autofocus back
  // to the tab button; pointer interaction clears the guard immediately so
  // mouse clicks / new-tab autoFocus behavior stay unchanged.
  useEffect(() => {
    const clearPendingTabFocus = () => {
      const pending = pendingTabFocusRef.current
      if (!pending) return
      window.clearTimeout(pending.timer)
      pendingTabFocusRef.current = null
    }
    const onFocusIn = (event: FocusEvent) => {
      const pending = pendingTabFocusRef.current
      if (!pending) return
      const target = event.target instanceof Element ? event.target : null
      if (!target || target.id !== 'message') return
      const tab = findTabButton(pending.key)
      if (tab) tab.focus({ preventScroll: true })
    }
    const onPointerDown = () => clearPendingTabFocus()
    document.addEventListener('focusin', onFocusIn, true)
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      document.removeEventListener('focusin', onFocusIn, true)
      document.removeEventListener('pointerdown', onPointerDown, true)
      clearPendingTabFocus()
    }
  }, [])

  const focusTabAfterKeyboardNav = useCallback((key: string | null) => {
    if (typeof window === 'undefined') return
    const previous = pendingTabFocusRef.current
    if (previous) window.clearTimeout(previous.timer)
    const entry = { key: key ?? '', timer: 0 }
    entry.timer = window.setTimeout(() => {
      if (pendingTabFocusRef.current === entry) pendingTabFocusRef.current = null
    }, 400)
    pendingTabFocusRef.current = entry
    const focusTab = () => {
      const tab = findTabButton(key)
      if (tab) tab.focus({ preventScroll: true })
      return Boolean(tab)
    }
    window.requestAnimationFrame(() => {
      if (focusTab()) return
      // The destination tab may mount on the next commit; retry once.
      window.requestAnimationFrame(focusTab)
    })
  }, [])

  const scope = resolveScope({
    activeTab,
    projections,
    drafts,
    conversations,
    projects,
    spaces,
  })
  const operationProjectLabel =
    scope.projectIds
      .map((id) => {
        const project = projects.find((item) => item.id === id)
        return project?.code || project?.name || id
      })
      .filter(Boolean)
      .join(' + ') || '未选择'

  // Keep the active tab visible and make closed drafts reachable even without overflow.
  const alignTabs = useCallback(() => {
    const strip = tabsRef.current
    const center = centerRef.current
    const more = moreRef.current
    if (!strip || !center || !more) return
    const style = getComputedStyle(center)
    const gap = Number.parseFloat(style.gap) || 0
    const tabMin = Number.parseFloat(getComputedStyle(strip).getPropertyValue('--tab-min')) || 110
    const tabWidth = tabMin + (parseFloat(getComputedStyle(strip).columnGap) || 0)
    const newTab = center.querySelector<HTMLElement>('[data-action="new-tab"]')
    const space =
      center.clientWidth -
      (Number.parseFloat(style.paddingLeft) || 0) -
      (Number.parseFloat(style.paddingRight) || 0) -
      (newTab?.offsetWidth ?? 0) - gap
    const tabNodes = Array.from(strip.children).filter(
      (node): node is HTMLElement => node instanceof HTMLElement,
    )
    const small = window.matchMedia('(max-width:670px)').matches
    const overflow = closedDrafts.length > 0 || (tabNodes.length > 1 && (small || tabNodes.length * tabWidth > space))
    more.hidden = !overflow
    const reserved = overflow ? (more.offsetWidth || 0) + gap : 0
    const visible = small ? 1 : Math.max(1, Math.floor((space - reserved) / tabWidth))
    const selected = tabNodes.findIndex((tab) => tab.classList.contains('current'))
    const first = Math.max(0, Math.min(selected - Math.floor(visible / 2), tabNodes.length - visible))
    tabNodes.forEach((tab, index) => {
      tab.hidden = index < first || index >= first + visible
    })
  }, [closedDrafts.length])

  useLayoutEffect(() => {
    alignTabs()
  }, [alignTabs, tabs, activeTab])

  useEffect(() => {
    const center = centerRef.current
    if (!center) return
    const observer = new ResizeObserver(alignTabs)
    observer.observe(center)
    window.addEventListener('resize', alignTabs)
    const frame = window.requestAnimationFrame(alignTabs)
    return () => {
      window.cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener('resize', alignTabs)
    }
  }, [alignTabs])

  useEffect(() => {
    if (!menu) return
    const trigger = document.querySelector<HTMLElement>(
      menu === 'projects' ? '#bar .title-project' : '#bar [data-action="tab-list"]',
    )
    const selected = document.querySelector<HTMLElement>('#bar [role="menuitem"][aria-current="true"]')
    const first = document.querySelector<HTMLElement>('#bar [role="menuitem"]')
    const initial = selected ?? first
    initial?.focus({ preventScroll: true })
    initial?.scrollIntoView({ block: 'nearest' })
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null
      if (target?.closest('[data-studio-menu]')) return
      if (menu === 'tabs' && target?.closest('[data-action="tab-list"]')) return
      if (menu === 'projects' && target?.closest('.title-project')) return
      setMenu(null)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setMenu(null)
      trigger?.focus({ preventScroll: true })
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [menu])

  const toggleMaximize = () => {
    const bridge = getDesktopBridge()
    if (bridge?.toggleMaximize) {
      bridge.toggleMaximize()
      return
    }
    if (typeof document === 'undefined') return
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => actions.showToast('无法退出全屏', undefined, 'warn'))
    } else if (document.documentElement.requestFullscreen) {
      void document.documentElement
        .requestFullscreen()
        .catch(() => actions.showToast('当前环境不支持全屏', undefined, 'warn'))
    } else {
      actions.showToast('当前环境不支持全屏', undefined, 'info')
    }
  }

  const minimizeWindow = () => {
    const bridge = getDesktopBridge()
    if (bridge?.minimize) {
      bridge.minimize()
      return
    }
    actions.showToast('窗口已最小化（预览）', '窗口控制仅在桌面应用中可用。', 'info')
  }

  const closeWindow = () => {
    const bridge = getDesktopBridge()
    if (bridge?.close) {
      bridge.close()
      return
    }
    actions.showToast('关闭窗口', '当前在浏览器中运行，请直接关闭浏览器标签页。', 'info')
  }

  const toggleNavPane = () => {
    const next = !navOpen
    actions.toggleNav(next)
    if (next && benchOpen && typeof window !== 'undefined' && window.matchMedia('(max-width: 1023px)').matches) {
      actions.toggleBench(false)
    }
  }

  const toggleBenchPane = () => {
    const next = !benchOpen
    if (next && navOpen && typeof window !== 'undefined' && window.matchMedia('(max-width: 830px)').matches) {
      actions.toggleNav(false)
    }
    actions.toggleBench(next)
  }

  const openQuickSwitch = () => {
    if (typeof window !== 'undefined' && window.matchMedia('(max-width: 830px)').matches && navOpen) {
      actions.toggleNav(false)
    }
    actions.setQuickSwitchOpen(true)
  }

  const onBarDoubleClick = (event: ReactMouseEvent<HTMLElement>) => {
    const target = event.target as HTMLElement
    if (target.closest('button, .title-tab, .studio-menu')) return
    // Tauri's native drag-region handler already toggles maximize for targets
    // carrying data-tauri-drag-region. Calling the bridge here as well toggles
    // twice (maximize then immediately restore), so defer to the native
    // handler for those elements and keep this fallback for the rest.
    if (hasTauriDragRegionRuntime() && target.hasAttribute('data-tauri-drag-region')) return
    toggleMaximize()
  }

  const onTabStripKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement
    if (!target.closest('[role="tab"]') || !activeTab || !tabs.length) return
    const index = tabs.indexOf(activeTab)
    let nextKey: string | null = null
    if (event.key === 'ArrowLeft') nextKey = tabs[(index - 1 + tabs.length) % tabs.length]
    else if (event.key === 'ArrowRight') nextKey = tabs[(index + 1) % tabs.length]
    else if (event.key === 'Home') nextKey = tabs[0]
    else if (event.key === 'End') nextKey = tabs[tabs.length - 1]
    else if (event.key === 'Delete') {
      event.preventDefault()
      actions.closeTab(activeTab)
      return
    } else {
      return
    }
    event.preventDefault()
    const focusKey = nextKey ?? activeTab
    focusTabAfterKeyboardNav(focusKey)
    if (nextKey && nextKey !== activeTab) actions.setActiveTab(nextKey)
  }

  const tabMarker = (key: string) => {
    const count = editorBuffers.getDirtyCount(key)
    if (count) return <span className="dot tab-unsaved" title={`${count} 个文件未保存`} />
    if (key === activeTab) return <span className="dot" aria-hidden="true" />
    if (isDraftKey(key)) {
      return drafts[key]?.body.trim() ? (
        <PenLine size={13} aria-hidden="true" />
      ) : (
        <MessageSquare size={13} aria-hidden="true" />
      )
    }
    const generation = projections[key]?.studio?.activeGeneration
    if (generation && (generation.state === 'queued' || generation.state === 'streaming' || generation.state === 'stopping')) {
      return <Clock size={13} aria-hidden="true" />
    }
    return <MessageSquare size={13} aria-hidden="true" />
  }

  const tabStatus = (key: string): SessionStatus => {
    if (isDraftKey(key)) return 'idle'
    return deriveSessionStatus(projections[key], approvalCounts[key] ?? 0)
  }

  const barStyle = {
    '--nav-slot': `${Math.round(navSlot)}px`,
    '--tools-slot': `${Math.round(toolsSlot)}px`,
  } as CSSProperties

  const light = theme === 'light'

  return (
    <header
      id="bar"
      ref={barRef as RefObject<HTMLElement>}
      style={barStyle}
      data-tauri-drag-region
      onDoubleClick={onBarDoubleClick}
    >
      <div className="title-left" data-tauri-drag-region>
        <div className="title-brand" data-tauri-drag-region title="Matrix Agent">
          <img
            className="title-logo"
            src="/matrix-agent-mark.svg"
            width={22}
            height={22}
            alt=""
            draggable={false}
          />
          <strong data-tauri-drag-region>Matrix</strong>
        </div>
        <div className="title-nav" role="group" aria-label="导航与搜索">
          <button
            type="button"
            className="icon"
            data-action="nav"
            aria-expanded={navOpen}
            aria-controls="hNav"
            aria-pressed={navOpen}
            aria-label={navOpen ? '收起侧栏' : '展开侧栏'}
            title={`${navOpen ? '收起' : '展开'}侧栏 · ${modLabel('B')}`}
            onClick={toggleNavPane}
          >
            <PanelLeft aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon"
            data-action="back"
            aria-label="后退"
            title="后退"
            disabled={!canBack}
            onClick={goBack}
          >
            <ArrowLeft aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon"
            data-action="arrow"
            aria-label="前进"
            title="前进"
            disabled={!canForward}
            onClick={goForward}
          >
            <ArrowRight aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon"
            data-action="search"
            onMouseDown={preserveComposerFocus}
            aria-label={`快速切换 · ${modLabel('K')}`}
            title={`快速切换 · ${modLabel('K')}`}
            onClick={openQuickSwitch}
          >
            <Search aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="title-center" ref={centerRef} data-tauri-drag-region>
        <div
          className="title-tabs"
          ref={tabsRef}
          role="tablist"
          aria-label="会话标签"
          onKeyDown={onTabStripKeyDown}
          data-tauri-drag-region
        >
          {tabs.map((key) => {
            const current = key === activeTab
            const title = tabTitle(key, projections, conversations, drafts, tabs)
            return (
              <div
                key={key}
                className={`title-tab${current ? ' current' : ''}`}
                role="presentation"
              >
                <button
                  type="button"
                  className="tab-name"
                  role="tab"
                  aria-selected={current}
                  aria-label={title}
                  aria-description={editorBuffers.getDirtyCount(key) ? '编辑器中有未保存的文件' : undefined}
                  tabIndex={current ? 0 : -1}
                  aria-controls="desk"
                  data-action="tab"
                  data-name={key}
                  title={title}
                  onClick={() => actions.setActiveTab(key)}
                >
                  {tabMarker(key)}
                  <span className="ellipsis">{title}</span>
                  <TabStatusIndicator status={tabStatus(key)} />
                </button>
                <button
                  type="button"
                  className="icon"
                  data-action="close-tab"
                  data-name={key}
                  title={`关闭标签 · ${title}`}
                  aria-label={`关闭标签 · ${title}`}
                  onClick={(event) => {
                    event.stopPropagation()
                    actions.closeTab(key)
                  }}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </div>
            )
          })}
        </div>
        <button
          ref={moreRef}
          type="button"
          data-action="tab-list"
          aria-label="查看所有标签"
          aria-haspopup="menu"
          aria-expanded={menu === 'tabs'}
          title={closedDrafts.length ? '查看所有标签与收起的草稿' : '查看所有标签'}
          onClick={() => setMenu(menu === 'tabs' ? null : 'tabs')}
        >
          <span>{closedDrafts.length ? `草稿 ${closedDrafts.length}` : '更多'}</span>
          <ChevronDown size={11} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon"
          data-action="new-tab"
          title="新建会话标签"
          aria-label="新建会话标签"
          onClick={() => actions.newDraft()}
        >
          <Plus size={14} aria-hidden="true" />
        </button>
        {menu === 'tabs' ? (
          <div
            className="studio-menu studio-menu--tabs"
            role="menu"
            aria-label="打开的标签"
            data-studio-menu
            onKeyDown={onMenuKeyDown}
          >
            {closedDrafts.length ? <small className="studio-menu__scope">已收起的草稿</small> : null}
            {closedDrafts.map((key) => (
              <button key={key} type="button" role="menuitem" className="modal-row"
                onClick={() => {
                  setMenu(null)
                  actions.setActiveTab(key)
                }}>
                <PenLine size={14} aria-hidden="true" />
                <b className="ellipsis flex">{tabTitle(key, projections, conversations, drafts, tabs)}</b>
                <small>恢复</small>
              </button>
            ))}
            {closedDrafts.length ? <small className="studio-menu__scope">打开的标签</small> : null}
            {tabs.length === 0 ? (
              <small className="studio-empty">暂无打开的标签</small>
            ) : (
              tabs.map((key) => {
                const current = key === activeTab
                const title = tabTitle(key, projections, conversations, drafts, tabs)
                const draft = drafts[key]
                const target = findTarget(targets, draft?.targetKey)
                const context = resolveScope({ activeTab: key, projections, drafts, conversations, projects, spaces })
                const updatedAt = projections[key]?.conversation.updatedAt
                  ?? conversations.find((item) => item.conversation.id === key)?.conversation.updatedAt
                const subtitle = [
                  context.projectNames.join('、') || context.spaceName,
                  target?.name,
                  formatShortTime(updatedAt),
                ].filter(Boolean).join(' · ')
                return (
                  <button
                    key={key}
                    type="button"
                    role="menuitem"
                    className="modal-row"
                    aria-current={current}
                    title={[title, subtitle, isDraftKey(key) ? '草稿' : key].filter(Boolean).join(' · ')}
                    onClick={() => {
                      setMenu(null)
                      actions.setActiveTab(key)
                    }}
                  >
                    {isDraftKey(key) ? <PenLine size={14} aria-hidden="true" /> : <MessageSquare size={14} aria-hidden="true" />}
                    <span className="stack flex">
                      <b className="ellipsis">{title}</b>
                      {subtitle ? <small className="ellipsis">{subtitle}</small> : null}
                    </span>
                    {current ? <span className="dot" aria-hidden="true" /> : null}
                  </button>
                )
              })
            )}
            <button
              type="button"
              role="menuitem"
              className="modal-row"
              onClick={() => {
                setMenu(null)
                actions.newDraft()
              }}
            >
              <Plus size={14} aria-hidden="true" />
              <span className="flex">新建会话</span>
              <kbd>{modLabel('N')}</kbd>
            </button>
          </div>
        ) : null}
      </div>

      <div className="chrome-right">
        <button
          type="button"
          className="title-project"
          aria-haspopup="menu"
          aria-expanded={menu === 'projects'}
          title={`操作项目：${operationProjectLabel}；会话筛选：${activeProjectFilter || '全部'}`}
          data-operation-project={operationProjectLabel}
          data-conversation-filter={activeProjectFilter || '全部'}
          onClick={() => setMenu(menu === 'projects' ? null : 'projects')}
        >
          {activeProjectFilter ? <Funnel size={15} aria-hidden="true" /> : <Folder size={15} aria-hidden="true" />}
          <span className="title-project-fields">
            <span className="title-project-field">
              <small>操作</small>
              <b className="ellipsis">{operationProjectLabel}</b>
            </span>
            <span className="title-project-field">
              <small>筛选</small>
              <b className="ellipsis">{activeProjectFilter || '全部'}</b>
            </span>
          </span>
          <ChevronDown size={11} aria-hidden="true" />
        </button>
        {menu === 'projects' ? (
          <div
            className="studio-menu studio-menu--projects"
            role="menu"
            aria-label="会话筛选（不改变操作项目）"
            data-studio-menu
            onKeyDown={onMenuKeyDown}
          >
            <small className="studio-menu__scope">
              仅筛选会话；当前操作项目：{operationProjectLabel}
            </small>
            <button
              type="button"
              role="menuitem"
              className="modal-row"
              aria-current={!activeProjectFilter}
              onClick={() => {
                setMenu(null)
                actions.setProjectFilter(null)
              }}
            >
              <Layers size={14} aria-hidden="true" />
              <span className="flex">全部项目</span>
              {!activeProjectFilter ? <Check size={13} aria-hidden="true" /> : null}
            </button>
            {projects.map((project) => {
              const selected = activeProjectFilter === project.code
              return (
                <button
                  key={project.id}
                  type="button"
                  role="menuitem"
                  className="modal-row"
                  aria-current={selected}
                  title={`${project.name} · ${project.path}`}
                  onClick={() => {
                    setMenu(null)
                    actions.setProjectFilter(selected ? null : project.code)
                  }}
                >
                  <Folder size={14} aria-hidden="true" />
                  <span className="stack flex">
                    <b className="ellipsis">{project.name || project.code}</b>
                    <small className="ellipsis">
                      {project.code}
                      {project.branch ? ` · ${project.branch}` : ''}
                    </small>
                  </span>
                  {selected ? <Check size={13} aria-hidden="true" /> : null}
                </button>
              )
            })}
            {projects.length === 0 ? <small className="studio-empty">还没有项目</small> : null}
            <button
              type="button"
              role="menuitem"
              className="modal-row studio-menu__action"
              onClick={() => {
                setMenu(null)
                onAddProject?.()
              }}
            >
              <FolderPlus size={14} aria-hidden="true" />
              <span className="flex">添加项目</span>
            </button>
          </div>
        ) : null}
        <button
          type="button"
          className="icon title-theme-toggle"
          data-action="theme"
          aria-label={light ? '切换至深色主题' : '切换至浅色主题'}
          title={light ? '切换至深色主题' : '切换至浅色主题'}
          onClick={actions.toggleTheme}
        >
          {light ? <Moon aria-hidden="true" /> : <Sun aria-hidden="true" />}
        </button>
        <button
          type="button"
          className="icon title-bench-toggle"
          data-action="bench"
          aria-expanded={benchOpen}
          aria-controls="hBench"
          aria-pressed={benchOpen}
          aria-label={benchOpen ? '收起工作台' : '展开工作台'}
          title={`${benchOpen ? '收起' : '展开'}工作台 · ${modLabel('Alt B')}`}
          onClick={toggleBenchPane}
        >
          <PanelLeft aria-hidden="true" />
        </button>
        <div className="traffic" role="group" aria-label="窗口控制">
          <button type="button" data-name="min" title="最小化" aria-label="最小化" onClick={minimizeWindow}>
            <Minus aria-hidden="true" />
          </button>
          <button
            type="button"
            data-name="max"
            title="最大化 / 还原窗口"
            aria-label="最大化 / 还原窗口"
            onClick={toggleMaximize}
          >
            <Square aria-hidden="true" />
          </button>
          <button type="button" data-name="close" title="关闭窗口" aria-label="关闭窗口" onClick={closeWindow}>
            <X aria-hidden="true" />
          </button>
        </div>
      </div>
    </header>
  )
}
