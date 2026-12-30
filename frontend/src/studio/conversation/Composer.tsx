import {
  forwardRef,
  Fragment,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  AtSign,
  BookOpen,
  Bot,
  Boxes,
  Check,
  ChevronDown,
  CircleHelp,
  Cloud,
  CornerUpLeft,
  Cpu,
  FileText,
  FlaskConical,
  Folder,
  FolderGit2,
  GitBranchPlus,
  GitFork,
  ListChecks,
  ListPlus,
  Lock,
  MessageSquare,
  MessageSquarePlus,
  Paperclip,
  PencilLine,
  Pin,
  Play,
  Plus,
  Search,
  ShieldAlert,
  ShieldCheck,
  Slash,
  Sparkles,
  Terminal,
  Users,
  Workflow,
  Wrench,
  X,
  Zap,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import type {
  ConversationProjection,
  Project,
  StudioSessionPermissionMode,
  StudioTarget,
  StudioTargetKind,
} from '../../types'
import type { SkillItem } from '../../features/studio/p2/p2Api'
import { useModelCatalog, useStudio, useStudioActions, useStudioStore } from '../store'
import { getDefaultStudioSessionPermission } from '../../api'
import AddProjectDialog from '../shell/AddProjectDialog'
import {
  errorText,
  formatShortTime,
  isDraftKey,
  isTargetReplyCapable,
  isTargetTaskBlocked,
  isTargetTaskCapable,
  targetKeyOf,
  type DraftState,
} from '../types'
import {
  attachmentCloudNotice,
  attachmentStateLabel,
  forgetDraftAttachment,
  MAX_ATTACHMENT_COUNT,
  selectAttachmentFiles,
  uploadDraftAttachments,
  type StudioDraftAttachment,
} from '../attachments'
import { AttachmentImage } from './AttachmentImage'
import { pendingImageAriaLabel } from './attachmentDisplay'
import ImageViewerDialog, {
  type ImageAnnotationCommit,
  type ImageViewerSource,
} from './ImageViewerDialog'
import {
  imageSupportForModel,
  isImageAttachment,
  normalizeImageMime,
  validateAttachmentSend,
} from './attachmentPolicy'
import {
  buildFileReferenceToken,
  detectComposerTrigger,
  referenceInsertText,
  referenceQueryForProject,
  type WorkspaceReferenceHit,
} from './references'
import {
  enabledAvailableSkills,
  filterActiveSkillBindings,
  planSkillInsertion,
  removeSkillBinding,
  resolveTypedSlashSkills,
  type DraftSkillBindingLike,
} from './skillDraft'
import {
  getComposerSkillDetail,
  listComposerSkills,
  searchProjectReferenceFiles,
} from './composerApi'
import {
  FollowUpQueueCard,
  useFollowUpQueue,
  type FollowUpQueueApi,
} from './FollowUpQueue'
import { GenerationBar, QueueStrip, type GenerationBarProps } from './StatusBars'
import { clearDraftWithUndo } from './draftUndo'
import { draftLimitNotice, sendMenuState } from './sendActionModel'
import { promptHistoryEntries, stepPromptHistory, type PromptHistoryCursor } from './promptHistory'
import {
  SESSION_PERMISSION_MODES,
  normalizeSessionPermissionState,
  permissionChangeNotice,
  sessionPermissionMeta,
} from './permissionModel'
import {
  CONTEXT_HINT,
  CONTEXT_LABEL,
  EMPTY_DRAFT,
  EMPTY_IDS,
  INTENT_LABEL,
  REASONING_LABEL,
  TARGET_KIND_LABEL,
  describeTargetSource,
  effectiveRouteFor,
  findOpenCodeGoTarget,
  formatBytes,
  formatTokens,
  isDirectOpenCodeGoTarget,
  isReadOnlyProjection,
  restoredConversationTurn,
  openCodeFailureGuide,
  OPENCODE_GO_SOURCE_LABEL,
  openCodeGoDisplayName,
  patchForTargetSelection,
  resolveTargetSelection,
  targetAvailabilityInfo,
  targetRouteSummary,
  readOnlyReasonFor,
} from './helpers'
import {
  buildModelPickerGroups,
  filterPickerGroups,
  pickerGroupForTarget,
  sortReasoningChoices,
  type PickerEntry,
  type PickerGroupIcon,
} from './modelPicker'
import { extractGroupMentionIds } from './groupMentions'
import GroupChatDialog from '../shell/GroupChatDialog'

export interface ComposerProps {
  activeTab: string
  projection: ConversationProjection | null
  attention?: GenerationBarProps['attention']
  jump?: {
    kind?: 'approval' | 'return' | 'latest'
    onClick: () => void
    label?: string
    ariaLabel?: string
    live?: boolean
    unseenCount?: number
  }
  autoFocus?: boolean
}

export interface ComposerHandle {
  openRecipient: (kind: StudioTargetKind, initialQuery?: string) => void
  setMode: (mode: InputMode) => void
  prefill: (text: string) => void
  focus: () => void
}

export type InputMode = 'auto' | 'ask' | 'inspect' | 'plan'

type MenuKey = 'target' | 'project' | 'intent' | 'permission' | 'help'
type TriggerType = 'slash' | 'mention'
type CommandName =
  | '/new'
  | '/clear'
  | '/help'
  | '/context'
  | '/agent'
  | '/bot'
  | '/team'
  | '/model'
  | '/project'
  | '/plan'
  | '/review'
  | '/test'
  | '/trace'
  | '/run'
  | '/tools'
  | '/orchestrate'
  | '/skills'
  | '/mcp'

const INPUT_MODES: InputMode[] = ['auto', 'ask', 'inspect', 'plan']

const MODE_META: Record<InputMode, { label: string; hint: string }> = {
  auto: { label: INTENT_LABEL.auto, hint: '先调查，写入前审阅授权' },
  ask: { label: INTENT_LABEL.ask, hint: '只引用现有证据' },
  inspect: { label: INTENT_LABEL.inspect, hint: '读取仓库快照' },
  plan: { label: INTENT_LABEL.plan, hint: '生成方案，等待审阅' },
}

const TARGET_KIND_QUERY: Record<StudioTargetKind, string> = {
  model: '模型',
  engine: '引擎',
  agent: 'Agent',
  bot: 'Bot',
  team: '协作',
}

const PICKER_GROUP_ICON: Record<PickerGroupIcon, LucideIcon> = {
  cloud: Cloud,
  cpu: Cpu,
  flask: FlaskConical,
  terminal: Terminal,
  agent: Users,
  bot: Bot,
  team: Users,
}

function pickerRowSourceLabel(
  entry: PickerEntry,
  source: ReturnType<typeof describeTargetSource>,
  availability: ReturnType<typeof targetAvailabilityInfo>,
  modelCatalog: Parameters<typeof describeTargetSource>[1],
): { name: string; meta: string; title: string } {
  const target = entry.target
  const directGo = isDirectOpenCodeGoTarget(target, modelCatalog)
  const name =
    target.kind === 'model' && directGo
      ? openCodeGoDisplayName(target, modelCatalog)
      : entry.name
  if (availability.unavailable) {
    return {
      name,
      meta: `${availability.label} · 工程任务不可用`,
      title: availability.detail,
    }
  }
  if (entry.kind === 'engine') {
    const route = targetRouteSummary(target)
    const modelName = entry.model?.name ?? name
    const sourceText = `${target.name} · ${TARGET_KIND_LABEL.engine}${route ? ` · ${route}` : ''}`
    return {
      name,
      meta: sourceText,
      title: entry.model
        ? `${target.name} · ${modelName}${route ? ` · ${route}` : ''}`
        : `${target.name} · ${source.label}`,
    }
  }
  if (entry.kind === 'model') {
    const context =
      entry.model?.contextWindow && entry.model.contextWindow > 0
        ? ` · ${formatTokens(entry.model.contextWindow)} ctx`
        : ''
    const meta = source.isOpenCodeGo
      ? directGo
        ? OPENCODE_GO_SOURCE_LABEL
        : `${source.provider ?? OPENCODE_GO_SOURCE_LABEL}${context}`
      : source.isDemo
        ? '演示'
        : source.provider
          ? `真实 · ${source.provider}${context}`
          : source.isReal
            ? `真实${context}`
            : `${target.harness || TARGET_KIND_LABEL[target.kind]}${context}`
    return {
      name,
      meta,
      title: source.detail || target.bio || target.name,
    }
  }
  const meta = source.isOpenCodeGo
    ? `${TARGET_KIND_LABEL[target.kind]} · ${OPENCODE_GO_SOURCE_LABEL}`
    : source.isDemo
      ? '演示'
      : source.isTaskTool ||
          target.kind === 'team' ||
          target.kind === 'engine' ||
          target.kind === 'agent'
        ? `${source.shortLabel} · ${targetRouteSummary(target)}`
        : source.provider
          ? `真实 · ${source.provider}`
          : source.isReal
            ? `真实 · ${target.harness || TARGET_KIND_LABEL[target.kind]}`
            : target.harness || TARGET_KIND_LABEL[target.kind]
  const title = source.isOpenCodeGo
    ? source.detail
    : source.detail || target.bio || target.name
  return { name, meta, title }
}

interface TriggerState {
  type: TriggerType
  query: string
  start: number
  end: number
  index: number
}

interface SuppressState {
  type: TriggerType
  start: number
  query: string
}

interface CommandDef {
  name: CommandName
  label: string
  detail: string
  keywords: string
  icon: LucideIcon
}

interface SuggestOption {
  key: string
  group: string
  kind: 'command' | 'mention' | 'skill' | 'file' | 'directory'
  label: string
  hint: string
  insert: string
  command?: CommandName
  projectId?: string
  skill?: SkillItem
  icon: LucideIcon
}

const COMMANDS: CommandDef[] = [
  {
    name: '/new',
    label: '新建会话',
    detail: '保留当前草稿并打开新会话',
    keywords: 'new 新建 会话',
    icon: MessageSquarePlus,
  },
  {
    name: '/clear',
    label: '清空草稿',
    detail: '清空本条正文与附件，保留目标设置',
    keywords: 'clear 清空 清除',
    icon: X,
  },
  {
    name: '/help',
    label: '命令帮助',
    detail: '查看全部斜杠命令与键盘提示',
    keywords: 'help 帮助 命令',
    icon: CircleHelp,
  },
  {
    name: '/context',
    label: '上下文范围',
    detail: '切换本条消息携带的上下文：接着聊 / 最新进展 / 新话题',
    keywords: 'context 上下文 记忆 话题',
    icon: MessageSquare,
  },
  {
    name: '/agent',
    label: '选择 Agent',
    detail: '打开收件人菜单并筛选 Agent',
    keywords: 'agent 成员 智能体',
    icon: Users,
  },
  {
    name: '/bot',
    label: '选择 Bot',
    detail: '打开收件人菜单并筛选 Bot',
    keywords: 'bot 助手 机器人',
    icon: Bot,
  },
  {
    name: '/team',
    label: '邀请协作',
    detail: '打开收件人菜单并筛选协作对象',
    keywords: 'team 协作 团队',
    icon: Users,
  },
  {
    name: '/model',
    label: '更换底层模型',
    detail: '打开当前对象的模型选择',
    keywords: 'model 模型 底层',
    icon: Cpu,
  },
  {
    name: '/project',
    label: '项目范围',
    detail: '设置本条项目范围（可多选）',
    keywords: 'project 项目 仓库',
    icon: FolderGit2,
  },
  {
    name: '/plan',
    label: '仅做计划',
    detail: '只生成计划，不直接修改文件',
    keywords: 'plan 计划 方案',
    icon: ListChecks,
  },
  {
    name: '/review',
    label: '评审交付',
    detail: '切换到评审视图查看交付与决定',
    keywords: 'review 评审 交付 签收',
    icon: ShieldCheck,
  },
  {
    name: '/test',
    label: '测试建议',
    detail: '在正文插入可编辑的测试要求模板',
    keywords: 'test 测试 验证 回归',
    icon: FlaskConical,
  },
  {
    name: '/trace',
    label: '追踪问题',
    detail: '在正文插入可编辑的链路追踪模板',
    keywords: 'trace 追踪 日志 排查',
    icon: Search,
  },
  {
    name: '/run',
    label: '运行与终端',
    detail: '打开工作台终端（不会自动执行命令）',
    keywords: 'run 运行 终端 命令',
    icon: Play,
  },
  {
    name: '/tools',
    label: '工具试用',
    detail: '打开工作台终端试用允许的工具',
    keywords: 'tools 工具 mcp 终端',
    icon: Wrench,
  },
  {
    name: '/orchestrate',
    label: '编排任务',
    detail: '打开 AI 编排页面',
    keywords: 'orchestrate 编排 流程',
    icon: Workflow,
  },
  {
    name: '/skills',
    label: '技能库',
    detail: '打开技能与 MCP 管理页',
    keywords: 'skills 技能 库',
    icon: BookOpen,
  },
  {
    name: '/mcp',
    label: 'MCP 服务器',
    detail: '打开技能库中的 MCP 服务器',
    keywords: 'mcp 服务器 工具',
    icon: Boxes,
  },
]

const CONTEXT_CYCLE: Array<DraftState['contextMode']> = ['thread', 'latest', 'fresh']

const REASONING_HINT: Record<string, string> = {
  auto: '按问题复杂度决定',
  off: '关闭推理',
  none: '不启用推理',
  minimal: '最少思考',
  low: '简短问答',
  medium: '常规分析',
  high: '多步推演',
  xhigh: '更深入的推演',
  max: '最高推理强度',
  ultra: '极限推理强度',
}

const PERMISSION_ICON: Record<StudioSessionPermissionMode, LucideIcon> = {
  ask: ShieldCheck,
  accept_edits: PencilLine,
  approve_for_me: Zap,
  full_access: ShieldAlert,
}

const EMPTY_OPTIONS: SuggestOption[] = []

function commandAvailableForTargets(
  command: CommandName,
  targets: StudioTarget[],
): boolean {
  if (command === '/agent') return targets.some((target) => target.kind === 'agent')
  if (command === '/bot') return targets.some((target) => target.kind === 'bot')
  if (command === '/team') return targets.some((target) => target.kind === 'team')
  if (command === '/model') return targets.length > 0
  return true
}

function targetMentionIcon(kind: StudioTargetKind): LucideIcon {
  if (kind === 'agent' || kind === 'team') return Users
  if (kind === 'bot') return Bot
  if (kind === 'engine') return Wrench
  return Cpu
}

function detectTrigger(value: string, caret: number): Omit<TriggerState, 'index'> | null {
  return detectComposerTrigger(value, caret)
}

function filesFromClipboard(data: DataTransfer | null): File[] {
  if (!data) return []
  const picked: File[] = []
  const seen = new Set<string>()
  const add = (file: File | null) => {
    if (!file) return
    const mime = normalizeImageMime(file.type)
    if (!mime) return
    const key = `${file.name}:${file.size}:${file.type}:${file.lastModified}`
    if (seen.has(key)) return
    seen.add(key)
    const ext = mime === 'image/png' ? '.png' : mime === 'image/webp' ? '.webp' : '.jpg'
    const name =
      file.name && /\.[a-z0-9]+$/i.test(file.name)
        ? file.name
        : `pasted-image-${Date.now()}-${picked.length + 1}${ext}`
    picked.push(
      file.name === name ? file : new File([file], name, { type: mime, lastModified: file.lastModified }),
    )
  }
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== 'file') continue
    if (!normalizeImageMime(item.type)) continue
    add(item.getAsFile())
  }
  if (!picked.length) {
    for (const file of Array.from(data.files ?? [])) add(file)
  }
  return picked
}

function fileFromDrop(file: File, index: number): File {
  const mime = normalizeImageMime(file.type)
  if (!mime) return file
  if (file.name && /\.[a-z0-9]+$/i.test(file.name)) return file
  const ext = mime === 'image/png' ? '.png' : mime === 'image/webp' ? '.webp' : '.jpg'
  return new File([file], file.name || `dropped-image-${Date.now()}-${index + 1}${ext}`, {
    type: mime,
    lastModified: file.lastModified,
  })
}

function activeAttemptIdOf(projection: ConversationProjection | null): string | null {
  if (!projection) return null
  const activeIds = Array.isArray(projection.activeAttemptIds)
    ? projection.activeAttemptIds.filter((id) => typeof id === 'string' && id.length > 0)
    : []
  if (activeIds.length) return activeIds[0] ?? null
  const pending = (projection.attempts ?? []).find((attempt) => attempt.outcome === 'pending')
  return pending?.id ?? null
}

function lastUserMessageOf(projection: ConversationProjection | null): string | null {
  if (!projection) return null
  const items = [...(projection.items ?? [])].toSorted((left, right) => left.seq - right.seq)
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!
    if (item.sourceType !== 'studio_user' && item.sourceType !== 'user_input') continue
    const body = (item.body ?? '').trim()
    if (body) return body
  }
  return null
}

