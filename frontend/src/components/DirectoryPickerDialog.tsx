import {
  ArrowUp,
  Check,
  Folder,
  FolderGit2,
  HardDrive,
  Home,
  X,
} from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { apiErrorMessage, listDirectories } from '../api'
import type { DirectoryListing } from '../api'
import { useDialog } from '../hooks'
import { useLocale } from '../LocaleContext'

interface DirectoryPickerDialogProps {
  open: boolean
  initialPath?: string
  onClose: () => void
  onSelect: (path: string) => void
}

export function DirectoryPickerDialog({
  open,
  initialPath,
  onClose,
  onSelect,
}: DirectoryPickerDialogProps) {
  const { locale, t } = useLocale()
  const dialogRef = useDialog(open, onClose)
  const titleId = useId()
  const descriptionId = useId()
  const pathInputRef = useRef<HTMLInputElement>(null)
  const requestId = useRef(0)
  const [listing, setListing] = useState<DirectoryListing | null>(null)
  const [pathDraft, setPathDraft] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const navigate = async (target?: string) => {
    const currentRequest = ++requestId.current
    setLoading(true)
    setError(null)
    try {
      const next = await listDirectories(target)
      if (currentRequest !== requestId.current) return
      setListing(next)
      setPathDraft(next.path)
    } catch (navigationError) {
      if (currentRequest !== requestId.current) return
      setError(apiErrorMessage(navigationError, locale))
    } finally {
      if (currentRequest === requestId.current) setLoading(false)
    }
  }

  useEffect(() => {
    if (!open) return
    setListing(null)
    setError(null)
    setPathDraft(initialPath?.trim() ?? '')
    void navigate(initialPath?.trim() || undefined)
    const frame = window.requestAnimationFrame(() => pathInputRef.current?.focus())
    return () => window.cancelAnimationFrame(frame)
    // Only re-run when the dialog opens or the caller supplies a new starting
    // point; `navigate` intentionally stays outside the dependency list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialPath])

  const submitPath = () => {
    const target = pathDraft.trim()
    if (target) void navigate(target)
  }

  return (
    <dialog
      ref={dialogRef}
      className="new-mission directory-picker"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      aria-modal="true"
    >
      <button
        type="button"
        className="new-mission__backdrop"
        onClick={onClose}
        aria-label={t('关闭目录选择器', 'Close directory picker')}
        tabIndex={-1}
      />
      <section className="new-mission__panel directory-picker__panel">
        <header className="new-mission__header">
          <div>
            <span className="mono-label">{t('本机目录', 'Local filesystem')}</span>
            <h2 id={titleId}>{t('选择仓库目录', 'Choose a repository folder')}</h2>
            <p id={descriptionId}>
              {t(
                '浏览本机目录并选择已存在的 Git 仓库；不会读取文件内容。',
                'Browse local folders and pick an existing Git repository; file contents are not read.',
              )}
            </p>
          </div>
          <button
            type="button"
            className="icon-button"
            onClick={onClose}
            aria-label={t('关闭目录选择器', 'Close directory picker')}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </header>

        <div className="directory-picker__body">
          <div className="directory-picker__nav">
            <button
              type="button"
              className="icon-button"
              disabled={!listing?.parent || loading}
              onClick={() => listing?.parent && void navigate(listing.parent)}
              aria-label={t('上一级', 'Parent folder')}
              title={t('上一级', 'Parent folder')}
            >
              <ArrowUp size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-button"
              disabled={!listing?.home || loading}
              onClick={() => listing?.home && void navigate(listing.home)}
              aria-label={t('用户主目录', 'Home folder')}
              title={t('用户主目录', 'Home folder')}
            >
              <Home size={16} aria-hidden="true" />
            </button>
            <div className="directory-picker__path">
              <input
                ref={pathInputRef}
                className="input mono"
                value={pathDraft}
                onChange={(event) => setPathDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter') return
                  event.preventDefault()
                  submitPath()
                }}
                spellCheck={false}
                autoComplete="off"
                aria-label={t('目录路径', 'Directory path')}
              />
              <button
                type="button"
                className="button button--secondary button--sm"
                onClick={submitPath}
                disabled={loading || !pathDraft.trim()}
              >
                {t('前往', 'Go')}
              </button>
            </div>
          </div>

          <div className="directory-picker__roots">
            {listing?.roots.map((root) => (
              <button
                key={root.path}
                type="button"
                className={`directory-picker__root ${
                  listing.path === root.path ? 'is-active' : ''
                }`}
                onClick={() => void navigate(root.path)}
                disabled={loading}
              >
                <HardDrive size={12} aria-hidden="true" />
                <span className="mono">{root.name}</span>
              </button>
            ))}
          </div>

          {error ? (
            <div className="inline-alert is-danger" role="alert">
              <span>{error}</span>
            </div>
          ) : null}

          <ul className="directory-picker__list" aria-busy={loading}>
            {loading && !listing ? (
              <li className="directory-picker__empty">
                {t('正在读取目录…', 'Reading directories…')}
              </li>
            ) : null}
            {!loading && listing?.entries.length === 0 ? (
              <li className="directory-picker__empty">
                {t('这个目录下没有子目录。', 'This folder has no subfolders.')}
              </li>
            ) : null}
            {listing?.entries.map((entry) => (
              <li key={entry.path} className={entry.hidden ? 'is-hidden' : ''}>
                <button
                  type="button"
                  className="directory-picker__entry"
                  onClick={() => void navigate(entry.path)}
                  disabled={loading}
                  title={entry.path}
                >
                  {entry.hasGit ? (
                    <FolderGit2 size={16} aria-hidden="true" />
                  ) : (
                    <Folder size={16} aria-hidden="true" />
                  )}
                  <span className="directory-picker__name">{entry.name}</span>
                  {entry.hasGit ? (
                    <span className="pill pill--ok">Git</span>
                  ) : null}
                </button>
                <button
                  type="button"
                  className="text-button"
                  disabled={loading}
                  onClick={() => {
                    onSelect(entry.path)
                    onClose()
                  }}
                >
                  <Check size={12} aria-hidden="true" />
                  {t('选择', 'Select')}
                </button>
              </li>
            ))}
          </ul>

          {listing?.truncated ? (
            <p className="field-hint">
              {t(
                '目录过多，仅显示前 300 个子目录；可手动输入路径。',
                'Too many folders; only the first 300 are shown. Enter a path manually to go deeper.',
              )}
            </p>
          ) : null}
        </div>

        <footer className="new-mission__actions directory-picker__actions">
          <span className="mono directory-picker__selection" title={listing?.path}>
            {listing?.isGitRepo
              ? t('当前目录是一个 Git 仓库：', 'Current folder is a Git repository: ')
              : t('当前目录：', 'Current folder: ')}
            {listing?.path ?? '—'}
          </span>
          <div className="directory-picker__action-buttons">
            <button type="button" className="button button--ghost" onClick={onClose}>
              {t('取消', 'Cancel')}
            </button>
            <button
              type="button"
              className="button button--primary"
              disabled={!listing || loading}
              onClick={() => {
                if (!listing) return
                onSelect(listing.path)
                onClose()
              }}
            >
              <Check size={15} aria-hidden="true" />
              {t('选择当前目录', 'Select this folder')}
            </button>
          </div>
        </footer>
      </section>
    </dialog>
  )
}
