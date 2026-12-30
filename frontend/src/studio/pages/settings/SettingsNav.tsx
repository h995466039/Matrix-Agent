import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, SyntheticEvent } from 'react'
import {
  ArrowLeft,
  Bot,
  BrainCircuit,
  Boxes,
  ChevronDown,
  Clock,
  Cpu,
  Download,
  Globe,
  Keyboard,
  Library,
  PanelLeft,
  Search,
  Shield,
  ShieldCheck,
  Sun,
  Terminal,
  Users,
  Workflow,
  X,
  type LucideIcon,
} from 'lucide-react'
import type { StudioPage } from '../../types'
import { macShortcuts } from '../../shortcuts'
import { useSettingsDirtyState } from './settingsGuard'
import {
  countSettingsMatches,
  filterSettingsGroups,
  formatSettingsSearchStatus,
  isSettingsSearchShortcut,
  normalizeSettingsQuery,
  settingsSearchHitDetail,
} from './settingsUx'
import './settings-ux.css'

export interface SettingsNavItem {
  key: string
  label: string
  icon: LucideIcon
  keywords: string
  external?: StudioPage
}

export interface SettingsNavGroup {
  heading: string
  items: SettingsNavItem[]
}

export interface SettingsNavSelectionTarget {
  query?: string
  detail?: string
}

/** Mirrors the prototype's settingGroups order and search keywords. */
export const SETTINGS_GROUPS: SettingsNavGroup[] = [
  {
    heading: '界面',
    items: [
      {
        key: 'look',
        label: '外观',
        icon: Sun,
        keywords:
          '主题 白色 深色 跟随系统 字号 文字大小 阅读 动效 动画 reduced motion 预览 排版 恢复默认',
      },
      {
        key: 'layout',
        label: '窗口与侧栏',
        icon: PanelLeft,
        keywords:
          '导航 工作台 左侧栏 右侧栏 侧边栏 展开 宽度 滑块 自动 恢复默认布局 面板 当前工作台页签 记忆 终端 编辑器 SSH 抽屉',
      },
      {
        key: 'keys',
        label: '快捷键',
        icon: Keyboard,
        keywords:
          '键盘 命令 搜索 切换 发送 引用 插话 快捷键帮助 Ctrl F Ctrl+F Cmd F ⌘ F Alt 上一条 下一条 我的消息 快捷键 ? Esc 关闭 弹层 搜索快捷键',
      },
    ],
  },
  {
    heading: '智能与模型',
    items: [
      {
        key: 'bots',
        label: 'Bots',
        icon: Bot,
        keywords: '机器人 助手 角色 模板 提示词 工具 项目 权限',
      },
      {
        key: 'permissions',
        label: '会话权限',
        icon: ShieldCheck,
        keywords:
          '权限 ask accept_edits approve_for_me full_access 会话 默认 新会话 审批 工具 批准 自动执行 询问批准 完全访问',
      },
      {
        key: 'agents',
        label: '智能体 · Agents',
        icon: Users,
        keywords: 'Agent 成员 Pi DSH 引擎 harness 职责 提示词 权限 请求',
      },
      {
        key: 'models',
        label: '模型',
        icon: Cpu,
        keywords: '模型 引擎 GPT DeepSeek 默认 多模态 推理强度 视觉 图片 探测 上下文',
      },
      {
        key: 'system-one',
        label: 'System One',
        icon: BrainCircuit,
        keywords: '决策 模型 Laya Jev 本地 拆分 分配 分诊 模型协作 预览 任务流 路由',
      },
      {
        key: 'providers',
        label: '供应商',
        icon: Globe,
        keywords: '探测 导入 接口 密钥 API OpenAI Anthropic Gemini Ollama DeepSeek provider',
      },
      {
        key: 'orca-import',
        label: '从 Orca 导入',
        icon: Download,
        keywords: 'Orca 导入 迁移 配置 项目 供应商 OpenCode 自动识别 一键',
      },
    ],
  },
  {
    heading: '协作',
    items: [
      {
        key: 'spaces',
        label: '协作空间',
        icon: Boxes,
        keywords: '项目 工作树 交换 目录 成员 绑定',
        external: 'spaces',
      },
      {
        key: 'orchestration',
        label: '编排',
        icon: Workflow,
        keywords: '流程 节点 依赖 运行 审批 多智能体 工作流',
        external: 'orchestration',
      },
      {
        key: 'automations',
        label: '自动化',
        icon: Clock,
        keywords: '提醒 Bot 通知 任务 触发 定时',
        external: 'automations',
      },
    ],
  },
  {
    heading: '开发环境',
    items: [
      {
        key: 'ssh',
        label: 'SSH 主机',
        icon: Terminal,
        keywords: '终端 远程 连接 主机 密钥 ssh',
      },
      {
        key: 'library',
        label: '技能库',
        icon: Library,
        keywords: 'Skills MCP 服务器 工具 命令 作用范围 授权',
        external: 'library',
      },
      {
        key: 'access',
        label: '权限与连接',
        icon: Shield,
        keywords:
          'MCP 范围 安全 工作树 授权 离线 项目 成员 权限 连接 刷新 统计 筛选会话 重试',
      },
    ],
  },
]

