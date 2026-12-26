import { useCallback, useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react'
import {
  CircleAlert,
  ImagePlus,
  LoaderCircle,
  MessageSquare,
  Paperclip,
  Plus,
  RefreshCw,
  Send,
  Settings,
  Square,
  X,
} from 'lucide-react'
import {
  ApiClientError,
  apiErrorMessage,
  attachStudioProjects,
  createStudioConversation,
  deleteConversationInput,
  getStudioCapabilities,
  getStudioContextEstimate,
  listStudioTargets,
  newClientKey,
  regenerateStudioGeneration,
  stopStudioGeneration,
  submitStudioInput,
  uploadAttachment,
} from '../../api'
import type {
  ConversationMember,
  ConversationProjection,
  ConversationRecipient,
  Locale,
  Project,
  StudioCapabilities,
  StudioGeneration,
  StudioInput,
  StudioIntent,
  StudioReasoningEffort,
  StudioRoute,
  StudioSelectedTarget,
  StudioTarget,
  StudioTiming,
  UserInput,
  WorkConversationItem,
} from '../../types'
import {
  inputStateLabel,
  recipientLabel,
  requestedActionLabel,
} from '../conversations/model'
import { StudioSettings } from './StudioSettings'
import { StudioP1Panel } from './p1/StudioP1Panels'
import { StudioP2Panel } from './p2/StudioP2Panels'
import {
  normalizeReasoningEffortToken,
  reasoningLabel as reasoningEffortLabel,
} from '../../studio/reasoning'
import './studio.css'

function t(locale: Locale, zh: string, en: string): string {
  return locale === 'zh' ? zh : en
}

const REPLY_KINDS: StudioSelectedTarget['kind'][] = ['model', 'agent', 'bot', 'team']
const TASK_KINDS: StudioSelectedTarget['kind'][] = ['agent', 'engine', 'team']
const TERMINAL_STATES = new Set<StudioGeneration['state']>(['completed', 'stopped', 'failed', 'interrupted'])
const LIVE_GENERATION_STATES = new Set<string>(['queued', 'streaming', 'stopping'])
const USER_INPUT_STATES = new Set<UserInput['state']>([
  'accepted',
  'queued',
  'delivered',
  'applied',
  'rejected',
  'canceled',
  'unknown',
])
const STUDIO_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp']
const MAX_STUDIO_IMAGES = 4
const MAX_STUDIO_IMAGE_BYTES = 8 * 1024 * 1024
const CONTEXT_ESTIMATE_DEBOUNCE_MS = 450
const STUDIO_DRAFT_PREFIX = 'relay.studio.draft.v1.'

interface StudioPersistedDraft {
  body: string
  targetKey?: string
  taskTargetKey?: string
  reasoningEffort?: StudioReasoningEffort
  route?: StudioRoute
  projectIds?: string[]
  intent?: StudioIntent
  timing?: StudioTiming
  attachmentIds?: string[]
  savedAt?: string
}

function studioDraftStorageKey(conversationId?: string): string {
  return `${STUDIO_DRAFT_PREFIX}${conversationId || 'home'}`
}

function storedStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0))]
}

function readStudioDraft(conversationId?: string): StudioPersistedDraft | null {
  try {
    const raw = window.localStorage.getItem(studioDraftStorageKey(conversationId))
    if (!raw) return null
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const record = value as Record<string, unknown>
    const draft: StudioPersistedDraft = {
      body: typeof record.body === 'string' ? record.body : '',
    }
    if (typeof record.targetKey === 'string' && record.targetKey.trim()) draft.targetKey = record.targetKey
    if (typeof record.taskTargetKey === 'string' && record.taskTargetKey.trim()) draft.taskTargetKey = record.taskTargetKey
    const storedReasoningEffort = normalizeReasoningEffortToken(record.reasoningEffort)
    if (storedReasoningEffort) {
      draft.reasoningEffort = storedReasoningEffort
    }
    if (record.route === 'reply' || record.route === 'task') draft.route = record.route
    const projectIds = storedStringList(record.projectIds)
    if (projectIds.length) draft.projectIds = projectIds
    if (record.intent === 'auto' || record.intent === 'ask' || record.intent === 'inspect' || record.intent === 'plan') {
      draft.intent = record.intent
    }
    if (record.timing === 'auto' || record.timing === 'after_turn' || record.timing === 'steer') {
      draft.timing = record.timing
    }
    const attachmentIds = storedStringList(record.attachmentIds)
    if (attachmentIds.length) draft.attachmentIds = attachmentIds
    if (typeof record.savedAt === 'string') draft.savedAt = record.savedAt
    if (!draft.body && !draft.attachmentIds?.length) return null
    return draft
  } catch {
    return null
  }
}

function writeStudioDraft(conversationId: string | undefined, draft: StudioPersistedDraft): void {
  const key = studioDraftStorageKey(conversationId)
  try {
    if (!draft.body && !draft.attachmentIds?.length) {
      window.localStorage.removeItem(key)
      return
    }
    window.localStorage.setItem(key, JSON.stringify({ ...draft, savedAt: new Date().toISOString() }))
  } catch {
    // Storage may be unavailable or over quota; memory state remains authoritative.
  }
}

function clearStudioDraft(conversationId?: string): void {
  try {
    window.localStorage.removeItem(studioDraftStorageKey(conversationId))
  } catch {
    // ignore storage failures
  }
}

interface StudioDraftImage {
  localId: string
  file: File
  name: string
  size: number
  previewUrl: string
  state: 'uploading' | 'ready' | 'failed'
  key: string
  attachmentId?: string
  error?: string
}

interface ComposeTargetInfo {
  target: StudioTarget | null
  reasoningChoices: StudioReasoningEffort[]
  supportsImages: boolean
}

function reasoningChoicesOf(target: StudioTarget | null): StudioReasoningEffort[] {
  if (!target) return []
  const descriptor = target.defaultModelId
    ? target.models.find((model) => model.id === target.defaultModelId)
    : target.models[0]
  const raw = descriptor?.reasoningOptions ?? target.reasoningOptions ?? []
  if (!Array.isArray(raw)) return []
  const choices: StudioReasoningEffort[] = []
  for (const entry of raw) {
    const token = normalizeReasoningEffortToken(entry)
    if (!token || token === 'auto' || choices.includes(token)) continue
    choices.push(token)
  }
  return choices
}

function targetSupportsImages(target: StudioTarget | null): boolean {
  if (!target) return false
  const descriptor = target.defaultModelId
    ? target.models.find((model) => model.id === target.defaultModelId)
    : target.models[0]
  if (!descriptor || !Array.isArray(descriptor.mimeTypes)) return false
  return (descriptor.maxBytes ?? 0) > 0 && descriptor.mimeTypes.some((mime) => mime.startsWith('image/'))
}

function composeInfoOf(target: StudioTarget | null): ComposeTargetInfo {
  return {
    target,
    reasoningChoices: reasoningChoicesOf(target),
    supportsImages: targetSupportsImages(target),
  }
}

function reasoningLabel(effort: StudioReasoningEffort, locale: Locale): string {
  if (effort === 'auto') return t(locale, '自动', 'Auto')
  const label = reasoningEffortLabel(effort)
  return label === effort ? effort : t(locale, label, effort)
}

function formatImageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function usageNumber(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function usageMetricsOf(generation: StudioGeneration | null | undefined): {
  contextPercent: number | null
  tps: number | null
  cacheHitPercent: number | null
} {
  if (!generation) return { contextPercent: null, tps: null, cacheHitPercent: null }
  const usage = generation.usage
  if (!usage) return { contextPercent: null, tps: null, cacheHitPercent: null }
  const inputTokens = usageNumber(usage.inputTokens)
  const outputTokens = usageNumber(usage.outputTokens)
  const cachedInputTokens = usageNumber(usage.cachedInputTokens)
  const generationMs = usageNumber(usage.generationMs)
  const contextWindow = usageNumber(usage.contextWindow)
  const contextPercent =
    inputTokens !== null && contextWindow !== null && contextWindow > 0 && inputTokens >= 0
      ? (inputTokens / contextWindow) * 100
      : null
  const tps =
    outputTokens !== null && generationMs !== null && generationMs > 0 && outputTokens >= 0
      ? (outputTokens * 1000) / generationMs
      : null
  const cacheHitPercent =
    cachedInputTokens !== null && inputTokens !== null && inputTokens > 0 && cachedInputTokens >= 0 && cachedInputTokens <= inputTokens
      ? (cachedInputTokens / inputTokens) * 100
      : null
  return { contextPercent, tps, cacheHitPercent }
}

function formatPercent(value: number | null): string {
  if (value === null) return '—'
  const rounded = Math.round(value * 10) / 10
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}%`
}

function formatTps(value: number | null): string {
  if (value === null) return '—'
  const rounded = Math.round(value * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

function formatTokenCount(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(Math.round(value)) : '—'
}

function contextWarningLabel(code: string, locale: Locale): string {
  if (code === 'model_context_window_unknown') {
    return t(locale, '上下文窗口未知', 'Context window unknown')
  }
  return code
}

function isReplyCapable(target: StudioTarget): boolean {
  return REPLY_KINDS.includes(target.kind) && Array.isArray(target.routes) && target.routes.includes('reply')
}

function isTaskCapable(target: StudioTarget): boolean {
  return TASK_KINDS.includes(target.kind) && Array.isArray(target.routes) && target.routes.includes('task')
}

function targetOptionKey(target: Pick<StudioTarget, 'kind' | 'id' | 'version'>): string {
  return `${target.kind}:${target.id}:${target.version}`
}

function targetKeyOf(target: StudioSelectedTarget): StudioSelectedTarget {
  return { kind: target.kind, id: target.id, version: target.version }
}

function targetRank(target: StudioTarget): number {
  if (target.kind === 'model' && target.id === 'mdl-chat') return 0
  if (target.kind === 'model') return 1
  if (target.kind === 'agent') return 2
  if (target.kind === 'bot') return 3
  return 4
}

function replyTargetsOf(items: StudioTarget[]): StudioTarget[] {
  return items.filter(isReplyCapable).toSorted((left, right) => {
    return targetRank(left) - targetRank(right) || left.name.localeCompare(right.name) || left.id.localeCompare(right.id)
  })
}

function pickReplyTarget(items: StudioTarget[]): StudioTarget | null {
  return replyTargetsOf(items)[0] ?? null
}

function taskTargetRank(target: StudioTarget): number {
  if (target.kind === 'agent') return 0
  if (target.kind === 'team') return 1
  if (target.kind === 'engine') return 2
  return 3
}

function taskTargetsOf(items: StudioTarget[]): StudioTarget[] {
  return items.filter(isTaskCapable).toSorted((left, right) => {
    return taskTargetRank(left) - taskTargetRank(right) || left.name.localeCompare(right.name) || left.id.localeCompare(right.id)
  })
}

function pickTaskTarget(targets: StudioTarget[], projectCount: number): StudioTarget | null {
  if (projectCount >= 2) {
    return targets.find((target) => target.kind === 'team')
      ?? targets.find((target) => target.kind === 'agent')
      ?? targets[0]
      ?? null
  }
  return targets.find((target) => target.kind === 'agent')
    ?? targets.find((target) => target.kind === 'engine')
    ?? targets[0]
    ?? null
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function recipientFromUnknown(value: unknown): ConversationRecipient | null {
  const record = recordOf(value)
  if (!record) return null
  if (record.mode === 'auto' || record.mode === 'coordinator') return { mode: record.mode }
  if (record.mode === 'member' && typeof record.memberId === 'string' && record.memberId) {
    return { mode: 'member', memberId: record.memberId }
  }
  return null
}

function userInputTargetName(item: WorkConversationItem, members: ConversationMember[], locale: Locale): string {
  const studioPayload = recordOf(item.payload.studio)
  const targetName = typeof studioPayload?.targetName === 'string' ? studioPayload.targetName.trim() : ''
  if (targetName) return targetName
  const recipient = recipientFromUnknown(item.payload.recipient)
  if (recipient) return recipientLabel(recipient, members, locale)
  return typeof item.payload.authorName === 'string' ? item.payload.authorName.trim() : ''
}

function userInputStateLabel(value: unknown, locale: Locale): string {
  if (typeof value === 'string' && USER_INPUT_STATES.has(value as UserInput['state'])) {
    return inputStateLabel(value as UserInput['state'], locale)
  }
  return typeof value === 'string' ? value : ''
}

function inputActionLabel(value: unknown, locale: Locale): string {
  if (value === 'ask' || value === 'investigate' || value === 'plan' || value === 'modify' || value === 'message') {
    return requestedActionLabel(value, locale)
  }
  return typeof value === 'string' ? value : ''
}

function resolvedRecipientDisplay(input: UserInput, members: ConversationMember[], locale: Locale): string {
  const resolved = input.resolvedRecipient?.trim()
  if (resolved) {
    const member = members.find((entry) => entry.id === resolved || entry.projectId === resolved)
    return member ? `${member.projectCode} · ${member.displayName}` : resolved
  }
  return recipientLabel(input.recipient, members, locale)
}

function targetKeyFromUnknown(value: unknown): StudioSelectedTarget | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (
    record.kind !== 'model' &&
    record.kind !== 'engine' &&
    record.kind !== 'agent' &&
    record.kind !== 'bot' &&
    record.kind !== 'team'
  ) {
    return null
  }
  if (typeof record.id !== 'string' || !record.id) return null
  const version = Number(record.version)
  if (!Number.isInteger(version) || version <= 0) return null
  const modelId = typeof record.modelId === 'string' && record.modelId ? record.modelId : undefined
  return { kind: record.kind, id: record.id, version, ...(modelId ? { modelId } : {}) }
}

function lastStudioUserItem(items: WorkConversationItem[]): WorkConversationItem | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (item && item.sourceType === 'studio_user') return item
  }
  return undefined
}

function conversationStateLabel(state: ConversationProjection['conversation']['state'], locale: Locale): string {
  if (state === 'active') return t(locale, '活跃', 'Active')
  if (state === 'paused') return t(locale, '已暂停', 'Paused')
  if (state === 'canceled') return t(locale, '已取消', 'Canceled')
  if (state === 'archived') return t(locale, '已归档', 'Archived')
  return state
}

function generationStateLabel(state: string | undefined, locale: Locale): string {
  switch (state) {
    case 'queued':
      return t(locale, '排队中', 'Queued')
    case 'streaming':
      return t(locale, '生成中', 'Streaming')
    case 'stopping':
      return t(locale, '正在停止', 'Stopping')
    case 'completed':
      return t(locale, '已完成', 'Completed')
    case 'stopped':
      return t(locale, '已停止', 'Stopped')
    case 'failed':
      return t(locale, '生成失败', 'Failed')
    case 'interrupted':
      return t(locale, '已中断', 'Interrupted')
    case 'unknown':
      return t(locale, '结果未知', 'Unknown')
    default:
      return state ?? ''
  }
}

function errorText(value: unknown): string {
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object') return ''
  const record = value as Record<string, unknown>
  if (typeof record.message === 'string') return record.message
  if (typeof record.code === 'string') return record.code
  return ''
}

function usageText(generation: StudioGeneration | null | undefined, locale: Locale): string {
  if (!generation) return ''
  const usage = generation.usage
  const parts: string[] = []
  if (usage.inputTokens !== null || usage.outputTokens !== null) {
    const input = usage.inputTokens !== null ? String(usage.inputTokens) : '—'
    const output = usage.outputTokens !== null ? String(usage.outputTokens) : '—'
    parts.push(t(locale, `tokens 输入 ${input} / 输出 ${output}`, `tokens in ${input} / out ${output}`))
  }
  if (usage.cachedInputTokens !== null) {
    parts.push(t(locale, `缓存 ${usage.cachedInputTokens}`, `cached ${usage.cachedInputTokens}`))
  }
  if (usage.generationMs !== null) {
    parts.push(t(locale, `${usage.generationMs} ms`, `${usage.generationMs} ms`))
  }
  return parts.join(' · ')
}

// -------------------------------------------------------------- Home entry

export interface StudioHomeEntryProps {
  locale: Locale
  projects?: Project[]
  onCreated: (conversationId: string) => void
  onOpenConversation?: (conversationId: string) => void
  onCatalogChanged?: () => void
}

export function StudioHomeEntry({
  locale,
  projects = [],
  onCreated,
  onOpenConversation,
  onCatalogChanged,
}: StudioHomeEntryProps) {
  const [initialHomeDraft] = useState(() => readStudioDraft(undefined))
  const [capabilities, setCapabilities] = useState<StudioCapabilities | null>(null)
  const [targets, setTargets] = useState<StudioTarget[]>([])
  const [targetKey, setTargetKey] = useState(() => initialHomeDraft?.targetKey ?? '')
  const [loaded, setLoaded] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [body, setBody] = useState(() => initialHomeDraft?.body ?? '')
  const [reasoningEffort, setReasoningEffort] = useState<StudioReasoningEffort>(
    () => initialHomeDraft?.reasoningEffort ?? 'auto',
  )
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const composingRef = useRef(false)
  const bodyRef = useRef(body)
  const pendingRef = useRef<{ key: string; clientId: string; fingerprint: string } | null>(null)
  bodyRef.current = body

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError('')
    try {
      const [nextCapabilities, listed] = await Promise.all([
        getStudioCapabilities(),
        listStudioTargets(),
      ])
      const replyTargets = replyTargetsOf(listed.items)
      setCapabilities(nextCapabilities)
      setTargets(replyTargets)
      setTargetKey((current) => {
        if (current && replyTargets.some((target) => targetOptionKey(target) === current)) return current
        const preferred = pickReplyTarget(replyTargets)
        return preferred ? targetOptionKey(preferred) : ''
      })
      setLoaded(true)
    } catch (caught) {
      setLoadError(apiErrorMessage(caught, locale))
    } finally {
      setLoading(false)
    }
  }, [locale])

  useEffect(() => {
    void load()
  }, [load])

  const selectedTarget = targets.find((target) => targetOptionKey(target) === targetKey) ?? pickReplyTarget(targets)
  const homeReasoningChoices = reasoningChoicesOf(selectedTarget)
  const homeReasoningKey = homeReasoningChoices.join(',')
  const homeReasoningValue: StudioReasoningEffort =
    reasoningEffort !== 'auto' && homeReasoningChoices.includes(reasoningEffort) ? reasoningEffort : 'auto'

  useEffect(() => {
    if (reasoningEffort !== 'auto' && !homeReasoningKey.split(',').includes(reasoningEffort)) {
      setReasoningEffort('auto')
    }
  }, [homeReasoningKey, reasoningEffort])

  useEffect(() => {
    writeStudioDraft(undefined, {
      body,
      targetKey,
      reasoningEffort,
    })
  }, [body, targetKey, reasoningEffort])

  const submit = async () => {
    const trimmed = body.trim()
    if (!trimmed || submitting || !capabilities?.features.reply || !selectedTarget) return
    const submittedBody = body
    const target = { kind: selectedTarget.kind, id: selectedTarget.id, version: selectedTarget.version }
    const reasoning = homeReasoningValue !== 'auto' ? homeReasoningValue : undefined
    const fingerprint = JSON.stringify({ body: trimmed, target, reasoningEffort: reasoning })
    if (!pendingRef.current || pendingRef.current.fingerprint !== fingerprint) {
      pendingRef.current = {
        key: newClientKey('studio-create'),
        clientId: newClientKey('studio-client'),
        fingerprint,
      }
    }
    const pending = pendingRef.current
    setSubmitting(true)
    setError('')
    try {
      const created = await createStudioConversation({
        input: {
          clientId: pending.clientId,
          body: trimmed,
          target,
          ...(reasoning ? { reasoningEffort: reasoning } : {}),
          route: 'reply',
          intent: 'ask',
          projectIds: [],
        },
      }, pending.key)
      pendingRef.current = null
      const latestBody = bodyRef.current
      const bodyMatches = latestBody === submittedBody || latestBody.trim() === trimmed
      setBody((current) => (bodyMatches ? '' : current))
      if (bodyMatches) clearStudioDraft(undefined)
      onCreated(created.conversation.id)
    } catch (caught) {
      setError(apiErrorMessage(caught, locale))
    } finally {
      setSubmitting(false)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey) return
    if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return
    event.preventDefault()
    void submit()
  }

  return (
    <section
      className="studio-home"
      aria-label={t(locale, 'Studio 对话', 'Studio conversation')}
      data-testid="studio-home-entry"
    >
      <div className="studio-home-head">
        <div className="studio-home-copy">
          <span className="studio-badge">Studio</span>
          <strong>{t(locale, 'Studio 对话', 'Studio conversation')}</strong>
          <p>
            {t(
              locale,
              '无需关联本地仓库，直接与 Studio 目标开始只读对话。',
              'Start a read-only conversation with a Studio target without attaching a local repository.',
            )}
          </p>
        </div>
        <div className="studio-home-head-actions">
          <button
            type="button"
            className="v5-outline-button v5-small studio-settings-toggle"
            onClick={() => setSettingsOpen(true)}
            data-testid="studio-home-settings"
          >
            <Settings size={13} /> {t(locale, 'Studio 设置', 'Studio settings')}
          </button>
        </div>
      </div>
      <div className="studio-home-body">
        {loading && !loaded ? (
          <div className="v5-muted-line" role="status">
            <LoaderCircle size={14} className="v5-spin" />
            {t(locale, '正在加载 Studio 能力与目标…', 'Loading Studio capabilities and targets…')}
          </div>
        ) : loadError && !loaded ? (
          <div className="studio-home-load-error">
            <div className="v5-inline-error" role="alert">{loadError}</div>
            <button type="button" className="v5-outline-button" onClick={() => void load()} disabled={loading}>
              <RefreshCw size={13} /> {t(locale, '重试', 'Retry')}
            </button>
            <button
              type="button"
              className="v5-outline-button"
              onClick={() => { window.location.hash = '#/now' }}
              data-testid="studio-legacy-fallback"
            >
              {t(locale, '打开旧版工作台', 'Open legacy workspace')}
            </button>
          </div>
        ) : capabilities && !capabilities.features.reply ? (
          <div className="v5-inline-error" role="status">
            {t(locale, '当前 Studio 未启用普通回复能力。', 'Studio reply is not enabled on this server.')}
          </div>
        ) : capabilities?.features.reply ? (
          <div className="studio-home-composer">
            <div className="studio-home-options">
              <label className="v5-field">
                <span>{t(locale, '目标', 'Target')}</span>
                <select
                  aria-label={t(locale, 'Studio 目标', 'Studio target')}
                  value={selectedTarget ? targetOptionKey(selectedTarget) : ''}
                  disabled={submitting || targets.length === 0}
                  onChange={(event) => setTargetKey(event.target.value)}
                >
                  {targets.length === 0 ? (
                    <option value="">{t(locale, '没有支持普通回复的目标', 'No reply-capable targets')}</option>
                  ) : (
                    targets.map((target) => (
                      <option key={targetOptionKey(target)} value={targetOptionKey(target)}>
                        {target.name} · {target.kind}
                      </option>
                    ))
                  )}
                </select>
              </label>
              {homeReasoningChoices.length > 0 && (
                <label className="v5-field studio-reasoning-field">
                  <span>{t(locale, '推理强度', 'Reasoning effort')}</span>
                  <select
                    aria-label={t(locale, '推理强度', 'Reasoning effort')}
                    value={homeReasoningValue}
                    disabled={submitting}
                    onChange={(event) => setReasoningEffort(event.target.value as StudioReasoningEffort)}
                    data-testid="studio-home-reasoning"
                  >
                    <option value="auto">{reasoningLabel('auto', locale)}</option>
                    {homeReasoningChoices.map((effort) => (
                      <option key={effort} value={effort}>{reasoningLabel(effort, locale)}</option>
                    ))}
                  </select>
                </label>
              )}
            </div>
            <textarea
              className="v5-home-textarea studio-home-textarea"
              aria-label={t(locale, 'Studio 消息', 'Studio message')}
              data-testid="studio-home-input"
              placeholder={t(
                locale,
                '输入你想问的内容；Enter 发送，Shift+Enter 换行',
                'Type your message; Enter sends, Shift+Enter adds a new line',
              )}
              value={body}
              rows={3}
              onChange={(event) => {
                setBody(event.target.value)
                if (error) setError('')
              }}
              onCompositionStart={() => { composingRef.current = true }}
              onCompositionEnd={() => { composingRef.current = false }}
              onKeyDown={onKeyDown}
            />
            <div className="v5-home-actions">
              <span>
                {t(
                  locale,
                  'Enter 发送 · Shift+Enter 换行 · 无项目会话',
                  'Enter sends · Shift+Enter adds a new line · project-less conversation',
                )}
              </span>
              <button
                type="button"
                className="v5-primary"
                data-testid="studio-home-send"
                onClick={() => void submit()}
                disabled={!body.trim() || submitting || !selectedTarget}
              >
                {submitting ? <LoaderCircle size={15} className="v5-spin" /> : <Send size={15} />}
                {submitting ? t(locale, '发送中…', 'Sending…') : t(locale, '发送 Studio 消息', 'Send Studio message')}
              </button>
            </div>
            {targets.length === 0 && (
              <div className="v5-inline-error" role="alert">
                {t(locale, '没有支持普通回复的 Studio 目标。', 'No reply-capable Studio target is available.')}
              </div>
            )}
            {error && <div className="v5-inline-error" role="alert">{error}</div>}
          </div>
        ) : (
          <div className="v5-muted-line">{t(locale, 'Studio 不可用。', 'Studio is unavailable.')}</div>
        )}
      </div>
      {settingsOpen && (
        <StudioSettings
          locale={locale}
          projects={projects}
          onClose={() => setSettingsOpen(false)}
          onCatalogChanged={() => {
            void load()
            onCatalogChanged?.()
          }}
          onOpenConversation={onOpenConversation}
        />
      )}
    </section>
  )
}

// ------------------------------------------------------ Conversation view

export interface StudioConversationViewProps {
  locale: Locale
  projection: ConversationProjection
  projects: Project[]
  onRefresh: () => void | Promise<unknown>
  onAnnounce: (message: string) => void
  onOpenConversation?: (conversationId: string) => void
}

export function StudioConversationView({
  locale,
  projection,
  projects,
  onRefresh,
  onAnnounce,
  onOpenConversation,
}: StudioConversationViewProps) {
  const conversationId = projection.conversation.id
  const [draft, setDraft] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [fallbackTarget, setFallbackTarget] = useState<StudioTarget | null>(null)
  const [replyTargets, setReplyTargets] = useState<StudioTarget[]>([])
  const [taskTargets, setTaskTargets] = useState<StudioTarget[]>([])
  const [targetsLoaded, setTargetsLoaded] = useState(false)
  const [advancedPanel, setAdvancedPanel] = useState<'p1' | 'p2' | null>(null)
  const [contextMode, setContextMode] = useState<'thread' | 'latest' | 'fresh'>('thread')
  const [pickedTargetKey, setPickedTargetKey] = useState('')
  const [pickedTaskTargetKey, setPickedTaskTargetKey] = useState('')
  const [targetError, setTargetError] = useState('')
  const [route, setRoute] = useState<StudioRoute>('reply')
  const [taskIntent, setTaskIntent] = useState<StudioIntent>('auto')
  const [taskTiming, setTaskTiming] = useState<StudioTiming>('auto')
  const [taskProjectIds, setTaskProjectIds] = useState<string[]>([])
  const [reasoningEffort, setReasoningEffort] = useState<StudioReasoningEffort>('auto')
  const [images, setImages] = useState<StudioDraftImage[]>([])
  const [restoredAttachmentIds, setRestoredAttachmentIds] = useState<string[]>([])
  const [hydratedScope, setHydratedScope] = useState<string | null>(null)
  const [imageError, setImageError] = useState('')
  const [estimate, setEstimate] = useState<Awaited<ReturnType<typeof getStudioContextEstimate>> | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [attachOpen, setAttachOpen] = useState(false)
  const [attachSelectedIds, setAttachSelectedIds] = useState<string[]>([])
  const [attachPurpose, setAttachPurpose] = useState('只读调查与核对')
  const [attachBusy, setAttachBusy] = useState(false)
  const [attachError, setAttachError] = useState('')
  const [queueBusyId, setQueueBusyId] = useState('')
  const [queueError, setQueueError] = useState('')
  const [controlBusy, setControlBusy] = useState<'stop' | 'regenerate' | ''>('')
  const [controlError, setControlError] = useState('')
  const composingRef = useRef(false)
  const pendingRef = useRef<{ key: string; clientId: string; fingerprint: string } | null>(null)
  const timelineRef = useRef<HTMLDivElement | null>(null)
  const followRef = useRef(true)
  const imageInputRef = useRef<HTMLInputElement | null>(null)
  const imagesRef = useRef<StudioDraftImage[]>([])
  const conversationIdRef = useRef(conversationId)
  const draftValueRef = useRef(draft)
  const targetsRequestRef = useRef(0)
  conversationIdRef.current = conversationId
  draftValueRef.current = draft

  const studioItems = projection.items.filter(
    (item) =>
      item.sourceType === 'studio_user' ||
      item.sourceType === 'studio_reply' ||
      item.sourceType === 'user_input',
  )
  const lastItem = studioItems.at(-1)
  const lastRevision = lastItem ? `${lastItem.id}:${lastItem.itemRevision}` : ''

  useEffect(() => {
    for (const image of imagesRef.current) URL.revokeObjectURL(image.previewUrl)
    imagesRef.current = []
    setImages([])
    setImageError('')
    setEstimate(null)
    setSettingsOpen(false)
    setSubmitting(false)
    setError('')
    setNotice('')
    setFallbackTarget(null)
    setReplyTargets([])
    setTaskTargets([])
    setTargetsLoaded(false)
    setTargetError('')
    setAttachOpen(false)
    setAttachSelectedIds([])
    setAttachPurpose('只读调查与核对')
    setAttachBusy(false)
    setAttachError('')
    setQueueBusyId('')
    setQueueError('')
    setControlBusy('')
    setControlError('')
    pendingRef.current = null
    followRef.current = true
    const stored = readStudioDraft(conversationId)
    setDraft(stored?.body ?? '')
    setReasoningEffort(stored?.reasoningEffort ?? 'auto')
    setPickedTargetKey(stored?.targetKey ?? '')
    setPickedTaskTargetKey(stored?.taskTargetKey ?? '')
    setRoute(stored?.route === 'task' ? 'task' : 'reply')
    setTaskIntent(
      stored?.intent === 'ask' || stored?.intent === 'inspect' || stored?.intent === 'plan' || stored?.intent === 'auto'
        ? stored.intent
        : 'auto',
    )
    setTaskTiming(
      stored?.timing === 'after_turn' || stored?.timing === 'steer' || stored?.timing === 'auto'
        ? stored.timing
        : 'auto',
    )
    setTaskProjectIds(Array.isArray(stored?.projectIds) ? stored.projectIds : [])
    setRestoredAttachmentIds(Array.isArray(stored?.attachmentIds) ? stored.attachmentIds : [])
    setHydratedScope(conversationId)
  }, [conversationId])

  useEffect(() => {
    imagesRef.current = images
  }, [images])

  useEffect(() => {
    if (hydratedScope !== conversationId) return
    const attachmentIds = [
      ...images
        .filter((image) => image.state === 'ready' && image.attachmentId)
        .map((image) => image.attachmentId as string),
      ...restoredAttachmentIds,
    ]
    writeStudioDraft(conversationId, {
      body: draft,
      targetKey: pickedTargetKey,
      taskTargetKey: pickedTaskTargetKey,
      reasoningEffort,
      route,
      projectIds: taskProjectIds,
      intent: taskIntent,
      timing: taskTiming,
      attachmentIds: [...new Set(attachmentIds)],
    })
  }, [
    conversationId,
    hydratedScope,
    draft,
    pickedTargetKey,
    pickedTaskTargetKey,
    reasoningEffort,
    route,
    taskIntent,
    taskTiming,
    taskProjectIds,
    images,
    restoredAttachmentIds,
  ])

  useEffect(() => {
    return () => {
      for (const image of imagesRef.current) URL.revokeObjectURL(image.previewUrl)
      imagesRef.current = []
    }
  }, [])

  const loadTargets = useCallback(async () => {
    const requestId = targetsRequestRef.current + 1
    targetsRequestRef.current = requestId
    try {
      const result = await listStudioTargets()
      if (targetsRequestRef.current !== requestId) return
      const items = Array.isArray(result.items) ? result.items : []
      const available = replyTargetsOf(items)
      const taskAvailable = taskTargetsOf(items)
      const picked = pickReplyTarget(items)
      setReplyTargets(available)
      setTaskTargets(taskAvailable)
      setPickedTargetKey((current) => (
        current && available.some((target) => targetOptionKey(target) === current) ? current : ''
      ))
      setPickedTaskTargetKey((current) => (
        current && taskAvailable.some((target) => targetOptionKey(target) === current) ? current : ''
      ))
      setFallbackTarget(picked)
      setTargetsLoaded(true)
      setTargetError(picked
        ? ''
        : t(locale, '没有支持普通回复的 Studio 目标。', 'No reply-capable Studio target is available.'))
    } catch (caught) {
      if (targetsRequestRef.current !== requestId) return
      setTargetsLoaded(true)
      setTargetError(apiErrorMessage(caught, locale))
    }
  }, [locale])

  useEffect(() => {
    void loadTargets()
    return () => {
      targetsRequestRef.current += 1
    }
  }, [conversationId, loadTargets])

  useEffect(() => {
    if (!followRef.current) return
    const element = timelineRef.current
    if (!element) return
    const frame = window.requestAnimationFrame(() => {
      element.scrollTop = element.scrollHeight
    })
    return () => window.cancelAnimationFrame(frame)
  }, [conversationId, lastRevision])

  const memberProjectIds = projection.members.map((member) => member.projectId)
  const memberProjectKey = memberProjectIds.join(',')
  const availableProjects = projects.filter(
    (project) => !projection.members.some((member) => member.projectId === project.id),
  )
  const canUseTask = !!projection.studio?.canTask && projection.members.length > 0
  const defaultTaskTarget = pickTaskTarget(taskTargets, projection.members.length)
  const pickedTaskTarget = pickedTaskTargetKey
    ? taskTargets.find((target) => targetOptionKey(target) === pickedTaskTargetKey) ?? null
    : null
  const selectedTaskTarget = pickedTaskTarget ?? defaultTaskTarget
  const selectedTaskKind = selectedTaskTarget?.kind ?? ''
  const effectiveRoute: StudioRoute = route === 'task' && canUseTask ? 'task' : 'reply'

  useEffect(() => {
    if (route === 'task' && !canUseTask) setRoute('reply')
  }, [route, canUseTask])

  useEffect(() => {
    if (attachOpen && availableProjects.length === 0) setAttachOpen(false)
  }, [attachOpen, availableProjects.length])

  useEffect(() => {
    if (effectiveRoute !== 'task') return
    const memberIds = projection.members.map((member) => member.projectId)
    if (!memberIds.length) {
      setTaskProjectIds([])
      return
    }
    if (selectedTaskKind === 'team') {
      setTaskProjectIds(memberIds)
      return
    }
    setTaskProjectIds((current) => {
      const kept = current.find((id) => memberIds.includes(id))
      if (kept) return [kept]
      const primary = projection.conversation.primaryProjectId
      return [primary && memberIds.includes(primary) ? primary : memberIds[0]!]
    })
  }, [effectiveRoute, selectedTaskKind, memberProjectKey, projection.conversation.primaryProjectId])

  const studio = projection.studio
  const conversation = projection.conversation
  const lastUserItem = lastStudioUserItem(projection.items)
  const lastUserTarget = lastUserItem ? targetKeyFromUnknown(lastUserItem.payload.target) : null
  const lastUserTargetName = lastUserItem && typeof lastUserItem.payload.targetName === 'string'
    ? lastUserItem.payload.targetName
    : ''
  const fallbackKey = fallbackTarget ? targetKeyOf(fallbackTarget) : null
  const pickedTarget = pickedTargetKey
    ? replyTargets.find((target) => targetOptionKey(target) === pickedTargetKey)
    : null
  const activeTarget = pickedTarget ? targetKeyOf(pickedTarget) : (lastUserTarget ?? fallbackKey)
  const activeTargetName = pickedTarget
    ? pickedTarget.name
    : lastUserTarget
      ? (lastUserTargetName || lastUserTarget.id)
      : fallbackTarget?.name ?? ''
  const activeTargetOptionKey = activeTarget ? targetOptionKey(activeTarget) : ''
  let activeReplyTargetObj: StudioTarget | null = null
  if (pickedTarget) {
    activeReplyTargetObj = pickedTarget
  } else if (lastUserTarget) {
    activeReplyTargetObj = replyTargets.find(
      (target) => target.kind === lastUserTarget.kind && target.id === lastUserTarget.id,
    ) ?? null
  } else if (activeTarget && fallbackTarget && activeTarget.kind === fallbackTarget.kind && activeTarget.id === fallbackTarget.id) {
    activeReplyTargetObj = fallbackTarget
  }
  const composeTarget = effectiveRoute === 'task' ? selectedTaskTarget : activeReplyTargetObj
  const composeInfo = composeInfoOf(composeTarget)
  const reasoningChoices = effectiveRoute === 'reply' ? composeInfo.reasoningChoices : []
  const reasoningChoicesKey = reasoningChoices.join(',')
  const reasoningValue: StudioReasoningEffort =
    reasoningEffort !== 'auto' && reasoningChoices.includes(reasoningEffort) ? reasoningEffort : 'auto'
  const selectedTaskProjectIds = taskProjectIds.filter((id) => memberProjectIds.includes(id))
  const readyAttachmentIds = effectiveRoute === 'reply'
    ? [...new Set([
        ...images
          .filter((image) => image.state === 'ready' && image.attachmentId)
          .map((image) => image.attachmentId as string),
        ...restoredAttachmentIds,
      ])]
    : []
  const hasUploadingImages = images.some((image) => image.state === 'uploading')

  const estimateTarget: StudioSelectedTarget | null = effectiveRoute === 'task'
    ? (selectedTaskTarget ? targetKeyOf(selectedTaskTarget) : null)
    : activeTarget
  const estimatePayloadKey = estimateTarget
    ? JSON.stringify({
        target: estimateTarget,
        body: draft,
        projectIds: effectiveRoute === 'task' ? selectedTaskProjectIds : [],
        route: effectiveRoute,
        intent: effectiveRoute === 'task' ? taskIntent : 'ask',
        ...(effectiveRoute === 'reply' && reasoningValue !== 'auto' ? { reasoningEffort: reasoningValue } : {}),
        ...(effectiveRoute === 'reply' && readyAttachmentIds.length ? { attachmentIds: readyAttachmentIds } : {}),
      })
    : ''

  useEffect(() => {
    if (reasoningEffort !== 'auto' && !reasoningChoicesKey.split(',').includes(reasoningEffort)) {
      setReasoningEffort('auto')
    }
  }, [reasoningChoicesKey, reasoningEffort])

  useEffect(() => {
    if (!estimatePayloadKey) {
      setEstimate(null)
      return
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      let payload: {
        target: StudioSelectedTarget
        body: string
        projectIds: string[]
        route: StudioRoute
        intent: StudioIntent
        reasoningEffort?: StudioReasoningEffort
        attachmentIds?: string[]
      }
      try {
        payload = JSON.parse(estimatePayloadKey) as typeof payload
      } catch {
        return
      }
      const { target, ...rest } = payload
      void getStudioContextEstimate(conversationId, { ...rest, target })
        .then((result) => {
          if (!cancelled) setEstimate(result)
        })
        .catch(() => {
          if (!cancelled) setEstimate(null)
        })
    }, CONTEXT_ESTIMATE_DEBOUNCE_MS)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [conversationId, conversation.revision, estimatePayloadKey])

  if (!studio) return null

  const taskTargetError = effectiveRoute === 'task' && targetsLoaded && !selectedTaskTarget
    ? t(locale, '没有支持工程任务的目标。', 'No task-capable Studio target is available.')
    : ''
  const taskScopeError = (() => {
    if (effectiveRoute !== 'task' || !selectedTaskTarget) return ''
    if (selectedTaskTarget.kind === 'team') {
      return selectedTaskProjectIds.length >= 2
        ? ''
        : t(locale, '团队任务至少需要选择 2 个项目。', 'Team tasks need at least 2 projects.')
    }
    return selectedTaskProjectIds.length === 1
      ? ''
      : t(locale, 'Agent 或引擎任务只能选择一个项目。', 'Agent or engine tasks accept exactly one project.')
  })()
  const activeGeneration = studio.activeGeneration
  const latestGeneration = studio.latestGeneration
  const displayedGeneration = activeGeneration ?? latestGeneration
  const canRegenerate = !activeGeneration && !!latestGeneration && TERMINAL_STATES.has(latestGeneration.state)
  const usage = usageText(displayedGeneration, locale)
  const metrics = usageMetricsOf(displayedGeneration)
  const generationById = new Map<string, StudioGeneration>()
  if (activeGeneration) generationById.set(activeGeneration.id, activeGeneration)
  if (latestGeneration) generationById.set(latestGeneration.id, latestGeneration)

  const generationFor = (item: WorkConversationItem): StudioGeneration | undefined => {
    const payloadGenerationId = typeof item.payload.generationId === 'string' ? item.payload.generationId : ''
    return generationById.get(payloadGenerationId) ?? (item.sourceId ? generationById.get(item.sourceId) : undefined)
  }

  const resolveTarget = async (): Promise<StudioSelectedTarget> => {
    if (pickedTarget) return targetKeyOf(pickedTarget)
    if (lastUserTarget) return lastUserTarget
    if (fallbackTarget) return targetKeyOf(fallbackTarget)
    const result = await listStudioTargets()
    const items = Array.isArray(result.items) ? result.items : []
    const available = replyTargetsOf(items)
    const picked = pickReplyTarget(items)
    setReplyTargets(available)
    if (!picked) {
      throw new Error(t(locale, '没有支持普通回复的 Studio 目标。', 'No reply-capable Studio target is available.'))
    }
    setFallbackTarget(picked)
    setTargetError('')
    return targetKeyOf(picked)
  }

  const updateImages = (updater: (current: StudioDraftImage[]) => StudioDraftImage[]) => {
    const next = updater(imagesRef.current)
    imagesRef.current = next
    setImages(next)
  }

  const clearDraftImages = () => {
    for (const image of imagesRef.current) URL.revokeObjectURL(image.previewUrl)
    imagesRef.current = []
    setImages([])
    setRestoredAttachmentIds([])
    setImageError('')
  }

  const uploadDraftImage = async (conversationAtStart: string, item: StudioDraftImage) => {
    try {
      const attachment = await uploadAttachment(conversationAtStart, item.file, item.key)
      if (conversationIdRef.current !== conversationAtStart) return
      if (!attachment?.id) throw new Error(t(locale, '上传响应缺少附件 ID。', 'Upload response did not include an attachment ID.'))
      updateImages((current) => current.map((entry) => (
        entry.localId === item.localId
          ? { ...entry, state: 'ready', attachmentId: attachment.id, error: undefined }
          : entry
      )))
    } catch (caught) {
      if (conversationIdRef.current !== conversationAtStart) return
      const message = apiErrorMessage(caught, locale)
      updateImages((current) => current.map((entry) => (
        entry.localId === item.localId
          ? { ...entry, state: 'failed', error: message }
          : entry
      )))
      setImageError(message)
      onAnnounce(message)
    }
  }

  const onSelectImages = async (event: ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(event.target.files ?? [])
    event.target.value = ''
    if (!selected.length || submitting) return
    setImageError('')
    const remainingSlots = Math.max(0, MAX_STUDIO_IMAGES - imagesRef.current.length - restoredAttachmentIds.length)
    if (remainingSlots === 0) {
      const message = t(locale, `每轮最多添加 ${MAX_STUDIO_IMAGES} 张图片。`, `At most ${MAX_STUDIO_IMAGES} images per turn.`)
      setImageError(message)
      onAnnounce(message)
      return
    }
    const accepted: StudioDraftImage[] = []
    const rejected: string[] = []
    for (const file of selected) {
      if (accepted.length >= remainingSlots) {
        rejected.push(t(locale, `${file.name}：超出每轮 ${MAX_STUDIO_IMAGES} 张上限`, `${file.name}: exceeds the limit of ${MAX_STUDIO_IMAGES} images per turn`))
        continue
      }
      if (!STUDIO_IMAGE_TYPES.includes(file.type)) {
        rejected.push(t(locale, `${file.name}：仅支持 PNG、JPEG、WebP`, `${file.name}: only PNG, JPEG and WebP are supported`))
        continue
      }
      if (file.size > MAX_STUDIO_IMAGE_BYTES) {
        rejected.push(t(locale, `${file.name}：超过 8 MiB 上限`, `${file.name}: exceeds the 8 MiB limit`))
        continue
      }
      accepted.push({
        localId: newClientKey('studio-img'),
        file,
        name: file.name,
        size: file.size,
        previewUrl: URL.createObjectURL(file),
        state: 'uploading',
        key: newClientKey('studio-att'),
      })
    }
    if (rejected.length) {
      const message = rejected.join(locale === 'zh' ? '；' : '; ')
      setImageError(message)
      onAnnounce(message)
    }
    if (!accepted.length) return
    updateImages((current) => [...current, ...accepted])
    const conversationAtStart = conversationIdRef.current
    for (const item of accepted) {
      await uploadDraftImage(conversationAtStart, item)
    }
  }

  const retryDraftImage = async (item: StudioDraftImage) => {
    if (item.state === 'uploading' || submitting) return
    setImageError('')
    updateImages((current) => current.map((entry) => (
      entry.localId === item.localId ? { ...entry, state: 'uploading', error: undefined } : entry
    )))
    await uploadDraftImage(conversationIdRef.current, item)
  }

  const removeDraftImage = (localId: string) => {
    const target = imagesRef.current.find((image) => image.localId === localId)
    if (target) URL.revokeObjectURL(target.previewUrl)
    updateImages((current) => current.filter((image) => image.localId !== localId))
    if (imageError) setImageError('')
  }

  const removeRestoredAttachment = (attachmentId: string) => {
    setRestoredAttachmentIds((current) => current.filter((entry) => entry !== attachmentId))
    if (imageError) setImageError('')
  }

  const send = async () => {
    const trimmed = draft.trim()
    const isTask = effectiveRoute === 'task'
    const replyAttachments = isTask ? [] : readyAttachmentIds
    if ((!trimmed && replyAttachments.length === 0) || submitting || hasUploadingImages) return
    if (isTask) {
      if (!canUseTask || !selectedTaskTarget || taskScopeError) return
    } else if (!studio.canReply) {
      return
    }
    const submittedDraft = draft
    setSubmitting(true)
    setError('')
    setNotice('')
    try {
      let input: StudioInput
      if (isTask && selectedTaskTarget) {
        const target = targetKeyOf(selectedTaskTarget)
        const projectIds = selectedTaskProjectIds
        const fingerprint = JSON.stringify({
          route: 'task',
          body: trimmed,
          target,
          intent: taskIntent,
          timing: taskTiming,
          projectIds,
          contextMode,
        })
        if (!pendingRef.current || pendingRef.current.fingerprint !== fingerprint) {
          pendingRef.current = {
            key: newClientKey('studio-input'),
            clientId: newClientKey('studio-client'),
            fingerprint,
          }
        }
        const pending = pendingRef.current
        input = {
          clientId: pending.clientId,
          body: trimmed,
          target,
          route: 'task',
          intent: taskIntent,
          timing: taskTiming,
          projectIds,
          context: { mode: contextMode },
        }
        await submitStudioInput(conversationId, {
          expectedConversationRevision: conversation.revision,
          input,
        }, pending.key)
      } else {
        const target = await resolveTarget()
        const replyReasoning = reasoningValue !== 'auto' && reasoningChoices.includes(reasoningValue)
          ? reasoningValue
          : undefined
        const fingerprint = JSON.stringify({
          route: 'reply',
          body: trimmed,
          target,
          intent: 'ask',
          projectIds: [],
          reasoningEffort: replyReasoning ?? null,
          attachmentIds: replyAttachments,
          contextMode,
        })
        if (!pendingRef.current || pendingRef.current.fingerprint !== fingerprint) {
          pendingRef.current = {
            key: newClientKey('studio-input'),
            clientId: newClientKey('studio-client'),
            fingerprint,
          }
        }
        const pending = pendingRef.current
        input = {
          clientId: pending.clientId,
          body: trimmed,
          target,
          route: 'reply',
          intent: 'ask',
          projectIds: [],
          context: { mode: contextMode },
          ...(replyReasoning ? { reasoningEffort: replyReasoning } : {}),
          ...(replyAttachments.length ? { attachmentIds: replyAttachments } : {}),
        }
        await submitStudioInput(conversationId, {
          expectedConversationRevision: conversation.revision,
          input,
        }, pending.key)
      }
      pendingRef.current = null
      const latestDraft = draftValueRef.current
      const bodyMatchesSubmitted = latestDraft === submittedDraft || latestDraft.trim() === trimmed
      setDraft((current) => (current === submittedDraft || current.trim() === trimmed ? '' : current))
      if (!isTask) clearDraftImages()
      if (bodyMatchesSubmitted) clearStudioDraft(conversationId)
      setNotice(isTask
        ? t(locale, '任务已提交，进入处理队列。', 'Task submitted to the queue.')
        : t(locale, '已发送，等待回复。', 'Sent; waiting for the reply.'))
      onAnnounce(isTask
        ? t(locale, 'Studio 任务已提交。', 'Studio task submitted.')
        : t(locale, 'Studio 消息已发送。', 'Studio message sent.'))
      await onRefresh()
    } catch (caught) {
      const message = apiErrorMessage(caught, locale)
      setError(message)
      onAnnounce(message)
      if (caught instanceof ApiClientError && caught.status === 409) {
        pendingRef.current = null
        await onRefresh()
      }
    } finally {
      setSubmitting(false)
    }
  }

  const stopGeneration = async () => {
    if (!activeGeneration || controlBusy) return
    setControlBusy('stop')
    setControlError('')
    try {
      await stopStudioGeneration(conversationId, activeGeneration.id)
      onAnnounce(t(locale, '已请求停止生成。', 'Stop requested for the generation.'))
      await onRefresh()
    } catch (caught) {
      const message = apiErrorMessage(caught, locale)
      setControlError(message)
      onAnnounce(message)
      if (caught instanceof ApiClientError && caught.status === 409) await onRefresh()
    } finally {
      setControlBusy('')
    }
  }

  const regenerateGeneration = async () => {
    if (!latestGeneration || controlBusy || activeGeneration || !TERMINAL_STATES.has(latestGeneration.state)) return
    setControlBusy('regenerate')
    setControlError('')
    try {
      await regenerateStudioGeneration(conversationId, latestGeneration.id, {
        expectedConversationRevision: conversation.revision,
        generationRevision: latestGeneration.revision,
      })
      onAnnounce(t(locale, '已请求重新生成。', 'Regeneration requested.'))
      await onRefresh()
    } catch (caught) {
      const message = apiErrorMessage(caught, locale)
      setControlError(message)
      onAnnounce(message)
      if (caught instanceof ApiClientError && caught.status === 409) await onRefresh()
    } finally {
      setControlBusy('')
    }
  }

  const confirmAttach = async () => {
    const availableIds = new Set(availableProjects.map((project) => project.id))
    const selectedIds = attachSelectedIds.filter((id) => availableIds.has(id))
    const purpose = attachPurpose.trim()
    if (!selectedIds.length || !purpose || attachBusy) return
    setAttachBusy(true)
    setAttachError('')
    try {
      const result = await attachStudioProjects(conversationId, {
        expectedConversationRevision: conversation.revision,
        projectIds: selectedIds,
        purpose,
      }, newClientKey('studio-attach'))
      setAttachOpen(false)
      setAttachSelectedIds([])
      setAttachPurpose('只读调查与核对')
      const message = t(
        locale,
        `已添加 ${result.addedProjectIds.length} 个项目。`,
        `Added ${result.addedProjectIds.length} project(s).`,
      )
      setNotice(message)
      onAnnounce(message)
      await onRefresh()
    } catch (caught) {
      const message = apiErrorMessage(caught, locale)
      setAttachError(message)
      onAnnounce(message)
      if (caught instanceof ApiClientError && caught.status === 409) await onRefresh()
    } finally {
      setAttachBusy(false)
    }
  }

  const withdrawInput = async (input: UserInput) => {
    if (queueBusyId) return
    setQueueBusyId(input.id)
    setQueueError('')
    try {
      await deleteConversationInput(input.id, input.revision)
      onAnnounce(t(locale, '已撤回排队输入。', 'Queued input withdrawn.'))
      await onRefresh()
    } catch (caught) {
      const message = apiErrorMessage(caught, locale)
      setQueueError(message)
      onAnnounce(message)
      if (caught instanceof ApiClientError && caught.status === 409) await onRefresh()
    } finally {
      setQueueBusyId('')
    }
  }

  const onComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey) return
    if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return
    event.preventDefault()
    void send()
  }

  const canCompose = effectiveRoute === 'task' ? canUseTask : studio.canReply
  const readOnlyReason = !canCompose
    ? t(locale, '当前会话不可发送新消息。', 'This conversation cannot accept new messages.')
    : ''
  const composerHint = effectiveRoute === 'task'
    ? taskTargetError || taskScopeError || (selectedTaskTarget
        ? t(
            locale,
            '将进入工程队列 · Enter 发送，Shift+Enter 换行',
            'Queues an engineering task · Enter sends, Shift+Enter adds a new line',
          )
        : targetsLoaded
          ? t(locale, '没有支持工程任务的目标。', 'No task-capable Studio target is available.')
          : t(locale, '正在加载工程任务目标…', 'Loading task targets…'))
    : activeTarget
      ? t(locale, 'Enter 发送 · Shift+Enter 换行', 'Enter sends · Shift+Enter adds a new line')
      : targetError || t(locale, '正在加载回复目标…', 'Loading reply target…')
  const estimateUsage = estimate?.usage
  const estimateContextPercent = estimateUsage
    && typeof estimateUsage.inputTokens === 'number'
    && typeof estimateUsage.contextWindow === 'number'
    && estimateUsage.contextWindow > 0
    && estimateUsage.inputTokens >= 0
    ? (estimateUsage.inputTokens / estimateUsage.contextWindow) * 100
    : null
  const estimateWarnings = Array.isArray(estimate?.warnings) ? estimate.warnings : []
  const attachmentCount = images.length + restoredAttachmentIds.length
  const canAddImages = effectiveRoute === 'reply'
    && canCompose
    && !submitting
    && !hasUploadingImages
    && attachmentCount < MAX_STUDIO_IMAGES
  const hasReadyImages = effectiveRoute === 'reply' && readyAttachmentIds.length > 0
  const canSubmitComposer = canCompose
    && (!!draft.trim() || hasReadyImages)
    && !submitting
    && !hasUploadingImages
    && !(effectiveRoute === 'task' && (!selectedTaskTarget || !!taskScopeError))

  return (
    <div className="v5-workspace studio-workspace" data-testid="studio-conversation-view">
      <header className="v5-conversation-header">
        <div className="v5-title-block">
          <h1>{conversation.title}</h1>
          <div className="v5-header-meta">
            <span className="studio-badge">Studio</span>
            <span className="v5-phase-tag">{locale === 'zh' ? projection.phaseLabel : projection.phaseLabelEn}</span>
            <span className="v5-state-tag" data-state={conversation.state}>
              {conversationStateLabel(conversation.state, locale)}
            </span>
            <span className="studio-live-tag">
              <span className="studio-live-dot" aria-hidden="true" />
              {t(locale, '实时', 'Live')}
            </span>
          </div>
        </div>
        <div className="v5-header-tools">
          <button
            type="button"
            className="v5-outline-button v5-small studio-settings-toggle"
            onClick={() => setAdvancedPanel('p1')}
            data-testid="studio-p1-toggle"
            aria-haspopup="dialog"
          >
            {t(locale, '空间 / 编排', 'Spaces / Flows')}
          </button>
          <button
            type="button"
            className="v5-outline-button v5-small studio-settings-toggle"
            onClick={() => setAdvancedPanel('p2')}
            data-testid="studio-p2-toggle"
            aria-haspopup="dialog"
          >
            {t(locale, '技能 / 工具', 'Skills / Tools')}
          </button>
          <button
            type="button"
            className="v5-outline-button v5-small studio-settings-toggle"
            onClick={() => setSettingsOpen(true)}
            data-testid="studio-settings-toggle"
          >
            <Settings size={13} /> {t(locale, 'Studio 设置', 'Studio settings')}
          </button>
          {studio.canAttachProjects && availableProjects.length > 0 && (
            <button
              type="button"
              className="v5-outline-button v5-small studio-attach-toggle"
              onClick={() => {
                setAttachOpen((open) => !open)
                setAttachError('')
              }}
              aria-expanded={attachOpen}
              aria-controls="studio-attach-panel"
              data-testid="studio-attach-toggle"
            >
              <Plus size={13} /> {t(locale, '添加项目', 'Add projects')}
            </button>
          )}
          <button
            type="button"
            className="v5-icon-button"
            onClick={() => void onRefresh()}
            aria-label={t(locale, '刷新或重试', 'Refresh or retry')}
            title={t(locale, '刷新或重试', 'Refresh or retry')}
          >
            <RefreshCw size={15} />
          </button>
        </div>
      </header>

      {studio.canAttachProjects && projects.length === 0 && (
        <div className="studio-attach-hint" role="note" data-testid="studio-attach-hint">
          {t(
            locale,
            '还没有接入本地仓库；请先在侧边栏接入仓库，再将项目添加到会话。',
            'No local repository connected yet; connect a repository from the sidebar before attaching projects.',
          )}
        </div>
      )}

      {studio.canAttachProjects && attachOpen && availableProjects.length > 0 && (
        <section
          id="studio-attach-panel"
          className="studio-attach-panel"
          aria-label={t(locale, '添加项目到会话', 'Attach projects to conversation')}
          data-testid="studio-attach-panel"
        >
          <div className="studio-attach-head">
            <strong>{t(locale, '添加项目', 'Add projects')}</strong>
            <button
              type="button"
              className="v5-icon-button"
              aria-label={t(locale, '关闭添加项目面板', 'Close attach projects panel')}
              onClick={() => {
                setAttachOpen(false)
                setAttachError('')
              }}
              disabled={attachBusy}
            >
              <X size={14} />
            </button>
          </div>
          <fieldset className="studio-attach-projects">
            <legend>{t(locale, '选择要加入的本地项目（只读）', 'Select local projects to attach (read-only)')}</legend>
            <div className="studio-attach-project-list">
              {availableProjects.map((project) => {
                const checked = attachSelectedIds.includes(project.id)
                return (
                  <label key={project.id} className="studio-task-check" data-checked={checked}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={attachBusy}
                      onChange={(event) => {
                        setAttachSelectedIds((current) => {
                          if (event.target.checked) {
                            return current.includes(project.id) ? current : [...current, project.id]
                          }
                          return current.filter((id) => id !== project.id)
                        })
                        if (attachError) setAttachError('')
                      }}
                    />
                    <span><strong>{project.code}</strong> {project.name}</span>
                  </label>
                )
              })}
            </div>
          </fieldset>
          <label className="v5-field studio-attach-purpose">
            <span>{t(locale, '加入目的', 'Purpose')}</span>
            <input
              type="text"
              value={attachPurpose}
              disabled={attachBusy}
              maxLength={2000}
              placeholder={t(locale, '说明为什么需要这些项目', 'Explain why these projects are needed')}
              onChange={(event) => {
                setAttachPurpose(event.target.value)
                if (attachError) setAttachError('')
              }}
            />
          </label>
          {attachError && <div className="v5-inline-error" role="alert">{attachError}</div>}
          <div className="studio-attach-actions">
            <button
              type="button"
              className="v5-outline-button v5-small"
              onClick={() => {
                setAttachOpen(false)
                setAttachError('')
              }}
              disabled={attachBusy}
            >
              {t(locale, '取消', 'Cancel')}
            </button>
            <button
              type="button"
              className="v5-primary"
              data-testid="studio-attach-confirm"
              onClick={() => void confirmAttach()}
              disabled={
                attachBusy ||
                attachSelectedIds.filter((id) => availableProjects.some((project) => project.id === id)).length === 0 ||
                !attachPurpose.trim()
              }
            >
              {attachBusy ? <LoaderCircle size={13} className="v5-spin" /> : <Plus size={13} />}
              {attachBusy ? t(locale, '正在添加…', 'Adding…') : t(locale, '确认添加', 'Add projects')}
            </button>
          </div>
        </section>
      )}

      {displayedGeneration && (
        <div
          className="studio-generation-bar"
          data-state={displayedGeneration.state}
          data-testid="studio-generation-bar"
        >
          <div className="studio-generation-info">
            <span>
              {t(locale, '生成状态', 'Generation')}:{' '}
              <strong data-state={displayedGeneration.state}>
                {generationStateLabel(displayedGeneration.state, locale)}
              </strong>
            </span>
            {usage && <span className="studio-generation-usage">{usage}</span>}
            <span className="studio-usage-metrics" data-testid="studio-usage-metrics">
              <span title={t(locale, '输入 token / 上下文窗口', 'Input tokens / context window')}>
                {t(locale, '上下文', 'Context')} {formatPercent(metrics.contextPercent)}
              </span>
              <span title={t(locale, '实测输出 token / 生成时间', 'Measured output tokens / generation time')}>
                TPS {formatTps(metrics.tps)}
              </span>
              <span title={t(locale, '缓存读取 token / 总输入 token', 'Cached input tokens / total input tokens')}>
                {t(locale, '缓存命中', 'Cache hit')} {formatPercent(metrics.cacheHitPercent)}
              </span>
            </span>
          </div>
          <div className="studio-generation-actions">
            {activeGeneration && (
              <button
                type="button"
                className="v5-outline-button is-danger"
                onClick={() => void stopGeneration()}
                disabled={controlBusy === 'stop'}
                data-testid="studio-stop-button"
              >
                {controlBusy === 'stop'
                  ? <LoaderCircle size={13} className="v5-spin" />
                  : <Square size={13} />}
                {controlBusy === 'stop' ? t(locale, '正在停止…', 'Stopping…') : t(locale, '停止', 'Stop')}
              </button>
            )}
            {canRegenerate && latestGeneration && (
              <button
                type="button"
                className="v5-outline-button"
                onClick={() => void regenerateGeneration()}
                disabled={controlBusy === 'regenerate'}
                data-testid="studio-regenerate-button"
              >
                {controlBusy === 'regenerate'
                  ? <LoaderCircle size={13} className="v5-spin" />
                  : <RefreshCw size={13} />}
                {controlBusy === 'regenerate'
                  ? t(locale, '正在重新生成…', 'Regenerating…')
                  : t(locale, '重新生成', 'Regenerate')}
              </button>
            )}
          </div>
        </div>
      )}
      {controlError && <div className="studio-control-error v5-inline-error" role="alert">{controlError}</div>}

      {projection.inputs.length > 0 && (
        <section className="studio-queue" aria-label={t(locale, '输入队列', 'Input queue')} data-testid="studio-queue">
          <div className="studio-queue-head">
            <strong>{t(locale, '输入队列', 'Input queue')}</strong>
            <span>{t(locale, `共 ${projection.inputs.length} 条`, `${projection.inputs.length} item(s)`)}</span>
          </div>
          {queueError && <div className="v5-inline-error" role="alert">{queueError}</div>}
          <ul className="studio-queue-list">
            {projection.inputs.map((input) => {
              const canWithdraw = input.canEdit === true && (input.state === 'accepted' || input.state === 'queued')
              const resolved = resolvedRecipientDisplay(input, projection.members, locale)
              return (
                <li key={input.id} className="studio-queue-item" data-state={input.state}>
                  <div className="studio-queue-body">
                    <p className="studio-body-text">{input.body}</p>
                    <div className="studio-queue-meta">
                      <span className="studio-state-chip" data-state={input.state}>
                        {inputStateLabel(input.state, locale)}
                      </span>
                      <span>{requestedActionLabel(input.requestedAction, locale)}</span>
                      <span>{t(locale, `接收方：${resolved}`, `Recipient: ${resolved}`)}</span>
                    </div>
                  </div>
                  {canWithdraw && (
                    <button
                      type="button"
                      className="v5-outline-button v5-small is-danger"
                      onClick={() => void withdrawInput(input)}
                      disabled={queueBusyId === input.id}
                      data-testid={`studio-withdraw-${input.id}`}
                    >
                      {queueBusyId === input.id ? <LoaderCircle size={12} className="v5-spin" /> : <X size={12} />}
                      {queueBusyId === input.id ? t(locale, '撤回中…', 'Withdrawing…') : t(locale, '撤回', 'Withdraw')}
                    </button>
                  )}
                </li>
              )
            })}
          </ul>
        </section>
      )}

      <section className="v5-timeline-panel" aria-label={t(locale, 'Studio 会话时间线', 'Studio conversation timeline')}>
        <div
          className="v5-timeline studio-timeline"
          ref={timelineRef}
          onScroll={(event) => {
            const element = event.currentTarget
            followRef.current = element.scrollTop + element.clientHeight >= element.scrollHeight - 72
          }}
        >
          {studioItems.length === 0 ? (
            <div className="v5-empty-timeline">
              <MessageSquare size={22} />
              <p>
                {t(
                  locale,
                  '还没有消息。发送一条消息开始 Studio 对话。',
                  'No messages yet. Send a message to start the Studio conversation.',
                )}
              </p>
            </div>
          ) : (
            studioItems.map((item) => {
              const revisionKey = `${item.id}:${item.itemRevision}`
              if (item.sourceType === 'studio_user' || item.sourceType === 'user_input') {
                const isTaskInput = item.sourceType === 'user_input'
                const taskTargetName = isTaskInput ? userInputTargetName(item, projection.members, locale) : ''
                const taskAction = isTaskInput ? inputActionLabel(item.payload.requestedAction, locale) : ''
                const taskStatus = isTaskInput ? userInputStateLabel(item.payload.status, locale) : ''
                const taskStatusRaw = isTaskInput && typeof item.payload.status === 'string' ? item.payload.status : ''
                return (
                  <article
                    className="studio-item studio-item-user"
                    key={revisionKey}
                    data-item-revision={item.itemRevision}
                    data-seq={item.seq}
                    data-source-type={item.sourceType}
                  >
                    {isTaskInput && (taskTargetName || taskAction || taskStatus) && (
                      <div className="studio-item-meta studio-item-meta-user">
                        {taskTargetName && <strong>{taskTargetName}</strong>}
                        {taskAction && <span>{taskAction}</span>}
                        {taskStatus && (
                          <span className="studio-state-chip" data-state={taskStatusRaw}>
                            {taskStatus}
                          </span>
                        )}
                      </div>
                    )}
                    <div className="studio-bubble studio-bubble-user">
                      <p className="studio-body-text">{item.body ?? ''}</p>
                    </div>
                  </article>
                )
              }
              const generation = generationFor(item)
              const payloadState = typeof item.payload.state === 'string' ? item.payload.state : undefined
              const state = payloadState ?? generation?.state
              const itemBody = item.body ?? ''
              const targetName = typeof item.payload.targetName === 'string' && item.payload.targetName.trim()
                ? item.payload.targetName
                : ''
              const itemError = errorText(item.payload.error) || errorText(generation?.error)
              const live = !!state && LIVE_GENERATION_STATES.has(state)
              return (
                <article
                  className="studio-item studio-item-reply"
                  key={revisionKey}
                  data-item-revision={item.itemRevision}
                  data-seq={item.seq}
                  data-state={state ?? ''}
                >
                  <div className="studio-item-meta">
                    <strong>{targetName || t(locale, 'Studio 回复', 'Studio reply')}</strong>
                    {state && (
                      <span className="studio-state-chip" data-state={state}>
                        {generationStateLabel(state, locale)}
                      </span>
                    )}
                  </div>
                  {(itemBody || live) && (
                    <div className="studio-bubble studio-bubble-reply">
                      {itemBody && <p className="studio-body-text">{itemBody}</p>}
                      {live && (
                        <span className="studio-streaming" role="status">
                          <LoaderCircle size={13} className="v5-spin" />
                          {itemBody
                            ? t(locale, '正在继续生成…', 'Still streaming…')
                            : `${generationStateLabel(state, locale)}…`}
                        </span>
                      )}
                    </div>
                  )}
                  {itemError && (
                    <div className="studio-item-error" role="alert">
                      <CircleAlert size={13} /> {itemError}
                    </div>
                  )}
                </article>
              )
            })
          )}
        </div>
      </section>

      <section className="v5-composer studio-composer" aria-label={t(locale, 'Studio 输入区', 'Studio composer')}>
        <div className="v5-composer-meta studio-composer-meta">
          <div className="studio-route-toggle" role="group" aria-label={t(locale, '消息路线', 'Message route')}>
            <button
              type="button"
              className={`studio-route-button ${effectiveRoute === 'reply' ? 'is-active' : ''}`}
              aria-pressed={effectiveRoute === 'reply'}
              data-testid="studio-route-reply"
              disabled={submitting || !studio.canReply}
              onClick={() => {
                setRoute('reply')
                if (error) setError('')
              }}
            >
              {t(locale, '普通回复', 'Reply')}
            </button>
            <button
              type="button"
              className={`studio-route-button ${effectiveRoute === 'task' ? 'is-active' : ''}`}
              aria-pressed={effectiveRoute === 'task'}
              data-testid="studio-route-task"
              disabled={submitting || !canUseTask}
              title={canUseTask
                ? t(locale, '工程任务：进入任务队列', 'Engineering task: queue a task')
                : t(locale, '请先为会话添加项目成员', 'Attach a project to the conversation first')}
              onClick={() => {
                setRoute('task')
                if (error) setError('')
              }}
            >
              {t(locale, '工程任务', 'Task')}
            </button>
          </div>
          <label className="studio-composer-target">
            {t(locale, '上下文', 'Context')}:{' '}
            <select
              aria-label={t(locale, '选择上下文模式', 'Context mode')}
              data-testid="studio-context-mode"
              value={contextMode}
              disabled={submitting}
              onChange={(event) => setContextMode(event.target.value as 'thread' | 'latest' | 'fresh')}
            >
              <option value="thread">{t(locale, '接着聊', 'Thread')}</option>
              <option value="latest">{t(locale, '最新进展', 'Latest')}</option>
              <option value="fresh">{t(locale, '新话题', 'Fresh')}</option>
            </select>
          </label>
          {effectiveRoute === 'task' ? (
            <label className="studio-composer-target">
              {t(locale, '发给', 'To')}:{' '}
              <select
                aria-label={t(locale, '切换工程任务目标', 'Studio target for the engineering task')}
                value={selectedTaskTarget ? targetOptionKey(selectedTaskTarget) : ''}
                disabled={!canUseTask || submitting || taskTargets.length === 0}
                onChange={(event) => setPickedTaskTargetKey(event.target.value)}
              >
                {!selectedTaskTarget && (
                  <option value="">
                    {targetsLoaded
                      ? t(locale, '没有可用目标', 'No targets available')
                      : t(locale, '正在加载…', 'Loading…')}
                  </option>
                )}
                {taskTargets.map((target) => (
                  <option key={targetOptionKey(target)} value={targetOptionKey(target)}>
                    {target.name} · {target.kind}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <label className="studio-composer-target">
              {t(locale, '发给', 'To')}:{' '}
              <select
                aria-label={t(locale, '切换下一条消息的 Studio 目标', 'Studio target for the next message')}
                value={activeTargetOptionKey}
                disabled={!studio.canReply || submitting}
                onChange={(event) => setPickedTargetKey(event.target.value)}
              >
                {activeTarget && !replyTargets.some((target) => targetOptionKey(target) === activeTargetOptionKey) && (
                  <option value={activeTargetOptionKey}>
                    {activeTargetName || activeTarget.id} · {activeTarget.kind}
                  </option>
                )}
                {replyTargets.map((target) => (
                  <option key={targetOptionKey(target)} value={targetOptionKey(target)}>
                    {target.name} · {target.kind}
                  </option>
                ))}
              </select>
            </label>
          )}
          {effectiveRoute === 'reply' && reasoningChoices.length > 0 && (
            <label className="studio-composer-target studio-reasoning-field">
              {t(locale, '推理强度', 'Reasoning')}:{' '}
              <select
                aria-label={t(locale, '推理强度', 'Reasoning effort')}
                value={reasoningValue}
                disabled={!studio.canReply || submitting}
                onChange={(event) => setReasoningEffort(event.target.value as StudioReasoningEffort)}
                data-testid="studio-reasoning-effort"
              >
                <option value="auto">{reasoningLabel('auto', locale)}</option>
                {reasoningChoices.map((effort) => (
                  <option key={effort} value={effort}>{reasoningLabel(effort, locale)}</option>
                ))}
              </select>
            </label>
          )}
          {effectiveRoute === 'task'
            ? selectedTaskTarget && <span className="studio-target-kind">{selectedTaskTarget.kind}</span>
            : activeTarget && <span className="studio-target-kind">{activeTarget.kind}</span>}
        </div>
        {effectiveRoute === 'task' && (
          <div className="studio-task-options">
            <div className="studio-task-field">
              <span className="studio-task-label">{t(locale, '项目范围', 'Project scope')}</span>
              {selectedTaskTarget?.kind === 'team' ? (
                <div
                  className="studio-task-projects"
                  role="group"
                  aria-label={t(locale, '团队任务项目范围', 'Team task project scope')}
                >
                  {projection.members.map((member) => {
                    const checked = taskProjectIds.includes(member.projectId)
                    return (
                      <label key={member.id} className="studio-task-check" data-checked={checked}>
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={submitting}
                          onChange={(event) => {
                            const id = member.projectId
                            setTaskProjectIds((current) => {
                              const present = current.includes(id)
                              if (event.target.checked) return present ? current : [...current, id]
                              return current.filter((entry) => entry !== id)
                            })
                          }}
                        />
                        <span>{member.projectCode} · {member.displayName}</span>
                      </label>
                    )
                  })}
                </div>
              ) : (
                <select
                  aria-label={t(locale, '任务项目范围', 'Task project scope')}
                  value={selectedTaskProjectIds[0] ?? ''}
                  disabled={submitting || projection.members.length === 0}
                  onChange={(event) => setTaskProjectIds(event.target.value ? [event.target.value] : [])}
                >
                  {projection.members.length === 0 && (
                    <option value="">{t(locale, '没有关联项目', 'No linked projects')}</option>
                  )}
                  {projection.members.map((member) => (
                    <option key={member.id} value={member.projectId}>
                      {member.projectCode} · {member.projectName}
                    </option>
                  ))}
                </select>
              )}
            </div>
            <label className="studio-task-field">
              <span className="studio-task-label">{t(locale, '意图', 'Intent')}</span>
              <select
                aria-label={t(locale, '任务意图', 'Task intent')}
                value={taskIntent}
                disabled={submitting}
                onChange={(event) => setTaskIntent(event.target.value as StudioIntent)}
              >
                <option value="auto">{t(locale, '自动（先调查再决定）', 'Auto (investigate first)')}</option>
                <option value="inspect">{t(locale, '只读调查', 'Read-only inspection')}</option>
                <option value="plan">{t(locale, '生成待审方案', 'Draft a plan')}</option>
              </select>
            </label>
            <label className="studio-task-field">
              <span className="studio-task-label">{t(locale, '时机', 'Timing')}</span>
              <select
                aria-label={t(locale, '任务时机', 'Task timing')}
                value={taskTiming}
                disabled={submitting}
                onChange={(event) => setTaskTiming(event.target.value as StudioTiming)}
              >
                <option value="auto">{t(locale, '自动', 'Auto')}</option>
                <option value="after_turn">{t(locale, '本轮结束后', 'After current turn')}</option>
              </select>
            </label>
          </div>
        )}
        {effectiveRoute === 'reply' && (
          <div className="studio-image-composer" data-testid="studio-image-composer">
            <input
              ref={imageInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              multiple
              hidden
              aria-label={t(locale, '选择图片', 'Choose images')}
              onChange={(event) => void onSelectImages(event)}
            />
            <div className="studio-image-composer-tools">
              <button
                type="button"
                className="v5-outline-button v5-small studio-image-add"
                onClick={() => imageInputRef.current?.click()}
                disabled={!canAddImages}
                data-testid="studio-image-add"
                title={attachmentCount >= MAX_STUDIO_IMAGES
                  ? t(locale, `每轮最多 ${MAX_STUDIO_IMAGES} 张图片`, `At most ${MAX_STUDIO_IMAGES} images per turn`)
                  : t(locale, 'PNG / JPEG / WebP，单张 ≤ 8 MiB，每轮最多 4 张', 'PNG / JPEG / WebP, ≤ 8 MiB each, up to 4 per turn')}
              >
                {hasUploadingImages
                  ? <LoaderCircle size={13} className="v5-spin" />
                  : <ImagePlus size={13} />}
                {t(locale, '添加图片', 'Add images')}
              </button>
              <span className="studio-image-hint">
                {t(locale, `PNG/JPEG/WebP · ≤8 MiB · 最多 ${MAX_STUDIO_IMAGES} 张`, `PNG/JPEG/WebP · ≤8 MiB · up to ${MAX_STUDIO_IMAGES}`)}
              </span>
            </div>
            {attachmentCount > 0 && (
              <ul className="studio-image-chips" aria-label={t(locale, '待发送图片', 'Images to send')}>
                {images.map((image) => (
                  <li
                    key={image.localId}
                    className="studio-image-chip"
                    data-state={image.state}
                    data-testid={`studio-image-chip-${image.localId}`}
                  >
                    <img src={image.previewUrl} alt={image.name} className="studio-image-thumb" />
                    <span className="studio-image-meta">
                      <span className="studio-image-name" title={image.name}>{image.name}</span>
                      <small>{formatImageBytes(image.size)}</small>
                      {image.state === 'uploading' && (
                        <small className="studio-image-state">
                          <LoaderCircle size={11} className="v5-spin" /> {t(locale, '上传中', 'Uploading')}
                        </small>
                      )}
                      {image.state === 'failed' && (
                        <small className="studio-image-state is-failed" role="alert">
                          {image.error || t(locale, '上传失败', 'Upload failed')}
                        </small>
                      )}
                    </span>
                    {image.state === 'failed' && (
                      <button
                        type="button"
                        className="v5-icon-button studio-image-action"
                        onClick={() => void retryDraftImage(image)}
                        disabled={submitting}
                        aria-label={t(locale, `重试上传 ${image.name}`, `Retry upload ${image.name}`)}
                        title={t(locale, '重试', 'Retry')}
                      >
                        <RefreshCw size={12} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="v5-icon-button studio-image-action"
                      onClick={() => removeDraftImage(image.localId)}
                      disabled={submitting}
                      aria-label={t(locale, `移除图片 ${image.name}`, `Remove image ${image.name}`)}
                      title={t(locale, '移除', 'Remove')}
                    >
                      <X size={12} />
                    </button>
                  </li>
                ))}
                {restoredAttachmentIds.map((attachmentId) => (
                  <li
                    key={`restored-${attachmentId}`}
                    className="studio-image-chip studio-image-chip-restored"
                    data-testid={`studio-restored-attachment-${attachmentId}`}
                  >
                    <span className="studio-restored-attachment-icon" aria-hidden="true">
                      <Paperclip size={13} />
                    </span>
                    <span className="studio-image-meta">
                      <span className="studio-image-name" title={attachmentId}>
                        {t(locale, '已上传附件', 'Uploaded attachment')}
                      </span>
                      <small className="studio-restored-attachment-id">{attachmentId}</small>
                    </span>
                    <button
                      type="button"
                      className="v5-icon-button studio-image-action"
                      onClick={() => removeRestoredAttachment(attachmentId)}
                      disabled={submitting}
                      aria-label={t(locale, `移除已上传附件 ${attachmentId}`, `Remove uploaded attachment ${attachmentId}`)}
                      title={t(locale, '移除', 'Remove')}
                    >
                      <X size={12} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {attachmentCount > 0 && !composeInfo.supportsImages && (
              <div className="studio-image-warning" role="note">
                {t(
                  locale,
                  '当前目标或默认模型不支持图片输入，请切换到图文模型或移除图片。',
                  'The current target or default model does not support image input; switch to a vision model or remove the images.',
                )}
              </div>
            )}
            {imageError && <div className="v5-inline-error" role="alert">{imageError}</div>}
          </div>
        )}
        {estimate && (
          <div
            className="studio-context-estimate"
            data-testid="studio-context-estimate"
            data-warn={estimateContextPercent !== null && estimateContextPercent >= 85}
            role="status"
          >
            <span className="studio-context-estimate-label">{t(locale, '草稿估算', 'Draft estimate')}</span>
            <span>
              {estimateContextPercent !== null && estimateUsage
                ? t(
                    locale,
                    `上下文约 ${formatTokenCount(estimateUsage.inputTokens)} / ${formatTokenCount(estimateUsage.contextWindow)} tokens（${formatPercent(estimateContextPercent)}）`,
                    `Context ≈ ${formatTokenCount(estimateUsage.inputTokens)} / ${formatTokenCount(estimateUsage.contextWindow)} tokens (${formatPercent(estimateContextPercent)})`,
                  )
                : t(
                    locale,
                    `上下文约 ${formatTokenCount(estimateUsage?.inputTokens)} tokens`,
                    `Context ≈ ${formatTokenCount(estimateUsage?.inputTokens)} tokens`,
                  )}
            </span>
            {typeof estimate.remainingTokens === 'number' && (
              <span>{t(locale, `剩余 ${formatTokenCount(estimate.remainingTokens)} tokens`, `${formatTokenCount(estimate.remainingTokens)} tokens remaining`)}</span>
            )}
            {estimateWarnings.map((warning) => (
              <span key={warning} className="studio-context-estimate-warning">{contextWarningLabel(warning, locale)}</span>
            ))}
          </div>
        )}
        <div className="v5-composer-box">
          <textarea
            aria-label={t(locale, 'Studio 消息', 'Studio message')}
            data-testid="studio-composer-input"
            placeholder={canCompose
              ? effectiveRoute === 'task'
                ? t(
                    locale,
                    '描述工程任务；Enter 提交，Shift+Enter 换行',
                    'Describe the engineering task; Enter submits, Shift+Enter adds a new line',
                  )
                : t(
                    locale,
                    '继续对话；Enter 发送，Shift+Enter 换行',
                    'Continue the conversation; Enter sends, Shift+Enter adds a new line',
                  )
              : readOnlyReason}
            value={draft}
            rows={3}
            disabled={!canCompose}
            onChange={(event) => {
              setDraft(event.target.value)
              if (error) setError('')
            }}
            onCompositionStart={() => { composingRef.current = true }}
            onCompositionEnd={() => { composingRef.current = false }}
            onKeyDown={onComposerKeyDown}
            aria-invalid={!!error}
          />
          <div className="v5-composer-actions">
            <span className="v5-composer-state">{readOnlyReason || composerHint}</span>
            <button
              type="button"
              className="v5-primary"
              data-testid="studio-send-button"
              onClick={() => void send()}
              disabled={!canSubmitComposer}
            >
              {submitting ? <LoaderCircle size={15} className="v5-spin" /> : <Send size={15} />}
              {submitting ? t(locale, '发送中…', 'Sending…') : t(locale, '发送', 'Send')}
            </button>
          </div>
        </div>
        {error && <div className="v5-inline-error" role="alert">{error}</div>}
        {notice && <div className="v5-inline-ok" role="status">{notice}</div>}
      </section>
      {settingsOpen && (
        <StudioSettings
          locale={locale}
          projects={projects}
          onClose={() => setSettingsOpen(false)}
          onCatalogChanged={() => {
            void loadTargets()
            void Promise.resolve(onRefresh()).catch(() => {})
          }}
          onOpenConversation={onOpenConversation}
        />
      )}
      {advancedPanel === 'p1' && (
        <StudioP1Panel
          locale={locale}
          conversationId={conversationId}
          conversationRevision={projection.conversation.revision}
          onChanged={async () => {
            try {
              await onRefresh()
            } catch {
              // Host refresh failure must not break the panel action result.
            }
          }}
          onClose={() => setAdvancedPanel(null)}
        />
      )}
      {advancedPanel === 'p2' && (
        <StudioP2Panel
          locale={locale}
          conversationId={conversationId}
          conversationRevision={projection.conversation.revision}
          onChanged={async () => {
            try {
              await onRefresh()
            } catch {
              // Host refresh failure must not break the panel action result.
            }
          }}
          onClose={() => setAdvancedPanel(null)}
        />
      )}
    </div>
  )
}
