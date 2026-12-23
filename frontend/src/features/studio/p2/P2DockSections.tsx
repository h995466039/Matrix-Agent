import { useState } from 'react'
import type { FormEvent } from 'react'
import { p2Api, t } from './p2Api'
import type {
  ExcerptResult,
  ProjectActionChange,
  ProjectActionConfirmRequest,
  ProjectActionKind,
  ProjectActionReceipt,
  ProjectActionRequest,
  TerminalState,
  ToolExcerptSelection,
} from './p2Api'
import { ErrorNotice, Field, Hint, JsonBlock, Notice, useAction, useNotify } from './p2Shared'
import type { P2SectionProps } from './p2Shared'

const PROJECT_ACTIONS: Array<{ value: ProjectActionKind; zh: string; en: string }> = [
  { value: 'changes', zh: 'changes · 查看改动', en: 'changes · list changes' },
  { value: 'read', zh: 'read · 读取文件', en: 'read · read file' },
  { value: 'test', zh: 'test · 运行检查', en: 'test · run checks' },
  { value: 'preview', zh: 'preview · 启动预览', en: 'preview · start preview' },
  { value: 'edit', zh: 'edit · 编辑预览', en: 'edit · edit preview' },
  { value: 'undo', zh: 'undo · 撤销预览', en: 'undo · undo preview' },
]

function showValue(value: unknown): string {
  if (value === undefined) return 'undefined'
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

function parseChangeValue(raw: string): string | number | boolean {
  const trimmed = raw.trim()
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed)
  return trimmed
}

/* -------------------------------------------------------------------------- */
/* Project actions                                                            */
/* -------------------------------------------------------------------------- */

