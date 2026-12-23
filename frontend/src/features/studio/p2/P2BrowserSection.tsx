import { useState } from 'react'
import type { FormEvent } from 'react'
import { makeScope, p2Api, t } from './p2Api'
import type { BrowserActionName, BrowserActionRequest, BrowserRecord, BrowserView } from './p2Api'
import { ErrorNotice, Field, Hint, Notice, useAction, useNotify } from './p2Shared'
import type { P2SectionProps } from './p2Shared'

/* -------------------------------------------------------------------------- */
/* Browser                                                                    */
/* -------------------------------------------------------------------------- */

function browserRecordSummary(record: BrowserRecord): string {
  if (record.kind === 'console') {
    return `${record.level ?? 'log'}: ${record.text ?? ''}`
  }
  if (record.kind === 'network') {
    const duration = record.durationMs !== undefined ? ` (${record.durationMs}ms)` : ''
    return `${record.method ?? 'GET'} ${record.status ?? '—'} ${record.url ?? ''}${duration}`.trim()
  }
  if (record.kind === 'selection') {
    return `${record.selector ?? ''} ${record.url ?? ''}`.trim()
  }
  if (record.kind === 'comment') {
    return `${record.selector ? `${record.selector}: ` : ''}${record.comment ?? ''}`
  }
  return JSON.stringify(record)
}

