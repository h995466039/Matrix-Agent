import { Folder, FolderGit2, Plus, X } from 'lucide-react'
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

const harnesses: Array<{ id: Harness; label: string; detail: string; detailEn: string }> = [
  {
    id: 'DSH',
    label: 'DeepSeek Harness',
    detail: '结构化 JSONL 流式事件',
    detailEn: 'Structured JSONL streaming events',
  },
  {
    id: 'OPENCODE',
    label: 'OpenCode',
    detail: 'PTY 监督与本地服务',
    detailEn: 'PTY supervision and local API',
  },
  {
    id: 'PI',
    label: 'PI Agent',
    detail: '长任务与中途引导',
    detailEn: 'Long-running tasks with mid-run guidance',
  },
]

function isAbsoluteProjectPath(value: string) {
  return (
    value.startsWith('/') ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.startsWith('\\\\')
  )
}

export function RegisterProjectDialog({
  open,
  onClose,
  onRegister,
}: RegisterProjectDialogProps) {
  const { locale, t } = useLocale()
  const dialogRef = useDialog(open, onClose)
  const titleId = useId()
  const descriptionId = useId()
  const codeRef = useRef<HTMLInputElement>(null)
  const [code, setCode] = useState('')
  const [name, setName] = useState('')
  const [path, setPath] = useState('')
  const [worktreeRoot, setWorktreeRoot] = useState('')
  const [allowedHarnesses, setAllowedHarnesses] = useState<Harness[]>([
    'DSH',
    'OPENCODE',
    'PI',
  ])
  const [attempted, setAttempted] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [browseTarget, setBrowseTarget] = useState<'path' | 'worktreeRoot' | null>(null)
  const [error, setError] = useState<{ zh: string; en: string } | null>(null)

  useEffect(() => {
    if (!open) {
      setBrowseTarget(null)
      return
    }
    setCode('')
    setName('')
    setPath('')
    setWorktreeRoot('')
    setAllowedHarnesses(['DSH', 'OPENCODE', 'PI'])
    setAttempted(false)
    setSubmitting(false)
    setBrowseTarget(null)
    setError(null)
    const frame = window.requestAnimationFrame(() => codeRef.current?.focus())
    return () => window.cancelAnimationFrame(frame)
  }, [open])

  const cleanCode = code.trim().toUpperCase()
  const cleanName = name.trim()
  const cleanPath = path.trim()
  const invalidCode = !/^[A-Z0-9][A-Z0-9_-]{1,31}$/.test(cleanCode)
  const invalidName = cleanName.length === 0
  const invalidPath = !isAbsoluteProjectPath(cleanPath)
  const invalidHarnesses = allowedHarnesses.length === 0
  const isValid = !invalidCode && !invalidName && !invalidPath && !invalidHarnesses

  const toggleHarness = (harness: Harness) => {
    setAllowedHarnesses((current) =>
      current.includes(harness)
        ? current.filter((candidate) => candidate !== harness)
        : [...current, harness],
    )
  }

  const handleDirectorySelected = (selected: string) => {
    if (browseTarget === 'worktreeRoot') {
      setWorktreeRoot(selected)
      return
    }
    setPath(selected)
    const base =
      selected
        .replace(/[\\/]+$/, '')
        .split(/[\\/]/)
        .pop() ?? ''
    if (!name.trim() && base) setName(base.slice(0, 80))
    if (!code.trim() && base) {
      const derived = base
        .toUpperCase()
        .replace(/[^A-Z0-9_-]+/g, '-')
        .replace(/^[^A-Z0-9]+/, '')
        .replace(/[^A-Z0-9]+$/, '')
        .slice(0, 32)
      if (derived.length >= 2) setCode(derived)
    }
  }

  const browseCandidate =
    browseTarget === 'worktreeRoot' ? worktreeRoot.trim() : path.trim()
  const browseInitialPath =
    browseCandidate && isAbsoluteProjectPath(browseCandidate)
      ? browseCandidate
      : undefined

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setAttempted(true)
    if (!isValid || submitting) return

    setSubmitting(true)
    setError(null)
    try {
      await onRegister({
        code: cleanCode,
        name: cleanName,
        path: cleanPath,
        allowedHarnesses,
        ...(worktreeRoot.trim() ? { worktreeRoot: worktreeRoot.trim() } : {}),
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
    <>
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
        aria-label={t('关闭注册仓库对话框', 'Close repository registration dialog')}
        tabIndex={-1}
      />

      <section className="new-mission__panel">
        <header className="new-mission__header">
          <div>
            <span className="mono-label">{t('仓库接入', 'Repository intake')}</span>
            <h2 id={titleId}>{t('注册本机仓库', 'Register a repository')}</h2>
            <p id={descriptionId}>
              {t(
                '登记一个已存在的本机 Git 仓库，后端会校验路径、分支与写锁工作区。',
                'Register an existing local Git repository. The backend validates the path, branch, and worktree root.',
              )}
            </p>
          </div>
          <button
            type="button"
            className="icon-button"
            onClick={onClose}
            aria-label={t('关闭注册仓库对话框', 'Close repository registration dialog')}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </header>

        <form className="new-mission__form" onSubmit={handleSubmit} noValidate>
          <div className="new-mission__field-grid">
            <label className="new-mission__field" htmlFor={`${titleId}-code`}>
              <span>{t('仓库代码', 'Repository code')}</span>
              <input
                ref={codeRef}
                id={`${titleId}-code`}
                className="input mono"
                value={code}
                onChange={(event) => setCode(event.target.value.toUpperCase())}
                placeholder="RELAY"
                maxLength={32}
                autoComplete="off"
                aria-required="true"
                aria-invalid={attempted && invalidCode}
              />
              <span className="field-hint">
                {t(
                  '2–32 位大写字母、数字、下划线或连字符。',
                  '2–32 uppercase letters, digits, underscores, or hyphens.',
                )}
              </span>
            </label>

            <label className="new-mission__field" htmlFor={`${titleId}-name`}>
              <span>{t('显示名称', 'Display name')}</span>
              <input
                id={`${titleId}-name`}
                className="input"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={t('矩阵中继', 'Matrix Relay')}
                maxLength={80}
                autoComplete="off"
                aria-required="true"
                aria-invalid={attempted && invalidName}
              />
              <span className="field-hint">
                {t('控制平面内展示的仓库名称。', 'The repository name shown in the control plane.')}
              </span>
            </label>
          </div>

          <div className="new-mission__field">
            <label htmlFor={`${titleId}-path`}>
              {t('本机绝对路径', 'Local absolute path')}
            </label>
            <div className="path-field-row">
              <input
                id={`${titleId}-path`}
                className="input mono"
                value={path}
                onChange={(event) => setPath(event.target.value)}
                placeholder={t(
                  '例如 /Users/you/repo 或 C:\\work\\repo',
                  'e.g. /Users/you/repo or C:\\work\\repo',
                )}
                autoComplete="off"
                aria-required="true"
                aria-invalid={attempted && invalidPath}
              />
              <button
                type="button"
                className="button button--secondary button--sm path-field-row__browse"
                onClick={() => setBrowseTarget('path')}
              >
                <Folder size={14} aria-hidden="true" />
                {t('浏览…', 'Browse…')}
              </button>
            </div>
            <span className="field-hint">
              <FolderGit2 size={12} aria-hidden="true" />{' '}
              {t(
                '必须指向已初始化的 Git 仓库；不会复制或移动原仓库。',
                'Must point to an initialized Git repository; the original repository is not copied or moved.',
              )}
            </span>
          </div>

          <div className="new-mission__field">
            <label htmlFor={`${titleId}-worktree-root`}>
              {t('隔离工作区根目录（可选）', 'Isolated worktree root (optional)')}
            </label>
            <div className="path-field-row">
              <input
                id={`${titleId}-worktree-root`}
                className="input mono"
                value={worktreeRoot}
                onChange={(event) => setWorktreeRoot(event.target.value)}
                placeholder={t(
                  '留空则使用平台配置中的默认值',
                  'Leave blank to use the platform default',
                )}
                autoComplete="off"
              />
              <button
                type="button"
                className="button button--secondary button--sm path-field-row__browse"
                onClick={() => setBrowseTarget('worktreeRoot')}
              >
                <Folder size={14} aria-hidden="true" />
                {t('浏览…', 'Browse…')}
              </button>
            </div>
          </div>

          <fieldset className="new-mission__projects">
            <legend>{t('允许的执行引擎', 'Allowed harnesses')}</legend>
            <p className="field-hint">
              {t(
                '至少选择一个。派发运行时只能路由到此处允许的引擎。',
                'Select at least one. Runs can only be routed to the harnesses allowed here.',
              )}
            </p>
            <div className="new-mission__project-grid">
              {harnesses.map((harness) => {
                const selected = allowedHarnesses.includes(harness.id)
                return (
                  <label
                    className={`new-mission__project ${selected ? 'is-selected' : ''}`}
                    key={harness.id}
                  >
                    <input
                      type="checkbox"
                      checked={selected}
                      onChange={() => toggleHarness(harness.id)}
                    />
                    <span className="project-code">{harness.id}</span>
                    <span className="new-mission__project-copy">
                      <strong>{harness.label}</strong>
                      <span className="mono">
                        {locale === 'zh' ? harness.detail : harness.detailEn}
                      </span>
                    </span>
                    <span className="new-mission__project-check" aria-hidden="true">
                      {selected ? '✓' : ''}
                    </span>
                  </label>
                )
              })}
            </div>
          </fieldset>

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
                {invalidCode ? (
                  <li>
                    {t(
                      '仓库代码需为 2–32 位大写字母、数字、下划线或连字符。',
                      'Repository code must be 2–32 uppercase letters, digits, underscores, or hyphens.',
                    )}
                  </li>
                ) : null}
                {invalidName ? <li>{t('请填写显示名称。', 'Enter a display name.')}</li> : null}
                {invalidPath ? (
                  <li>
                    {t(
                      '请填写本机绝对路径（macOS/Linux 以 / 开头，Windows 如 C:\\repo）。',
                      'Enter an absolute local path (/ on macOS/Linux, or C:\\repo on Windows).',
                    )}
                  </li>
                ) : null}
                {invalidHarnesses ? (
                  <li>{t('至少允许一个执行引擎。', 'Allow at least one harness.')}</li>
                ) : null}
              </ul>
            ) : (
              <span>
                {isValid
                  ? t(
                      '路径与路由校验通过，可以注册仓库。',
                      'Path and routing checks passed. Ready to register.',
                    )
                  : t(
                      '填写仓库代码、名称、绝对路径并选择至少一个执行引擎。',
                      'Enter a code, name, absolute path, and at least one harness.',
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
              <Plus size={15} aria-hidden="true" />
              {submitting
                ? t('正在校验仓库…', 'Validating repository…')
                : t('注册仓库', 'Register repository')}
            </button>
          </footer>
        </form>
      </section>
      </dialog>
      <DirectoryPickerDialog
        open={browseTarget !== null}
        initialPath={browseInitialPath || undefined}
        onClose={() => setBrowseTarget(null)}
        onSelect={handleDirectorySelected}
      />
    </>
  )
}
