import { memo, useMemo, type ReactNode } from 'react'
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Copy,
  FileCode,
  FlaskConical,
  GitFork,
  History,
  Info,
  Link2,
  ListChecks,
  MessageSquare,
  PackageCheck,
  Paperclip,
  Quote,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Wrench,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import type {
  ConversationProjection,
  StudioGenerationState,
  StudioTarget,
  StudioUsage,
  WorkConversationItem,
} from '../../types'
import { useStudioActions, useStudioStore } from '../store'
import {
  formatShortTime,
  makeDefaultDraft,
  targetInitials,
} from '../types'
import RichText from './RichText'
import StatusCards from './StatusCards'
import {
  ACTION_LABEL,
  INTENT_LABEL,
  TARGET_KIND_LABEL,
  asNumber,
  asRecord,
  asString,
  firstLine,
  formatTokens,
  parseTargetAuthorRef,
  targetKindClass,
} from './helpers'

export interface TimelineProps {
  projection: ConversationProjection
  tabKey: string
  targets: StudioTarget[]
}

type StepState = 'done' | 'warn' | 'running'

interface StepDescription {
  label: string
  icon: LucideIcon
  state: StepState
  summary: string
}

function isMessageItem(item: WorkConversationItem): boolean {
  return item.kind === 'message'
}

function normalizeUsage(value: unknown): StudioUsage | null {
  const record = asRecord(value)
  if (!Object.keys(record).length) return null
  const usage: StudioUsage = {
    inputTokens: asNumber(record.inputTokens),
    outputTokens: asNumber(record.outputTokens),
    cachedInputTokens: asNumber(record.cachedInputTokens),
    generationMs: asNumber(record.generationMs),
    contextWindow: asNumber(record.contextWindow),
    source:
      record.source === 'provider' || record.source === 'estimate' ? record.source : 'unknown',
  }
  const hasAny =
    usage.inputTokens != null ||
    usage.outputTokens != null ||
    usage.cachedInputTokens != null ||
    usage.generationMs != null
  return hasAny ? usage : null
}

function describeStep(item: WorkConversationItem): StepDescription {
  const p = asRecord(item.payload)
  switch (item.kind) {
    case 'activity': {
      const tool = asString(p.tool)
      const running = p.state === 'running' || p.state === 'queued'
      const failed = p.state === 'failed' || p.state === 'error'
      return {
        label: tool ? `工具 · ${tool}` : '工具调用',
        icon: Wrench,
        state: running ? 'running' : failed ? 'warn' : 'done',
        summary: firstLine(asString(p.summary) || item.body || tool, 110) || '工具执行',
      }
    }
    case 'change': {
      const filesTouched =
        asNumber(p.filesTouched) ??
        (Array.isArray(p.files) ? p.files.length : null)
      const insertions = asNumber(p.insertions)
      const deletions = asNumber(p.deletions)
      const counts =
        insertions != null || deletions != null
          ? ` (+${insertions ?? 0}/-${deletions ?? 0})`
          : ''
      return {
        label: '变更',
        icon: FileCode,
        state: 'done',
        summary:
          firstLine(item.body, 110) ||
          `变更 ${filesTouched ?? '若干'} 个文件${counts}`,
      }
    }
    case 'test': {
      const passed = asNumber(p.passed)
      const failed = asNumber(p.failed)
      const total = asNumber(p.total)
      const counts =
        passed != null || failed != null
          ? `${passed ?? 0} 通过 / ${failed ?? 0} 失败${total != null ? ` · 共 ${total}` : ''}`
          : ''
      return {
        label: '测试',
        icon: FlaskConical,
        state: (failed ?? 0) > 0 ? 'warn' : 'done',
        summary: firstLine(item.body, 110) || counts || '测试结果',
      }
    }
    case 'collaboration':
      return {
        label: '协作',
        icon: GitFork,
        state: 'done',
        summary: firstLine(asString(p.summary) || item.body, 110) || '协作分工',
      }
    case 'decision': {
      const action = asString(p.action)
      return {
        label: '决策',
        icon: ShieldCheck,
        state: action === 'rework' || action === 'rejected' ? 'warn' : 'done',
        summary:
          firstLine(item.body, 110) ||
          (ACTION_LABEL[action] ? `决策：${ACTION_LABEL[action]}` : '用户决策'),
      }
    }
    case 'delivery': {
      const state = asString(p.state)
      const revision = asNumber(p.revision)
      return {
        label: '交付',
        icon: PackageCheck,
        state: state === 'pending' || state === 'rework_requested' || state === 'draft' ? 'warn' : 'done',
        summary:
          firstLine(item.body, 110) ||
          (revision != null ? `交付修订 v${revision}` : '交付状态更新'),
      }
    }
    case 'plan': {
      const version = asNumber(p.version)
      const authorized = p.authorized === true
      return {
        label: '计划',
        icon: ListChecks,
        state: authorized ? 'done' : 'warn',
        summary:
          firstLine(item.body, 110) ||
          `计划${version != null ? ` v${version}` : ''}${authorized ? '已授权' : '待审阅'}`,
      }
    }
    case 'recovery':
      return {
        label: '恢复核对',
        icon: History,
        state: 'warn',
        summary:
          firstLine(item.body, 110) ||
          asString(p.note) ||
          asString(p.outcome) ||
          '需要人工核对',
      }
    case 'system':
    default:
      return {
        label: item.kind === 'system' ? '系统' : item.kind,
        icon: Info,
        state: 'done',
        summary: firstLine(item.body, 110) || asString(p.message) || '系统事件',
      }
  }
}