export const ALL_SETTINGS_ITEMS = SETTINGS_GROUPS.flatMap((group) => group.items)

/** Desktop keeps the sidebar open; compact windows collapse it to a rail like the prototype. */
export function useCompactSettingsNav() {
  const [compact, setCompact] = useState(() => {
    try {
      return window.matchMedia('(max-width: 555px)').matches
    } catch {
      return false
    }
  })
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return window.matchMedia('(max-width: 555px)').matches
    } catch {
      return false
    }
  })

  useEffect(() => {
    const media = window.matchMedia('(max-width: 555px)')
    const update = () => {
      setCompact(media.matches)
      setCollapsed(media.matches)
    }
    update()
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])

  return { compact, collapsed, setCollapsed }
}

export function SettingsNav({
  activeKey,
  onSelect,
  collapsed,
  onCollapsedChange,
  onBack,
  ariaLabel = '设置分类',
}: {
  activeKey: string
  onSelect: (item: SettingsNavItem, target?: SettingsNavSelectionTarget) => void
  collapsed: boolean
  onCollapsedChange: (next: boolean) => void
  onBack: () => void
  ariaLabel?: string
}) {
  const [query, setQuery] = useState('')
  const [closedGroups, setClosedGroups] = useState<Set<string>>(() => new Set())
  const inputRef = useRef<HTMLInputElement>(null)
  const navRef = useRef<HTMLElement>(null)
  const pendingFocusRef = useRef(false)
  const restoreCollapsedRef = useRef(false)
  const dirtyState = useSettingsDirtyState()

  const normalized = normalizeSettingsQuery(query)
  const visibleGroups = useMemo(
    () => filterSettingsGroups<SettingsNavItem>(SETTINGS_GROUPS, query),
    [query],
  )
  const matchCount = useMemo(() => countSettingsMatches(visibleGroups), [visibleGroups])
  const statusText = formatSettingsSearchStatus(query, matchCount)

  const openGroupFor = useCallback((key: string) => {
    const group = SETTINGS_GROUPS.find((entry) => entry.items.some((item) => item.key === key))
    if (!group) return
    setClosedGroups((current) => {
      if (!current.has(group.heading)) return current
      const next = new Set(current)
      next.delete(group.heading)
      return next
    })
  }, [])

  // Whenever the active section changes (deep link, external store update, or
  // compact selection), reveal the group that owns it.
  useEffect(() => {
    openGroupFor(activeKey)
  }, [activeKey, openGroupFor])

  useEffect(() => {
    if (collapsed || normalized) return
    const nav = navRef.current
    const list = nav?.querySelector<HTMLElement>('#prefCategories')
    if (!list) return
    const revealActive = () => {
      const item = list.querySelector<HTMLElement>('[aria-current="true"]')
      item?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
    revealActive()
    const observer = new ResizeObserver(revealActive)
    observer.observe(list)
    return () => observer.disconnect()
  }, [activeKey, collapsed, normalized])

  const focusSearch = useCallback(
    (selectText = true) => {
      const input = inputRef.current
      if (!input) return false
      if (input.getClientRects().length === 0) {
        pendingFocusRef.current = true
        if (collapsed) {
          restoreCollapsedRef.current = true
          onCollapsedChange(false)
        }
        return false
      }
      input.focus({ preventScroll: true })
      if (selectText) input.select()
      return true
    },
    [collapsed, onCollapsedChange],
  )

  useEffect(() => {
    if (collapsed || !pendingFocusRef.current) return
    pendingFocusRef.current = false
    const input = inputRef.current
    if (!input) return
    input.focus({ preventScroll: true })
    input.select()
  }, [collapsed])

  const clearSearch = useCallback(() => {
    setQuery('')
    const input = inputRef.current
    if (input && input.getClientRects().length > 0) {
      input.focus({ preventScroll: true })
    }
  }, [])

  // Escape inside the search field clears a non-empty query without letting the
  // native dialog cancel request (or a compact drawer) close the page.
  useEffect(() => {
    if (!query) return
    const handleEscapeCapture = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return
      const input = inputRef.current
      if (!input || event.target !== input || !input.value) return
      event.preventDefault()
      event.stopPropagation()
      setQuery('')
    }
    window.addEventListener('keydown', handleEscapeCapture, true)
    return () => window.removeEventListener('keydown', handleEscapeCapture, true)
  }, [query])

  // Settings search owns Ctrl/Cmd+Shift+F globally. "/" is intentionally
  // scoped to the navigation itself so Ctrl/Cmd+F remains available to the
  // active settings pane (notably the shortcut filter).
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return
      const inSettingsNav = Boolean(
        navRef.current && document.activeElement && navRef.current.contains(document.activeElement),
      )
      if (!isSettingsSearchShortcut(event, inSettingsNav)) return
      if (typeof document !== 'undefined' && document.querySelectorAll('dialog[open]').length > 1) {
        return
      }
      event.preventDefault()
      focusSearch(true)
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [focusSearch])

  const restoreCollapsedAfterSearch = () => {
    if (!restoreCollapsedRef.current) return
    restoreCollapsedRef.current = false
    onCollapsedChange(true)
  }

  const selectItem = (item: SettingsNavItem, detail?: string) => {
    const target: SettingsNavSelectionTarget | undefined = normalized
      ? { query: normalized, detail }
      : undefined
    setQuery('')
    openGroupFor(item.key)
    onSelect(item, target)
    restoreCollapsedAfterSearch()
  }

  const focusFirstVisibleNavButton = () => {
    const root = navRef.current
    if (!root) return
    const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>('.pref-category button'))
    const first = buttons.find((button) => button.getClientRects().length > 0 && !button.disabled)
    if (!first) return
    first.focus({ preventScroll: true })
    if (typeof first.scrollIntoView === 'function') first.scrollIntoView({ block: 'nearest' })
  }

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      if (query) {
        event.preventDefault()
        event.stopPropagation()
        setQuery('')
      } else {
        event.preventDefault()
        event.stopPropagation()
        event.currentTarget.blur()
        restoreCollapsedAfterSearch()
      }
      return
    }
    if (event.key === 'Enter') {
      const first = normalized ? visibleGroups[0]?.items[0] : undefined
      if (first) {
        event.preventDefault()
        selectItem(first, settingsSearchHitDetail(first.key, normalized, macShortcuts))
      }
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      focusFirstVisibleNavButton()
    }
  }

  const handleCategoryToggle = (heading: string, event: SyntheticEvent<HTMLDetailsElement>) => {
    if (normalized) return
    const open = event.currentTarget.open
    setClosedGroups((current) => {
      const next = new Set(current)
      if (open) next.delete(heading)
      else next.add(heading)
      return next
    })
  }

  return (
    <nav ref={navRef} aria-label={ariaLabel} className="prefs-nav">
      <div className="between pref-nav-head">
        <div className="row pref-nav-title">
          <b>设置</b>
          {dirtyState.dirty ? (
            <span
              className="settings-unsaved-pill"
              title={
                dirtyState.labels.length
                  ? `未保存的更改：${dirtyState.labels.join('、')}`
                  : '有未保存的更改'
              }
            >
              未保存
            </span>
          ) : null}
        </div>
        <button
          type="button"
          className="icon"
          aria-label={collapsed ? '展开设置导航' : '收起设置导航'}
          aria-expanded={!collapsed}
          title={collapsed ? '展开设置导航' : '收起设置导航'}
          onClick={() => {
            const next = !collapsed
            if (!next) setQuery('')
            restoreCollapsedRef.current = false
            onCollapsedChange(next)
          }}
        >
          <PanelLeft size={16} />
        </button>
      </div>
      {collapsed ? (
        <button
          type="button"
          className="icon pref-rail-search"
          aria-label="搜索设置"
          title={`搜索设置 · ${macShortcuts ? '⌘ ⇧ F' : 'Ctrl Shift F'}`}
          onClick={() => {
            restoreCollapsedRef.current = true
            pendingFocusRef.current = true
            onCollapsedChange(false)
          }}
        >
          <Search size={16} aria-hidden="true" />
        </button>
      ) : null}
      <div
        className="pref-search"
        role="search"
        onClick={(event) => {
          if (event.target !== inputRef.current) inputRef.current?.focus({ preventScroll: true })
        }}
      >
        <Search size={16} aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={handleSearchKeyDown}
          placeholder="搜索设置"
          aria-label="搜索设置"
          aria-controls="prefCategories"
          aria-describedby="prefSearchCount"
          autoComplete="off"
          spellCheck={false}
        />
        {query ? (
          <button
            type="button"
            className="pref-search-clear"
            aria-label="清除搜索"
            title="清除搜索 · Esc"
            onClick={(event) => {
              event.stopPropagation()
              clearSearch()
            }}
          >
            <X size={13} aria-hidden="true" />
          </button>
        ) : (
          <kbd title="展开并搜索设置">{macShortcuts ? '⌘ ⇧ F' : 'Ctrl Shift F'}</kbd>
        )}
      </div>
      <p
        id="prefSearchCount"
        className="pref-search-count"
        data-active={query.trim() ? 'true' : undefined}
        aria-live="polite"
        role="status"
      >
        {statusText || '搜索设置'}
      </p>
      <div className="pref-categories" id="prefCategories">
        {visibleGroups.map((group) => (
          <details
            className="pref-category"
            open={normalized ? true : !closedGroups.has(group.heading)}
            onToggle={(event) => handleCategoryToggle(group.heading, event)}
            key={group.heading}
          >
            <summary>
              {group.heading}
              <ChevronDown size={12} />
            </summary>
            {group.items.map((item) => {
              const ItemIcon = item.icon
              const hitDetail = settingsSearchHitDetail(item.key, query, macShortcuts)
              return (
                <button
                  type="button"
                  key={item.key}
                  title={item.label}
                  aria-label={item.label}
                  aria-current={activeKey === item.key ? 'true' : undefined}
                  onClick={() => selectItem(item, hitDetail || undefined)}
                >
                  <ItemIcon size={17} />
                  <span className="pref-nav-item-copy">
                    <span>{item.label}</span>
                    {hitDetail ? <small>{hitDetail}</small> : null}
                  </span>
                </button>
              )
            })}
          </details>
        ))}
        {!collapsed && visibleGroups.length === 0 ? (
          <div className="page-nav-empty pref-no-match" role="status">
            <p>没有匹配的设置</p>
            <button type="button" className="btn" onClick={clearSearch}>
              清除搜索
            </button>
          </div>
        ) : null}
      </div>
      <button
        type="button"
        className="pref-back"
        aria-label="返回工作区"
        title="返回工作区"
        onClick={onBack}
      >
        <ArrowLeft size={16} />
        <span>返回工作区</span>
        <kbd>Esc</kbd>
      </button>
    </nav>
  )
}
