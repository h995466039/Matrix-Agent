import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  Check,
  FileCode,
  GitCompare,
  LoaderCircle,
  MessageSquare,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react'
import {
  getAttemptDiff,
  p1ErrorMessage,
  type P1AttemptDiff,
  type P1DiffRow,
} from '../../features/studio/p1/p1Api'
import {
  attemptDisplayName,
  attemptOutcomeLabel,
  changeEvidenceForAttempt,
  filesFromPatch,
  focusedAttempt,
  parsePatchRows,
  shortHash,
  sortedAttempts,
} from '../views/viewUtils'
import { useStudioActions, useStudioStore } from '../store'
import { ConfirmDialog } from '../components/ui'
import type { BenchPaneProps } from './DetailsTab'
import { useAttemptFocus } from './benchFocus'
import {
  SyntaxText,
  buildCodeQuote,
  selectionRangeLabel,
  useLineSelection,
  useQuoteToDraft,
} from './code'
import {
  buildReviewNoteDraftText,
  buildReviewNotesDraftText,
  createReviewNote,
  deleteReviewNote,
  listReviewNotes,
  reviewNoteLocation,
  reviewNoteRangeLabel,
  reviewNoteSideLabel,
  unresolvedReviewNotes,
  updateReviewNote,
  type ReviewNote,
  type ReviewNoteSide,
  type ReviewNotesSummary,
} from '../reviewNotesApi'

type NoteFilter = 'all' | 'open' | 'resolved' | 'stale'

interface NoteCardProps {
  note: ReviewNote
  variant: 'inline' | 'list'
  editing: boolean
  editBody: string
  busy: boolean
  onEditBodyChange: (value: string) => void
  onStartEdit: () => void
  onCancelEdit: () => void
  onSaveEdit: () => void
  onToggleState: () => void
  onDelete: () => void
  onQuote: () => void
  onJump: () => void
}

function DiffNoteCard({
  note,
  variant,
  editing,
  editBody,
  busy,
  onEditBodyChange,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
  onToggleState,
  onDelete,
  onQuote,
  onJump,
}: NoteCardProps) {
  return (
    <article
      className={`diff-note-card diff-note-card--${variant}${note.state === 'resolved' ? ' is-resolved' : ''}${note.stale ? ' is-stale' : ''}`}
      data-note-id={note.id}
    >
      <header className="diff-note-head">
        <button
          type="button"
          className="diff-note-location"
          title={`定位到 ${reviewNoteLocation(note)}`}
          onClick={onJump}
        >
          <MessageSquare size={12} aria-hidden="true" />
          <code title={note.path}>{note.path}</code>
          <span className={`diff-note-side diff-note-side--${note.side}`}>
            {reviewNoteSideLabel(note.side)} {reviewNoteRangeLabel(note)}
          </span>
        </button>
        <span className="diff-note-badges">
          {note.state === 'resolved' ? (
            <span className="diff-note-badge diff-note-badge--resolved">
              <Check size={11} aria-hidden="true" /> 已解决
            </span>
          ) : (
            <span className="diff-note-badge diff-note-badge--open">未解决</span>
          )}
          {note.stale ? (
            <span className="diff-note-badge diff-note-badge--stale" title={`基于旧版本 patch ${note.patchHash}`}>
              <AlertTriangle size={11} aria-hidden="true" /> 已过期，基于旧版本
            </span>
          ) : null}
        </span>
      </header>
      {editing ? (
        <div className="diff-note-edit">
          <textarea
            value={editBody}
            onChange={(event) => onEditBodyChange(event.target.value)}
            rows={3}
            maxLength={4000}
            aria-label="编辑批注"
          />
          <div className="diff-note-actions">
            <button
              type="button"
              className="bench-btn bench-btn--sm diff-note-accent"
              onClick={onSaveEdit}
              disabled={busy || !editBody.trim()}
            >
              {busy ? <LoaderCircle size={12} className="bench-spin" /> : <Check size={12} />}
              保存
            </button>
            <button type="button" className="bench-btn bench-btn--sm" onClick={onCancelEdit} disabled={busy}>
              <X size={12} /> 取消
            </button>
          </div>
        </div>
      ) : (
        <p className="diff-note-body">{note.body}</p>
      )}
      <footer className="diff-note-actions">
        <button type="button" className="bench-btn bench-btn--sm" onClick={onQuote} disabled={busy}>
          <MessageSquare size={12} /> 引用到草稿
        </button>
        <button type="button" className="bench-btn bench-btn--sm" onClick={onStartEdit} disabled={busy || editing}>
          <Pencil size={12} /> 编辑
        </button>
        <button type="button" className="bench-btn bench-btn--sm" onClick={onToggleState} disabled={busy}>
          {note.state === 'open' ? <Check size={12} /> : <RotateCcw size={12} />}
          {note.state === 'open' ? '标记解决' : '重新打开'}
        </button>
        <button
          type="button"
          className="bench-btn bench-btn--sm diff-note-danger"
          onClick={onDelete}
          disabled={busy}
        >
          {busy ? <LoaderCircle size={12} className="bench-spin" /> : <Trash2 size={12} />}
          删除
        </button>
      </footer>
    </article>
  )
}