function refLabel(ref: unknown, index: number): string {
  const record = asRecord(ref)
  switch (asString(record.kind)) {
    case 'project':
      return `项目 ${asString(record.projectId).slice(0, 10) || ''}`.trim()
    case 'file':
      return asString(record.path) || `文件引用 ${index + 1}`
    case 'diff-line':
      return `${asString(record.path) || 'Diff'}:${record.startLine ?? ''}`
    case 'record':
      return `记录 #${record.seq ?? ''}`
    case 'mention':
      return '提及对象'
    case 'node':
      return `节点 ${asString(record.nodeId).slice(0, 10) || ''}`.trim()
    case 'tool-excerpt':
      return '工具摘录'
    case 'conversation':
      return '引用会话'
    default:
      return `引用 ${index + 1}`
  }
}

function payloadJson(payload: Record<string, unknown>): string {
  if (!Object.keys(payload).length) return ''
  try {
    const seen = new WeakSet<object>()
    const text = JSON.stringify(
      payload,
      (_key, value: unknown) => {
        if (typeof value === 'string') {
          return value.length > 420 ? `${value.slice(0, 420)}…（已截断 ${value.length - 420} 字符）` : value
        }
        if (value && typeof value === 'object') {
          if (seen.has(value)) return '[重复引用]'
          seen.add(value)
        }
        return value
      },
      2,
    )
    if (!text) return ''
    return text.length > 3600 ? `${text.slice(0, 3600)}\n…（原始数据过长，已截断）` : text
  } catch {
    return ''
  }
}

function UsageRow({ usage }: { usage: StudioUsage }) {
  const input = usage.inputTokens
  const output = usage.outputTokens
  const ms = usage.generationMs
  const window = usage.contextWindow
  const tps =
    output != null && ms != null && ms > 0
      ? `${(output / (ms / 1000)).toFixed(1)} tok/s`
      : '—'
  const context =
    input != null && window != null && window > 0
      ? `${Math.min(100, Math.round((input / window) * 100))}%`
      : '—'
  const cacheHit =
    usage.cachedInputTokens != null && input != null && input > 0
      ? `${Math.min(100, Math.round((usage.cachedInputTokens / input) * 100))}%`
      : null
  return (
    <div
      className="conv-usage"
      title={
        window != null && input != null
          ? `上下文用量 ${input} / ${window} tokens`
          : '本次生成用量'
      }
    >
      {usage.source === 'estimate' ? <span className="conv-usage-tag">估算</span> : null}
      <span>输入 {input != null ? `${formatTokens(input)} tokens` : '—'}</span>
      <span>输出 {output != null ? `${formatTokens(output)} tokens` : '—'}</span>
      <span>TPS {tps}</span>
      <span>上下文 {context}</span>
      {cacheHit != null ? <span>缓存命中 {cacheHit}</span> : null}
    </div>
  )
}

