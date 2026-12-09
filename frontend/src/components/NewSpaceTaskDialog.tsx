import { Play, X } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { apiErrorMessage } from '../api'
import type { CreateSpaceTaskPayload } from '../api'
import type { Project, Space } from '../types'
import { useDialog } from '../hooks'
import { useLocale } from '../LocaleContext'

interface NewSpaceTaskDialogProps {
  open: boolean
  space: Space | null
  projects: Project[]
  onClose: () => void
  onCreate: (spaceId: string, payload: CreateSpaceTaskPayload) => Promise<void>
}

export function NewSpaceTaskDialog({
  open,
  space,
  projects,
  onClose,
  onCreate,
}: NewSpaceTaskDialogProps) {
  const { locale, t } = useLocale()
  const dialogRef = useDialog(open, onClose)
  const titleId = useId()
  const nameRef = useRef<HTMLInputElement>(null)
  const [name, setName] = useState('')
  const [owner, setOwner] = useState('')
  const [brief, setBrief] = useState('')
  const [attempted, setAttempted] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<{ zh: string; en: string } | null>(null)

  useEffect(() => {
    if (!open) return
    setName('')
    setOwner('')
    setBrief('')
    setAttempted(false)
    setSubmitting(false)
    setError(null)
    const frame = window.requestAnimationFrame(() => nameRef.current?.focus())
    return () => window.cancelAnimationFrame(frame)
  }, [open])

  const roster = space
    ? space.projectIds
        .map((projectId) => projects.find((project) => project.id === projectId))
        .filter((project): project is Project => Boolean(project))
    : []
  const cleanName = name.trim()
  const cleanBrief = brief.trim()
  const isValid = Boolean(space) && cleanName.length > 0 && cleanBrief.length > 0

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setAttempted(true)
    if (!space || !isValid || submitting) return
    setSubmitting(true)
    setError(null)
    try {
      await onCreate(space.id, {
        name: cleanName,
        owner: owner.trim() || undefined,
        brief: cleanBrief,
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
    <dialog ref={dialogRef} className="new-mission" aria-labelledby={titleId} aria-modal="true">
      <button
        type="button"
        className="new-mission__backdrop"
        onClick={onClose}
        aria-label={t('关闭', 'Close')}
        tabIndex={-1}
      />
      <section className="new-mission__panel">
        <header className="new-mission__header">
          <div>
            <span className="mono-label">{space?.name ?? t('协作任务', 'Collaboration task')}</span>
            <h2 id={titleId}>{t('在空间内创建任务', 'Create a task in this space')}</h2>
            <p>
              {t(
                '任务会分发给空间内各仓库自己的智能体。它们在分析回合中判断是否参与、识别层级 / 上下级 / 依赖 / 接口关系，并按需拉起上下文隔离的公共智能体。创建后立即开始分析。',
                'The task is dispatched to each repository’s own agent. During analysis they decide involvement, identify hierarchy / authority / dependency / interface relationships, and pull up shared agents with isolated contexts. Analysis starts immediately.',
              )}
            </p>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label={t('关闭', 'Close')}>
            <X size={18} aria-hidden="true" />
          </button>
        </header>

        <form className="new-mission__form" onSubmit={handleSubmit} noValidate>
          <div className="space-roster-preview">
            {roster.map((project) => (
              <span className="chip" key={project.id}>
                {project.code}
              </span>
            ))}
            {roster.length === 0 ? (
              <span className="field-hint">
                {t('该空间还没有仓库。', 'This space has no repositories yet.')}
              </span>
            ) : null}
          </div>

          <div className="new-mission__field-grid">
            <label className="new-mission__field">
              <span>{t('任务名称', 'Task name')}</span>
              <input
                ref={nameRef}
                className="input"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={t('例如：支持游客下单', 'e.g. Guest checkout')}
                maxLength={80}
                aria-invalid={attempted && !cleanName}
              />
            </label>
            <label className="new-mission__field">
              <span>{t('负责人', 'Owner')}</span>
              <input
                className="input"
                value={owner}
                onChange={(event) => setOwner(event.target.value)}
                placeholder={t('留空由值守工程师接收', 'Defaults to the on-call operator')}
                maxLength={60}
              />
            </label>
          </div>

          <label className="new-mission__field">
            <span>{t('任务说明', 'Task brief')}</span>
            <textarea
              className="textarea"
              value={brief}
              onChange={(event) => setBrief(event.target.value)}
              placeholder={t('描述目标、约束和验收标准；仓库会据此判断自己是否涉及…', 'Describe the goal, constraints and acceptance criteria; repositories use it to decide involvement…')}
              rows={6}
              maxLength={1200}
              aria-invalid={attempted && !cleanBrief}
            />
            <span className="new-mission__field-meta">
              <span className="field-hint">
                {t(
                  '分析阶段只读；仓库关系会随报告进入任务 DAG，完成后由你决定是否开始实现。',
                  'Analysis is read-only; discovered repository relationships enter the task DAG. You decide when implementation starts.',
                )}
              </span>
              <span className="mono">{brief.length}/1200</span>
            </span>
          </label>

          <div
            className={`new-mission__validity ${error ? 'is-error' : isValid ? 'is-valid' : ''}`}
            aria-live="polite"
          >
            {error ? (
              <span>{locale === 'zh' ? error.zh : error.en}</span>
            ) : (
              <span>
                {isValid
                  ? t('创建后将立即分发分析回合。', 'Analysis turns will be dispatched immediately after creation.')
                  : t('填写任务名称与说明。', 'Add a task name and brief to continue.')}
              </span>
            )}
          </div>

          <footer className="new-mission__actions">
            <button type="button" className="button button--ghost" onClick={onClose}>
              {t('取消', 'Cancel')}
            </button>
            <button type="submit" className="button button--primary" disabled={submitting}>
              <Play size={15} aria-hidden="true" />
              {submitting ? t('正在创建…', 'Creating…') : t('创建并开始分析', 'Create & analyze')}
            </button>
          </footer>
        </form>
      </section>
    </dialog>
  )
}
