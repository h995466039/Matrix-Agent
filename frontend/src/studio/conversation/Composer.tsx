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
  Cpu,
  FlaskConical,
  FolderGit2,
  GitFork,
  ListChecks,
  Lock,
  MessageSquare,
  MessageSquarePlus,
  Paperclip,
  Play,
  Plus,
  Search,
  ShieldCheck,
  Slash,
  Terminal,
  Users,
  Workflow,
  Wrench,
  X,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import type { ConversationProjection, Project, StudioTarget, StudioTargetKind } from '../../types'
import { useModelCatalog, useStudio, useStudioActions, useStudioStore } from '../store'
import {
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
  type StudioDraftAttachment,
} from '../attachments'
import { GenerationBar, QueueStrip } from './StatusBars'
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
  hasOtherRealModelTarget,
  isDirectOpenCodeGoTarget,
  isReadOnlyProjection,
  restoredConversationTurn,
  OPENCODE_GO_LOGIN_GUIDE,
  OPENCODE_GO_SOURCE_LABEL,
  openCodeGoDisplayName,
  patchForTargetSelection,
  resolveTargetSelection,
  targetAvailabilityInfo,
  targetRouteSummary,
  readOnlyReasonFor,
} from './helpers'

export interface ComposerProps {
  activeTab: string
  projection: ConversationProjection | null
  jump?: { onClick: () => void }
  autoFocus?: boolean
}

export interface ComposerHandle {
  openRecipient: (kind: StudioTargetKind, initialQuery?: string) => void
  setMode: (mode: InputMode) => void
  focus: () => void
}

export type InputMode = 'auto' | 'ask' | 'inspect' | 'plan'

type MenuKey = 'target' | 'project' | 'model' | 'reasoning' | 'intent' | 'help'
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

const RECIPIENT_GROUPS: Array<{ kind: StudioTargetKind; label: string }> = [
  { kind: 'model', label: '模型' },
  { kind: 'engine', label: '引擎' },
  { kind: 'agent', label: 'Agent' },
  { kind: 'team', label: '协作' },
  { kind: 'bot', label: 'Bot' },
]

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
  kind: 'command' | 'mention'
  label: string
  hint: string
  insert: string
  command?: CommandName
  projectId?: string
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
  low: '简短问答',
  medium: '常规分析',
  high: '多步推演',
}

const EMPTY_OPTIONS: SuggestOption[] = []

function targetMentionIcon(kind: StudioTargetKind): LucideIcon {
  if (kind === 'agent' || kind === 'team') return Users
  if (kind === 'bot') return Bot
  if (kind === 'engine') return Wrench
  return Cpu
}

