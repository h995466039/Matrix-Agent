import { AlertTriangle, Bot, Check, Loader2, Pencil, Plus, Power, Trash2, X } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import type { FormEvent } from 'react'
import type { CSSProperties } from 'react'
import type { CreateAgentPayload, UpdateAgentPayload } from '../api'
import { apiErrorMessage } from '../api'
import { useDialog } from '../hooks'
import { useLocale } from '../LocaleContext'
import type { AgentAccent, AgentIcon, CustomAgent, Harness } from '../types'
import { AgentBadge, agentPortrait } from '../components/AgentBadge'
import { Picker } from '../components/ui/Picker'
import { useConfirm } from '../components/ui/ConfirmDialog'
import { useCountUp } from '../useCountUp'

interface AgentStudioProps {
  agents: CustomAgent[]
  onCreate: (payload: CreateAgentPayload) => Promise<void>
  onUpdate: (agentId: string, patch: UpdateAgentPayload) => Promise<void>
  onDelete: (agentId: string) => Promise<void>
}

interface AgentDraft {
  name: string
  nameEn: string
  role: string
  roleEn: string
  description: string
  descriptionEn: string
  systemPrompt: string
  harness: Harness
  provider: string
  model: string
  reasoningEffort: string
  accent: AgentAccent
  icon: AgentIcon
  tags: string
  enabled: boolean
}

const EMPTY_DRAFT: AgentDraft = {
  name: '',
  nameEn: '',
  role: '',
  roleEn: '',
  description: '',
  descriptionEn: '',
  systemPrompt: '',
  harness: 'PI',
  provider: '',
  model: '',
  reasoningEffort: '',
  accent: 'amber',
  icon: 'bot',
  tags: '',
  enabled: true,
}

const HARNESSES: Harness[] = ['PI', 'DSH', 'OPENCODE']
const ACCENTS: AgentAccent[] = ['amber', 'mint', 'sky', 'coral', 'violet']
const ICONS: AgentIcon[] = [
  'bot',
  'code',
  'shield',
  'cpu',
  'sparkles',
  'git-branch',
  'terminal',
  'layers',
]

const REASONING_OPTIONS = ['', 'low', 'medium', 'high', 'xhigh']

function draftFromAgent(agent: CustomAgent): AgentDraft {
  return {
    name: agent.name,
    nameEn: agent.nameEn,
    role: agent.role,
    roleEn: agent.roleEn,
    description: agent.description,
    descriptionEn: agent.descriptionEn,
    systemPrompt: agent.systemPrompt,
    harness: agent.harness,
    provider: agent.provider,
    model: agent.model,
    reasoningEffort: agent.reasoningEffort,
    accent: agent.accent,
    icon: agent.icon,
    tags: agent.tags.join(', '),
    enabled: agent.enabled,
  }
}

function StatValue({ value }: { value: number }) {
  return <strong>{useCountUp(value, 640)}</strong>
}

