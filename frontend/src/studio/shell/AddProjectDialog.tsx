import { useLayoutEffect, useRef, useState, type FormEvent, type MouseEvent } from 'react'
import { FolderPlus, Loader2, X } from 'lucide-react'
import { ApiClientError, registerProject } from '../../api'
import { useStudioActions } from '../store'
import { errorText } from '../types'

interface AddProjectDialogProps {
  onClose: () => void
  onRegistered?: (projectId: string) => void
}

/**
 * Real project registration dialog opened from the project switcher / sidebar.
 * Matches the prototype's "add project" entry without faking a successful row.
 */
export default function AddProjectDialog({ onClose, onRegistered }: AddProjectDialogProps) {
  const actions = useStudioActions()
  const dialogRef = useRef<HTMLDialogElement | null>(null)
  const codeRef = useRef<HTMLInputElement | null>(null)
  const pathRef = useRef<HTMLInputElement | null>(null)
  const [code, setCode] = useState('')
  const [name, setName] = useState('')
  const [path, setPath] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ field: 'code' | 'path' | 'form'; message: string } | null>(null)

  useLayoutEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const opener = document.activeElement
    if (!dialog.open) {
      try {
        dialog.showModal()
      } catch {
        dialog.setAttribute('open', '')
      }
    }
    codeRef.current?.focus({ preventScroll: true })
    return () => {
      if (dialog.open) dialog.close()
      if (document.activeElement === document.body) {
        const trigger = opener instanceof HTMLButtonElement && opener.isConnected && opener.getClientRects().length
          ? opener
          : document.querySelector<HTMLElement>('#bar .title-project')
        trigger?.focus({ preventScroll: true })
      }
    }
  }, [])

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy) return
    const nextCode = code.trim().toUpperCase()
    const nextName = name.trim() || nextCode
    const nextPath = path.trim()
    if (!/^[A-Z0-9][A-Z0-9_-]{1,31}$/.test(nextCode)) {
      setError({ field: 'code', message: '请输入 2–32 位代号，以字母或数字开头，可用下划线和连字符。' })
      codeRef.current?.focus()
      return
    }
    if (!nextPath) {
      setError({ field: 'path', message: '请填写本机 Git 仓库路径。' })
      pathRef.current?.focus()
      return
    }
    setBusy(true)
    setError(null)
    try {
      const project = await registerProject({
        code: nextCode,
        name: nextName,
        path: nextPath,
        allowedHarnesses: ['PI', 'DSH', 'OPENCODE'],
      })
      await actions.refreshProjects(project)
      actions.showToast('项目已添加', `${project.name || project.code} · ${project.code}`, 'ok')
      onClose()
      onRegistered?.(project.id)
    } catch (cause) {
      const details = cause instanceof ApiClientError ? cause.details : null
      if (details && typeof details === 'object' && 'code' in details) {
        const duplicate = cause instanceof ApiClientError && cause.code === 'RESOURCE_IN_USE'
        setError({ field: 'code', message: duplicate ? `代号 ${nextCode} 已被使用，请换一个代号。` : errorText(cause) })
        codeRef.current?.focus()
      } else if (details && typeof details === 'object' && 'path' in details) {
        setError({ field: 'path', message: errorText(cause) })
        pathRef.current?.focus()
      } else {
        setError({ field: 'form', message: errorText(cause) })
      }
    } finally {
      setBusy(false)
    }
  }

  const onDialogClick = (event: MouseEvent<HTMLDialogElement>) => {
    if (!busy && event.target === event.currentTarget) onClose()
  }

  return (
    <dialog
      id="panel"
      ref={dialogRef}
      className="project-create"
      aria-labelledby="panel-title"
      onClick={onDialogClick}
      onCancel={(event) => {
        event.preventDefault()
        if (!busy) onClose()
      }}
    >
      <header className="modal-head">
        <h2 id="panel-title">
          <FolderPlus size={18} aria-hidden="true" />
          添加项目
        </h2>
        <button type="button" className="icon" title="关闭 · Esc" aria-label="关闭添加项目" disabled={busy} onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      <form className="studio-project-create" onSubmit={(event) => void submit(event)} autoComplete="off">
        <div className="modal-body">
          <p className="studio-project-create__hint">
            填写本机 Git 仓库的路径，添加后即可在会话中选择此项目。
          </p>
          <label className="cat-field">
            <span>项目代号</span>
            <input
              ref={codeRef}
              readOnly={busy}
              name="projectCode"
              aria-describedby="studio-project-code-hint"
              aria-invalid={error?.field === 'code'}
              value={code}
              maxLength={32}
              required
              placeholder="例如 ORDERS"
              onChange={(event) => {
                setCode(event.target.value.toUpperCase())
                if (error?.field === 'code') setError(null)
              }}
            />
            <small id="studio-project-code-hint" role={error?.field === 'code' ? 'alert' : undefined}>
              {error?.field === 'code' ? error.message : '2–32 位，以字母或数字开头，可含 _ 和 -'}
            </small>
          </label>
          <label className="cat-field">
            <span>显示名称</span>
            <input
              name="projectName"
              readOnly={busy}
              value={name}
              maxLength={80}
              placeholder="选填，默认使用项目代号"
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className="cat-field">
            <span>仓库路径</span>
            <input
              name="projectPath"
              aria-invalid={error?.field === 'path'}
              aria-describedby={error?.field === 'path' ? 'studio-project-path-error' : undefined}
              ref={pathRef}
              readOnly={busy}
              value={path}
              required
              placeholder="例如 D:\Work\orders 或 /Users/me/orders"
              onChange={(event) => {
                setPath(event.target.value)
                if (error?.field === 'path') setError(null)
              }}
            />
            {error?.field === 'path' ? <small id="studio-project-path-error" role="alert">{error.message}</small> : null}
          </label>
          {error?.field === 'form' ? (
            <p className="cat-notice warn" role="alert">
              {error.message}
            </p>
          ) : null}
        </div>
        <footer className="modal-actions">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="submit" className="btn primary" aria-live="polite" disabled={busy || !code.trim() || !path.trim()}>
            {busy ? <Loader2 size={14} className="studio-spin" aria-hidden="true" /> : <FolderPlus size={14} aria-hidden="true" />}
            {busy ? '正在添加…' : '添加项目'}
          </button>
        </footer>
      </form>
    </dialog>
  )
}
