import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react'
import {
  CheckCircle2,
  CircleAlert,
  Clock3,
  FileDiff,
  FileText,
  GitBranch,
  ListChecks,
  LoaderCircle,
  Play,
  RefreshCw,
  ShieldCheck,
  Undo2,
} from 'lucide-react'
import {
  P2ApiError,
  p2Api,
  type GitFile,
  type ProjectActionReceipt,
  type ProjectActionRequest,
} from '../../features/studio/p2/p2Api'
import { useStudio, useStudioActions } from '../store'
import { pickDefaultTarget, targetKeyOf } from '../types'
import {
  NoConversation,
  Notice,
  Pill,
  ProjectSelect,
  projectLabel,
  toolError,
  toolErrorBrief,
  useConversationProjection,
  useProjectSelection,
  useToolProjects,
  useToolToast,
  type PillTone,
} from './shared'
import IdeTestPanel from './IdeTestPanel'

export interface ProjectActionsPanelProps {
  conversationId: string | null
  onChanged?: () => void
}

type QuickAction = 'changes' | 'read'

type ProjectActionBody = ProjectActionRequest

interface HeadInfo {
  head: string
  branch: string
  indexDigest: string
  files: GitFile[]
}

function targetKindLabel(kind: string): string {
  if (kind === 'model') return '模型'
  if (kind === 'agent') return 'Agent'
  if (kind === 'bot') return 'Bot'
  if (kind === 'engine') return '引擎'
  if (kind === 'team') return '团队'
  return kind
}

function receiptTone(state: string): PillTone {
  if (state === 'completed' || state === 'confirmed') return 'ok'
  if (state === 'pending') return 'warn'
  if (state === 'failed' || state === 'rejected' || state === 'canceled' || state === 'cancelled') return 'danger'
  return 'neutral'
}

function receiptStateLabel(state: string): string {
  if (state === 'completed') return '已完成'
  if (state === 'confirmed') return '已确认'
  if (state === 'pending') return '待确认'
  if (state === 'failed') return '失败'
  if (state === 'rejected') return '已拒绝'
  if (state === 'canceled' || state === 'cancelled') return '已取消'
  return state
}

function receiptSucceeded(state: string): boolean {
  return state === 'completed' || state === 'confirmed'
}

function receiptFailed(state: string): boolean {
  return state === 'failed' || state === 'rejected'
}

function receiptCanceled(state: string): boolean {
  return state === 'canceled' || state === 'cancelled'
}

function actionKindLabel(kind: string | null): string {
  if (kind === 'changes') return '查看改动'
  if (kind === 'read') return '读取文件'
  if (kind === 'test') return '测试'
  if (kind === 'preview') return '预览'
  if (kind === 'edit') return '修改'
  if (kind === 'undo') return '撤销'
  return '项目动作'
}

function receiptErrorText(error: unknown): string | null {
  if (typeof error === 'string' && error.trim()) return error.trim()
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>
    if (typeof record.message === 'string' && record.message.trim()) return record.message.trim()
    if (typeof record.reason === 'string' && record.reason.trim()) return record.reason.trim()
  }
  return null
}

function describeScope(scope: unknown): string {
  if (!scope || typeof scope !== 'object') return ''
  const record = scope as Record<string, unknown>
  const parts: string[] = []
  if (typeof record.conversationId === 'string') parts.push(`conversation ${record.conversationId}`)
  if (typeof record.projectId === 'string') parts.push(`project ${record.projectId}`)
  return parts.join(' · ') || JSON.stringify(scope) || ''
}

function describeActor(actor: unknown): string {
  if (!actor || typeof actor !== 'object') return ''
  const record = actor as Record<string, unknown>
  const kind = typeof record.kind === 'string' ? record.kind : 'actor'
  const id = typeof record.id === 'string' ? record.id : '?'
  const version = typeof record.version === 'number' ? `@v${record.version}` : ''
  return `${kind}:${id}${version}`
}

export default function ProjectActionsPanel({ conversationId, onChanged }: ProjectActionsPanelProps) {
  if (!conversationId) {
    return <NoConversation detail="打开一个会话后即可对项目执行受管操作。" />
  }
  return <ProjectActionsInner key={conversationId} conversationId={conversationId} onChanged={onChanged} />
}

