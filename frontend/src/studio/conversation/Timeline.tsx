import { memo, useCallback, useMemo, useState, type ReactNode } from 'react'
import {
  AlertTriangle,
  Ban,
  Check,
  ChevronRight,
  Eye,
  FileCode,
  FilePlus2,
  FlaskConical,
  GitFork,
  History,
  Info,
  Link2,
  ListChecks,
  MessageSquare,
  PackageCheck,
  Paperclip,
  PencilLine,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Wrench,
  X,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import type {
  AttachmentRecord,
  ConversationProjection,
  StudioGenerationState,
  StudioTarget,
  StudioToolCallCategory,
  StudioToolCallPayload,
  StudioToolCallState,
  StudioUsage,
  WorkConversationItem,
} from '../../types'
import { useModelCatalog, useStudio, useStudioActions, useStudioStore } from '../store'
import {
  formatShortTime,
  makeDefaultDraft,
  targetInitials,
} from '../types'
import CopyButton from './CopyButton'
import RichText from './RichText'
import StatusCards from './StatusCards'
import { FailureNote, presentFailure } from '../failurePresentation'
import { AttachmentImage } from './AttachmentImage'
import ImageViewerDialog, {
  type ImageAnnotationCommit,
  type ImageViewerSource,
} from './ImageViewerDialog'
import {
  missingAttachmentsLabel,
  normalizeAttachmentIds,
  resolveMessageAttachments,
  sentImageAriaLabel,
} from './attachmentDisplay'
import {
  ACTION_LABEL,
  INTENT_LABEL,
  TARGET_KIND_LABEL,
  asNumber,
  asRecord,
  asString,
  describeTargetSource,
  firstLine,
  formatDuration,
  formatTokens,
  openCodeFailureGuide,
  OPENCODE_GO_SOURCE_LABEL,
  parseTargetAuthorRef,
  targetKindClass,
} from './helpers'
import {
  parseStudioToolCallPayload,
  sessionPermissionMeta,
  toolCallCategoryMeta,
  toolCallStateMeta,
  toolDecisionLabel,
} from './permissionModel'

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
      const blocked =
        p.state === 'awaiting_approval' ||
        p.state === 'denied' ||
        p.state === 'canceled'
      return {
        label: tool ? `工具 · ${tool}` : '工具调用',
        icon: Wrench,
        state: running ? 'running' : failed || blocked ? 'warn' : 'done',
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
    default: {
      const failure = presentFailure(item.body ?? '')
      return {
        label: item.kind === 'system' ? '系统' : item.kind,
        icon: Info,
        state: 'done',
        summary:
          firstLine(failure ? failure.summary : item.body, 110) ||
          asString(p.message) ||
          '系统事件',
      }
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
  attachments,
  canBranch,
  branchDisabledReason,
  onOpenImage,
}: {
  item: WorkConversationItem
  targets: StudioTarget[]
  attachments: ConversationProjection['attachments']
  canBranch: boolean
  branchDisabledReason?: string
  onOpenImage: (source: ImageViewerSource) => void
}) {
  const actions = useStudioActions()
  const [branching, setBranching] = useState<'branch' | 'edit' | null>(null)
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
  const attachmentIds = normalizeAttachmentIds(p.attachmentIds)
  const imageAttachments: AttachmentRecord[] = []
  const textAttachments: AttachmentRecord[] = []
  let missingAttachmentCount = 0
  for (const entry of resolveMessageAttachments(attachmentIds, attachments)) {
    if (!entry.record) missingAttachmentCount += 1
    else if (entry.kind === 'image') imageAttachments.push(entry.record)
    else textAttachments.push(entry.record)
  }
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
  for (const record of textAttachments) {
    chips.push(
      <span
        className="quoted conv-user-attachment-pill"
        key={`att-text-${record.id}`}
        title={`${record.filename} · ${record.mime}`}
      >
        <Paperclip size={12} aria-hidden="true" />
        <span className="ellipsis">{record.filename}</span>
      </span>,
    )
  }
  if (missingAttachmentCount > 0) {
    chips.push(
      <span className="quoted" key="attachments" title="附件信息不可用">
        <Paperclip size={12} aria-hidden="true" />
        {missingAttachmentsLabel(missingAttachmentCount)}
      </span>,
    )
  }
  const hasBody = body.trim().length > 0
  const hasAttachmentContent = attachmentIds.length > 0
  const detail = [
    targetName ? `发给 ${targetName}` : '',
    modelName,
    route === 'task' ? '工程任务' : '普通回复',
    intent && intent !== 'ask' && intent !== 'auto' ? INTENT_LABEL[intent] ?? intent : '',
  ]
    .filter(Boolean)
    .join(' · ')
  const time = item.createdAt ? formatShortTime(item.createdAt) : ''
  const branchDisabled = branching !== null || Boolean(branchDisabledReason)

  const startBranch = async (editResend: boolean) => {
    if (branchDisabled) return
    setBranching(editResend ? 'edit' : 'branch')
    try {
      await actions.branchConversation(item.conversationId, item.id, { editResend })
    } finally {
      setBranching(null)
    }
  }

  return (
    <div className="conv-item conv-user" data-item-id={item.id}>
      <div className="question cat-question">
        <div>
          {chips.length ? <span className="conv-user-chips">{chips}</span> : null}
          {hasBody ? <RichText text={body} /> : null}
          {imageAttachments.length ? (
            <div
              className={`conv-user-images${
                imageAttachments.length === 1 ? ' conv-user-images--single' : ''
              }`}
              role="group"
              aria-label="图片附件"
            >
              {imageAttachments.map((record) => (
                <button
                  key={record.id}
                  type="button"
                  className="conv-user-image"
                  data-attachment-kind="image"
                  data-attachment-id={record.id}
                  aria-label={sentImageAriaLabel(record.filename)}
                  title={record.filename}
                  onClick={() =>
                    onOpenImage({
                      key: `sent:${item.id}:${record.id}`,
                      filename: record.filename,
                      attachmentId: record.id,
                    })
                  }
                >
                  <AttachmentImage
                    attachmentId={record.id}
                    alt={`图片 ${record.filename}`}
                    fallback={<Paperclip size={16} aria-hidden="true" />}
                  />
                </button>
              ))}
            </div>
          ) : null}
          {!hasBody && !hasAttachmentContent ? <RichText text="（空消息）" /> : null}
        </div>
        <small className="conv-user-meta" title={detail || undefined}>
          {sender}
          {time ? (
            <>
              {' · '}
              <time dateTime={item.createdAt}>{time}</time>
            </>
          ) : null}
        </small>
      </div>
      {hasBody || canBranch ? (
        <div className="row dc-tools conv-dc-tools conv-user-tools">
          {hasBody ? (
            <CopyButton
              text={body}
              label="复制"
              copiedLabel="已复制"
              failedLabel="复制失败"
              title="复制这条消息的文本"
              ariaLabel="复制消息"
              className="conv-tool-btn"
              iconSize={14}
              dataAction="copy-user-message"
              onCopied={() => actions.showToast('已复制消息', undefined, 'ok')}
              onFailed={() =>
                actions.showToast('复制失败', '当前环境无法写入剪贴板。', 'warn')
              }
            />
          ) : null}
          {canBranch ? (
            <>
              <button
                type="button"
                className="conv-tool-btn"
                title={
                  branchDisabledReason ??
                  '编辑并重发：从这条消息分支到新会话，预填正文、目标和项目范围，不自动发送'
                }
                aria-label="编辑并重发"
                aria-busy={branching === 'edit'}
                disabled={branchDisabled}
                onClick={() => void startBranch(true)}
              >
                <PencilLine size={14} aria-hidden="true" />
                {branching === 'edit' ? '分支中…' : '编辑并重发'}
              </button>
              <button
                type="button"
                className="conv-tool-btn"
                title={
                  branchDisabledReason ??
                  '从此分支：复制到这条用户消息为止（不含其回复），打开独立新会话'
                }
                aria-label="从此分支"
                aria-busy={branching === 'branch'}
                disabled={branchDisabled}
                onClick={() => void startBranch(false)}
              >
                <GitFork size={14} aria-hidden="true" />
                {branching === 'branch' ? '分支中…' : '从此分支'}
              </button>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

interface AssistantRowProps {
  item: WorkConversationItem
  targets: StudioTarget[]
  activeGenId: string | null
  activeGenState: StudioGenerationState | null
  activeGenError: string | null
  latestGenId: string | null
  latestGenState: StudioGenerationState | null
  latestGenError: string | null
  isLatestReply: boolean
  canRegenerate: boolean
  canBranch: boolean
  branchDisabledReason?: string
  readOnly: boolean
  routeHint?: string | null
}

function AssistantMessageRow({
  item,
  targets,
  activeGenId,
  activeGenState,
  activeGenError,
  latestGenId,
  latestGenState,
  latestGenError,
  isLatestReply,
  canRegenerate,
  canBranch,
  branchDisabledReason,
  readOnly,
  routeHint,
}: AssistantRowProps) {
  const actions = useStudioActions()
  const store = useStudioStore()
  const modelCatalog = useModelCatalog()
  const [branching, setBranching] = useState(false)
  const p = asRecord(item.payload)
  const body = item.body ?? ''
  const isStudioReply = item.sourceType === 'studio_reply'
  const generationId = asString(p.generationId) || (isStudioReply ? item.sourceId ?? '' : '')
  const isActiveGeneration = !!generationId && generationId === activeGenId
  const isLatestGeneration = !!generationId && generationId === latestGenId
  const rawState = asString(p.state)
  const projectState =
    isActiveGeneration && activeGenState
      ? activeGenState
      : isLatestGeneration && latestGenState
        ? latestGenState
        : null
  // SSE item payloads arrive slightly ahead of the generation projection; when
  // the payload has already moved to streaming/terminal, prefer it over a stale
  // "queued" projection state so the caret and stop controls stay accurate.
  const state =
    projectState &&
    !(projectState === 'queued' && rawState && rawState !== 'queued')
      ? projectState
      : rawState || projectState || 'completed'
  const active =
    (isActiveGeneration || (isStudioReply && isLatestReply)) &&
    (state === 'queued' || state === 'streaming' || state === 'stopping')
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
  const replySource = describeTargetSource(
    target ?? null,
    modelCatalog,
    modelId || null,
    routeHint ?? null,
  )
  const usage = normalizeUsage(p.usage)
  const errorRecord = asRecord(p.error)
  const errorMessage =
    asString(errorRecord.message) ||
    asString(errorRecord.code) ||
    (isActiveGeneration ? activeGenError ?? '' : '') ||
    (isLatestGeneration ? latestGenError ?? '' : '')
  const openCodeFailureGuideText =
    (state === 'failed' || state === 'interrupted') && replySource.isOpenCodeGo
      ? openCodeFailureGuide({
          code: asString(errorRecord.code),
          message: errorMessage,
        })
      : null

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

  const branchFromReply = async () => {
    if (branching || branchDisabledReason) return
    setBranching(true)
    try {
      await actions.branchConversation(item.conversationId, item.id)
    } finally {
      setBranching(false)
    }
  }

  const showRegenerate =
    isStudioReply &&
    isLatestReply &&
    canRegenerate &&
    ['completed', 'stopped', 'failed', 'interrupted'].includes(state)
  const retryLabel = state === 'failed' || state === 'interrupted' ? '重试' : '重新生成'

  let note: ReactNode = null
  if (state === 'failed') {
    note = (
      <div className="conv-reply-note" role="status">
        <AlertTriangle size={14} aria-hidden="true" />
        <span>{errorMessage ? `生成失败：${errorMessage}` : '生成失败，可重试。'}</span>
        {openCodeFailureGuideText ? (
          <span className="conv-guide">{openCodeFailureGuideText}</span>
        ) : null}
      </div>
    )
  } else if (state === 'interrupted') {
    note = (
      <div className="conv-reply-note" role="status">
        <AlertTriangle size={14} aria-hidden="true" />
        <span>{errorMessage ? `生成已中断：${errorMessage}` : '生成已中断，可重试。'}</span>
        {openCodeFailureGuideText ? (
          <span className="conv-guide">{openCodeFailureGuideText}</span>
        ) : null}
      </div>
    )
  } else if (state === 'unknown') {
    note = (
      <div className="conv-reply-note" role="status">
        <AlertTriangle size={14} aria-hidden="true" />
        <span>生成状态未知，请刷新核对或标记为已中断。</span>
        {!readOnly ? (
          <>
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
            {generationId ? (
              <button
                type="button"
                onClick={() => void store.reconcileGeneration(generationId)}
              >
                标记为已中断
              </button>
            ) : null}
          </>
        ) : null}
      </div>
    )
  } else if (state === 'stopped' && !body) {
    note = (
      <div className="conv-reply-note conv-reply-note--info" role="status">
        <span>已停止生成。</span>
      </div>
    )
  }

  const showEmptyActiveNote = !body && active
  const showActions =
    !active &&
    (Boolean(body) ||
      showRegenerate ||
      state === 'stopped' ||
      state === 'failed' ||
      state === 'interrupted' ||
      Boolean(usage))

  return (
    <article className="conv-item conv-reply" data-item-id={item.id} aria-busy={active}>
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
        {isStudioReply ? (
          <small
            className={`conv-reply-source${
              replySource.isDemo ? ' is-demo' : replySource.isOpenCodeGo ? ' is-opencode-go' : ''
            }`}
            data-source={
              replySource.isDemo ? 'demo' : replySource.isOpenCodeGo ? 'opencode-go' : 'real'
            }
            title={replySource.detail}
          >
            {replySource.isOpenCodeGo
              ? OPENCODE_GO_SOURCE_LABEL
              : replySource.isDemo
                ? '演示'
                : replySource.provider
                  ? `真实 · ${replySource.provider}`
                  : '真实'}
          </small>
        ) : null}
        {item.createdAt ? (
          <time dateTime={item.createdAt}>{formatShortTime(item.createdAt)}</time>
        ) : null}
      </div>

      {body ? (
        <div className="conv-answer-body dc-answer">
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

      {note}
      {isStudioReply && isActiveGeneration && state === 'stopping' && body ? (
        <div className="conv-stream-note" role="status">
          <span className="spinner" aria-hidden="true" />
          正在停止…
        </div>
      ) : null}
      {showActions ? (
        <div className="row dc-tools conv-dc-tools">
          {state === 'stopped' ? <small>已停止</small> : null}
          {body ? (
            <CopyButton
              text={body}
              label="复制"
              copiedLabel="已复制"
              failedLabel="复制失败"
              title="复制这条回复的完整文本"
              ariaLabel="复制回复"
              className="conv-tool-btn"
              iconSize={14}
              dataAction="copy-reply"
              onCopied={() => actions.showToast('已复制回复', undefined, 'ok')}
              onFailed={() =>
                actions.showToast('复制失败', '当前环境无法写入剪贴板。', 'warn')
              }
            />
          ) : null}
          {body && !readOnly ? (
            <button
              type="button"
              className="conv-tool-btn"
              title={`引用这条回复，在草稿中插入 @${name}`}
              onClick={quote}
            >
              <Link2 size={14} aria-hidden="true" />
              引用
            </button>
          ) : null}
          {showRegenerate ? (
            <button
              type="button"
              className="conv-tool-btn"
              title={`${retryLabel} · 按原问题和当前快照重新生成最新回答`}
              aria-label={`${retryLabel}（重新生成）`}
              onClick={regenerate}
            >
              <RefreshCw size={14} aria-hidden="true" />
              {retryLabel}
            </button>
          ) : null}
          {canBranch && !readOnly ? (
            <button
              type="button"
              className="conv-tool-btn"
              title={
                branchDisabledReason ??
                '从此分支：复制到这条回复为止，打开独立新会话'
              }
              aria-label="从此分支"
              aria-busy={branching}
              disabled={branching || Boolean(branchDisabledReason)}
              onClick={() => void branchFromReply()}
            >
              <GitFork size={14} aria-hidden="true" />
              {branching ? '分支中…' : '从此分支'}
            </button>
          ) : null}
          {usage ? (
            <details className="conv-usage-details">
              <summary title="查看本次生成用量">用量</summary>
              <UsageRow usage={usage} />
            </details>
          ) : null}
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
        {item.body ? (
          presentFailure(item.body) ? (
            <FailureNote className="conv-log-body" text={item.body} />
          ) : (
            <RichText text={item.body} className="conv-log-body" />
          )
        ) : null}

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

const TOOL_CATEGORY_ICON: Record<StudioToolCallCategory, LucideIcon> = {
  read: Eye,
  edit: PencilLine,
  create: FilePlus2,
  execute: Terminal,
  destructive: AlertTriangle,
}

const TOOL_STATE_ICON: Record<StudioToolCallState, LucideIcon | null> = {
  awaiting_approval: ShieldAlert,
  running: null,
  completed: Check,
  failed: AlertTriangle,
  denied: Ban,
  canceled: X,
}

function StudioToolCallCard({
  item,
  payload,
  readOnly,
}: {
  item: WorkConversationItem
  payload: StudioToolCallPayload
  readOnly: boolean
}) {
  const actions = useStudioActions()
  const [pending, setPending] = useState<'approve' | 'deny' | null>(null)
  const awaiting = payload.state === 'awaiting_approval'
  const stateMeta = toolCallStateMeta(payload.state)
  const categoryMeta = toolCallCategoryMeta(payload.category)
  const permissionMeta = sessionPermissionMeta(payload.permissionMode)
  const CategoryIcon = TOOL_CATEGORY_ICON[payload.category] ?? Wrench
  const StateIcon = TOOL_STATE_ICON[payload.state]
  const decisionLabel = toolDecisionLabel(payload.decision)
  const time = item.createdAt ? formatShortTime(item.createdAt) : ''
  const duration =
    payload.durationMs != null && Number.isFinite(payload.durationMs)
      ? formatDuration(payload.durationMs)
      : ''
  const errorMessage = payload.error?.message?.trim() ?? ''
  const errorCode = payload.error?.code?.trim() ?? ''
  const terminalReason =
    payload.state === 'failed'
      ? errorMessage || '工具执行失败，未返回错误详情。'
      : payload.state === 'denied'
        ? errorMessage || '你拒绝了此操作，工具未执行。'
        : payload.state === 'canceled'
          ? errorMessage || '工具调用已取消，未完成执行。'
          : ''
  const reasonTone =
    payload.state === 'failed' ? 'danger' : payload.state === 'denied' ? 'warn' : 'muted'
  const reasonPrefix =
    payload.state === 'failed' ? '失败原因：' : payload.state === 'denied' ? '拒绝原因：' : '取消原因：'
  const title = payload.title || payload.name || payload.tool || '工具调用'
  const toolName = payload.tool && payload.tool !== title ? payload.tool : ''

  const decide = async (decision: 'approve' | 'deny') => {
    if (pending !== null || readOnly) return
    setPending(decision)
    try {
      await actions.decideToolCall(payload.callId, decision)
    } finally {
      setPending(null)
    }
  }

  return (
    <div
      className={`activity conv-toolcall${awaiting ? ' conv-toolcall--awaiting' : ''}${
        pending ? ' is-pending' : ''
      }`}
      data-tool-state={payload.state}
      data-tool-category={payload.category}
      data-permission-mode={payload.permissionMode}
      role="group"
      aria-label={`工具调用：${title}，${stateMeta.label}`}
      aria-busy={payload.state === 'running' || pending !== null}
    >
      <span
        className={`tool-node conv-toolcall-node ${categoryMeta.className}`}
        data-category={payload.category}
        aria-hidden="true"
      >
        <CategoryIcon size={14} />
      </span>
      <div className="conv-toolcall-card">
        <div className="conv-toolcall-head">
          <div className="conv-toolcall-heading">
            <strong className="conv-toolcall-title">{title}</strong>
            <span className="conv-toolcall-badges">
              <span
                className={`conv-toolcall-badge conv-toolcall-badge--state ${stateMeta.className}`}
                data-state={payload.state}
                data-tone={stateMeta.tone}
              >
                {payload.state === 'running' ? (
                  <span className="spinner conv-toolcall-spinner" aria-hidden="true" />
                ) : StateIcon ? (
                  <StateIcon size={11} aria-hidden="true" />
                ) : null}
                {stateMeta.label}
              </span>
              <span
                className={`conv-toolcall-badge conv-toolcall-badge--category ${categoryMeta.className}`}
                data-category={payload.category}
                title={categoryMeta.description || categoryMeta.label}
              >
                {categoryMeta.label}
              </span>
              {decisionLabel ? (
                <span
                  className="conv-toolcall-badge conv-toolcall-badge--decision"
                  data-decision={payload.decision ?? undefined}
                >
                  {decisionLabel}
                </span>
              ) : null}
            </span>
          </div>
          <div className="conv-toolcall-meta">
            {toolName ? <span className="conv-toolcall-tool">{toolName}</span> : null}
            <span title={permissionMeta.description}>权限 · {permissionMeta.label}</span>
            {duration ? <span>耗时 {duration}</span> : null}
            {time ? <time dateTime={item.createdAt}>{time}</time> : null}
          </div>
        </div>

        <p className="conv-toolcall-summary">{payload.summary || title}</p>

        {terminalReason ? (
          <div className="conv-toolcall-reason" data-tone={reasonTone} role="status">
            <AlertTriangle size={13} aria-hidden="true" />
            <span>
              {reasonPrefix}
              {errorCode && payload.state === 'failed' ? `[${errorCode}] ` : ''}
              {terminalReason}
            </span>
          </div>
        ) : null}

        {awaiting ? (
          <div className="conv-toolcall-approval">
            <div className="conv-toolcall-notice" role="status">
              <ShieldAlert size={14} aria-hidden="true" />
              <span>此操作需要你的批准</span>
            </div>
            {payload.argsPreview ? (
              <div className="conv-toolcall-section">
                <span className="conv-toolcall-section-label">参数预览</span>
                <pre className="conv-toolcall-pre" tabIndex={0}>
                  {payload.argsPreview}
                </pre>
              </div>
            ) : (
              <p className="conv-toolcall-muted">此工具调用没有可预览的参数。</p>
            )}
            <div className="conv-toolcall-actions">
              <button
                type="button"
                className="btn primary conv-toolcall-approve"
                disabled={pending !== null || readOnly}
                aria-busy={pending === 'approve'}
                title={
                  readOnly
                    ? '当前会话只读，无法审批工具调用'
                    : '仅批准这一次工具调用，不会修改会话权限'
                }
                onClick={() => void decide('approve')}
              >
                {pending === 'approve' ? (
                  <span className="spinner conv-toolcall-approve-spinner" aria-hidden="true" />
                ) : (
                  <Check size={14} aria-hidden="true" />
                )}
                {pending === 'approve' ? '正在批准…' : '批准一次'}
              </button>
              <button
                type="button"
                className="btn conv-toolcall-deny"
                disabled={pending !== null || readOnly}
                aria-busy={pending === 'deny'}
                title={readOnly ? '当前会话只读，无法审批工具调用' : '拒绝本次工具调用'}
                onClick={() => void decide('deny')}
              >
                {pending === 'deny' ? (
                  <span className="spinner conv-toolcall-deny-spinner" aria-hidden="true" />
                ) : (
                  <X size={14} aria-hidden="true" />
                )}
                {pending === 'deny' ? '正在拒绝…' : '拒绝'}
              </button>
            </div>
          </div>
        ) : (
          <details className="conv-toolcall-details">
            <summary>
              <ChevronRight size={12} aria-hidden="true" />
              查看参数与结果
            </summary>
            <div className="conv-toolcall-detail-body">
              {payload.argsPreview ? (
                <div className="conv-toolcall-section">
                  <span className="conv-toolcall-section-label">参数</span>
                  <pre className="conv-toolcall-pre" tabIndex={0}>
                    {payload.argsPreview}
                  </pre>
                </div>
              ) : (
                <span className="conv-toolcall-muted">没有参数预览。</span>
              )}
              {payload.resultPreview ? (
                <div className="conv-toolcall-section">
                  <span className="conv-toolcall-section-label">结果预览</span>
                  <pre className="conv-toolcall-pre conv-toolcall-pre--result" tabIndex={0}>
                    {payload.resultPreview}
                  </pre>
                </div>
              ) : null}
              {errorMessage ? (
                <div className="conv-toolcall-error" role="status">
                  <AlertTriangle size={13} aria-hidden="true" />
                  <span>
                    {errorCode ? `${errorCode}：` : ''}
                    {errorMessage}
                  </span>
                </div>
              ) : null}
              <dl className="conv-toolcall-kv">
                <div>
                  <dt>工具</dt>
                  <dd>{payload.tool || payload.name}</dd>
                </div>
                <div>
                  <dt>权限</dt>
                  <dd>{permissionMeta.label}</dd>
                </div>
                {duration ? (
                  <div>
                    <dt>耗时</dt>
                    <dd>{duration}</dd>
                  </div>
                ) : null}
                {payload.decidedAt ? (
                  <div>
                    <dt>决定时间</dt>
                    <dd>{formatShortTime(payload.decidedAt)}</dd>
                  </div>
                ) : null}
                {payload.finishedAt ? (
                  <div>
                    <dt>完成时间</dt>
                    <dd>{formatShortTime(payload.finishedAt)}</dd>
                  </div>
                ) : null}
                <div>
                  <dt>调用 ID</dt>
                  <dd>
                    <code>{payload.callId}</code>
                  </dd>
                </div>
              </dl>
            </div>
          </details>
        )}
      </div>
    </div>
  )
}

const ToolItemRow = memo(
  function ToolItemRow({
    item,
    readOnly,
  }: {
    item: WorkConversationItem
    readOnly: boolean
  }) {
    if (item.sourceType === 'studio_tool') {
      const payload = parseStudioToolCallPayload(item.payload)
      if (payload) {
        return <StudioToolCallCard item={item} payload={payload} readOnly={readOnly} />
      }
    }
    return <ToolStepRow item={item} />
  },
  (prev, next) =>
    prev.readOnly === next.readOnly &&
    (prev.item === next.item ||
      (prev.item.id === next.item.id &&
        prev.item.itemRevision === next.item.itemRevision &&
        prev.item.updatedAt === next.item.updatedAt &&
        prev.item.body === next.item.body &&
        prev.item.kind === next.item.kind &&
        prev.item.sourceType === next.item.sourceType &&
        prev.item.payload === next.item.payload)),
)

interface MessageRowProps {
  item: WorkConversationItem
  targets: StudioTarget[]
  attachments: ConversationProjection['attachments']
  onOpenImage: (source: ImageViewerSource) => void
  activeGenId: string | null
  activeGenState: StudioGenerationState | null
  activeGenError: string | null
  latestGenId: string | null
  latestGenState: StudioGenerationState | null
  latestGenError: string | null
  isLatestReply: boolean
  canRegenerate: boolean
  canBranch: boolean
  branchDisabledReason?: string
  readOnly: boolean
  routeHint?: string | null
}

const MessageRow = memo(function MessageRow(props: MessageRowProps) {
  const { item, targets } = props
  if (item.sourceType === 'studio_user') {
    return (
      <UserMessageRow
        item={item}
        targets={targets}
        attachments={props.attachments}
        onOpenImage={props.onOpenImage}
        canBranch={props.canBranch && !props.readOnly}
        branchDisabledReason={props.branchDisabledReason}
      />
    )
  }
  if (item.sourceType === 'user_input') {
    return (
      <UserMessageRow
        item={item}
        targets={targets}
        attachments={props.attachments}
        onOpenImage={props.onOpenImage}
        canBranch={props.canBranch && !props.readOnly}
        branchDisabledReason={props.branchDisabledReason}
      />
    )
  }
  return (
    <AssistantMessageRow
      item={item}
      targets={targets}
      activeGenId={props.activeGenId}
      activeGenState={props.activeGenState}
      activeGenError={props.activeGenError}
      latestGenId={props.latestGenId}
      latestGenState={props.latestGenState}
      latestGenError={props.latestGenError}
      isLatestReply={props.isLatestReply}
      canRegenerate={props.canRegenerate}
      canBranch={props.canBranch}
      branchDisabledReason={props.branchDisabledReason}
      readOnly={props.readOnly}
      routeHint={props.routeHint}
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
    prev.attachments === next.attachments &&
    prev.onOpenImage === next.onOpenImage &&
    prev.activeGenId === next.activeGenId &&
    prev.activeGenState === next.activeGenState &&
    prev.activeGenError === next.activeGenError &&
    prev.latestGenId === next.latestGenId &&
    prev.latestGenState === next.latestGenState &&
    prev.latestGenError === next.latestGenError &&
    prev.isLatestReply === next.isLatestReply &&
    prev.canRegenerate === next.canRegenerate &&
    prev.canBranch === next.canBranch &&
    prev.branchDisabledReason === next.branchDisabledReason &&
    prev.readOnly === next.readOnly &&
    prev.routeHint === next.routeHint
  )
}

const EMPTY_ATTACHMENTS: ConversationProjection['attachments'] = []

const EMPTY_STARTERS = [
  '先梳理这个项目的结构和关键入口',
  '检查当前改动，指出潜在风险和遗漏',
  '先制定实施计划，我确认后再修改代码',
] as const

export default function Timeline({ projection, tabKey, targets }: TimelineProps) {
  const actions = useStudioActions()
  const store = useStudioStore()
  const [imageViewer, setImageViewer] = useState<ImageViewerSource | null>(null)
  const openImageViewer = useCallback((source: ImageViewerSource) => {
    setImageViewer(source)
  }, [])
  const closeImageViewer = useCallback(() => {
    setImageViewer(null)
  }, [])
  const addAnnotatedImageToDraft = useCallback(
    (commit: ImageAnnotationCommit) => {
      const added = actions.addDraftFiles(tabKey, [commit.file], {
        appendBody: commit.notes || undefined,
      })
      if (!added.length) {
        throw new Error('未能加入草稿，请检查附件数量或大小限制。')
      }
      actions.showToast(
        '已加入草稿',
        commit.notes
          ? '标注图片与说明已追加到输入框草稿，尚未发送。'
          : '标注图片已追加到输入框草稿，尚未发送。',
        'ok',
      )
    },
    [actions, tabKey],
  )
  const items = projection.items
  const sorted = useMemo(
    () => items.toSorted((left, right) => left.seq - right.seq),
    [items],
  )
  const attachments = projection.attachments ?? EMPTY_ATTACHMENTS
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
  const activeGenError = activeGen?.error?.message ?? null
  const latestGenId = latestGen?.id ?? null
  const latestGenState = latestGen?.state ?? null
  const latestGenError = latestGen?.error?.message ?? null
  const branchFeatureEnabled = useStudio(
    (state) => state.capabilities?.features?.branch !== false,
  )
  const branchDisabledReason = activeGen ? '当前生成尚未结束，结束后可分支' : undefined
  const canBranch = branchFeatureEnabled && !readOnly

  const seedEmptyDraft = useCallback(
    (text: string) => {
      const studioState = store.getState()
      const tab = studioState.activeTab
      if (!tab) return
      const currentBody = studioState.drafts[tab]?.body ?? ''
      if (currentBody.trim()) {
        actions.showToast('草稿已有内容', '没有覆盖当前草稿，请先清空或手动补充。', 'info')
        document.getElementById('message')?.focus({ preventScroll: true })
        return
      }
      actions.updateDraft(tab, { body: text })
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
    },
    [actions, store],
  )

  const latestReplyId = useMemo(() => {
    let found: string | null = null
    for (const item of sorted) {
      if (item.kind === 'message' && item.sourceType === 'studio_reply') found = item.id
    }
    return found
  }, [sorted])

  const routeByTurnId = useMemo(() => {
    const routes = new Map<string, string>()
    for (const item of sorted) {
      if (item.sourceType !== 'studio_user' && item.sourceType !== 'user_input') continue
      const payload = asRecord(item.payload)
      const turnId = asString(payload.turnId)
      const route = asString(payload.route)
      if (turnId && route) routes.set(turnId, route)
    }
    return routes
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
        const payload = asRecord(item.payload)
        const routeHint =
          asString(payload.route) ||
          routeByTurnId.get(asString(payload.turnId)) ||
          null
        nodes.push(
          <MessageRow
            key={item.id}
            item={item}
            targets={targets}
            attachments={attachments}
            onOpenImage={openImageViewer}
            activeGenId={activeGenId}
            activeGenState={activeGenState}
            activeGenError={activeGenError}
            latestGenId={latestGenId}
            latestGenState={latestGenState}
            latestGenError={latestGenError}
            isLatestReply={item.id === latestReplyId}
            canRegenerate={canRegenerate}
            canBranch={canBranch}
            branchDisabledReason={branchDisabledReason}
            readOnly={readOnly}
            routeHint={routeHint}
          />,
        )
      } else {
        if (!toolGroup.length) toolGroupKey = `tools-${item.id}`
        toolGroup.push(<ToolItemRow key={item.id} item={item} readOnly={readOnly} />)
      }
    }
    flushTools()
    return nodes
  }, [
    sorted,
    targets,
    attachments,
    openImageViewer,
    activeGenId,
    activeGenState,
    activeGenError,
    latestGenId,
    latestGenState,
    latestGenError,
    latestReplyId,
    routeByTurnId,
    canRegenerate,
    canBranch,
    branchDisabledReason,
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
            在下方输入消息开始对话，也可粘贴或拖入图片；也可以切换顶部的 计划 / 星图 / 蜂群 / 评审，查看工程进度与交付。
          </p>
          {!readOnly ? (
            <div className="conv-empty-starters" role="group" aria-label="试试这样开始">
              {EMPTY_STARTERS.map((starter) => (
                <button
                  key={starter}
                  type="button"
                  className="conv-empty-starter"
                  title="填入输入框，不自动发送"
                  onClick={() => seedEmptyDraft(starter)}
                >
                  {starter}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      )}
      {imageViewer ? (
        <ImageViewerDialog
          source={imageViewer}
          onClose={closeImageViewer}
          onAddToDraft={addAnnotatedImageToDraft}
        />
      ) : null}
    </>
  )
}
