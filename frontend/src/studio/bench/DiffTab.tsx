import { useEffect, useRef, useState } from 'react'
import { FileCode, GitCompare, LoaderCircle, MessageSquare, RefreshCw } from 'lucide-react'
import {
  getAttemptDiff,
  p1ErrorMessage,
  type P1DiffRow,
} from '../../features/studio/p1/p1Api'
import {
  attemptDisplayName,
  attemptOutcomeLabel,
  changeEvidenceForAttempt,
  filesFromPatch,
  parsePatchRows,
  shortHash,
  sortedAttempts,
} from '../views/viewUtils'
import type { BenchPaneProps } from './DetailsTab'
import {
  SyntaxText,
  buildCodeQuote,
  selectionRangeLabel,
  useLineSelection,
  useQuoteToDraft,
} from './code'

export default function DiffTab({ projection, conversationId }: BenchPaneProps) {
  const attempts = sortedAttempts(projection?.attempts)
  const [attemptId, setAttemptId] = useState<string | null>(null)
  const [filePath, setFilePath] = useState<string | null>(null)
  const [rows, setRows] = useState<P1DiffRow[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null)
  const [meta, setMeta] = useState<{
    baseCommit: string
    commit: string
    patchHash: string
  } | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const requestSeq = useRef(0)
  const selectionKey = `${attemptId ?? ''}|${filePath ?? ''}|${meta?.patchHash ?? ''}|${rows.length}|${rows[0]?.text ?? ''}`
  const lineSelection = useLineSelection(selectionKey)
  const quoteToDraft = useQuoteToDraft(conversationId)

  const selectedAttempt =
    attempts.find((attempt) => attempt.id === attemptId) ??
    attempts.find((attempt) => changeEvidenceForAttempt(projection, attempt.id)) ??
    attempts[0] ??
    null
  const evidence = selectedAttempt ? changeEvidenceForAttempt(projection, selectedAttempt.id) : null
  const files = evidence?.files?.length ? evidence.files : filesFromPatch(evidence?.patch)
  const selectedFile = files.find((file) => file.path === filePath) ?? files[0] ?? null
  const activeAttemptId = selectedAttempt?.id ?? null
  const activeFilePath = selectedFile?.path ?? null
  const patchHash = evidence?.patchHash ?? ''
  const localPatch = evidence?.patch ?? null

  useEffect(() => {
    setFilePath(null)
  }, [activeAttemptId])

  useEffect(() => {
    const seq = ++requestSeq.current
    setRows([])
    setNextCursor(null)
    setError(null)
    setFallbackNotice(null)
    setMeta(null)
    if (!conversationId || !selectedAttempt || !activeFilePath) {
      setLoading(false)
      return
    }
    if (!patchHash) {
      const local = localPatch ? parsePatchRows(localPatch, activeFilePath) : null
      if (local && local.length > 0) {
        setRows(local)
        setFallbackNotice('缺少 patchHash，已根据变更条目中的补丁文本在本地解析。')
      } else {
        setError('该尝试没有可用的 Diff 证据（缺少 patchHash 或补丁文本）。')
      }
      setLoading(false)
      return
    }
    setLoading(true)
    getAttemptDiff(conversationId, selectedAttempt.id, {
      path: activeFilePath,
      patchHash,
      limit: 300,
    })
      .then((page) => {
        if (seq !== requestSeq.current) return
        setRows(page.rows)
        setNextCursor(page.nextCursor)
        setMeta({
          baseCommit: page.baseCommit,
          commit: page.commit,
          patchHash: page.patchHash,
        })
      })
      .catch((caught) => {
        if (seq !== requestSeq.current) return
        const local = localPatch ? parsePatchRows(localPatch, activeFilePath) : null
        if (local && local.length > 0) {
          setRows(local)
          setFallbackNotice(
            `服务端 Diff 证据不可用（${p1ErrorMessage(caught, 'zh')}），已根据补丁文本在本地解析。`,
          )
        } else {
          setError(p1ErrorMessage(caught, 'zh'))
        }
      })
      .finally(() => {
        if (seq === requestSeq.current) setLoading(false)
      })
  }, [conversationId, activeAttemptId, activeFilePath, patchHash, localPatch, reloadKey])

  const loadMore = () => {
    if (!conversationId || !selectedAttempt || !activeFilePath || !patchHash || !nextCursor) return
    setLoadingMore(true)
    getAttemptDiff(conversationId, selectedAttempt.id, {
      path: activeFilePath,
      patchHash,
      cursor: nextCursor,
      limit: 300,
    })
      .then((page) => {
        setRows((previous) => [...previous, ...page.rows])
        setNextCursor(page.nextCursor)
      })
      .catch((caught) => setError(p1ErrorMessage(caught, 'zh')))
      .finally(() => setLoadingMore(false))
  }

  const lineNumbers = rows.map((row) => row.newLine ?? row.oldLine ?? '')
  const quoteSelected = () => {
    const selection = lineSelection.selection
    if (!selection || !selectedFile) return
    const picked = rows.slice(selection.first, selection.last + 1).map((row) => {
      const sign = row.kind === 'add' ? '+' : row.kind === 'delete' ? '−' : ' '
      return {
        line: row.newLine ?? row.oldLine ?? '',
        text: `${sign}${row.text}`,
      }
    })
    if (picked.length === 0) return
    quoteToDraft(buildCodeQuote(selectedFile.path, picked, 'Diff'), selectedFile.path)
  }

  if (!projection || !conversationId) {
    return (
      <div className="bench-pane">
        <div className="bench-empty">
          <span className="bench-empty-icon">
            <GitCompare size={20} />
          </span>
          <strong>尚无 Diff 可查看</strong>
          <p>选择一个会话后，可以在这里查看各项目执行尝试的文件差异与行号。</p>
        </div>
      </div>
    )
  }

  if (attempts.length === 0) {
    return (
      <div className="bench-pane">
        <div className="bench-empty">
          <span className="bench-empty-icon">
            <GitCompare size={20} />
          </span>
          <strong>尚无执行尝试</strong>
          <p>方案授权并开始执行后，写入步骤产生的改动会在这里按文件展示 Diff。</p>
        </div>
      </div>
    )
  }

  const additions = selectedFile?.additions ?? rows.filter((row) => row.kind === 'add').length
  const deletions = selectedFile?.deletions ?? rows.filter((row) => row.kind === 'delete').length
  const baseCommit = meta?.baseCommit ?? evidence?.baseCommit ?? selectedAttempt?.baseCommit ?? ''
  const headCommit = meta?.commit ?? evidence?.commit ?? selectedAttempt?.headCommit ?? ''
  const effectivePatchHash = meta?.patchHash ?? evidence?.patchHash ?? ''

  return (
    <div className="bench-pane bench-diff">
      <div className="bench-toolbar">
        <label className="bench-select">
          <span>尝试</span>
          <select
            value={activeAttemptId ?? ''}
            onChange={(event) => {
              setAttemptId(event.target.value)
              setFilePath(null)
            }}
          >
            {attempts.map((attempt) => (
              <option key={attempt.id} value={attempt.id}>
                {attemptDisplayName(attempt, projection)} · {attemptOutcomeLabel(attempt.outcome)}
                {changeEvidenceForAttempt(projection, attempt.id) ? ' · 有改动' : ''}
              </option>
            ))}
          </select>
        </label>
        {files.length > 1 ? (
          <label className="bench-select">
            <span>文件</span>
            <select value={activeFilePath ?? ''} onChange={(event) => setFilePath(event.target.value)}>
              {files.map((file) => (
                <option key={file.path} value={file.path}>
                  {file.path}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <button
          type="button"
          className="bench-icon-btn"
          onClick={() => setReloadKey((key) => key + 1)}
          title="重新加载 Diff"
          aria-label="重新加载 Diff"
        >
          <RefreshCw size={14} />
        </button>
      </div>

      {!selectedAttempt || !selectedFile ? (
        <div className="bench-empty">
          <span className="bench-empty-icon">
            <GitCompare size={20} />
          </span>
          <strong>该尝试没有文件改动</strong>
          <p>只读步骤或尚未产生变更的尝试不会生成 Diff。请选择带有改动证据的尝试。</p>
        </div>
      ) : (
        <>
          <div className="pathbar between bench-pathbar">
            <span className="path bench-row">
              <FileCode size={14} />
              <span className="ellipsis" title={selectedFile.path}>
                {selectedFile.path}
              </span>
              <span className={`bench-change-tag bench-change-tag--${selectedFile.status}`}>
                {selectedFile.status}
              </span>
            </span>
            <span className="counts">
              <b>+{additions}</b>
              <b>−{deletions}</b>
            </span>
          </div>

          {fallbackNotice ? <div className="bench-notice">{fallbackNotice}</div> : null}
          {error ? (
            <div className="bench-error">
              <span>{error}</span>
              <button
                type="button"
                className="bench-btn bench-btn--sm"
                onClick={() => setReloadKey((key) => key + 1)}
              >
                重试
              </button>
            </div>
          ) : null}
          {loading ? (
            <div className="bench-loading">
              <LoaderCircle size={16} className="bench-spin" />
              正在加载 {selectedFile.path} 的 Diff…
            </div>
          ) : null}
          {!loading && !error && rows.length === 0 ? (
            <div className="bench-empty">
              <strong>没有可显示的差异行</strong>
              <p>{evidence ? '该文件可能为空补丁或二进制文件。' : '该尝试缺少改动证据。'}</p>
            </div>
          ) : null}
          {!loading && rows.length > 0 ? (
            <section className="source" aria-label="Diff 内容">
              <div className="hunk">
                @@ {selectedFile.path} @@{meta ? ` · ${shortHash(meta.baseCommit)} → ${shortHash(meta.commit)}` : ''}
              </div>
              {rows.map((row, index) => {
                const kindClass = row.kind === 'add' ? 'added' : row.kind === 'delete' ? 'removed' : ''
                const sign = row.kind === 'add' ? '+' : row.kind === 'delete' ? '−' : ''
                const lineNumber = row.newLine ?? row.oldLine ?? ''
                const title =
                  row.kind === 'add'
                    ? `新增第 ${row.newLine ?? '?'} 行`
                    : row.kind === 'delete'
                      ? `删除第 ${row.oldLine ?? '?'} 行`
                      : `第 ${row.newLine ?? row.oldLine ?? '?'} 行`
                return (
                  <button
                    type="button"
                    key={`${row.oldLine ?? 'x'}-${row.newLine ?? 'x'}-${index}`}
                    className={`code-row ${kindClass}`}
                    aria-pressed={lineSelection.isSelected(index)}
                    title={`${title} · Shift 连选`}
                    onClick={(event) => lineSelection.select(index, event.shiftKey)}
                  >
                    <span className="number">{lineNumber}</span>
                    <span className="sign">{sign}</span>
                    <code>
                      <SyntaxText text={row.text} />
                    </code>
                  </button>
                )
              })}
              {nextCursor ? (
                <div className="bench-more">
                  <button
                    type="button"
                    className="bench-btn bench-btn--sm"
                    onClick={loadMore}
                    disabled={loadingMore}
                  >
                    {loadingMore ? <LoaderCircle size={13} className="bench-spin" /> : null}
                    加载更多差异…
                  </button>
                </div>
              ) : null}
            </section>
          ) : null}

          <div className="codefooter between">
            <code title={effectivePatchHash ? `patch ${effectivePatchHash}` : undefined}>
              {shortHash(baseCommit)} → {shortHash(headCommit)}
            </code>
            <span className="bench-row bench-code-actions">
              {lineSelection.selection ? (
                <code className="bench-selection-label">
                  {selectionRangeLabel(lineSelection.selection, lineNumbers)}
                </code>
              ) : null}
              <button
                type="button"
                className="bench-btn bench-btn--sm"
                onClick={quoteSelected}
                disabled={!lineSelection.selection}
                title={lineSelection.selection ? '引用所选代码到草稿' : '先点击（或 Shift 连选）代码行'}
              >
                <MessageSquare size={13} aria-hidden="true" />
                引用代码
              </button>
            </span>
          </div>
        </>
      )}
    </div>
  )
}
