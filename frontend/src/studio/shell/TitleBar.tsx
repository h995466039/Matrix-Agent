import {
  useCallback,
  useEffect,
  useRef,
  useState,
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
  Clock,
  Folder,
  GitBranch,
  Globe,
  Layers,
  MessageSquare,
  Minus,
  Moon,
  PanelLeft,
  PenLine,
  Plus,
  Search,
  Square,
  Sun,
  Terminal,
  X,
} from 'lucide-react'
import { useStudio, useStudioActions } from '../store'
import { isDraftKey } from '../types'
import { modLabel, resolveScope, tabTitle } from './utils'

interface DesktopBridge {
  minimize?: () => void
  toggleMaximize?: () => void
  close?: () => void
}

function getDesktopBridge(): DesktopBridge | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as unknown as { relayDesktop?: DesktopBridge }).relayDesktop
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

interface TitleBarProps {
  barRef: RefObject<HTMLElement | null>
  navSlot: number
  toolsSlot: number
}

export default function TitleBar({ barRef, navSlot, toolsSlot }: TitleBarProps) {
  const tabs = useStudio((state) => state.tabs)
  const activeTab = useStudio((state) => state.activeTab)
  const projections = useStudio((state) => state.projections)
  const conversations = useStudio((state) => state.conversations)
  const drafts = useStudio((state) => state.drafts)
  const projects = useStudio((state) => state.projects)
  const spaces = useStudio((state) => state.spaces)
  const activeProjectFilter = useStudio((state) => state.activeProjectFilter)
  const navOpen = useStudio((state) => state.navOpen)
  const benchOpen = useStudio((state) => state.benchOpen)
  const benchTab = useStudio((state) => state.benchTab)
  const theme = useStudio((state) => state.theme)
  const actions = useStudioActions()

  const [menu, setMenu] = useState<'tabs' | 'projects' | null>(null)
  const activeTabRef = useRef<HTMLDivElement | null>(null)

  const { canBack, canForward, goBack, goForward } = useTabHistory(activeTab, actions.setActiveTab)

  const scope = resolveScope({
    activeTab,
    projections,
    drafts,
    conversations,
    projects,
    spaces,
    activeProjectFilter,
  })

  useEffect(() => {
    activeTabRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeTab, tabs.length])

  useEffect(() => {
    if (!menu) return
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
    if (next && benchOpen && typeof window !== 'undefined' && window.matchMedia('(max-width: 1130px)').matches) {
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

  const openBenchTab = (tab: 'git' | 'terminal' | 'browser') => {
    if (typeof window !== 'undefined' && window.matchMedia('(max-width: 830px)').matches && navOpen) {
      actions.toggleNav(false)
    }
    actions.setBenchTab(tab)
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
    if (nextKey && nextKey !== activeTab) actions.setActiveTab(nextKey)
    window.requestAnimationFrame(() => {
      document.querySelector<HTMLElement>('#bar .title-tab.current [role="tab"]')?.focus()
    })
  }

  const tabMarker = (key: string) => {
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
        <div className="traffic">
          <button type="button" data-name="close" title="关闭窗口" aria-label="关闭窗口" onClick={closeWindow}>
            <X aria-hidden="true" />
          </button>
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
        </div>
        <strong data-tauri-drag-region>Matrix</strong>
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
          aria-label={`快速切换 · ${modLabel('K')}`}
          title={`快速切换 · ${modLabel('K')}`}
          onClick={openQuickSwitch}
        >
          <Search aria-hidden="true" />
        </button>
      </div>

      <div className="title-center" data-tauri-drag-region>
        <div
          className="title-tabs"
          role="tablist"
          aria-label="会话标签"
          onKeyDown={onTabStripKeyDown}
        >
          {tabs.map((key) => {
            const current = key === activeTab
            const title = tabTitle(key, projections, conversations, drafts)
            return (
              <div
                key={key}
                ref={current ? activeTabRef : undefined}
                className={`title-tab${current ? ' current' : ''}`}
                role="presentation"
              >
                <button
                  type="button"
                  className="tab-name"
                  role="tab"
                  aria-selected={current}
                  tabIndex={current ? 0 : -1}
                  aria-controls="desk"
                  data-action="tab"
                  data-name={key}
                  title={title}
                  onClick={() => actions.setActiveTab(key)}
                >
                  {tabMarker(key)}
                  <span className="ellipsis">{title}</span>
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
          type="button"
          data-action="tab-list"
          aria-label="查看所有标签"
          aria-haspopup="menu"
          aria-expanded={menu === 'tabs'}
          title="查看所有标签"
          hidden={tabs.length <= 1}
          onClick={() => setMenu(menu === 'tabs' ? null : 'tabs')}
        >
          <span>更多</span>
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
          <div className="studio-menu studio-menu--tabs" role="menu" aria-label="打开的标签" data-studio-menu>
            {tabs.length === 0 ? (
              <small className="studio-empty">暂无打开的标签</small>
            ) : (
              tabs.map((key) => {
                const current = key === activeTab
                const title = tabTitle(key, projections, conversations, drafts)
                return (
                  <button
                    key={key}
                    type="button"
                    role="menuitem"
                    className="modal-row"
                    aria-current={current}
                    title={title}
                    onClick={() => {
                      setMenu(null)
                      actions.setActiveTab(key)
                    }}
                  >
                    <MessageSquare size={14} aria-hidden="true" />
                    <span className="ellipsis flex">{title}</span>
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
          title={`切换项目 · ${scope.title}`}
          onClick={() => setMenu(menu === 'projects' ? null : 'projects')}
        >
          <Folder size={15} aria-hidden="true" />
          <span className="ellipsis">{scope.title}</span>
          <ChevronDown size={11} aria-hidden="true" />
        </button>
        {menu === 'projects' ? (
          <div className="studio-menu studio-menu--projects" role="menu" aria-label="切换项目" data-studio-menu>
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
          </div>
        ) : null}
        <button
          type="button"
          className="icon"
          data-action="theme"
          aria-label={light ? '切换至深色主题' : '切换至白色主题'}
          title={light ? '切换至深色主题' : '切换至白色主题'}
          onClick={actions.toggleTheme}
        >
          {light ? <Moon aria-hidden="true" /> : <Sun aria-hidden="true" />}
        </button>
        <button
          type="button"
          className="icon"
          data-action="studio"
          data-name="git"
          aria-pressed={benchOpen && benchTab === 'git'}
          aria-label="Git"
          title="Git"
          onClick={() => openBenchTab('git')}
        >
          <GitBranch aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon"
          data-action="studio"
          data-name="terminal"
          aria-pressed={benchOpen && benchTab === 'terminal'}
          aria-label={`终端 · ${modLabel('`')}`}
          title={`终端 · ${modLabel('`')}`}
          onClick={() => openBenchTab('terminal')}
        >
          <Terminal aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon"
          data-action="studio"
          data-name="browser"
          aria-pressed={benchOpen && benchTab === 'browser'}
          aria-label="浏览器"
          title="浏览器"
          onClick={() => openBenchTab('browser')}
        >
          <Globe aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon"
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
      </div>
    </header>
  )
}
