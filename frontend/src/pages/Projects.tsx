import {
  ArrowUpRight,
  Check,
  FolderGit2,
  GitBranch,
  LockKeyhole,
  LockOpen,
  Network,
  Plus,
  RadioTower,
  ShieldCheck,
} from 'lucide-react'
import { useState } from 'react'
import type { CustomAgent, Harness, Project, Run } from '../types'
import { AgentBadge } from '../components/AgentBadge'
import { HarnessTag } from '../components/HarnessTag'
import { Picker } from '../components/ui/Picker'
import { useConfirm } from '../components/ui/ConfirmDialog'
import { useLocale } from '../LocaleContext'
import { formatTimestamp, getRunStateLabel, harnessOrder } from '../utils'

interface ProjectsProps {
  projects: Project[]
  runs: Run[]
  agents: CustomAgent[]
  onOpenRun: (runId: string) => void
  onUnlockProject: (projectId: string) => void
  onRegisterProject: () => void
  onBindAgent: (projectId: string, agentId: string | null) => Promise<void>
}

const harnessSequence: Harness[] = ['DSH', 'OPENCODE', 'PI']
const activeRunStates = new Set<Run['state']>([
  'running',
  'paused',
  'waiting',
  'blocked',
  'queued',
])

function localized(locale: 'zh' | 'en', zh: string, en?: string) {
  if (locale === 'en') return en || zh
  return zh || en || ''
}

