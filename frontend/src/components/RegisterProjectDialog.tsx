import { ChevronRight, Folder, FolderGit2, RotateCcw, X } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type { RegisterProjectPayload } from '../api'
import { apiErrorMessage } from '../api'
import { useDialog } from '../hooks'
import { useLocale } from '../LocaleContext'
import type { Harness } from '../types'
import { DirectoryPickerDialog } from './DirectoryPickerDialog'

interface RegisterProjectDialogProps {
  open: boolean
  onClose: () => void
  onRegister: (payload: RegisterProjectPayload) => Promise<void>
}

// Registration and the space form are sibling dialogs. Only signal successful
// submissions, never infer them from unrelated project list refreshes.
export const repositoryRegistrations = new EventTarget()

const harnesses: Harness[] = ['DSH', 'OPENCODE', 'PI']
const harnessNames = { DSH: 'DeepSeek Harness', OPENCODE: 'OpenCode', PI: 'PI Agent' }

function isAbsoluteProjectPath(value: string) {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')
}

function suggestCode(name: string) {
  if (!name) return ''
  const code = name.normalize('NFKD').replace(/\p{M}/gu, '').toUpperCase()
    .replace(/[^A-Z0-9_-]+/g, '-').replace(/^[^A-Z0-9]+/, '')
    .slice(0, 32).replace(/[^A-Z0-9]+$/, '')
  if (code) return code.length > 1 ? code : `${code}-REPO`
  // Non-Latin folder names still need a stable, editable ASCII identifier.
  let hash = 0
  for (const char of name) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0
  return `REPO-${hash.toString(36).toUpperCase()}`
}

