import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import {
  AlertTriangle,
  Ban,
  ChartNoAxesColumn,
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  FileCode,
  FilePlus2,
  FlaskConical,
  FolderGit2,
  GitFork,
  History,
  Info,
  Link2,
  ListChecks,
  MessageSquare,
  MoreHorizontal,
  PackageCheck,
  Paperclip,
  PencilLine,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  Users,
  UserRound,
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
import ApprovalPreview from './ApprovalPreview'
import RichText from './RichText'
import { parseRichTextBlocks, shouldCollapseCode } from './richTextModel'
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
  formatDateTime,
  formatDuration,
  formatTokens,
  openCodeFailureGuide,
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
import { copyTextToClipboard } from './clipboard'
import { requestBenchFocus } from '../bench/benchFocus'
import { requestDiffFocus } from '../reviewNotesApi'
import {
  conversationTurnTargets,
  dayKeyOf,
  formatDaySeparator,
  messageSender,
  shouldCollapseMessageBody,
  turnTargetOfItem,
} from './conversationPresentation'
import { resolveAiDisplayName } from './modelPicker'

export interface TimelineProps {
  projection: ConversationProjection
  tabKey: string
  targets: StudioTarget[]
  unseenAnchorId?: string | null
  searchMatchIds?: ReadonlySet<string>
  activeSearchId?: string | null
}

interface SearchHighlightProps {
  searchMatch?: boolean
  searchActive?: boolean
}

function searchHitClass(base: string, highlight: SearchHighlightProps): string {
  return `${base}${highlight.searchMatch ? ' conv-search-hit' : ''}${
    highlight.searchActive ? ' conv-search-active' : ''
  }`
}

interface MessageMenuAction {
  key: string
  label: string
  icon: ReactNode
  title?: string
  description?: string
  disabled?: boolean
  busy?: boolean
  onSelect: () => void
}

function onMessageMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  const items = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
  )
  if (!items.length) return
  event.preventDefault()
  const current = items.indexOf(document.activeElement as HTMLButtonElement)
  const next =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? items.length - 1
        : event.key === 'ArrowDown'
          ? (current + 1 + items.length) % items.length
          : (current - 1 + items.length) % items.length
  items[next]?.focus({ preventScroll: true })
}

