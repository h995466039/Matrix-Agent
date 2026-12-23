import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { FolderGit2, MessageSquare, Search, Target, X } from 'lucide-react'
import { apiErrorMessage, listStudioTargets } from '../../api'
import type { Locale, Project, StudioTarget, WorkConversationListItem } from '../../types'

function t(locale: Locale, zh: string, en: string): string {
  return locale === 'zh' ? zh : en
}

type QuickSwitchItem =
  | { key: string; kind: 'conversation'; label: string; detail: string; conversationId: string }
  | { key: string; kind: 'target'; label: string; detail: string }
  | { key: string; kind: 'project'; label: string; detail: string }

interface QuickSwitchGroup {
  key: string
  label: string
  items: QuickSwitchItem[]
}

export interface StudioQuickSwitchProps {
  open: boolean
  locale: Locale
  conversations: WorkConversationListItem[]
  projects: Project[]
  onClose: () => void
  onNavigate: (conversationId?: string) => void
}

function targetKindLabel(kind: StudioTarget['kind'], locale: Locale): string {
  if (kind === 'model') return t(locale, '模型', 'Model')
  if (kind === 'engine') return t(locale, '引擎', 'Engine')
  if (kind === 'agent') return t(locale, '智能体', 'Agent')
  if (kind === 'bot') return 'Bot'
  return 'Matrix'
}

function conversationStateLabel(state: string, locale: Locale): string {
  if (state === 'active') return t(locale, '活跃', 'Active')
  if (state === 'paused') return t(locale, '已暂停', 'Paused')
  if (state === 'archived') return t(locale, '已归档', 'Archived')
  if (state === 'canceled') return t(locale, '已取消', 'Canceled')
  return state
}

