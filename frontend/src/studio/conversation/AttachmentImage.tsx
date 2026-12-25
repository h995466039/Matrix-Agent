import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { fetchAttachmentContent } from '../../api'
import { attachmentPreviewUrl } from '../attachments'

export interface AttachmentImageOptions {
  /** Server attachment id used for the authenticated content fetch. */
  attachmentId?: string | null
  /** Pending draft attachment id; local preview is composer-only and never revoked here. */
  localPreviewId?: string | null
}

export interface AttachmentImageState {
  url: string | null
  loading: boolean
  error: boolean
  reload: () => void
}

interface FetchedImageResult {
  key: string
  url: string | null
  error: boolean
}

/**
 * Resolve an attachment image URL. Pending composer attachments use their
 * local object URL; sent/uploaded attachments fetch authenticated bytes into a
 * temporary object URL that is revoked on cleanup or source change.
 */
export function useAttachmentImage({
  attachmentId,
  localPreviewId,
}: AttachmentImageOptions): AttachmentImageState {
  const localUrl = localPreviewId ? attachmentPreviewUrl(localPreviewId) : null
  const remoteId = typeof attachmentId === 'string' && attachmentId.trim() ? attachmentId.trim() : null
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<FetchedImageResult | null>(null)
  const key = remoteId ? `${remoteId}:${attempt}` : ''

  useEffect(() => {
    if (localUrl || !remoteId) return
    let cancelled = false
    let created: string | null = null
    const controller = new AbortController()
    void fetchAttachmentContent(remoteId, controller.signal)
      .then((blob) => {
        if (cancelled) return
        created = URL.createObjectURL(blob)
        setResult({ key, url: created, error: false })
      })
      .catch(() => {
        if (cancelled) return
        setResult({ key, url: null, error: true })
      })
    return () => {
      cancelled = true
      controller.abort()
      if (created) {
        URL.revokeObjectURL(created)
        created = null
      }
      setResult((current) => (current && current.key === key ? null : current))
    }
  }, [key, localUrl, remoteId])

  const reload = useCallback(() => {
    setAttempt((value) => value + 1)
  }, [])

  if (localUrl) return { url: localUrl, loading: false, error: false, reload }
  if (!remoteId) return { url: null, loading: false, error: false, reload }
  if (result && result.key === key) {
    return { url: result.url, loading: false, error: result.error, reload }
  }
  return { url: null, loading: true, error: false, reload }
}

export function AttachmentImage({
  attachmentId,
  localPreviewId,
  alt,
  fallback = null,
}: {
  attachmentId?: string | null
  localPreviewId?: string | null
  alt: string
  fallback?: ReactNode
}) {
  const { url } = useAttachmentImage({ attachmentId, localPreviewId })
  if (!url) return <>{fallback}</>
  return (
    <img
      src={url}
      alt={alt}
      loading="lazy"
      decoding="async"
      draggable={false}
    />
  )
}
