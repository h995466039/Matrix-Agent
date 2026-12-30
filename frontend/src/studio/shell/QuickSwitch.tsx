import {
  useEffect,
  useLayoutEffect,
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
  FolderGit2,
  Inbox,
  Layers,
  LibraryBig,
  Loader2,
  MessageSquare,
  Moon,
  PenLine,
  Plus,
  Radar,
  Search,
  Settings,
  Sparkles,
  SquarePen,
  Sun,
  Users,
  Workflow,
} from 'lucide-react'
import { useStudio, useStudioActions, useStudioStore } from '../store'
import { closedDraftKeys } from '../conversation/targetPolicy'
import type { StudioCapabilities, StudioTarget } from '../../types'
import {
  errorText,
  findTarget,
  formatShortTime,
  isDraftKey,
  targetKeyOf,
  type StudioPage,
} from '../types'
import {
  isStudioSearchAbort,
  searchStudio,
  studioSearchErrorText,
} from '../searchApi'
import {
  STUDIO_SEARCH_DEBOUNCE_MS,
  STUDIO_SEARCH_DEFAULT_LIMIT,
  studioSearchDedupeKey,
  studioSearchAliases,
  studioSearchGroupName,
  studioSearchTargetSection,
  type StudioSearchItem,
} from '../searchModel'
import { draftTitle, modLabel, rememberTextSelection, targetKindLabel, targetSummary } from './utils'
import './quick-switch.css'

interface QuickItem {
  key: string
  /** Stable identity shared by local and server results so one real object appears once. */
  dedupeKey: string
  group: string
  name: string
  detail: string
  status: string
  typeLabel: string
  aliases: string[]
  mark: ReactNode
  run: () => void
}

interface RemoteSearchState {
  status: 'idle' | 'loading' | 'done' | 'error'
  term: string
  items: StudioSearchItem[]
  error: string
}

interface QuickSwitchProps {
  onAddProject: () => void
  dirtyCount: number
}