function AttachmentChip({
  attachment,
  readOnly,
  onRemove,
  onPreview,
  onRetry,
}: {
  attachment: StudioDraftAttachment
  readOnly: boolean
  onRemove: (id: string) => void
  onPreview: (attachment: StudioDraftAttachment) => void
  onRetry: (attachment: StudioDraftAttachment) => void
}) {
  const image = isImageAttachment(attachment)
  const stateLabel = attachmentStateLabel(attachment)
  const title = `${attachment.name} · ${stateLabel}${attachment.error ? ` · ${attachment.error}` : ''}`
  return (
    <span
      className={`ref conv-ref conv-ref--attachment${image ? ' conv-ref--image' : ''}${
        attachment.state === 'error' ? ' conv-ref--error' : ''
      }`}
      title={title}
      data-attachment-kind={image ? 'image' : 'text'}
      data-attachment-state={attachment.state ?? 'local'}
    >
      {image ? (
        <button
          type="button"
          className="conv-ref-thumb conv-ref-thumb--button"
          aria-label={pendingImageAriaLabel(attachment.name)}
          title={`预览并标注 ${attachment.name}`}
          onClick={() => onPreview(attachment)}
        >
          <AttachmentImage
            localPreviewId={attachment.id}
            attachmentId={attachment.serverId ?? null}
            alt=""
            fallback={<Paperclip size={12} aria-hidden="true" />}
          />
        </button>
      ) : (
        <Paperclip size={12} aria-hidden="true" />
      )}
      <span className="conv-ref-name ellipsis">
        <bdi dir="ltr">{attachment.name}</bdi>
      </span>
      {attachment.size != null && !attachment.error ? <small>{formatBytes(attachment.size)}</small> : null}
      <small className="conv-ref-state">{stateLabel}</small>
      {attachment.error ? (
        <small className="conv-ref-error" role="alert" title={attachment.error}>
          {attachment.error}
        </small>
      ) : null}
      {!readOnly && attachment.state === 'error' && !attachment.needsReselection && attachment.uploadConversationId ? (
        <button
          type="button"
          className="conv-ref-retry"
          aria-label={`重新上传 ${attachment.name}`}
          onClick={() => onRetry(attachment)}
        >
          重试
        </button>
      ) : null}
      {!readOnly ? (
        <button
          type="button"
          className="conv-ref-x"
          onClick={() => onRemove(attachment.id)}
          aria-label={`移除附件 ${attachment.name}`}
          title="移除附件"
        >
          <X size={11} aria-hidden="true" />
        </button>
      ) : null}
    </span>
  )
}

function handlePopKeys(event: ReactKeyboardEvent<HTMLDivElement>) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  const items = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-pop-item]:not(:disabled)'),
  )
  if (!items.length) return
  event.preventDefault()
  const index = items.indexOf(document.activeElement as HTMLButtonElement)
  const next =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? items.length - 1
        : index < 0
          ? event.key === 'ArrowDown'
            ? 0
            : items.length - 1
          : event.key === 'ArrowDown'
            ? (index + 1) % items.length
            : (index - 1 + items.length) % items.length
  items[next]?.focus()
}

