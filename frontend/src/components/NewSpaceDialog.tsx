import { Plus, X } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { apiErrorMessage } from '../api'
import type { CreateSpacePayload } from '../api'
import type { Project, Space } from '../types'
import { useDialog } from '../hooks'
import { useLocale } from '../LocaleContext'

interface NewSpaceDialogProps {
  open: boolean
  projects: Project[]
  space?: Space | null
  onClose: () => void
  onCreate: (payload: CreateSpacePayload) => Promise<void>
  onOpenRegisterRepo?: () => void
}

export function NewSpaceDialog({
  open,
  projects,
  space,
  onClose,
  onCreate,
  onOpenRegisterRepo,
}: NewSpaceDialogProps) {
  const editing = Boolean(space)
  const { locale, t } = useLocale()
  const dialogRef = useDialog(open, onClose)
  const titleId = useId()
  const nameRef = useRef<HTMLInputElement>(null)
  const [name, setName] = useState('')
  const [brief, setBrief] = useState('')
  const [projectIds, setProjectIds] = useState<string[]>([])
  const [attempted, setAttempted] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<{ zh: string; en: string } | null>(null)

  useEffect(() => {
    if (!open) return
    setName(space?.name ?? '')
    setBrief(space?.brief ?? '')
    setProjectIds(space?.projectIds ?? [])
    setAttempted(false)
    setSubmitting(false)
    setError(null)
    const frame = window.requestAnimationFrame(() => nameRef.current?.focus())
    return () => window.cancelAnimationFrame(frame)
    // Avoid resetting the form when a background bootstrap replaces the
    // space object with an equal snapshot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, space?.id])

  const cleanName = name.trim()
  const isValid = cleanName.length > 0 && projectIds.length > 0

  const toggle = (projectId: string) =>
    setProjectIds((current) =>
      current.includes(projectId)
        ? current.filter((id) => id !== projectId)
        : [...current, projectId],
    )

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setAttempted(true)
    if (!isValid || submitting) return
    setSubmitting(true)
    setError(null)
    try {
      await onCreate({
        name: cleanName,
        brief: brief.trim(),
        projectIds,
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
            <span className="mono-label">{t('协作边界', 'Collaboration boundary')}</span>
            <h2 id={titleId}>
              {editing
                ? t('编辑协作空间', 'Edit collaboration space')
                : t('新建协作空间', 'New collaboration space')}
            </h2>
            <p>
              {t(
                '空间是协作的第一层：先固定一组需要协作的仓库，之后所有任务都在空间内创建并分发给这些仓库的智能体。',
                'A space is the first layer of collaboration: pin the repositories that work together, then create every task inside it and dispatch to their repository agents.',
              )}
            </p>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label={t('关闭', 'Close')}>
            <X size={18} aria-hidden="true" />
          </button>
        </header>

        <form className="new-mission__form" onSubmit={handleSubmit} noValidate>
          <label className="new-mission__field">
            <span>{t('空间名称', 'Space name')}</span>
            <input
              ref={nameRef}
              className="input"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={t('例如：交易域', 'e.g. Commerce domain')}
              maxLength={80}
              aria-invalid={attempted && !cleanName}
            />
          </label>

          <fieldset className="new-mission__projects">
            <legend>{t('协作仓库清单', 'Repository roster')}</legend>
            {onOpenRegisterRepo ? (
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <span className="field-hint">
                  {projects.length === 0
                    ? t('当前还没有已注册仓库，请先添加本机 Git 仓库。', 'No repositories yet. Register one first.')
                    : t('选择可能围绕同一目标协作的仓库，至少一个。', 'Select at least one repository for this space.')}
                </span>
                <button
                  type="button"
                  className="button button--secondary button--sm"
                  onClick={onOpenRegisterRepo}
                >
                  <Plus size={12} aria-hidden="true" />
                  {t('注册本机仓库', 'Register repo')}
                </button>
              </div>
            ) : (
              <p className="field-hint">
                {t(
                  '选择可能围绕同一目标协作的仓库，至少一个。仓库间层级、上下级与依赖不在此配置，而由任务分析回合识别。',
                  'Select repositories that may collaborate on the same goal. Hierarchy, authority and dependencies are discovered during task analysis, not configured here.',
                )}
              </p>
            )}
            <div className="new-mission__project-grid">
              {projects.map((project) => {
                const selected = projectIds.includes(project.id)
                return (
                  <label
                    className={`new-mission__project ${selected ? 'is-selected' : ''}`}
                    key={project.id}
                  >
                    <input type="checkbox" checked={selected} onChange={() => toggle(project.id)} />
                    <span className="project-code">{project.code}</span>
                    <span className="new-mission__project-copy">
                      <strong>{locale === 'zh' ? project.name : project.nameEn}</strong>
                      <span className="mono">{project.path}</span>
                    </span>
                    <span className="new-mission__project-check" aria-hidden="true">
                      {selected ? '✓' : ''}
                    </span>
                  </label>
                )
              })}
            </div>
            <span className="new-mission__selection-count mono">
              {t(`已选择 ${projectIds.length} 个仓库`, `${projectIds.length} repositories selected`)}
            </span>
          </fieldset>

          <label className="new-mission__field">
            <span>{t('空间说明', 'Space brief')}</span>
            <textarea
              className="textarea"
              value={brief}
              onChange={(event) => setBrief(event.target.value)}
              placeholder={t('描述这些仓库共享的业务边界与协作方式…', 'Describe the shared boundary and collaboration style…')}
              rows={4}
              maxLength={600}
            />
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
                  ? editing
                    ? t('信息完整，可以保存空间。', 'Ready to save this space.')
                    : t('信息完整，可以创建空间。', 'Ready to create this space.')
                  : t('填写名称并选择至少一个仓库。', 'Add a name and select at least one repository.')}
              </span>
            )}
          </div>

          <footer className="new-mission__actions">
            <button type="button" className="button button--ghost" onClick={onClose}>
              {t('取消', 'Cancel')}
            </button>
            <button type="submit" className="button button--primary" disabled={submitting}>
              <Plus size={15} aria-hidden="true" />
              {submitting
                ? editing
                  ? t('正在保存…', 'Saving…')
                  : t('正在创建…', 'Creating…')
                : editing
                  ? t('保存空间', 'Save space')
                  : t('创建空间', 'Create space')}
            </button>
          </footer>
        </form>
      </section>
    </dialog>
  )
}
