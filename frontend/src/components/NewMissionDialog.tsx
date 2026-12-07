import { Plus, X } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { apiErrorMessage } from '../api'
import type { Project } from '../types'
import { useDialog } from '../hooks'
import { useLocale } from '../LocaleContext'

export interface NewMissionPayload {
  name: string
  owner: string
  projectIds: string[]
  brief: string
}

interface NewMissionDialogProps {
  open: boolean
  projects: Project[]
  onClose: () => void
  onCreate: (payload: NewMissionPayload) => Promise<void>
}

export function NewMissionDialog({
  open,
  projects,
  onClose,
  onCreate,
}: NewMissionDialogProps) {
  const { locale, copy, t } = useLocale()
  const dialogRef = useDialog(open, onClose)
  const titleId = useId()
  const descriptionId = useId()
  const nameRef = useRef<HTMLInputElement>(null)
  const [name, setName] = useState('')
  const [owner, setOwner] = useState('')
  const [projectIds, setProjectIds] = useState<string[]>([])
  const [brief, setBrief] = useState('')
  const [attempted, setAttempted] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<{ zh: string; en: string } | null>(null)

  useEffect(() => {
    if (!open) return
    setName('')
    setOwner('')
    setProjectIds([])
    setBrief('')
    setAttempted(false)
    setSubmitting(false)
    setError(null)
    const frame = window.requestAnimationFrame(() => nameRef.current?.focus())
    return () => window.cancelAnimationFrame(frame)
  }, [open])

  const cleanName = name.trim()
  const cleanOwner = owner.trim()
  const cleanBrief = brief.trim()
  const missingName = cleanName.length === 0
  const missingProject = projectIds.length === 0
  const isValid = !missingName && !missingProject

  const toggleProject = (projectId: string) => {
    setProjectIds((currentIds) =>
      currentIds.includes(projectId)
        ? currentIds.filter((id) => id !== projectId)
        : [...currentIds, projectId],
    )
  }

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setAttempted(true)
    if (!isValid || submitting) return

    setSubmitting(true)
    setError(null)
    try {
      await onCreate({
        name: cleanName,
        owner: cleanOwner,
        projectIds,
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
        aria-label={copy.dialogs.newMission.closeAria}
        tabIndex={-1}
      />

      <section className="new-mission__panel">
        <header className="new-mission__header">
          <div>
            <span className="mono-label">{t('任务编排入口', 'Mission intake')}</span>
            <h2 id={titleId}>{copy.dialogs.newMission.title}</h2>
            <p id={descriptionId}>
              {t(
                '定义一个跨仓库目标；运行节点与验收门禁可随后挂载。',
                'Define a cross-project goal. Runs and acceptance gates can be attached next.',
              )}
            </p>
          </div>
          <button
            type="button"
            className="icon-button"
            onClick={onClose}
            aria-label={copy.dialogs.newMission.closeAria}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </header>

        <form className="new-mission__form" onSubmit={handleSubmit} noValidate>
          <div className="new-mission__field-grid">
            <label className="new-mission__field" htmlFor={`${titleId}-name`}>
              <span>{copy.dialogs.newMission.nameLabel}</span>
              <input
                ref={nameRef}
                id={`${titleId}-name`}
                className="input"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={copy.dialogs.newMission.namePlaceholder}
                maxLength={80}
                autoComplete="off"
                aria-required="true"
                aria-invalid={attempted && missingName}
              />
              <span className="field-hint">
                {t('简洁、面向操作员的任务名称。', 'A short operator-facing name.')}
              </span>
            </label>

            <label className="new-mission__field" htmlFor={`${titleId}-owner`}>
              <span>{copy.dialogs.newMission.ownerLabel}</span>
              <input
                id={`${titleId}-owner`}
                className="input"
                value={owner}
                onChange={(event) => setOwner(event.target.value)}
                placeholder={copy.dialogs.newMission.ownerPlaceholder}
                maxLength={60}
                autoComplete="off"
              />
              <span className="field-hint">
                {t('留空时由当前值守工程师接收。', 'Defaults to the on-call operator when blank.')}
              </span>
            </label>
          </div>

          <fieldset className="new-mission__projects">
            <legend>{copy.dialogs.newMission.projectsLabel}</legend>
            <p className="field-hint">
              {t(
                '选择该任务需要协调的全部仓库，至少选择一个。',
                'Select every repository this mission coordinates. One is required.',
              )}
            </p>
            <div className="new-mission__project-grid">
              {projects.map((project) => {
                const selected = projectIds.includes(project.id)
                const projectName = locale === 'zh' ? project.name : project.nameEn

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
                      <strong>{projectName}</strong>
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
              {t(
                `已选择 ${projectIds.length} 个仓库`,
                `${projectIds.length} ${
                  projectIds.length === 1 ? 'repository' : 'repositories'
                } selected`,
              )}
            </span>
          </fieldset>

          <label className="new-mission__field" htmlFor={`${titleId}-brief`}>
            <span>{copy.dialogs.newMission.briefLabel}</span>
            <textarea
              id={`${titleId}-brief`}
              className="textarea"
              value={brief}
              onChange={(event) => setBrief(event.target.value)}
              placeholder={copy.dialogs.newMission.briefPlaceholder}
              rows={5}
              maxLength={600}
            />
            <span className="new-mission__field-meta">
              <span className="field-hint">
                {t(
                  '该说明会成为所有关联运行共享的任务简报。',
                  'This becomes the shared brief for every linked run.',
                )}
              </span>
              <span className="mono">{brief.length}/600</span>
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
                {missingName ? <li>{copy.dialogs.newMission.validationMissingName}</li> : null}
                {missingProject ? (
                  <li>{copy.dialogs.newMission.validationMissingProject}</li>
                ) : null}
              </ul>
            ) : (
              <span>
                {isValid
                  ? t('信息完整，可以创建协作任务。', 'Ready to create this mission.')
                  : t(
                      '填写名称并选择至少一个目标仓库后即可创建。',
                      'Add a name and select at least one project to continue.',
                    )}
              </span>
            )}
          </div>

          <footer className="new-mission__actions">
            <button type="button" className="button button--ghost" onClick={onClose}>
              {copy.dialogs.newMission.cancel}
            </button>
            <button
              type="submit"
              className="button button--primary"
              disabled={submitting}
            >
              <Plus size={15} aria-hidden="true" />{' '}
              {submitting
                ? t('正在创建…', 'Creating…')
                : copy.dialogs.newMission.submit}
            </button>
          </footer>
        </form>
      </section>
    </dialog>
  )
}
