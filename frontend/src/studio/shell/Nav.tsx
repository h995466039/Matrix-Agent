import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Bot,
  Boxes,
  ChevronDown,
  CircleAlert,
  Clock,
  Folder,
  FolderCheck,
  Inbox,
  LibraryBig,
  LoaderCircle,
  MessageSquare,
  MoreHorizontal,
  Pause,
  PenLine,
  Plus,
  Radar,
  Search,
  Settings,
  ShieldAlert,
  Sparkles,
  SquarePen,
  Users,
  Workflow,
  X,
} from 'lucide-react'
import type { ConversationProjection } from '../../types'
import { useStudio, useStudioActions } from '../store'
import { formatShortTime, isDraftKey, targetKeyOf } from '../types'
import { collectPending, pendingTotal } from './pending'
import { animateNavList } from './motion'
import DirectorySheet, { type NavDirectoryRequest } from './DirectorySheet'
import GroupChatDialog from './GroupChatDialog'
import {
  SESSION_STATUS_META,
  deriveSessionStatus,
  pendingApprovalCountsById,
  type SessionStatus,
} from './sessionStatus'
import { cleanTitle, draftTitle, firstLine, modLabel, preserveComposerFocus, resolveScope, targetKindLabel } from './utils'
import {
  conversationMatchesTarget,
  conversationTargetIdentity,
} from '../conversation/targetIdentity'

function useNavSection(name: string, hasRows: boolean) {
  const key = 'matrix.studio.nav.' + name
  const [preference, setPreference] = useState<boolean | null>(() => {
    try {
      const value = localStorage.getItem(key)
      if (value === 'collapsed') return false
      if (value === 'open') return true
    } catch {
      // Use the live list when browser storage isn't available.
    }
    return null
  })
  const setOpen = (next: boolean) => {
    setPreference(next)
    try {
      localStorage.setItem(key, next ? 'open' : 'collapsed')
    } catch {
      // The current window still remembers the user's choice.
    }
  }
  return [preference ?? hasRows, setOpen] as const
}

interface FitRow {
  row: HTMLElement
  group: HTMLElement
  branch: HTMLElement | null
  children: HTMLElement[]
}

interface FitChoice {
  element: HTMLElement
  cost: number
  rank: number
  parent?: FitRow
}

function setHidden(element: HTMLElement, hidden: boolean): void {
  if (element.hidden !== hidden) element.hidden = hidden
}

/**
 * Port of prototype `fitSidebar()`: show as many whole rows as the live nav
 * pane can hold. Expanded bots reserve their row + focused child, then rows
 * are admitted by priority (focused list, expanded bot, active row, section).
 * Rows that do not fit stay in the DOM hidden so `更多` controls can open the
 * full directory side sheets.
 */
function fitSidebarDom(tree: HTMLElement | null, priorityList: string): void {
  if (!tree || !tree.clientHeight) return
  const findGroup = (id: string, selector?: string): HTMLElement | null => {
    const root = document.getElementById(id)
    if (!root || !tree.contains(root)) return null
    if (!selector) return root
    const child = root.querySelector<HTMLElement>(selector)
    return child && tree.contains(child) ? child : null
  }
  const groups = [
    findGroup('botList'),
    findGroup('repoList'),
    findGroup('projects', ':scope > .sessions'),
    findGroup('agentList'),
  ].filter((group): group is HTMLElement => Boolean(group))

  const rows: FitRow[] = []
  for (const group of groups) {
    if (group.closest('[hidden]')) continue
    for (const child of Array.from(group.children)) {
      if (!(child instanceof HTMLElement)) continue
      const branch = child.querySelector<HTMLElement>(':scope > .bot-threads')
      const children = branch
        ? Array.from(branch.children).filter((node): node is HTMLElement => node instanceof HTMLElement)
        : []
      rows.push({ row: child, group, branch, children })
    }
  }

  // Read the same pixel heights as the stylesheet. Revealing every hidden row
  // to measure it would reflow the whole tree on each streaming update.
  const treeStyle = getComputedStyle(tree)
  const rowHeight = parseFloat(treeStyle.getPropertyValue('--nav-row'))
  const sessionHeight = parseFloat(treeStyle.getPropertyValue('--nav-session')) || rowHeight
  const botHeight = parseFloat(treeStyle.getPropertyValue('--nav-bot'))
  const childHeight = parseFloat(treeStyle.getPropertyValue('--nav-child'))
  let space = tree.clientHeight - parseFloat(treeStyle.paddingTop) - parseFloat(treeStyle.paddingBottom)
  for (const fixed of Array.from(
    tree.querySelectorAll<HTMLElement>('.nav-search, .rail-label, #groupList'),
  )) {
    if (fixed.closest('[hidden]')) continue
    const style = getComputedStyle(fixed)
    space -= fixed.offsetHeight + parseFloat(style.marginTop) + parseFloat(style.marginBottom)
  }

  const choices: FitChoice[] = []
  let extraProjects = 0
  let extraSessions = 0
  for (const rec of rows) {
    const { row, group, branch, children } = rec
    const first = children.find((child) => child === document.activeElement)
      ?? children.find((child) => child.getAttribute('aria-current') === 'true')
      ?? children[0]
    if (first?.hidden) first.hidden = false
    const section = group.id || group.parentElement?.id || ''
    const focused =
      (Boolean(branch?.id) && branch?.id === priorityList) ||
      (section === priorityList && row === group.firstElementChild)
    const active = row.matches('[aria-current="true"], [data-operation="true"]') ||
      Boolean(row.querySelector('[aria-pressed="true"], [data-active="true"]'))
    let rank = section === 'botList' ? 6 : 7
    if (focused || row.contains(document.activeElement)) rank = 0
    else if (active || row === group.firstElementChild) rank = 1
    else if (branch || row.dataset.status === 'approval') rank = 2
    // Share the remaining area between repositories and recent activity.
    else if (section === 'repoList') rank = 3 + extraProjects++ * 2
    else if (section === 'projects') rank = 3 + extraSessions++
    let cost = rowHeight
    if (row.classList.contains('bot-node')) cost = botHeight + (first ? childHeight : 0)
    if (row.classList.contains('session')) cost = sessionHeight
    choices.push({ element: row, cost, rank })
    for (const child of children) {
      if (child === first) continue
      choices.push({ element: child, cost: childHeight, rank: focused ? 3 : 6, parent: rec })
    }
  }

  // Reserve an entry in every open group. Extra Bot profiles stay reachable
  // through the directory instead of pushing projects or sessions off screen.
  let shownBots = 0
  for (const choice of choices.toSorted((a, b) => a.rank - b.rank)) {
    const bot = choice.element.parentElement?.id === 'botList'
    const hide = Boolean(choice.parent?.row.hidden) ||
      (choice.rank > 1 && (choice.cost > space || (bot && shownBots >= 4)))
    setHidden(choice.element, hide)
    if (!hide) {
      space -= choice.cost
      if (bot) shownBots++
    }
  }

  for (const rec of rows) {
    const more = rec.row.querySelector<HTMLElement>(':scope > .bot-row > .nav-more')
    if (!more) continue
    const hiddenCount = rec.children.filter((child) => child.hidden).length
    setHidden(more, !hiddenCount)
    if (hiddenCount) {
      const label = `查看${more.dataset.name}的全部会话，另有 ${hiddenCount} 条`
      if (more.title !== label) {
        more.title = label
        more.setAttribute('aria-label', label)
      }
    }
  }
  for (const control of Array.from(tree.querySelectorAll<HTMLElement>('[data-list]'))) {
    const listId = control.dataset.list
    const list = listId ? document.getElementById(listId) : null
    const hasHidden = Boolean(
      list &&
        tree.contains(list) &&
        list.querySelector(':scope > [hidden], :scope > .sessions > [hidden]'),
    )
    setHidden(control, !hasHidden)
  }
}