function UserMessageRow({
  item,
  targets,
}: {
  item: WorkConversationItem
  targets: StudioTarget[]
}) {
  const p = asRecord(item.payload)
  const body = item.body ?? ''
  const requestedAction = asString(p.requestedAction)
  const route = asString(p.route) || (['investigate', 'modify'].includes(requestedAction) ? 'task' : 'reply')
  const intent = asString(p.intent) || (requestedAction === 'plan' ? 'plan' : '')
  const authorName = asString(p.authorName)
  const sender = !authorName || authorName === '你' ? '我' : authorName
  const targetName = asString(p.targetName)
  const modelId = asString(p.modelId)
  const target = targetName ? targets.find((entry) => entry.name === targetName) : undefined
  const modelName =
    (modelId && target?.models.find((model) => model.id === modelId)?.name) || modelId
  const refs = Array.isArray(p.refs)
    ? p.refs
    : Array.isArray(p.contextRefs)
      ? p.contextRefs
      : []
  const attachments = Array.isArray(p.attachmentIds) ? p.attachmentIds : []
  const chips: ReactNode[] = []
  refs.slice(0, 4).forEach((ref, index) => {
    const label = refLabel(ref, index)
    chips.push(
      <span className="quoted" key={`ref-${index}`} title={label}>
        <Link2 size={12} aria-hidden="true" />
        <span className="ellipsis">{label}</span>
      </span>,
    )
  })
  if (refs.length > 4) {
    chips.push(
      <span className="quoted" key="ref-more">
        +{refs.length - 4}
      </span>,
    )
  }
  if (attachments.length) {
    chips.push(
      <span className="quoted" key="attachments">
        <Paperclip size={12} aria-hidden="true" />
        {attachments.length} 个附件
      </span>,
    )
  }

  return (
    <div className="conv-item conv-user">
      {chips.length ? <div className="conv-user-chips">{chips}</div> : null}
      <div className="question">
        <div>
          <RichText text={body || '（空消息）'} />
        </div>
      </div>
      <div className="conv-user-meta">
        <span>{sender}</span>
        {route === 'task' ? <span className="conv-mini-tag conv-mini-tag--task">工程任务</span> : null}
        {intent === 'plan' ? (
          <span className="conv-mini-tag">{INTENT_LABEL.plan}</span>
        ) : intent && intent !== 'ask' && intent !== 'auto' && route === 'task' ? (
          <span className="conv-mini-tag">{INTENT_LABEL[intent] ?? intent}</span>
        ) : null}
        {targetName ? <span>发给 {targetName}</span> : null}
        {modelName ? <span>{modelName}</span> : null}
        {item.createdAt ? (
          <time dateTime={item.createdAt}>{formatShortTime(item.createdAt)}</time>
        ) : null}
      </div>
    </div>
  )
}

interface AssistantRowProps {
  item: WorkConversationItem
  targets: StudioTarget[]
  activeGenId: string | null
  activeGenState: StudioGenerationState | null
  latestGenId: string | null
  latestGenState: StudioGenerationState | null
  isLatestReply: boolean
  canRegenerate: boolean
  readOnly: boolean
}

