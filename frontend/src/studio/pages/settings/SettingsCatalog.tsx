import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react'
import {
  Activity,
  ArrowLeft,
  Bot,
  Cpu,
  Globe,
  Inbox,
  Loader2,
  MessageSquare,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Users,
  X,
} from 'lucide-react'
import {
  answerStudioProfileRequest,
  createStudioModel,
  createStudioProvider,
  createStudioProfile,
  deleteStudioProfile,
  deleteStudioProvider,
  importStudioProviderModels,
  listStudioModels,
  listStudioProfileRequests,
  listStudioProfiles,
  listStudioProviders,
  newClientKey,
  probeStudioModel,
  probeStudioProvider,
  testStudioProvider,
  updateStudioModel,
  updateStudioProfile,
  updateStudioProvider,
  type StudioAgentPermission,
  type StudioBotTemplate,
  type StudioBotTool,
  type StudioCatalogModelInput,
  type StudioCatalogModelItem,
  type StudioCatalogModelUpdateInput,
  type StudioProfileHarness,
  type StudioProfileInput,
  type StudioProfileItem,
  type StudioProfileKind,
  type StudioProfileRequestItem,
  type StudioProfileUpdateInput,
  type StudioProviderItem,
  type StudioProviderProbeItem,
  type StudioProviderProbeResult,
  type StudioProviderProtocol,
  type StudioProviderTestResult,
  type StudioProviderUpdateInput,
} from '../../../api'
import { useStudio, useStudioActions } from '../../store'
import { errorText } from '../../types'
import {
  appendOpenCodeFailureGuide,
  isOpenCodeGoEntry,
  isOpenCodeGoProvider,
  openCodeFailureGuide,
  OPENCODE_GO_DISPLAY_NAME,
  OPENCODE_GO_LOGIN_GUIDE,
  OPENCODE_GO_SOURCE_LABEL,
} from '../../conversation/helpers'
import { conversationMatchesTarget } from '../../conversation/targetIdentity'
import { LoadingLine, Pill, PrefSwitch, formatDateTime, useIdempotencyKey, type PillTone } from '../ui'
import {
  engineStatusLabel,
  OpenCodeGoGuide,
  useEngineProbeStatuses,
  type EngineHarness,
  type EngineProbeStatus,
} from './EngineCapabilityNotes'
import {
  profileRequestBlockReason,
  profileRequestSemanticsNote,
} from './profileRequestPolicy'
import { useSettingsDirtySource, useSettingsGuard } from './settingsGuard'
import {
  DEFAULT_PROVIDER_PROTOCOL,
  SUPPORTED_PROVIDER_PROTOCOLS,
  isSupportedProviderProtocol,
  providerProtocolLabel,
} from '../../providerProtocol'
import {
  DEFAULT_REASONING_OPTIONS,
  formatReasoningOptions,
  parseReasoningOptionsInput,
  reasoningLabel,
} from '../../reasoning'
import {
  AGENT_PROMPT_PRESETS,
  BOT_TEMPLATE_PRESETS,
  DEFAULT_AGENT_PROMPT_PRESET,
  DEFAULT_BOT_TEMPLATE,
  agentPromptCategories,
  agentPromptPreset,
  botTemplateCategories,
  botTemplateLabel,
  botTemplatePreset,
} from '../../botTemplates'

type ReasoningEffort = NonNullable<StudioCatalogModelInput['reasoningEffort']>

const HARNESS_OPTIONS: StudioProfileHarness[] = ['PI', 'DSH', 'OPENCODE']
const BUILTIN_PROFILE_IDS = new Set(['ag-qh', 'ag-zy', 'bot-release', 'bot-review', 'matrix'])

const PERMISSION_OPTIONS: Array<{ value: StudioAgentPermission; label: string }> = [
  { value: 'read', label: '只读' },
  { value: 'ask', label: '按需审批' },
  { value: 'workspace', label: '工作区' },
]

const TOOL_OPTIONS: Array<{ value: StudioBotTool; label: string; hint: string }> = [
  { value: 'files', label: '读取文件', hint: '项目引用和文件附件' },
  { value: 'images', label: '图片输入', hint: '需要图文模型' },
  { value: 'checks', label: '运行检查', hint: '执行测试与检查' },
  { value: 'preview', label: '预览', hint: '本地预览页面' },
  { value: 'write', label: '写入', hint: '需同时启用读取文件' },
]

// OpenAI Chat Completions and OpenAI Responses are supported; legacy protocols stay labelled as
// unsupported so existing rows are readable without presenting them as usable choices.
const PROTOCOL_OPTIONS: Array<{ value: StudioProviderProtocol; label: string }> =
  SUPPORTED_PROVIDER_PROTOCOLS.map((value) => ({
    value,
    label: providerProtocolLabel(value),
  }))
const CREDENTIAL_REF_RE = /^env:MATRIX_STUDIO_KEY_([A-Z0-9_]+)$/
const KEY_ENV_PREFIX = 'env:MATRIX_STUDIO_KEY_'
const KEY_ENV_VAR_PREFIX = 'MATRIX_STUDIO_KEY_'

function permissionLabel(permission?: string | null): string {
  return PERMISSION_OPTIONS.find((item) => item.value === permission)?.label ?? permission ?? '按需审批'
}

function editableProviderProtocol(protocol?: string | null): StudioProviderProtocol {
  if (protocol && isSupportedProviderProtocol(protocol)) {
    return protocol as StudioProviderProtocol
  }
  return DEFAULT_PROVIDER_PROTOCOL
}

function credentialLabel(state?: string | null): string {
  if (state === 'ready') return '引用已配置'
  if (state === 'missing') return '缺少凭据'
  if (state === 'unneeded') return '无需凭据'
  return state || '未知'
}

function credentialEnvName(ref: string): string | null {
  const match = CREDENTIAL_REF_RE.exec(ref.trim())
  return match ? match[1]! : null
}

function providerDisplayEndpoint(provider: StudioProviderItem): string {
  return provider.endpointRedacted || provider.endpoint || ''
}

function providerVisibleCredentialRef(provider?: StudioProviderItem | null): string {
  const ref = provider?.credentialRef
  if (typeof ref !== 'string') return ''
  return CREDENTIAL_REF_RE.test(ref.trim()) ? ref.trim() : ''
}

function looksLikePlaintextSecret(value: string): boolean {
  return (
    /^(sk|pk|rk)-[A-Za-z0-9_-]{8,}/.test(value) ||
    /^Bearer\s+\S+/i.test(value) ||
    /\b(sk|pk|rk)-[A-Za-z0-9_-]{12,}/i.test(value) ||
    /\bBearer\s+\S{8,}/i.test(value)
  )
}

function isDemoSource(value?: string | null): boolean {
  if (!value) return false
  const normalized = value.toLowerCase()
  return (
    normalized === 'fixture' ||
    normalized === 'demo' ||
    normalized === 'mock' ||
    normalized === 'simulated' ||
    normalized === 'sample'
  )
}

function isOpenCodeGoProviderItem(provider?: StudioProviderItem | null): boolean {
  if (!provider) return false
  return (
    isOpenCodeGoProvider(provider.id) ||
    isOpenCodeGoProvider(provider.protocol) ||
    isOpenCodeGoProvider(provider.name) ||
    isOpenCodeGoProvider(provider.source)
  )
}

function isOpenCodeGoModelItem(
  model?: StudioCatalogModelItem | null,
  provider?: StudioProviderItem | null,
): boolean {
  if (!model) return false
  return (
    isOpenCodeGoEntry(model) ||
    isOpenCodeGoProvider(model.providerId) ||
    isOpenCodeGoProvider(model.provider) ||
    isOpenCodeGoProvider(model.source) ||
    isOpenCodeGoProviderItem(provider)
  )
}

function isDemoProvider(provider?: StudioProviderItem | null): boolean {
  if (!provider) return false
  if (isOpenCodeGoProviderItem(provider)) return false
  return provider.demo === true || isDemoSource(provider.source) || provider.protocol === 'fixture'
}

function isDemoModel(
  model?: StudioCatalogModelItem | null,
  provider?: StudioProviderItem | null,
): boolean {
  if (!model) return false
  if (isOpenCodeGoModelItem(model, provider)) return false
  return (
    model.demo === true ||
    isDemoSource(model.source) ||
    isDemoSource(model.probe?.source) ||
    model.providerId === 'fixture' ||
    isDemoProvider(provider)
  )
}

function isDemoProbeResult(result: StudioProviderProbeResult, items: StudioProviderProbeItem[]): boolean {
  return (
    result.demo === true ||
    isDemoSource(result.source) ||
    result.state === 'demo' ||
    items.some((item) => item.demo === true || isDemoSource(item.source))
  )
}

function isDemoTestResult(result: StudioProviderTestResult): boolean {
  return result.demo === true || isDemoSource(result.source) || result.state === 'demo'
}

interface EndpointInspection {
  kind: 'local' | 'https' | 'invalid'
  error?: string
  envName?: string
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host === '::1') return true
  if (!/^127(?:\.\d{1,3}){3}$/.test(host)) return false
  return host.split('.').every((part) => {
    const numeric = Number(part)
    return Number.isInteger(numeric) && numeric >= 0 && numeric <= 255
  })
}

function inspectEndpoint(raw: string): EndpointInspection {
  const value = raw.trim()
  if (!value) return { kind: 'invalid', error: '请填写完整的服务地址。' }
  if (/\s/.test(value)) {
    return { kind: 'invalid', error: '服务地址不能包含空白字符。' }
  }
  if (looksLikePlaintextSecret(value)) {
    return { kind: 'invalid', error: '服务地址中疑似包含明文密钥，请移除密钥后仅填写不含凭据的 base URL。' }
  }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return { kind: 'invalid', error: '服务地址格式无效，请填写完整的 base URL，例如 http://127.0.0.1:8080/v1。' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { kind: 'invalid', error: '服务地址仅支持 http（本机 127.0.0.1）或 https（外部服务）。' }
  }
  if (url.username || url.password) {
    return { kind: 'invalid', error: '服务地址不能包含用户名或密码，请改用环境变量凭据引用。' }
  }
  if (url.search || url.hash || value.includes('?') || value.includes('#')) {
    return { kind: 'invalid', error: '服务地址不能包含查询参数或片段（例如 ?key=），请只填写 base URL。' }
  }
  if (!url.hostname) {
    return { kind: 'invalid', error: '服务地址缺少主机名。' }
  }
  if (url.protocol === 'http:') {
    if (!isLoopbackHostname(url.hostname)) {
      return {
        kind: 'invalid',
        error: '外部服务必须使用 HTTPS；本机无密钥服务仅支持回环地址，例如 http://127.0.0.1:<端口>/v1。',
      }
    }
    if (!url.port) {
      return {
        kind: 'invalid',
        error: '本机服务地址需写明端口和完整 base URL，例如 http://127.0.0.1:8080/v1。',
      }
    }
    const port = Number(url.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { kind: 'invalid', error: '本机服务端口必须是 1 到 65535 之间的整数。' }
    }
    const path = url.pathname.replace(/\/+$/, '')
    if (!path || path === '/') {
      return {
        kind: 'invalid',
        error: '请填写完整的 base URL（通常以 /v1 结尾），例如 http://127.0.0.1:8080/v1。',
      }
    }
    return { kind: 'local' }
  }
  return { kind: 'https' }
}

function credentialRefError(value: string): string {
  const ref = value.trim()
  if (!ref) return ''
  if (looksLikePlaintextSecret(ref)) {
    return '请勿在设置页填写或粘贴明文密钥。外部 HTTPS 仅接受 env:MATRIX_STUDIO_KEY_<NAME> 环境变量引用。'
  }
  if (ref.startsWith('env:MATRIX_STUDIO_KEY_')) {
    const name = ref.slice(KEY_ENV_PREFIX.length)
    if (!name || !/^[A-Z0-9_]+$/.test(name)) {
      return '凭据引用名称无效：NAME 仅可包含大写字母、数字和下划线，例如 env:MATRIX_STUDIO_KEY_OPENAI。'
    }
    return ''
  }
  if (/^[a-z0-9_]+$/.test(ref) && (ref.includes('key') || ref.includes('secret') || ref.includes('token'))) {
    return '请勿填写明文密钥或自定义密钥名。外部 HTTPS 仅支持 env:MATRIX_STUDIO_KEY_<NAME>（NAME 仅含大写字母、数字、下划线）。'
  }
  return '外部 HTTPS 的凭据引用仅支持 env:MATRIX_STUDIO_KEY_<NAME>，NAME 仅可包含大写字母、数字和下划线。'
}

function credentialTone(state?: string | null): PillTone {
  if (state === 'ready' || state === 'unneeded') return 'ok'
  if (state === 'missing') return 'warn'
  return 'muted'
}

function probeStateLabel(state?: string | null): string {
  if (state === 'ok') return '通过'
  if (state === 'failed') return '失败'
  if (state === 'stale') return '已过期'
  return '未探测'
}

function probeStateTone(state?: string | null): PillTone {
  if (state === 'ok') return 'ok'
  if (state === 'failed' || state === 'stale') return 'warn'
  return 'muted'
}

function testStateLabel(state?: string | null): string {
  if (state === 'ok') return '通过'
  if (state === 'failed' || state === 'error') return '失败'
  if (state === 'demo' || state === 'fixture' || state === 'simulated') return '演示结果（非真实连接）'
  if (state === 'unsupported') return '协议未支持'
  if (state === 'missing' || state === 'missing_credential') return '缺少凭据'
  return state || '未知'
}

function actionErrorHint(error: unknown): string {
  const status = (error as { status?: number; code?: string }).status
  const code = (error as { code?: string }).code
  if (code === 'RESOURCE_IN_USE' || status === 409) {
    return '配置可能已被其他窗口修改或仍被引用，请刷新后按提示重试。'
  }
  return ''
}

function formatContextWindow(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '—'
  return `${tokens.toLocaleString('zh-CN')} tokens`
}

function useCatalogSelection<T extends { id: string }>(
  section: string,
  items: T[],
  visible: T[],
  setQuery: (query: string) => void,
) {
  const actions = useStudioActions()
  const searchRef = useRef<HTMLInputElement>(null)
  const [target, setTarget] = useState(() => {
    const params = new URLSearchParams(window.location.hash.split('?')[1])
    const id = params.get('selected')
    if (!id || params.get('section') !== section) return null
    return { id, name: params.get('name') || id, query: params.get('q') || '' }
  })
  const [selectedId, select] = useState<string | null>(target?.id ?? null)
  const setSelectedId = (id: string | null) => {
    if (target && id !== target.id) {
      setTarget(null)
      actions.setSettingsSection(section)
    }
    select(id)
  }

  // Only a deliberate selection can replace a missing global search result.
  const missing = target && !items.some((item) => item.id === target.id) ? target : null
  const selected = missing ? null : visible.find((item) => item.id === selectedId) ?? visible[0] ?? null
  const searchAgain = () => {
    if (!missing) return
    setQuery(missing.query || missing.name)
    searchRef.current?.focus()
    window.requestAnimationFrame(() => searchRef.current?.select())
  }
  return { selected, setSelectedId, missing, searchRef, searchAgain }
}

