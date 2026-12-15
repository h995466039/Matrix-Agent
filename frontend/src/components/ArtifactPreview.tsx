import {
  ArrowUpRight,
  Check,
  Copy,
  Download,
  FileDiff,
  FileJson,
  FileText,
  FlaskConical,
  Package,
  ShieldCheck,
  Terminal,
} from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { ArtifactItem, ArtifactKind, Run } from '../types'
import { useLocale } from '../LocaleContext'
import { copyText, saveBlob } from '../desktop'
import { downloadArtifact, type ArtifactDetail } from '../api'
import { formatTimestamp, getArtifactKindLabel } from '../utils'
import { HarnessTag } from './HarnessTag'

export interface ArtifactPreviewProps {
  artifact: ArtifactDetail | null
  run?: Run
  compact?: boolean
  onOpenRun?: (runId: string) => void
}

type CopyFeedback = 'copied' | 'copy-error' | 'downloaded' | 'download-error'

function ArtifactKindGlyph({
  kind,
  size = 16,
}: {
  kind: ArtifactKind
  size?: number
}) {
  const Icon = {
    patch: FileDiff,
    'test-report': FlaskConical,
    log: Terminal,
    contract: ShieldCheck,
    capsule: Package,
    manifest: FileJson,
    handoff: FileText,
    design: FileText,
  }[kind] ?? FileText

  return (
    <span className="artifact-kind-icon" data-kind={kind} aria-hidden="true">
      <Icon size={size} strokeWidth={1.7} />
    </span>
  )
}

interface ParsedDiffLine {
  kind: 'meta' | 'hunk' | 'add' | 'delete' | 'context'
  text: string
  oldNumber: number | null
  newNumber: number | null
}

function parseUnifiedDiff(content: string): ParsedDiffLine[] {
  let oldLine = 0
  let newLine = 0

  return content.split('\n').map((text) => {
    const hunk = text.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
    if (hunk) {
      oldLine = Number(hunk[1])
      newLine = Number(hunk[2])
      return { kind: 'hunk', text, oldNumber: null, newNumber: null }
    }

    if (
      /^(diff --git|index |--- |\+\+\+ |new file mode|deleted file mode|similarity index|rename from|rename to)/.test(
        text,
      )
    ) {
      return { kind: 'meta', text, oldNumber: null, newNumber: null }
    }

    if (text.startsWith('+')) {
      const lineNumber = newLine
      newLine += 1
      return { kind: 'add', text, oldNumber: null, newNumber: lineNumber }
    }

    if (text.startsWith('-')) {
      const lineNumber = oldLine
      oldLine += 1
      return { kind: 'delete', text, oldNumber: lineNumber, newNumber: null }
    }

    if (text.startsWith('\\')) {
      return { kind: 'meta', text, oldNumber: null, newNumber: null }
    }

    const previousOld = oldLine
    const previousNew = newLine
    oldLine += 1
    newLine += 1
    return {
      kind: 'context',
      text,
      oldNumber: previousOld || null,
      newNumber: previousNew || null,
    }
  })
}

export function UnifiedDiff({
  content,
  ariaLabel,
}: {
  content: string
  ariaLabel: string
}) {
  const lines = parseUnifiedDiff(content)

  return (
    <div className="diff-code" aria-label={ariaLabel} role="group">
      {lines.map((line, index) => {
        if (line.kind === 'hunk') {
          return (
            <div className="diff-line diff-line--hunk" key={`${index}-${line.text}`}>
              {line.text}
            </div>
          )
        }

        return (
          <div
            className={`diff-line diff-line--${line.kind}`}
            key={`${index}-${line.oldNumber}-${line.newNumber}`}
          >
            <span className="diff-line__number" aria-hidden="true">
              {line.oldNumber ?? ''}
            </span>
            <span className="diff-line__number" aria-hidden="true">
              {line.newNumber ?? ''}
            </span>
            <span className="diff-line__content">{line.text || ' '}</span>
          </div>
        )
      })}
    </div>
  )
}

function testLineClass(line: string) {
  if (/\b(FAIL|FAILED|FAILURE|ERROR|BROKEN)\b/i.test(line)) return 'is-fail'
  if (/\b(PASS|PASSED|OK|SUCCESS)\b/i.test(line)) return 'is-pass'
  return ''
}

function NumberedLines({
  content,
  highlightTestResults = false,
}: {
  content: string
  highlightTestResults?: boolean
}) {
  const lines = content.replace(/\n$/, '').split('\n')

  return (
    <div className="artifact-numbered-lines">
      {lines.map((line, index) => (
        <div
          className={`artifact-numbered-line ${
            highlightTestResults ? testLineClass(line) : ''
          }`}
          key={`${index}-${line}`}
        >
          <span className="artifact-numbered-line__number" aria-hidden="true">
            {index + 1}
          </span>
          <span className="artifact-numbered-line__content">{line || ' '}</span>
        </div>
      ))}
    </div>
  )
}

