import { Bot, FolderGit2, GitBranch, LockKeyhole, LockOpen, Plus, Search, Trash2, X } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import type { FormEvent } from 'react'
import { apiErrorMessage } from '../../api'
import type { CreateAgentPayload, UnlockTarget, UpdateAgentPayload } from '../../api'
import { useDialog } from '../../hooks'
import { useLocale } from '../../LocaleContext'
import type { Approval, CockpitSnapshot, CustomAgent, Harness, PlatformConfig, Project, ThemeMode } from '../../types'
import { WarRoomSettings } from './WarRoomSettings'
import '../../styles/management.css'
import '../../styles/unlock.css'

export type ManageModalKind = 'repos' | 'agents' | 'settings' | null

interface ManageModalsProps {
  kind: ManageModalKind
  projects: Project[]
  agents: CustomAgent[]
  config: PlatformConfig
  onClose: () => void
  onOpenRegisterRepo: () => void
  approvals: Approval[]
  cockpit: CockpitSnapshot | null
  cockpitStale: boolean
  onOpenApproval: (approvalId: string) => void
  onUnlockRepo: (projectId: string, target: UnlockTarget) => Promise<void>
  onBindRepoAgent: (projectId: string, agentId: string | null) => Promise<void>
  onCreateAgent: (payload: CreateAgentPayload) => Promise<void>
  onUpdateAgent: (agentId: string, patch: UpdateAgentPayload) => Promise<void>
  onDeleteAgent: (agentId: string) => Promise<void>
  onSaveConfig: (config: PlatformConfig) => Promise<boolean>
  onResetConfig: () => Promise<boolean>
  onProbe: (target: Harness | 'all') => Promise<boolean>
  onUpdateProject: (
    projectId: string,
    patch: Partial<Pick<Project, 'allowedHarnesses' | 'autoCrossReview' | 'worktreeRoot'>>,
  ) => Promise<void>
  theme: ThemeMode
  onToggleTheme: () => void
  onToggleLocale: () => void
  onNotify: (title: string, detail?: string) => void
}

export function ManageModals(props: ManageModalsProps) {
  const { kind, onClose } = props
  const { locale, t } = useLocale()
  const titleId = useId()
  const dialogRef = useDialog(kind === 'repos' || kind === 'agents', onClose)

  return (
    <>
      <dialog ref={dialogRef} className="new-mission mg-dialog" aria-labelledby={titleId}
        aria-modal="true" onKeyDown={(event) => event.stopPropagation()}>
        <button type="button" className="new-mission__backdrop" tabIndex={-1} onClick={onClose} aria-label={t('关闭', 'Close')} />
        {(kind === 'repos' || kind === 'agents') && (
          <Library key={kind} {...props} kind={kind} titleId={titleId} />
        )}
      </dialog>
      {kind === 'settings' && (
        <WarRoomSettings config={props.config} projects={props.projects} locale={locale} theme={props.theme}
          onClose={onClose} onSaveConfig={props.onSaveConfig} onResetConfig={props.onResetConfig}
          onProbe={props.onProbe} onUpdateProject={props.onUpdateProject} onToggleTheme={props.onToggleTheme}
          onToggleLocale={props.onToggleLocale} onNotify={props.onNotify} />
      )}
    </>
  )
}

