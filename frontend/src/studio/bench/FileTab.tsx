import { useEffect, useRef, useState } from 'react'
import {
  FileCode,
  Files,
  FileText,
  LoaderCircle,
  MessageSquare,
  RefreshCw,
} from 'lucide-react'
import {
  getAttemptDiff,
  getEvidenceFile,
  getEvidenceFiles,
  p1ErrorMessage,
  type P1DiffRow,
  type P1EvidenceFile,
  type P1EvidenceFileItem,
} from '../../features/studio/p1/p1Api'
import {
  deliveryFileRefs,
  evidenceTargets,
  formatBytes,
  shortHash,
  shortId,
  type DeliveryFileRef,
} from '../views/viewUtils'
import type { BenchPaneProps } from './DetailsTab'
import {
  SyntaxText,
  buildCodeQuote,
  selectionRangeLabel,
  useLineSelection,
  useQuoteToDraft,
} from './code'
import {
  BENCH_FOCUS_EVENT,
  consumeBenchFocusRequest,
  type BenchFocusRequest,
} from './benchFocus'

interface FileChoice {
  key: string
  path: string
  sizeBytes: number | null
  binary: boolean
  change: string | null
  additions: number
  deletions: number
  ref: DeliveryFileRef | null
}

function changeTone(status: string | null | undefined): string {
  switch (status) {
    case 'added':
      return 'ok'
    case 'deleted':
      return 'error'
    case 'renamed':
      return 'info'
    default:
      return 'idle'
  }
}