export function StudioQuickSwitch({
  open,
  locale,
  conversations,
  projects,
  onClose,
  onNavigate,
}: StudioQuickSwitchProps) {
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const [targets, setTargets] = useState<StudioTarget[]>([])
  const [targetsLoading, setTargetsLoading] = useState(false)
  const [targetsError, setTargetsError] = useState('')
  const inputRef = useRef<HTMLInputElement | null>(null)
  const listboxId = useId()

  useEffect(() => {
    if (!open) return
    setQuery('')
    setActiveIndex(0)
    setTargetsError('')
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [open])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setTargetsLoading(true)
    setTargetsError('')
    void listStudioTargets({ limit: 100 })
      .then((result) => {
        if (cancelled) return
        setTargets(Array.isArray(result.items) ? result.items : [])
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setTargetsError(apiErrorMessage(error, locale))
      })
      .finally(() => {
        if (!cancelled) setTargetsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, locale])

  const groups = useMemo<QuickSwitchGroup[]>(() => {
    const needle = query.trim().toLowerCase()
    const matches = (...values: string[]) =>
      !needle || values.some((value) => value.toLowerCase().includes(needle))

    const conversationItems: QuickSwitchItem[] = conversations
      .filter((item) =>
        matches(item.conversation.title, item.primaryProjectCode ?? '', item.conversation.id),
      )
      .slice(0, 20)
      .map((item) => ({
        key: `conversation:${item.conversation.id}`,
        kind: 'conversation',
        label: item.conversation.title,
        detail: `${item.primaryProjectCode ?? t(locale, '无项目', 'No project')} · ${conversationStateLabel(item.conversation.state, locale)}`,
        conversationId: item.conversation.id,
      }))

    const targetItems: QuickSwitchItem[] = targets
      .filter((target) => matches(target.name, target.kind, target.id, target.bio ?? ''))
      .slice(0, 30)
      .map((target) => ({
        key: `target:${target.kind}:${target.id}:${target.version}`,
        kind: 'target',
        label: target.name,
        detail: `${targetKindLabel(target.kind, locale)} · ${target.id}`,
      }))

    const projectItems: QuickSwitchItem[] = projects
      .filter((project) => matches(project.code, project.name, project.id))
      .map((project) => ({
        key: `project:${project.id}`,
        kind: 'project',
        label: `${project.code} · ${project.name}`,
        detail: t(locale, `项目 ${project.id}`, `Project ${project.id}`),
      }))

    return [
      { key: 'conversations', label: t(locale, '最近会话', 'Recent conversations'), items: conversationItems },
      { key: 'targets', label: t(locale, 'Studio 目标', 'Studio targets'), items: targetItems },
      { key: 'projects', label: t(locale, '项目', 'Projects'), items: projectItems },
    ].filter((group) => group.items.length > 0)
  }, [conversations, locale, projects, query, targets])

  const flatItems = useMemo(() => groups.flatMap((group) => group.items), [groups])
  const safeIndex = flatItems.length ? Math.min(Math.max(activeIndex, 0), flatItems.length - 1) : 0
  const optionId = (index: number) => `${listboxId}-option-${index}`

  useEffect(() => {
    if (!open || !flatItems.length) return
    const element = document.getElementById(`${listboxId}-option-${safeIndex}`)
    element?.scrollIntoView({ block: 'nearest' })
  }, [open, safeIndex, listboxId, flatItems.length])

  if (!open) return null

  const select = (item: QuickSwitchItem | undefined) => {
    if (!item) return
    onClose()
    if (item.kind === 'conversation') onNavigate(item.conversationId)
    else onNavigate(undefined)
  }

  const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (flatItems.length) setActiveIndex((safeIndex + 1) % flatItems.length)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (flatItems.length) setActiveIndex((safeIndex - 1 + flatItems.length) % flatItems.length)
      return
    }
    if (event.key === 'Home') {
      event.preventDefault()
      if (flatItems.length) setActiveIndex(0)
      return
    }
    if (event.key === 'End') {
      event.preventDefault()
      if (flatItems.length) setActiveIndex(flatItems.length - 1)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      select(flatItems[safeIndex])
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
      return
    }
    if (event.key === 'Tab') event.preventDefault()
  }

  return (
    <div
      className="v5-modal-backdrop studio-quick-switch-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        className="v5-modal studio-quick-switch-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t(locale, '快速切换', 'Quick switch')}
        data-testid="studio-quick-switch"
      >
        <div className="studio-quick-switch-search">
          <Search size={15} aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={listboxId}
            aria-autocomplete="list"
            aria-activedescendant={flatItems.length ? optionId(safeIndex) : undefined}
            aria-label={t(locale, '搜索会话、Studio 目标或项目', 'Search conversations, Studio targets or projects')}
            placeholder={t(locale, '搜索会话、Studio 目标或项目…', 'Search conversations, Studio targets or projects…')}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              setActiveIndex(0)
            }}
            onKeyDown={onInputKeyDown}
            data-testid="studio-quick-switch-input"
          />
          <button
            type="button"
            className="v5-icon-button"
            onClick={onClose}
            aria-label={t(locale, '关闭快速切换', 'Close quick switch')}
            title={t(locale, '关闭 (Esc)', 'Close (Esc)')}
          >
            <X size={14} />
          </button>
        </div>
        <div
          id={listboxId}
          className="studio-quick-switch-results"
          role="listbox"
          aria-label={t(locale, '快速切换结果', 'Quick switch results')}
        >
          {targetsLoading && targets.length === 0 && (
            <div className="studio-quick-switch-loading" role="status">
              {t(locale, '正在加载 Studio 目标…', 'Loading Studio targets…')}
            </div>
          )}
          {groups.map((group) => (
            <div
              key={group.key}
              className="studio-quick-switch-group"
              role="group"
              aria-label={group.label}
            >
              <div className="studio-quick-switch-group-label">{group.label}</div>
              {group.items.map((item) => {
                const index = flatItems.indexOf(item)
                const active = index === safeIndex
                return (
                  <button
                    key={item.key}
                    id={optionId(index)}
                    type="button"
                    role="option"
                    aria-selected={active}
                    tabIndex={-1}
                    className="studio-quick-switch-item"
                    data-active={active ? 'true' : 'false'}
                    data-testid={`studio-quick-switch-item-${item.kind}-${index}`}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => select(item)}
                  >
                    <span className="studio-quick-switch-item-icon" aria-hidden="true">
                      {item.kind === 'conversation' ? (
                        <MessageSquare size={15} />
                      ) : item.kind === 'target' ? (
                        <Target size={15} />
                      ) : (
                        <FolderGit2 size={15} />
                      )}
                    </span>
                    <span className="studio-quick-switch-item-copy">
                      <span className="studio-quick-switch-item-label">{item.label}</span>
                      <span className="studio-quick-switch-item-detail">{item.detail}</span>
                    </span>
                  </button>
                )
              })}
            </div>
          ))}
          {!targetsLoading && flatItems.length === 0 && (
            <div className="studio-quick-switch-empty" role="status">
              {t(locale, '没有匹配的会话、Studio 目标或项目。', 'No matching conversations, Studio targets or projects.')}
            </div>
          )}
        </div>
        <div className="studio-quick-switch-foot">
          <span><kbd>↑</kbd><kbd>↓</kbd> {t(locale, '选择', 'Select')}</span>
          <span><kbd>Enter</kbd> {t(locale, '打开', 'Open')}</span>
          <span><kbd>Esc</kbd> {t(locale, '关闭', 'Close')}</span>
          {targetsError && (
            <span className="studio-quick-switch-error" role="status" title={targetsError}>
              {t(locale, '目标目录加载失败', 'Could not load targets')}
            </span>
          )}
        </div>
      </div>
    </div>
  )
}
