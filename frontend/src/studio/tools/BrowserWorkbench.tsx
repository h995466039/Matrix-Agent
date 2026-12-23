import { useMemo, useState } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  CornerDownLeft,
  FileText,
  Globe,
  LoaderCircle,
  MessageSquare,
  MousePointer2,
  RefreshCw,
  RotateCw,
  SquareTerminal,
  Wifi,
  X,
} from 'lucide-react'
import {
  P2ApiError,
  makeScope,
  p2Api,
  type BrowserActionName,
  type BrowserRecord,
  type BrowserView,
} from '../../features/studio/p2/p2Api'
import { useStudio, useStudioActions, useStudioStore } from '../store'
import {
  NoConversation,
  Notice,
  Pill,
  ProjectSelect,
  toolError,
  toolErrorBrief,
  useConversationProjection,
  useFeatureFlag,
  useProjectSelection,
  useToolProjects,
  useToolToast,
  type PillTone,
} from './shared'

type RecordKindFilter = 'all' | 'console' | 'network' | 'selection' | 'comment'
type BrowserBusy =
  | 'open'
  | 'back'
  | 'forward'
  | 'refresh'
  | 'close'
  | 'select'
  | 'comment'
  | 'records'
  | 'more'
  | null

const RECORD_KINDS: Array<{ value: RecordKindFilter; label: string }> = [
  { value: 'all', label: '全部类型' },
  { value: 'console', label: 'Console' },
  { value: 'network', label: 'Network' },
  { value: 'selection', label: '选区' },
  { value: 'comment', label: '注释' },
]

function recordKindLabel(kind: string): string {
  if (kind === 'console') return 'Console'
  if (kind === 'network') return 'Network'
  if (kind === 'selection') return '选区'
  if (kind === 'comment') return '注释'
  return kind || '记录'
}

function recordKindTone(record: BrowserRecord): PillTone {
  if (record.kind === 'network') {
    return record.status !== undefined && record.status >= 400 ? 'danger' : 'blue'
  }
  if (record.kind === 'console') {
    if (record.level === 'error') return 'danger'
    if (record.level === 'warn' || record.level === 'warning') return 'warn'
    return 'neutral'
  }
  if (record.kind === 'selection') return 'lilac'
  if (record.kind === 'comment') return 'accent'
  return 'neutral'
}

function RecordKindIcon({ kind }: { kind: string }) {
  if (kind === 'network') return <Wifi size={13} aria-hidden="true" />
  if (kind === 'console') return <SquareTerminal size={13} aria-hidden="true" />
  if (kind === 'selection') return <MousePointer2 size={13} aria-hidden="true" />
  if (kind === 'comment') return <MessageSquare size={13} aria-hidden="true" />
  return <Globe size={13} aria-hidden="true" />
}

function recordSummary(record: BrowserRecord): string {
  if (record.kind === 'network') {
    const status = record.status !== undefined ? ` · ${record.status}` : ''
    const duration = record.durationMs !== undefined ? ` · ${record.durationMs}ms` : ''
    return `${record.method ?? 'GET'} ${record.url ?? ''}${status}${duration}`
  }
  if (record.kind === 'console') return record.text ?? '(空)'
  if (record.kind === 'selection') return record.selector ? `选择器 ${record.selector}` : '元素选区'
  if (record.kind === 'comment') return record.comment ?? '(空注释)'
  return record.text ?? record.url ?? ''
}

function oneLine(value: string | undefined): string {
  return (value ?? '').replace(/\s*\r?\n\s*/g, ' ').trim()
}

/** Markdown quote block appended to the active conversation draft. */
function recordQuote(record: BrowserRecord): string {
  if (record.kind === 'network') {
    const status = record.status !== undefined ? ` → ${record.status}` : ''
    const duration = record.durationMs !== undefined ? ` (${record.durationMs}ms)` : ''
    return `> [浏览器 · network] ${record.method ?? 'GET'} ${oneLine(record.url)}${status}${duration}`
  }
  if (record.kind === 'console') return `> [浏览器 · console] ${oneLine(record.text)}`
  if (record.kind === 'selection') return `> [浏览器 · selection] ${oneLine(record.selector ?? '')}`
  if (record.kind === 'comment') {
    const selector = record.selector ? ` ${oneLine(record.selector)}:` : ''
    return `> [浏览器 · comment]${selector} ${oneLine(record.comment)}`
  }
  return `> [浏览器 · ${record.kind}] ${oneLine(record.text ?? record.url)}`
}

