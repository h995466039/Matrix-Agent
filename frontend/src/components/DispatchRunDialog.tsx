import { Play, X } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type { DispatchRunPayload } from '../api'
import { apiErrorMessage } from '../api'
import { useDialog } from '../hooks'
import { useLocale } from '../LocaleContext'
import type { Harness, Mission, Project, CustomAgent } from '../types'
import { harnessOrder } from '../utils'
import { AgentBadge } from './AgentBadge'
import { Picker } from './ui/Picker'

interface DispatchRunDialogProps {
  open: boolean
  mission: Mission | undefined
  projects: Project[]
  agents: CustomAgent[]
  initialAgentId?: string
  onClose: () => void
  onDispatch: (payload: DispatchRunPayload) => Promise<void>
}

export function DispatchRunDialog({
  open,
  mission,
  projects,
  agents,
  initialAgentId,
  onClose,
  onDispatch,
}: DispatchRunDialogProps) {
  const { locale, t } = useLocale()
  const dialogRef = useDialog(open, onClose)
  const titleId = useId()
  const descriptionId = useId()
  const taskRef = useRef<HTMLInputElement>(null)
  const [projectIds, setProjectIds] = useState<string[]>([])
  const [mode, setMode] = useState<'work' | 'analysis'>('work')
  const [harness, setHarness] = useState<Harness>('DSH')
  const [agentId, setAgentId] = useState('')
  const [task, setTask] = useState('')
  const [prompt, setPrompt] = useState('')
  const [attempted, setAttempted] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<{ zh: string; en: string } | null>(null)

  const missionProjects = mission
    ? mission.projectIds
        .map((id) => projects.find((project) => project.id === id))
        .filter((project): project is Project => Boolean(project))
    : []

  const selectedProjects = missionProjects.filter((project) =>
    projectIds.includes(project.id),
  )
  const allowedHarnesses = missionProjects.length
    ? missionProjects[0]!.allowedHarnesses.filter((candidate) =>
        selectedProjects.every((project) => project.allowedHarnesses.includes(candidate)),
      )
    : []
  const enabledAgents = agents.filter((agent) => agent.enabled)
  const selectedAgent = enabledAgents.find((agent) => agent.id === agentId)
  const missionProjectKey = missionProjects.map((project) => project.id).join('|')

  const selectAgent = (nextAgentId: string) => {
    setAgentId(nextAgentId)
    const agent = enabledAgents.find((candidate) => candidate.id === nextAgentId)
    if (agent && allowedHarnesses.includes(agent.harness)) {
      setHarness(agent.harness)
    }
  }

  const toggleProject = (projectId: string) => {
    setProjectIds((current) =>
      current.includes(projectId)
        ? current.filter((id) => id !== projectId)
        : [...current, projectId],
    )
  }

  useEffect(() => {
    if (!open) return
    setProjectIds(missionProjects.map((project) => project.id))
    setMode('work')
    setHarness(missionProjects[0]?.allowedHarnesses[0] ?? 'DSH')
    setAgentId(
      initialAgentId &&
        agents.some((agent) => agent.id === initialAgentId && agent.enabled)
        ? initialAgentId
        : '',
    )
    setTask('')
    setPrompt('')
    setAttempted(false)
    setSubmitting(false)
    setError(null)
    const frame = window.requestAnimationFrame(() => taskRef.current?.focus())
    return () => window.cancelAnimationFrame(frame)
    // Reset only when the dialog opens or targets another mission.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, mission?.id])

  useEffect(() => {
    if (!open) return
    // Projects may finish loading after the mission itself. Seed the selection
    // once the repository list is available without clobbering later choices.
    setProjectIds((current) =>
      current.length > 0 ? current : missionProjects.map((project) => project.id),
    )
  }, [open, missionProjectKey])

  useEffect(() => {
    if (!open) return
    if (allowedHarnesses.length === 0) return
    if (!allowedHarnesses.includes(harness)) {
      setHarness(allowedHarnesses[0] ?? 'DSH')
    }
  }, [open, allowedHarnesses, harness])

  const cleanTask = task.trim()
  const cleanPrompt = prompt.trim()
  const invalidProject = missionProjects.length === 0 || projectIds.length === 0
  const invalidHarness =
    allowedHarnesses.length > 0 && !allowedHarnesses.includes(harness)
  const invalidTask = cleanTask.length === 0
  const invalidPrompt = cleanPrompt.length === 0
  const isValid = !invalidProject && !invalidHarness && !invalidTask && !invalidPrompt

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setAttempted(true)
    if (!isValid || submitting) return

    setSubmitting(true)
    setError(null)
    try {
      await onDispatch({
        projectIds,
        mode,
        task: cleanTask,
        ...(allowedHarnesses.length > 0 ? { harness } : {}),
        prompt: cleanPrompt,
        ...(agentId ? { agentId } : {}),
      })
    } catch (submitError) {
      setError({
        zh: apiErrorMessage(submitError, 'zh'),
        en: apiErrorMessage(submitError, 'en'),
      })
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="new-mission"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      aria-modal="true"
    >
      <button
        type="button"
        className="new-mission__backdrop"
        onClick={onClose}
        aria-label={t('关闭派发运行对话框', 'Close run dispatch dialog')}
        tabIndex={-1}
      />

      <section className="new-mission__panel">
        <header className="new-mission__header">
          <div>
            <span className="mono-label">{t('协作派发', 'Collaboration dispatch')}</span>
            <h2 id={titleId}>{t('向多个仓库派发协作回合', 'Dispatch to multiple repositories')}</h2>
            <p id={descriptionId}>
              {t(
                '一次请求可以覆盖多个仓库。后端为每个仓库创建隔离 worktree、获取写锁，并启动对应 CLI。',
                'One request can target several repositories. The backend creates an isolated worktree and writer lock per repository.',
              )}
            </p>
          </div>
          <button
            type="button"
            className="icon-button"
            onClick={onClose}
            aria-label={t('关闭派发运行对话框', 'Close run dispatch dialog')}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </header>

        <form className="new-mission__form" onSubmit={handleSubmit} noValidate>
          <div className="dispatch-agent-field">
            <label className="new-mission__field" htmlFor={`${titleId}-agent`}>
              <span>{t('公共智能体（可选）', 'Shared agent (optional)')}</span>
              <Picker
                id={`${titleId}-agent`}
                value={agentId}
                onChange={selectAgent}
                options={[
                  { value: '', label: t('由仓库智能体自行处理', 'Handled by the repo agent') },
                  ...enabledAgents.map((agent) => ({
                    value: agent.id,
                    label: locale === 'zh' ? agent.name : agent.nameEn || agent.name,
                    description: `${locale === 'zh' ? agent.role : agent.roleEn || agent.role} · ${agent.harness}`,
                  })),
                ]}
                placeholder={t('由仓库智能体自行处理', 'Handled by the repo agent')}
                ariaLabel={t('公共智能体', 'Shared agent')}
                searchable={enabledAgents.length > 6}
              />
              <span className="field-hint">
                {t(
                  '为本次动作拉起一个公共智能体；它会获得独立上下文，不会与其他仓库的调用共享会话。',
                  'Pulls up a shared agent for this action. It receives an isolated context and never shares a session with other repositories.',
                )}
              </span>
            </label>
            {selectedAgent ? (
              <div className="dispatch-agent-preview">
                <AgentBadge
                  name={locale === 'zh' ? selectedAgent.name : selectedAgent.nameEn || selectedAgent.name}
                  agentId={selectedAgent.id}
                  role={locale === 'zh' ? selectedAgent.role : selectedAgent.roleEn || selectedAgent.role}
                  icon={selectedAgent.icon}
                  accent={selectedAgent.accent}
                />
                <span className="field-hint">
                  {allowedHarnesses.includes(selectedAgent.harness)
                    ? t(
                        `引擎已按档案切换为 ${selectedAgent.harness}。`,
                        `Harness switched to ${selectedAgent.harness} from the profile.`,
                      )
                    : t(
                        `该仓库未允许 ${selectedAgent.harness}，将使用当前引擎 ${harness}。`,
                        `${selectedAgent.harness} is not allowed here; the current harness ${harness} will be used.`,
                      )}
                </span>
              </div>
            ) : null}
          </div>

          <fieldset className="new-mission__projects">
            <legend>{t('目标仓库（多选）', 'Target repositories (multi-select)')}</legend>
            <p className="field-hint">
              {t(
                '一个协作任务可以同时向多个仓库派发回合；默认全选该任务关联的仓库。',
                'One collaboration task can dispatch to several repositories; all linked repositories are selected by default.',
              )}
            </p>
            <div className="new-mission__project-grid">
              {missionProjects.map((project) => {
                const selected = projectIds.includes(project.id)
                return (
                  <label
                    className={`new-mission__project ${selected ? 'is-selected' : ''}`}
                    key={project.id}
                  >
                    <input
                      type="checkbox"
                      checked={selected}
                      onChange={() => toggleProject(project.id)}
                    />
                    <span className="project-code">{project.code}</span>
                    <span className="new-mission__project-copy">
                      <strong>{locale === 'zh' ? project.name : project.nameEn}</strong>
                      <span className="mono">
                        {project.allowedHarnesses.join(' / ')}
                      </span>
                    </span>
                    <span className="new-mission__project-check" aria-hidden="true">
                      {selected ? '✓' : ''}
                    </span>
                  </label>
                )
              })}
            </div>
            <span className="new-mission__selection-count mono">
              {t(
                `已选择 ${projectIds.length} 个仓库`,
                `${projectIds.length} repositories selected`,
              )}
            </span>
          </fieldset>

          <div className="new-mission__field-grid">
            <label className="new-mission__field" htmlFor={`${titleId}-harness`}>
              <span>{t('执行引擎', 'Execution harness')}</span>
              <Picker
                id={`${titleId}-harness`}
                value={harness}
                onChange={(next) => setHarness(next as Harness)}
                options={[...allowedHarnesses]
                  .sort((left, right) => harnessOrder(left) - harnessOrder(right))
                  .map((candidate) => ({ value: candidate, label: candidate }))}
                placeholder={t('无共同可用引擎', 'No shared harness')}
                ariaLabel={t('执行引擎', 'Execution harness')}
                disabled={allowedHarnesses.length === 0}
                invalid={attempted && invalidHarness}
                className="mono"
              />
              <span className="field-hint">
                {allowedHarnesses.length > 0
                  ? t(
                      '仅显示所有已选仓库都允许的引擎。',
                      'Only harnesses allowed by every selected repository are shown.',
                    )
                  : t(
                      '所选仓库没有共同引擎；每个仓库会使用自己的默认引擎。',
                      'The selected repositories share no harness; each repository will use its own default.',
                    )}
              </span>
            </label>
            <label className="new-mission__field" htmlFor={`${titleId}-mode`}>
              <span>{t('回合类型', 'Turn type')}</span>
              <Picker
                id={`${titleId}-mode`}
                value={mode}
                onChange={(next) => setMode(next as 'work' | 'analysis')}
                options={[
                  { value: 'work', label: t('执行回合', 'Work turn') },
                  { value: 'analysis', label: t('分析回合', 'Analysis turn') },
                ]}
                ariaLabel={t('回合类型', 'Turn type')}
              />
              <span className="field-hint">
                {t(
                  '分析回合只读；执行回合会写入隔离 worktree。',
                  'Analysis turns are read-only; work turns write into isolated worktrees.',
                )}
              </span>
            </label>
          </div>

          <label className="new-mission__field" htmlFor={`${titleId}-task`}>
            <span>{t('任务名称', 'Task name')}</span>
            <input
              ref={taskRef}
              id={`${titleId}-task`}
              className="input"
              value={task}
              onChange={(event) => setTask(event.target.value)}
              placeholder={t('例如：修复登录回归', 'e.g. Fix login regression')}
              maxLength={160}
              autoComplete="off"
              aria-required="true"
              aria-invalid={attempted && invalidTask}
            />
          </label>

          <label className="new-mission__field" htmlFor={`${titleId}-prompt`}>
            <span>{t('执行提示词', 'Execution prompt')}</span>
            <textarea
              id={`${titleId}-prompt`}
              className="textarea"
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder={t(
                '描述目标、约束、验收标准，以及必须运行的测试命令。',
                'Describe the goal, constraints, acceptance criteria, and required test commands.',
              )}
              rows={7}
              maxLength={20000}
              aria-required="true"
              aria-invalid={attempted && invalidPrompt}
            />
            <span className="new-mission__field-meta">
              <span className="field-hint">
                {t(
                  '提示词会原样传给本机 CLI，请勿包含密钥或不可公开的凭据。',
                  'The prompt is passed verbatim to the local CLI. Do not include secrets.',
                )}
              </span>
              <span className="mono">{prompt.length}/20000</span>
            </span>
          </label>

          <div
            className={`new-mission__validity ${
              error ? 'is-error' : isValid ? 'is-valid' : ''
            }`}
            aria-live="polite"
          >
            {error ? (
              <span>{locale === 'zh' ? error.zh : error.en}</span>
            ) : attempted && !isValid ? (
              <ul>
                {invalidProject ? (
                  <li>{t('请至少选择一个目标仓库。', 'Select at least one target repository.')}</li>
                ) : null}
                {invalidHarness ? (
                  <li>{t('请选择该仓库允许的执行引擎。', 'Select a harness allowed for this repository.')}</li>
                ) : null}
                {invalidTask ? <li>{t('请填写任务名称。', 'Enter a task name.')}</li> : null}
                {invalidPrompt ? <li>{t('请填写执行提示词。', 'Enter an execution prompt.')}</li> : null}
              </ul>
            ) : (
              <span>
                {isValid
                  ? t(
                      `将向 ${projectIds.length} 个仓库派发真实 CLI 回合，可能消耗模型额度。`,
                      `Real CLI turns will be dispatched to ${projectIds.length} repositories and may consume model quota.`,
                    )
                  : t(
                      '选择多个仓库与引擎，填写任务名称和提示词后即可派发。',
                      'Select repositories and a harness, then add a task name and prompt.',
                    )}
              </span>
            )}
          </div>

          <footer className="new-mission__actions">
            <button type="button" className="button button--ghost" onClick={onClose}>
              {t('取消', 'Cancel')}
            </button>
            <button
              type="submit"
              className="button button--primary"
              disabled={submitting}
            >
              <Play size={14} aria-hidden="true" />
              {submitting
                ? t('正在派发…', 'Dispatching…')
                : t('派发并启动', 'Dispatch and start')}
            </button>
          </footer>
        </form>
      </section>
    </dialog>
  )
}