export function Projects({
  projects,
  runs,
  agents,
  onOpenRun,
  onUnlockProject,
  onRegisterProject,
  onBindAgent,
}: ProjectsProps) {
  const { locale, copy, t } = useLocale()
  const confirm = useConfirm()
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [bindingAgentId, setBindingAgentId] = useState<string | null>(null)
  const [bindError, setBindError] = useState<string | null>(null)
  const lockedProjects = projects.filter((project) => project.writerLock)
  const activeRunCount = runs.filter((run) => activeRunStates.has(run.state)).length
  const routedHarnesses = harnessSequence.filter((harness) =>
    projects.some((project) => project.allowedHarnesses.includes(harness)),
  )
  const routedProjects = projects.filter(
    (project) => project.allowedHarnesses.length > 0,
  ).length
  const projectRuns = (project: Project) =>
    runs
      .filter(
        (run) =>
          run.projectId === project.id && activeRunStates.has(run.state),
      )
      .sort((left, right) => harnessOrder(left.harness) - harnessOrder(right.harness))

  return (
    <div className="page projects-page">
      <header className="page-header projects-page-header">
        <div>
          <div className="page-kicker">{copy.pages.projects.kicker}</div>
          <h1 className="page-title">{copy.pages.projects.title}</h1>
          <p className="page-subtitle">{copy.pages.projects.subtitle}</p>
        </div>
        <div className="projects-header-meta">
          <span className="chip chip--amber">{copy.meta.demoTag}</span>
          <span className="mono">{t('本地注册表', 'Local registry')}</span>
          <button
            type="button"
            className="button button--primary button--sm"
            onClick={onRegisterProject}
          >
            <Plus size={15} aria-hidden="true" />
            {t('注册本机仓库', 'Register repository')}
          </button>
        </div>
      </header>

      {bindError ? (
        <div className="inline-alert is-danger" role="alert">
          <ShieldCheck size={15} aria-hidden="true" />
          <span>{bindError}</span>
        </div>
      ) : null}

      <section
        className="project-overview-strip"
        aria-label={t('仓库注册概览', 'Repository registry overview')}
      >
        <div className="project-overview-lead">
          <span className="project-overview-icon" aria-hidden="true">
            <FolderGit2 size={17} />
          </span>
          <span>
            <span className="mono-label">{t('纳管仓库', 'Managed repositories')}</span>
            <strong>
              {projects.length} {t('个', 'total')}
            </strong>
          </span>
        </div>
        <div className="project-overview-metric">
          <span className="mono-label">{copy.projects.writerLock}</span>
          <strong className="mono">
            {lockedProjects.length}/{projects.length}
          </strong>
          <span>{t('占用中', 'held')}</span>
        </div>
        <div className="project-overview-metric">
          <span className="mono-label">{t('活跃节点', 'Active runs')}</span>
          <strong className="mono">{activeRunCount}</strong>
          <span>{t('执行中或排队', 'live or queued')}</span>
        </div>
        <div className="project-overview-metric">
          <span className="mono-label">{t('路由覆盖', 'Routing')}</span>
          <strong className="mono">
            {routedProjects}/{projects.length}
          </strong>
          <span>
            {t(
              `${routedHarnesses.length} 个引擎可用`,
              `${routedHarnesses.length} engines available`,
            )}
          </span>
        </div>
        <div className="project-overview-note">
          <RadioTower size={14} aria-hidden="true" />
          <span>
            {t(
              '路径来自本机注册表；点击活跃节点可打开运行详情。',
              'Paths come from the local registry; open an active run to inspect it.',
            )}
          </span>
        </div>
      </section>

      <section className="project-registry" aria-labelledby="project-registry-title">
        <div className="project-registry-head">
          <div>
            <div className="project-registry-title-row">
              <h2 id="project-registry-title">
                {t('仓库注册表', 'Repository registry')}
              </h2>
              <span className="chip">
                <Network size={12} aria-hidden="true" />
                {t('单写者路由', 'One-writer routing')}
              </span>
            </div>
            <p>
              {t(
                '一个仓库同一时刻只允许一个写入者；其余节点排队或只读。',
                'One writer per repository at a time; other runs queue or stay read-only.',
              )}
            </p>
          </div>
          <div className="project-registry-actions">
            <span className="mono project-registry-stamp">
              {t('本机注册表', 'Local registry')}
            </span>
            <button
              type="button"
              className="button button--sm button--ghost"
              aria-pressed={showAdvanced}
              onClick={() => setShowAdvanced((current) => !current)}
            >
              {showAdvanced
                ? t('隐藏高级列', 'Hide advanced columns')
                : t('显示高级列', 'Show advanced columns')}
            </button>
          </div>
        </div>

        {projects.length === 0 ? (
          <div className="empty-state">
            <strong>{t('尚未纳管仓库', 'No repositories registered')}</strong>
            <p>
              {t(
                '注册代码库后，其写锁、工作区与引擎路由会显示在这里。',
                'Register a repository to surface its writer lock, workspace, and harness routing here.',
              )}
            </p>
          </div>
        ) : (
          <div className="project-table-scroll">
            <table className={`project-table ${showAdvanced ? 'has-advanced' : ''}`}>
              <caption className="sr-only">
                {t('纳管项目仓库清单', 'Managed repository registry')}
              </caption>
              <thead>
                <tr>
                  <th scope="col">{t('仓库', 'Repository')}</th>
                  <th scope="col">{copy.projects.repositoryPath}</th>
                  {showAdvanced ? <th scope="col">{copy.projects.worktreeRoot}</th> : null}
                  <th scope="col">{copy.projects.writerLock}</th>
                  <th scope="col">{copy.projects.allowedHarnesses}</th>
                  <th scope="col">{t('默认公共智能体', 'Default shared agent')}</th>
                  {showAdvanced ? <th scope="col">{copy.projects.autoCrossReview}</th> : null}
                  {showAdvanced ? <th scope="col">{copy.projects.policy}</th> : null}
                  {showAdvanced ? (
                    <th scope="col">{t('最近提交 / 活跃', 'Last commit / activity')}</th>
                  ) : null}
                  <th scope="col">{copy.projects.activeRuns}</th>
                </tr>
              </thead>
              <tbody>
                {projects.map((project) => {
                  const activeRuns = projectRuns(project)
                  const lockedRun = project.writerLock
                    ? runs.find((run) => run.id === project.writerLock)
                    : undefined
                  const commitLabel = /^[0-9a-f]{7,40}$/i.test(project.lastCommit)
                    ? project.lastCommit.slice(0, 10)
                    : formatTimestamp(project.lastCommit, locale)
                  return (
                    <tr key={project.id}>
                      <td data-label={t('仓库', 'Repository')}>
                        <div className="project-cell-identity">
                          <span className="project-code">{project.code}</span>
                          <span>
                            <strong>
                              {localized(locale, project.name, project.nameEn)}
                            </strong>
                            <span className="mono">{project.branch}</span>
                          </span>
                        </div>
                      </td>
                      <td data-label={copy.projects.repositoryPath}>
                        <span
                          className="mono project-table-path"
                          data-tooltip={project.path}
                          data-tooltip-align="start"
                        >
                          {project.path}
                        </span>
                      </td>
                      {showAdvanced ? (
                        <td data-label={copy.projects.worktreeRoot}>
                          <span
                            className="mono project-table-path"
                            data-tooltip={project.worktreeRoot}
                            data-tooltip-align="start"
                          >
                            {project.worktreeRoot}
                          </span>
                          <span className="project-table-sub">
                            {project.id}/{project.code.toLowerCase()}
                          </span>
                        </td>
                      ) : null}
                      <td data-label={copy.projects.writerLock}>
                        {project.writerLock ? (
                          <span className="project-writer-lock-group">
                            {lockedRun ? (
                              <button
                                type="button"
                                className="project-writer-lock is-locked"
                                onClick={() => onOpenRun(lockedRun.id)}
                              >
                                <LockKeyhole size={12} aria-hidden="true" />
                                <span className="mono">{project.writerLock}</span>
                                <ArrowUpRight size={11} aria-hidden="true" />
                              </button>
                            ) : (
                              <span className="project-writer-lock is-locked">
                                <LockKeyhole size={12} aria-hidden="true" />
                                <span className="mono">{project.writerLock}</span>
                              </span>
                            )}
                            <button
                              type="button"
                              className="project-unlock-button"
                              data-tooltip={t('申请释放写锁', 'Request lock release')}
                              aria-label={t('申请释放写锁', 'Request lock release')}
                              onClick={() => {
                                void (async () => {
                                  const confirmed = await confirm({
                                    title: t('释放仓库写锁', 'Release writer lock'),
                                    body: t(
                                      '强制释放该仓库写锁会暂停当前持有者并创建解锁审批。继续？',
                                      'Force-releasing this writer lock pauses the current holder and creates an unlock approval. Continue?',
                                    ),
                                    confirmLabel: t('释放写锁', 'Release lock'),
                                    cancelLabel: t('保留写锁', 'Keep lock'),
                                    danger: true,
                                  })
                                  if (confirmed) onUnlockProject(project.id)
                                })()
                              }}
                            >
                              <LockOpen size={12} aria-hidden="true" />
                              {t('释放', 'Release')}
                            </button>
                          </span>
                        ) : (
                          <span className="project-writer-lock is-free">
                            <span className="dot dot--online" aria-hidden="true" />
                            {copy.projects.writerLockFree}
                          </span>
                        )}
                      </td>
                      <td data-label={copy.projects.allowedHarnesses}>
                        <span className="project-harness-stack">
                          {project.allowedHarnesses.length === 0 ? (
                            <span className="project-table-warning">
                              {t('需配置引擎', 'Needs routing')}
                            </span>
                          ) : (
                            project.allowedHarnesses
                              .slice()
                              .sort(
                                (left, right) =>
                                  harnessOrder(left) - harnessOrder(right),
                              )
                              .map((harness) => (
                                <HarnessTag key={harness} harness={harness} />
                              ))
                          )}
                        </span>
                      </td>
                      <td data-label={t('默认公共智能体', 'Default shared agent')}>
                        <div className="project-agent-binding">
                          {(() => {
                            const boundAgent = agents.find(
                              (agent) => agent.id === project.agentId,
                            )
                            return boundAgent ? (
                              <AgentBadge
                                name={
                                  locale === 'zh'
                                    ? boundAgent.name
                                    : boundAgent.nameEn || boundAgent.name
                                }
                                agentId={boundAgent.id}
                                role={
                                  locale === 'zh'
                                    ? boundAgent.role
                                    : boundAgent.roleEn || boundAgent.role
                                }
                                icon={boundAgent.icon}
                                accent={boundAgent.accent}
                                size="sm"
                              />
                            ) : (
                              <span className="project-agent-binding__empty">
                                {t('由仓库智能体自行执行', 'Handled by repo agent')}
                              </span>
                            )
                          })()}
                          <Picker
                            value={project.agentId ?? ''}
                            onChange={(next) => {
                              setBindingAgentId(project.id)
                              setBindError(null)
                              void onBindAgent(project.id, next || null)
                                .catch((error: unknown) => {
                                  setBindError(
                                    error instanceof Error
                                      ? error.message
                                      : String(error),
                                  )
                                })
                                .finally(() => setBindingAgentId(null))
                            }}
                            disabled={bindingAgentId === project.id}
                            options={[
                              { value: '', label: t('由仓库智能体自行执行', 'Handled by repo agent') },
                              ...agents
                                .filter((agent) => agent.enabled || agent.id === project.agentId)
                                .map((agent) => ({
                                  value: agent.id,
                                  label:
                                    locale === 'zh'
                                      ? agent.name
                                      : agent.nameEn || agent.name,
                                  description: `${locale === 'zh' ? agent.role : agent.roleEn || agent.role} · ${agent.harness}`,
                                })),
                            ]}
                            ariaLabel={t('默认公共智能体', 'Default shared agent')}
                            searchable={agents.length > 6}
                          />
                        </div>
                      </td>
                      {showAdvanced ? (
                        <td data-label={copy.projects.autoCrossReview}>
                          <span
                            className={`project-review-state ${
                              project.autoCrossReview ? 'is-on' : ''
                            }`}
                          >
                            {project.autoCrossReview ? (
                              <Check size={12} aria-hidden="true" />
                            ) : null}
                            {project.autoCrossReview
                              ? copy.projects.enabled
                              : copy.projects.disabled}
                          </span>
                        </td>
                      ) : null}
                      {showAdvanced ? (
                        <td data-label={copy.projects.policy}>
                          <span className="project-policy">
                            <ShieldCheck size={13} aria-hidden="true" />
                            {localized(locale, project.policy, project.policyEn)}
                          </span>
                        </td>
                      ) : null}
                      {showAdvanced ? (
                        <td data-label={t('最近提交 / 活跃', 'Last commit / activity')}>
                          <div className="project-activity">
                            <span className="mono project-commit">{commitLabel}</span>
                            <span className="mono">
                              {formatTimestamp(project.lastActivity, locale)}
                            </span>
                          </div>
                        </td>
                      ) : null}
                      <td data-label={copy.projects.activeRuns}>
                        {activeRuns.length === 0 ? (
                          <span className="project-no-runs">
                            {t('无活跃节点', 'No active runs')}
                          </span>
                        ) : (
                          <div className="project-active-runs">
                            {activeRuns.slice(0, 2).map((run) => (
                              <button
                                key={run.id}
                                type="button"
                                className="project-run-link"
                                onClick={() => onOpenRun(run.id)}
                                aria-label={`${run.id} · ${getRunStateLabel(
                                  run.state,
                                  locale,
                                )}`}
                              >
                                <span
                                  className={`dot dot--${run.state}`}
                                  aria-hidden="true"
                                />
                                <span className="mono">{run.id}</span>
                                <span>{getRunStateLabel(run.state, locale)}</span>
                              </button>
                            ))}
                            {activeRuns.length > 2 ? (
                              <span className="project-run-overflow mono">
                                +{activeRuns.length - 2}
                              </span>
                            ) : null}
                          </div>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <footer className="project-registry-note">
        <span className="project-registry-note-mark" aria-hidden="true">
          <GitBranch size={14} />
        </span>
        <p>
          {t(
            '写锁归属与活跃节点来自后端实时运行账本；此页面不会直接修改仓库。',
            'Writer ownership and active runs come from the live backend run ledger; this page does not modify repositories.',
          )}
        </p>
      </footer>
    </div>
  )
}