function AssistantMessageRow({
  item,
  targets,
  activeGenId,
  activeGenState,
  latestGenId,
  latestGenState,
  isLatestReply,
  canRegenerate,
  readOnly,
}: AssistantRowProps) {
  const actions = useStudioActions()
  const store = useStudioStore()
  const p = asRecord(item.payload)
  const body = item.body ?? ''
  const isStudioReply = item.sourceType === 'studio_reply'
  const generationId = asString(p.generationId) || (isStudioReply ? item.sourceId ?? '' : '')
  const isActiveGeneration = !!generationId && generationId === activeGenId
  const isLatestGeneration = !!generationId && generationId === latestGenId
  const rawState = asString(p.state)
  const state =
    isActiveGeneration && activeGenState
      ? activeGenState
      : isLatestGeneration && latestGenState
        ? latestGenState
        : rawState || 'completed'
  const active =
    isActiveGeneration && (state === 'queued' || state === 'streaming' || state === 'stopping')
  const isQueued = active && state === 'queued'
  const isStreaming = active && (state === 'streaming' || state === 'stopping')

  const parsedAuthor = parseTargetAuthorRef(item.authorRef)
  const target = parsedAuthor
    ? targets.find((entry) => entry.kind === parsedAuthor.kind && entry.id === parsedAuthor.id) ??
      targets.find((entry) => entry.id === parsedAuthor.id)
    : undefined
  const fallbackAuthor = item.authorRef?.startsWith('member:')
    ? '团队成员'
    : item.authorRef === 'coordinator'
      ? '协调员'
      : item.authorRef === 'system'
        ? '系统'
        : '助手'
  const name =
    asString(p.targetName) || asString(p.authorName) || target?.name || fallbackAuthor
  const kind = target?.kind ?? parsedAuthor?.kind ?? 'assistant'
  const kindClass = targetKindClass(kind)
  const modelId = asString(p.modelId)
  const modelName =
    (modelId && target?.models.find((model) => model.id === modelId)?.name) ||
    modelId ||
    (kind !== 'team' ? asString(p.modelId) : '')
  const metaParts = [
    target ? TARGET_KIND_LABEL[target.kind] : '',
    target?.harness ?? '',
    modelName && modelName !== name ? modelName : '',
    asString(p.projectCode),
  ].filter((part): part is string => Boolean(part))
  const meta = Array.from(new Set(metaParts)).join(' · ')
  const usage = normalizeUsage(p.usage)
  const errorRecord = asRecord(p.error)
  const errorMessage =
    asString(errorRecord.message) || asString(errorRecord.code) || ''

  const copy = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('unavailable')
      await navigator.clipboard.writeText(body)
      actions.showToast('已复制回复', undefined, 'ok')
    } catch {
      actions.showToast('复制失败', '当前环境无法写入剪贴板。', 'warn')
    }
  }

  const quote = () => {
    const tabKey = store.getState().activeTab
    if (!tabKey) return
    const current = store.getState().drafts[tabKey] ?? makeDefaultDraft()
    const mention = `@${name} `
    const existing = current.body
    let next: string
    if (!existing.trim()) next = mention
    else if (/\s$/.test(existing)) next = `${existing}${mention}`
    else next = `${existing} ${mention}`
    actions.updateDraft(tabKey, { body: next })
    window.requestAnimationFrame(() => {
      const input = document.getElementById('message') as HTMLTextAreaElement | null
      if (!input) return
      input.focus({ preventScroll: true })
      const end = input.value.length
      try {
        input.setSelectionRange(end, end)
      } catch {
        // ignore selection failures
      }
    })
  }

  const regenerate = () => {
    void actions.regenerate(generationId || undefined)
  }

  const showRegenerate =
    isStudioReply &&
    isLatestReply &&
    canRegenerate &&
    ['completed', 'stopped', 'failed', 'interrupted'].includes(state)

  let note: ReactNode = null
  if (state === 'failed') {
    note = (
      <div className="conv-reply-note" role="status">
        <AlertTriangle size={14} aria-hidden="true" />
        <span>{errorMessage ? `生成失败：${errorMessage}` : '生成失败，可重新生成。'}</span>
      </div>
    )
  } else if (state === 'interrupted') {
    note = (
      <div className="conv-reply-note" role="status">
        <AlertTriangle size={14} aria-hidden="true" />
        <span>{errorMessage ? `生成已中断：${errorMessage}` : '生成已中断，可重新生成。'}</span>
      </div>
    )
  } else if (state === 'unknown') {
    note = (
      <div className="conv-reply-note" role="status">
        <AlertTriangle size={14} aria-hidden="true" />
        <span>生成状态未知，请刷新核对。</span>
        {!readOnly ? (
          <button
            type="button"
            onClick={() => {
              const tabKey = store.getState().activeTab
              if (tabKey) void actions.refreshProjection(tabKey)
            }}
          >
            <RefreshCw size={12} aria-hidden="true" />
            刷新核对
          </button>
        ) : null}
      </div>
    )
  } else if (state === 'stopped') {
    note = (
      <div className="conv-reply-note conv-reply-note--info" role="status">
        <span>{body ? '已停止生成，以上为已保留的部分。' : '已停止生成。'}</span>
      </div>
    )
  }

  const showEmptyActiveNote = !body && active

  return (
    <article className="conv-item conv-reply" aria-busy={active}>
      <div className="author">
        <span className={`avatar conv-avatar conv-avatar--${kindClass}`} aria-hidden="true">
          {targetInitials(name)}
        </span>
        <strong className="ellipsis conv-author-name">{name}</strong>
        {meta ? (
          <small className="ellipsis conv-author-meta" title={meta}>
            {meta}
          </small>
        ) : null}
        {item.createdAt ? (
          <time dateTime={item.createdAt}>{formatShortTime(item.createdAt)}</time>
        ) : null}
        <div className="answer-actions">
          <button
            type="button"
            className="icon conv-action-btn"
            title="复制回复"
            aria-label="复制回复"
            disabled={!body}
            onClick={() => void copy()}
          >
            <Copy size={15} aria-hidden="true" />
          </button>
          {!readOnly ? (
            <button
              type="button"
              className="icon conv-action-btn"
              title={`引用这条回复，在草稿中插入 @${name}`}
              aria-label="引用这条回复"
              onClick={quote}
            >
              <Quote size={15} aria-hidden="true" />
            </button>
          ) : null}
          {showRegenerate ? (
            <button
              type="button"
              className="conv-action-text"
              title="按原问题和当前快照重新生成最新回答"
              aria-label="重新生成"
              onClick={regenerate}
            >
              <RotateCcw size={13} aria-hidden="true" />
              重新生成
            </button>
          ) : null}
        </div>
      </div>

      {body ? (
        <div className="conv-answer-body">
          <RichText
            text={body}
            trailing={
              isStreaming ? <span className="conv-caret" aria-hidden="true" /> : null
            }
          />
        </div>
      ) : null}

      {showEmptyActiveNote ? (
        <div className="conv-stream-note" role="status">
          <span className="spinner" aria-hidden="true" />
          {isQueued ? '排队中…' : state === 'stopping' ? '正在停止…' : '正在思考…'}
        </div>
      ) : null}

      {usage ? <UsageRow usage={usage} /> : null}
      {note}
      {isStudioReply && isActiveGeneration && state === 'stopping' && body ? (
        <div className="conv-stream-note" role="status">
          <span className="spinner" aria-hidden="true" />
          正在停止…
        </div>
      ) : null}
    </article>
  )
}