export default function FileTab({ projection, conversationId }: BenchPaneProps) {
  const targets = evidenceTargets(projection)
  const [targetKey, setTargetKey] = useState<string | null>(null)
  const target = targets.find((entry) => entry.key === targetKey) ?? targets[0] ?? null
  const activeTargetKey = target?.key ?? null

  const [items, setItems] = useState<P1EvidenceFileItem[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [fallbackRefs, setFallbackRefs] = useState<DeliveryFileRef[]>([])
  const [listLoading, setListLoading] = useState(false)
  const [listError, setListError] = useState<string | null>(null)
  const [listNotice, setListNotice] = useState<string | null>(null)
  const [usingFallback, setUsingFallback] = useState(false)

  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [pendingFileFocus, setPendingFileFocus] = useState<BenchFocusRequest | null>(null)
  const [loadedTargetKey, setLoadedTargetKey] = useState<string | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const targetsRef = useRef(targets)
  targetsRef.current = targets
  const [fileData, setFileData] = useState<P1EvidenceFile | null>(null)
  const [fileLoading, setFileLoading] = useState(false)
  const [fileMoreLoading, setFileMoreLoading] = useState(false)
  const [fileError, setFileError] = useState<string | null>(null)
  const [contentNotice, setContentNotice] = useState<string | null>(null)
  const [previewRows, setPreviewRows] = useState<P1DiffRow[] | null>(null)

  const [reloadKey, setReloadKey] = useState(0)
  const [fileReloadKey, setFileReloadKey] = useState(0)
  const listSeq = useRef(0)
  const fileSeq = useRef(0)
  const selectionKey = `${activeTargetKey ?? ''}|${selectedPath ?? ''}|${fileData?.path ?? ''}|${fileData?.checksumSha256 ?? ''}|${fileReloadKey}|${reloadKey}`
  const lineSelection = useLineSelection(selectionKey)
  const quoteToDraft = useQuoteToDraft(conversationId)

  const apiChoices: FileChoice[] = items.map((item) => ({
    key: `api:${item.path}`,
    path: item.path,
    sizeBytes: item.sizeBytes,
    binary: item.binary,
    change: item.change,
    additions: 0,
    deletions: 0,
    ref: null,
  }))
  const fallbackChoices: FileChoice[] = fallbackRefs.map((ref) => ({
    key: `ref:${ref.key}`,
    path: ref.path,
    sizeBytes: null,
    binary: false,
    change: ref.status,
    additions: ref.additions,
    deletions: ref.deletions,
    ref,
  }))
  const choices = usingFallback || apiChoices.length === 0
    ? fallbackChoices.length > 0
      ? fallbackChoices
      : apiChoices
    : apiChoices
  const selectedChoice = pendingFileFocus || loadedTargetKey !== activeTargetKey
    ? null
    : choices.find((choice) => choice.path === selectedPath) ?? choices[0] ?? null
  const activePath = selectedChoice?.path ?? null
  const activeIsFallback = selectedChoice?.ref != null

  useEffect(() => {
    const seq = ++listSeq.current
    setLoadedTargetKey(null)
    setItems([])
    setNextCursor(null)
    setFallbackRefs([])
    setUsingFallback(false)
    setListError(null)
    setListNotice(null)
    setSelectedPath(null)
    setFileData(null)
    setFileError(null)
    setContentNotice(null)
    setPreviewRows(null)
    if (!conversationId || !target) {
      setListLoading(false)
      return
    }
    const fallback = () =>
      deliveryFileRefs(projection).filter(
        (ref) =>
          ref.projectId === target.projectId &&
          (!ref.commit || ref.commit === target.commit),
      )
    setListLoading(true)
    getEvidenceFiles(conversationId, {
      projectId: target.projectId,
      commit: target.commit,
      ...(target.attemptId ? { attemptId: target.attemptId } : {}),
      limit: 100,
    })
      .then((result) => {
        if (seq !== listSeq.current) return
        setItems(result.items)
        setNextCursor(result.nextCursor)
        if (result.items.length === 0) {
          const refs = fallback()
          setFallbackRefs(refs)
          if (refs.length > 0) {
            setUsingFallback(true)
            setListNotice('证据接口没有返回文件条目，已回退到交付证据中的文件清单。')
          }
        }
      })
      .catch((caught) => {
        if (seq !== listSeq.current) return
        const refs = fallback()
        if (refs.length > 0) {
          setFallbackRefs(refs)
          setUsingFallback(true)
          setListNotice(
            `文件接口不可用（${p1ErrorMessage(caught, 'zh')}），已回退到交付证据中的文件清单。`,
          )
        } else {
          setListError(p1ErrorMessage(caught, 'zh'))
        }
      })
      .finally(() => {
        if (seq === listSeq.current) {
          setLoadedTargetKey(target.key)
          setListLoading(false)
        }
      })
  }, [conversationId, activeTargetKey, reloadKey])

  // Accept file references clicked from the conversation timeline.
  useEffect(() => {
    const applyFocus = (request: BenchFocusRequest | null) => {
      if (!request || request.kind !== 'file' || !request.path) return
      const available = targetsRef.current
      if ((request.projectId || request.attemptId) && available.length) {
        const match = available.find((entry) =>
          (!request.projectId || entry.projectId === request.projectId) &&
          (!request.attemptId || entry.attemptId === request.attemptId),
        )
        if (!match) {
          setListNotice('当前会话没有该文件引用对应的提交。')
          setPendingFileFocus(null)
          return
        }
        setTargetKey(match.key)
      }
      setPendingFileFocus(request)
    }
    applyFocus(consumeBenchFocusRequest())
    const onFocusRequest = (event: Event) => {
      const request = (event as CustomEvent<BenchFocusRequest>).detail
      if (request?.kind !== 'file') return
      consumeBenchFocusRequest()
      applyFocus(request)
    }
    window.addEventListener(BENCH_FOCUS_EVENT, onFocusRequest)
    return () => window.removeEventListener(BENCH_FOCUS_EVENT, onFocusRequest)
  }, [conversationId])

  useEffect(() => {
    const request = pendingFileFocus
    if (!request || !conversationId || !target) return
    if (request.projectId && target.projectId !== request.projectId) return
    if (loadedTargetKey !== target.key || listLoading || listError) return
    const exact = choices.find((choice) => choice.path === request.path)
    if (!exact && nextCursor && !usingFallback) {
      loadMoreList()
      return
    }
    const match = exact ?? choices.find(
      (choice) => choice.path.endsWith(`/${request.path}`) || request.path.endsWith(`/${choice.path}`),
    )
    if (match) {
      setPendingFileFocus(null)
      setSelectedPath(match.path)
      setListNotice(null)
    } else {
      setPendingFileFocus(null)
      setListNotice(`当前证据文件清单中没有找到引用文件：${request.path}`)
    }
  }, [pendingFileFocus, conversationId, target, loadedTargetKey, listLoading, listError, choices, nextCursor, usingFallback])

  useEffect(() => {
    if (!activePath) return
    listRef.current?.querySelector('.is-active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeTargetKey, activePath])

  useEffect(() => {
    const seq = ++fileSeq.current
    setFileData(null)
    setFileMoreLoading(false)
    setFileError(null)
    setContentNotice(null)
    setPreviewRows(null)
    if (!conversationId || !target || !selectedChoice || !activePath) {
      setFileLoading(false)
      return
    }
    if (activeIsFallback && selectedChoice.ref) {
      const ref = selectedChoice.ref
      if (!ref.attemptId || !ref.patchHash) {
        setContentNotice('交付证据只提供文件元数据，没有可读取的快照内容。')
        setFileLoading(false)
        return
      }
      setFileLoading(true)
      getAttemptDiff(conversationId, ref.attemptId, {
        path: ref.path,
        patchHash: ref.patchHash,
        limit: 300,
      })
        .then((page) => {
          if (seq !== fileSeq.current) return
          setPreviewRows(page.rows)
        })
        .catch((caught) => {
          if (seq !== fileSeq.current) return
          setContentNotice(
            `无法读取补丁内容：${p1ErrorMessage(caught, 'zh')}。仅显示交付文件元数据。`,
          )
        })
        .finally(() => {
          if (seq === fileSeq.current) setFileLoading(false)
        })
      return
    }
    setFileLoading(true)
    getEvidenceFile(conversationId, {
      projectId: target.projectId,
      commit: target.commit,
      path: activePath,
      limit: 400,
    })
      .then((result) => {
        if (seq !== fileSeq.current) return
        setFileData(result)
      })
      .catch((caught) => {
        if (seq !== fileSeq.current) return
        const message = p1ErrorMessage(caught, 'zh')
        const ref = deliveryFileRefs(projection).find(
          (entry) =>
            entry.path === activePath &&
            entry.projectId === target.projectId &&
            (!entry.commit || entry.commit === target.commit),
        )
        if (ref?.attemptId && ref.patchHash) {
          return getAttemptDiff(conversationId, ref.attemptId, {
            path: ref.path,
            patchHash: ref.patchHash,
            limit: 300,
          })
            .then((page) => {
              if (seq !== fileSeq.current) return
              setPreviewRows(page.rows)
              setContentNotice(`文件快照不可用（${message}），已回退到补丁证据预览。`)
            })
            .catch(() => {
              if (seq === fileSeq.current) setFileError(message)
            })
        } else {
          setFileError(message)
        }
      })
      .finally(() => {
        if (seq === fileSeq.current) setFileLoading(false)
      })
  }, [conversationId, activeTargetKey, activePath, activeIsFallback, fileReloadKey])

  function loadMoreList() {
    if (!conversationId || !target || !nextCursor || listLoading) return
    const seq = listSeq.current
    setListError(null)
    setListLoading(true)
    getEvidenceFiles(conversationId, {
      projectId: target.projectId,
      commit: target.commit,
      ...(target.attemptId ? { attemptId: target.attemptId } : {}),
      cursor: nextCursor,
      limit: 100,
    })
      .then((result) => {
        if (seq !== listSeq.current) return
        if (result.nextCursor === nextCursor) {
          setListError('文件清单页码未更新，请重试。')
          return
        }
        setItems((previous) => [...previous, ...result.items])
        setNextCursor(result.nextCursor)
      })
      .catch((caught) => {
        if (seq === listSeq.current) setListError(p1ErrorMessage(caught, 'zh'))
      })
      .finally(() => {
        if (seq === listSeq.current) setListLoading(false)
      })
  }

  const loadMoreFile = () => {
    if (!conversationId || !target || !fileData || fileData.nextLine == null || fileMoreLoading) return
    const seq = fileSeq.current
    setFileError(null)
    setFileMoreLoading(true)
    getEvidenceFile(conversationId, {
      projectId: target.projectId,
      commit: target.commit,
      path: fileData.path,
      startLine: fileData.nextLine,
      limit: 400,
    })
      .then((page) => {
        if (seq !== fileSeq.current) return
        setFileData((previous) =>
          previous
            ? {
                ...page,
                lines: [...previous.lines, ...page.lines],
              }
            : page,
        )
      })
      .catch((caught) => {
        if (seq === fileSeq.current) setFileError(p1ErrorMessage(caught, 'zh'))
      })
      .finally(() => {
        if (seq === fileSeq.current) setFileMoreLoading(false)
      })
  }

  const fileLineNumbers = fileData ? fileData.lines.map((line) => line.number) : []
  const previewLineNumbers = previewRows
    ? previewRows.map((row, index) => row.newLine ?? row.oldLine ?? index + 1)
    : []
  const quoteSelected = () => {
    const selection = lineSelection.selection
    const path = selectedChoice?.path || activePath || ''
    if (!selection || !path) return
    if (fileData) {
      const picked = fileData.lines
        .slice(selection.first, selection.last + 1)
        .map((line) => ({ line: line.number, text: line.text }))
      if (picked.length > 0) quoteToDraft(buildCodeQuote(path, picked, '文件'), path)
      return
    }
    if (previewRows) {
      const picked = previewRows.slice(selection.first, selection.last + 1).map((row, offset) => {
        const sign = row.kind === 'add' ? '+' : row.kind === 'delete' ? '−' : ' '
        return {
          line: row.newLine ?? row.oldLine ?? selection.first + offset + 1,
          text: `${sign}${row.text}`,
        }
      })
      if (picked.length > 0) quoteToDraft(buildCodeQuote(path, picked, '补丁预览'), path)
    }
  }
  const canQuote = Boolean(lineSelection.selection) && Boolean(fileData || previewRows)
  const activeLineNumbers = fileData ? fileLineNumbers : previewLineNumbers

  if (!projection || !conversationId) {
    return (
      <div className="bench-pane">
        <div className="bench-empty">
          <span className="bench-empty-icon">
            <Files size={20} />
          </span>
          <strong>尚无文件可查看</strong>
          <p>选择一个会话后，可以在这里浏览各项目提交的证据文件内容与元数据。</p>
        </div>
      </div>
    )
  }

  if (targets.length === 0) {
    return (
      <div className="bench-pane">
        <div className="bench-empty">
          <span className="bench-empty-icon">
            <Files size={20} />
          </span>
          <strong>尚无文件证据</strong>
          <p>写入步骤完成并产生提交后，变更文件会出现在这里；交付证据中的文件也会作为回退来源。</p>
        </div>
      </div>
    )
  }

  return (
    <div className="bench-pane bench-files">
      <div className="bench-toolbar">
        <label className="bench-select">
          <span>版本</span>
          <select
            value={activeTargetKey ?? ''}
            onChange={(event) => {
              setPendingFileFocus(null)
              setTargetKey(event.target.value)
            }}
          >
            {targets.map((entry) => (
              <option key={entry.key} value={entry.key}>
                {entry.label}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="bench-icon-btn"
          onClick={() => setReloadKey((key) => key + 1)}
          title="重新加载文件清单"
          aria-label="重新加载文件清单"
        >
          <RefreshCw size={14} />
        </button>
      </div>

      <div className="bench-file-panel">
        <div className="bench-section-head bench-file-head">
          <h3>
            <Files size={14} />
            变更文件
          </h3>
          <span className="bench-muted">
            {choices.length} 个{usingFallback ? ' · 交付回退' : ''}
          </span>
        </div>
        {listNotice ? <div className="bench-notice">{listNotice}</div> : null}
        {listError ? (
          <div className="bench-error">
            <span>{listError}</span>
            <button
              type="button"
              className="bench-btn bench-btn--sm"
              onClick={nextCursor ? loadMoreList : () => setReloadKey((key) => key + 1)}
            >
              重试
            </button>
          </div>
        ) : null}
        {listLoading && choices.length === 0 ? (
          <div className="bench-loading">
            <LoaderCircle size={15} className="bench-spin" />
            正在加载文件清单…
          </div>
        ) : null}
        {!listLoading && !listError && choices.length === 0 ? (
          <p className="bench-muted bench-note">此提交没有登记的文件证据。</p>
        ) : null}
        {choices.length > 0 ? (
          <div className="bench-file-list" role="listbox" aria-label="证据文件" ref={listRef}>
            {choices.map((choice) => (
              <button
                key={choice.key}
                type="button"
                role="option"
                aria-selected={activePath === choice.path}
                className={`bench-file-item${activePath === choice.path ? ' is-active' : ''}`}
                onClick={() => {
                  setPendingFileFocus(null)
                  setSelectedPath(choice.path)
                }}
                title={choice.path}
              >
                <FileText size={13} />
                <span className="ellipsis bench-file-path">{choice.path}</span>
                {choice.change ? (
                  <span className={`bench-tag bench-tag--${changeTone(choice.change)}`}>
                    {choice.change}
                  </span>
                ) : null}
                {choice.additions || choice.deletions ? (
                  <span className="counts">
                    <b>+{choice.additions}</b>
                    <b>−{choice.deletions}</b>
                  </span>
                ) : null}
                {choice.sizeBytes != null ? (
                  <span className="bench-muted bench-file-size">{formatBytes(choice.sizeBytes)}</span>
                ) : null}
                {choice.binary ? <span className="bench-tag bench-tag--warn">binary</span> : null}
              </button>
            ))}
            {nextCursor ? (
              <button
                type="button"
                className="bench-btn bench-btn--sm bench-file-more"
                onClick={loadMoreList}
                disabled={listLoading}
              >
                {listLoading ? <LoaderCircle size={13} className="bench-spin" /> : null}
                加载更多文件…
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {selectedChoice ? (
        <>
          <div className="pathbar between bench-pathbar">
            <span className="path bench-row">
              <FileCode size={14} />
              <span className="ellipsis" title={selectedChoice.path}>
                {selectedChoice.path}
              </span>
              {selectedChoice.change ? (
                <span className={`bench-tag bench-tag--${changeTone(selectedChoice.change)}`}>
                  {selectedChoice.change}
                </span>
              ) : null}
            </span>
            <span className="bench-muted bench-mono">
              {target?.projectCode} · {shortHash(target?.commit)}
            </span>
          </div>

          {contentNotice ? <div className="bench-notice">{contentNotice}</div> : null}
          {fileError ? (
            <div className="bench-error">
              <span>{fileError}</span>
              <button
                type="button"
                className="bench-btn bench-btn--sm"
                onClick={fileData?.nextLine != null ? loadMoreFile : () => setFileReloadKey((key) => key + 1)}
              >
                重试
              </button>
            </div>
          ) : null}
          {fileLoading ? (
            <div className="bench-loading">
              <LoaderCircle size={16} className="bench-spin" />
              正在读取 {selectedChoice.path}…
            </div>
          ) : null}

          {!fileLoading && fileData ? (
            <>
              <section className="source" aria-label="文件内容">
                {fileData.lines.length === 0 ? (
                  <div className="bench-muted bench-pad">文件为空。</div>
                ) : (
                  fileData.lines.map((line, index) => (
                    <button
                      type="button"
                      key={line.number}
                      className="code-row"
                      aria-pressed={lineSelection.isSelected(index)}
                      title={`第 ${line.number} 行 · Shift 连选`}
                      onClick={(event) => lineSelection.select(index, event.shiftKey)}
                    >
                      <span className="number">{line.number}</span>
                      <span className="sign" />
                      <code>
                        <SyntaxText text={line.text} />
                      </code>
                    </button>
                  ))
                )}
              </section>
              <div className="codefooter between">
                <span className="bench-row bench-code-actions">
                  <code title={fileData.checksumSha256}>
                    sha256 {shortHash(fileData.checksumSha256, 16)}
                  </code>
                  {lineSelection.selection ? (
                    <code className="bench-selection-label">
                      {selectionRangeLabel(lineSelection.selection, activeLineNumbers)}
                    </code>
                  ) : null}
                </span>
                <span className="bench-row">
                  {fileData.truncated ? <span className="bench-muted">已截断</span> : null}
                  {fileData.nextLine != null ? (
                    <button
                      type="button"
                      className="bench-btn bench-btn--sm"
                      onClick={loadMoreFile}
                      disabled={fileMoreLoading}
                    >
                      {fileMoreLoading ? <LoaderCircle size={13} className="bench-spin" /> : null}
                      加载更多行…
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="bench-btn bench-btn--sm"
                    onClick={quoteSelected}
                    disabled={!canQuote}
                    title={canQuote ? '引用所选代码到草稿' : '先点击（或 Shift 连选）代码行'}
                  >
                    <MessageSquare size={13} aria-hidden="true" />
                    引用代码
                  </button>
                  <span className="bench-muted">{fileData.lines.length} 行</span>
                </span>
              </div>
            </>
          ) : null}

          {!fileLoading && previewRows ? (
            <>
              <section className="source" aria-label="补丁预览">
                <div className="hunk">@@ {selectedChoice.path} @@ · 交付补丁证据</div>
                {previewRows.length === 0 ? (
                  <div className="bench-muted bench-pad">该补丁没有可显示的行。</div>
                ) : (
                  previewRows.map((row, index) => {
                    const kindClass =
                      row.kind === 'add' ? 'added' : row.kind === 'delete' ? 'removed' : ''
                    const sign = row.kind === 'add' ? '+' : row.kind === 'delete' ? '−' : ''
                    const lineNumber = row.newLine ?? row.oldLine ?? index + 1
                    return (
                      <button
                        type="button"
                        key={`${row.oldLine ?? 'x'}-${row.newLine ?? 'x'}-${index}`}
                        className={`code-row ${kindClass}`}
                        aria-pressed={lineSelection.isSelected(index)}
                        title={`第 ${lineNumber} 行 · Shift 连选`}
                        onClick={(event) => lineSelection.select(index, event.shiftKey)}
                      >
                        <span className="number">{lineNumber}</span>
                        <span className="sign">{sign}</span>
                        <code>
                          <SyntaxText text={row.text} />
                        </code>
                      </button>
                    )
                  })
                )}
              </section>
              <div className="codefooter between">
                <span className="bench-row bench-code-actions">
                  <code>{selectedChoice.path}</code>
                  {lineSelection.selection ? (
                    <code className="bench-selection-label">
                      {selectionRangeLabel(lineSelection.selection, activeLineNumbers)}
                    </code>
                  ) : null}
                </span>
                <span className="bench-row">
                  <button
                    type="button"
                    className="bench-btn bench-btn--sm"
                    onClick={quoteSelected}
                    disabled={!canQuote}
                    title={canQuote ? '引用所选代码到草稿' : '先点击（或 Shift 连选）代码行'}
                  >
                    <MessageSquare size={13} aria-hidden="true" />
                    引用代码
                  </button>
                  <span className="bench-muted">补丁预览 · {previewRows.length} 行</span>
                </span>
              </div>
            </>
          ) : null}

          {!fileLoading && !fileError && !fileData && !previewRows && contentNotice ? (
            <div className="bench-meta-card">
              <dl className="bench-kv">
                <div>
                  <dt>文件</dt>
                  <dd className="bench-mono">{selectedChoice.path}</dd>
                </div>
                <div>
                  <dt>状态</dt>
                  <dd>{selectedChoice.change || '—'}</dd>
                </div>
                <div>
                  <dt>变更</dt>
                  <dd>
                    <span className="counts">
                      <b>+{selectedChoice.additions}</b>
                      <b>−{selectedChoice.deletions}</b>
                    </span>
                  </dd>
                </div>
                <div>
                  <dt>执行尝试</dt>
                  <dd className="bench-mono">
                    {selectedChoice.ref?.attemptId
                      ? shortId(selectedChoice.ref.attemptId, 14)
                      : '—'}
                  </dd>
                </div>
                <div>
                  <dt>补丁摘要</dt>
                  <dd className="bench-mono" title={selectedChoice.ref?.patchHash || ''}>
                    {shortHash(selectedChoice.ref?.patchHash, 14)}
                  </dd>
                </div>
                <div>
                  <dt>步骤</dt>
                  <dd>{selectedChoice.ref?.stepTitle || '—'}</dd>
                </div>
              </dl>
            </div>
          ) : null}

          {!fileLoading && !fileError && !fileData && !previewRows && !contentNotice ? (
            <div className="bench-empty bench-empty--compact">
              <strong>没有可显示的文本内容</strong>
              <p>文件可能是二进制、证据已过期，或当前版本只提供元数据。</p>
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  )
}