function UnlockConfirmation({
  project, target, cockpit, cockpitStale, approvalRequired, busy, onCancel, onConfirm,
}: Pick<ManageModalsProps, 'cockpit' | 'cockpitStale'> & {
  project: Project
  target: UnlockTarget
  approvalRequired: boolean
  busy: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  const { t } = useLocale()
  const lock = cockpit?.resources.locks.find(item => item.projectId === project.id)
  const run = cockpit?.runs.find(item => item.id === target.expectedHolderRunId)
    ?? cockpit?.externalHolders.find(item => item.id === target.expectedHolderRunId)
  const verified = !cockpitStale && cockpit?.coverage === 'complete' && run && run.projectId === project.id
    && project.writerLock === run.id && lock?.holderRunId === run.id && lock.holderAttempt === run.attempt
    && run.attempt === target.expectedAttempt && target.expectedApprovalRequired === approvalRequired
  const waiters = lock?.waitingRunIds.map(id => {
    const waiting = cockpit?.runs.find(item => item.id === id)
    return waiting ? `${t(waiting.missionName, waiting.missionNameEn || waiting.missionName)} · ${id}` : id
  }) ?? []
  return (
    <section className="mg-unlock" aria-label={t('核对写锁', 'Check writer lock')}>
      <strong>{t(`核对 ${project.code} 持锁回合`, `Verify lock holder on ${project.code}`)}</strong>
      {verified && run ? (
        <>
          <dl>
            <dt>{t('任务', 'Mission')}</dt>
            <dd>{t(run.missionName, run.missionNameEn || run.missionName)} · {t(run.task, run.taskEn || run.task)}</dd>
            <dt>Agent</dt>
            <dd>{run.agentName || run.agentId || t('未绑定', 'Unassigned')} · {run.harness}</dd>
            <dt>{t('回合', 'Run')}</dt>
            <dd><code>{run.id}</code> · {t(`第 ${run.attempt} 次尝试`, `Attempt ${run.attempt}`)}</dd>
            <dt>{t('等待写锁', 'Waiting')}</dt>
            <dd>{waiters.length ? waiters.join('、') : t('暂无已确认的等待者', 'No confirmed waiters')}</dd>
          </dl>
          <p role="alert">{approvalRequired
            ? t('需要审批。申请会停止持锁回合，审批前仍持锁。驳回不会自动恢复，批准后取消回合并释放写锁。', 'Approval required. Requesting stops the run and retains the lock. Rejection does not resume it; approval cancels the run and releases the lock.')
            : t('无需审批。确认后将取消持锁回合并立即释放写锁。', 'No approval required. This cancels the holder and releases its lock immediately.')}</p>
          {!!waiters.length && <span>{t('释放写锁不保证等待者立即运行。', 'Releasing the lock does not guarantee an immediate start.')}</span>}
        </>
      ) : (
        <p role="alert">{t('快照已过期，或持锁回合、尝试和策略无法核对。请刷新后重新确认。', 'Cannot verify the lock holder, attempt or policy. Refresh and check again.')}</p>
      )}
      <div className="mg-confirm">
        <button type="button" className="button button--ghost button--sm" onClick={onCancel} disabled={busy}>{t('取消', 'Cancel')}</button>
        <button type="button" className="button button--danger button--sm" disabled={busy || !verified} onClick={onConfirm}>
          <LockOpen size={13} aria-hidden="true" />
          {approvalRequired ? t('停止并申请解锁', 'Stop and request unlock') : t('确认强制释放', 'Confirm force release')}
        </button>
      </div>
    </section>
  )
}

function Library({
  kind, titleId, projects, agents, onClose, onOpenRegisterRepo, onUnlockRepo,
  config, cockpit, cockpitStale, approvals, onOpenApproval,
  onBindRepoAgent, onCreateAgent, onUpdateAgent, onDeleteAgent, onUpdateProject,
}: ManageModalsProps & { kind: 'repos' | 'agents'; titleId: string }) {
  const { locale, t } = useLocale()
  const [page, setPage] = useState(kind)
  const [query, setQuery] = useState('')
  const [creating, setCreating] = useState(false)
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [unlockTarget, setUnlockTarget] = useState<UnlockTarget | null>(null)
  const approvalRequired = config.autonomyLevel === 'observe' || config.approvalTriggers.lockRelease
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const repos = page === 'repos'
  const needle = query.trim().toLowerCase()
  const matches = (...fields: (string | undefined)[]) => !needle || fields.some((field) => field?.toLowerCase().includes(needle))
  const filteredProjects = projects.filter((item) => matches(item.name, item.nameEn, item.code, item.path, item.branch))
  const filteredAgents = agents.filter((item) => matches(item.name, item.nameEn, item.role, item.roleEn, item.harness))
  const count = repos ? filteredProjects.length : filteredAgents.length
  const searchLabel = repos ? t('搜索仓库', 'Search repositories') : t('搜索智能体', 'Search agents')
  const displayName = (item: Project | CustomAgent) => locale === 'zh' ? item.name : item.nameEn || item.name

  const perform = async (action: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await action()
      setConfirmId(null)
    } catch (err) {
      setError(apiErrorMessage(err, locale))
    } finally {
      setBusy(false)
    }
  }

  const changePage = (next: 'repos' | 'agents') => {
    setPage(next)
    setQuery('')
    setConfirmId(null)
    setError('')
  }

  return (
    <section className="new-mission__panel mg-library">
      <header className="new-mission__header">
        <h2 className="sr-only" id={titleId}>{repos ? t('本机仓库管理', 'Repositories') : t('公共智能体池', 'Shared agents')}</h2>
        <nav className="mg-tabs" aria-label={t('管理', 'Manage')}>
          <button type="button" aria-pressed={repos} onClick={() => changePage('repos')}>
            <FolderGit2 size={16} aria-hidden="true" />{t('本机仓库', 'Repositories')}<span>{projects.length}</span>
          </button>
          <button type="button" aria-pressed={!repos} onClick={() => changePage('agents')}>
            <Bot size={16} aria-hidden="true" />{t('公共智能体', 'Shared agents')}<span>{agents.length}</span>
          </button>
        </nav>
        <button type="button" className="icon-button" onClick={onClose} aria-label={t('关闭', 'Close')}>
          <X size={17} aria-hidden="true" />
        </button>
      </header>
      <div className="mg-tools">
        <div className="mg-search">
          <Search size={15} aria-hidden="true" />
          <input type="search" aria-label={searchLabel} placeholder={searchLabel} value={query}
            onChange={(event) => { setQuery(event.target.value); setConfirmId(null) }} />
        </div>
        {repos ? (
          <button type="button" className="button button--primary" onClick={() => { setQuery(''); onOpenRegisterRepo() }}>
            <Plus size={15} aria-hidden="true" />{t('注册仓库', 'Register repo')}
          </button>
        ) : (
          <button type="button" className={`button ${creating ? 'button--secondary' : 'button--primary'}`}
            aria-expanded={creating} onClick={() => { setCreating(!creating); setConfirmId(null); setError('') }} disabled={busy}>
            {creating ? <X size={15} aria-hidden="true" /> : <Plus size={15} aria-hidden="true" />}
            {creating ? t('取消', 'Cancel') : t('新建智能体', 'New agent')}
          </button>
        )}
      </div>
      {error && <div role="alert" className="inline-alert is-danger">{error}</div>}
      <div className="mg-collection" key={page}>
        {!repos && creating && (
          <AgentForm busy={busy} onCreate={(payload) => perform(async () => {
            await onCreateAgent(payload)
            setQuery('')
            setCreating(false)
          })} />
        )}
        {!count && !(creating && !repos) && <div className="mg-empty" role="status">
          {needle ? t('没有匹配结果。', 'No matches.') : repos ? t('还没有注册仓库。', 'No repositories registered yet.') : t('还没有公共智能体。', 'No shared agents yet.')}
          {needle && <button type="button" className="text-button" onClick={() => setQuery('')}>{t('清除搜索', 'Clear search')}</button>}
        </div>}
        {repos ? filteredProjects.map((project) => {
          const lock = cockpit?.resources.locks.find(item => item.projectId === project.id)
          const pending = approvals.find(item => item.triggerType === 'lockRelease' && item.state === 'pending'
            && item.runId === project.writerLock && (!lock?.holderAttempt || item.holderAttempt === lock.holderAttempt))
          return (
          <article key={project.id} className="mg-record">
            <div className="mg-row">
              <span className="project-code">{project.code}</span>
              <strong>{displayName(project)}</strong>
              <span className="mg-branch"><GitBranch size={13} aria-hidden="true" />{project.branch}</span>
              {project.writerLock && !pending && <button type="button" className="text-button mg-push mg-danger" disabled={busy}
                aria-expanded={confirmId === project.id} onClick={() => {
                  if (!project.writerLock) return
                  setError('')
                  setConfirmId(project.id)
                  setUnlockTarget({
                    expectedHolderRunId: project.writerLock,
                    expectedAttempt: lock?.holderAttempt ?? 0,
                    expectedApprovalRequired: approvalRequired,
                  })
                }}>
                <LockKeyhole size={13} aria-hidden="true" />{t('释放写锁', 'Unlock')}
              </button>}
            </div>
            {pending && <div className="mg-lock-pending" role="status">
              <LockKeyhole size={14} aria-hidden="true" />
              <span>{t('已申请解锁，仍持锁，等待审批。', 'Unlock requested. Lock retained pending approval.')}</span>
              <button type="button" className="text-button mg-push" onClick={() => onOpenApproval(pending.id)}>
                {t('查看审批', 'View approval')}
              </button>
            </div>}
            <span className="mono muted">{project.path}</span>
            <div className="mg-routing" role="group" aria-label={t(`${project.code} 允许的执行引擎`, `${project.code} allowed engines`)}>
              <span>{t('允许引擎', 'Allowed engines')}</span>
              {(['DSH', 'OPENCODE', 'PI'] as const).map(harness => {
                const enabled = project.allowedHarnesses.includes(harness)
                const last = enabled && project.allowedHarnesses.length === 1
                return <button type="button" key={harness} disabled={busy || last} aria-pressed={enabled}
                  title={last ? t('请至少保留一个引擎', 'Keep at least one engine') : undefined}
                  onClick={() => void perform(() => onUpdateProject(project.id, {
                    allowedHarnesses: enabled ? project.allowedHarnesses.filter(item => item !== harness) : [...project.allowedHarnesses, harness],
                  }))}>{harness}</button>
              })}
            </div>
            <label className="mg-assignment">
              <span>{t('默认公共智能体', 'Default agent')}</span>
              <select className="input" disabled={busy} value={project.agentId ?? ''}
                onChange={(event) => { const agentId = event.target.value || null; void perform(() => onBindRepoAgent(project.id, agentId)) }}>
                <option value="">{t('由仓库自行执行', 'Repository default')}</option>
                {agents.filter((item) => item.enabled || item.id === project.agentId).map((agent) => (
                  <option key={agent.id} value={agent.id} disabled={!agent.enabled}>
                    {displayName(agent)} ({agent.harness}){!agent.enabled && t(' · 已停用', ' · Disabled')}
                  </option>
                ))}
              </select>
            </label>
            {!pending && confirmId === project.id && unlockTarget && (
              <UnlockConfirmation project={project} target={unlockTarget} cockpit={cockpit} cockpitStale={cockpitStale}
                busy={busy} approvalRequired={approvalRequired} onCancel={() => setConfirmId(null)}
                onConfirm={() => void perform(() => onUnlockRepo(project.id, unlockTarget))} />
            )}
          </article>
          )
        }) : filteredAgents.map((agent) => (
          <article className="mg-record" key={agent.id}>
            <div className="mg-row">
              <strong>{displayName(agent)}</strong>
              <span className="muted">{locale === 'zh' ? agent.role : agent.roleEn || agent.role}</span>
              <span className="pill">{agent.harness}</span>
              <div className="mg-row mg-push">
                <label className="mg-agent-state">
                  {agent.enabled ? t('已启用', 'Enabled') : t('已停用', 'Disabled')}
                  <span className={`wr-switch ${agent.enabled ? 'is-on' : ''}`}>
                    <input type="checkbox" role="switch" aria-label={t(`启用 ${displayName(agent)}`, `Enable ${displayName(agent)}`)}
                      checked={agent.enabled} disabled={busy} onChange={() => void perform(() => onUpdateAgent(agent.id, { enabled: !agent.enabled }))} />
                    <i />
                  </span>
                </label>
                {!agent.builtin && <button type="button" className="icon-button mg-danger" disabled={busy}
                  title={t('删除', 'Delete')} aria-label={t(`删除 ${displayName(agent)}`, `Delete ${displayName(agent)}`)}
                  onClick={() => setConfirmId(agent.id)}><Trash2 size={15} aria-hidden="true" /></button>}
              </div>
            </div>
            <span className="muted">{locale === 'zh' ? agent.description : agent.descriptionEn || agent.description}</span>
            {confirmId === agent.id && !agent.builtin && (
              <div className="mg-confirm" role="alert">
                <span>{t(`删除「${displayName(agent)}」？`, `Delete ${displayName(agent)}?`)}</span>
                <button type="button" className="button button--ghost button--sm" onClick={() => setConfirmId(null)}>{t('取消', 'Cancel')}</button>
                <button type="button" className="button button--danger button--sm" disabled={busy} onClick={() => void perform(() => onDeleteAgent(agent.id))}>
                  {t('确认删除', 'Delete agent')}
                </button>
              </div>
            )}
          </article>
        ))}
      </div>
    </section>
  )
}