const ToolStepRow = memo(function ToolStepRow({ item }: { item: WorkConversationItem }) {
  const p = asRecord(item.payload)
  const description = describeStep(item)
  const Icon = description.icon
  const time = formatShortTime(item.createdAt)
  const json = payloadJson(p)
  const files = Array.isArray(p.files) ? p.files : []
  const selected = Array.isArray(p.selected) ? p.selected : []
  const excluded = Array.isArray(p.excluded) ? p.excluded : []
  const testSummary = item.kind === 'test' ? asString(p.summary) : ''
  const verification = asRecord(p.verification)
  const verificationPassed = asNumber(verification.passed)
  const verificationChecks = Array.isArray(verification.checks)
    ? verification.checks.length
    : null
  const joint = asRecord(p.joint)
  const jointState = asString(joint.state)
  const action = asString(p.action)
  const reason = asString(p.reason)
  const note = asString(p.note)
  const evidenceRefs = Array.isArray(p.evidenceRefs) ? p.evidenceRefs : []
  const decisionLabel = action ? ACTION_LABEL[action] ?? action : ''

  return (
    <details className="activity conv-activity" data-state={description.state}>
      <summary>
        <span className="tool-node" aria-hidden="true">
          <Icon size={15} />
        </span>
        <span className="tool-label">{description.label}</span>
        <span className="tool-path ellipsis">{description.summary}</span>
        {time ? <span className="time">{time}</span> : null}
        <span
          className={`row conv-state ${
            description.state === 'warn'
              ? 'warn'
              : description.state === 'running'
                ? 'active'
                : 'done'
          }`}
          aria-label={
            description.state === 'warn'
              ? '需要注意'
              : description.state === 'running'
                ? '进行中'
                : '已完成'
          }
        >
          {description.state === 'running' ? (
            <span className="spinner" aria-hidden="true" />
          ) : description.state === 'warn' ? (
            <AlertTriangle size={15} aria-hidden="true" />
          ) : (
            <Check size={15} aria-hidden="true" />
          )}
        </span>
        <ChevronRight size={12} aria-hidden="true" />
      </summary>
      <div className="log conv-log">
        {item.body ? <RichText text={item.body} className="conv-log-body" /> : null}

        {files.length ? (
          <ul className="conv-log-list">
            {files.slice(0, 12).map((file, index) => {
              const record = asRecord(file)
              const path =
                asString(record.path) || (typeof file === 'string' ? file : `文件 ${index + 1}`)
              const status = asString(record.status)
              const additions = asNumber(record.additions)
              const deletions = asNumber(record.deletions)
              return (
                <li key={`${index}-${path}`}>
                  <span>{path}</span>
                  {status ? ` · ${status}` : ''}
                  {additions != null ? ` · +${additions}` : ''}
                  {deletions != null ? ` / -${deletions}` : ''}
                </li>
              )
            })}
            {files.length > 12 ? <li>… 另有 {files.length - 12} 个文件</li> : null}
          </ul>
        ) : null}

        {selected.length || excluded.length ? (
          <ul className="conv-log-list">
            {selected.slice(0, 6).map((entry, index) => {
              const record = asRecord(entry)
              const code = asString(record.projectCode) || asString(record.projectName) || `项目 ${index + 1}`
              const focus = asString(record.focus)
              const itemReason = asString(record.reason)
              return (
                <li key={`sel-${index}`}>
                  <b>{code}</b>
                  {itemReason ? ` · ${itemReason}` : ''}
                  {focus ? ` · 关注：${focus}` : ''}
                </li>
              )
            })}
            {excluded.slice(0, 4).map((entry, index) => {
              const record = asRecord(entry)
              const code = asString(record.projectCode) || asString(record.projectName) || `项目 ${index + 1}`
              const itemReason = asString(record.reason)
              return (
                <li key={`ex-${index}`}>
                  <i>{code}</i>
                  {itemReason ? ` · 暂不纳入：${itemReason}` : ' · 暂不纳入'}
                </li>
              )
            })}
          </ul>
        ) : null}

        {testSummary ? <pre className="conv-log-pre">{testSummary}</pre> : null}

        {verificationPassed != null || verificationChecks != null || jointState ? (
          <div className="conv-log-kv">
            {verificationPassed != null ? (
              <span>
                检查通过 <b>{verificationPassed}{verificationChecks != null ? `/${verificationChecks}` : ''}</b>
              </span>
            ) : null}
            {jointState ? (
              <span>
                联调 <b>{jointState}</b>
              </span>
            ) : null}
          </div>
        ) : null}

        {decisionLabel || reason || note || evidenceRefs.length ? (
          <div className="conv-log-kv">
            {decisionLabel ? (
              <span>
                决定 <b>{decisionLabel}</b>
              </span>
            ) : null}
            {reason && !(item.body ?? '').includes(reason) ? (
              <span>
                原因 <b>{reason}</b>
              </span>
            ) : null}
            {note && !(item.body ?? '').includes(note) ? (
              <span>
                备注 <b>{note}</b>
              </span>
            ) : null}
            {evidenceRefs.length ? (
              <span>
                证据 <b>{evidenceRefs.length} 项</b>
              </span>
            ) : null}
          </div>
        ) : null}

        {json ? (
          <details className="conv-raw">
            <summary>查看参数与原始数据</summary>
            <pre>{json}</pre>
          </details>
        ) : null}
        {!item.body && !json && !files.length && !testSummary ? (
          <span className="muted">没有更多详情。</span>
        ) : null}
      </div>
    </details>
  )
}, areToolPropsEqual)

