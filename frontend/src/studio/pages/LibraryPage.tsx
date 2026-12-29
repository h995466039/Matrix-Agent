import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type ReactNode,
} from 'react'
import {
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  CircleAlert,
  Copy,
  Download,
  FileCode2,
  FileText,
  Folder,
  FolderGit2,
  Globe,
  KeyRound,
  ListTree,
  Loader2,
  Lock,
  MessageSquare,
  Play,
  Plus,
  Plug,
  RefreshCw,
  Search,
  Pencil,
  Sparkles,
  Store,
  Tag,
  Terminal,
  Trash2,
  Upload,
  Wrench,
  X,
} from 'lucide-react'
import {
  getStudioMcpPrompt,
  listStudioMcpPrompts,
  listStudioMcpResources,
  readStudioMcpResource,
  type StudioMcpPromptGet,
  type StudioMcpPromptItem,
  type StudioMcpPromptList,
  type StudioMcpResourceList,
  type StudioMcpResourceRead,
} from '../../api'
import {
  p2Api,
  request,
  type McpCallResult,
  type McpRefreshResult,
  type McpServerInput,
  type McpServerItem,
  type McpTool,
  type SkillCandidate,
  type SkillFormInput,
  type SkillItem,
  type SkillValidateResult,
} from '../../features/studio/p2/p2Api'
import { useActiveProjection, useStudio, useStudioActions } from '../store'
import { errorText, isDraftKey, targetKeyOf } from '../types'
import { planSkillInsertion } from '../conversation/skillDraft'
import { PageDialog, Pill, PrefSwitch, formatDateTime } from './ui'
import PluginsMarketplace from './PluginsMarketplace'
import './mcp-extra.css'

type LibrarySection = 'skills' | 'mcp' | 'plugins'

const ORIGIN_LABELS: Record<string, string> = {
  builtin: '内置',
  local: '自建',
  import: '导入',
}

const ORIGIN_ORDER = ['builtin', 'local', 'import', 'other'] as const

const SKILL_FILTERS: Array<{ value: string; label: string }> = [
  { value: 'all', label: '已安装' },
  { value: 'available', label: '当前可用' },
  { value: 'project', label: '项目级' },
  { value: 'disabled', label: '已停用' },
  { value: 'discover', label: '可安装（发现）' },
]

const MCP_FILTERS: Array<{ value: string; label: string }> = [
  { value: 'all', label: '已安装' },
  { value: 'available', label: '当前可用' },
  { value: 'project', label: '项目级' },
  { value: 'disabled', label: '已停用' },
]

const MAX_SKILL_BYTES = 65536
const SKILL_DRAFT_KEY = 'matrix.studio.library.skillDraft.v1'

interface StoredSkillDraft {
  mode: 'form' | 'source'
  fileName?: string
  formKey: string
  formName: string
  formDescription: string
  formBody: string
  sourceText: string
  validation: SkillValidateResult | null
  editorError: string
  editorNotice: string
}

function readStoredSkillDraft(): StoredSkillDraft | null {
  try {
    const raw = window.localStorage.getItem(SKILL_DRAFT_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StoredSkillDraft> | null
    if (!parsed || (parsed.mode !== 'form' && parsed.mode !== 'source')) return null
    return {
      mode: parsed.mode,
      fileName: typeof parsed.fileName === 'string' ? parsed.fileName : undefined,
      formKey: typeof parsed.formKey === 'string' ? parsed.formKey : '',
      formName: typeof parsed.formName === 'string' ? parsed.formName : '',
      formDescription:
        typeof parsed.formDescription === 'string' ? parsed.formDescription : '',
      formBody: typeof parsed.formBody === 'string' ? parsed.formBody : '',
      sourceText: typeof parsed.sourceText === 'string' ? parsed.sourceText : '',
      validation:
        parsed.validation && typeof parsed.validation === 'object'
          ? (parsed.validation as SkillValidateResult)
          : null,
      editorError: typeof parsed.editorError === 'string' ? parsed.editorError : '',
      editorNotice: typeof parsed.editorNotice === 'string' ? parsed.editorNotice : '',
    }
  } catch {
    return null
  }
}

function skillOriginKey(origin: string): (typeof ORIGIN_ORDER)[number] {
  if (origin === 'builtin' || origin === 'local' || origin === 'import') return origin
  return 'other'
}

function skillGlyphAttr(key: string): string {
  if (key === 'review') return 'checks'
  if (key === 'test') return 'test'
  if (key === 'trace') return 'trace'
  if (key === 'plan') return 'list'
  return 'file'
}

function SkillGlyph({ skillKey, size = 19 }: { skillKey: string; size?: number }) {
  if (skillKey === 'review') return <CheckCircle2 size={size} />
  if (skillKey === 'test') return <Check size={size} />
  if (skillKey === 'trace') return <ListTree size={size} />
  if (skillKey === 'plan') return <FileCode2 size={size} />
  return <FileText size={size} />
}

function sourceBytes(text: string): number {
  try {
    return new TextEncoder().encode(text).length
  } catch {
    return text.length
  }
}

function yamlScalar(text: string): string {
  return /^[\s:#&*!>|%'"@`[\]{}-]|: | #/.test(text) ? JSON.stringify(text) : text
}

function manifestFromForm(key: string, name: string, description: string, body: string): string {
  return [
    '---',
    `name: ${key}`,
    `title: ${yamlScalar(name)}`,
    `description: ${yamlScalar(description)}`,
    '---',
    '',
    body,
  ].join('\n')
}

function parseManifestClient(
  source: string,
): { key: string; name: string; description: string; body: string } | null {
  const text = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim()
  const match = text.match(/^---\n([\s\S]*?)\n---(?:\n([\s\S]*))?$/)
  if (!match) return null
  const meta = new Map<string, string>()
  for (const line of (match[1] ?? '').split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue
    const entry = line.match(/^([\w-]+):\s*(.*)$/)
    if (!entry) return null
    const field = entry[1] ?? ''
    let value = (entry[2] ?? '').trim()
    if (/^".*"$/.test(value)) {
      try {
        const parsed = JSON.parse(value) as unknown
        value = typeof parsed === 'string' ? parsed : value
      } catch {
        return null
      }
    } else {
      value = value.replace(/^'(.*)'$/, '$1')
    }
    meta.set(field, value)
  }
  const key = (meta.get('name') ?? '').trim()
  if (!key) return null
  return {
    key,
    name: (meta.get('title') ?? '').trim() || key,
    description: (meta.get('description') ?? '').trim(),
    body: (match[2] ?? '').trim(),
  }
}

function parseArgs(text: string): string[] {
  const result: string[] = []
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text.trim())) !== null) {
    result.push(match[1] ?? match[2] ?? match[3] ?? '')
  }
  return result
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && !!url.hostname
  } catch {
    return false
  }
}

function serverAddress(server: McpServerItem): string {
  if (server.transport === 'http') return server.url || '未配置 URL'
  const command = server.command || ''
  const args = server.args ?? []
  return [command, ...args].filter(Boolean).join(' ') || '未配置启动命令'
}

function credentialStateLabel(state?: string | null): string {
  if (state === 'ready') return '已配置'
  if (state === 'missing') return '缺少凭据'
  if (state === 'unneeded') return '无需凭据'
  return state || '未知'
}

type McpStatusTone = 'ok' | 'warn' | 'info' | 'muted'

interface McpStatusPresentation {
  label: string
  tone: McpStatusTone
  detail: string
  connected: boolean
  freshProbe: McpRefreshResult | null
}

function presentMcpStatus(
  server: McpServerItem,
  probe: McpRefreshResult | undefined,
  mcpEnabled: boolean,
  refreshing: boolean,
): McpStatusPresentation {
  const freshProbe =
    probe && probe.connectionRevision === server.connectionRevision ? probe : null
  const checkedAt = probe?.checkedAt ? formatDateTime(probe.checkedAt) : ''
  if (!server.enabled) {
    return {
      label: '已停用',
      tone: 'muted',
      detail: '该服务器不参与当前会话工具。',
      connected: false,
      freshProbe,
    }
  }
  if (!mcpEnabled) {
    return {
      label: '仅配置 · 未接入工具',
      tone: 'warn',
      detail: '当前 mcpClient=false，仅保存服务器配置，不执行启动命令或访问 URL。',
      connected: false,
      freshProbe,
    }
  }
  if (server.available === false) {
    return {
      label: '不可用',
      tone: 'warn',
      detail: server.reason || '当前作用范围无法使用该服务器。',
      connected: false,
      freshProbe,
    }
  }
  if (server.credentialState === 'missing') {
    return {
      label: '缺少凭据',
      tone: 'warn',
      detail: '请先配置该服务器所需的凭据，再检测连接。',
      connected: false,
      freshProbe,
    }
  }
  if (refreshing) {
    if (freshProbe) {
      const last = checkedAt ? `上次检测 ${checkedAt}` : '保留上次检测结果'
      return {
        label: freshProbe.state === 'ok' ? '已连接 · 复检中' : '未接通 · 复检中',
        tone: freshProbe.state === 'ok' ? 'info' : 'warn',
        detail: `${last} · 正在重新检测连接与工具。`,
        connected: freshProbe.state === 'ok',
        freshProbe,
      }
    }
    return {
      label: '复检中',
      tone: 'info',
      detail:
        probe && checkedAt
          ? `配置已变更，正在重新检测；上次检测 ${checkedAt}。`
          : '正在检测连接与工具。',
      connected: false,
      freshProbe: null,
    }
  }
  if (!probe) {
    return {
      label: '已配置 · 待检测',
      tone: 'warn',
      detail: '尚未检测连接，点击“检测连接”获取真实状态和工具列表。',
      connected: false,
      freshProbe: null,
    }
  }
  if (!freshProbe) {
    return {
      label: '已配置 · 待复检',
      tone: 'warn',
      detail: checkedAt
        ? `服务器配置已变更，上次检测 ${checkedAt}；请重新检测连接。`
        : '服务器配置已变更，请重新检测连接。',
      connected: false,
      freshProbe: null,
    }
  }
  const checked = checkedAt ? `检测于 ${checkedAt}` : '已完成检测'
  if (freshProbe.state === 'ok') {
    return {
      label: '已连接',
      tone: 'ok',
      detail: `${checked} · ${freshProbe.tools?.length ?? 0} 个工具 · 工具修订 ${freshProbe.toolsRevision}`,
      connected: true,
      freshProbe,
    }
  }
  if (freshProbe.state === 'unavailable') {
    return {
      label: '已配置 · 未接通',
      tone: 'warn',
      detail: `${checked} · ${freshProbe.reason || '受控 MCP 客户端未接通，仅保存配置。'}`,
      connected: false,
      freshProbe,
    }
  }
  return {
    label: '连接失败',
    tone: 'warn',
    detail: `${checked}${freshProbe.reason ? ` · ${freshProbe.reason}` : ''}`,
    connected: false,
    freshProbe,
  }
}

function toolSchemaFields(tool: McpTool): string {
  const schema = tool.inputSchema
  if (!schema || typeof schema !== 'object') return ''
  const properties = (schema as { properties?: unknown }).properties
  if (!properties || typeof properties !== 'object') return ''
  return Object.keys(properties as Record<string, unknown>).join(', ')
}

function toolSignature(tool: McpTool): string {
  const fields = toolSchemaFields(tool)
  return `${tool.name}(${fields})`
}

function isCapabilityUnsupported(error: unknown): boolean {
  const value = error as { status?: number; code?: string } | null
  return value?.status === 501 || value?.code === 'CAPABILITY_UNSUPPORTED'
}

interface McpCallState {
  serverId: string
  tool: string
  argsText: string
  targetKey: string
  projectIds: string[]
  loading: boolean
  error: string
  result: McpCallResult | null
}

interface McpExtraState {
  serverId: string
  resources: StudioMcpResourceList | null
  resourcesBusy: boolean
  resourcesError: string
  resourcesUnsupported: boolean
  resourceReadBusyUri: string
  resourceReadResult: StudioMcpResourceRead | null
  resourceReadError: string
  prompts: StudioMcpPromptList | null
  promptsBusy: boolean
  promptsError: string
  promptsUnsupported: boolean
  promptForm: {
    name: string
    description: string
    arguments: StudioMcpPromptItem['arguments']
    values: Record<string, string>
  } | null
  promptBusy: boolean
  promptResult: StudioMcpPromptGet | null
  promptError: string
  promptUnsupported: boolean
}

function createMcpExtraState(serverId = ''): McpExtraState {
  return {
    serverId,
    resources: null,
    resourcesBusy: false,
    resourcesError: '',
    resourcesUnsupported: false,
    resourceReadBusyUri: '',
    resourceReadResult: null,
    resourceReadError: '',
    prompts: null,
    promptsBusy: false,
    promptsError: '',
    promptsUnsupported: false,
    promptForm: null,
    promptBusy: false,
    promptResult: null,
    promptError: '',
    promptUnsupported: false,
  }
}

