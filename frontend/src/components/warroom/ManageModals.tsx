import {
  Bot,
  FolderGit2,
  LockOpen,
  Plus,
  Power,
  Trash2,
  X,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import type { CreateAgentPayload, UpdateAgentPayload } from '../../api'
import { useLocale } from '../../LocaleContext'
import type {
  CustomAgent,
  Harness,
  PlatformConfig,
  Project,
  ThemeMode,
} from '../../types'
import { WarRoomSettings } from './WarRoomSettings'

export type ManageModalKind = 'repos' | 'agents' | 'settings' | null

interface ManageModalsProps {
  kind: ManageModalKind
  projects: Project[]
  agents: CustomAgent[]
  config: PlatformConfig
  onClose: () => void
  onOpenRegisterRepo: () => void
  onUnlockRepo: (projectId: string) => Promise<void>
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

export function ManageModals({
  kind,
  projects,
  agents,
  config,
  onClose,
  onOpenRegisterRepo,
  onUnlockRepo,
  onBindRepoAgent,
  onCreateAgent,
  onUpdateAgent,
  onDeleteAgent,
  onSaveConfig,
  onResetConfig,
  onProbe,
  onUpdateProject,
  theme,
  onToggleTheme,
  onToggleLocale,
  onNotify,
}: ManageModalsProps) {
  const { locale, t } = useLocale()
  const [creatingAgent, setCreatingAgent] = useState(false)
  const [agentName, setAgentName] = useState('')
  const [agentRole, setAgentRole] = useState('')
  const [agentPrompt, setAgentPrompt] = useState('')
  const [agentHarness, setAgentHarness] = useState<Harness>('PI')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!kind) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [kind, onClose])

  if (!kind) return null

  if (kind === 'settings') {
    return (
      <WarRoomSettings
        config={config}
        projects={projects}
        locale={locale}
        theme={theme}
        onClose={onClose}
        onSaveConfig={onSaveConfig}
        onResetConfig={onResetConfig}
        onProbe={onProbe}
        onUpdateProject={onUpdateProject}
        onToggleTheme={onToggleTheme}
        onToggleLocale={onToggleLocale}
        onNotify={onNotify}
      />
    )
  }

  const handleCreateAgent = async (event: FormEvent) => {
    event.preventDefault()
    if (!agentName.trim() || !agentRole.trim() || !agentPrompt.trim()) return
    setBusy(true)
    try {
      await onCreateAgent({
        name: agentName.trim(),
        role: agentRole.trim(),
        systemPrompt: agentPrompt.trim(),
        harness: agentHarness,
        enabled: true,
      })
      setAgentName('')
      setAgentRole('')
      setAgentPrompt('')
      setCreatingAgent(false)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="wr-modal-backdrop" onClick={onClose}>
      <section
        className="wr-modal"
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="wr-modal__head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {kind === 'repos' ? <FolderGit2 size={17} /> : null}
            {kind === 'agents' ? <Bot size={17} /> : null}
            <h2>
              {kind === 'repos'
                ? t('本机仓库管理', 'Repositories')
                : t('公共智能体池', 'Shared agents')}
            </h2>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {kind === 'repos' ? (
              <button
                type="button"
                className="button button--primary button--sm"
                onClick={() => {
                  onClose()
                  onOpenRegisterRepo()
                }}
              >
                <Plus size={13} />
                {t('注册仓库', 'Register repo')}
              </button>
            ) : null}
            {kind === 'agents' ? (
              <button
                type="button"
                className="button button--primary button--sm"
                onClick={() => setCreatingAgent((v) => !v)}
              >
                <Plus size={13} />
                {creatingAgent ? t('取消', 'Cancel') : t('新建 Agent', 'New agent')}
              </button>
            ) : null}
            <button type="button" className="wr-icon-btn" onClick={onClose}>
              <X size={16} />
            </button>
          </div>
        </header>

        <div className="wr-modal__body">
          {kind === 'repos' ? (
            projects.length === 0 ? (
              <div className="wr-card">
                <span className="muted">
                  {t('还没有注册仓库，点击右上角「注册仓库」接入本机 Git 目录。', 'No repositories registered yet.')}
                </span>
              </div>
            ) : (
              projects.map((project) => (
                <div className="wr-card" key={project.id}>
                  <div className="wr-card__head">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span className="project-code">{project.code}</span>
                      <strong>{locale === 'zh' ? project.name : project.nameEn || project.name}</strong>
                    </div>
                    {project.writerLock ? (
                      <button
                        type="button"
                        className="button button--danger button--sm"
                        onClick={() => void onUnlockRepo(project.id)}
                      >
                        <LockOpen size={12} />
                        {t('释放写锁', 'Unlock')}
                      </button>
                    ) : (
                      <span className="pill pill--ok">{project.branch}</span>
                    )}
                  </div>
                  <div className="mono muted" style={{ fontSize: 11.5 }}>{project.path}</div>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <span className="muted" style={{ fontSize: 12 }}>
                      {t('默认公共 Agent', 'Default agent')}
                    </span>
                    <select
                      className="wr-command-target"
                      style={{ maxWidth: 220 }}
                      value={project.agentId ?? ''}
                      onChange={(e) =>
                        void onBindRepoAgent(project.id, e.target.value || null)
                      }
                    >
                      <option value="">{t('由仓库自行执行', 'Repository default')}</option>
                      {agents.filter((a) => a.enabled).map((a) => (
                        <option key={a.id} value={a.id}>
                          {locale === 'zh' ? a.name : a.nameEn || a.name} ({a.harness})
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              ))
            )
          ) : null}

          {kind === 'agents' ? (
            <>
              {creatingAgent ? (
                <form className="wr-card" onSubmit={handleCreateAgent}>
                  <div className="new-mission__field-grid">
                    <input
                      className="input"
                      value={agentName}
                      onChange={(e) => setAgentName(e.target.value)}
                      placeholder={t('Agent 名称（如：接口守卫）', 'Agent name')}
                      required
                    />
                    <input
                      className="input"
                      value={agentRole}
                      onChange={(e) => setAgentRole(e.target.value)}
                      placeholder={t('角色定位（如：契约审查）', 'Role')}
                      required
                    />
                  </div>
                  <textarea
                    className="textarea"
                    rows={3}
                    value={agentPrompt}
                    onChange={(e) => setAgentPrompt(e.target.value)}
                    placeholder={t('System Prompt / 职责说明…', 'System prompt…')}
                    required
                  />
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <select
                      className="wr-command-target"
                      value={agentHarness}
                      onChange={(e) => setAgentHarness(e.target.value as Harness)}
                    >
                      <option value="PI">PI</option>
                      <option value="DSH">DSH</option>
                      <option value="OPENCODE">OPENCODE</option>
                    </select>
                    <button type="submit" className="button button--primary button--sm" disabled={busy}>
                      {t('创建', 'Create')}
                    </button>
                  </div>
                </form>
              ) : null}

              {agents.map((agent) => (
                <div className="wr-card" key={agent.id}>
                  <div className="wr-card__head">
                    <div>
                      <strong>{locale === 'zh' ? agent.name : agent.nameEn || agent.name}</strong>
                      <span className="muted" style={{ marginLeft: 8, fontSize: 12 }}>
                        {locale === 'zh' ? agent.role : agent.roleEn || agent.role}
                      </span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span className="pill">{agent.harness}</span>
                      <button
                        type="button"
                        className="wr-icon-btn wr-icon-btn--sm"
                        onClick={() => void onUpdateAgent(agent.id, { enabled: !agent.enabled })}
                        title={agent.enabled ? t('停用', 'Disable') : t('启用', 'Enable')}
                      >
                        <Power size={13} style={{ color: agent.enabled ? 'var(--accent-emerald)' : 'var(--text-muted)' }} />
                      </button>
                      {!agent.builtin ? (
                        <button
                          type="button"
                          className="wr-icon-btn wr-icon-btn--sm"
                          onClick={() => void onDeleteAgent(agent.id)}
                          title={t('删除', 'Delete')}
                        >
                          <Trash2 size={13} />
                        </button>
                      ) : null}
                    </div>
                  </div>
                  <div className="muted" style={{ fontSize: 12 }}>
                    {locale === 'zh' ? agent.description : agent.descriptionEn || agent.description}
                  </div>
                </div>
              ))}
            </>
          ) : null}

        </div>
      </section>
    </div>
  )
}
