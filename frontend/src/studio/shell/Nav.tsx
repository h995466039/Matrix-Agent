import { useMemo, useState } from 'react'
import {
  Bot,
  Boxes,
  ChevronDown,
  Clock,
  Folder,
  Inbox,
  LibraryBig,
  MessageSquare,
  PenLine,
  Plus,
  Search,
  Settings,
  Sparkles,
  SquarePen,
  Workflow,
  X,
} from 'lucide-react'
import { useStudio, useStudioActions } from '../store'
import { formatShortTime, isDraftKey, targetKeyOf } from '../types'
import { collectPending, pendingTotal } from './pending'
import { firstLine, modLabel, resolveScope, targetKindLabel } from './utils'

interface SessionRow {
  key: string
  draft: boolean
  title: string
  time: string
  pending: boolean
  running: boolean
}

interface NavProps {
  narrow: boolean
  width?: number
}

export default function Nav({ narrow, width }: NavProps) {
  const navOpen = useStudio((state) => state.navOpen)
  const tabs = useStudio((state) => state.tabs)
  const activeTab = useStudio((state) => state.activeTab)
  const projections = useStudio((state) => state.projections)
  const conversations = useStudio((state) => state.conversations)
  const drafts = useStudio((state) => state.drafts)
  const projects = useStudio((state) => state.projects)
  const spaces = useStudio((state) => state.spaces)
  const targets = useStudio((state) => state.targets)
  const agents = useStudio((state) => state.agents)
  const activeProjectFilter = useStudio((state) => state.activeProjectFilter)
  const page = useStudio((state) => state.page)
  const settingsSection = useStudio((state) => state.settingsSection)
  const actions = useStudioActions()

  const [botsOpen, setBotsOpen] = useState(true)
  const [projectsOpen, setProjectsOpen] = useState(true)
  const [sessionsOpen, setSessionsOpen] = useState(true)
  const [agentsOpen, setAgentsOpen] = useState(true)
  const [expandedBots, setExpandedBots] = useState<Set<string>>(() => new Set())

  const pendingCount = useMemo(
    () => pendingTotal(collectPending(projections, conversations)),
    [projections, conversations],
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
        activeProjectFilter,
      }),
    [activeTab, projections, drafts, conversations, projects, spaces, activeProjectFilter],
  )

  const bots = useMemo(() => targets.filter((target) => target.kind === 'bot'), [targets])
  const agentTargets = useMemo(() => targets.filter((target) => target.kind === 'agent'), [targets])
  const filterProject = activeProjectFilter
    ? projects.find((project) => project.code === activeProjectFilter) ?? null
    : null
  const activeDraft = activeTab && isDraftKey(activeTab) ? drafts[activeTab] ?? null : null

  const sessionRows = useMemo<SessionRow[]>(() => {
    const filterCode = activeProjectFilter
    const filterId = filterProject?.id ?? null
    const seen = new Set<string>()
    const draftRows: SessionRow[] = []

    for (const key of tabs) {
      if (!isDraftKey(key)) continue
      const draft = drafts[key]
      if (!draft) continue
      if (filterCode && (!filterId || !draft.projectIds.includes(filterId))) continue
      seen.add(key)
      draftRows.push({
        key,
        draft: true,
        title: firstLine(draft.body) || '新会话',
        time: '草稿',
        pending: false,
        running: false,
      })
    }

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
      conversationRows.push({
        key: id,
        draft: false,
        title: projection?.conversation.title || item.conversation.title || '新会话',
        time: formatShortTime(item.conversation.updatedAt),
        pending,
        running,
      })
    }

    for (const key of tabs) {
      if (isDraftKey(key) || seen.has(key)) continue
      if (!matchesFilter(key)) continue
      seen.add(key)
      const projection = projections[key]
      const generation = projection?.studio?.activeGeneration
      conversationRows.push({
        key,
        draft: false,
        title: projection?.conversation.title || '新会话',
        time: '',
        pending: Boolean(projection?.activeHoldId) || (projection?.studio?.pendingReasons.length ?? 0) > 0,
        running: Boolean(generation && (generation.state === 'queued' || generation.state === 'streaming' || generation.state === 'stopping')),
      })
    }

    return [...draftRows, ...conversationRows]
  }, [tabs, drafts, conversations, projections, activeProjectFilter, filterProject])

  const runAndDismiss = (fn: () => void) => {
    fn()
    if (narrow) actions.toggleNav(false)
  }

  const toggleBot = (key: string) => {
    setExpandedBots((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  if (!navOpen) {
    return (
      <nav id="navRail" className="rail" aria-label="项目快捷操作">
        <button
          type="button"
          className="icon"
          data-action="new"
          title={`新建会话 · ${modLabel('N')}`}
          aria-label="新建会话"
          onClick={() => runAndDismiss(() => actions.newDraft())}
        >
          <SquarePen size={18} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon"
          data-action="search"
          title={`搜索会话 · ${modLabel('K')}`}
          aria-label="快速切换"
          onClick={() => actions.setQuickSwitchOpen(true)}
        >
          <Search size={18} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon"
          data-action="inbox"
          data-count={String(pendingCount)}
          title={`待处理 · ${pendingCount}`}
          aria-label={`待处理 · ${pendingCount}`}
          onClick={() => runAndDismiss(() => actions.setPendingOpen(true))}
        >
          <Inbox size={18} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon"
          data-action="skills"
          aria-label="技能库"
          title="技能库"
          aria-pressed={page === 'library'}
          onClick={() => runAndDismiss(() => actions.openPage('library'))}
        >
          <LibraryBig size={18} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon"
          data-action="studio"
          data-name="spaces"
          aria-label="协作空间"
          title="协作空间"
          aria-pressed={page === 'spaces'}
          onClick={() => runAndDismiss(() => actions.openPage('spaces'))}
        >
          <Boxes size={18} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon"
          data-action="studio"
          data-name="orchestration"
          aria-label="编排"
          title="编排"
          aria-pressed={page === 'orchestration'}
          onClick={() => runAndDismiss(() => actions.openPage('orchestration'))}
        >
          <Workflow size={18} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon"
          data-action="studio"
          data-name="automations"
          aria-label="自动化"
          title="自动化"
          aria-pressed={page === 'automations'}
          onClick={() => runAndDismiss(() => actions.openPage('automations'))}
        >
          <Clock size={18} aria-hidden="true" />
        </button>
        <hr />
        <div className="rail-projects">
          {projects.map((project) => {
            const selected = activeProjectFilter === project.code
            return (
              <button
                key={project.id}
                type="button"
                className="icon"
                data-action="project"
                data-name={project.code}
                title={project.name || project.code}
                aria-label={project.name || project.code}
                aria-pressed={selected}
                onClick={() => actions.setProjectFilter(selected ? null : project.code)}
              >
                <Folder size={18} aria-hidden="true" />
              </button>
            )
          })}
        </div>
        <button
          type="button"
          className="icon"
          data-action="agents"
          aria-label="管理智能体"
          title="管理智能体"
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
          title={`设置 · ${modLabel(',')}`}
          aria-pressed={page === 'settings' && settingsSection !== 'agents'}
          onClick={() => runAndDismiss(() => actions.openSettings('look'))}
        >
          <Settings size={18} aria-hidden="true" />
        </button>
      </nav>
    )
  }

  return (
    <aside id="hNav" aria-label="项目与会话" style={width != null ? { width: `${width}px` } : undefined}>
      <div className="shortcuts stack">
        <button
          type="button"
          className="create"
          data-action="new"
          title={`新建会话 · ${modLabel('N')}`}
          onClick={() => runAndDismiss(() => actions.newDraft())}
        >
          <SquarePen size={17} aria-hidden="true" />
          新建会话
          <kbd>{modLabel('N')}</kbd>
        </button>
        <button
          type="button"
          data-action="inbox"
          title={`待处理 · ${modLabel('I')}`}
          onClick={() => runAndDismiss(() => actions.setPendingOpen(true))}
        >
          <Inbox size={17} aria-hidden="true" />
          待处理
          {pendingCount > 0 ? <small className="badge">{pendingCount}</small> : null}
        </button>
        <button
          type="button"
          data-action="skills"
          title="技能库"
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
            title="协作空间"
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
        </div>
        <div className="row studio-pair">
          <button
            type="button"
            data-action="studio"
            data-name="orchestration"
            title="编排"
            onClick={() => runAndDismiss(() => actions.openPage('orchestration'))}
          >
            <Workflow size={17} aria-hidden="true" />
            编排
          </button>
          <button
            type="button"
            data-action="studio"
            data-name="automations"
            title="自动化"
            onClick={() => runAndDismiss(() => actions.openPage('automations'))}
          >
            <Clock size={17} aria-hidden="true" />
            自动化
          </button>
        </div>
      </div>

      <div id="navTree">
        <div className="rail-label bot-label">
          <button
            type="button"
            className="icon bot-arrow"
            aria-expanded={botsOpen}
            aria-controls="botList"
            aria-label="切换 Bots 目录"
            onClick={() => setBotsOpen((open) => !open)}
          >
            <ChevronDown size={12} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="flex"
            title="管理 Bots"
            onClick={() => runAndDismiss(() => actions.openSettings('bots'))}
          >
            Bots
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
              <small className="studio-empty">暂无 Bots，点击 + 前往设置</small>
            ) : (
              bots.map((bot) => {
                const key = targetKeyOf(bot)
                const active = activeDraft?.targetKey === key
                const open = expandedBots.has(key)
                const threadsId = `threads-${`${bot.kind}-${bot.id}`.replace(/[^a-zA-Z0-9_-]/g, '-')}`
                const nestedDrafts = tabs.filter((tab) => isDraftKey(tab) && drafts[tab]?.targetKey === key)
                const summary = bot.bio || 'Bot'
                return (
                  <div className="bot-node" key={key}>
                    <div className="bot-row" data-active={active}>
                      <button
                        type="button"
                        className="icon bot-arrow"
                        aria-expanded={open}
                        aria-controls={threadsId}
                        aria-label={`${bot.name}的会话`}
                        title={open ? '收起会话' : '展开会话'}
                        onClick={() => toggleBot(key)}
                      >
                        <ChevronDown size={12} aria-hidden="true" />
                      </button>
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
                        {nestedDrafts.length ? (
                          nestedDrafts.map((tab) => {
                            const title = firstLine(drafts[tab]?.body) || '新会话'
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
                              </button>
                            )
                          })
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

        <div className="rail-label">
          <button
            type="button"
            className="icon bot-arrow"
            aria-expanded={projectsOpen}
            aria-controls="repoList"
            aria-label="切换项目目录"
            onClick={() => setProjectsOpen((open) => !open)}
          >
            <ChevronDown size={12} aria-hidden="true" />
          </button>
          <button type="button" className="flex" title="查看全部项目" onClick={() => actions.setProjectFilter(null)}>
            项目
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
        </div>
        {projectsOpen ? (
          <div id="repoList">
            {projects.length === 0 ? (
              <small className="studio-empty">还没有项目</small>
            ) : (
              projects.map((project) => {
                const active = activeProjectFilter === project.code
                const name = project.name || project.code
                return (
                  <section className="project" key={project.id}>
                    <div className="row">
                      <button
                        type="button"
                        className="flex"
                        data-action="filter"
                        data-name={project.code}
                        aria-pressed={active}
                        title={`筛选${name}的会话`}
                        onClick={() => actions.setProjectFilter(active ? null : project.code)}
                      >
                        <Folder size={15} aria-hidden="true" />
                        <span className="ellipsis">{name}</span>
                        <small className="ellipsis">{project.code}</small>
                        {active ? <X size={12} aria-hidden="true" /> : null}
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

        <div className="rail-label">
          <button
            type="button"
            className="icon bot-arrow"
            aria-expanded={sessionsOpen}
            aria-controls="projects"
            aria-label="切换会话目录"
            onClick={() => setSessionsOpen((open) => !open)}
          >
            <ChevronDown size={12} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="flex"
            title={filterProject ? `查看全部会话（当前筛选：${filterProject.name}）` : '查看全部会话'}
            onClick={() => actions.setProjectFilter(null)}
          >
            <span className="ellipsis">{filterProject ? `${filterProject.name}的会话` : '最近会话'}</span>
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
                  const statusLabel = row.pending ? '待处理' : row.running ? '运行中' : row.draft ? '草稿' : row.time
                  return (
                    <button
                      key={row.key}
                      type="button"
                      className="session"
                      data-action={row.draft ? 'draft' : 'open'}
                      data-name={row.key}
                      aria-current={row.key === activeTab}
                      title={`${row.title} · ${statusLabel}`}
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
                      {row.pending ? (
                        <small className="warn">待处理</small>
                      ) : row.running ? (
                        <small className="ok">运行中</small>
                      ) : row.time ? (
                        <small>{row.time}</small>
                      ) : null}
                    </button>
                  )
                })
              )}
            </div>
          </div>
        ) : null}

        <div className="agents">
          <div className="rail-label">
            <button
              type="button"
              className="icon bot-arrow"
              aria-expanded={agentsOpen}
              aria-controls="agentList"
              aria-label="切换智能体目录"
              onClick={() => setAgentsOpen((open) => !open)}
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
              ) : agents.length > 0 ? (
                agents.map((agent) => {
                  const live = agent.activeInvocations > 0
                  return (
                    <button
                      key={agent.id}
                      type="button"
                      data-action="agent"
                      data-name={agent.id}
                      title={`${agent.name} · ${agent.role || agent.description}`}
                      onClick={() =>
                        runAndDismiss(() => {
                          const target = targets.find((item) => item.kind === 'agent' && item.id === agent.id)
                          if (target) actions.newDraft({ targetKey: targetKeyOf(target) })
                          else actions.openSettings('agents')
                        })
                      }
                    >
                      <span className="avatar">
                        <Sparkles size={13} aria-hidden="true" />
                      </span>
                      <span className="ellipsis flex">{agent.name}</span>
                      <span className={`agent-status${live ? ' live' : ''}`}>
                        {live ? (
                          <>
                            <span className="dot" aria-hidden="true" />
                            运行中
                          </>
                        ) : (
                          '自定义'
                        )}
                      </span>
                    </button>
                  )
                })
              ) : (
                <small className="studio-empty">暂无智能体</small>
              )}
            </div>
          ) : null}
        </div>
      </div>

      <button
        type="button"
        className="settings"
        data-action="settings"
        title={`设置 · ${modLabel(',')}`}
        onClick={() => runAndDismiss(() => actions.openSettings('look'))}
      >
        <Settings size={17} aria-hidden="true" />
        设置
        <kbd>{modLabel(',')}</kbd>
      </button>
    </aside>
  )
}
