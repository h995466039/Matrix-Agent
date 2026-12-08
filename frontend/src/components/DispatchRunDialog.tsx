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
  const [projectId, setProjectId] = useState('')
  const [harness, setHarness] = useState<Harness>('DSH')
  const [agentId, setAgentId] = useState('')
  const [task, setTask] = useState('')
  const [prompt, setPrompt] = useState('')
  const [branch, setBranch] = useState('')
  const [attempted, setAttempted] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<{ zh: string; en: string } | null>(null)

  const missionProjects = mission
    ? mission.projectIds
        .map((id) => projects.find((project) => project.id === id))
        .filter((project): project is Project => Boolean(project))
    : []

  const selectedProject = missionProjects.find((project) => project.id === projectId)
  const allowedHarnesses = selectedProject?.allowedHarnesses ?? []
  const enabledAgents = agents.filter((agent) => agent.enabled)
  const selectedAgent = enabledAgents.find((agent) => agent.id === agentId)

  const selectAgent = (nextAgentId: string) => {
    setAgentId(nextAgentId)
    const agent = enabledAgents.find((candidate) => candidate.id === nextAgentId)
    if (agent && allowedHarnesses.includes(agent.harness)) {
      setHarness(agent.harness)
    }
  }

  useEffect(() => {
    if (!open) return
    const firstProject = missionProjects[0]
    setProjectId(firstProject?.id ?? '')
    setHarness(firstProject?.allowedHarnesses[0] ?? 'DSH')
    setAgentId(
      initialAgentId &&
        agents.some((agent) => agent.id === initialAgentId && agent.enabled)
        ? initialAgentId
        : '',
    )
    setTask('')
    setPrompt('')
    setBranch('')
    setAttempted(false)
    setSubmitting(false)
    setError(null)
    const frame = window.requestAnimationFrame(() => taskRef.current?.focus())
    return () => window.cancelAnimationFrame(frame)
    // Reset only when the dialog opens or targets another mission.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, mission?.id])

  useEffect(() => {
    if (!open || !selectedProject) return
    if (!selectedProject.allowedHarnesses.includes(harness)) {
      setHarness(selectedProject.allowedHarnesses[0] ?? 'DSH')
    }
  }, [open, selectedProject, harness])

  const cleanTask = task.trim()
  const cleanPrompt = prompt.trim()
  const invalidProject = missionProjects.length === 0 || !selectedProject
  const invalidHarness = allowedHarnesses.length === 0 || !allowedHarnesses.includes(harness)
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
        projectId,
        task: cleanTask,
        harness,
        prompt: cleanPrompt,
        ...(agentId ? { agentId } : {}),
        ...(branch.trim() ? { branch: branch.trim() } : {}),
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
            <span className="mono-label">{t('运行派发', 'Run dispatch')}</span>
            <h2 id={titleId}>{t('派发新的执行运行', 'Dispatch a new run')}</h2>
            <p id={descriptionId}>
              {t(
                '后端会创建隔离 worktree、获取仓库写锁，并启动所选 CLI 执行任务。',
                'The backend creates an isolated worktree, acquires the repository writer lock, and starts the selected CLI.',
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
              <span>{t('执行 Agent（可选）', 'Execution agent (optional)')}</span>
              <Picker
                id={`${titleId}-agent`}
                value={agentId}
                onChange={selectAgent}
                options={[
                  { value: '', label: t('不绑定 Agent', 'No agent binding') },
                  ...enabledAgents.map((agent) => ({
                    value: agent.id,
                    label: locale === 'zh' ? agent.name : agent.nameEn || agent.name,
                    description: `${locale === 'zh' ? agent.role : agent.roleEn || agent.role} · ${agent.harness}`,
                  })),
                ]}
                placeholder={t('不绑定 Agent', 'No agent binding')}
                ariaLabel={t('执行 Agent', 'Execution agent')}
                searchable={enabledAgents.length > 6}
              />
              <span className="field-hint">
                {t(
                  '选择后会把该 Agent 的人设提示词前置到运行提示词，并记录快照。',
                  'The selected persona is prepended to the prompt and snapshotted onto the run.',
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

          <div className="new-mission__field-grid">
            <label className="new-mission__field" htmlFor={`${titleId}-project`}>
              <span>{t('目标仓库', 'Target repository')}</span>
              <Picker
                id={`${titleId}-project`}
                value={projectId}
                onChange={setProjectId}
                options={missionProjects.map((project) => ({
                  value: project.id,
                  label: project.code,
                  description: locale === 'zh' ? project.name : project.nameEn,
                }))}
                placeholder={t('当前任务没有关联仓库', 'No repositories linked')}
                ariaLabel={t('目标仓库', 'Target repository')}
                invalid={attempted && invalidProject}
              />
              <span className="field-hint">
                {mission
                  ? `${mission.code} · ${locale === 'zh' ? mission.name : mission.nameEn}`
                  : t('请先选择协作任务。', 'Select a mission first.')}
              </span>
            </label>

            <label className="new-mission__field" htmlFor={`${titleId}-harness`}>
              <span>{t('执行引擎', 'Execution harness')}</span>
              <Picker
                id={`${titleId}-harness`}
                value={harness}
                onChange={(next) => setHarness(next as Harness)}
                options={[...allowedHarnesses]
                  .sort((left, right) => harnessOrder(left) - harnessOrder(right))
                  .map((candidate) => ({ value: candidate, label: candidate }))}
                placeholder={t('无可用引擎', 'No harness available')}
                ariaLabel={t('执行引擎', 'Execution harness')}
                disabled={allowedHarnesses.length === 0}
                invalid={attempted && invalidHarness}
                className="mono"
              />
              <span className="field-hint">
                {t(
                  '仅显示该仓库已允许的引擎；离线时后端会返回探针错误。',
                  'Only repository-allowed harnesses are shown; offline harnesses return a probe error.',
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

          <label className="new-mission__field" htmlFor={`${titleId}-branch`}>
            <span>{t('分支名（可选）', 'Branch name (optional)')}</span>
            <input
              id={`${titleId}-branch`}
              className="input mono"
              value={branch}
              onChange={(event) => setBranch(event.target.value)}
              placeholder={t('留空则使用平台分支模板', 'Leave blank to use the platform branch template')}
              maxLength={120}
              autoComplete="off"
            />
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
                  <li>{t('当前任务需要至少一个关联仓库。', 'The mission needs at least one linked repository.')}</li>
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
                      '派发后将立即启动真实 CLI，可能会消耗模型额度。',
                      'Dispatch starts a real CLI immediately and may consume model quota.',
                    )
                  : t(
                      '选择仓库与引擎，填写任务名称和提示词后即可派发。',
                      'Choose a repository and harness, then add a task name and prompt.',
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