export default function DiffTab({ projection, conversationId }: BenchPaneProps) {
  const actions = useStudioActions()
  const store = useStudioStore()
  const attempts = sortedAttempts(projection?.attempts)
  const [focus, setFocus] = useAttemptFocus('diff', conversationId)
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
  const loadedFileRef = useRef<string | null>(null)
  const sourceRef = useRef<HTMLElement | null>(null)
  const [pendingNote, setPendingNote] = useState<ReviewNote | null>(null)
  const notesSeq = useRef(0)
  const quoteToDraft = useQuoteToDraft(conversationId)

  const [notes, setNotes] = useState<ReviewNote[]>([])
  const [notesSummary, setNotesSummary] = useState<ReviewNotesSummary | null>(null)
  const [notesLoading, setNotesLoading] = useState(false)
  const [notesError, setNotesError] = useState<string | null>(null)
  const [noteFilter, setNoteFilter] = useState<NoteFilter>('all')
  const [noteFileScope, setNoteFileScope] = useState<'current' | 'all'>('current')
  const [noteLineQuery, setNoteLineQuery] = useState('')
  const [notesPanelOpen, setNotesPanelOpen] = useState(false)
  const [composerOpen, setComposerOpen] = useState(false)
  const [noteBody, setNoteBody] = useState('')
  const [noteSaving, setNoteSaving] = useState(false)
  const [noteActionError, setNoteActionError] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editBody, setEditBody] = useState('')
  const [busyNoteId, setBusyNoteId] = useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<ReviewNote | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)

  const selectedAttempt = focusedAttempt(attempts, focus, (attempt) =>
    Boolean(changeEvidenceForAttempt(projection, attempt.id)),
  )
  const evidence = selectedAttempt ? changeEvidenceForAttempt(projection, selectedAttempt.id) : null
  const files = evidence?.files?.length ? evidence.files : filesFromPatch(evidence?.patch)
  const selectedFile = focus?.path ? files.find((file) => file.path === focus.path) : files[0]
  const activeAttemptId = selectedAttempt?.id ?? null
  const activeProjectId = selectedAttempt?.projectId ?? null
  const activeFilePath = selectedFile?.path ?? null
  const patchHash = evidence?.patchHash ?? ''
  const localPatch = evidence?.patch ?? null
  const currentPatchHash = meta?.patchHash ?? evidence?.patchHash ?? ''
  const selectionKey = `${activeAttemptId ?? ''}|${activeFilePath ?? ''}|${currentPatchHash}|${reloadKey}`
  const lineSelection = useLineSelection(selectionKey)

  const checkPage = (page: P1AttemptDiff) => {
    if (
      page.attemptId !== activeAttemptId || page.projectId !== activeProjectId ||
      page.path !== activeFilePath || page.patchHash !== patchHash
    ) {
      throw new Error('返回的差异与当前选择的项目、执行记录或文件版本不一致，请重新加载。')
    }
  }

  useLayoutEffect(() => {
    const seq = ++requestSeq.current
    loadedFileRef.current = null
    setRows([])
    setNextCursor(null)
    setLoadingMore(false)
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
        loadedFileRef.current = activeFilePath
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
        checkPage(page)
        loadedFileRef.current = activeFilePath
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
          loadedFileRef.current = activeFilePath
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
  }, [conversationId, activeProjectId, activeAttemptId, activeFilePath, patchHash, localPatch, reloadKey])

  const loadNotes = useCallback(async () => {
    if (!conversationId) {
      setNotes([])
      setNotesSummary(null)
      setNotesError(null)
      setNotesLoading(false)
      return
    }
    const seq = ++notesSeq.current
    setNotesLoading(true)
    setNotesError(null)
    try {
      const data = await listReviewNotes(conversationId)
      if (seq !== notesSeq.current) return
      setNotes(data.notes)
      setNotesSummary(data.summary)
    } catch (caught) {
      if (seq !== notesSeq.current) return
      setNotesError(p1ErrorMessage(caught, 'zh'))
    } finally {
      if (seq === notesSeq.current) setNotesLoading(false)
    }
  }, [conversationId])

  useEffect(() => {
    if (activeAttemptId) void loadNotes()
  }, [loadNotes, reloadKey, activeAttemptId, currentPatchHash])

  const loadMore = () => {
    if (!conversationId || !selectedAttempt || !activeFilePath || !patchHash || !nextCursor || loadingMore) return
    const seq = requestSeq.current
    setError(null)
    setLoadingMore(true)
    getAttemptDiff(conversationId, selectedAttempt.id, {
      path: activeFilePath,
      patchHash,
      cursor: nextCursor,
      limit: 300,
    })
      .then((page) => {
        if (seq !== requestSeq.current) return
        checkPage(page)
        setRows((previous) => [...previous, ...page.rows])
        setNextCursor(page.nextCursor)
      })
      .catch((caught) => {
        if (seq === requestSeq.current) setError(p1ErrorMessage(caught, 'zh'))
      })
      .finally(() => {
        if (seq === requestSeq.current) setLoadingMore(false)
      })
  }

  const jumpToNote = (note: ReviewNote) => {
    if (note.stale) {
      actions.showToast('批注基于旧版本', '当前差异中的行号可能已变化。', 'info')
      return
    }
    setNoteLineQuery('')
    setFocus({ conversationId: note.conversationId, projectId: note.projectId, attemptId: note.attemptId, path: note.path })
    setPendingNote(note)
  }

  const selectLine = lineSelection.select
  useEffect(() => {
    if (loading || !rows.length || loadedFileRef.current !== activeFilePath) return
    if (pendingNote && (pendingNote.attemptId !== activeAttemptId || pendingNote.path !== activeFilePath)) return
    const line = pendingNote?.startLine ?? Number(noteLineQuery)
    if (!Number.isInteger(line) || line < 1) return
    const index = rows.findIndex((row) => {
      if (!pendingNote) return row.newLine === line || row.oldLine === line
      return (pendingNote.side === 'old' ? row.oldLine : row.newLine) === line
    })
    if (index < 0) {
      if (pendingNote) {
        actions.showToast('当前差异中未找到这一行', nextCursor ? '加载更多差异后再定位。' : reviewNoteLocation(pendingNote), 'info')
        setPendingNote(null)
      }
      return
    }
    const row = sourceRef.current?.querySelector<HTMLButtonElement>(`[data-row="${index}"]`)
    row?.scrollIntoView({ block: 'center', inline: 'nearest' })
    if (pendingNote) {
      selectLine(index, false)
      row?.focus({ preventScroll: true })
      setPendingNote(null)
    }
  }, [pendingNote, noteLineQuery, rows, activeAttemptId, activeFilePath, loading, nextCursor, actions, selectLine])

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

  let selectionTarget: { side: ReviewNoteSide; startLine: number; endLine: number } | null = null
  if (lineSelection.selection && rows.length > 0) {
    const picked = rows.slice(lineSelection.selection.first, lineSelection.selection.last + 1)
    const hasDelete = picked.some((row) => row.kind === 'delete')
    const hasAdd = picked.some((row) => row.kind === 'add')
    let side: ReviewNoteSide = hasDelete && !hasAdd ? 'old' : 'new'
    let pickedLines = picked
      .map((row) => (side === 'old' ? row.oldLine : row.newLine))
      .filter((line): line is number => typeof line === 'number')
    if (pickedLines.length === 0) {
      side = side === 'old' ? 'new' : 'old'
      pickedLines = picked
        .map((row) => (side === 'old' ? row.oldLine : row.newLine))
        .filter((line): line is number => typeof line === 'number')
    }
    if (pickedLines.length > 0) {
      selectionTarget = {
        side,
        startLine: Math.min(...pickedLines),
        endLine: Math.max(...pickedLines),
      }
    }
  }

  const appendDraftText = useCallback(
    (text: string, detail: string) => {
      if (!conversationId || !text.trim()) return
      const currentBody = store.getState().drafts[conversationId]?.body ?? ''
      actions.updateDraft(conversationId, { body: currentBody ? `${currentBody}\n\n${text}` : text })
      actions.showToast('已引用到草稿', detail, 'ok')
    },
    [actions, store, conversationId],
  )

  const saveNote = async () => {
    const body = noteBody.trim()
    if (!conversationId || !selectedFile || !selectedAttempt || !selectionTarget) {
      setNoteActionError('请先选择要批注的代码行。')
      return
    }
    if (!body) {
      setNoteActionError('请输入批注内容。')
      return
    }
    if (!currentPatchHash) {
      setNoteActionError('当前 Diff 缺少 patchHash，无法保存批注。')
      return
    }
    setNoteSaving(true)
    setNoteActionError(null)
    try {
      const created = await createReviewNote(conversationId, {
        projectId: selectedAttempt.projectId,
        attemptId: selectedAttempt.id,
        path: selectedFile.path,
        side: selectionTarget.side,
        startLine: selectionTarget.startLine,
        endLine: selectionTarget.endLine,
        patchHash: currentPatchHash,
        body,
      })
      await loadNotes()
      setNoteBody('')
      setComposerOpen(false)
      actions.showToast('已添加批注', reviewNoteLocation(created), 'ok')
    } catch (caught) {
      setNoteActionError(p1ErrorMessage(caught, 'zh'))
    } finally {
      setNoteSaving(false)
    }
  }

  const startEditNote = (note: ReviewNote) => {
    setEditingId(note.id)
    setEditBody(note.body)
    setNotesError(null)
  }

  const saveEditNote = async (note: ReviewNote) => {
    if (!conversationId) return
    const body = editBody.trim()
    if (!body) {
      setNotesError('批注内容不能为空。')
      return
    }
    setBusyNoteId(note.id)
    setNotesError(null)
    try {
      await updateReviewNote(conversationId, note.id, { body })
      setEditingId(null)
      setEditBody('')
      await loadNotes()
    } catch (caught) {
      setNotesError(p1ErrorMessage(caught, 'zh'))
    } finally {
      setBusyNoteId(null)
    }
  }

  const toggleNoteState = async (note: ReviewNote) => {
    if (!conversationId) return
    setBusyNoteId(note.id)
    setNotesError(null)
    try {
      const nextState = note.state === 'open' ? 'resolved' : 'open'
      await updateReviewNote(conversationId, note.id, { state: nextState })
      await loadNotes()
      actions.showToast(nextState === 'resolved' ? '批注已解决' : '批注已重新打开', reviewNoteLocation(note), 'ok')
    } catch (caught) {
      setNotesError(p1ErrorMessage(caught, 'zh'))
    } finally {
      setBusyNoteId(null)
    }
  }

  const removeNote = async (note: ReviewNote) => {
    if (!conversationId || busyNoteId) return
    setBusyNoteId(note.id)
    setDeleteError(null)
    try {
      await deleteReviewNote(conversationId, note.id)
      if (editingId === note.id) {
        setEditingId(null)
        setEditBody('')
      }
      setDeleteTarget(null)
      setNotes((previous) => previous.filter((entry) => entry.id !== note.id))
      setNotesSummary(null)
      await loadNotes()
      actions.showToast('已删除批注', reviewNoteLocation(note), 'ok')
    } catch (caught) {
      setDeleteError(p1ErrorMessage(caught, 'zh'))
    } finally {
      setBusyNoteId(null)
    }
  }

  const quoteNote = (note: ReviewNote) => {
    appendDraftText(buildReviewNoteDraftText(note), reviewNoteLocation(note))
  }

  const quoteAllUnresolved = () => {
    const openNotes = unresolvedReviewNotes(notes)
    if (openNotes.length === 0) return
    appendDraftText(
      buildReviewNotesDraftText(openNotes),
      `${openNotes.length} 条未解决批注 · 不会自动发送`,
    )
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
  const baseCommit = meta?.baseCommit || evidence?.baseCommit || selectedAttempt?.baseCommit || ''
  const headCommit = meta?.commit || evidence?.commit || selectedAttempt?.headCommit || ''
  const effectivePatchHash = meta?.patchHash ?? evidence?.patchHash ?? ''
  const openNotes = unresolvedReviewNotes(notes)
  const openNotesCount = notesSummary?.unresolved ?? openNotes.length
  const staleNotesCount = notes.filter((note) => note.stale).length

  const matchesNoteFilter = (note: ReviewNote): boolean => {
    if (noteFilter === 'open' && note.state !== 'open') return false
    if (noteFilter === 'resolved' && note.state !== 'resolved') return false
    if (noteFilter === 'stale' && !note.stale) return false
    return true
  }

  const inlineAnchors = new Map<number, ReviewNote[]>()
  rows.forEach((row, index) => {
    for (const note of notes) {
      if (note.attemptId !== activeAttemptId || note.path !== activeFilePath) continue
      if (!matchesNoteFilter(note)) continue
      const sideLine = note.side === 'old' ? row.oldLine : row.newLine
      if (sideLine !== null && sideLine === note.endLine) {
        const bucket = inlineAnchors.get(index)
        if (bucket) bucket.push(note)
        else inlineAnchors.set(index, [note])
      }
    }
  })

  const lineFilter = noteLineQuery.trim() === '' ? null : Number(noteLineQuery)
  const filteredNotes = notes.filter((note) => {
    if (noteFileScope === 'current' && (note.attemptId !== activeAttemptId || note.path !== activeFilePath)) {
      return false
    }
    if (!matchesNoteFilter(note)) return false
    if (lineFilter !== null && Number.isFinite(lineFilter)) {
      if (lineFilter < note.startLine || lineFilter > note.endLine) return false
    }
    return true
  })

  const renderNoteCard = (note: ReviewNote, variant: 'inline' | 'list') => (
    <DiffNoteCard
      key={note.id}
      note={note}
      variant={variant}
      editing={editingId === note.id}
      editBody={editBody}
      busy={busyNoteId !== null}
      onEditBodyChange={setEditBody}
      onStartEdit={() => startEditNote(note)}
      onCancelEdit={() => {
        setEditingId(null)
        setEditBody('')
      }}
      onSaveEdit={() => void saveEditNote(note)}
      onToggleState={() => void toggleNoteState(note)}
      onDelete={() => {
        setDeleteTarget(note)
        setDeleteError(null)
      }}
      onJump={() => jumpToNote(note)}
      onQuote={() => quoteNote(note)}
    />
  )

  return (
    <div className="bench-pane bench-diff">
      {deleteTarget ? (
        <ConfirmDialog
          title="删除这条批注？"
          message={reviewNoteLocation(deleteTarget)}
          confirmLabel="删除这条批注"
          cancelLabel="保留批注"
          tone="danger"
          busy={busyNoteId !== null}
          error={deleteError}
          onClose={() => setDeleteTarget(null)}
          onConfirm={() => void removeNote(deleteTarget)}
        >
          <blockquote className="diff-delete-preview">{deleteTarget.body}</blockquote>
          <p>{editingId === deleteTarget.id ? '正在编辑的内容会一并丢弃。' : ''}删除后无法撤销。</p>
        </ConfirmDialog>
      ) : null}
      <div className="bench-toolbar">
        <label className="bench-select">
          <span>尝试</span>
          <select
            value={activeAttemptId ?? ''}
            onChange={(event) => {
              setFocus({ conversationId, attemptId: event.target.value })
              setPendingNote(null)
            }}
          >
            {!selectedAttempt ? <option value="" disabled>请选择执行记录</option> : null}
            {attempts.map((attempt) => (
              <option key={attempt.id} value={attempt.id}>
                {attemptDisplayName(attempt, projection)} · {attemptOutcomeLabel(attempt.outcome)}
                {changeEvidenceForAttempt(projection, attempt.id) ? ' · 有改动' : ''}
              </option>
            ))}
          </select>
        </label>
        {files.length > 1 || (files.length > 0 && !selectedFile) ? (
          <label className="bench-select">
            <span>文件</span>
            <select
              value={activeFilePath ?? ''}
              onChange={(event) => {
                setPendingNote(null)
                setFocus({ conversationId, attemptId: activeAttemptId, path: event.target.value })
              }}
            >
              {!selectedFile ? <option value="" disabled>请选择文件</option> : null}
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
          {!selectedAttempt ? (
            <strong>该项目的执行记录不可用，请重新选择。</strong>
          ) : focus?.path ? (
            <strong>本次执行没有文件 {focus.path} 的改动，请重新选择。</strong>
          ) : (
            <>
              <strong>该尝试没有文件改动</strong>
              <p>只读步骤或尚未产生变更的尝试不会生成 Diff。请选择带有改动证据的尝试。</p>
            </>
          )}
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
                onClick={nextCursor ? loadMore : () => setReloadKey((key) => key + 1)}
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

          <div className="diff-notes-bar">
            <div className="diff-notes-summary">
              <span className="diff-notes-title">
                <MessageSquare size={13} aria-hidden="true" />
                <span>
                  未解决 <b>{openNotesCount}</b>{notesSummary ? `/${notesSummary.total}` : ''}
                  {staleNotesCount ? ` · 已过期 ${staleNotesCount}` : ''}
                </span>
                {notesLoading ? <LoaderCircle size={12} className="bench-spin" /> : null}
              </span>
              <button
                type="button"
                className="bench-btn bench-btn--sm diff-notes-toggle"
                onClick={() => setNotesPanelOpen((open) => !open)}
                aria-expanded={notesPanelOpen}
              >
                {notesPanelOpen ? '收起列表' : `批注列表 ${filteredNotes.length}`}
              </button>
            </div>
            <span className="diff-notes-filters">
              <select
                aria-label="按状态过滤批注"
                value={noteFilter}
                onChange={(event) => setNoteFilter(event.target.value as NoteFilter)}
              >
                <option value="all">全部状态</option>
                <option value="open">未解决</option>
                <option value="resolved">已解决</option>
                <option value="stale">已过期</option>
              </select>
              <select
                aria-label="按文件过滤批注"
                value={noteFileScope}
                onChange={(event) => setNoteFileScope(event.target.value as 'current' | 'all')}
              >
                <option value="current">当前文件</option>
                <option value="all">全部文件</option>
              </select>
              <input
                type="number"
                min={1}
                value={noteLineQuery}
                onChange={(event) => setNoteLineQuery(event.target.value)}
                placeholder="行号"
                aria-label="按行号过滤批注"
              />
              <button
                type="button"
                className="bench-btn bench-btn--sm diff-note-accent"
                onClick={quoteAllUnresolved}
                disabled={openNotes.length === 0}
                title="将全部未解决批注加入草稿（不会自动发送）"
              >
                <MessageSquare size={12} /> 引用全部未解决 ({openNotes.length})
              </button>
            </span>
          </div>
          {notesError ? (
            <div className="bench-error">
              <span>{notesError}</span>
              <button type="button" className="bench-btn bench-btn--sm" onClick={() => void loadNotes()}>
                重试
              </button>
            </div>
          ) : null}

          {composerOpen ? (
            <section className="diff-note-composer" aria-label="添加 Diff 批注">
              <div className="diff-note-composer-head">
                <strong>
                  <Plus size={13} aria-hidden="true" /> 添加批注
                </strong>
                {selectionTarget ? (
                  <code className="diff-note-composer-range">
                    {selectedFile.path} · {reviewNoteSideLabel(selectionTarget.side)} L
                    {selectionTarget.startLine}
                    {selectionTarget.startLine === selectionTarget.endLine
                      ? ''
                      : `–L${selectionTarget.endLine}`}
                  </code>
                ) : (
                  <span className="bench-muted">请先在 Diff 中选择单行或 Shift 连选多行</span>
                )}
              </div>
              <textarea
                value={noteBody}
                onChange={(event) => setNoteBody(event.target.value)}
                placeholder="写下针对所选代码的批注（仅保存，不会自动发送）"
                rows={3}
                maxLength={4000}
                aria-label="批注内容"
              />
              {noteActionError ? (
                <div className="diff-note-error" role="alert">
                  {noteActionError}
                </div>
              ) : null}
              <div className="diff-note-actions">
                <button
                  type="button"
                  className="bench-btn bench-btn--sm diff-note-accent"
                  onClick={() => void saveNote()}
                  disabled={!selectionTarget || !noteBody.trim() || noteSaving}
                >
                  {noteSaving ? <LoaderCircle size={12} className="bench-spin" /> : <Check size={12} />}
                  保存批注
                </button>
                <button
                  type="button"
                  className="bench-btn bench-btn--sm"
                  onClick={() => {
                    setComposerOpen(false)
                    setNoteActionError(null)
                  }}
                  disabled={noteSaving}
                >
                  <X size={12} /> 取消
                </button>
              </div>
            </section>
          ) : null}

          {!loading && rows.length > 0 ? (
            <section className="source" ref={sourceRef} aria-label="Diff 内容">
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
                const anchored = inlineAnchors.get(index) ?? []
                return (
                  <Fragment key={`${row.oldLine ?? 'x'}-${row.newLine ?? 'x'}-${index}`}>
                    <button
                      type="button"
                      className={`code-row ${kindClass}`}
                      aria-pressed={lineSelection.isSelected(index)}
                      data-row={index}
                      title={`${title} · Shift 连选`}
                      onClick={(event) => lineSelection.select(index, event.shiftKey)}
                    >
                      <span className="number">{lineNumber}</span>
                      <span className="sign">{sign}</span>
                      <code>
                        <SyntaxText text={row.text} />
                      </code>
                    </button>
                    {anchored.map((note) => (
                      <div className="diff-inline-note" key={note.id}>
                        {renderNoteCard(note, 'inline')}
                      </div>
                    ))}
                  </Fragment>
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
          ) : (
            <div className="source bench-empty">
              {!loading && !error ? (
                <>
                  <strong>没有可显示的差异行</strong>
                  <p>{evidence ? '该文件可能为空补丁或二进制文件。' : '该尝试缺少改动证据。'}</p>
                </>
              ) : null}
            </div>
          )}

          {notesPanelOpen ? (
            <section className="diff-notes-panel" aria-label="Diff 批注列表">
              {filteredNotes.length === 0 ? (
                <p className="bench-muted diff-notes-empty">
                  {notes.length === 0
                    ? '尚无批注。选择代码行后点击“添加批注”。'
                    : '当前筛选条件下没有批注。'}
                </p>
              ) : (
                filteredNotes.map((note) => renderNoteCard(note, 'list'))
              )}
            </section>
          ) : null}

          <div className="codefooter between">
            <code style={{ minInlineSize: '20ch' }} title={effectivePatchHash ? `patch ${effectivePatchHash}` : undefined}>
              {loading ? '正在核对版本…' : error && !meta ? '差异未加载' : (
                <>{fallbackNotice ? '本地补丁 · ' : ''}{shortHash(baseCommit)} → {shortHash(headCommit)}</>
              )}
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
                onClick={() => {
                  setComposerOpen(true)
                  setNoteActionError(null)
                }}
                disabled={!selectionTarget}
                title={selectionTarget ? '为所选代码行添加批注' : '先点击（或 Shift 连选）代码行'}
              >
                <Plus size={13} aria-hidden="true" />
                添加批注
              </button>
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
