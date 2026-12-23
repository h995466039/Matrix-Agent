import {
  useCallback,
  useEffect,
  useMemo,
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
import { LoadingLine, Pill, PrefSwitch, useIdempotencyKey, type PillTone } from '../ui'

type ReasoningEffort = NonNullable<StudioCatalogModelInput['reasoningEffort']>

const HARNESS_OPTIONS: StudioProfileHarness[] = ['PI', 'DSH', 'OPENCODE']
const BUILTIN_PROFILE_IDS = new Set(['ag-qh', 'ag-zy', 'bot-release', 'bot-review', 'matrix'])

const PERMISSION_OPTIONS: Array<{ value: StudioAgentPermission; label: string }> = [
  { value: 'read', label: '只读' },
  { value: 'ask', label: '按需审批' },
  { value: 'workspace', label: '工作区' },
]

const TEMPLATE_OPTIONS: Array<{ value: StudioBotTemplate; label: string }> = [
  { value: 'blank', label: '空白' },
  { value: 'review', label: '审阅' },
  { value: 'release', label: '发布' },
  { value: 'daily', label: '日常' },
]

const TOOL_OPTIONS: Array<{ value: StudioBotTool; label: string; hint: string }> = [
  { value: 'files', label: '读取文件', hint: '项目引用和文件附件' },
  { value: 'images', label: '图片输入', hint: '需要图文模型' },
  { value: 'checks', label: '运行检查', hint: '执行测试与检查' },
  { value: 'preview', label: '预览', hint: '本地预览页面' },
  { value: 'write', label: '写入', hint: '需同时启用读取文件' },
]

const PROTOCOL_OPTIONS: Array<{ value: StudioProviderProtocol; label: string }> = [
  { value: 'openai-compatible', label: 'OpenAI 兼容' },
  { value: 'anthropic', label: 'Anthropic Messages' },
  { value: 'gemini', label: 'Google Gemini' },
  { value: 'ollama', label: 'Ollama' },
]

const EFFORT_OPTIONS: Array<{ value: ReasoningEffort; label: string }> = [
  { value: 'auto', label: '自动' },
  { value: 'low', label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' },
]

function templateLabel(template?: string | null): string {
  return TEMPLATE_OPTIONS.find((item) => item.value === template)?.label ?? template ?? '空白'
}

function permissionLabel(permission?: string | null): string {
  return PERMISSION_OPTIONS.find((item) => item.value === permission)?.label ?? permission ?? '按需审批'
}

function protocolLabel(protocol: string): string {
  return PROTOCOL_OPTIONS.find((item) => item.value === protocol)?.label ?? protocol
}

function credentialLabel(state?: string | null): string {
  if (state === 'ready') return '已就绪'
  if (state === 'missing') return '缺少凭据'
  if (state === 'unneeded') return '无需凭据'
  return state || '未知'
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
  if (state === 'failed') return '失败'
  return state || '未知'
}

function formatContextWindow(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '—'
  return `${tokens.toLocaleString('zh-CN')} tokens`
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && !!url.hostname
  } catch {
    return false
  }
}

/* -------------------------------------------------------------------------- */
/* Agents & Bots                                                              */
/* -------------------------------------------------------------------------- */

export function ProfilesSettings({ kind }: { kind: StudioProfileKind }) {
  const actions = useStudioActions()
  const projects = useStudio((s) => s.projects)
  const [items, setItems] = useState<StudioProfileItem[]>([])
  const [models, setModels] = useState<StudioCatalogModelItem[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<'all' | 'on' | 'off'>('all')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [busy, setBusy] = useState('')
  const [editing, setEditing] = useState<'new' | string | null>(null)
  const [removing, setRemoving] = useState(false)

  const [requests, setRequests] = useState<StudioProfileRequestItem[]>([])
  const [requestsLoading, setRequestsLoading] = useState(false)
  const [requestsError, setRequestsError] = useState('')
  const [requestsTick, setRequestsTick] = useState(0)

  const [name, setName] = useState('')
  const [bio, setBio] = useState('')
  const [harness, setHarness] = useState<StudioProfileHarness>('PI')
  const [permission, setPermission] = useState<StudioAgentPermission>('ask')
  const [template, setTemplate] = useState<StudioBotTemplate>('blank')
  const [tools, setTools] = useState<StudioBotTool[]>(['files'])
  const [projectIds, setProjectIds] = useState<string[]>([])
  const [modelId, setModelId] = useState('')
  const [enabled, setEnabled] = useState(true)
  const [formError, setFormError] = useState('')
  const keys = useIdempotencyKey('studio-profile')

  const noun = kind === 'bot' ? 'Bot' : 'Agent'

  const load = useCallback(
    async (quiet = false) => {
      if (!quiet) setLoading(true)
      try {
        const [profileResult, modelResult] = await Promise.all([
          listStudioProfiles({ kind }),
          listStudioModels().catch(() => ({ items: [] as StudioCatalogModelItem[] })),
        ])
        setItems(Array.isArray(profileResult.items) ? profileResult.items : [])
        setModels(Array.isArray(modelResult.items) ? modelResult.items : [])
        setLoadError('')
      } catch (caught) {
        const message = errorText(caught)
        setLoadError(message)
        if (!quiet) actions.showToast('加载失败', message, 'error')
      } finally {
        if (!quiet) setLoading(false)
      }
    },
    [kind, actions],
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
      return [item.name, item.bio, item.harness ?? '', item.template ?? '', item.id]
        .join(' ')
        .toLowerCase()
        .includes(term)
    })
  }, [items, query, filter])

  const selected = useMemo(
    () => visible.find((item) => item.id === selectedId) ?? visible[0] ?? null,
    [visible, selectedId],
  )

  const selectedProfileId = selected?.id ?? ''
  useEffect(() => {
    let cancelled = false
    if (!selectedProfileId) {
      setRequests([])
      setRequestsError('')
      setRequestsLoading(false)
      return
    }
    setRequestsLoading(true)
    setRequestsError('')
    listStudioProfileRequests(selectedProfileId)
      .then((result) => {
        if (!cancelled) setRequests(Array.isArray(result.items) ? result.items : [])
      })
      .catch((caught) => {
        if (!cancelled) {
          setRequests([])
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
    setName(profile?.name ?? '')
    setBio(profile?.bio ?? '')
    setHarness(profile?.harness ?? 'PI')
    setPermission(profile?.permission ?? 'ask')
    setTemplate(profile?.template ?? 'blank')
    setTools(profile ? [...(profile.tools ?? [])] : ['files'])
    setProjectIds(profile?.projectIds ?? [])
    setModelId(profile?.modelId ?? '')
    setEnabled(profile?.enabled ?? true)
    setFormError('')
  }

  const openCreate = () => {
    fillForm()
    setEditing('new')
    setRemoving(false)
  }

  const openEdit = (profile: StudioProfileItem) => {
    setSelectedId(profile.id)
    fillForm(profile)
    setEditing(profile.id)
    setRemoving(false)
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
    if (!nameValue) {
      setFormError('请填写名称。')
      return
    }
    if (nameValue.length > 40) {
      setFormError('名称最多 40 个字符。')
      return
    }
    if (!bioValue) {
      setFormError('请填写职责或提示词。')
      return
    }
    if (bioValue.length > 600) {
      setFormError('职责最多 600 个字符。')
      return
    }
    if (kind === 'bot' && tools.includes('write') && !tools.includes('files')) {
      setFormError('启用写入时必须同时启用读取文件。')
      return
    }
    setBusy('save')
    setFormError('')
    try {
      const shared = {
        name: nameValue,
        bio: bioValue,
        modelId: modelId || null,
        enabled,
        ...(kind === 'agent'
          ? { harness, permission }
          : { template, tools, projectIds }),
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
        actions.showToast('角色已保存', result.item.name, 'ok')
      }
      const wasEdit = editing && editing !== 'new' ? editing : null
      setEditing(null)
      setRemoving(false)
      await load(true)
      await actions.refreshTargets()
      if (wasEdit) setRequestsTick((tick) => tick + 1)
    } catch (caught) {
      const message = errorText(caught)
      setFormError(message)
      actions.showToast('保存失败', message, 'error')
      if ((caught as { status?: number }).status === 409) void load(true)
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
    if (busy) return
    setBusy(`delete:${profile.id}`)
    try {
      await deleteStudioProfile(profile.id, profile.version, newClientKey('studio-profile'))
      setRemoving(false)
      if (selectedId === profile.id) setSelectedId(null)
      if (editing === profile.id) setEditing(null)
      await load(true)
      await actions.refreshTargets()
      actions.showToast('角色已删除', profile.name, 'ok')
    } catch (caught) {
      actions.showToast('删除失败', errorText(caught), 'error')
      void load(true)
    } finally {
      setBusy('')
    }
  }

  async function answerRequest(
    profileId: string,
    request: StudioProfileRequestItem,
    option: string,
  ) {
    if (busy) return
    setBusy(`answer:${request.id}`)
    try {
      const result = await answerStudioProfileRequest(
        profileId,
        request.id,
        { expectedVersion: request.version, optionId: option },
        newClientKey('studio-answer'),
      )
      actions.showToast(
        '已答复请求',
        `会话 ${result.conversationId} · 回合 ${result.turnId} · ${result.state}`,
        'ok',
      )
      setRequestsTick((tick) => tick + 1)
      await actions.refreshConversations()
    } catch (caught) {
      actions.showToast('答复失败', errorText(caught), 'error')
      setRequestsTick((tick) => tick + 1)
    } finally {
      setBusy('')
    }
  }

  const pendingRequests = requests.filter((request) => request.state === 'pending')
  const historyRequests = requests.filter((request) => request.state !== 'pending')
  const editingProfile =
    editing && editing !== 'new' ? items.find((item) => item.id === editing) ?? null : null
  const editingBuiltin = !!editingProfile && BUILTIN_PROFILE_IDS.has(editingProfile.id)

  const renderEditor = () => (
    <form className="cat-form pp-editor" onSubmit={submitProfile} autoComplete="off">
      <div className="pp-edit-title">
        <button
          type="button"
          className="icon"
          aria-label="返回角色列表"
          title="返回角色列表"
          onClick={() => {
            setEditing(null)
            setFormError('')
          }}
          disabled={busy === 'save'}
        >
          <ArrowLeft size={16} />
        </button>
        <strong>
          {editing === 'new' ? `新建 ${noun}` : `编辑 ${selected?.name ?? noun}`}
        </strong>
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
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={40}
            required
            readOnly={editingBuiltin}
            placeholder={kind === 'bot' ? '例如 审阅助手' : '例如 知远'}
            disabled={busy === 'save'}
          />
          {editingBuiltin ? <small>内置角色名称不可修改；可调整职责、模型与权限后保存。</small> : null}
        </label>
        {kind === 'agent' ? (
          <label className="cat-field">
            <span>引擎（Harness）</span>
            <select
              value={harness}
              onChange={(event) => setHarness(event.target.value as StudioProfileHarness)}
              disabled={busy === 'save' || editingProfile?.id === 'ag-qh'}
            >
              {HARNESS_OPTIONS.map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <label className="cat-field">
            <span>模板</span>
            <select
              value={template}
              onChange={(event) => setTemplate(event.target.value as StudioBotTemplate)}
              disabled={busy === 'save'}
            >
              {TEMPLATE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <label className="cat-field">
        <span>职责 / 提示词</span>
        <textarea
          rows={4}
          maxLength={600}
          required
          value={bio}
          onChange={(event) => setBio(event.target.value)}
          placeholder="说明该角色的目标、职责和期望的回答或操作方式"
          disabled={busy === 'save'}
        />
      </label>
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
                    type="checkbox"
                    checked={tools.includes(option.value)}
                    onChange={(event) => toggleTool(option.value, event.target.checked)}
                    disabled={busy === 'save'}
                  />
                  {option.label}
                </label>
              ))}
            </div>
          </div>
        )}
      </div>
      {kind === 'bot' ? (
        <div className="cat-field">
          <span>允许访问的项目</span>
          <div className="page-inline-checks" role="group" aria-label="允许访问的项目">
            {projects.length === 0 ? (
              <small>尚未登记项目，未勾选时仅使用对话内容。</small>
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
        <button
          type="button"
          className="btn"
          onClick={() => {
            setEditing(null)
            setFormError('')
          }}
          disabled={busy === 'save'}
        >
          取消
        </button>
        <button type="submit" className="btn primary" disabled={busy === 'save'}>
          {busy === 'save' ? '保存中…' : editing === 'new' ? '创建' : '保存'}
        </button>
      </div>
    </form>
  )

  const renderDetail = (profile: StudioProfileItem) => {
    const linkedModel = models.find((model) => model.id === profile.modelId)
    const allowedProjects = (profile.projectIds ?? [])
      .map((projectId) => projects.find((project) => project.id === projectId)?.name ?? projectId)
      .join('、')
    return (
      <div className="cat-row pp-profile">
        <div className="pp-heading">
          <span className={`avatar ${kind === 'bot' ? 'page-avatar-lilac' : 'page-avatar-blue'}`}>
            {kind === 'bot' ? <Bot size={22} /> : <Users size={22} />}
          </span>
          <div className="stack flex">
            <div className="row">
              <strong>{profile.name}</strong>
              <Pill tone={!profile.enabled ? 'muted' : 'ok'}>
                {profile.enabled ? '已启用' : '已停用'}
              </Pill>
              {kind === 'bot' && !(profile.tools ?? []).includes('files') ? (
                <Pill tone="warn">缺少文件权限</Pill>
              ) : null}
            </div>
            <small>
              /{profile.kind} ·{' '}
              {kind === 'agent'
                ? `${profile.harness ?? 'PI'} · ${permissionLabel(profile.permission)}`
                : `模板 ${templateLabel(profile.template)}`}{' '}
              · v{profile.version}
            </small>
          </div>
          <div className="row">
            <button
              type="button"
              className="btn"
              onClick={() => openEdit(profile)}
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
          {kind === 'agent' ? (
            <>
              <div className="pp-line">
                <span className="pp-key">引擎</span>
                <div className="flex">{profile.harness ?? 'PI'}</div>
              </div>
              <div className="pp-line">
                <span className="pp-key">工程权限</span>
                <div className="flex">{permissionLabel(profile.permission)}</div>
              </div>
              {profile.command ? (
                <div className="pp-line">
                  <span className="pp-key">启动命令</span>
                  <div className="flex">
                    <code>
                      {profile.command} {(profile.args ?? []).join(' ')}
                    </code>
                  </div>
                </div>
              ) : null}
              {profile.cwd ? (
                <div className="pp-line">
                  <span className="pp-key">工作目录</span>
                  <div className="flex">
                    <code>{profile.cwd}</code>
                  </div>
                </div>
              ) : null}
            </>
          ) : (
            <>
              <div className="pp-line">
                <span className="pp-key">模板</span>
                <div className="flex">{templateLabel(profile.template)}</div>
              </div>
              <div className="pp-line">
                <span className="pp-key">可用工具</span>
                <div className="flex">
                  {(profile.tools ?? []).length
                    ? (profile.tools ?? [])
                        .map((tool) => TOOL_OPTIONS.find((option) => option.value === tool)?.label ?? tool)
                        .join('、')
                    : '仅对话'}
                </div>
              </div>
              <div className="pp-line">
                <span className="pp-key">允许项目</span>
                <div className="flex">{allowedProjects || '仅使用对话内容'}</div>
              </div>
            </>
          )}
        </div>

        <h3>
          待处理请求
          {!requestsLoading && pendingRequests.length > 0 ? ` · ${pendingRequests.length}` : ''}
        </h3>
        <div className="pp-box">
          {requestsLoading && requests.length === 0 ? (
            <LoadingLine label="读取请求中…" />
          ) : null}
          {requestsError ? (
            <p className="cat-notice warn" role="status">
              读取请求失败：{requestsError}
            </p>
          ) : null}
          {pendingRequests.map((request) => (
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
              <div className="row page-inline-checks">
                {request.options.map((option, index) => (
                  <button
                    key={`${request.id}-${index}-${option}`}
                    type="button"
                    className={index === 0 ? 'btn primary' : 'btn'}
                    disabled={!!busy}
                    onClick={() => void answerRequest(profile.id, request, option)}
                  >
                    {busy === `answer:${request.id}` && index === 0 ? (
                      <Loader2 className="page-spin" size={14} />
                    ) : null}
                    {option}
                  </button>
                ))}
              </div>
            </div>
          ))}
          {!requestsLoading && !requestsError && pendingRequests.length === 0 ? (
            <p className="pp-empty">目前没有待处理请求。</p>
          ) : null}
          {historyRequests.length > 0 ? (
            <details className="pp-permissions">
              <summary>历史请求 · {historyRequests.length}</summary>
              {historyRequests.map((request) => (
                <div className="pp-line" key={request.id}>
                  <span className="flex">{request.question}</span>
                  <small>{request.state}</small>
                </div>
              ))}
            </details>
          ) : null}
        </div>

        <div className="pp-actions">
          <button
            type="button"
            className="btn"
            onClick={() => void toggleEnabled(profile)}
            disabled={!!busy}
          >
            {profile.enabled ? '停用' : '启用'}
          </button>
          <span className="flex" />
          {removing ? (
            <>
              <span className="warn">确认删除「{profile.name}」？</span>
              <button
                type="button"
                className="btn"
                onClick={() => setRemoving(false)}
                disabled={!!busy}
              >
                取消
              </button>
              <button
                type="button"
                className="btn page-danger"
                onClick={() => void removeProfile(profile)}
                disabled={!!busy}
              >
                {busy === `delete:${profile.id}` ? '删除中…' : '确认删除'}
              </button>
            </>
          ) : BUILTIN_PROFILE_IDS.has(profile.id) ? (
            <small className="page-inline-note">内置角色不可删除，可停用。</small>
          ) : (
            <button
              type="button"
              className="btn page-danger"
              onClick={() => setRemoving(true)}
              disabled={!!busy}
            >
              <Trash2 size={14} />
              删除
            </button>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="cat-page pp-page" data-page={kind === 'bot' ? 'bots' : 'agents'}>
      <div className="pp-index">
        <div className="pp-tools">
          <label className="pp-search">
            <Search size={15} />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={`搜索${noun}`}
              aria-label={`搜索${noun}`}
              autoComplete="off"
            />
          </label>
          <div className="between">
            <select
              className="pp-filter"
              value={filter}
              onChange={(event) => setFilter(event.target.value as 'all' | 'on' | 'off')}
              aria-label="筛选角色"
            >
              <option value="all">全部</option>
              <option value="on">已启用</option>
              <option value="off">已停用</option>
            </select>
            <button type="button" className="btn" onClick={openCreate}>
              <Plus size={14} />
              新建 {noun}
            </button>
          </div>
        </div>
        <div className="pp-list" aria-label={`${noun} 目录`}>
          {visible.map((item) => {
            const current = !editing && selected?.id === item.id
            return (
              <div className={`pp-entry ${current ? 'pp-selected' : ''}`} key={item.id}>
                <button
                  type="button"
                  className="pp-pick"
                  aria-current={current ? 'true' : undefined}
                  title={`${item.name} · ${item.enabled ? '已启用' : '已停用'}`}
                  onClick={() => {
                    setSelectedId(item.id)
                    setEditing(null)
                    setRemoving(false)
                  }}
                >
                  <span className={`avatar ${kind === 'bot' ? 'page-avatar-lilac' : 'page-avatar-blue'}`}>
                    {kind === 'bot' ? <Bot size={16} /> : <Users size={16} />}
                  </span>
                  <span className="stack flex">
                    <b className="ellipsis">{item.name}</b>
                    <small className="ellipsis">
                      {item.enabled
                        ? kind === 'agent'
                          ? `${item.harness ?? 'PI'} · Agent`
                          : `Bot · ${templateLabel(item.template)}`
                        : '已停用'}
                    </small>
                  </span>
                </button>
                <button
                  type="button"
                  className="icon pp-quick"
                  title="编辑"
                  aria-label={`编辑 ${item.name}`}
                  onClick={() => openEdit(item)}
                >
                  <Pencil size={14} />
                </button>
              </div>
            )
          })}
          {!loading && visible.length === 0 ? (
            <p className="pp-empty">
              {items.length ? `没有匹配的${noun}` : `暂无 ${noun}，点击上方按钮新建。`}
            </p>
          ) : null}
          {loading && items.length === 0 ? <LoadingLine label="加载角色…" /> : null}
        </div>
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
          {editing !== null ? (
            renderEditor()
          ) : selected ? (
            renderDetail(selected)
          ) : loading ? (
            <LoadingLine label="加载角色…" />
          ) : (
            <div className="page-empty">
              {kind === 'bot' ? <Bot size={24} /> : <Users size={24} />}
              <b>还没有 {noun}</b>
              <span>创建后可在这里管理启用状态、默认模型与可用工具。</span>
              <button type="button" className="btn primary" onClick={openCreate}>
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
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<'all' | 'on' | 'off' | 'vision' | 'reasoning'>('all')
  const [busy, setBusy] = useState('')
  const [editing, setEditing] = useState<'new' | string | null>(null)
  const [formError, setFormError] = useState('')

  const [fProviderId, setFProviderId] = useState('')
  const [fCode, setFCode] = useState('')
  const [fName, setFName] = useState('')
  const [fContextWindow, setFContextWindow] = useState('128000')
  const [fVision, setFVision] = useState(false)
  const [fReasoning, setFReasoning] = useState(true)
  const [fEffort, setFEffort] = useState<ReasoningEffort>('auto')
  const [fEnabled, setFEnabled] = useState(true)
  const keys = useIdempotencyKey('studio-model')

  const load = useCallback(
    async (quiet = false) => {
      if (!quiet) setLoading(true)
      try {
        const [modelResult, providerResult] = await Promise.all([
          listStudioModels(),
          listStudioProviders().catch(() => ({ items: [] as StudioProviderItem[] })),
        ])
        setItems(Array.isArray(modelResult.items) ? modelResult.items : [])
        setProviders(Array.isArray(providerResult.items) ? providerResult.items : [])
        setLoadError('')
      } catch (caught) {
        const message = errorText(caught)
        setLoadError(message)
        if (!quiet) actions.showToast('加载模型失败', message, 'error')
      } finally {
        if (!quiet) setLoading(false)
      }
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
      return [model.name, model.code, model.id, model.provider, provider?.name ?? '']
        .join(' ')
        .toLowerCase()
        .includes(term)
    })
  }, [items, query, filter, providerMap])

  const openCreate = () => {
    const defaultProvider = providers.find((provider) => provider.enabled) ?? providers[0]
    setEditing('new')
    setFormError('')
    setFProviderId(defaultProvider?.id ?? '')
    setFCode('')
    setFName('')
    setFContextWindow('128000')
    setFVision(false)
    setFReasoning(true)
    setFEffort('auto')
    setFEnabled(true)
  }

  const openEdit = (model: StudioCatalogModelItem) => {
    setEditing(model.id)
    setFormError('')
    setFProviderId(model.providerId)
    setFCode(model.code)
    setFName(model.name)
    setFContextWindow(String(model.contextWindow))
    setFVision(model.vision)
    setFReasoning(model.reasoning)
    setFEffort((model.reasoningEffort as ReasoningEffort | null | undefined) ?? 'auto')
    setFEnabled(model.enabled)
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
          ...(fReasoning ? { reasoningEffort: fEffort } : {}),
          enabled: fEnabled,
        }
        const result = await createStudioModel(payload, keys.keyFor(JSON.stringify(payload)))
        keys.reset()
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
          reasoningEffort: fReasoning ? fEffort : null,
        }
        const result = await updateStudioModel(
          target.id,
          payload,
          keys.keyFor(JSON.stringify([target.id, payload])),
        )
        keys.reset()
        actions.showToast('模型已保存', result.item.name, 'ok')
      }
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
      actions.showToast('操作失败', errorText(caught), 'error')
      void load(true)
    } finally {
      setBusy('')
    }
  }

  async function probeModel(model: StudioCatalogModelItem) {
    if (busy) return
    setBusy(`probe:${model.id}`)
    try {
      const result = await probeStudioModel(
        model.id,
        { version: model.version },
        newClientKey('studio-model-probe'),
      )
      const state = result.model.probe?.state
      const ok = state === 'ok'
      actions.showToast(
        ok ? '模型探测通过' : '模型探测未通过',
        result.model.probe?.reason || `${result.model.name} · ${probeStateLabel(state)}`,
        ok ? 'ok' : 'warn',
      )
      await load(true)
      await actions.refreshTargets()
    } catch (caught) {
      actions.showToast('探测失败', errorText(caught), 'error')
      void load(true)
    } finally {
      setBusy('')
    }
  }

  const editingModel = editing && editing !== 'new' ? items.find((item) => item.id === editing) : null
  const canCreate = providers.length > 0

  return (
    <div className="cat-page">
      <div className="page-toolbar">
        <label className="page-search">
          <Search size={15} />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索模型名称、模型 ID 或供应商"
            aria-label="搜索模型"
          />
        </label>
        <select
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
        <button type="button" className="icon" aria-label="刷新模型" title="刷新模型" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={15} className={loading ? 'page-spin' : undefined} />
        </button>
        <button
          type="button"
          className="btn primary"
          onClick={openCreate}
          disabled={!canCreate || editing !== null || !!busy}
          title={canCreate ? '登记新模型' : '请先在「供应商」中添加供应商'}
        >
          <Plus size={14} />
          添加模型
        </button>
      </div>

      {loadError ? (
        <p className="cat-notice warn" role="alert">
          加载失败：{loadError}{' '}
          <button type="button" className="btn" onClick={() => void load()}>
            重试
          </button>
        </p>
      ) : null}

      {editing !== null ? (
        <form className="cat-form page-form-card" onSubmit={submitModel} autoComplete="off">
          <div className="between">
            <h3>{editing === 'new' ? '添加模型' : `编辑模型 · ${editingModel?.name ?? ''}`}</h3>
            <button
              type="button"
              className="icon"
              aria-label="收起表单"
              title="收起表单"
              onClick={() => {
                setEditing(null)
                setFormError('')
              }}
              disabled={busy === 'save'}
            >
              <X size={16} />
            </button>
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
                {providers.map((provider) => (
                  <option key={provider.id} value={provider.id}>
                    {provider.name} · {protocolLabel(provider.protocol)}
                  </option>
                ))}
              </select>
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
                value={fEffort}
                onChange={(event) => setFEffort(event.target.value as ReasoningEffort)}
                disabled={!fReasoning || busy === 'save'}
              >
                {EFFORT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="cat-footer">
            <button
              type="button"
              className="btn"
              onClick={() => {
                setEditing(null)
                setFormError('')
              }}
              disabled={busy === 'save'}
            >
              取消
            </button>
            <button type="submit" className="btn primary" disabled={busy === 'save'}>
              {busy === 'save' ? '保存中…' : editing === 'new' ? '登记模型' : '保存'}
            </button>
          </div>
        </form>
      ) : null}

      {!canCreate ? (
        <p className="cat-notice warn">
          尚未添加供应商。请先在「供应商」分类中添加并启用一个供应商，再登记或探测模型。
        </p>
      ) : null}

      {loading && items.length === 0 ? (
        <LoadingLine label="加载模型目录…" />
      ) : visible.length === 0 ? (
        <div className="page-empty">
          <Cpu size={22} />
          <b>{items.length ? '没有匹配的模型' : '暂无模型'}</b>
          <span>
            {items.length
              ? '调整搜索词或筛选条件。'
              : '通过供应商探测自动导入，或手动登记模型 ID 与能力。'}
          </span>
          {!items.length && canCreate ? (
            <button type="button" className="btn primary" onClick={openCreate}>
              <Plus size={14} />
              添加模型
            </button>
          ) : null}
        </div>
      ) : (
        <div className="pref-group">
          {visible.map((model) => {
            const provider = providerMap.get(model.providerId)
            const probe = model.probe
            return (
              <div className="cat-row" key={model.id}>
                <span className="avatar page-avatar-blue">
                  <Cpu size={16} />
                </span>
                <div className="flex stack page-row-main">
                  <div className="row page-row-title">
                    <b>{model.name}</b>
                    <code className="page-code-inline">{model.code}</code>
                    <Pill tone={model.enabled ? 'ok' : 'muted'}>
                      {model.enabled ? '已启用' : '已停用'}
                    </Pill>
                  </div>
                  <small>
                    {provider?.name ?? model.provider ?? model.providerId} ·{' '}
                    {model.vision ? '图文' : '仅文本'} · 上下文{' '}
                    {formatContextWindow(model.contextWindow)}
                  </small>
                  <div className="chip-row">
                    <Pill tone={probeStateTone(probe?.state)}>
                      探测：{probeStateLabel(probe?.state)}
                    </Pill>
                    <Pill tone={credentialTone(model.credentialState)}>
                      凭据：{credentialLabel(model.credentialState)}
                    </Pill>
                    {model.reasoning ? (
                      <Pill tone="info">
                        可调推理
                        {model.reasoningEffort ? ` · ${model.reasoningEffort}` : ''}
                      </Pill>
                    ) : (
                      <Pill tone="muted">固定推理</Pill>
                    )}
                    <small className="page-inline-note">v{model.version}</small>
                    {probe?.reason ? (
                      <span className="page-inline-note">{probe.reason}</span>
                    ) : null}
                  </div>
                </div>
                <div className="cat-actions page-row-actions">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void probeModel(model)}
                    disabled={!!busy}
                    title="检测模型连通性与实际能力"
                  >
                    {busy === `probe:${model.id}` ? (
                      <Loader2 className="page-spin" size={14} />
                    ) : (
                      <Activity size={14} />
                    )}
                    {busy === `probe:${model.id}` ? '探测中…' : '探测'}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => openEdit(model)}
                    disabled={!!busy}
                  >
                    <Pencil size={14} />
                    编辑
                  </button>
                  <PrefSwitch
                    checked={model.enabled}
                    label={model.enabled ? `停用模型 ${model.name}` : `启用模型 ${model.name}`}
                    onChange={() => void toggleModel(model)}
                    disabled={!!busy}
                  />
                </div>
              </div>
            )
          })}
        </div>
      )}
      <p className="page-muted" style={{ marginTop: 12 }}>
        共 {items.length} 个模型{query || filter !== 'all' ? `，当前显示 ${visible.length} 个` : ''}。模型或供应商变更后会刷新新会话可选目标。
      </p>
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
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<'all' | 'on' | 'off' | 'ready'>('all')
  const [busy, setBusy] = useState('')
  const [editing, setEditing] = useState<'new' | string | null>(null)
  const [removingId, setRemovingId] = useState<string | null>(null)
  const [probe, setProbe] = useState<ProbeState | null>(null)
  const [testResults, setTestResults] = useState<Record<string, StudioProviderTestResult>>({})
  const [formError, setFormError] = useState('')

  const [fName, setFName] = useState('')
  const [fProtocol, setFProtocol] = useState<StudioProviderProtocol>('openai-compatible')
  const [fEndpoint, setFEndpoint] = useState('')
  const [fCredentialRef, setFCredentialRef] = useState('')
  const [fEnabled, setFEnabled] = useState(true)
  const keys = useIdempotencyKey('studio-provider')

  const load = useCallback(
    async (quiet = false) => {
      if (!quiet) setLoading(true)
      try {
        const [providerResult, modelResult] = await Promise.all([
          listStudioProviders(),
          listStudioModels().catch(() => ({ items: [] as StudioCatalogModelItem[] })),
        ])
        setProviders(Array.isArray(providerResult.items) ? providerResult.items : [])
        setModels(Array.isArray(modelResult.items) ? modelResult.items : [])
        setLoadError('')
      } catch (caught) {
        const message = errorText(caught)
        setLoadError(message)
        if (!quiet) actions.showToast('加载供应商失败', message, 'error')
      } finally {
        if (!quiet) setLoading(false)
      }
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
      return [provider.name, provider.protocol, provider.endpoint, provider.id, provider.credentialState]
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
    setFName('')
    setFProtocol('openai-compatible')
    setFEndpoint('')
    setFCredentialRef('')
    setFEnabled(true)
  }

  const openEdit = (provider: StudioProviderItem) => {
    setEditing(provider.id)
    setFormError('')
    setFName(provider.name)
    setFProtocol((provider.protocol as StudioProviderProtocol) ?? 'openai-compatible')
    setFEndpoint(provider.endpoint)
    setFCredentialRef('')
    setFEnabled(provider.enabled)
  }

  async function submitProvider(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const name = fName.trim()
    const endpoint = fEndpoint.trim()
    if (!name || name.length > 80) {
      setFormError('请填写 1 到 80 个字符的供应商名称。')
      return
    }
    if (!endpoint || !isHttpUrl(endpoint)) {
      setFormError('请填写完整的 HTTP(S) 服务地址，例如 https://api.example.com/v1。')
      return
    }
    if (fCredentialRef.trim().length > 200) {
      setFormError('凭据引用名称过长。')
      return
    }
    const credentialRef = fCredentialRef.trim()
    setBusy('save')
    setFormError('')
    try {
      if (editing === 'new') {
        const payload = {
          name,
          protocol: fProtocol,
          endpoint,
          ...(credentialRef ? { credentialRef } : {}),
          enabled: fEnabled,
        }
        const result = await createStudioProvider(payload, keys.keyFor(JSON.stringify(payload)))
        keys.reset()
        actions.showToast('供应商已添加', `${result.item.name} · ${protocolLabel(result.item.protocol)}`, 'ok')
      } else {
        const target = providers.find((item) => item.id === editing)
        if (!target) throw new Error('供应商已不存在，请刷新后重试。')
        const payload: StudioProviderUpdateInput = {
          expectedVersion: target.version,
          name,
          protocol: fProtocol,
          endpoint,
          enabled: fEnabled,
          ...(credentialRef ? { credentialRef } : {}),
        }
        const result = await updateStudioProvider(
          target.id,
          payload,
          keys.keyFor(JSON.stringify([target.id, payload])),
        )
        keys.reset()
        if (probe?.providerId === target.id) setProbe(null)
        actions.showToast('供应商已保存', result.item.name, 'ok')
      }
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

  async function toggleProvider(provider: StudioProviderItem) {
    if (busy) return
    setBusy(`toggle:${provider.id}`)
    try {
      await updateStudioProvider(
        provider.id,
        { expectedVersion: provider.version, enabled: !provider.enabled },
        newClientKey('studio-provider'),
      )
      await load(true)
      await actions.refreshTargets()
      actions.showToast(provider.enabled ? '供应商已停用' : '供应商已启用', provider.name, 'ok')
    } catch (caught) {
      actions.showToast('操作失败', errorText(caught), 'error')
      void load(true)
    } finally {
      setBusy('')
    }
  }

  async function testProvider(provider: StudioProviderItem) {
    if (busy) return
    setBusy(`test:${provider.id}`)
    try {
      const result = await testStudioProvider(provider.id, newClientKey('studio-provider-test'))
      setTestResults((current) => ({ ...current, [provider.id]: result }))
      const ok = result.state === 'ok'
      actions.showToast(
        ok ? '连接测试通过' : '连接测试未通过',
        result.reason || `${provider.name} · ${testStateLabel(result.state)}`,
        ok ? 'ok' : 'warn',
      )
    } catch (caught) {
      actions.showToast('测试失败', errorText(caught), 'error')
    } finally {
      setBusy('')
    }
  }

  async function probeProvider(provider: StudioProviderItem) {
    if (busy) return
    setBusy(`probe:${provider.id}`)
    setRemovingId(null)
    try {
      const result = await probeStudioProvider(
        provider.id,
        { expectedVersion: provider.version },
        newClientKey('studio-provider-probe'),
      )
      const items = Array.isArray(result.items) ? result.items : []
      setProbe({
        providerId: provider.id,
        result: { ...result, items },
        selected: items.filter((item) => !item.imported).map((item) => item.code),
      })
      const message = result.reason
        ? result.reason
        : `发现 ${items.length} 个模型（${items.filter((item) => !item.imported).length} 个待导入）`
      actions.showToast('探测完成', message, result.reason ? 'warn' : 'ok')
    } catch (caught) {
      actions.showToast('探测失败', errorText(caught), 'error')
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
      const count = Array.isArray(imported.items) ? imported.items.length : probe.selected.length
      actions.showToast(
        '已导入模型',
        `导入 ${count} 个，跳过 ${imported.skipped ?? 0} 个重复项`,
        'ok',
      )
      setProbe(null)
      await load(true)
      await actions.refreshTargets()
    } catch (caught) {
      actions.showToast('导入失败', errorText(caught), 'error')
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
    try {
      await deleteStudioProvider(provider.id, provider.version, newClientKey('studio-provider'))
      setRemovingId(null)
      if (probe?.providerId === provider.id) setProbe(null)
      setTestResults((current) => {
        const next = { ...current }
        delete next[provider.id]
        return next
      })
      if (editing === provider.id) setEditing(null)
      await load(true)
      await actions.refreshTargets()
      actions.showToast('供应商已删除', provider.name, 'ok')
    } catch (caught) {
      actions.showToast('删除失败', errorText(caught), 'error')
      void load(true)
    } finally {
      setBusy('')
    }
  }

  const renderProbePanel = (provider: StudioProviderItem) => {
    if (!probe || probe.providerId !== provider.id) return null
    const selectable = probe.result.items.filter((item) => !item.imported)
    return (
      <div className="page-probe">
        <div className="between">
          <b>探测结果 · {probe.result.items.length} 个模型</b>
          <small>批次有效至 {new Date(probe.result.expiresAt).toLocaleString('zh-CN', { hour12: false })}</small>
        </div>
        {probe.result.reason ? (
          <p className="page-notice page-notice--warn">{probe.result.reason}</p>
        ) : null}
        {probe.result.items.length === 0 ? (
          <p className="page-muted">供应商没有返回可用模型。</p>
        ) : (
          <div className="page-probe-list">
            {probe.result.items.map((item) => (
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
                  <b>{item.name || item.code}</b>
                  <small>
                    <code>{item.code}</code>
                    {item.imported ? ' · 已导入' : ''}
                    {probeCapabilities(item) ? ` · ${probeCapabilities(item)}` : ''}
                  </small>
                </span>
              </label>
            ))}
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

  return (
    <div className="cat-page">
      <div className="page-toolbar">
        <label className="page-search">
          <Search size={15} />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索供应商名称、协议或地址"
            aria-label="搜索供应商"
          />
        </label>
        <select
          value={filter}
          onChange={(event) => setFilter(event.target.value as 'all' | 'on' | 'off' | 'ready')}
          aria-label="筛选供应商"
        >
          <option value="all">全部供应商</option>
          <option value="on">已启用</option>
          <option value="off">已停用</option>
          <option value="ready">凭据就绪</option>
        </select>
        <button
          type="button"
          className="icon"
          aria-label="刷新供应商"
          title="刷新供应商"
          onClick={() => void load()}
          disabled={loading}
        >
          <RefreshCw size={15} className={loading ? 'page-spin' : undefined} />
        </button>
        <button
          type="button"
          className="btn primary"
          onClick={openCreate}
          disabled={editing !== null || !!busy}
        >
          <Plus size={14} />
          添加供应商
        </button>
      </div>

      {loadError ? (
        <p className="cat-notice warn" role="alert">
          加载失败：{loadError}{' '}
          <button type="button" className="btn" onClick={() => void load()}>
            重试
          </button>
        </p>
      ) : null}

      {editing !== null ? (
        <form className="cat-form page-form-card" onSubmit={submitProvider} autoComplete="off">
          <div className="between">
            <h3>
              {editing === 'new' ? '添加供应商' : `编辑供应商 · ${editingProvider?.name ?? ''}`}
            </h3>
            <button
              type="button"
              className="icon"
              aria-label="收起表单"
              title="收起表单"
              onClick={() => {
                setEditing(null)
                setFormError('')
              }}
              disabled={busy === 'save'}
            >
              <X size={16} />
            </button>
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
                placeholder="例如 团队 OpenAI 网关"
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
            </label>
          </div>
          <label className="cat-field">
            <span>服务地址（Endpoint）</span>
            <input
              value={fEndpoint}
              onChange={(event) => setFEndpoint(event.target.value)}
              placeholder={
                fProtocol === 'ollama'
                  ? 'http://127.0.0.1:11434/v1'
                  : 'https://api.example.com/v1'
              }
              maxLength={2048}
              required
              disabled={busy === 'save'}
            />
          </label>
          <label className="cat-field">
            <span>凭据引用（可选）</span>
            <input
              value={fCredentialRef}
              onChange={(event) => setFCredentialRef(event.target.value)}
              placeholder={
                editing !== 'new'
                  ? '留空则保持不变；填写新的凭据引用可更新'
                  : '例如 env:OPENAI_API_KEY 或本地凭据名称'
              }
              maxLength={200}
              disabled={busy === 'save'}
            />
            <small>
              只填写凭据引用名称，不要在此粘贴明文密钥。
              {editing !== 'new' && editingProvider?.credentialState === 'missing'
                ? ' 当前供应商缺少凭据。'
                : ''}
            </small>
          </label>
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
            <button
              type="button"
              className="btn"
              onClick={() => {
                setEditing(null)
                setFormError('')
              }}
              disabled={busy === 'save'}
            >
              取消
            </button>
            <button type="submit" className="btn primary" disabled={busy === 'save'}>
              {busy === 'save' ? '保存中…' : editing === 'new' ? '添加供应商' : '保存'}
            </button>
          </div>
        </form>
      ) : null}

      {loading && providers.length === 0 ? (
        <LoadingLine label="加载供应商…" />
      ) : visible.length === 0 ? (
        <div className="page-empty">
          <Globe size={22} />
          <b>{providers.length ? '没有匹配的供应商' : '暂无供应商'}</b>
          <span>
            {providers.length
              ? '调整搜索词或筛选条件。'
              : '添加 OpenAI 兼容、Anthropic、Gemini 或 Ollama 供应商后即可探测并导入模型。'}
          </span>
          {!providers.length ? (
            <button type="button" className="btn primary" onClick={openCreate}>
              <Plus size={14} />
              添加供应商
            </button>
          ) : null}
        </div>
      ) : (
        <div className="pref-group">
          {visible.map((provider) => {
            const providerModels = modelsByProvider.get(provider.id) ?? []
            const testResult = testResults[provider.id]
            const names = providerModels
              .slice(0, 3)
              .map((model) => model.name)
              .join('、')
            const more = providerModels.length > 3 ? ` 等 ${providerModels.length} 个` : ''
            return (
              <div className="cat-row" key={provider.id}>
                <span className="avatar page-avatar-blue">
                  <Globe size={16} />
                </span>
                <div className="flex stack page-row-main">
                  <div className="row page-row-title">
                    <b>{provider.name}</b>
                    <Pill tone={provider.enabled ? 'ok' : 'muted'}>
                      {provider.enabled ? '已启用' : '已停用'}
                    </Pill>
                    <Pill tone={credentialTone(provider.credentialState)}>
                      凭据：{credentialLabel(provider.credentialState)}
                    </Pill>
                  </div>
                  <small>
                    {protocolLabel(provider.protocol)} · <code>{provider.endpoint}</code>
                  </small>
                  <div className="chip-row">
                    {providerModels.length > 0 ? (
                      <Pill tone="info">
                        {providerModels.length} 个模型 · {names}
                        {more}
                      </Pill>
                    ) : (
                      <span className="page-inline-note">尚未关联模型</span>
                    )}
                    {testResult ? (
                      <Pill
                        tone={testResult.state === 'ok' ? 'ok' : 'warn'}
                        title={testResult.reason ?? undefined}
                      >
                        连接测试：{testStateLabel(testResult.state)}
                        {testResult.reason ? ` · ${testResult.reason}` : ''}
                      </Pill>
                    ) : null}
                    <small className="page-inline-note">v{provider.version}</small>
                  </div>
                </div>
                <div className="cat-actions page-row-actions">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void testProvider(provider)}
                    disabled={!!busy}
                  >
                    {busy === `test:${provider.id}` ? (
                      <Loader2 className="page-spin" size={14} />
                    ) : (
                      <Activity size={14} />
                    )}
                    {busy === `test:${provider.id}` ? '测试中…' : '测试'}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void probeProvider(provider)}
                    disabled={!!busy || editing !== null}
                    title="探测可用模型并选择导入"
                  >
                    {busy === `probe:${provider.id}` ? (
                      <Loader2 className="page-spin" size={14} />
                    ) : (
                      <Search size={14} />
                    )}
                    {busy === `probe:${provider.id}` ? '探测中…' : '探测模型'}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => openEdit(provider)}
                    disabled={!!busy}
                  >
                    <Pencil size={14} />
                    编辑
                  </button>
                  <PrefSwitch
                    checked={provider.enabled}
                    label={
                      provider.enabled ? `停用供应商 ${provider.name}` : `启用供应商 ${provider.name}`
                    }
                    onChange={() => void toggleProvider(provider)}
                    disabled={!!busy}
                  />
                  {removingId === provider.id ? (
                    <>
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
                        onClick={() => void removeProvider(provider)}
                        disabled={!!busy}
                      >
                        {busy === `delete:${provider.id}` ? '删除中…' : '确认删除'}
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="btn page-danger"
                      aria-label={`删除供应商 ${provider.name}`}
                      title="删除供应商"
                      onClick={() => setRemovingId(provider.id)}
                      disabled={!!busy}
                    >
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
                {renderProbePanel(provider)}
              </div>
            )
          })}
        </div>
      )}
      <p className="page-muted" style={{ marginTop: 12 }}>
        共 {providers.length} 个供应商、{models.length} 个模型。删除前请先处理其关联模型；变更会刷新新会话可选目标。
      </p>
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
