import { Bot, ChevronDown, GitBranch, Layers, Plus } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { CustomAgent, Mission, MissionPhase, Project, Run, Space } from '../types'
import { useLocale } from '../LocaleContext'
import { AgentBadge } from './AgentBadge'

interface SpaceHierarchyProps {
  space: Space
  projects: Project[]
  agents: CustomAgent[]
  missions: Mission[]
  runs: Run[]
  onOpenMission: (missionId: string) => void
  onCreateTask: () => void
}

const PHASE_LABEL: Record<MissionPhase, [string, string]> = {
  draft: ['待分析', 'Draft'],
  analyzing: ['分析中', 'Analyzing'],
  aligning: ['方案对齐', 'Aligning'],
  planned: ['待启动', 'Planned'],
  implementing: ['实现中', 'Implementing'],
  verifying: ['协同验证', 'Verifying'],
  reworking: ['待返工', 'Rework'],
  completed: ['已完成', 'Completed'],
  canceled: ['已取消', 'Canceled'],
}

function phaseTone(phase: MissionPhase) {
  if (phase === 'completed') return 'is-done'
  if (phase === 'canceled') return 'is-muted'
  if (phase === 'reworking') return 'is-warn'
  return 'is-live'
}

function truncate(value: string, limit: number) {
  const flat = value.replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, Math.max(1, limit - 1))}…` : flat
}

/**
 * Renders the containment model that the flat navigation cannot express:
 * a space encloses tasks, a task dispatches to repository agents, and a
 * repository agent may pull public agents in an isolated context.
 */
export function SpaceHierarchy({
  space,
  projects,
  agents,
  missions,
  runs,
  onOpenMission,
  onCreateTask,
}: SpaceHierarchyProps) {
  const { locale, t } = useLocale()
  const [expanded, setExpanded] = useState(false)

  const tasks = useMemo(
    () =>
      missions
        .filter((mission) => mission.spaceId === space.id)
        .sort((left, right) => (right.updated ?? '').localeCompare(left.updated ?? '')),
    [missions, space.id],
  )
  const roster = useMemo(
    () =>
      space.projectIds
        .map((projectId) => projects.find((project) => project.id === projectId))
        .filter((project): project is Project => Boolean(project)),
    [projects, space.projectIds],
  )
  const visibleTasks = expanded ? tasks : tasks.slice(0, 2)
  const hiddenTaskCount = Math.max(0, tasks.length - visibleTasks.length)

  return (
    <section className="panel space-structure" aria-labelledby="space-structure-title">
      <header className="space-structure__head">
        <div>
          <span className="mono-label">{t('层级包裹关系', 'Containment hierarchy')}</span>
          <h2 id="space-structure-title">
            <Layers size={16} aria-hidden="true" />
            {t('先有空间，才有任务', 'A space before its tasks')}
          </h2>
          <p>
            {t(
              '外层是内层的前置条件，内层只能存在于外层之内：空间包住任务，任务派发到仓库智能体，仓库再按需拉起公共智能体。',
              'Each outer layer is the prerequisite for the next: a space contains tasks, a task dispatches to repository agents, and those agents pull public agents on demand.',
            )}
          </p>
        </div>
        <div className="space-structure__actions">
          <span className="space-structure__count mono">
            {t(`${tasks.length} 个任务`, `${tasks.length} tasks`)}
          </span>
          <button
            type="button"
            className="button button--primary button--sm"
            onClick={onCreateTask}
          >
            <Plus size={13} aria-hidden="true" />
            {t('新建任务', 'New task')}
          </button>
        </div>
      </header>

      <div className="containment containment--space">
        <article className="containment__card containment__card--space">
          <header className="containment__head">
            <span className="containment__level mono">01</span>
            <span className="containment__type">{t('协作空间', 'Space')}</span>
            <span className="containment__code mono">{space.code}</span>
            <span className="containment__meta">
              {t(
                `${roster.length} 个仓库 · ${tasks.length} 个任务`,
                `${roster.length} repos · ${tasks.length} tasks`,
              )}
            </span>
          </header>
          <div className="containment__body containment__body--space">
            <div className="containment__space-copy">
              <strong>{locale === 'zh' ? space.name : space.nameEn || space.name}</strong>
              <p>{locale === 'zh' ? space.brief : space.briefEn || space.brief}</p>
              <span className="containment__hint">
                <GitBranch size={12} aria-hidden="true" />
                {t(
                  '前置：仓库先注册并加入清单；空间本身不执行任务。',
                  'Prerequisite: repositories are registered and pinned here. The space itself runs nothing.',
                )}
              </span>
            </div>

            <div className="containment containment--tasks">
              <div className="containment__band">
                <span className="containment__level mono">02</span>
                <span className="containment__type">{t('空间任务', 'Task')}</span>
                <span className="containment__band-note">
                  {t('在空间内创建，继承仓库清单', 'Created inside the space; inherits its roster')}
                </span>
              </div>

              {tasks.length === 0 ? (
                <div className="containment__empty">
                  <div>
                    <strong>{t('任务层为空', 'The task layer is empty')}</strong>
                    <p>
                      {t(
                        '空间已经就绪。先创建一个任务，分析回合才会派发给仓库。',
                        'The space is ready. Create a task before any analysis can reach the repositories.',
                      )}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="button button--ghost button--sm"
                    onClick={onCreateTask}
                  >
                    <Plus size={13} aria-hidden="true" />
                    {t('创建第一个任务', 'Create the first task')}
                  </button>
                </div>
              ) : (
                <>
                  <div className="containment__tasks">
                    {visibleTasks.map((task) => {
                      const phase = PHASE_LABEL[task.phase] ?? PHASE_LABEL.draft
                      const reports = task.analysis?.reports ?? []
                      const participants =
                        task.analysis?.plan?.participants ??
                        reports.filter((report) => report.involved).map((report) => report.projectCode)
                      return (
                        <article
                          key={task.id}
                          className="containment__card containment__card--task"
                          role="button"
                          tabIndex={0}
                          onClick={() => onOpenMission(task.id)}
                          onKeyDown={(event) => {
                            if (event.key !== 'Enter' && event.key !== ' ') return
                            event.preventDefault()
                            onOpenMission(task.id)
                          }}
                          aria-label={t(
                            `打开任务 ${task.code} ${task.name}`,
                            `Open task ${task.code} ${task.name}`,
                          )}
                        >
                          <header className="containment__task-head">
                            <span className="containment__level mono">02</span>
                            <span className="containment__code mono">{task.code}</span>
                            <span
                              className={`space-phase space-phase--${phaseTone(task.phase)}`}
                            >
                              {t(phase[0], phase[1])}
                            </span>
                            <ChevronDown
                              size={13}
                              aria-hidden="true"
                              className="containment__task-arrow"
                            />
                          </header>
                          <strong className="containment__task-name">
                            {locale === 'zh' ? task.name : task.nameEn || task.name}
                          </strong>
                          <p className="containment__task-summary">
                            {truncate(
                              locale === 'zh' ? task.brief : task.briefEn || task.brief,
                              120,
                            )}
                          </p>
                          <div className="containment__task-meta">
                            <span>
                              {t(
                                `${reports.length}/${task.projectIds.length} 份分析`,
                                `${reports.length}/${task.projectIds.length} analyses`,
                              )}
                            </span>
                            <span>
                              {t(
                                `${participants.length} 个参与方`,
                                `${participants.length} participants`,
                              )}
                            </span>
                            <span>
                              {t(
                                `${task.projectIds.length} 个仓库`,
                                `${task.projectIds.length} repos`,
                              )}
                            </span>
                          </div>

                          <div className="containment containment--repos">
                            <div className="containment__band containment__band--quiet">
                              <span className="containment__level mono">03</span>
                              <span className="containment__type">
                                {t('仓库智能体', 'Repository agents')}
                              </span>
                              <span className="containment__band-note">
                                {t('由任务派发，仓库自行决策', 'Dispatched by the task; each repo decides')}
                              </span>
                            </div>
                            <div className="containment__repos">
                              {task.projectIds.map((projectId) => {
                                const project = projects.find((item) => item.id === projectId)
                                if (!project) return null
                                const thread = task.threads?.find(
                                  (item) =>
                                    item.projectId === project.id ||
                                    item.projectCode === project.code,
                                )
                                const pulledIds = new Set<string>()
                                if (thread?.agentId) pulledIds.add(thread.agentId)
                                if (project.agentId) pulledIds.add(project.agentId)
                                runs
                                  .filter(
                                    (run) =>
                                      run.missionId === task.id &&
                                      (run.projectId === project.id ||
                                        run.projectCode === project.code) &&
                                      run.agentId,
                                  )
                                  .forEach((run) => pulledIds.add(run.agentId!))
                                const pulled = [...pulledIds]
                                  .map((agentId) => agents.find((agent) => agent.id === agentId))
                                  .filter((agent): agent is CustomAgent => Boolean(agent))

                                return (
                                  <div className="containment__card containment__card--repo" key={project.id}>
                                    <header className="containment__repo-head">
                                      <span className="project-code">{project.code}</span>
                                      <span className="containment__repo-name">
                                        {locale === 'zh' ? project.name : project.nameEn || project.name}
                                      </span>
                                    </header>
                                    <span className="containment__repo-meta mono">
                                      <Bot size={11} aria-hidden="true" />
                                      {thread
                                        ? `${thread.role} · ${thread.harness}`
                                        : t(
                                            `${project.allowedHarnesses.join(' / ') || '—'} · 等待派发`,
                                            `${project.allowedHarnesses.join(' / ') || '—'} · waiting`,
                                          )}
                                    </span>
                                    <div className="containment containment--agents">
                                      <span className="containment__agent-label">
                                        <span className="mono">04</span>
                                        {t('公共智能体', 'Public agents')}
                                      </span>
                                      <div className="containment__agents">
                                        {pulled.length > 0 ? (
                                          pulled.map((agent) => (
                                            <AgentBadge
                                              key={agent.id}
                                              name={locale === 'zh' ? agent.name : agent.nameEn || agent.name}
                                              agentId={agent.id}
                                              role={
                                                locale === 'zh'
                                                  ? agent.role
                                                  : agent.roleEn || agent.role
                                              }
                                              icon={agent.icon}
                                              accent={agent.accent}
                                              size="sm"
                                            />
                                          ))
                                        ) : (
                                          <span className="containment__agent-empty">
                                            {t('按需拉起，未占用', 'Pulled on demand; idle')}
                                          </span>
                                        )}
                                      </div>
                                    </div>
                                  </div>
                                )
                              })}
                            </div>
                          </div>
                        </article>
                      )
                    })}
                  </div>

                  {tasks.length > 2 ? (
                    <button
                      type="button"
                      className="containment__more"
                      onClick={() => setExpanded((current) => !current)}
                      aria-expanded={expanded}
                    >
                      {expanded
                        ? t('收起其余任务', 'Collapse extra tasks')
                        : t(
                            `展开其余 ${hiddenTaskCount} 个任务`,
                            `Show ${hiddenTaskCount} more tasks`,
                          )}
                      <ChevronDown
                        size={13}
                        aria-hidden="true"
                        className={expanded ? 'is-flipped' : undefined}
                      />
                    </button>
                  ) : null}
                </>
              )}
            </div>
          </div>
        </article>
      </div>

      <footer className="space-structure__foot">
        <ol
          className="containment-chain"
          aria-label={t('层级前置顺序', 'Containment order')}
        >
          {[
            ['01', t('协作空间', 'Space')],
            ['02', t('空间任务', 'Task')],
            ['03', t('仓库智能体', 'Repository agent')],
            ['04', t('公共智能体', 'Public agent')],
          ].map(([level, label], index) => (
            <li key={level}>
              <span className="mono">{level}</span>
              {label}
              {index < 3 ? <em aria-hidden="true">⊃</em> : null}
            </li>
          ))}
        </ol>
        <span className="space-structure__note">
          {t(
            '内层只在外层之内存在；仓库智能体与公共智能体在任务派发后才出现。',
            'Inner layers exist only inside outer ones; repository and public agents appear after dispatch.',
          )}
        </span>
      </footer>
    </section>
  )
}

export function SpaceHierarchyEmpty() {
  const { t } = useLocale()
  return (
    <section className="panel space-structure space-structure--empty">
      <div>
        <span className="mono-label">{t('层级包裹关系', 'Containment hierarchy')}</span>
        <h2>{t('先创建仓库，再创建空间', 'Register repositories before a space')}</h2>
        <p>
          {t(
            '空间只能从已注册的仓库中选人；任务只能存在于空间之内。这就是系统的前置链。',
            'A space can only pin registered repositories, and tasks can only exist inside a space. That is the prerequisite chain.',
          )}
        </p>
      </div>
    </section>
  )
}
