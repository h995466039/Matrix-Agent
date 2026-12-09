import { Bot, Boxes, ChevronRight, GitBranch, Network, Plus, Play } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { CreateSpacePayload, CreateSpaceTaskPayload } from '../api'
import { AgentBadge } from '../components/AgentBadge'
import { NewSpaceDialog } from '../components/NewSpaceDialog'
import { NewSpaceTaskDialog } from '../components/NewSpaceTaskDialog'
import { SpaceHierarchy, SpaceHierarchyEmpty } from '../components/SpaceHierarchy'
import { useLocale } from '../LocaleContext'
import type { CustomAgent, Mission, Project, Run, Space } from '../types'

interface SpacesProps {
  spaces: Space[]
  projects: Project[]
  missions: Mission[]
  agents: CustomAgent[]
  runs: Run[]
  selectedSpaceId?: string
  onSelectSpace: (spaceId: string) => void
  onCreateSpace: (payload: CreateSpacePayload) => Promise<void>
  onUpdateSpace: (spaceId: string, payload: CreateSpacePayload) => Promise<void>
  onCreateTask: (spaceId: string, payload: CreateSpaceTaskPayload) => Promise<void>
  onOpenMission: (missionId: string) => void
}

export function Spaces({
  spaces,
  projects,
  missions,
  agents,
  runs,
  selectedSpaceId,
  onSelectSpace,
  onCreateSpace,
  onUpdateSpace,
  onCreateTask,
  onOpenMission,
}: SpacesProps) {
  const { locale, copy, t } = useLocale()
  const [createSpaceOpen, setCreateSpaceOpen] = useState(false)
  const [editSpaceOpen, setEditSpaceOpen] = useState(false)
  const [createTaskOpen, setCreateTaskOpen] = useState(false)
  const space =
    spaces.find((candidate) => candidate.id === selectedSpaceId) ?? spaces[0]
  const roster = useMemo(
    () =>
      space
        ? space.projectIds
            .map((projectId) => projects.find((project) => project.id === projectId))
            .filter((project): project is Project => Boolean(project))
        : [],
    [projects, space],
  )
  const tasks = useMemo(
    () => (space ? missions.filter((mission) => mission.spaceId === space.id) : []),
    [missions, space],
  )
  const spaceRuns = useMemo(() => {
    const taskIds = new Set(tasks.map((task) => task.id))
    return runs.filter((run) => taskIds.has(run.missionId))
  }, [runs, tasks])
  const sharedAgents = useMemo(() => {
    return agents
      .filter((agent) => agent.enabled)
      .sort(
        (left, right) =>
          right.activeInvocations - left.activeInvocations ||
          right.repoCount - left.repoCount,
      )
      .slice(0, 5)
  }, [agents])
  const liveSharedCalls = spaceRuns.filter((run) => {
    const active = ['running', 'queued', 'waiting', 'paused', 'blocked'].includes(run.state)
    return active && Boolean(run.agentId)
  }).length
  const repoCount = new Set(spaces.flatMap((item) => item.projectIds)).size

  const handleCreateSpace = async (payload: CreateSpacePayload) => {
    await onCreateSpace(payload)
    setCreateSpaceOpen(false)
  }

  const handleUpdateSpace = async (payload: CreateSpacePayload) => {
    if (!space) return
    await onUpdateSpace(space.id, payload)
    setEditSpaceOpen(false)
  }

  const handleCreateTask = async (spaceId: string, payload: CreateSpaceTaskPayload) => {
    await onCreateTask(spaceId, payload)
    setCreateTaskOpen(false)
  }

  return (
    <div className="page spaces-page">
      <header className="spaces-hero">
        <div className="spaces-hero__intro">
          <span className="mono-label">{copy.pages.spaces.kicker}</span>
          <h1>{copy.pages.spaces.title}</h1>
          <p>{copy.pages.spaces.subtitle}</p>
        </div>
        <div className="spaces-hero__side">
          <div className="spaces-hero__actions">
            <button
              type="button"
              className="button button--ghost button--sm"
              onClick={() => setCreateSpaceOpen(true)}
            >
              <Plus size={14} aria-hidden="true" />
              {t('新建空间', 'New space')}
            </button>
            <button
              type="button"
              className="button button--primary button--sm"
              onClick={() => setCreateTaskOpen(true)}
              disabled={!space}
            >
              <Play size={14} aria-hidden="true" />
              {t('新建并分析任务', 'New task & analyze')}
            </button>
          </div>
          <dl className="spaces-hero__metrics">
            <div>
              <dt>{t('空间', 'Spaces')}</dt>
              <dd>{spaces.length}</dd>
            </div>
            <div>
              <dt>{t('协作仓库', 'Repositories')}</dt>
              <dd>{repoCount}</dd>
            </div>
            <div>
              <dt>{t('任务', 'Tasks')}</dt>
              <dd>{missions.length}</dd>
            </div>
          </dl>
        </div>
      </header>

      {spaces.length === 0 ? (
        <div className="spaces-empty">
          <div className="spaces-empty__mark" aria-hidden="true">
            <Boxes size={22} />
          </div>
          <div className="spaces-empty__copy">
            <strong>{t('还没有协作空间', 'No collaboration spaces yet')}</strong>
            <p>
              {t(
                '先创建一个空间并选定协作仓库，之后所有任务都从这份清单开始。',
                'Create a space and pin its repositories; every task will start from that roster.',
              )}
            </p>
          </div>
          <button
            type="button"
            className="button button--primary"
            onClick={() => setCreateSpaceOpen(true)}
          >
            <Plus size={14} aria-hidden="true" />
            {t('创建协作空间', 'Create a space')}
          </button>
          <div className="spaces-empty__structure">
            <SpaceHierarchyEmpty />
          </div>
        </div>
      ) : (
        <div className="space-workbench">
          <aside className="space-index" aria-label={t('协作空间列表', 'Space list')}>
            <span className="space-index__label mono-label">
              {t('全部空间', 'All spaces')}
              <span>{spaces.length}</span>
            </span>
            {spaces.map((item) => {
              const active = item.id === space?.id
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`space-index-item ${active ? 'is-selected' : ''}`}
                  onClick={() => onSelectSpace(item.id)}
                  aria-pressed={active}
                >
                  <span className="space-index-item__top">
                    <span className="mono">{item.code}</span>
                    <span className="chip">{item.projectIds.length}</span>
                  </span>
                  <strong>{locale === 'zh' ? item.name : item.nameEn || item.name}</strong>
                  <span className="space-index-item__meta">
                    {t(
                      `${item.taskCount} 个任务 · ${item.activeTaskCount} 个进行中`,
                      `${item.taskCount} tasks · ${item.activeTaskCount} active`,
                    )}
                  </span>
                  <ChevronRight size={14} aria-hidden="true" />
                </button>
              )
            })}
          </aside>

          {space ? (
            <div className="space-detail">
              <section className="space-summary">
                <div className="space-summary__copy">
                  <span className="mono-label">{t('01 · 协作空间', '01 · Space')}</span>
                  <h2>{locale === 'zh' ? space.name : space.nameEn || space.name}</h2>
                  <p>{locale === 'zh' ? space.brief : space.briefEn || space.brief}</p>
                </div>
                <div className="space-summary__aside">
                  <div>
                    <span className="mono-label">{t('协调员', 'Coordinator')}</span>
                    <strong>
                      {space.coordinator.harness} · {space.coordinator.mode}
                    </strong>
                    <span>
                      {space.coordinator.mode === 'rules'
                        ? t('System 1 规则分类器', 'System 1 rule classifier')
                        : space.coordinator.provider && space.coordinator.model
                          ? `${space.coordinator.provider}/${space.coordinator.model}`
                          : t('引擎默认模型', 'Engine default model')}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="button button--ghost button--sm"
                    onClick={() => setEditSpaceOpen(true)}
                  >
                    {t('编辑仓库清单', 'Edit roster')}
                  </button>
                </div>
              </section>

              <SpaceHierarchy
                key={space.id}
                space={space}
                projects={projects}
                agents={agents}
                missions={missions}
                runs={runs}
                onOpenMission={onOpenMission}
                onCreateTask={() => setCreateTaskOpen(true)}
              />

              <section className="panel space-pool">
                <div className="panel-heading">
                  <div>
                    <span className="mono-label">
                      {t('04 · 公共智能体', '04 · Public agents')}
                    </span>
                    <h2>{t('由仓库智能体按需拉起', 'Pulled up by repository agents')}</h2>
                  </div>
                  <div className="space-pool__meta">
                    <span className="chip">
                      <Bot size={12} aria-hidden="true" />
                      {sharedAgents.length}
                    </span>
                    <span className={`pill ${liveSharedCalls ? 'pill--ok' : ''}`}>
                      {t(
                        `${liveSharedCalls} 个隔离调用进行中`,
                        `${liveSharedCalls} isolated calls active`,
                      )}
                    </span>
                  </div>
                </div>
                <p className="space-pool__hint">
                  {t(
                    '公共智能体不是仓库的上级；它们是无状态专项能力。每次被仓库拉起都会创建独立上下文，因此同一个公共智能体可以同时服务多个仓库。',
                    'Public agents are not managers of repositories. They are stateless specialists: every invocation gets an isolated context, so one profile can serve several repositories at once.',
                  )}
                </p>
                <div className="space-pool__grid">
                  {sharedAgents.map((agent) => {
                    const name = locale === 'zh' ? agent.name : agent.nameEn || agent.name
                    const role = locale === 'zh' ? agent.role : agent.roleEn || agent.role
                    return (
                      <article className="space-pool__item" key={agent.id}>
                        <AgentBadge
                          name={name}
                          agentId={agent.id}
                          role={role}
                          icon={agent.icon}
                          accent={agent.accent}
                          size="sm"
                        />
                        <span className="space-pool__stat mono">
                          {agent.harness}
                          {agent.activeInvocations > 0
                            ? ` · ${t(
                                `${agent.activeInvocations} 个并发调用`,
                                `${agent.activeInvocations} active`,
                              )}`
                            : ''}
                          {agent.repoCount > 0
                            ? ` · ${t(
                                `${agent.repoCount} 个仓库使用过`,
                                `${agent.repoCount} repos served`,
                              )}`
                            : ''}
                        </span>
                      </article>
                    )
                  })}
                  {sharedAgents.length === 0 ? (
                    <span className="muted">
                      {t('还没有启用的公共智能体。', 'No public agents are enabled yet.')}
                    </span>
                  ) : null}
                </div>
              </section>

              <section className="panel space-roster">
                <div className="panel-heading">
                  <div>
                    <span className="mono-label">
                      {t('03 · 仓库智能体', '03 · Repository agents')}
                    </span>
                    <h2>{t('参与协作的仓库', 'Collaborating repositories')}</h2>
                  </div>
                  <span className="chip">{roster.length}</span>
                </div>
                <div className="space-roster__grid">
                  {roster.map((project) => {
                    const agent = agents.find((item) => item.id === project.agentId)
                    return (
                      <div className="space-roster__item" key={project.id}>
                        <div className="space-roster__top">
                          <span className="project-code">{project.code}</span>
                          <span className="mono-label">
                            <GitBranch size={12} aria-hidden="true" /> {project.branch}
                          </span>
                        </div>
                        <strong>{locale === 'zh' ? project.name : project.nameEn}</strong>
                        <span className="space-roster__agent">
                          <Bot size={12} aria-hidden="true" />
                          {agent
                            ? t(
                                `默认拉起：${locale === 'zh' ? agent.name : agent.nameEn || agent.name} · ${agent.harness}`,
                                `Default pull: ${agent.nameEn || agent.name} · ${agent.harness}`,
                              )
                            : t('由仓库智能体自行执行', 'Handled by the repository agent')}
                        </span>
                        <span className="space-roster__path mono">{project.path}</span>
                      </div>
                    )
                  })}
                </div>
                <p className="space-roster__note">
                  <Network size={13} aria-hidden="true" />
                  {t(
                    '层级、上下级与依赖关系在任务的分析回合中由仓库识别，并汇总到任务 DAG；这里只固定谁能参与。',
                    'Hierarchy, authority and dependencies are identified by repositories during each task’s analysis and aggregated into the task DAG. This page only fixes who may participate.',
                  )}
                </p>
              </section>
            </div>
          ) : null}
        </div>
      )}

      <NewSpaceDialog
        open={createSpaceOpen}
        projects={projects}
        onClose={() => setCreateSpaceOpen(false)}
        onCreate={handleCreateSpace}
      />
      <NewSpaceDialog
        open={editSpaceOpen}
        space={space ?? null}
        projects={projects}
        onClose={() => setEditSpaceOpen(false)}
        onCreate={handleUpdateSpace}
      />
      <NewSpaceTaskDialog
        open={createTaskOpen}
        space={space ?? null}
        projects={projects}
        onClose={() => setCreateTaskOpen(false)}
        onCreate={handleCreateTask}
      />
    </div>
  )
}
