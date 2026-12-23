import { useEffect, useId, useState } from 'react'
import {
  getAttemptDiff,
  getAttemptRecords,
  getEvidenceFile,
  getEvidenceFiles,
  p1ErrorMessage,
  retryStudioAttempt,
  returnStudioPlan,
  type P1AttemptDiff,
  type P1AttemptRecords,
  type P1EvidenceFile,
  type P1EvidenceFiles,
  type P1Projection,
  type P1ProjectionAttempt,
  type P1ProjectionMember,
} from './p1Api'
import {
  ErrorNotice,
  Field,
  LoadingLine,
  OkNotice,
  Section,
  StateBadge,
  compactPreview,
  formatStamp,
  parsePositiveInt,
  shortHash,
  t,
  useWriteKey,
  type P1Locale,
} from './p1Ui'

const EMPTY_MEMBERS: P1ProjectionMember[] = []
const EMPTY_ATTEMPTS: P1ProjectionAttempt[] = []

interface EvidencePlanTabProps {
  locale: P1Locale
  conversationId: string
  projection: P1Projection | null
  revision: number
  onChanged: () => Promise<void>
}

interface PlanFormState {
  planId: string
  planVersion: string
  digest: string
  reason: string
}

const EMPTY_PLAN_FORM: PlanFormState = { planId: '', planVersion: '', digest: '', reason: '' }

