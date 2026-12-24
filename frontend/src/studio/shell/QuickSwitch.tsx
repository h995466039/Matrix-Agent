import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'
import {
  Bot,
  Boxes,
  Clock,
  Cpu,
  Folder,
  Inbox,
  Layers,
  LibraryBig,
  MessageSquare,
  Moon,
  PenLine,
  Search,
  Settings,
  Sparkles,
  SquarePen,
  Sun,
  Workflow,
} from 'lucide-react'
import { useStudio, useStudioActions } from '../store'
import type { StudioTarget } from '../../types'
import {
  findTarget,
  formatShortTime,
  isDraftKey,
  targetKeyOf,
  type StudioPage,
} from '../types'
import { firstLine, modLabel, targetKindLabel } from './utils'

interface QuickItem {
  key: string
  group: string
  name: string
  detail: string
  status: string
  aliases: string[]
  mark: ReactNode
  run: () => void
}

const PAGE_ITEMS: Array<{
  page: StudioPage
  name: string
  detail: string
  aliases: string[]
  mark: ReactNode
}> = [
  {
    page: 'spaces',
    name: '协作空间',
    detail: 'Spaces · 成员、绑定与派生',
    aliases: ['spaces', '空间', '协作'],
    mark: <Boxes size={17} aria-hidden="true" />,
  },
  {
    page: 'orchestration',
    name: '编排',
    detail: 'Orchestration · AI 与手动编排',
    aliases: ['orchestration', 'flow', '工作流', '编排'],
    mark: <Workflow size={17} aria-hidden="true" />,
  },
  {
    page: 'automations',
    name: '自动化',
    detail: 'Automations · 定时任务与历史',
    aliases: ['automations', '自动化', '定时'],
    mark: <Clock size={17} aria-hidden="true" />,
  },
  {
    page: 'library',
    name: '技能库',
    detail: 'Library · Skills 与 MCP',
    aliases: ['library', 'skills', 'mcp', '技能'],
    mark: <LibraryBig size={17} aria-hidden="true" />,
  },
  {
    page: 'settings',
    name: '设置',
    detail: 'Settings · 外观、快捷键与连接',
    aliases: ['settings', '偏好', '外观', '快捷键', 'bots', 'agents', '模型', '供应商'],
    mark: <Settings size={17} aria-hidden="true" />,
  },
]

function normalize(text: string): string {
  return text.toLowerCase().replace(/\s+/g, '')
}

function targetMark(target: StudioTarget): ReactNode {
  if (target.kind === 'bot') {
    return (
      <span className="avatar">
        <Bot size={14} aria-hidden="true" />
      </span>
    )
  }
  if (target.kind === 'agent') {
    return (
      <span className="avatar">
        <Sparkles size={14} aria-hidden="true" />
      </span>
    )
  }
  if (target.kind === 'team') return <Layers size={17} aria-hidden="true" />
  return <Cpu size={17} aria-hidden="true" />
}