function AgentForm({ busy, onCreate }: { busy: boolean; onCreate: (payload: CreateAgentPayload) => Promise<void> }) {
  const { t } = useLocale()
  const [name, setName] = useState('')
  const [role, setRole] = useState('')
  const [prompt, setPrompt] = useState('')
  const [harness, setHarness] = useState<Harness>('PI')
  const valid = name.trim() && role.trim() && prompt.trim()
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!busy && valid) void onCreate({ name: name.trim(), role: role.trim(), systemPrompt: prompt.trim(), harness, enabled: true })
  }
  const [form, setForm] = useState<HTMLFormElement | null>(null)
  useEffect(() => { form?.querySelector('input')?.focus() }, [form])

  return (
    <form ref={setForm} className="mg-record mg-agent-form" onSubmit={submit}>
      <div className="new-mission__field-grid">
        <label className="new-mission__field"><span>{t('智能体名称', 'Agent name')}</span>
          <input className="input" value={name} onChange={(event) => setName(event.target.value)} required />
        </label>
        <label className="new-mission__field"><span>{t('角色', 'Role')}</span>
          <input className="input" value={role} onChange={(event) => setRole(event.target.value)} required />
        </label>
      </div>
      <label className="new-mission__field"><span>{t('系统提示词', 'System prompt')}</span>
        <textarea className="textarea" rows={3} value={prompt} onChange={(event) => setPrompt(event.target.value)} required />
      </label>
      <div className="mg-row">
        <label className="mg-assignment">
          {t('引擎', 'Engine')}
          <select className="input" value={harness} onChange={(event) => setHarness(event.target.value as Harness)}>
            <option value="PI">PI</option><option value="DSH">DSH</option><option value="OPENCODE">OPENCODE</option>
          </select>
        </label>
        <button type="submit" className="button button--primary mg-push" disabled={busy || !valid}>
          {busy ? t('正在创建…', 'Creating…') : t('创建智能体', 'Create agent')}
        </button>
      </div>
    </form>
  )
}