function CapsuleView({ content }: { content: string }) {
  const lines = content.replace(/\n$/, '').split('\n')

  return (
    <div className="artifact-capsule">
      {lines.map((line, index) => {
        const trimmed = line.trim()
        if (!trimmed) {
          return <div className="artifact-capsule__spacer" key={`space-${index}`} />
        }

        if (/^#{1,6}\s/.test(trimmed)) {
          return (
            <h4 className="artifact-capsule__heading" key={`heading-${index}`}>
              {trimmed.replace(/^#{1,6}\s/, '')}
            </h4>
          )
        }

        if (/^-\s/.test(trimmed)) {
          return (
            <div className="artifact-capsule__item" key={`item-${index}`}>
              <span className="artifact-capsule__bullet" aria-hidden="true" />
              <span>{trimmed.replace(/^-\s/, '')}</span>
            </div>
          )
        }

        const keyValue = line.match(/^([A-Za-z][\w.-]*):\s*(.*)$/)
        if (keyValue) {
          return (
            <div className="artifact-capsule__row" key={`field-${index}`}>
              <span className="artifact-capsule__key mono-label">{keyValue[1]}</span>
              <span className="artifact-capsule__value mono">{keyValue[2] || '—'}</span>
            </div>
          )
        }

        return (
          <p className="artifact-capsule__line mono" key={`line-${index}`}>
            {line}
          </p>
        )
      })}
    </div>
  )
}

function ArtifactBody({ artifact }: { artifact: ArtifactItem }) {
  const { copy, t } = useLocale()
  const lineCount = artifact.content.replace(/\n$/, '').split('\n').length

  let body: ReactNode
  if (artifact.kind === 'patch') {
    body = (
      <UnifiedDiff
        content={artifact.content}
        ariaLabel={copy.drawer.labels.unifiedDiff}
      />
    )
  } else if (artifact.kind === 'log') {
    body = <NumberedLines content={artifact.content} highlightTestResults />
  } else if (artifact.kind === 'test-report') {
    body = <NumberedLines content={artifact.content} highlightTestResults />
  } else if (artifact.kind === 'capsule') {
    body = <CapsuleView content={artifact.content} />
  } else {
    body = (
      <pre className="artifact-code-block">
        <code>{artifact.content}</code>
      </pre>
    )
  }

  return (
    <section className="artifact-preview__content-section" aria-label={copy.artifacts.previewTitle}>
      <div className="artifact-preview__content-head">
        <span className="mono-label">{copy.artifacts.previewTitle}</span>
        <span className="artifact-preview__line-count mono">
          {lineCount} {t('行', 'lines')}
        </span>
      </div>
      <div className="artifact-preview__content" key={artifact.id}>
        {body}
      </div>
    </section>
  )
}

export function ArtifactPreview({
  artifact,
  run,
  compact = false,
  onOpenRun,
}: ArtifactPreviewProps) {
  const { locale, copy, t } = useLocale()
  const titleId = useId()
  const feedbackTimer = useRef<number | null>(null)
  const [feedback, setFeedback] = useState<CopyFeedback | null>(null)

  useEffect(() => {
    setFeedback(null)
    if (feedbackTimer.current !== null) {
      window.clearTimeout(feedbackTimer.current)
      feedbackTimer.current = null
    }
  }, [artifact?.id])

  useEffect(
    () => () => {
      if (feedbackTimer.current !== null) {
        window.clearTimeout(feedbackTimer.current)
      }
    },
    [],
  )

  if (!artifact) {
    return (
      <div className="empty-state artifact-preview-empty">
        <FileText size={25} strokeWidth={1.5} aria-hidden="true" />
        <strong>{copy.emptyStates.artifactPreview.title}</strong>
        <p>{copy.emptyStates.artifactPreview.description}</p>
      </div>
    )
  }

  const showFeedback = (nextFeedback: CopyFeedback) => {
    setFeedback(nextFeedback)
    if (feedbackTimer.current !== null) {
      window.clearTimeout(feedbackTimer.current)
    }
    feedbackTimer.current = window.setTimeout(() => {
      setFeedback(null)
      feedbackTimer.current = null
    }, 2400)
  }

  const handleCopy = async () => {
    try {
      await copyText(artifact.content)
      showFeedback('copied')
    } catch {
      showFeedback('copy-error')
    }
  }

  const handleDownload = async () => {
    try {
      const saved = saveBlob(artifact.name, await downloadArtifact(artifact.id))
      showFeedback(saved ? 'downloaded' : 'download-error')
    } catch {
      showFeedback('download-error')
    }
  }

  const summary = locale === 'zh' ? artifact.summary : artifact.summaryEn || artifact.summary
  const sourceRun = run?.id ?? artifact.runId
  const feedbackMessage =
    feedback === 'copied'
      ? copy.actions.copied
      : feedback === 'copy-error'
        ? t('复制失败，请手动选择内容。', 'Copy failed. Select and copy the content manually.')
        : feedback === 'downloaded'
          ? t('文件已导出。', 'File exported.')
          : feedback === 'download-error'
            ? t('导出失败，请稍后重试。', 'Export failed. Try again.')
            : null

  return (
    <article
      className={`artifact-preview ${compact ? 'artifact-preview--compact' : ''}`}
      aria-labelledby={titleId}
    >
      <header className="artifact-preview__header">
        <div className="artifact-preview__identity">
          <ArtifactKindGlyph kind={artifact.kind} size={compact ? 17 : 21} />
          <div>
            <span className="artifact-preview__eyebrow mono">
              {getArtifactKindLabel(artifact.kind, locale)} · {artifact.id}
            </span>
            <h2 id={titleId}>{artifact.title || artifact.name}</h2>
            {artifact.title && artifact.title !== artifact.name ? (
              <span className="artifact-preview__filename mono">{artifact.name}</span>
            ) : null}
          </div>
        </div>

        <div className="artifact-preview__actions">
          <button
            type="button"
            className="button button--secondary button--sm"
            disabled={artifact.binary}
            onClick={handleCopy}
          >
            {feedback === 'copied' ? (
              <Check size={14} aria-hidden="true" />
            ) : (
              <Copy size={14} aria-hidden="true" />
            )}
            {feedback === 'copied' ? copy.actions.copied : copy.actions.copy}
          </button>
          <button
            type="button"
            className="button button--secondary button--sm"
            onClick={() => void handleDownload()}
          >
            <Download size={14} aria-hidden="true" />
            {copy.actions.download}
          </button>
          {onOpenRun ? (
            <button
              type="button"
              className="button button--ghost button--sm"
              onClick={() => onOpenRun(artifact.runId)}
            >
              <ArrowUpRight size={14} aria-hidden="true" />
              {copy.actions.viewRuns}
            </button>
          ) : null}
        </div>
      </header>

      {feedbackMessage ? (
        <p
          className={`artifact-preview__feedback ${
            feedback === 'copy-error' || feedback === 'download-error' ? 'is-error' : 'is-success'
          }`}
          role="status"
        >
          {feedbackMessage}
        </p>
      ) : null}

      <dl className="artifact-preview__facts">
        <div>
          <dt>{t('产物类型', 'Kind')}</dt>
          <dd>{getArtifactKindLabel(artifact.kind, locale)}</dd>
        </div>
        <div>
          <dt>{copy.artifacts.sizeLabel}</dt>
          <dd className="mono">{artifact.size}</dd>
        </div>
        <div>
          <dt>{copy.artifacts.createdAtLabel}</dt>
          <dd className="mono">{formatTimestamp(artifact.createdAt, locale)}</dd>
        </div>
        <div>
          <dt>{copy.artifacts.sourceRunLabel}</dt>
          <dd className="mono">{sourceRun}</dd>
        </div>
        <div>
          <dt>{t('所属仓库', 'Project')}</dt>
          <dd className="mono">{artifact.projectCode}</dd>
        </div>
        <div>
          <dt>{t('执行引擎', 'Harness')}</dt>
          <dd>
            <HarnessTag harness={artifact.harness} />
          </dd>
        </div>
        <div className="artifact-preview__fact--wide">
          <dt>{copy.artifacts.checksumLabel}</dt>
          <dd className="mono artifact-preview__checksum">{artifact.checksum}</dd>
        </div>
      </dl>

      <div className="artifact-preview__summary">
        <span className="mono-label">{copy.artifacts.summaryLabel}</span>
        <p>{summary}</p>
      </div>

      {artifact.binary && <p>{t('二进制产物，请导出原件查看。', 'Binary file. Export the original to inspect it.')}</p>}
      {artifact.previewTruncated && <p className="ins-warn">{t('仅显示和复制部分内容。导出可获得完整文件。', 'Preview and copy are truncated. Export for the complete file.')}</p>}
      {!artifact.binary && <ArtifactBody artifact={artifact} />}
    </article>
  )
}

export { ArtifactKindGlyph }
