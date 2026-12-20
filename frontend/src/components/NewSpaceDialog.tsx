import { Folder, FolderGit2, Layers, Plus, Search, X } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { apiErrorMessage } from '../api'
import type { CreateSpacePayload } from '../api'
import type { Harness, Project, Space } from '../types'
import { useDialog } from '../hooks'
import { useLocale } from '../LocaleContext'
import { repositoryRegistrations } from './RegisterProjectDialog'
import { DirectoryPickerDialog } from './DirectoryPickerDialog'

interface NewSpaceDialogProps {
  open: boolean
  projects: Project[]
  space?: Space | null
  onClose: () => void
  onCreate: (payload: CreateSpacePayload) => Promise<void>
  onOpenRegisterRepo?: () => void
}

export function NewSpaceDialog(props: NewSpaceDialogProps) {
  const { open, space, onClose } = props
  const titleId = useId()
  const [submitting, setSubmitting] = useState(false)
  const dialogRef = useDialog(open, () => { if (!submitting) onClose() })

  return (
    <dialog ref={dialogRef} className="new-mission mg-dialog" aria-labelledby={titleId} aria-modal="true"
      onKeyDown={(event) => event.stopPropagation()}>
      {open && <SpaceForm key={space?.id ?? 'new'} {...props} titleId={titleId}
        submitting={submitting} setSubmitting={setSubmitting} />}
    </dialog>
  )
}