/** Port of prototype `fitRail()`: project shortcuts that fit, then a more button. */
function fitRailDom(root: HTMLElement | null): void {
  const projects = root?.querySelector<HTMLElement>('.rail-projects')
  if (!projects?.clientHeight) return
  const rows = Array.from(projects.querySelectorAll<HTMLElement>('[data-action="project"]'))
  const more = projects.querySelector<HTMLElement>('[data-action="all-projects"]')
  if (!rows.length) {
    if (more) more.hidden = true
    return
  }
  const gap = parseFloat(getComputedStyle(projects).rowGap)
  const slots = Math.floor((projects.clientHeight + gap) / (parseFloat(getComputedStyle(rows[0]).height) + gap))
  if (more) setHidden(more, rows.length <= slots)
  const limit = slots - (more && !more.hidden ? 1 : 0)
  const selected = rows.findIndex((row) => row.getAttribute('aria-pressed') === 'true')
  const visible = selected >= limit ? limit - 1 : limit
  rows.forEach((row, index) => {
    setHidden(row, index >= visible && index !== selected)
  })
}

interface SessionRow {
  key: string
  draft: boolean
  title: string
  projects: string
  time: string
  pending: boolean
  running: boolean
  status: SessionStatus
}

function rowStatus(
  projection: ConversationProjection | undefined,
  approvalCount: number,
  fallback: { running: boolean; failed?: boolean; paused?: boolean },
): SessionStatus {
  // When a live projection exists it is authoritative; list summaries can lag
  // slightly behind the SSE completion event and would show a stale spinner.
  if (projection || approvalCount) return deriveSessionStatus(projection, approvalCount)
  if (fallback.running) return 'running'
  if (fallback.failed) return 'failed'
  if (fallback.paused) return 'paused'
  return 'idle'
}

function SessionStatusIcon({ status }: { status: Exclude<SessionStatus, 'idle'> }) {
  const Icon =
    status === 'running'
      ? LoaderCircle
      : status === 'failed'
        ? CircleAlert
        : status === 'approval'
          ? ShieldAlert
          : Pause
  return (
    <Icon
      size={12}
      aria-hidden="true"
      className={status === 'running' ? 'studio-spin' : undefined}
    />
  )
}

interface NavProps {
  narrow: boolean
  width?: number
  onAddProject?: () => void
}

