import { useEffect, useMemo, useState } from 'react'
import {
  Check, CircleAlert, Download, FileText, LoaderCircle, Paperclip, X,
} from 'lucide-react'
import { apiErrorMessage, fetchAttachmentContent } from '../../api'
import type { AttachmentRecord, ContextRef, Locale } from '../../types'
import { parseUnifiedDiff } from './collabModel'

function t(locale: Locale, zh: string, en: string): string {
  return locale === 'zh' ? zh : en
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function attachmentStateLabel(state: AttachmentRecord['state'], locale: Locale): string {
  const labels: Record<AttachmentRecord['state'], [string, string]> = {
    uploading: ['上传中', 'Uploading'],
    ready: ['已就绪', 'Ready'],
    attached: ['已关联输入', 'Attached'],
    deleted: ['已删除', 'Deleted'],
    failed: ['上传失败', 'Failed'],
  }
  return labels[state][locale === 'en' ? 1 : 0]
}

function previewKind(mime: string): 'image' | 'pdf' | 'text' | 'download' {
  const normalized = mime.toLowerCase()
  if (normalized.startsWith('image/')) return 'image'
  if (normalized === 'application/pdf') return 'pdf'
  if (
    normalized.startsWith('text/') ||
    normalized.includes('json') ||
    normalized.includes('markdown') ||
    normalized.includes('xml') ||
    normalized.includes('yaml') ||
    normalized.includes('csv')
  ) return 'text'
  return 'download'
}

interface PreviewState {
  kind: 'image' | 'pdf' | 'text' | 'download'
  url: string
  text?: string
}

export function AttachmentChip({
  locale,
  attachment,
  attachmentId,
  onRemove,
  removeDisabled,
  readOnly,
}: {
  locale: Locale
  attachment?: AttachmentRecord
  attachmentId?: string
  onRemove?: () => void
  removeDisabled?: boolean
  readOnly?: boolean
}) {
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [preview, setPreview] = useState<PreviewState | null>(null)

  useEffect(() => () => {
    if (preview?.url.startsWith('blob:')) URL.revokeObjectURL(preview.url)
  }, [preview])

  if (!attachment) {
    return (
      <span className="v5-attachment-chip" data-state="missing" title={attachmentId}>
        <Paperclip size={12} />
        <span className="v5-attachment-name">{t(locale, `附件 ${attachmentId ?? '未知'}（不可用）`, `Attachment ${attachmentId ?? 'unknown'} (unavailable)`)}</span>
      </span>
    )
  }

  const unavailable = attachment.state === 'deleted' || attachment.state === 'failed' || attachment.state === 'uploading'
  const openPreview = async () => {
    if (unavailable) {
      setError(t(locale, `附件当前状态为“${attachmentStateLabel(attachment.state, locale)}”，无法预览。`, `Attachment is ${attachmentStateLabel(attachment.state, locale)} and cannot be previewed.`))
      return
    }
    setLoading(true)
    setError('')
    try {
      const blob = await fetchAttachmentContent(attachment.id)
      const kind = previewKind(attachment.mime)
      if (kind === 'text') {
        const text = await blob.text()
        setPreview({ kind, url: '', text })
      } else {
        const url = URL.createObjectURL(blob)
        setPreview({ kind, url })
      }
    } catch (caught) {
      setError(apiErrorMessage(caught, locale))
    } finally {
      setLoading(false)
    }
  }

  return (
    <>
      <span className="v5-attachment-chip" data-state={attachment.state} title={`${attachment.filename} · ${attachment.mime} · ${formatBytes(attachment.sizeBytes)}`}>
        <button
          type="button"
          className="v5-attachment-open"
          onClick={() => void openPreview()}
          disabled={loading || unavailable}
          aria-label={t(locale, `查看附件 ${attachment.filename}`, `View attachment ${attachment.filename}`)}
        >
          {loading ? <LoaderCircle size={12} className="v5-spin" /> : attachment.state === 'attached' ? <Check size={12} /> : <Paperclip size={12} />}
          <span className="v5-attachment-name">{attachment.filename}</span>
          <small>{formatBytes(attachment.sizeBytes)}</small>
        </button>
        {attachment.state === 'attached' && <span className="v5-attachment-state">{t(locale, '已关联', 'Attached')}</span>}
        {onRemove && !readOnly && (
          <button
            type="button"
            className="v5-attachment-remove"
            onClick={onRemove}
            disabled={removeDisabled}
            aria-label={t(locale, `移除附件 ${attachment.filename}`, `Remove attachment ${attachment.filename}`)}
          >
            <X size={11} />
          </button>
        )}
        {error && <span className="v5-attachment-error" role="alert">{error}</span>}
      </span>
      {preview && (
        <div
          className="v5-modal-backdrop"
          role="presentation"
          onKeyDown={(event) => { if (event.key === 'Escape') setPreview(null) }}
          onClick={(event) => { if (event.target === event.currentTarget) setPreview(null) }}
        >
          <div className="v5-modal v5-attachment-preview" role="dialog" aria-modal="true" aria-label={t(locale, `附件预览：${attachment.filename}`, `Attachment preview: ${attachment.filename}`)}>
            <div className="v5-attachment-preview-head">
              <div>
                <h2><FileText size={16} /> {attachment.filename}</h2>
                <p>{attachment.mime} · {formatBytes(attachment.sizeBytes)} · sha256 {attachment.checksumSha256.slice(0, 12)}…</p>
              </div>
              <button type="button" className="v5-icon-button" onClick={() => setPreview(null)} aria-label={t(locale, '关闭附件预览', 'Close attachment preview')}>
                <X size={15} />
              </button>
            </div>
            {preview.kind === 'image' && preview.url && (
              <div className="v5-attachment-preview-body is-image">
                <img src={preview.url} alt={attachment.filename} />
              </div>
            )}
            {preview.kind === 'pdf' && preview.url && (
              <iframe className="v5-attachment-preview-pdf" title={attachment.filename} src={preview.url} />
            )}
            {preview.kind === 'text' && (
              <pre className="v5-attachment-preview-text">{preview.text ?? ''}</pre>
            )}
            {preview.kind === 'download' && preview.url && (
              <div className="v5-attachment-download">
                <CircleAlert size={15} />
                <span>{t(locale, '该类型不支持内联预览，可下载后查看。', 'This type cannot be previewed inline; download it to inspect.')}</span>
                <a className="v5-outline-button" href={preview.url} download={attachment.filename}>
                  <Download size={14} /> {t(locale, '下载文件', 'Download file')}
                </a>
              </div>
            )}
            <div className="v5-modal-actions">
              {preview.url && preview.kind !== 'download' && (
                <a className="v5-outline-button" href={preview.url} download={attachment.filename}>
                  <Download size={14} /> {t(locale, '下载', 'Download')}
                </a>
              )}
              <button type="button" className="v5-primary" onClick={() => setPreview(null)}>{t(locale, '关闭', 'Close')}</button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

export function AttachmentChips({
  locale,
  attachmentIds,
  attachments,
  onRemove,
  removeDisabled,
  readOnly,
}: {
  locale: Locale
  attachmentIds: string[]
  attachments: AttachmentRecord[]
  onRemove?: (attachmentId: string) => void
  removeDisabled?: boolean
  readOnly?: boolean
}) {
  if (!attachmentIds.length) return null
  const byId = new Map(attachments.map((attachment) => [attachment.id, attachment]))
  return (
    <div className="v5-attachment-list">
      {attachmentIds.map((id) => (
        <AttachmentChip
          key={id}
          locale={locale}
          attachment={byId.get(id)}
          attachmentId={id}
          {...(onRemove ? { onRemove: () => onRemove(id) } : {})}
          {...(removeDisabled !== undefined ? { removeDisabled } : {})}
          {...(readOnly !== undefined ? { readOnly } : {})}
        />
      ))}
    </div>
  )
}

export function ChangeDiffView({
  locale,
  patch,
  patchHash,
  commit,
  projectId,
  onAskLine,
  readOnly,
}: {
  locale: Locale
  patch: string
  patchHash: string
  commit: string
  projectId: string
  onAskLine?: (ref: ContextRef) => void
  readOnly?: boolean
}) {
  const lines = useMemo(() => parseUnifiedDiff(patch), [patch])
  const canAsk = Boolean(onAskLine && !readOnly && patchHash && commit && projectId)
  return (
    <details className="v5-diff-details">
      <summary>{t(locale, `查看原位 Diff（${lines.length} 行）`, `View diff (${lines.length} lines)`)}</summary>
      {lines.length === 0 ? (
        <pre>{patch}</pre>
      ) : (
        <div className="v5-diff-lines" role="group" aria-label={t(locale, '逐行 Diff', 'Line-by-line diff')}>
          {lines.map((line, index) => {
            const prefix = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : line.kind === 'context' ? ' ' : ''
            const canAskThis = canAsk && Boolean(line.path) && line.lineNumber !== null
            const ask = () => {
              if (!onAskLine || !line.path || line.lineNumber === null) return
              onAskLine({
                kind: 'diff-line',
                projectId,
                path: line.path,
                commit,
                startLine: line.lineNumber,
                endLine: line.lineNumber,
                patchHash,
                label: `${line.path}:${line.lineNumber}`,
              })
            }
            return (
              <div className="v5-diff-line" data-kind={line.kind} key={index}>
                <span className="v5-diff-no">{line.lineNumber ?? ''}</span>
                <code className="v5-diff-sign">{prefix}</code>
                <code className="v5-diff-text">{line.kind === 'file' ? line.path : line.text || ' '}</code>
                {canAskThis ? (
                  <button
                    type="button"
                    className="v5-diff-ask"
                    onClick={ask}
                    aria-label={t(locale, `就 ${line.path}:${line.lineNumber} 追问`, `Ask about ${line.path}:${line.lineNumber}`)}
                  >
                    {t(locale, '就此追问', 'Ask')}
                  </button>
                ) : <span className="v5-diff-ask-spacer" />}
              </div>
            )
          })}
        </div>
      )}
    </details>
  )
}