export default function LibraryPage() {
  const actions = useStudioActions()
  const activeTab = useStudio((s) => s.activeTab)
  const drafts = useStudio((s) => s.drafts)
  const targets = useStudio((s) => s.targets)
  const projects = useStudio((s) => s.projects)
  const capabilities = useStudio((s) => s.capabilities)
  const projection = useActiveProjection()
  const conversationId = activeTab && !isDraftKey(activeTab) ? activeTab : null
  const skillsEnabled = capabilities?.features?.skills !== false
  const mcpEnabled = capabilities?.features?.mcpClient !== false

  const [entry] = useState(() => new URLSearchParams(window.location.hash.split('?')[1]))
  const [section, setSection] = useState<LibrarySection>(entry.get('tab') === 'mcp' ? 'mcp' : 'skills')
  const [query, setQuery] = useState(entry.get('q') ?? '')
  const [filter, setFilter] = useState('all')

  // Skills
  const [skills, setSkills] = useState<SkillItem[]>([])
  const [skillsLoading, setSkillsLoading] = useState(false)
  const [skillsError, setSkillsError] = useState('')
  const [selectedSkillId, setSelectedSkillId] = useState<string | null>(entry.get('selected'))
  const [bodies, setBodies] = useState<Record<string, string>>({})
  const [candidates, setCandidates] = useState<SkillCandidate[]>([])
  const [discoverLoading, setDiscoverLoading] = useState(false)
  const [discoverError, setDiscoverError] = useState('')
  const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(null)
  const [busy, setBusy] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<{ kind: 'skill'; id: string } | null>(null)
  const [deleteFailure, setDeleteFailure] = useState<{ skillId: string; message: string } | null>(
    null,
  )
  const [skillActionError, setSkillActionError] = useState<{
    skillId: string
    next: boolean
    message: string
  } | null>(null)
  const [focusSkillId, setFocusSkillId] = useState<string | null>(null)
  const [focusIndexAfterDelete, setFocusIndexAfterDelete] = useState(false)
  const deleteRetryRef = useRef<HTMLButtonElement>(null)
  const skillRetryRef = useRef<HTMLButtonElement>(null)
  const libraryIndexRef = useRef<HTMLDivElement>(null)

  // Skill editor (restores a previously persisted draft after closing the page)
  const [initialDraft] = useState<StoredSkillDraft | null>(readStoredSkillDraft)
  const [editor, setEditor] = useState<{ mode: 'form' | 'source'; fileName?: string } | null>(() =>
    initialDraft ? { mode: initialDraft.mode, fileName: initialDraft.fileName } : null,
  )
  const [editorOpen, setEditorOpen] = useState(() => !!initialDraft && !query && !selectedSkillId && section === 'skills')
  const [revealTick, setRevealTick] = useState(0)
  const [formKey, setFormKey] = useState(() => initialDraft?.formKey ?? '')
  const [formName, setFormName] = useState(() => initialDraft?.formName ?? '')
  const [formDescription, setFormDescription] = useState(() => initialDraft?.formDescription ?? '')
  const [formBody, setFormBody] = useState(() => initialDraft?.formBody ?? '')
  const [sourceText, setSourceText] = useState(() => initialDraft?.sourceText ?? '')
  const [validation, setValidation] = useState<SkillValidateResult | null>(
    () => initialDraft?.validation ?? null,
  )
  const [editorError, setEditorError] = useState(() => initialDraft?.editorError ?? '')
  const [editorNotice, setEditorNotice] = useState(() => initialDraft?.editorNotice ?? '')
  const fileInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    try {
      if (!editor) {
        window.localStorage.removeItem(SKILL_DRAFT_KEY)
        return
      }
      const payload: StoredSkillDraft = {
        mode: editor.mode,
        fileName: editor.fileName,
        formKey,
        formName,
        formDescription,
        formBody,
        sourceText,
        validation,
        editorError,
        editorNotice,
      }
      window.localStorage.setItem(SKILL_DRAFT_KEY, JSON.stringify(payload))
    } catch {
      // storage unavailable: draft remains in memory only
    }
  }, [editor, formKey, formName, formDescription, formBody, sourceText, validation, editorError, editorNotice])

  // MCP
  const [servers, setServers] = useState<McpServerItem[]>([])
  const [mcpLoading, setMcpLoading] = useState(false)
  const [mcpError, setMcpError] = useState('')
  const [selectedServerId, setSelectedServerId] = useState<string | null>(null)
  const [mcpBusy, setMcpBusy] = useState('')
  const [probeResults, setProbeResults] = useState<Record<string, McpRefreshResult>>({})
  const [mcpRetryModes, setMcpRetryModes] = useState<Record<string, 'probe' | 'sync'>>({})
  const [mcpEditor, setMcpEditor] = useState(false)
  const [mcpFormError, setMcpFormError] = useState('')
  const [mcpName, setMcpName] = useState('')
  const [mcpTransport, setMcpTransport] = useState<'stdio' | 'http'>('stdio')
  const [mcpCommand, setMcpCommand] = useState('')
  const [mcpArgs, setMcpArgs] = useState('')
  const [mcpUrl, setMcpUrl] = useState('')
  const [mcpCredentialRef, setMcpCredentialRef] = useState('')
  const [mcpFormEnabled, setMcpFormEnabled] = useState(true)
  const [callState, setCallState] = useState<McpCallState | null>(null)
  const [mcpExtra, setMcpExtra] = useState<McpExtraState>(() => createMcpExtraState())

  const loadSkills = useCallback(
    async (quiet = false) => {
      if (!quiet) setSkillsLoading(true)
      try {
        // The catalog and global skills are manageable without an active
        // conversation; when one is open its id scopes availability.
        const result = await p2Api.listSkills(conversationId ?? '')
        setSkills(Array.isArray(result.items) ? result.items : [])
        setSkillsError('')
      } catch (caught) {
        const message = errorText(caught)
        setSkillsError(message)
        if (!quiet) actions.showToast('加载技能失败', message, 'error')
      } finally {
        if (!quiet) setSkillsLoading(false)
      }
    },
    [conversationId, actions],
  )

  const loadMcp = useCallback(
    async (quiet = false) => {
      if (!quiet) setMcpLoading(true)
      try {
        const result = await p2Api.listMcpServers(conversationId ?? '')
        setServers(Array.isArray(result.items) ? result.items : [])
        setMcpError('')
      } catch (caught) {
        const message = errorText(caught)
        setMcpError(message)
        if (!quiet) actions.showToast('加载 MCP 服务器失败', message, 'error')
      } finally {
        if (!quiet) setMcpLoading(false)
      }
    },
    [conversationId, actions],
  )

  const loadDiscover = useCallback(async () => {
    setDiscoverLoading(true)
    setDiscoverError('')
    try {
      const result = await p2Api.discoverSkills()
      setCandidates(Array.isArray(result.items) ? result.items : [])
    } catch (caught) {
      const message = errorText(caught)
      setDiscoverError(message)
      actions.showToast('发现技能失败', message, 'error')
    } finally {
      setDiscoverLoading(false)
    }
  }, [actions])

  useEffect(() => {
    void loadSkills()
  }, [loadSkills])

  useEffect(() => {
    void loadMcp()
  }, [loadMcp])

  const projectNameOf = (projectId: string): string => {
    const project = projects.find((item) => item.id === projectId)
    return project ? `${project.name} · ${project.code}` : projectId
  }

  /* ------------------------------ derived lists ---------------------------- */

  // Resolve search deep links by ID, even if a different skill shares the key.
  const linkedSkill = !!selectedSkillId && selectedSkillId === entry.get('selected')
  const filteredSkills = useMemo(() => {
    const term = query.trim().toLowerCase()
    return skills.filter((skill) => {
      if (filter === 'available' && !(skill.enabled && skill.available !== false)) return false
      if (filter === 'project' && !skill.projectId) return false
      if (filter === 'disabled' && skill.enabled) return false
      if (!term || (linkedSkill && skill.id === selectedSkillId)) return true
      return [
        skill.name,
        skill.key,
        skill.description,
        ORIGIN_LABELS[skill.origin] ?? skill.origin,
        skill.id,
        skill.reason ?? '',
      ]
        .join(' ')
        .toLowerCase()
        .includes(term)
    })
  }, [skills, filter, query, linkedSkill, selectedSkillId])

  const selectedSkill = filteredSkills.find((skill) => skill.id === selectedSkillId) ??
    (linkedSkill ? null : filteredSkills[0] ?? null)

  useEffect(() => {
    if (!focusSkillId) return
    const target = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.skill-library .lib-entry[data-skill-id]'),
    ).find((item) => item.dataset.skillId === focusSkillId)
    if (!target) return
    target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    target.focus({ preventScroll: true })
    setFocusSkillId(null)
  }, [filteredSkills, focusSkillId])

  useEffect(() => {
    if (!focusIndexAfterDelete) return
    libraryIndexRef.current?.focus({ preventScroll: true })
    setFocusIndexAfterDelete(false)
  }, [filteredSkills.length, focusIndexAfterDelete])

  useEffect(() => {
    if (deleteFailure) deleteRetryRef.current?.focus({ preventScroll: true })
  }, [deleteFailure])

  useEffect(() => {
    if (skillActionError) skillRetryRef.current?.focus({ preventScroll: true })
  }, [skillActionError])

  useEffect(() => {
    if (!linkedSkill || !selectedSkill) return
    document.querySelector('.skill-library .lib-entry[aria-current="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [linkedSkill, selectedSkill])

  // List entries are summaries; load the persisted detail (instructions and
  // metadata) through the real GET /studio/skills/:id path before using it.
  useEffect(() => {
    const skill = selectedSkill
    if (!skill || bodies[skill.id] !== undefined) return
    let cancelled = false
    const detailQuery = conversationId
      ? `?conversationId=${encodeURIComponent(conversationId)}`
      : ''
    void request<{ item: SkillItem }>(
      `/studio/skills/${encodeURIComponent(skill.id)}${detailQuery}`,
    )
      .then((result) => {
        if (cancelled) return
        const body = result.item?.body ?? ''
        setBodies((current) =>
          current[skill.id] !== undefined ? current : { ...current, [skill.id]: body },
        )
      })
      .catch(() => {
        // Detail load is best-effort; the original summary remains visible.
      })
    return () => {
      cancelled = true
    }
  }, [bodies, conversationId, selectedSkill])

  const filteredCandidates = useMemo(() => {
    const term = query.trim().toLowerCase()
    if (!term) return candidates
    return candidates.filter((candidate) =>
      [candidate.name, candidate.key, candidate.description, candidate.candidateId]
        .join(' ')
        .toLowerCase()
        .includes(term),
    )
  }, [candidates, query])

  const selectedCandidate = useMemo(
    () =>
      filteredCandidates.find((item) => item.candidateId === selectedCandidateId) ??
      filteredCandidates[0] ??
      null,
    [filteredCandidates, selectedCandidateId],
  )

  const filteredServers = useMemo(() => {
    const term = query.trim().toLowerCase()
    return servers.filter((server) => {
      if (filter === 'available' && !(server.enabled && server.available !== false)) return false
      if (filter === 'project' && !server.projectId) return false
      if (filter === 'disabled' && server.enabled) return false
      if (!term) return true
      return [
        server.name,
        server.transport,
        serverAddress(server),
        server.reason ?? '',
        server.id,
        ...(server.tools ?? []).flatMap((tool) => [tool.name, tool.description ?? '']),
      ]
        .join(' ')
        .toLowerCase()
        .includes(term)
    })
  }, [servers, filter, query])

  const selectedServer = useMemo(
    () =>
      filteredServers.find((server) => server.id === selectedServerId) ??
      filteredServers[0] ??
      null,
    [filteredServers, selectedServerId],
  )

  // Resource/prompt previews belong to one server identity; reset when the
  // selection or the connection identity changes (never show another server's data).
  useEffect(() => {
    setMcpExtra(createMcpExtraState(selectedServer?.id ?? ''))
  }, [selectedServer?.id, selectedServer?.connectionRevision])

  /* ------------------------------ navigation ------------------------------- */

  const clearSkillFeedback = () => {
    setDeleteFailure(null)
    setSkillActionError(null)
  }

  const switchSection = (next: LibrarySection) => {
    if (next === section) return
    setSection(next)
    if (linkedSkill) setSelectedSkillId(null)
    setQuery('')
    setFilter('all')
    setEditorOpen(false)
    setValidation(null)
    setEditorError('')
    setEditorNotice('')
    setMcpEditor(false)
    setMcpFormError('')
    setCallState(null)
    setDeleteTarget(null)
    clearSkillFeedback()
    // Keep the skill/MCP lists fresh after plugin marketplace installs, toggles
    // or uninstalls changed rows in the shared tables.
    if (next === 'skills') void loadSkills(true)
    if (next === 'mcp') void loadMcp(true)
  }

  const changeFilter = (next: string) => {
    if (linkedSkill) setSelectedSkillId(null)
    setFilter(next)
    setEditorOpen(false)
    setValidation(null)
    setEditorError('')
    setEditorNotice('')
    setDeleteTarget(null)
    clearSkillFeedback()
    if (section === 'skills' && next === 'discover' && skillsEnabled) void loadDiscover()
  }

  const refreshCurrent = () => {
    setRevealTick((tick) => tick + 1)
    clearSkillFeedback()
    if (section === 'plugins') return
    if (section === 'skills') {
      if (filter === 'discover') void loadDiscover()
      else void loadSkills(true)
    } else {
      void loadMcp(true)
    }
  }

  /* ------------------------------ skill actions ---------------------------- */

  async function copySkillCommand(key: string) {
    const command = `/${key}`
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable')
      await navigator.clipboard.writeText(command)
      actions.showToast('已复制命令', command, 'ok')
    } catch {
      actions.showToast('复制失败', `请手动输入 ${command}`, 'warn')
    }
  }

  function useSkillInConversation(skill: SkillItem, template?: string | null) {
    if (!skill.enabled) {
      actions.showToast('技能已停用', skill.reason || '请先在技能库中启用该技能。', 'warn')
      return
    }
    if (skill.available === false) {
      actions.showToast(
        '当前不可用',
        skill.reason || '当前会话无法使用该技能。',
        'warn',
      )
      return
    }
    const createdDraft = !activeTab
    const key = activeTab ?? actions.newDraft()
    const currentDraft = drafts[key]
    const currentBody = currentDraft?.body ?? ''
    const planned = planSkillInsertion({
      body: currentBody,
      skill,
      template,
      existingBindings: currentDraft?.skillBindings ?? [],
    })
    if (!planned.ok) {
      actions.showToast('无法使用技能', planned.message, 'warn')
      return
    }
    actions.updateDraft(key, { body: planned.body, skillBindings: planned.skillBindings })
    actions.closePage()
    actions.showToast(
      createdDraft ? '已加入新会话草稿' : '已填入会话草稿',
      currentBody
        ? `/${skill.key} v${skill.version} 已附加到现有草稿末尾并记录绑定，未发送`
        : `/${skill.key} v${skill.version} 已填入输入框并记录绑定，未发送`,
      'ok',
    )
  }

  async function toggleSkill(skill: SkillItem, next: boolean) {
    if (busy) return
    setBusy(`toggle:${skill.id}`)
    setSkillActionError(null)
    try {
      await p2Api.patchSkill(skill.id, { expectedVersion: skill.version, enabled: next })
      setSkills((current) =>
        current.map((item) =>
          item.id === skill.id
            ? { ...item, enabled: next, version: item.version + 1 }
            : item,
        ),
      )
      setSkillActionError(null)
      actions.showToast(next ? '技能已启用' : '技能已停用', skill.name, 'ok')
      await loadSkills(true)
    } catch (caught) {
      const message = errorText(caught)
      setSkillActionError({ skillId: skill.id, next, message })
      void loadSkills(true)
    } finally {
      setBusy('')
    }
  }

  async function confirmDeleteSkill(skill: SkillItem) {
    if (busy) return
    const index = filteredSkills.findIndex((item) => item.id === skill.id)
    const neighbor =
      index >= 0 ? filteredSkills[index + 1] ?? filteredSkills[index - 1] ?? null : null
    setBusy(`delete:${skill.id}`)
    setDeleteFailure(null)
    try {
      await p2Api.deleteSkill(skill.id, skill.version)
      setDeleteTarget(null)
      setDeleteFailure(null)
      if (selectedSkillId === skill.id) setSelectedSkillId(neighbor?.id ?? null)
      if (neighbor) setFocusSkillId(neighbor.id)
      else setFocusIndexAfterDelete(true)
      actions.showToast('技能已删除', skill.name, 'ok')
      await loadSkills(true)
    } catch (caught) {
      setDeleteFailure({ skillId: skill.id, message: errorText(caught) })
      void loadSkills(true)
    } finally {
      setBusy('')
    }
  }

  async function installCandidate(candidate: SkillCandidate) {
    if (busy) return
    setBusy(`install:${candidate.candidateId}`)
    try {
      const result = await p2Api.installSkill(candidate.candidateId, candidate.digest)
      actions.showToast('技能已安装', `${result.item.name} · /${result.item.key}`, 'ok')
      if (result.item.body) {
        const body = result.item.body
        setBodies((current) => ({ ...current, [result.item.id]: body }))
      }
      setCandidates((current) =>
        current.filter((item) => item.candidateId !== candidate.candidateId),
      )
      setSelectedSkillId(result.item.id)
      setFilter('all')
      setRevealTick((tick) => tick + 1)
      await loadSkills(true)
    } catch (caught) {
      const message = errorText(caught)
      actions.showToast('安装失败', message, 'error')
      if ((caught as { status?: number }).status === 409) void loadDiscover()
    } finally {
      setBusy('')
    }
  }

  /* ------------------------------ skill editor ----------------------------- */

  const openSkillEditor = (mode: 'form' | 'source') => {
    setEditor({ mode })
    setEditorOpen(true)
    setFormKey('')
    setFormName('')
    setFormDescription('')
    setFormBody('')
    setSourceText('')
    setValidation(null)
    setEditorError('')
    setEditorNotice('')
    setDeleteTarget(null)
  }

  const closeSkillEditor = () => {
    setEditor(null)
    setEditorOpen(false)
    setValidation(null)
    setEditorError('')
    setEditorNotice('')
  }

  const switchEditorMode = () => {
    if (!editor) return
    setValidation(null)
    setEditorError('')
    setEditorNotice('')
    if (editor.mode === 'form') {
      const hasForm =
        formKey.trim() || formName.trim() || formDescription.trim() || formBody.trim()
      if (hasForm) {
        setSourceText(
          manifestFromForm(
            formKey.trim(),
            formName.trim(),
            formDescription.trim(),
            formBody.trim(),
          ),
        )
      }
      setEditor({ mode: 'source', fileName: editor.fileName })
    } else {
      const parsed = parseManifestClient(sourceText)
      if (parsed) {
        setFormKey(parsed.key)
        setFormName(parsed.name)
        setFormDescription(parsed.description)
        setFormBody(parsed.body)
      }
      setEditor({ mode: 'form' })
    }
  }

  async function onSkillFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (!/\.(md|markdown)$/i.test(file.name)) {
      setEditorError('请选择 .md 或 .markdown 文件。')
      return
    }
    if (file.size > MAX_SKILL_BYTES) {
      setEditorError('文件超过 64 KiB 上限，请精简内容后再导入。')
      return
    }
    try {
      const text = await file.text()
      if (sourceBytes(text) > MAX_SKILL_BYTES) {
        setEditorError('文件内容超过 64 KiB 上限，请精简内容后再导入。')
        return
      }
      setSourceText(text)
      setEditor((current) =>
        current
          ? { ...current, fileName: file.name }
          : { mode: 'source', fileName: file.name },
      )
      setValidation(null)
      setEditorError('')
      setEditorNotice(`已读取 ${file.name}（${file.size} 字节），请校验后创建。`)
    } catch {
      setEditorError('无法读取文件，请直接粘贴 skill 源码。')
    }
  }

  async function validateSkillInput(): Promise<SkillValidateResult | null> {
    setEditorError('')
    setEditorNotice('')
    let source = ''
    let fileName: string | undefined
    if (editor?.mode === 'form') {
      const key = formKey.trim()
      const name = formName.trim()
      const description = formDescription.trim()
      const body = formBody.trim()
      if (!key || !name || !description || !body) {
        setEditorError('请填写命令名、技能名称、描述和执行指令。')
        setValidation(null)
        return null
      }
      source = manifestFromForm(key, name, description, body)
    } else {
      source = sourceText
      fileName = editor?.fileName
      if (!source.trim()) {
        setEditorError('请粘贴 SKILL.md 源码或选择 .md 文件。')
        setValidation(null)
        return null
      }
    }
    if (sourceBytes(source) > MAX_SKILL_BYTES) {
      setEditorError('SKILL.md 内容超过 64 KiB 上限。')
      setValidation(null)
      return null
    }
    try {
      const result = await p2Api.validateSkill(source, fileName)
      setValidation(result)
      if (!result.valid) {
        setEditorError('校验未通过，请检查内容后重试。')
        return null
      }
      return result
    } catch (caught) {
      const message = errorText(caught)
      setValidation(null)
      setEditorError(message)
      return null
    }
  }

  async function handleValidateClick() {
    if (busy) return
    setBusy('skill-validate')
    try {
      const result = await validateSkillInput()
      if (result) {
        const key = result.parsed?.key ? `/${result.parsed.key}` : ''
        const name = result.parsed?.name ? ` · ${result.parsed.name}` : ''
        actions.showToast('校验通过', `${key}${name}`.trim() || 'SKILL.md 格式正确', 'ok')
      } else {
        actions.showToast('校验未通过', '请按提示修正后再创建技能。', 'warn')
      }
    } finally {
      setBusy('')
    }
  }

  async function submitSkillEditor(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setBusy('skill-create')
    try {
      const result = await validateSkillInput()
      if (!result) {
        actions.showToast('校验未通过', '请先修正错误再创建技能。', 'warn')
        return
      }
      const parsed = result.parsed
      const fallback =
        editor?.mode === 'form'
          ? {
              key: formKey,
              name: formName,
              description: formDescription,
              body: formBody,
            }
          : { key: '', name: '', description: '', body: '' }
      const key = (parsed?.key ?? fallback.key).trim()
      const name = (parsed?.name ?? fallback.name).trim()
      const description = (parsed?.description ?? fallback.description).trim()
      const body = (parsed?.body ?? fallback.body).trim()
      if (!key || !name || !description || !body) {
        setEditorError('校验结果缺少命令名、技能名称、描述或正文，请检查 SKILL.md。')
        return
      }
      const input: SkillFormInput =
        editor?.mode === 'source'
          ? ({
              source: sourceText,
              ...(editor.fileName ? { fileName: editor.fileName } : {}),
              enabled: true,
            } as unknown as SkillFormInput)
          : { key, name, description, body, enabled: true }
      const created = await p2Api.createSkill(input)
      actions.showToast(
        '技能已创建',
        `${created.item.name} · /${created.item.key} · ${ORIGIN_LABELS[created.item.origin] ?? created.item.origin}`,
        'ok',
      )
      if (created.item.body) {
        const createdBody = created.item.body
        setBodies((current) => ({ ...current, [created.item.id]: createdBody }))
      }
      setSelectedSkillId(created.item.id)
      setEditor(null)
      setEditorOpen(false)
      setValidation(null)
      setEditorError('')
      setEditorNotice('')
      setFilter('all')
      setRevealTick((tick) => tick + 1)
      await loadSkills(true)
    } catch (caught) {
      const message = errorText(caught)
      setEditorError(message)
      actions.showToast('创建失败', message, 'error')
    } finally {
      setBusy('')
    }
  }

  /* ------------------------------- MCP actions ----------------------------- */

  const openMcpCreate = () => {
    setMcpEditor(true)
    setMcpFormError('')
    setMcpName('')
    setMcpTransport('stdio')
    setMcpCommand('')
    setMcpArgs('')
    setMcpUrl('')
    setMcpCredentialRef('')
    setMcpFormEnabled(true)
    setCallState(null)
  }

  async function submitMcpServer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (mcpBusy) return
    const name = mcpName.trim()
    if (!name || name.length > 64) {
      setMcpFormError('请填写 1 到 64 个字符的服务器名称。')
      return
    }
    let payload: McpServerInput
    if (mcpTransport === 'http') {
      const url = mcpUrl.trim()
      if (!isHttpUrl(url)) {
        setMcpFormError('请填写完整的 HTTP(S) 地址，例如 https://docs.example.com/mcp。')
        return
      }
      payload = {
        name,
        transport: 'http',
        url,
        ...(mcpCredentialRef.trim() ? { credentialRef: mcpCredentialRef.trim() } : {}),
        enabled: mcpFormEnabled,
      }
    } else {
      const command = mcpCommand.trim()
      if (!command) {
        setMcpFormError('请填写启动命令，例如 node。')
        return
      }
      payload = {
        name,
        transport: 'stdio',
        command,
        args: parseArgs(mcpArgs),
        ...(mcpCredentialRef.trim() ? { credentialRef: mcpCredentialRef.trim() } : {}),
        enabled: mcpFormEnabled,
      }
    }
    setMcpBusy('create')
    setMcpFormError('')
    try {
      const result = await p2Api.createMcpServer(payload)
      actions.showToast(
        'MCP 服务器配置已保存',
        `${result.item.name} · ${result.item.transport} · ${
          mcpEnabled ? '尚未接通' : '仅保存配置，未接入会话工具'
        }`,
        'ok',
      )
      setMcpEditor(false)
      setSelectedServerId(result.item.id)
      await loadMcp(true)
    } catch (caught) {
      const message = errorText(caught)
      setMcpFormError(message)
      actions.showToast('添加失败', message, 'error')
    } finally {
      setMcpBusy('')
    }
  }

  async function toggleServer(server: McpServerItem, next: boolean) {
    if (mcpBusy) return
    setMcpBusy(`toggle:${server.id}`)
    try {
      await p2Api.patchMcpServer(server.id, { expectedVersion: server.version, enabled: next })
      setProbeResults((current) => {
        const updated = { ...current }
        delete updated[server.id]
        return updated
      })
      actions.showToast(next ? 'MCP 服务器已启用' : 'MCP 服务器已停用', server.name, 'ok')
      await loadMcp(true)
    } catch (caught) {
      actions.showToast('操作失败', errorText(caught), 'error')
      void loadMcp(true)
    } finally {
      setMcpBusy('')
    }
  }

  async function toggleTool(server: McpServerItem, toolName: string, next: boolean) {
    if (mcpBusy) return
    if (!mcpEnabled) {
      actions.showToast(
        'MCP 客户端未接入',
        '当前 mcpClient=false：仅保存配置，未接入会话工具，工具授权已禁用。',
        'warn',
      )
      return
    }
    const currentAllowed = (server.tools ?? [])
      .filter((tool) => tool.allowed)
      .map((tool) => tool.name)
    const nextAllowed = next
      ? Array.from(new Set([...currentAllowed, toolName]))
      : currentAllowed.filter((name) => name !== toolName)
    setMcpBusy(`tool:${server.id}:${toolName}`)
    try {
      await p2Api.patchMcpServer(server.id, {
        expectedVersion: server.version,
        toolsRevision: server.toolsRevision,
        allowed: nextAllowed,
      })
      actions.showToast(
        next ? '工具已授权' : '工具已撤权',
        `${server.name} · ${toolName}`,
        'ok',
      )
      if (!next && callState && callState.serverId === server.id && callState.tool === toolName) {
        setCallState(null)
      }
      await loadMcp(true)
    } catch (caught) {
      const message = errorText(caught)
      actions.showToast('更新授权失败', message, 'error')
      if ((caught as { status?: number }).status === 409) void loadMcp(true)
    } finally {
      setMcpBusy('')
    }
  }

  async function refreshMcp(server: McpServerItem, mode: 'probe' | 'sync') {
    if (mcpBusy) return
    if (!mcpEnabled) {
      actions.showToast(
        'MCP 客户端未接入',
        '当前 mcpClient=false：仅保存配置，未接入会话工具，检测与同步已禁用。',
        'warn',
      )
      return
    }
    setMcpBusy(`${mode}:${server.id}`)
    setMcpRetryModes((current) => ({ ...current, [server.id]: mode }))
    try {
      const result =
        mode === 'probe'
          ? await p2Api.probeMcpServer(server.id, server.version)
          : await p2Api.syncMcpServer(server.id, server.version)
      setProbeResults((current) => ({ ...current, [server.id]: result }))
      const ok = result.state === 'ok'
      if (ok) {
        actions.showToast(
          mode === 'probe' ? '连接检测完成' : '工具同步完成',
          `连接正常 · ${result.tools?.length ?? 0} 个工具 · 工具修订 ${result.toolsRevision}`,
          'ok',
        )
      }
      await loadMcp(true)
    } catch (caught) {
      const message = errorText(caught)
      if (isCapabilityUnsupported(caught)) {
        setProbeResults((current) => ({
          ...current,
          [server.id]: {
            state: 'unavailable',
            checkedAt: new Date().toISOString(),
            reason: '受控 MCP 客户端未接通（仅保存配置）',
            connectionRevision: server.connectionRevision,
            toolsRevision: server.toolsRevision,
            tools: [],
          },
        }))
        return
      }
      setProbeResults((current) => ({
        ...current,
        [server.id]: {
          state: 'failed',
          checkedAt: new Date().toISOString(),
          reason: message,
          connectionRevision: server.connectionRevision,
          toolsRevision: server.toolsRevision,
          tools: server.tools,
        },
      }))
      if ((caught as { status?: number }).status === 409) void loadMcp(true)
    } finally {
      setMcpBusy('')
    }
  }

  const openCall = (server: McpServerItem, tool: McpTool) => {
    if (!mcpEnabled) {
      actions.showToast('MCP 客户端未接入', '仅保存配置，未接入会话工具，调用已禁用。', 'warn')
      return
    }
    const preferred = targets.find((target) => target.kind === 'agent') ?? targets[0]
    const memberProjectIds = Array.from(
      new Set((projection?.members ?? []).map((member) => member.projectId)),
    )
    setCallState({
      serverId: server.id,
      tool: tool.name,
      argsText: '{}',
      targetKey: preferred ? targetKeyOf(preferred) : '',
      projectIds: memberProjectIds,
      loading: false,
      error: '',
      result: null,
    })
  }

  async function submitCall(server: McpServerItem) {
    if (!callState || !conversationId || callState.loading) return
    if (!mcpEnabled) {
      setCallState((current) =>
        current
          ? {
              ...current,
              loading: false,
              error: '当前 mcpClient=false：仅保存配置，未接入会话工具，工具调用已禁用。',
              result: null,
            }
          : current,
      )
      actions.showToast('MCP 客户端未接入', '仅保存配置，未接入会话工具，未执行工具调用。', 'warn')
      return
    }
    let parsedArgs: unknown
    try {
      parsedArgs = JSON.parse(callState.argsText.trim() || '{}')
    } catch (caught) {
      setCallState((current) =>
        current
          ? {
              ...current,
              error: `参数 JSON 解析失败：${caught instanceof Error ? caught.message : String(caught)}`,
            }
          : current,
      )
      return
    }
    if (!parsedArgs || typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) {
      setCallState((current) =>
        current ? { ...current, error: '参数必须是 JSON 对象，例如 {"query":"订单"}。' } : current,
      )
      return
    }
    const target = targets.find((item) => targetKeyOf(item) === callState.targetKey)
    if (!target) {
      setCallState((current) => (current ? { ...current, error: '请选择调用目标。' } : current))
      return
    }
    const toolName = callState.tool
    const projectIds = callState.projectIds
    const probe = probeResults[server.id]
    const callReady =
      !!probe &&
      probe.state === 'ok' &&
      probe.connectionRevision === server.connectionRevision
    if (!callReady) {
      setCallState((current) =>
        current
          ? {
              ...current,
              loading: false,
              error:
                '受控 MCP 客户端未接通：当前仅保存服务器配置，不会执行工具调用。',
              result: null,
            }
          : current,
      )
      actions.showToast('MCP 客户端未接通', '仅保存配置，未执行工具调用。', 'warn')
      return
    }
    setCallState((current) => (current ? { ...current, loading: true, error: '', result: null } : current))
    try {
      const created = await p2Api.createMcpCall(conversationId, {
        serverId: server.id,
        expectedVersion: server.version,
        toolsRevision: server.toolsRevision,
        tool: toolName,
        arguments: parsedArgs as Record<string, unknown>,
        target: { kind: target.kind, id: target.id, version: target.version },
        projectIds,
      })
      const detail = await p2Api
        .getMcpCall(conversationId, created.callId)
        .catch(() => null)
      setCallState((current) =>
        current && current.serverId === server.id && current.tool === toolName
          ? {
              ...current,
              loading: false,
              result: detail ?? { callId: created.callId, state: created.state },
            }
          : current,
      )
      actions.showToast('已提交工具调用', `${created.callId} · ${created.state}`, 'ok')
    } catch (caught) {
      const message = isCapabilityUnsupported(caught)
        ? '受控 MCP 客户端未接通：当前仅保存服务器配置，未执行工具调用。'
        : errorText(caught)
      setCallState((current) =>
        current ? { ...current, loading: false, error: message } : current,
      )
      actions.showToast('调用失败', message, 'error')
    }
  }

  async function refreshCallResult() {
    if (!callState?.result || !conversationId || callState.loading) return
    const callId = callState.result.callId
    setCallState((current) => (current ? { ...current, loading: true, error: '' } : current))
    try {
      const detail = await p2Api.getMcpCall(conversationId, callId)
      setCallState((current) =>
        current ? { ...current, loading: false, result: detail } : current,
      )
    } catch (caught) {
      setCallState((current) =>
        current ? { ...current, loading: false, error: errorText(caught) } : current,
      )
    }
  }

  /* ------------------------ MCP resources & prompts ----------------------- */

  async function loadMcpResources(server: McpServerItem) {
    if (!mcpEnabled) {
      actions.showToast(
        'MCP 客户端未接入',
        '当前 mcpClient=false：仅保存配置，未接入会话工具，资源读取已禁用。',
        'warn',
      )
      return
    }
    if (mcpExtra.serverId === server.id && mcpExtra.resourcesBusy) return
    const serverId = server.id
    setMcpExtra((current) => ({
      ...(current.serverId === serverId ? current : createMcpExtraState(serverId)),
      serverId,
      resourcesBusy: true,
      resourcesError: '',
      resourcesUnsupported: false,
      resourceReadError: '',
      resourceReadBusyUri: '',
      resourceReadResult: null,
    }))
    try {
      const data = await listStudioMcpResources(server.id, server.version)
      setMcpExtra((current) =>
        current.serverId === serverId
          ? {
              ...current,
              resourcesBusy: false,
              resources: data,
              resourcesError: '',
              resourcesUnsupported: false,
            }
          : current,
      )
    } catch (caught) {
      const message = errorText(caught)
      const unsupported = isCapabilityUnsupported(caught)
      setMcpExtra((current) =>
        current.serverId === serverId
          ? {
              ...current,
              resourcesBusy: false,
              resources: null,
              resourcesError: message,
              resourcesUnsupported: unsupported,
            }
          : current,
      )
      actions.showToast(
        unsupported ? '服务器不支持资源' : '加载资源失败',
        message,
        unsupported ? 'warn' : 'error',
      )
      if ((caught as { status?: number }).status === 409) void loadMcp(true)
    }
  }

  async function readMcpResourceFor(server: McpServerItem, uri: string) {
    if (!mcpEnabled) {
      actions.showToast(
        'MCP 客户端未接入',
        '当前 mcpClient=false：仅保存配置，未接入会话工具，资源读取已禁用。',
        'warn',
      )
      return
    }
    const serverId = server.id
    if (mcpExtra.serverId === serverId && mcpExtra.resourceReadBusyUri) return
    setMcpExtra((current) =>
      current.serverId === serverId
        ? { ...current, resourceReadBusyUri: uri, resourceReadError: '', resourceReadResult: null }
        : {
            ...createMcpExtraState(serverId),
            resourceReadBusyUri: uri,
          },
    )
    try {
      const data = await readStudioMcpResource(server.id, server.version, uri)
      setMcpExtra((current) =>
        current.serverId === serverId
          ? {
              ...current,
              resourceReadBusyUri: '',
              resourceReadResult: data,
              resourceReadError: '',
            }
          : current,
      )
    } catch (caught) {
      const message = errorText(caught)
      setMcpExtra((current) =>
        current.serverId === serverId
          ? {
              ...current,
              resourceReadBusyUri: '',
              resourceReadResult: null,
              resourceReadError: message,
            }
          : current,
      )
      actions.showToast('读取资源失败', message, 'error')
      if ((caught as { status?: number }).status === 409) void loadMcp(true)
    }
  }

  async function loadMcpPrompts(server: McpServerItem) {
    if (!mcpEnabled) {
      actions.showToast(
        'MCP 客户端未接入',
        '当前 mcpClient=false：仅保存配置，未接入会话工具，提示词读取已禁用。',
        'warn',
      )
      return
    }
    if (mcpExtra.serverId === server.id && mcpExtra.promptsBusy) return
    const serverId = server.id
    setMcpExtra((current) => ({
      ...(current.serverId === serverId ? current : createMcpExtraState(serverId)),
      serverId,
      promptsBusy: true,
      promptsError: '',
      promptsUnsupported: false,
      promptForm: null,
      promptResult: null,
      promptError: '',
      promptUnsupported: false,
    }))
    try {
      const data = await listStudioMcpPrompts(server.id, server.version)
      setMcpExtra((current) =>
        current.serverId === serverId
          ? {
              ...current,
              promptsBusy: false,
              prompts: data,
              promptsError: '',
              promptsUnsupported: false,
            }
          : current,
      )
    } catch (caught) {
      const message = errorText(caught)
      const unsupported = isCapabilityUnsupported(caught)
      setMcpExtra((current) =>
        current.serverId === serverId
          ? {
              ...current,
              promptsBusy: false,
              prompts: null,
              promptsError: message,
              promptsUnsupported: unsupported,
            }
          : current,
      )
      actions.showToast(
        unsupported ? '服务器不支持提示词' : '加载提示词失败',
        message,
        unsupported ? 'warn' : 'error',
      )
      if ((caught as { status?: number }).status === 409) void loadMcp(true)
    }
  }

  async function fetchMcpPrompt(
    server: McpServerItem,
    explicitForm?: McpExtraState['promptForm'],
  ) {
    if (!mcpEnabled) {
      actions.showToast(
        'MCP 客户端未接入',
        '当前 mcpClient=false：仅保存配置，未接入会话工具，提示词读取已禁用。',
        'warn',
      )
      return
    }
    const form = explicitForm ?? (mcpExtra.serverId === server.id ? mcpExtra.promptForm : null)
    if (!form) return
    const serverId = server.id
    if (mcpExtra.serverId === serverId && mcpExtra.promptBusy) return
    const missing = form.arguments.filter(
      (arg) => arg.required && !(form.values[arg.name] ?? '').trim(),
    )
    if (missing.length > 0) {
      setMcpExtra((current) =>
        current.serverId === serverId
          ? {
              ...current,
              promptError: `请填写必填参数：${missing.map((arg) => arg.name).join(', ')}`,
              promptUnsupported: false,
              promptResult: null,
            }
          : current,
      )
      return
    }
    const promptArguments = Object.fromEntries(
      Object.entries(form.values)
        .map(([key, value]) => [key, value.trim()] as const)
        .filter(([, value]) => value.length > 0),
    )
    setMcpExtra((current) =>
      current.serverId === serverId
        ? {
            ...current,
            promptBusy: true,
            promptError: '',
            promptUnsupported: false,
            promptResult: null,
          }
        : current,
    )
    try {
      const data = await getStudioMcpPrompt(
        server.id,
        server.version,
        form.name,
        promptArguments,
      )
      setMcpExtra((current) =>
        current.serverId === serverId
          ? { ...current, promptBusy: false, promptResult: data, promptError: '' }
          : current,
      )
    } catch (caught) {
      const message = errorText(caught)
      const unsupported = isCapabilityUnsupported(caught)
      setMcpExtra((current) =>
        current.serverId === serverId
          ? {
              ...current,
              promptBusy: false,
              promptResult: null,
              promptError: message,
              promptUnsupported: unsupported,
            }
          : current,
      )
      actions.showToast(
        unsupported ? '服务器不支持提示词' : '获取提示词失败',
        message,
        unsupported ? 'warn' : 'error',
      )
      if ((caught as { status?: number }).status === 409) void loadMcp(true)
    }
  }

  function selectMcpPrompt(server: McpServerItem, prompt: StudioMcpPromptItem) {
    if (!mcpEnabled) {
      actions.showToast(
        'MCP 客户端未接入',
        '当前 mcpClient=false：仅保存配置，未接入会话工具，提示词读取已禁用。',
        'warn',
      )
      return
    }
    const serverId = server.id
    const form: NonNullable<McpExtraState['promptForm']> = {
      name: prompt.name,
      description: prompt.description,
      arguments: prompt.arguments,
      values: Object.fromEntries(prompt.arguments.map((arg) => [arg.name, ''])),
    }
    setMcpExtra((current) =>
      current.serverId === serverId
        ? {
            ...current,
            promptForm: form,
            promptResult: null,
            promptError: '',
            promptUnsupported: false,
          }
        : {
            ...createMcpExtraState(serverId),
            promptForm: form,
          },
    )
    if (prompt.arguments.length === 0) void fetchMcpPrompt(server, form)
  }

  /* -------------------------------- rendering ------------------------------ */

  const filteredIndexBusy =
    section === 'skills'
      ? filter === 'discover'
        ? discoverLoading
        : skillsLoading
      : mcpLoading

  const refreshTitle =
    section === 'skills'
      ? filter === 'discover'
        ? '刷新发现 · 批准目录'
        : '刷新技能'
      : '刷新配置'

  const renderIndex = (): ReactNode => {
    if (section === 'plugins') return null
    if (section === 'skills') {
      if (!skillsEnabled) {
        return (
          <div className="lib-empty">
            <Lock size={18} />
            当前后端未开启 Skills 能力
          </div>
        )
      }
      if (filter === 'discover') {
        if (discoverLoading) {
          return (
            <div className="lib-empty">
              <Loader2 className="page-spin" size={16} />
              正在从批准目录发现可安装技能…
            </div>
          )
        }
        if (discoverError) {
          return <div className="lib-empty">发现失败：{discoverError}</div>
        }
        if (filteredCandidates.length === 0) {
          return <div className="lib-empty">没有待安装的技能</div>
        }
        return (
          <>
            <h3>批准目录可安装 · {filteredCandidates.length}</h3>
            {filteredCandidates.map((candidate) => {
              const current =
                !(editor && editorOpen) && selectedCandidate?.candidateId === candidate.candidateId
              return (
                <button
                  type="button"
                  key={candidate.candidateId}
                  className="lib-entry"
                  aria-current={current ? 'true' : undefined}
                  title={`${candidate.name} · /${candidate.key}`}
                  onClick={() => {
                    setSelectedCandidateId(candidate.candidateId)
                    setEditorOpen(false)
                    setValidation(null)
                    setEditorError('')
                    setEditorNotice('')
                    setDeleteTarget(null)
                    clearSkillFeedback()
                  }}
                >
                  <span className="lib-glyph" data-icon="list">
                    <Download size={19} />
                  </span>
                  <span className="stack flex">
                    <b className="ellipsis">{candidate.name}</b>
                    <small className="ellipsis">/{candidate.key} · 可安装</small>
                  </span>
                  <small className="ok">发现</small>
                </button>
              )
            })}
          </>
        )
      }
      if (skillsLoading && skills.length === 0) {
        return (
          <div className="lib-empty">
            <Loader2 className="page-spin" size={16} />
            加载技能…
          </div>
        )
      }
      if (filteredSkills.length === 0) {
        return (
          <div className="lib-empty">
            {skillsError ? `加载失败：${skillsError}` : query ? '没有匹配的技能' : '暂无技能'}
          </div>
        )
      }
      return (
        <>
          {ORIGIN_ORDER.map((origin) => {
            const items = filteredSkills.filter(
              (skill) => skillOriginKey(skill.origin) === origin,
            )
            if (items.length === 0) return null
            return (
              <div key={origin} style={{ display: 'contents' }}>
                <h3>
                  {ORIGIN_LABELS[origin] ?? '其他'} · {items.length}
                </h3>
                {items.map((skill) => {
                  const current = !(editor && editorOpen) && selectedSkill?.id === skill.id
                  return (
                    <button
                      type="button"
                      key={skill.id}
                      className="lib-entry"
                      data-skill-id={skill.id}
                      aria-current={current ? 'true' : undefined}
                      title={`${skill.name} · /${skill.key} · v${skill.version}`}
                      onClick={() => {
                        setSelectedSkillId(skill.id)
                        setEditorOpen(false)
                        setValidation(null)
                        setEditorError('')
                        setEditorNotice('')
                        setDeleteTarget(null)
                        clearSkillFeedback()
                      }}
                    >
                      <span className="lib-glyph" data-icon={skillGlyphAttr(skill.key)}>
                        <SkillGlyph skillKey={skill.key} />
                      </span>
                      <span className="stack flex">
                        <b className="ellipsis">{skill.name}</b>
                        <small className="ellipsis">
                          /{skill.key} · v{skill.version}
                        </small>
                      </span>
                      {!skill.enabled ? (
                        <small>已停用</small>
                      ) : skill.available === false ? (
                        <small className="warn" title={skill.reason ?? ''}>
                          不可用
                        </small>
                      ) : (
                        <small className="ok">可用</small>
                      )}
                    </button>
                  )
                })}
              </div>
            )
          })}
        </>
      )
    }

    if (mcpLoading && servers.length === 0) {
      return (
        <div className="lib-empty">
          <Loader2 className="page-spin" size={16} />
          加载 MCP 服务器配置…
        </div>
      )
    }
    if (filteredServers.length === 0) {
      return (
        <div className="lib-empty">
          {mcpError ? `加载失败：${mcpError}` : query ? '没有匹配的服务器' : '暂无 MCP 服务器'}
        </div>
      )
    }
    return (
      <>
        {!mcpEnabled ? (
          <p className="cat-notice warn" role="status">
            当前 mcpClient=false：仅保存配置，未接入会话工具；检测、同步、授权与调用均禁用。
          </p>
        ) : null}
        <h3>MCP 服务器 · {filteredServers.length}</h3>
        {filteredServers.map((server) => {
          const current = !mcpEditor && selectedServer?.id === server.id
          const status = presentMcpStatus(
            server,
            probeResults[server.id],
            mcpEnabled,
            mcpBusy === `probe:${server.id}` || mcpBusy === `sync:${server.id}`,
          )
          return (
            <button
              type="button"
              key={server.id}
              className="lib-entry"
              aria-current={current ? 'true' : undefined}
              title={`${server.name} · ${server.transport}`}
              onClick={() => {
                setSelectedServerId(server.id)
                setMcpEditor(false)
                setMcpFormError('')
                setCallState(null)
              }}
            >
              <span
                className="lib-glyph"
                data-icon={server.transport === 'http' ? 'globe' : 'terminal'}
              >
                {server.transport === 'http' ? <Globe size={19} /> : <Terminal size={19} />}
              </span>
              <span className="stack flex">
                <b className="ellipsis">{server.name}</b>
                <small className="ellipsis">
                  {server.transport === 'http' ? 'HTTP' : 'stdio'} · {(server.tools ?? []).length}{' '}
                  个工具
                </small>
              </span>
              <small
                className={status.tone === 'ok' ? 'ok' : status.tone === 'muted' ? undefined : 'warn'}
                title={status.detail}
              >
                {status.label}
              </small>
            </button>
          )
        })}
      </>
    )
  }

  const renderSkillEditor = (activeEditor: { mode: 'form' | 'source'; fileName?: string }) => (
    <form className="lib-form" onSubmit={submitSkillEditor} autoComplete="off">
      <div className="lib-content">
        <div className="lib-heading">
          <h2>{activeEditor.mode === 'form' ? '新建技能' : '导入 / 粘贴 SKILL.md'}</h2>
          <div className="row">
            <button type="button" className="btn" onClick={switchEditorMode}>
              <FileCode2 size={14} />
              {activeEditor.mode === 'form' ? '改用 SKILL.md 源码' : '改用表单编辑'}
            </button>
          </div>
        </div>
        {editorNotice ? (
          <p className="cat-notice" role="status">
            {editorNotice}
          </p>
        ) : null}
        {editorError ? (
          <p className="cat-notice warn" role="alert">
            {editorError}
          </p>
        ) : null}
        {activeEditor.mode === 'form' ? (
          <div className="lib-grid">
            <label className="lib-field">
              <span>技能名称</span>
              <input
                value={formName}
                onChange={(event) => {
                  setFormName(event.target.value)
                  setValidation(null)
                }}
                placeholder="例如 发布检查"
                maxLength={64}
              />
            </label>
            <label className="lib-field">
              <span>命令名（key）</span>
              <input
                value={formKey}
                onChange={(event) => {
                  setFormKey(event.target.value)
                  setValidation(null)
                }}
                placeholder="例如 release-check"
                maxLength={48}
              />
            </label>
            <label className="lib-field lib-wide">
              <span>描述</span>
              <input
                value={formDescription}
                onChange={(event) => {
                  setFormDescription(event.target.value)
                  setValidation(null)
                }}
                placeholder="简述技能用途及使用时机"
                maxLength={300}
              />
            </label>
            <label className="lib-field lib-wide">
              <span>执行指令（body）</span>
              <textarea
                value={formBody}
                onChange={(event) => {
                  setFormBody(event.target.value)
                  setValidation(null)
                }}
                spellCheck={false}
                placeholder="输入 Markdown 指令，说明操作步骤和输出要求"
              />
            </label>
          </div>
        ) : (
          <>
            <div className="lib-mode">
              <FileText size={15} />
              <b>SKILL.md</b>
              <button
                type="button"
                className="btn"
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload size={14} />
                选择 .md 文件
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept=".md,.markdown,text/markdown"
                hidden
                onChange={(event) => void onSkillFileChange(event)}
              />
              {activeEditor.fileName ? (
                <small>{activeEditor.fileName}</small>
              ) : (
                <small>文件上限 64 KiB</small>
              )}
            </div>
            <div className="lib-grid">
              <label className="lib-field lib-wide">
                <span>SKILL.md 源码</span>
                <textarea
                  name="source"
                  value={sourceText}
                  onChange={(event) => {
                    setSourceText(event.target.value)
                    setValidation(null)
                    setEditorNotice('')
                  }}
                  spellCheck={false}
                  placeholder={
                    '---\nname: release-check\ntitle: 发布检查\ndescription: 确认回归结果与回退条件\n---\n\n检查清单与执行步骤…'
                  }
                />
              </label>
            </div>
            <small className="lib-note muted">
              元数据以两行 --- 包裹：name（命令名）、title（显示名，可选）、description（描述）；正文为执行指令。文件与内容上限 64 KiB。
            </small>
          </>
        )}

        {validation ? (
          <div className="page-validation" role="status">
            <Pill tone={validation.valid ? 'ok' : 'warn'}>
              {validation.valid ? '校验通过' : '校验未通过'}
            </Pill>
            {validation.parsed?.key ? <span>命令 /{validation.parsed.key}</span> : null}
            {validation.parsed?.name ? <span>{validation.parsed.name}</span> : null}
            {validation.preview ? (
              <pre className="lib-source page-validation-preview">{validation.preview}</pre>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="lib-footer">
        <small className="lib-note" role="status">
          {busy === 'skill-create' || busy === 'skill-validate'
            ? '正在处理…'
            : '创建前会先校验格式；校验不通过时不会保存，编辑内容会保留。'}
        </small>
        <button
          type="button"
          className="btn"
          onClick={closeSkillEditor}
          disabled={busy === 'skill-create' || busy === 'skill-validate'}
        >
          放弃
        </button>
        <button
          type="button"
          className="btn"
          onClick={() => void handleValidateClick()}
          disabled={!!busy}
        >
          {busy === 'skill-validate' ? (
            <Loader2 className="page-spin" size={14} />
          ) : (
            <CheckCircle2 size={14} />
          )}
          校验
        </button>
        <button type="submit" className="btn primary" disabled={!!busy}>
          {busy === 'skill-create' ? <Loader2 className="page-spin" size={14} /> : null}
          {busy === 'skill-create' ? '创建中…' : '校验并创建'}
        </button>
      </div>
    </form>
  )

  const renderSkillDetail = (): ReactNode => {
    if (!selectedSkill) {
      return (
        <div className="lib-content">
          <div className="lib-empty">
            {!skillsEnabled
              ? '当前后端未开启 Skills 能力。'
              : skillsLoading
                ? '正在加载技能…'
                : linkedSkill
                  ? '无法找到所选技能，请刷新列表或重新搜索。'
                  : query
                    ? '没有匹配的技能'
                    : '暂无技能'}
          </div>
        </div>
      )
    }
    const skill = selectedSkill
    const body = bodies[skill.id] ?? skill.body
    const removing = deleteTarget?.kind === 'skill' && deleteTarget.id === skill.id
    const deleteFailed = deleteFailure?.skillId === skill.id
    const toggleError = skillActionError?.skillId === skill.id
    const availabilityText = !skill.enabled
      ? '已停用'
      : skill.available === false
        ? '不可用'
        : conversationId
          ? '当前会话可用'
          : '可用于新会话'
    return (
      <>
        <div className="lib-content">
          {skillsError ? (
            <p className="cat-notice warn" role="alert">
              刷新技能列表失败：{skillsError}
            </p>
          ) : null}
          <div className="lib-heading">
            <span className="lib-glyph" data-icon={skillGlyphAttr(skill.key)}>
              <SkillGlyph skillKey={skill.key} size={29} />
            </span>
            <div className="stack flex">
              <h2>
                {skill.name} <code>/{skill.key}</code>
              </h2>
              <span>{skill.description}</span>
            </div>
            <div className="row">
              <button
                type="button"
                className="btn"
                onClick={() => void copySkillCommand(skill.key)}
              >
                <Copy size={14} />
                复制 /{skill.key}
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={() => useSkillInConversation(skill, body)}
                disabled={!skill.enabled || skill.available === false}
                title={
                  !skill.enabled
                    ? '技能已停用，请先启用'
                    : skill.available === false
                      ? skill.reason || '当前会话不可用'
                      : conversationId
                        ? '仅填入当前会话输入框，不发送，并保留已有草稿内容'
                        : '新建会话草稿并填入技能，不发送'
                }
              >
                {conversationId ? <MessageSquare size={14} /> : <Plus size={14} />}
                {conversationId ? '在会话中使用' : '加入新会话草稿'}
              </button>
            </div>
          </div>
          <dl className="lib-facts">
            <div>
              <dt>
                <Folder size={14} />
                来源
              </dt>
              <dd>
                {ORIGIN_LABELS[skill.origin] ?? skill.origin} · v{skill.version}
              </dd>
            </div>
            <div>
              <dt>
                <FolderGit2 size={14} />
                作用范围
              </dt>
              <dd>{skill.projectId ? projectNameOf(skill.projectId) : '全局'}</dd>
            </div>
            <div>
              <dt>
                <Tag size={14} />
                当前状态
              </dt>
              <dd>{availabilityText}</dd>
            </div>
          </dl>
          {skill.reason ? (
            <p className={`cat-notice ${skill.available === false ? 'warn' : ''}`}>
              {skill.available === false ? `当前会话不可用：${skill.reason}` : skill.reason}
            </p>
          ) : null}
          <div className="lib-controls">
            <PrefSwitch
              checked={skill.enabled}
              onChange={(next) => void toggleSkill(skill, next)}
              label={`${skill.enabled ? '停用' : '启用'}技能 ${skill.name}`}
              disabled={!!busy}
            />
            <span>{skill.enabled ? '已启用' : '已停用'}</span>
            <span className={skill.available === false ? 'warn' : ''}>
              {skill.enabled
                ? skill.available === false
                  ? conversationId
                    ? '当前会话不可用'
                    : '当前范围不可用'
                  : conversationId
                    ? '当前会话可用'
                    : '可用于新会话'
                : ''}
            </span>
          </div>
          {toggleError && skillActionError ? (
            <div className="lib-action-feedback lib-action-error" role="alert">
              <CircleAlert size={15} aria-hidden="true" />
              <span>
                <b>{skillActionError.next ? '启用' : '停用'}失败</b>
                {' · '}
                {skillActionError.message}
              </span>
              <button
                ref={skillRetryRef}
                type="button"
                className="btn"
                onClick={() => void toggleSkill(skill, skillActionError.next)}
                disabled={!!busy}
              >
                {busy === `toggle:${skill.id}` ? (
                  <Loader2 className="page-spin" size={14} aria-hidden="true" />
                ) : null}
                {busy === `toggle:${skill.id}`
                  ? '重试中…'
                  : skillActionError.next
                    ? '重试启用'
                    : '重试停用'}
              </button>
            </div>
          ) : null}
          <div className="lib-section">
            <div className="between">
              <h3>
                <FileText size={16} />
                执行指令
              </h3>
              {skill.updatedAt ? <small>更新于 {formatDateTime(skill.updatedAt)}</small> : null}
            </div>
            {body ? (
              <pre className="lib-source">{body}</pre>
            ) : (
              <div className="lib-empty page-lib-hint">
                <p>
                  在输入框键入 <code>/{skill.key}</code> 选择该技能；发送时后端会注入当前版本的指令正文。
                </p>
                <small>
                  版本 v{skill.version}
                  {skill.projectId ? ` · 仅适用于 ${projectNameOf(skill.projectId)}` : ' · 全局适用'}
                </small>
              </div>
            )}
          </div>
        </div>
        <div className="lib-footer">
          <small role="status">
            {busy.startsWith('toggle:') || busy.startsWith('delete:')
              ? '正在处理…'
              : deleteFailed
                ? '技能仍保留；可重试删除或取消。'
              : skill.origin === 'builtin'
                ? '内置技能不可删除，可停用。'
                : '技能启停立即生效，作用于后续发送。'}
          </small>
          {deleteFailed && deleteFailure ? (
            <>
              <small className="warn lib-action-error" role="alert">
                删除失败 <code>/{skill.key} v{skill.version}</code> · {deleteFailure.message}
              </small>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setDeleteTarget(null)
                  setDeleteFailure(null)
                }}
                disabled={!!busy}
              >
                取消
              </button>
              <button
                ref={deleteRetryRef}
                type="button"
                className="btn lib-remove"
                onClick={() => void confirmDeleteSkill(skill)}
                disabled={!!busy}
              >
                {busy === `delete:${skill.id}` ? (
                  <Loader2 className="page-spin" size={14} aria-hidden="true" />
                ) : null}
                {busy === `delete:${skill.id}` ? '重试中…' : '重试删除'}
              </button>
            </>
          ) : removing ? (
            <>
              <small className="warn">确认删除「{skill.name}」？</small>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setDeleteTarget(null)
                  setDeleteFailure(null)
                }}
                disabled={!!busy}
              >
                取消
              </button>
              <button
                type="button"
                className="btn lib-remove"
                onClick={() => void confirmDeleteSkill(skill)}
                disabled={!!busy}
              >
                {busy === `delete:${skill.id}` ? '删除中…' : '确认删除'}
              </button>
            </>
          ) : skill.origin !== 'builtin' ? (
            <button
              type="button"
              className="btn lib-remove"
              onClick={() => {
                setDeleteFailure(null)
                setDeleteTarget({ kind: 'skill', id: skill.id })
              }}
              disabled={!!busy}
            >
              <Trash2 size={14} />
              删除
            </button>
          ) : null}
        </div>
      </>
    )
  }

  const renderCandidateDetail = (): ReactNode => {
    if (!selectedCandidate) {
      return (
        <div className="lib-content">
          <div className="lib-empty">
            {discoverLoading
              ? '正在从批准目录发现可安装技能…'
              : '批准目录没有待安装的技能'}
            <button type="button" className="btn" onClick={() => changeFilter('all')}>
              查看已安装
            </button>
          </div>
        </div>
      )
    }
    const candidate = selectedCandidate
    const installing = busy === `install:${candidate.candidateId}`
    return (
      <>
        <div className="lib-content">
          <div className="lib-heading">
            <span className="lib-glyph" data-icon="list">
              <Download size={29} />
            </span>
            <div className="stack flex">
              <h2>
                {candidate.name} <code>/{candidate.key}</code>
              </h2>
              <span>{candidate.description}</span>
            </div>
            <div className="row">
              <button
                type="button"
                className="btn primary"
                onClick={() => void installCandidate(candidate)}
                disabled={!!busy}
              >
                {installing ? (
                  <Loader2 className="page-spin" size={14} />
                ) : (
                  <Plus size={14} />
                )}
                {installing ? '安装中…' : '安装技能'}
              </button>
            </div>
          </div>
          <dl className="lib-facts">
            <div>
              <dt>
                <Folder size={14} />
                来源
              </dt>
              <dd>目录发现 · 待安装</dd>
            </div>
            <div>
              <dt>
                <FolderGit2 size={14} />
                命令
              </dt>
              <dd>/{candidate.key}</dd>
            </div>
            <div>
              <dt>
                <KeyRound size={14} />
                摘要
              </dt>
              <dd>
                <code>{candidate.digest.slice(0, 16)}…</code>
              </dd>
            </div>
          </dl>
          <p className="cat-notice">
            安装前会重新核对来源与摘要；如果目录发生变化，会提示重新发现后再安装。
          </p>
          <pre className="lib-source">
            {[
              `candidateId: ${candidate.candidateId}`,
              `key: ${candidate.key}`,
              `name: ${candidate.name}`,
              `digest: ${candidate.digest}`,
            ].join('\n')}
          </pre>
        </div>
        <div className="lib-footer">
          <small role="status">
            {installing ? '安装中…' : '安装后可在已安装列表中启停、删除或在会话中使用。'}
          </small>
        </div>
      </>
    )
  }

  const renderMcpEditor = () => (
    <form className="lib-form" onSubmit={submitMcpServer} autoComplete="off">
      <div className="lib-content">
        <div className="lib-heading">
          <h2>添加 MCP 服务器</h2>
        </div>
        {mcpFormError ? (
          <p className="cat-notice warn" role="alert">
            {mcpFormError}
          </p>
        ) : null}
        <div className="lib-grid">
          <label className="lib-field">
            <span>服务器名称</span>
            <input
              value={mcpName}
              onChange={(event) => setMcpName(event.target.value)}
              placeholder="例如 团队文档"
              maxLength={64}
              required
            />
          </label>
          <label className="lib-field">
            <span>传输方式</span>
            <select
              value={mcpTransport}
              onChange={(event) => setMcpTransport(event.target.value as 'stdio' | 'http')}
            >
              <option value="stdio">本机 · stdio</option>
              <option value="http">远程 · HTTP</option>
            </select>
          </label>
          {mcpTransport === 'http' ? (
            <label className="lib-field lib-wide">
              <span>HTTP 地址</span>
              <input
                value={mcpUrl}
                onChange={(event) => setMcpUrl(event.target.value)}
                placeholder="https://docs.example.com/mcp"
                maxLength={2048}
                required
              />
            </label>
          ) : (
            <>
              <label className="lib-field">
                <span>启动命令</span>
                <input
                  value={mcpCommand}
                  onChange={(event) => setMcpCommand(event.target.value)}
                  placeholder="node"
                  maxLength={400}
                  required
                />
              </label>
              <label className="lib-field">
                <span>启动参数</span>
                <input
                  value={mcpArgs}
                  onChange={(event) => setMcpArgs(event.target.value)}
                  placeholder="./mcp/docs.js --stdio"
                  maxLength={1000}
                />
              </label>
            </>
          )}
          <label className="lib-field lib-wide">
            <span>凭据引用（可选）</span>
            <input
              value={mcpCredentialRef}
              onChange={(event) => setMcpCredentialRef(event.target.value)}
              placeholder="例如 env:MCP_TOKEN；不要粘贴明文密钥"
              maxLength={240}
            />
          </label>
        </div>
        <div className="page-inline-checks" style={{ marginTop: 12 }}>
          <label className="cat-check">
            <input
              type="checkbox"
              checked={mcpFormEnabled}
              onChange={(event) => setMcpFormEnabled(event.target.checked)}
            />
            启用服务器
          </label>
        </div>
        <small className="lib-note muted">
          stdio 参数以空格分隔，包含空格的参数请用引号包裹。
          {mcpEnabled
            ? '保存后不会自动连接；请在详情中点击「检测连接」或「同步工具」执行真实 MCP 握手并获取工具（stdio 会启动所填命令，HTTP 会访问所填 URL）。'
            : '当前 mcpClient=false：仅保存配置，未接入会话工具；仍可保存服务器配置，但不会执行启动命令、连接 URL 或生成工具。'}
        </small>
      </div>
      <div className="lib-footer">
        <small className="lib-note" role="status">
          {mcpBusy === 'create'
            ? '正在保存配置…'
            : mcpEnabled
              ? '保存后可在详情中检测连接、同步工具并授权调用；stdio 服务器会启动配置的命令，HTTP 服务器会访问配置的地址。'
              : '当前 mcpClient=false：仅保存配置，未接入会话工具；检测、同步、授权与调用均禁用。'}
        </small>
        <button
          type="button"
          className="btn"
          onClick={() => {
            setMcpEditor(false)
            setMcpFormError('')
          }}
          disabled={mcpBusy === 'create'}
        >
          放弃
        </button>
        <button type="submit" className="btn primary" disabled={mcpBusy === 'create'}>
          {mcpBusy === 'create' ? <Loader2 className="page-spin" size={14} /> : null}
          {mcpBusy === 'create' ? '创建中…' : '保存服务器'}
        </button>
      </div>
    </form>
  )

  const renderMcpDetail = (): ReactNode => {
    if (!selectedServer) {
      return (
        <div className="lib-content">
          <div className="lib-empty">
            {mcpLoading
              ? '正在加载 MCP 服务器配置…'
              : query
                ? '没有匹配的服务器'
                : mcpEnabled
                  ? '暂无 MCP 服务器。点击左侧「添加服务器」配置 stdio 或 HTTP。'
                  : '暂无 MCP 服务器。当前 mcpClient=false：仅保存配置，未接入会话工具；仍可点击左侧「添加服务器」保存配置。'}
          </div>
        </div>
      )
    }
    const server = selectedServer
    const tools = server.tools ?? []

    const allowedCount = tools.filter((tool) => tool.allowed).length
    const probe = probeResults[server.id]
    const status = presentMcpStatus(
      server,
      probe,
      mcpEnabled,
      mcpBusy === `probe:${server.id}` || mcpBusy === `sync:${server.id}`,
    )
    const connected = status.connected
    const activeCall = callState && callState.serverId === server.id ? callState : null
    const extra = mcpExtra.serverId === server.id ? mcpExtra : createMcpExtraState(server.id)
    const extraActionsDisabled = !server.enabled || !mcpEnabled || !!mcpBusy
    const extraDisabledTitle = !mcpEnabled
      ? '当前 mcpClient=false：仅保存配置，未接入会话工具'
      : !server.enabled
        ? '请先启用该 MCP 服务器'
        : mcpBusy
          ? '当前有 MCP 操作进行中'
          : undefined
    return (
      <>
        <div className="lib-content">
          {mcpError ? (
            <p className="cat-notice warn" role="alert">
              刷新 MCP 服务器失败：{mcpError}
            </p>
          ) : null}
          <div className="lib-heading">
            <span
              className="lib-glyph"
              data-icon={server.transport === 'http' ? 'globe' : 'terminal'}
            >
              {server.transport === 'http' ? <Globe size={29} /> : <Terminal size={29} />}
            </span>
            <div className="stack flex">
              <h2>{server.name}</h2>
              <span>
                {server.transport === 'http' ? '远程 HTTP' : '本机 stdio'} · {server.id}
              </span>
            </div>
            <div className="row">
              <Pill tone={status.tone}>{status.label}</Pill>
            </div>
          </div>

          <dl className="lib-facts">
            <div>
              <dt>
                <Folder size={14} />
                传输方式
              </dt>
              <dd>{server.transport === 'http' ? 'HTTP' : 'stdio'}</dd>
            </div>
            <div>
              <dt>
                <KeyRound size={14} />
                凭据状态
              </dt>
              <dd>{credentialStateLabel(server.credentialState)}</dd>
            </div>
            <div>
              <dt>
                <ListTree size={14} />
                版本
              </dt>
              <dd>
                v{server.version} · 工具修订 {server.toolsRevision} · 连接修订{' '}
                {server.connectionRevision}
              </dd>
            </div>
          </dl>

          {server.reason ? (
            <p className={`cat-notice ${server.available === false ? 'warn' : ''}`}>
              {server.available === false ? `当前不可用：${server.reason}` : server.reason}
            </p>
          ) : null}

          <div className="lib-server">
            {server.transport === 'http' ? <Globe size={16} /> : <Terminal size={16} />}
            <code>{serverAddress(server)}</code>
          </div>

          <p
            className={`cat-notice ${status.tone === 'ok' || status.tone === 'muted' ? '' : 'warn'}`}
            role={
              status.freshProbe && status.freshProbe.state !== 'ok' ? 'alert' : 'status'
            }
          >
            {status.detail}
          </p>

          <div className="lib-controls">
            <PrefSwitch
              checked={server.enabled}
              onChange={(next) => void toggleServer(server, next)}
              label={`${server.enabled ? '停用' : '启用'} MCP 服务器 ${server.name}`}
              disabled={!!mcpBusy}
            />
            <span>{server.enabled ? '已启用' : '已停用'}</span>
            <span className={status.tone === 'ok' || status.tone === 'muted' ? '' : 'warn'}>
              {status.label}
            </span>
            <span className="flex" />
            <button
              type="button"
              className="btn"
              onClick={() => void refreshMcp(server, 'probe')}
              disabled={!server.enabled || !mcpEnabled || !!mcpBusy}
              title={
                mcpEnabled
                  ? undefined
                  : '当前 mcpClient=false：仅保存配置，未接入会话工具，检测已禁用'
              }
            >
              {mcpBusy === `probe:${server.id}` ? (
                <Loader2 className="page-spin" size={14} />
              ) : (
                <Plug size={14} />
              )}
              {mcpBusy === `probe:${server.id}` ? '检测中…' : '检测连接'}
            </button>
          </div>

          {status.freshProbe &&
          status.freshProbe.state !== 'ok' &&
          server.enabled &&
          mcpEnabled ? (
            <div className="lib-action-feedback lib-action-error" role="group">
              <CircleAlert size={15} aria-hidden="true" />
              <span>
                {mcpRetryModes[server.id] === 'sync'
                  ? '最近一次工具同步未完成，请重试。'
                  : '最近一次连接检测未完成，请重试。'}
              </span>
              <button
                type="button"
                className="btn"
                onClick={() =>
                  void refreshMcp(server, mcpRetryModes[server.id] ?? 'probe')
                }
                disabled={!!mcpBusy}
              >
                {mcpBusy ? (
                  <Loader2 className="page-spin" size={14} aria-hidden="true" />
                ) : (
                  <RefreshCw size={14} aria-hidden="true" />
                )}
                {mcpBusy
                  ? '重试中…'
                  : mcpRetryModes[server.id] === 'sync'
                    ? '重试同步'
                    : '重试检测'}
              </button>
            </div>
          ) : null}

          {status.freshProbe?.state === 'ok' && status.freshProbe.reason ? (
            <p className="cat-notice">{status.freshProbe.reason}</p>
          ) : null}

          <div className="lib-section">
            <div className="between">
              <h3>
                <Wrench size={16} />
                工具授权 <small>{allowedCount} / {tools.length} 已授权</small>
              </h3>
              <button
                type="button"
                className="btn"
                onClick={() => void refreshMcp(server, 'sync')}
                disabled={!server.enabled || !mcpEnabled || !!mcpBusy}
                title={
                  mcpEnabled
                    ? undefined
                    : '当前 mcpClient=false：仅保存配置，未接入会话工具，同步已禁用'
                }
              >
                <RefreshCw size={14} />
                同步工具
              </button>
            </div>
            {tools.length === 0 ? (
              <div className="lib-empty page-lib-hint">
                <p>
                  {!mcpEnabled
                    ? '当前 mcpClient=false：仅保存配置，未接入会话工具，暂无真实工具可授权或调用。'
                    : connected
                      ? '尚未发现工具。请点击「同步工具」获取工具列表。'
                      : probe
                        ? '连接未接通，暂无真实工具可授权；请检查配置后重新检测连接。'
                        : '尚未检测连接，请点击「检测连接」或「同步工具」获取工具列表。'}
                </p>
                <small>仅展示已保存的服务器配置；新增工具默认未授权，需要逐项开启。</small>
              </div>
            ) : (
              tools.map((tool) => {
                const allowed = !!tool.allowed
                const toolBusy = mcpBusy === `tool:${server.id}:${tool.name}`
                const schema = toolSchemaFields(tool)
                return (
                  <div className="lib-tool" key={tool.name}>
                    <div className="stack flex">
                      <code>
                        {tool.name}
                        {schema ? <span>({schema})</span> : null}
                      </code>
                      <small>
                        {tool.description || '暂无描述'}
                        {allowed ? ' · 已授权' : ' · 未授权'}
                      </small>
                    </div>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => openCall(server, tool)}
                      disabled={
                        !mcpEnabled ||
                        !allowed ||
                        !connected ||
                        !conversationId ||
                        targets.length === 0 ||
                        !!mcpBusy
                      }
                      title={
                        !mcpEnabled
                          ? '当前 mcpClient=false：仅保存配置，未接入会话工具，调用已禁用'
                          : !allowed
                            ? '请先授权该工具'
                            : !connected
                              ? probe
                                ? '连接未接通，请重新检测连接'
                                : '尚未检测连接，请先检测连接并同步工具'
                              : targets.length === 0
                                ? '没有可用的调用目标'
                                : !conversationId
                                  ? '需要活动会话'
                                  : `调用 ${toolSignature(tool)}`
                      }
                    >
                      <Play size={13} />
                      调用
                    </button>
                    <PrefSwitch
                      checked={allowed}
                      onChange={(next) => void toggleTool(server, tool.name, next)}
                      label={`${allowed ? '撤销' : '授权'}工具 ${tool.name}`}
                      disabled={!server.enabled || !mcpEnabled || !!mcpBusy}
                      title={
                        mcpEnabled
                          ? undefined
                          : '当前 mcpClient=false：仅保存配置，未接入会话工具，工具授权已禁用'
                      }
                    />
                    {toolBusy ? <Loader2 className="page-spin" size={14} /> : null}
                  </div>
                )
              })
            )}
          </div>

          <div className="lib-section mcp-extra" aria-labelledby="mcp-extra-title">
            <div className="between">
              <h3 id="mcp-extra-title">
                <FileText size={16} />
                资源与提示词
                <small>只读 · 不执行工具</small>
              </h3>
              <div className="mcp-extra-head-actions">
                <button
                  type="button"
                  className="btn"
                  onClick={() => void loadMcpResources(server)}
                  disabled={
                    extraActionsDisabled ||
                    extra.resourcesBusy ||
                    extra.resourceReadBusyUri !== ''
                  }
                  title={extraDisabledTitle}
                >
                  {extra.resourcesBusy ? (
                    <Loader2 className="page-spin" size={14} />
                  ) : (
                    <FileText size={14} />
                  )}
                  {extra.resourcesBusy ? '加载中…' : '加载资源'}
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => void loadMcpPrompts(server)}
                  disabled={extraActionsDisabled || extra.promptsBusy || extra.promptBusy}
                  title={extraDisabledTitle}
                >
                  {extra.promptsBusy ? (
                    <Loader2 className="page-spin" size={14} />
                  ) : (
                    <MessageSquare size={14} />
                  )}
                  {extra.promptsBusy ? '加载中…' : '加载提示词'}
                </button>
              </div>
            </div>
            <p className="mcp-extra-hint">
              通过同一受控 MCP 会话读取服务器声明的 resources / prompts；结果已脱敏并限制长度，不会调用任何工具。
              服务器返回 Method not found 时会明确提示不支持。
            </p>

            {extra.resourcesError ? (
              <p
                className={`cat-notice ${extra.resourcesUnsupported ? '' : 'warn'}`}
                role={extra.resourcesUnsupported ? 'status' : 'alert'}
              >
                {extra.resourcesUnsupported
                  ? `该服务器不支持资源（resources）：${extra.resourcesError}`
                  : `加载资源失败：${extra.resourcesError}`}
              </p>
            ) : null}
            {extra.resources ? (
              extra.resources.resources.length === 0 ? (
                <p className="mcp-extra-empty">服务器未声明任何资源。</p>
              ) : (
                <div className="mcp-extra-list" role="list" aria-label="MCP 资源列表">
                  {extra.resources.resources.map((resource, index) => (
                    <div
                      className="mcp-extra-row"
                      role="listitem"
                      key={`${resource.uri}-${index}`}
                    >
                      <div className="stack flex mcp-extra-row-main">
                        <strong>{resource.name || resource.uri}</strong>
                        <code>{resource.uri}</code>
                        {resource.description ? <small>{resource.description}</small> : null}
                        <small className="mcp-extra-meta">
                          {resource.mimeType ? `MIME ${resource.mimeType}` : '未声明 MIME'}
                        </small>
                      </div>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => void readMcpResourceFor(server, resource.uri)}
                        disabled={
                          extraActionsDisabled ||
                          extra.resourceReadBusyUri !== '' ||
                          extra.resourcesBusy
                        }
                        title={extraDisabledTitle}
                        aria-label={`读取资源 ${resource.name || resource.uri}`}
                      >
                        {extra.resourceReadBusyUri === resource.uri ? (
                          <Loader2 className="page-spin" size={14} />
                        ) : (
                          <Play size={13} />
                        )}
                        {extra.resourceReadBusyUri === resource.uri ? '读取中…' : '读取'}
                      </button>
                    </div>
                  ))}
                </div>
              )
            ) : null}
            {extra.resources?.truncated ? (
              <p className="mcp-extra-note" role="status">
                资源数量超过安全上限，列表已截断（协议 {extra.resources.protocolVersion}）。
              </p>
            ) : null}
            {extra.resourceReadError ? (
              <p className="cat-notice warn" role="alert">
                读取资源失败：{extra.resourceReadError}
              </p>
            ) : null}
            {extra.resourceReadResult ? (
              <div className="mcp-extra-result" aria-live="polite">
                <div className="mcp-extra-result-head">
                  <strong>资源内容</strong>
                  <small>
                    协议 {extra.resourceReadResult.protocolVersion}
                    {extra.resourceReadResult.truncated ? ' · 内容已截断' : ''}
                  </small>
                </div>
                {extra.resourceReadResult.contents.length === 0 ? (
                  <p className="mcp-extra-empty">服务器返回了空的资源内容。</p>
                ) : (
                  extra.resourceReadResult.contents.map((content, index) => (
                    <div className="mcp-extra-content" key={`${content.uri}-${index}`}>
                      <div className="mcp-extra-content-meta">
                        <code>{content.uri}</code>
                        <small>
                          {content.kind === 'blob' ? '二进制（Base64 预览）' : '文本'}
                          {content.mimeType ? ` · ${content.mimeType}` : ''}
                          {content.kind === 'blob' && typeof content.blobBytes === 'number'
                            ? ` · ${content.blobBytes} 字节`
                            : ''}
                          {content.truncated ? ' · 已截断' : ''}
                        </small>
                      </div>
                      <pre className="lib-source mcp-extra-pre">
                        {content.kind === 'text'
                          ? content.text ?? ''
                          : content.blobPreview ?? ''}
                      </pre>
                    </div>
                  ))
                )}
              </div>
            ) : null}

            {extra.promptsError ? (
              <p
                className={`cat-notice ${extra.promptsUnsupported ? '' : 'warn'}`}
                role={extra.promptsUnsupported ? 'status' : 'alert'}
              >
                {extra.promptsUnsupported
                  ? `该服务器不支持提示词（prompts）：${extra.promptsError}`
                  : `加载提示词失败：${extra.promptsError}`}
              </p>
            ) : null}
            {extra.prompts ? (
              extra.prompts.prompts.length === 0 ? (
                <p className="mcp-extra-empty">服务器未声明任何提示词。</p>
              ) : (
                <div
                  className="mcp-extra-list mcp-extra-prompts"
                  role="list"
                  aria-label="MCP 提示词列表"
                >
                  {extra.prompts.prompts.map((prompt, index) => (
                    <div className="mcp-extra-row" role="listitem" key={`${prompt.name}-${index}`}>
                      <div className="stack flex mcp-extra-row-main">
                        <strong>{prompt.name}</strong>
                        {prompt.description ? <small>{prompt.description}</small> : null}
                        <small className="mcp-extra-meta">
                          {prompt.arguments.length > 0
                            ? `参数：${prompt.arguments
                                .map((arg) => `${arg.name}${arg.required ? '*' : ''}`)
                                .join(', ')}`
                            : '无参数'}
                        </small>
                      </div>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => selectMcpPrompt(server, prompt)}
                        disabled={
                          extraActionsDisabled || extra.promptsBusy || extra.promptBusy
                        }
                        title={extraDisabledTitle}
                        aria-label={`查看提示词 ${prompt.name}`}
                      >
                        {extra.promptForm?.name === prompt.name && extra.promptBusy ? (
                          <Loader2 className="page-spin" size={14} />
                        ) : (
                          <MessageSquare size={14} />
                        )}
                        {extra.promptForm?.name === prompt.name ? '已选择' : '查看'}
                      </button>
                    </div>
                  ))}
                </div>
              )
            ) : null}
            {extra.prompts?.truncated ? (
              <p className="mcp-extra-note" role="status">
                提示词数量超过安全上限，列表已截断（协议 {extra.prompts.protocolVersion}）。
              </p>
            ) : null}

            {extra.promptForm ? (
              <div className="mcp-extra-prompt-form">
                <div className="between">
                  <h4>
                    提示词 <code>{extra.promptForm.name}</code>
                  </h4>
                  <button
                    type="button"
                    className="icon"
                    aria-label="关闭提示词面板"
                    title="关闭提示词面板"
                    onClick={() =>
                      setMcpExtra((current) =>
                        current.serverId === server.id
                          ? {
                              ...current,
                              promptForm: null,
                              promptError: '',
                              promptResult: null,
                              promptUnsupported: false,
                            }
                          : current,
                      )
                    }
                  >
                    <X size={15} />
                  </button>
                </div>
                {extra.promptForm.description ? (
                  <p className="mcp-extra-hint">{extra.promptForm.description}</p>
                ) : null}
                {extra.promptForm.arguments.length > 0 ? (
                  <div className="mcp-extra-args">
                    {extra.promptForm.arguments.map((arg) => (
                      <label className="cat-field" key={arg.name}>
                        <span>
                          {arg.name}
                          {arg.required ? ' *' : ''}
                        </span>
                        <input
                          type="text"
                          value={extra.promptForm?.values[arg.name] ?? ''}
                          placeholder={arg.description || arg.name}
                          disabled={extra.promptBusy}
                          onChange={(event) => {
                            const value = event.target.value
                            setMcpExtra((current) => {
                              if (current.serverId !== server.id || !current.promptForm) {
                                return current
                              }
                              return {
                                ...current,
                                promptForm: {
                                  ...current.promptForm,
                                  values: { ...current.promptForm.values, [arg.name]: value },
                                },
                                promptError: '',
                              }
                            })
                          }}
                        />
                      </label>
                    ))}
                  </div>
                ) : null}
                <div className="mcp-extra-prompt-actions">
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => void fetchMcpPrompt(server)}
                    disabled={extraActionsDisabled || extra.promptBusy}
                    title={extraDisabledTitle}
                  >
                    {extra.promptBusy ? (
                      <Loader2 className="page-spin" size={14} />
                    ) : (
                      <Play size={14} />
                    )}
                    {extra.promptBusy ? '获取中…' : '获取提示词消息'}
                  </button>
                  <small className="page-inline-note">
                    仅预览提示词消息，不会发送到会话或执行工具。
                  </small>
                </div>
                {extra.promptError ? (
                  <p
                    className={`cat-notice ${extra.promptUnsupported ? '' : 'warn'}`}
                    role={extra.promptUnsupported ? 'status' : 'alert'}
                  >
                    {extra.promptUnsupported
                      ? `该服务器不支持提示词（prompts）：${extra.promptError}`
                      : `获取提示词失败：${extra.promptError}`}
                  </p>
                ) : null}
                {extra.promptResult ? (
                  <div className="mcp-extra-result" aria-live="polite">
                    <div className="mcp-extra-result-head">
                      <strong>提示词消息</strong>
                      <small>
                        协议 {extra.promptResult.protocolVersion}
                        {extra.promptResult.truncated ? ' · 内容已截断' : ''}
                      </small>
                    </div>
                    {extra.promptResult.description ? (
                      <p className="mcp-extra-hint">{extra.promptResult.description}</p>
                    ) : null}
                    {extra.promptResult.messages.length === 0 ? (
                      <p className="mcp-extra-empty">服务器返回了空的提示词消息。</p>
                    ) : (
                      <div className="mcp-extra-messages">
                        {extra.promptResult.messages.map((message, messageIndex) => (
                          <div className="mcp-extra-message" key={messageIndex}>
                            <div className="mcp-extra-message-role">
                              <Pill tone={message.role === 'assistant' ? 'info' : 'muted'}>
                                {message.role}
                              </Pill>
                              {message.truncated ? <small>消息已截断</small> : null}
                            </div>
                            {message.content.length === 0 ? (
                              <small className="mcp-extra-meta">[空消息内容]</small>
                            ) : (
                              message.content.map((part, partIndex) => (
                                <div className="mcp-extra-part" key={partIndex}>
                                  {part.omitted ? (
                                    <small className="mcp-extra-meta">
                                      [非文本内容：{part.type}
                                      {part.mimeType ? ` · ${part.mimeType}` : ''}
                                      {part.uri ? ` · ${part.uri}` : ''}]
                                    </small>
                                  ) : (
                                    <>
                                      <small className="mcp-extra-meta">
                                        {part.type}
                                        {part.mimeType ? ` · ${part.mimeType}` : ''}
                                        {part.uri ? ` · ${part.uri}` : ''}
                                        {part.truncated ? ' · 已截断' : ''}
                                      </small>
                                      <pre className="lib-source mcp-extra-pre">
                                        {part.text ?? ''}
                                      </pre>
                                    </>
                                  )}
                                </div>
                              ))
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          {activeCall ? (
            <div className="dt-detail page-mcp-call">
              <div className="between">
                <h3>
                  调用工具 · <code>{activeCall.tool}</code>
                </h3>
                <button
                  type="button"
                  className="icon"
                  aria-label="关闭调用面板"
                  title="关闭调用面板"
                  onClick={() => setCallState(null)}
                >
                  <X size={15} />
                </button>
              </div>
              {activeCall.error ? (
                <p className="page-notice page-notice--error" role="alert">
                  {activeCall.error}
                </p>
              ) : null}
              {!mcpEnabled ? (
                <p className="cat-notice warn" role="status">
                  当前 mcpClient=false：仅保存配置，未接入会话工具，此面板不会执行工具调用或生成调用结果。
                </p>
              ) : !connected ? (
                <p className="cat-notice warn" role="status">
                  {probe
                    ? '连接未接通：请检查配置后重新检测连接，再执行工具调用。'
                    : '尚未检测连接：请先检测连接并同步工具，再执行工具调用。'}
                </p>
              ) : null}
              <div className="page-form-grid">
                <label className="cat-field">
                  <span>调用目标</span>
                  <select
                    value={activeCall.targetKey}
                    onChange={(event) =>
                      setCallState((current) =>
                        current ? { ...current, targetKey: event.target.value } : current,
                      )
                    }
                    disabled={activeCall.loading}
                  >
                    {targets.length === 0 ? <option value="">没有可用目标</option> : null}
                    {targets.map((target) => (
                      <option key={targetKeyOf(target)} value={targetKeyOf(target)}>
                        {target.name} · {target.kind}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="cat-field">
                  <span>关联项目</span>
                  <div className="page-inline-checks" role="group" aria-label="调用关联项目">
                    {projects.length === 0 ? (
                      <small>没有项目（可空）</small>
                    ) : (
                      projects.map((project) => (
                        <label className="cat-check" key={project.id}>
                          <input
                            type="checkbox"
                            checked={activeCall.projectIds.includes(project.id)}
                            disabled={activeCall.loading}
                            onChange={(event) =>
                              setCallState((current) =>
                                current
                                  ? {
                                      ...current,
                                      projectIds: event.target.checked
                                        ? current.projectIds.includes(project.id)
                                          ? current.projectIds
                                          : [...current.projectIds, project.id]
                                        : current.projectIds.filter((id) => id !== project.id),
                                    }
                                  : current,
                              )
                            }
                          />
                          {project.name} <small>{project.code}</small>
                        </label>
                      ))
                    )}
                  </div>
                </div>
                <label className="cat-field page-span-2">
                  <span>参数（JSON 对象）</span>
                  <textarea
                    className="page-mono-input"
                    rows={3}
                    value={activeCall.argsText}
                    onChange={(event) =>
                      setCallState((current) =>
                        current
                          ? { ...current, argsText: event.target.value, error: '', result: null }
                          : current,
                      )
                    }
                    disabled={activeCall.loading}
                    spellCheck={false}
                    placeholder='{"query": "订单"}'
                  />
                </label>
              </div>
              <div className="dt-wrap page-auto-run-actions">
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => void submitCall(server)}
                  disabled={
                    activeCall.loading ||
                    !mcpEnabled ||
                    !connected ||
                    !activeCall.targetKey ||
                    !conversationId ||
                    !server.enabled ||
                    server.available === false
                  }
                >
                  {activeCall.loading ? (
                    <Loader2 className="page-spin" size={14} />
                  ) : (
                    <Play size={14} />
                  )}
                  {activeCall.loading
                    ? '调用中…'
                    : connected
                      ? '执行调用'
                      : '未接通，无法调用'}
                </button>
                {activeCall.result ? (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void refreshCallResult()}
                    disabled={activeCall.loading}
                  >
                    <RefreshCw size={14} />
                    刷新结果
                  </button>
                ) : null}
                <small className="page-inline-note">
                  {!mcpEnabled
                    ? '当前 mcpClient=false：仅保存配置，未接入会话工具，调用已禁用。'
                    : connected
                      ? '调用前会校验工具授权、连接修订与目标范围。'
                      : '未接通时仅展示配置，不提交调用。'}
                </small>
              </div>
              {activeCall.result ? (
                <div className="page-mcp-result">
                  <div className="chip-row">
                    <Pill
                      tone={
                        activeCall.result.state === 'failed' || activeCall.result.error
                          ? 'warn'
                          : activeCall.result.state === 'completed' || activeCall.result.state === 'succeeded'
                            ? 'ok'
                            : 'info'
                      }
                    >
                      {activeCall.result.state}
                    </Pill>
                    <small className="page-inline-note">
                      调用 {activeCall.result.callId}
                      {typeof activeCall.result.revision === 'number'
                        ? ` · 修订 ${activeCall.result.revision}`
                        : ''}
                    </small>
                  </div>
                  {activeCall.result.error ? (
                    <p className="page-notice page-notice--error">
                      {activeCall.result.error.message ||
                        JSON.stringify(activeCall.result.error)}
                    </p>
                  ) : null}
                  {activeCall.result.preview ? (
                    <pre className="lib-source">{activeCall.result.preview}</pre>
                  ) : !activeCall.result.error ? (
                    <p className="page-muted">调用已受理，可点击「刷新结果」查看输出。</p>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
        <div className="lib-footer">
          <small role="status">
            {mcpBusy
              ? '处理中…'
              : !mcpEnabled
                ? '当前 mcpClient=false：仅保存配置，未接入会话工具；检测、同步、授权与调用均禁用。'
                : connected
                  ? '新工具默认未授权；授权后可在此试用并查看结果，结果需手动引用到会话。'
                  : probe
                    ? '连接未接通：请检查配置并重新检测连接；当前不会执行工具调用。'
                    : '尚未检测连接：点击「检测连接」或「同步工具」建立会话后即可授权和调用。'}
          </small>
        </div>
      </>
    )
  }

  const revealKey =
    section === 'plugins'
      ? 'plugins'
      : section === 'skills'
        ? editor && editorOpen
          ? 'skill-editor'
          : filter === 'discover'
            ? `discover-${selectedCandidate?.candidateId ?? 'none'}`
            : `skill-${selectedSkill?.id ?? 'none'}-${filter}`
        : mcpEditor
          ? 'mcp-editor'
          : `mcp-${selectedServer?.id ?? 'none'}-${filter}`

  const renderMain = (): ReactNode => {
    if (section === 'plugins') return <PluginsMarketplace />
    if (section === 'skills') {
      if (editor && editorOpen) return renderSkillEditor(editor)
      if (filter === 'discover') return renderCandidateDetail()
      return renderSkillDetail()
    }
    if (mcpEditor) return renderMcpEditor()
    return renderMcpDetail()
  }

  return (
    <PageDialog className="skill-library" labelledBy="prefTitle" title="技能库">
      <div className="modal-body">
        <div className="lib-shell">
          <nav
            className={`lib-nav${section === 'plugins' ? ' lib-nav--plugins' : ''}`}
            aria-label="技能库"
          >
            <button type="button" className="lib-return" onClick={actions.closePage}>
              <ArrowLeft size={16} />
              返回工作区
              <kbd>Esc</kbd>
            </button>
            <div className="lib-tabs lib-tabs--three" role="group" aria-label="技能库分类">
              <button
                type="button"
                aria-pressed={section === 'skills'}
                onClick={() => switchSection('skills')}
              >
                <Sparkles size={16} />
                Skills
              </button>
              <button
                type="button"
                aria-pressed={section === 'mcp'}
                onClick={() => switchSection('mcp')}
              >
                <Plug size={16} />
                MCP 服务器
              </button>
              <button
                type="button"
                aria-pressed={section === 'plugins'}
                onClick={() => switchSection('plugins')}
              >
                <Store size={16} />
                插件市场
              </button>
            </div>
            {section === 'plugins' ? (
              <details className="plg-nav-note">
                <summary className="plg-nav-summary">
                  <span className="plg-nav-badge">
                    <Store size={13} aria-hidden="true" />
                    内置插件
                  </span>
                  <span className="plg-nav-more">
                    安装规则
                    <ChevronDown size={13} aria-hidden="true" />
                  </span>
                </summary>
                <div className="plg-nav-body">
                  <p>插件清单内置且只读，安装只写入技能库与停用的 MCP 预设，不下载或执行远程代码。</p>
                  <ul>
                    <li>
                      <Sparkles size={13} aria-hidden="true" />
                      随包技能安装即启用，可随插件一键启停
                    </li>
                    <li>
                      <Plug size={13} aria-hidden="true" />
                      MCP 预设默认停用，需补全后手动启用
                    </li>
                    <li>
                      <Trash2 size={13} aria-hidden="true" />
                      卸载仅移除未修改的随包资源，保留自建内容
                    </li>
                  </ul>
                </div>
              </details>
            ) : (
              <>
              <label className="pref-search">
                <Search size={16} />
                <input
                  type="search"
                  value={query}
                  onChange={(event) => {
                    if (linkedSkill) setSelectedSkillId(null)
                    setQuery(event.target.value)
                  }}
                  placeholder={section === 'skills' ? '搜索技能或命令' : '搜索服务器或工具'}
                  aria-label={section === 'skills' ? '搜索技能或命令' : '搜索服务器或工具'}
                  autoComplete="off"
                />
              </label>
              <div className="lib-filters">
                <select
                  value={filter}
                  onChange={(event) => changeFilter(event.target.value)}
                  aria-label="筛选范围"
                >
                  {(section === 'skills' ? SKILL_FILTERS : MCP_FILTERS).map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="icon"
                  aria-label={refreshTitle}
                  title={refreshTitle}
                  onClick={refreshCurrent}
                  disabled={filteredIndexBusy}
                >
                  <RefreshCw size={15} className={filteredIndexBusy ? 'page-spin' : undefined} />
                </button>
                {!conversationId ? <small className="page-inline-note">未打开会话</small> : null}
              </div>
              <div
                ref={libraryIndexRef}
                className="lib-index"
                tabIndex={-1}
                aria-label={section === 'skills' ? '技能目录' : 'MCP 服务器目录'}
              >
                {renderIndex()}
              </div>
              {section === 'skills' && editor && !editorOpen ? (
                <button
                  type="button"
                  className="lib-resume"
                  onClick={() => setEditorOpen(true)}
                >
                  <Pencil size={15} />
                  继续编辑草稿
                </button>
              ) : null}
              <div className="lib-add">
                {section === 'skills' ? (
                  <>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => openSkillEditor('source')}
                      disabled={!skillsEnabled || !!busy}
                    >
                      <Upload size={15} />
                      导入 .md
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => openSkillEditor('form')}
                      disabled={!skillsEnabled || !!busy}
                    >
                      <Plus size={15} />
                      新建技能
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn"
                    onClick={openMcpCreate}
                    disabled={!!mcpBusy || mcpEditor}
                  >
                    <Plus size={15} />
                    添加服务器
                  </button>
                )}
              </div>
              </>
            )}
          </nav>
          <div className="lib-main page-reveal" key={`${revealKey}-${revealTick}`}>
            {renderMain()}
          </div>
        </div>
      </div>
    </PageDialog>
  )
}
