import { useEffect, useRef, type MouseEvent as ReactMouseEvent } from 'react'
import { PenLine, TriangleAlert } from 'lucide-react'
import { useStudioStore } from '../store'
import type { ActiveTaskSummary } from './desktopActivity'

interface CloseConfirmDialogProps {
  tasks: ActiveTaskSummary
  onCancel: () => void
  onConfirm: () => void
}

const MAX_LISTED_TASKS = 5

/**
 * Studio-style confirmation shown when the desktop window is asked to close
 * while tasks are still running or editor files have unsaved changes.
 */
export default function CloseConfirmDialog({
  tasks,
  onCancel,
  onConfirm,
}: CloseConfirmDialogProps) {
  const store = useStudioStore()
  const files = store.unsavedEditorFiles()
  const dialogRef = useRef<HTMLDialogElement | null>(null)
  const cancelRef = useRef<HTMLButtonElement | null>(null)
  const onCancelRef = useRef(onCancel)
  onCancelRef.current = onCancel

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const onDialogCancel = (event: Event) => {
      event.preventDefault()
      onCancelRef.current()
    }
    dialog.addEventListener('cancel', onDialogCancel)
    if (!dialog.open) {
      try {
        dialog.showModal()
      } catch {
        dialog.setAttribute('open', '')
      }
    }
    window.requestAnimationFrame(() => {
      cancelRef.current?.focus({ preventScroll: true })
    })
    return () => {
      dialog.removeEventListener('cancel', onDialogCancel)
      if (dialog.open) dialog.close()
    }
  }, [])

  const onBackdropClick = (event: ReactMouseEvent<HTMLDialogElement>) => {
    if (event.target === event.currentTarget) onCancelRef.current()
  }

  const unsaved = files.length > 0
  const hasTasks = tasks.count > 0
  const shown = hasTasks ? tasks.items.slice(0, MAX_LISTED_TASKS) : []
  const hiddenCount = Math.max(0, tasks.count - shown.length)
  const heading = unsaved ? '确认关闭窗口？' : '仍有任务正在运行'

  return (
    <dialog
      ref={dialogRef}
      id="studio-close-confirm"
      className="studio-close-confirm"
      aria-labelledby="studio-close-confirm-title"
      aria-describedby="studio-close-confirm-desc"
      onClick={onBackdropClick}
    >
      <header className="modal-head">
        <h2 id="studio-close-confirm-title">
          <TriangleAlert size={17} aria-hidden="true" />
          {heading}
        </h2>
      </header>
      <div className="modal-body">
        <p id="studio-close-confirm-desc">
          {unsaved ? (
            <>
              还有 {files.length} 个文件尚未保存，退出后将丢失这些更改。
              {hasTasks ? ' ' : null}
            </>
          ) : null}
          {hasTasks ? (
            <>关闭窗口会中断当前 {tasks.count} 项任务，之后可能需要手动恢复或重试。</>
          ) : null}
        </p>
        {unsaved || shown.length > 0 ? (
          <ul className="studio-close-confirm__list">
            {files.map(({ key, buffer, path, detail }) => (
              <li key={key} className="studio-close-confirm__file">
                <button
                  type="button"
                  title={path + ' · ' + detail}
                  onClick={() => {
                    onCancel()
                    store.revealEditorFile(buffer, path)
                  }}
                >
                  <PenLine size={15} aria-hidden="true" />
                  <span>
                    <strong>{path}</strong>
                    <span>{detail}</span>
                  </span>
                  <span>继续编辑</span>
                </button>
              </li>
            ))}
            {shown.map((item) => (
              <li key={item.id}>
                <strong>{item.label}</strong>
                <span>{item.title}</span>
              </li>
            ))}
            {hiddenCount > 0 ? <li className="studio-close-confirm__more">另有 {hiddenCount} 项任务</li> : null}
          </ul>
        ) : null}
      </div>
      <footer className="modal-actions">
        <button ref={cancelRef} type="button" className="btn" onClick={onCancel}>
          取消
        </button>
        <button type="button" className="btn studio-close-confirm__quit" onClick={onConfirm}>
          {unsaved ? '放弃更改并退出' : '仍然退出'}
        </button>
      </footer>
    </dialog>
  )
}