export function AgentStudio({ agents, onCreate, onUpdate, onDelete }: AgentStudioProps) {
  const { locale, t } = useLocale()
  const confirm = useConfirm()
  const titleId = useId()
  const [dialogOpen, setDialogOpen] = useState(false)
  const dialogRef = useDialog(dialogOpen, () => setDialogOpen(false))
  const [editing, setEditing] = useState<CustomAgent | null>(null)
  const [draft, setDraft] = useState<AgentDraft>(EMPTY_DRAFT)
  const [attempted, setAttempted] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<{ zh: string; en: string } | null>(null)
  const [pageError, setPageError] = useState<string | null>(null)

  useEffect(() => {
    if (!dialogOpen) return
    const frame = window.requestAnimationFrame(() => {
      document.getElementById(`${titleId}-name`)?.focus()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [dialogOpen, titleId])

  const openCreate = () => {
    setEditing(null)
    setDraft(EMPTY_DRAFT)
    setAttempted(false)
    setError(null)
    setDialogOpen(true)
  }

  const openEdit = (agent: CustomAgent) => {
    setEditing(agent)
    setDraft(draftFromAgent(agent))
    setAttempted(false)
    setError(null)
    setDialogOpen(true)
  }

  const closeDialog = () => {
    if (busy) return
    setDialogOpen(false)
  }

  const invalidName = !draft.name.trim()
  const invalidRole = !draft.role.trim()
  const invalidPrompt = !draft.systemPrompt.trim()
  const isValid = !invalidName && !invalidRole && !invalidPrompt

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setAttempted(true)
    if (!isValid || busy) return
    const payload: CreateAgentPayload = {
      name: draft.name.trim(),
      nameEn: draft.nameEn.trim() || undefined,
      role: draft.role.trim(),
      roleEn: draft.roleEn.trim() || undefined,
      description: draft.description.trim(),
      descriptionEn: draft.descriptionEn.trim() || undefined,
      systemPrompt: draft.systemPrompt.trim(),
      harness: draft.harness,
      provider: draft.provider.trim(),
      model: draft.model.trim(),
      reasoningEffort: draft.reasoningEffort.trim(),
      accent: draft.accent,
      icon: draft.icon,
      tags: draft.tags
        .split(',')
        .map((tag) => tag.trim())
        .filter(Boolean)
        .slice(0, 8),
      enabled: draft.enabled,
    }
    setBusy('save')
    setError(null)
    try {
      if (editing) {
        await onUpdate(editing.id, payload)
      } else {
        await onCreate(payload)
      }
      setDialogOpen(false)
    } catch (submitError) {
      setError({
        zh: apiErrorMessage(submitError, 'zh'),
        en: apiErrorMessage(submitError, 'en'),
      })
    } finally {
      setBusy(null)
    }
  }

  const toggleEnabled = async (agent: CustomAgent) => {
    setBusy(agent.id)
    setPageError(null)
    try {
      await onUpdate(agent.id, { enabled: !agent.enabled })
    } catch (toggleError) {
      setPageError(apiErrorMessage(toggleError, locale))
    } finally {
      setBusy(null)
    }
  }

  const removeAgent = async (agent: CustomAgent) => {
    const confirmed = await confirm({
      title: t(`删除「${agent.name}」？`, `Delete "${agent.nameEn || agent.name}"?`),
      body: t(
        '删除后无法恢复。已有运行会保留快照名称与配色，但线程绑定会被解除。',
        'This cannot be undone. Existing runs keep their snapshotted name and accent, but thread bindings are released.',
      ),
      confirmLabel: t('删除档案', 'Delete profile'),
      cancelLabel: t('保留', 'Keep'),
      danger: true,
    })
    if (!confirmed) return
    setBusy(agent.id)
    setPageError(null)
    try {
      await onDelete(agent.id)
    } catch (deleteError) {
      setPageError(apiErrorMessage(deleteError, locale))
    } finally {
      setBusy(null)
    }
  }

  const enabledCount = agents.filter((agent) => agent.enabled).length
  const usageCount = agents.reduce((total, agent) => total + agent.usageCount, 0)
  const threadCount = agents.reduce((total, agent) => total + agent.threadCount, 0)

  return (
    <div className="page agent-studio">
      <header className="agent-studio__hero">
        <div>
          <span className="mono-label">{t('可复用角色库', 'Reusable persona library')}</span>
          <h1>{t('智能体档案', 'Agent profiles')}</h1>
          <p>
            {t(
              '为不同职责定义独立人设、System Prompt 与引擎绑定；派发运行或绑定协作线程时可直接复用。',
              'Define personas, system prompts, and engine bindings per role, then reuse them when dispatching runs or binding collaboration threads.',
            )}
          </p>
        </div>
        <button type="button" className="button button--primary" onClick={openCreate}>
          <Plus size={16} aria-hidden="true" />
          <span>{t('新建 Agent', 'New agent')}</span>
        </button>
      </header>

      <div className="agent-studio__stats">
        <div className="agent-stat">
          <span className="mono-label">{t('档案总数', 'Profiles')}</span>
          <StatValue value={agents.length} />
        </div>
        <div className="agent-stat">
          <span className="mono-label">{t('已启用', 'Enabled')}</span>
          <StatValue value={enabledCount} />
        </div>
        <div className="agent-stat">
          <span className="mono-label">{t('累计运行', 'Runs')}</span>
          <StatValue value={usageCount} />
        </div>
        <div className="agent-stat">
          <span className="mono-label">{t('线程绑定', 'Thread bindings')}</span>
          <StatValue value={threadCount} />
        </div>
      </div>

      {pageError ? (
        <div className="inline-alert is-danger" role="alert">
          <AlertTriangle size={16} aria-hidden="true" />
          <span>{pageError}</span>
          <button
            type="button"
            className="icon-button"
            onClick={() => setPageError(null)}
            aria-label={t('关闭提示', 'Dismiss')}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {agents.length === 0 ? (
        <div className="empty-state" role="status">
          <Bot size={22} aria-hidden="true" />
          <strong>{t('还没有 Agent 档案', 'No agent profiles yet')}</strong>
          <p>{t('创建第一个角色，然后在指挥台直接派发。', 'Create your first persona, then dispatch it from the command center.')}</p>
        </div>
      ) : (
        <div className="agent-grid">
          {agents.map((agent, index) => {
            const name = locale === 'zh' ? agent.name : agent.nameEn || agent.name
            const role = locale === 'zh' ? agent.role : agent.roleEn || agent.role
            const description =
              locale === 'zh' ? agent.description : agent.descriptionEn || agent.description
            const portrait = agentPortrait(agent.id)
            const isBusy = busy === agent.id
            return (
              <article
                key={agent.id}
                className={`agent-card agent-accent--${agent.accent} ${
                  agent.enabled ? '' : 'is-disabled'
                }`}
                style={{ '--i': index } as CSSProperties}
              >
                {portrait ? (
                  <span
                    className="agent-card__ghost"
                    style={{ backgroundImage: `url('${portrait}')` }}
                    aria-hidden="true"
                  />
                ) : null}
                <header className="agent-card__head">
                  <AgentBadge
                    name={name}
                    agentId={agent.id}
                    role={role}
                    icon={agent.icon}
                    accent={agent.accent}
                    size="lg"
                  />
                  <span className={`agent-card__state ${agent.enabled ? 'is-on' : ''}`}>
                    <span aria-hidden="true" />
                    {agent.enabled ? t('启用', 'Enabled') : t('停用', 'Disabled')}
                  </span>
                </header>
                <p className="agent-card__description">{description || t('尚未填写描述。', 'No description yet.')}</p>
                <div className="agent-card__tags">
                  {agent.tags.length > 0 ? (
                    agent.tags.map((tag) => (
                      <span key={tag} className="agent-tag">
                        {tag}
                      </span>
                    ))
                  ) : (
                    <span className="agent-tag agent-tag--muted">{t('未打标签', 'untagged')}</span>
                  )}
                </div>
                <dl className="agent-card__meta">
                  <div>
                    <dt>{t('引擎', 'Engine')}</dt>
                    <dd className="mono">{agent.harness}</dd>
                  </div>
                  <div>
                    <dt>{t('模型', 'Model')}</dt>
                    <dd className="mono">{agent.model || t('跟随引擎', 'Engine default')}</dd>
                  </div>
                  <div>
                    <dt>{t('运行', 'Runs')}</dt>
                    <dd className="mono">{agent.usageCount}</dd>
                  </div>
                  <div>
                    <dt>{t('线程', 'Threads')}</dt>
                    <dd className="mono">{agent.threadCount}</dd>
                  </div>
                </dl>
                <footer className="agent-card__actions">
                  <button
                    type="button"
                    className="button button--ghost button--sm"
                    onClick={() => openEdit(agent)}
                    disabled={isBusy}
                  >
                    <Pencil size={14} aria-hidden="true" />
                    <span>{t('编辑', 'Edit')}</span>
                  </button>
                  <button
                    type="button"
                    className="button button--ghost button--sm"
                    onClick={() => void toggleEnabled(agent)}
                    disabled={isBusy}
                  >
                    {isBusy ? (
                      <Loader2 size={14} className="spin" aria-hidden="true" />
                    ) : (
                      <Power size={14} aria-hidden="true" />
                    )}
                    <span>{agent.enabled ? t('停用', 'Disable') : t('启用', 'Enable')}</span>
                  </button>
                  {agent.builtin ? (
                    <span className="agent-card__builtin">{t('内置', 'Built-in')}</span>
                  ) : (
                    <button
                      type="button"
                      className="button button--ghost button--sm agent-card__delete"
                      onClick={() => void removeAgent(agent)}
                      disabled={isBusy}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                      <span>{t('删除', 'Delete')}</span>
                    </button>
                  )}
                </footer>
              </article>
            )
          })}
        </div>
      )}

      <dialog
        ref={dialogRef}
        className="new-mission agent-form-dialog"
        aria-labelledby={titleId}
        aria-modal="true"
      >
        <button
          type="button"
          className="new-mission__backdrop"
          onClick={closeDialog}
          aria-label={t('关闭 Agent 编辑对话框', 'Close agent editor')}
          tabIndex={-1}
        />
        <section className="new-mission__panel">
          <header className="new-mission__header">
            <div>
              <span className="mono-label">
                {editing ? t('编辑档案', 'Edit profile') : t('新建档案', 'New profile')}
              </span>
              <h2 id={titleId}>
                {editing
                  ? t(`编辑「${editing.name}」`, `Edit "${editing.nameEn || editing.name}"`)
                  : t('定义一个可复用 Agent', 'Define a reusable agent')}
              </h2>
              <p>
                {t(
                  '人设提示词会注入每次由该 Agent 派发的运行；未填写的模型与推理强度将跟随引擎配置。',
                  'The persona prompt is injected into every run dispatched with this agent. Blank model or reasoning values fall back to the engine config.',
                )}
              </p>
            </div>
            <button type="button" className="icon-button" onClick={closeDialog} aria-label={t('关闭', 'Close')}>
              <X size={18} aria-hidden="true" />
            </button>
          </header>

          <form className="new-mission__form" onSubmit={handleSubmit} noValidate>
            <div className="new-mission__field-grid">
              <label className="new-mission__field" htmlFor={`${titleId}-name`}>
                <span>{t('名称（中文）', 'Name (Chinese)')}</span>
                <input
                  id={`${titleId}-name`}
                  className="input"
                  value={draft.name}
                  onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                  placeholder={t('例如：接口守卫', 'e.g. API Guardian')}
                  aria-required="true"
                  aria-invalid={attempted && invalidName}
                />
              </label>
              <label className="new-mission__field" htmlFor={`${titleId}-name-en`}>
                <span>{t('名称（英文）', 'Name (English)')}</span>
                <input
                  id={`${titleId}-name-en`}
                  className="input"
                  value={draft.nameEn}
                  onChange={(event) => setDraft({ ...draft, nameEn: event.target.value })}
                  placeholder="API Guardian"
                />
              </label>
              <label className="new-mission__field" htmlFor={`${titleId}-role`}>
                <span>{t('角色（中文）', 'Role (Chinese)')}</span>
                <input
                  id={`${titleId}-role`}
                  className="input"
                  value={draft.role}
                  onChange={(event) => setDraft({ ...draft, role: event.target.value })}
                  placeholder={t('例如：契约审查', 'e.g. Contract reviewer')}
                  aria-required="true"
                  aria-invalid={attempted && invalidRole}
                />
              </label>
              <label className="new-mission__field" htmlFor={`${titleId}-role-en`}>
                <span>{t('角色（英文）', 'Role (English)')}</span>
                <input
                  id={`${titleId}-role-en`}
                  className="input"
                  value={draft.roleEn}
                  onChange={(event) => setDraft({ ...draft, roleEn: event.target.value })}
                  placeholder="Contract reviewer"
                />
              </label>
            </div>

            <label className="new-mission__field" htmlFor={`${titleId}-description`}>
              <span>{t('描述', 'Description')}</span>
              <input
                id={`${titleId}-description`}
                className="input"
                value={draft.description}
                onChange={(event) => setDraft({ ...draft, description: event.target.value })}
                placeholder={t('一句话说明这个 Agent 的职责边界。', 'One line on this agent’s responsibility.')}
                maxLength={240}
              />
            </label>

            <label className="new-mission__field" htmlFor={`${titleId}-prompt`}>
              <span>{t('System Prompt / 人设', 'System prompt / persona')}</span>
              <textarea
                id={`${titleId}-prompt`}
                className="textarea"
                rows={6}
                value={draft.systemPrompt}
                onChange={(event) => setDraft({ ...draft, systemPrompt: event.target.value })}
                placeholder={t(
                  '描述角色、工作方式、必须遵守的约束与完成标准。',
                  'Describe the role, working style, hard constraints, and definition of done.',
                )}
                maxLength={20000}
                aria-required="true"
                aria-invalid={attempted && invalidPrompt}
              />
              <span className="new-mission__field-meta">
                <span className="field-hint">
                  {t('会以独立段落前置到运行提示词中。', 'Prepended as a dedicated section of the run prompt.')}
                </span>
                <span className="mono">{draft.systemPrompt.length}/20000</span>
              </span>
            </label>

            <div className="new-mission__field-grid">
              <label className="new-mission__field" htmlFor={`${titleId}-harness`}>
                <span>{t('默认引擎', 'Default engine')}</span>
                <Picker
                  id={`${titleId}-harness`}
                  value={draft.harness}
                  onChange={(next) => setDraft({ ...draft, harness: next as Harness })}
                  options={HARNESSES.map((harness) => ({ value: harness, label: harness }))}
                  ariaLabel={t('默认引擎', 'Default engine')}
                />
              </label>
              <label className="new-mission__field" htmlFor={`${titleId}-reasoning`}>
                <span>{t('推理强度', 'Reasoning effort')}</span>
                <Picker
                  id={`${titleId}-reasoning`}
                  value={draft.reasoningEffort}
                  onChange={(next) => setDraft({ ...draft, reasoningEffort: next })}
                  options={REASONING_OPTIONS.map((value) => ({
                    value,
                    label: value || t('跟随引擎', 'Engine default'),
                  }))}
                  ariaLabel={t('推理强度', 'Reasoning effort')}
                />
              </label>
              <label className="new-mission__field" htmlFor={`${titleId}-provider`}>
                <span>{t('Provider 覆盖（可选）', 'Provider override (optional)')}</span>
                <input
                  id={`${titleId}-provider`}
                  className="input mono"
                  value={draft.provider}
                  onChange={(event) => setDraft({ ...draft, provider: event.target.value })}
                  placeholder="openai"
                />
              </label>
              <label className="new-mission__field" htmlFor={`${titleId}-model`}>
                <span>{t('模型覆盖（可选）', 'Model override (optional)')}</span>
                <input
                  id={`${titleId}-model`}
                  className="input mono"
                  value={draft.model}
                  onChange={(event) => setDraft({ ...draft, model: event.target.value })}
                  placeholder="gpt-5.1-codex"
                />
              </label>
            </div>

            <div className="agent-form__row">
              <div className="agent-form__swatches">
                <span>{t('配色', 'Accent')}</span>
                <div className="agent-swatches">
                  {ACCENTS.map((accent) => (
                    <button
                      key={accent}
                      type="button"
                      className={`agent-swatch agent-accent--${accent} ${
                        draft.accent === accent ? 'is-active' : ''
                      }`}
                      aria-label={accent}
                      aria-pressed={draft.accent === accent}
                      onClick={() => setDraft({ ...draft, accent })}
                    >
                      {draft.accent === accent ? <Check size={12} aria-hidden="true" /> : null}
                    </button>
                  ))}
                </div>
              </div>
              <div className="agent-form__swatches">
                <span>{t('图标', 'Icon')}</span>
                <div className="agent-swatches">
                  {ICONS.map((icon) => (
                    <button
                      key={icon}
                      type="button"
                      className={`agent-swatch agent-swatch--icon ${
                        draft.icon === icon ? 'is-active' : ''
                      }`}
                      aria-label={icon}
                      aria-pressed={draft.icon === icon}
                      onClick={() => setDraft({ ...draft, icon })}
                    >
                      <AgentBadge
                        name={icon}
                        icon={icon}
                        accent={draft.accent}
                        size="sm"
                        showCopy={false}
                      />
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="new-mission__field-grid">
              <label className="new-mission__field" htmlFor={`${titleId}-tags`}>
                <span>{t('标签（逗号分隔）', 'Tags (comma separated)')}</span>
                <input
                  id={`${titleId}-tags`}
                  className="input"
                  value={draft.tags}
                  onChange={(event) => setDraft({ ...draft, tags: event.target.value })}
                  placeholder="review, security, contracts"
                />
              </label>
              <label className="agent-form__toggle">
                <input
                  type="checkbox"
                  checked={draft.enabled}
                  onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })}
                />
                <span>{t('启用该档案', 'Enable this profile')}</span>
              </label>
            </div>

            <div
              className={`new-mission__validity ${error ? 'is-error' : isValid ? 'is-valid' : ''}`}
              aria-live="polite"
            >
              {error ? (
                <span>{locale === 'zh' ? error.zh : error.en}</span>
              ) : attempted && !isValid ? (
                <ul>
                  {invalidName ? <li>{t('请填写名称。', 'Enter a name.')}</li> : null}
                  {invalidRole ? <li>{t('请填写角色。', 'Enter a role.')}</li> : null}
                  {invalidPrompt ? <li>{t('请填写 System Prompt。', 'Enter a system prompt.')}</li> : null}
                </ul>
              ) : (
                <span>
                  {t(
                    '保存后即可在指挥台、派发对话框与协作线程中选用。',
                    'Once saved, the profile is selectable in the command center, dispatch dialog, and collaboration threads.',
                  )}
                </span>
              )}
            </div>

            <footer className="new-mission__actions">
              <button type="button" className="button button--ghost" onClick={closeDialog}>
                {t('取消', 'Cancel')}
              </button>
              <button type="submit" className="button button--primary" disabled={busy !== null}>
                {busy === 'save' ? <Loader2 size={14} className="spin" aria-hidden="true" /> : <Check size={14} aria-hidden="true" />}
                {editing ? t('保存修改', 'Save changes') : t('创建 Agent', 'Create agent')}
              </button>
            </footer>
          </form>
        </section>
      </dialog>
    </div>
  )
}
