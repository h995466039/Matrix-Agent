import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  CircleCheck,
  FileDiff,
  FileText,
  GitBranch,
  ListChecks,
  LoaderCircle,
  MonitorPlay,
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

export interface ProjectActionsPanelProps {
  conversationId: string | null
  onChanged?: () => void
}

type QuickAction = 'changes' | 'read' | 'test' | 'preview'

type ProjectActionBody = ProjectActionRequest & { checkId?: string }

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
  if (state === 'pending') return '待确认'
  if (state === 'failed') return '失败'
  if (state === 'rejected') return '已拒绝'
  if (state === 'canceled' || state === 'cancelled') return '已取消'
  return state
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
  const [readPath, setReadPath] = useState('')
  const [checkId, setCheckId] = useState('')
  const headSeq = useRef(0)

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
    setError(null)
    try {
      const body: ProjectActionBody = {
        scope: { conversationId, projectId },
        actor: { kind: actorTarget.kind, id: actorTarget.id, version: actorTarget.version },
        action,
        expectedHead: head.head,
        ...(action === 'read' ? { path } : {}),
        ...(action === 'test' && checkId.trim() ? { checkId: checkId.trim() } : {}),
      }
      const res = await p2Api.createProjectAction(conversationId, body)
      setReceipt(res)
      const stateText = receiptStateLabel(res.state)
      toast.success(
        '项目动作已受理',
        `${stateText} · 修订 ${res.revision}${res.summary ? ` · ${res.summary}` : ''}`,
      )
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
            <button
              type="button"
              className="mt-btn"
              onClick={() => void run('preview')}
              disabled={actionDisabled}
              title={blockedReason ?? '启动受管预览'}
            >
              {busy === 'preview' ? (
                <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
              ) : (
                <MonitorPlay size={14} aria-hidden="true" />
              )}
              启动预览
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

          <form
            className="mt-inline-form"
            onSubmit={(event) => {
              event.preventDefault()
              void run('test')
            }}
          >
            <input
              className="mt-input"
              value={checkId}
              onChange={(event) => setCheckId(event.target.value)}
              placeholder="检查 ID（可选，默认 test）"
              aria-label="检查 ID"
              maxLength={128}
              disabled={actionDisabled}
              spellCheck={false}
              autoComplete="off"
            />
            <button
              type="submit"
              className="mt-btn"
              disabled={actionDisabled}
              title={blockedReason ?? '运行受管检查'}
            >
              {busy === 'test' ? (
                <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
              ) : (
                <CircleCheck size={14} aria-hidden="true" />
              )}
              运行检查
            </button>
          </form>

          <div className="mt-divider" role="separator" />

          <div className="mt-row">
            <button
              type="button"
              className="mt-btn"
              disabled
              title="修改需要先预览 Diff 并由授权确认，此面板暂未开放。"
            >
              <FileText size={14} aria-hidden="true" /> 修改
            </button>
            <button
              type="button"
              className="mt-btn"
              disabled
              title="撤销需要先预览 Diff 并由授权确认，此面板暂未开放。"
            >
              <Undo2 size={14} aria-hidden="true" /> 撤销
            </button>
            <small className="mt-muted">修改与撤销需要 Diff 预览和授权确认，暂未在此面板开放。</small>
          </div>
        </section>

        {receipt ? <ReceiptCard receipt={receipt} /> : null}
      </div>
    </div>
  )
}

function ReceiptCard({ receipt }: { receipt: ProjectActionReceipt }) {
  const result =
    receipt.result && typeof receipt.result === 'object' ? (receipt.result as Record<string, unknown>) : null
  const kind = typeof result?.kind === 'string' ? result.kind : null
  const readContent = typeof result?.content === 'string' ? result.content : null
  const readMissing = kind === 'read' && result?.content === null
  const passed = typeof result?.passed === 'boolean' ? result.passed : null
  const simulated = result?.simulated === true
  const checkName = typeof result?.checkId === 'string' ? result.checkId : null
  const checks = Array.isArray(result?.checks) ? result.checks : []
  const resultBranch = typeof result?.branch === 'string' ? result.branch : null
  const rows = receipt.diff?.rows ?? []

  return (
    <section className="mt-card" aria-label="最近回执">
      <div className="mt-card__head">
        <h4 className="mt-title">
          <ListChecks size={14} aria-hidden="true" /> 最近回执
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

      {kind === 'test' && passed !== null ? (
        <Notice tone={passed ? 'ok' : 'error'}>
          检查 {checkName ?? 'test'}：{passed ? '通过' : '未通过'}
          {simulated ? '（模拟结果）' : ''}
          {checks.length > 0 ? ` · ${checks.length} 项检查` : ''}
        </Notice>
      ) : null}

      {kind === 'preview' ? (
        <Notice tone="ok">
          预览已登记{simulated ? '（模拟）' : ''}
          {resultBranch ? ` · 分支 ${resultBranch}` : ''}。
        </Notice>
      ) : null}

      {kind === 'changes' ? (
        <Notice tone="info">
          已记录当前工作树改动{resultBranch ? ` · 分支 ${resultBranch}` : ''}。
        </Notice>
      ) : null}

      {kind === 'read' ? (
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
