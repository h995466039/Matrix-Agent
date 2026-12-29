import {
  useEffect,
  useId,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import {
  AlertTriangle,
  Check,
  Download,
  PencilLine,
  RefreshCw,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react'
import { useAttachmentImage } from './AttachmentImage'
import {
  buildAnnotationNotes,
  clampAnnotationBox,
  fitImageSize,
  mapClientPointToImage,
  normalizeBox,
  type ImageAnnotationMark,
  type ImagePoint,
} from './imageAnnotation'
import { renderAnnotatedImageFile } from './renderAnnotatedImage'

export interface ImageViewerSource {
  key: string
  filename: string
  /** Server attachment id for authenticated content fetch (sent or uploaded). */
  attachmentId?: string | null
  /** Pending draft attachment local preview id (composer only). */
  localPreviewId?: string | null
}

export interface ImageAnnotationCommit {
  file: File
  filename: string
  sourceFilename: string
  /** Formatted notes block, or '' when no notes were entered. */
  notes: string
  markCount: number
}

export interface ImageViewerDialogProps {
  source: ImageViewerSource
  onClose: () => void
  onAddToDraft?: (commit: ImageAnnotationCommit) => void | Promise<void>
}

const DRAG_START_PX = 5
let markIdSeq = 0

function nextMarkId(): string {
  markIdSeq += 1
  return `mark-${Date.now().toString(36)}-${markIdSeq}`
}

interface PointerSession {
  pointerId: number
  startClientX: number
  startClientY: number
  start: ImagePoint
  moved: boolean
}

function onBackdrop(event: ReactPointerEvent<HTMLDialogElement>) {
  if (event.target !== event.currentTarget || event.button !== 0) return false
  const rect = event.currentTarget.getBoundingClientRect()
  return event.clientX < rect.left || event.clientX > rect.right ||
    event.clientY < rect.top || event.clientY > rect.bottom
}

export default function ImageViewerDialog({
  source,
  onClose,
  onAddToDraft,
}: ImageViewerDialogProps) {
  const titleId = useId()
  const dialogRef = useRef<HTMLDialogElement | null>(null)
  const closeButtonRef = useRef<HTMLButtonElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const overlayRef = useRef<HTMLDivElement | null>(null)
  const pointerRef = useRef<PointerSession | null>(null)
  const backdropPointerRef = useRef<number | null>(null)
  const closingRef = useRef(false)
  const closeRequestRef = useRef<() => void>(() => {})
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const onAddToDraftRef = useRef(onAddToDraft)
  onAddToDraftRef.current = onAddToDraft
  const sourceRef = useRef(source)
  sourceRef.current = source

  const image = useAttachmentImage({
    attachmentId: source.attachmentId,
    localPreviewId: source.localPreviewId,
  })

  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null)
  const [stageSize, setStageSize] = useState<{ width: number; height: number } | null>(null)
  const [decodeError, setDecodeError] = useState(false)
  const [annotating, setAnnotating] = useState(false)
  const [marks, setMarks] = useState<ImageAnnotationMark[]>([])
  const [draftBox, setDraftBox] = useState<{
    x: number
    y: number
    width: number
    height: number
  } | null>(null)
  const [busy, setBusy] = useState(false)
  const [confirmClose, setConfirmClose] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    setNatural(null)
    setDecodeError(false)
    setAnnotating(false)
    setMarks([])
    setDraftBox(null)
    setBusy(false)
    setConfirmClose(false)
    setError('')
    pointerRef.current = null
    closingRef.current = false
  }, [source.key])

  useEffect(() => {
    setNatural(null)
    setDecodeError(false)
    setDraftBox(null)
    pointerRef.current = null
  }, [image.url])

  // Modal lifecycle: use native showModal for focus trapping, restore focus
  // after closing, and treat Escape as a request to close.
  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    const handleCancel = (event: Event) => {
      event.preventDefault()
      closeRequestRef.current()
    }
    dialog.addEventListener('cancel', handleCancel)
    if (!dialog.open) {
      try {
        dialog.showModal()
      } catch {
        dialog.setAttribute('open', '')
      }
    }
    const frame = window.requestAnimationFrame(() => {
      closeButtonRef.current?.focus({ preventScroll: true })
    })
    return () => {
      window.cancelAnimationFrame(frame)
      dialog.removeEventListener('cancel', handleCancel)
      if (dialog.open) {
        try {
          dialog.close()
        } catch {
          dialog.removeAttribute('open')
        }
      }
      if (previousFocus && previousFocus.isConnected) {
        window.requestAnimationFrame(() => {
          if (previousFocus.isConnected) previousFocus.focus({ preventScroll: true })
        })
      }
    }
  }, [])

  // Fit the displayed image inside the stage and re-fit on resize/rescale.
  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const measure = () => {
      const rect = stage.getBoundingClientRect()
      const style = window.getComputedStyle(stage)
      const padX =
        (Number.parseFloat(style.paddingLeft) || 0) +
        (Number.parseFloat(style.paddingRight) || 0)
      const padY =
        (Number.parseFloat(style.paddingTop) || 0) +
        (Number.parseFloat(style.paddingBottom) || 0)
      const width = Math.max(1, Math.round(rect.width - padX))
      const height = Math.max(1, Math.round(rect.height - padY))
      setStageSize((current) =>
        current && current.width === width && current.height === height
          ? current
          : { width, height },
      )
    }
    measure()
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(measure)
      observer.observe(stage)
      return () => observer.disconnect()
    }
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [])

  const showImage = Boolean(image.url) && !decodeError
  const showLoading = !showImage && image.loading
  const canAnnotate = Boolean(onAddToDraft && showImage && natural)
  const displaySize =
    showImage && natural && stageSize
      ? fitImageSize(natural.width, natural.height, stageSize.width, stageSize.height)
      : null

  const addMark = (mark: ImageAnnotationMark) => {
    setMarks((current) => [...current, mark])
    setError('')
  }

  const removeMark = (id: string) => {
    if (busy) return
    setMarks((current) => current.filter((mark) => mark.id !== id))
  }

  const updateMarkNote = (id: string, note: string) => {
    setMarks((current) =>
      current.map((mark) => (mark.id === id ? { ...mark, note } : mark)),
    )
  }

  const undoLastMark = () => {
    if (busy) return
    setMarks((current) => current.slice(0, -1))
  }

  const clearMarks = () => {
    if (busy) return
    setMarks([])
    setError('')
  }

  const startAnnotating = () => {
    if (!canAnnotate || busy) return
    setAnnotating(true)
    setError('')
    window.requestAnimationFrame(() => {
      overlayRef.current?.focus({ preventScroll: true })
    })
  }

  const mapEventPoint = (event: ReactPointerEvent<HTMLDivElement>): ImagePoint | null => {
    if (!natural) return null
    return mapClientPointToImage(
      event.clientX,
      event.clientY,
      event.currentTarget.getBoundingClientRect(),
      natural.width,
      natural.height,
    )
  }

  const handleOverlayPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (busy || !natural) return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    const point = mapEventPoint(event)
    if (!point) return
    event.preventDefault()
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // Pointer capture may be unavailable; dragging inside the image still works.
    }
    pointerRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      start: point,
      moved: false,
    }
    setDraftBox(null)
  }

  const handleOverlayPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pending = pointerRef.current
    if (!pending || pending.pointerId !== event.pointerId || !natural) return
    const point = mapEventPoint(event)
    if (!point) return
    const distance = Math.hypot(
      event.clientX - pending.startClientX,
      event.clientY - pending.startClientY,
    )
    if (distance < DRAG_START_PX) {
      if (pending.moved) {
        pending.moved = false
        setDraftBox(null)
      }
      return
    }
    pending.moved = true
    setDraftBox(normalizeBox(pending.start, point))
  }

  const finishPointer = (event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const pending = pointerRef.current
    if (!pending || pending.pointerId !== event.pointerId) return
    pointerRef.current = null
    setDraftBox(null)
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch {
      // ignore capture release failures
    }
    if (cancelled || busy || !natural) return
    const point = mapEventPoint(event)
    if (!point) return
    if (pending.moved) {
      const box = clampAnnotationBox(
        normalizeBox(pending.start, point),
        natural.width,
        natural.height,
      )
      if (box.width > 0 && box.height > 0) {
        addMark({ id: nextMarkId(), kind: 'box', ...box, note: '' })
      }
      return
    }
    addMark({
      id: nextMarkId(),
      kind: 'pin',
      x: pending.start.x,
      y: pending.start.y,
      note: '',
    })
  }

  const commitAnnotations = async (): Promise<void> => {
    if (closingRef.current) return
    if (!marks.length) {
      onCloseRef.current()
      return
    }
    const addToDraft = onAddToDraftRef.current
    if (!addToDraft || !image.url || !natural) {
      setError('当前无法加入草稿，请等待图片加载完成后重试。')
      return
    }
    closingRef.current = true
    setBusy(true)
    setError('')
    try {
      const currentSource = sourceRef.current
      const file = await renderAnnotatedImageFile({
        url: image.url,
        naturalWidth: natural.width,
        naturalHeight: natural.height,
        marks,
        sourceFilename: currentSource.filename,
      })
      const notes = buildAnnotationNotes(currentSource.filename, marks)
      await addToDraft({
        file,
        filename: file.name,
        sourceFilename: currentSource.filename,
        notes,
        markCount: marks.length,
      })
      onCloseRef.current()
    } catch (caught) {
      closingRef.current = false
      setBusy(false)
      setError(caught instanceof Error ? caught.message : '导出标注图片失败。')
    }
  }

  const requestClose = () => {
    if (closingRef.current) return
    if (marks.length > 0) {
      setConfirmClose(!confirmClose)
      if (confirmClose) window.requestAnimationFrame(() => closeButtonRef.current?.focus())
      return
    }
    onCloseRef.current()
  }
  closeRequestRef.current = requestClose

  return (
    <dialog
      ref={dialogRef}
      className={`conv-image-viewer${annotating ? ' is-annotating' : ''}`}
      aria-labelledby={titleId}
      aria-busy={busy}
      onPointerDown={(event) => {
        backdropPointerRef.current = onBackdrop(event) ? event.pointerId : null
      }}
      onPointerUp={(event) => {
        if (backdropPointerRef.current === event.pointerId && onBackdrop(event)) requestClose()
        backdropPointerRef.current = null
      }}
      onPointerCancel={() => { backdropPointerRef.current = null }}
    >
      <header className="conv-viewer-head">
        <div className="conv-viewer-title-wrap">
          <h2 id={titleId} className="conv-viewer-title" title={source.filename}>
            {source.filename}
          </h2>
          {annotating ? <span className="conv-viewer-mode">标注中</span> : null}
        </div>
        <div className="conv-viewer-head-actions">
          {showImage && image.url && !annotating ? (
            <button
              type="button"
              className="btn conv-viewer-download"
              disabled={busy}
              aria-label={`下载原图 ${source.filename}`}
              title="下载原图文件"
              onClick={() => {
                try {
                  const link = document.createElement('a')
                  link.href = image.url ?? ''
                  link.download = source.filename || 'image'
                  link.style.display = 'none'
                  document.body.appendChild(link)
                  link.click()
                  link.remove()
                } catch {
                  // ignore download failures in restricted webviews
                }
              }}
            >
              <Download size={14} aria-hidden="true" />
              下载
            </button>
          ) : null}
          {onAddToDraft && !annotating && showImage ? (
            <button
              type="button"
              className="btn conv-viewer-annotate"
              disabled={!canAnnotate || busy}
              onClick={startAnnotating}
              aria-label={`标注图片 ${source.filename}`}
              title={canAnnotate ? '在图片上添加编号图钉、方框和说明' : '图片加载完成后可标注'}
            >
              <PencilLine size={14} aria-hidden="true" />
              标注
            </button>
          ) : null}
          <button
            ref={closeButtonRef}
            type="button"
            className="icon conv-viewer-close"
            aria-label="关闭图片预览"
            title="关闭 · Esc"
            disabled={busy}
            onClick={requestClose}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className="conv-viewer-main" inert={confirmClose}>
        <div className="conv-viewer-stage" ref={stageRef}>
          {showImage ? (
            <div
              className="conv-viewer-canvas"
              style={
                displaySize
                  ? { width: `${displaySize.width}px`, height: `${displaySize.height}px` }
                  : undefined
              }
            >
              <img
                className={`conv-viewer-image${displaySize ? '' : ' conv-viewer-image--auto'}`}
                src={image.url ?? undefined}
                alt={`图片 ${source.filename}`}
                draggable={false}
                onLoad={(event) => {
                  const target = event.currentTarget
                  if (target.naturalWidth > 0 && target.naturalHeight > 0) {
                    setNatural({ width: target.naturalWidth, height: target.naturalHeight })
                    setDecodeError(false)
                  } else {
                    setDecodeError(true)
                  }
                }}
                onError={() => setDecodeError(true)}
              />
              {annotating && natural && displaySize ? (
                <div
                  ref={overlayRef}
                  className="conv-viewer-overlay"
                  role="group"
                  aria-label="标注画布：点击图片添加编号图钉，拖动绘制方框"
                  tabIndex={-1}
                  onPointerDown={handleOverlayPointerDown}
                  onPointerMove={handleOverlayPointerMove}
                  onPointerUp={(event) => finishPointer(event, false)}
                  onPointerCancel={(event) => finishPointer(event, true)}
                >
                  {marks.map((mark, index) => {
                    const number = index + 1
                    if (mark.kind === 'pin') {
                      return (
                        <span
                          key={mark.id}
                          className="conv-viewer-mark conv-viewer-pin"
                          aria-hidden="true"
                          style={{
                            left: `${(mark.x / natural.width) * 100}%`,
                            top: `${(mark.y / natural.height) * 100}%`,
                          }}
                        >
                          {number}
                        </span>
                      )
                    }
                    return (
                      <span
                        key={mark.id}
                        className="conv-viewer-mark conv-viewer-box"
                        aria-hidden="true"
                        style={{
                          left: `${(mark.x / natural.width) * 100}%`,
                          top: `${(mark.y / natural.height) * 100}%`,
                          width: `${(mark.width / natural.width) * 100}%`,
                          height: `${(mark.height / natural.height) * 100}%`,
                        }}
                      >
                        <span className="conv-viewer-box-num">{number}</span>
                      </span>
                    )
                  })}
                  {draftBox ? (
                    <span
                      className="conv-viewer-mark conv-viewer-box conv-viewer-box--draft"
                      aria-hidden="true"
                      style={{
                        left: `${(draftBox.x / natural.width) * 100}%`,
                        top: `${(draftBox.y / natural.height) * 100}%`,
                        width: `${(draftBox.width / natural.width) * 100}%`,
                        height: `${(draftBox.height / natural.height) * 100}%`,
                      }}
                    />
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : showLoading ? (
            <div className="conv-viewer-status" role="status">
              <span className="spinner" aria-hidden="true" />
              正在加载图片…
            </div>
          ) : (
            <div className="conv-viewer-status conv-viewer-status--error" role="alert">
              <AlertTriangle size={18} aria-hidden="true" />
              <span>无法加载图片内容。</span>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setDecodeError(false)
                  image.reload()
                }}
              >
                <RefreshCw size={13} aria-hidden="true" />
                重试
              </button>
            </div>
          )}
        </div>

        {annotating ? (
          <aside className="conv-viewer-side" aria-label="标注列表">
            <div className="conv-viewer-side-head">
              <strong>标注说明</strong>
              <small>{marks.length ? `${marks.length} 项` : '可选'}</small>
            </div>
            {marks.length ? (
              <ol className="conv-viewer-marks">
                {marks.map((mark, index) => (
                  <li key={mark.id} className="conv-viewer-mark-row">
                    <span className="conv-viewer-mark-index" aria-hidden="true">
                      {index + 1}
                    </span>
                    <span className="conv-viewer-mark-kind">
                      {mark.kind === 'pin' ? '图钉' : '方框'}
                    </span>
                    <input
                      type="text"
                      className="conv-viewer-note-input"
                      value={mark.note}
                      onChange={(event) => updateMarkNote(mark.id, event.target.value)}
                      placeholder="添加说明（可选）"
                      aria-label={`第 ${index + 1} 个标注说明`}
                      maxLength={300}
                      autoComplete="off"
                      disabled={busy}
                    />
                    <button
                      type="button"
                      className="conv-viewer-mark-remove"
                      aria-label={`移除第 ${index + 1} 个标注`}
                      title="移除标注"
                      disabled={busy}
                      onClick={() => removeMark(mark.id)}
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="conv-viewer-side-empty">
                在图片上添加标注后，可在这里填写说明。
              </p>
            )}
            <p className="conv-viewer-side-foot">
              加入草稿时会生成一张新的 PNG，并附上标注说明。
            </p>
          </aside>
        ) : null}
      </div>

      {error ? (
        <div className="conv-viewer-error" role="alert">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{error}</span>
        </div>
      ) : null}

      <footer className="conv-viewer-foot">
        {annotating ? (
          <>
            <span className="conv-viewer-hint" role="status">
              {confirmClose ? `${marks.length} 项标注尚未加入草稿。如何处理？` : '点击添加图钉，拖动绘制方框。'}
            </span>
            <div className="conv-viewer-actions">
              {confirmClose ? (
                <>
                  <button type="button" className="btn" disabled={busy} autoFocus onClick={requestClose}>
                    继续标注
                  </button>
                  <button type="button" className="btn conv-viewer-discard" disabled={busy} onClick={() => onCloseRef.current()}>
                    丢弃标注
                  </button>
                </>
              ) : (
                <>
                  <button type="button" className="btn" disabled={!marks.length || busy} onClick={undoLastMark} title="撤销最后一个标注">
                    <RotateCcw size={13} aria-hidden="true" />
                    撤销
                  </button>
                  <button type="button" className="btn" disabled={!marks.length || busy} onClick={clearMarks} title="清除全部标注">
                    <Trash2 size={13} aria-hidden="true" />
                    清除
                  </button>
                </>
              )}
              <button
                type="button"
                className="btn primary conv-viewer-commit"
                disabled={!marks.length || busy}
                aria-busy={busy}
                onClick={() => void commitAnnotations()}
                title={marks.length ? '将标注图片和说明加入当前草稿' : '先添加至少一个标注'}
              >
                {busy ? (
                  <span className="spinner conv-viewer-spinner" aria-hidden="true" />
                ) : (
                  <Check size={14} aria-hidden="true" />
                )}
                {busy ? '正在加入…' : '加入草稿'}
              </button>
            </div>
          </>
        ) : (
          <>
            <span className="conv-viewer-hint">
              {showImage && natural ? `${natural.width} × ${natural.height} · 原图` : ''}
              {canAnnotate ? ' · 点击“标注”添加图钉、方框和说明' : ''}
            </span>
            <span className="conv-viewer-esc" aria-hidden="true">
              Esc 关闭
            </span>
          </>
        )}
      </footer>
    </dialog>
  )
}