function ProjectActionsInner({
  conversationId,
  onChanged,
}: {
  conversationId: string
  onChanged?: () => void
}) {
  const projection = useConversationProjection(conversationId)
  const projects = useToolProjects(projection)
  const [projectId, selectProject] = useProjectSelection(projects)
  const targets = useStudio((state) => state.targets)
  const draftTargetKey = useStudio((state) => state.drafts[conversationId]?.targetKey ?? null)
  const replayAt = useStudio((state) => state.replayAt)
  const toast = useToolToast()
  const actions = useStudioActions()
  const readListId = useId()

  const defaultActorKey = useMemo(() => {
    if (draftTargetKey && targets.some((target) => targetKeyOf(target) === draftTargetKey)) {
      return draftTargetKey
    }
    const members = projection?.members ?? []
    for (const member of members) {
      if (!member.customAgentId) continue
      const found = targets.find((target) => target.kind === 'agent' && target.id === member.customAgentId)
      if (found) return targetKeyOf(found)
    }
    const fallback = pickDefaultTarget(targets)
    return fallback ? targetKeyOf(fallback) : ''
  }, [draftTargetKey, targets, projection])
  const [actorKey, setActorKey] = useState('')
  const resolvedActorKey = targets.some((target) => targetKeyOf(target) === actorKey) ? actorKey : defaultActorKey
  const actorTarget = targets.find((target) => targetKeyOf(target) === resolvedActorKey) ?? null
  const projectCode = projectLabel(projects, projectId)

  const [head, setHead] = useState<HeadInfo | null>(null)
  const [headLoading, setHeadLoading] = useState(false)
  const [headError, setHeadError] = useState<string | null>(null)
  const [busy, setBusy] = useState<QuickAction | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [receipt, setReceipt] = useState<ProjectActionReceipt | null>(null)
  const [lastAction, setLastAction] = useState<QuickAction | null>(null)
  const [readPath, setReadPath] = useState('')
  const headSeq = useRef(0)
  const receiptRef = useRef<HTMLElement | null>(null)

  const loadHead = useCallback(
    async (announce = false): Promise<void> => {
      if (!projectId || replayAt !== null) {
        setHead(null)
        return
      }
      const seq = ++headSeq.current
      setHeadLoading(true)
      setHeadError(null)
      try {
        const status = await p2Api.gitStatus(conversationId, projectId)
        if (seq !== headSeq.current) return
        setHead({
          head: status.head,
          branch: status.branch,
          indexDigest: status.indexDigest,
          files: status.files ?? [],
        })
      } catch (err) {
        if (seq !== headSeq.current) return
        setHead(null)
        setHeadError(toolError(err))
        if (announce) toast.error('无法读取项目 HEAD', err)
      } finally {
        if (seq === headSeq.current) setHeadLoading(false)
      }
    },
    [conversationId, projectId, replayAt, toast],
  )

  useEffect(() => {
    setHead(null)
    setHeadError(null)
    setError(null)
    setReceipt(null)
    setLastAction(null)
    setReadPath('')
    if (!projectId || replayAt !== null) {
      setHeadLoading(false)
      return
    }
    void loadHead(false)
    return () => {
      headSeq.current += 1
    }
  }, [loadHead, projectId, replayAt])

  useEffect(() => {
    if (!receipt) return
    const frame = window.requestAnimationFrame(() => {
      receiptRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [receipt])

  const refreshHead = () => {
    if (headLoading) return
    void loadHead(true)
  }

  const blockedReason =
    replayAt !== null
      ? '历史回放模式下不能执行项目操作。'
      : !projectId
        ? '当前会话没有关联项目。'
        : !actorTarget
          ? '没有可用的执行目标，请先在设置中配置模型或 Agent。'
          : headError
            ? `无法读取项目 HEAD：${headError}`
            : headLoading && !head
              ? '正在读取项目 HEAD…'
              : !head
                ? '尚未读取项目 HEAD。'
                : !head.head
                  ? '项目还没有提交（缺少 HEAD），无法执行项目动作。'
                  : null

  const run = async (action: QuickAction) => {
    if (busy) return
    if (blockedReason) {
      toast.warn('暂时无法执行项目动作', blockedReason)
      return
    }
    if (!projectId || !actorTarget || !head) return
    const path = readPath.trim()
    if (action === 'read' && !path) {
      toast.warn('请填写文件路径', '例如 README.md 或 src/store.config.ts')
      return
    }
    setBusy(action)
    setLastAction(action)
    setError(null)
    try {
      const body: ProjectActionBody = {
        scope: { conversationId, projectId },
        actor: { kind: actorTarget.kind, id: actorTarget.id, version: actorTarget.version },
        action,
        expectedHead: head.head,
        ...(action === 'read' ? { path } : {}),
      }
      const res = await p2Api.createProjectAction(conversationId, body)
      setReceipt(res)
      const actionLabel = actionKindLabel(action)
      const stateText = receiptStateLabel(res.state)
      const detail = `${stateText} · 修订 ${res.revision}${res.summary ? ` · ${res.summary}` : ''}`
      if (receiptSucceeded(res.state)) {
        toast.success(`${actionLabel}已完成`, detail)
      } else if (res.state === 'pending') {
        toast.info(`${actionLabel}等待确认`, detail)
      } else if (receiptFailed(res.state) || receiptCanceled(res.state)) {
        toast.error(`${actionLabel}未完成`, detail)
      } else {
        toast.info(`${actionLabel}已返回回执`, detail)
      }
      void actions.refreshProjection(conversationId)
      onChanged?.()
    } catch (err) {
      setError(toolError(err))
      if (err instanceof P2ApiError && (err.status === 409 || err.status === 422)) {
        toast.warn('项目动作未执行', toolErrorBrief(err))
        void loadHead(false)
      } else {
        toast.error('项目动作失败', err)
      }
    } finally {
      setBusy(null)
    }
  }

  const busyNow = busy !== null
  const actionDisabled = busyNow || blockedReason !== null

  return (
    <div className="mt" aria-label="项目动作">
      <div className="mt-bar">
        <ProjectSelect projects={projects} value={projectId} onChange={selectProject} disabled={busyNow} />
        <label className="mt-pick mt-pick--grow" title="执行者">
          <ShieldCheck size={14} aria-hidden="true" />
          <span className="mt-sr-only">执行者</span>
          <select
            className="mt-select"
            aria-label="执行者"
            value={resolvedActorKey}
            onChange={(event) => setActorKey(event.target.value)}
            disabled={busyNow || targets.length === 0}
          >
            {targets.length === 0 ? <option value="">没有可用执行目标</option> : null}
            {targets.map((target) => (
              <option key={targetKeyOf(target)} value={targetKeyOf(target)}>
                {target.name} · {targetKindLabel(target.kind)}
              </option>
            ))}
          </select>
        </label>
        <span className="mt-grow" />
        <button
          type="button"
          className="mt-icon-btn"
          onClick={refreshHead}
          disabled={headLoading || busyNow || replayAt !== null || !projectId}
          aria-label="刷新项目 HEAD"
          title="刷新项目 HEAD"
        >
          <RefreshCw size={14} className={headLoading ? 'mt-spin' : undefined} aria-hidden="true" />
        </button>
      </div>

      <div className="mt-scroll">
        <p className="mt-muted mt-small">
          在所选项目的当前 HEAD 上执行受管动作；回执会写回原会话时间线。
        </p>

        {blockedReason ? (
          <Notice tone={replayAt !== null ? 'warn' : headError ? 'error' : 'info'}>{blockedReason}</Notice>
        ) : null}

        <section className="mt-card" aria-label="作用快照">
          <div className="mt-card__head">
            <h4 className="mt-title">
              <GitBranch size={14} aria-hidden="true" /> 作用快照
            </h4>
            {head ? (
              <>
                <Pill tone="blue">{head.branch || 'HEAD'}</Pill>
                <span className="mt-meta-text">
                  HEAD{' '}
                  <code className="mt-code" title={head.head}>
                    {head.head ? head.head.slice(0, 7) : '（无提交）'}
                  </code>
                </span>
                <span className="mt-meta-text">
                  索引{' '}
                  <code className="mt-code" title={head.indexDigest}>
                    {head.indexDigest.slice(0, 8)}
                  </code>
                </span>
              </>
            ) : (
              <span className="mt-meta-text">{headLoading ? '正在读取…' : '未读取'}</span>
            )}
            <span className="mt-grow" />
            <span className="mt-meta-text">项目 {projectCode}</span>
          </div>
          {head && head.files.length > 0 ? (
            <div className="mt-fact mt-muted mt-small">
              <span>当前改动 {head.files.length} 个文件：</span>
              {head.files.slice(0, 4).map((file) => (
                <code key={file.path} className="mt-code">
                  {file.path}
                </code>
              ))}
              {head.files.length > 4 ? <span>等</span> : null}
            </div>
          ) : head && head.head ? (
            <p className="mt-muted mt-small">工作树干净，没有未提交的改动。</p>
          ) : null}
        </section>

        {error ? <Notice tone="error">{error}</Notice> : null}

        <section className="mt-card" aria-label="项目动作">
          <div className="mt-card__head">
            <h4 className="mt-title">
              <Play size={14} aria-hidden="true" /> 只读与受管检查
            </h4>
            <span className="mt-grow" />
            {busy ? (
              <span className="mt-meta-text">
                <LoaderCircle size={12} className="mt-spin" aria-hidden="true" /> 执行中…
              </span>
            ) : null}
          </div>

          <div className="mt-row">
            <button
              type="button"
              className="mt-btn"
              onClick={() => void run('changes')}
              disabled={actionDisabled}
              title={blockedReason ?? '查看当前工作树改动'}
            >
              {busy === 'changes' ? (
                <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
              ) : (
                <FileDiff size={14} aria-hidden="true" />
              )}
              查看改动
            </button>
          </div>

          <form
            className="mt-inline-form"
            onSubmit={(event) => {
              event.preventDefault()
              void run('read')
            }}
          >
            <input
              className="mt-input"
              value={readPath}
              onChange={(event) => setReadPath(event.target.value)}
              placeholder="文件路径，例如 README.md"
              aria-label="读取文件路径"
              list={readListId}
              maxLength={500}
              disabled={actionDisabled}
              spellCheck={false}
              autoComplete="off"
            />
            <datalist id={readListId}>
              {(head?.files ?? []).map((file) => (
                <option key={file.path} value={file.path} />
              ))}
            </datalist>
            <button
              type="submit"
              className="mt-btn"
              disabled={actionDisabled || readPath.trim().length === 0}
              title={blockedReason ?? '读取项目文件'}
            >
              {busy === 'read' ? (
                <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
              ) : (
                <FileText size={14} aria-hidden="true" />
              )}
              读取文件
            </button>
          </form>

          <Notice tone="warn">
            受管项目动作的写入执行器未配置：修改和撤销不可用，提交时会被拒绝。测试与调试请使用下方“测试与调试”面板（在本地独立进程中运行，不写入会话回执）。
          </Notice>

          <div className="mt-divider" role="separator" />

          <div className="mt-row">
            <button
              type="button"
              className="mt-btn"
              disabled
              title="当前部署未配置受控写入执行器，请通过工程任务提交受控修改。"
            >
              <FileText size={14} aria-hidden="true" /> 修改（不可用）
            </button>
            <button
              type="button"
              className="mt-btn"
              disabled
              title="当前部署未配置受控写入执行器，请通过工程任务提交受控撤销。"
            >
              <Undo2 size={14} aria-hidden="true" /> 撤销（不可用）
            </button>
            <small className="mt-muted">修改与撤销需要受控写入执行器，请通过工程任务执行。</small>
          </div>
        </section>

        {receipt ? (
          <ReceiptCard
            receipt={receipt}
            action={lastAction}
            retrying={busy !== null}
            cardRef={receiptRef}
            onRetry={
              lastAction === 'read'
                ? () => void run('read')
                : () => void run('changes')
            }
          />
        ) : null}

        <IdeTestPanel
          conversationId={conversationId}
          projectId={projectId}
          projectCode={projectCode}
          readOnly={replayAt !== null}
          onChanged={onChanged}
        />
      </div>
    </div>
  )
}

const RECEIPT_FILE_LIMIT = 20
const RECEIPT_DIFF_LIMIT = 6000

function ReceiptCard({
  receipt,
  action,
  retrying,
  onRetry,
  cardRef,
}: {
  receipt: ProjectActionReceipt
  action: QuickAction | null
  retrying?: boolean
  onRetry?: () => void
  cardRef?: RefObject<HTMLElement | null>
}) {
  const [showAllFiles, setShowAllFiles] = useState(false)
  const [showFullDiff, setShowFullDiff] = useState(false)
  const result =
    receipt.result && typeof receipt.result === 'object' ? (receipt.result as Record<string, unknown>) : null
  const kind = typeof result?.kind === 'string' ? result.kind : null
  const actionLabel = actionKindLabel(kind ?? action)
  const succeeded = receiptSucceeded(receipt.state)
  const failed = receiptFailed(receipt.state)
  const canceled = receiptCanceled(receipt.state)
  const pending = receipt.state === 'pending'
  const failureReason = receiptErrorText(receipt.error) ?? receipt.summary ?? null
  const heading = failed
    ? receipt.state === 'rejected'
      ? `${actionLabel}被拒绝`
      : `${actionLabel}失败`
    : canceled
      ? `${actionLabel}已取消`
      : pending
        ? `${actionLabel}等待确认`
        : succeeded
          ? `${actionLabel}完成`
          : '最近回执'
  const StateIcon = failed || canceled ? CircleAlert : pending ? Clock3 : succeeded ? CheckCircle2 : ListChecks
  const readContent = typeof result?.content === 'string' ? result.content : null
  const readMissing = kind === 'read' && result?.content === null
  const resultBranch = typeof result?.branch === 'string' ? result.branch : null
  const changeFiles = Array.isArray(result?.files)
    ? result.files.filter((entry): entry is { path?: unknown; status?: unknown } =>
        Boolean(entry && typeof entry === 'object'),
      )
    : []
  const changeDiff = typeof result?.diff === 'string' ? result.diff : ''
  const rows = receipt.diff?.rows ?? []
  const visibleFiles = showAllFiles ? changeFiles : changeFiles.slice(0, RECEIPT_FILE_LIMIT)
  const filesTruncated = changeFiles.length > RECEIPT_FILE_LIMIT
  const diffTruncated = changeDiff.length > RECEIPT_DIFF_LIMIT
  let diffPreview = changeDiff
  if (diffTruncated) {
    const slice = changeDiff.slice(0, RECEIPT_DIFF_LIMIT)
    const boundary = slice.lastIndexOf('\n')
    diffPreview = boundary > RECEIPT_DIFF_LIMIT * 0.6 ? slice.slice(0, boundary) : slice
  }
  const shownDiff = showFullDiff ? changeDiff : diffPreview

  return (
    <section
      ref={cardRef}
      className="mt-card mt-receipt"
      data-state={receipt.state}
      aria-label="最近回执"
    >
      <div className="mt-card__head">
        <h4 className="mt-title mt-receipt__title" data-state={receipt.state}>
          <StateIcon size={14} aria-hidden="true" /> {heading}
        </h4>
        <Pill tone={receiptTone(receipt.state)}>{receiptStateLabel(receipt.state)}</Pill>
        <Pill tone="neutral">修订 {receipt.revision}</Pill>
        {receipt.branch ? <Pill tone="blue">{receipt.branch}</Pill> : null}
        <span className="mt-grow" />
        {receipt.toolId ? (
          <span className="mt-meta-text">
            工具句柄{' '}
            <code className="mt-code" title={receipt.toolId}>
              {receipt.toolId}
            </code>
          </span>
        ) : null}
      </div>

      {receipt.summary ? <p className="mt-receipt-summary">{receipt.summary}</p> : null}

      <dl className="mt-facts">
        <dt>动作 ID</dt>
        <dd>
          <code>{receipt.actionId}</code>
        </dd>
        {receipt.path ? (
          <>
            <dt>路径</dt>
            <dd>
              <code>{receipt.path}</code>
            </dd>
          </>
        ) : null}
        {receipt.scope ? (
          <>
            <dt>范围</dt>
            <dd>
              <code>{describeScope(receipt.scope)}</code>
            </dd>
          </>
        ) : null}
        {receipt.actor ? (
          <>
            <dt>执行者</dt>
            <dd>
              <code>{describeActor(receipt.actor)}</code>
            </dd>
          </>
        ) : null}
      </dl>

      {failed || canceled ? (
        <Notice
          tone={failed ? 'error' : 'warn'}
          action={
            onRetry ? (
              <button
                type="button"
                className="mt-btn"
                onClick={onRetry}
                disabled={retrying}
              >
                {retrying ? (
                  <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                ) : (
                  <RefreshCw size={14} aria-hidden="true" />
                )}
                {retrying ? '重试中…' : `重试${actionLabel}`}
              </button>
            ) : null
          }
        >
          {failed ? `${actionLabel}失败` : `${actionLabel}已取消`}
          {failureReason ? `：${failureReason}` : '。'}
        </Notice>
      ) : null}

      {pending ? (
        <Notice tone="warn">
          {actionLabel}正在等待确认，尚未完成。完成前请不要把该回执当作最终结果。
        </Notice>
      ) : null}

      {kind === 'test' || kind === 'preview' ? (
        <Notice tone="warn">
          {kind === 'test' ? '测试' : '预览'}不可用：当前部署未配置对应的受控执行器，请通过工程任务执行。
        </Notice>
      ) : null}

      {kind === 'changes' && succeeded ? (
        <Notice tone="info">
          已读取当前工作树改动{resultBranch ? ` · 分支 ${resultBranch}` : ''}
          {changeFiles.length > 0 ? ` · ${changeFiles.length} 个文件` : ' · 工作树干净'}。
        </Notice>
      ) : null}

      {kind === 'changes' && changeFiles.length > 0 ? (
        <>
          <div className="mt-receipt-scope">
            <span>
              已列出 {visibleFiles.length} / {changeFiles.length} 个文件
            </span>
            {filesTruncated ? (
              <button
                type="button"
                className="mt-btn"
                onClick={() => setShowAllFiles((value) => !value)}
                aria-expanded={showAllFiles}
              >
                {showAllFiles
                  ? '收起文件列表'
                  : `展开其余 ${changeFiles.length - RECEIPT_FILE_LIMIT} 个文件`}
              </button>
            ) : null}
          </div>
          <ul className="mt-files">
            {visibleFiles.map((file, index) => (
              <li key={`${String(file.path ?? index)}-${index}`} className="mt-file">
                <span className="mt-file__path">{String(file.path ?? '')}</span>
                <Pill tone="neutral">{String(file.status ?? 'modified')}</Pill>
              </li>
            ))}
          </ul>
        </>
      ) : null}

      {kind === 'changes' && changeDiff ? (
        <>
          {diffTruncated ? (
            <div className="mt-receipt-scope">
              <span>
                {showFullDiff
                  ? `已显示全部 ${changeDiff.length.toLocaleString('zh-CN')} 个字符`
                  : `已显示前 ${shownDiff.length.toLocaleString('zh-CN')} / ${changeDiff.length.toLocaleString('zh-CN')} 个字符`}
              </span>
              <button
                type="button"
                className="mt-btn"
                onClick={() => setShowFullDiff((value) => !value)}
                aria-expanded={showFullDiff}
              >
                {showFullDiff ? '收起差异' : '展开完整差异'}
              </button>
            </div>
          ) : null}
          <pre className="mt-pre" aria-label="Git 补丁预览">
            {shownDiff}
          </pre>
        </>
      ) : null}

      {kind === 'read' && succeeded ? (
        readContent !== null ? (
          <pre className="mt-pre" aria-label="读取到的文件内容">
            {readContent}
          </pre>
        ) : (
          <Notice tone={readMissing ? 'warn' : 'info'}>
            {readMissing ? '文件不存在或没有可读取的内容。' : '读取完成。'}
          </Notice>
        )
      ) : null}

      {rows.length > 0 ? (
        <div className="mt-diff mt-diff--receipt" role="region" aria-label="回执 Diff">
          {rows.map((row, index) => (
            <span
              key={index}
              className="mt-diff__line"
              data-kind={row.kind === 'add' ? 'add' : row.kind === 'delete' || row.kind === 'del' ? 'del' : 'ctx'}
            >
              {row.text && row.text.length > 0 ? row.text : '\u00a0'}
            </span>
          ))}
        </div>
      ) : null}
    </section>
  )
}
