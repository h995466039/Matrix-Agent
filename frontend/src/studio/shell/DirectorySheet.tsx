import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  Check,
  Folder,
  FolderPlus,
  MessageSquare,
  PenLine,
  Search,
  Settings,
  SquarePen,
  X,
} from 'lucide-react'
import { useStudio, useStudioActions } from '../store'
import { findTarget, formatShortTime, isDraftKey, targetKeyOf } from '../types'
import type {
  ConversationProjection,
  StudioTarget,
  WorkConversationListItem,
} from '../../types'
import { reveal } from './motion'
import { firstLine } from './utils'
import { conversationMatchesTarget } from '../conversation/targetIdentity'

export type NavDirectoryRequest =
  | { kind: 'projects' }
  | { kind: 'chats'; projectCode?: string | null }
  | { kind: 'bots' }
  | { kind: 'threads'; targetKey: string; botName: string }

type DirectoryView =
  | { kind: 'projects' }
  | { kind: 'chats'; projectCode: string | null }
  | { kind: 'bots' }
  | { kind: 'threads'; targetKey: string; botName: string }

interface DirectorySheetProps {
  request: NavDirectoryRequest
  onClose: () => void
  onAddProject: () => void
}

interface DirectoryRow {
  key: string
  title: string
  detail: string
  tail: string
  mark: ReactNode
  current?: boolean
  run: () => void
}

interface BotDirectoryRow {
  key: string
  target: StudioTarget
  name: string
  detail: string
  tail: string
  drafts: number
}

function conversationMatchesProject(
  item: WorkConversationListItem,
  code: string | null,
  projects: Array<{ id: string; code: string }>,
  projections: Record<string, ConversationProjection>,
): boolean {
  if (!code) return true
  const project = projects.find((entry) => entry.code === code)
  if (item.primaryProjectCode === code) return true
  if (item.studio?.projectCodes.includes(code)) return true
  const projection = projections[item.conversation.id]
  if (!projection) return false
  if (project && projection.conversation.primaryProjectId === project.id) return true
  if (projection.members.some((member) => member.projectCode === code)) return true
  return Boolean(project && projection.bindings.some((binding) => binding.projectId === project.id))
}

function matchesQuery(query: string, parts: Array<string | null | undefined>): boolean {
  const term = query.trim().toLowerCase()
  if (!term) return true
  return parts.filter(Boolean).join(' ').toLowerCase().includes(term)
}

/**
 * Restore focus to the control that opened the sheet once it closes. If that
 * control disappeared (fit hid it, or the action opened another dialog/page),
 * fall back to the primary sidebar trigger and never steal focus from a newly
 * opened dialog.
 */
function restoreDirectoryFocus(opener: HTMLElement | null): void {
  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => {
      if (document.querySelector('dialog[open]')) return
      // If the chosen action intentionally moved focus (e.g. a fresh session
      // composer auto-focus), do not steal it back to the directory trigger.
      const active = document.activeElement
      if (
        active instanceof HTMLElement &&
        active !== document.body &&
        active !== document.documentElement &&
        (active.matches('input, textarea, select, [contenteditable="true"]') ||
          active.closest('.new-thread, .compose, dialog'))
      ) {
        return
      }
      const canRestore =
        opener &&
        opener.isConnected &&
        opener.getClientRects().length > 0 &&
        !opener.closest('[hidden], [inert]')
      if (canRestore) {
        opener.focus({ preventScroll: true })
        opener.scrollIntoView({ block: 'nearest' })
        return
      }
      const fallback = document.querySelector<HTMLElement>(
        '#hNav .create:not([hidden]), #hNav button:not([hidden]), #navRail button:not([hidden]), #bar [data-action="search"]',
      )
      fallback?.focus({ preventScroll: true })
    })
  })
}