function areToolPropsEqual(
  prev: { item: WorkConversationItem },
  next: { item: WorkConversationItem },
): boolean {
  return (
    prev.item === next.item ||
    (prev.item.id === next.item.id &&
      prev.item.itemRevision === next.item.itemRevision &&
      prev.item.updatedAt === next.item.updatedAt &&
      prev.item.body === next.item.body &&
      prev.item.kind === next.item.kind)
  )
}

interface MessageRowProps {
  item: WorkConversationItem
  targets: StudioTarget[]
  activeGenId: string | null
  activeGenState: StudioGenerationState | null
  latestGenId: string | null
  latestGenState: StudioGenerationState | null
  isLatestReply: boolean
  canRegenerate: boolean
  readOnly: boolean
}

const MessageRow = memo(function MessageRow(props: MessageRowProps) {
  const { item, targets } = props
  if (item.sourceType === 'studio_user') return <UserMessageRow item={item} targets={targets} />
  if (item.sourceType === 'user_input') return <UserMessageRow item={item} targets={targets} />
  return (
    <AssistantMessageRow
      item={item}
      targets={targets}
      activeGenId={props.activeGenId}
      activeGenState={props.activeGenState}
      latestGenId={props.latestGenId}
      latestGenState={props.latestGenState}
      isLatestReply={props.isLatestReply}
      canRegenerate={props.canRegenerate}
      readOnly={props.readOnly}
    />
  )
}, areMessagePropsEqual)