export default function QuickSwitch() {
  const conversations = useStudio((state) => state.conversations)
  const projections = useStudio((state) => state.projections)
  const drafts = useStudio((state) => state.drafts)
  const tabs = useStudio((state) => state.tabs)
  const projects = useStudio((state) => state.projects)
  const spaces = useStudio((state) => state.spaces)
  const targets = useStudio((state) => state.targets)
  const theme = useStudio((state) => state.theme)
  const actions = useStudioActions()

  const dialogRef = useRef<HTMLDialogElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)

  const allItems = useMemo<QuickItem[]>(() => {
    const items: QuickItem[] = []
    const seenConversations = new Set<string>()

    // Open drafts behave like recent conversations.
    for (const key of tabs) {
      if (!isDraftKey(key)) continue
      const draft = drafts[key]
      if (!draft) continue
      const projectNames = draft.projectIds
        .map((id) => projects.find((project) => project.id === id)?.name || '')
        .filter((name): name is string => Boolean(name))
      const target = findTarget(targets, draft.targetKey)
      const detail = [target?.name, projectNames.join(' + '), '草稿'].filter(Boolean).join(' · ')
      items.push({
        key: `draft:${key}`,
        group: '最近会话',
        name: firstLine(draft.body) || '新会话',
        detail,
        status: '草稿',
        aliases: projectNames,
        mark: <PenLine size={16} aria-hidden="true" />,
        run: () => actions.setActiveTab(key),
      })
    }

    for (const item of conversations) {
      const conversation = item.conversation
      const id = conversation.id
      if (seenConversations.has(id)) continue
      seenConversations.add(id)
      const projection = projections[id]
      const title = projection?.conversation.title || conversation.title || '新会话'
      const space = conversation.spaceId ? spaces.find((entry) => entry.id === conversation.spaceId) : null
      const projectName = item.primaryProjectCode
        ? projects.find((project) => project.code === item.primaryProjectCode)?.name ?? item.primaryProjectCode
        : (item.studio?.projectCodes ?? []).join(' + ')
      const detail =
        [item.studio?.lastTargetName, space?.name, projectName].filter(Boolean).join(' · ') || '会话'
      const generation = projection?.studio?.activeGeneration
      const status = generation
        ? '生成中'
        : item.activeAttemptCount > 0
          ? '运行中'
          : item.activeHoldId || item.pendingInputCount > 0
            ? '待处理'
            : formatShortTime(conversation.updatedAt)
      items.push({
        key: `conversation:${id}`,
        group: '最近会话',
        name: title,
        detail,
        status,
        aliases: [
          conversation.code,
          item.primaryProjectCode ?? '',
          space?.name ?? '',
          ...(item.studio?.projectCodes ?? []),
          item.studio?.lastTargetName ?? '',
        ],
        mark: <MessageSquare size={16} aria-hidden="true" />,
        run: () => {
          void actions.openConversation(id)
        },
      })
    }

    for (const key of tabs) {
      if (isDraftKey(key) || seenConversations.has(key)) continue
      seenConversations.add(key)
      const projection = projections[key]
      items.push({
        key: `conversation:${key}`,
        group: '最近会话',
        name: projection?.conversation.title || '新会话',
        detail: '打开的标签',
        status: '',
        aliases: [],
        mark: <MessageSquare size={16} aria-hidden="true" />,
        run: () => {
          void actions.openConversation(key)
        },
      })
    }

    for (const project of projects) {
      const count = conversations.filter(
        (item) =>
          item.primaryProjectCode === project.code || item.studio?.projectCodes.includes(project.code),
      ).length
      items.push({
        key: `project:${project.id}`,
        group: '项目',
        name: project.name || project.code,
        detail: [project.code, project.branch].filter(Boolean).join(' · ') || project.path,
        status: count > 0 ? `${count} 个会话` : '新项目',
        aliases: [project.code],
        mark: <Folder size={17} aria-hidden="true" />,
        run: () => {
          actions.newDraft({ projectId: project.id })
        },
      })
    }

    for (const target of targets) {
      const kindLabel = targetKindLabel(target.kind)
      const group = target.kind === 'agent' || target.kind === 'bot' || target.kind === 'team'
        ? '智能体与 Bots'
        : '模型与引擎'
      const detail =
        target.bio ||
        [target.harness, target.defaultModelId].filter(Boolean).join(' · ') ||
        kindLabel
      items.push({
        key: `target:${targetKeyOf(target)}`,
        group,
        name: target.name,
        detail,
        status: kindLabel,
        aliases: [target.id, target.kind, target.harness ?? '', target.defaultModelId ?? ''],
        mark: targetMark(target),
        run: () => {
          actions.newDraft({ targetKey: targetKeyOf(target) })
        },
      })
    }

    for (const page of PAGE_ITEMS) {
      items.push({
        key: `page:${page.page}`,
        group: '页面与设置',
        name: page.name,
        detail: page.detail,
        status: '页面',
        aliases: page.aliases,
        mark: page.mark,
        run: () => {
          if (page.page === 'settings') actions.openSettings('look')
          else actions.openPage(page.page)
        },
      })
    }

    items.push(
      {
        key: 'action:new',
        group: '操作',
        name: '新建会话',
        detail: '打开空白草稿标签',
        status: modLabel('N'),
        aliases: ['new', '新建', '新会话', 'new chat'],
        mark: <SquarePen size={16} aria-hidden="true" />,
        run: () => {
          actions.newDraft()
        },
      },
      {
        key: 'action:theme',
        group: '操作',
        name: '切换主题',
        detail: theme === 'dark' ? '当前：深色主题' : '当前：浅色主题',
        status: theme === 'dark' ? '深色' : '浅色',
        aliases: ['theme', '主题', '外观', '深色', '浅色'],
        mark: theme === 'dark' ? <Sun size={16} aria-hidden="true" /> : <Moon size={16} aria-hidden="true" />,
        run: () => {
          actions.toggleTheme()
        },
      },
      {
        key: 'action:pending',
        group: '操作',
        name: '待处理',
        detail: '查看待决策、失败、恢复与交付阻塞',
        status: modLabel('I'),
        aliases: ['pending', 'inbox', '待办', '待处理'],
        mark: <Inbox size={16} aria-hidden="true" />,
        run: () => {
          actions.setPendingOpen(true)
        },
      },
    )

    return items
  }, [tabs, drafts, conversations, projections, projects, spaces, targets, theme, actions])

  const groups = useMemo(() => {
    const term = normalize(query)
    const buckets = new Map<string, Array<QuickItem & { score: number }>>()
    for (const item of allItems) {
      const labels = [item.name, ...item.aliases].map(normalize)
      let score = 0
      if (term) {
        if (labels[0] === term) score = 5
        else if (labels.includes(term)) score = 4
        else if (labels.some((label) => label.startsWith(term))) score = 3
        else if (labels.some((label) => label.includes(term))) score = 2
        else if (normalize([item.group, item.detail, item.status].join(' ')).includes(term)) score = 1
        else continue
      }
      const row = { ...item, score }
      const bucket = buckets.get(item.group)
      if (bucket) bucket.push(row)
      else buckets.set(item.group, [row])
    }
    return Array.from(buckets, ([group, rows]) => ({
      group,
      rows: rows.toSorted((a, b) => b.score - a.score),
    })).toSorted((a, b) => b.rows[0].score - a.rows[0].score)
  }, [allItems, query])

  const flat = useMemo(() => groups.flatMap((group) => group.rows), [groups])
  const current = flat.length ? Math.min(activeIndex, flat.length - 1) : 0

  useEffect(() => {
    setActiveIndex(0)
  }, [query])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (!dialog.open) {
      try {
        dialog.showModal()
      } catch {
        dialog.setAttribute('open', '')
      }
    }
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
    return () => {
      window.cancelAnimationFrame(frame)
      if (dialog.open) dialog.close()
    }
  }, [])

  useEffect(() => {
    if (!flat.length) return
    document.getElementById(`match-${current}`)?.scrollIntoView({ block: 'nearest' })
  }, [current, flat.length, query])

  const close = () => actions.setQuickSwitchOpen(false)

  const execute = (item: QuickItem | undefined) => {
    if (!item) return
    close()
    item.run()
  }

  const onInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      event.stopPropagation()
      if (flat.length) setActiveIndex((index) => (Math.min(index, flat.length - 1) + 1) % flat.length)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      event.stopPropagation()
      if (flat.length) {
        setActiveIndex((index) => (Math.min(index, flat.length - 1) - 1 + flat.length) % flat.length)
      }
    } else if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      execute(flat[current])
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
  }

  const onDialogClick = (event: ReactMouseEvent<HTMLDialogElement>) => {
    if (event.target === event.currentTarget) close()
  }

  return (
    <dialog
      ref={dialogRef}
      id="panel"
      className="quick-switch"
      aria-labelledby="panel-title"
      onCancel={(event) => {
        event.preventDefault()
        close()
      }}
      onClick={onDialogClick}
    >
      <header className="modal-head">
        <h2 id="panel-title">快速切换</h2>
        <Search size={19} aria-hidden="true" />
        <input
          ref={inputRef}
          id="query"
          type="search"
          role="combobox"
          aria-controls="matches"
          aria-expanded="true"
          aria-autocomplete="list"
          aria-activedescendant={flat.length ? `match-${current}` : undefined}
          autoComplete="off"
          placeholder="搜索会话、项目、成员、任务和工具"
          aria-label="快速切换"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onInputKeyDown}
        />
        <button type="button" onClick={close} aria-label="关闭快速切换" title="关闭 · Esc">
          Esc
        </button>
      </header>
      <div className="modal-body">
        <div id="matches" role="listbox" aria-label="快速切换结果">
          {groups.length === 0 ? (
            <p role="status" className="switch-empty">
              没有匹配项，试试其他关键词。
            </p>
          ) : (
            (() => {
              let index = -1
              return groups.map((group) => (
                <section key={group.group} role="group" aria-label={group.group}>
                  <h3>{group.group}</h3>
                  {group.rows.map((row) => {
                    index += 1
                    const rowIndex = index
                    return (
                      <button
                        key={row.key}
                        id={`match-${rowIndex}`}
                        type="button"
                        className="modal-row"
                        role="option"
                        tabIndex={-1}
                        aria-current={rowIndex === current}
                        aria-selected={rowIndex === current}
                        title={[row.name, row.detail, row.status].filter(Boolean).join(' · ')}
                        onMouseEnter={() => setActiveIndex(rowIndex)}
                        onClick={() => execute(row)}
                      >
                        <span className="switch-mark">{row.mark}</span>
                        <span className="stack flex">
                          <b className="ellipsis">{row.name}</b>
                          {row.detail ? <small className="ellipsis">{row.detail}</small> : null}
                        </span>
                        <span className="switch-status ellipsis">{row.status}</span>
                      </button>
                    )
                  })}
                </section>
              ))
            })()
          )}
        </div>
      </div>
      <footer className="modal-actions">
        <button
          type="button"
          onClick={() => {
            close()
            actions.newDraft()
          }}
        >
          <SquarePen size={14} aria-hidden="true" />
          新建会话 <kbd>{modLabel('N')}</kbd>
        </button>
        <span>↑ ↓ 选择　Enter 打开</span>
      </footer>
    </dialog>
  )
}