export default function BrowserWorkbench({ conversationId }: { conversationId: string | null }) {
  if (!conversationId) {
    return <NoConversation detail="打开一个会话后即可使用浏览器工作台。" />
  }
  return <BrowserPanel key={conversationId} conversationId={conversationId} />
}

function BrowserPanel({ conversationId }: { conversationId: string }) {
  const projection = useConversationProjection(conversationId)
  const projects = useToolProjects(projection)
  const [projectId, selectProject] = useProjectSelection(projects)
  const enabled = useFeatureFlag('browser')
  const toast = useToolToast()
  const actions = useStudioActions()
  const store = useStudioStore()
  const activeTab = useStudio((state) => state.activeTab)

  const [url, setUrl] = useState('')
  const [view, setView] = useState<BrowserView | null>(null)
  const [records, setRecords] = useState<BrowserRecord[]>([])
  const [nextAfter, setNextAfter] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [kind, setKind] = useState<RecordKindFilter>('all')
  const [selectedSeq, setSelectedSeq] = useState<number | null>(null)
  const [selector, setSelector] = useState('')
  const [comment, setComment] = useState('')
  const [busy, setBusy] = useState<BrowserBusy>(null)
  const [error, setError] = useState<string | null>(null)
  const [recordError, setRecordError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const selectedRecord = useMemo(
    () => (selectedSeq === null ? null : records.find((record) => record.seq === selectedSeq) ?? null),
    [records, selectedSeq],
  )
  const isActiveConversation = activeTab === conversationId
  const viewOpen = view !== null && view.state !== 'closed'

  /** Loads records for one page revision; failures stay local to the records section. */
  const loadRecords = async (
    target: BrowserView,
    mode: 'replace' | 'append',
    filter: RecordKindFilter,
    after = 0,
  ): Promise<void> => {
    try {
      const res = await p2Api.browserRecords(conversationId, target.browserId, {
        pageRevision: target.pageRevision,
        ...(filter === 'all' ? {} : { kind: filter }),
        ...(mode === 'append' && after > 0 ? { after } : {}),
      })
      setRecords((prev) => {
        if (mode === 'replace') return res.records
        const seen = new Set(prev.map((item) => item.seq))
        return [...prev, ...res.records.filter((item) => !seen.has(item.seq))]
      })
      setNextAfter(res.nextAfter)
      setHasMore(res.records.length > 0)
      setRecordError(null)
    } catch (err) {
      setRecordError(toolError(err))
    }
  }

  const handleActionError = async (title: string, err: unknown, currentView: BrowserView | null) => {
    setError(toolError(err))
    if (err instanceof P2ApiError && err.status === 409) {
      toast.warn('页面状态已变化', toolErrorBrief(err))
      if (currentView) {
        try {
          const fresh = await p2Api.getBrowser(conversationId, currentView.browserId)
          setView(fresh)
          setUrl(fresh.url)
          setSelectedSeq(null)
          await loadRecords(fresh, 'replace', kind)
        } catch {
          // keep the inline error from the original action
        }
      }
      return
    }
    toast.error(title, err)
  }

  const openPage = async () => {
    if (busy || !enabled) return
    const target = url.trim()
    if (!target) {
      toast.warn('请输入网址', '例如 https://example.com/')
      return
    }
    const current = view && view.state !== 'closed' ? view : null
    if (!current && !projectId) {
      toast.warn('没有可用项目', '请先在会话中添加项目，再打开页面。')
      return
    }
    setBusy('open')
    setError(null)
    setNotice(null)
    try {
      const next = current
        ? await p2Api.browserAction(conversationId, current.browserId, {
            pageRevision: current.pageRevision,
            action: 'navigate',
            url: target,
          })
        : await p2Api.createBrowser(conversationId, makeScope(conversationId, projectId), target)
      setView(next)
      setUrl(next.url)
      setSelectedSeq(null)
      setNotice(current ? `已导航到 ${next.title || next.url}。` : `已打开 ${next.title || next.url}。`)
      toast.success(
        current ? '已导航' : '已打开页面',
        `${next.title || next.url} · 修订 ${next.pageRevision}`,
      )
      await loadRecords(next, 'replace', kind)
    } catch (err) {
      await handleActionError('打开页面失败', err, view)
    } finally {
      setBusy(null)
    }
  }

  const runAction = async (
    action: Extract<BrowserActionName, 'back' | 'forward' | 'refresh' | 'close'>,
    doneLabel: string,
  ) => {
    if (!view || view.state === 'closed' || busy) return
    const current = view
    setBusy(action)
    setError(null)
    setNotice(null)
    try {
      const next = await p2Api.browserAction(conversationId, current.browserId, {
        pageRevision: current.pageRevision,
        action,
      })
      setView(next)
      setSelectedSeq(null)
      if (action !== 'close') setUrl(next.url)
      setNotice(action === 'close' ? '页面已关闭。可输入新网址重新打开。' : doneLabel)
      if (action === 'close') toast.info('页面已关闭', next.browserId)
      await loadRecords(next, 'replace', kind)
    } catch (err) {
      await handleActionError('浏览器操作失败', err, current)
    } finally {
      setBusy(null)
    }
  }

  const selectElement = async () => {
    if (!view || view.state === 'closed' || busy) return
    const current = view
    const sel = selector.trim()
    if (!sel) {
      toast.warn('请输入选择器', '例如 #checkout 或 .price')
      return
    }
    setBusy('select')
    setError(null)
    setNotice(null)
    try {
      const next = await p2Api.browserAction(conversationId, current.browserId, {
        pageRevision: current.pageRevision,
        action: 'select',
        selector: sel,
      })
      setView(next)
      setSelectedSeq(null)
      setKind('all')
      setNotice(`已选取元素 ${sel}。`)
      toast.success('已选取元素', sel)
      await loadRecords(next, 'replace', 'all')
    } catch (err) {
      await handleActionError('选取元素失败', err, current)
    } finally {
      setBusy(null)
    }
  }

  const addComment = async () => {
    if (!view || view.state === 'closed' || busy) return
    const current = view
    const text = comment.trim()
    if (!text) {
      toast.warn('请填写注释', '输入要附加到当前页面的注释内容。')
      return
    }
    const sel = selector.trim()
    setBusy('comment')
    setError(null)
    setNotice(null)
    try {
      const next = await p2Api.browserAction(conversationId, current.browserId, {
        pageRevision: current.pageRevision,
        action: 'comment',
        comment: text,
        ...(sel ? { selector: sel } : {}),
      })
      setView(next)
      setComment('')
      setSelectedSeq(null)
      setKind('all')
      setNotice(sel ? `已添加注释（${sel}）。` : '已添加页面注释。')
      toast.success('注释已添加', sel || undefined)
      await loadRecords(next, 'replace', 'all')
    } catch (err) {
      await handleActionError('添加注释失败', err, current)
    } finally {
      setBusy(null)
    }
  }

  const changeKind = async (nextKind: RecordKindFilter) => {
    setKind(nextKind)
    setSelectedSeq(null)
    if (!view || busy) return
    setBusy('records')
    await loadRecords(view, 'replace', nextKind)
    setBusy(null)
  }

  const refreshRecords = async () => {
    if (!view || busy) return
    setBusy('records')
    await loadRecords(view, 'replace', kind)
    setBusy(null)
  }

  const loadMore = async () => {
    if (!view || busy || !hasMore) return
    setBusy('more')
    await loadRecords(view, 'append', kind, nextAfter)
    setBusy(null)
  }

  const insertToDraft = () => {
    if (!selectedRecord) return
    if (!isActiveConversation) {
      toast.warn('无法带入草稿', '当前会话不在活动页签。')
      return
    }
    const quote = recordQuote(selectedRecord)
    const currentBody = store.getState().drafts[conversationId]?.body ?? ''
    const trimmed = currentBody.replace(/\s+$/, '')
    actions.updateDraft(conversationId, { body: trimmed ? `${trimmed}\n\n${quote}` : quote })
    toast.success('已带入草稿', '记录摘录已追加到当前会话草稿。')
  }

  if (!enabled) {
    return (
      <div className="mt">
        <div className="mt-empty" role="status">
          <span className="mt-empty__icon">
            <Globe size={22} aria-hidden="true" />
          </span>
          <strong>浏览器不可用</strong>
          <span>当前服务未启用浏览器能力。</span>
        </div>
      </div>
    )
  }

  const busyNow = busy !== null

  return (
    <div className="mt" aria-label="浏览器工作台">
      <div className="mt-bar">
        <ProjectSelect
          projects={projects}
          value={projectId}
          onChange={selectProject}
          disabled={busyNow || viewOpen}
          label="项目（页面作用域）"
        />
        <span className="mt-grow" />
        {view ? <Pill tone={view.state === 'closed' ? 'neutral' : 'ok'}>{view.browserId}</Pill> : null}
      </div>

      <form
        className="mt-browser-bar"
        onSubmit={(event) => {
          event.preventDefault()
          void openPage()
        }}
      >
        <div className="mt-browser-nav">
          <button
            type="button"
            className="mt-icon-btn"
            onClick={() => void runAction('back', '已后退。')}
            disabled={!viewOpen || busyNow}
            aria-label="后退"
            title="后退"
          >
            <ArrowLeft size={15} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="mt-icon-btn"
            onClick={() => void runAction('forward', '已前进。')}
            disabled={!viewOpen || busyNow}
            aria-label="前进"
            title="前进"
          >
            <ArrowRight size={15} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="mt-icon-btn"
            onClick={() => void runAction('refresh', '页面已刷新。')}
            disabled={!viewOpen || busyNow}
            aria-label="刷新页面"
            title="刷新页面"
          >
            <RotateCw size={14} className={busy === 'refresh' ? 'mt-spin' : undefined} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="mt-icon-btn mt-icon-danger"
            onClick={() => void runAction('close', '')}
            disabled={!viewOpen || busyNow}
            aria-label="关闭页面"
            title="关闭页面"
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
        <input
          className="mt-input mt-browser-url"
          type="text"
          inputMode="url"
          value={url}
          onChange={(event) => setUrl(event.target.value)}
          placeholder="https://example.com/orders"
          aria-label="网址"
          autoComplete="off"
          spellCheck={false}
          disabled={busy === 'open'}
        />
        <button type="submit" className="mt-btn mt-primary" disabled={busyNow || url.trim().length === 0}>
          {busy === 'open' ? (
            <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
          ) : (
            <CornerDownLeft size={14} aria-hidden="true" />
          )}
          打开
        </button>
      </form>

      <div className="mt-scroll">
        {error ? <Notice tone="error">{error}</Notice> : null}

        {!view ? (
          <div className="mt-empty">
            <span className="mt-empty__icon">
              <Globe size={22} aria-hidden="true" />
            </span>
            <strong>还没有打开页面</strong>
            <span>
              {projects.length === 0
                ? '当前会话没有关联项目。请先在会话中添加项目，再打开网页。'
                : '输入网址并点击「打开」，页面会话与记录将绑定到所选项目。'}
            </span>
          </div>
        ) : (
          <>
            <div className="mt-viewport" data-closed={view.state === 'closed' ? 'true' : undefined}>
              <div className="mt-viewport__chrome" aria-hidden="true">
                <span className="mt-viewport__dot" />
                <span className="mt-viewport__dot" />
                <span className="mt-viewport__dot" />
                <span className="mt-viewport__addr">{view.url}</span>
              </div>
              <div className="mt-viewport__body">
                <div className="mt-row">
                  <span className="mt-viewport__icon">
                    <Globe size={20} aria-hidden="true" />
                  </span>
                  <span className="mt-grow" />
                  <Pill tone={view.state === 'closed' ? 'neutral' : 'ok'}>
                    {view.state === 'closed' ? '已关闭' : '已打开'}
                  </Pill>
                  <Pill tone="blue">页面修订 {view.pageRevision}</Pill>
                </div>
                <strong className="mt-viewport__title">{view.title || view.url}</strong>
                <code className="mt-viewport__url">{view.url}</code>
                <div className="mt-viewport__meta">
                  <span>
                    浏览器 <code>{view.browserId}</code>
                  </span>
                  <span>状态 {view.state ?? 'open'}</span>
                </div>
                <p className="mt-viewport__note">
                  页面由后端隔离浏览器维护，此处只展示页面元数据、批注与记录，不在前端加载外部网页。
                </p>
              </div>
            </div>

            {view.selection && (view.selection.selector || view.selection.comment) ? (
              <Notice tone="info">
                当前批注：
                {view.selection.selector ? <code>{view.selection.selector}</code> : null}
                {view.selection.selector && view.selection.comment ? ' · ' : ''}
                {view.selection.comment ?? ''}
              </Notice>
            ) : null}

            {notice ? <Notice tone="ok">{notice}</Notice> : null}

            {viewOpen ? (
              <section className="mt-card" aria-label="元素与注释">
                <div className="mt-card__head">
                  <h4 className="mt-title">
                    <MousePointer2 size={14} aria-hidden="true" /> 元素与注释
                  </h4>
                  <span className="mt-grow" />
                  <Pill tone="neutral">页面修订 {view.pageRevision}</Pill>
                </div>
                <div className="mt-form mt-form--compact">
                  <label className="mt-field">
                    <small>元素选择器（可选）</small>
                    <input
                      className="mt-input"
                      value={selector}
                      onChange={(event) => setSelector(event.target.value)}
                      placeholder="#checkout 或 .price"
                      aria-label="元素选择器"
                      maxLength={500}
                      disabled={busyNow}
                      autoComplete="off"
                      spellCheck={false}
                    />
                  </label>
                  <label className="mt-field">
                    <small>注释内容</small>
                    <input
                      className="mt-input"
                      value={comment}
                      onChange={(event) => setComment(event.target.value)}
                      placeholder="例如：按钮在窄屏下换行"
                      aria-label="注释内容"
                      maxLength={2000}
                      disabled={busyNow}
                      autoComplete="off"
                    />
                  </label>
                </div>
                <div className="mt-row">
                  <button
                    type="button"
                    className="mt-btn"
                    onClick={() => void selectElement()}
                    disabled={busyNow || selector.trim().length === 0}
                  >
                    {busy === 'select' ? (
                      <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                    ) : (
                      <MousePointer2 size={14} aria-hidden="true" />
                    )}
                    选取元素
                  </button>
                  <button
                    type="button"
                    className="mt-btn mt-primary"
                    onClick={() => void addComment()}
                    disabled={busyNow || comment.trim().length === 0}
                  >
                    {busy === 'comment' ? (
                      <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                    ) : (
                      <MessageSquare size={14} aria-hidden="true" />
                    )}
                    添加注释
                  </button>
                </div>
              </section>
            ) : null}

            <section className="mt-card" aria-label="页面记录">
              <div className="mt-card__head">
                <h4 className="mt-title">
                  <FileText size={14} aria-hidden="true" /> 页面记录
                  <Pill tone="neutral">{records.length}</Pill>
                </h4>
                <span className="mt-grow" />
                <select
                  className="mt-select mt-select--sm"
                  value={kind}
                  onChange={(event) => void changeKind(event.target.value as RecordKindFilter)}
                  aria-label="记录类型筛选"
                  disabled={busyNow}
                >
                  {RECORD_KINDS.map((item) => (
                    <option key={item.value} value={item.value}>
                      {item.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="mt-icon-btn"
                  onClick={() => void refreshRecords()}
                  disabled={busyNow}
                  aria-label="刷新页面记录"
                  title="刷新记录"
                >
                  <RefreshCw
                    size={14}
                    className={busy === 'records' ? 'mt-spin' : undefined}
                    aria-hidden="true"
                  />
                </button>
              </div>

              {recordError ? <Notice tone="error">{recordError}</Notice> : null}

              {records.length === 0 ? (
                <p className="mt-muted mt-small">
                  {recordError
                    ? '页面记录读取失败。'
                    : kind === 'all'
                      ? '当前页面修订暂无记录。'
                      : '此类型下没有记录，试试切换为“全部类型”。'}
                </p>
              ) : (
                <ul className="mt-list">
                  {records.map((record) => (
                    <li key={record.seq}>
                      <button
                        type="button"
                        className="mt-record"
                        aria-pressed={selectedSeq === record.seq}
                        onClick={() => setSelectedSeq(selectedSeq === record.seq ? null : record.seq)}
                      >
                        <span className="mt-record__seq">#{record.seq}</span>
                        <RecordKindIcon kind={record.kind} />
                        <Pill tone={recordKindTone(record)}>{recordKindLabel(record.kind)}</Pill>
                        <span className="mt-record__text">{recordSummary(record)}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}

              {hasMore ? (
                <button
                  type="button"
                  className="mt-btn mt-btn--block"
                  onClick={() => void loadMore()}
                  disabled={busyNow}
                >
                  {busy === 'more' ? (
                    <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                  ) : null}
                  加载更多记录
                </button>
              ) : null}

              {selectedRecord ? (
                <div className="mt-record-detail">
                  <div className="mt-card__head">
                    <strong className="mt-small">
                      记录 #{selectedRecord.seq} · {recordKindLabel(selectedRecord.kind)}
                    </strong>
                    {selectedRecord.pageRevision !== undefined ? (
                      <Pill tone="blue">修订 {selectedRecord.pageRevision}</Pill>
                    ) : null}
                    <span className="mt-grow" />
                    <button
                      type="button"
                      className="mt-btn mt-primary"
                      onClick={insertToDraft}
                      disabled={!isActiveConversation}
                      title={isActiveConversation ? '追加到当前会话草稿' : '当前会话不在活动页签'}
                    >
                      <FileText size={14} aria-hidden="true" /> 带入草稿
                    </button>
                  </div>
                  <dl className="mt-facts">
                    {selectedRecord.kind ? (
                      <>
                        <dt>类型</dt>
                        <dd>{recordKindLabel(selectedRecord.kind)}</dd>
                      </>
                    ) : null}
                    {selectedRecord.url ? (
                      <>
                        <dt>URL</dt>
                        <dd>
                          <code>{selectedRecord.url}</code>
                        </dd>
                      </>
                    ) : null}
                    {selectedRecord.method || selectedRecord.status !== undefined ? (
                      <>
                        <dt>请求</dt>
                        <dd>
                          <code>
                            {selectedRecord.method ?? 'GET'}
                            {selectedRecord.status !== undefined ? ` · ${selectedRecord.status}` : ''}
                          </code>
                        </dd>
                      </>
                    ) : null}
                    {selectedRecord.durationMs !== undefined ? (
                      <>
                        <dt>耗时</dt>
                        <dd>{selectedRecord.durationMs} ms</dd>
                      </>
                    ) : null}
                    {selectedRecord.level ? (
                      <>
                        <dt>级别</dt>
                        <dd>{selectedRecord.level}</dd>
                      </>
                    ) : null}
                    {selectedRecord.text ? (
                      <>
                        <dt>内容</dt>
                        <dd>{selectedRecord.text}</dd>
                      </>
                    ) : null}
                    {selectedRecord.selector ? (
                      <>
                        <dt>选择器</dt>
                        <dd>
                          <code>{selectedRecord.selector}</code>
                        </dd>
                      </>
                    ) : null}
                    {selectedRecord.comment ? (
                      <>
                        <dt>注释</dt>
                        <dd>{selectedRecord.comment}</dd>
                      </>
                    ) : null}
                  </dl>
                  {!isActiveConversation ? (
                    <small className="mt-muted">只能把记录带入当前活动会话的草稿。</small>
                  ) : null}
                </div>
              ) : null}
            </section>
          </>
        )}
      </div>
    </div>
  )
}