function MissingCatalogTarget({ target, onRefresh, onSearch, loading }: {
  target: { name: string; query: string }
  onRefresh: () => void
  onSearch: () => void
  loading: boolean
}) {
  return (
    <div className="page-empty pp-missing-target" role="status">
      <Search size={22} />
      <b>找不到「{target.name}」</b>
      <span>{target.query ? `原搜索词「${target.query}」。` : ''}请刷新目录，或从列表中选择其他条目。</span>
      <div className="pp-missing-actions">
        <button type="button" className="btn primary" onClick={onRefresh} disabled={loading}>
          {loading ? '刷新中…' : '刷新目录'}
        </button>
        <button type="button" className="btn" onClick={onSearch}>重新搜索</button>
      </div>
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/* Agents & Bots                                                              */
/* -------------------------------------------------------------------------- */

type ProfileField = 'name' | 'bio' | 'instructions' | 'tools'

const conversationStateLabels = {
  active: '进行中',
  paused: '已暂停',
  archived: '已归档',
  canceled: '已取消',
}

function profileConversationState(
  profile: StudioProfileItem,
  linkedModel?: StudioCatalogModelItem,
  hasEnabledModel = false,
): { tone: PillTone; label: string; detail: string } {
  if (!profile.enabled) {
    return {
      tone: 'muted',
      label: '对话已暂停',
      detail: '角色当前已停用；重新启用后才能发起新回复。',
    }
  }
  if (profile.modelId && !linkedModel) {
    return {
      tone: 'warn',
      label: '对话模型不可用',
      detail: `默认模型 ${profile.modelId} 不在当前目录中；请重新选择模型。`,
    }
  }
  if (linkedModel && !linkedModel.enabled) {
    return {
      tone: 'warn',
      label: '对话模型不可用',
      detail: `默认模型「${linkedModel.name}」已停用；请启用或更换模型。`,
    }
  }
  if (linkedModel?.credentialState === 'missing') {
    return {
      tone: 'warn',
      label: '对话模型待配置',
      detail: `默认模型「${linkedModel.name}」缺少凭据；补全凭据后才能发起回复。`,
    }
  }
  if (linkedModel?.probe?.state === 'failed') {
    return {
      tone: 'warn',
      label: '对话模型待复测',
      detail: `默认模型「${linkedModel.name}」最近一次探测失败；配置可保存，实际回复前请重新探测。`,
    }
  }
  if (linkedModel?.probe?.state === 'stale') {
    return {
      tone: 'muted',
      label: '对话模型待复测',
      detail: `默认模型「${linkedModel.name}」的探测结果已过期；发起回复前请复测。`,
    }
  }
  if (linkedModel?.probe?.state === 'ok') {
    return {
      tone: 'ok',
      label: '对话可用',
      detail: `默认模型「${linkedModel.name}」探测通过；普通回复不依赖本机工程引擎。`,
    }
  }
  if (linkedModel) {
    return {
      tone: 'muted',
      label: '对话可发起',
      detail: `默认模型「${linkedModel.name}」已启用；普通回复不依赖本机工程引擎，尚未完成模型探测，实际结果以供应商为准。`,
    }
  }
  return hasEnabledModel
    ? {
        tone: 'muted',
        label: '对话可发起',
        detail: '跟随已启用的默认模型；普通回复不依赖本机工程引擎，尚未完成模型探测，实际结果以供应商为准。',
      }
    : {
        tone: 'warn',
        label: '对话模型不可用',
        detail: '当前没有已启用的对话模型；请先在模型设置中启用。',
      }
}

export function ProfilesSettings({ kind }: { kind: StudioProfileKind }) {
  const actions = useStudioActions()
  const projects = useStudio((s) => s.projects)
  const conversations = useStudio((s) => s.conversations)
  const drafts = useStudio((s) => s.drafts)
  const [items, setItems] = useState<StudioProfileItem[]>([])
  const [models, setModels] = useState<StudioCatalogModelItem[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<'all' | 'on' | 'off'>('all')
  const [profileTab, setProfileTab] = useState<'overview' | 'chats' | 'access' | 'activity'>(
    'overview',
  )
  const [chatQuery, setChatQuery] = useState('')
  const [instructionsExpanded, setInstructionsExpanded] = useState(false)
  const [busy, setBusy] = useState('')
  const [editing, setEditing] = useState<'new' | string | null>(null)
  const [removal, setRemoval] = useState<{ profileId: string; error?: string } | null>(null)
  const removalRef = useRef<HTMLDivElement>(null)
  const [formDirty, setFormDirty] = useState(false)

  const [requestList, setRequestList] = useState<{
    profileId: string
    items: StudioProfileRequestItem[]
  } | null>(null)
  const [requestsLoading, setRequestsLoading] = useState(false)
  const [requestsError, setRequestsError] = useState('')
  const [requestsTick, setRequestsTick] = useState(0)
  const [requestActionError, setRequestActionError] = useState('')
  const [answering, setAnswering] = useState<{ requestId: string; option: string } | null>(null)
  const [lastAnswered, setLastAnswered] = useState<{
    profileId: string
    requestId: string
    conversationId: string
    turnId: string
  } | null>(null)

  const [name, setName] = useState('')
  const [bio, setBio] = useState('')
  const [instructions, setInstructions] = useState('')
  const [agentPreset, setAgentPreset] = useState('')
  const [harness, setHarness] = useState<StudioProfileHarness>('PI')
  const [permission, setPermission] = useState<StudioAgentPermission>('ask')
  const [template, setTemplate] = useState<StudioBotTemplate>(DEFAULT_BOT_TEMPLATE)
  const [tools, setTools] = useState<StudioBotTool[]>(['files'])
  const [projectIds, setProjectIds] = useState<string[]>([])
  const [modelId, setModelId] = useState('')
  const [enabled, setEnabled] = useState(true)
  const editorRef = useRef<HTMLFormElement>(null)
  const editorFocusRef = useRef<'engine' | null>(null)
  const [formError, setFormError] = useState<{ field?: ProfileField; message: string } | null>(null)
  const keys = useIdempotencyKey('studio-profile')
  const { guard } = useSettingsGuard()
  const noun = kind === 'bot' ? 'Bot' : 'Agent'
  const editingProfile =
    editing && editing !== 'new' ? items.find((item) => item.id === editing) ?? null : null
  const dirtyName = name.trim() || editingProfile?.name
  useSettingsDirtySource('profile-editor', dirtyName ? `${noun}「${dirtyName}」` : `新建 ${noun}`, formDirty)

  useLayoutEffect(() => {
    if (!formError || !editing || busy) return
    const control = editorRef.current?.querySelector<HTMLElement>(
      formError.field ? '[aria-invalid="true"]' : 'button[type="submit"]',
    )
    control?.focus({ preventScroll: true })
    control?.closest('.cat-field, .cat-footer')?.scrollIntoView({ block: 'nearest' })
  }, [formError, editing, busy])

  useLayoutEffect(() => {
    if (!editing || editorFocusRef.current !== 'engine') return
    const select = editorRef.current?.querySelector<HTMLSelectElement>('[data-profile-engine]')
    if (!select) return
    editorFocusRef.current = null
    select.focus({ preventScroll: true })
    select.scrollIntoView({ block: 'nearest' })
  }, [editing])

  useLayoutEffect(() => {
    if (!removal || busy) return
    const button = removal.error ? '.page-danger' : '.btn'
    removalRef.current?.querySelector<HTMLButtonElement>(button)?.focus({ preventScroll: true })
    removalRef.current?.scrollIntoView({ block: 'nearest' })
  }, [removal, busy])

  const {
    statuses: engineStatuses,
    loading: engineStatusLoading,
    refresh: refreshEngineStatuses,
  } = useEngineProbeStatuses({
    onProbed: () => actions.refreshTargets(),
  })

  const engineStatusOf = (selected?: StudioProfileHarness | null): EngineProbeStatus =>
    engineStatuses[(selected ?? 'PI') as EngineHarness]
  const engineSummary = (selected?: StudioProfileHarness | null): string => {
    const selectedHarness = selected ?? 'PI'
    return `${selectedHarness} · ${engineStatusLabel(engineStatusOf(selectedHarness), engineStatusLoading)}`
  }
  const unavailableEngines = (kind === 'agent' ? HARNESS_OPTIONS : []).filter(
    (candidate) => engineStatuses[candidate as EngineHarness]?.state === 'unavailable',
  )
  const unknownEngines = (kind === 'agent' ? HARNESS_OPTIONS : []).filter(
    (candidate) => engineStatuses[candidate as EngineHarness]?.state === 'unknown',
  )

  const loadSequence = useRef(0)
  const load = useCallback(
    async (quiet = false) => {
      const sequence = ++loadSequence.current
      if (!quiet) {
        setLoading(true)
        setLoadError('')
      }
      try {
        const [profileResult, modelResult] = await Promise.all([
          listStudioProfiles({ kind }),
          listStudioModels().catch(() => ({ items: [] as StudioCatalogModelItem[] })),
        ])
        if (sequence !== loadSequence.current) return
        setItems(Array.isArray(profileResult.items) ? profileResult.items : [])
        setModels(Array.isArray(modelResult.items) ? modelResult.items : [])
        setLoadError('')
      } catch (caught) {
        if (sequence === loadSequence.current) setLoadError(errorText(caught))
      } finally {
        if (sequence === loadSequence.current) setLoading(false)
      }
    },
    [kind],
  )

  useEffect(() => {
    void load()
  }, [load])

  const visible = useMemo(() => {
    const term = query.trim().toLowerCase()
    return items.filter((item) => {
      if (filter === 'on' && !item.enabled) return false
      if (filter === 'off' && item.enabled) return false
      if (!term) return true
      return [item.name, item.bio, item.instructions ?? '', item.harness ?? '', item.template ?? '', item.id]
        .join(' ')
        .toLowerCase()
        .includes(term)
    })
  }, [items, query, filter])

  const { selected, setSelectedId, missing, searchRef, searchAgain } = useCatalogSelection(
    kind === 'bot' ? 'bots' : 'agents', items, visible, setQuery,
  )

  const selectedProfileId = selected?.id ?? ''
  const requests = requestList?.profileId === selectedProfileId ? requestList.items : []
  useEffect(() => {
    setProfileTab('overview')
    setRemoval(null)
    setChatQuery('')
    setInstructionsExpanded(false)
    setRequestActionError('')
    setLastAnswered(null)
    setAnswering(null)
  }, [selectedProfileId, editing])

  useEffect(() => {
    let cancelled = false
    if (!selectedProfileId) {
      setRequestList(null)
      setRequestsError('')
      setRequestsLoading(false)
      return
    }
    setRequestsLoading(true)
    setRequestsError('')
    listStudioProfileRequests(selectedProfileId)
      .then((result) => {
        if (!cancelled) setRequestList({ profileId: selectedProfileId, items: result.items ?? [] })
      })
      .catch((caught) => {
        if (!cancelled) {
          setRequestList(null)
          setRequestsError(errorText(caught))
        }
      })
      .finally(() => {
        if (!cancelled) setRequestsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [selectedProfileId, requestsTick])

  const fillForm = (profile?: StudioProfileItem) => {
    const matchedAgentPreset = profile
      ? AGENT_PROMPT_PRESETS.find(
          (preset) => preset.instructions === (profile.instructions ?? ''),
        )?.id ?? ''
      : DEFAULT_AGENT_PROMPT_PRESET
    setName(profile?.name ?? '')
    setBio(profile?.bio ?? '')
    setInstructions(profile?.instructions ?? '')
    setAgentPreset(kind === 'agent' ? matchedAgentPreset : '')
    setHarness(profile?.harness ?? 'PI')
    setPermission(profile?.permission ?? 'ask')
    setTemplate(profile?.template ?? (kind === 'bot' ? DEFAULT_BOT_TEMPLATE : 'blank'))
    setTools(profile ? [...(profile.tools ?? [])] : ['files'])
    setProjectIds(profile?.projectIds ?? [])
    setModelId(profile?.modelId ?? '')
    setEnabled(profile?.enabled ?? true)
    setFormError(null)
    setFormDirty(false)
  }

  const openCreate = () => {
    fillForm()
    if (kind === 'bot') {
      const preset = botTemplatePreset(DEFAULT_BOT_TEMPLATE)
      if (preset) {
        setTemplate(preset.id)
        setName(preset.name)
        setBio(preset.bio)
        setInstructions(preset.instructions)
        setTools([...preset.tools])
      }
    } else {
      const preset = agentPromptPreset(DEFAULT_AGENT_PROMPT_PRESET)
      if (preset) {
        setAgentPreset(preset.id)
        setBio(preset.bio)
        setInstructions(preset.instructions)
      }
    }
    setEditing('new')
    setRemoval(null)
    setFormDirty(false)
  }

  const applyTemplateSelection = (next: StudioBotTemplate) => {
    setTemplate(next)
    const preset = botTemplatePreset(next)
    const fieldsMatchPreset = (field: 'name' | 'bio', value: string) =>
      BOT_TEMPLATE_PRESETS.some((item) => item[field] === value)
    if (editing === 'new') {
      if (!preset || preset.id === 'blank') {
        const wasPreset = BOT_TEMPLATE_PRESETS.some(
          (item) =>
            item.id !== 'blank' &&
            item.name === name &&
            item.bio === bio &&
            item.instructions === instructions,
        )
        if (!preset || wasPreset) {
          setName('')
          setBio('')
          setInstructions('')
          setTools(['files'])
        }
        return
      }
      if (!name.trim() || fieldsMatchPreset('name', name)) setName(preset.name)
      if (!bio.trim() || fieldsMatchPreset('bio', bio)) setBio(preset.bio)
      setInstructions(preset.instructions)
      setTools([...preset.tools])
      return
    }
    if (!preset || preset.id === 'blank' || instructions.trim()) return
    setInstructions(preset.instructions)
    setTools((current) => Array.from(new Set([...current, ...preset.tools])))
  }

  const applyPresetPrompt = () => {
    const preset = botTemplatePreset(template)
    if (!preset || preset.id === 'blank') return
    setInstructions(preset.instructions)
    setTools((current) => Array.from(new Set([...current, ...preset.tools])))
    setFormDirty(true)
    setFormError(null)
  }

  const applyAgentPromptSelection = (next: string) => {
    setAgentPreset(next)
    const preset = agentPromptPreset(next)
    if (!preset) return
    const bioMatchesPreset = AGENT_PROMPT_PRESETS.some((item) => item.bio === bio)
    if (!bio.trim() || bioMatchesPreset) setBio(preset.bio)
    setInstructions(preset.instructions)
  }

  const openEdit = (profile: StudioProfileItem) => {
    setSelectedId(profile.id)
    fillForm(profile)
    setEditing(profile.id)
    setRemoval(null)
    setFormDirty(false)
  }

  const discardGuardOptions = {
    title: '放弃未保存的更改？',
    confirmLabel: '放弃更改',
  }

  const leaveEditor = () => {
    guard(
      () => {
        setEditing(null)
        setFormError(null)
        setFormDirty(false)
      },
      discardGuardOptions,
    )
  }

  const startCreate = () => {
    guard(() => openCreate(), discardGuardOptions)
  }

  const startEdit = (profile: StudioProfileItem, focusEngine = false) => {
    guard(() => {
      if (focusEngine) editorFocusRef.current = 'engine'
      openEdit(profile)
    }, discardGuardOptions)
  }

  const pickProfile = (profileId: string) => {
    guard(
      () => {
        setSelectedId(profileId)
        setEditing(null)
        setRemoval(null)
        setFormDirty(false)
      },
      discardGuardOptions,
    )
  }

  const toggleTool = (tool: StudioBotTool, checked: boolean) => {
    setTools((current) => {
      if (checked) {
        const next = current.includes(tool) ? current : [...current, tool]
        if (tool === 'write' && !next.includes('files')) return [...next, 'files']
        return next
      }
      if (tool === 'files') return current.filter((item) => item !== 'files' && item !== 'write')
      return current.filter((item) => item !== tool)
    })
  }

  const toggleProject = (projectId: string, checked: boolean) => {
    setProjectIds((current) =>
      checked
        ? current.includes(projectId)
          ? current
          : [...current, projectId]
        : current.filter((item) => item !== projectId),
    )
  }

  async function submitProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const nameValue = name.trim()
    const bioValue = bio.trim()
    const instructionsValue = instructions.trim()
    if (!nameValue) {
      setFormError({ field: 'name', message: '请填写名称。' })
      return
    }
    if (nameValue.length > 40) {
      setFormError({ field: 'name', message: '名称最多 40 个字符。' })
      return
    }
    if (!bioValue) {
      setFormError({ field: 'bio', message: kind === 'bot' ? '请填写简介。' : '请填写职责或简介。' })
      return
    }
    if (bioValue.length > 600) {
      setFormError({ field: 'bio', message: kind === 'bot' ? '简介最多 600 个字符。' : '职责最多 600 个字符。' })
      return
    }
    if (instructionsValue.length > 8000) {
      setFormError({ field: 'instructions', message: '角色指令最多 8000 个字符。' })
      return
    }
    if (kind === 'bot' && tools.includes('write') && !tools.includes('files')) {
      setFormError({ field: 'tools', message: '启用写入时必须同时启用读取文件。' })
      return
    }
    setBusy('save')
    setFormError(null)
    try {
      const shared = {
        name: nameValue,
        bio: bioValue,
        modelId: modelId || null,
        enabled,
        ...(kind === 'agent'
          ? { harness, permission, instructions: instructionsValue || null }
          : { template, tools, projectIds, instructions: instructionsValue || null }),
      }
      if (editing === 'new') {
        const payload: StudioProfileInput = { kind, ...shared }
        const result = await createStudioProfile(payload, keys.keyFor(JSON.stringify(payload)))
        keys.reset()
        setSelectedId(result.item.id)
        actions.showToast(`${noun} 已创建`, result.item.name, 'ok')
      } else {
        const target = items.find((item) => item.id === editing)
        if (!target) throw new Error('角色已不存在，请刷新后重试。')
        const payload: StudioProfileUpdateInput = { expectedVersion: target.version, ...shared }
        const result = await updateStudioProfile(
          target.id,
          payload,
          keys.keyFor(JSON.stringify([target.id, payload])),
        )
        keys.reset()
        setSelectedId(result.item.id)
        actions.showToast(`${noun} 已保存`, result.item.name, 'ok')
      }
      const wasEdit = editing && editing !== 'new' ? editing : null
      setFormDirty(false)
      setEditing(null)
      setRemoval(null)
      await load(true)
      await actions.refreshTargets()
      if (wasEdit) setRequestsTick((tick) => tick + 1)
    } catch (caught) {
      const conflict = (caught as { status?: number }).status === 409 && editing !== 'new'
      setFormError({ message: conflict ? '此配置已有新版本。请核对更改后重新保存。' : errorText(caught) })
      if (conflict) await load(true)
    } finally {
      setBusy('')
    }
  }

  async function toggleEnabled(profile: StudioProfileItem) {
    if (busy) return
    setBusy(`toggle:${profile.id}`)
    try {
      await updateStudioProfile(
        profile.id,
        { expectedVersion: profile.version, enabled: !profile.enabled },
        newClientKey('studio-profile'),
      )
      await load(true)
      await actions.refreshTargets()
      actions.showToast(profile.enabled ? '已停用' : '已启用', profile.name, 'ok')
    } catch (caught) {
      actions.showToast('操作失败', errorText(caught), 'error')
      void load(true)
    } finally {
      setBusy('')
    }
  }

  async function removeProfile(profile: StudioProfileItem) {
    if (busy || removal?.profileId !== profile.id) return
    setBusy(`delete:${profile.id}`)
    try {
      await deleteStudioProfile(profile.id, profile.version, newClientKey('studio-profile'))
      setRemoval(null)
      if (selected?.id === profile.id) setSelectedId(null)
      if (editing === profile.id) {
        setEditing(null)
        setFormDirty(false)
      }
      await load(true)
      await actions.refreshTargets()
      actions.showToast(`${noun} 已删除`, profile.name, 'ok')
    } catch (caught) {
      setRemoval({ profileId: profile.id, error: errorText(caught) })
      if ((caught as { status?: number }).status === 409) await load(true)
    } finally {
      setBusy('')
    }
  }

  async function answerRequest(
    profile: StudioProfileItem,
    request: StudioProfileRequestItem,
    option: string,
  ) {
    if (busy) return
    const blocked = profileRequestBlockReason(profile, request)
    if (blocked) {
      setRequestActionError(blocked)
      return
    }
    setBusy(`answer:${request.id}`)
    setAnswering({ requestId: request.id, option })
    setRequestActionError('')
    try {
      const result = await answerStudioProfileRequest(
        profile.id,
        request.id,
        { expectedVersion: request.version, optionId: option },
        newClientKey('studio-answer'),
      )
      setLastAnswered({
        profileId: profile.id,
        requestId: request.id,
        conversationId: result.conversationId,
        turnId: result.turnId,
      })
      setRequestsTick((tick) => tick + 1)
      await actions.refreshConversations()
    } catch (caught) {
      setRequestActionError(errorText(caught))
      setRequestsTick((tick) => tick + 1)
    } finally {
      setBusy('')
      setAnswering(null)
    }
  }

  const pendingRequests = requests.filter((request) => request.state === 'pending')
  const historyRequests = requests.filter((request) => request.state !== 'pending')
  const editingBuiltin = !!editingProfile && BUILTIN_PROFILE_IDS.has(editingProfile.id)
  const selectedTemplatePreset = botTemplatePreset(template)
  const fieldState = (field: ProfileField) => formError?.field === field
    ? { 'aria-invalid': true, 'aria-describedby': 'profile-field-error' }
    : {}
  const fieldError = (field: ProfileField) => formError?.field === field ? (
    <small id="profile-field-error" role="alert">{formError.message}</small>
  ) : null
  const saveError = formError && !formError.field ? formError.message : ''

  const renderEditor = () => (
    <form
      ref={editorRef}
      className="cat-form pp-editor"
      onSubmit={submitProfile}
      onChange={() => {
        setFormDirty(true)
        setFormError(null)
      }}
      data-dirty={formDirty ? 'true' : undefined}
      autoComplete="off"
      noValidate
    >
      <div className="pp-edit-title">
        <button
          type="button"
          className="icon"
          aria-label="返回角色列表"
          title="返回角色列表"
          onClick={leaveEditor}
          disabled={busy === 'save'}
        >
          <ArrowLeft size={16} />
        </button>
        <strong>
          {editing === 'new' ? `新建 ${noun}` : `编辑 ${editingProfile?.name ?? noun}`}
        </strong>
        {formDirty ? <span className="pp-unsaved-pill">未保存</span> : null}
      </div>
      <div className="cat-pair">
        <label className="cat-field">
          <span>名称</span>
          <input
            {...fieldState('name')}
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={40}
            required
            readOnly={editingBuiltin}
            placeholder={kind === 'bot' ? '例如 审阅助手' : '例如 知远'}
            disabled={busy === 'save'}
          />
          {fieldError('name')}
          {editingBuiltin ? <small>内置角色名称不可修改，可调整职责、模型与权限。</small> : null}
        </label>
        {kind === 'agent' ? (
          <label className="cat-field">
            <span>引擎（Harness）</span>
            <select
              data-profile-engine="true"
              value={harness}
              onChange={(event) => setHarness(event.target.value as StudioProfileHarness)}
              disabled={busy === 'save' || editingProfile?.id === 'ag-qh'}
            >
              {HARNESS_OPTIONS.map((option) => {
                const status = engineStatuses[option as EngineHarness]
                return (
                  <option key={option} value={option}>
                    {option} · {engineStatusLabel(status, engineStatusLoading)}
                  </option>
                )
              })}
            </select>
            <small>
              {engineStatusLoading || engineStatusOf(harness).loading
                ? `正在通过后端探测本机 ${harness} CLI…`
                : engineStatusOf(harness).state === 'available'
                  ? `后端探测：本机 ${harness} CLI 可用${engineStatusOf(harness).version ? `（${engineStatusOf(harness).version}）` : ''}；登录与模型可用性仍以实际执行为准。`
                  : engineStatusOf(harness).state === 'unavailable'
                    ? `后端探测：本机 ${harness} 当前不可用${engineStatusOf(harness).reason ? `（${engineStatusOf(harness).reason}）` : ''}。保存配置不受限，但修复后该引擎才能执行工程任务，不应视为可用工程能力。`
                    : '后端尚未给出明确的探测结果；未知状态不会自动判定为不可用，可点击「重新探测引擎并刷新目标」后复核（无需重启）。'}
            </small>
          </label>
        ) : (
          <label className="cat-field">
            <span>模板（预制 Prompt）</span>
            <select
              value={template}
              onChange={(event) => applyTemplateSelection(event.target.value as StudioBotTemplate)}
              disabled={busy === 'save'}
            >
              {botTemplateCategories().map((group) => (
                <optgroup key={group.category} label={group.category}>
                  {group.presets.map((preset) => (
                    <option key={preset.id} value={preset.id}>
                      {preset.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            {selectedTemplatePreset ? (
              <small data-bot-template-hint={selectedTemplatePreset.id}>
                {selectedTemplatePreset.id === 'blank'
                  ? '空白模板不预填角色指令，可在下方自由填写。'
                  : `${selectedTemplatePreset.description} 选择后会自动填入下方角色指令与推荐工具，可继续编辑。`}
              </small>
            ) : null}
          </label>
        )}
      </div>
      {kind === 'agent' ? (
        <label className="cat-field">
          <span>提示词模板</span>
          <select
            data-agent-preset
            value={agentPreset}
            onChange={(event) => applyAgentPromptSelection(event.target.value)}
            disabled={busy === 'save'}
          >
            <option value="">自定义提示词</option>
            {agentPromptCategories().map((group) => (
              <optgroup key={group.category} label={group.category}>
                {group.presets.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
          <small data-agent-template-hint={agentPromptPreset(agentPreset)?.id ?? 'custom'}>
            {agentPromptPreset(agentPreset)
              ? `${agentPromptPreset(agentPreset)!.description} 选择后填入角色指令，可继续编辑。`
              : '选择一个角色模板，或直接在下方编写自己的提示词。'}
          </small>
        </label>
      ) : null}
      <label className="cat-field">
        <span>{kind === 'bot' ? '简介' : '职责 / 简介（仅展示）'}</span>
        <textarea
          {...fieldState('bio')}
          rows={4}
          maxLength={600}
          required
          value={bio}
          onChange={(event) => setBio(event.target.value)}
          placeholder={
            kind === 'bot'
              ? '用于列表和详情展示的 Bot 简介（仅展示，不会发送给模型）'
              : '用于列表和详情展示的 Agent 职责说明（仅展示，不会作为角色指令发送）'
          }
          disabled={busy === 'save'}
        />
        {fieldError('bio')}
        <small>仅用于列表和详情展示。</small>
      </label>
      <div className="cat-field">
        <span className="between">
          <span>{kind === 'bot' ? '角色指令（Bot 提示词）' : '角色指令（Agent 提示词）'}</span>
          {kind === 'bot' &&
          editing !== 'new' &&
          selectedTemplatePreset &&
          selectedTemplatePreset.id !== 'blank' &&
          instructions !== selectedTemplatePreset.instructions ? (
            <button
              type="button"
              className="btn"
              onClick={applyPresetPrompt}
              disabled={busy === 'save'}
            >
              填入模板提示词
            </button>
          ) : null}
          {kind === 'agent' &&
          agentPromptPreset(agentPreset) &&
          instructions !== agentPromptPreset(agentPreset)!.instructions ? (
            <button
              type="button"
              className="btn"
              onClick={() => {
                const preset = agentPromptPreset(agentPreset)
                if (preset) {
                  setInstructions(preset.instructions)
                  setFormDirty(true)
                  setFormError(null)
                }
              }}
              disabled={busy === 'save'}
            >
              填入模板提示词
            </button>
          ) : null}
        </span>
        <textarea
          {...fieldState('instructions')}
          aria-label="角色指令"
          className="pp-prompt-textarea"
          rows={10}
          maxLength={8000}
          value={instructions}
          onChange={(event) => {
            const next = event.target.value
            setInstructions(next)
            if (kind === 'agent') {
              const current = agentPromptPreset(agentPreset)
              if (current && next !== current.instructions) setAgentPreset('')
            }
          }}
          placeholder="例如：你是一名严谨的发布审阅助手，请先说明角色与目标，再列出工作方式、输出格式和边界。留空保存表示不发送角色指令。"
          disabled={busy === 'save'}
        />
        {fieldError('instructions')}
        <small
          title={
            kind === 'bot'
              ? '角色指令随模型请求发送，用于限定角色、工作方式与输出格式；不会授予工具、文件、项目或外部服务权限。'
              : '角色指令随 Agent 的模型请求和协作分工生效；工程任务仍遵循引擎、权限与审批边界。'
          }
        >
          {kind === 'bot'
            ? '随模型请求发送，不会授予工具、文件或项目权限。留空保存会清除指令。'
            : '随模型请求与协作分工生效，不会扩大工具、权限或访问范围。留空保存会清除指令。'}
          {' '}
          {instructions.length}/8000
        </small>
      </div>
      <div className="cat-pair">
        <label className="cat-field">
          <span>默认模型</span>
          <select
            value={modelId}
            onChange={(event) => setModelId(event.target.value)}
            disabled={busy === 'save'}
          >
            <option value="">跟随默认</option>
            {models.map((model) => (
              <option key={model.id} value={model.id}>
                {model.name} · {model.code}
              </option>
            ))}
          </select>
          {editing === 'new' ? (
              <small>保存时使用当前可用的默认模型。</small>
          ) : null}
        </label>
        {kind === 'agent' ? (
          <label className="cat-field">
            <span>工程权限</span>
            <select
              value={permission}
              onChange={(event) => setPermission(event.target.value as StudioAgentPermission)}
              disabled={busy === 'save'}
            >
              {PERMISSION_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            {permission === 'read' ? (
              <small>只读 Agent 提交的工程任务不会获得可写计划步骤；即使引擎建议写入，也会降级为只读核对或拒绝。</small>
            ) : null}
          </label>
        ) : (
          <div className="cat-field">
            <span>可用工具</span>
            <div className="page-inline-checks" role="group" aria-label="可用工具">
              {TOOL_OPTIONS.map((option) => (
                <label
                  className="cat-check"
                  key={option.value}
                  title={option.hint}
                >
                  <input
                    {...(option.value === 'files' ? fieldState('tools') : {})}
                    type="checkbox"
                    checked={tools.includes(option.value)}
                    onChange={(event) => toggleTool(option.value, event.target.checked)}
                    disabled={busy === 'save'}
                  />
                  {option.label}
                </label>
              ))}
            </div>
            {fieldError('tools')}
            <small>写入与检查仍需工程任务的项目范围和计划授权。</small>
          </div>
        )}
      </div>
      {kind === 'bot' ? (
        <div className="cat-field">
          <span>允许访问的项目</span>
          <div className="page-inline-checks" role="group" aria-label="允许访问的项目">
            {projects.length === 0 ? (
              <small>尚未登记项目。</small>
            ) : (
              projects.map((project) => (
                <label className="cat-check" key={project.id}>
                  <input
                    type="checkbox"
                    checked={projectIds.includes(project.id)}
                    onChange={(event) => toggleProject(project.id, event.target.checked)}
                    disabled={busy === 'save'}
                  />
                  {project.name} <small>{project.code}</small>
                </label>
              ))
            )}
          </div>
          <small>未勾选项目时，仅使用对话内容。</small>
        </div>
      ) : null}
      <label className="cat-check">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => setEnabled(event.target.checked)}
          disabled={busy === 'save'}
        />
        启用该 {noun}
      </label>
      <div className="cat-footer">
        {saveError ? (
          <p className="pp-action-error" id="profile-save-error" role="alert">
            <strong>未保存</strong> · {saveError}
          </p>
        ) : null}
        <button type="button" className="btn" onClick={leaveEditor} disabled={busy === 'save'}>
          取消
        </button>
        <button
          type="submit"
          className="btn primary"
          disabled={busy === 'save'}
          aria-describedby={saveError ? 'profile-save-error' : undefined}
        >
          {busy === 'save' ? '保存中…' : saveError ? '重试保存' : editing === 'new' ? '创建' : '保存'}
        </button>
      </div>
    </form>
  )

  const renderDetail = (profile: StudioProfileItem) => {
    const linkedModel = models.find((model) => model.id === profile.modelId)
    const engineState = engineStatusOf(profile.harness)
    const conversationState = profileConversationState(
      profile,
      linkedModel,
      models.some((model) => model.enabled),
    )
    const headingStatus: { tone: PillTone; label: string } =
      kind === 'bot'
        ? { tone: profile.enabled ? 'ok' : 'muted', label: profile.enabled ? '已启用' : '已停用' }
        : !profile.enabled
          ? { tone: 'muted', label: '角色已停用' }
          : engineStatusLoading
            ? { tone: 'muted', label: '角色已启用 · 正在检测引擎' }
            : engineState.state === 'unavailable'
              ? { tone: 'warn', label: '角色已启用 · 工程任务不可用' }
              : engineState.state === 'available'
                ? { tone: 'ok', label: '角色已启用 · 工程任务可用' }
                : { tone: 'muted', label: '角色已启用 · 工程任务待探测' }
    const taskCapability: { tone: PillTone; label: string; detail: string } | null =
      kind === 'agent'
        ? engineStatusLoading
          ? {
              tone: 'muted',
              label: '正在检测',
              detail: `正在探测本机 ${profile.harness ?? 'PI'} CLI；未知状态不会判定为不可用。`,
            }
          : engineState.state === 'unavailable'
            ? {
                tone: 'warn',
                label: '不可用',
                detail: `${engineSummary(profile.harness)}${engineState.reason ? ` · ${engineState.reason}` : ''}。修复 CLI 或更换引擎后才能执行工程任务。`,
              }
            : engineState.state === 'available'
              ? {
                  tone: 'ok',
                  label: '可执行',
                  detail: `${engineSummary(profile.harness)}；实际执行仍需项目范围与权限审批。`,
                }
              : {
                  tone: 'muted',
                  label: '待探测',
                  detail: `${engineSummary(profile.harness)}；尚未取得明确探测结果，未知状态不会判定为不可用。`,
                }
        : null
    const allowedProjects = (profile.projectIds ?? [])
      .map((projectId) => projects.find((project) => project.id === projectId)?.name ?? projectId)
      .join('、')
    const allowedProjectIds = new Set(profile.projectIds ?? [])
    const instructionText = (profile.instructions ?? '').trim()
    const longInstruction = instructionText.length > 24 || instructionText.includes('\n')
    const instructionValue = instructionText ? (
      <div className="pp-prompt-cell">
        <div
          className="pp-prompt-preview"
          data-expanded={instructionsExpanded || !longInstruction ? 'true' : undefined}
        >
          {instructionText}
        </div>
        {longInstruction ? (
          <button
            type="button"
            className="pp-prompt-toggle"
            aria-expanded={instructionsExpanded}
            onClick={() => setInstructionsExpanded((current) => !current)}
          >
            {instructionsExpanded ? '收起' : '展开全部'}（{instructionText.length} 字）
          </button>
        ) : null}
      </div>
    ) : (
      '未配置（仅简介，不发送角色指令）'
    )
    const queryText = chatQuery.trim().toLowerCase()
    const matchesProfileDraft = (targetKey: string | null | undefined) => {
      if (!targetKey) return false
      const parts = targetKey.split(':')
      return (
        parts.length >= 3 &&
        parts[0] === profile.kind &&
        parts.slice(1, -1).join(':') === profile.id
      )
    }
    const matchedConversations = conversations.filter((item) => {
      if (item.studio?.group) return false
      const byIdentity = conversationMatchesTarget(item, profile.kind, profile.id)
      const legacyNameOnly =
        !item.studio?.lastTargetKind && item.studio?.lastTargetName === profile.name
      if (!byIdentity && !legacyNameOnly) return false
      if (!queryText) return true
      return [
        item.conversation.title,
        item.studio?.lastTargetName ?? '',
        ...(item.studio?.projectCodes ?? []),
      ]
        .join(' ')
        .toLowerCase()
        .includes(queryText)
    })
    const matchedDrafts = Object.entries(drafts).filter(([, draft]) => {
      if (!matchesProfileDraft(draft.targetKey)) return false
      if (!draft.body.trim()) return false
      if (!queryText) return true
      return draft.body.toLowerCase().includes(queryText)
    })
    const tabs: Array<[typeof profileTab, string]> = [
      ['overview', '概览'],
      ['chats', '对话'],
      ['access', kind === 'bot' ? '工具与项目' : '启动设置'],
      ['activity', '活动'],
    ]
    const showPending = pendingRequests.length > 0 || Boolean(requestsError || requestActionError || lastAnswered)
    const pendingPanel = (
      <>
        {showPending ? (
          <h3>待处理请求{pendingRequests.length ? ` · ${pendingRequests.length}` : ''}</h3>
        ) : null}
        {requestsLoading && requests.length === 0 ? <LoadingLine label="读取请求中…" /> : null}
        {pendingRequests.length > 0 && profile.enabled ? (
          <small className="pp-note muted" title={profileRequestSemanticsNote(profile)}>
            答复会写入会话，工程任务仍需单独授权。
          </small>
        ) : null}
        {requestActionError ? (
          <p className="cat-notice warn" role="alert">
            请求未受理：{requestActionError}
          </p>
        ) : null}
        {lastAnswered && lastAnswered.profileId === profile.id ? (
          <div className="pp-decision pp-box pp-decision-result" role="status">
            <div className="between">
              <b>已答复</b>
              <small>{lastAnswered.conversationId}</small>
            </div>
            <small>
              请求 {lastAnswered.requestId} · 回合 {lastAnswered.turnId}
            </small>
            <div className="row">
              <button
                type="button"
                className="btn"
                onClick={() => void actions.openConversation(lastAnswered.conversationId)}
              >
                打开会话
              </button>
            </div>
          </div>
        ) : null}
        {requestsError ? (
          <p className="cat-notice warn" role="status">
            读取请求失败：{requestsError}{' '}
            <button
              type="button"
              className="btn"
              onClick={() => setRequestsTick((tick) => tick + 1)}
            >
              重试
            </button>
          </p>
        ) : null}
        {pendingRequests.map((request) => {
          const blocked = profileRequestBlockReason(profile, request)
          return (
            <div className="pp-decision pp-box" key={request.id}>
              <div className="between">
                <b>
                  <Inbox size={17} /> 需要你的决定
                </b>
                <small>
                  {request.projectId
                    ? projects.find((project) => project.id === request.projectId)?.code ??
                      request.projectId
                    : '全局'}{' '}
                  / {request.path}
                </small>
              </div>
              <p>{request.question}</p>
              {request.conversationId ? (
                <div className="pp-line pp-request-conv">
                  <small className="muted">已关联会话 {request.conversationId}</small>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void actions.openConversation(request.conversationId!)}
                  >
                    打开会话
                  </button>
                </div>
              ) : null}
              {blocked ? (
                <small className="pp-request-block" role="note">
                  {blocked}
                </small>
              ) : null}
              <div className="row page-inline-checks">
                {request.options.map((option, index) => {
                  const optionBusy =
                    answering?.requestId === request.id && answering.option === option
                  return (
                    <button
                      key={`${request.id}-${index}-${option}`}
                      type="button"
                      className={index === 0 ? 'btn primary' : 'btn'}
                      disabled={!!busy || requestsLoading || !!blocked}
                      title={blocked ?? undefined}
                      onClick={() => void answerRequest(profile, request, option)}
                    >
                      {optionBusy ? <Loader2 className="page-spin" size={14} /> : null}
                      {option}
                    </button>
                  )
                })}
              </div>
            </div>
          )
        })}
        {!requestsLoading && !showPending ? (
          <p className="pp-empty">暂无待处理请求。</p>
        ) : null}
      </>
    )

    return (
      <div className="cat-row pp-profile page-reveal" key={profile.id}>
        <div className="pp-heading">
          <span className={`avatar ${kind === 'bot' ? 'page-avatar-lilac' : 'page-avatar-blue'}`}>
            {kind === 'bot' ? <Bot size={22} /> : <Users size={22} />}
          </span>
          <div className="stack flex">
            <div className="row">
              <strong>{profile.name}</strong>
              <Pill tone={headingStatus.tone}>{headingStatus.label}</Pill>
              {kind === 'bot' && !(profile.tools ?? []).includes('files') ? (
                <Pill tone="warn">缺少文件权限</Pill>
              ) : null}
              {kind === 'agent' && engineState.state !== 'available' ? (
                <div className="row pp-profile-inline-actions">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => startEdit(profile, true)}
                    disabled={!!busy}
                    title="打开编辑并定位到引擎选择"
                  >
                    更换引擎
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void refreshEngineStatuses()}
                    disabled={engineStatusLoading || !!busy}
                    title="实际调用后端 probe 并刷新目标目录，无需重启 Matrix Studio"
                  >
                    {engineStatusLoading ? (
                      <Loader2 className="page-spin" size={13} />
                    ) : (
                      <RefreshCw size={13} />
                    )}
                    {engineStatusLoading ? '检测中…' : '重新检测'}
                  </button>
                </div>
              ) : null}
            </div>
            <small>
              /{profile.kind} ·{' '}
              {kind === 'agent'
                ? `${engineSummary(profile.harness)} · ${permissionLabel(profile.permission)}`
                : `模板 ${botTemplateLabel(profile.template)}`}{' '}
              · v{profile.version}
            </small>
          </div>
          <div className="row">
            <button
              type="button"
              className="btn"
              onClick={() => startEdit(profile)}
              disabled={!!busy}
            >
              <Pencil size={14} />
              编辑
            </button>
            <PrefSwitch
              checked={profile.enabled}
              label={profile.enabled ? `停用 ${profile.name}` : `启用 ${profile.name}`}
              onChange={() => void toggleEnabled(profile)}
              disabled={!!busy}
            />
          </div>
        </div>

        <p className="pp-bio">{profile.bio}</p>

        <div className="pp-tabs" role="group" aria-label="详情">
          {tabs.map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={profileTab === key}
              onClick={() => setProfileTab(key)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="pp-content page-reveal" key={profileTab}>
          {profileTab === 'activity' || (profileTab === 'overview' && showPending) ? pendingPanel : null}
          {profileTab === 'overview' ? (
            <>
              <h3>运行配置</h3>
              <div className="pp-box">
                <div className="pp-line">
                  <span className="pp-key">默认模型</span>
                  <div className="flex">
                    {linkedModel ? (
                      `${linkedModel.name} · ${linkedModel.code}`
                    ) : profile.modelId ? (
                      <code>{profile.modelId}</code>
                    ) : (
                      '跟随默认'
                    )}
                  </div>
                </div>
                <div className="pp-line pp-profile-capability" data-profile-capability="conversation">
                  <span className="pp-key">对话</span>
                  <div className="row pp-profile-capability-row">
                    <Pill tone={conversationState.tone}>{conversationState.label}</Pill>
                    <span className="pp-capability-detail">{conversationState.detail}</span>
                  </div>
                </div>
                {kind === 'agent' ? (
                  <>
                    {taskCapability ? (
                      <div className="pp-line pp-profile-capability" data-profile-capability="task">
                        <span className="pp-key">工程任务</span>
                        <div className="row pp-profile-capability-row">
                          <Pill tone={taskCapability.tone}>{taskCapability.label}</Pill>
                          <span className="pp-capability-detail">{taskCapability.detail}</span>
                        </div>
                      </div>
                    ) : null}
                    <div className="pp-line">
                      <span className="pp-key">工程权限</span>
                      <div className="flex">{permissionLabel(profile.permission)}</div>
                    </div>
                    {profile.command ? (
                      <div className="pp-line">
                        <span className="pp-key">启动命令（仅展示）</span>
                        <div className="flex">
                          <code>
                            {profile.command} {(profile.args ?? []).join(' ')}
                          </code>
                        </div>
                      </div>
                    ) : null}
                    {profile.cwd ? (
                      <div className="pp-line">
                        <span className="pp-key">工作目录（仅展示）</span>
                        <div className="flex">
                          <code>{profile.cwd}</code>
                        </div>
                      </div>
                    ) : null}
                    {profile.command || profile.cwd ? (
                      <small className="pp-note muted">
                        启动命令、参数与工作目录仅作档案展示，不用于 V5 工程执行；实际执行始终使用所选引擎的受管命令与隔离工作树，避免任意命令绕过审批。
                      </small>
                    ) : null}
                    <div className="pp-line">
                      <span className="pp-key">角色指令</span>
                      <div className="flex">{instructionValue}</div>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="pp-line">
                      <span className="pp-key">模板</span>
                      <div className="flex">{botTemplateLabel(profile.template)}</div>
                    </div>
                    <div className="pp-line">
                      <span className="pp-key">可用工具</span>
                      <div className="flex">
                        {(profile.tools ?? []).length
                          ? (profile.tools ?? [])
                              .map(
                                (tool) =>
                                  TOOL_OPTIONS.find((option) => option.value === tool)?.label ??
                                  tool,
                              )
                              .join('、')
                          : '仅对话'}
                      </div>
                    </div>
                    <div className="pp-line">
                      <span className="pp-key">允许项目</span>
                      <div className="flex">{allowedProjects || '仅使用对话内容'}</div>
                    </div>
                    <div className="pp-line">
                      <span className="pp-key">角色指令</span>
                      <div className="flex">{instructionValue}</div>
                    </div>
                  </>
                )}
              </div>
              <small className="pp-note muted">
                {kind === 'bot'
                  ? '角色指令随模型请求发送，不授予工具、文件、项目或外部服务权限；简介仅用于展示。'
                  : '角色指令随 Agent 的模型请求和协作分工生效，不扩大工具、权限或访问范围；简介仅用于展示。'}
              </small>

              {!showPending ? pendingPanel : null}
            </>
          ) : null}

          {profileTab === 'chats' ? (
            <>
              <div className="pp-query">
                <div className="pp-search">
                  <Search size={15} />
                  <input
                    type="search"
                    value={chatQuery}
                    onChange={(event) => setChatQuery(event.target.value)}
                    placeholder={`搜索 ${profile.name} 的对话与草稿`}
                    aria-label={`搜索 ${profile.name} 的对话与草稿`}
                    autoComplete="off"
                  />
                  {chatQuery.trim() ? (
                    <button
                      type="button"
                      className="pp-search-clear"
                      aria-label="清除搜索"
                      title="清除搜索文字"
                      onClick={() => setChatQuery('')}
                    >
                      <X size={14} />
                    </button>
                  ) : null}
                </div>
              </div>
              <h3>最近对话</h3>
              <div className="pp-box">
                {matchedConversations.length === 0 ? (
                  <p className="pp-empty">
                    {queryText ? '没有匹配的对话。' : '暂无对话。'}
                  </p>
                ) : (
                  matchedConversations.map((item) => (
                    <div className="pp-line" key={item.conversation.id}>
                      <MessageSquare size={16} />
                      <div className="stack flex">
                        <b className="ellipsis">{item.conversation.title}</b>
                        <small>
                          {[
                            item.studio?.lastTargetName,
                            (item.studio?.projectCodes ?? []).join(' + '),
                            conversationStateLabels[item.conversation.state] ?? item.conversation.state,
                            formatDateTime(item.conversation.updatedAt),
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </small>
                      </div>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => void actions.openConversation(item.conversation.id)}
                      >
                        打开会话
                      </button>
                    </div>
                  ))
                )}
              </div>
              <h3>未发送草稿</h3>
              <div className="pp-box">
                {matchedDrafts.length === 0 ? (
                  <p className="pp-empty">{queryText ? '没有匹配的草稿。' : '暂无草稿。'}</p>
                ) : (
                  matchedDrafts.map(([key, draft]) => {
                    const conversation = conversations.find(
                      (item) => item.conversation.id === key,
                    )
                    return (
                      <div className="pp-line" key={key}>
                        <div className="stack flex">
                          <b>{conversation?.conversation.title ?? (key.startsWith('draft:') ? '新会话草稿' : key)}</b>
                          <small className="ellipsis">
                            {draft.body.replace(/\s+/g, ' ').slice(0, 120)}
                          </small>
                        </div>
                        <button
                          type="button"
                          className="btn"
                          onClick={() => actions.setActiveTab(key)}
                        >
                          继续编辑
                        </button>
                      </div>
                    )
                  })
                )}
              </div>
            </>
          ) : null}

          {profileTab === 'access' ? (
            <>
              {kind === 'bot' ? (
                <>
                  <h3>可用工具</h3>
                  <div className="pp-box">
                    {TOOL_OPTIONS.map((option) => {
                      const toolEnabled = (profile.tools ?? []).includes(option.value)
                      return (
                        <div className="pp-line" key={option.value}>
                          <div className="stack flex">
                            <b>{option.label}</b>
                            <small>{option.hint}</small>
                          </div>
                          <Pill tone={toolEnabled ? 'ok' : 'muted'}>
                            {toolEnabled ? '已启用' : '未启用'}
                          </Pill>
                        </div>
                      )
                    })}
                  </div>
                  <h3>允许访问的项目</h3>
                  <div className="pp-box">
                    {projects.length === 0 ? (
                      <p className="pp-empty">尚未登记任何项目。</p>
                    ) : (
                      projects.map((project) => {
                        const allowed = allowedProjectIds.has(project.id)
                        return (
                          <div className="pp-line" key={project.id}>
                            <div className="stack flex">
                              <b>{project.name}</b>
                              <small>{project.code}</small>
                            </div>
                            <Pill tone={allowed ? 'ok' : 'muted'}>
                              {allowed ? '允许访问' : '未授权'}
                            </Pill>
                          </div>
                        )
                      })
                    )}
                  </div>
                  {allowedProjectIds.size === 0 ? (
                    <small className="pp-note muted">未勾选项目时，仅使用对话内容。</small>
                  ) : null}
                </>
              ) : (
                <>
                  <h3>启动设置</h3>
                  <div className="pp-box">
                    <div className="pp-line">
                      <span className="pp-key">引擎</span>
                      <div className="flex">{engineSummary(profile.harness)}</div>
                    </div>
                    <div className="pp-line">
                      <span className="pp-key">引擎检测</span>
                      <div className="flex">
                        {engineStatusOf(profile.harness).state === 'unavailable'
                          ? `后端探测未检测到本机 ${profile.harness ?? 'PI'} CLI${engineStatusOf(profile.harness).reason ? `：${engineStatusOf(profile.harness).reason}` : ''}。安装并重启 Matrix Studio 前不可用于工程任务。`
                          : engineStatusOf(profile.harness).state === 'available'
                            ? `后端已探测到本机 ${profile.harness ?? 'PI'} CLI 可执行${engineStatusOf(profile.harness).version ? `（${engineStatusOf(profile.harness).version}）` : ''}；登录与模型可用性仍以实际执行为准。`
                            : engineStatusLoading || engineStatusOf(profile.harness).loading
                              ? '正在探测本机 CLI…'
                              : '尚未取得明确探测结果；未知状态不会自动判定为不可用。'}
                      </div>
                    </div>
                    <div className="pp-line">
                      <span className="pp-key">工程权限</span>
                      <div className="flex">{permissionLabel(profile.permission)}</div>
                    </div>
                    <div className="pp-line">
                      <span className="pp-key">启动命令（仅展示）</span>
                      <div className="flex">
                        <code>{profile.command || '未填写（使用引擎受管命令）'}</code>
                      </div>
                    </div>
                    <div className="pp-line">
                      <span className="pp-key">启动参数（仅展示）</span>
                      <div className="flex">
                        <code>{(profile.args ?? []).join(' ') || '—'}</code>
                      </div>
                    </div>
                    <div className="pp-line">
                      <span className="pp-key">工作目录（仅展示）</span>
                      <div className="flex">
                        <code>{profile.cwd || '跟随项目隔离工作树'}</code>
                      </div>
                    </div>
                    <small className="pp-note muted">
                      以上启动字段仅保存与展示，不用于 V5 工程执行；实际命令由所选引擎受管配置决定，且不能绕过计划授权。
                    </small>
                    <div className="pp-line">
                      <span className="pp-key">默认模型</span>
                      <div className="flex">
                        {linkedModel ? linkedModel.name : profile.modelId || '跟随默认'}
                      </div>
                    </div>
                  </div>
                </>
              )}
              <div className="pp-actions">
                <button
                  type="button"
                  className="btn"
                  onClick={() => startEdit(profile)}
                  disabled={!!busy}
                >
                  <Pencil size={14} />
                  {kind === 'bot' ? '编辑工具与项目' : '编辑启动设置'}
                </button>
              </div>
            </>
          ) : null}

          {profileTab === 'activity' ? (
            <>
              <h3>历史请求 · {historyRequests.length}</h3>
              <div className="pp-box">
                {historyRequests.length === 0 ? (
                  <p className="pp-empty">暂无历史请求。</p>
                ) : (
                  historyRequests.map((request) => (
                    <div className="pp-line" key={request.id}>
                      <div className="stack flex">
                        <b>{request.question}</b>
                        <small>
                          {[
                            request.projectId
                              ? projects.find((project) => project.id === request.projectId)
                                  ?.code ?? request.projectId
                              : '全局',
                            request.path,
                            request.state,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </small>
                      </div>
                      {request.conversationId ? (
                        <button
                          type="button"
                          className="btn"
                          onClick={() => void actions.openConversation(request.conversationId!)}
                        >
                          打开会话
                        </button>
                      ) : null}
                    </div>
                  ))
                )}
              </div>
            </>
          ) : null}
        </div>

        {profileTab === 'overview' ? (
          <div className="pp-actions pp-removal" ref={removalRef}>
            {removal?.profileId === profile.id ? (
              <>
                {removal.error ? (
                  <p id="profile-delete-error" className="pp-action-error" role="alert">
                    <strong>删除「{profile.name}」失败</strong> · {removal.error}
                  </p>
                ) : <span>确认删除「{profile.name}」？</span>}
                <button
                  type="button"
                  className="btn"
                  onClick={() => setRemoval(null)}
                  disabled={!!busy}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="btn page-danger"
                  onClick={() => void removeProfile(profile)}
                  aria-describedby={removal.error ? 'profile-delete-error' : undefined}
                  disabled={!!busy}
                >
                  {busy === `delete:${profile.id}` ? '删除中…' : removal.error ? '重试删除' : '确认删除'}
                </button>
              </>
            ) : BUILTIN_PROFILE_IDS.has(profile.id) ? (
              <small className="page-inline-note">内置角色不可删除，可停用。</small>
            ) : (
              <button
                type="button"
                className="btn page-danger"
                onClick={() => setRemoval({ profileId: profile.id })}
                disabled={!!busy}
              >
                <Trash2 size={14} />
                删除
              </button>
            )}
          </div>
        ) : null}
      </div>
    )
  }

  const emptyCatalog = !items.length && !editing
  if (emptyCatalog && (loading || loadError)) {
    return (
      <div className="cat-page pp-page" data-page={kind === 'bot' ? 'bots' : 'agents'}>
        <div className="pp-main">
          {loading ? <LoadingLine label={`正在加载 ${noun}…`} /> : (
            <div className="page-empty" role="alert">
              <b>{noun} 目录加载失败</b>
              <span>{loadError}</span>
              <button type="button" className="btn primary" onClick={() => void load()}>重试</button>
            </div>
          )}
        </div>
      </div>
    )
  }
  return (
    <div className="cat-page pp-page" data-page={kind === 'bot' ? 'bots' : 'agents'}>
      {items.length > 0 || missing ? (
      <div className="pp-index">
        <div className="pp-tools">
          <div className="pp-search">
            <Search size={15} />
            <input
              ref={searchRef}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={`搜索 ${noun}`}
              aria-label={`搜索${noun}`}
              disabled={!!busy}
              autoComplete="off"
            />
            {query.trim() ? (
              <button
                type="button"
                className="pp-search-clear"
                aria-label="清除搜索"
                title="清除搜索文字"
                onClick={() => setQuery('')}
                disabled={!!busy}
              >
                <X size={14} />
              </button>
            ) : null}
          </div>
          <div className="between">
            <select
              className="pp-filter"
              value={filter}
              onChange={(event) => setFilter(event.target.value as 'all' | 'on' | 'off')}
              aria-label="筛选角色"
              disabled={!!busy}
            >
              <option value="all">全部</option>
              <option value="on">已启用</option>
              <option value="off">已停用</option>
            </select>
            <button type="button" className="btn" onClick={startCreate} disabled={!!busy}>
              <Plus size={14} />
              新建 {noun}
            </button>
          </div>
        </div>
        <div className="pp-list" aria-label={`${noun} 目录`}>
          {missing && !visible.length ? <p className="pp-empty">没有匹配的 {noun}</p> : null}
          {visible.map((item) => {
            const current = !editing && selected?.id === item.id
            return (
              <div className={`pp-entry ${current ? 'pp-selected' : ''}`} key={item.id}>
                <button
                  type="button"
                  className="pp-pick"
                  aria-current={current ? 'true' : undefined}
                  title={`${item.name} · ${item.enabled ? '已启用' : '已停用'}`}
                  onClick={() => pickProfile(item.id)}
                  disabled={!!busy}
                >
                  <span className={`avatar ${kind === 'bot' ? 'page-avatar-lilac' : 'page-avatar-blue'}`}>
                    {kind === 'bot' ? <Bot size={16} /> : <Users size={16} />}
                  </span>
                  <span className="stack flex">
                    <b className="ellipsis">{item.name}</b>
                    <small className="ellipsis">
                      {item.enabled
                        ? kind === 'agent'
                          ? engineSummary(item.harness)
                          : `Bot · ${botTemplateLabel(item.template)}`
                        : '已停用'}
                    </small>
                  </span>
                </button>
                <button
                  type="button"
                  className="icon pp-quick"
                  title="编辑"
                  aria-label={`编辑 ${item.name}`}
                  onClick={() => startEdit(item)}
                  disabled={!!busy}
                >
                  <Pencil size={14} />
                </button>
              </div>
            )
          })}
        </div>
      </div>
      ) : null}

      <div className="pp-main">
        <div className="pp-width">
          {loadError ? (
            <p className="cat-notice warn" role="alert">
              加载失败：{loadError}{' '}
              <button type="button" className="btn" onClick={() => void load()}>
                重试
              </button>
            </p>
          ) : null}
          {missing && !editing ? (
            <MissingCatalogTarget
              target={missing}
              onRefresh={() => {
                setQuery('')
                setFilter('all')
                void load()
              }}
              onSearch={searchAgain}
              loading={loading}
            />
          ) : kind === 'agent' && unavailableEngines.length > 0 ? (
            <p
              className="cat-notice warn"
              role="status"
              title="安装对应的 CLI 后重新探测即可启用工程任务；HTTP 供应商模型与普通回复不受影响。"
            >
              未检测到本机引擎 CLI：{unavailableEngines.join('、')}。{' '}
              <button
                type="button"
                className="btn"
                onClick={() => {
                  void refreshEngineStatuses()
                }}
                disabled={engineStatusLoading}
                title="实际调用后端 probe 并刷新目标目录，无需重启 Matrix Studio"
              >
                {engineStatusLoading ? '探测中…' : '重新探测'}
              </button>
            </p>
          ) : kind === 'agent' && unknownEngines.length > 0 ? (
            <p
              className="cat-notice"
              role="status"
              title="未知状态不会判定为不可用；点击重新探测引擎并刷新目标目录。"
            >
              引擎尚未探测：{unknownEngines.join('、')}。{' '}
              <button
                type="button"
                className="btn"
                onClick={() => {
                  void refreshEngineStatuses()
                }}
                disabled={engineStatusLoading}
                title="实际调用后端 probe 并刷新目标目录，无需重启 Matrix Studio"
              >
                {engineStatusLoading ? '探测中…' : '重新探测'}
              </button>
            </p>
          ) : null}
          {editing !== null ? (
            renderEditor()
          ) : selected ? (
            renderDetail(selected)
          ) : missing ? null : items.length > 0 ? (
            <div className="page-empty">
              <b>没有匹配的 {noun}</b>
              <button type="button" className="btn" onClick={() => {
                setQuery('')
                setFilter('all')
              }}>清除筛选</button>
            </div>
          ) : (
            <div className="page-empty">
              {kind === 'bot' ? <Bot size={24} /> : <Users size={24} />}
              <b>还没有 {noun}</b>
              <span>创建后可在这里管理启用状态、默认模型与可用工具。</span>
              <button type="button" className="btn primary" onClick={startCreate}>
                <Plus size={14} />
                新建 {noun}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/* Models                                                                     */
/* -------------------------------------------------------------------------- */

export function ModelsSettings() {
  const actions = useStudioActions()
  const [items, setItems] = useState<StudioCatalogModelItem[]>([])
  const [providers, setProviders] = useState<StudioProviderItem[]>([])
  const [providersKnown, setProvidersKnown] = useState(false)
  const [providerLoadError, setProviderLoadError] = useState('')
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<'all' | 'on' | 'off' | 'vision' | 'reasoning'>('all')
  const [busy, setBusy] = useState('')
  const [editing, setEditing] = useState<'new' | string | null>(null)
  const [formError, setFormError] = useState('')
  const [actionError, setActionError] = useState('')
  const [formDirty, setFormDirty] = useState(false)

  const [fProviderId, setFProviderId] = useState('')
  const [fCode, setFCode] = useState('')
  const [fName, setFName] = useState('')
  const [fContextWindow, setFContextWindow] = useState('128000')
  const [fVision, setFVision] = useState(false)
  const [fReasoning, setFReasoning] = useState(true)
  const [fReasoningOptions, setFReasoningOptions] = useState(
    formatReasoningOptions(DEFAULT_REASONING_OPTIONS),
  )
  const [fEffort, setFEffort] = useState<ReasoningEffort>('auto')
  const [fEnabled, setFEnabled] = useState(true)
  const parsedReasoningOptions = useMemo(
    () => parseReasoningOptionsInput(fReasoningOptions),
    [fReasoningOptions],
  )
  const fEffortChoices = parsedReasoningOptions.error ? [] : parsedReasoningOptions.options
  const fEffortValue = fEffort === 'auto' || fEffortChoices.includes(fEffort) ? fEffort : 'auto'
  const updateReasoningOptions = (next: string) => {
    setFReasoningOptions(next)
    const parsed = parseReasoningOptionsInput(next)
    if (!parsed.error && fEffort !== 'auto' && !parsed.options.includes(fEffort)) {
      setFEffort('auto')
    }
  }
  const keys = useIdempotencyKey('studio-model')
  const { guard } = useSettingsGuard()
  useSettingsDirtySource('model-editor', '模型编辑', formDirty)

  const load = useCallback(
    async (quiet = false) => {
      if (!quiet) {
        setLoading(true)
        setLoadError('')
        setProviderLoadError('')
      }
      const [modelOutcome, providerOutcome] = await Promise.allSettled([
          listStudioModels(),
          listStudioProviders(),
        ])
      if (modelOutcome.status === 'fulfilled') {
        const modelResult = modelOutcome.value
        setItems(Array.isArray(modelResult.items) ? modelResult.items : [])
        setLoadError('')
      } else {
        const message = errorText(modelOutcome.reason)
        setLoadError(message)
        if (!quiet) actions.showToast('加载模型失败', message, 'error')
      }
      if (providerOutcome.status === 'fulfilled') {
        const providerResult = providerOutcome.value
        setProviders(Array.isArray(providerResult.items) ? providerResult.items : [])
        setProvidersKnown(true)
        setProviderLoadError('')
      } else {
        const message = errorText(providerOutcome.reason)
        setProviderLoadError(message)
        if (!quiet) actions.showToast('读取供应商摘要失败', message, 'error')
      }
      if (!quiet) setLoading(false)
    },
    [actions],
  )

  useEffect(() => {
    void load()
  }, [load])

  const providerMap = useMemo(() => new Map(providers.map((provider) => [provider.id, provider])), [providers])

  const visible = useMemo(() => {
    const term = query.trim().toLowerCase()
    return items.filter((model) => {
      if (filter === 'on' && !model.enabled) return false
      if (filter === 'off' && model.enabled) return false
      if (filter === 'vision' && !model.vision) return false
      if (filter === 'reasoning' && !model.reasoning) return false
      if (!term) return true
      const provider = providerMap.get(model.providerId)
      return [
        model.name,
        model.code,
        model.id,
        model.provider,
        model.providerId,
        provider?.name ?? '',
        isOpenCodeGoModelItem(model, provider) ? OPENCODE_GO_SOURCE_LABEL : '',
      ]
        .join(' ')
        .toLowerCase()
        .includes(term)
    })
  }, [items, query, filter, providerMap])

  const supportedProviders = useMemo(
    () => providers.filter((provider) => isSupportedProviderProtocol(provider.protocol) && provider.supported !== false),
    [providers],
  )

  const openCreate = () => {
    const defaultProvider =
      supportedProviders.find((provider) => provider.enabled) ?? supportedProviders[0]
    setEditing('new')
    setFormError('')
    setActionError('')
    setFProviderId(defaultProvider?.id ?? '')
    setFCode('')
    setFName('')
    setFContextWindow('128000')
    setFVision(false)
    setFReasoning(true)
    setFReasoningOptions(formatReasoningOptions(DEFAULT_REASONING_OPTIONS))
    setFEffort('auto')
    setFEnabled(true)
    setFormDirty(false)
  }

  const openEdit = (model: StudioCatalogModelItem) => {
    const optionsText = formatReasoningOptions(
      model.reasoningOptions ?? DEFAULT_REASONING_OPTIONS,
    )
    const parsed = parseReasoningOptionsInput(optionsText)
    const currentEffort = model.reasoningEffort ?? 'auto'
    setEditing(model.id)
    setFormError('')
    setActionError('')
    setFProviderId(model.providerId)
    setFCode(model.code)
    setFName(model.name)
    setFContextWindow(String(model.contextWindow))
    setFVision(model.vision)
    setFReasoning(model.reasoning)
    setFReasoningOptions(optionsText)
    setFEffort(
      currentEffort === 'auto' || (!parsed.error && parsed.options.includes(currentEffort))
        ? currentEffort
        : 'auto',
    )
    setFEnabled(model.enabled)
    setFormDirty(false)
  }

  const discardGuardOptions = {
    title: '放弃未保存的更改？',
    confirmLabel: '放弃更改',
  }

  const leaveEditor = () => {
    guard(
      () => {
        setEditing(null)
        setFormError('')
        setFormDirty(false)
      },
      discardGuardOptions,
    )
  }

  const startCreate = () => {
    guard(() => openCreate(), discardGuardOptions)
  }

  const startEdit = (model: StudioCatalogModelItem) => {
    guard(() => openEdit(model), discardGuardOptions)
  }

  const pickModel = (modelId: string) => {
    guard(
      () => {
        setSelectedId(modelId)
        setEditing(null)
        setFormError('')
        setActionError('')
        setFormDirty(false)
      },
      discardGuardOptions,
    )
  }

  async function submitModel(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const providerId = fProviderId.trim()
    const code = fCode.trim()
    const name = fName.trim()
    const contextWindow = Number.parseInt(fContextWindow, 10)
    if (editing === 'new' && !providerMap.has(providerId)) {
      setFormError('请先选择或添加一个供应商。')
      return
    }
    const targetProvider = providerMap.get(providerId)
    if (targetProvider && !isSupportedProviderProtocol(targetProvider.protocol)) {
      setFormError('该供应商的协议尚未支持，请先在「供应商」中改用 OpenAI 兼容（Chat Completions）或 OpenAI Responses 协议。')
      return
    }
    if (!name || name.length > 48) {
      setFormError('显示名称必填，且最多 48 个字符。')
      return
    }
    if (editing === 'new' && !/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,99}$/.test(code)) {
      setFormError('模型 ID 需以字母或数字开头，仅可包含字母、数字、点、短横线、冒号、下划线和斜线。')
      return
    }
    if (!Number.isFinite(contextWindow) || contextWindow <= 0) {
      setFormError('上下文窗口必须是正整数（单位 token）。')
      return
    }
    let reasoningOptions: string[] = []
    let reasoningEffort: ReasoningEffort | null = null
    if (fReasoning) {
      const parsed = parseReasoningOptionsInput(fReasoningOptions)
      if (parsed.error) {
        setFormError(parsed.error)
        return
      }
      reasoningOptions = parsed.options
      const effort = fEffort.trim().toLowerCase() || 'auto'
      if (effort !== 'auto' && !reasoningOptions.includes(effort)) {
        setFormError('默认推理强度必须属于可用推理档位；请重新选择或将其设为自动。')
        return
      }
      reasoningEffort = effort
    }
    setBusy('save')
    setFormError('')
    try {
      if (editing === 'new') {
        const payload: StudioCatalogModelInput = {
          providerId,
          code,
          name,
          contextWindow,
          vision: fVision,
          reasoning: fReasoning,
          ...(fReasoning ? { reasoningOptions, reasoningEffort } : {}),
          enabled: fEnabled,
        }
        const result = await createStudioModel(payload, keys.keyFor(JSON.stringify(payload)))
        keys.reset()
        setSelectedId(result.item.id)
        actions.showToast('模型已登记', `${result.item.name} · ${result.item.code}`, 'ok')
      } else {
        const target = items.find((item) => item.id === editing)
        if (!target) throw new Error('模型已不存在，请刷新后重试。')
        const payload: StudioCatalogModelUpdateInput = {
          expectedVersion: target.version,
          name,
          enabled: fEnabled,
          contextWindow,
          vision: fVision,
          reasoning: fReasoning,
          reasoningOptions: fReasoning ? reasoningOptions : [],
          reasoningEffort: fReasoning ? reasoningEffort : null,
        }
        const result = await updateStudioModel(
          target.id,
          payload,
          keys.keyFor(JSON.stringify([target.id, payload])),
        )
        keys.reset()
        setSelectedId(result.item.id)
        actions.showToast('模型已保存', result.item.name, 'ok')
      }
      setFormDirty(false)
      setEditing(null)
      await load(true)
      await actions.refreshTargets()
    } catch (caught) {
      const message = errorText(caught)
      setFormError(message)
      actions.showToast('保存失败', message, 'error')
      if ((caught as { status?: number }).status === 409) void load(true)
    } finally {
      setBusy('')
    }
  }

  async function toggleModel(model: StudioCatalogModelItem) {
    if (busy) return
    setBusy(`toggle:${model.id}`)
    setActionError('')
    try {
      await updateStudioModel(
        model.id,
        { expectedVersion: model.version, enabled: !model.enabled },
        newClientKey('studio-model'),
      )
      await load(true)
      await actions.refreshTargets()
      actions.showToast(model.enabled ? '模型已停用' : '模型已启用', model.name, 'ok')
    } catch (caught) {
      const message = errorText(caught)
      setActionError(message)
      actions.showToast('操作失败', message, 'error')
      void load(true)
    } finally {
      setBusy('')
    }
  }

  async function probeModel(model: StudioCatalogModelItem) {
    if (busy) return
    setBusy(`probe:${model.id}`)
    setActionError('')
    try {
      const result = await probeStudioModel(
        model.id,
        { version: model.version },
        newClientKey('studio-model-probe'),
      )
      const state = result.model.probe?.state
      const provider = providerMap.get(result.model.providerId)
      const demo = isDemoModel(result.model, provider)
      const openCodeGo = isOpenCodeGoModelItem(result.model, provider)
      const reason = result.model.probe?.reason
      const ok = state === 'ok' && !demo && !reason
      const guide = openCodeGo
        ? openCodeFailureGuide({ code: (result.model.probe as { code?: string } | undefined)?.code, message: reason ?? '' })
        : null
      actions.showToast(
        demo ? '演示模型探测' : openCodeGo ? (ok ? '已探测模型' : '模型探测未通过') : ok ? '模型探测通过' : '模型探测未通过',
        reason
          ? `${reason}${guide ? ` · ${guide}` : ''}`
          : openCodeGo
            ? `${result.model.name} · ${OPENCODE_GO_SOURCE_LABEL}（登录状态由本机 OpenCode 管理，未在此验证）`
            : `${result.model.name} · ${demo ? '演示模型' : probeStateLabel(state)}`,
        ok ? 'ok' : 'warn',
      )
      if (!ok && openCodeGo) {
        setActionError(
          reason
            ? appendOpenCodeFailureGuide(reason, { message: reason, code: (result.model.probe as { code?: string } | undefined)?.code })
            : guide ?? `${result.model.name} 探测未通过。`,
        )
      } else if (!ok && reason) setActionError(reason)
      await load(true)
      await actions.refreshTargets()
    } catch (caught) {
      const provider = providerMap.get(model.providerId)
      const rawMessage = errorText(caught)
      const message = isOpenCodeGoModelItem(model, provider)
        ? appendOpenCodeFailureGuide(rawMessage, caught)
        : rawMessage
      setActionError(message)
      actions.showToast('探测失败', message, 'error')
      void load(true)
    } finally {
      setBusy('')
    }
  }

  const editingModel = editing && editing !== 'new' ? items.find((item) => item.id === editing) : null
  const canCreate = supportedProviders.length > 0
  const { selected: selectedModel, setSelectedId, missing, searchRef, searchAgain } =
    useCatalogSelection('models', items, visible, setQuery)
  const selectedProvider = selectedModel ? providerMap.get(selectedModel.providerId) : null
  const selectedProviderOpenCodeGo = isOpenCodeGoProviderItem(selectedProvider)
  const selectedModelDemo = isDemoModel(selectedModel, selectedProvider)
  const selectedModelOpenCodeGo = isOpenCodeGoModelItem(selectedModel, selectedProvider)
  const selectedModelProbeBlocked = (model: StudioCatalogModelItem): boolean => {
    const provider = providerMap.get(model.providerId)
    if (isOpenCodeGoModelItem(model, provider)) return false
    return !!provider && (!isSupportedProviderProtocol(provider.protocol) || !provider.enabled)
  }
  const goModelVisible = items.some((model) =>
    isOpenCodeGoModelItem(model, providerMap.get(model.providerId)),
  )
  const goCliDetected: boolean | null =
    loading && items.length === 0 ? null : loadError ? null : goModelVisible
  const catalogState =
    loading && items.length === 0
      ? 'loading'
      : loadError && items.length === 0
        ? 'error'
        : !loading && !loadError && items.length === 0
          ? 'empty'
          : 'ready'
  const catalogSettled = !loading && !loadError
  const formProviderOptions = providers.filter(
    (provider) =>
      isSupportedProviderProtocol(provider.protocol) || provider.id === fProviderId,
  )

  return (
    <div className="cat-page pp-page" data-page="models">
      <div className="pp-index">
        <div className="pp-tools">
          <div className="pp-search">
            <Search size={15} />
            <input
              ref={searchRef}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索模型名称、模型 ID 或供应商"
              aria-label="搜索模型"
              autoComplete="off"
            />
            {query.trim() ? (
              <button
                type="button"
                className="pp-search-clear"
                aria-label="清除搜索"
                title="清除搜索文字"
                onClick={() => setQuery('')}
              >
                <X size={14} />
              </button>
            ) : null}
          </div>
          <div className="between">
            <select
              className="pp-filter"
              value={filter}
              onChange={(event) =>
                setFilter(event.target.value as 'all' | 'on' | 'off' | 'vision' | 'reasoning')
              }
              aria-label="筛选模型"
            >
              <option value="all">全部模型</option>
              <option value="on">已启用</option>
              <option value="off">已停用</option>
              <option value="vision">图文</option>
              <option value="reasoning">可调推理</option>
            </select>
            <button
              type="button"
              className="btn"
              onClick={startCreate}
              disabled={!canCreate || editing !== null || !!busy}
              title={
                !providersKnown
                  ? '正在确认可用供应商'
                  : canCreate
                    ? '登记新模型'
                    : '请先在「供应商」中添加 OpenAI 兼容（Chat Completions）或 OpenAI Responses 供应商'
              }
            >
              <Plus size={14} />
              添加模型
            </button>
          </div>
        </div>
        <div className="pp-list" aria-label="模型目录">
          {loading && items.length === 0 ? <LoadingLine label="加载模型目录…" /> : null}
          {catalogState === 'error' ? (
            <div className="pp-list-error" role="alert">
              <b>模型目录读取失败</b>
              <small>{loadError}</small>
              <button type="button" className="btn" onClick={() => void load()}>
                重试
              </button>
            </div>
          ) : null}
          {!loading && loadError === '' && visible.length === 0 ? (
            <p className="pp-empty">{items.length ? '没有匹配的模型' : '暂无模型'}</p>
          ) : null}
          {visible.map((model) => {
            const provider = providerMap.get(model.providerId)
            const current = editing === null && selectedModel?.id === model.id
            const openCodeGo = isOpenCodeGoModelItem(model, provider)
            const demo = isDemoModel(model, provider)
            const blocked = selectedModelProbeBlocked(model)
            const displayName = openCodeGo ? (model.name && /deepseek/i.test(model.name) ? model.name : OPENCODE_GO_DISPLAY_NAME) : model.name
            return (
              <div className={`pp-entry ${current ? 'pp-selected' : ''}`} key={model.id}>
                <button
                  type="button"
                  className="pp-pick"
                  aria-current={current ? 'true' : undefined}
                  title={`${displayName} · ${
                    openCodeGo ? OPENCODE_GO_SOURCE_LABEL : (provider?.name ?? model.provider ?? model.providerId)
                  } · ${model.code}${demo ? ' · 演示模型' : ''}`}
                  onClick={() => pickModel(model.id)}
                >
                  <span className="avatar page-avatar-blue">
                    <Cpu size={16} />
                  </span>
                  <span className="stack flex">
                    <b className="ellipsis">{displayName}</b>
                    <small className="ellipsis">
                      {openCodeGo
                        ? OPENCODE_GO_SOURCE_LABEL
                        : `${provider?.name ?? model.provider ?? model.providerId} · ${
                            model.vision ? '图文' : '仅文本'
                          }${demo ? ' · 演示' : ''}`}
                    </small>
                  </span>
                  {demo ? (
                    <small className="warn">演示模型</small>
                  ) : !model.enabled ? (
                    <small>已停用</small>
                  ) : openCodeGo ? (
                    model.probe?.state === 'failed' ? (
                      <small className="warn">需检查登录/安装</small>
                    ) : (
                      <small>云端生成</small>
                    )
                  ) : provider && !isSupportedProviderProtocol(provider.protocol) ? (
                    <small className="warn">协议未支持</small>
                  ) : model.probe?.state === 'ok' ? (
                    <small className="ok">可用</small>
                  ) : model.probe?.state ? (
                    <small className="warn">{probeStateLabel(model.probe.state)}</small>
                  ) : null}
                </button>
                {current || openCodeGo ? null : (
                  <button
                    type="button"
                    className="icon pp-quick"
                    title={
                      blocked
                        ? provider && !isSupportedProviderProtocol(provider.protocol)
                          ? '供应商协议暂不支持'
                          : '供应商已停用，无法探测'
                        : '探测模型'
                    }
                    aria-label={`探测模型 ${model.name}`}
                    onClick={() => void probeModel(model)}
                    disabled={!!busy || blocked}
                  >
                    {busy === `probe:${model.id}` ? (
                      <Loader2 className="page-spin" size={15} />
                    ) : (
                      <Activity size={15} />
                    )}
                  </button>
                )}
              </div>
            )
          })}
        </div>
        <button
          type="button"
          className="pp-bottom"
          onClick={() => actions.openSettings('providers')}
        >
          {providersKnown && supportedProviders.length === 0 ? (
            <Plus size={15} />
          ) : (
            <Search size={15} />
          )}
          {providersKnown && supportedProviders.length === 0 ? '添加供应商' : '从供应商导入'}
        </button>
      </div>

      <div className="pp-main">
        <div className="pp-width">
          {loadError ? (
            <p className="cat-notice warn" role="alert">
              加载失败：{loadError}{' '}
              <button type="button" className="btn" onClick={() => void load()}>
                重试
              </button>
            </p>
          ) : null}
          {providerLoadError && !loadError ? (
            <p className="cat-notice warn" role="status">
              供应商信息读取失败：{providerLoadError}{' '}
              <button type="button" className="btn" onClick={() => void load()}>
                重试
              </button>
            </p>
          ) : null}
          {missing && !editing ? (
            loading && !items.length ? <LoadingLine label="加载模型目录…" /> : loadError ? null : (
              <MissingCatalogTarget
                target={missing}
                onRefresh={() => {
                  setQuery('')
                  setFilter('all')
                  void load()
                }}
                onSearch={searchAgain}
                loading={loading}
              />
            )
          ) : providersKnown && catalogSettled && !providerLoadError && !canCreate ? (
            <p
              className="cat-notice warn"
              title="请先在「供应商」分类中添加并启用一个 HTTP 供应商，再登记或探测模型。"
            >
              尚未启用 HTTP 供应商；请先在「供应商」中添加后，再登记或探测模型。
            </p>
          ) : null}
          {actionError && editing === null ? (
            <p className="cat-notice warn" role="alert">
              操作未完成：{actionError}
            </p>
          ) : null}
          {(!missing || editing) && catalogSettled && !providerLoadError ? (
            <OpenCodeGoGuide cliDetected={goCliDetected} />
          ) : null}

          {editing !== null ? (
            <form
              className="cat-form pp-editor"
              onSubmit={submitModel}
              onChange={() => setFormDirty(true)}
              data-dirty={formDirty ? 'true' : undefined}
              autoComplete="off"
            >
              <div className="pp-edit-title">
                <button
                  type="button"
                  className="icon"
                  aria-label="返回模型详情"
                  title="返回模型详情"
                  onClick={leaveEditor}
                  disabled={busy === 'save'}
                >
                  <ArrowLeft size={16} />
                </button>
                <strong>
                  {editing === 'new' ? '添加模型' : `编辑模型 · ${editingModel?.name ?? ''}`}
                </strong>
                {formDirty ? <span className="pp-unsaved-pill">未保存</span> : null}
              </div>
              {formError ? (
                <p className="cat-notice warn" role="alert">
                  {formError}
                </p>
              ) : null}
              <div className="cat-pair">
                <label className="cat-field">
                  <span>供应商</span>
                  <select
                    value={fProviderId}
                    onChange={(event) => setFProviderId(event.target.value)}
                    disabled={editing !== 'new' || busy === 'save'}
                  >
                    <option value="">选择供应商</option>
                    {formProviderOptions.map((provider) => (
                      <option
                        key={provider.id}
                        value={provider.id}
                        disabled={!isSupportedProviderProtocol(provider.protocol)}
                      >
                        {provider.name} · {providerProtocolLabel(provider.protocol)}
                      </option>
                    ))}
                  </select>
                  <small>仅显示支持 OpenAI 兼容（Chat Completions）与 OpenAI Responses 协议的供应商；其他协议尚未接入。</small>
                </label>
                <label className="cat-field">
                  <span>模型 ID（code）</span>
                  <input
                    value={fCode}
                    onChange={(event) => setFCode(event.target.value)}
                    placeholder="例如 gpt-5.4"
                    maxLength={100}
                    readOnly={editing !== 'new'}
                    disabled={busy === 'save'}
                  />
                </label>
              </div>
              <div className="cat-pair">
                <label className="cat-field">
                  <span>显示名称</span>
                  <input
                    value={fName}
                    onChange={(event) => setFName(event.target.value)}
                    placeholder="例如 GPT-5.4"
                    maxLength={48}
                    required
                    disabled={busy === 'save'}
                  />
                </label>
                <label className="cat-field">
                  <span>上下文窗口（tokens）</span>
                  <input
                    type="number"
                    min={1}
                    step={1}
                    value={fContextWindow}
                    onChange={(event) => setFContextWindow(event.target.value)}
                    required
                    disabled={busy === 'save'}
                  />
                </label>
              </div>
              {fReasoning ? (
                <label className="cat-field">
                  <span>可用推理强度（逗号分隔）</span>
                  <input
                    value={fReasoningOptions}
                    onChange={(event) => updateReasoningOptions(event.target.value)}
                    placeholder="low, medium, high, xhigh, max"
                    disabled={busy === 'save'}
                    aria-invalid={Boolean(parsedReasoningOptions.error)}
                    data-testid="studio-model-reasoning-options"
                  />
                  <small>
                    填写该模型支持的档位值，发送时原样传给供应商；例如 minimal、low、medium、high、xhigh、max 或自定义 token。auto 始终可选，无需填写。
                  </small>
                  {parsedReasoningOptions.error ? (
                    <small className="cat-field-error" role="alert">
                      {parsedReasoningOptions.error}
                    </small>
                  ) : null}
                </label>
              ) : null}
              <div className="page-inline-checks">
                <label className="cat-check">
                  <input
                    type="checkbox"
                    checked={fVision}
                    onChange={(event) => setFVision(event.target.checked)}
                    disabled={busy === 'save'}
                  />
                  支持图片输入
                </label>
                <label className="cat-check">
                  <input
                    type="checkbox"
                    checked={fReasoning}
                    onChange={(event) => setFReasoning(event.target.checked)}
                    disabled={busy === 'save'}
                  />
                  可调推理强度
                </label>
                <label className="cat-check">
                  <input
                    type="checkbox"
                    checked={fEnabled}
                    onChange={(event) => setFEnabled(event.target.checked)}
                    disabled={busy === 'save'}
                  />
                  启用
                </label>
                <label className="cat-field page-inline-field">
                  <span>默认推理强度</span>
                  <select
                    value={fEffortValue}
                    onChange={(event) => setFEffort(event.target.value as ReasoningEffort)}
                    disabled={!fReasoning || busy === 'save'}
                    data-testid="studio-model-reasoning-effort"
                  >
                    <option value="auto">{reasoningLabel('auto')}</option>
                    {fEffortChoices.map((option) => (
                      <option key={option} value={option}>
                        {reasoningLabel(option) === option
                          ? option
                          : `${reasoningLabel(option)} (${option})`}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="cat-footer">
                <button type="button" className="btn" onClick={leaveEditor} disabled={busy === 'save'}>
                  取消
                </button>
                <button type="submit" className="btn primary" disabled={busy === 'save'}>
                  {busy === 'save' ? '保存中…' : editing === 'new' ? '登记模型' : '保存'}
                </button>
              </div>
            </form>
          ) : selectedModel ? (
            <div className="cat-row pp-profile page-reveal" key={selectedModel.id}>
              <div className="pp-heading">
                <span className="avatar page-avatar-blue">
                  <Cpu size={22} />
                </span>
                <div className="stack flex">
                  <div className="row">
                    <strong>
                      {selectedModelOpenCodeGo
                        ? selectedModel.name && /deepseek/i.test(selectedModel.name)
                          ? selectedModel.name
                          : OPENCODE_GO_DISPLAY_NAME
                        : selectedModel.name}
                    </strong>
                    <Pill tone={selectedModel.enabled ? 'ok' : 'muted'}>
                      {selectedModel.enabled ? '已启用' : '已停用'}
                    </Pill>
                    {selectedModelDemo ? <Pill tone="warn">演示模型</Pill> : null}
                    {selectedModelOpenCodeGo ? <Pill tone="info">云端生成</Pill> : null}
                    {selectedProvider &&
                    !selectedProviderOpenCodeGo &&
                    !isSupportedProviderProtocol(selectedProvider.protocol) ? (
                      <Pill tone="warn">协议未支持</Pill>
                    ) : null}
                    {selectedModelOpenCodeGo ? (
                      <Pill tone="muted" title="OpenCode Go 固定模型使用本机 CLI 登录；目录不读取、不验证登录状态，也不执行在线探测。">
                        未在线探测
                      </Pill>
                    ) : (
                      <Pill tone={probeStateTone(selectedModel.probe?.state)}>
                        探测：{probeStateLabel(selectedModel.probe?.state)}
                      </Pill>
                    )}
                  </div>
                  <small>
                    {selectedModelOpenCodeGo
                      ? `${OPENCODE_GO_SOURCE_LABEL} · ${selectedModel.code}`
                      : `${selectedProvider?.name ?? selectedModel.provider ?? selectedModel.providerId} · ${
                          selectedModel.code
                        }${selectedModelDemo ? ' · 演示模型，不代表真实供应商可用性' : ''}`}
                  </small>
                </div>
                <div className="row">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => startEdit(selectedModel)}
                    disabled={!!busy}
                  >
                    <Pencil size={14} />
                    编辑
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void probeModel(selectedModel)}
                    disabled={
                      !!busy || selectedModelOpenCodeGo || selectedModelProbeBlocked(selectedModel)
                    }
                    title={
                      selectedModelOpenCodeGo
                        ? 'OpenCode Go 依赖本机 CLI 登录；模型目录不做在线探测，实际发送时再调用本机 OpenCode CLI'
                        : selectedModelProbeBlocked(selectedModel)
                          ? selectedProvider && !isSupportedProviderProtocol(selectedProvider.protocol)
                            ? '供应商协议暂不支持，无法探测'
                            : '供应商已停用，无法探测'
                          : '检测模型连通性与实际能力'
                    }
                  >
                    {busy === `probe:${selectedModel.id}` ? (
                      <Loader2 className="page-spin" size={14} />
                    ) : (
                      <Activity size={14} />
                    )}
                    {busy === `probe:${selectedModel.id}` ? '探测中…' : '探测'}
                  </button>
                </div>
              </div>

              <div className="pp-content">
                {selectedModelDemo ? (
                  <p className="page-notice page-notice--warn" role="status">
                    演示模型：来自演示/占位数据，不能证明已连接真实供应商，也不会产生真实模型回复。
                  </p>
                ) : null}
                {selectedModelOpenCodeGo ? (
                  <p className="page-notice" role="status">
                    来源：{OPENCODE_GO_SOURCE_LABEL}。消息将发往云端生成；登录由本机 OpenCode Go 管理，Matrix Studio 未在此验证登录状态，也不将其视为普通 HTTP 供应商或 fixture。仅在会话中明确选择该模型后才会用于发送。
                  </p>
                ) : null}
                {selectedProvider &&
                !selectedProviderOpenCodeGo &&
                !isSupportedProviderProtocol(selectedProvider.protocol) ? (
                  <p className="cat-notice warn" role="status">
                    当前供应商协议（{providerProtocolLabel(selectedProvider.protocol)}）尚未接入，无法用于对话或探测。
                  </p>
                ) : null}
                <h3>能力与状态</h3>
                <div className="pp-box">
                  <div className="pp-line">
                    <span className="pp-key">模型 ID</span>
                    <div className="flex">
                      <code>{selectedModel.code}</code>
                    </div>
                  </div>
                  <div className="pp-line">
                    <span className="pp-key">供应商 / 来源</span>
                    <div className="flex">
                      {selectedModelOpenCodeGo
                        ? OPENCODE_GO_SOURCE_LABEL
                        : `${selectedProvider?.name ?? selectedModel.provider ?? selectedModel.providerId}${
                            selectedProvider ? ` · ${providerProtocolLabel(selectedProvider.protocol)}` : ''
                          }`}
                    </div>
                  </div>
                  {selectedModelDemo ? (
                    <div className="pp-line">
                      <span className="pp-key">来源</span>
                      <div className="flex">演示模型（非真实供应商）</div>
                    </div>
                  ) : null}
                  {selectedModelOpenCodeGo ? (
                    <div className="pp-line">
                      <span className="pp-key">登录</span>
                      <div className="flex">本机 OpenCode Go 登录管理（未在此验证）</div>
                    </div>
                  ) : null}
                  <div className="pp-line">
                    <span className="pp-key">输入类型</span>
                    <div className="flex">
                      {selectedModel.vision ? '图文 · 文字与图片' : '仅文本'}
                    </div>
                  </div>
                  <div className="pp-line">
                    <span className="pp-key">推理强度</span>
                    <div className="flex">
                      {selectedModel.reasoning
                        ? `可调推理 · 可用档位 ${formatReasoningOptions(selectedModel.reasoningOptions)}${
                            selectedModel.reasoningEffort
                              ? ` · 默认 ${selectedModel.reasoningEffort}`
                              : ''
                          }`
                        : '固定推理'}
                    </div>
                  </div>
                  <div className="pp-line">
                    <span className="pp-key">上下文</span>
                    <div className="flex">{formatContextWindow(selectedModel.contextWindow)}</div>
                  </div>
                  <div className="pp-line">
                    <span className="pp-key">凭据 / 登录</span>
                    <div className="flex">
                      {selectedModelOpenCodeGo
                        ? '由本机 OpenCode Go 管理（非普通 HTTP 凭据；登录状态未在此验证）'
                        : `${credentialLabel(selectedModel.credentialState)}${
                            selectedModel.credentialReason
                              ? ` · ${selectedModel.credentialReason}`
                              : ''
                          }`}
                    </div>
                  </div>
                  <div className="pp-line">
                    <span className="pp-key">版本</span>
                    <div className="flex">v{selectedModel.version}</div>
                  </div>
                  {selectedModelOpenCodeGo ? (
                    <div className="pp-line">
                      <span className="pp-key">登录/安装指引</span>
                      <div className="flex">{OPENCODE_GO_LOGIN_GUIDE}</div>
                    </div>
                  ) : null}
                  {selectedModel.probe?.reason ? (
                    <div className="pp-line">
                      <span className="pp-key">探测信息</span>
                      <div className="flex">{selectedModel.probe.reason}</div>
                    </div>
                  ) : null}
                </div>
              </div>

              <div className="pp-actions">
                <button
                  type="button"
                  className="btn"
                  onClick={() => void toggleModel(selectedModel)}
                  disabled={!!busy}
                >
                  {selectedModel.enabled ? '停用' : '启用'}
                </button>
                <span className="flex" />
                <small className="page-inline-note">
                  共 {items.length} 个模型
                  {query || filter !== 'all' ? `，当前显示 ${visible.length} 个` : ''}
                </small>
              </div>
            </div>
          ) : missing ? null : catalogState === 'loading' ? (
            <LoadingLine label="加载模型目录…" />
          ) : catalogState === 'error' ? null : (
            <div className="page-empty">
              <Cpu size={22} />
              <b>{items.length ? '没有匹配的模型' : '暂无模型'}</b>
              <span>
                {items.length
                  ? '调整搜索词或筛选条件。'
                  : !providersKnown
                    ? '模型目录为空；供应商信息暂不可用，重试后可确认登记前置条件。'
                  : '通过供应商探测自动导入，或手动登记模型 ID 与能力；OpenCode Go 固定模型按本机 OpenCode CLI 检测结果自动显示，不在此手工登记。'}
              </span>
              {!items.length && providersKnown && canCreate ? (
                <button type="button" className="btn primary" onClick={startCreate}>
                  <Plus size={14} />
                  添加模型
                </button>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/* Providers                                                                  */
/* -------------------------------------------------------------------------- */

interface ProbeState {
  providerId: string
  result: StudioProviderProbeResult
  selected: string[]
}

export function ProvidersSettings() {
  const actions = useStudioActions()
  const [providers, setProviders] = useState<StudioProviderItem[]>([])
  const [models, setModels] = useState<StudioCatalogModelItem[]>([])
  const [modelsKnown, setModelsKnown] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<'all' | 'on' | 'off' | 'ready'>('all')
  const [busy, setBusy] = useState('')
  const [editing, setEditing] = useState<'new' | string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [removingId, setRemovingId] = useState<string | null>(null)
  const [probe, setProbe] = useState<ProbeState | null>(null)
  const probeFocusPendingRef = useRef(false)
  const focusProbe = useCallback((panel: HTMLDivElement | null) => {
    if (!panel || !probeFocusPendingRef.current) return
    probeFocusPendingRef.current = false
    window.requestAnimationFrame(() => {
      const reduceMotion =
        document.documentElement.hasAttribute('data-reduce-motion') ||
        window.matchMedia('(prefers-reduced-motion: reduce)').matches
      panel.scrollIntoView({
        block: 'nearest',
        behavior: reduceMotion ? 'auto' : 'smooth',
      })
      const firstCandidate = panel.querySelector<HTMLInputElement>(
        '.page-probe-item input:not(:disabled)',
      )
      const target = firstCandidate ?? panel
      target.focus({ preventScroll: true })
    })
  }, [])
  const [testResults, setTestResults] = useState<Record<string, StudioProviderTestResult>>({})
  const [formError, setFormError] = useState('')
  const [actionError, setActionError] = useState<{ providerId: string; message: string } | null>(null)
  const [formDirty, setFormDirty] = useState(false)

  const [fName, setFName] = useState('')
  const [fProtocol, setFProtocol] = useState<StudioProviderProtocol>(DEFAULT_PROVIDER_PROTOCOL)
  const [fEndpoint, setFEndpoint] = useState('')
  const [fCredentialRef, setFCredentialRef] = useState('')
  const [fEnabled, setFEnabled] = useState(true)
  const keys = useIdempotencyKey('studio-provider')
  const { guard } = useSettingsGuard()
  useSettingsDirtySource('provider-editor', '供应商编辑', formDirty)

  const load = useCallback(
    async (quiet = false) => {
      if (!quiet) {
        setLoading(true)
        setLoadError('')
      }
      const [providerOutcome, modelOutcome] = await Promise.allSettled([
        listStudioProviders(),
        listStudioModels(),
      ])
      if (providerOutcome.status === 'fulfilled') {
        const providerResult = providerOutcome.value
        setProviders(Array.isArray(providerResult.items) ? providerResult.items : [])
        setLoadError('')
      } else {
        const message = errorText(providerOutcome.reason)
        setLoadError(message)
        if (!quiet) actions.showToast('加载供应商失败', message, 'error')
      }
      if (modelOutcome.status === 'fulfilled') {
        const modelResult = modelOutcome.value
        setModels(Array.isArray(modelResult.items) ? modelResult.items : [])
        setModelsKnown(true)
      }
      if (!quiet) setLoading(false)
    },
    [actions],
  )

  useEffect(() => {
    void load()
  }, [load])

  const visible = useMemo(() => {
    const term = query.trim().toLowerCase()
    return providers.filter((provider) => {
      if (filter === 'on' && !provider.enabled) return false
      if (filter === 'off' && provider.enabled) return false
      if (filter === 'ready' && provider.credentialState === 'missing') return false
      if (!term) return true
      return [
        provider.name,
        providerProtocolLabel(provider.protocol),
        provider.endpoint,
        provider.endpointRedacted ?? '',
        provider.id,
        provider.credentialState,
      ]
        .join(' ')
        .toLowerCase()
        .includes(term)
    })
  }, [providers, query, filter])

  const modelsByProvider = useMemo(() => {
    const map = new Map<string, StudioCatalogModelItem[]>()
    for (const model of models) {
      const list = map.get(model.providerId) ?? []
      list.push(model)
      map.set(model.providerId, list)
    }
    return map
  }, [models])

  const openCreate = () => {
    setEditing('new')
    setFormError('')
    setActionError(null)
    setFName('')
    setFProtocol(DEFAULT_PROVIDER_PROTOCOL)
    setFEndpoint('')
    setFCredentialRef('')
    setFEnabled(true)
    setFormDirty(false)
  }

  const openEdit = (provider: StudioProviderItem) => {
    setEditing(provider.id)
    setFormError('')
    setActionError(null)
    setFName(provider.name)
    // Supported protocols are preserved; unsupported legacy protocols migrate to the default when saved.
    setFProtocol(editableProviderProtocol(provider.protocol))
    // Leave the address empty so a redacted display value can never overwrite the real stored endpoint.
    setFEndpoint('')
    setFCredentialRef('')
    setFEnabled(provider.enabled)
    setFormDirty(false)
  }

  const discardGuardOptions = {
    title: '放弃未保存的更改？',
    confirmLabel: '放弃更改',
  }

  const leaveEditor = () => {
    guard(
      () => {
        setEditing(null)
        setFormError('')
        setFormDirty(false)
      },
      discardGuardOptions,
    )
  }

  const startCreate = () => {
    guard(() => openCreate(), discardGuardOptions)
  }

  const startEdit = (provider: StudioProviderItem) => {
    guard(() => openEdit(provider), discardGuardOptions)
  }

  const pickProvider = (provider: StudioProviderItem) => {
    guard(
      () => {
        setSelectedId(provider.id)
        setEditing(null)
        setFormError('')
        setRemovingId(null)
        setActionError(null)
        setFormDirty(false)
        if (probe && probe.providerId !== provider.id) setProbe(null)
      },
      discardGuardOptions,
    )
  }

  async function submitProvider(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const name = fName.trim()
    const endpointInput = fEndpoint.trim()
    const credentialRef = fCredentialRef.trim()
    const isEdit = editing !== 'new'
    const target = isEdit ? providers.find((item) => item.id === editing) : null
    if (!name || name.length > 80) {
      setFormError('请填写 1 到 80 个字符的供应商名称。')
      return
    }
    if (looksLikePlaintextSecret(name)) {
      setFormError('供应商名称中疑似包含明文密钥，请移除密钥；设置页不接收或保存任何明文密钥。')
      return
    }
    if (!isSupportedProviderProtocol(fProtocol)) {
      setFormError('当前仅支持 OpenAI 兼容（Chat Completions）与 OpenAI Responses 协议，请改选受支持的协议后保存。')
      return
    }
    if (credentialRef.length > 200) {
      setFormError('凭据引用过长；仅填写 env:MATRIX_STUDIO_KEY_<NAME> 形式的环境变量引用。')
      return
    }
    if (isEdit && !target) {
      setFormError('供应商已不存在，请刷新后重试。')
      return
    }
    const endpointToSend = endpointInput || undefined
    if (!isEdit && !endpointToSend) {
      setFormError('请填写完整的服务地址，例如本机 http://127.0.0.1:8080/v1 或外部 https://api.example.com/v1。')
      return
    }
    const inspected = endpointToSend
      ? inspectEndpoint(endpointToSend)
      : inspectEndpoint(target ? providerDisplayEndpoint(target) : '')
    if (endpointToSend && inspected.kind === 'invalid') {
      setFormError(inspected.error || '服务地址格式无效。')
      return
    }
    const refIssue = credentialRef ? credentialRefError(credentialRef) : ''
    if (refIssue) {
      setFormError(refIssue)
      return
    }
    let credentialAction: 'keep' | 'set' | 'clear' = 'keep'
    if (inspected.kind === 'local') {
      // Loopback HTTP works without a key; an env credential reference is also allowed when the local
      // server requires Bearer auth. Switching an existing external provider to loopback clears the old ref.
      const targetWasLocal =
        !!target && inspectEndpoint(providerDisplayEndpoint(target)).kind === 'local'
      if (credentialRef) {
        credentialAction = 'set'
      } else if (
        isEdit &&
        target &&
        endpointToSend &&
        !targetWasLocal &&
        target.credentialState !== 'unneeded'
      ) {
        credentialAction = 'clear'
      } else {
        credentialAction = 'keep'
      }
    } else if (inspected.kind === 'https') {
      const hasExistingReadyCredential = !!target && target.credentialState === 'ready'
      if (!credentialRef) {
        if (endpointToSend) {
          setFormError(
            '外部 HTTPS 地址必须与后端环境变量 MATRIX_STUDIO_URL_<NAME> 的完整 base URL 一致。请同时填写匹配的 env:MATRIX_STUDIO_KEY_<NAME> 凭据引用。',
          )
          return
        }
        if (!hasExistingReadyCredential) {
          setFormError(
            '外部 HTTPS 供应商必须填写 env:MATRIX_STUDIO_KEY_<NAME> 凭据引用，并在后端设置 MATRIX_STUDIO_URL_<NAME> 与 MATRIX_STUDIO_KEY_<NAME>。',
          )
          return
        }
        credentialAction = 'keep'
      } else {
        credentialAction = 'set'
      }
    } else if (credentialRef) {
      // Existing address is opaque/redacted and left unchanged: validate the new reference shape only.
      credentialAction = 'set'
    }
    const payloadBase = {
      name,
      protocol: fProtocol,
      enabled: fEnabled,
    }
    setBusy('save')
    setFormError('')
    setActionError(null)
    try {
      if (!isEdit) {
        const payload = {
          ...payloadBase,
          endpoint: endpointToSend!,
          ...(credentialAction === 'set' ? { credentialRef } : {}),
        }
        const result = await createStudioProvider(payload, keys.keyFor(JSON.stringify(payload)))
        keys.reset()
        setSelectedId(result.item.id)
        const credentialMissing = result.item.credentialState === 'missing'
        actions.showToast(
          credentialMissing ? '供应商已添加，但凭据不可用' : '供应商已添加',
          credentialMissing
            ? result.item.credentialReason || '请按提示补齐环境变量与凭据引用，再测试连接。'
            : `${result.item.name} · ${providerProtocolLabel(result.item.protocol)} · 下一步：测试连接`,
          credentialMissing ? 'warn' : 'ok',
        )
      } else {
        const payload: StudioProviderUpdateInput = {
          expectedVersion: target!.version,
          ...payloadBase,
          ...(endpointToSend ? { endpoint: endpointToSend } : {}),
          ...(credentialAction === 'set' ? { credentialRef } : {}),
          ...(credentialAction === 'clear' ? { credentialRef: null } : {}),
        }
        const result = await updateStudioProvider(
          target!.id,
          payload,
          keys.keyFor(JSON.stringify([target!.id, payload])),
        )
        keys.reset()
        if (probe?.providerId === target!.id) setProbe(null)
        setTestResults((current) => {
          const next = { ...current }
          delete next[target!.id]
          return next
        })
        setSelectedId(result.item.id)
        const credentialMissing = result.item.credentialState === 'missing'
        actions.showToast(
          credentialMissing ? '供应商已保存，但凭据不可用' : '供应商已保存',
          credentialMissing
            ? result.item.credentialReason || '请按提示补齐环境变量与凭据引用，再重新测试连接。'
            : `${result.item.name} · 下一步：重新测试连接并探测模型`,
          credentialMissing ? 'warn' : 'ok',
        )
      }
      setFormDirty(false)
      setEditing(null)
      await load(true)
      await actions.refreshTargets()
    } catch (caught) {
      const message = errorText(caught)
      const hint = actionErrorHint(caught)
      setFormError(hint && !message.includes(hint) ? `${message} ${hint}` : message)
      actions.showToast('保存失败', message, 'error')
      if ((caught as { status?: number }).status === 409) void load(true)
    } finally {
      setBusy('')
    }
  }

  async function toggleProvider(provider: StudioProviderItem) {
    if (busy) return
    setBusy(`toggle:${provider.id}`)
    setActionError(null)
    try {
      await updateStudioProvider(
        provider.id,
        { expectedVersion: provider.version, enabled: !provider.enabled },
        newClientKey('studio-provider'),
      )
      setTestResults((current) => {
        const next = { ...current }
        delete next[provider.id]
        return next
      })
      await load(true)
      await actions.refreshTargets()
      actions.showToast(
        provider.enabled ? '供应商已停用' : '供应商已启用',
        provider.enabled ? provider.name : `${provider.name} · 下一步：测试连接并探测模型`,
        'ok',
      )
    } catch (caught) {
      const message = errorText(caught)
      const hint = actionErrorHint(caught)
      setActionError({
        providerId: provider.id,
        message: hint && !message.includes(hint) ? `${message} ${hint}` : message,
      })
      actions.showToast('操作失败', message, 'error')
      void load(true)
    } finally {
      setBusy('')
    }
  }

  async function testProvider(provider: StudioProviderItem) {
    if (busy) return
    if (!isSupportedProviderProtocol(provider.protocol) && !isOpenCodeGoProviderItem(provider)) {
      setActionError({
        providerId: provider.id,
        message: `当前协议（${providerProtocolLabel(provider.protocol)}）尚未接入，无法测试。请先编辑并改为 OpenAI 兼容（Chat Completions）或 OpenAI Responses。`,
      })
      return
    }
    setBusy(`test:${provider.id}`)
    setActionError(null)
    try {
      const result = await testStudioProvider(provider.id, newClientKey('studio-provider-test'))
      setTestResults((current) => ({ ...current, [provider.id]: result }))
      const demo = isDemoTestResult(result)
      const ok = result.state === 'ok' && !demo && !result.reason
      if (ok) {
        actions.showToast(
          '连接测试通过',
          `${provider.name}${result.latencyMs != null ? ` · ${result.latencyMs}ms` : ''}`,
          'ok',
        )
      }
    } catch (caught) {
      const message = errorText(caught)
      const hint = actionErrorHint(caught)
      const detail = hint && !message.includes(hint) ? `${message} ${hint}` : message
      setTestResults((current) => {
        const next = { ...current }
        delete next[provider.id]
        return next
      })
      setActionError({ providerId: provider.id, message: detail })
    } finally {
      setBusy('')
    }
  }

  async function probeProvider(provider: StudioProviderItem) {
    if (busy) return
    if (!isSupportedProviderProtocol(provider.protocol) && !isOpenCodeGoProviderItem(provider)) {
      setActionError({
        providerId: provider.id,
        message: `当前协议（${providerProtocolLabel(provider.protocol)}）尚未接入，无法探测。请先编辑并改为 OpenAI 兼容（Chat Completions）或 OpenAI Responses。`,
      })
      return
    }
    setBusy(`probe:${provider.id}`)
    setRemovingId(null)
    setActionError(null)
    setProbe(null)
    try {
      const result = await probeStudioProvider(
        provider.id,
        { expectedVersion: provider.version },
        newClientKey('studio-provider-probe'),
      )
      const items = Array.isArray(result.items) ? result.items : []
      const demo = isDemoProbeResult(result, items)
      const emptyList = items.length === 0
      const demoCandidates = demo && !emptyList && (
        !result.state || result.state === 'ok' || isDemoSource(result.state)
      )
      const ok = result.state === 'ok' && !demo && !result.reason && !emptyList
      probeFocusPendingRef.current = true
      setProbe({
        providerId: provider.id,
        result: { ...result, items },
        selected: items.filter((item) => !item.imported).map((item) => item.code),
      })
      const emptyMessage =
        '供应商未返回任何模型。请确认服务地址指向 OpenAI 兼容（Chat Completions）或 OpenAI Responses 的 base URL（通常以 /v1 结尾），且服务已加载模型。'
      if (!ok && !demoCandidates) {
        const message = result.reason || result.hint || (emptyList ? emptyMessage : testStateLabel(result.state))
        setActionError({ providerId: provider.id, message })
      }
    } catch (caught) {
      const message = errorText(caught)
      const hint = actionErrorHint(caught)
      const reason = hint && !message.includes(hint) ? `${message} ${hint}` : message
      probeFocusPendingRef.current = true
      setProbe({
        providerId: provider.id,
        result: {
          probeId: '',
          expiresAt: '',
          items: [],
          state: 'failed',
          reason,
        },
        selected: [],
      })
      actions.showToast('探测失败', message, 'error')
      if ((caught as { status?: number }).status === 409) void load(true)
    } finally {
      setBusy('')
    }
  }

  const toggleProbeCode = (code: string) => {
    setProbe((current) => {
      if (!current) return current
      const selected = current.selected.includes(code)
        ? current.selected.filter((item) => item !== code)
        : [...current.selected, code]
      return { ...current, selected }
    })
  }

  const selectAllProbeCodes = () => {
    setProbe((current) => {
      if (!current) return current
      const selected = current.result.items
        .filter((item) => !item.imported)
        .map((item) => item.code)
      return { ...current, selected }
    })
  }

  async function importProbeModels(provider: StudioProviderItem) {
    if (busy || !probe || probe.providerId !== provider.id) return
    if (!probe.result.probeId || probe.selected.length === 0) return
    setBusy(`import:${provider.id}`)
    setActionError(null)
    try {
      const imported = await importStudioProviderModels(
        provider.id,
        {
          expectedVersion: provider.version,
          probeId: probe.result.probeId,
          codes: probe.selected,
        },
        newClientKey('studio-provider-import'),
      )
      const importedItems = Array.isArray(imported.items) ? imported.items : []
      const count = importedItems.length
      const skipped = imported.skipped ?? 0
      const demoCount = importedItems.filter((item) => isDemoModel(item, provider)).length
      setProbe(null)
      await load(true)
      // Refresh the global target directory immediately so imported models appear in session pickers without restart.
      await actions.refreshTargets()
      if (count === 0) {
        actions.showToast(
          '没有导入新模型',
          skipped > 0 ? `所选模型均已存在，跳过 ${skipped} 个重复项。` : '后端未返回新导入的模型，请重新探测后重试。',
          'warn',
        )
      } else {
        actions.showToast(
          demoCount > 0 ? '已导入演示模型' : '已导入模型',
          `导入 ${count} 个，跳过 ${skipped} 个重复项${demoCount > 0 ? `（其中 ${demoCount} 个为演示模型，非真实供应商）` : ''}。已刷新会话可选目标。`,
          demoCount > 0 ? 'warn' : 'ok',
        )
      }
    } catch (caught) {
      const message = errorText(caught)
      const hint = actionErrorHint(caught)
      setActionError({
        providerId: provider.id,
        message: hint && !message.includes(hint) ? `${message} ${hint}` : message,
      })
      actions.showToast('导入失败', message, 'error')
      if ((caught as { status?: number }).status === 409) {
        setProbe(null)
        void load(true)
      }
    } finally {
      setBusy('')
    }
  }

  async function removeProvider(provider: StudioProviderItem) {
    if (busy) return
    setBusy(`delete:${provider.id}`)
    setActionError(null)
    try {
      await deleteStudioProvider(provider.id, provider.version, newClientKey('studio-provider'))
      setRemovingId(null)
      if (probe?.providerId === provider.id) setProbe(null)
      setTestResults((current) => {
        const next = { ...current }
        delete next[provider.id]
        return next
      })
      if (editing === provider.id) {
        setEditing(null)
        setFormDirty(false)
      }
      await load(true)
      await actions.refreshTargets()
      actions.showToast('供应商已删除', provider.name, 'ok')
    } catch (caught) {
      const message = errorText(caught)
      const code = (caught as { code?: string }).code
      const hint =
        code === 'RESOURCE_IN_USE'
          ? '请先到「模型」中删除或迁移该供应商下的关联模型，再删除供应商。'
          : actionErrorHint(caught)
      const detail = hint && !message.includes(hint) ? `${message} ${hint}` : message
      setActionError({ providerId: provider.id, message: detail })
      actions.showToast('删除失败', message, 'error')
      void load(true)
    } finally {
      setBusy('')
    }
  }

  const renderProbePanel = (provider: StudioProviderItem) => {
    if (!probe || probe.providerId !== provider.id) return null
    const selectable = probe.result.items.filter((item) => !item.imported)
    const probeDemo = isDemoProbeResult(probe.result, probe.result.items)
    const expiresAt = Date.parse(probe.result.expiresAt)
    const probeFailed =
      Boolean(
        probe.result.state &&
          probe.result.state !== 'ok' &&
          !isDemoSource(probe.result.state),
      ) || (probe.result.items.length === 0 && Boolean(probe.result.reason))
    const probeSummary = probeDemo
      ? `已找到 ${probe.result.items.length} 个演示模型，${selectable.length} 个可导入`
      : probeFailed
        ? '探测失败 · 未导入任何模型'
        : probe.result.items.length === 0
          ? '探测完成 · 未返回可用模型'
          : `已找到 ${probe.result.items.length} 个模型，${selectable.length} 个可导入`
    return (
      <div className="page-probe" role="region" aria-label="探测结果" tabIndex={-1} ref={focusProbe}>
        <div className="between">
          <b role="status">{probeSummary}</b>
          <small>
            {Number.isFinite(expiresAt)
              ? `批次有效至 ${new Date(expiresAt).toLocaleString('zh-CN', { hour12: false })}`
              : '批次有效期未知'}
          </small>
        </div>
        {probeDemo ? (
          <p className="page-notice page-notice--warn" role="status">
            本次返回演示数据，导入后将标为演示模型。实际连接状态请通过「测试连接」检查。
          </p>
        ) : null}
        {probe.result.reason || probe.result.hint ? (
          <p className="page-notice page-notice--warn" role={probeDemo ? 'status' : 'alert'}>
            {probe.result.reason || probe.result.hint}
          </p>
        ) : null}
        {probe.result.items.length === 0 ? (
          <p className="page-muted">供应商没有返回可用模型。请检查服务地址、凭据引用与后端环境变量后重新探测。</p>
        ) : (
          <div className="page-probe-list">
            {probe.result.items.map((item) => {
              const itemDemo = probeDemo || item.demo === true || isDemoSource(item.source)
              return (
                <label
                  className={`cat-check page-probe-item ${item.imported ? 'is-imported' : ''}`}
                  key={item.code}
                >
                  <input
                    type="checkbox"
                    disabled={item.imported || busy === `import:${provider.id}`}
                    checked={item.imported || probe.selected.includes(item.code)}
                    onChange={() => toggleProbeCode(item.code)}
                  />
                  <span className="stack">
                    <b>
                      {item.name || item.code}
                      {itemDemo ? ' · 演示模型' : ''}
                    </b>
                    <small>
                      <code>{item.code}</code>
                      {item.imported ? ' · 已导入' : ''}
                      {probeCapabilities(item) ? ` · ${probeCapabilities(item)}` : ''}
                    </small>
                  </span>
                </label>
              )
            })}
          </div>
        )}
        <div className="row page-probe-actions">
          <button
            type="button"
            className="btn"
            onClick={selectAllProbeCodes}
            disabled={selectable.length === 0 || !!busy}
          >
            全选未导入
          </button>
          <button
            type="button"
            className="btn primary"
            onClick={() => void importProbeModels(provider)}
            disabled={probe.selected.length === 0 || !!busy}
          >
            {busy === `import:${provider.id}` ? (
              <Loader2 className="page-spin" size={14} />
            ) : (
              <Plus size={14} />
            )}
            {busy === `import:${provider.id}`
              ? '导入中…'
              : `导入所选 (${probe.selected.length})`}
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => setProbe(null)}
            disabled={!!busy}
          >
            收起
          </button>
          <span className="flex" />
          <small className="page-inline-note">
            已导入项会自动跳过；批次过期后需要重新探测。
          </small>
        </div>
      </div>
    )
  }

  const editingProvider = editing && editing !== 'new' ? providers.find((item) => item.id === editing) : null
  const selectedProvider = visible.find((provider) => provider.id === selectedId) ?? visible[0] ?? null
  const editingEndpointDisplay = editingProvider ? providerDisplayEndpoint(editingProvider) : ''
  const editingCredentialRef = providerVisibleCredentialRef(editingProvider)
  const pendingEnvName = credentialEnvName(fCredentialRef)
  const selectedProviderOpenCodeGo = isOpenCodeGoProviderItem(selectedProvider)
  const selectedProviderSupported =
    !!selectedProvider &&
    (selectedProviderOpenCodeGo ||
      (isSupportedProviderProtocol(selectedProvider.protocol) && selectedProvider.supported !== false))
  const selectedProviderDemo = isDemoProvider(selectedProvider)
  const selectedTestResult = selectedProvider ? testResults[selectedProvider.id] : undefined
  const goCliDetected: boolean | null = modelsKnown
    ? models.some((model) => isOpenCodeGoModelItem(model, null))
    : null
  const selectedProviderError =
    actionError &&
    selectedProvider &&
    actionError.providerId === selectedProvider.id &&
    !(probe && probe.providerId === selectedProvider.id)
      ? actionError.message
      : ''
  const selectedTestResultDemo =
    !!selectedTestResult &&
    (isDemoTestResult(selectedTestResult) || selectedProviderDemo)
  const selectedTestResultOk =
    !!selectedTestResult &&
    selectedTestResult.state === 'ok' &&
    !selectedTestResultDemo &&
    !selectedTestResult.reason
  const selectedTestResultDetails = selectedTestResult
    ? Array.from(
        new Set(
          [selectedTestResult.reason?.trim() ?? '', selectedTestResult.hint?.trim() ?? ''].filter(
            Boolean,
          ),
        ),
      )
    : []
  const selectedTestResultCard =
    selectedProvider && selectedTestResult ? (
      <div
        className={`pp-test-result ${selectedTestResultOk ? 'is-ok' : 'is-warn'}`}
        role={selectedTestResultOk ? 'status' : 'alert'}
        aria-label={`${selectedProvider.name} 连接测试结果`}
      >
        <div className="pp-test-result__head">
          <Pill tone={selectedTestResultOk ? 'ok' : 'warn'}>
            {selectedTestResultDemo
              ? '演示结果（非真实连接）'
              : testStateLabel(selectedTestResult.state)}
          </Pill>
          <span className="pp-test-result__meta">
            {selectedProvider.name}
            {selectedTestResult.checkedAt
              ? ` · 测试于 ${formatDateTime(selectedTestResult.checkedAt)}`
              : ''}
            {selectedTestResult.latencyMs != null
              ? ` · ${selectedTestResult.latencyMs} ms`
              : ''}
          </span>
        </div>
        <div className="pp-test-result__detail">
          {selectedTestResultDetails.length > 0 ? (
            selectedTestResultDetails.map((detail, index) => <p key={index}>{detail}</p>)
          ) : (
            <p>
              {selectedTestResultOk
                ? '连接测试已通过，后端未返回额外说明。'
                : '测试已完成，但后端未返回具体原因。'}
            </p>
          )}
        </div>
      </div>
    ) : null
  const selectedProviderFailureGuide =
    selectedProviderOpenCodeGo && selectedProviderError
      ? openCodeFailureGuide(selectedProviderError)
      : null
  const selectedProbeBlocked =
    !selectedProvider ||
    !selectedProvider.enabled ||
    !selectedProviderSupported ||
    (!selectedProviderOpenCodeGo && selectedProvider.credentialState === 'missing')
  const catalogState =
    loading && providers.length === 0
      ? 'loading'
      : loadError && providers.length === 0
        ? 'error'
        : !loading && !loadError && providers.length === 0
          ? 'empty'
          : 'ready'
  const catalogSettled = !loading && !loadError

  return (
    <div className="cat-page pp-page" data-page="providers">
      <div className="pp-index">
        <div className="pp-tools">
          <div className="pp-search">
            <Search size={15} />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索供应商名称、协议或地址"
              aria-label="搜索供应商"
              autoComplete="off"
            />
            {query.trim() ? (
              <button
                type="button"
                className="pp-search-clear"
                aria-label="清除搜索"
                title="清除搜索文字"
                onClick={() => setQuery('')}
              >
                <X size={14} />
              </button>
            ) : null}
          </div>
          <div className="between">
            <select
              className="pp-filter"
              value={filter}
              onChange={(event) => setFilter(event.target.value as 'all' | 'on' | 'off' | 'ready')}
              aria-label="筛选供应商"
            >
              <option value="all">全部供应商</option>
              <option value="on">已启用</option>
              <option value="off">已停用</option>
              <option value="ready">凭据就绪</option>
            </select>
            {catalogSettled ? (
              <button
                type="button"
                className="btn"
                onClick={startCreate}
                disabled={editing !== null || !!busy}
              >
                <Plus size={14} />
                添加供应商
              </button>
            ) : null}
          </div>
        </div>
        <div className="pp-list" aria-label="供应商目录">
          {loading && providers.length === 0 ? <LoadingLine label="加载供应商…" /> : null}
          {catalogState === 'error' ? (
            <div className="pp-list-error" role="alert">
              <b>供应商目录读取失败</b>
              <small>{loadError}</small>
              <button type="button" className="btn" onClick={() => void load()}>
                重试
              </button>
            </div>
          ) : null}
          {!loading && loadError === '' && visible.length === 0 ? (
            <p className="pp-empty">{providers.length ? '没有匹配的供应商' : '暂无供应商'}</p>
          ) : null}
          {visible.map((provider) => {
            const current = editing === null && selectedProvider?.id === provider.id
            const testResult = testResults[provider.id]
            const openCodeGo = isOpenCodeGoProviderItem(provider)
            const supported =
              openCodeGo || (isSupportedProviderProtocol(provider.protocol) && provider.supported !== false)
            const demo = isDemoProvider(provider)
            const testDemo = !!testResult && isDemoTestResult(testResult)
            const probeBlocked = openCodeGo
              ? !provider.enabled
              : !provider.enabled || !supported || provider.credentialState === 'missing'
            const displayEndpoint = providerDisplayEndpoint(provider)
            return (
              <div className={`pp-entry ${current ? 'pp-selected' : ''}`} key={provider.id}>
                <button
                  type="button"
                  className="pp-pick"
                  aria-current={current ? 'true' : undefined}
                  title={
                    openCodeGo
                      ? `${provider.name} · ${OPENCODE_GO_SOURCE_LABEL}`
                      : `${provider.name} · ${providerProtocolLabel(provider.protocol)} · ${displayEndpoint}${demo ? ' · 演示数据' : ''}`
                  }
                  onClick={() => pickProvider(provider)}
                >
                  <span className="avatar page-avatar-blue">
                    <Globe size={16} />
                  </span>
                  <span className="stack flex">
                    <b className="ellipsis">{openCodeGo ? 'OpenCode Go' : provider.name}</b>
                    <small className="ellipsis">
                      {openCodeGo
                        ? OPENCODE_GO_SOURCE_LABEL
                        : `${providerProtocolLabel(provider.protocol)} · ${displayEndpoint.replace(/^https?:\/\//, '')}`}
                    </small>
                  </span>
                  {!provider.enabled ? (
                    <small>已停用</small>
                  ) : openCodeGo ? (
                    testResult ? (
                      <small
                        className={
                          testResult.state === 'ok' && !testResult.reason ? 'ok' : 'warn'
                        }
                      >
                        {testStateLabel(testResult.state)}
                      </small>
                    ) : (
                      <small>本机登录</small>
                    )
                  ) : !supported ? (
                    <small className="warn">协议未支持</small>
                  ) : demo ? (
                    <small className="warn">演示数据</small>
                  ) : provider.credentialState === 'missing' ? (
                    <small className="warn">缺少凭据</small>
                  ) : testResult ? (
                    <small
                      className={
                        testResult.state === 'ok' && !testDemo && !testResult.reason ? 'ok' : 'warn'
                      }
                    >
                      {testDemo ? '演示结果' : testStateLabel(testResult.state)}
                    </small>
                  ) : null}
                </button>
                {current ? null : (
                  <button
                    type="button"
                    className="icon pp-quick"
                    title={
                      openCodeGo
                        ? '探测本机 OpenCode Go 可用模型'
                        : !supported
                          ? '供应商协议暂不支持'
                          : !provider.enabled
                            ? '供应商已停用，无法探测'
                            : provider.credentialState === 'missing'
                              ? '缺少凭据引用，无法探测'
                              : '探测模型'
                    }
                    aria-label={`探测供应商 ${provider.name}`}
                    onClick={() =>
                      guard(
                        () => {
                          setSelectedId(provider.id)
                          setEditing(null)
                          setFormDirty(false)
                          void probeProvider(provider)
                        },
                        discardGuardOptions,
                      )
                    }
                    disabled={!!busy || probeBlocked}
                  >
                    {busy === `probe:${provider.id}` ? (
                      <Loader2 className="page-spin" size={15} />
                    ) : (
                      <Search size={15} />
                    )}
                  </button>
                )}
              </div>
            )
          })}
        </div>
        {catalogSettled ? (
          <button
            type="button"
            className="pp-bottom"
            onClick={() => actions.openSettings('models')}
          >
            <Cpu size={15} />
            查看模型
          </button>
        ) : null}
      </div>

      <div className="pp-main">
        <div className="pp-width">
          {loadError ? (
            <p className="cat-notice warn" role="alert">
              加载失败：{loadError}{' '}
              <button type="button" className="btn" onClick={() => void load()}>
                重试
              </button>
            </p>
          ) : null}
          {catalogSettled ? <OpenCodeGoGuide cliDetected={goCliDetected} /> : null}

          {editing !== null ? (
            <form
              className="cat-form pp-editor"
              onSubmit={submitProvider}
              onChange={() => setFormDirty(true)}
              data-dirty={formDirty ? 'true' : undefined}
              autoComplete="off"
            >
              <div className="pp-edit-title">
                <button
                  type="button"
                  className="icon"
                  aria-label="返回供应商详情"
                  title="返回供应商详情"
                  onClick={leaveEditor}
                  disabled={busy === 'save'}
                >
                  <ArrowLeft size={16} />
                </button>
                <strong>
                  {editing === 'new' ? '添加供应商' : `编辑供应商 · ${editingProvider?.name ?? ''}`}
                </strong>
                {formDirty ? <span className="pp-unsaved-pill">未保存</span> : null}
              </div>
              {formError ? (
                <p className="cat-notice warn" role="alert">
                  {formError}
                </p>
              ) : null}
              <div className="cat-pair">
                <label className="cat-field">
                  <span>名称</span>
                  <input
                    value={fName}
                    onChange={(event) => setFName(event.target.value)}
                    maxLength={80}
                    required
                    placeholder="例如 本机推理服务 / 团队 OpenAI 网关"
                    disabled={busy === 'save'}
                  />
                </label>
                <label className="cat-field">
                  <span>协议</span>
                  <select
                    value={fProtocol}
                    onChange={(event) => setFProtocol(event.target.value as StudioProviderProtocol)}
                    disabled={busy === 'save'}
                  >
                    {PROTOCOL_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  <small>
                    当前支持 OpenAI 兼容（Chat Completions）与 OpenAI Responses 协议；Anthropic、Gemini、Ollama 尚未接入，不可用于测试、探测或对话。
                    {editingProvider && !isSupportedProviderProtocol(editingProvider.protocol)
                      ? ` 原协议 ${providerProtocolLabel(editingProvider.protocol)} 将在保存时改为 ${providerProtocolLabel(fProtocol)}。`
                      : ''}
                  </small>
                </label>
              </div>
              <label className="cat-field">
                <span>
                  服务地址（Endpoint）
                  {editing !== 'new' ? ' · 留空保持不变' : ''}
                </span>
                <input
                  value={fEndpoint}
                  onChange={(event) => setFEndpoint(event.target.value)}
                  placeholder={
                    editing !== 'new'
                      ? editingEndpointDisplay
                        ? `留空保持现有地址（可能已脱敏）：${editingEndpointDisplay}`
                        : '留空保持现有地址'
                      : 'http://127.0.0.1:8080/v1 或 https://api.example.com/v1'
                  }
                  maxLength={2048}
                  required={editing === 'new'}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy === 'save'}
                />
                <small>
                  {editing !== 'new'
                    ? '为避免脱敏地址覆盖真实地址，编辑时不会预填现有地址；只有填写新地址才会更新。'
                    : '本机仅支持 http://127.0.0.1:<端口>/v1；外部服务必须使用 HTTPS，且地址需与后端 MATRIX_STUDIO_URL_<NAME> 完全一致。'}
                </small>
              </label>
              <label className="cat-field">
                <span>凭据引用（仅环境变量引用，可选）</span>
                <input
                  value={fCredentialRef}
                  onChange={(event) => setFCredentialRef(event.target.value)}
                  placeholder={
                    editing !== 'new'
                      ? '留空保持不变；填写 env:MATRIX_STUDIO_KEY_<NAME> 可更新'
                      : '外部 HTTPS 必填：env:MATRIX_STUDIO_KEY_<NAME>；本机无需密钥可留空'
                  }
                  maxLength={200}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy === 'save'}
                />
                <small>
                  只接受 <code>env:MATRIX_STUDIO_KEY_&lt;NAME&gt;</code> 形式的环境变量引用，绝不在此输入或粘贴明文密钥。
                  {editing !== 'new' && editingProvider?.credentialState === 'missing'
                    ? ' 当前供应商缺少凭据，外部 HTTPS 必须补齐凭据引用。'
                    : ''}
                  {editing !== 'new' && editingCredentialRef
                    ? ` 当前引用：${editingCredentialRef}。`
                    : ''}
                </small>
                {editing !== 'new' && editingProvider?.credentialReason ? (
                  <small className="warn" role="status">
                    当前凭据问题：{editingProvider.credentialReason}
                  </small>
                ) : null}
              </label>
              {pendingEnvName ? (
                <p className="cat-notice" role="status">
                  保存前请确认后端已设置环境变量：<code>MATRIX_STUDIO_URL_{pendingEnvName}</code>{' '}
                  （完整 base URL，与上方服务地址完全一致）和{' '}
                  <code>{KEY_ENV_VAR_PREFIX}{pendingEnvName}</code>（真实密钥仅保存在后端环境中）。
                </p>
              ) : null}
              <div className="pp-box" role="note" aria-label="供应商接入步骤与安全提示">
                <div className="pp-line">
                  <span className="pp-key">步骤 1</span>
                  <div className="flex">
                    本机无密钥服务：填写 <code>http://127.0.0.1:&lt;端口&gt;/v1</code>（仅回环地址允许 HTTP），凭据引用留空；仅当本机服务也要求 Bearer 时才填下方环境变量引用。
                  </div>
                </div>
                <div className="pp-line">
                  <span className="pp-key">步骤 2</span>
                  <div className="flex">
                    外部 HTTPS 服务：在后端设置环境变量{' '}
                    <code>MATRIX_STUDIO_URL_&lt;NAME&gt;</code>（完整 base URL，与所填地址完全一致）和{' '}
                    <code>MATRIX_STUDIO_KEY_&lt;NAME&gt;</code>（真实密钥），此处只填{' '}
                    <code>env:MATRIX_STUDIO_KEY_&lt;NAME&gt;</code>。
                  </div>
                </div>
                <div className="pp-line">
                  <span className="pp-key">步骤 3</span>
                  <div className="flex">
                    保存后依次点击「测试连接」→「探测模型」→ 勾选导入；导入后会话可选目标会立即刷新，无需重启。
                  </div>
                </div>
                <div className="pp-line">
                  <span className="pp-key">安全提示</span>
                  <div className="flex">
                    <code>NAME</code> 仅可包含大写字母、数字和下划线。设置页不接收、不展示、不保存明文密钥；不要把密钥粘贴到名称、地址或凭据引用输入框，地址也不能包含用户名、密码、查询参数或片段。
                  </div>
                </div>
              </div>
              <label className="cat-check">
                <input
                  type="checkbox"
                  checked={fEnabled}
                  onChange={(event) => setFEnabled(event.target.checked)}
                  disabled={busy === 'save'}
                />
                启用该供应商
              </label>
              <div className="cat-footer">
                <button type="button" className="btn" onClick={leaveEditor} disabled={busy === 'save'}>
                  取消
                </button>
                <button type="submit" className="btn primary" disabled={busy === 'save'}>
                  {busy === 'save' ? '保存中…' : editing === 'new' ? '添加供应商' : '保存'}
                </button>
              </div>
            </form>
          ) : selectedProvider ? (
            <div className="cat-row pp-profile page-reveal" key={selectedProvider.id}>
              <div className="pp-heading">
                <span className="avatar page-avatar-blue">
                  <Globe size={22} />
                </span>
                <div className="stack flex">
                  <div className="row">
                    <strong>
                      {selectedProviderOpenCodeGo ? 'OpenCode Go' : selectedProvider.name}
                    </strong>
                    <Pill tone={selectedProvider.enabled ? 'ok' : 'muted'}>
                      {selectedProvider.enabled ? '已启用' : '已停用'}
                    </Pill>
                    {selectedProviderOpenCodeGo ? (
                      <Pill tone="info">云端生成</Pill>
                    ) : (
                      <>
                        {selectedProviderDemo ? <Pill tone="warn">演示数据</Pill> : null}
                        {!selectedProviderSupported ? <Pill tone="warn">协议未支持</Pill> : null}
                        <Pill tone={credentialTone(selectedProvider.credentialState)}>
                          凭据：{credentialLabel(selectedProvider.credentialState)}
                        </Pill>
                      </>
                    )}
                    {selectedProviderOpenCodeGo ? <Pill tone="info">本机登录</Pill> : null}
                  </div>
                  <small>
                    {selectedProviderOpenCodeGo
                      ? OPENCODE_GO_SOURCE_LABEL
                      : `${providerProtocolLabel(selectedProvider.protocol)} · ${providerDisplayEndpoint(selectedProvider)}`}
                  </small>
                </div>
                <div className="row">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => startEdit(selectedProvider)}
                    disabled={!!busy || selectedProviderOpenCodeGo}
                    title={
                      selectedProviderOpenCodeGo
                        ? 'OpenCode Go 由本机登录管理，不在此配置服务地址或 HTTP 凭据'
                        : undefined
                    }
                  >
                    <Pencil size={14} />
                    编辑
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void testProvider(selectedProvider)}
                    disabled={!!busy || !selectedProviderSupported}
                    title={
                      selectedProviderOpenCodeGo
                        ? '检测本机 OpenCode Go 登录/可用性；不将其显示为已验证登录'
                        : selectedProviderSupported
                          ? '向真实供应商发起连通性测试'
                          : '当前协议尚未支持，无法测试'
                    }
                  >
                    {busy === `test:${selectedProvider.id}` ? (
                      <Loader2 className="page-spin" size={14} />
                    ) : (
                      <Activity size={14} />
                    )}
                    {busy === `test:${selectedProvider.id}` ? '测试中…' : '测试连接'}
                  </button>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => void probeProvider(selectedProvider)}
                    disabled={!!busy || editing !== null || selectedProbeBlocked}
                    title={
                      selectedProviderOpenCodeGo
                        ? '探测本机 OpenCode Go 可用模型'
                        : !selectedProviderSupported
                          ? '当前协议尚未支持，无法探测'
                          : !selectedProvider.enabled
                            ? '请先启用供应商'
                            : selectedProvider.credentialState === 'missing'
                              ? '请先补齐 env:MATRIX_STUDIO_KEY_<NAME> 凭据引用'
                              : '探测可用模型并选择导入'
                    }
                  >
                    {busy === `probe:${selectedProvider.id}` ? (
                      <Loader2 className="page-spin" size={14} />
                    ) : (
                      <Search size={14} />
                    )}
                    {busy === `probe:${selectedProvider.id}` ? '探测中…' : '探测模型'}
                  </button>
                </div>
              </div>

              <div className="pp-content">
                {renderProbePanel(selectedProvider)}
                {!selectedProviderSupported && !selectedProviderOpenCodeGo ? (
                  <p className="cat-notice warn" role="alert">
                    当前协议（{providerProtocolLabel(selectedProvider.protocol)}）尚未接入，不能测试、探测或用于对话。请点击「编辑」改为 OpenAI 兼容（Chat Completions）或 OpenAI Responses 协议并保存。
                  </p>
                ) : null}
                {selectedProviderOpenCodeGo ? (
                  <p className="page-notice" role="status">
                    来源：{OPENCODE_GO_SOURCE_LABEL}。由本机 OpenCode Go 登录提供云端模型，不是普通 HTTP 供应商，也不通过环境变量凭据或 endpoint 配置；Matrix Studio 未在此验证登录状态，仅在会话中明确选择该模型后才会发往云端。
                  </p>
                ) : null}
                {selectedProviderDemo ? (
                  <p className="page-notice page-notice--warn" role="status">
                    演示供应商：当前显示的是演示/占位数据，不代表真实供应商已连接。
                  </p>
                ) : null}
                {!selectedProviderOpenCodeGo && selectedProvider.credentialState === 'missing' ? (
                  <p className="cat-notice warn" role="status">
                    {selectedProvider.credentialReason
                      ? `凭据不可用：${selectedProvider.credentialReason}`
                      : '缺少凭据：本机服务请使用 http://127.0.0.1:<端口>/v1（无需凭据）；外部 HTTPS 请在后端设置 MATRIX_STUDIO_URL_<NAME> 与 MATRIX_STUDIO_KEY_<NAME>，并在「编辑」中填写 env:MATRIX_STUDIO_KEY_<NAME>。'}
                  </p>
                ) : null}
                {selectedProviderError ? (
                  <p className="cat-notice warn" role="alert">
                    操作未完成：{selectedProviderError}
                  </p>
                ) : null}
                {selectedProviderFailureGuide ? (
                  <p className="cat-notice warn" role="status">
                    {selectedProviderFailureGuide}
                  </p>
                ) : null}
                <p className="cat-notice">
                  {selectedProviderOpenCodeGo
                    ? '本机 OpenCode Go 登录由 OpenCode 管理；可测试连接或探测模型，失败时按登录/安装指引处理。会话中只有明确选择该模型后才会发往云端。'
                    : '操作顺序：保存配置 → 测试连接 → 探测模型 → 勾选导入所选模型。导入后会立即刷新全局会话可选目标，无需重启。'}
                </p>
                <h3>{selectedProviderOpenCodeGo ? '来源与登录' : '连接配置'}</h3>
                {selectedProviderOpenCodeGo ? (
                  <div className="pp-box">
                    <div className="pp-line">
                      <span className="pp-key">来源</span>
                      <div className="flex">{OPENCODE_GO_SOURCE_LABEL}</div>
                    </div>
                    <div className="pp-line">
                      <span className="pp-key">登录</span>
                      <div className="flex">由本机 OpenCode Go 管理（未在此验证登录状态）</div>
                    </div>
                    <div className="pp-line">
                      <span className="pp-key">调用方式</span>
                      <div className="flex">
                        本机 OpenCode Go 登录后调用云端生成；不是普通 HTTP endpoint，也不是 fixture 演示回复。需在会话收件人/模型选择器中明确选择 DeepSeek V4.1 Flash 才会发送。
                      </div>
                    </div>
                    <div className="pp-line">
                      <span className="pp-key">登录/安装指引</span>
                      <div className="flex">{OPENCODE_GO_LOGIN_GUIDE}</div>
                    </div>
                    {selectedTestResult ? (
                      <div className="pp-line">
                        <span className="pp-key">连接测试</span>
                        {selectedTestResultCard}
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <div className="pp-box">
                    <div className="pp-line">
                      <span className="pp-key">协议</span>
                      <div className="flex">{providerProtocolLabel(selectedProvider.protocol)}</div>
                    </div>
                    <div className="pp-line">
                      <span className="pp-key">服务地址</span>
                      <div className="flex">
                        <code>{providerDisplayEndpoint(selectedProvider)}</code>
                      </div>
                    </div>
                    <div className="pp-line">
                      <span className="pp-key">凭据状态</span>
                      <div className="flex">
                        {credentialLabel(selectedProvider.credentialState)}
                        {selectedProvider.credentialState === 'unneeded'
                          ? '（本机 127.0.0.1 无密钥服务）'
                          : providerVisibleCredentialRef(selectedProvider)
                            ? ` · ${providerVisibleCredentialRef(selectedProvider)}`
                            : ''}
                      </div>
                    </div>
                    <div className="pp-line">
                      <span className="pp-key">版本</span>
                      <div className="flex">v{selectedProvider.version}</div>
                    </div>
                    <div className="pp-line">
                      <span className="pp-key">凭据说明</span>
                      <div className="flex">
                        {selectedProvider.credentialReason
                          ? selectedProvider.credentialReason
                          : '“引用已配置”仅表示后端已登记引用并校验环境变量；密钥有效性与真实连通性以「测试连接」结果为准。'}
                      </div>
                    </div>
                    {selectedTestResult ? (
                      <div className="pp-line">
                        <span className="pp-key">连接测试</span>
                        {selectedTestResultCard}
                      </div>
                    ) : null}
                  </div>
                )}

                <h3>关联模型</h3>
                <div className="pp-box">
                  {(modelsByProvider.get(selectedProvider.id) ?? []).length === 0 ? (
                    <p className="pp-empty">
                      {selectedProbeBlocked
                        ? '供应商已停用、缺少凭据或协议未支持，暂时无法探测导入。'
                        : '尚未关联模型。启用供应商后点击「探测模型」导入。'}
                    </p>
                  ) : (
                    (modelsByProvider.get(selectedProvider.id) ?? []).map((model) => {
                      const modelDemo = isDemoModel(model, selectedProvider)
                      const modelOpenCodeGo = isOpenCodeGoModelItem(model, selectedProvider)
                      return (
                        <div className="pp-line" key={model.id}>
                          <span className="avatar page-avatar-blue">
                            <Cpu size={14} />
                          </span>
                          <div className="stack flex">
                            <b>
                              {modelOpenCodeGo &&
                              !(model.name && /deepseek/i.test(model.name))
                                ? OPENCODE_GO_DISPLAY_NAME
                                : model.name}
                              {modelDemo ? ' · 演示模型' : ''}
                            </b>
                            <small>
                              {modelOpenCodeGo ? `${OPENCODE_GO_SOURCE_LABEL} · ` : ''}
                              <code>{model.code}</code> · {model.vision ? '图文' : '仅文本'} ·{' '}
                              {formatContextWindow(model.contextWindow)}
                            </small>
                          </div>
                          <small>
                            {modelDemo ? '演示模型 · ' : ''}
                            {model.enabled ? '已启用' : '已停用'}
                          </small>
                        </div>
                      )
                    })
                  )}
                </div>

              </div>

              <div className="pp-actions">
                <button
                  type="button"
                  className="btn"
                  onClick={() => void toggleProvider(selectedProvider)}
                  disabled={!!busy || (!selectedProvider.enabled && !selectedProviderSupported)}
                  title={
                    !selectedProvider.enabled && !selectedProviderSupported
                      ? '协议未支持，请先编辑改为 OpenAI 兼容（Chat Completions）或 OpenAI Responses 后再启用'
                      : undefined
                  }
                >
                  {selectedProvider.enabled ? '停用' : '启用'}
                </button>
                <span className="flex" />
                {selectedProviderOpenCodeGo ? (
                  <small className="page-inline-note">
                    OpenCode Go 为内置本机登录来源，不在此配置地址/凭据，也不可删除。
                  </small>
                ) : removingId === selectedProvider.id ? (
                  <>
                    <span className="warn">
                      确认删除「{selectedProvider.name}」？关联模型需先处理。
                    </span>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => setRemovingId(null)}
                      disabled={!!busy}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="btn page-danger"
                      onClick={() => void removeProvider(selectedProvider)}
                      disabled={!!busy}
                    >
                      {busy === `delete:${selectedProvider.id}` ? '删除中…' : '确认删除'}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn page-danger"
                    onClick={() => setRemovingId(selectedProvider.id)}
                    disabled={!!busy}
                  >
                    <Trash2 size={14} />
                    删除
                  </button>
                )}
              </div>
            </div>
          ) : catalogState === 'loading' ? (
            <LoadingLine label="加载供应商…" />
          ) : catalogState === 'error' ? null : (
            <div className="page-empty">
              <Globe size={22} />
              <b>{providers.length ? '没有匹配的供应商' : '暂无供应商'}</b>
              <span
                title="支持 OpenAI 兼容（Chat Completions）与 OpenAI Responses HTTP 供应商；OpenCode Go 为内置本机登录来源。"
              >
                {providers.length
                  ? '调整搜索词或筛选条件。'
                  : '接入 OpenAI 兼容或 Responses HTTP 供应商，保存后测试连接、探测并导入模型。'}
              </span>
              {!providers.length && catalogSettled ? (
                <button type="button" className="btn primary" onClick={startCreate}>
                  <Plus size={14} />
                  添加供应商
                </button>
              ) : null}
              {catalogSettled ? (
                <small className="page-inline-note" title="Go CLI/PATH 变更需重启应用。">
                  共 {providers.length} 个供应商、
                  {modelsKnown ? `${models.length} 个模型` : '模型数量暂不可用'}（不含 OpenCode Go）。
                </small>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function probeCapabilities(item: StudioProviderProbeItem): string {
  const caps = item.capabilities ?? {}
  const parts: string[] = []
  if (caps.vision) parts.push('图文')
  if (caps.reasoning) parts.push('推理')
  if (typeof caps.contextWindow === 'number' && caps.contextWindow > 0) {
    parts.push(`上下文 ${caps.contextWindow.toLocaleString('zh-CN')}`)
  }
  return parts.join(' · ')
}
