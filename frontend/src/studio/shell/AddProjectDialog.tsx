import { useEffect, useRef, useState, type FormEvent, type MouseEvent } from 'react'
import { FolderPlus, Loader2, X } from 'lucide-react'
import { registerProject } from '../../api'
import { useStudioActions } from '../store'
import { errorText } from '../types'

interface AddProjectDialogProps {
  onClose: () => void
}

/**
 * Real project registration dialog opened from the project switcher / sidebar.
 * Matches the prototype's "add project" entry without faking a successful row.
 */
export default function AddProjectDialog({ onClose }: AddProjectDialogProps) {
  const actions = useStudioActions()
  const dialogRef = useRef<HTMLDialogElement | null>(null)
  const codeRef = useRef<HTMLInputElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const [code, setCode] = useState('')
  const [name, setName] = useState('')
  const [path, setPath] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const onCancel = (event: Event) => {
      event.preventDefault()
      onCloseRef.current()
    }
    dialog.addEventListener('cancel', onCancel)
    if (!dialog.open) {
      try {
        dialog.showModal()
      } catch {
        dialog.setAttribute('open', '')
      }
    }
    const frame = window.requestAnimationFrame(() => {
      codeRef.current?.focus({ preventScroll: true })
    })
    return () => {
      window.cancelAnimationFrame(frame)
      dialog.removeEventListener('cancel', onCancel)
      if (dialog.open) dialog.close()
    }
  }, [])

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy) return
    const nextCode = code.trim().toUpperCase()
    const nextName = name.trim() || nextCode
    const nextPath = path.trim()
    if (!/^[A-Z0-9][A-Z0-9_-]{1,31}$/.test(nextCode)) {
      setError('仓库 code 仅允许 2-32 位字母、数字、下划线或连字符。')
      codeRef.current?.focus()
      return
    }
    if (!nextPath) {
      setError('请填写本机 Git 仓库路径。')
      return
    }
    setBusy(true)
    setError('')
    try {
      const project = await registerProject({
        code: nextCode,
        name: nextName,
        path: nextPath,
        allowedHarnesses: ['PI', 'DSH', 'OPENCODE'],
      })
      await actions.refreshProjects()
      actions.showToast('项目已添加', `${project.name || project.code} · ${project.code}`, 'ok')
      onClose()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  const onDialogClick = (event: MouseEvent<HTMLDialogElement>) => {
    if (event.target === event.currentTarget) onClose()
  }

  return (
    <dialog
      id="panel"
      ref={dialogRef}
      className="project-create"
      aria-labelledby="panel-title"
      onClick={onDialogClick}
    >
      <header className="modal-head">
        <h2 id="panel-title">
          <FolderPlus size={18} aria-hidden="true" />
          添加项目
        </h2>
        <button type="button" className="icon" title="关闭 · Esc" aria-label="关闭添加项目" onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      <form className="studio-project-create" onSubmit={(event) => void submit(event)} autoComplete="off">
        <div className="modal-body">
          <p className="studio-project-create__hint">
            注册本机已有的 Git 仓库。服务端会校验路径、读取当前分支并分配项目 ID。
          </p>
          <label className="cat-field">
            <span>仓库 code</span>
            <input
              ref={codeRef}
              name="projectCode"
              value={code}
              maxLength={32}
              required
              placeholder="例如 ORDERS"
              onChange={(event) => setCode(event.target.value.toUpperCase())}
            />
          </label>
          <label className="cat-field">
            <span>显示名称</span>
            <input
              name="projectName"
              value={name}
              maxLength={80}
              placeholder="例如 交易服务（留空则使用 code）"
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className="cat-field">
            <span>仓库路径</span>
            <input
              name="projectPath"
              value={path}
              required
              placeholder="例如 D:\Work\orders 或 /Users/me/orders"
              onChange={(event) => setPath(event.target.value)}
            />
          </label>
          {error ? (
            <p className="cat-notice warn" role="alert">
              {error}
            </p>
          ) : null}
        </div>
        <footer className="modal-actions">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="submit" className="btn primary" disabled={busy || !code.trim() || !path.trim()}>
            {busy ? <Loader2 size={14} className="studio-spin" aria-hidden="true" /> : <FolderPlus size={14} aria-hidden="true" />}
            {busy ? '正在添加…' : '添加项目'}
          </button>
        </footer>
      </form>
    </dialog>
  )
}