const Composer = forwardRef<ComposerHandle, ComposerProps>(function Composer(
  { activeTab, projection, jump, attention, autoFocus = false },
  ref,
) {
  const actions = useStudioActions()
  const store = useStudioStore()
  const isDraft = isDraftKey(activeTab)
  const storedDraft = useStudio((state) => (state.activeTab ? state.drafts[state.activeTab] ?? null : null))
  const targets = useStudio((state) => state.targets)
  const projects = useStudio((state) => state.projects)
  const projectFilter = useStudio((state) => state.activeProjectFilter)
  const conversations = useStudio((state) => state.conversations)
  const sending = useStudio((state) => state.sending)
  const pendingSubmit = useStudio((state) => state.sendingDraft)
  const lastError = useStudio((state) => state.lastError)
  const capabilities = useStudio((state) => state.capabilities)
  const modelCatalog = useModelCatalog()
  const draft = storedDraft ?? EMPTY_DRAFT

  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const attachmentTrayRef = useRef<HTMLDivElement>(null)
  const attachmentCountRef = useRef(0)
  const composeRef = useRef<HTMLDivElement>(null)
  const sendMenuRef = useRef<HTMLDivElement>(null)
  const sendMenuTriggerRef = useRef<HTMLButtonElement>(null)
  const historyRef = useRef<PromptHistoryCursor>({ index: -1, draft: '' })
  const pickerActiveIndexRef = useRef(0)
  const popRootsRef = useRef<Partial<Record<MenuKey, HTMLDivElement | null>>>({})
  const popTriggersRef = useRef<Partial<Record<MenuKey, HTMLButtonElement | null>>>({})
  const pendingCaretRef = useRef<number | null>(null)
  const suppressRef = useRef<SuppressState | null>(null)
  const composingRef = useRef(false)
  const compositionEndAtRef = useRef(0)
  const skillsRef = useRef<SkillItem[]>([])
  const skillsLoadedRef = useRef(false)
  const skillsSeqRef = useRef(0)
  const skillsPromiseRef = useRef<Promise<SkillItem[]> | null>(null)
  const skillBodiesRef = useRef<Record<string, string>>({})
  const skillBodyPromisesRef = useRef(new Map<string, Promise<string | undefined>>())

  const [suggest, setSuggest] = useState<TriggerState | null>(null)
  const [openMenu, setOpenMenu] = useState<MenuKey | null>(null)
  const [recipientQuery, setRecipientQuery] = useState('')
  const [activeGroupId, setActiveGroupId] = useState('')
  const [pickerActiveIndex, setPickerActiveIndex] = useState(0)
  const [projectStaged, setProjectStaged] = useState<string[]>([])
  const [addingProject, setAddingProject] = useState(false)
  const [defaultPermission, setDefaultPermission] = useState<StudioSessionPermissionMode | null>(null)
  const onConversationPage = useStudio((state) => state.page === 'conversation')
  const [projectBusy, setProjectBusy] = useState(false)
  const [projectError, setProjectError] = useState<string | null>(null)
  const [permissionBusy, setPermissionBusy] = useState(false)
  const [attachmentError, setAttachmentError] = useState('')
  const [dragActive, setDragActive] = useState(false)
  const [sendMenuOpen, setSendMenuOpen] = useState(false)
  const [imageViewer, setImageViewer] = useState<ImageViewerSource | null>(null)
  const [skills, setSkills] = useState<SkillItem[]>([])
  const [skillsLoading, setSkillsLoading] = useState(false)
  const [skillsError, setSkillsError] = useState('')
  const [referenceResults, setReferenceResults] = useState<Record<string, WorkspaceReferenceHit[]>>({})
  const [referenceLoading, setReferenceLoading] = useState(false)
  const [referenceError, setReferenceError] = useState('')

  useEffect(() => {
    if (!sendMenuOpen) return
    const onPointerDown = (event: PointerEvent) => {
      if (!sendMenuRef.current?.contains(event.target as Node)) setSendMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setSendMenuOpen(false)
      window.requestAnimationFrame(() => sendMenuTriggerRef.current?.focus({ preventScroll: true }))
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    const frame = window.requestAnimationFrame(() => {
      sendMenuRef.current
        ?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')
        ?.focus({ preventScroll: true })
    })
    return () => {
      window.cancelAnimationFrame(frame)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [sendMenuOpen])

  const loading = !isDraft && !projection
  const projectionReadOnly = !isDraft && isReadOnlyProjection(projection)
  const readOnly = !isDraft && (loading || projectionReadOnly)
  const readOnlyReason = isDraft
    ? ''
    : loading
      ? '正在载入会话，暂不能发送…'
      : readOnlyReasonFor(projection) || (projectionReadOnly ? '当前会话为只读。' : '')
  useEffect(() => {
    if (!isDraft || !onConversationPage || draft.initialPermission) return
    let current = true
    void getDefaultStudioSessionPermission().then(({ defaultSessionPermission }) => {
      if (current) setDefaultPermission(defaultSessionPermission.mode)
    }).catch(() => {
      if (current) setDefaultPermission(null)
    })
    return () => { current = false }
  }, [isDraft, onConversationPage, draft.initialPermission])

  const firstPermission = draft.initialPermission ?? defaultPermission
  const rawSessionPermission = isDraft
    ? firstPermission && { mode: firstPermission }
    : projection?.studio?.sessionPermission
  const permissionState = rawSessionPermission
    ? normalizeSessionPermissionState(rawSessionPermission)
    : null
  const permissionMeta = permissionState ? sessionPermissionMeta(permissionState.mode) : null
  const permissionNotice = permissionState ? permissionChangeNotice(permissionState) : null
  const permissionActiveDiff =
    permissionState?.activeMode && permissionState.activeMode !== permissionState.mode
      ? sessionPermissionMeta(permissionState.activeMode)
      : null

  const targetResolution = useMemo(
    () =>
      resolveTargetSelection({
        targets,
        catalog: modelCatalog,
        draft,
        projection: isDraft ? null : projection,
        isDraft,
      }),
    [targets, modelCatalog, draft, projection, isDraft],
  )
  const target = targetResolution.target
  const groupRoom = !isDraft ? projection?.studio?.group ?? null : null
  const [editingGroup, setEditingGroup] = useState<string | null>(null)
  const groupMentionIds = useMemo(
    () => (groupRoom ? extractGroupMentionIds(draft.body ?? '', groupRoom.members) : []),
    [groupRoom, draft.body],
  )
  const groupMentionMembers = groupRoom
    ? groupMentionIds
        .map((profileId) => groupRoom.members.find((member) => member.profileId === profileId))
        .filter((member): member is NonNullable<typeof member> => Boolean(member))
    : []
  const groupDisabledMentions = groupMentionMembers.filter((member) => !member.enabled || !member.target)
  const groupDefaultMember = groupRoom?.members.find((member) => member.enabled && member.target)
  const groupSendIssue = groupRoom && !groupDefaultMember
    ? '群聊没有可用成员'
    : groupDisabledMentions.length
      ? `请移除不可用的提及：${groupDisabledMentions.map((member) => '@' + member.name).join('、')}`
      : ''
  const groupRouteDetail = groupRoom && !groupSendIssue
    ? `${groupMentionMembers.length
      ? groupMentionMembers.map((member) => member.name).join(' → ')
      : groupDefaultMember?.name} · 回复中 @ 可交棒，最多 ${groupRoom.maxHops} 跳`
    : groupSendIssue
  const groupTargetLabel = groupRoom ? 'Bot 群聊' : ''
  const targetUnavailable = targetResolution.unavailable
  const targetAvailability = targetAvailabilityInfo(target)
  const targetTaskBlocked = isTargetTaskBlocked(target)
  const conversationTurnRestored = useMemo(() => {
    if (isDraft || storedDraft) return null
    return restoredConversationTurn(projection)
  }, [isDraft, storedDraft, projection])
  const effectiveDraftRoute = conversationTurnRestored?.route ?? draft.route
  const effectiveDraftIntent = conversationTurnRestored?.intent ?? draft.intent
  const effectiveRoute = effectiveRouteFor(target, effectiveDraftRoute)
  const replyCapable = isTargetReplyCapable(target)
  const taskCapable = isTargetTaskCapable(target)
  const routeTaskBlocked = targetTaskBlocked && effectiveRoute === 'task'
  const attachments = (draft.attachments ?? []) as StudioDraftAttachment[]
  useLayoutEffect(() => {
    const tray = attachmentTrayRef.current
    if (tray && attachments.length > attachmentCountRef.current) tray.scrollTop = tray.scrollHeight
    attachmentCountRef.current = attachments.length
  }, [attachments.length])
  const draftProjectIds = conversationTurnRestored?.projectScopeKnown
    ? conversationTurnRestored.projectIds
    : draft.projectIds ?? EMPTY_IDS
  // Unknown/no draft keeps the existing "confirm member scope" fallback; a
  // stored conversation draft (including explicit empty projectIds) or a
  // recorded last-turn scope is authoritative and must not be silently
  // expanded from full membership.
  const draftScopeKnown = isDraft
    ? true
    : storedDraft
      ? storedDraft.projectScopeKnown !== false
      : Boolean(conversationTurnRestored?.projectScopeKnown)
  const selectedProjects = useMemo(
    () =>
      draftProjectIds
        .map((id) => projects.find((project) => project.id === id))
        .filter((project): project is Project => Boolean(project)),
    [projects, draftProjectIds],
  )
  // Each streamed delta replaces the projection, but keeps its members. An
  // unchanged scope must not restart file suggestions and skill loading.
  const conversationMembers = projection?.members
  const existingMemberIds = useMemo(
    () => new Set((conversationMembers ?? []).map((member) => member.projectId)),
    [conversationMembers],
  )
  const memberProjects = useMemo(
    () =>
      !isDraft && conversationMembers
        ? conversationMembers
            .map((member) => projects.find((project) => project.id === member.projectId))
            .filter((project): project is Project => Boolean(project))
        : [],
    [isDraft, conversationMembers, projects],
  )
  const displayProjects = selectedProjects.length
    ? selectedProjects
    : !isDraft && !draftScopeKnown
      ? memberProjects
      : []
  // @ file references and skill scope follow the conversation's real member
  // projects; a brand-new draft uses its selected projectIds instead.
  const referenceProjects = useMemo(() => {
    if (isDraft) return selectedProjects
    const ids = new Set<string>()
    for (const project of memberProjects) ids.add(project.id)
    for (const project of selectedProjects) ids.add(project.id)
    if (!ids.size) return memberProjects
    return projects.filter((project) => ids.has(project.id))
  }, [isDraft, memberProjects, projects, selectedProjects])
  const unattachedDraftProjectIds = useMemo(
    () =>
      !isDraft && projection
        ? Array.from(new Set(draftProjectIds)).filter((id) => !existingMemberIds.has(id))
        : [],
    [draftProjectIds, existingMemberIds, isDraft, projection],
  )
  const stagedProjectIds = useMemo(
    () =>
      Array.from(new Set(projectStaged)).filter((id) =>
        projects.some((project) => project.id === id),
      ),
    [projectStaged, projects],
  )
  const pendingProjectAddIds = useMemo(
    () =>
      !isDraft && projection
        ? stagedProjectIds.filter((id) => !existingMemberIds.has(id))
        : stagedProjectIds,
    [existingMemberIds, isDraft, projection, stagedProjectIds],
  )
  const pendingProjectAddCodes = useMemo(
    () =>
      pendingProjectAddIds
        .map((id) => {
          const project = projects.find((entry) => entry.id === id)
          return project?.code || project?.name || ''
        })
        .filter(Boolean)
        .join('、'),
    [pendingProjectAddIds, projects],
  )
  const models = target && target.kind !== 'team' ? target.models ?? [] : []
  const selectedModel =
    models.find((model) => model.id === draft.modelId) ??
    models.find((model) => model.id === target?.defaultModelId) ??
    models[0] ??
    null
  const targetSource = describeTargetSource(
    target,
    modelCatalog,
    selectedModel?.id ?? null,
    effectiveRoute,
  )
  const isDirectGoTarget = Boolean(
    target && isDirectOpenCodeGoTarget(target, modelCatalog),
  )
  const openCodeGoTarget = useMemo(
    () => findOpenCodeGoTarget(targets, modelCatalog),
    [targets, modelCatalog],
  )
  const showTargetOnboarding = !readOnly && !target && !targetUnavailable
  const imageSupport = useMemo(
    () =>
      imageSupportForModel({
        isOpenCodeGo: targetSource.isOpenCodeGo,
        modelMimeTypes: selectedModel?.mimeTypes ?? [],
        modelMaxBytes: selectedModel?.maxBytes ?? 0,
        visionEnabled: capabilities?.features?.visionInput !== false,
        modelName: selectedModel?.name ?? target?.name,
      }),
    [capabilities?.features?.visionInput, selectedModel, target?.name, targetSource.isOpenCodeGo],
  )
  const hasImageAttachments = useMemo(
    () => attachments.some((attachment) => isImageAttachment(attachment)),
    [attachments],
  )
  const attachmentSend = useMemo(
    () =>
      validateAttachmentSend({
        body: draft.body,
        attachments,
        imageSupport,
        route: effectiveRoute,
      }),
    [attachments, draft.body, effectiveRoute, imageSupport],
  )
  const showAttachmentBlock = attachmentSend.hasContent && !attachmentSend.ok &&
    !attachments.some((item) => item.needsReselection || item.state === 'uploading')
  const followUp: FollowUpQueueApi = useFollowUpQueue({
    tabKey: activeTab,
    projection: isDraft ? null : projection,
    sending,
  })
  const skillProjectIds = useMemo(
    () => referenceProjects.map((project) => project.id),
    [referenceProjects],
  )
  const skillTargetKey = target ? targetKeyOf(target) : draft.targetKey ?? ''
  const skillsEnabled = capabilities?.features?.skills !== false
  const activeSkillBindings = useMemo(
    () => filterActiveSkillBindings(draft.skillBindings, draft.body),
    [draft.skillBindings, draft.body],
  )
  const pickerGroups = useMemo(
    () => buildModelPickerGroups(targets, modelCatalog),
    [targets, modelCatalog],
  )
  const availableCommands = useMemo(
    () => COMMANDS.filter((command) => commandAvailableForTargets(command.name, targets)),
    [targets],
  )
  const currentTargetKey = target ? targetKeyOf(target) : null
  const targetPickerGroup = useMemo(
    () => pickerGroupForTarget(pickerGroups, currentTargetKey),
    [pickerGroups, currentTargetKey],
  )
  const defaultPickerGroupId = targetPickerGroup?.id ?? pickerGroups[0]?.id ?? ''
  const effectiveActiveGroupId = pickerGroups.some((group) => group.id === activeGroupId)
    ? activeGroupId
    : defaultPickerGroupId
  const activePickerGroup =
    pickerGroups.find((group) => group.id === effectiveActiveGroupId) ?? pickerGroups[0] ?? null
  const pickerFilteredGroups = useMemo(
    () => filterPickerGroups(pickerGroups, recipientQuery),
    [pickerGroups, recipientQuery],
  )
  const pickerVisibleGroups = useMemo(
    () =>
      recipientQuery.trim()
        ? pickerFilteredGroups
        : activePickerGroup
          ? [activePickerGroup]
          : [],
    [recipientQuery, pickerFilteredGroups, activePickerGroup],
  )
  const pickerVisibleEntries = useMemo(
    () =>
      pickerVisibleGroups.flatMap((group) =>
        group.entries.map((entry) => ({ group, entry })),
      ),
    [pickerVisibleGroups],
  )
  const activePickerEntryIndex =
    pickerVisibleEntries.length > 0
      ? Math.min(Math.max(0, pickerActiveIndex), pickerVisibleEntries.length - 1)
      : -1
  const reasoningSource = selectedModel?.reasoningOptions ?? target?.reasoningOptions
  const reasoningAdjustable =
    Array.isArray(reasoningSource) && reasoningSource.some((effort) => effort !== 'auto')
  const reasoningChoices = useMemo(
    () =>
      reasoningAdjustable && reasoningSource
        ? sortReasoningChoices(['auto', ...reasoningSource])
        : [],
    [reasoningAdjustable, reasoningSource],
  )
  const reasoningFixed =
    Boolean(target) &&
    target?.kind !== 'team' &&
    Array.isArray(reasoningSource) &&
    !reasoningAdjustable
  const currentReasoning: DraftState['reasoningEffort'] = reasoningChoices.includes(
    draft.reasoningEffort,
  )
    ? draft.reasoningEffort
    : 'auto'
  const filterProject = projectFilter
    ? projects.find((project) => project.code === projectFilter) ?? null
    : null
  const filterInOperation = Boolean(
    filterProject && displayProjects.some((project) => project.id === filterProject.id),
  )
  const suggestedProject = filterProject && !filterInOperation ? filterProject : null
  const projectLabel = displayProjects.map((project) => project.code || project.name).join(' + ')
    || '未选择项目'
  const ProjectIcon = displayProjects.length >= 2 ? GitFork : FolderGit2
  const targetName = target
    ? isDirectGoTarget
      ? openCodeGoDisplayName(target, modelCatalog)
      : target.name
    : targetUnavailable
      ? targetResolution.requestedLabel ?? '原目标不可用'
      : '选择对象'

  const currentMode: InputMode =
    effectiveRoute === 'task'
      ? effectiveDraftIntent === 'inspect'
        ? 'inspect'
        : effectiveDraftIntent === 'plan'
          ? 'plan'
          : 'auto'
      : effectiveDraftIntent === 'plan'
        ? 'plan'
        : 'ask'
  const planInConversation = effectiveRoute === 'reply'
  const modeLabel = currentMode === 'plan' && planInConversation ? '对话计划' : MODE_META[currentMode].label
  const showMode =
    Boolean(target) &&
    !readOnly &&
    (effectiveRoute === 'task' ||
      (taskCapable && (draftProjectIds.length > 0 || (!isDraft && memberProjects.length > 0))) ||
      currentMode !== 'ask')
  const modeOptions = INPUT_MODES.filter((mode) => {
    if (mode === 'ask') return replyCapable
    if (mode === 'plan') return replyCapable || taskCapable
    return taskCapable
  })

  const suggestType = suggest?.type ?? null
  const suggestQuery = suggest?.query ?? ''

  const options = useMemo<SuggestOption[]>(() => {
    if (!suggestType) return EMPTY_OPTIONS
    const query = suggestQuery.trim().toLowerCase()
    if (suggestType === 'slash') {
      const commandOptions: SuggestOption[] = availableCommands
        .filter(
          (command) =>
            !query ||
            command.name.slice(1).includes(query) ||
            command.label.toLowerCase().includes(query) ||
            command.keywords.toLowerCase().includes(query),
        )
        .map((command) => ({
        key: `cmd:${command.name}`,
        group: '命令',
        kind: 'command' as const,
        label: command.name,
        hint: `${command.label} · ${command.detail}`,
        insert: '',
        command: command.name,
        icon: command.icon,
      }))
      const skillOptions: SuggestOption[] = skillsEnabled
        ? enabledAvailableSkills(skills, query).map((skill) => ({
            key: `skill:${skill.id}`,
            group: '技能',
            kind: 'skill' as const,
            label: `/${skill.key}`,
            hint: [skill.name, skill.description].filter(Boolean).join(' · '),
            insert: '',
            skill,
            icon: Sparkles,
          }))
        : []
      return [...commandOptions, ...skillOptions]
    }
    const projectOptions: SuggestOption[] = projects
      .filter((project) =>
        !query
          ? true
          : [project.name, project.code, project.nameEn, project.branch]
              .join(' ')
              .toLowerCase()
              .includes(query),
      )
      .slice(0, query ? 8 : 6)
      .map((project) => ({
        key: `project:${project.id}`,
        group: '项目',
        kind: 'mention' as const,
        label: project.name,
        hint: [project.code, project.branch].filter(Boolean).join(' · '),
        insert: `@${project.code || project.name} `,
        projectId: project.id,
        icon: FolderGit2,
      }))
    const fileOptions: SuggestOption[] = []
    if (query) {
      for (const project of referenceProjects) {
        const hits = referenceResults[project.id] ?? []
        const hitProjectLabel = project.code || project.name || ''
        for (const hit of hits) {
          const token = buildFileReferenceToken(project, hit)
          if (!token) continue
          fileOptions.push({
            key: `ref:${project.id}:${hit.kind}:${hit.path}`,
            group: `${hit.kind === 'directory' ? '目录' : '文件'} · ${hitProjectLabel}`,
            kind: hit.kind === 'directory' ? 'directory' : 'file',
            label: token,
            hint:
              hit.kind === 'directory'
                ? `目录 · ${hit.path}`
                : [formatBytes(hit.size), hit.path].filter(Boolean).join(' · '),
            insert: referenceInsertText(token),
            projectId: project.id,
            icon: hit.kind === 'directory' ? Folder : FileText,
          })
        }
      }
    }
    const targetOptions: SuggestOption[] = targets
      .filter((entry) =>
        !query
          ? true
          : [entry.name, TARGET_KIND_LABEL[entry.kind], entry.harness ?? '', entry.bio]
              .join(' ')
              .toLowerCase()
              .includes(query),
      )
      .slice(0, query ? 8 : 5)
      .map((entry) => ({
        key: `target:${targetKeyOf(entry)}`,
        group: '对象',
        kind: 'mention' as const,
        label: entry.name,
        hint: [TARGET_KIND_LABEL[entry.kind], entry.harness].filter(Boolean).join(' · '),
        insert: `@${entry.name} `,
        icon: targetMentionIcon(entry.kind),
      }))
    const conversationOptions: SuggestOption[] = conversations
      .filter((item) =>
        !query
          ? true
          : [item.conversation.title, item.conversation.code, item.studio?.lastTargetName ?? '']
              .join(' ')
              .toLowerCase()
              .includes(query),
      )
      .slice(0, query ? 6 : 4)
      .map((item) => {
        const title = item.conversation.title || item.conversation.code || '未命名会话'
        return {
          key: `conv:${item.conversation.id}`,
          group: '最近会话',
          kind: 'mention' as const,
          label: title,
          hint: item.studio?.lastTargetName
            ? `发给 ${item.studio.lastTargetName}`
            : formatShortTime(item.conversation.updatedAt),
          insert: `@${title} `,
          icon: MessageSquare,
        }
      })
    return [...projectOptions, ...fileOptions, ...targetOptions, ...conversationOptions]
  }, [
    suggestType,
    suggestQuery,
    availableCommands,
    projects,
    targets,
    conversations,
    referenceProjects,
    referenceResults,
    skills,
    skillsEnabled,
  ])

  const activeIndex =
    suggest && options.length
      ? Math.min(Math.max(0, suggest.index), options.length - 1)
      : 0
  const activeOption = suggest && options.length ? options[activeIndex] ?? null : null

  const loadSkillTemplate = useCallback(
    async (skill: SkillItem): Promise<string | undefined> => {
      const cached = skillBodiesRef.current[skill.id]
      if (cached !== undefined) return cached
      if (typeof skill.body === 'string' && skill.body) {
        skillBodiesRef.current[skill.id] = skill.body
        return skill.body
      }
      const pendingExisting = skillBodyPromisesRef.current.get(skill.id)
      if (pendingExisting) return pendingExisting
      const pending = getComposerSkillDetail(skill.id, {
        conversationId: isDraft ? null : activeTab,
        projectIds: skillProjectIds,
        targetKey: skillTargetKey || null,
      })
        .then((detail) => {
          const body = typeof detail.body === 'string' ? detail.body : ''
          skillBodiesRef.current[skill.id] = body
          return body as string | undefined
        })
        .catch(() => {
          skillBodiesRef.current[skill.id] = skill.description ?? ''
          return undefined
        })
        .finally(() => {
          skillBodyPromisesRef.current.delete(skill.id)
        })
      skillBodyPromisesRef.current.set(skill.id, pending)
      return pending
    },
    [activeTab, isDraft, skillProjectIds, skillTargetKey],
  )

  const loadSkills = useCallback(async (): Promise<SkillItem[]> => {
    if (!skillsEnabled) {
      skillsRef.current = []
      skillsLoadedRef.current = true
      setSkills([])
      setSkillsLoading(false)
      setSkillsError('')
      return []
    }
    const seq = ++skillsSeqRef.current
    setSkillsLoading(true)
    setSkillsError('')
    try {
      const items = await listComposerSkills({
        conversationId: isDraft ? null : activeTab,
        projectIds: skillProjectIds,
        targetKey: skillTargetKey || null,
      })
      if (seq !== skillsSeqRef.current) return items
      skillsRef.current = items
      skillsLoadedRef.current = true
      setSkills(items)
      setSkillsLoading(false)
      for (const skill of enabledAvailableSkills(items).slice(0, 24)) {
        void loadSkillTemplate(skill)
      }
      return items
    } catch (caught) {
      if (seq === skillsSeqRef.current) {
        skillsLoadedRef.current = false
        setSkillsLoading(false)
        setSkillsError(errorText(caught))
      }
      return []
    }
  }, [
    activeTab,
    isDraft,
    loadSkillTemplate,
    skillProjectIds,
    skillTargetKey,
    skillsEnabled,
  ])

  useEffect(() => {
    skillsLoadedRef.current = false
    skillBodiesRef.current = {}
    skillBodyPromisesRef.current.clear()
    const promise = loadSkills()
    skillsPromiseRef.current = promise
    return () => {
      skillsSeqRef.current += 1
    }
  }, [loadSkills])

  useEffect(() => {
    if (suggestType !== 'mention' || !suggestQuery.trim() || referenceProjects.length === 0) {
      setReferenceResults({})
      setReferenceLoading(false)
      setReferenceError('')
      return
    }
    const controller = new AbortController()
    const errors: string[] = []
    const timer = window.setTimeout(() => {
      setReferenceLoading(true)
      setReferenceError('')
      const projectsToSearch = referenceProjects
      const query = suggestQuery
      void Promise.all(
        projectsToSearch.map(async (project) => {
          const projectQuery = referenceQueryForProject(query, project)
          if (!projectQuery) return [project.id, [] as WorkspaceReferenceHit[]] as const
          try {
            const result = await searchProjectReferenceFiles({
              projectId: project.id,
              query: projectQuery,
              limit: 8,
              signal: controller.signal,
            })
            return [project.id, result.items] as const
          } catch (caught) {
            if (!controller.signal.aborted) errors.push(errorText(caught))
            return [project.id, [] as WorkspaceReferenceHit[]] as const
          }
        }),
      ).then((entries) => {
        if (controller.signal.aborted) return
        setReferenceResults(Object.fromEntries(entries))
        setReferenceLoading(false)
        setReferenceError(errors[0] ?? '')
      })
    }, 160)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [referenceProjects, suggestQuery, suggestType])

  const closeMenu = useCallback(
    (restoreFocus = false) => {
      if (openMenu === 'project' && projectBusy) return
      if (restoreFocus && openMenu) {
        if (openMenu === 'help') {
          window.requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }))
        } else {
          const key = openMenu
          window.requestAnimationFrame(() =>
            popTriggersRef.current[key]?.focus({ preventScroll: true }),
          )
        }
      }
      if (openMenu === 'project') {
        // Closing without applying discards staged selections only.
        setProjectStaged([])
        setProjectError(null)
      }
      setOpenMenu(null)
    },
    [openMenu, projectBusy],
  )

  const focusTextarea = useCallback(() => {
    window.requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }))
  }, [])

  useEffect(() => {
    if (!autoFocus || readOnly) return
    const id = window.requestAnimationFrame(() => {
      textareaRef.current?.focus({ preventScroll: true })
    })
    return () => window.cancelAnimationFrame(id)
  }, [autoFocus, readOnly])

  useEffect(() => {
    if (!openMenu) return
    const focusId = window.requestAnimationFrame(() => {
      const root = popRootsRef.current[openMenu]
      const auto = root?.querySelector<HTMLElement>('[data-pop-autofocus]')
      if (auto) {
        auto.focus({ preventScroll: true })
        if (auto instanceof HTMLInputElement) auto.select()
        return
      }
      const first = root?.querySelector<HTMLElement>(
        '[data-pop-item]:not(:disabled), button:not(:disabled)',
      )
      first?.focus({ preventScroll: true })
    })
    const onPointerDown = (event: PointerEvent) => {
      const node = event.target as Node
      const root = popRootsRef.current[openMenu]
      if (root?.contains(node)) return
      if (popTriggersRef.current[openMenu]?.contains(node)) return
      if (openMenu === 'project') {
        if (projectBusy) return
        setProjectStaged([])
        setProjectError(null)
      }
      setOpenMenu(null)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      closeMenu(true)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      window.cancelAnimationFrame(focusId)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [openMenu, closeMenu, projectBusy])

  useEffect(() => {
    if (!readOnly) return
    setSuggest(null)
    setOpenMenu(null)
  }, [readOnly])

  useEffect(() => {
    if (openMenu !== 'target') return
    pickerActiveIndexRef.current = 0
    setPickerActiveIndex(0)
  }, [openMenu, recipientQuery, effectiveActiveGroupId])

  useEffect(() => {
    if (!suggest || !options.length) return
    const el = document.getElementById(`conv-suggest-opt-${activeIndex}`)
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [suggest, options.length, activeIndex])

  useLayoutEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const minHeight = isDraft ? 72 : 48
    const next = Math.min(Math.max(el.scrollHeight, minHeight), 220)
    el.style.height = `${next}px`
  }, [draft.body, isDraft])

  useLayoutEffect(() => {
    const pos = pendingCaretRef.current
    if (pos == null) return
    pendingCaretRef.current = null
    const el = textareaRef.current
    if (!el || el.disabled) return
    el.focus({ preventScroll: true })
    const clamped = Math.max(0, Math.min(pos, el.value.length))
    try {
      el.setSelectionRange(clamped, clamped)
    } catch {
      // ignore selection failures
    }
  }, [draft.body])

  function syncSuggest(value: string, caret: number) {
    const detected = detectTrigger(value, caret)
    if (!detected) {
      suppressRef.current = null
      setSuggest(null)
      return
    }
    const suppressed = suppressRef.current
    if (
      suppressed &&
      suppressed.type === detected.type &&
      suppressed.start === detected.start &&
      suppressed.query === detected.query
    ) {
      setSuggest(null)
      return
    }
    suppressRef.current = null
    setSuggest((prev) => {
      if (
        prev &&
        prev.type === detected.type &&
        prev.start === detected.start &&
        prev.query === detected.query
      ) {
        return prev.end === detected.end ? prev : { ...prev, end: detected.end }
      }
      return { ...detected, index: 0 }
    })
  }

  const handleChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const value = event.target.value
    const caret = event.target.selectionStart ?? value.length
    pendingCaretRef.current = null
    historyRef.current = { index: -1, draft: '' }
    actions.updateDraft(activeTab, { body: value })
    if (!composingRef.current) syncSuggest(value, caret)
  }

  const handleSelect = () => {
    if (composingRef.current) return
    const el = textareaRef.current
    if (!el) return
    syncSuggest(el.value, el.selectionStart ?? el.value.length)
  }

  const handleBlur = (event: ReactFocusEvent<HTMLTextAreaElement>) => {
    const next = event.relatedTarget as Node | null
    if (next && document.getElementById('conv-suggest-list')?.contains(next)) return
    suppressRef.current = null
    setSuggest(null)
  }

  const openProjectMenu = () => {
    setSuggest(null)
    const storedDraftNow = store.getState().drafts[activeTab]
    const latestDraft = storedDraftNow ?? draft
    const currentProjection = store.getState().projections[activeTab] ?? projection
    const restoredNow =
      !isDraft && !storedDraftNow && currentProjection
        ? restoredConversationTurn(currentProjection)
        : null
    const validProjectIds = new Set(projects.map((project) => project.id))
    const draftIds = Array.from(
      new Set(
        restoredNow?.projectScopeKnown
          ? restoredNow.projectIds
          : latestDraft.projectIds ?? [],
      ),
    ).filter((id) => validProjectIds.has(id))
    const memberIds = !isDraft && currentProjection
      ? currentProjection.members
          .map((member) => member.projectId)
          .filter((id) => validProjectIds.has(id))
      : []
    const scopeKnown = isDraft
      ? true
      : storedDraftNow
        ? storedDraftNow.projectScopeKnown !== false
        : Boolean(restoredNow?.projectScopeKnown)
    const initial = !isDraft
      ? draftIds.length
        ? draftIds
        : scopeKnown
          ? []
          : Array.from(new Set(memberIds))
      : draftIds
    setProjectStaged(Array.from(new Set(initial)))
    setProjectError(null)
    setOpenMenu('project')
  }

  const submit = async (submitOptions: { steer?: boolean } = {}) => {
    const studioState = store.getState()
    const storedLatest = studioState.drafts[activeTab]
    const submitProjection = isDraft ? null : studioState.projections[activeTab] ?? projection
    const submitRestored =
      !isDraft && !storedLatest && submitProjection
        ? restoredConversationTurn(submitProjection)
        : null
    const latestBase = storedLatest ?? draft
    if (studioState.sendingDraft === latestBase) return
    let latest: DraftState = submitRestored
      ? {
          ...latestBase,
          ...(submitRestored.projectScopeKnown
            ? { projectIds: submitRestored.projectIds }
            : {}),
          ...(submitRestored.route ? { route: submitRestored.route } : {}),
          ...(submitRestored.intent ? { intent: submitRestored.intent } : {}),
          ...(submitRestored.targetKey && !latestBase.targetKey
            ? { targetKey: submitRestored.targetKey, modelId: submitRestored.modelId }
            : {}),
        }
      : latestBase
    const body = (latest.body ?? '').trim()
    const submitAttachments = (latest.attachments ?? []) as StudioDraftAttachment[]
    if (readOnly) {
      actions.showToast('当前会话只读', readOnlyReason || undefined, 'warn')
      return
    }
    if (groupSendIssue) {
      textareaRef.current?.focus({ preventScroll: true })
      return
    }
    if (body.length > 40_000) {
      actions.showToast('正文超出长度上限', `当前 ${body.length} 字符，最多 40000 字符；请精简后再发送。`, 'warn')
      textareaRef.current?.focus({ preventScroll: true })
      return
    }
    if (!body && submitAttachments.length === 0) {
      actions.showToast('还没有内容', '先写下要发送的消息。', 'warn')
      textareaRef.current?.focus({ preventScroll: true })
      return
    }
    if (body.split(/\r?\n/).some((line) => /^\s*\/[a-z]/.test(line))) {
      if (!skillsLoadedRef.current) {
        const pending = skillsPromiseRef.current ?? loadSkills()
        try {
          await pending
        } catch {
          // resolveTypedSlashSkills reports the real unsupported/disabled reason.
        }
        const current = store.getState()
        if (current.activeTab !== activeTab || current.drafts[activeTab] !== storedLatest || current.sendingDraft === latestBase) return
      }
      const slashResolution = resolveTypedSlashSkills({
        body,
        skills: skillsRef.current,
        existingBindings: latest.skillBindings ?? [],
        knownCommands: availableCommands.map((command) => command.name),
      })
      if (!slashResolution.ok) {
        actions.showToast(
          slashResolution.code === 'unsupported' ? '不支持的斜杠命令' : '技能不可用',
          slashResolution.message,
          'warn',
        )
        textareaRef.current?.focus({ preventScroll: true })
        return
      }
      if (slashResolution.addedBindings.length > 0) {
        latest = { ...latest, skillBindings: slashResolution.skillBindings }
        actions.updateDraft(activeTab, { skillBindings: slashResolution.skillBindings })
      }
    }
    const sendResolution = resolveTargetSelection({
      targets: studioState.targets,
      catalog: modelCatalog,
      draft: latest,
      projection: isDraft ? null : studioState.projections[activeTab] ?? projection,
      isDraft,
    })
    if (sendResolution.unavailable) {
      actions.showToast('原目标已停用或不可用', sendResolution.unavailableReason, 'warn')
      textareaRef.current?.focus({ preventScroll: true })
      return
    }
    const targetForSend = sendResolution.target
    if (!targetForSend) {
      actions.showToast('没有可用目标', '请先在设置中配置模型或对象。', 'warn')
      return
    }
    const routeForSend = groupRoom ? 'reply' : effectiveRouteFor(targetForSend, latest.route)
    const sendAvailability = targetAvailabilityInfo(targetForSend)
    if (routeForSend === 'task' && sendAvailability.unavailable) {
      actions.showToast(
        '工程任务不可用',
        `${sendAvailability.label}：原草稿与工程任务意图已保留，已阻止发送；请先点击“切换为普通回复”。`,
        'warn',
      )
      textareaRef.current?.focus({ preventScroll: true })
      return
    }
    const activeTaskId = activeAttemptIdOf(submitProjection)
    if (submitOptions.steer) {
      if (
        routeForSend !== 'task' ||
        !isTargetTaskCapable(targetForSend) ||
        !activeTaskId
      ) {
        actions.showToast(
          '不支持插话',
          routeForSend !== 'task'
            ? 'Ctrl/Cmd+Enter 插话仅用于工程任务路线；普通回复请直接 Enter 发送。未发送。'
            : '当前没有正在执行的工程任务尝试，无法 steer；未发送。',
          'warn',
        )
        textareaRef.current?.focus({ preventScroll: true })
        return
      }
    }
    if (!isDraft) {
      const sendProjection = studioState.projections[activeTab] ?? projection
      if (sendProjection) {
        const memberIds = new Set(sendProjection.members.map((member) => member.projectId))
        const missing = Array.from(new Set(latest.projectIds ?? [])).filter(
          (id) => id && !memberIds.has(id),
        )
        if (missing.length) {
          actions.showToast(
            '项目尚未加入会话',
            '请先在“项目范围”中点击“应用范围”，将所选项目明确加入当前会话后再发送。',
            'warn',
          )
          setSuggest(null)
          openProjectMenu()
          return
        }
      }
    }
    if (routeForSend === 'task' && (latest.projectIds ?? []).length === 0) {
      actions.showToast('工程任务需要项目', '请先选择至少一个项目，或切换为普通回复。', 'warn')
      setSuggest(null)
      openProjectMenu()
      return
    }
    const modelsForSend =
      targetForSend.kind !== 'team' ? targetForSend.models ?? [] : []
    const modelForSend =
      modelsForSend.find((model) => model.id === latest.modelId) ??
      modelsForSend.find((model) => model.id === targetForSend.defaultModelId) ??
      modelsForSend[0] ??
      null
    const submitTargetSource = describeTargetSource(
      targetForSend,
      modelCatalog,
      modelForSend?.id ?? null,
      routeForSend,
    )
    const submitImageSupport = imageSupportForModel({
      isOpenCodeGo: submitTargetSource.isOpenCodeGo,
      modelMimeTypes: modelForSend?.mimeTypes ?? [],
      modelMaxBytes: modelForSend?.maxBytes ?? 0,
      visionEnabled: capabilities?.features?.visionInput !== false,
      modelName: modelForSend?.name ?? targetForSend.name,
    })
    const attachmentCheck = validateAttachmentSend({
      body,
      attachments: submitAttachments,
      imageSupport: submitImageSupport,
      route: routeForSend,
    })
    if (!attachmentCheck.hasContent) {
      actions.showToast(attachmentCheck.reason || '还没有内容', undefined, 'warn')
      textareaRef.current?.focus({ preventScroll: true })
      return
    }
    if (!attachmentCheck.ok) {
      const message = attachmentCheck.reason || '附件不能随当前模型发送。'
      actions.showToast(
        attachmentCheck.hasImages ? '图片附件无法发送' : '附件无法发送',
        message,
        'warn',
      )
      textareaRef.current?.focus({ preventScroll: true })
      return
    }
    const overrides: Partial<DraftState> = {}
    if (isDraft && firstPermission) overrides.initialPermission = latest.initialPermission ?? firstPermission
    const sendTargetKey = targetKeyOf(targetForSend)
    if (latest.targetKey !== sendTargetKey) overrides.targetKey = sendTargetKey
    if (routeForSend !== latest.route) overrides.route = routeForSend
    const desiredIntent: DraftState['intent'] =
      routeForSend === 'reply'
        ? latest.intent === 'plan'
          ? 'plan'
          : 'ask'
        : ['auto', 'inspect', 'plan'].includes(latest.intent)
          ? latest.intent
          : 'auto'
    if (desiredIntent !== latest.intent) overrides.intent = desiredIntent
    if (targetForSend.kind === 'team') {
      if (latest.modelId !== null) overrides.modelId = null
    } else if (modelForSend && modelForSend.id !== latest.modelId) {
      overrides.modelId = modelForSend.id
    }
    const latestActiveGen = submitProjection?.studio?.activeGeneration
    const latestGen = submitProjection?.studio?.latestGeneration
    const activeReplyGenId =
      latestActiveGen?.id ??
      (latestGen && ['queued', 'streaming', 'stopping'].includes(latestGen.state)
        ? latestGen.id
        : null)
    const pendingFollowUps =
      !isDraft &&
      routeForSend === 'reply' &&
      followUp.queue.items.length > 0 &&
      !followUp.queue.paused
    const queueMode =
      !submitOptions.steer &&
      !isDraft &&
      routeForSend === 'reply' &&
      (Boolean(activeReplyGenId) || studioState.sending || pendingFollowUps)
    historyRef.current = { index: -1, draft: '' }
    if (queueMode) {
      if (submitAttachments.length > 0) {
        const notReady = submitAttachments.some(
          (attachment) =>
            !(
              (attachment.state === 'uploaded' || attachment.state === 'ready') &&
              attachment.serverId &&
              attachment.uploadConversationId === activeTab
            ),
        )
        if (notReady) {
          actions.showToast(
            '附件尚未上传完成',
            '请等待附件上传完成或移除上传失败的附件后再加入排队。',
            'warn',
          )
          return
        }
      }
      const queuedAttachments = submitAttachments.map((attachment) => ({ ...attachment }))
      followUp.enqueue(
        {
          body,
          targetKey: sendTargetKey,
          modelId:
            overrides.modelId !== undefined
              ? overrides.modelId
              : latest.modelId ?? targetForSend.defaultModelId ?? null,
          reasoningEffort: latest.reasoningEffort ?? 'auto',
          intent: desiredIntent,
          projectIds: latest.projectIds ?? [],
          contextMode: latest.contextMode ?? 'thread',
          attachments: queuedAttachments,
          skillBindings: filterActiveSkillBindings(latest.skillBindings, body),
        },
        activeReplyGenId,
      )
      for (const attachment of submitAttachments) forgetDraftAttachment(attachment.id)
      actions.updateDraft(activeTab, { body: '', attachments: [], skillBindings: [] })
      suppressRef.current = null
      setSuggest(null)
      setAttachmentError('')
      window.requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }))
      return
    }
    if (!submitOptions.steer && studioState.sending && isDraft) return
    suppressRef.current = null
    setSuggest(null)
    setOpenMenu(null)
    setAttachmentError('')
    if (submitOptions.steer && activeTaskId) {
      await actions.send(activeTab, body, {
        ...overrides,
        route: 'task',
        timing: 'steer',
        targetAttemptId: activeTaskId,
      })
    } else {
      await actions.send(activeTab, body, Object.keys(overrides).length ? overrides : undefined)
    }
  }

  const acceptOption = (option: SuggestOption) => {
    if (!suggest) return
    historyRef.current = { index: -1, draft: '' }
    const latest = store.getState().drafts[activeTab] ?? draft
    const el = textareaRef.current
    const value = el?.value ?? latest.body
    const triggerStart = suggest.start
    const triggerEnd = suggest.end
    const start = Math.max(0, Math.min(triggerStart, value.length))
    const end = Math.max(start, Math.min(triggerEnd, value.length))
    const before = value.slice(0, start)
    const after = value.slice(end)
    const triggerText = value.slice(start, end)
    suppressRef.current = null
    setSuggest(null)

    const applyBody = (insert = '', patch: Partial<DraftState> = {}) => {
      const nextBody = before + insert + after
      pendingCaretRef.current = before.length + insert.length
      actions.updateDraft(activeTab, { body: nextBody, ...patch })
    }

    if (option.kind === 'skill' && option.skill) {
      const skill = option.skill
      const applySkill = (template: string | undefined) => {
        const latestNow = store.getState().drafts[activeTab] ?? draft
        const currentEl = textareaRef.current
        const currentValue = currentEl?.value ?? latestNow.body
        const sameTrigger =
          currentValue.slice(start, end) === triggerText && currentValue.length >= start
        const planned = planSkillInsertion({
          body: currentValue,
          skill,
          template: template ?? skill.body ?? '',
          existingBindings: latestNow.skillBindings ?? [],
          ...(sameTrigger ? { start, end } : {}),
        })
        if (!planned.ok) {
          actions.showToast('无法使用技能', planned.message, 'warn')
          return
        }
        pendingCaretRef.current = sameTrigger
          ? start + planned.command.length
          : planned.body.length
        actions.updateDraft(activeTab, {
          body: planned.body,
          skillBindings: planned.skillBindings,
        })
      }
      const cached = skillBodiesRef.current[skill.id]
      if (cached !== undefined) {
        applySkill(cached)
      } else {
        void loadSkillTemplate(skill).then((template) => applySkill(template))
      }
      return
    }

    if (option.kind === 'file' || option.kind === 'directory') {
      applyBody(option.insert)
      return
    }

    if (option.kind === 'mention') {
      const patch: Partial<DraftState> = {}
      if (option.projectId && !(latest.projectIds ?? []).includes(option.projectId)) {
        const currentProjection = !isDraft
          ? (store.getState().projections[activeTab] ?? projection)
          : null
        // Mentions never silently extend conversation authorization: for an
        // existing conversation only already-linked projects join the turn scope.
        if (
          isDraft ||
          !currentProjection ||
          currentProjection.members.some((member) => member.projectId === option.projectId)
        ) {
          patch.projectIds = [...(latest.projectIds ?? []), option.projectId]
        }
      }
      applyBody(option.insert, patch)
      return
    }

    switch (option.command) {
      case '/new': {
        applyBody('')
        actions.newDraft()
        window.setTimeout(() => {
          const next = document.getElementById('message') as HTMLTextAreaElement | null
          next?.focus({ preventScroll: true })
        }, 0)
        break
      }
      case '/clear': {
        clearDraftWithUndo(store, activeTab, before + after)
        setAttachmentError('')
        break
      }
      case '/help': {
        applyBody('')
        setOpenMenu('help')
        break
      }
      case '/context': {
        const next =
          CONTEXT_CYCLE[(CONTEXT_CYCLE.indexOf(latest.contextMode) + 1) % CONTEXT_CYCLE.length] ??
          'thread'
        applyBody('', { contextMode: next })
        actions.showToast(
          `上下文：${CONTEXT_LABEL[next] ?? next}`,
          CONTEXT_HINT[next] ?? undefined,
          'info',
        )
        break
      }
      case '/agent':
      case '/bot':
      case '/team': {
        applyBody('')
        setRecipientQuery(option.command === '/agent' ? 'Agent' : option.command === '/bot' ? 'Bot' : '协作')
        setActiveGroupId(defaultPickerGroupId)
        setPickerActiveIndex(0)
        setOpenMenu('target')
        break
      }
      case '/model': {
        applyBody('')
        if (pickerGroups.length > 0) {
          setRecipientQuery('')
          setActiveGroupId(defaultPickerGroupId)
          setPickerActiveIndex(0)
          setOpenMenu('target')
        } else {
          actions.showToast('没有可选模型', '请先在设置中配置模型。', 'warn')
        }
        break
      }
      case '/project': {
        applyBody('')
        setOpenMenu('project')
        break
      }
      case '/plan': {
        applyBody('', { intent: 'plan' })
        break
      }
      case '/review': {
        applyBody('')
        actions.setConversationView('review', activeTab)
        break
      }
      case '/test': {
        applyBody('请补充并运行相关测试，并报告通过/失败结果。\n')
        break
      }
      case '/trace': {
        applyBody('请追踪这个问题的调用链路与日志，并给出证据：\n')
        break
      }
      case '/run': {
        applyBody('')
        actions.setBenchTab('terminal')
        actions.showToast('已打开工作台终端', '在终端中确认后再执行命令。', 'info')
        break
      }
      case '/tools': {
        applyBody('')
        actions.setBenchTab('terminal')
        actions.showToast('已打开工作台终端', '可在此试用允许的工具与命令。', 'info')
        break
      }
      case '/orchestrate': {
        applyBody('')
        actions.openPage('orchestration')
        break
      }
      case '/skills':
      case '/mcp': {
        applyBody('')
        actions.openPage('library')
        break
      }
      default:
        applyBody('')
    }
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (
      event.nativeEvent.isComposing ||
      composingRef.current ||
      event.keyCode === 229
    ) {
      return
    }
    if (event.key === 'Enter' && !event.shiftKey && (event.repeat || Date.now() - compositionEndAtRef.current < 60)) {
      event.preventDefault()
      return
    }

    if (suggest) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        if (options.length) {
          const delta = event.key === 'ArrowDown' ? 1 : -1
          const next = (activeIndex + delta + options.length) % options.length
          setSuggest((prev) => (prev ? { ...prev, index: next } : prev))
        }
        return
      }
      const plainKey = !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey
      if (plainKey && (event.key === 'Tab' || event.key === 'Enter')) {
        if (activeOption) {
          event.preventDefault()
          acceptOption(activeOption)
          return
        }
        if (event.key === 'Enter') event.preventDefault()
        suppressRef.current = { type: suggest.type, start: suggest.start, query: suggest.query }
        setSuggest(null)
        return
      } else if (event.key === 'Escape') {
        event.preventDefault()
        suppressRef.current = { type: suggest.type, start: suggest.start, query: suggest.query }
        setSuggest(null)
        return
      }
    }

    if (
      (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
      !suggest &&
      !event.shiftKey &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      const el = textareaRef.current
      const currentValue = el?.value ?? draft.body
      const entries = promptHistoryEntries(isDraft ? null : projection?.items)
      const step = stepPromptHistory({
        entries,
        cursor: historyRef.current,
        currentValue,
        direction: event.key === 'ArrowUp' ? 'older' : 'newer',
      })
      if (step.moved) {
        event.preventDefault()
        historyRef.current = step.cursor
        pendingCaretRef.current = step.body.length
        actions.updateDraft(activeTab, { body: step.body })
        return
      }
      if (event.key === 'ArrowUp' && !currentValue) {
        const recalled = lastUserMessageOf(isDraft ? null : projection)
        if (recalled) {
          event.preventDefault()
          pendingCaretRef.current = recalled.length
          actions.updateDraft(activeTab, { body: recalled })
          return
        }
      }
    }

    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey) {
      event.preventDefault()
      void submit({ steer: true })
      return
    }

    if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault()
      void submit()
    }
  }

  const handleCompositionStart = () => {
    composingRef.current = true
  }

  const handleCompositionEnd = () => {
    composingRef.current = false
    compositionEndAtRef.current = Date.now()
    window.requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el || document.activeElement !== el) return
      syncSuggest(el.value, el.selectionStart ?? el.value.length)
    })
  }

  const insertToken = (token: '@' | '/') => {
    if (readOnly) return
    historyRef.current = { index: -1, draft: '' }
    const latest = store.getState().drafts[activeTab] ?? draft
    const el = textareaRef.current
    const value = el?.value ?? latest.body
    const start = el?.selectionStart ?? value.length
    const end = el?.selectionEnd ?? value.length
    const prefix = start > 0 && !/\s/.test(value.slice(start - 1, start)) ? ' ' : ''
    const insert = `${prefix}${token}`
    const nextValue = value.slice(0, start) + insert + value.slice(end)
    const caret = start + insert.length
    pendingCaretRef.current = caret
    suppressRef.current = null
    actions.updateDraft(activeTab, { body: nextValue })
    setOpenMenu(null)
    setSuggest({
      type: token === '@' ? 'mention' : 'slash',
      query: '',
      start: start + prefix.length,
      end: caret,
      index: 0,
    })
  }

  const uploadAttachmentInConversation = async (
    conversationId: string,
    attachment: StudioDraftAttachment,
  ) => {
    try {
      await uploadDraftAttachments({
        conversationId,
        attachments: [attachment],
        onProgress: ([next]) => {
          const latest = store.getState().drafts[activeTab]?.attachments
          if (!next || !latest?.some((item) => item.id === next.id)) return
          actions.updateDraft(activeTab, {
            attachments: latest.map((item) => item.id === next.id ? next : item),
          })
        },
      })
    } catch {
      // The uploader already published the failure on this file's chip.
    }
  }

  const addAttachmentFiles = (files: File[]) => {
    if (readOnly || files.length === 0) return
    const current = store.getState().drafts[activeTab] ?? draft
    const result = selectAttachmentFiles({
      files,
      existing: (current.attachments ?? []) as StudioDraftAttachment[],
      textOnly: targetSource.isOpenCodeGo,
      maxCount: capabilities?.limits?.attachments ?? MAX_ATTACHMENT_COUNT,
      imagePolicy: {
        allowed: imageSupport.allowed,
        mimes: imageSupport.mimes,
        maxBytes: imageSupport.maxBytes,
        reason: imageSupport.reason,
      },
    })
    if (result.acceptedCount > 0) {
      actions.updateDraft(activeTab, { attachments: result.attachments })
      if (!isDraft) {
        for (const attachment of result.attachments.slice(-result.acceptedCount)) {
          void uploadAttachmentInConversation(activeTab, attachment)
        }
      }
    }
    if (result.issues.length) {
      const detail = result.issues.map((issue) => `${issue.name}：${issue.reason}`).join('；')
      setAttachmentError(detail)
    } else {
      setAttachmentError('')
    }
    window.requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }))
  }

  const handleFiles = (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget
    const list = input.files
    if (!list || !list.length) return
    addAttachmentFiles(Array.from(list))
    input.value = ''
  }

  const handlePaste = (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
    if (readOnly) return
    const files = filesFromClipboard(event.clipboardData)
    if (!files.length) return
    event.preventDefault()
    addAttachmentFiles(files)
  }

  const handleDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
    if (readOnly) return
    const types = Array.from(event.dataTransfer?.types ?? [])
    if (!types.includes('Files')) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
    if (!dragActive) setDragActive(true)
  }

  const handleDragLeave = (event: ReactDragEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null
    if (next && event.currentTarget.contains(next)) return
    setDragActive(false)
  }

  const handleDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDragActive(false)
    if (readOnly) return
    const files = Array.from(event.dataTransfer?.files ?? []).map((file, index) =>
      fileFromDrop(file, index),
    )
    if (files.length) addAttachmentFiles(files)
  }

  const removeAttachment = (id: string) => {
    const current = store.getState().drafts[activeTab] ?? draft
    const next = (current.attachments ?? []).filter((attachment) => attachment.id !== id)
    forgetDraftAttachment(id)
    actions.updateDraft(activeTab, { attachments: next })
    setAttachmentError('')
  }

  const openPendingImageViewer = useCallback((attachment: StudioDraftAttachment) => {
    setImageViewer({
      key: `pending:${attachment.id}`,
      filename: attachment.name,
      localPreviewId: attachment.id,
      attachmentId: attachment.serverId ?? null,
    })
  }, [])

  const closeImageViewer = useCallback(() => setImageViewer(null), [])

  const addAnnotatedImageToDraft = useCallback(
    (commit: ImageAnnotationCommit) => {
      const added = actions.addDraftFiles(activeTab, [commit.file], {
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
    [actions, activeTab],
  )

  const removeSkillPill = (bindingId: string) => {
    const current = store.getState().drafts[activeTab] ?? draft
    const next = removeSkillBinding(current.skillBindings, bindingId, current.body)
    pendingCaretRef.current = next.body.length
    actions.updateDraft(activeTab, {
      body: next.body,
      skillBindings: next.skillBindings as DraftSkillBindingLike[],
    })
  }

  const toggleMenu = (key: MenuKey) => {
    setSuggest(null)
    if (key === 'target') {
      setRecipientQuery('')
      setActiveGroupId(defaultPickerGroupId)
      pickerActiveIndexRef.current = 0
      setPickerActiveIndex(0)
    }
    if (key === 'project') {
      if (openMenu === 'project') {
        if (!projectBusy) closeMenu(false)
        return
      }
      openProjectMenu()
      return
    }
    setOpenMenu((current) => (current === key ? null : key))
  }

  const selectTarget = (nextTarget: StudioTarget) => {
    actions.updateDraft(activeTab, patchForTargetSelection(nextTarget, draft))
    setOpenMenu(null)
    focusTextarea()
  }

  const selectTargetWithModel = (nextTarget: StudioTarget, modelId: string) => {
    const sameTarget = Boolean(target && targetKeyOf(target) === targetKeyOf(nextTarget))
    const nextModel = nextTarget.models?.find((model) => model.id === modelId) ?? null
    const nextOptions = nextModel?.reasoningOptions ?? nextTarget.reasoningOptions ?? []
    const keepReasoning =
      sameTarget &&
      (draft.reasoningEffort === 'auto' || nextOptions.includes(draft.reasoningEffort))
    const patch = patchForTargetSelection(nextTarget, draft)
    actions.updateDraft(activeTab, {
      ...patch,
      modelId: nextModel?.id ?? patch.modelId ?? null,
      reasoningEffort: keepReasoning ? draft.reasoningEffort : 'auto',
    })
    setOpenMenu(null)
    focusTextarea()
  }

  const selectPickerEntry = (entry: PickerEntry) => {
    if (entry.model && entry.target.kind !== 'model' && entry.target.kind !== 'team') {
      selectTargetWithModel(entry.target, entry.model.id)
      return
    }
    selectTarget(entry.target)
  }

  const selectOpenCodeGo = () => {
    // One-click switch only: never sends the draft. updateDraft records the
    // explicit target pick, which is also remembered for new empty sessions.
    if (!openCodeGoTarget) return
    selectTarget(openCodeGoTarget)
  }

  const selectReasoning = (effort: DraftState['reasoningEffort']) => {
    actions.updateDraft(activeTab, { reasoningEffort: effort })
    // Effort lives inside the model picker; keep the picker open so the user
    // can keep adjusting the model or close it explicitly.
  }

  const switchPickerGroup = (groupId: string, focusSearch = false) => {
    setActiveGroupId(groupId)
    setRecipientQuery('')
    pickerActiveIndexRef.current = 0
    setPickerActiveIndex(0)
    if (focusSearch) {
      window.requestAnimationFrame(() => {
        popRootsRef.current.target
          ?.querySelector<HTMLInputElement>('input[type="search"]')
          ?.focus({ preventScroll: true })
      })
    }
  }

  const selectSessionPermission = async (mode: StudioSessionPermissionMode) => {
    if (permissionBusy || readOnly) return
    if (isDraft) {
      actions.updateDraft(activeTab, { initialPermission: mode })
      setOpenMenu(null)
      focusTextarea()
      return
    }
    if (mode === permissionState?.mode) {
      setOpenMenu(null)
      focusTextarea()
      return
    }
    setPermissionBusy(true)
    try {
      const ok = await actions.setSessionPermission(mode)
      if (ok && store.getState().activeTab === activeTab) {
        setOpenMenu(null)
        focusTextarea()
      }
    } finally {
      setPermissionBusy(false)
    }
  }

  const selectMode = (mode: InputMode) => {
    if (routeTaskBlocked) {
      actions.showToast(
        '工程任务不可用',
        `${targetAvailability.label}：原草稿与任务意图已保留，请先点击“切换为普通回复”再选择输入方式。`,
        'warn',
      )
      return
    }
    if (mode === 'ask') {
      if (!replyCapable) return
      actions.updateDraft(activeTab, { route: 'reply', intent: 'ask' })
    } else if (mode === 'auto' || mode === 'inspect') {
      if (!taskCapable) return
      if (targetTaskBlocked) {
        actions.showToast(
          '工程任务不可用',
          `${targetAvailability.label}：请先在下方切换为普通回复，或安装并重新探测引擎。`,
          'warn',
        )
        return
      }
      actions.updateDraft(activeTab, { route: 'task', intent: mode })
    } else {
      const keepTask =
        taskCapable && !targetTaskBlocked && draft.route === 'task' && draftProjectIds.length > 0
      actions.updateDraft(activeTab, {
        ...(keepTask ? { route: 'task' as const } : replyCapable ? { route: 'reply' as const } : {}),
        intent: 'plan',
      })
    }
    setOpenMenu(null)
    focusTextarea()
  }

  const switchTaskDraftToReply = () => {
    if (!routeTaskBlocked) return
    const latest = store.getState().drafts[activeTab] ?? draft
    actions.updateDraft(activeTab, {
      route: 'reply',
      intent: latest.intent === 'plan' ? 'plan' : 'ask',
    })
    setOpenMenu(null)
    focusTextarea()
  }

  const toggleProject = (projectId: string) => {
    if (projectBusy) return
    setProjectError(null)
    setProjectStaged((prev) =>
      prev.includes(projectId)
        ? prev.filter((id) => id !== projectId)
        : [...prev, projectId],
    )
  }

  const clearProjects = () => {
    if (projectBusy) return
    setProjectError(null)
    setProjectStaged([])
  }

  const addProject = () => {
    setSuggest(null)
    setOpenMenu(null)
    setAddingProject(true)
  }

  const onRegistered = (id: string) => {
    if (store.getState().activeTab !== activeTab) return
    const projectIds = Array.from(new Set([...stagedProjectIds, id]))
    if (isDraft) {
      actions.updateDraft(activeTab, { projectIds, projectScopeKnown: true })
      setProjectStaged([])
      focusTextarea()
    } else {
      setProjectStaged(projectIds)
      setProjectError(null)
      setOpenMenu('project')
    }
  }

  const selectAllProjects = () => {
    if (projectBusy) return
    setProjectError(null)
    setProjectStaged(projects.map((project) => project.id))
  }

  const applyProjectScope = async () => {
    if (projectBusy) return
    setProjectError(null)
    const selected = stagedProjectIds
    const currentProjection = store.getState().projections[activeTab] ?? projection
    if (!isDraft && currentProjection) {
      const memberIds = new Set(currentProjection.members.map((member) => member.projectId))
      const toAttach = selected.filter((projectId) => !memberIds.has(projectId))
      if (toAttach.length) {
        setProjectBusy(true)
        try {
          const result = await store.attachProjectsChecked(
            toAttach,
            '用户在会话中明确选择加入项目',
            activeTab,
          )
          if (!result.ok) {
            // Keep staged selection and the untouched draft body so the user
            // can retry without losing any text or authorization context.
            setProjectError(result.message || '加入项目失败，草稿已保留，请重试。')
            return
          }
        } finally {
          setProjectBusy(false)
        }
      }
    }
    actions.updateDraft(activeTab, { projectIds: selected })
    setOpenMenu(null)
    setProjectStaged([])
    setProjectError(null)
    focusTextarea()
  }

  const useFilterAsOperationProject = async () => {
    if (!suggestedProject || projectBusy || readOnly) return
    setProjectError(null)
    if (isDraft) {
      actions.updateDraft(activeTab, {
        projectIds: [suggestedProject.id],
        projectScopeKnown: true,
      })
      focusTextarea()
      return
    }
    if (!existingMemberIds.has(suggestedProject.id)) {
      setProjectBusy(true)
      try {
        const result = await store.attachProjectsChecked(
          [suggestedProject.id],
          '用户将筛选项目设为当前操作项目',
          activeTab,
        )
        if (!result.ok) {
          const message = result.message || '加入项目失败，草稿已保留，请重试。'
          setProjectError(message)
          actions.showToast('设为操作项目失败', message, 'error')
          return
        }
      } finally {
        setProjectBusy(false)
      }
    }
    actions.updateDraft(activeTab, {
      projectIds: [suggestedProject.id],
      projectScopeKnown: true,
    })
    focusTextarea()
  }

  const openProjectTools = () => {
    if (readOnly) return
    actions.setBenchTab('terminal')
  }

  const openRecipient = useCallback(
    (kind: StudioTargetKind, initialQuery?: string) => {
      setSuggest(null)
      setRecipientQuery(initialQuery ?? TARGET_KIND_QUERY[kind] ?? '')
      setActiveGroupId(defaultPickerGroupId)
      pickerActiveIndexRef.current = 0
      setPickerActiveIndex(0)
      setOpenMenu('target')
    },
    [defaultPickerGroupId],
  )

  useImperativeHandle(ref, () => ({
    openRecipient,
    setMode: selectMode,
    prefill: (text: string) => {
      const current = (store.getState().drafts[activeTab] ?? draft).body ?? ''
      const nextBody = current.trim()
        ? `${current.replace(/\s+$/, '')}\n${text}`
        : text
      pendingCaretRef.current = nextBody.length
      actions.updateDraft(activeTab, { body: nextBody })
    },
    focus: () => textareaRef.current?.focus({ preventScroll: true }),
  }))

  const handleRecipientSearchKey = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return
    if (
      event.key === 'ArrowDown' ||
      event.key === 'ArrowUp' ||
      event.key === 'Home' ||
      event.key === 'End'
    ) {
      if (!pickerVisibleEntries.length) return
      event.preventDefault()
      event.stopPropagation()
      const current = Math.max(
        0,
        Math.min(pickerActiveIndexRef.current, pickerVisibleEntries.length - 1),
      )
      const next =
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? pickerVisibleEntries.length - 1
            : event.key === 'ArrowDown'
              ? (current + 1) % pickerVisibleEntries.length
              : (current - 1 + pickerVisibleEntries.length) % pickerVisibleEntries.length
      pickerActiveIndexRef.current = next
      setPickerActiveIndex(next)
      window.requestAnimationFrame(() => {
        popRootsRef.current.target
          ?.querySelector<HTMLElement>(`[data-picker-index="${next}"]`)
          ?.scrollIntoView({ block: 'nearest' })
      })
      return
    }
    if (event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey)) {
      event.preventDefault()
      event.stopPropagation()
      const index =
        pickerVisibleEntries.length > 0
          ? Math.max(
              0,
              Math.min(pickerActiveIndexRef.current, pickerVisibleEntries.length - 1),
            )
          : -1
      const item = pickerVisibleEntries[index]
      if (item) selectPickerEntry(item.entry)
    }
  }

  const handlePickerRailKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return
    const root = popRootsRef.current.target
    if (event.key === 'ArrowRight') {
      event.preventDefault()
      event.stopPropagation()
      root?.querySelector<HTMLInputElement>('input[type="search"]')?.focus({ preventScroll: true })
      return
    }
    if (
      event.key !== 'ArrowDown' &&
      event.key !== 'ArrowUp' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return
    }
    const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
    if (!tabs.length) return
    event.preventDefault()
    event.stopPropagation()
    const current = Math.max(0, tabs.indexOf(document.activeElement as HTMLButtonElement))
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? tabs.length - 1
          : event.key === 'ArrowDown'
            ? (current + 1) % tabs.length
            : (current - 1 + tabs.length) % tabs.length
    const nextGroupId = tabs[next]?.getAttribute('data-picker-group')
    if (!nextGroupId) return
    switchPickerGroup(nextGroupId)
    window.requestAnimationFrame(() => {
      const nextTabs = Array.from(
        root?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [],
      )
      nextTabs.find((tab) => tab.getAttribute('data-picker-group') === nextGroupId)?.focus({
        preventScroll: true,
      })
    })
  }

  const needsProjectAttach = !isDraft && unattachedDraftProjectIds.length > 0
  const projectProblem =
    !readOnly &&
    (needsProjectAttach || (effectiveRoute === 'task' && draftProjectIds.length === 0))
  const projectProblemText = needsProjectAttach
    ? '所选项目尚未加入当前会话，请先在“项目范围”中点击“应用范围”将其加入会话后再发送。'
    : !isDraft && projection && projection.members.length > 0
      ? '工程任务需要明确选择本轮项目范围；请点击“项目范围”应用已有成员或加入新项目。'
      : '工程任务需要至少选择一个项目，请点击下方项目范围，或切换为“只读追问”。'
  const insertGroupMention = (profileId: string, name: string, enabled: boolean) => {
    if (readOnly || !enabled) return
    const current = draft.body ?? ''
    const alreadyMentioned = groupMentionIds.includes(profileId)
    if (!alreadyMentioned) {
      const nextBody = `${current}${current && !/\s$/.test(current) ? ' ' : ''}@${name} `
      pendingCaretRef.current = nextBody.length
      actions.updateDraft(activeTab, { body: nextBody })
      return
    }
    const input = textareaRef.current
    if (!input) return
    input.focus({ preventScroll: true })
    try {
      input.setSelectionRange(current.length, current.length)
    } catch {
      // ignore selection failures
    }
  }
  const feedback = lastError
    ? lastError
    : !target && !readOnly && !showTargetOnboarding
      ? '目标不可用，请重新选择对象。'
      : ''
  const feedbackGuide =
    lastError && targetSource.isOpenCodeGo ? openCodeFailureGuide(lastError) : null
  const activeTaskAttemptId = isDraft ? null : activeAttemptIdOf(projection)
  const submittingCurrent = pendingSubmit === draft
  const replyQueueMode =
    !isDraft &&
    !submittingCurrent &&
    effectiveRoute === 'reply' &&
    (Boolean(followUp.activeGenerationId) ||
      sending ||
      (followUp.queue.items.length > 0 && !followUp.queue.paused))
  const contextualSend = sendMenuState({
    readOnly,
    route: effectiveRoute,
    taskCapable,
    taskBlocked: routeTaskBlocked,
    activeTaskAttemptId,
    replyQueueMode,
  })
  const draftLength = (draft.body ?? '').length
  const limitNotice = draftLimitNotice(draftLength)
  const bodyOverLimit = draftLength > 40_000
  const contentReady = attachmentSend.hasContent && attachmentSend.ok
  const sendDisabled =
    readOnly ||
    Boolean(groupSendIssue) ||
    submittingCurrent ||
    !contentReady ||
    !target ||
    needsProjectAttach ||
    routeTaskBlocked ||
    bodyOverLimit ||
    (sending && !replyQueueMode)
  const sendTitle = groupSendIssue || (readOnly
    ? readOnlyReason || '当前会话只读'
    : bodyOverLimit
      ? '正文超出 40000 字符上限，请精简后再发送'
      : attachmentSend.reason
        ? attachmentSend.reason
        : sending && !replyQueueMode
          ? '正在发送…'
          : !target
            ? '请先配置模型'
            : needsProjectAttach
              ? '所选项目尚未加入当前会话，请先应用项目范围'
              : routeTaskBlocked
                ? `${targetAvailability.label}：已阻止工程任务发送；原草稿已保留，请先点击“切换为普通回复”`
                : !attachmentSend.hasContent
                  ? '输入内容后发送 · Enter'
                  : replyQueueMode
                    ? '加入排队 · Enter'
                    : '发送 · Enter')
  const underHint = [contextualSend.hint || (readOnly ? '当前会话只读' : ''), limitNotice]
    .filter(Boolean)
    .join(' · ')
  const textareaDescribedBy =
    [
      readOnly ? 'conv-readonly-note' : '',
      groupRoom ? 'conv-group-route' : '',
      projectProblem ? 'conv-project-problem' : '',
      feedback ? 'conv-feedback' : '',
      showAttachmentBlock ? 'conv-attachment-block' : '',
      attachmentError ? 'conv-attachment-error' : '',
    ]
      .filter(Boolean)
      .join(' ') || undefined

  return (
    <div id="bottom" className="conv-bottom">
      {addingProject ? (
        <AddProjectDialog onClose={() => setAddingProject(false)} onRegistered={onRegistered} />
      ) : null}
      {jump ? (
        <div className="conv-jump-layer">
          <button
            type="button"
            className={`conv-jump${jump.live ? ' conv-jump--live' : ''}`}
            data-kind={jump.kind}
            onMouseDown={(event) => event.preventDefault()}
            onClick={jump.onClick}
            aria-label={jump.ariaLabel ?? '回到最新消息'}
            title={jump.ariaLabel ?? '回到最新消息'}
            data-live={jump.live ? 'true' : undefined}
            data-unseen={jump.unseenCount && jump.unseenCount > 0 ? jump.unseenCount : undefined}
          >
            {jump.kind === 'approval' ? <ShieldAlert size={14} aria-hidden="true" />
              : jump.kind === 'return' ? <CornerUpLeft size={14} aria-hidden="true" />
              : <ArrowDown size={14} aria-hidden="true" />}
            <span>{jump.label ?? '回到最新'}</span>
          </button>
        </div>
      ) : null}
      <GenerationBar projection={projection} tabKey={activeTab} attention={attention} />
      <QueueStrip projection={projection} />
      <FollowUpQueueCard
        queue={followUp.queue}
        sendingNow={followUp.sendingNow}
        generating={Boolean(followUp.activeGenerationId) || sending}
        readOnly={readOnly}
        onEdit={followUp.edit}
        onFinishEdit={followUp.finishEdit}
        onRemove={followUp.remove}
        onMove={followUp.move}
        onSendNow={followUp.sendNow}
        onPause={followUp.pause}
        onResume={followUp.resume}
        onClear={followUp.clear}
      />
      {!readOnly && target && routeTaskBlocked ? (
        <div
          className="cat-problem conv-problem conv-availability-note"
          data-availability="unavailable"
          data-route="task"
          role="status"
          title={targetAvailability.detail}
        >
          <AlertTriangle size={13} aria-hidden="true" />
          <span>
            <b>{targetAvailability.label}</b>
            ：原草稿与工程任务意图已保留，发送已禁用。
            {targetAvailability.reason ? ` 探测信息：${targetAvailability.reason}` : ''}
          </span>
          <button
            type="button"
            className="btn conv-switch-reply"
            data-action="switch-to-reply"
            onClick={switchTaskDraftToReply}
            title="保留当前草稿与对象，仅把本次输入从工程任务改为普通回复"
          >
            切换为普通回复
          </button>
        </div>
      ) : null}
      {!readOnly && targetUnavailable ? (
        <div
          className="conv-source-banner conv-source-banner--unavailable"
          data-source="unavailable"
          role="alert"
          title={targetResolution.unavailableReason}
        >
          <AlertTriangle size={13} aria-hidden="true" />
          <span className="conv-source-copy">
            <strong>原目标已停用或不可用</strong>
            <small>{targetResolution.unavailableReason}</small>
          </span>
        </div>
      ) : showTargetOnboarding ? (
        <div
          className="conv-onboarding"
          data-onboarding="target"
          role="region"
          aria-label="连接第一个模型"
        >
          <span className="conv-onboarding-mark" aria-hidden="true">
            <Sparkles size={15} />
          </span>
          <div className="conv-onboarding-copy">
            <strong>连接你的第一个模型</strong>
            <small>
              {openCodeGoTarget
                ? `已检测到本机 OpenCode CLI，可直接使用 ${openCodeGoDisplayName(openCodeGoTarget, modelCatalog)}；也可以接入自己的模型供应商。`
                : '尚未配置对话模型。接入模型供应商或本机 OpenCode Go 后即可开始，回复将来自你选择的服务。'}
            </small>
          </div>
          <div className="conv-onboarding-actions">
            {openCodeGoTarget ? (
              <button
                type="button"
                className="btn primary conv-onboarding-action"
                onClick={selectOpenCodeGo}
              >
                使用 {openCodeGoDisplayName(openCodeGoTarget, modelCatalog)}
              </button>
            ) : null}
            <button
              type="button"
              className={`btn conv-onboarding-action${openCodeGoTarget ? '' : ' primary'}`}
              onClick={() => actions.openSettings('providers')}
            >
              {openCodeGoTarget ? '配置其他模型' : '配置模型供应商'}
            </button>
            {!openCodeGoTarget ? (
              <button
                type="button"
                className="btn conv-onboarding-action"
                onClick={() => actions.openSettings('models')}
              >
                OpenCode Go 设置
              </button>
            ) : null}
            <button
              type="button"
              className="btn conv-onboarding-action"
              onClick={() => actions.openSettings('orca-import')}
            >
              从 Orca 导入
            </button>
          </div>
        </div>
      ) : null}
      {readOnly ? (
        <div id="conv-readonly-note" className="conv-readonly" role="status">
          <Lock size={13} aria-hidden="true" />
          <span>{readOnlyReason || '当前会话为只读。'}</span>
        </div>
      ) : null}
      {projectProblem ? (
        <div id="conv-project-problem" className="cat-problem conv-problem" role="status">
          {projectProblemText}
        </div>
      ) : null}
      {feedback ? (
        <div id="conv-feedback" className="feedback conv-feedback" role="status">
          {feedback}
          {feedbackGuide && !feedback.includes(feedbackGuide) ? (
            <span className="conv-guide"> {feedbackGuide}</span>
          ) : null}
        </div>
      ) : null}

      {!readOnly ? (
        <div className="conv-project-bar">
          <div className="row conv-project-bar-main">
            <div
              className="conv-dd conv-dd--project"
              ref={(node) => {
                popRootsRef.current.project = node
              }}
            >
              <button
                ref={(node) => {
                  popTriggersRef.current.project = node
                }}
                type="button"
                className="repo-pick conv-repo-pick conv-project-chip"
                aria-haspopup="dialog"
                aria-expanded={openMenu === 'project'}
                aria-label={projects.length ? `操作项目 · ${projectLabel}` : '添加项目'}
                title={projects.length ? `操作项目 · ${projectLabel}` : '添加本机 Git 项目'}
                data-operation-project={projectLabel}
                onClick={projects.length ? () => toggleMenu('project') : addProject}
              >
                <ProjectIcon size={14} aria-hidden="true" />
                <span className="conv-project-label ellipsis">
                  {displayProjects.length ? projectLabel : projects.length ? '选择项目' : '添加项目'}
                </span>
                {displayProjects.length ? (
                  <ChevronDown size={12} aria-hidden="true" />
                ) : (
                  <Plus size={13} aria-hidden="true" />
                )}
              </button>
              {openMenu === 'project' ? (
                <div
                  className="conv-pop conv-pop--project"
                  ref={(node) => {
                    popRootsRef.current.project = node
                  }}
                  role="dialog"
                  aria-label="选择操作项目"
                  onKeyDown={handlePopKeys}
                >
                  <div className="conv-pop-title">
                    操作项目
                    <button type="button" className="conv-project-add" data-pop-item disabled={projectBusy} onClick={addProject}>
                      <Plus size={13} aria-hidden="true" />添加项目
                    </button>
                  </div>
                  <div className="conv-pop-scroll">
                    {projects.length ? (
                      projects.map((project) => {
                        const checked = stagedProjectIds.includes(project.id)
                        const alreadyMember =
                          !isDraft && Boolean(projection) && existingMemberIds.has(project.id)
                        return (
                          <button
                            key={project.id}
                            type="button"
                            role="menuitemcheckbox"
                            aria-checked={checked}
                            data-pop-item
                            data-member={alreadyMember ? 'true' : 'false'}
                            className="conv-pop-item conv-pop-item--project"
                            title={`${project.name} · ${project.code}${
                              project.branch ? ` · ${project.branch}` : ''
                            }${alreadyMember ? ' · 已在会话' : ''}`}
                            onClick={() => toggleProject(project.id)}
                          >
                            <span className="conv-pop-check" aria-hidden="true">
                              {checked ? <Check size={12} /> : null}
                            </span>
                            <span className="conv-pop-item-text">
                              <span className="ellipsis conv-pop-item-name">
                                {project.name} · {project.code}
                                {alreadyMember ? (
                                  <em className="conv-project-member-tag">已在会话</em>
                                ) : null}
                              </span>
                              {project.branch ? <small>{project.branch}</small> : null}
                            </span>
                          </button>
                        )
                      })
                    ) : (
                      <p className="conv-pop-empty">
                        添加本机 Git 仓库后即可选择。
                      </p>
                    )}
                  </div>
                  <p className="conv-project-note">
                    {isDraft
                      ? stagedProjectIds.length
                        ? `新建会话：将把 ${pendingProjectAddCodes || '所选项目'} 随首条消息加入会话。`
                        : '新建会话：无项目也可以直接问答；工程任务需要先选择项目。'
                      : pendingProjectAddIds.length
                        ? `将把 ${pendingProjectAddCodes || '所选项目'} 加入当前会话（已在会话的成员不会重复加入）；加入后刷新会话版本，再允许发送。`
                        : stagedProjectIds.length
                          ? '所选项目已在会话中，不会重复加入；应用仅更新本轮项目范围。'
                          : '已有会话成员不会被移除；请选择要用于本轮的项目。'}
                  </p>
                  {projectError ? (
                    <div className="conv-project-error" role="alert">
                      {projectError} 草稿内容已保留，可重试。
                    </div>
                  ) : null}
                  <div className="conv-pop-footer conv-repo-foot">
                    <div className="row conv-repo-batch">
                      <button
                        type="button"
                        data-pop-item
                        disabled={!projects.length || projectBusy}
                        onClick={selectAllProjects}
                      >
                        全选
                      </button>
                      <button
                        type="button"
                        data-pop-item
                        disabled={!stagedProjectIds.length || projectBusy}
                        onClick={clearProjects}
                      >
                        无项目
                      </button>
                    </div>
                    <div className="row conv-repo-actions">
                      <button
                        type="button"
                        className="btn conv-repo-cancel"
                        data-pop-item
                        disabled={projectBusy}
                        onClick={() => closeMenu(true)}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="btn primary conv-repo-apply"
                        data-pop-item
                        disabled={projectBusy}
                        onClick={() => void applyProjectScope()}
                      >
                        {projectBusy ? '正在加入会话…' : '应用操作项目'}
                      </button>
                    </div>
                  </div>
                </div>
              ) : null}
            </div>

            {isDraft && displayProjects.length === 1 && capabilities?.features?.git !== false ? (
              <button
                type="button"
                className="conv-open-worktree"
                title="新建或选择本地工作树，在独立分支上开始会话"
                onClick={() => actions.setBenchTab('git', 'worktrees')}
              >
                <GitBranchPlus size={14} aria-hidden="true" />
                独立工作树
              </button>
            ) : null}
            {suggestedProject ? (
              <button
                type="button"
                className="repo-pick conv-use-filter"
                title={`把 ${suggestedProject.name || suggestedProject.code} 设为当前操作项目；会话筛选保持不变`}
                aria-label={`将筛选项目 ${suggestedProject.code} 设为操作项目`}
                onClick={() => void useFilterAsOperationProject()}
              >
                <Pin size={14} aria-hidden="true" />
                <span className="conv-use-filter-label">将 {suggestedProject.code} 设为操作项目</span>
              </button>
            ) : null}
          </div>

          <div className="row conv-project-bar-actions">
            {!isDraft ? (
              <div className="row conv-under-hint">
                <small className={bodyOverLimit ? 'conv-hint-warn' : undefined}>{underHint}</small>
              </div>
            ) : null}
            {!isDraft ? (
              <button
                type="button"
                className="project-trigger conv-project-trigger"
                title="打开工作台终端"
                aria-label="打开终端"
                onClick={openProjectTools}
              >
                <Terminal size={15} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      <div
        className={`compose conv-compose${dragActive ? ' conv-compose--drag' : ''}`}
        ref={composeRef}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {suggest ? (
          <div className="conv-suggest">
            <div
              className="conv-suggest-list"
              id="conv-suggest-list"
              role="listbox"
              aria-label={suggest.type === 'slash' ? '命令建议' : '引用建议'}
            >
              {options.length ? (
                options.map((option, index) => {
                  const Icon = option.icon
                  const showGroup = index === 0 || options[index - 1]?.group !== option.group
                  return (
                    <Fragment key={option.key}>
                      {showGroup ? (
                        <div className="conv-suggest-group" role="presentation">
                          {option.group}
                        </div>
                      ) : null}
                      <button
                        type="button"
                        id={`conv-suggest-opt-${index}`}
                        role="option"
                        aria-selected={index === activeIndex}
                        tabIndex={-1}
                        className="conv-suggest-option"
                        data-suggest-kind={option.kind}
                        {...(option.skill ? { 'data-skill-key': option.skill.key } : {})}
                        {...(option.projectId && (option.kind === 'file' || option.kind === 'directory')
                          ? { 'data-ref-project': option.projectId }
                          : {})}
                        onMouseDown={(event) => event.preventDefault()}
                        onMouseMove={() => {
                          if (suggest.index !== index) {
                            setSuggest((prev) => (prev ? { ...prev, index } : prev))
                          }
                        }}
                        onClick={() => acceptOption(option)}
                      >
                        <Icon size={15} className="conv-suggest-icon" aria-hidden="true" />
                        <span className="conv-suggest-name">{option.label}</span>
                        <span className="conv-suggest-hint" title={option.hint}>
                          {option.hint}
                        </span>
                      </button>
                    </Fragment>
                  )
                })
              ) : (suggest.type === 'slash' ? skillsLoading : referenceLoading) ? null : (
                <p className="conv-suggest-empty">
                  {suggest.type === 'slash'
                    ? `没有匹配 “/${suggest.query}” 的命令或已启用技能`
                    : `没有匹配 “@${suggest.query}” 的项目、对象、会话或项目文件`}
                </p>
              )}
              {suggest.type === 'slash' && skillsLoading ? (
                <div className="conv-suggest-group conv-suggest-note">正在加载技能库…</div>
              ) : null}
              {suggest.type === 'slash' && skillsError ? (
                <div className="conv-suggest-group conv-suggest-note conv-suggest-note--warn">
                  技能加载失败：{skillsError}
                </div>
              ) : null}
              {suggest.type === 'mention' && referenceLoading ? (
                <div className="conv-suggest-group conv-suggest-note">正在搜索项目文件…</div>
              ) : null}
              {suggest.type === 'mention' && referenceError ? (
                <div className="conv-suggest-group conv-suggest-note conv-suggest-note--warn">
                  项目文件搜索失败：{referenceError}
                </div>
              ) : null}
              {suggest.type === 'mention' && suggestQuery.trim() && referenceProjects.length === 0 ? (
                <div className="conv-suggest-group conv-suggest-note">
                  选择项目后可搜索文件和目录
                </div>
              ) : null}
            </div>
            <div className="conv-suggest-foot" aria-hidden="true">
              {activeOption ? <span>↑↓ 选择</span> : null}
              {activeOption ? <span>Enter / Tab 确认</span> : null}
              <span>Esc 关闭</span>
            </div>
          </div>
        ) : null}

        {openMenu === 'help' ? (
          <div
            className="conv-help-pop"
            ref={(node) => {
              popRootsRef.current.help = node
            }}
            role="dialog"
            aria-label="命令帮助"
            onKeyDown={handlePopKeys}
          >
            <div className="conv-help-head">
              <strong>斜杠命令与引用</strong>
              <button
                type="button"
                className="icon conv-action-btn"
                data-pop-item
                aria-label="关闭命令帮助"
                title="关闭"
                onClick={() => closeMenu(true)}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
            <div className="conv-help-list">
              {availableCommands.map((command) => (
                <Fragment key={command.name}>
                  <code>{command.name}</code>
                  <span>
                    <b>{command.label}</b> · {command.detail}
                  </span>
                </Fragment>
              ))}
              <code>@</code>
              <span>
                <b>引用</b> · 提及项目、对象或最近会话，输入文件名可搜索项目内的文件和目录
              </span>
              <code>Ctrl/⌘ Enter</code>
              <span>
                <b>插话</b> · 选择工程任务路线后，可向正在执行的任务补充指令
              </span>
              <code>↑ / ↓</code>
              <span>
                <b>历史消息</b> · 输入框为空时按 ↑ 召回上一条消息，继续按 ↑ 翻阅更早记录，↓ 返回当前草稿
              </span>
              <code>Ctrl/⌘ F</code>
              <span>
                <b>搜索会话</b> · 搜索正文与工具记录，Enter / Shift Enter 跳转匹配
              </span>
              <code>Alt ↑ / ↓</code>
              <span>
                <b>消息导航</b> · 上一条 / 下一条我的消息
              </span>
              <code>?</code>
              <span>
                <b>快捷键清单</b> · 输入框聚焦时不触发，可从“更多会话操作”打开
              </span>
            </div>
            <p className="conv-help-foot">
              Enter 发送（普通回复生成中会进入排队跟进） · Shift Enter 换行 · 输入法合成期间不会发送 · Esc 关闭建议
            </p>
          </div>
        ) : null}

        {activeSkillBindings.length ? (
          <div className="refs conv-refs conv-skill-refs" aria-label="已绑定技能">
            {activeSkillBindings.map((binding) => (
              <span
                className="ref conv-ref conv-skill-pill"
                key={`${binding.id}:${binding.version}:${binding.insertedText}`}
                title={`已绑定技能 /${binding.key} v${binding.version}`}
                data-skill-pill={binding.key}
              >
                <Sparkles size={12} aria-hidden="true" />
                <span className="ellipsis">/{binding.key}</span>
                <small>v{binding.version}</small>
                {!readOnly ? (
                  <button
                    type="button"
                    className="conv-ref-x"
                    onClick={() => removeSkillPill(binding.id)}
                    aria-label={`移除技能 ${binding.key}`}
                    title="移除技能绑定"
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                ) : null}
              </span>
            ))}
          </div>
        ) : null}
        {attachments.length ? (
          <div ref={attachmentTrayRef} className="refs conv-refs" aria-label="草稿附件">
            {attachments.map((attachment) => (
              <AttachmentChip
                key={attachment.id}
                attachment={attachment}
                readOnly={readOnly}
                onRemove={removeAttachment}
                onPreview={openPendingImageViewer}
                onRetry={(item) => void uploadAttachmentInConversation(item.uploadConversationId ?? activeTab, item)}
              />
            ))}
          </div>
        ) : null}
        {attachments.length ? (
          <div className="conv-attach-note" role="status">
            {attachmentCloudNotice(
              Boolean(targetSource.isOpenCodeGo),
              target?.name ?? '',
              hasImageAttachments,
            )}
          </div>
        ) : null}
        {showAttachmentBlock ? (
          <div id="conv-attachment-block" className="conv-attach-note conv-attach-error" role="alert">
            {attachmentSend.reason}
          </div>
        ) : null}
        {attachmentError ? (
          <div id="conv-attachment-error" className="conv-attach-note conv-attach-error" role="alert">
            <span>{attachmentError}</span>
            <button type="button" className="conv-ref-x" aria-label="关闭附件提示" onClick={() => setAttachmentError('')}>
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        ) : null}
        {groupRoom ? (
          <div className="conv-group-bar" role="group" aria-label="Bot 群聊成员与 @ 提及">
            <span
              id="conv-group-route"
              className={groupSendIssue ? 'conv-group-route warn' : 'conv-group-route'}
              data-group-route={!groupDefaultMember ? 'empty' : groupMentionMembers.length ? 'mentioned' : 'default'}
              title={groupRouteDetail}
              role="status"
              tabIndex={0}
            >
              {groupSendIssue || (groupMentionMembers.length
                ? `回复给 ${groupMentionMembers.length} 人`
                : '默认回应')}
            </span>
            {!readOnly && groupSendIssue ? (
              <div className="conv-group-recovery">
                {!groupDefaultMember ? (
                  <button type="button" onClick={() => setEditingGroup(activeTab)}>添加可用成员</button>
                ) : null}
                <button type="button" onClick={() => actions.openSettings('bots')}>启用成员</button>
              </div>
            ) : null}
            <div className="conv-group-members">
              {groupRoom.members.map((member) => {
                const available = member.enabled && Boolean(member.target)
                const mentioned = groupMentionIds.includes(member.profileId)
                const isDefault =
                  !groupMentionMembers.length && member.profileId === groupDefaultMember?.profileId
                return (
                  <button
                    key={member.profileId}
                    type="button"
                    className="conv-group-member"
                    data-group-mention={member.profileId}
                    data-enabled={available ? 'true' : 'false'}
                    data-mentioned={mentioned ? 'true' : undefined}
                    data-default-responder={isDefault ? 'true' : undefined}
                    disabled={readOnly || !available}
                    aria-label={`@${member.name}${mentioned ? '，已提及' : isDefault ? '，未提及时默认回应' : ''}`}
                    title={
                      available
                        ? `@${member.name}${member.bio ? ` · ${member.bio}` : ''}`
                        : `${member.name} 已停用或不可用`
                    }
                    onClick={() =>
                      insertGroupMention(member.profileId, member.name, available)
                    }
                  >
                    {mentioned || isDefault ? <Check size={13} aria-hidden="true" /> : null}
                    <span className="ellipsis">@{member.name}</span>
                  </button>
                )
              })}
            </div>
          </div>
        ) : null}

        <textarea
          id="message"
          ref={textareaRef}
          value={draft.body}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          onSelect={handleSelect}
          onClick={handleSelect}
          onPaste={handlePaste}
          onCompositionStart={handleCompositionStart}
          onCompositionEnd={handleCompositionEnd}
          onBlur={handleBlur}
          rows={isDraft ? 3 : 2}
          disabled={readOnly}
          placeholder={
            readOnly
              ? readOnlyReason || '当前会话只读'
              : attachmentSend.hasTextAttachments && !attachmentSend.hasContent
                ? '写一句你希望我如何处理附件…'
                : groupRoom
                  ? '给群聊发消息，输入 @ 提及成员…'
                  : target
                    ? '输入消息，/ 使用命令，@ 引用上下文…'
                    : '连接模型后开始输入消息…'
          }
          aria-label="写消息"
          aria-describedby={textareaDescribedBy}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={Boolean(suggest)}
          aria-controls={suggest ? 'conv-suggest-list' : undefined}
          aria-activedescendant={
            suggest && activeOption ? `conv-suggest-opt-${activeIndex}` : undefined
          }
          aria-haspopup="listbox"
        />

        <div className="sendbar row conv-sendbar">
          {permissionState && permissionMeta && !groupRoom ? (
            <div
              className="conv-dd conv-under-dd conv-perm-dd"
              ref={(node) => {
                popRootsRef.current.permission = node
              }}
            >
              <button
                ref={(node) => {
                  popTriggersRef.current.permission = node
                }}
                type="button"
                className={`conv-under-chip conv-perm-chip ${permissionMeta.className}`}
                data-permission-mode={permissionMeta.mode}
                data-permission-tone={permissionMeta.tone}
                data-active-diff={permissionActiveDiff ? 'true' : undefined}
                disabled={readOnly || permissionBusy || (isDraft && sending)}
                aria-haspopup="menu"
                aria-expanded={openMenu === 'permission' && !readOnly}
                aria-label={`会话权限：${permissionMeta.label}${
                  permissionActiveDiff ? `（当前运行使用${permissionActiveDiff.label}）` : ''
                }，点击修改`}
                title={
                  readOnly
                    ? readOnlyReason || '当前会话只读'
                    : `会话权限 · ${permissionMeta.label} — ${permissionMeta.description}${
                        permissionActiveDiff
                          ? `（当前运行中的回复继续使用「${permissionActiveDiff.label}」）`
                          : ''
                      }`
                }
                onClick={() => toggleMenu('permission')}
              >
                {(() => {
                  const PermissionIcon = PERMISSION_ICON[permissionMeta.mode]
                  return <PermissionIcon size={14} aria-hidden="true" />
                })()}
                <span className="conv-perm-chip-label conv-perm-full ellipsis">
                  {permissionMeta.warning ? '工具自动批准' : permissionMeta.label}
                </span>
                <span className="conv-perm-chip-label conv-perm-short ellipsis">
                  {permissionMeta.warning ? '自动批准' : permissionMeta.shortLabel}
                </span>
                <ChevronDown size={11} aria-hidden="true" />
              </button>
              {openMenu === 'permission' && !readOnly ? (
                <div
                  className="conv-pop conv-pop--permission"
                  ref={(node) => {
                    popRootsRef.current.permission = node
                  }}
                  role="menu"
                  aria-label="会话权限"
                  aria-busy={permissionBusy}
                  onKeyDown={handlePopKeys}
                >
                  <div className="conv-pop-title">{isDraft ? '新会话权限 · 从首条消息生效' : '会话权限 · 后续消息生效'}</div>
                  <div className="conv-pop-scroll">
                    {SESSION_PERMISSION_MODES.map((item) => {
                      const checked = permissionMeta.mode === item.mode
                      const OptionIcon = PERMISSION_ICON[item.mode]
                      return (
                        <button
                          key={item.mode}
                          type="button"
                          role="menuitemradio"
                          aria-checked={checked}
                          disabled={permissionBusy}
                          data-pop-item
                          data-permission-mode={item.mode}
                          data-permission-tone={item.tone}
                          className={`conv-pop-item conv-pop-item--permission ${item.className}`}
                          title={item.description}
                          onClick={() => void selectSessionPermission(item.mode)}
                        >
                          <span className="conv-pop-item-text">
                            <span className="conv-pop-item-name">
                              <OptionIcon
                                size={13}
                                className="conv-perm-option-icon"
                                aria-hidden="true"
                              />
                              {item.label}
                              {item.warning ? (
                                <span className="conv-perm-warn-tag">高风险</span>
                              ) : null}
                            </span>
                            <small>{item.description}</small>
                          </span>
                          {checked ? (
                            <Check size={14} className="conv-check" aria-hidden="true" />
                          ) : null}
                        </button>
                      )
                    })}
                  </div>
                  {permissionNotice ? (
                    <div className="conv-pop-perm-note" role="status">
                      {permissionNotice}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {showMode ? (
            <div
              className="conv-dd conv-under-dd"
              ref={(node) => {
                popRootsRef.current.intent = node
              }}
            >
              <button
                ref={(node) => {
                  popTriggersRef.current.intent = node
                }}
                type="button"
                className="conv-under-chip conv-mode"
                disabled={readOnly}
                aria-haspopup="menu"
                aria-expanded={openMenu === 'intent'}
                title={currentMode === 'plan' && planInConversation ? '在对话中生成文字计划' : '本次输入方式'}
                onClick={() => toggleMenu('intent')}
              >
                <ShieldCheck size={14} aria-hidden="true" />
                <span className="ellipsis">{modeLabel}</span>
                <ChevronDown size={11} aria-hidden="true" />
              </button>
              {openMenu === 'intent' ? (
                <div
                  className="conv-pop conv-pop--intent"
                  ref={(node) => {
                    popRootsRef.current.intent = node
                  }}
                  role="menu"
                  aria-label="本次输入"
                  onKeyDown={handlePopKeys}
                >
                  <div className="conv-pop-title">本次输入</div>
                  <div className="conv-pop-scroll">
                    {modeOptions.map((mode) => {
                      const checked = currentMode === mode
                      return (
                        <button
                          key={mode}
                          type="button"
                          role="menuitemradio"
                          aria-checked={checked}
                          disabled={
                            routeTaskBlocked || (targetTaskBlocked && (mode === 'auto' || mode === 'inspect'))
                          }
                          data-pop-item
                          className="conv-pop-item"
                          title={
                            routeTaskBlocked
                              ? '引擎不可用：请先切换为普通回复'
                              : targetTaskBlocked && (mode === 'auto' || mode === 'inspect')
                                ? '引擎不可用：工程任务已阻止'
                                : undefined
                          }
                          onClick={() => selectMode(mode)}
                        >
                          <span className="conv-pop-item-text">
                            <span className="conv-pop-item-name">{MODE_META[mode].label}</span>
                            <small>{mode === 'plan' && planInConversation ? '在对话中回复文字计划' : MODE_META[mode].hint}</small>
                          </span>
                          {checked ? (
                            <Check size={14} className="conv-check" aria-hidden="true" />
                          ) : null}
                        </button>
                      )
                    })}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}


          <span className="flex" />

          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            tabIndex={-1}
            onChange={handleFiles}
          />
          <button
            type="button"
            className="icon"
            disabled={readOnly}
            title={isDraft ? '添加附件，发送时上传到本地 Relay' : '添加附件并上传到本地 Relay'}
            aria-label="添加附件"
            onClick={() => fileInputRef.current?.click()}
          >
            <Plus size={17} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon mono"
            disabled={readOnly}
            title="引用项目、对象或最近会话"
            aria-label="引用上下文"
            onClick={() => insertToken('@')}
          >
            <AtSign size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon mono"
            disabled={readOnly}
            title="使用命令"
            aria-label="使用命令"
            onClick={() => insertToken('/')}
          >
            <Slash size={16} aria-hidden="true" />
          </button>
          {!groupRoom ? (
          <div
            className="conv-dd conv-dd--target"
            ref={(node) => {
              popRootsRef.current.target = node
            }}
          >
            <button
              ref={(node) => {
                popTriggersRef.current.target = node
              }}
              type="button"
              className="recipient conv-recipient"
              disabled={readOnly}
              aria-haspopup="dialog"
              aria-expanded={openMenu === 'target'}
              aria-label={`发给 ${targetName}${target ? `（${targetSource.shortLabel}）` : ''}，切换对象`}
              title={
                target
                  ? `${targetSource.label} · 发给 ${targetName} · 切换对象`
                  : `发给 ${targetName} · 切换对象`
              }
              onClick={() => toggleMenu('target')}
            >
              <span
                className={`avatar conv-avatar conv-avatar--${target ? target.kind : 'assistant'}`}
                aria-hidden="true"
              >
                {(() => {
                  const Glyph = targetMentionIcon(target?.kind ?? 'model')
                  return <Glyph size={12} />
                })()}
              </span>
              <span className="ellipsis">{targetName}</span>
              {target ? (
                <small
                  className="conv-source-badge"
                  data-source={
                    targetSource.isDemo ? 'demo' : targetSource.isOpenCodeGo ? 'opencode-go' : 'real'
                  }
                  title={targetSource.label}
                >
                  {targetSource.shortLabel}
                </small>
              ) : null}
              {target && target.kind !== 'model' && target.harness ? (
                <small>{target.harness}</small>
              ) : null}
              <ChevronDown size={11} aria-hidden="true" />
            </button>
            {openMenu === 'target' ? (
              <div
                className="conv-pop conv-pop--recipient"
                ref={(node) => {
                  popRootsRef.current.target = node
                }}
                role="dialog"
                aria-label="选择模型与对象"
                onKeyDown={handlePopKeys}
              >
                <div className="conv-picker">
                  <div
                    className="conv-picker-rail"
                    role="tablist"
                    aria-orientation="vertical"
                    aria-label="引擎与对象分类"
                    onKeyDown={handlePickerRailKey}
                  >
                    {pickerGroups.map((group) => {
                      const GroupIcon = PICKER_GROUP_ICON[group.icon]
                      const matched = pickerFilteredGroups.some((item) => item.id === group.id)
                      return (
                        <button
                          key={group.id}
                          type="button"
                          role="tab"
                          tabIndex={group.id === effectiveActiveGroupId ? 0 : -1}
                          aria-selected={group.id === effectiveActiveGroupId}
                          aria-label={group.label}
                          title={group.label === group.typeLabel ? group.label : `${group.label} · ${group.typeLabel}`}
                          className="conv-picker-tab"
                          data-picker-group={group.id}
                          data-kind={group.kind}
                          data-match={recipientQuery.trim() && matched ? 'true' : undefined}
                          onClick={() => switchPickerGroup(group.id, true)}
                        >
                          <GroupIcon size={16} aria-hidden="true" />
                          <span className="ellipsis">{group.label}</span>
                          {recipientQuery.trim() && matched ? (
                            <span className="conv-picker-tab-match" aria-hidden="true" />
                          ) : null}
                        </button>
                      )
                    })}
                  </div>
                  <div className="conv-picker-main">
                    <div className="conv-recipient-head">
                      <Search size={15} aria-hidden="true" />
                      <input
                        data-pop-autofocus
                        type="search"
                        value={recipientQuery}
                        onChange={(event) => {
                          const next = event.target.value
                          setRecipientQuery(next)
                          const term = next.trim()
                          if (!term) return
                          const matches = filterPickerGroups(pickerGroups, term)
                          if (
                            matches.length > 0 &&
                            !matches.some((group) => group.id === effectiveActiveGroupId)
                          ) {
                            setActiveGroupId(matches[0].id)
                          }
                        }}
                        onKeyDown={handleRecipientSearchKey}
                        placeholder="搜索模型、引擎或成员"
                        aria-label="搜索对象"
                        autoComplete="off"
                        role="combobox"
                        aria-expanded="true"
                        aria-controls="conv-recipient-list"
                        aria-activedescendant={
                          activePickerEntryIndex >= 0
                            ? `conv-picker-entry-${activePickerEntryIndex}`
                            : undefined
                        }
                      />
                      <kbd>Esc</kbd>
                    </div>
                    <div className="conv-picker-heading">
                      <span className="ellipsis">
                        {recipientQuery.trim()
                          ? `搜索 “${recipientQuery.trim()}”`
                          : activePickerGroup
                            ? `${activePickerGroup.label} · ${activePickerGroup.typeLabel}`
                            : '选择模型'}
                      </span>
                      <small>{pickerVisibleEntries.length} 项</small>
                    </div>
                    <div
                      className="conv-pop-scroll conv-recipient-list"
                      id="conv-recipient-list"
                      role="listbox"
                      aria-label="可用模型与对象"
                    >
                      {pickerVisibleGroups.length ? (
                        pickerVisibleGroups.map((section) => (
                          <section key={section.id} data-picker-section={section.id}>
                            {recipientQuery.trim() ? (
                              <h3 className="conv-pop-group-label">{section.label}</h3>
                            ) : null}
                            {section.entries.map((entry) => {
                              const entryTarget = entry.target
                              const entrySource = describeTargetSource(
                                entryTarget,
                                modelCatalog,
                                entry.model?.id ?? null,
                              )
                              const entryAvailability = targetAvailabilityInfo(entryTarget)
                              const entryUnavailable = entryAvailability.unavailable
                              const entryDirectGo = isDirectOpenCodeGoTarget(
                                entryTarget,
                                modelCatalog,
                              )
                              const labels = pickerRowSourceLabel(
                                entry,
                                entrySource,
                                entryAvailability,
                                modelCatalog,
                              )
                              const sameTarget = Boolean(
                                target && targetKeyOf(entryTarget) === targetKeyOf(target),
                              )
                              const checked = Boolean(
                                sameTarget &&
                                  (!entry.model ||
                                    entryTarget.kind === 'model' ||
                                    entryTarget.kind === 'team' ||
                                    entry.model.id === (selectedModel?.id ?? target?.defaultModelId)),
                              )
                              const visibleIndex = pickerVisibleEntries.findIndex(
                                (item) =>
                                  item.group.id === section.id && item.entry.key === entry.key,
                              )
                              const isActive = visibleIndex === activePickerEntryIndex
                              const rowTitle = entryUnavailable
                                ? entryAvailability.detail
                                : entryTarget.kind === 'model' &&
                                    entrySource.isOpenCodeGo &&
                                    entryDirectGo
                                  ? `${OPENCODE_GO_SOURCE_LABEL} · 明确选择后才会发往云端；登录由本机 OpenCode 管理（未在此验证）`
                                  : labels.title
                              return (
                                <button
                                  key={entry.key}
                                  id={`conv-picker-entry-${visibleIndex}`}
                                  type="button"
                                  role="option"
                                  aria-selected={checked}
                                  aria-current={isActive ? 'true' : undefined}
                                  data-pop-item
                                  data-picker-index={visibleIndex}
                                  data-picker-group={section.id}
                                  data-picker-kind={entry.kind}
                                  data-model-id={entry.model?.id}
                                  data-source={
                                    entryUnavailable
                                      ? 'unavailable'
                                      : entrySource.isDemo
                                        ? 'demo'
                                        : entrySource.isOpenCodeGo
                                          ? 'opencode-go'
                                          : 'real'
                                  }
                                  data-availability={entryTarget.availability?.state ?? 'unknown'}
                                  className={`conv-pop-item conv-recipient-row${
                                    entrySource.isOpenCodeGo ? ' conv-recipient-row--opencode' : ''
                                  }${entryUnavailable ? ' conv-recipient-row--unavailable' : ''}${
                                    isActive ? ' is-active' : ''
                                  }`}
                                  title={rowTitle}
                                  onMouseMove={() => {
                                    if (visibleIndex >= 0 && visibleIndex !== activePickerEntryIndex) {
                                      pickerActiveIndexRef.current = visibleIndex
                                      setPickerActiveIndex(visibleIndex)
                                    }
                                  }}
                                  onFocus={() => {
                                    if (visibleIndex >= 0) {
                                      pickerActiveIndexRef.current = visibleIndex
                                      setPickerActiveIndex(visibleIndex)
                                    }
                                  }}
                                  onClick={() => selectPickerEntry(entry)}
                                >
                                  <span
                                    className={`avatar conv-avatar conv-avatar--${entryTarget.kind}`}
                                    aria-hidden="true"
                                  >
                                    {(() => {
                                      const Glyph = targetMentionIcon(entryTarget.kind)
                                      return <Glyph size={12} />
                                    })()}
                                  </span>
                                  <span className="conv-pop-item-text">
                                    <span className="ellipsis conv-pop-item-name">
                                      {labels.name}
                                    </span>
                                    <small className="ellipsis">{labels.meta}</small>
                                  </span>
                                  {checked ? (
                                    <Check size={15} className="conv-check" aria-hidden="true" />
                                  ) : null}
                                </button>
                              )
                            })}
                          </section>
                        ))
                      ) : (
                        <p className="conv-pop-empty">
                          {targets.length
                            ? '没有匹配的模型或对象'
                            : '还没有可用模型或对象，请先在设置中配置。'}
                        </p>
                      )}
                    </div>
                    <div
                      className="conv-picker-effort conv-recipient-effort"
                      role="group"
                      aria-label="推理强度"
                      data-adjustable={reasoningAdjustable ? 'true' : 'false'}
                    >
                      <span className="conv-picker-effort-label">推理强度</span>
                      {reasoningChoices.length ? (
                        <div
                          className="conv-picker-effort-options"
                          role="radiogroup"
                          aria-label="推理强度档位"
                        >
                          {reasoningChoices.map((effort) => {
                            const checked = currentReasoning === effort
                            return (
                              <button
                                key={effort}
                                type="button"
                                role="radio"
                                aria-checked={checked}
                                className="conv-picker-effort-option"
                                data-effort={effort}
                                title={REASONING_HINT[effort] ?? ''}
                                onClick={(event) => {
                                  event.stopPropagation()
                                  selectReasoning(effort)
                                }}
                              >
                                {REASONING_LABEL[effort] ?? effort}
                              </button>
                            )
                          })}
                        </div>
                      ) : (
                        <span className="conv-picker-effort-fixed">
                          {reasoningFixed ? '固定推理' : '当前对象无需设置'}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            ) : null}
          </div>
          ) : (
            <div className="conv-dd conv-dd--target conv-group-destination-wrap">
              <span
                className="recipient conv-recipient conv-group-destination"
                aria-label={`${groupTargetLabel}，${groupRoom.members.length} 位成员，按 @ 提及路由`}
                title="Bot 群聊：按 @ 提及路由；不 @ 时由首位可用成员回答"
              >
                <span className="avatar conv-avatar conv-avatar--group" aria-hidden="true">
                  <Users size={12} />
                </span>
                <span className="ellipsis">{groupTargetLabel}</span>
                <small className="conv-group-destination-count">
                  {groupRoom.members.length} 位成员
                </small>
              </span>
            </div>
          )}

          <div
            className={`conv-send-group${contextualSend.showSteerMenu ? ' conv-send-group--split' : ''}`}
            ref={sendMenuRef}
          >
            <button
              type="button"
              className="send"
              disabled={sendDisabled}
              title={sendTitle}
              aria-label={sendTitle}
              aria-busy={sending && !replyQueueMode}
              data-mode={sending && !replyQueueMode ? 'sending' : replyQueueMode ? 'queue' : 'send'}
              onClick={() => {
                setSendMenuOpen(false)
                // Return focus before the busy state disables this button.
                textareaRef.current?.focus({ preventScroll: true })
                void submit()
              }}
            >
              {sending && !replyQueueMode ? (
                <span className="spinner conv-send-spinner" aria-hidden="true" />
              ) : replyQueueMode ? (
                <ListPlus size={18} aria-hidden="true" />
              ) : (
                <ArrowUp size={19} aria-hidden="true" />
              )}
            </button>
            {contextualSend.showSteerMenu ? (
              <button
                ref={sendMenuTriggerRef}
                type="button"
                className="conv-send-more"
                disabled={readOnly}
                aria-haspopup="menu"
                aria-expanded={sendMenuOpen}
                aria-label="发送方式选项"
                title="发送方式：发送 / 插话到当前任务 / 排队"
                onClick={() => setSendMenuOpen((open) => !open)}
              >
                <ChevronDown size={12} aria-hidden="true" />
              </button>
            ) : null}
            {sendMenuOpen && contextualSend.showSteerMenu ? (
              <div
                className="conv-send-menu"
                role="menu"
                aria-label="发送方式"
                onKeyDown={(event) => {
                  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
                  const items = Array.from(
                    event.currentTarget.querySelectorAll<HTMLButtonElement>(
                      '[role="menuitem"]:not(:disabled)',
                    ),
                  )
                  if (!items.length) return
                  event.preventDefault()
                  const index = items.indexOf(document.activeElement as HTMLButtonElement)
                  const next =
                    event.key === 'Home'
                      ? 0
                      : event.key === 'End'
                        ? items.length - 1
                        : event.key === 'ArrowDown'
                          ? (index + 1 + items.length) % items.length
                          : (index - 1 + items.length) % items.length
                  items[next]?.focus({ preventScroll: true })
                }}
              >
                <div className="conv-send-menu-title">发送方式</div>
                <button
                  type="button"
                  role="menuitem"
                  className="conv-send-menu-item"
                  disabled={sendDisabled}
                  title={sendTitle}
                  onClick={() => {
                    setSendMenuOpen(false)
                    void submit()
                  }}
                >
                  <ArrowUp size={14} aria-hidden="true" />
                  <span>
                    <strong>发送消息</strong>
                    <small>按当前项目范围提交；任务仍在执行时按队列等待</small>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="conv-send-menu-item"
                  data-action="send-steer"
                  title="立即送达当前活动工程尝试"
                  onClick={() => {
                    setSendMenuOpen(false)
                    void submit({ steer: true })
                  }}
                >
                  <Zap size={14} aria-hidden="true" />
                  <span>
                    <strong>插话到当前任务</strong>
                    <small>立即送达活动工程尝试 · Ctrl/⌘ Enter</small>
                  </span>
                </button>
              </div>
            ) : null}
          </div>
        </div>
        {dragActive ? (
          <div className="conv-drop-hint" role="status">
            <Paperclip size={15} aria-hidden="true" />
            松开以添加附件
          </div>
        ) : null}

      </div>
      {editingGroup === activeTab && groupRoom ? (
        <GroupChatDialog roomId={editingGroup} onClose={() => setEditingGroup(null)} />
      ) : null}
      {imageViewer ? (
        <ImageViewerDialog
          source={imageViewer}
          onClose={closeImageViewer}
          onAddToDraft={addAnnotatedImageToDraft}
        />
      ) : null}
    </div>
  )
})

export default Composer