export default function Nav({ narrow, width, onAddProject }: NavProps) {
  const navOpen = useStudio((state) => state.navOpen)
  const tabs = useStudio((state) => state.tabs)
  const activeTab = useStudio((state) => state.activeTab)
  const projections = useStudio((state) => state.projections)
  const conversations = useStudio((state) => state.conversations)
  const drafts = useStudio((state) => state.drafts)
  const projects = useStudio((state) => state.projects)
  const spaces = useStudio((state) => state.spaces)
  const targets = useStudio((state) => state.targets)
  const activeProjectFilter = useStudio((state) => state.activeProjectFilter)
  const page = useStudio((state) => state.page)
  const pendingToolCalls = useStudio((state) => state.pendingToolCalls)
  const settingsSection = useStudio((state) => state.settingsSection)
  const capabilities = useStudio((state) => state.capabilities)
  const features = capabilities?.features
  const showFleet = features?.fleet === true
  const showAgents = features?.agentCatalog === true && features?.agentSessions === true
  const showCollab = features?.collab === true
  const actions = useStudioActions()

  const [expandedBots, setExpandedBots] = useState<Set<string>>(() => new Set())
  const [directory, setDirectory] = useState<NavDirectoryRequest | null>(null)
  const [groupDialog, setGroupDialog] = useState<{ roomId: string | null } | null>(null)
  const treeRef = useRef<HTMLDivElement | null>(null)
  const rootRef = useRef<HTMLElement | null>(null)
  const priorityListRef = useRef('')

  const pendingCount = useMemo(
    () =>
      pendingTotal(collectPending(projections, conversations), pendingToolCalls.length),
    [projections, conversations, pendingToolCalls],
  )

  const approvalCounts = useMemo(
    () => pendingApprovalCountsById(pendingToolCalls),
    [pendingToolCalls],
  )

  const scope = useMemo(
    () =>
      resolveScope({
        activeTab,
        projections,
        drafts,
        conversations,
        projects,
        spaces,
      }),
    [activeTab, projections, drafts, conversations, projects, spaces],
  )

  const bots = useMemo(() => targets.filter((target) => target.kind === 'bot'), [targets])
  const projectLabels = useMemo(() => {
    const prefixes = new Set<string>()
    const shared = new Set<string>()
    for (const { code } of projects) {
      const prefix = code.slice(0, 3)
      if (prefixes.has(prefix)) shared.add(prefix)
      prefixes.add(prefix)
    }
    return projects.map(({ code }) => {
      const prefix = code.slice(0, 3)
      return shared.has(prefix) && code.length > 3 ? code[0] + code.slice(-2) : prefix
    })
  }, [projects])
  const agentTargets = useMemo(() => targets.filter((target) => target.kind === 'agent'), [targets])
  const groupRooms = useMemo(
    () =>
      conversations
        .filter((item) => Boolean(item.studio?.group))
        .toSorted((left, right) =>
          right.conversation.updatedAt.localeCompare(left.conversation.updatedAt),
        ),
    [conversations],
  )
  const filterProject = activeProjectFilter
    ? projects.find((project) => project.code === activeProjectFilter) ?? null
    : null
  const activeDraft = activeTab && isDraftKey(activeTab) ? drafts[activeTab] ?? null : null
  const activeConversationItem =
    activeTab && !isDraftKey(activeTab)
      ? conversations.find((item) => item.conversation.id === activeTab) ?? null
      : null
  const activeTargetIdentity = useMemo(() => {
    if (activeDraft?.targetKey) {
      const parts = activeDraft.targetKey.split(':')
      if (parts.length >= 2) {
        return { kind: parts[0]!, id: parts.slice(1, -1).join(':') || parts[1]!, version: null, name: null }
      }
    }
    if (activeConversationItem) {
      return conversationTargetIdentity(activeConversationItem, projections[activeConversationItem.conversation.id])
    }
    return null
  }, [activeDraft, activeConversationItem, projections])
  const activeBotIdentity =
    activeTargetIdentity?.kind === 'bot'
      ? `${activeTargetIdentity.kind}:${activeTargetIdentity.id}`
      : null

  useEffect(() => {
    if (!activeBotIdentity) return
    const activeBot = bots.find((bot) => `${bot.kind}:${bot.id}` === activeBotIdentity)
    if (!activeBot) return
    const key = targetKeyOf(activeBot)
    setExpandedBots((prev) => {
      if (prev.has(key)) return prev
      const next = new Set(prev)
      next.add(key)
      return next
    })
  }, [activeBotIdentity, bots])

  const sessionRows = useMemo<SessionRow[]>(() => {
    const filterCode = activeProjectFilter
    const filterId = filterProject?.id ?? null
    const seen = new Set<string>()

    const conversationRows: SessionRow[] = []
    const matchesFilter = (id: string, listItem?: (typeof conversations)[number]) => {
      if (!filterCode) return true
      if (listItem) {
        if (listItem.primaryProjectCode === filterCode) return true
        if (listItem.studio?.projectCodes.includes(filterCode)) return true
      }
      const projection = projections[id]
      if (!projection) return false
      if (filterId && projection.conversation.primaryProjectId === filterId) return true
      if (projection.members.some((member) => member.projectCode === filterCode)) return true
      if (filterId && projection.bindings.some((binding) => binding.projectId === filterId)) return true
      return false
    }

    for (const item of conversations) {
      const id = item.conversation.id
      if (seen.has(id)) continue
      if (!matchesFilter(id, item)) continue
      seen.add(id)
      const projection = projections[id]
      const generation = projection?.studio?.activeGeneration
      const pending =
        item.pendingInputCount > 0 ||
        Boolean(item.activeHoldId) ||
        Boolean(projection?.activeHoldId) ||
        (projection?.studio?.pendingReasons.length ?? 0) > 0
      const running =
        item.activeAttemptCount > 0 ||
        Boolean(generation && (generation.state === 'queued' || generation.state === 'streaming' || generation.state === 'stopping'))
      const codes = projection?.members.map((member) => member.projectCode) ?? item.studio?.projectCodes
      conversationRows.push({
        key: id,
        projects: codes?.join(' · ') || item.primaryProjectCode || '',
        draft: false,
        title: cleanTitle(projection?.conversation.title || item.conversation.title) || '新会话',
        time: formatShortTime(item.conversation.updatedAt),
        pending,
        running,
        status: rowStatus(projection, approvalCounts[id] ?? 0, {
          running: running || Boolean(item.studio?.activeGenerationId),
          failed: item.studio?.pendingReasons.includes('failure') ?? false,
          paused: Boolean(item.activeHoldId),
        }),
      })
    }

    for (const key of tabs) {
      if (isDraftKey(key) || seen.has(key)) continue
      if (!matchesFilter(key)) continue
      seen.add(key)
      const projection = projections[key]
      const generation = projection?.studio?.activeGeneration
      const pending =
        Boolean(projection?.activeHoldId) || (projection?.studio?.pendingReasons.length ?? 0) > 0
      const running = Boolean(generation && (generation.state === 'queued' || generation.state === 'streaming' || generation.state === 'stopping'))
      conversationRows.push({
        key,
        projects: projection?.members.map((member) => member.projectCode).join(' · ') ?? '',
        draft: false,
        title: cleanTitle(projection?.conversation.title) || '新会话',
        time: '',
        pending,
        running,
        status: rowStatus(projection, approvalCounts[key] ?? 0, {
          running,
          paused: Boolean(projection?.activeHoldId),
        }),
      })
    }

    // Like the prototype, the recent list contains conversations only; open
    // new-session drafts live in the title-bar tabs until they are sent.
    return conversationRows
  }, [tabs, conversations, projections, activeProjectFilter, filterProject, approvalCounts])

  const [botsOpen, setBotsOpen] = useNavSection('bots', bots.length > 0)
  const [groupsOpen, setGroupsOpen] = useNavSection('groups', groupRooms.length > 0)
  const [projectsOpen, setProjectsOpen] = useNavSection('projects', projects.length > 0)
  const [sessionsOpen, setSessionsOpen] = useNavSection('sessions', sessionRows.length > 0 || !!filterProject)
  const [agentsOpen, setAgentsOpen] = useNavSection('agents', agentTargets.length > 0)

  const runAndDismiss = (fn: () => void) => {
    fn()
    if (narrow) actions.toggleNav(false)
  }

  const toggleBot = (key: string, threadsId: string) => {
    const willOpen = !expandedBots.has(key)
    toggleList(threadsId, willOpen, () => {
      setExpandedBots((prev) => {
        const next = new Set(prev)
        if (next.has(key)) next.delete(key)
        else next.add(key)
        return next
      })
    })
  }

  const toggleList = (listId: string, willOpen: boolean, update: () => void) => {
    priorityListRef.current = willOpen ? listId : ''
    update()
  }

  // Fit whole rows to the live pane after every render, then again whenever
  // the pane resizes (window height, rail/expanded switch, fonts).
  useLayoutEffect(() => {
    fitSidebarDom(treeRef.current, priorityListRef.current)
    fitRailDom(rootRef.current)
  })

  useEffect(() => {
    const runFit = () => {
      fitSidebarDom(treeRef.current, priorityListRef.current)
      fitRailDom(rootRef.current)
    }
    const root = rootRef.current
    if (!root || typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', runFit)
      return () => window.removeEventListener('resize', runFit)
    }
    const observer = new ResizeObserver(runFit)
    observer.observe(root)
    const tree = treeRef.current
    if (tree) observer.observe(tree)
    window.addEventListener('resize', runFit)
    const frame = window.requestAnimationFrame(runFit)
    return () => {
      window.cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener('resize', runFit)
    }
  }, [navOpen, narrow])

  useLayoutEffect(() => {
    const list = document.getElementById(priorityListRef.current)
    if (!list || list.hidden) return
    const animation = animateNavList(list)
    return () => animation?.cancel()
  }, [botsOpen, groupsOpen, projectsOpen, sessionsOpen, agentsOpen, expandedBots])

  // Keep shortcut order, hit targets and feature gates identical in both layouts.
  const shortcuts = (
    <div className="shortcuts stack">
      <div
        className="shortcut-group shortcut-group--launch"
        data-category="launch"
        role="group"
        aria-label="快速开始"
      >
        <button
          type="button"
          className="create"
          data-action="new"
          data-hint={`新建会话 · ${modLabel('N')}`}
          onClick={() => runAndDismiss(() => actions.newDraft())}
        >
          <SquarePen size={17} aria-hidden="true" />
          新建会话
          <kbd>{modLabel('N')}</kbd>
        </button>
        <button
          type="button"
          data-action="inbox"
          data-count={String(pendingCount)}
          data-hint={`待处理 · ${pendingCount} · ${modLabel('I')}`}
          aria-label={`待处理 · ${pendingCount}`}
          onMouseDown={preserveComposerFocus}
          onClick={() => runAndDismiss(() => actions.setPendingOpen(true))}
        >
          <Inbox size={17} aria-hidden="true" />
          待处理
          {pendingCount > 0 ? <small className="badge">{pendingCount > 99 ? '99+' : pendingCount}</small> : null}
        </button>
      </div>
      <div
        className="shortcut-group shortcut-group--workspace"
        data-category="workspace"
        role="group"
        aria-label="工作台"
      >
        <button
          type="button"
          data-action="skills"
          aria-current={page === 'library' ? 'page' : undefined}
          data-hint="技能库"
          onClick={() => runAndDismiss(() => actions.openPage('library'))}
        >
          <LibraryBig size={17} aria-hidden="true" />
          技能库
        </button>
        <div className="row">
          <button
            type="button"
            className="flex"
            data-action="studio"
            data-name="spaces"
            aria-current={page === 'spaces' ? 'page' : undefined}
            data-hint="协作空间"
            onClick={() => runAndDismiss(() => actions.openPage('spaces'))}
          >
            <Boxes size={17} aria-hidden="true" />
            协作空间
            {scope.spaceName ? (
              <small className="ellipsis" title={scope.spaceName}>
                {scope.spaceName}
              </small>
            ) : null}
          </button>
          <button
            type="button"
            className="icon"
            data-action="add-space"
            data-hint="新建协作空间"
            aria-label="新建协作空间"
            onClick={() => runAndDismiss(() => actions.openPage('spaces'))}
          >
            <Plus size={15} aria-hidden="true" />
          </button>
        </div>
        <div className="row studio-pair">
          <button
            type="button"
            data-action="studio"
            data-name="orchestration"
            aria-current={page === 'orchestration' ? 'page' : undefined}
            data-hint="编排"
            onClick={() => runAndDismiss(() => actions.openPage('orchestration'))}
          >
            <Workflow size={17} aria-hidden="true" />
            编排
          </button>
          <button
            type="button"
            data-action="studio"
            data-name="automations"
            aria-current={page === 'automations' ? 'page' : undefined}
            data-hint="自动化"
            onClick={() => runAndDismiss(() => actions.openPage('automations'))}
          >
            <Clock size={17} aria-hidden="true" />
            自动化
          </button>
        </div>
      </div>
      {showFleet || showAgents || showCollab ? (
        <div
          className="shortcut-group shortcut-group--agents"
          data-category="agents"
          role="group"
          aria-label="Agent 协作"
        >
          <div className="row cf-nav-feature-row" aria-label="多 Agent 协作入口">
            {showFleet ? (
              <button
                type="button"
                data-action="studio"
                data-name="fleet"
                data-hint="Fleet · Agent 舰队"
                aria-current={page === 'fleet' ? 'page' : undefined}
                onClick={() => runAndDismiss(() => actions.openPage('fleet'))}
              >
                <Radar size={16} aria-hidden="true" />
                Fleet
              </button>
            ) : null}
            {showAgents ? (
              <button
                type="button"
                data-action="studio"
                data-name="agents"
                data-hint="Agents · 会话管理"
                aria-current={page === 'agents' ? 'page' : undefined}
                onClick={() => runAndDismiss(() => actions.openPage('agents'))}
              >
                <Bot size={16} aria-hidden="true" />
                Agents
              </button>
            ) : null}
            {showCollab ? (
              <button
                type="button"
                data-action="studio"
                data-name="collab"
                data-hint="Collab · 多 Agent 协作"
                aria-current={page === 'collab' ? 'page' : undefined}
                onClick={() => runAndDismiss(() => actions.openPage('collab'))}
              >
                <Users size={16} aria-hidden="true" />
                Collab
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  )

  if (!navOpen) {
    return (
      <>
        <nav ref={rootRef} id="navRail" className="rail" aria-label="项目快捷操作">
          {shortcuts}
          <button
            type="button"
            className="icon"
            data-action="search"
            data-hint={`搜索会话 · ${modLabel('K')}`}
            aria-label="快速切换"
            onMouseDown={preserveComposerFocus}
            onClick={() => actions.setQuickSwitchOpen(true)}
          >
            <Search size={18} aria-hidden="true" />
          </button>
          <hr />
          <div className="rail-projects">
            {projects.map((project, index) => {
              const selected = activeProjectFilter === project.code
              return (
                <button
                  key={project.id}
                  type="button"
                  className="icon"
                  data-action="project"
                  data-name={project.code}
                  data-hint={`${project.name || project.code} · ${project.code}\n${project.path}`}
                  aria-label={`${project.name || project.code} · ${project.code}`}
                  aria-description={project.path}
                  aria-pressed={selected}
                  onClick={() => actions.setProjectFilter(selected ? null : project.code)}
                >
                  <span className="rail-project-code" aria-hidden="true">{projectLabels[index]}</span>
                </button>
              )
            })}
            <button
              type="button"
              className="icon"
              data-action="all-projects"
              data-hint="查看全部项目"
              aria-label="查看全部项目"
              hidden
              onClick={() => setDirectory({ kind: 'projects' })}
            >
              <MoreHorizontal size={18} aria-hidden="true" />
            </button>
          </div>
          <button
            type="button"
            className="icon"
            data-action="add-project"
            data-hint="添加项目"
            aria-label="添加项目"
            onClick={() => {
              if (narrow) actions.toggleNav(false)
              onAddProject?.()
            }}
          >
            <Plus size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon"
            data-action="agents"
            aria-label="管理智能体"
            data-hint="管理智能体"
            aria-pressed={page === 'settings' && settingsSection === 'agents'}
            onClick={() => runAndDismiss(() => actions.openSettings('agents'))}
          >
            <Bot size={18} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon"
            data-action="settings"
            aria-label={`设置 · ${modLabel(',')}`}
            data-hint={`设置 · ${modLabel(',')}`}
            aria-pressed={page === 'settings' && settingsSection !== 'agents'}
            onClick={() => runAndDismiss(() => actions.openSettings('look'))}
          >
            <Settings size={18} aria-hidden="true" />
          </button>
        </nav>
        {directory ? (
          <DirectorySheet
            key={`${directory.kind}:${'projectCode' in directory ? directory.projectCode ?? '' : 'targetKey' in directory ? directory.targetKey : ''}`}
            request={directory}
            onClose={() => setDirectory(null)}
            onAddProject={() => {
              setDirectory(null)
              onAddProject?.()
            }}
          />
        ) : null}
      </>
    )
  }

  return (
    <>
    <aside
      ref={rootRef}
      id="hNav"
      aria-label="项目与会话"
      style={width != null ? { width: `${width}px` } : undefined}
    >
      {shortcuts}

      <div id="navTree" ref={treeRef}>
        <button
          type="button"
          className="nav-search"
          data-action="find"
          title={`搜索会话、对象与命令 · ${modLabel('K')}`}
          aria-label="搜索会话、对象与命令"
          onMouseDown={preserveComposerFocus}
          onClick={() => runAndDismiss(() => actions.setQuickSwitchOpen(true))}
        >
          <Search size={14} aria-hidden="true" />
          <span>搜索</span>
          <kbd>{modLabel('K')}</kbd>
        </button>
        <div
          className="rail-label projects-label"
          data-section="projects"
          data-active={activeProjectFilter ? 'true' : undefined}
        >
          <button
            type="button"
            className="icon bot-arrow"
            aria-expanded={projectsOpen}
            aria-controls="repoList"
            aria-label="切换项目目录"
            onClick={() => toggleList('repoList', !projectsOpen, () => setProjectsOpen(!projectsOpen))}
          >
            <ChevronDown size={12} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="flex"
            title="查看全部项目"
            onClick={() => setDirectory({ kind: 'projects' })}
          >
            <span className="nav-section-label">项目</span>
            <span className="nav-section-count">{projects.length}</span>
          </button>
          <button
            type="button"
            className="nav-more"
            data-action="all-projects"
            data-list="repoList"
            title="查看全部项目"
            aria-label="查看全部项目"
            hidden
            onClick={() => setDirectory({ kind: 'projects' })}
          >
            更多
          </button>
          {activeProjectFilter ? (
            <button
              type="button"
              className="icon"
              title="清除项目筛选"
              aria-label="清除项目筛选"
              onClick={() => actions.setProjectFilter(null)}
            >
              <X size={14} aria-hidden="true" />
            </button>
          ) : null}
          <button
            type="button"
            className="icon"
            data-action="add-project"
            title="添加项目"
            aria-label="添加项目"
            onClick={() => runAndDismiss(() => onAddProject?.())}
          >
            <Plus size={15} aria-hidden="true" />
          </button>
        </div>
        {projectsOpen ? (
          <div id="repoList">
            {projects.length === 0 ? (
              <small className="studio-empty">还没有项目</small>
            ) : (
              projects.map((project) => {
                const active = activeProjectFilter === project.code
                const inScope = scope.projectIds.includes(project.id)
                const ProjectIcon = inScope ? FolderCheck : Folder
                const name = project.name || project.code
                return (
                  <section className="project" key={project.id} data-operation={inScope || undefined}>
                    <div className="row">
                      <button
                        type="button"
                        className="flex"
                        data-action="filter"
                        data-name={project.code}
                        aria-pressed={active}
                        title={`${inScope ? '本轮操作项目 · ' : ''}${active ? '清除会话筛选' : `仅筛选${name}的会话`} · ${project.code}\n${project.path}`}
                        onClick={() => actions.setProjectFilter(active ? null : project.code)}
                      >
                        <ProjectIcon size={15} aria-hidden="true" />
                        <span className="ellipsis">{name}</span>
                        {name !== project.code ? <small className="ellipsis">{project.code}</small> : null}
                      </button>
                      <button
                        type="button"
                        className="icon"
                        data-action="new"
                        data-name={project.code}
                        title={`在${name}新建会话`}
                        aria-label={`在${name}新建会话`}
                        onClick={() => runAndDismiss(() => actions.newDraft({ projectId: project.id }))}
                      >
                        <Plus size={15} aria-hidden="true" />
                      </button>
                    </div>
                  </section>
                )
              })
            )}
          </div>
        ) : null}

        <div
          className="rail-label sessions-label"
          data-section="sessions"
          data-active={activeTab && !isDraftKey(activeTab) ? 'true' : undefined}
        >
          <button
            type="button"
            className="icon bot-arrow"
            aria-expanded={sessionsOpen}
            aria-controls="projects"
            aria-label="切换会话目录"
            onClick={() => toggleList('projects', !sessionsOpen, () => setSessionsOpen(!sessionsOpen))}
          >
            <ChevronDown size={12} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="flex"
            title={filterProject ? `查看全部会话（当前筛选：${filterProject.name}）` : '查看全部会话'}
            onClick={() => setDirectory({ kind: 'chats', projectCode: activeProjectFilter })}
          >
            <span className="ellipsis">{filterProject ? `筛选 · ${filterProject.name}` : '最近会话'}</span>
            <span className="nav-section-count">{sessionRows.length}</span>
          </button>
          <button
            type="button"
            className="nav-more"
            data-action="all-chats"
            data-list="projects"
            title="查看全部会话"
            aria-label="查看全部会话"
            hidden
            onClick={() => setDirectory({ kind: 'chats', projectCode: activeProjectFilter })}
          >
            更多
          </button>
          <button
            type="button"
            className="icon"
            title={`搜索会话 · ${modLabel('K')}`}
            aria-label="搜索会话"
            onClick={() => actions.setQuickSwitchOpen(true)}
          >
            <Search size={15} aria-hidden="true" />
          </button>
        </div>
        {sessionsOpen ? (
          <div id="projects">
            <div className="sessions">
              {sessionRows.length === 0 ? (
                <small className="studio-empty">{filterProject ? '此项目暂无会话' : '暂无会话'}</small>
              ) : (
                sessionRows.map((row) => {
                  const statusMeta = SESSION_STATUS_META[row.status]
                  const statusLabel =
                    row.status !== 'idle'
                      ? statusMeta.label
                      : row.pending
                        ? '待处理'
                        : row.draft
                          ? '草稿'
                          : row.time
                  return (
                    <button
                      key={row.key}
                      type="button"
                      className="session"
                      data-action={row.draft ? 'draft' : 'open'}
                      data-name={row.key}
                      data-status={row.status}
                      aria-current={row.key === activeTab}
                      title={[row.title, row.projects, statusLabel].filter(Boolean).join(' · ')}
                      onClick={() =>
                        runAndDismiss(() => {
                          if (row.draft) actions.setActiveTab(row.key)
                          else void actions.openConversation(row.key)
                        })
                      }
                    >
                      {row.draft ? (
                        <PenLine size={15} aria-hidden="true" />
                      ) : (
                        <MessageSquare size={15} aria-hidden="true" />
                      )}
                      <span className="ellipsis flex">{row.title}</span>
                      <span className="nav-session-meta">
                        <small className="ellipsis">{row.projects}</small>
                        {row.status !== 'idle' ? (
                          <small
                            className={`session-status session-status--${row.status}`}
                            data-state={row.status}
                            data-tone={statusMeta.tone}
                            role="img"
                            aria-label={statusMeta.label}
                            title={statusMeta.label}
                          >
                            <SessionStatusIcon status={row.status} />
                            <span className="session-status__label">{statusMeta.label}</span>
                          </small>
                        ) : row.pending ? (
                          <small className="warn">待处理</small>
                        ) : row.time ? (
                          <small>{row.time}</small>
                        ) : null}
                      </span>
                    </button>
                  )
                })
              )}
            </div>
          </div>
        ) : null}

        <div className="rail-label bot-label" data-section="bots">
          <button
            type="button"
            className="icon bot-arrow"
            aria-expanded={botsOpen}
            aria-controls="botList"
            aria-label="切换 Bots 目录"
            onClick={() => toggleList('botList', !botsOpen, () => setBotsOpen(!botsOpen))}
          >
            <ChevronDown size={12} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="flex"
            title="管理 Bots"
            onClick={() => runAndDismiss(() => actions.openSettings('bots'))}
          >
            <span className="nav-section-label">Bots</span>
            <span className="nav-section-count">{bots.length}</span>
          </button>
          <button
            type="button"
            className="nav-more"
            data-action="find-bots"
            data-list="botList"
            title="查看全部 Bots"
            aria-label="查看全部 Bots"
            hidden
            onClick={() => setDirectory({ kind: 'bots' })}
          >
            更多
          </button>
          <button
            type="button"
            className="icon"
            title={`搜索 Bots · ${modLabel('K')}`}
            aria-label="搜索 Bots"
            onClick={() => runAndDismiss(() => actions.setQuickSwitchOpen(true))}
          >
            <Search size={15} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon"
            title="新建 Bot"
            aria-label="新建 Bot"
            onClick={() => runAndDismiss(() => actions.openSettings('bots'))}
          >
            <Plus size={15} aria-hidden="true" />
          </button>
        </div>
        {botsOpen ? (
          <div id="botList">
            {bots.length === 0 ? (
              <small className="studio-empty">暂无 Bots</small>
            ) : (
              bots.map((bot) => {
                const key = targetKeyOf(bot)
                const active =
                  activeDraft?.targetKey === key ||
                  (activeTargetIdentity?.kind === bot.kind && activeTargetIdentity.id === bot.id)
                const open = expandedBots.has(key)
                const threadsId = `threads-${`${bot.kind}-${bot.id}`.replace(/[^a-zA-Z0-9_-]/g, '-')}`
                const nestedDrafts = tabs.filter((tab) => isDraftKey(tab) && drafts[tab]?.targetKey === key).toReversed()
                const nestedConversations = conversations
                  .filter(
                    (item) =>
                      !item.studio?.group &&
                      conversationMatchesTarget(
                        item,
                        bot.kind,
                        bot.id,
                        projections[item.conversation.id],
                      ),
                  )
                  .toSorted((left, right) =>
                    right.conversation.updatedAt.localeCompare(left.conversation.updatedAt),
                  )
                const summary = bot.bio || 'Bot'
                return (
                  <div className="bot-node" key={key}>
                    <div className="bot-row" data-active={active}>
                      <button
                        type="button"
                        className="bot-name flex"
                        aria-current={active}
                        title={`${bot.name} · ${summary}`}
                        onClick={() => runAndDismiss(() => actions.newDraft({ targetKey: key }))}
                      >
                        <span className="avatar">
                          <Bot size={15} aria-hidden="true" />
                        </span>
                        <span className="stack flex">
                          <b className="ellipsis">{bot.name}</b>
                          <small className="ellipsis" data-attention="false">
                            {summary}
                          </small>
                        </span>
                      </button>
                      <button
                        type="button"
                        className="nav-more"
                        data-action="all-threads"
                        data-name={bot.name}
                        title={`查看${bot.name}的全部会话`}
                        aria-label={`查看${bot.name}的全部会话`}
                        hidden
                        onClick={() => setDirectory({ kind: 'threads', targetKey: key, botName: bot.name })}
                      >
                        更多
                      </button>
                      <button
                        type="button"
                        className="icon bot-arrow"
                        aria-expanded={open}
                        aria-controls={threadsId}
                        aria-label={`${bot.name}的会话`}
                        title={open ? '收起会话' : '展开会话'}
                        onClick={() => toggleBot(key, threadsId)}
                      >
                        <ChevronDown size={12} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="icon"
                        title={`与${bot.name}新建会话`}
                        aria-label={`与${bot.name}新建会话`}
                        onClick={() => runAndDismiss(() => actions.newDraft({ targetKey: key }))}
                      >
                        <Plus size={15} aria-hidden="true" />
                      </button>
                    </div>
                    {open ? (
                      <div className="bot-threads" id={threadsId}>
                        {nestedDrafts.length + nestedConversations.length ? (
                          <>
                            {nestedDrafts.map((tab) => {
                              const title = draftTitle(tab, drafts[tab], tabs)
                              return (
                                <button
                                  key={tab}
                                  type="button"
                                  className="bot-conversation"
                                  aria-current={tab === activeTab}
                                  title={title}
                                  onClick={() => runAndDismiss(() => actions.setActiveTab(tab))}
                                >
                                  <MessageSquare size={13} aria-hidden="true" />
                                  <span className="flex ellipsis">{title}</span>
                                  <small>草稿</small>
                                </button>
                              )
                            })}
                            {nestedConversations.map((item) => {
                              const id = item.conversation.id
                              const projection = projections[id]
                              const title =
                                firstLine(projection?.conversation.title || item.conversation.title) ||
                                '新会话'
                              const running =
                                item.activeAttemptCount > 0 ||
                                Boolean(item.studio?.activeGenerationId) ||
                                Boolean(projection?.studio?.activeGeneration)
                              return (
                                <button
                                  key={`conversation:${id}`}
                                  type="button"
                                  className="bot-conversation"
                                  data-conversation-id={id}
                                  aria-current={id === activeTab}
                                  title={title}
                                  onClick={() =>
                                    runAndDismiss(() => {
                                      void actions.openConversation(id)
                                    })
                                  }
                                >
                                  <MessageSquare size={13} aria-hidden="true" />
                                  <span className="flex ellipsis">{title}</span>
                                  <small data-running={running ? 'true' : undefined}>
                                    {running
                                      ? '运行中'
                                      : formatShortTime(item.conversation.updatedAt)}
                                  </small>
                                </button>
                              )
                            })}
                          </>
                        ) : (
                          <button
                            type="button"
                            className="bot-conversation"
                            onClick={() => runAndDismiss(() => actions.newDraft({ targetKey: key }))}
                          >
                            <Plus size={13} aria-hidden="true" />
                            发起首次会话
                          </button>
                        )}
                      </div>
                    ) : null}
                  </div>
                )
              })
            )}
          </div>
        ) : null}

        <div className="rail-label group-label" data-section="groups">
          <button
            type="button"
            className="icon bot-arrow"
            aria-expanded={groupsOpen}
            aria-controls="groupList"
            aria-label="切换群聊目录"
            onClick={() => toggleList('groupList', !groupsOpen, () => setGroupsOpen(!groupsOpen))}
          >
            <ChevronDown size={12} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="flex"
            title="Bot 群聊 · 多 Bot 通过 @ 提及协作"
            aria-expanded={groupsOpen}
            aria-controls="groupList"
            onClick={() => toggleList('groupList', !groupsOpen, () => setGroupsOpen(!groupsOpen))}
          >
            <span className="nav-section-label">群聊</span>
            <span className="nav-section-count">{groupRooms.length}</span>
          </button>
          <button
            type="button"
            className="icon"
            data-action="new-group-chat"
            title="新建 Bot 群聊"
            aria-label="新建 Bot 群聊"
            onClick={() => runAndDismiss(() => setGroupDialog({ roomId: null }))}
          >
            <Plus size={15} aria-hidden="true" />
          </button>
        </div>
        {groupsOpen ? (
          <div id="groupList">
            {groupRooms.length === 0 ? (
              <small className="studio-empty">
                {bots.length === 0 ? '暂无群聊，先创建 Bot' : '暂无群聊'}
              </small>
            ) : (
              groupRooms.map((item) => {
                const summary = item.studio?.group
                if (!summary) return null
                const id = item.conversation.id
                const active = activeTab === id
                const running =
                  item.activeAttemptCount > 0 ||
                  Boolean(item.studio?.activeGenerationId) ||
                  Boolean(projections[id]?.studio?.activeGeneration)
                return (
                  <div className="bot-node group-node" key={id} data-group-room={id}>
                    <div className="bot-row" data-active={active}>
                      <button
                        type="button"
                        className="bot-name group-name flex"
                        aria-current={active}
                        title={`${summary.name} · ${summary.memberNames.join('、')}`}
                        onClick={() =>
                          runAndDismiss(() => {
                            void actions.openConversation(id)
                          })
                        }
                      >
                        <span className="avatar">
                          <Users size={15} aria-hidden="true" />
                        </span>
                        <span className="stack flex">
                          <b className="ellipsis">{summary.name}</b>
                          <small className="ellipsis">
                            {running
                              ? '运行中'
                              : summary.memberNames.join('、') || 'Bot 群聊'}
                          </small>
                        </span>
                      </button>
                      <button
                        type="button"
                        className="icon group-edit"
                        title={`编辑${summary.name}`}
                        aria-label={`编辑群聊 ${summary.name}`}
                        onClick={() => runAndDismiss(() => setGroupDialog({ roomId: id }))}
                      >
                        <PenLine size={14} aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                )
              })
            )}
          </div>
        ) : null}

        <div className="agents">
          <div
            className="rail-label agents-label"
            data-section="agents"
            data-active={page === 'agents' || (page === 'settings' && settingsSection === 'agents') ? 'true' : undefined}
          >
            <button
              type="button"
              className="icon bot-arrow"
              aria-expanded={agentsOpen}
              aria-controls="agentList"
              aria-label="切换智能体目录"
              onClick={() => toggleList('agentList', !agentsOpen, () => setAgentsOpen(!agentsOpen))}
            >
              <ChevronDown size={12} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="flex"
              aria-label="智能体 · Agents"
              title="管理智能体"
              onClick={() => runAndDismiss(() => actions.openSettings('agents'))}
            >
              <span>
                智能体<span className="agent-suffix"> · Agents</span>
              </span>
              <span className="nav-section-count">{agentTargets.length}</span>
            </button>
            <button
              type="button"
              className="nav-more"
              data-action="agents"
              data-list="agentList"
              title="管理全部智能体"
              aria-label="管理全部智能体"
              hidden
              onClick={() => runAndDismiss(() => actions.openSettings('agents'))}
            >
              更多
            </button>
            <button
              type="button"
              className="icon"
              title="新建 Agent"
              aria-label="新建 Agent"
              onClick={() => runAndDismiss(() => actions.openSettings('agents'))}
            >
              <Plus size={15} aria-hidden="true" />
            </button>
          </div>
          {agentsOpen ? (
            <div id="agentList">
              {agentTargets.length > 0 ? (
                agentTargets.map((target) => {
                  const key = targetKeyOf(target)
                  return (
                    <button
                      key={key}
                      type="button"
                      data-action="agent"
                      data-name={target.name}
                      aria-current={activeTargetIdentity?.kind === target.kind && activeTargetIdentity.id === target.id}
                      title={`${target.name} · ${target.bio || targetKindLabel(target.kind)}`}
                      onClick={() => runAndDismiss(() => actions.newDraft({ targetKey: key }))}
                    >
                      <span className="avatar">
                        <Sparkles size={13} aria-hidden="true" />
                      </span>
                      <span className="ellipsis flex">{target.name}</span>
                      <span className="agent-status">{target.harness || targetKindLabel(target.kind)}</span>
                    </button>
                  )
                })
              ) : (
                <small className="studio-empty">暂无 Agents</small>
              )}
            </div>
          ) : null}
        </div>
      </div>

      <button
        type="button"
        className="settings"
        data-action="settings"
        data-hint={`设置 · ${modLabel(',')}`}
        onClick={() => runAndDismiss(() => actions.openSettings('look'))}
      >
        <Settings size={17} aria-hidden="true" />
        设置
        <kbd>{modLabel(',')}</kbd>
      </button>
    </aside>
    {directory ? (
      <DirectorySheet
        key={`${directory.kind}:${'projectCode' in directory ? directory.projectCode ?? '' : 'targetKey' in directory ? directory.targetKey : ''}`}
        request={directory}
        onClose={() => setDirectory(null)}
        onAddProject={() => {
          setDirectory(null)
          onAddProject?.()
        }}
      />
    ) : null}
    {groupDialog ? (
      <GroupChatDialog
        key={groupDialog.roomId ?? 'new-group'}
        roomId={groupDialog.roomId}
        onClose={() => setGroupDialog(null)}
      />
    ) : null}
    </>
  )
}