function detectTrigger(value: string, caret: number): Omit<TriggerState, 'index'> | null {
  const before = value.slice(0, caret)
  const match = /(^|\s)([/@])([^\s/@]*)$/.exec(before)
  if (!match) return null
  const symbol = match[2]
  const query = match[3] ?? ''
  const start = before.length - query.length - 1
  return { type: symbol === '@' ? 'mention' : 'slash', query, start, end: caret }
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
  { activeTab, projection, jump, autoFocus = false },
  ref,
) {
  const actions = useStudioActions()
  const store = useStudioStore()
  const isDraft = isDraftKey(activeTab)
  const storedDraft = useStudio((state) => (state.activeTab ? state.drafts[state.activeTab] ?? null : null))
  const targets = useStudio((state) => state.targets)
  const projects = useStudio((state) => state.projects)
  const conversations = useStudio((state) => state.conversations)
  const sending = useStudio((state) => state.sending)
  const lastError = useStudio((state) => state.lastError)
  const modelCatalog = useModelCatalog()
  const draft = storedDraft ?? EMPTY_DRAFT

  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const composeRef = useRef<HTMLDivElement>(null)
  const popRootsRef = useRef<Partial<Record<MenuKey, HTMLDivElement | null>>>({})
  const popTriggersRef = useRef<Partial<Record<MenuKey, HTMLButtonElement | null>>>({})
  const pendingCaretRef = useRef<number | null>(null)
  const suppressRef = useRef<SuppressState | null>(null)
  const composingRef = useRef(false)
  const compositionEndAtRef = useRef(0)

  const [suggest, setSuggest] = useState<TriggerState | null>(null)
  const [openMenu, setOpenMenu] = useState<MenuKey | null>(null)
  const [recipientQuery, setRecipientQuery] = useState('')
  const [projectStaged, setProjectStaged] = useState<string[]>([])
  const [projectBusy, setProjectBusy] = useState(false)
  const [projectError, setProjectError] = useState<string | null>(null)
  const [attachmentError, setAttachmentError] = useState('')

  const loading = !isDraft && !projection
  const projectionReadOnly = !isDraft && isReadOnlyProjection(projection)
  const readOnly = !isDraft && (loading || projectionReadOnly)
  const readOnlyReason = isDraft
    ? ''
    : loading
      ? '正在载入会话，暂不能发送…'
      : readOnlyReasonFor(projection) || (projectionReadOnly ? '当前会话为只读。' : '')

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
  const targetUnavailable = targetResolution.unavailable
  const targetAvailability = targetAvailabilityInfo(target)
  const targetTaskBlocked = isTargetTaskBlocked(target)
  const draftScopeRecord = storedDraft as (DraftState & { projectScopeKnown?: boolean }) | null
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
  const draftProjectIds = conversationTurnRestored?.projectScopeKnown
    ? conversationTurnRestored.projectIds
    : draft.projectIds ?? EMPTY_IDS
  // Unknown/no draft keeps the existing "confirm member scope" fallback; a
  // stored conversation draft (including explicit empty projectIds) or a
  // recorded last-turn scope is authoritative and must not be silently
  // expanded from full membership.
  const draftScopeKnown = isDraft
    ? true
    : draftScopeRecord
      ? draftScopeRecord.projectScopeKnown !== false
      : Boolean(conversationTurnRestored?.projectScopeKnown)
  const selectedProjects = useMemo(
    () =>
      draftProjectIds
        .map((id) => projects.find((project) => project.id === id))
        .filter((project): project is Project => Boolean(project)),
    [projects, draftProjectIds],
  )
  const existingMemberIds = useMemo(
    () => new Set((projection?.members ?? []).map((member) => member.projectId)),
    [projection],
  )
  const memberProjects = useMemo(
    () =>
      !isDraft && projection
        ? projection.members
            .map((member) => projects.find((project) => project.id === member.projectId))
            .filter((project): project is Project => Boolean(project))
        : [],
    [isDraft, projection, projects],
  )
  const displayProjects = selectedProjects.length
    ? selectedProjects
    : !isDraft && !draftScopeKnown
      ? memberProjects
      : []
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
  const otherRealModelAvailable = useMemo(
    () => hasOtherRealModelTarget(targets, modelCatalog),
    [targets, modelCatalog],
  )
  const offerOpenCodeGo = !otherRealModelAvailable && Boolean(openCodeGoTarget)
  const reasoningSource = selectedModel?.reasoningOptions ?? target?.reasoningOptions
  const reasoningAdjustable =
    Array.isArray(reasoningSource) && reasoningSource.some((effort) => effort !== 'auto')
  const reasoningChoices = useMemo(
    () =>
      reasoningAdjustable && reasoningSource
        ? Array.from(new Set<DraftState['reasoningEffort']>(['auto', ...reasoningSource]))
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
  const projectLabel =
    displayProjects.map((project) => project.code || project.name).join(' + ') || '添加项目'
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
  const showModelControl =
    Boolean(target) &&
    Boolean(selectedModel) &&
    target?.kind !== 'model' &&
    target?.kind !== 'team' &&
    models.length > 0

  const recipientSections = useMemo(() => {
    const term = recipientQuery.trim().toLowerCase()
    const exactGroup = RECIPIENT_GROUPS.find(
      (group) => term === group.kind || term === group.label.toLowerCase(),
    )
    return RECIPIENT_GROUPS.map((group) => {
      const list = targets.filter((entry) => {
        if (entry.kind !== group.kind) return false
        if (!term) return true
        if (exactGroup) return entry.kind === exactGroup.kind
        return [entry.name, entry.kind, group.label, entry.harness ?? '', entry.bio ?? '']
          .join(' ')
          .toLowerCase()
          .includes(term)
      })
      if (group.kind === 'model') {
        // Keep the OpenCode Go cloud model prominent at the top of the model list.
        list.sort((left, right) => {
          const leftGo = describeTargetSource(left, modelCatalog).isOpenCodeGo ? 1 : 0
          const rightGo = describeTargetSource(right, modelCatalog).isOpenCodeGo ? 1 : 0
          return rightGo - leftGo
        })
      }
      return { ...group, list }
    }).filter((group) => group.list.length > 0)
  }, [targets, recipientQuery, modelCatalog])

  const suggestType = suggest?.type ?? null
  const suggestQuery = suggest?.query ?? ''

  const options = useMemo<SuggestOption[]>(() => {
    if (!suggestType) return EMPTY_OPTIONS
    const query = suggestQuery.trim().toLowerCase()
    if (suggestType === 'slash') {
      return COMMANDS.filter(
        (command) =>
          !query ||
          command.name.slice(1).includes(query) ||
          command.label.toLowerCase().includes(query) ||
          command.keywords.toLowerCase().includes(query),
      ).map((command) => ({
        key: `cmd:${command.name}`,
        group: '命令',
        kind: 'command' as const,
        label: command.name,
        hint: `${command.label} · ${command.detail}`,
        insert: '',
        command: command.name,
        icon: command.icon,
      }))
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
    return [...projectOptions, ...targetOptions, ...conversationOptions]
  }, [suggestType, suggestQuery, projects, targets, conversations])

  const activeIndex =
    suggest && options.length
      ? Math.min(Math.max(0, suggest.index), options.length - 1)
      : 0
  const activeOption = suggest && options.length ? options[activeIndex] ?? null : null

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
    if (next && composeRef.current?.contains(next)) return
    suppressRef.current = null
    setSuggest(null)
  }

  const openProjectMenu = () => {
    setSuggest(null)
    const storedDraftNow = store.getState().drafts[activeTab] as
      | (DraftState & { projectScopeKnown?: boolean })
      | undefined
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

  const submit = () => {
    const studioState = store.getState()
    const storedLatest = studioState.drafts[activeTab] as
      | (DraftState & { projectScopeKnown?: boolean })
      | undefined
    const submitProjection = isDraft ? null : studioState.projections[activeTab] ?? projection
    const submitRestored =
      !isDraft && !storedLatest && submitProjection
        ? restoredConversationTurn(submitProjection)
        : null
    const latestBase = storedLatest ?? draft
    const latest = submitRestored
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
    if (readOnly) {
      actions.showToast('当前会话只读', readOnlyReason || undefined, 'warn')
      return
    }
    if (sending) return
    if (!body) {
      actions.showToast('还没有内容', '先写下要发送的消息。', 'warn')
      textareaRef.current?.focus({ preventScroll: true })
      return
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
      actions.showToast('没有可用目标', '请先在设置中配置模型、引擎、Agent 或 Bot。', 'warn')
      return
    }
    const routeForSend = effectiveRouteFor(targetForSend, latest.route)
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
    const overrides: Partial<DraftState> = {}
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
    const modelsForSend =
      targetForSend.kind !== 'team' ? targetForSend.models ?? [] : []
    if (targetForSend.kind === 'team') {
      if (latest.modelId !== null) overrides.modelId = null
    } else {
      const modelForSend =
        modelsForSend.find((model) => model.id === latest.modelId) ??
        modelsForSend.find((model) => model.id === targetForSend.defaultModelId) ??
        modelsForSend[0] ??
        null
      if (modelForSend && modelForSend.id !== latest.modelId) {
        overrides.modelId = modelForSend.id
      }
    }
    suppressRef.current = null
    setSuggest(null)
    setOpenMenu(null)
    void actions.send(
      activeTab,
      body,
      Object.keys(overrides).length ? overrides : undefined,
    )
  }

  const acceptOption = (option: SuggestOption) => {
    if (!suggest) return
    const latest = store.getState().drafts[activeTab] ?? draft
    const el = textareaRef.current
    const value = el?.value ?? latest.body
    const start = Math.max(0, Math.min(suggest.start, value.length))
    const end = Math.max(start, Math.min(suggest.end, value.length))
    const before = value.slice(0, start)
    const after = value.slice(end)
    suppressRef.current = null
    setSuggest(null)

    const applyBody = (insert = '', patch: Partial<DraftState> = {}) => {
      const nextBody = before + insert + after
      pendingCaretRef.current = before.length + insert.length
      actions.updateDraft(activeTab, { body: nextBody, ...patch })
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
        actions.clearDraft(activeTab)
        window.requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }))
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
        setOpenMenu('target')
        break
      }
      case '/model': {
        applyBody('')
        if (models.length > 1) setOpenMenu('model')
        else if (selectedModel) actions.showToast(`当前模型：${selectedModel.name}`, '当前对象没有可选的其他模型。', 'info')
        else actions.showToast('没有可选模型', '请先在设置中配置模型。', 'warn')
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
    if (event.key === 'Enter' && Date.now() - compositionEndAtRef.current < 60) return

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
      if (
        event.key === 'Tab' ||
        (event.key === 'Enter' &&
          !event.shiftKey &&
          !event.altKey &&
          !event.ctrlKey &&
          !event.metaKey)
      ) {
        if (activeOption) {
          event.preventDefault()
          acceptOption(activeOption)
          return
        }
        setSuggest(null)
        if (event.key === 'Tab') return
      } else if (event.key === 'Escape') {
        event.preventDefault()
        suppressRef.current = { type: suggest.type, start: suggest.start, query: suggest.query }
        setSuggest(null)
        return
      }
    }

    if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault()
      submit()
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
      if (!el) return
      syncSuggest(el.value, el.selectionStart ?? el.value.length)
    })
  }

  const insertToken = (token: '@' | '/') => {
    if (readOnly) return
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

  const handleFiles = (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget
    const list = input.files
    if (!list || !list.length) return
    const current = store.getState().drafts[activeTab] ?? draft
    const result = selectAttachmentFiles({
      files: Array.from(list),
      existing: (current.attachments ?? []) as StudioDraftAttachment[],
      textOnly: targetSource.isOpenCodeGo,
      maxCount: store.getState().capabilities?.limits?.attachments ?? MAX_ATTACHMENT_COUNT,
    })
    if (result.acceptedCount > 0) {
      actions.updateDraft(activeTab, { attachments: result.attachments })
    }
    if (result.issues.length) {
      const detail = result.issues.map((issue) => `${issue.name}：${issue.reason}`).join('；')
      setAttachmentError(detail)
      actions.showToast('附件未添加', detail, 'warn')
    } else {
      setAttachmentError('')
    }
    input.value = ''
    window.requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }))
  }

  const removeAttachment = (id: string) => {
    const current = store.getState().drafts[activeTab] ?? draft
    const next = (current.attachments ?? []).filter((attachment) => attachment.id !== id)
    forgetDraftAttachment(id)
    actions.updateDraft(activeTab, { attachments: next })
    if (next.length === 0) setAttachmentError('')
  }

  const toggleMenu = (key: MenuKey) => {
    setSuggest(null)
    if (key === 'target') setRecipientQuery('')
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

  const selectOpenCodeGo = () => {
    // One-click switch only: never sends the draft. updateDraft records the
    // explicit target pick, which is also remembered for new empty sessions.
    if (!openCodeGoTarget) return
    selectTarget(openCodeGoTarget)
  }

  const selectModel = (modelId: string) => {
    actions.updateDraft(activeTab, { modelId })
    setOpenMenu(null)
    focusTextarea()
  }

  const selectReasoning = (effort: DraftState['reasoningEffort']) => {
    actions.updateDraft(activeTab, { reasoningEffort: effort })
    setOpenMenu(null)
    focusTextarea()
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

  const openProjectTools = () => {
    if (readOnly) return
    actions.setBenchTab('terminal')
  }

  const openRecipient = useCallback((kind: StudioTargetKind, initialQuery?: string) => {
    const group = RECIPIENT_GROUPS.find((entry) => entry.kind === kind)
    setSuggest(null)
    setRecipientQuery(initialQuery ?? group?.label ?? '')
    setOpenMenu('target')
  }, [])

  useImperativeHandle(ref, () => ({
    openRecipient,
    setMode: selectMode,
    focus: () => textareaRef.current?.focus({ preventScroll: true }),
  }))

  const handleRecipientSearchKey = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey)) {
      event.preventDefault()
      event.stopPropagation()
      popRootsRef.current.target
        ?.querySelector<HTMLButtonElement>('[data-pop-item]:not(:disabled)')
        ?.click()
    }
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
  const feedback = lastError
    ? lastError
    : !target && !readOnly
      ? '没有可用目标，请先在设置中配置模型、引擎、Agent 或 Bot。'
      : ''
  const sendDisabled =
    readOnly || sending || !draft.body.trim() || !target || needsProjectAttach || routeTaskBlocked
  const sendTitle = readOnly
    ? readOnlyReason || '当前会话只读'
    : sending
      ? '正在发送…'
      : !target
        ? '没有可用目标'
        : needsProjectAttach
          ? '所选项目尚未加入当前会话，请先应用项目范围'
          : routeTaskBlocked
            ? `${targetAvailability.label}：已阻止工程任务发送；原草稿已保留，请先点击“切换为普通回复”`
            : !draft.body.trim()
              ? '输入内容后发送 · Enter'
              : '发送 · Enter'

  return (
    <div id="bottom" className="conv-bottom">
      {jump ? (
        <button
          type="button"
          className="conv-jump"
          onClick={jump.onClick}
          aria-label="回到最新消息"
          title="回到最新消息"
        >
          <ArrowDown size={14} aria-hidden="true" />
          回到最新
        </button>
      ) : null}
      <GenerationBar projection={projection} tabKey={activeTab} />
      <QueueStrip projection={projection} />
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
            ：原草稿与工程任务意图已保留，发送已禁用，不会自动改为普通回复或发送演示回复。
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
      ) : !readOnly && targetSource.isDemo ? (
        <div
          className="conv-source-banner"
          data-source="demo"
          role="status"
          title={
            targetSource.taskToolReplyDemo
              ? targetSource.detail
              : offerOpenCodeGo && openCodeGoTarget
                ? `${openCodeGoDisplayName(openCodeGoTarget, modelCatalog)} · ${OPENCODE_GO_SOURCE_LABEL}；仅切换不发送，明确选择后才会发往云端。`
                : targetSource.detail
          }
        >
          <FlaskConical size={13} aria-hidden="true" />
          <span className="conv-source-copy">
            <strong>
              {targetSource.taskToolReplyDemo
                ? targetSource.label
                : offerOpenCodeGo
                  ? `演示模式 · 可一键选择 ${openCodeGoDisplayName(openCodeGoTarget, modelCatalog)}`
                  : otherRealModelAvailable
                    ? '演示模型'
                    : '演示模式 · 暂无真实可用模型'}
            </strong>
            <small>
              {targetSource.taskToolReplyDemo
                ? targetSource.detail
                : offerOpenCodeGo
                  ? `当前没有其他真实可用模型；消息由本地离线演示回复。可切换到 ${OPENCODE_GO_SOURCE_LABEL}（仅切换目标，不发送；登录由本机 OpenCode 管理，未在此验证，失败时会提示登录/安装）。`
                  : otherRealModelAvailable
                    ? '当前显式选择了本地演示对象，回复仅在本机生成，不会发送到外部服务。'
                    : '当前没有真实可用模型，消息由本地离线演示回复；导入并启用模型后，新空草稿会默认优先使用真实模型。'}
            </small>
          </span>
          {targetSource.taskToolReplyDemo ? (
            taskCapable ? (
              <button
                type="button"
                className="conv-source-action"
                onClick={() => selectMode('auto')}
                title="切换为工程任务路线，才会使用真实引擎执行"
              >
                切为工程任务
              </button>
            ) : null
          ) : offerOpenCodeGo ? (
            <button
              type="button"
              className="conv-source-action conv-source-action--opencode"
              onClick={selectOpenCodeGo}
              title={`仅切换目标，不发送消息；${OPENCODE_GO_SOURCE_LABEL}，明确选择后发送才会发往云端`}
            >
              选择 {openCodeGoDisplayName(openCodeGoTarget, modelCatalog)}
            </button>
          ) : (
            <button
              type="button"
              className="conv-source-action"
              onClick={() => actions.openSettings('providers')}
            >
              去供应商设置
            </button>
          )}
        </div>
      ) : !readOnly && targetSource.isReal && targetSource.isOpenCodeGo ? (
        <div
          className="conv-source-banner conv-source-banner--real conv-source-banner--opencode"
          data-source="opencode-go"
          role="status"
          title={targetSource.detail}
        >
          <Cloud size={13} aria-hidden="true" />
          <span className="conv-source-copy">
            <strong>来源：{OPENCODE_GO_SOURCE_LABEL}</strong>
            <small>
              {isDirectGoTarget
                ? `${openCodeGoDisplayName(target, modelCatalog)} · 已明确选择，发送将发往云端生成；登录由本机 OpenCode 管理（未在此验证）`
                : `${target?.name ?? ''}${target ? ` ${TARGET_KIND_LABEL[target.kind]}` : ''}${
                    targetSource.modelName ? ` · 底层模型 ${targetSource.modelName}` : ''
                  } · 发送将发往云端生成；登录由本机 OpenCode 管理（未在此验证）`}
            </small>
          </span>
        </div>
      ) : !readOnly && targetSource.isReal ? (
        <div
          className="conv-source-banner conv-source-banner--real"
          data-source="real"
          role="status"
          title={targetSource.detail}
        >
          <ShieldCheck size={13} aria-hidden="true" />
          <span className="conv-source-copy">
            <strong>
              {target &&
              (targetSource.isTaskTool ||
                target.kind === 'team' ||
                target.kind === 'engine' ||
                target.kind === 'agent')
                ? targetSource.label
                : `来源：${targetSource.provider ?? '真实模型'}`}
            </strong>
            <small>
              {target &&
              (targetSource.isTaskTool ||
                target.kind === 'team' ||
                target.kind === 'engine' ||
                target.kind === 'agent')
                ? `${target.name} · ${effectiveRoute === 'task' ? '工程任务路线' : '回复路线'} · ${targetRouteSummary(target)}`
                : `${targetSource.modelName ? `${targetSource.modelName} · ` : ''}真实模型已启用，新空草稿默认使用`}
            </small>
          </span>
        </div>
      ) : null}
      {readOnly ? (
        <div className="conv-readonly" role="status">
          <Lock size={13} aria-hidden="true" />
          <span>{readOnlyReason || '当前会话为只读。'}</span>
        </div>
      ) : null}
      {projectProblem ? (
        <div className="cat-problem conv-problem" role="status">
          {projectProblemText}
        </div>
      ) : null}
      {feedback ? (
        <div className="feedback conv-feedback" role="status">
          {feedback}
          {lastError && targetSource.isOpenCodeGo ? (
            <span className="conv-guide"> {OPENCODE_GO_LOGIN_GUIDE}</span>
          ) : null}
        </div>
      ) : null}

      <div className="compose conv-compose" ref={composeRef}>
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
              ) : (
                <p className="conv-suggest-empty">
                  {suggest.type === 'slash'
                    ? `没有匹配 “/${suggest.query}” 的命令`
                    : `没有匹配 “@${suggest.query}” 的项目、对象或会话`}
                </p>
              )}
            </div>
            <div className="conv-suggest-foot" aria-hidden="true">
              <span>↑↓ 选择</span>
              <span>Enter / Tab 确认</span>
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
              {COMMANDS.map((command) => (
                <Fragment key={command.name}>
                  <code>{command.name}</code>
                  <span>
                    <b>{command.label}</b> · {command.detail}
                  </span>
                </Fragment>
              ))}
              <code>@</code>
              <span>
                <b>引用</b> · 提及项目（同时加入本条范围）、对象或最近会话
              </span>
            </div>
            <p className="conv-help-foot">
              Enter 发送 · Shift Enter 换行 · 输入法合成期间不会发送 · Esc 关闭建议
            </p>
          </div>
        ) : null}

        {attachments.length ? (
          <div className="refs conv-refs" aria-label="草稿附件">
            {attachments.map((attachment) => (
              <span className="ref conv-ref" key={attachment.id} title={`${attachment.name} · ${attachmentStateLabel(attachment)}`}>
                <Paperclip size={12} aria-hidden="true" />
                <span className="ellipsis">{attachment.name}</span>
                {attachment.size != null ? <small>{formatBytes(attachment.size)}</small> : null}
                <small className="conv-ref-state">{attachmentStateLabel(attachment)}</small>
                {!readOnly ? (
                  <button
                    type="button"
                    className="conv-ref-x"
                    onClick={() => removeAttachment(attachment.id)}
                    aria-label={`移除附件 ${attachment.name}`}
                    title="移除附件"
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                ) : null}
              </span>
            ))}
          </div>
        ) : null}
        {attachments.length ? (
          <div className="conv-attach-note" role="status">
            {attachmentCloudNotice(Boolean(targetSource.isOpenCodeGo), target?.name ?? '')}
          </div>
        ) : null}
        {attachmentError ? (
          <div className="conv-attach-note conv-attach-error" role="alert">
            {attachmentError}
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
          onCompositionStart={handleCompositionStart}
          onCompositionEnd={handleCompositionEnd}
          onBlur={handleBlur}
          rows={isDraft ? 3 : 2}
          disabled={readOnly}
          placeholder={readOnly ? readOnlyReason || '当前会话只读' : '输入消息，/ 使用命令，@ 引用上下文…'}
          aria-label="写消息"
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
              aria-label={`发给 ${targetName}，切换对象`}
              title={
                targetSource.isOpenCodeGo
                  ? `${OPENCODE_GO_SOURCE_LABEL} · 发给 ${targetName} · 切换对象`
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
                  {targetSource.isDemo
                    ? '演示'
                    : targetSource.provider ?? targetSource.shortLabel}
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
                aria-label="选择收件人"
                onKeyDown={handlePopKeys}
              >
                <div className="conv-recipient-head">
                  <Search size={16} aria-hidden="true" />
                  <input
                    data-pop-autofocus
                    type="search"
                    value={recipientQuery}
                    onChange={(event) => setRecipientQuery(event.target.value)}
                    onKeyDown={handleRecipientSearchKey}
                    placeholder="搜索模型、引擎、Agent 或 Bot"
                    aria-label="搜索对象"
                    autoComplete="off"
                  />
                  <kbd>Esc</kbd>
                </div>
                <div className="conv-pop-scroll conv-recipient-list">
                  {recipientSections.length ? (
                    recipientSections.map((section) => (
                      <section key={section.kind}>
                        <h3 className="conv-pop-group-label">{section.label}</h3>
                        {section.list.map((entry) => {
                          const checked = Boolean(target && targetKeyOf(entry) === targetKeyOf(target))
                          const entryDirectGo = isDirectOpenCodeGoTarget(entry, modelCatalog)
                          const entrySource = describeTargetSource(entry, modelCatalog)
                          const entryAvailability = targetAvailabilityInfo(entry)
                          const entryUnavailable = entryAvailability.unavailable
                          return (
                            <button
                              key={targetKeyOf(entry)}
                              type="button"
                              role="menuitemradio"
                              aria-checked={checked}
                              data-pop-item
                              data-source={
                                entryUnavailable
                                  ? 'unavailable'
                                  : entrySource.isDemo
                                    ? 'demo'
                                    : entrySource.isOpenCodeGo
                                      ? 'opencode-go'
                                      : 'real'
                              }
                              data-availability={entry.availability?.state ?? 'unknown'}
                              className={`conv-pop-item conv-recipient-row${
                                entrySource.isOpenCodeGo ? ' conv-recipient-row--opencode' : ''
                              }${entryUnavailable ? ' conv-recipient-row--unavailable' : ''}`}
                              title={
                                entryUnavailable
                                  ? entryAvailability.detail
                                  : entrySource.isOpenCodeGo
                                    ? entryDirectGo
                                      ? `${OPENCODE_GO_SOURCE_LABEL} · 明确选择后才会发往云端；登录由本机 OpenCode 管理（未在此验证）`
                                      : entrySource.detail
                                    : entrySource.detail || entry.bio || entry.reason || entry.name
                              }
                              onClick={() => selectTarget(entry)}
                            >
                              <span
                                className={`avatar conv-avatar conv-avatar--${entry.kind}`}
                                aria-hidden="true"
                              >
                                {(() => {
                                  const Glyph = targetMentionIcon(entry.kind)
                                  return <Glyph size={12} />
                                })()}
                              </span>
                              <span className="ellipsis conv-pop-item-name">
                                {entryDirectGo
                                  ? openCodeGoDisplayName(entry, modelCatalog)
                                  : entry.name}
                              </span>
                              <small className="ellipsis">
                                {entryUnavailable
                                  ? `${entryAvailability.label} · 工程任务不可用`
                                  : entrySource.isOpenCodeGo
                                    ? entryDirectGo
                                      ? OPENCODE_GO_SOURCE_LABEL
                                      : `${TARGET_KIND_LABEL[entry.kind]} · ${OPENCODE_GO_SOURCE_LABEL}`
                                    : entrySource.isDemo
                                      ? '演示'
                                      : entrySource.isTaskTool ||
                                          entry.kind === 'team' ||
                                          entry.kind === 'engine' ||
                                          entry.kind === 'agent'
                                        ? `${entrySource.shortLabel} · ${targetRouteSummary(entry)}`
                                        : entrySource.provider
                                          ? `真实 · ${entrySource.provider}`
                                          : entrySource.isReal
                                            ? `真实 · ${entry.harness || TARGET_KIND_LABEL[entry.kind]}`
                                            : entry.harness || TARGET_KIND_LABEL[entry.kind]}
                              </small>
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
                      {targets.length ? '没有匹配的对象' : '没有可用对象，请先在设置中配置模型、引擎、Agent 或 Bot。'}
                    </p>
                  )}
                </div>
              </div>
            ) : null}
          </div>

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
              className="repo-pick conv-repo-pick"
              disabled={readOnly}
              aria-haspopup="dialog"
              aria-expanded={openMenu === 'project'}
              aria-label={`项目范围 · ${projectLabel}`}
              title={`项目范围 · ${projectLabel}`}
              onClick={() => toggleMenu('project')}
            >
              {displayProjects.length ? (
                <ProjectIcon size={15} aria-hidden="true" />
              ) : (
                <FolderGit2 size={15} aria-hidden="true" />
              )}
              <span className="ellipsis">{projectLabel}</span>
              {displayProjects.length ? (
                <ChevronDown size={11} aria-hidden="true" />
              ) : (
                <Plus size={14} aria-hidden="true" />
              )}
            </button>
            {openMenu === 'project' ? (
              <div
                className="conv-pop conv-pop--project"
                ref={(node) => {
                  popRootsRef.current.project = node
                }}
                role="dialog"
                aria-label="项目范围"
                onKeyDown={handlePopKeys}
              >
                <div className="conv-pop-title">项目范围</div>
                <div className="conv-pop-scroll">
                  {projects.length ? (
                    projects.map((project) => {
                      const checked = stagedProjectIds.includes(project.id)
                      const alreadyMember = !isDraft && Boolean(projection) && existingMemberIds.has(project.id)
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
                      还没有登记项目。无项目也可以直接问答；工程任务需要先登记并选择项目。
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
                      {projectBusy ? '正在加入会话…' : '应用范围'}
                    </button>
                  </div>
                </div>
              </div>
            ) : null}
          </div>

          <button
            type="button"
            className="project-trigger conv-project-trigger"
            disabled={readOnly}
            title="操作项目 · 打开工作台终端"
            aria-label="操作项目"
            onClick={openProjectTools}
          >
            <Terminal size={15} aria-hidden="true" />
            <span>操作项目</span>
          </button>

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
            title="添加附件（发送时上传到本地 Relay）"
            aria-label="添加附件"
            onClick={() => fileInputRef.current?.click()}
          >
            <Paperclip size={17} aria-hidden="true" />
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
          <button
            type="button"
            className="send"
            disabled={sendDisabled}
            title={sendTitle}
            aria-label={sendTitle}
            onClick={submit}
          >
            {sending ? (
              <span className="spinner conv-send-spinner" aria-hidden="true" />
            ) : (
              <ArrowUp size={19} aria-hidden="true" />
            )}
          </button>
        </div>
      </div>

      <div className="underbar between conv-underbar">
        <div className="row conv-under-main">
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
                title="本次输入方式"
                onClick={() => toggleMenu('intent')}
              >
                <ShieldCheck size={14} aria-hidden="true" />
                <span className="ellipsis">{MODE_META[currentMode].label}</span>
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
                            <small>{MODE_META[mode].hint}</small>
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

          {showModelControl ? (
            <div
              className="conv-dd conv-under-dd"
              ref={(node) => {
                popRootsRef.current.model = node
              }}
            >
              {models.length > 1 ? (
                <>
                  <button
                    ref={(node) => {
                      popTriggersRef.current.model = node
                    }}
                    type="button"
                    className="conv-under-chip model"
                    disabled={readOnly}
                    aria-haspopup="menu"
                    aria-expanded={openMenu === 'model'}
                    title={`底层模型 · ${selectedModel?.name ?? ''}`}
                    onClick={() => toggleMenu('model')}
                  >
                    <span className="ellipsis">{selectedModel?.name ?? '更换模型'}</span>
                    <ChevronDown size={11} aria-hidden="true" />
                  </button>
                  {openMenu === 'model' ? (
                    <div
                      className="conv-pop conv-pop--model"
                      ref={(node) => {
                        popRootsRef.current.model = node
                      }}
                      role="menu"
                      aria-label="选择模型"
                      onKeyDown={handlePopKeys}
                    >
                      <div className="conv-pop-title">{targetName} · 底层模型</div>
                      <div className="conv-pop-scroll">
                        {models.map((model) => {
                          const checked = selectedModel?.id === model.id
                          const modelSource = describeTargetSource(target, modelCatalog, model.id)
                          return (
                            <button
                              key={model.id}
                              type="button"
                              role="menuitemradio"
                              aria-checked={checked}
                              data-pop-item
                              data-source={modelSource.isDemo ? 'demo' : 'real'}
                              className="conv-pop-item"
                              onClick={() => selectModel(model.id)}
                            >
                              <span className="ellipsis conv-pop-item-name">{model.name}</span>
                              <small>
                                {modelSource.isOpenCodeGo
                                  ? OPENCODE_GO_SOURCE_LABEL
                                  : modelSource.isDemo
                                    ? '演示'
                                    : modelSource.provider ?? '真实'}
                                {model.contextWindow
                                  ? ` · ${formatTokens(model.contextWindow)} ctx`
                                  : ''}
                              </small>
                              {checked ? (
                                <Check size={14} className="conv-check" aria-hidden="true" />
                              ) : null}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  ) : null}
                </>
              ) : (
                <span
                  className="conv-under-chip conv-under-static model"
                  title={`本轮模型 · ${selectedModel?.name ?? ''}`}
                >
                  <span className="ellipsis">{selectedModel?.name}</span>
                </span>
              )}
            </div>
          ) : null}

          {reasoningAdjustable ? (
            <div
              className="conv-dd conv-under-dd"
              ref={(node) => {
                popRootsRef.current.reasoning = node
              }}
            >
              <button
                ref={(node) => {
                  popTriggersRef.current.reasoning = node
                }}
                type="button"
                className="conv-under-chip cat-effort"
                disabled={readOnly}
                aria-haspopup="menu"
                aria-expanded={openMenu === 'reasoning'}
                title="调整后续消息的推理强度"
                onClick={() => toggleMenu('reasoning')}
              >
                <span className="ellipsis">
                  推理 · {REASONING_LABEL[currentReasoning] ?? currentReasoning}
                </span>
                <ChevronDown size={11} aria-hidden="true" />
              </button>
              {openMenu === 'reasoning' ? (
                <div
                  className="conv-pop conv-pop--reasoning"
                  ref={(node) => {
                    popRootsRef.current.reasoning = node
                  }}
                  role="menu"
                  aria-label="推理强度"
                  onKeyDown={handlePopKeys}
                >
                  <div className="conv-pop-title">推理强度 · 本会话后续消息</div>
                  <div className="conv-pop-scroll">
                    {reasoningChoices.map((effort) => {
                      const checked = currentReasoning === effort
                      return (
                        <button
                          key={effort}
                          type="button"
                          role="menuitemradio"
                          aria-checked={checked}
                          data-pop-item
                          className="conv-pop-item"
                          onClick={() => selectReasoning(effort)}
                        >
                          <span className="conv-pop-item-text">
                            <span className="conv-pop-item-name">
                              {REASONING_LABEL[effort] ?? effort}
                            </span>
                            <small>{REASONING_HINT[effort] ?? ''}</small>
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
          ) : reasoningFixed ? (
            <small className="cat-fixed conv-fixed-effort" title="该模型使用固定推理强度">
              固定推理
            </small>
          ) : null}
        </div>
        <div className="row conv-under-hint">
          <small>Enter 发送 · Shift Enter 换行</small>
        </div>
      </div>
    </div>
  )
})

export default Composer