function areMessagePropsEqual(prev: MessageRowProps, next: MessageRowProps): boolean {
  return (
    (prev.item === next.item ||
      (prev.item.id === next.item.id &&
        prev.item.itemRevision === next.item.itemRevision &&
        prev.item.updatedAt === next.item.updatedAt &&
        prev.item.body === next.item.body &&
        prev.item.sourceType === next.item.sourceType &&
        prev.item.kind === next.item.kind)) &&
    prev.targets === next.targets &&
    prev.activeGenId === next.activeGenId &&
    prev.activeGenState === next.activeGenState &&
    prev.latestGenId === next.latestGenId &&
    prev.latestGenState === next.latestGenState &&
    prev.isLatestReply === next.isLatestReply &&
    prev.canRegenerate === next.canRegenerate &&
    prev.readOnly === next.readOnly
  )
}

export default function Timeline({ projection, tabKey, targets }: TimelineProps) {
  const items = projection.items
  const sorted = useMemo(
    () => items.toSorted((left, right) => left.seq - right.seq),
    [items],
  )
  const activeGen = projection.studio?.activeGeneration ?? null
  const latestGen = projection.studio?.latestGeneration ?? null
  const readOnly =
    projection.replay?.mode === 'replay' ||
    projection.conversation.state === 'canceled' ||
    projection.conversation.state === 'archived' ||
    projection.capabilities?.canSend === false ||
    projection.capabilities?.canEdit === false
  const canRegenerate =
    Boolean(projection.studio?.canRegenerate) && !readOnly && !activeGen
  const activeGenId = activeGen?.id ?? null
  const activeGenState = activeGen?.state ?? null
  const latestGenId = latestGen?.id ?? null
  const latestGenState = latestGen?.state ?? null

  const latestReplyId = useMemo(() => {
    let found: string | null = null
    for (const item of sorted) {
      if (item.kind === 'message' && item.sourceType === 'studio_reply') found = item.id
    }
    return found
  }, [sorted])

  const rendered = useMemo(() => {
    const nodes: ReactNode[] = []
    let toolGroup: ReactNode[] = []
    let toolGroupKey = ''
    const flushTools = () => {
      if (!toolGroup.length) return
      nodes.push(
        <div className="tools conv-tools" key={toolGroupKey}>
          {toolGroup}
        </div>,
      )
      toolGroup = []
    }
    for (const item of sorted) {
      if (isMessageItem(item)) {
        flushTools()
        nodes.push(
          <MessageRow
            key={item.id}
            item={item}
            targets={targets}
            activeGenId={activeGenId}
            activeGenState={activeGenState}
            latestGenId={latestGenId}
            latestGenState={latestGenState}
            isLatestReply={item.id === latestReplyId}
            canRegenerate={canRegenerate}
            readOnly={readOnly}
          />,
        )
      } else {
        if (!toolGroup.length) toolGroupKey = `tools-${item.id}`
        toolGroup.push(<ToolStepRow key={item.id} item={item} />)
      }
    }
    flushTools()
    return nodes
  }, [
    sorted,
    targets,
    activeGenId,
    activeGenState,
    latestGenId,
    latestGenState,
    latestReplyId,
    canRegenerate,
    readOnly,
  ])

  return (
    <>
      <StatusCards projection={projection} tabKey={tabKey} />
      {sorted.length ? (
        <div id="timeline">{rendered}</div>
      ) : (
        <div className="conv-empty">
          <span className="conv-empty-icon" aria-hidden="true">
            <MessageSquare size={22} />
          </span>
          <h2>还没有消息</h2>
          <p>
            在下方输入消息开始对话；也可以切换顶部的 计划 / 星图 / 蜂群 / 评审，查看工程进度与交付。
          </p>
        </div>
      )}
    </>
  )
}
