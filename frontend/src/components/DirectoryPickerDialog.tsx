import { ArrowUp, Check, ChevronRight, Folder, FolderGit2, HardDrive, Home, Search, X } from 'lucide-react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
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

export function DirectoryPickerDialog({ open, initialPath, onClose, onSelect }: DirectoryPickerDialogProps) {
  const { locale, t } = useLocale()
  const dialogRef = useDialog(open, onClose)
  const titleId = useId()
  const pathRef = useRef<HTMLInputElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const requestId = useRef(0)
  const [listing, setListing] = useState<DirectoryListing | null>(null)
  const [pathDraft, setPathDraft] = useState('')
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const navigate = useCallback(async (target?: string) => {
    const current = ++requestId.current
    setLoading(true)
    setError(null)
    try {
      const next = await listDirectories(target)
      if (current !== requestId.current) return
      setListing(next)
      setPathDraft(next.path)
      setQuery('')
    } catch (navigationError) {
      if (current === requestId.current) setError(apiErrorMessage(navigationError, locale))
    } finally {
      if (current === requestId.current) setLoading(false)
    }
  }, [locale])

  useEffect(() => {
    if (!open) return
    setListing(null)
    setQuery('')
    setPathDraft(initialPath?.trim() ?? '')
    void navigate(initialPath?.trim() || undefined)
    pathRef.current?.focus()
    return () => { requestId.current++ }
  }, [open, initialPath, navigate])

  const select = (path: string) => {
    onSelect(path)
    onClose()
  }
  const term = query.trim().toLowerCase()
  const entries = listing?.entries.filter((entry) => entry.name.toLowerCase().includes(term)) ?? []
  const pathChanged = pathDraft.trim() !== listing?.path

  return (
    <dialog ref={dialogRef} className="new-mission mg-dialog directory-picker" aria-labelledby={titleId}
      aria-modal="true" onKeyDown={(event) => event.stopPropagation()}>
      <button type="button" className="new-mission__backdrop" onClick={onClose} tabIndex={-1}
        aria-label={t('关闭目录选择器', 'Close directory picker')} />
      <section className="new-mission__panel directory-picker__panel">
        <header className="new-mission__header">
          <Folder size={19} aria-hidden="true" />
          <h2 id={titleId}>{t('选择本机目录', 'Choose a local folder')}</h2>
          <button type="button" className="icon-button" onClick={onClose} aria-label={t('关闭', 'Close')}>
            <X size={17} aria-hidden="true" />
          </button>
        </header>
        <div className="directory-picker__body">
          <form className="directory-picker__nav" onSubmit={(event) => {
            event.preventDefault()
            if (!loading && pathDraft.trim()) void navigate(pathDraft.trim())
          }}>
            <button type="button" className="icon-button" disabled={!listing?.parent || loading}
              onClick={() => listing?.parent && void navigate(listing.parent)}
              aria-label={t('上一级', 'Parent folder')} title={t('上一级', 'Parent folder')}>
              <ArrowUp size={16} aria-hidden="true" />
            </button>
            <button type="button" className="icon-button" disabled={loading}
              onClick={() => void navigate(listing?.home || undefined)}
              aria-label={t('用户主目录', 'Home folder')} title={t('用户主目录', 'Home folder')}>
              <Home size={16} aria-hidden="true" />
            </button>
            <input ref={pathRef} className="input mono" value={pathDraft} readOnly={loading}
              onChange={(event) => setPathDraft(event.target.value)} spellCheck={false}
              autoComplete="off" aria-label={t('目录路径', 'Directory path')} />
            <button type="submit" className="button button--secondary" disabled={loading || !pathDraft.trim()}>
              {t('前往', 'Go')}
            </button>
          </form>
          {listing && listing.roots.length > 0 && <div className="directory-picker__roots">
            {listing.roots.map((root) => (
              <button key={root.path} type="button" className={`directory-picker__root ${listing.path === root.path ? 'is-active' : ''}`}
                onClick={() => void navigate(root.path)} disabled={loading} title={root.path}
                aria-current={listing.path === root.path ? 'location' : undefined}>
                <HardDrive size={13} aria-hidden="true" /><span className="mono">{root.name}</span>
              </button>
            ))}
          </div>}
          {error && <div className="inline-alert is-danger" role="alert">{error}</div>}
          <div className="mg-roster__box">
            <div className="mg-search">
              <Search size={15} aria-hidden="true" />
              <input ref={searchRef} type="search" value={query} onChange={(event) => setQuery(event.target.value)}
                aria-label={t('筛选子目录', 'Filter folders')} placeholder={t('筛选当前目录下的文件夹', 'Filter folders here')} />
              <span className="mg-count" role="status">{loading ? t('读取中…', 'Loading…') : t(`${entries.length} 个目录`, `${entries.length} folders`)}</span>
            </div>
            <ul className="directory-picker__list" key={`${listing?.path}:${term}`} aria-busy={loading}>
              {!loading && listing && !entries.length && <li className="mg-empty">
                {query ? t('没有匹配的目录。', 'No matching folders.') : t('这个目录下没有子目录。', 'No subfolders.')}
                {query && <button type="button" className="text-button" onClick={() => { setQuery(''); searchRef.current?.focus() }}>
                  {t('清除搜索', 'Clear search')}
                </button>}
              </li>}
              {entries.map((entry) => (
                <li key={entry.path} className={entry.hidden ? 'is-hidden' : ''}>
                  <button type="button" className="directory-picker__entry" disabled={loading} title={entry.path}
                    onClick={() => { pathRef.current?.focus(); void navigate(entry.path) }}>
                    {entry.hasGit ? <FolderGit2 size={16} aria-hidden="true" /> : <Folder size={16} aria-hidden="true" />}
                    <span className="directory-picker__name">{entry.name}</span>
                    {entry.hasGit && <span className="pill pill--ok">Git</span>}
                    <ChevronRight className="mg-push" size={14} aria-hidden="true" />
                  </button>
                  <button type="button" className="text-button" disabled={loading} onClick={() => select(entry.path)}
                    aria-label={t(`选择 ${entry.name}`, `Select ${entry.name}`)}>
                    <Check size={13} aria-hidden="true" />{t('选择', 'Select')}
                  </button>
                </li>
              ))}
            </ul>
          </div>
          {listing?.truncated && <span className="field-hint">
            {t('只列出前 300 个子目录，其余请直接输入路径。', 'Only the first 300 folders are listed. Enter other paths directly.')}
          </span>}
        </div>
        <footer className="new-mission__actions directory-picker__actions">
          <span className="mono directory-picker__selection" title={listing?.path} aria-live="polite">
            {listing?.isGitRepo && <span className="pill pill--ok">Git</span>} {listing?.path ?? '—'}
          </span>
          <div className="directory-picker__action-buttons">
            <button type="button" className="button button--ghost" onClick={onClose}>{t('取消', 'Cancel')}</button>
            <button type="button" className="button button--primary" disabled={!listing || loading || pathChanged}
              onClick={() => listing && select(listing.path)}>
              {t('选择当前目录', 'Select this folder')}
            </button>
          </div>
        </footer>
      </section>
    </dialog>
  )
}