export default function DirectorySheet({ request, onClose, onAddProject }: DirectorySheetProps) {
  const conversations = useStudio((state) => state.conversations)
  const projections = useStudio((state) => state.projections)
  const drafts = useStudio((state) => state.drafts)
  const tabs = useStudio((state) => state.tabs)
  const projects = useStudio((state) => state.projects)
  const targets = useStudio((state) => state.targets)
  const spaces = useStudio((state) => state.spaces)
  const activeTab = useStudio((state) => state.activeTab)
  const activeProjectFilter = useStudio((state) => state.activeProjectFilter)
  const actions = useStudioActions()

  const dialogRef = useRef<HTMLDialogElement | null>(null)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const [view, setView] = useState<DirectoryView>(() => {
    if (request.kind === 'chats') return { kind: 'chats', projectCode: request.projectCode ?? null }
    if (request.kind === 'threads') {
      return { kind: 'threads', targetKey: request.targetKey, botName: request.botName }
    }
    return request
  })
  const [query, setQuery] = useState('')

  // Native dialog lifecycle: open on mount, close on unmount/Esc and restore
  // focus to the opener (prototype modal close handler).
  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const onCancel = (event: Event) => {
      event.preventDefault()
      onCloseRef.current()
    }
    dialog.addEventListener('cancel', onCancel)
    if (!dialog.open) {
      try {
        dialog.showModal()
      } catch {
        dialog.setAttribute('open', '')
      }
    }
    return () => {
      dialog.removeEventListener('cancel', onCancel)
      if (dialog.open) dialog.close()
      restoreDirectoryFocus(opener)
    }
  }, [])

  // Move focus to the search field (or first row) on open and when drilling
  // into a project's chats / returning to all projects.
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      const dialog = dialogRef.current
      if (!dialog?.open) return
      const input = inputRef.current
      if (input) {
        input.focus({ preventScroll: true })
        input.select()
        return
      }
      dialog.querySelector<HTMLElement>('.modal-row')?.focus({ preventScroll: true })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [view])

  const project =
    view.kind === 'chats' && view.projectCode
      ? projects.find((entry) => entry.code === view.projectCode) ?? null
      : null

  const botTargets = useMemo(() => targets.filter((target) => target.kind === 'bot'), [targets])

  const botRows = useMemo<BotDirectoryRow[]>(() => {
    return botTargets
      .map((target) => {
        const key = targetKeyOf(target)
        const draftCount = tabs.filter((tab) => isDraftKey(tab) && drafts[tab]?.targetKey === key).length
        return {
          key,
          target,
          name: target.name,
          detail: target.bio || [target.harness, target.defaultModelId].filter(Boolean).join(' · ') || 'Bot',
          tail: draftCount > 0 ? `${draftCount} 个草稿` : '新会话',
          drafts: draftCount,
        }
      })
      .filter((row) =>
        matchesQuery(query, [row.name, row.detail, row.target.id, row.target.harness, row.target.defaultModelId]),
      )
  }, [botTargets, tabs, drafts, query])

  const projectRows = useMemo(() => {
    return projects
      .map((entry) => {
        const count = conversations.filter((item) =>
          conversationMatchesProject(item, entry.code, projects, projections),
        ).length
        return {
          project: entry,
          count,
          name: entry.name || entry.code,
          detail: [entry.code, entry.branch].filter(Boolean).join(' · ') || entry.path,
        }
      })
      .filter((row) => matchesQuery(query, [row.name, row.project.code, row.project.path, row.project.branch]))
  }, [projects, conversations, projections, query])

  const chatRows = useMemo<DirectoryRow[]>(() => {
    const code = view.kind === 'chats' ? view.projectCode : null
    const projectEntry = code ? projects.find((entry) => entry.code === code) ?? null : null
    const rows: DirectoryRow[] = []
    const seen = new Set<string>()

    for (const tab of tabs) {
      if (!isDraftKey(tab)) continue
      const draft = drafts[tab]
      if (!draft) continue
      if (code) {
        if (!projectEntry || !draft.projectIds.includes(projectEntry.id)) continue
      }
      const target = findTarget(targets, draft.targetKey)
      const projectNames = draft.projectIds
        .map((id) => projects.find((entry) => entry.id === id)?.name || '')
        .filter(Boolean)
      const title = firstLine(draft.body) || '新会话'
      const detail = [target?.name, projectNames.join(' + '), '草稿'].filter(Boolean).join(' · ')
      rows.push({
        key: `draft:${tab}`,
        title,
        detail,
        tail: '草稿',
        mark: <PenLine size={16} aria-hidden="true" />,
        current: tab === activeTab,
        run: () => actions.setActiveTab(tab),
      })
    }

    for (const item of conversations) {
      const id = item.conversation.id
      if (seen.has(id)) continue
      if (!conversationMatchesProject(item, code, projects, projections)) continue
      seen.add(id)
      const projection = projections[id]
      const title = projection?.conversation.title || item.conversation.title || '新会话'
      const space = item.conversation.spaceId
        ? spaces.find((entry) => entry.id === item.conversation.spaceId)
        : null
      const projectName = item.primaryProjectCode
        ? projects.find((entry) => entry.code === item.primaryProjectCode)?.name ?? item.primaryProjectCode
        : (item.studio?.projectCodes ?? []).join(' + ')
      const detail = [item.studio?.lastTargetName, space?.name, projectName].filter(Boolean).join(' · ') || '会话'
      const generation = projection?.studio?.activeGeneration
      const tail = generation
        ? '生成中'
        : item.activeAttemptCount > 0
          ? '运行中'
          : item.activeHoldId || item.pendingInputCount > 0
            ? '待处理'
            : formatShortTime(item.conversation.updatedAt)
      rows.push({
        key: `conversation:${id}`,
        title,
        detail,
        tail,
        mark: <MessageSquare size={16} aria-hidden="true" />,
        current: id === activeTab,
        run: () => {
          void actions.openConversation(id)
        },
      })
    }

    for (const tab of tabs) {
      if (isDraftKey(tab) || seen.has(tab)) continue
      if (code) {
        const projection = projections[tab]
        const matches =
          (projectEntry && projection?.conversation.primaryProjectId === projectEntry.id) ||
          Boolean(projection?.members.some((member) => member.projectCode === code)) ||
          Boolean(projection?.bindings.some((binding) => projectEntry && binding.projectId === projectEntry.id))
        if (!matches) continue
      }
      seen.add(tab)
      const projection = projections[tab]
      rows.push({
        key: `conversation:${tab}`,
        title: projection?.conversation.title || '新会话',
        detail: '打开的标签',
        tail: '',
        mark: <MessageSquare size={16} aria-hidden="true" />,
        current: tab === activeTab,
        run: () => {
          void actions.openConversation(tab)
        },
      })
    }

    return rows.filter((row) => matchesQuery(query, [row.title, row.detail, row.tail]))
  }, [
    view,
    tabs,
    drafts,
    targets,
    projects,
    conversations,
    projections,
    spaces,
    activeTab,
    query,
    actions,
  ])

  const threadRows = useMemo<DirectoryRow[]>(() => {
    if (view.kind !== 'threads') return []
    const rows: DirectoryRow[] = []
    const firstColon = view.targetKey.indexOf(':')
    const lastColon = view.targetKey.lastIndexOf(':')
    const targetKind = firstColon >= 0 ? view.targetKey.slice(0, firstColon) : ''
    const targetId =
      firstColon >= 0 && lastColon > firstColon
        ? view.targetKey.slice(firstColon + 1, lastColon)
        : ''
    for (const tab of tabs) {
      if (!isDraftKey(tab)) continue
      const draft = drafts[tab]
      if (!draft || draft.targetKey !== view.targetKey) continue
      const title = firstLine(draft.body) || '新会话'
      const projectNames = draft.projectIds
        .map((id) => projects.find((entry) => entry.id === id)?.name || '')
        .filter(Boolean)
      rows.push({
        key: `draft:${tab}`,
        title,
        detail: [projectNames.join(' + '), '草稿'].filter(Boolean).join(' · '),
        tail: tab === activeTab ? '当前' : '草稿',
        mark: <PenLine size={16} aria-hidden="true" />,
        current: tab === activeTab,
        run: () => actions.setActiveTab(tab),
      })
    }
    if (targetKind && targetId) {
      for (const item of conversations
        .filter(
          (entry) =>
            !entry.studio?.group &&
            conversationMatchesTarget(
              entry,
              targetKind,
              targetId,
              projections[entry.conversation.id],
            ),
        )
        .toSorted((left, right) =>
          right.conversation.updatedAt.localeCompare(left.conversation.updatedAt),
        )) {
        const id = item.conversation.id
        const projection = projections[id]
        const title =
          firstLine(projection?.conversation.title || item.conversation.title) || '新会话'
        const projectName = item.primaryProjectCode
          ? projects.find((entry) => entry.code === item.primaryProjectCode)?.name ||
            item.primaryProjectCode
          : (item.studio?.projectCodes ?? []).join(' + ')
        const running =
          item.activeAttemptCount > 0 ||
          Boolean(item.studio?.activeGenerationId) ||
          Boolean(projection?.studio?.activeGeneration)
        rows.push({
          key: `conversation:${id}`,
          title,
          detail: [item.studio?.lastTargetName, projectName].filter(Boolean).join(' · ') || '会话',
          tail: running ? '运行中' : formatShortTime(item.conversation.updatedAt),
          mark: <MessageSquare size={16} aria-hidden="true" />,
          current: id === activeTab,
          run: () => {
            void actions.openConversation(id)
          },
        })
      }
    }
    return rows.filter((row) => matchesQuery(query, [row.title, row.detail, row.tail]))
  }, [view, tabs, drafts, projects, conversations, projections, activeTab, query, actions])

  const title = useMemo(() => {
    if (view.kind === 'projects') return '全部项目'
    if (view.kind === 'chats') {
      if (view.projectCode) return `${project?.name || view.projectCode}的会话`
      return '全部会话'
    }
    if (view.kind === 'bots') return 'Bots'
    return `${view.botName}的会话`
  }, [view, project])

  const placeholder = useMemo(() => {
    if (view.kind === 'projects') return '搜索项目名称、code 或路径'
    if (view.kind === 'chats') return '搜索会话或目标'
    if (view.kind === 'bots') return '搜索 Bot 名称或描述'
    return '搜索该 Bot 的会话'
  }, [view])

  const icon =
    view.kind === 'projects' ? (
      <Folder size={18} aria-hidden="true" />
    ) : view.kind === 'bots' ? (
      <Bot size={18} aria-hidden="true" />
    ) : (
      <MessageSquare size={18} aria-hidden="true" />
    )

  const close = () => onCloseRef.current()

  const animateBody = (direction: 'in' | 'back' = 'in') => {
    window.requestAnimationFrame(() => {
      reveal(bodyRef.current, direction === 'in' ? 'translateX(6px)' : 'translateX(-6px)')
    })
  }

  const drillIntoProject = (code: string) => {
    setQuery('')
    setView({ kind: 'chats', projectCode: code })
    animateBody('in')
  }

  const backToProjects = () => {
    setQuery('')
    setView({ kind: 'projects' })
    animateBody('back')
  }

  const createChat = (projectId?: string) => {
    close()
    if (projectId) actions.newDraft({ projectId })
    else actions.newDraft()
  }

  const openConversation = (run: () => void) => {
    close()
    run()
  }

  const openBot = (row: BotDirectoryRow) => {
    const existing = tabs.find(
      (tab) => isDraftKey(tab) && drafts[tab]?.targetKey === row.key,
    )
    if (existing) actions.setActiveTab(existing)
    else actions.newDraft({ targetKey: row.key })
    close()
  }

  const onDialogClick = (event: ReactMouseEvent<HTMLDialogElement>) => {
    if (event.target === event.currentTarget) close()
  }

  const showBack = view.kind === 'chats' && Boolean(view.projectCode)
  const rowCount =
    view.kind === 'projects'
      ? projectRows.length
      : view.kind === 'bots'
        ? botRows.length
        : view.kind === 'threads'
          ? threadRows.length
          : chatRows.length

  return (
    <dialog
      ref={dialogRef}
      id="panel"
      className="side-sheet from-left nav-directory studio-directory"
      aria-labelledby="panel-title"
      onCancel={(event) => {
        event.preventDefault()
        close()
      }}
      onClick={onDialogClick}
    >
      <header className="modal-head">
        {showBack ? (
          <button
            type="button"
            className="icon"
            title="返回全部项目"
            aria-label="返回全部项目"
            onClick={backToProjects}
          >
            <ArrowLeft size={16} aria-hidden="true" />
          </button>
        ) : null}
        <h2 id="panel-title">
          {icon}
          <span className="ellipsis">{title}</span>
        </h2>
        <label className="find studio-directory__search">
          <Search size={14} aria-hidden="true" />
          <input
            ref={inputRef}
            id="navDirectoryQuery"
            type="search"
            value={query}
            placeholder={placeholder}
            aria-label={placeholder}
            autoComplete="off"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && query) {
                event.preventDefault()
                event.stopPropagation()
                setQuery('')
                return
              }
              if (event.key === 'ArrowDown') {
                const firstRow = dialogRef.current?.querySelector<HTMLElement>('.modal-body .modal-row')
                if (firstRow) {
                  event.preventDefault()
                  firstRow.focus({ preventScroll: true })
                }
              } else if (event.key === 'Enter') {
                const firstRow = dialogRef.current?.querySelector<HTMLElement>('.modal-body .modal-row')
                if (firstRow) {
                  event.preventDefault()
                  firstRow.click()
                }
              }
            }}
          />
        </label>
        <button type="button" className="icon" title="关闭 · Esc" aria-label="关闭目录" onClick={close}>
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      <div className="modal-body" ref={bodyRef}>
        {view.kind === 'bots' ? (
          botRows.length === 0 ? (
            <p className="pp-empty">{botTargets.length === 0 ? '还没有配置 Bot' : '没有匹配的 Bot'}</p>
          ) : (
            <section aria-label="全部 Bots">
              <h3>全部 Bots</h3>
              {botRows.map((row) => (
                <button
                  key={row.key}
                  type="button"
                  className="modal-row"
                  aria-current={tabs.some((tab) => isDraftKey(tab) && drafts[tab]?.targetKey === row.key) || undefined}
                  title={`${row.name} · ${row.detail}`}
                  onClick={() => openBot(row)}
                >
                  <span className="avatar">
                    <Bot size={16} aria-hidden="true" />
                  </span>
                  <span className="stack flex">
                    <b className="ellipsis">{row.name}</b>
                    <small className="ellipsis">{row.detail}</small>
                  </span>
                  <span className="tail">{row.tail}</span>
                  <ArrowRight size={13} aria-hidden="true" />
                </button>
              ))}
            </section>
          )
        ) : null}

        {view.kind === 'projects' ? (
          projectRows.length === 0 ? (
            <p className="pp-empty">{projects.length === 0 ? '还没有项目' : '没有匹配的项目'}</p>
          ) : (
            <section aria-label="全部项目">
              <h3>全部项目</h3>
              {projectRows.map((row) => {
                const selected = activeProjectFilter === row.project.code
                return (
                  <div className="row studio-directory__row" key={row.project.id}>
                    <button
                      type="button"
                      className="modal-row flex"
                      aria-pressed={selected}
                      title={`${row.name} · ${row.detail} · 查看会话`}
                      onClick={() => drillIntoProject(row.project.code)}
                    >
                      <Folder size={17} aria-hidden="true" />
                      <span className="stack flex">
                        <b className="ellipsis">{row.name}</b>
                        <small className="ellipsis">{row.detail}</small>
                      </span>
                      <span className="tail">
                        {selected ? (
                          <span className="row studio-directory__selected">
                            <Check size={12} aria-hidden="true" />
                            已筛选
                          </span>
                        ) : row.count > 0 ? (
                          `${row.count} 个会话`
                        ) : (
                          ''
                        )}
                      </span>
                      <ArrowRight size={13} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="icon"
                      title={`在${row.name}新建会话`}
                      aria-label={`在${row.name}新建会话`}
                      onClick={() => createChat(row.project.id)}
                    >
                      <SquarePen size={15} aria-hidden="true" />
                    </button>
                  </div>
                )
              })}
            </section>
          )
        ) : null}

        {view.kind === 'chats' ? (
          chatRows.length === 0 ? (
            <p className="pp-empty">{query.trim() ? '没有匹配的会话' : '这个范围内还没有会话'}</p>
          ) : (
            <section aria-label={title}>
              <h3>{title}</h3>
              {chatRows.map((row) => (
                <button
                  key={row.key}
                  type="button"
                  className="modal-row"
                  aria-current={row.current || undefined}
                  title={`${row.title} · ${row.detail}${row.tail ? ` · ${row.tail}` : ''}`}
                  onClick={() => openConversation(row.run)}
                >
                  {row.mark}
                  <span className="stack flex">
                    <b className="ellipsis">{row.title}</b>
                    <small className="ellipsis">{row.detail}</small>
                  </span>
                  {row.tail ? <span className="tail">{row.tail}</span> : null}
                </button>
              ))}
            </section>
          )
        ) : null}

        {view.kind === 'threads' ? (
          threadRows.length === 0 ? (
            <p className="pp-empty">{query.trim() ? '没有匹配的会话' : '这个 Bot 还没有会话'}</p>
          ) : (
            <section aria-label={title}>
              <h3>{title}</h3>
              {threadRows.map((row) => (
                <button
                  key={row.key}
                  type="button"
                  className="modal-row"
                  aria-current={row.current || undefined}
                  title={`${row.title} · ${row.detail}`}
                  onClick={() => openConversation(row.run)}
                >
                  {row.mark}
                  <span className="stack flex">
                    <b className="ellipsis">{row.title}</b>
                    <small className="ellipsis">{row.detail}</small>
                  </span>
                  <span className="tail">{row.tail}</span>
                </button>
              ))}
            </section>
          )
        ) : null}
      </div>
      <footer className="modal-actions">
        <small className="studio-directory__count">
          {rowCount} 项
          {showBack ? ' · 仅此项目' : ''}
        </small>
        {view.kind === 'projects' ? (
          <button type="button" className="btn" onClick={onAddProject}>
            <FolderPlus size={14} aria-hidden="true" />
            添加项目
          </button>
        ) : null}
        {view.kind === 'chats' ? (
          <button type="button" className="btn primary" onClick={() => createChat(project?.id)}>
            <SquarePen size={14} aria-hidden="true" />
            新建会话
          </button>
        ) : null}
        {view.kind === 'bots' ? (
          <button
            type="button"
            className="btn"
            onClick={() => {
              actions.openSettings('bots')
              close()
            }}
          >
            <Settings size={14} aria-hidden="true" />
            管理 Bots
          </button>
        ) : null}
        {view.kind === 'threads' ? (
          <button
            type="button"
            className="btn primary"
            onClick={() => {
              actions.newDraft({ targetKey: view.targetKey })
              close()
            }}
          >
            <SquarePen size={14} aria-hidden="true" />
            新建会话
          </button>
        ) : null}
      </footer>
    </dialog>
  )
}