const PAGE_ITEMS: Array<{
  page: StudioPage
  name: string
  detail: string
  aliases: string[]
  mark: ReactNode
  enabled?: (features: StudioCapabilities['features'] | undefined) => boolean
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
    page: 'fleet',
    name: '运行总览',
    detail: 'Fleet · Agent 舰队运行状态',
    aliases: ['fleet', '运行总览'],
    enabled: (features) => features?.fleet === true,
    mark: <Radar size={17} aria-hidden="true" />,
  },
  {
    page: 'agents',
    name: 'Agent 会话',
    detail: 'Agents · Agent 会话管理',
    aliases: ['agents', 'agent 会话', 'agent会话'],
    enabled: (features) => features?.agentCatalog === true && features?.agentSessions === true,
    mark: <Bot size={17} aria-hidden="true" />,
  },
  {
    page: 'collab',
    name: '多 Agent 协作',
    detail: 'Collab · 多 Agent 协作',
    aliases: ['collab', '多 Agent 协作'],
    enabled: (features) => features?.collab === true,
    mark: <Users size={17} aria-hidden="true" />,
  },
  {
    page: 'workspaces',
    name: '工作区',
    detail: 'Workspaces · 工作树与浏览器',
    aliases: ['workspaces', 'workspace', '工作区'],
    enabled: (features) => features?.workspaces !== false,
    mark: <FolderGit2 size={17} aria-hidden="true" />,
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

function scoreItem(
  term: string,
  item: Pick<QuickItem, 'name' | 'aliases' | 'group' | 'detail' | 'status'>,
): number {
  if (!term) {
    if (item.group === '未保存的文件') return 3
    if (item.group === '最近会话') return 2
    return item.group === '操作' ? 1 : 0
  }
  const labels = [item.name, ...item.aliases].map(normalize)
  if (labels[0] === term) return 5
  if (labels.includes(term)) return 4
  if (labels.some((label) => label.startsWith(term))) return 3
  if (labels.some((label) => label.includes(term))) return 2
  if (normalize([item.group, item.detail, item.status].join(' ')).includes(term)) return 1
  return 0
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

function remoteMark(item: StudioSearchItem): ReactNode {
  if (item.type === 'conversation') return <MessageSquare size={16} aria-hidden="true" />
  if (item.type === 'project') return <Folder size={17} aria-hidden="true" />
  if (item.type === 'skill') return <LibraryBig size={17} aria-hidden="true" />
  if (item.type === 'workflow' || item.type === 'workflow-run') {
    return <Workflow size={17} aria-hidden="true" />
  }
  if (item.type === 'automation') return <Clock size={17} aria-hidden="true" />
  if (item.type === 'space') return <Boxes size={17} aria-hidden="true" />
  if (item.targetKind === 'bot') {
    return (
      <span className="avatar">
        <Bot size={14} aria-hidden="true" />
      </span>
    )
  }
  if (item.targetKind === 'agent') {
    return (
      <span className="avatar">
        <Sparkles size={14} aria-hidden="true" />
      </span>
    )
  }
  if (item.targetKind === 'team') return <Layers size={17} aria-hidden="true" />
  return <Cpu size={17} aria-hidden="true" />
}

function buildRemoteQuickItem(
  item: StudioSearchItem,
  run: (item: StudioSearchItem) => void,
): QuickItem {
  const dedupeKey = studioSearchDedupeKey(item)
  return {
    key: dedupeKey,
    dedupeKey,
    group: studioSearchGroupName(item),
    name: item.name || item.id,
    detail: item.detail || '',
    status: item.status || '',
    typeLabel: item.typeLabel || '对象',
    aliases: studioSearchAliases(item),
    mark: remoteMark(item),
    run: () => run(item),
  }
}

export default function QuickSwitch({ onAddProject, dirtyCount }: QuickSwitchProps) {
  const store = useStudioStore()
  const conversations = useStudio((state) => state.conversations)
  const projections = useStudio((state) => state.projections)
  const drafts = useStudio((state) => state.drafts)
  const tabs = useStudio((state) => state.tabs)
  const projects = useStudio((state) => state.projects)
  const spaces = useStudio((state) => state.spaces)
  const targets = useStudio((state) => state.targets)
  const theme = useStudio((state) => state.theme)
  const capabilities = useStudio((state) => state.capabilities)
  const features = capabilities?.features
  const actions = useStudioActions()

  const dialogRef = useRef<HTMLDialogElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [query, setQuery] = useState('')
  // Keep a keyboard selection on the same object when server matches arrive.
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const [retryTick, setRetryTick] = useState(0)
  const [remote, setRemote] = useState<RemoteSearchState>({
    status: 'idle',
    term: '',
    items: [],
    error: '',
  })
  const trimmedQuery = query.trim()

  const allItems = useMemo<QuickItem[]>(() => {
    const items: QuickItem[] = []
    const seenConversations = new Set<string>()

    if (dirtyCount > 0) {
      for (const { key, path, detail, buffer } of store.unsavedEditorFiles()) {
        const { workspace } = buffer
        items.push({
          key,
          dedupeKey: key,
          group: '未保存的文件',
          name: path,
          detail,
          status: '恢复编辑',
          typeLabel: '文件',
          aliases: ['未保存', 'unsaved', workspace.projectCode, workspace.branch],
          mark: <PenLine size={16} aria-hidden="true" />,
          run: () => store.revealEditorFile(buffer, path),
        })
      }
    }

    for (const key of [...tabs.toReversed(), ...closedDraftKeys(drafts)]) {
      if (!isDraftKey(key)) continue
      const draft = drafts[key]
      if (!draft) continue
      const projectNames = draft.projectIds
        .map((id) => projects.find((project) => project.id === id)?.name || '')
        .filter((name): name is string => Boolean(name))
      const target = findTarget(targets, draft.targetKey)
      const detail = [target?.name, projectNames.join(' + ')].filter(Boolean).join(' · ')
      items.push({
        key: `draft:${key}`,
        dedupeKey: `draft:${key}`,
        group: draft.closedAt ? '已收起的草稿' : '最近会话',
        name: draftTitle(key, draft, tabs),
        detail,
        status: draft.closedAt ? '恢复草稿' : '草稿',
        typeLabel: '草稿',
        aliases: [...projectNames, draft.body, ...draft.attachments.map((file) => file.name)],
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
      const detail = [item.studio?.lastTargetName, space?.name, projectName].filter(Boolean).join(' · ')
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
        dedupeKey: `conversation:${id}`,
        group: '最近会话',
        name: title,
        detail,
        status,
        typeLabel: '会话',
        aliases: [
          conversation.code,
          item.primaryProjectCode ?? '',
          space?.name ?? '',
          ...(item.studio?.projectCodes ?? []),
          item.studio?.lastTargetName ?? '',
        ],
        mark: <MessageSquare size={16} aria-hidden="true" />,
        run: () => {
          void actions.openConversation(id).catch((error: unknown) => {
            actions.showToast('无法打开会话', errorText(error), 'error')
          })
        },
      })
    }

    for (const key of tabs) {
      if (isDraftKey(key) || seenConversations.has(key)) continue
      seenConversations.add(key)
      const projection = projections[key]
      items.push({
        key: `conversation:${key}`,
        dedupeKey: `conversation:${key}`,
        group: '最近会话',
        name: projection?.conversation.title || '新会话',
        detail: '打开的标签',
        status: '',
        typeLabel: '会话',
        aliases: [],
        mark: <MessageSquare size={16} aria-hidden="true" />,
        run: () => {
          void actions.openConversation(key).catch((error: unknown) => {
            actions.showToast('无法打开会话', errorText(error), 'error')
          })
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
        dedupeKey: `project:${project.id}`,
        group: '项目',
        name: project.name || project.code,
        detail: [project.code, project.branch].filter(Boolean).join(' · ') || project.path,
        status: count > 0 ? `${count} 个会话` : '新项目',
        typeLabel: '项目',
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
        targetSummary(target) ||
        [target.harness, target.defaultModelId].filter(Boolean).join(' · ') ||
        kindLabel
      items.push({
        key: `target:${targetKeyOf(target)}`,
        dedupeKey: `target:${target.kind}:${target.id}`,
        group,
        name: target.name,
        detail,
        status: kindLabel,
        typeLabel: kindLabel,
        aliases: [target.id, target.kind, target.harness ?? '', target.defaultModelId ?? ''],
        mark: targetMark(target),
        run: () => {
          actions.newDraft({ targetKey: targetKeyOf(target) })
        },
      })
    }

    if (features?.git !== false) {
      items.push({
        key: 'action:worktrees',
        dedupeKey: 'action:worktrees',
        group: '操作',
        name: '本地工作树',
        detail: 'Git · 创建独立分支或打开关联会话',
        status: '工作台',
        typeLabel: '操作',
        aliases: ['工作树', '独立工作树', '新建工作树', 'worktree', 'worktrees', 'git worktree'],
        mark: <FolderGit2 size={17} aria-hidden="true" />,
        run: () => {
          actions.closePage()
          actions.setBenchTab('git', 'worktrees')
        },
      })
    }

    for (const page of PAGE_ITEMS) {
      if (page.enabled && !page.enabled(features)) continue
      items.push({
        key: `page:${page.page}`,
        dedupeKey: `page:${page.page}`,
        group: '页面与设置',
        name: page.name,
        detail: page.detail,
        status: '页面',
        typeLabel: '页面',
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
        dedupeKey: 'action:new',
        group: '操作',
        name: '新建会话',
        detail: '打开空白草稿标签',
        status: modLabel('N'),
        typeLabel: '操作',
        aliases: ['new', '新建', '新会话', 'new chat'],
        mark: <SquarePen size={16} aria-hidden="true" />,
        run: () => {
          actions.newDraft()
        },
      },
      {
        key: 'action:theme',
        dedupeKey: 'action:theme',
        group: '操作',
        name: '切换主题',
        detail: '',
        status: theme === 'dark' ? '切换至浅色' : '切换至深色',
        typeLabel: '操作',
        aliases: ['theme', '主题', '外观', '深色', '浅色'],
        mark: theme === 'dark' ? <Sun size={16} aria-hidden="true" /> : <Moon size={16} aria-hidden="true" />,
        run: () => {
          actions.toggleTheme()
        },
      },
      {
        key: 'action:pending',
        dedupeKey: 'action:pending',
        group: '操作',
        name: '待处理',
        detail: '查看待决策、失败、恢复与交付阻塞',
        status: modLabel('I'),
        typeLabel: '操作',
        aliases: ['pending', 'inbox', '待办', '待处理', '审批', 'approval'],
        mark: <Inbox size={16} aria-hidden="true" />,
        run: () => {
          actions.setPendingOpen(true)
        },
      },
      {
        key: 'action:add-project',
        dedupeKey: 'action:add-project',
        group: '操作',
        name: '添加项目',
        detail: '打开添加项目对话框',
        status: '',
        typeLabel: '操作',
        aliases: ['添加仓库', 'add project', 'add-project', '新建项目'],
        mark: <Plus size={16} aria-hidden="true" />,
        run: onAddProject,
      },
    )

    return items
  }, [tabs, drafts, conversations, projections, projects, spaces, targets, theme, features, actions, onAddProject, dirtyCount, store])

  const localGroups = useMemo(() => {
    const term = normalize(query)
    const buckets = new Map<string, Array<QuickItem & { score: number }>>()
    for (const item of allItems) {
      const score = scoreItem(term, item)
      if (term && score === 0) continue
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

  // Debounced, abortable real search. Old responses are ignored by both the
  // AbortController and the cancelled flag so slow replies cannot overwrite a
  // newer query's results.
  useEffect(() => {
    if (!trimmedQuery) {
      setRemote({ status: 'idle', term: '', items: [], error: '' })
      return
    }
    let cancelled = false
    const controller = new AbortController()
    setRemote({ status: 'loading', term: trimmedQuery, items: [], error: '' })
    const timer = window.setTimeout(() => {
      void searchStudio(trimmedQuery, {
        limit: STUDIO_SEARCH_DEFAULT_LIMIT,
        signal: controller.signal,
      })
        .then((response) => {
          if (cancelled || controller.signal.aborted) return
          setRemote({
            status: 'done',
            term: trimmedQuery,
            items: response.groups.flatMap((entry) => entry.items),
            error: '',
          })
        })
        .catch((error: unknown) => {
          if (cancelled || controller.signal.aborted || isStudioSearchAbort(error)) return
          setRemote({
            status: 'error',
            term: trimmedQuery,
            items: [],
            error: studioSearchErrorText(error),
          })
        })
    }, STUDIO_SEARCH_DEBOUNCE_MS)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [trimmedQuery, retryTick])

  const remoteStatus: RemoteSearchState['status'] = !trimmedQuery
    ? 'idle'
    : remote.term === trimmedQuery
      ? remote.status
      : 'loading'
  const remoteItems = useMemo(
    () => (remoteStatus === 'done' && remote.term === trimmedQuery ? remote.items : []),
    [remoteStatus, remote.term, remote.items, trimmedQuery],
  )
  const remoteError = remote.term === trimmedQuery ? remote.error : ''

  const runRemoteItem = (item: StudioSearchItem): void => {
    if (item.type === 'conversation') {
      void actions.openConversation(item.id).catch((error: unknown) => {
        actions.showToast('无法打开会话', errorText(error), 'error')
      })
      return
    }
    if (item.type === 'project') {
      actions.newDraft({ projectId: item.id })
      return
    }
    if (item.type === 'target') {
      const localTarget = targets.find((target) => target.kind === item.targetKind && target.id === item.id)
      if (localTarget && item.enabled !== false) {
        actions.newDraft({ targetKey: targetKeyOf(localTarget) })
        return
      }
      if (item.targetKind === 'agent' || item.targetKind === 'bot' || item.targetKind === 'model') {
        const params = new URLSearchParams({
          section: studioSearchTargetSection(item.targetKind),
          selected: item.id,
          name: item.name,
          q: trimmedQuery,
        })
        actions.openPage('settings', `#/settings?${params}`)
      } else {
        actions.showToast('目标当前不可用', item.name, 'info')
      }
      return
    }
    if (item.type === 'skill') {
      const params = new URLSearchParams({ q: item.key || item.name, selected: item.id })
      actions.openPage('library', `#/library?${params}`)
      return
    }
    if (item.type === 'automation') {
      actions.openPage('automations', `#/automations?selected=${encodeURIComponent(item.id)}`)
      actions.showToast(
        '已打开自动化',
        `定位 ${item.name} · ${item.id}${item.enabled === false ? ' · 已暂停' : ''}`,
        'info',
      )
      return
    }
    if (item.type === 'workflow') {
      actions.openPage('orchestration', `#/orchestration?definition=${encodeURIComponent(item.id)}`)
      actions.showToast('已打开编排', `定义 ${item.name} · ${item.id}`, 'info')
      return
    }
    if (item.type === 'workflow-run') {
      actions.openPage('orchestration', `#/orchestration?run=${encodeURIComponent(item.id)}`)
      actions.showToast('已打开编排', `运行 ${item.name} · ${item.id}`, 'info')
      return
    }
    actions.openPage('spaces', `#/spaces?selected=${encodeURIComponent(item.id)}`)
    actions.showToast('已打开协作空间', `定位 ${item.name} · ${item.id}`, 'info')
  }

  const groups = useMemo(() => {
    const buckets = new Map<string, Array<QuickItem & { score: number }>>()
    const seen = new Set<string>()
    const disabled = new Set(remoteItems.filter((item) => item.type === 'target' && item.enabled === false).map(studioSearchDedupeKey))
    const push = (row: QuickItem & { score: number }) => {
      const bucket = buckets.get(row.group)
      if (bucket) bucket.push(row)
      else buckets.set(row.group, [row])
    }
    for (const bucket of localGroups) {
      for (const row of bucket.rows) {
        if (disabled.has(row.dedupeKey)) continue
        push(row)
        seen.add(row.dedupeKey)
      }
    }
    if (trimmedQuery) {
      const term = normalize(query)
      for (const item of remoteItems) {
        const dedupeKey = studioSearchDedupeKey(item)
        if (seen.has(dedupeKey)) continue
        seen.add(dedupeKey)
        const quick = buildRemoteQuickItem(item, runRemoteItem)
        push({ ...quick, score: Math.max(1, scoreItem(term, quick)) })
      }
    }
    return Array.from(buckets, ([group, rows]) => ({
      group,
      rows: rows.toSorted((a, b) => b.score - a.score),
    })).toSorted((a, b) => b.rows[0].score - a.rows[0].score)
    // runRemoteItem closes over the latest store actions/targets.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [localGroups, remoteItems, trimmedQuery, query, actions, targets])

  const flat = useMemo(() => groups.flatMap((group) => group.rows), [groups])
  const current = Math.max(0, flat.findIndex((item) => item.key === activeKey))
  const showLoading = Boolean(trimmedQuery) && remoteStatus === 'loading'
  const showError = Boolean(trimmedQuery) && remoteStatus === 'error'

  useLayoutEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const restoreSelection = rememberTextSelection()
    if (!dialog.open) {
      try {
        dialog.showModal()
      } catch {
        dialog.setAttribute('open', '')
      }
    }
    inputRef.current?.focus({ preventScroll: true })
    inputRef.current?.select()
    return () => {
      if (dialog.open) dialog.close()
      restoreSelection?.()
    }
  }, [])

  useEffect(() => {
    if (!flat.length) return
    document.getElementById(`match-${current}`)?.scrollIntoView({ block: 'nearest' })
  }, [current, flat.length, query, remoteStatus])

  const close = () => actions.setQuickSwitchOpen(false)

  const execute = (item: QuickItem | undefined) => {
    if (!item) return
    close()
    item.run()
  }

  const onInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      event.stopPropagation()
      if (flat.length) {
        const step = event.key === 'ArrowDown' ? 1 : -1
        setActiveKey(flat[(current + step + flat.length) % flat.length]!.key)
      }
    } else if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) execute(flat[current])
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
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.altKey || !(event.ctrlKey || event.metaKey) || event.code !== 'KeyN') return
        event.preventDefault()
        if (event.repeat) return
        close()
        actions.newDraft()
      }}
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
          onChange={(event) => {
            setActiveKey(null)
            setQuery(event.target.value)
          }}
          onKeyDown={onInputKeyDown}
        />
        <button type="button" onClick={close} aria-label="关闭快速切换" title="关闭 · Esc">
          Esc
        </button>
      </header>
      <div className="modal-body">
        {showError ? (
          <div className="switch-search-error">
            <div className="flex">
              <span role="alert">部分搜索结果加载失败</span>
              <details>
                <summary>错误详情</summary>
                <span>{remoteError}</span>
              </details>
            </div>
            <button
              type="button"
              className="switch-retry"
              onClick={() => {
                setRetryTick((tick) => tick + 1)
                inputRef.current?.focus()
              }}
            >
              重试
            </button>
          </div>
        ) : null}
        <div id="matches" role="listbox" aria-label="快速切换结果" aria-busy={showLoading}>
          {groups.length === 0 ? (
            showLoading || showError ? null : (
              <p role="status" className="switch-empty">
                没有匹配项，试试其他关键词。
              </p>
            )
          ) : (
            (() => {
              let index = -1
              return groups.map((group) => (
                <section key={group.group} role="group" aria-label={group.group}>
                  <h3>{group.group}</h3>
                  {group.rows.map((row) => {
                    index += 1
                    const rowIndex = index
                    const kind = row.typeLabel === row.group ? '' : row.typeLabel
                    const status = row.status !== row.typeLabel ? row.status : ''
                    const label = [row.name, kind, status, row.detail].filter(Boolean).join(' · ')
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
                        title={label}
                        aria-label={label}
                        onMouseMove={() => setActiveKey(row.key)}
                        onClick={() => execute(row)}
                      >
                        <span className="switch-mark">{row.mark}</span>
                        <span className="stack flex">
                          <b className="ellipsis">{row.name}</b>
                          {row.detail ? <small className="ellipsis">{row.detail}</small> : null}
                        </span>
                        <span className="switch-meta">
                          {kind ? <span className="switch-kind">{kind}</span> : null}
                          {status ? (
                            <span className="switch-status ellipsis">{status}</span>
                          ) : null}
                        </span>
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
        {showLoading ? (
          <span className="switch-search-note" role="status">
            <Loader2 size={14} className="studio-spin" aria-hidden="true" />
            正在查找更多结果…
          </span>
        ) : flat.length ? <span>↑ ↓ 选择　Enter 打开</span> : null}
      </footer>
    </dialog>
  )
}
