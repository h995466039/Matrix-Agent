import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import {
  ArrowDown,
  ArrowUp,
  AtSign,
  BookOpen,
  Bot,
  Boxes,
  Check,
  ChevronDown,
  CircleHelp,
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
  Search,
  ShieldCheck,
  Slash,
  Users,
  Workflow,
  Wrench,
  X,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import type { ConversationProjection, Project, StudioTarget, StudioTargetKind } from '../../types'
import { newClientKey } from '../../api'
import { useStudio, useStudioActions, useStudioStore } from '../store'
import {
  findTarget,
  formatShortTime,
  isDraftKey,
  isTargetReplyCapable,
  isTargetTaskCapable,
  pickDefaultTarget,
  targetInitials,
  targetKeyOf,
  type DraftAttachment,
  type DraftState,
} from '../types'
import { GenerationBar, QueueStrip } from './StatusBars'
import {
  CONTEXT_HINT,
  CONTEXT_LABEL,
  EMPTY_DRAFT,
  EMPTY_IDS,
  INTENT_LABEL,
  REASONING_LABEL,
  TARGET_KIND_LABEL,
  TARGET_KIND_ORDER,
  effectiveRouteFor,
  formatBytes,
  formatTokens,
  isReadOnlyProjection,
  patchForTargetSelection,
  readOnlyReasonFor,
} from './helpers'

export interface ComposerProps {
  activeTab: string
  projection: ConversationProjection | null
  jump?: { onClick: () => void }
}

type MenuKey = 'target' | 'project' | 'model' | 'reasoning' | 'context' | 'help'
type TriggerType = 'slash' | 'mention'
type CommandName =
  | '/new'
  | '/clear'
  | '/help'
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
    name: '/project',
    label: '选择项目',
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

const CONTEXT_OPTIONS: Array<{
  value: 'thread' | 'latest' | 'fresh'
  label: string
  hint: string
}> = [
  { value: 'thread', label: CONTEXT_LABEL.thread, hint: CONTEXT_HINT.thread },
  { value: 'latest', label: CONTEXT_LABEL.latest, hint: CONTEXT_HINT.latest },
  { value: 'fresh', label: CONTEXT_LABEL.fresh, hint: CONTEXT_HINT.fresh },
]

const REASONING_HINT: Record<string, string> = {
  auto: '由目标与模型决定',
  low: '更快、更少推理',
  medium: '平衡速度与质量',
  high: '投入更多推理',
}

const EMPTY_OPTIONS: SuggestOption[] = []

function targetMentionIcon(kind: StudioTargetKind): LucideIcon {
  if (kind === 'agent' || kind === 'team') return Users
  if (kind === 'bot') return Bot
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
        : event.key === 'ArrowDown'
          ? (index + 1 + items.length) % items.length
          : (index - 1 + items.length) % items.length
  items[next]?.focus()
}

export default function Composer({ activeTab, projection, jump }: ComposerProps) {
  const actions = useStudioActions()
  const store = useStudioStore()
  const isDraft = isDraftKey(activeTab)
  const storedDraft = useStudio((state) => (state.activeTab ? state.drafts[state.activeTab] ?? null : null))
  const targets = useStudio((state) => state.targets)
  const projects = useStudio((state) => state.projects)
  const conversations = useStudio((state) => state.conversations)
  const sending = useStudio((state) => state.sending)
  const lastError = useStudio((state) => state.lastError)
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

  const loading = !isDraft && !projection
  const projectionReadOnly = !isDraft && isReadOnlyProjection(projection)
  const readOnly = !isDraft && (loading || projectionReadOnly)
  const readOnlyReason = isDraft
    ? ''
    : loading
      ? '正在载入会话，暂不能发送…'
      : readOnlyReasonFor(projection) || (projectionReadOnly ? '当前会话为只读。' : '')

  const target = findTarget(targets, draft.targetKey) ?? pickDefaultTarget(targets)
  const effectiveRoute = effectiveRouteFor(target, draft.route)
  const replyCapable = isTargetReplyCapable(target)
  const taskCapable = isTargetTaskCapable(target)
  const attachments = draft.attachments ?? []
  const draftProjectIds = draft.projectIds ?? EMPTY_IDS
  const selectedProjects = useMemo(
    () =>
      draftProjectIds
        .map((id) => projects.find((project) => project.id === id))
        .filter((project): project is Project => Boolean(project)),
    [projects, draftProjectIds],
  )
  const models = target && target.kind !== 'team' ? target.models ?? [] : []
  const selectedModel =
    models.find((model) => model.id === draft.modelId) ??
    models.find((model) => model.id === target?.defaultModelId) ??
    models[0] ??
    null
  const reasoningOptions = target && target.kind !== 'team' ? target.reasoningOptions ?? [] : []
  const reasoningChoices = useMemo(
    () => Array.from(new Set<DraftState['reasoningEffort']>(['auto', ...reasoningOptions])),
    [reasoningOptions],
  )
  const showReasoning = reasoningChoices.length > 1
  const currentReasoning: DraftState['reasoningEffort'] = reasoningChoices.includes(
    draft.reasoningEffort,
  )
    ? draft.reasoningEffort
    : 'auto'
  const contextLabel = CONTEXT_LABEL[draft.contextMode] ?? draft.contextMode
  const projectLabel =
    selectedProjects.map((project) => project.code || project.name).join(' + ') || '选择项目'
  const ProjectIcon = selectedProjects.length >= 2 ? GitFork : FolderGit2
  const targetName = target?.name ?? '选择对象'

  const intentChipLabel =
    draft.intent === 'plan'
      ? INTENT_LABEL.plan
      : effectiveRoute === 'task' && draft.intent === 'inspect'
        ? INTENT_LABEL.inspect
        : ''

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
      setOpenMenu(null)
    },
    [openMenu],
  )

  useEffect(() => {
    if (!openMenu) return
    const focusId = window.requestAnimationFrame(() => {
      const root = popRootsRef.current[openMenu]
      const first = root?.querySelector<HTMLElement>(
        '[data-pop-item]:not(:disabled), button:not(:disabled)',
      )
      first?.focus({ preventScroll: true })
    })
    const onPointerDown = (event: PointerEvent) => {
      const root = popRootsRef.current[openMenu]
      if (root && !root.contains(event.target as Node)) setOpenMenu(null)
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
  }, [openMenu, closeMenu])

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
    const next = Math.min(Math.max(el.scrollHeight, 48), 220)
    el.style.height = `${next}px`
  }, [draft.body])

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

  const submit = () => {
    const latest = store.getState().drafts[activeTab] ?? draft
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
    const targetForSend = findTarget(targets, latest.targetKey) ?? pickDefaultTarget(targets)
    if (!targetForSend) {
      actions.showToast('没有可用目标', '请先在设置中配置模型、引擎、Agent 或 Bot。', 'warn')
      return
    }
    const routeForSend = effectiveRouteFor(targetForSend, latest.route)
    if (routeForSend === 'task' && (latest.projectIds ?? []).length === 0) {
      actions.showToast('工程任务需要项目', '请先选择至少一个项目，或切换为普通回复。', 'warn')
      setSuggest(null)
      setOpenMenu('project')
      return
    }
    const overrides: Partial<DraftState> = {}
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
        patch.projectIds = [...(latest.projectIds ?? []), option.projectId]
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
    const existing = current.attachments ?? []
    const additions: DraftAttachment[] = Array.from(list).map((file) => ({
      id: newClientKey('att'),
      name: file.name,
      size: file.size,
      ...(file.type ? { mime: file.type } : {}),
      state: 'local',
    }))
    actions.updateDraft(activeTab, { attachments: [...existing, ...additions].slice(0, 12) })
    input.value = ''
    window.requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }))
  }

  const removeAttachment = (id: string) => {
    const current = store.getState().drafts[activeTab] ?? draft
    actions.updateDraft(activeTab, {
      attachments: (current.attachments ?? []).filter((attachment) => attachment.id !== id),
    })
  }

  const toggleMenu = (key: MenuKey) => {
    setSuggest(null)
    setOpenMenu((current) => (current === key ? null : key))
  }

  const selectTarget = (nextTarget: StudioTarget) => {
    actions.updateDraft(activeTab, patchForTargetSelection(nextTarget, draft))
    closeMenu(true)
  }

  const selectModel = (modelId: string) => {
    actions.updateDraft(activeTab, { modelId })
    closeMenu(true)
  }

  const selectReasoning = (effort: DraftState['reasoningEffort']) => {
    actions.updateDraft(activeTab, { reasoningEffort: effort })
    closeMenu(true)
  }

  const selectContext = (contextMode: DraftState['contextMode']) => {
    actions.updateDraft(activeTab, { contextMode })
    closeMenu(true)
  }

  const toggleProject = (projectId: string) => {
    const current = store.getState().drafts[activeTab] ?? draft
    const ids = current.projectIds ?? []
    const next = ids.includes(projectId)
      ? ids.filter((id) => id !== projectId)
      : [...ids, projectId]
    actions.updateDraft(activeTab, { projectIds: next })
  }

  const clearProjects = () => {
    actions.updateDraft(activeTab, { projectIds: [] })
  }

  const setRoute = (route: DraftState['route']) => {
    if (route === 'task') {
      if (!taskCapable) return
      actions.updateDraft(activeTab, {
        route: 'task',
        intent: ['auto', 'inspect', 'plan'].includes(draft.intent) ? draft.intent : 'auto',
      })
    } else {
      if (!replyCapable) return
      actions.updateDraft(activeTab, {
        route: 'reply',
        intent: draft.intent === 'plan' ? 'plan' : 'ask',
      })
    }
  }

  const clearIntent = () => {
    actions.updateDraft(activeTab, { intent: effectiveRoute === 'task' ? 'auto' : 'ask' })
  }

  const projectProblem = effectiveRoute === 'task' && draftProjectIds.length === 0 && !readOnly
  const feedback = lastError
    ? lastError
    : !target && !readOnly
      ? '没有可用目标，请先在设置中配置模型、引擎、Agent 或 Bot。'
      : ''
  const sendDisabled = readOnly || sending || !draft.body.trim() || !target
  const sendTitle = readOnly
    ? readOnlyReason || '当前会话只读'
    : sending
      ? '正在发送…'
      : !target
        ? '没有可用目标'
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
      {readOnly ? (
        <div className="conv-readonly" role="status">
          <Lock size={13} aria-hidden="true" />
          <span>{readOnlyReason || '当前会话为只读。'}</span>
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
              Enter 发送 · Shift+Enter 换行 · 输入法合成期间不会发送 · Esc 关闭建议
            </p>
          </div>
        ) : null}

        {attachments.length ? (
          <div className="refs conv-refs" aria-label="草稿附件">
            {attachments.map((attachment) => (
              <span className="ref conv-ref" key={attachment.id} title={attachment.name}>
                <Paperclip size={12} aria-hidden="true" />
                <span className="ellipsis">{attachment.name}</span>
                {attachment.size != null ? <small>{formatBytes(attachment.size)}</small> : null}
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
          <div className="conv-attach-note">
            附件仅保留在本地草稿，尚未接入上传服务；发送时不会携带文件内容。
          </div>
        ) : null}

        {projectProblem ? (
          <div className="cat-problem conv-problem" role="status">
            工程任务需要至少选择一个项目，请点击下方项目选择，或切换为普通回复。
          </div>
        ) : null}
        {feedback ? (
          <div className="feedback conv-feedback" role="status">
            {feedback}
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
          rows={2}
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
              aria-haspopup="menu"
              aria-expanded={openMenu === 'target'}
              aria-label={`发给 ${targetName}，切换对象`}
              title={`发给 ${targetName} · 切换对象`}
              onClick={() => toggleMenu('target')}
            >
              <span
                className={`avatar conv-avatar conv-avatar--${target ? target.kind : 'assistant'}`}
                aria-hidden="true"
              >
                {targetInitials(target?.name ?? '?')}
              </span>
              <span className="ellipsis">{targetName}</span>
              {target ? <small>{target.harness || TARGET_KIND_LABEL[target.kind]}</small> : null}
              <ChevronDown size={11} aria-hidden="true" />
            </button>
            {openMenu === 'target' ? (
              <div
                className="conv-pop conv-pop--target"
                role="menu"
                aria-label="选择收件人"
                onKeyDown={handlePopKeys}
              >
                <div className="conv-pop-title">发给谁 · 按类型</div>
                <div className="conv-pop-scroll">
                  {TARGET_KIND_ORDER.map((kind) => {
                    const list = targets.filter((entry) => entry.kind === kind)
                    if (!list.length) return null
                    return (
                      <div className="conv-pop-group" key={kind}>
                        <div className="conv-pop-group-label">{TARGET_KIND_LABEL[kind]}</div>
                        {list.map((entry) => {
                          const checked = !!target && targetKeyOf(entry) === targetKeyOf(target)
                          return (
                            <button
                              key={targetKeyOf(entry)}
                              type="button"
                              role="menuitemradio"
                              aria-checked={checked}
                              data-pop-item
                              className="conv-pop-item"
                              title={entry.bio || entry.reason || entry.name}
                              onClick={() => selectTarget(entry)}
                            >
                              <span
                                className={`avatar conv-avatar conv-avatar--${entry.kind}`}
                                aria-hidden="true"
                              >
                                {targetInitials(entry.name)}
                              </span>
                              <span className="ellipsis conv-pop-item-name">{entry.name}</span>
                              <small>{entry.harness || TARGET_KIND_LABEL[entry.kind]}</small>
                              {checked ? (
                                <Check size={14} className="conv-check" aria-hidden="true" />
                              ) : null}
                            </button>
                          )
                        })}
                      </div>
                    )
                  })}
                  {!targets.length ? (
                    <p className="conv-pop-empty">
                      没有可用对象。请先在设置中配置模型、引擎、Agent 或 Bot。
                    </p>
                  ) : null}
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
              aria-haspopup="menu"
              aria-expanded={openMenu === 'project'}
              aria-label={`项目范围 · ${projectLabel}`}
              title={`项目范围 · ${projectLabel}`}
              onClick={() => toggleMenu('project')}
            >
              <ProjectIcon size={15} aria-hidden="true" />
              <span className="ellipsis">{projectLabel}</span>
              <ChevronDown size={11} aria-hidden="true" />
            </button>
            {openMenu === 'project' ? (
              <div
                className="conv-pop conv-pop--project"
                role="menu"
                aria-label="选择项目范围"
                aria-multiselectable="true"
                onKeyDown={handlePopKeys}
              >
                <div className="conv-pop-title">
                  本条项目范围（可多选） · 已选 {draftProjectIds.length}
                </div>
                <div className="conv-pop-scroll">
                  {projects.length ? (
                    projects.map((project) => {
                      const checked = draftProjectIds.includes(project.id)
                      return (
                        <button
                          key={project.id}
                          type="button"
                          role="menuitemcheckbox"
                          aria-checked={checked}
                          data-pop-item
                          className="conv-pop-item conv-pop-item--project"
                          title={`${project.code} · ${project.name}${
                            project.branch ? ` · ${project.branch}` : ''
                          }`}
                          onClick={() => toggleProject(project.id)}
                        >
                          <span className="conv-pop-check" aria-hidden="true">
                            {checked ? <Check size={11} /> : null}
                          </span>
                          <span className="conv-pop-item-text">
                            <span className="ellipsis conv-pop-item-name">{project.name}</span>
                            <small>{[project.code, project.branch].filter(Boolean).join(' · ')}</small>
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
                <div className="conv-pop-footer">
                  <span>工程任务至少选择 1 个项目</span>
                  {draftProjectIds.length ? (
                    <button
                      type="button"
                      className="conv-pop-clear"
                      data-pop-item
                      onClick={clearProjects}
                    >
                      清空
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>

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
            title="添加附件（仅记录在本地草稿）"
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

        <div className="underbar between conv-underbar">
          <div className="row conv-under-main">
            <div className="conv-route" role="group" aria-label="发送方式">
              <button
                type="button"
                aria-pressed={effectiveRoute === 'reply'}
                disabled={readOnly || !replyCapable}
                title={
                  replyCapable
                    ? '普通回复：直接生成一条回答'
                    : '当前对象不支持普通回复'
                }
                onClick={() => setRoute('reply')}
              >
                普通回复
              </button>
              <button
                type="button"
                aria-pressed={effectiveRoute === 'task'}
                disabled={readOnly || !taskCapable}
                title={
                  taskCapable
                    ? '工程任务：进入调度并追踪交付'
                    : '当前对象不支持工程任务，请选择 Agent、引擎或 Matrix 协作'
                }
                onClick={() => setRoute('task')}
              >
                工程任务
              </button>
            </div>

            {models.length > 0 ? (
              models.length > 1 ? (
                <div
                  className="conv-dd conv-under-dd"
                  ref={(node) => {
                    popRootsRef.current.model = node
                  }}
                >
                  <button
                    ref={(node) => {
                      popTriggersRef.current.model = node
                    }}
                    type="button"
                    className="conv-under-chip"
                    disabled={readOnly}
                    aria-haspopup="menu"
                    aria-expanded={openMenu === 'model'}
                    title="本轮使用的模型"
                    onClick={() => toggleMenu('model')}
                  >
                    <Cpu size={13} aria-hidden="true" />
                    <span className="ellipsis">{selectedModel?.name ?? '选择模型'}</span>
                    <ChevronDown size={11} aria-hidden="true" />
                  </button>
                  {openMenu === 'model' ? (
                    <div
                      className="conv-pop"
                      role="menu"
                      aria-label="选择模型"
                      onKeyDown={handlePopKeys}
                    >
                      <div className="conv-pop-title">本轮模型</div>
                      <div className="conv-pop-scroll">
                        {models.map((model) => {
                          const checked = selectedModel?.id === model.id
                          return (
                            <button
                              key={model.id}
                              type="button"
                              role="menuitemradio"
                              aria-checked={checked}
                              data-pop-item
                              className="conv-pop-item"
                              onClick={() => selectModel(model.id)}
                            >
                              <span className="ellipsis conv-pop-item-name">{model.name}</span>
                              {model.contextWindow ? (
                                <small>{formatTokens(model.contextWindow)} ctx</small>
                              ) : null}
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
              ) : (
                <span
                  className="conv-under-chip conv-under-static"
                  title={`本轮模型 · ${selectedModel?.name ?? ''}`}
                >
                  <Cpu size={13} aria-hidden="true" />
                  <span className="ellipsis">{selectedModel?.name}</span>
                </span>
              )
            ) : null}

            {showReasoning ? (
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
                  className="conv-under-chip"
                  disabled={readOnly}
                  aria-haspopup="menu"
                  aria-expanded={openMenu === 'reasoning'}
                  title="本轮推理强度"
                  onClick={() => toggleMenu('reasoning')}
                >
                  <span className="ellipsis">推理：{REASONING_LABEL[currentReasoning] ?? currentReasoning}</span>
                  <ChevronDown size={11} aria-hidden="true" />
                </button>
                {openMenu === 'reasoning' ? (
                  <div
                    className="conv-pop"
                    role="menu"
                    aria-label="选择推理强度"
                    onKeyDown={handlePopKeys}
                  >
                    <div className="conv-pop-title">推理强度</div>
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
            ) : null}

            <div
              className="conv-dd conv-under-dd"
              ref={(node) => {
                popRootsRef.current.context = node
              }}
            >
              <button
                ref={(node) => {
                  popTriggersRef.current.context = node
                }}
                type="button"
                className="conv-under-chip"
                disabled={readOnly}
                aria-haspopup="menu"
                aria-expanded={openMenu === 'context'}
                title={`上下文：${CONTEXT_HINT[draft.contextMode] ?? contextLabel}`}
                onClick={() => toggleMenu('context')}
              >
                <span className="ellipsis">上下文：{contextLabel}</span>
                <ChevronDown size={11} aria-hidden="true" />
              </button>
              {openMenu === 'context' ? (
                <div
                  className="conv-pop"
                  role="menu"
                  aria-label="选择上下文模式"
                  onKeyDown={handlePopKeys}
                >
                  <div className="conv-pop-title">本条上下文</div>
                  <div className="conv-pop-scroll">
                    {CONTEXT_OPTIONS.map((option) => {
                      const checked = draft.contextMode === option.value
                      return (
                        <button
                          key={option.value}
                          type="button"
                          role="menuitemradio"
                          aria-checked={checked}
                          data-pop-item
                          className="conv-pop-item"
                          onClick={() => selectContext(option.value)}
                        >
                          <span className="conv-pop-item-text">
                            <span className="conv-pop-item-name">{option.label}</span>
                            <small>{option.hint}</small>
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

            {intentChipLabel ? (
              <button
                type="button"
                className="conv-chip"
                disabled={readOnly}
                title={`${intentChipLabel} · 点击取消`}
                aria-label={`取消${intentChipLabel}`}
                onClick={clearIntent}
              >
                <ShieldCheck size={12} aria-hidden="true" />
                {intentChipLabel}
                <X size={11} aria-hidden="true" />
              </button>
            ) : null}
          </div>
          <div className="conv-under-hint">
            <small>
              Enter 发送 · Shift+Enter 换行
              {selectedProjects.length ? ` · 已选 ${selectedProjects.length} 个项目` : ''}
            </small>
          </div>
        </div>
      </div>
    </div>
  )
}