export function P2BrowserSection({ locale, conversationId, projectId, onChanged }: P2SectionProps) {
  const notify = useNotify(onChanged)
  const action = useAction(locale)
  const [createUrl, setCreateUrl] = useState('https://example.com')
  const [browser, setBrowser] = useState<BrowserView | null>(null)
  const [navUrl, setNavUrl] = useState('')
  const [selector, setSelector] = useState('')
  const [comment, setComment] = useState('')
  const [lastSelection, setLastSelection] = useState<BrowserView['selection'] | null>(null)
  const [records, setRecords] = useState<BrowserRecord[]>([])
  const [recordsKind, setRecordsKind] = useState('all')
  const [recordsRevision, setRecordsRevision] = useState('')
  const [recordsLoaded, setRecordsLoaded] = useState(false)
  const busy = action.busy !== ''

  const browserState = browser?.state ?? 'open'
  const closed = browserState === 'closed'

  const createBrowser = (event: FormEvent) => {
    event.preventDefault()
    const url = createUrl.trim()
    if (!url) {
      action.setError(t(locale, '请填写 URL。', 'URL is required.'))
      return
    }
    void action.run('create-browser', async () => {
      const created = await p2Api.createBrowser(
        conversationId,
        makeScope(conversationId, projectId),
        url,
      )
      setBrowser(created)
      setNavUrl(created.url)
      setRecords([])
      setRecordsLoaded(false)
      setLastSelection(null)
      notify()
      return t(
        locale,
        `已打开浏览器 ${created.browserId}：${created.title}（${created.url}），页面修订 ${created.pageRevision}。`,
        `Browser ${created.browserId} opened: ${created.title} (${created.url}), page revision ${created.pageRevision}.`,
      )
    })
  }

  const runBrowserAction = (
    actionName: BrowserActionName,
    extras: { url?: string; selector?: string; comment?: string } = {},
  ) => {
    if (!browser) return
    const browserId = browser.browserId
    const body: BrowserActionRequest = {
      pageRevision: browser.pageRevision,
      action: actionName,
    }
    if (extras.url !== undefined) body.url = extras.url
    if (extras.selector !== undefined) body.selector = extras.selector
    if (extras.comment !== undefined) body.comment = extras.comment
    void action.run(`browser-${actionName}`, async () => {
      const updated = await p2Api.browserAction(conversationId, browserId, body)
      setBrowser(updated)
      if (updated.url) setNavUrl(updated.url)
      if (updated.selection) setLastSelection(updated.selection)
      notify()
      return t(
        locale,
        `浏览器动作 ${actionName} 完成：${updated.title}（${updated.url}），页面修订 ${updated.pageRevision}，状态 ${updated.state ?? browserState}。`,
        `Browser action ${actionName}: ${updated.title} (${updated.url}), page revision ${updated.pageRevision}, state ${updated.state ?? browserState}.`,
      )
    })
  }

  const navigate = (event: FormEvent) => {
    event.preventDefault()
    if (!browser) return
    const url = navUrl.trim()
    if (!url) {
      action.setError(t(locale, '请填写导航 URL。', 'Navigation URL is required.'))
      return
    }
    runBrowserAction('navigate', { url })
  }

  const selectElement = () => {
    if (!browser) return
    const value = selector.trim()
    if (!value) {
      action.setError(t(locale, 'select 需要 selector。', 'select requires selector.'))
      return
    }
    runBrowserAction('select', { selector: value })
  }

  const addComment = (event: FormEvent) => {
    event.preventDefault()
    if (!browser) return
    const value = comment.trim()
    if (!value) {
      action.setError(t(locale, 'comment 需要评论内容。', 'comment requires text.'))
      return
    }
    const sel = selector.trim()
    runBrowserAction('comment', sel ? { comment: value, selector: sel } : { comment: value })
  }

  const refreshBrowserState = () => {
    if (!browser) return
    const browserId = browser.browserId
    void action.run('refresh-browser', async () => {
      const latest = await p2Api.getBrowser(conversationId, browserId)
      setBrowser(latest)
      if (latest.url) setNavUrl(latest.url)
      return t(locale, `页面状态已刷新（rev ${latest.pageRevision}）。`, `Page state refreshed (rev ${latest.pageRevision}).`)
    })
  }

  const loadRecords = () => {
    if (!browser) return
    const browserId = browser.browserId
    const kind = recordsKind === 'all' ? undefined : recordsKind
    let pageRevision: number | undefined
    if (recordsRevision.trim()) {
      const value = Number(recordsRevision)
      if (!Number.isInteger(value) || value < 1) {
        action.setError(t(locale, 'pageRevision 必须是正整数。', 'pageRevision must be a positive integer.'))
        return
      }
      pageRevision = value
    }
    void action.run('records', async () => {
      const result = await p2Api.browserRecords(conversationId, browserId, {
        ...(kind ? { kind } : {}),
        ...(pageRevision !== undefined ? { pageRevision } : {}),
      })
      const list = Array.isArray(result.records) ? result.records : []
      setRecords(list)
      setRecordsLoaded(true)
      return t(
        locale,
        `已加载 ${list.length} 条记录（nextAfter ${result.nextAfter}）。`,
        `Loaded ${list.length} records (nextAfter ${result.nextAfter}).`,
      )
    })
  }

  return (
    <div className="studio-p2-stack">
      {action.error ? (
        <ErrorNotice message={action.error} />
      ) : action.notice ? (
        <Notice message={action.notice} />
      ) : null}

      <section className="studio-p2-card">
        <h3>{t(locale, '浏览器', 'Browser')}</h3>
        <form className="studio-p2-row studio-p2-row-end" onSubmit={createBrowser}>
          <label className="studio-p2-inline-field studio-p2-grow">
            <span>{t(locale, '起始 URL', 'Start URL')}</span>
            <input
              type="text"
              value={createUrl}
              placeholder="https://example.com"
              onChange={(event) => setCreateUrl(event.target.value)}
            />
          </label>
          <button type="submit" className="studio-p2-btn studio-p2-btn-primary" disabled={busy}>
            {action.busy === 'create-browser'
              ? t(locale, '创建中…', 'Creating…')
              : browser
                ? t(locale, '新建浏览器', 'New browser')
                : t(locale, '创建浏览器', 'Create browser')}
          </button>
        </form>

        {browser ? (
          <div className="studio-p2-stack studio-p2-subsection">
            <div className="studio-p2-row">
              <span
                className={`studio-p2-tag ${closed ? 'studio-p2-tag-warn' : 'studio-p2-tag-ok'}`}
              >
                {browserState}
              </span>
              <code className="studio-p2-code">{browser.browserId}</code>
              <strong>{browser.title}</strong>
              <span className="studio-p2-muted">rev {browser.pageRevision}</span>
              <button type="button" className="studio-p2-btn" disabled={busy} onClick={refreshBrowserState}>
                {t(locale, '刷新页面状态', 'Refresh page state')}
              </button>
            </div>
            <div className="studio-p2-muted studio-p2-wrap-text">{browser.url}</div>

            <div className="studio-p2-grid-2">
              <form className="studio-p2-stack" onSubmit={navigate}>
                <div className="studio-p2-row studio-p2-row-end">
                  <label className="studio-p2-inline-field studio-p2-grow">
                    <span>{t(locale, '导航 URL', 'Navigate URL')}</span>
                    <input
                      type="text"
                      value={navUrl}
                      disabled={closed}
                      onChange={(event) => setNavUrl(event.target.value)}
                    />
                  </label>
                  <button type="submit" className="studio-p2-btn studio-p2-btn-primary" disabled={busy || closed}>
                    {action.busy === 'browser-navigate' ? t(locale, '导航中…', 'Navigating…') : t(locale, '导航', 'Navigate')}
                  </button>
                </div>
                <div className="studio-p2-row">
                  {(['back', 'forward', 'refresh'] as const).map((name) => (
                    <button
                      key={name}
                      type="button"
                      className="studio-p2-btn"
                      disabled={busy || closed}
                      onClick={() => runBrowserAction(name)}
                    >
                      {name}
                    </button>
                  ))}
                  <button
                    type="button"
                    className="studio-p2-btn studio-p2-btn-danger"
                    disabled={busy || closed}
                    onClick={() => runBrowserAction('close')}
                  >
                    {t(locale, '关闭浏览器', 'Close browser')}
                  </button>
                </div>
              </form>

              <form className="studio-p2-stack" onSubmit={addComment}>
                <div className="studio-p2-grid-2">
                  <Field label="selector">
                    <input
                      type="text"
                      value={selector}
                      disabled={closed}
                      placeholder="#submit / .nav > a"
                      onChange={(event) => setSelector(event.target.value)}
                    />
                  </Field>
                  <Field label={t(locale, '评论 comment', 'Comment')}>
                    <input
                      type="text"
                      value={comment}
                      disabled={closed}
                      placeholder={t(locale, '页面备注', 'Page note')}
                      onChange={(event) => setComment(event.target.value)}
                    />
                  </Field>
                </div>
                <div className="studio-p2-row">
                  <button type="button" className="studio-p2-btn" disabled={busy || closed} onClick={selectElement}>
                    {action.busy === 'browser-select' ? t(locale, '选取中…', 'Selecting…') : t(locale, '选取元素', 'Select element')}
                  </button>
                  <button type="submit" className="studio-p2-btn" disabled={busy || closed}>
                    {action.busy === 'browser-comment' ? t(locale, '添加中…', 'Adding…') : t(locale, '添加评论', 'Add comment')}
                  </button>
                </div>
              </form>
            </div>

            {lastSelection ? (
              <div className="studio-p2-hint studio-p2-wrap-text">
                {t(locale, '最近选区', 'Last selection')}: {JSON.stringify(lastSelection)}
              </div>
            ) : null}

            <div className="studio-p2-subsection studio-p2-stack">
              <div className="studio-p2-row studio-p2-row-end">
                <label className="studio-p2-inline-field">
                  <span>records kind</span>
                  <select value={recordsKind} onChange={(event) => setRecordsKind(event.target.value)}>
                    <option value="all">{t(locale, '全部', 'all')}</option>
                    <option value="console">console</option>
                    <option value="network">network</option>
                    <option value="selection">selection</option>
                    <option value="comment">comment</option>
                  </select>
                </label>
                <label className="studio-p2-inline-field">
                  <span>pageRevision</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    className="studio-p2-input-sm"
                    value={recordsRevision}
                    placeholder={t(locale, '全部', 'all')}
                    onChange={(event) => setRecordsRevision(event.target.value)}
                  />
                </label>
                <button type="button" className="studio-p2-btn" disabled={busy} onClick={loadRecords}>
                  {action.busy === 'records'
                    ? t(locale, '加载中…', 'Loading…')
                    : t(locale, '读取记录', 'Load records')}
                </button>
              </div>
              {recordsLoaded ? (
                records.length === 0 ? (
                  <Hint>{t(locale, '没有匹配的浏览器记录。', 'No matching browser records.')}</Hint>
                ) : (
                  <ul className="studio-p2-list studio-p2-scroll">
                    {records.map((record) => (
                      <li key={`${record.seq}-${record.kind}`} className="studio-p2-item studio-p2-record">
                        <span className="studio-p2-tag">{record.kind}</span>
                        <span className="studio-p2-muted">#{record.seq}</span>
                        <span className="studio-p2-muted">rev {record.pageRevision ?? '—'}</span>
                        <span className="studio-p2-wrap-text studio-p2-grow">{browserRecordSummary(record)}</span>
                      </li>
                    ))}
                  </ul>
                )
              ) : (
                <Hint>
                  {t(locale, '按 kind / pageRevision 读取 console、network、selection 与 comment 记录。', 'Load console, network, selection and comment records by kind / pageRevision.')}
                </Hint>
              )}
            </div>
          </div>
        ) : (
          <Hint className="studio-p2-subsection">
            {t(locale, '创建浏览器后可导航、选取、评论并读取页面记录。', 'Create a browser to navigate, select, comment and read page records.')}
          </Hint>
        )}
      </section>
    </div>
  )
}