export function RegisterProjectDialog({ open, onClose, onRegister }: RegisterProjectDialogProps) {
  const { locale, t } = useLocale()
  const titleId = useId()
  const pathRef = useRef<HTMLInputElement>(null)
  const [path, setPath] = useState('')
  const [codeOverride, setCodeOverride] = useState<string | null>(null)
  const [nameOverride, setNameOverride] = useState<string | null>(null)
  const [worktreeRoot, setWorktreeRoot] = useState('')
  const [allowedHarnesses, setAllowedHarnesses] = useState<Harness[]>(harnesses)
  const [attempted, setAttempted] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [browseTarget, setBrowseTarget] = useState<'path' | 'worktreeRoot' | null>(null)
  const [error, setError] = useState<{ zh: string; en: string } | null>(null)
  const dialogRef = useDialog(open, () => { if (!submitting) onClose() })

  useEffect(() => {
    setBrowseTarget(null)
    if (!open) return
    setPath('')
    setNameOverride(null)
    setCodeOverride(null)
    setWorktreeRoot('')
    setAllowedHarnesses(harnesses)
    setAttempted(false)
    setSubmitting(false)
    setError(null)
    pathRef.current?.focus()
  }, [open])

  const cleanPath = path.trim()
  const folder = cleanPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
  const suggestedName = /^[A-Za-z]:$/.test(folder) ? '' : folder.replace(/\.git$/i, '').slice(0, 80)
  const name = nameOverride ?? suggestedName
  const code = codeOverride ?? suggestCode(suggestedName)
  const cleanCode = code.trim().toUpperCase()
  const invalidCode = !/^[A-Z0-9][A-Z0-9_-]{1,31}$/.test(cleanCode)
  const invalidPath = !isAbsoluteProjectPath(cleanPath)
  const invalidName = !name.trim()
  const invalidHarnesses = !allowedHarnesses.length
  const browsePath = browseTarget === 'worktreeRoot' ? worktreeRoot.trim() : cleanPath

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (submitting) return
    setAttempted(true)
    setError(null)
    if (invalidPath || invalidName || invalidCode || invalidHarnesses) {
      const field = invalidPath ? 'path' : invalidName ? 'name' : invalidCode ? 'code' : 'harness'
      event.currentTarget.querySelector<HTMLInputElement>(`[name="${field}"]`)?.focus()
      return
    }
    setSubmitting(true)
    try {
      await onRegister({
        code: cleanCode,
        name: name.trim(),
        path: cleanPath,
        allowedHarnesses,
        ...(worktreeRoot.trim() ? { worktreeRoot: worktreeRoot.trim() } : {}),
      })
      repositoryRegistrations.dispatchEvent(new CustomEvent('registered', { detail: cleanCode }))
    } catch (submitError) {
      setError({ zh: apiErrorMessage(submitError, 'zh'), en: apiErrorMessage(submitError, 'en') })
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <>
      <dialog ref={dialogRef} className="new-mission mg-dialog" aria-labelledby={titleId} aria-modal="true"
        onKeyDown={(event) => event.stopPropagation()}>
        <button type="button" className="new-mission__backdrop" tabIndex={-1} disabled={submitting}
          onClick={onClose} aria-label={t('关闭注册仓库对话框', 'Close repository registration dialog')} />
        <section className="new-mission__panel mg-register">
          <header className="new-mission__header">
            <FolderGit2 size={19} aria-hidden="true" />
            <h2 id={titleId}>{t('注册本机仓库', 'Register a repository')}</h2>
            <button type="button" className="icon-button" onClick={onClose} disabled={submitting} aria-label={t('关闭', 'Close')}>
              <X size={17} aria-hidden="true" />
            </button>
          </header>
          <form className="new-mission__form" onSubmit={handleSubmit} onChange={() => setError(null)} noValidate>
            <fieldset className="mg-fields" disabled={submitting}>
              <div className="new-mission__field">
                <label htmlFor={`${titleId}-path`}>{t('本机 Git 仓库路径', 'Local Git repository path')}</label>
                <div className="path-field-row">
                  <input className="input mono" name="path" id={`${titleId}-path`} ref={pathRef}
                    value={path} onChange={(event) => setPath(event.target.value)} required
                    placeholder={t('绝对路径，例如 C:\\work\\project', 'Absolute path, e.g. /work/project')}
                    autoComplete="off" spellCheck={false} aria-invalid={attempted && invalidPath}
                    aria-describedby={`${titleId}-path-hint`} />
                  <button type="button" className="button button--secondary path-field-row__browse" onClick={() => setBrowseTarget('path')}>
                    <Folder size={15} aria-hidden="true" />{t('浏览…', 'Browse…')}
                  </button>
                </div>
                <span id={`${titleId}-path-hint`} className={attempted && invalidPath ? 'mg-error' : 'field-hint'}>
                  {attempted && invalidPath
                    ? t('请输入绝对路径，例如 /work/project 或 C:\\work\\project。', 'Enter an absolute path, e.g. /work/project or C:\\work\\project.')
                    : t('使用现有仓库，不会复制或移动文件。', 'Uses an existing repository without copying or moving files.')}
                </span>
              </div>
              <div className="new-mission__field-grid mg-identity">
                <div className="new-mission__field">
                  <label htmlFor={`${titleId}-name`}>{t('显示名称', 'Display name')}</label>
                  <input className="input" id={`${titleId}-name`} name="name" value={name} required
                    placeholder={t('默认使用文件夹名', 'Folder name')} maxLength={80} autoComplete="off"
                    onChange={(event) => setNameOverride(event.target.value)} aria-invalid={attempted && invalidName}
                    aria-describedby={attempted && invalidName ? `${titleId}-name-error` : undefined} />
                  {attempted && invalidName && <span id={`${titleId}-name-error`} className="mg-error">{t('请填写显示名称。', 'Enter a display name.')}</span>}
                </div>
                <div className="new-mission__field">
                  <label htmlFor={`${titleId}-code`}>{t('仓库代码', 'Repository code')}</label>
                  <input className="input mono" name="code" id={`${titleId}-code`} value={code} required
                    onChange={(event) => setCodeOverride(event.target.value.toUpperCase())}
                    placeholder="AGENT" maxLength={32} autoComplete="off" spellCheck={false}
                    aria-invalid={attempted && invalidCode} aria-describedby={`${titleId}-code-hint`} />
                  <span id={`${titleId}-code-hint`} className={attempted && invalidCode ? 'mg-error' : 'field-hint'}>
                    {attempted && invalidCode
                      ? t('2–32 位，仅限 A–Z、0–9、- 和 _，以字母或数字开头。', 'Use 2–32 characters from A–Z, 0–9, - and _. Start with a letter or digit.')
                      : t('2–32 位，A–Z、0–9、- 或 _', '2–32 characters: A–Z, 0–9, - or _')}
                  </span>
                </div>
              </div>
              {(nameOverride !== null || codeOverride !== null) && (
                <button type="button" className="text-button mg-restore" onClick={() => {
                  setNameOverride(null)
                  setCodeOverride(null)
                  setError(null)
                }}>
                  <RotateCcw size={13} aria-hidden="true" />{t('从路径重新生成名称和代码', 'Restore name and code from path')}
                </button>
              )}
              <fieldset className="mg-group" aria-describedby={attempted && invalidHarnesses ? `${titleId}-engines` : undefined}>
                <legend>{t('允许的执行引擎', 'Allowed harnesses')}</legend>
                <div className="mg-presets">
                  <button type="button" className="text-button" onClick={() => setAllowedHarnesses(['PI'])}>{t('仅 PI', 'PI only')}</button>
                  <button type="button" className="text-button" onClick={() => setAllowedHarnesses(harnesses)}>{t('全部允许', 'Allow all')}</button>
                </div>
                <div className="mg-harnesses">
                  {harnesses.map((id) => (
                    <label className="mg-choice" key={id}>
                      <input name="harness" type="checkbox" checked={allowedHarnesses.includes(id)}
                        onChange={() => setAllowedHarnesses((current) => current.includes(id)
                          ? current.filter((item) => item !== id) : [...current, id])} />
                      {harnessNames[id]}
                    </label>
                  ))}
                </div>
                {attempted && invalidHarnesses && <span role="alert" id={`${titleId}-engines`} className="mg-error">{t('至少允许一个执行引擎。', 'Allow at least one harness.')}</span>}
              </fieldset>
              <details key={String(open)} className="mg-worktree">
                <summary><ChevronRight size={15} aria-hidden="true" />{t('隔离工作区根目录', 'Worktree root')}
                  <span className="field-hint">{worktreeRoot.trim() ? t('自定义', 'Custom') : t('平台默认', 'Platform default')}</span>
                </summary>
                <div className="path-field-row">
                  <input className="input mono" value={worktreeRoot} onChange={(event) => setWorktreeRoot(event.target.value)}
                    aria-label={t('隔离工作区根目录', 'Worktree root')} autoComplete="off" spellCheck={false}
                    placeholder={t('留空使用平台默认值', 'Leave blank for platform default')} />
                  <button type="button" className="button button--secondary path-field-row__browse" onClick={() => setBrowseTarget('worktreeRoot')}>
                    <Folder size={15} aria-hidden="true" />{t('浏览…', 'Browse…')}
                  </button>
                </div>
              </details>
              {error && <div role="alert" className="inline-alert is-danger">{error[locale]}</div>}
            </fieldset>
            <footer className="new-mission__actions">
              <button type="button" className="button button--ghost" onClick={onClose} disabled={submitting}>{t('取消', 'Cancel')}</button>
              <button type="submit" className="button button--primary" disabled={submitting}>
                {submitting ? t('正在校验仓库…', 'Validating…') : t('注册仓库', 'Register repository')}
              </button>
            </footer>
          </form>
        </section>
      </dialog>
      <DirectoryPickerDialog open={open && browseTarget !== null}
        initialPath={isAbsoluteProjectPath(browsePath) ? browsePath : undefined}
        onClose={() => setBrowseTarget(null)} onSelect={(selected) => {
          if (browseTarget === 'worktreeRoot') setWorktreeRoot(selected)
          else setPath(selected)
          setError(null)
        }} />
    </>
  )
}