function MessageMoreMenu({
  actions,
  label = '更多消息操作',
  className,
}: {
  actions: MessageMenuAction[]
  label?: string
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  const close = useCallback((restoreFocus = false) => {
    setOpen(false)
    if (restoreFocus) {
      window.requestAnimationFrame(() => buttonRef.current?.focus({ preventScroll: true }))
    }
  }, [])

  useLayoutEffect(() => {
    const menu = menuRef.current
    const anchor = rootRef.current
    const thread = anchor?.closest('#thread')
    if (!open || !menu || !anchor || !thread) return
    const position = () => {
      const viewport = thread.getBoundingClientRect()
      const trigger = anchor.getBoundingClientRect()
      if (trigger.bottom <= viewport.top || trigger.top >= viewport.bottom) {
        setOpen(false)
        return
      }
      const above = trigger.top - viewport.top - 10
      const below = viewport.bottom - trigger.bottom - 10
      const flip = above < menu.scrollHeight + 2 && below > above
      const alignEnd = anchor.closest('.conv-user-tools')
      const preferred = alignEnd ? trigger.right - menu.offsetWidth : trigger.left
      const left = Math.max(viewport.left + 6, Math.min(preferred, viewport.right - menu.offsetWidth - 6))
      menu.style.left = `${left - trigger.left}px`
      menu.style.maxHeight = `${Math.max(0, flip ? below : above)}px`
      menu.dataset.placement = flip ? 'below' : 'above'
    }
    position()
    const observer = new ResizeObserver(position)
    observer.observe(thread)
    observer.observe(anchor)
    thread.addEventListener('scroll', position, { passive: true })
    return () => {
      observer.disconnect()
      thread.removeEventListener('scroll', position)
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      close(true)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    const frame = window.requestAnimationFrame(() => {
      menuRef.current
        ?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')
        ?.focus({ preventScroll: true })
    })
    return () => {
      window.cancelAnimationFrame(frame)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, close])

  return (
    <div
      className={`conv-more${open ? ' is-open' : ''}`}
      ref={rootRef}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false)
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        className={className ?? 'conv-tool-btn'}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={label}
        onClick={() => setOpen((value) => !value)}
      >
        <MoreHorizontal size={14} aria-hidden="true" />
        更多
        <ChevronDown size={11} aria-hidden="true" />
      </button>
      {open ? (
        <div
          ref={menuRef}
          className="conv-more-menu"
          role="menu"
          aria-label={label}
          onKeyDown={onMessageMenuKeyDown}
        >
          {actions.map((action) => (
            <button
              key={action.key}
              type="button"
              role="menuitem"
              className="conv-more-item"
              title={action.title ?? action.label}
              disabled={action.disabled}
              aria-busy={action.busy}
              onClick={() => {
                if (action.disabled) return
                close()
                action.onSelect()
              }}
            >
              {action.icon}
              <span>
                {action.label}
                {action.description ? <small>{action.description}</small> : null}
              </span>
              {action.busy ? <small>处理中…</small> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}

function CollapsibleRichText({
  itemId,
  text,
  className,
  trailing,
  canCollapse = true,
  defaultExpanded = false,
  searchActive = false,
}: {
  itemId: string
  text: string
  className?: string
  trailing?: ReactNode
  canCollapse?: boolean
  defaultExpanded?: boolean
  searchActive?: boolean
}) {
  const { expandedMessages } = useStudioStore()
  const [expanded, setExpanded] = useState(() => defaultExpanded || expandedMessages.has(itemId))
  const collapsible = useMemo(() => {
    if (!canCollapse || !shouldCollapseMessageBody(text)) return false
    // A folded code block has its own disclosure. Count the surrounding prose
    // separately so hundreds of hidden lines cannot hide the code controls.
    if (!text.includes('```')) return true
    const visible = parseRichTextBlocks(text).map((block) => {
      if (block.kind === 'text') return block.text
      return shouldCollapseCode(block.code) ? '' : block.code
    })
    return shouldCollapseMessageBody(visible.join('\n'))
  }, [canCollapse, text])
  useEffect(() => {
    if (searchActive) setExpanded(true)
  }, [searchActive])
  // Remounting the chat should not fold the passage at the reader's saved position.
  useEffect(() => {
    if (!collapsible) return
    if (expanded) expandedMessages.add(itemId)
    else expandedMessages.delete(itemId)
  }, [collapsible, expanded, expandedMessages, itemId])
  const collapsed = collapsible && !expanded
  return (
    <>
      <div
        className={collapsed ? 'conv-collapser is-collapsed' : 'conv-collapser'}
        onFocus={collapsed ? () => setExpanded(true) : undefined}
      >
        <RichText text={text} className={className} trailing={trailing} />
      </div>
      {collapsible ? (
        <button
          type="button"
          className="conv-collapse-toggle"
          aria-expanded={expanded}
          title={expanded ? '收起这条消息' : `展开这条长消息（${text.split(/\r?\n/).length} 行）`}
          onClick={() => setExpanded((value) => !value)}
        >
          <ChevronDown size={13} aria-hidden="true" />
          {expanded ? '收起全文' : '展开全文'}
        </button>
      ) : null}
    </>
  )
}

function ReasoningBlock({
  text,
  active,
  truncated,
}: {
  text: string
  active: boolean
  truncated?: boolean
}) {
  const chars = text.length
  const meta = active
    ? '模型推理中…'
    : chars >= 1000
      ? `${(chars / 1000).toFixed(1)}k 字`
      : `${chars} 字`
  return (
    <details
      className={`conv-thinking${active ? ' is-active' : ''}`}
      data-state={active ? 'streaming' : 'done'}
    >
      <summary>
        <span className="conv-thinking-icon" aria-hidden="true">
          <Sparkles size={13} />
        </span>
        <span className="conv-thinking-label">{active ? '正在思考' : '思考过程'}</span>
        <span className="conv-thinking-meta">{meta}</span>
        <ChevronDown size={13} className="conv-thinking-chevron" aria-hidden="true" />
      </summary>
      <div className="conv-thinking-body">
        <div className="conv-thinking-text">{text}</div>
        {truncated ? (
          <span className="conv-thinking-note">思考过程较长，已截断显示。</span>
        ) : null}
      </div>
    </details>
  )
}

function refActionHint(ref: unknown): string {
  const record = asRecord(ref)
  const kind = asString(record.kind)
  if (kind === 'conversation' && asString(record.conversationId)) return '打开引用的会话'
  if ((kind === 'file' || kind === 'diff-line') && (asString(record.path) || asString(record.label))) {
    return kind === 'diff-line' ? '在工作台打开引用的 Diff' : '在工作台打开引用的文件'
  }
  return '复制引用内容'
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

function isUserMessageItem(item: WorkConversationItem): boolean {
  return (
    item.kind === 'message' &&
    (item.sourceType === 'studio_user' || item.sourceType === 'user_input')
  )
}

const PROCESS_ITEM_KINDS = new Set(['activity', 'change', 'test', 'collaboration', 'recovery'])

function isProcessItem(item: WorkConversationItem): boolean {
  if (item.kind === 'message') return false
  return item.sourceType === 'studio_tool' || PROCESS_ITEM_KINDS.has(item.kind)
}

type TimelineUnit =
  | { kind: 'process'; key: string; items: WorkConversationItem[] }
  | { kind: 'item'; item: WorkConversationItem }

/**
 * Group each turn's process-state items (thinking/tool/activity rows) ahead of
 * the assistant answer they produced. Tool-call journal items are appended
 * after the reply placeholder, so raw seq order would otherwise render the
 * process card below the answer it belongs to.
 */
function buildTimelineUnits(sorted: WorkConversationItem[]): TimelineUnit[] {
  const units: TimelineUnit[] = []
  let segment: WorkConversationItem[] = []
  const flush = () => {
    if (!segment.length) return
    const processItems = segment.filter(isProcessItem)
    const otherItems = segment.filter((item) => !isProcessItem(item))
    let index = 0
    while (index < otherItems.length && isUserMessageItem(otherItems[index]!)) {
      units.push({ kind: 'item', item: otherItems[index]! })
      index += 1
    }
    if (processItems.length > 0) {
      units.push({
        kind: 'process',
        key: `process-${processItems[0]!.id}`,
        items: processItems,
      })
    }
    while (index < otherItems.length) {
      units.push({ kind: 'item', item: otherItems[index]! })
      index += 1
    }
    segment = []
  }
  for (const item of sorted) {
    if (isUserMessageItem(item)) flush()
    segment.push(item)
  }
  flush()
  return units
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
  if (item.sourceType === 'member_include' && p.source === 'studio' && asString(p.projectCode)) {
    const purpose = asString(p.purpose)
    const automatic = purpose === '创建会话时加入项目' || purpose === '用户在会话中明确选择加入项目'
    return {
      label: '已关联项目',
      icon: FolderGit2,
      state: 'done',
      summary: [p.projectCode, automatic ? asString(p.projectName) : purpose].filter(Boolean).join(' · '),
    }
  }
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
  const [expanded, setExpanded] = useState(false)
  const usageId = useId()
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
  const detail = [
    window != null && input != null ? `上下文用量 ${input} / ${window} tokens` : '',
    ms != null ? `生成耗时 ${Math.round(ms)} ms` : '',
    usage.source === 'provider' ? '指标来自供应商' : usage.source === 'estimate' ? '估算用量' : '',
  ].filter(Boolean).join(' · ')
  return (
    <div className="conv-usage-details">
      <button
        type="button"
        className="conv-usage-toggle"
        aria-expanded={expanded}
        aria-controls={usageId}
        title={expanded ? '收起本次生成用量' : '展开本次生成用量'}
        onClick={() => setExpanded(!expanded)}
      >
        <ChartNoAxesColumn size={14} aria-hidden="true" />
        用量{ms != null ? ` · ${formatDuration(ms)}` : ''}
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      <div className="conv-usage conv-reply-usage" id={usageId} title={detail || '本次生成用量'}>
        {usage.source === 'estimate' ? <span className="conv-usage-tag">估算</span> : null}
        {ms != null ? <span className="conv-usage-duration">用时 {formatDuration(ms)}</span> : null}
        <span className="conv-usage-primary">TPS {tps}</span>
        <span>上下文 {context}</span>
        {cacheHit != null ? <span>缓存命中 {cacheHit}</span> : null}
        <span>输入 {input != null ? `${formatTokens(input)} tokens` : '—'}</span>
        <span>输出 {output != null ? `${formatTokens(output)} tokens` : '—'}</span>
      </div>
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
  turnTargetLabel,
  searchMatch = false,
  searchActive = false,
}: {
  item: WorkConversationItem
  targets: StudioTarget[]
  attachments: ConversationProjection['attachments']
  canBranch: boolean
  branchDisabledReason?: string
  onOpenImage: (source: ImageViewerSource) => void
  turnTargetLabel?: string | null
  searchMatch?: boolean
  searchActive?: boolean
}) {
  const actions = useStudioActions()
  const [branching, setBranching] = useState<'branch' | 'edit' | null>(null)
  const [showAllRefs, setShowAllRefs] = useState(false)
  const p = asRecord(item.payload)
  const body = item.body ?? ''
  const requestedAction = asString(p.requestedAction)
  const route = asString(p.route) || (['investigate', 'modify'].includes(requestedAction) ? 'task' : 'reply')
  const intent = asString(p.intent) || (requestedAction === 'plan' ? 'plan' : '')
  const sender = messageSender(asString(p.authorName))
  const collaborator = sender !== '我'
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
  const activateRef = async (ref: unknown, index: number) => {
    const record = asRecord(ref)
    const kind = asString(record.kind)
    if (kind === 'conversation' && asString(record.conversationId)) {
      await actions.openConversation(asString(record.conversationId))
      return
    }
    const path = asString(record.path) || (kind === 'file' || kind === 'diff-line' ? asString(record.label) : '')
    if (kind === 'diff-line' && path) {
      requestDiffFocus({
        conversationId: item.conversationId,
        projectId: asString(record.projectId) || undefined,
        attemptId: asString(record.attemptId) || undefined,
        path,
      })
      actions.setBenchTab('diff')
      actions.showToast('已打开工作台 Diff', path, 'info')
      return
    }
    if (kind === 'file' && path) {
      requestBenchFocus({
        kind: 'file',
        path,
        projectId: asString(record.projectId) || undefined,
        attemptId: asString(record.attemptId) || undefined,
        line: asNumber(record.startLine) ?? undefined,
      })
      actions.setBenchTab('file')
      actions.showToast('已打开工作台文件', path, 'info')
      return
    }
    const label = refLabel(ref, index)
    const copied = await copyTextToClipboard(label)
    if (copied) actions.showToast('已复制引用', label, 'ok')
    else actions.showToast('复制失败', '当前环境无法写入剪贴板。', 'warn')
  }
  const chips: ReactNode[] = []
  const visibleRefs = showAllRefs ? refs : refs.slice(0, 4)
  visibleRefs.forEach((ref, index) => {
    const label = refLabel(ref, index)
    const hint = refActionHint(ref)
    chips.push(
      <button
        type="button"
        className="quoted conv-ref-chip"
        key={`ref-${index}`}
        title={`${label} · ${hint}`}
        aria-label={`${label}，${hint}`}
        data-ref-kind={asString(asRecord(ref).kind) || undefined}
        onClick={() => void activateRef(ref, index)}
      >
        <Link2 size={12} aria-hidden="true" />
        <span className="ellipsis">{label}</span>
      </button>,
    )
  })
  if (refs.length > 4) {
    chips.push(
      <button
        type="button"
        className="quoted conv-ref-more"
        key="ref-more"
        aria-expanded={showAllRefs}
        title={showAllRefs ? '收起引用列表' : `展开其余 ${refs.length - 4} 项引用`}
        onClick={() => setShowAllRefs((value) => !value)}
      >
        {showAllRefs ? '收起' : `+${refs.length - 4}`}
      </button>,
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
    <div className={searchHitClass('conv-item conv-user', { searchMatch, searchActive })} data-item-id={item.id}>
      <div className="question cat-question">
        {collaborator ? (
          <span className="conv-user-sender" title={sender}>
            <UserRound size={13} aria-hidden="true" />
            <span className="ellipsis">{sender}</span>
          </span>
        ) : null}
        <div>
          {turnTargetLabel ? (
            <span className="conv-user-target" title={`本轮发送给 ${turnTargetLabel}`}>
              <span aria-hidden="true">→</span>
              {turnTargetLabel}
            </span>
          ) : null}
          {chips.length ? <span className="conv-user-chips">{chips}</span> : null}
          {hasBody ? <CollapsibleRichText itemId={item.id} text={body} searchActive={searchActive} /> : null}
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
          {collaborator ? null : sender}
          {!collaborator && time ? ' · ' : null}
          {time ? (
            <time dateTime={item.createdAt} title={formatDateTime(item.createdAt)}>
              {time}
            </time>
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
              announce
              onFailed={() =>
                actions.showToast('复制失败', '当前环境无法写入剪贴板。', 'warn')
              }
            />
          ) : null}
          {canBranch ? (
            <MessageMoreMenu
              label="更多用户消息操作"
              className="conv-tool-btn"
              actions={[
                {
                  key: 'edit',
                  label: branching === 'edit' ? '分支中…' : '分支并编辑草稿',
                  description: '新会话带入这条消息，等待你确认发送',
                  icon: <PencilLine size={14} aria-hidden="true" />,
                  title:
                    branchDisabledReason ??
                    '在新会话中预填正文、目标和项目范围，等待你确认发送',
                  disabled: branchDisabled,
                  busy: branching === 'edit',
                  onSelect: () => void startBranch(true),
                },
                {
                  key: 'branch',
                  label: branching === 'branch' ? '分支中…' : '从此处分支',
                  description: '复制到这条消息为止的记录，沿用当前工作树',
                  icon: <GitFork size={14} aria-hidden="true" />,
                  title:
                    branchDisabledReason ??
                    '在新会话中保留到这条消息为止的记录',
                  disabled: branchDisabled,
                  busy: branching === 'branch',
                  onSelect: () => void startBranch(false),
                },
              ]}
            />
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
  searchMatch?: boolean
  searchActive?: boolean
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
  searchMatch = false,
  searchActive = false,
}: AssistantRowProps) {
  const actions = useStudioActions()
  const store = useStudioStore()
  const modelCatalog = useModelCatalog()
  const [branching, setBranching] = useState(false)
  const wasStreamingRef = useRef(false)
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
  const isStreaming = active && state === 'streaming'
  if (active) wasStreamingRef.current = true

  const parsedAuthor = parseTargetAuthorRef(item.authorRef)
  const target = parsedAuthor
    ? targets.find((entry) => entry.kind === parsedAuthor.kind && entry.id === parsedAuthor.id) ??
      targets.find((entry) => entry.id === parsedAuthor.id)
    : undefined
  const nonTargetAuthor = item.authorRef?.startsWith('member:')
    ? '团队成员'
    : item.authorRef === 'coordinator'
      ? '协调员'
      : item.authorRef === 'system'
        ? '系统'
        : null
  const name =
    nonTargetAuthor ??
    resolveAiDisplayName({
      target,
      targetName: asString(p.targetName),
      authorName: asString(p.authorName),
      authorRef: item.authorRef,
      modelId: asString(p.modelId),
      catalog: modelCatalog,
    })
  const kind = target?.kind ?? parsedAuthor?.kind ?? 'assistant'
  const kindClass = targetKindClass(kind)
  const modelId = asString(p.modelId)
  const modelName =
    (modelId && target?.models.find((model) => model.id === modelId)?.name) ||
    modelId ||
    (kind !== 'team' ? asString(p.modelId) : '')
  const metaParts = [
    target && target.kind !== 'model' ? TARGET_KIND_LABEL[target.kind] : '',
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
  const reasoning = asString(p.reasoning)
  const reasoningTruncated = p.reasoningTruncated === true
  const evidenceRefs = Array.isArray(p.evidenceRefs)
    ? p.evidenceRefs.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    : []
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

  const showEmptyActiveNote = !body && active && !reasoning
  const showActions =
    !active &&
    (Boolean(body) ||
      showRegenerate ||
      state === 'stopped' ||
      state === 'failed' ||
      state === 'interrupted' ||
      Boolean(usage))

  const menuActions: MessageMenuAction[] = []
  if (body && !readOnly) {
    menuActions.push({
      key: 'quote',
      label: '引用',
      icon: <Link2 size={14} aria-hidden="true" />,
      title: `引用这条回复，在草稿中插入 @${name}`,
      onSelect: quote,
    })
  }
  if (canBranch && !readOnly) {
    menuActions.push({
      key: 'branch',
      label: branching ? '分支中…' : '从此分支',
      icon: <GitFork size={14} aria-hidden="true" />,
      title: branchDisabledReason ?? '复制到这条回复为止的记录，沿用当前工作树',
      disabled: branching || Boolean(branchDisabledReason),
      busy: branching,
      onSelect: () => void branchFromReply(),
    })
  }

  return (
    <article
      className={searchHitClass('conv-item conv-reply', { searchMatch, searchActive })}
      data-item-id={item.id}
      tabIndex={-1}
      aria-busy={active}
    >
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
            {replySource.isOpenCodeGo ? '云端' : replySource.shortLabel}
          </small>
        ) : null}
        {item.createdAt ? (
          <time dateTime={item.createdAt} title={formatDateTime(item.createdAt)}>
            {formatShortTime(item.createdAt)}
          </time>
        ) : null}
      </div>

      {reasoning ? (
        <ReasoningBlock
          text={reasoning}
          active={active && !body}
          truncated={reasoningTruncated}
        />
      ) : null}

      {body ? (
        <div className="conv-answer-body dc-answer">
          <CollapsibleRichText
            itemId={item.id}
            text={body}
            canCollapse={!active}
            defaultExpanded={wasStreamingRef.current}
            searchActive={searchActive}
            trailing={
              isStreaming ? <span className="conv-caret" aria-hidden="true" /> : null
            }
          />
        </div>
      ) : null}

      {showEmptyActiveNote ? (
        <div className="conv-stream-note" role="status">
          {isQueued ? '排队中…' : state === 'stopping' ? '正在停止…' : '正在思考…'}
        </div>
      ) : null}

      {evidenceRefs.length ? (
        <details className="conv-evidence">
          <summary>
            <ShieldCheck size={12} aria-hidden="true" />
            证据 {evidenceRefs.length} 项
          </summary>
          <ul>
            {evidenceRefs.map((ref, index) => (
              <li key={`${index}-${ref}`}>
                <code>{ref}</code>
                <CopyButton
                  text={ref}
                  label="复制"
                  copiedLabel="已复制"
                  failedLabel="复制失败"
                  title="复制证据引用"
                  ariaLabel={`复制证据引用：${ref.slice(0, 40)}`}
                  className="conv-mini-copy"
                  iconSize={11}
                  onCopied={() => actions.showToast('已复制证据引用', ref, 'ok')}
                  onFailed={() => actions.showToast('复制失败', '当前环境无法写入剪贴板。', 'warn')}
                />
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {note}
      {isStudioReply && isActiveGeneration && state === 'stopping' && body ? (
        <div className="conv-stream-note" role="status">
          正在停止…
        </div>
      ) : null}
      {usage ? <UsageRow usage={usage} /> : null}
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
              announce
              onFailed={() =>
                actions.showToast('复制失败', '当前环境无法写入剪贴板。', 'warn')
              }
            />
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
          {menuActions.length > 0 ? (
            <MessageMoreMenu
              label="更多回复操作"
              className="conv-tool-btn"
              actions={menuActions}
            />
          ) : null}
        </div>
      ) : null}
    </article>
  )
}

const ToolStepRow = memo(function ToolStepRow({
  item,
  searchMatch = false,
  searchActive = false,
}: { item: WorkConversationItem } & SearchHighlightProps) {
  const actions = useStudioActions()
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
    <details
      className={searchHitClass('activity conv-activity', { searchMatch, searchActive })}
      data-state={description.state}
      data-item-id={item.id}
    >
      <summary>
        <span className="tool-node" aria-hidden="true">
          <Icon size={15} />
        </span>
        <span className="tool-label">{description.label}</span>
        <span className="tool-path ellipsis" title={description.summary}>
          {description.summary}
        </span>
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
              const projectId = asString(record.projectId) || undefined
              return (
                <li key={`${index}-${path}`}>
                  <button
                    type="button"
                    className="conv-file-link"
                    title={`在工作台打开 ${path}`}
                    onClick={() => {
                      requestBenchFocus({ kind: 'file', path, projectId })
                      actions.setBenchTab('file')
                    }}
                  >
                    {path}
                  </button>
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

        {evidenceRefs.length ? (
          <details className="conv-log-evidence">
            <summary>查看证据引用（{evidenceRefs.length}）</summary>
            <ul>
              {evidenceRefs.map((ref, index) => {
                const text = typeof ref === 'string' ? ref : JSON.stringify(ref) ?? String(ref)
                return (
                  <li key={`${index}-${text}`}>
                    <code>{text}</code>
                    <CopyButton
                      text={text}
                      label="复制"
                      copiedLabel="已复制"
                      failedLabel="复制失败"
                      title="复制证据引用"
                      ariaLabel={`复制证据引用：${text.slice(0, 40)}`}
                      className="conv-mini-copy"
                      iconSize={11}
                    />
                  </li>
                )
              })}
            </ul>
          </details>
        ) : null}

        {json ? (
          <details className="conv-raw">
            <summary>查看参数与原始数据</summary>
            <div className="conv-copy-row">
              <CopyButton
                text={item.body ? `${item.body}\n\n${json}` : json}
                label="复制原始数据"
                copiedLabel="已复制"
                failedLabel="复制失败"
                title="复制工具正文与原始参数"
                ariaLabel="复制工具原始数据"
                className="conv-mini-copy"
                iconSize={11}
                onCopied={() => actions.showToast('已复制工具原始数据', undefined, 'ok')}
                onFailed={() => actions.showToast('复制失败', '当前环境无法写入剪贴板。', 'warn')}
              />
            </div>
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
  prev: { item: WorkConversationItem } & SearchHighlightProps,
  next: { item: WorkConversationItem } & SearchHighlightProps,
): boolean {
  return (
    prev.searchMatch === next.searchMatch &&
    prev.searchActive === next.searchActive &&
    (prev.item === next.item ||
      (prev.item.id === next.item.id &&
        prev.item.itemRevision === next.item.itemRevision &&
        prev.item.updatedAt === next.item.updatedAt &&
        prev.item.body === next.item.body &&
        prev.item.kind === next.item.kind))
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
  searchMatch = false,
  searchActive = false,
}: {
  item: WorkConversationItem
  payload: StudioToolCallPayload
  readOnly: boolean
} & SearchHighlightProps) {
  const actions = useStudioActions()
  const [pending, setPending] = useState<'approve' | 'deny' | null>(null)
  const [decisionError, setDecisionError] = useState<{ action: string; detail: string } | null>(null)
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
        ? '已拒绝，工具未执行。'
        : payload.state === 'canceled'
          ? errorMessage || '工具调用已取消，未完成执行。'
          : ''
  const reasonTone = payload.state === 'failed' ? 'danger' : 'muted'
  const title = payload.title || payload.name || payload.tool || '工具调用'
  const summary = payload.summary && payload.summary !== title ? (
    <p className="conv-toolcall-summary">{payload.summary}</p>
  ) : null

  const decide = async (decision: 'approve' | 'deny') => {
    if (pending !== null || readOnly) return
    setPending(decision)
    setDecisionError(null)
    try {
      await actions.decideToolCall(payload.callId, decision, undefined, (detail) => {
        setDecisionError({ action: decision === 'approve' ? '批准' : '拒绝', detail })
      })
    } finally {
      setPending(null)
    }
  }

  return (
    <div
      className={`${searchHitClass(
        `activity conv-toolcall${awaiting ? ' conv-toolcall--awaiting' : ''}${
          pending ? ' is-pending' : ''
        }`,
        { searchMatch, searchActive },
      )}`}
      data-item-id={item.id}
      tabIndex={-1}
      data-call-id={payload.callId}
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
            <strong className="conv-toolcall-title" tabIndex={-1}>{title}</strong>
            <span className="conv-toolcall-badges">
              <span
                className={`conv-toolcall-badge conv-toolcall-badge--state ${stateMeta.className}`}
                data-state={payload.state}
                data-tone={payload.state === 'denied' ? 'muted' : stateMeta.tone}
                role="status"
              >
                {payload.state === 'running' ? (
                  <span className="spinner conv-toolcall-spinner" aria-hidden="true" />
                ) : StateIcon ? (
                  <StateIcon size={11} aria-hidden="true" />
                ) : null}
                {awaiting && readOnly ? '只读' : stateMeta.label}
              </span>
            </span>
          </div>
          {duration ? <span className="conv-toolcall-duration">{duration}</span> : null}
        </div>

        {!awaiting ? summary : null}

        {terminalReason && terminalReason !== payload.summary ? (
          <div className="conv-toolcall-reason" data-tone={reasonTone} role="status">
            {payload.state === 'failed' ? <AlertTriangle size={13} aria-hidden="true" /> : null}
            <span>{terminalReason}</span>
          </div>
        ) : null}

        {awaiting ? (
          <div className="conv-toolcall-approval">
            <div className="conv-toolcall-notice">
              <ShieldAlert size={14} aria-hidden="true" />
              <span>
                {readOnly
                  ? '只读会话，当前无法审批。'
                  : categoryMeta.danger
                    ? '此操作具有破坏性，请核对目标。批准仅对本次生效。'
                    : `本次使用「${permissionMeta.label}」，批准仅对这一次操作生效。`}
              </span>
            </div>
            <ApprovalPreview
              name={payload.name}
              preview={payload.argsPreview}
              checkoutLabel={payload.checkoutLabel}
              conversationId={item.conversationId}
              summary={summary}
            >
              {payload.argsPreview ? (
                <div className="conv-toolcall-section">
                  <span className="conv-toolcall-section-label conv-toolcall-section-head">
                    <span>参数预览</span>
                    <CopyButton
                      text={payload.argsPreview}
                      label="复制参数"
                      copiedLabel="已复制"
                      failedLabel="复制失败"
                      title="复制参数预览"
                      ariaLabel="复制工具参数"
                      className="conv-mini-copy"
                      iconSize={11}
                    />
                  </span>
                  <pre className="conv-toolcall-pre" tabIndex={0}>
                    {payload.argsPreview}
                  </pre>
                </div>
              ) : (
                <p className="conv-toolcall-muted">此工具调用没有可预览的参数。</p>
              )}
            </ApprovalPreview>
            <div className="conv-toolcall-actions">
              <button
                type="button"
                className="btn primary conv-toolcall-approve"
                disabled={readOnly}
                aria-disabled={pending !== null || readOnly}
                aria-busy={pending === 'approve'}
                title={
                  readOnly
                    ? '当前会话只读，无法审批工具调用'
                    : '仅批准这一次工具调用，不会修改会话权限'
                }
                onClick={(event) => { if (event.detail < 2) void decide('approve') }}
              >
                {pending === 'approve' ? (
                  <span className="spinner conv-toolcall-approve-spinner" aria-hidden="true" />
                ) : (
                  <Check size={14} aria-hidden="true" />
                )}
                {pending === 'approve' ? '正在批准…' : categoryMeta.danger ? '批准此次高风险操作' : '批准一次'}
              </button>
              <button
                type="button"
                className="btn conv-toolcall-deny"
                disabled={readOnly}
                aria-disabled={pending !== null || readOnly}
                aria-busy={pending === 'deny'}
                title={readOnly ? '当前会话只读，无法审批工具调用' : '拒绝本次工具调用'}
                onClick={(event) => { if (event.detail < 2) void decide('deny') }}
              >
                {pending === 'deny' ? (
                  <span className="spinner conv-toolcall-deny-spinner" aria-hidden="true" />
                ) : (
                  <X size={14} aria-hidden="true" />
                )}
                {pending === 'deny' ? '正在拒绝…' : '拒绝'}
              </button>
            </div>
            {decisionError && !readOnly ? (
              <div className="conv-toolcall-error" role="alert">
                <AlertTriangle size={14} aria-hidden="true" />
                <div>
                  未能提交对「{title}」的{decisionError.action}。请核对后重试。
                  <details><summary>错误详情</summary>{decisionError.detail}</details>
                </div>
              </div>
            ) : null}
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
                  <span className="conv-toolcall-section-label conv-toolcall-section-head">
                    <span>参数</span>
                    <CopyButton
                      text={payload.argsPreview}
                      label="复制参数"
                      copiedLabel="已复制"
                      failedLabel="复制失败"
                      title="复制工具参数"
                      ariaLabel="复制工具参数"
                      className="conv-mini-copy"
                      iconSize={11}
                    />
                  </span>
                  <pre className="conv-toolcall-pre" tabIndex={0}>
                    {payload.argsPreview}
                  </pre>
                </div>
              ) : (
                <span className="conv-toolcall-muted">没有参数预览。</span>
              )}
              {payload.resultPreview ? (
                <div className="conv-toolcall-section">
                  <span className="conv-toolcall-section-label conv-toolcall-section-head">
                    <span>结果预览</span>
                    <CopyButton
                      text={payload.resultPreview}
                      label="复制结果"
                      copiedLabel="已复制"
                      failedLabel="复制失败"
                      title="复制工具结果"
                      ariaLabel="复制工具结果"
                      className="conv-mini-copy"
                      iconSize={11}
                    />
                  </span>
                  <pre className="conv-toolcall-pre conv-toolcall-pre--result" tabIndex={0}>
                    {payload.resultPreview}
                  </pre>
                </div>
              ) : null}
              <dl className="conv-toolcall-kv">
                {errorMessage && errorMessage !== terminalReason && errorMessage !== payload.summary ? (
                  <div>
                    <dt>{payload.state === 'denied' ? '拒绝详情' : '错误详情'}</dt>
                    <dd>{errorMessage}</dd>
                  </div>
                ) : null}
                {errorCode ? (
                  <div>
                    <dt>诊断代码</dt>
                    <dd><code>{errorCode}</code></dd>
                  </div>
                ) : null}
                <div>
                  <dt>工具</dt>
                  <dd>{payload.tool || payload.name}</dd>
                </div>
                <div title={categoryMeta.description || categoryMeta.label}>
                  <dt>类别</dt>
                  <dd>{categoryMeta.label}</dd>
                </div>
                <div title={permissionMeta.description}>
                  <dt>权限</dt>
                  <dd>{permissionMeta.label}</dd>
                </div>
                {decisionLabel ? (
                  <div>
                    <dt>决定</dt>
                    <dd>{decisionLabel}</dd>
                  </div>
                ) : null}
                {duration ? (
                  <div>
                    <dt>耗时</dt>
                    <dd>{duration}</dd>
                  </div>
                ) : null}
                {time ? (
                  <div>
                    <dt>开始</dt>
                    <dd>{time}</dd>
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
    searchMatch = false,
    searchActive = false,
  }: {
    item: WorkConversationItem
    readOnly: boolean
  } & SearchHighlightProps) {
    if (item.sourceType === 'studio_tool') {
      const payload = parseStudioToolCallPayload(item.payload)
      if (payload) {
        return (
          <StudioToolCallCard
            item={item}
            payload={payload}
            readOnly={readOnly}
            searchMatch={searchMatch}
            searchActive={searchActive}
          />
        )
      }
    }
    return <ToolStepRow item={item} searchMatch={searchMatch} searchActive={searchActive} />
  },
  (prev, next) =>
    prev.readOnly === next.readOnly &&
    prev.searchMatch === next.searchMatch &&
    prev.searchActive === next.searchActive &&
    (prev.item === next.item ||
      (prev.item.id === next.item.id &&
        prev.item.itemRevision === next.item.itemRevision &&
        prev.item.updatedAt === next.item.updatedAt &&
        prev.item.body === next.item.body &&
        prev.item.kind === next.item.kind &&
        prev.item.sourceType === next.item.sourceType &&
        prev.item.payload === next.item.payload)),
)

function ProcessGroup({
  items,
  readOnly,
  searchMatchIds,
  activeSearchId,
}: {
  items: WorkConversationItem[]
  readOnly: boolean
  searchMatchIds?: ReadonlySet<string>
  activeSearchId?: string | null
}) {
  const stats = useMemo(() => {
    let awaiting = 0
    let running = 0
    let failed = 0
    let denied = 0
    let totalDurationMs = 0
    const titles: string[] = []
    for (const item of items) {
      if (item.sourceType === 'studio_tool') {
        const payload = parseStudioToolCallPayload(item.payload)
        if (payload) {
          if (payload.state === 'awaiting_approval') awaiting += 1
          else if (payload.state === 'running') running += 1
          else if (payload.state === 'failed') failed += 1
          else if (payload.state === 'denied') denied += 1
          if (payload.durationMs != null && Number.isFinite(payload.durationMs)) {
            totalDurationMs += payload.durationMs
          }
          const title = payload.title || payload.name || payload.tool
          if (title) titles.push(title)
          continue
        }
      }
      const description = describeStep(item)
      if (description.state === 'running') running += 1
      else if (description.state === 'warn') failed += 1
      if (description.label) titles.push(description.label)
    }
    return { awaiting, running, failed, denied, totalDurationMs, titles }
  }, [items])

  const count = items.length
  const attention = stats.awaiting > 0 || stats.failed > 0 || stats.denied > 0
  const forceOpen = Boolean(activeSearchId && items.some((item) => item.id === activeSearchId))
  const [open, setOpen] = useState(attention || forceOpen)
  const previousAttentionRef = useRef(attention)
  const previousForceOpenRef = useRef(forceOpen)
  useEffect(() => {
    if ((attention && !previousAttentionRef.current) || (forceOpen && !previousForceOpenRef.current)) {
      setOpen(true)
    }
    previousAttentionRef.current = attention
    previousForceOpenRef.current = forceOpen
  }, [attention, forceOpen])

  const state =
    stats.awaiting > 0
      ? 'awaiting'
      : stats.running > 0
        ? 'running'
        : stats.failed > 0
          ? 'warn'
          : stats.denied > 0 ? 'denied' : 'done'
  let mainText = `已完成 ${count} 个步骤`
  if (state === 'awaiting') {
    mainText = readOnly ? `只读会话 · ${stats.awaiting} 项待审批` : `等待你的批准 · ${stats.awaiting} 项操作`
  } else if (state === 'running') {
    mainText = count === 1 ? '正在处理' : `正在处理 · ${stats.running}/${count}`
  } else if (state === 'warn') {
    mainText = `处理过程 · ${stats.failed} 项需留意`
  } else if (state === 'denied') {
    mainText = `处理过程 · ${stats.denied} 项已拒绝`
  }
  const titleText = stats.titles.filter(Boolean)
  const detailText =
    titleText.length > 0
      ? `${titleText.slice(0, 2).join(' · ')}${titleText.length > 2 ? ` 等 ${titleText.length} 项` : ''}`
      : ''
  const durationText = stats.totalDurationMs > 0 ? formatDuration(stats.totalDurationMs) : ''

  return (
    <details
      className={`conv-tools conv-process${open ? ' is-open' : ''}`}
      data-state={state}
      data-process-count={count}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <span className="conv-process-state" aria-hidden="true">
          {state === 'awaiting' ? (
            <ShieldAlert size={14} />
          ) : state === 'running' ? (
            <span className="spinner conv-process-spinner" />
          ) : state === 'warn' ? (
            <AlertTriangle size={14} />
          ) : state === 'denied' ? (
            <Ban size={14} />
          ) : (
            <Check size={14} />
          )}
        </span>
        <span className="conv-process-summary-main">{mainText}</span>
        {detailText ? (
          <span className="conv-process-summary-detail ellipsis" title={detailText}>
            · {detailText}
          </span>
        ) : null}
        {durationText ? <span className="conv-process-summary-meta">{durationText}</span> : null}
        <ChevronDown size={13} className="conv-process-chevron" aria-hidden="true" />
      </summary>
      <div className="conv-process-body">
        {items.map((item) => (
          <ToolItemRow
            key={item.id}
            item={item}
            readOnly={readOnly}
            searchMatch={Boolean(searchMatchIds?.has(item.id))}
            searchActive={activeSearchId === item.id}
          />
        ))}
      </div>
    </details>
  )
}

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
  turnTargetLabel?: string | null
  searchMatch?: boolean
  searchActive?: boolean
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
        turnTargetLabel={props.turnTargetLabel}
        searchMatch={props.searchMatch}
        searchActive={props.searchActive}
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
        turnTargetLabel={props.turnTargetLabel}
        searchMatch={props.searchMatch}
        searchActive={props.searchActive}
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
      searchMatch={props.searchMatch}
      searchActive={props.searchActive}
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
    prev.routeHint === next.routeHint &&
    prev.turnTargetLabel === next.turnTargetLabel &&
    prev.searchMatch === next.searchMatch &&
    prev.searchActive === next.searchActive
  )
}

const EMPTY_ATTACHMENTS: ConversationProjection['attachments'] = []

const EMPTY_STARTERS = [
  '先梳理这个项目的结构和关键入口',
  '检查当前改动，指出潜在风险和遗漏',
  '先制定实施计划，我确认后再修改代码',
] as const

export default function Timeline({
  projection,
  tabKey,
  targets,
  unseenAnchorId = null,
  searchMatchIds,
  activeSearchId = null,
}: TimelineProps) {
  const actions = useStudioActions()
  const store = useStudioStore()
  const [imageViewer, setImageViewer] = useState<ImageViewerSource | null>(null)
  const openImageViewer = useCallback((source: ImageViewerSource) => {
    setImageViewer(source)
  }, [])
  const closeImageViewer = useCallback(() => {
    setImageViewer(null)
  }, [])
  const rowCacheRef = useRef<Map<string, ReactNode>>(new Map())
  const rowCacheScopeRef = useRef<{
    tabKey: string
    targets: StudioTarget[]
    attachments: ConversationProjection['attachments']
    openImageViewer: (source: ImageViewerSource) => void
  } | null>(null)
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
    () =>
      items
        .filter((item) => {
          const payload = item.payload as Record<string, unknown> | null | undefined
          return payload?.hidden !== true
        })
        .toSorted((left, right) => left.seq - right.seq),
    [items],
  )
  const attachments = projection.attachments ?? EMPTY_ATTACHMENTS
  const groupRoom = projection.studio?.group ?? null
  const groupEnabledMembers = groupRoom?.members.filter((member) => member.enabled && member.target) ?? []
  const groupStarters = groupEnabledMembers
    .slice(0, 4)
    .map((member) => `@${member.name} 请介绍你的职责和协作方式`)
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

  const cacheScope = rowCacheScopeRef.current
  if (
    !cacheScope ||
    cacheScope.tabKey !== tabKey ||
    cacheScope.targets !== targets ||
    cacheScope.attachments !== attachments ||
    cacheScope.openImageViewer !== openImageViewer
  ) {
    rowCacheScopeRef.current = { tabKey, targets, attachments, openImageViewer }
    rowCacheRef.current = new Map()
  }

  const displayUnits = useMemo(() => buildTimelineUnits(sorted), [sorted])

  const rendered = useMemo(() => {
    const nodes: ReactNode[] = []
    const cache = rowCacheRef.current
    let eventGroup: ReactNode[] = []
    let eventGroupKey = ''
    let lastDayKey: string | null = null
    let lastTargetKey: string | null = null
    const multipleTargets = !groupRoom && conversationTurnTargets(sorted).length > 1
    const handoffs = new Map<string, string>()
    if (groupRoom) {
      for (const entry of items) {
        if (entry.sourceType !== 'studio_group_trigger' || !entry.sourceId) continue
        const group = asRecord(asRecord(entry.payload).group)
        const destination = asString(group.toName)
        if (group.trigger === 'handoff' && destination) handoffs.set(entry.sourceId, destination)
      }
    }
    const flushEvents = () => {
      if (!eventGroup.length) return
      nodes.push(
        <div className="tools conv-tools" key={eventGroupKey}>
          {eventGroup}
        </div>,
      )
      eventGroup = []
    }
    const ensureDay = (createdAt: string) => {
      const dayKey = dayKeyOf(createdAt)
      if (!dayKey || dayKey === lastDayKey) return
      flushEvents()
      nodes.push(
        <div
          className="conv-day-sep"
          role="separator"
          aria-label={formatDaySeparator(createdAt)}
          key={`day-${dayKey}`}
        >
          <span>{formatDaySeparator(createdAt)}</span>
        </div>,
      )
      lastDayKey = dayKey
    }
    const pushUnseen = (key: string) => {
      nodes.push(
        <div className="conv-unseen-sep" role="separator" aria-label="新消息" key={key}>
          <span>新消息</span>
        </div>,
      )
    }
    for (const unit of displayUnits) {
      if (unit.kind === 'process') {
        flushEvents()
        const first = unit.items[0]
        if (first) ensureDay(first.createdAt)
        if (unseenAnchorId && unit.items.some((entry) => entry.id === unseenAnchorId)) {
          pushUnseen(`unseen-${unseenAnchorId}`)
        }
        nodes.push(
          <ProcessGroup
            key={unit.key}
            items={unit.items}
            readOnly={readOnly}
            searchMatchIds={searchMatchIds}
            activeSearchId={activeSearchId}
          />,
        )
        continue
      }
      const item = unit.item
      const highlight = {
        searchMatch: Boolean(searchMatchIds?.has(item.id)),
        searchActive: activeSearchId === item.id,
      }
      if (isMessageItem(item)) {
        flushEvents()
        ensureDay(item.createdAt)
        if (unseenAnchorId && item.id === unseenAnchorId) pushUnseen(`unseen-${item.id}`)
        const payload = asRecord(item.payload)
        const routeHint =
          asString(payload.route) ||
          routeByTurnId.get(asString(payload.turnId)) ||
          null
        let turnTargetLabel: string | null = null
        if (multipleTargets) {
          const turnTarget = turnTargetOfItem(item)
          if (turnTarget) {
            if (lastTargetKey !== null && lastTargetKey !== turnTarget.key) {
              nodes.push(
                <div className="conv-setting-sep" role="note" key={`setting-${item.id}`}>
                  <span>切换对象 · {turnTarget.label}</span>
                </div>,
              )
            }
            lastTargetKey = turnTarget.key
            turnTargetLabel = turnTarget.label
          }
        }
        const handoff = item.sourceType === 'studio_reply' && handoffs.get(asString(payload.turnId))
        const generationId =
          asString(payload.generationId) || (item.sourceType === 'studio_reply' ? item.sourceId ?? '' : '')
        const generationActive = Boolean(generationId) && generationId === activeGenId
        const generationLatest = Boolean(generationId) && generationId === latestGenId
        const cacheKey = [
          'm',
          item.id,
          item.itemRevision,
          item.updatedAt,
          item.body?.length ?? 0,
          routeHint ?? '',
          item.id === latestReplyId ? 'latest' : '',
          canRegenerate ? 'regen' : '',
          canBranch ? 'branch' : '',
          branchDisabledReason ?? '',
          readOnly ? 'ro' : '',
          turnTargetLabel ?? '',
          highlight.searchMatch ? 'hit' : '',
          highlight.searchActive ? 'active' : '',
          generationActive ? `a:${activeGenState ?? ''}:${activeGenError ?? ''}` : '',
          generationLatest ? `l:${latestGenState ?? ''}:${latestGenError ?? ''}` : '',
        ].join('|')
        let node = cache.get(cacheKey)
        if (!node) {
          node = (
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
              turnTargetLabel={turnTargetLabel}
              searchMatch={highlight.searchMatch}
              searchActive={highlight.searchActive}
            />
          )
          cache.set(cacheKey, node)
        }
        nodes.push(node)
        if (handoff && asString(payload.targetName)) {
          nodes.push(
            <div className="conv-setting-sep conv-group-handoff" role="note" key={`handoff-${item.id}`}>
              <span>由 {asString(payload.targetName)} 转给 {handoff}</span>
            </div>,
          )
        }
      } else {
        ensureDay(item.createdAt)
        const cacheKey = [
          't',
          item.id,
          item.itemRevision,
          item.updatedAt,
          item.body?.length ?? 0,
          item.kind,
          item.sourceType,
          readOnly ? 'ro' : '',
          highlight.searchMatch ? 'hit' : '',
          highlight.searchActive ? 'active' : '',
        ].join('|')
        let node = cache.get(cacheKey)
        if (!node) {
          node = (
            <ToolItemRow
              key={item.id}
              item={item}
              readOnly={readOnly}
              searchMatch={highlight.searchMatch}
              searchActive={highlight.searchActive}
            />
          )
          cache.set(cacheKey, node)
        }
        if (!eventGroup.length) eventGroupKey = `tools-${item.id}`
        eventGroup.push(node)
      }
    }
    flushEvents()
    return nodes
  }, [
    displayUnits,
    groupRoom,
    items,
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
    unseenAnchorId,
    searchMatchIds,
    activeSearchId,
  ])

  return (
    <>
      <StatusCards projection={projection} tabKey={tabKey} />
      {sorted.length ? (
        <div id="timeline" role="log" aria-label="消息时间线">
          {rendered}
        </div>
      ) : (
        <div className="conv-empty" data-group-room-empty={groupRoom ? 'true' : undefined}>
          <span className="conv-empty-icon" aria-hidden="true">
            {groupRoom ? <Users size={22} /> : <MessageSquare size={22} />}
          </span>
          <h2>{groupRoom ? '开始 Bot 群聊' : '还没有消息'}</h2>
          <p>
            {groupRoom
              ? groupEnabledMembers.length
                ? '用 @成员名 指定回应，未提及时由默认成员回答。回复中 @ 其他成员可自动交棒。'
                : '可以先写草稿，添加或启用成员后即可发送。'
              : '在下方输入消息开始对话，也可粘贴或拖入图片；也可以切换顶部的 计划 / 星图 / 蜂群 / 评审，查看工程进度与交付。'}
          </p>
          {!readOnly && (groupRoom ? groupStarters.length > 0 : true) ? (
            <div className="conv-empty-starters" role="group" aria-label="试试这样开始">
              {(groupRoom ? groupStarters : EMPTY_STARTERS).map((starter) => (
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