// Keep this draft alive across background snapshots and nested registration.
// Closing the dialog or switching spaces starts a fresh form.
function SpaceForm({ projects, space, onClose, onCreate, onOpenRegisterRepo, titleId, submitting, setSubmitting }:
  NewSpaceDialogProps & { titleId: string; submitting: boolean; setSubmitting: (value: boolean) => void }) {
  const { locale, t } = useLocale()
  const nameRef = useRef<HTMLInputElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const registerRef = useRef<HTMLButtonElement>(null)
  const [name, setName] = useState(space?.name ?? '')
  const [brief, setBrief] = useState(space?.brief ?? '')
  const [coordinator, setCoordinator] = useState<CreateSpacePayload['coordinator']>()
  const engine = coordinator?.harness ?? space?.coordinator?.harness ?? 'PI'
  const [parentDir, setParentDir] = useState(space?.exchangeParentDir ?? '')
  const [browsing, setBrowsing] = useState(false)
  const locked = !!space?.taskCount
  const [projectIds, setProjectIds] = useState<string[]>(space?.projectIds ?? [])
  const [query, setQuery] = useState('')
  const [pendingCode, setPendingCode] = useState('')
  const [attempted, setAttempted] = useState(false)
  const [error, setError] = useState<{ zh: string; en: string } | null>(null)

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => nameRef.current?.focus())
    const onRegistered = (event: Event) => {
      setQuery('')
      setPendingCode((event as CustomEvent<string>).detail)
    }
    repositoryRegistrations.addEventListener('registered', onRegistered)
    return () => {
      window.cancelAnimationFrame(frame)
      repositoryRegistrations.removeEventListener('registered', onRegistered)
    }
  }, [])

  useEffect(() => {
    if (!pendingCode) return
    const project = projects.find((item) => item.code.toUpperCase() === pendingCode)
    if (!project) return
    setProjectIds((current) => current.includes(project.id) ? current : [...current, project.id])
    setPendingCode('')
    setError(null)
    nameRef.current?.form?.querySelector<HTMLInputElement>(`input[type="checkbox"][value="${CSS.escape(project.id)}"]`)?.focus()
  }, [pendingCode, projects])

  const term = query.trim().toLowerCase()
  const matches = projects.filter((project) => !term ||
    [project.code, project.name, project.nameEn, project.path, project.branch]
      .some((value) => value?.toLowerCase().includes(term)))
  const cleanName = name.trim()
  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (submitting) return
    setAttempted(true)
    setError(null)
    if (!cleanName) return nameRef.current?.focus()
    if (!projectIds.length) return (searchRef.current ?? registerRef.current)?.focus()
    setSubmitting(true)
    try {
      await onCreate({ name: cleanName, brief: brief.trim(), projectIds,
        ...(coordinator ? { coordinator } : {}),
        ...(!locked && parentDir.trim() !== (space?.exchangeParentDir ?? '') ? { exchangeParentDir: parentDir.trim() } : {}),
      })
    } catch (submitError) {
      setError({ zh: apiErrorMessage(submitError, 'zh'), en: apiErrorMessage(submitError, 'en') })
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <>
      <button type="button" className="new-mission__backdrop" onClick={onClose} tabIndex={-1}
        disabled={submitting} aria-label={t('关闭', 'Close')} />
      <section className="new-mission__panel mg-space">
        <header className="new-mission__header">
          <Layers size={19} aria-hidden="true" />
          <h2 id={titleId}>{space ? t('编辑协作空间', 'Edit collaboration space') : t('新建协作空间', 'New collaboration space')}</h2>
          <button type="button" className="icon-button" onClick={onClose} disabled={submitting} aria-label={t('关闭', 'Close')}>
            <X size={17} aria-hidden="true" />
          </button>
        </header>
        <form className="new-mission__form" onSubmit={handleSubmit} onChange={() => setError(null)} noValidate>
          <fieldset className="mg-fields" disabled={submitting}>
            <div className="new-mission__field">
              <label htmlFor={`${titleId}-name`}>{t('空间名称', 'Space name')}</label>
              <input id={`${titleId}-name`} ref={nameRef} className="input" value={name}
                onChange={(event) => setName(event.target.value)} placeholder={t('例如：交易域', 'e.g. Commerce')}
                maxLength={80} required aria-invalid={attempted && !cleanName}
                aria-describedby={attempted && !cleanName ? `${titleId}-name-error` : undefined} />
              {attempted && !cleanName && <span id={`${titleId}-name-error`} className="mg-error">{t('请填写空间名称。', 'Enter a space name.')}</span>}
            </div>
            <div role="group" className="mg-roster" aria-labelledby={`${titleId}-repos`}>
              <div className="mg-row">
                <strong id={`${titleId}-repos`}>{t('协作仓库', 'Repositories')}</strong>
                <span className="mg-count" aria-live="polite">{t(`已选 ${projectIds.length} / ${projects.length}`, `${projectIds.length} of ${projects.length} selected`)}</span>
                {onOpenRegisterRepo && <button type="button" ref={registerRef} className="text-button mg-push" onClick={onOpenRegisterRepo}>
                  <Plus size={14} aria-hidden="true" />{t('注册本机仓库', 'Register repo')}
                </button>}
              </div>
              {projects.length ? (
                <div className="mg-roster__box">
                  <div className="mg-search">
                    <Search size={15} aria-hidden="true" />
                    <input ref={searchRef} type="search" value={query} onChange={(event) => setQuery(event.target.value)}
                      aria-label={t('搜索仓库', 'Search repositories')} placeholder={t('搜索名称、代码或路径', 'Search name, code or path')}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                          event.preventDefault()
                          event.currentTarget.form?.querySelector<HTMLInputElement>('input[type="checkbox"]')?.focus()
                        }
                      }} />
                    {term && <span role="status" className="mg-count">{t(`${matches.length} 个结果`, `${matches.length} found`)}</span>}
                  </div>
                  <div className="mg-roster__list" key={term}>
                    {matches.map((project) => {
                      const selected = projectIds.includes(project.id)
                      return (
                        <label className="mg-repo-option" key={project.id}>
                          <input type="checkbox" checked={selected} value={project.id}
                            onChange={() => setProjectIds((current) => selected
                              ? current.filter((id) => id !== project.id) : [...current, project.id])} />
                          <span className="mg-repo-copy">
                            <strong>{locale === 'zh' ? project.name : project.nameEn || project.name}</strong>
                            <span className="mono" title={project.path}>{project.path}</span>
                          </span>
                          <span className="project-code" title={project.code}>{project.code}</span>
                        </label>
                      )
                    })}
                    {!matches.length && <div className="mg-empty">
                      {t('没有匹配的仓库。', 'No matching repositories.')}
                      <button type="button" className="text-button" onClick={() => { setQuery(''); searchRef.current?.focus() }}>
                        {t('清除搜索', 'Clear search')}
                      </button>
                    </div>}
                  </div>
                </div>
              ) : (
                <div className="mg-empty mg-roster__box">
                  <FolderGit2 size={19} aria-hidden="true" />{t('还没有注册仓库。', 'No repositories registered yet.')}
                </div>
              )}
              {attempted && !projectIds.length && <span role="alert" className="mg-error">{t('请至少选择一个仓库。', 'Select at least one repository.')}</span>}
            </div>
            <div className="new-mission__field">
              <label htmlFor={`${titleId}-exchange`}>{t('共享交换目录', 'Shared exchange directory')}</label>
              <div className="path-field-row">
                <input className="input mono" id={`${titleId}-exchange`} readOnly={locked} spellCheck={false}
                  value={locked ? space?.exchangeDir ?? '' : parentDir} onChange={e => setParentDir(e.target.value)}
                  placeholder={t('默认：数据目录 / spaces / 空间编号 / exchange', 'Default: data / spaces / space ID / exchange')} />
                {!locked && <button type="button" className="button button--secondary" onClick={() => setBrowsing(true)}>
                  <Folder size={15} />{t('选择父目录', 'Choose parent')}</button>}
              </div>
              <span className="field-hint">{locked ? t('已有任务，目录已固定。', 'Locked because this space has tasks.') :
                t('可留空，或在选定的父目录下自动创建「空间编号 / exchange」。', 'Optional. Matrix Agent creates space ID / exchange under the selected parent.')}
                {t('只交换资料，各项目仍在自己的 Git 工作区开发。', 'Only documents are shared. Each repo keeps its own Git worktree.')}</span>
            </div>
            <label className="new-mission__field">
              <span>{t('空间说明', 'Space brief')} <small className="field-hint">{t('可选', 'Optional')}</small></span>
              <textarea className="textarea" value={brief} onChange={(event) => setBrief(event.target.value)}
                placeholder={t('这些仓库共同负责什么？', 'What do these repositories work on together?')} rows={2} maxLength={600} />
            </label>
            <details className="mg-coordinator">
              <summary>{t('协调员设置', 'Coordinator settings')} · {engine}</summary>
              <span className="field-hint">{t('用于空间问答和新建托管任务，已有任务沿用原配置。', 'Used for space questions and new managed tasks. Existing tasks retain their settings.')}</span>
              <label className="mg-row"><input type="checkbox" checked={coordinator?.enabled ?? space?.coordinator?.enabled ?? true}
                onChange={event => setCoordinator({ ...coordinator, enabled: event.target.checked })} />{t('允许协调员托管', 'Allow coordinator management')}</label>
              <label className="new-mission__field">{t('协调员引擎', 'Coordinator engine')}
                <select className="input" value={engine} onChange={event => setCoordinator({ ...coordinator, harness: event.target.value as Harness, model: '', provider: '', reasoningEffort: '' })}>
                  <option>PI</option><option>DSH</option><option>OPENCODE</option>
                </select>
              </label>
              {engine === 'DSH' ? <span className="field-hint">{t('DSH 模型由本地配置指定。', 'DSH uses its local profile.')}</span>
                : <div className="mg-coordinator-fields">{(['provider', 'model', 'reasoningEffort'] as const).map(field => <label key={field} className="new-mission__field">
                  {field === 'model' ? t('模型', 'Model') : field === 'provider' ? t('提供方', 'Provider') : t('推理强度', 'Reasoning effort')}
                  <input className="input" maxLength={field === 'provider' ? 128 : field === 'model' ? 256 : 48} value={coordinator?.[field] ?? space?.coordinator?.[field] ?? ''}
                    placeholder={t('默认', 'Default')} onChange={event => setCoordinator({ ...coordinator, [field]: event.target.value.trim() })} />
                </label>)}</div>}
              <label className="new-mission__field">{t('协调员工作原则', 'Coordinator instructions')}
                <textarea className="textarea" rows={3} maxLength={4000} value={coordinator?.instructions ?? space?.coordinator?.instructions ?? ''}
                  placeholder={t('可选，留空沿用默认原则', 'Optional, leave blank for defaults')}
                  onChange={event => setCoordinator({ ...coordinator, instructions: event.target.value })} />
              </label>
            </details>
            {error && <div role="alert" className="inline-alert is-danger">{error[locale]}</div>}
          </fieldset>
          <footer className="new-mission__actions">
            <button type="button" className="button button--ghost" onClick={onClose} disabled={submitting}>{t('取消', 'Cancel')}</button>
            <button type="submit" className="button button--primary" disabled={submitting}>
              {submitting ? space ? t('正在保存…', 'Saving…') : t('正在创建…', 'Creating…')
                : space ? t('保存空间', 'Save space') : t('创建空间', 'Create space')}
            </button>
          </footer>
        </form>
      </section>
      <DirectoryPickerDialog open={browsing} initialPath={parentDir.trim() || undefined}
        onClose={() => setBrowsing(false)} onSelect={setParentDir} />
    </>
  )
}