export function P2ProjectSection({ locale, conversationId, projectId, onChanged }: P2SectionProps) {
  const notify = useNotify(onChanged)
  const action = useAction(locale)
  const [actionKind, setActionKind] = useState<ProjectActionKind>('changes')
  const [expectedHead, setExpectedHead] = useState('')
  const [pathValue, setPathValue] = useState('')
  const [changeKey, setChangeKey] = useState('')
  const [changeValue, setChangeValue] = useState('')
  const [authorizationId, setAuthorizationId] = useState('AUTH-DEMO')
  const [receipt, setReceipt] = useState<ProjectActionReceipt | null>(null)

  const needsPath = actionKind === 'read' || actionKind === 'edit' || actionKind === 'undo'
  const usesChange = actionKind === 'edit' || actionKind === 'undo'
  const busy = action.busy !== ''

  const submit = (event: FormEvent) => {
    event.preventDefault()
    const project = projectId.trim()
    if (!project) {
      action.setError(t(locale, '请先在顶部选择项目。', 'Select a project at the top first.'))
      return
    }
    const head = expectedHead.trim()
    if (!head) {
      action.setError(
        t(locale, '请填写 expectedHead（Git HEAD 提交）。', 'expectedHead (Git HEAD commit) is required.'),
      )
      return
    }
    const targetPath = pathValue.trim()
    if (needsPath && !targetPath) {
      action.setError(t(locale, `${actionKind} 需要提供 path。`, `${actionKind} requires path.`))
      return
    }
    let change: ProjectActionChange | undefined
    if (usesChange) {
      const key = changeKey.trim()
      if (!key) {
        action.setError(t(locale, `${actionKind} 需要 change.key。`, `${actionKind} requires change.key.`))
        return
      }
      if (actionKind === 'edit' && changeValue.trim() === '') {
        action.setError(t(locale, 'edit 需要 change.value。', 'edit requires change.value.'))
        return
      }
      change = actionKind === 'edit' ? { key, value: parseChangeValue(changeValue) } : { key }
    }
    const body: ProjectActionRequest = {
      scope: { conversationId, projectId: project },
      actor: { kind: 'agent', id: 'ag-qh', version: 1 },
      action: actionKind,
      expectedHead: head,
      ...(targetPath ? { path: targetPath } : {}),
      ...(change ? { change } : {}),
    }
    void action.run('create', async () => {
      const result = await p2Api.createProjectAction(conversationId, body)
      setReceipt(result)
      if (result.state === 'pending') {
        return t(
          locale,
          `已生成预览 ${result.actionId}（修订 ${result.revision}），确认后才会应用。`,
          `Preview ${result.actionId} ready (revision ${result.revision}); confirm to apply.`,
        )
      }
      notify()
      return t(
        locale,
        `动作完成 ${result.actionId}${result.summary ? `：${result.summary}` : ''}。`,
        `Action completed ${result.actionId}${result.summary ? `: ${result.summary}` : ''}.`,
      )
    })
  }

  const confirm = () => {
    if (!receipt || receipt.state !== 'pending') return
    const authorization = authorizationId.trim()
    if (!authorization) {
      action.setError(t(locale, '请填写 authorizationId。', 'authorizationId is required.'))
      return
    }
    if (!receipt.patchHash || !receipt.indexDigest) {
      action.setError(
        t(locale, '预览缺少 patchHash/indexDigest，请重新预览。', 'Preview has no patchHash/indexDigest; preview again.'),
      )
      return
    }
    const body: ProjectActionConfirmRequest = {
      revision: receipt.revision,
      patchHash: receipt.patchHash,
      indexDigest: receipt.indexDigest,
      authorizationId: authorization,
    }
    const actionId = receipt.actionId
    void action.run('confirm', async () => {
      const result = await p2Api.confirmProjectAction(conversationId, actionId, body)
      setReceipt(result)
      notify()
      return t(
        locale,
        `已确认 ${result.actionId}${result.summary ? `：${result.summary}` : ''}（toolId ${result.toolId ?? '—'}）。`,
        `Confirmed ${result.actionId}${result.summary ? `: ${result.summary}` : ''} (toolId ${result.toolId ?? '—'}).`,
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
      {!projectId ? (
        <Hint>{t(locale, '项目动作需要项目范围，请先在上方选择或填写项目。', 'Project actions need a project scope; choose or enter one above.')}</Hint>
      ) : null}
      <section className="studio-p2-card">
        <h3>{t(locale, '项目动作', 'Project action')}</h3>
        <form className="studio-p2-stack" onSubmit={submit}>
          <div className="studio-p2-grid-3">
            <Field label={t(locale, '动作 action', 'Action')}>
              <select
                value={actionKind}
                onChange={(event) => setActionKind(event.target.value as ProjectActionKind)}
              >
                {PROJECT_ACTIONS.map((entry) => (
                  <option key={entry.value} value={entry.value}>
                    {t(locale, entry.zh, entry.en)}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="expectedHead">
              <input
                type="text"
                value={expectedHead}
                placeholder={t(locale, 'Git HEAD 提交哈希', 'Git HEAD commit hash')}
                onChange={(event) => setExpectedHead(event.target.value)}
              />
            </Field>
            <Field label={`path${needsPath ? ' *' : ` (${t(locale, '可选', 'optional')})`}`}>
              <input
                type="text"
                value={pathValue}
                placeholder="src/config.json"
                onChange={(event) => setPathValue(event.target.value)}
              />
            </Field>
          </div>
          {usesChange ? (
            <div className="studio-p2-grid-2">
              <Field label={`change.key *`}>
                <input
                  type="text"
                  value={changeKey}
                  placeholder="featureFlag"
                  onChange={(event) => setChangeKey(event.target.value)}
                />
              </Field>
              {actionKind === 'edit' ? (
                <Field label="change.value * (string / number / boolean)">
                  <input
                    type="text"
                    value={changeValue}
                    placeholder="true"
                    onChange={(event) => setChangeValue(event.target.value)}
                  />
                </Field>
              ) : null}
            </div>
          ) : null}
          <div className="studio-p2-row">
            <button type="submit" className="studio-p2-btn studio-p2-btn-primary" disabled={busy}>
              {action.busy === 'create'
                ? t(locale, '提交中…', 'Submitting…')
                : actionKind === 'edit' || actionKind === 'undo'
                  ? t(locale, '生成预览', 'Preview')
                  : t(locale, '执行动作', 'Run action')}
            </button>
            <span className="studio-p2-hint">
              POST {`/studio/conversations/:id/project-actions`} · actor agent:ag-qh@1
            </span>
          </div>
        </form>
      </section>

      {receipt ? (
        <section className="studio-p2-card">
          <div className="studio-p2-row">
            <h3>{t(locale, '动作回执', 'Action receipt')}</h3>
            <span
              className={`studio-p2-tag ${receipt.state === 'completed' ? 'studio-p2-tag-ok' : 'studio-p2-tag-warn'}`}
            >
              {receipt.state}
            </span>
            <code className="studio-p2-code">{receipt.actionId}</code>
            <span className="studio-p2-muted">rev {receipt.revision}</span>
            {receipt.toolId ? <span className="studio-p2-muted">toolId {receipt.toolId}</span> : null}
            {receipt.branch ? <span className="studio-p2-tag">{receipt.branch}</span> : null}
          </div>
          {receipt.summary ? <div className="studio-p2-summary">{receipt.summary}</div> : null}
          {receipt.patchHash ? (
            <div className="studio-p2-muted studio-p2-wrap-text">patchHash {receipt.patchHash}</div>
          ) : null}
          {receipt.indexDigest ? (
            <div className="studio-p2-muted studio-p2-wrap-text">indexDigest {receipt.indexDigest}</div>
          ) : null}

          {receipt.state === 'pending' ? (
            <div className="studio-p2-stack studio-p2-subsection">
              {receipt.diff ? (
                <div className="studio-p2-diff">
                  <div className="studio-p2-json-label">
                    {t(locale, '变更预览', 'Change preview')}
                    {receipt.diff.path ? ` · ${receipt.diff.path}` : ''}
                  </div>
                  <div className="studio-p2-muted">
                    before <code className="studio-p2-code">{showValue(receipt.diff.before)}</code> → after{' '}
                    <code className="studio-p2-code">{showValue(receipt.diff.after)}</code>
                  </div>
                  <div className="studio-p2-diff-lines" role="group" aria-label={t(locale, '差异行', 'Diff rows')}>
                    {(receipt.diff.rows ?? []).map((row, index) => (
                      <div
                        key={`${row.kind ?? 'row'}-${index}`}
                        className={
                          row.kind === 'add'
                            ? 'studio-p2-diff-add'
                            : row.kind === 'delete'
                              ? 'studio-p2-diff-del'
                              : 'studio-p2-diff-ctx'
                        }
                      >
                        {row.kind === 'add' ? '+ ' : row.kind === 'delete' ? '- ' : '  '}
                        {row.text ?? ''}
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <Hint>{t(locale, '此预览未返回 diff。', 'This preview has no diff.')}</Hint>
              )}
              <div className="studio-p2-row studio-p2-row-end">
                <Field label="authorizationId">
                  <input
                    type="text"
                    value={authorizationId}
                    onChange={(event) => setAuthorizationId(event.target.value)}
                  />
                </Field>
                <button
                  type="button"
                  className="studio-p2-btn studio-p2-btn-primary"
                  disabled={busy}
                  onClick={confirm}
                >
                  {action.busy === 'confirm'
                    ? t(locale, '确认中…', 'Confirming…')
                    : t(locale, '确认应用', 'Confirm & apply')}
                </button>
              </div>
            </div>
          ) : null}

          {receipt.result !== undefined && receipt.result !== null ? (
            <div className="studio-p2-subsection">
              <JsonBlock label={t(locale, '结果 result', 'Result')} value={receipt.result} />
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/* Terminal                                                                   */
/* -------------------------------------------------------------------------- */

export function P2TerminalSection({ locale, conversationId, projectId, onChanged }: P2SectionProps) {
  const notify = useNotify(onChanged)
  const action = useAction(locale)
  const [terminal, setTerminal] = useState<TerminalState | null>(null)
  const [output, setOutput] = useState('')
  const [line, setLine] = useState('')
  const [shell, setShell] = useState('powershell')
  const busy = action.busy !== ''

  const create = () => {
    void action.run('create-terminal', async () => {
      const scope = projectId.trim()
        ? { conversationId, projectId: projectId.trim() }
        : { conversationId }
      const created = await p2Api.createTerminal(
        conversationId,
        scope,
        shell.trim() || 'powershell',
      )
      setTerminal({ terminalId: created.terminalId, state: created.state, seq: created.seq })
      setOutput('')
      notify()
      return t(locale, `已创建终端 ${created.terminalId}（seq ${created.seq}）。`, `Created terminal ${created.terminalId} (seq ${created.seq}).`)
    })
  }

  const refreshOutput = () => {
    if (!terminal) return
    const terminalId = terminal.terminalId
    void action.run('refresh-terminal', async () => {
      const latest = await p2Api.getTerminal(conversationId, terminalId, 0)
      setTerminal({ terminalId: latest.terminalId, state: latest.state, seq: latest.seq })
      setOutput(latest.output ?? '')
      return t(locale, `已刷新输出（state ${latest.state}，seq ${latest.seq}）。`, `Output refreshed (state ${latest.state}, seq ${latest.seq}).`)
    })
  }

  const send = (event: FormEvent) => {
    event.preventDefault()
    if (!terminal) {
      action.setError(t(locale, '请先创建终端。', 'Create a terminal first.'))
      return
    }
    if (terminal.state === 'closed') {
      action.setError(t(locale, '终端已关闭。', 'The terminal is closed.'))
      return
    }
    const terminalId = terminal.terminalId
    const seq = terminal.seq
    const data = `${line}\n`
    void action.run('send-terminal', async () => {
      const updated = await p2Api.terminalAction(conversationId, terminalId, {
        seq,
        action: 'input',
        data,
      })
      setTerminal({ terminalId: updated.terminalId, state: updated.state, seq: updated.seq })
      setLine('')
      const latest = await p2Api.getTerminal(conversationId, terminalId, 0)
      setTerminal({ terminalId: latest.terminalId, state: latest.state, seq: latest.seq })
      setOutput(latest.output ?? '')
      notify()
      return t(locale, `已发送输入（seq ${latest.seq}）。`, `Input sent (seq ${latest.seq}).`)
    })
  }

  const close = () => {
    if (!terminal) return
    const terminalId = terminal.terminalId
    const seq = terminal.seq
    void action.run('close-terminal', async () => {
      const updated = await p2Api.terminalAction(conversationId, terminalId, {
        seq,
        action: 'close',
      })
      setTerminal({ terminalId: updated.terminalId, state: updated.state, seq: updated.seq })
      notify()
      return t(locale, `终端 ${terminalId} 已关闭。`, `Terminal ${terminalId} closed.`)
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
        <div className="studio-p2-card-head">
          <h3>{t(locale, '终端', 'Terminal')}</h3>
          <div className="studio-p2-row">
            <label className="studio-p2-inline-field">
              <span>shell</span>
              <input
                type="text"
                value={shell}
                onChange={(event) => setShell(event.target.value)}
              />
            </label>
            <button type="button" className="studio-p2-btn studio-p2-btn-primary" disabled={busy} onClick={create}>
              {action.busy === 'create-terminal'
                ? t(locale, '创建中…', 'Creating…')
                : terminal
                  ? t(locale, '新建终端', 'New terminal')
                  : t(locale, '创建终端', 'Create terminal')}
            </button>
          </div>
        </div>

        {!terminal ? (
          <Hint>
            {t(
              locale,
              '创建终端后可在当前项目作用域内发送输入并读取输出。',
              'Create a terminal to send input and read output within the current project scope.',
            )}
          </Hint>
        ) : (
          <div className="studio-p2-stack">
            <div className="studio-p2-row">
              <span
                className={`studio-p2-tag ${terminal.state === 'closed' ? 'studio-p2-tag-warn' : 'studio-p2-tag-ok'}`}
              >
                {terminal.state}
              </span>
              <code className="studio-p2-code">{terminal.terminalId}</code>
              <span className="studio-p2-muted">seq {terminal.seq}</span>
              <button type="button" className="studio-p2-btn" disabled={busy} onClick={refreshOutput}>
                {action.busy === 'refresh-terminal'
                  ? t(locale, '刷新中…', 'Refreshing…')
                  : t(locale, '刷新输出 (after=0)', 'Refresh output (after=0)')}
              </button>
              <button
                type="button"
                className="studio-p2-btn studio-p2-btn-danger"
                disabled={busy || terminal.state === 'closed'}
                onClick={close}
              >
                {action.busy === 'close-terminal'
                  ? t(locale, '关闭中…', 'Closing…')
                  : t(locale, '关闭终端', 'Close terminal')}
              </button>
            </div>
            <form className="studio-p2-row studio-p2-grow" onSubmit={send}>
              <label className="studio-p2-inline-field studio-p2-grow">
                <span>{t(locale, '输入行', 'Input line')}</span>
                <input
                  type="text"
                  value={line}
                  disabled={terminal.state === 'closed'}
                  placeholder={t(locale, '输入命令后回车发送', 'Type a command line and send')}
                  onChange={(event) => setLine(event.target.value)}
                />
              </label>
              <button
                type="submit"
                className="studio-p2-btn studio-p2-btn-primary"
                disabled={busy || terminal.state === 'closed'}
              >
                {action.busy === 'send-terminal'
                  ? t(locale, '发送中…', 'Sending…')
                  : t(locale, '发送', 'Send')}
              </button>
            </form>
            <div>
              <div className="studio-p2-json-label">{t(locale, '输出', 'Output')}</div>
              <pre className="studio-p2-pre studio-p2-terminal-out" aria-live="polite">
                {output || t(locale, '（暂无输出）', '(no output)')}
              </pre>
            </div>
          </div>
        )}
      </section>
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/* Tool excerpts                                                              */
/* -------------------------------------------------------------------------- */

export function P2ExcerptSection({ locale, conversationId, projectId, onChanged }: P2SectionProps) {
  const notify = useNotify(onChanged)
  const action = useAction(locale)
  const [toolId, setToolId] = useState('TRM')
  const [revision, setRevision] = useState('1')
  const [kind, setKind] = useState('command')
  const [text, setText] = useState('')
  const [path, setPath] = useState('')
  const [line, setLine] = useState('')
  const [comment, setComment] = useState('')
  const [result, setResult] = useState<ExcerptResult | null>(null)
  const busy = action.busy !== ''

  const submit = (event: FormEvent) => {
    event.preventDefault()
    const tool = toolId.trim()
    const rev = Number(revision)
    if (!tool) {
      action.setError(t(locale, '请填写 toolId。', 'toolId is required.'))
      return
    }
    if (!Number.isInteger(rev) || rev < 0) {
      action.setError(t(locale, 'revision 必须是非负整数。', 'revision must be a non-negative integer.'))
      return
    }
    const selection: ToolExcerptSelection = {}
    if (kind.trim()) selection.kind = kind.trim()
    if (text) selection.text = text
    if (path.trim()) selection.path = path.trim()
    if (line.trim()) {
      const lineNo = Number(line)
      if (!Number.isInteger(lineNo) || lineNo < 0) {
        action.setError(t(locale, 'line 必须是非负整数。', 'line must be a non-negative integer.'))
        return
      }
      selection.line = lineNo
    }
    if (comment.trim()) selection.comment = comment.trim()
    void action.run('excerpt', async () => {
      const created = await p2Api.createToolExcerpt(conversationId, {
        scope: projectId.trim() ? { conversationId, projectId: projectId.trim() } : { conversationId },
        toolId: tool,
        revision: rev,
        selection,
      })
      setResult(created)
      notify()
      return t(locale, `已生成工具摘录 ${created.excerptId}（修订 ${created.revision}）。`, `Tool excerpt ${created.excerptId} created (revision ${created.revision}).`)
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
        <h3>{t(locale, '工具摘录 Tool excerpt', 'Tool excerpt')}</h3>
        <form className="studio-p2-stack" onSubmit={submit}>
          <div className="studio-p2-grid-4">
            <Field label="toolId">
              <input type="text" value={toolId} onChange={(event) => setToolId(event.target.value)} />
            </Field>
            <Field label="revision">
              <input
                type="text"
                inputMode="numeric"
                value={revision}
                onChange={(event) => setRevision(event.target.value)}
              />
            </Field>
            <Field label="selection.kind">
              <input type="text" value={kind} onChange={(event) => setKind(event.target.value)} />
            </Field>
            <Field label="selection.path">
              <input
                type="text"
                value={path}
                placeholder="src/app.ts"
                onChange={(event) => setPath(event.target.value)}
              />
            </Field>
          </div>
          <div className="studio-p2-grid-3">
            <Field label="selection.line">
              <input
                type="text"
                inputMode="numeric"
                value={line}
                placeholder="12"
                onChange={(event) => setLine(event.target.value)}
              />
            </Field>
            <Field label="selection.comment">
              <input
                type="text"
                value={comment}
                placeholder={t(locale, '选块说明', 'Why this excerpt matters')}
                onChange={(event) => setComment(event.target.value)}
              />
            </Field>
            <div className="studio-p2-field studio-p2-field-inline">
              <span>{t(locale, '作用域', 'Scope')}</span>
              <div className="studio-p2-readonly">{projectId || t(locale, '仅会话', 'conversation only')}</div>
            </div>
          </div>
          <Field label="selection.text">
            <textarea
              rows={3}
              value={text}
              placeholder={t(locale, '从终端输出、Git 补丁或网页记录中选中的文本…', 'Selected text from terminal output, a Git patch, or browser records…')}
              onChange={(event) => setText(event.target.value)}
            />
          </Field>
          <div className="studio-p2-row">
            <button type="submit" className="studio-p2-btn studio-p2-btn-primary" disabled={busy}>
              {action.busy === 'excerpt'
                ? t(locale, '生成中…', 'Creating…')
                : t(locale, '生成摘录', 'Create excerpt')}
            </button>
            <span className="studio-p2-hint">
              {t(locale, '仅展示脱敏预览；后续可用 tool-excerpt 引用。', 'Only a redacted preview is stored; reference it later as tool-excerpt.')}
            </span>
          </div>
        </form>
      </section>
      {result ? (
        <section className="studio-p2-card">
          <div className="studio-p2-row">
            <span className="studio-p2-tag studio-p2-tag-ok">excerpt</span>
            <code className="studio-p2-code">{result.excerptId}</code>
            <span className="studio-p2-muted">rev {result.revision}</span>
          </div>
          <pre className="studio-p2-pre">{result.preview}</pre>
        </section>
      ) : null}
    </div>
  )
}