export function EvidencePlanTab({
  locale,
  conversationId,
  projection,
  revision,
  onChanged,
}: EvidencePlanTabProps) {
  const uid = useId()
  const projectListId = `${uid}-projects`
  const stepListId = `${uid}-steps`
  const members = projection?.members ?? EMPTY_MEMBERS
  const attempts = projection?.attempts ?? EMPTY_ATTEMPTS
  const plan = projection?.plan ?? null

  // Shared evidence inputs.
  const [projectId, setProjectId] = useState('')
  const [commit, setCommit] = useState('')
  const [path, setPath] = useState('')
  const [startLine, setStartLine] = useState('1')

  // Evidence results.
  const [files, setFiles] = useState<P1EvidenceFiles | null>(null)
  const [filesError, setFilesError] = useState('')
  const [filesBusy, setFilesBusy] = useState(false)
  const [file, setFile] = useState<P1EvidenceFile | null>(null)
  const [fileError, setFileError] = useState('')
  const [fileBusy, setFileBusy] = useState(false)

  // Attempt diff / records.
  const [patchHash, setPatchHash] = useState('')
  const [diff, setDiff] = useState<P1AttemptDiff | null>(null)
  const [diffError, setDiffError] = useState('')
  const [diffBusyId, setDiffBusyId] = useState('')
  const [records, setRecords] = useState<P1AttemptRecords | null>(null)
  const [recordsError, setRecordsError] = useState('')
  const [recordsBusyId, setRecordsBusyId] = useState('')

  // Plan return / step retry forms.
  const [returnForm, setReturnForm] = useState<PlanFormState>(EMPTY_PLAN_FORM)
  const [returnBusy, setReturnBusy] = useState(false)
  const [returnError, setReturnError] = useState('')
  const [returnOk, setReturnOk] = useState('')
  const [retryForm, setRetryForm] = useState<PlanFormState & { attemptId: string; stepId: string }>({
    ...EMPTY_PLAN_FORM,
    attemptId: '',
    stepId: '',
  })
  const [retryBusy, setRetryBusy] = useState(false)
  const [retryError, setRetryError] = useState('')
  const [retryOk, setRetryOk] = useState('')
  const returnKey = useWriteKey()
  const retryKey = useWriteKey()

  // Derive defaults from the conversation projection.
  useEffect(() => {
    const first = members[0]
    if (!first) return
    setProjectId(prev => (prev.trim() === '' ? first.projectId : prev))
  }, [members])

  useEffect(() => {
    if (attempts.length === 0) return
    let inferred = ''
    for (let index = attempts.length - 1; index >= 0; index -= 1) {
      const candidate = attempts[index]
      const hash = candidate?.headCommit || candidate?.baseCommit
      if (hash) {
        inferred = hash
        break
      }
    }
    if (!inferred) return
    setCommit(prev => (prev.trim() === '' ? inferred : prev))
  }, [attempts])

  useEffect(() => {
    if (!plan) return
    setReturnForm(prev => ({
      ...prev,
      planId: prev.planId.trim() === '' ? plan.id : prev.planId,
      planVersion: prev.planVersion.trim() === '' ? String(plan.version) : prev.planVersion,
      digest: prev.digest.trim() === '' ? plan.digest : prev.digest,
    }))
    setRetryForm(prev => ({
      ...prev,
      planId: prev.planId.trim() === '' ? plan.id : prev.planId,
      planVersion: prev.planVersion.trim() === '' ? String(plan.version) : prev.planVersion,
      digest: prev.digest.trim() === '' ? plan.digest : prev.digest,
    }))
  }, [plan])

  function fillPlanForms() {
    if (!plan) return
    const patch = { planId: plan.id, planVersion: String(plan.version), digest: plan.digest }
    setReturnForm(prev => ({ ...prev, ...patch }))
    setRetryForm(prev => ({ ...prev, ...patch }))
  }

  async function loadFiles() {
    const projectValue = projectId.trim()
    const commitValue = commit.trim()
    if (!projectValue || !commitValue) {
      setFilesError(t(locale, '请先填写 projectId 和 commit。', 'Enter projectId and commit first.'))
      return
    }
    setFilesBusy(true)
    setFilesError('')
    try {
      const data = await getEvidenceFiles(conversationId, {
        projectId: projectValue,
        commit: commitValue,
      })
      setFiles(data)
    } catch (caught) {
      setFiles(null)
      setFilesError(p1ErrorMessage(caught, locale))
    } finally {
      setFilesBusy(false)
    }
  }

  async function loadFileContent(targetPath?: string) {
    const projectValue = projectId.trim()
    const commitValue = commit.trim()
    const pathValue = (targetPath ?? path).trim()
    if (!projectValue || !commitValue || !pathValue) {
      setFileError(t(locale, '请先填写 projectId、commit 和 path。', 'Enter projectId, commit and path first.'))
      return
    }
    const start = startLine.trim() === '' ? 1 : parsePositiveInt(startLine)
    if (start === null) {
      setFileError(t(locale, 'startLine 必须是正整数。', 'startLine must be a positive integer.'))
      return
    }
    setFileBusy(true)
    setFileError('')
    try {
      const data = await getEvidenceFile(conversationId, {
        projectId: projectValue,
        commit: commitValue,
        path: pathValue,
        startLine: start,
      })
      setFile(data)
    } catch (caught) {
      setFile(null)
      setFileError(p1ErrorMessage(caught, locale))
    } finally {
      setFileBusy(false)
    }
  }

  async function loadMoreFileLines() {
    if (!file || file.nextLine === null) return
    setFileBusy(true)
    setFileError('')
    try {
      const next = await getEvidenceFile(conversationId, {
        projectId: file.projectId,
        commit: file.commit,
        path: file.path,
        startLine: file.nextLine,
      })
      setFile(prev => {
        if (!prev || prev.path !== next.path || prev.commit !== next.commit) return next
        return { ...next, lines: [...prev.lines, ...next.lines] }
      })
    } catch (caught) {
      setFileError(p1ErrorMessage(caught, locale))
    } finally {
      setFileBusy(false)
    }
  }

  async function loadDiff(attemptId: string) {
    const pathValue = path.trim()
    const hashValue = patchHash.trim()
    if (!pathValue || !hashValue) {
      setDiff(null)
      setDiffError(t(locale, '加载 Diff 需要填写 path 和 patchHash。', 'path and patchHash are required to load a diff.'))
      return
    }
    setDiffBusyId(attemptId)
    setDiffError('')
    try {
      const data = await getAttemptDiff(conversationId, attemptId, { path: pathValue, patchHash: hashValue })
      setDiff(data)
    } catch (caught) {
      setDiff(null)
      setDiffError(p1ErrorMessage(caught, locale))
    } finally {
      setDiffBusyId('')
    }
  }

  async function loadRecords(attemptId: string) {
    setRecordsBusyId(attemptId)
    setRecordsError('')
    try {
      const data = await getAttemptRecords(conversationId, attemptId, { after: 0, limit: 200 })
      setRecords(data)
    } catch (caught) {
      setRecords(null)
      setRecordsError(p1ErrorMessage(caught, locale))
    } finally {
      setRecordsBusyId('')
    }
  }

  async function submitReturn() {
    const planId = returnForm.planId.trim()
    const planVersion = parsePositiveInt(returnForm.planVersion)
    const digest = returnForm.digest.trim()
    const reason = returnForm.reason.trim()
    if (!planId || planVersion === null || !digest || !reason) {
      setReturnError(t(locale, 'planId、planVersion、digest、reason 均为必填。', 'planId, planVersion, digest and reason are required.'))
      return
    }
    const body = { expectedConversationRevision: revision, planVersion, digest, reason }
    setReturnBusy(true)
    setReturnError('')
    setReturnOk('')
    try {
      const result = await returnStudioPlan(
        conversationId,
        planId,
        body,
        returnKey.keyFor(JSON.stringify([conversationId, planId, body])),
      )
      returnKey.reset()
      setReturnOk(
        t(
          locale,
          `计划 ${result.returnedPlanId} 已退回只读调查，会话修订 ${result.conversation.revision}。`,
          `Plan ${result.returnedPlanId} returned to read-only investigation; conversation revision ${result.conversation.revision}.`,
        ),
      )
      await onChanged()
    } catch (caught) {
      setReturnError(p1ErrorMessage(caught, locale))
    } finally {
      setReturnBusy(false)
    }
  }

  async function submitRetry() {
    const attemptId = retryForm.attemptId.trim()
    const stepId = retryForm.stepId.trim()
    const planId = retryForm.planId.trim()
    const planVersion = parsePositiveInt(retryForm.planVersion)
    const digest = retryForm.digest.trim()
    const reason = retryForm.reason.trim()
    if (!attemptId || !stepId || !planId || planVersion === null || !digest || !reason) {
      setRetryError(
        t(
          locale,
          'attemptId、stepId、planId、planVersion、digest、reason 均为必填。',
          'attemptId, stepId, planId, planVersion, digest and reason are required.',
        ),
      )
      return
    }
    const body = { expectedConversationRevision: revision, stepId, planId, planVersion, digest, reason }
    setRetryBusy(true)
    setRetryError('')
    setRetryOk('')
    try {
      const result = await retryStudioAttempt(
        conversationId,
        attemptId,
        body,
        retryKey.keyFor(JSON.stringify([conversationId, attemptId, body])),
      )
      retryKey.reset()
      setRetryOk(
        t(
          locale,
          `已排入只读重试 ${result.retryId}（状态 ${result.state}，尝试 ${result.previousAttemptId}，会话修订 ${result.conversationRevision}）。`,
          `Read-only retry ${result.retryId} queued (state ${result.state}, attempt ${result.previousAttemptId}, conversation revision ${result.conversationRevision}).`,
        ),
      )
      await onChanged()
    } catch (caught) {
      setRetryError(p1ErrorMessage(caught, locale))
    } finally {
      setRetryBusy(false)
    }
  }

  return (
    <div className="studio-p1-stack">
      <Section
        title={t(locale, '证据文件', 'Evidence files')}
        subtitle={t(
          locale,
          '只读登记快照；快照过期返回 410 EVIDENCE_EXPIRED。',
          'Read-only registered snapshots; expired snapshots return 410 EVIDENCE_EXPIRED.',
        )}
      >
        <div className="studio-p1-grid">
          <Field
            label="projectId"
            hint={
              members.length > 0
                ? t(locale, '来自会话成员：点选输入框可从候选中选择。', 'From conversation members: choose from suggestions.')
                : t(locale, '会话投影尚未加载成员。', 'Conversation members are not loaded yet.')
            }
          >
            <input
              list={projectListId}
              value={projectId}
              onChange={event => setProjectId(event.target.value)}
              placeholder="PRJ-..."
            />
          </Field>
          <datalist id={projectListId}>
            {members.map(member => (
              <option key={member.projectId} value={member.projectId}>
                {member.projectCode} · {member.projectName}
              </option>
            ))}
          </datalist>
          <Field label="commit">
            <input
              value={commit}
              onChange={event => setCommit(event.target.value)}
              placeholder={t(locale, '提交哈希或证据 commit', 'Commit hash or evidence commit')}
            />
          </Field>
          <Field label="path" hint={t(locale, '仓库内相对 POSIX 路径，同时用于 Diff 读取。', 'Repo-relative POSIX path; also used for diff reads.')}>
            <input value={path} onChange={event => setPath(event.target.value)} placeholder="src/example.ts" />
          </Field>
          <Field label="startLine">
            <input
              type="number"
              min={1}
              value={startLine}
              onChange={event => setStartLine(event.target.value)}
            />
          </Field>
        </div>

        <div className="studio-p1-actions">
          <button
            type="button"
            className="studio-p1-btn studio-p1-btn--primary"
            onClick={() => void loadFiles()}
            disabled={filesBusy}
          >
            {filesBusy ? t(locale, '加载中…', 'Loading…') : t(locale, '列出证据文件', 'List evidence files')}
          </button>
          <button type="button" className="studio-p1-btn" onClick={() => void loadFileContent()} disabled={fileBusy}>
            {fileBusy ? t(locale, '读取中…', 'Reading…') : t(locale, '读取文件内容', 'Read file content')}
          </button>
        </div>

        <ErrorNotice message={filesError} />
        {files ? (
          files.items.length === 0 ? (
            <p className="studio-p1-empty">
              {t(locale, '该 projectId / commit 下没有证据文件。', 'No evidence files for this projectId / commit.')}
            </p>
          ) : (
            <ul className="studio-p1-list studio-p1-list--scroll" aria-label={t(locale, '证据文件列表', 'Evidence file list')}>
              {files.items.map(item => (
                <li key={item.path}>
                  <button
                    type="button"
                    className={`studio-p1-row-btn${path === item.path ? ' is-selected' : ''}`}
                    onClick={() => {
                      setPath(item.path)
                      void loadFileContent(item.path)
                    }}
                  >
                    <span className="studio-p1-mono">{item.path}</span>
                    <span className="studio-p1-meta">
                      {item.change ? `${item.change} · ` : ''}
                      {item.sizeBytes === null ? '' : `${item.sizeBytes} B · `}
                      {item.binary ? t(locale, '二进制', 'binary') : t(locale, '文本', 'text')}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )
        ) : null}
        {files?.nextCursor ? (
          <p className="studio-p1-hint">
            {t(locale, `还有更多文件，nextCursor=${files.nextCursor}。`, `More files exist, nextCursor=${files.nextCursor}.`)}
          </p>
        ) : null}

        <ErrorNotice message={fileError} />
        {file ? (
          <div className="studio-p1-viewer">
            <div className="studio-p1-kv">
              <span className="studio-p1-mono">{file.path}</span>
              <span>commit {shortHash(file.commit)}</span>
              <span>sha256 {shortHash(file.checksumSha256)}</span>
              <span>
                {file.lines.length > 0
                  ? `${t(locale, '第', 'lines')} ${file.lines[0]?.number}–${file.lines[file.lines.length - 1]?.number} ${t(locale, '行', '')}`
                  : t(locale, '无内容', 'empty')}
              </span>
            </div>
            <div className="studio-p1-code-lines" role="region" aria-label={t(locale, '证据文件内容', 'Evidence file content')}>
              {file.lines.length === 0 ? (
                <p className="studio-p1-empty">{t(locale, '起始行超出文件范围。', 'Start line is beyond the end of the file.')}</p>
              ) : (
                file.lines.map(line => (
                  <div key={line.number} className="studio-p1-code-line">
                    <span className="studio-p1-line-no">{line.number}</span>
                    <span className="studio-p1-code-text">{line.text}</span>
                  </div>
                ))
              )}
            </div>
            {file.truncated && file.nextLine !== null ? (
              <div className="studio-p1-actions">
                <span className="studio-p1-hint">
                  {t(locale, `已截断，下一行 ${file.nextLine}。`, `Truncated; next line ${file.nextLine}.`)}
                </span>
                <button type="button" className="studio-p1-btn" onClick={() => void loadMoreFileLines()} disabled={fileBusy}>
                  {t(locale, '继续读取', 'Load more lines')}
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </Section>

      <Section
        title={t(locale, '尝试 Diff 与记录', 'Attempt diff & records')}
        subtitle={t(
          locale,
          'Diff 需要 path（上方输入）与 patchHash；记录按 seq 显示。',
          'Diff needs path (above) and patchHash; records are shown by seq.',
        )}
      >
        <div className="studio-p1-grid">
          <Field label="patchHash" hint={t(locale, '来自变更条目 payload.patchHash 或证据摘要。', 'From the change item payload.patchHash or evidence digest.')}>
            <input
              value={patchHash}
              onChange={event => setPatchHash(event.target.value)}
              placeholder="64-hex / patch hash"
            />
          </Field>
        </div>

        {attempts.length === 0 ? (
          <p className="studio-p1-empty">{t(locale, '会话投影中没有尝试记录。', 'No attempts in the conversation projection.')}</p>
        ) : (
          <ul className="studio-p1-list" aria-label={t(locale, '尝试列表', 'Attempt list')}>
            {attempts.map((attempt, index) => {
              const hash = attempt.headCommit || attempt.baseCommit
              const busyDiff = diffBusyId === attempt.id
              const busyRecords = recordsBusyId === attempt.id
              return (
                <li key={attempt.id} className="studio-p1-card">
                  <div className="studio-p1-card-head">
                    <span className="studio-p1-mono">
                      #{attempt.attemptNo} · {attempt.id}
                    </span>
                    <StateBadge state={attempt.outcome} />
                  </div>
                  <div className="studio-p1-kv">
                    <span>project {attempt.projectId}</span>
                    <span>base {shortHash(attempt.baseCommit)}</span>
                    <span>head {shortHash(attempt.headCommit)}</span>
                    <span>{formatStamp(attempt.startedAt ?? attempt.endedAt)}</span>
                  </div>
                  <div className="studio-p1-actions">
                    <button
                      type="button"
                      className="studio-p1-btn"
                      onClick={() => void loadDiff(attempt.id)}
                      disabled={diffBusyId !== ''}
                    >
                      {busyDiff ? t(locale, 'Diff 加载中…', 'Loading diff…') : t(locale, '加载 Diff', 'Load diff')}
                    </button>
                    <button
                      type="button"
                      className="studio-p1-btn"
                      onClick={() => void loadRecords(attempt.id)}
                      disabled={recordsBusyId !== ''}
                    >
                      {busyRecords ? t(locale, '记录加载中…', 'Loading records…') : t(locale, '加载记录', 'Load records')}
                    </button>
                    <button
                      type="button"
                      className="studio-p1-btn"
                      disabled={!hash}
                      onClick={() => hash && setCommit(hash)}
                    >
                      {t(locale, '设为 commit', 'Use as commit')}
                    </button>
                    <button
                      type="button"
                      className="studio-p1-btn studio-p1-btn--ghost"
                      onClick={() =>
                        setRetryForm(prev => ({
                          ...prev,
                          attemptId: attempt.id,
                          stepId: prev.stepId || plan?.steps?.find(step => step.access === 'read')?.id || prev.stepId,
                        }))
                      }
                    >
                      {t(locale, '填入重试 attemptId', 'Use for retry')}
                    </button>
                    {index === attempts.length - 1 ? <span className="studio-p1-hint">{t(locale, '最新', 'latest')}</span> : null}
                  </div>
                </li>
              )
            })}
          </ul>
        )}

        <ErrorNotice message={diffError} />
        {diff ? (
          <div className="studio-p1-viewer">
            <div className="studio-p1-kv">
              <span className="studio-p1-mono">{diff.path}</span>
              <span>
                {shortHash(diff.baseCommit)} → {shortHash(diff.commit)}
              </span>
              <span>patchHash {shortHash(diff.patchHash)}</span>
              <span>{diff.rows.length} {t(locale, '行', 'rows')}</span>
            </div>
            <div className="studio-p1-diff" role="region" aria-label={t(locale, '尝试 Diff 行', 'Attempt diff rows')}>
              {diff.rows.length === 0 ? (
                <p className="studio-p1-empty">{t(locale, '该补丁中没有此文件的 Diff 行。', 'No diff rows for this path in the patch.')}</p>
              ) : (
                diff.rows.map((row, index) => (
                  <div key={`${row.kind}-${index}`} className={`studio-p1-diff-row studio-p1-diff-row--${row.kind}`}>
                    <span className="studio-p1-line-no">{row.oldLine ?? ''}</span>
                    <span className="studio-p1-line-no">{row.newLine ?? ''}</span>
                    <span className="studio-p1-diff-sign">{row.kind === 'add' ? '+' : row.kind === 'delete' ? '-' : ' '}</span>
                    <span className="studio-p1-code-text">{row.text}</span>
                  </div>
                ))
              )}
            </div>
            {diff.nextCursor ? (
              <p className="studio-p1-hint">
                {t(locale, `Diff 已截断，nextCursor=${diff.nextCursor}。`, `Diff truncated, nextCursor=${diff.nextCursor}.`)}
              </p>
            ) : null}
          </div>
        ) : null}

        <ErrorNotice message={recordsError} />
        {records ? (
          <div className="studio-p1-viewer">
            <div className="studio-p1-kv">
              <span className="studio-p1-mono">attempt {records.attemptId}</span>
              <span>run {records.runId}</span>
              <span>{records.complete ? t(locale, '尝试已结束', 'attempt finished') : t(locale, '尝试进行中', 'attempt in flight')}</span>
              <span>
                {records.records.length} {t(locale, '条', 'records')} · hasMore {String(records.hasMore)} · nextAfter {records.nextAfter}
              </span>
            </div>
            {records.records.length === 0 ? (
              <p className="studio-p1-empty">{t(locale, '该尝试暂无记录。', 'No records for this attempt.')}</p>
            ) : (
              <ul className="studio-p1-list studio-p1-list--scroll">
                {records.records.map(record => (
                  <li key={record.seq} className="studio-p1-card">
                    <div className="studio-p1-card-head">
                      <span className="studio-p1-mono">#{record.seq} · {record.kind}</span>
                      <span className="studio-p1-meta">{formatStamp(record.at)}</span>
                    </div>
                    <div className="studio-p1-kv">
                      {record.tool ? <span>tool {record.tool}</span> : null}
                      {record.command ? <span className="studio-p1-mono">$ {compactPreview(record.command, 80)}</span> : null}
                      {record.stream ? <span>{record.stream}</span> : null}
                      {record.exitCode !== null ? <span>exit {record.exitCode}</span> : null}
                      {record.durationMs !== null ? <span>{record.durationMs} ms</span> : null}
                    </div>
                    {record.text ? <pre className="studio-p1-pre studio-p1-pre--short">{record.text}</pre> : null}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null}
      </Section>

      <Section
        title={t(locale, '退回方案（只读调查）', 'Return plan (read-only investigation)')}
        subtitle={t(
          locale,
          '仅当前未授权方案可退回；使用最新投影里的会话修订。',
          'Only the current unauthorized plan can be returned; uses the latest projected conversation revision.',
        )}
        actions={
          plan ? (
            <button type="button" className="studio-p1-btn" onClick={fillPlanForms}>
              {t(locale, '填入当前方案', 'Fill from current plan')}
            </button>
          ) : undefined
        }
      >
        {plan ? (
          <div className="studio-p1-kv">
            <span className="studio-p1-mono">{plan.id}</span>
            <span>v{plan.version}</span>
            <StateBadge state={plan.state} />
            <span>{plan.authorized ? t(locale, '已授权', 'authorized') : t(locale, '未授权', 'unauthorized')}</span>
            <span className="studio-p1-mono">{shortHash(plan.digest)}</span>
          </div>
        ) : (
          <p className="studio-p1-empty">{t(locale, '当前会话投影没有待审方案。', 'No pending plan in the current projection.')}</p>
        )}
        <div className="studio-p1-grid">
          <Field label="planId">
            <input
              value={returnForm.planId}
              onChange={event => setReturnForm(prev => ({ ...prev, planId: event.target.value }))}
            />
          </Field>
          <Field label="planVersion">
            <input
              type="number"
              min={1}
              value={returnForm.planVersion}
              onChange={event => setReturnForm(prev => ({ ...prev, planVersion: event.target.value }))}
            />
          </Field>
          <Field label="digest" className="studio-p1-field--wide">
            <input
              value={returnForm.digest}
              onChange={event => setReturnForm(prev => ({ ...prev, digest: event.target.value }))}
              placeholder="16–128 chars"
            />
          </Field>
          <Field label="reason" className="studio-p1-field--wide">
            <textarea
              rows={2}
              value={returnForm.reason}
              onChange={event => setReturnForm(prev => ({ ...prev, reason: event.target.value }))}
              placeholder={t(locale, '退回原因（1–2000 字符）', 'Reason (1–2000 chars)')}
            />
          </Field>
        </div>
        <div className="studio-p1-actions">
          <button
            type="button"
            className="studio-p1-btn studio-p1-btn--primary"
            onClick={() => void submitReturn()}
            disabled={returnBusy}
          >
            {returnBusy ? t(locale, '提交中…', 'Submitting…') : t(locale, '退回方案', 'Return plan')}
          </button>
          <span className="studio-p1-hint">
            expectedConversationRevision = {revision}
          </span>
        </div>
        <ErrorNotice message={returnError} />
        <OkNotice message={returnOk} />
      </Section>

      <Section
        title={t(locale, '只读步骤重试', 'Read-only step retry')}
        subtitle={t(
          locale,
          '仅当前回合最新失败的只读尝试可重试；写步骤需重新调查并授权。',
          'Only the latest failed read-only attempt can be retried; write steps need a fresh investigation and authorization.',
        )}
      >
        <div className="studio-p1-grid">
          <Field label="attemptId">
            <input
              value={retryForm.attemptId}
              onChange={event => setRetryForm(prev => ({ ...prev, attemptId: event.target.value }))}
            />
          </Field>
          <Field label="stepId" hint={t(locale, '可从当前方案步骤中选择。', 'Pick from current plan steps.')}>
            <input
              list={stepListId}
              value={retryForm.stepId}
              onChange={event => setRetryForm(prev => ({ ...prev, stepId: event.target.value }))}
            />
          </Field>
          <datalist id={stepListId}>
            {(plan?.steps ?? []).map(step => (
              <option key={step.id} value={step.id}>
                {step.id} · {step.title ?? ''} ({step.access ?? 'read'} · {step.state ?? ''})
              </option>
            ))}
          </datalist>
          <Field label="planId">
            <input
              value={retryForm.planId}
              onChange={event => setRetryForm(prev => ({ ...prev, planId: event.target.value }))}
            />
          </Field>
          <Field label="planVersion">
            <input
              type="number"
              min={1}
              value={retryForm.planVersion}
              onChange={event => setRetryForm(prev => ({ ...prev, planVersion: event.target.value }))}
            />
          </Field>
          <Field label="digest" className="studio-p1-field--wide">
            <input
              value={retryForm.digest}
              onChange={event => setRetryForm(prev => ({ ...prev, digest: event.target.value }))}
              placeholder="16–128 chars"
            />
          </Field>
          <Field label="reason" className="studio-p1-field--wide">
            <textarea
              rows={2}
              value={retryForm.reason}
              onChange={event => setRetryForm(prev => ({ ...prev, reason: event.target.value }))}
              placeholder={t(locale, '重试原因（1–2000 字符）', 'Retry reason (1–2000 chars)')}
            />
          </Field>
        </div>
        <div className="studio-p1-actions">
          <button
            type="button"
            className="studio-p1-btn studio-p1-btn--primary"
            onClick={() => void submitRetry()}
            disabled={retryBusy}
          >
            {retryBusy ? t(locale, '提交中…', 'Submitting…') : t(locale, '提交只读重试', 'Queue read-only retry')}
          </button>
          <span className="studio-p1-hint">expectedConversationRevision = {revision}</span>
        </div>
        <ErrorNotice message={retryError} />
        <OkNotice message={retryOk} />
      </Section>

      {!projection ? <LoadingLine>{t(locale, '会话投影加载中，字段可手动填写。', 'Conversation projection loading; fields remain editable.')}</LoadingLine> : null}
    </div>
  )
}
