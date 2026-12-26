import { useCallback, useEffect, useState } from 'react'
import { LoaderCircle, RefreshCw, Trash2, X } from 'lucide-react'
import {
  ApiClientError,
  answerStudioProfileRequest,
  apiErrorMessage,
  createStudioModel,
  createStudioProfile,
  createStudioProvider,
  deleteStudioProfile,
  deleteStudioProvider,
  importStudioProviderModels,
  listStudioModels,
  listStudioProfiles,
  listStudioProfileRequests,
  listStudioProviders,
  newClientKey,
  probeStudioModel,
  probeStudioProvider,
  testStudioProvider,
  updateStudioModel,
  updateStudioProfile,
  updateStudioProvider,
  type StudioBotTool,
  type StudioCatalogModelItem,
  type StudioProviderItem,
  type StudioProviderProbeResult,
  type StudioProviderProtocol,
  type StudioProviderTestResult,
  type StudioProfileHarness,
  type StudioProfileItem,
  type StudioProfileKind,
  type StudioProfileRequestItem,
  type StudioBotTemplate,
} from '../../api'
import type { Locale, Project, StudioReasoningEffort } from '../../types'
import {
  DEFAULT_REASONING_OPTIONS,
  formatReasoningOptions,
  parseReasoningOptionsInput,
  reasoningLabel,
} from '../../studio/reasoning'

function t(locale: Locale, zh: string, en: string): string {
  return locale === 'zh' ? zh : en
}

const BUILTIN_PROFILE_IDS = new Set(['ag-qh', 'ag-zy', 'bot-release', 'bot-review', 'matrix'])
const PROVIDER_PROTOCOLS: StudioProviderProtocol[] = [
  'openai-compatible',
  'openai-responses',
  'anthropic',
  'gemini',
  'ollama',
]
// OpenCode engineering isolation is unverified; it is not offered as an Agent harness.
const HARNESSES: StudioProfileHarness[] = ['PI', 'DSH']
const BOT_TEMPLATES: StudioBotTemplate[] = ['blank', 'review', 'release', 'daily']
const BOT_TOOLS: Array<{ id: StudioBotTool; zh: string; en: string }> = [
  { id: 'files', zh: '文件', en: 'Files' },
  { id: 'images', zh: '图片', en: 'Images' },
  { id: 'checks', zh: '运行检查', en: 'Checks' },
  { id: 'preview', zh: '预览', en: 'Preview' },
  { id: 'write', zh: '写入', en: 'Write' },
]
function protocolLabel(protocol: string): string {
  if (protocol === 'openai-compatible') return 'OpenAI compatible (Chat Completions)'
  if (protocol === 'openai-responses') return 'OpenAI Responses'
  if (protocol === 'anthropic') return 'Anthropic Messages'
  if (protocol === 'gemini') return 'Google Gemini'
  if (protocol === 'ollama') return 'Ollama'
  return protocol
}

function credentialStateLabel(state: string, locale: Locale): string {
  if (state === 'ready') return t(locale, '凭据就绪', 'Credential ready')
  if (state === 'missing') return t(locale, '缺少凭据', 'Credential missing')
  if (state === 'unneeded') return t(locale, '无需凭据', 'No credential needed')
  return state || '—'
}

function probeStateLabel(state: string | undefined, locale: Locale): string {
  if (state === 'ok') return t(locale, '探测正常', 'Probe ok')
  if (state === 'failed') return t(locale, '探测失败', 'Probe failed')
  if (state === 'stale') return t(locale, '需重新探测', 'Probe stale')
  return state ?? '—'
}

function formatTokens(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '—'
  return value.toLocaleString()
}

function profileKindLabel(kind: StudioProfileKind, locale: Locale): string {
  return kind === 'agent' ? t(locale, 'Agent', 'Agent') : t(locale, 'Bot', 'Bot')
}

function boolLabel(value: boolean, locale: Locale): string {
  return value ? t(locale, '是', 'Yes') : t(locale, '否', 'No')
}

export interface StudioSettingsProps {
  locale: Locale
  projects?: Project[]
  onClose: () => void
  onCatalogChanged?: () => void
  onOpenConversation?: (conversationId: string) => void
}

type SettingsTab = 'providers' | 'models' | 'profiles'

export function StudioSettings({
  locale,
  projects = [],
  onClose,
  onCatalogChanged,
  onOpenConversation,
}: StudioSettingsProps) {
  const [tab, setTab] = useState<SettingsTab>('providers')
  const [providers, setProviders] = useState<StudioProviderItem[]>([])
  const [models, setModels] = useState<StudioCatalogModelItem[]>([])
  const [profiles, setProfiles] = useState<StudioProfileItem[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  // Provider form + per-provider transient state
  const [providerName, setProviderName] = useState('')
  const [providerProtocol, setProviderProtocol] = useState<StudioProviderProtocol>('openai-compatible')
  const [providerEndpoint, setProviderEndpoint] = useState('')
  const [providerCredentialRef, setProviderCredentialRef] = useState('')
  const [providerEnabled, setProviderEnabled] = useState(true)
  const [testResults, setTestResults] = useState<Record<string, StudioProviderTestResult>>({})
  const [probe, setProbe] = useState<{
    providerId: string
    result: StudioProviderProbeResult
    selected: string[]
  } | null>(null)

  // Model form
  const [modelProviderId, setModelProviderId] = useState('')
  const [modelCode, setModelCode] = useState('')
  const [modelName, setModelName] = useState('')
  const [modelContextWindow, setModelContextWindow] = useState('128000')
  const [modelVision, setModelVision] = useState(false)
  const [modelReasoning, setModelReasoning] = useState(true)
  const [modelReasoningOptions, setModelReasoningOptions] = useState(
    formatReasoningOptions(DEFAULT_REASONING_OPTIONS),
  )
  const [modelReasoningEffort, setModelReasoningEffort] = useState<StudioReasoningEffort | ''>('auto')
  const parsedModelReasoningOptions = parseReasoningOptionsInput(modelReasoningOptions)
  const updateModelReasoningOptions = (next: string) => {
    setModelReasoningOptions(next)
    const parsed = parseReasoningOptionsInput(next)
    if (
      !parsed.error &&
      modelReasoningEffort &&
      modelReasoningEffort !== 'auto' &&
      !parsed.options.includes(modelReasoningEffort)
    ) {
      setModelReasoningEffort('auto')
    }
  }

  // Profile form
  const [profileKind, setProfileKind] = useState<StudioProfileKind>('bot')
  const [profileName, setProfileName] = useState('')
  const [profileBio, setProfileBio] = useState('')
  const [profileHarness, setProfileHarness] = useState<StudioProfileHarness>('PI')
  const [profileModelId, setProfileModelId] = useState('')
  const [profileTemplate, setProfileTemplate] = useState<StudioBotTemplate>('blank')
  const [profileTools, setProfileTools] = useState<StudioBotTool[]>(['files'])
  const [profileProjectIds, setProfileProjectIds] = useState<string[]>([])
  const [profileEnabled, setProfileEnabled] = useState(true)

  // Profile editing + requests
  const [editingProfileId, setEditingProfileId] = useState('')
  const [editProfileName, setEditProfileName] = useState('')
  const [editProfileEnabled, setEditProfileEnabled] = useState(true)
  const [requestsProfileId, setRequestsProfileId] = useState('')
  const [requests, setRequests] = useState<StudioProfileRequestItem[]>([])
  const [requestsLoading, setRequestsLoading] = useState(false)
  const [requestsError, setRequestsError] = useState('')

  const reload = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true)
    try {
      const [providerResult, modelResult, profileResult] = await Promise.all([
        listStudioProviders(),
        listStudioModels(),
        listStudioProfiles(),
      ])
      const nextProviders = Array.isArray(providerResult.items) ? providerResult.items : []
      const nextModels = Array.isArray(modelResult.items) ? modelResult.items : []
      const nextProfiles = Array.isArray(profileResult.items) ? profileResult.items : []
      setProviders(nextProviders)
      setModels(nextModels)
      setProfiles(nextProfiles)
      setModelProviderId((current) => {
        if (current && nextProviders.some((item) => item.id === current)) return current
        return nextProviders[0]?.id ?? ''
      })
      setLoadError('')
    } catch (caught) {
      setLoadError(apiErrorMessage(caught, locale))
    } finally {
      if (!quiet) setLoading(false)
    }
  }, [locale])

  useEffect(() => {
    void reload()
  }, [reload])

  const notifyCatalogChanged = useCallback(() => {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('studio:invalidate'))
    }
    onCatalogChanged?.()
  }, [onCatalogChanged])

  const run = async (key: string, action: () => Promise<void>) => {
    if (busy) return
    setBusy(key)
    setError('')
    setNotice('')
    try {
      await action()
    } catch (caught) {
      setError(apiErrorMessage(caught, locale))
      if (caught instanceof ApiClientError && caught.status === 409) {
        await reload(true)
      }
    } finally {
      setBusy('')
    }
  }

  const afterMutation = async () => {
    await reload(true)
    notifyCatalogChanged()
  }

  // ---------------------------------------------------------------- providers

  const submitProvider = () => {
    const name = providerName.trim()
    const endpoint = providerEndpoint.trim()
    if (!name || !endpoint) {
      setError(t(locale, '请填写供应商名称与地址。', 'Provider name and endpoint are required.'))
      return
    }
    void run('provider-create', async () => {
      const credentialRef = providerCredentialRef.trim()
      await createStudioProvider({
        name,
        protocol: providerProtocol,
        endpoint,
        ...(credentialRef ? { credentialRef } : {}),
        enabled: providerEnabled,
      }, newClientKey('studio-provider'))
      setProviderName('')
      setProviderEndpoint('')
      setProviderCredentialRef('')
      setProviderEnabled(true)
      await afterMutation()
      setNotice(t(locale, '供应商已添加。', 'Provider added.'))
    })
  }

  const toggleProvider = (provider: StudioProviderItem) => {
    void run(`provider-toggle-${provider.id}`, async () => {
      await updateStudioProvider(provider.id, {
        expectedVersion: provider.version,
        enabled: !provider.enabled,
      }, newClientKey('studio-provider'))
      if (probe?.providerId === provider.id) setProbe(null)
      await afterMutation()
    })
  }

  const removeProvider = (provider: StudioProviderItem) => {
    void run(`provider-delete-${provider.id}`, async () => {
      await deleteStudioProvider(provider.id, provider.version, newClientKey('studio-provider'))
      setTestResults((current) => {
        const next = { ...current }
        delete next[provider.id]
        return next
      })
      if (probe?.providerId === provider.id) setProbe(null)
      await afterMutation()
      setNotice(t(locale, '供应商已删除。', 'Provider deleted.'))
    })
  }

  const testProvider = (provider: StudioProviderItem) => {
    void run(`provider-test-${provider.id}`, async () => {
      const result = await testStudioProvider(provider.id, newClientKey('studio-provider-test'))
      setTestResults((current) => ({ ...current, [provider.id]: result }))
    })
  }

  const probeProvider = (provider: StudioProviderItem) => {
    void run(`provider-probe-${provider.id}`, async () => {
      const result = await probeStudioProvider(provider.id, { expectedVersion: provider.version }, newClientKey('studio-provider-probe'))
      const items = Array.isArray(result.items) ? result.items : []
      setProbe({
        providerId: provider.id,
        result: { ...result, items },
        selected: items.filter((item) => !item.imported).map((item) => item.code),
      })
      if (result.reason) {
        setError(result.reason)
      }
    })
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
      const selectable = current.result.items.filter((item) => !item.imported).map((item) => item.code)
      return { ...current, selected: selectable }
    })
  }

  const importProbeModels = () => {
    if (!probe) return
    const provider = providers.find((item) => item.id === probe.providerId)
    if (!provider) {
      setError(t(locale, '供应商已不存在，请刷新后重试。', 'Provider no longer exists; refresh and try again.'))
      return
    }
    if (!probe.result.probeId || probe.selected.length === 0) return
    const { providerId, result, selected } = probe
    void run(`provider-import-${providerId}`, async () => {
      const imported = await importStudioProviderModels(providerId, {
        expectedVersion: provider.version,
        probeId: result.probeId,
        codes: selected,
      }, newClientKey('studio-provider-import'))
      const count = Array.isArray(imported.items) ? imported.items.length : selected.length
      setProbe(null)
      await afterMutation()
      setNotice(t(
        locale,
        `已导入 ${count} 个模型，跳过 ${imported.skipped ?? 0} 个重复项。`,
        `Imported ${count} model(s), skipped ${imported.skipped ?? 0} duplicate(s).`,
      ))
    })
  }

  // ------------------------------------------------------------------- models

  const submitModel = () => {
    const providerId = modelProviderId.trim()
    const code = modelCode.trim()
    const name = modelName.trim()
    const contextWindow = Number.parseInt(modelContextWindow, 10)
    if (!providerId) {
      setError(t(locale, '请先添加并选择供应商。', 'Add and select a provider first.'))
      return
    }
    if (!code || !name) {
      setError(t(locale, '请填写模型代码与显示名称。', 'Model code and display name are required.'))
      return
    }
    if (!Number.isFinite(contextWindow) || contextWindow <= 0) {
      setError(t(locale, '上下文窗口必须是正整数（token）。', 'Context window must be a positive integer (tokens).'))
      return
    }
    const reasoningEffort = modelReasoningEffort.trim().toLowerCase() || 'auto'
    if (modelReasoning) {
      if (parsedModelReasoningOptions.error) {
        setError(parsedModelReasoningOptions.error)
        return
      }
      if (
        reasoningEffort !== 'auto' &&
        !parsedModelReasoningOptions.options.includes(reasoningEffort)
      ) {
        setError(
          t(
            locale,
            '默认推理强度必须属于可用推理档位；请重新选择或设为自动。',
            'Default reasoning effort must be one of the configured reasoning options.',
          ),
        )
        return
      }
    }
    void run('model-create', async () => {
      await createStudioModel({
        providerId,
        code,
        name,
        contextWindow,
        vision: modelVision,
        reasoning: modelReasoning,
        ...(modelReasoning
          ? {
              reasoningOptions: parsedModelReasoningOptions.options,
              reasoningEffort,
            }
          : {}),
        enabled: true,
      }, newClientKey('studio-model'))
      setModelCode('')
      setModelName('')
      setModelContextWindow('128000')
      setModelVision(false)
      setModelReasoning(true)
      setModelReasoningOptions(formatReasoningOptions(DEFAULT_REASONING_OPTIONS))
      setModelReasoningEffort('auto')
      await afterMutation()
      setNotice(t(locale, '模型已登记。', 'Model declared.'))
    })
  }

  const toggleModel = (model: StudioCatalogModelItem) => {
    void run(`model-toggle-${model.id}`, async () => {
      await updateStudioModel(model.id, {
        expectedVersion: model.version,
        enabled: !model.enabled,
      }, newClientKey('studio-model'))
      await afterMutation()
    })
  }

  const probeModel = (model: StudioCatalogModelItem) => {
    void run(`model-probe-${model.id}`, async () => {
      await probeStudioModel(model.id, { version: model.version }, newClientKey('studio-model-probe'))
      await afterMutation()
      setNotice(t(locale, `模型 ${model.name} 探测完成。`, `Model ${model.name} probed.`))
    })
  }

  // ----------------------------------------------------------------- profiles

  const toggleProfileTool = (tool: StudioBotTool, checked: boolean) => {
    setProfileTools((current) => {
      if (checked) {
        const next = current.includes(tool) ? current : [...current, tool]
        if (tool === 'write' && !next.includes('files')) return [...next, 'files']
        return next
      }
      if (tool === 'files') return current.filter((item) => item !== 'files' && item !== 'write')
      return current.filter((item) => item !== tool)
    })
  }

  const submitProfile = () => {
    const name = profileName.trim()
    const bio = profileBio.trim()
    if (!name || !bio) {
      setError(t(locale, '请填写角色名称与职责。', 'Profile name and bio are required.'))
      return
    }
    if (profileKind === 'bot' && profileTools.includes('write') && !profileTools.includes('files')) {
      setError(t(locale, '启用写入时必须同时启用文件权限。', 'Write requires the files tool.'))
      return
    }
    void run('profile-create', async () => {
      if (profileKind === 'agent') {
        await createStudioProfile({
          kind: 'agent',
          name,
          bio,
          harness: profileHarness,
          ...(profileModelId ? { modelId: profileModelId } : {}),
          enabled: profileEnabled,
        }, newClientKey('studio-profile'))
      } else {
        await createStudioProfile({
          kind: 'bot',
          name,
          bio,
          template: profileTemplate,
          tools: profileTools,
          projectIds: profileProjectIds,
          ...(profileModelId ? { modelId: profileModelId } : {}),
          enabled: profileEnabled,
        }, newClientKey('studio-profile'))
      }
      setProfileName('')
      setProfileBio('')
      setProfileModelId('')
      setProfileTools(['files'])
      setProfileProjectIds([])
      setProfileEnabled(true)
      await afterMutation()
      setNotice(t(locale, '角色已创建。', 'Profile created.'))
    })
  }

  const toggleProfile = (profile: StudioProfileItem) => {
    void run(`profile-toggle-${profile.id}`, async () => {
      await updateStudioProfile(profile.id, {
        expectedVersion: profile.version,
        enabled: !profile.enabled,
      }, newClientKey('studio-profile'))
      await afterMutation()
    })
  }

  const beginEditProfile = (profile: StudioProfileItem) => {
    if (editingProfileId === profile.id) {
      setEditingProfileId('')
      return
    }
    setEditingProfileId(profile.id)
    setEditProfileName(profile.name)
    setEditProfileEnabled(profile.enabled)
  }

  const saveProfileEdit = (profile: StudioProfileItem) => {
    const name = editProfileName.trim()
    if (!name) {
      setError(t(locale, '角色名称不能为空。', 'Profile name is required.'))
      return
    }
    void run(`profile-edit-${profile.id}`, async () => {
      await updateStudioProfile(profile.id, {
        expectedVersion: profile.version,
        name,
        enabled: editProfileEnabled,
      }, newClientKey('studio-profile'))
      setEditingProfileId('')
      await afterMutation()
      setNotice(t(locale, '角色已更新。', 'Profile updated.'))
    })
  }

  const removeProfile = (profile: StudioProfileItem) => {
    void run(`profile-delete-${profile.id}`, async () => {
      await deleteStudioProfile(profile.id, profile.version, newClientKey('studio-profile'))
      if (editingProfileId === profile.id) setEditingProfileId('')
      if (requestsProfileId === profile.id) {
        setRequestsProfileId('')
        setRequests([])
      }
      await afterMutation()
      setNotice(t(locale, '角色已删除。', 'Profile deleted.'))
    })
  }

  const toggleRequests = async (profile: StudioProfileItem) => {
    if (requestsProfileId === profile.id) {
      setRequestsProfileId('')
      setRequests([])
      setRequestsError('')
      return
    }
    setRequestsProfileId(profile.id)
    setRequests([])
    setRequestsError('')
    setRequestsLoading(true)
    try {
      const listed = await listStudioProfileRequests(profile.id)
      setRequests(Array.isArray(listed.items) ? listed.items : [])
    } catch (caught) {
      setRequestsError(apiErrorMessage(caught, locale))
    } finally {
      setRequestsLoading(false)
    }
  }

  const answerRequest = (profileId: string, request: StudioProfileRequestItem, option: string) => {
    void run(`request-answer-${request.id}`, async () => {
      const result = await answerStudioProfileRequest(profileId, request.id, {
        expectedVersion: request.version,
        optionId: option,
      }, newClientKey('studio-answer'))
      setNotice(t(
        locale,
        `已答复请求 ${request.id}：会话 ${result.conversationId}，回合 ${result.turnId}。`,
        `Answered request ${request.id}: conversation ${result.conversationId}, turn ${result.turnId}.`,
      ))
      const listed = await listStudioProfileRequests(profileId)
      setRequests(Array.isArray(listed.items) ? listed.items : [])
      await afterMutation()
    })
  }

  const renderProvidersTab = () => (
    <>
      <section className="studio-settings-card" aria-label={t(locale, '添加供应商', 'Add provider')}>
        <h3>{t(locale, '登记供应商连接', 'Register provider connection')}</h3>
        <div className="studio-settings-form-grid">
          <label className="v5-field">
            <span>{t(locale, '名称', 'Name')}</span>
            <input
              type="text"
              value={providerName}
              maxLength={80}
              disabled={!!busy}
              placeholder={t(locale, '例如：本地 OpenAI 网关', 'e.g. Local OpenAI gateway')}
              onChange={(event) => setProviderName(event.target.value)}
              data-testid="studio-provider-name"
            />
          </label>
          <label className="v5-field">
            <span>{t(locale, '协议', 'Protocol')}</span>
            <select
              value={providerProtocol}
              disabled={!!busy}
              onChange={(event) => setProviderProtocol(event.target.value as StudioProviderProtocol)}
              data-testid="studio-provider-protocol"
            >
              {PROVIDER_PROTOCOLS.map((protocol) => (
                <option key={protocol} value={protocol}>{protocolLabel(protocol)}</option>
              ))}
            </select>
          </label>
          <label className="v5-field studio-settings-span-2">
            <span>{t(locale, '地址 (Endpoint)', 'Endpoint')}</span>
            <input
              type="url"
              value={providerEndpoint}
              maxLength={2048}
              disabled={!!busy}
              placeholder="https://api.example.com/v1"
              onChange={(event) => setProviderEndpoint(event.target.value)}
              data-testid="studio-provider-endpoint"
            />
          </label>
          <label className="v5-field">
            <span>{t(locale, '凭据引用（可选）', 'Credential reference (optional)')}</span>
            <input
              type="text"
              value={providerCredentialRef}
              maxLength={256}
              disabled={!!busy}
              placeholder="env:OPENAI_API_KEY"
              onChange={(event) => setProviderCredentialRef(event.target.value)}
            />
          </label>
          <label className="studio-task-check studio-settings-check">
            <input
              type="checkbox"
              checked={providerEnabled}
              disabled={!!busy}
              onChange={(event) => setProviderEnabled(event.target.checked)}
            />
            <span>{t(locale, '启用', 'Enabled')}</span>
          </label>
        </div>
        <div className="studio-settings-form-actions">
          <button
            type="button"
            className="v5-primary v5-small"
            disabled={!!busy || !providerName.trim() || !providerEndpoint.trim()}
            onClick={submitProvider}
            data-testid="studio-provider-create"
          >
            {busy === 'provider-create' ? <LoaderCircle size={13} className="v5-spin" /> : null}
            {t(locale, '添加供应商', 'Add provider')}
          </button>
        </div>
      </section>

      <section className="studio-settings-list" aria-label={t(locale, '供应商列表', 'Provider list')}>
        <h3>{t(locale, `供应商（${providers.length}）`, `Providers (${providers.length})`)}</h3>
        {providers.length === 0 ? (
          <p className="v5-muted-line">{t(locale, '尚未登记供应商。', 'No providers registered yet.')}</p>
        ) : providers.map((provider) => {
          const test = testResults[provider.id]
          const activeProbe = probe?.providerId === provider.id ? probe : null
          const probeItems = activeProbe?.result.items ?? []
          return (
            <article key={provider.id} className="studio-settings-item" data-testid={`studio-provider-${provider.id}`}>
              <div className="studio-settings-item-head">
                <div className="studio-settings-item-title">
                  <strong>{provider.name}</strong>
                  <span className="studio-state-chip">{protocolLabel(String(provider.protocol))}</span>
                  <span className="studio-state-chip" data-state={provider.credentialState}>
                    {credentialStateLabel(String(provider.credentialState ?? ''), locale)}
                  </span>
                  <span className="studio-state-chip" data-state={provider.enabled ? 'completed' : 'stopped'}>
                    {provider.enabled ? t(locale, '已启用', 'Enabled') : t(locale, '已停用', 'Disabled')}
                  </span>
                  <code className="studio-settings-id">{provider.id}</code>
                </div>
                <div className="studio-settings-item-actions">
                  <button
                    type="button"
                    className="v5-outline-button v5-small"
                    disabled={!!busy}
                    onClick={() => testProvider(provider)}
                    data-testid={`studio-provider-test-${provider.id}`}
                  >
                    {busy === `provider-test-${provider.id}` ? <LoaderCircle size={12} className="v5-spin" /> : null}
                    {t(locale, '测试', 'Test')}
                  </button>
                  <button
                    type="button"
                    className="v5-outline-button v5-small"
                    disabled={!!busy}
                    onClick={() => probeProvider(provider)}
                    data-testid={`studio-provider-probe-${provider.id}`}
                  >
                    {busy === `provider-probe-${provider.id}` ? <LoaderCircle size={12} className="v5-spin" /> : null}
                    {t(locale, '探测模型', 'Probe models')}
                  </button>
                  <button
                    type="button"
                    className="v5-outline-button v5-small"
                    disabled={!!busy}
                    onClick={() => toggleProvider(provider)}
                  >
                    {provider.enabled ? t(locale, '停用', 'Disable') : t(locale, '启用', 'Enable')}
                  </button>
                  <button
                    type="button"
                    className="v5-outline-button v5-small is-danger"
                    disabled={!!busy}
                    onClick={() => removeProvider(provider)}
                    data-testid={`studio-provider-delete-${provider.id}`}
                  >
                    {busy === `provider-delete-${provider.id}`
                      ? <LoaderCircle size={12} className="v5-spin" />
                      : <Trash2 size={12} />}
                    {t(locale, '删除', 'Delete')}
                  </button>
                </div>
              </div>
              <p className="studio-settings-endpoint" title={provider.endpoint}>{provider.endpoint}</p>
              {test && (
                <div className="studio-settings-inline-note" role="status">
                  {t(locale, '连接测试', 'Connection test')}: <strong>{test.state}</strong>
                  {test.reason ? ` · ${test.reason}` : ''}
                  {test.checkedAt ? ` · ${test.checkedAt}` : ''}
                </div>
              )}
              {activeProbe && (
                <div className="studio-settings-probe" data-testid="studio-provider-probe-result">
                  <div className="studio-settings-probe-head">
                    <div>
                      <strong>{t(locale, '探测结果', 'Probe result')}</strong>
                      {activeProbe.result.reason ? <span> · {activeProbe.result.reason}</span> : null}
                      {activeProbe.result.expiresAt ? (
                        <span className="studio-settings-muted"> · {t(locale, '批次有效期至', 'Batch expires')} {activeProbe.result.expiresAt}</span>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      className="v5-text-button"
                      disabled={!!busy}
                      onClick={selectAllProbeCodes}
                    >
                      {t(locale, '全选可导入模型', 'Select all importable')}
                    </button>
                  </div>
                  {probeItems.length === 0 ? (
                    <p className="v5-muted-line">{t(locale, '探测未返回模型。', 'Probe returned no models.')}</p>
                  ) : (
                    <ul className="studio-settings-probe-list">
                      {probeItems.map((item) => {
                        const checked = item.imported || activeProbe.selected.includes(item.code)
                        return (
                          <li key={item.code}>
                            <label className="studio-task-check studio-settings-check" data-checked={checked}>
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={item.imported || !!busy}
                                onChange={() => toggleProbeCode(item.code)}
                              />
                              <span>
                                <strong>{item.name}</strong> <code>{item.code}</code>
                                {item.imported ? ` · ${t(locale, '已导入', 'Imported')}` : ''}
                              </span>
                            </label>
                            <span className="studio-settings-capabilities">
                              {item.capabilities?.vision ? <span className="studio-state-chip">{t(locale, '图文', 'Vision')}</span> : null}
                              {item.capabilities?.reasoning ? <span className="studio-state-chip">{t(locale, '推理', 'Reasoning')}</span> : null}
                              <span className="studio-state-chip">
                                {formatTokens(item.capabilities?.contextWindow)} tokens
                              </span>
                            </span>
                          </li>
                        )
                      })}
                    </ul>
                  )}
                  <div className="studio-settings-form-actions">
                    <button
                      type="button"
                      className="v5-primary v5-small"
                      disabled={!!busy || activeProbe.selected.length === 0}
                      onClick={importProbeModels}
                      data-testid="studio-provider-import"
                    >
                      {busy === `provider-import-${provider.id}` ? <LoaderCircle size={13} className="v5-spin" /> : null}
                      {t(
                        locale,
                        `导入所选模型（${activeProbe.selected.length}）`,
                        `Import selected (${activeProbe.selected.length})`,
                      )}
                    </button>
                  </div>
                </div>
              )}
            </article>
          )
        })}
      </section>
    </>
  )

  const renderModelsTab = () => (
    <>
      <section className="studio-settings-card" aria-label={t(locale, '手动登记模型', 'Declare model manually')}>
        <h3>{t(locale, '手动登记模型', 'Declare a model manually')}</h3>
        {providers.length === 0 && (
          <p className="v5-muted-line">
            {t(locale, '请先在“供应商”页添加供应商。', 'Add a provider on the Providers tab first.')}
          </p>
        )}
        <div className="studio-settings-form-grid">
          <label className="v5-field">
            <span>{t(locale, '供应商', 'Provider')}</span>
            <select
              value={modelProviderId}
              disabled={!!busy || providers.length === 0}
              onChange={(event) => setModelProviderId(event.target.value)}
              data-testid="studio-model-provider"
            >
              {providers.length === 0 && <option value="">{t(locale, '无供应商', 'No providers')}</option>}
              {providers.map((provider) => (
                <option key={provider.id} value={provider.id}>{provider.name}</option>
              ))}
            </select>
          </label>
          <label className="v5-field">
            <span>{t(locale, '远端模型 ID', 'Remote model code')}</span>
            <input
              type="text"
              value={modelCode}
              maxLength={100}
              disabled={!!busy}
              placeholder="gpt-4.1-mini"
              onChange={(event) => setModelCode(event.target.value)}
              data-testid="studio-model-code"
            />
          </label>
          <label className="v5-field">
            <span>{t(locale, '显示名称', 'Display name')}</span>
            <input
              type="text"
              value={modelName}
              maxLength={48}
              disabled={!!busy}
              placeholder={t(locale, '模型名称', 'Model name')}
              onChange={(event) => setModelName(event.target.value)}
              data-testid="studio-model-name"
            />
          </label>
          <label className="v5-field">
            <span>{t(locale, '上下文窗口（token）', 'Context window (tokens)')}</span>
            <input
              type="number"
              min={1}
              value={modelContextWindow}
              disabled={!!busy}
              onChange={(event) => setModelContextWindow(event.target.value)}
              data-testid="studio-model-context"
            />
          </label>
          <label className="v5-field">
            <span>{t(locale, '可用推理强度（逗号分隔）', 'Reasoning options (comma separated)')}</span>
            <input
              type="text"
              value={modelReasoningOptions}
              maxLength={512}
              disabled={!!busy || !modelReasoning}
              placeholder="low, medium, high, xhigh, max"
              onChange={(event) => updateModelReasoningOptions(event.target.value)}
              data-testid="studio-model-reasoning-options"
            />
            {modelReasoning && parsedModelReasoningOptions.error ? (
              <small className="studio-settings-field-error" role="alert">
                {parsedModelReasoningOptions.error}
              </small>
            ) : null}
          </label>
          <label className="v5-field">
            <span>{t(locale, '默认推理强度', 'Default reasoning effort')}</span>
            <select
              value={modelReasoningEffort}
              disabled={!!busy || !modelReasoning}
              onChange={(event) => setModelReasoningEffort(event.target.value as StudioReasoningEffort | '')}
              data-testid="studio-model-reasoning-effort"
            >
              <option value="">{t(locale, '未设置', 'Unset')}</option>
              <option value="auto">{t(locale, '自动', 'Auto')}</option>
              {parsedModelReasoningOptions.options.map((effort) => (
                <option key={effort} value={effort}>{reasoningLabel(effort)} ({effort})</option>
              ))}
            </select>
          </label>
          <div className="studio-settings-check-row">
            <label className="studio-task-check studio-settings-check">
              <input
                type="checkbox"
                checked={modelVision}
                disabled={!!busy}
                onChange={(event) => setModelVision(event.target.checked)}
              />
              <span>{t(locale, '支持图文', 'Vision')}</span>
            </label>
            <label className="studio-task-check studio-settings-check">
              <input
                type="checkbox"
                checked={modelReasoning}
                disabled={!!busy}
                onChange={(event) => setModelReasoning(event.target.checked)}
              />
              <span>{t(locale, '支持推理', 'Reasoning')}</span>
            </label>
          </div>
        </div>
        <div className="studio-settings-form-actions">
          <button
            type="button"
            className="v5-primary v5-small"
            disabled={!!busy || providers.length === 0 || !modelProviderId || !modelCode.trim() || !modelName.trim()}
            onClick={submitModel}
            data-testid="studio-model-create"
          >
            {busy === 'model-create' ? <LoaderCircle size={13} className="v5-spin" /> : null}
            {t(locale, '登记模型', 'Declare model')}
          </button>
        </div>
      </section>

      <section className="studio-settings-list" aria-label={t(locale, '模型目录', 'Model catalog')}>
        <h3>{t(locale, `模型（${models.length}）`, `Models (${models.length})`)}</h3>
        {models.length === 0 ? (
          <p className="v5-muted-line">{t(locale, '目录中没有模型。', 'No models in catalog.')}</p>
        ) : models.map((model) => (
          <article key={`${model.id}:${model.version}`} className="studio-settings-item" data-testid={`studio-model-${model.id}`}>
            <div className="studio-settings-item-head">
              <div className="studio-settings-item-title">
                <strong>{model.name}</strong>
                <code className="studio-settings-id">{model.code}</code>
                <span className="studio-state-chip">{model.provider || model.providerId}</span>
                <span className="studio-state-chip" data-state={model.probe?.state}>
                  {probeStateLabel(model.probe?.state, locale)}
                </span>
                <span className="studio-state-chip" data-state={model.credentialState}>
                  {credentialStateLabel(String(model.credentialState ?? ''), locale)}
                </span>
                <span className="studio-state-chip" data-state={model.enabled ? 'completed' : 'stopped'}>
                  {model.enabled ? t(locale, '已启用', 'Enabled') : t(locale, '已停用', 'Disabled')}
                </span>
              </div>
              <div className="studio-settings-item-actions">
                <button
                  type="button"
                  className="v5-outline-button v5-small"
                  disabled={!!busy}
                  onClick={() => probeModel(model)}
                  data-testid={`studio-model-probe-${model.id}`}
                >
                  {busy === `model-probe-${model.id}` ? <LoaderCircle size={12} className="v5-spin" /> : null}
                  {t(locale, '探测', 'Probe')}
                </button>
                <button
                  type="button"
                  className="v5-outline-button v5-small"
                  disabled={!!busy}
                  onClick={() => toggleModel(model)}
                >
                  {model.enabled ? t(locale, '停用', 'Disable') : t(locale, '启用', 'Enable')}
                </button>
              </div>
            </div>
            <div className="studio-settings-meta">
              <span>{t(locale, `上下文 ${formatTokens(model.contextWindow)} tokens`, `Context ${formatTokens(model.contextWindow)} tokens`)}</span>
              <span>{t(locale, `图文：${boolLabel(model.vision, locale)}`, `Vision: ${boolLabel(model.vision, locale)}`)}</span>
              <span>{t(locale, `推理：${boolLabel(model.reasoning, locale)}`, `Reasoning: ${boolLabel(model.reasoning, locale)}`)}</span>
              {model.reasoning ? (
                <span>
                  {t(
                    locale,
                    `可用档位：${formatReasoningOptions(model.reasoningOptions)}`,
                    `Options: ${formatReasoningOptions(model.reasoningOptions)}`,
                  )}
                </span>
              ) : null}
              {model.reasoningEffort ? (
                <span>{t(locale, `默认强度：${model.reasoningEffort}`, `Default effort: ${model.reasoningEffort}`)}</span>
              ) : null}
              {model.probe?.reason ? <span>{model.probe.reason}</span> : null}
            </div>
          </article>
        ))}
      </section>
    </>
  )

  const renderProfilesTab = () => (
    <>
      <section className="studio-settings-card" aria-label={t(locale, '新建角色', 'Create profile')}>
        <h3>{t(locale, '新建 Agent / Bot 角色', 'Create an Agent or Bot profile')}</h3>
        <div className="studio-settings-form-grid">
          <label className="v5-field">
            <span>{t(locale, '类型', 'Kind')}</span>
            <select
              value={profileKind}
              disabled={!!busy}
              onChange={(event) => setProfileKind(event.target.value as StudioProfileKind)}
              data-testid="studio-profile-kind"
            >
              <option value="agent">Agent</option>
              <option value="bot">Bot</option>
            </select>
          </label>
          <label className="v5-field">
            <span>{t(locale, '名称（1–40）', 'Name (1–40)')}</span>
            <input
              type="text"
              value={profileName}
              maxLength={40}
              disabled={!!busy}
              placeholder={t(locale, '例如：发布审查', 'e.g. Release reviewer')}
              onChange={(event) => setProfileName(event.target.value)}
              data-testid="studio-profile-name"
            />
          </label>
          <label className="v5-field studio-settings-span-2">
            <span>{t(locale, '职责（1–600）', 'Bio (1–600)')}</span>
            <textarea
              value={profileBio}
              maxLength={600}
              rows={2}
              disabled={!!busy}
              placeholder={t(locale, '说明该角色的职责与边界', 'Describe this profile’s responsibilities and boundaries')}
              onChange={(event) => setProfileBio(event.target.value)}
              data-testid="studio-profile-bio"
            />
          </label>
          <label className="v5-field">
            <span>{t(locale, '默认模型', 'Default model')}</span>
            <select
              value={profileModelId}
              disabled={!!busy}
              onChange={(event) => setProfileModelId(event.target.value)}
              data-testid="studio-profile-model"
            >
              <option value="">{t(locale, '不指定', 'None')}</option>
              {models.map((model) => (
                <option key={model.id} value={model.id}>{model.name} · {model.code}</option>
              ))}
            </select>
          </label>
          {profileKind === 'agent' ? (
            <label className="v5-field">
              <span>{t(locale, '引擎 (Harness)', 'Harness')}</span>
              <select
                value={profileHarness}
                disabled={!!busy}
                onChange={(event) => setProfileHarness(event.target.value as StudioProfileHarness)}
                data-testid="studio-profile-harness"
              >
                {HARNESSES.map((harness) => (
                  <option key={harness} value={harness}>{harness}</option>
                ))}
              </select>
            </label>
          ) : (
            <label className="v5-field">
              <span>{t(locale, '模板', 'Template')}</span>
              <select
                value={profileTemplate}
                disabled={!!busy}
                onChange={(event) => setProfileTemplate(event.target.value as StudioBotTemplate)}
                data-testid="studio-profile-template"
              >
                {BOT_TEMPLATES.map((template) => (
                  <option key={template} value={template}>{template}</option>
                ))}
              </select>
            </label>
          )}
          {profileKind === 'bot' && (
            <>
              <fieldset className="studio-settings-fieldset studio-settings-span-2">
                <legend>{t(locale, 'Bot 工具权限', 'Bot tools')}</legend>
                <div className="studio-settings-check-row">
                  {BOT_TOOLS.map((tool) => (
                    <label key={tool.id} className="studio-task-check studio-settings-check">
                      <input
                        type="checkbox"
                        checked={profileTools.includes(tool.id)}
                        disabled={!!busy}
                        onChange={(event) => toggleProfileTool(tool.id, event.target.checked)}
                      />
                      <span>{t(locale, tool.zh, tool.en)}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
              <fieldset className="studio-settings-fieldset studio-settings-span-2">
                <legend>{t(locale, '可访问项目（可选）', 'Accessible projects (optional)')}</legend>
                {projects.length === 0 ? (
                  <p className="v5-muted-line">{t(locale, '还没有接入本地仓库。', 'No local repository connected.')}</p>
                ) : (
                  <div className="studio-settings-check-row">
                    {projects.map((project) => {
                      const checked = profileProjectIds.includes(project.id)
                      return (
                        <label key={project.id} className="studio-task-check studio-settings-check" data-checked={checked}>
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={!!busy}
                            onChange={(event) => {
                              setProfileProjectIds((current) => {
                                if (event.target.checked) {
                                  return current.includes(project.id) ? current : [...current, project.id]
                                }
                                return current.filter((id) => id !== project.id)
                              })
                            }}
                          />
                          <span><strong>{project.code}</strong> {project.name}</span>
                        </label>
                      )
                    })}
                  </div>
                )}
              </fieldset>
            </>
          )}
          <label className="studio-task-check studio-settings-check">
            <input
              type="checkbox"
              checked={profileEnabled}
              disabled={!!busy}
              onChange={(event) => setProfileEnabled(event.target.checked)}
            />
            <span>{t(locale, '启用', 'Enabled')}</span>
          </label>
        </div>
        <div className="studio-settings-form-actions">
          <button
            type="button"
            className="v5-primary v5-small"
            disabled={!!busy || !profileName.trim() || !profileBio.trim()}
            onClick={submitProfile}
            data-testid="studio-profile-create"
          >
            {busy === 'profile-create' ? <LoaderCircle size={13} className="v5-spin" /> : null}
            {t(locale, '创建角色', 'Create profile')}
          </button>
        </div>
      </section>

      <section className="studio-settings-list" aria-label={t(locale, '角色列表', 'Profile list')}>
        <h3>{t(locale, `角色（${profiles.length}）`, `Profiles (${profiles.length})`)}</h3>
        {profiles.length === 0 ? (
          <p className="v5-muted-line">{t(locale, '目录中没有角色。', 'No profiles in catalog.')}</p>
        ) : profiles.map((profile) => {
          const builtin = BUILTIN_PROFILE_IDS.has(profile.id)
          const editing = editingProfileId === profile.id
          const showingRequests = requestsProfileId === profile.id
          const profileModelName = profile.modelId
            ? models.find((model) => model.id === profile.modelId)?.name ?? profile.modelId
            : ''
          return (
            <article key={`${profile.id}:${profile.version}`} className="studio-settings-item" data-testid={`studio-profile-${profile.id}`}>
              <div className="studio-settings-item-head">
                <div className="studio-settings-item-title">
                  <strong>{profile.name}</strong>
                  <span className="studio-state-chip">{profileKindLabel(profile.kind, locale)}</span>
                  <span className="studio-state-chip" data-state={profile.enabled ? 'completed' : 'stopped'}>
                    {profile.enabled ? t(locale, '已启用', 'Enabled') : t(locale, '已停用', 'Disabled')}
                  </span>
                  {builtin && <span className="studio-state-chip">{t(locale, '内置', 'Built-in')}</span>}
                  <code className="studio-settings-id">{profile.id}</code>
                </div>
                <div className="studio-settings-item-actions">
                  <button
                    type="button"
                    className="v5-outline-button v5-small"
                    disabled={!!busy}
                    onClick={() => beginEditProfile(profile)}
                  >
                    {editing ? t(locale, '取消编辑', 'Cancel edit') : t(locale, '编辑', 'Edit')}
                  </button>
                  <button
                    type="button"
                    className="v5-outline-button v5-small"
                    disabled={!!busy}
                    onClick={() => toggleProfile(profile)}
                  >
                    {profile.enabled ? t(locale, '停用', 'Disable') : t(locale, '启用', 'Enable')}
                  </button>
                  <button
                    type="button"
                    className="v5-outline-button v5-small"
                    disabled={!!busy}
                    onClick={() => void toggleRequests(profile)}
                    data-testid={`studio-profile-requests-${profile.id}`}
                  >
                    {showingRequests ? t(locale, '收起待办', 'Hide requests') : t(locale, '待办请求', 'Requests')}
                  </button>
                  {!builtin && (
                    <button
                      type="button"
                      className="v5-outline-button v5-small is-danger"
                      disabled={!!busy}
                      onClick={() => removeProfile(profile)}
                      data-testid={`studio-profile-delete-${profile.id}`}
                    >
                      {busy === `profile-delete-${profile.id}`
                        ? <LoaderCircle size={12} className="v5-spin" />
                        : <Trash2 size={12} />}
                      {t(locale, '删除', 'Delete')}
                    </button>
                  )}
                </div>
              </div>
              <p className="studio-settings-bio">{profile.bio}</p>
              <div className="studio-settings-meta">
                {profile.kind === 'agent' && profile.harness && <span>{t(locale, `引擎 ${profile.harness}`, `Harness ${profile.harness}`)}</span>}
                {profileModelName && <span>{t(locale, `模型 ${profileModelName}`, `Model ${profileModelName}`)}</span>}
                {profile.kind === 'bot' && profile.template && <span>{t(locale, `模板 ${profile.template}`, `Template ${profile.template}`)}</span>}
                {profile.kind === 'bot' && (profile.tools?.length ?? 0) > 0 && (
                  <span>{t(locale, `工具 ${profile.tools?.join(', ')}`, `Tools ${profile.tools?.join(', ')}`)}</span>
                )}
                {profile.kind === 'bot' && (profile.projectIds?.length ?? 0) > 0 && (
                  <span>{t(locale, `项目 ${profile.projectIds?.length} 个`, `Projects ${profile.projectIds?.length}`)}</span>
                )}
                {profile.reasoningEffort && <span>{t(locale, `推理强度 ${profile.reasoningEffort}`, `Reasoning ${profile.reasoningEffort}`)}</span>}
              </div>
              {editing && (
                <div className="studio-settings-edit-row">
                  <label className="v5-field">
                    <span>{t(locale, '名称', 'Name')}</span>
                    <input
                      type="text"
                      value={editProfileName}
                      maxLength={40}
                      disabled={!!busy}
                      onChange={(event) => setEditProfileName(event.target.value)}
                    />
                  </label>
                  <label className="studio-task-check studio-settings-check">
                    <input
                      type="checkbox"
                      checked={editProfileEnabled}
                      disabled={!!busy}
                      onChange={(event) => setEditProfileEnabled(event.target.checked)}
                    />
                    <span>{t(locale, '启用', 'Enabled')}</span>
                  </label>
                  <button
                    type="button"
                    className="v5-primary v5-small"
                    disabled={!!busy || !editProfileName.trim()}
                    onClick={() => saveProfileEdit(profile)}
                    data-testid={`studio-profile-save-${profile.id}`}
                  >
                    {busy === `profile-edit-${profile.id}` ? <LoaderCircle size={12} className="v5-spin" /> : null}
                    {t(locale, '保存', 'Save')}
                  </button>
                </div>
              )}
              {showingRequests && (
                <div className="studio-settings-requests" data-testid={`studio-profile-requests-panel-${profile.id}`}>
                  {requestsLoading ? (
                    <div className="v5-muted-line" role="status">
                      <LoaderCircle size={13} className="v5-spin" />
                      {t(locale, '正在读取请求…', 'Loading requests…')}
                    </div>
                  ) : requestsError ? (
                    <div className="v5-inline-error" role="alert">{requestsError}</div>
                  ) : requests.length === 0 ? (
                    <p className="v5-muted-line">{t(locale, '暂无待办或历史请求。', 'No pending or past requests.')}</p>
                  ) : (
                    <ul className="studio-settings-request-list">
                      {requests.map((request) => {
                        const pending = request.state === 'pending'
                        return (
                          <li key={`${request.id}:${request.version}`} className="studio-settings-request">
                            <div className="studio-settings-request-head">
                              <strong>{request.path}</strong>
                              <span className="studio-state-chip" data-state={pending ? 'queued' : 'completed'}>
                                {request.state}
                              </span>
                              <code className="studio-settings-id">{request.id}</code>
                            </div>
                            <p>{request.question}</p>
                            {request.conversationId && (
                              <div className="studio-settings-request-conv">
                                <span>{t(locale, `会话 ${request.conversationId}`, `Conversation ${request.conversationId}`)}</span>
                                {onOpenConversation && (
                                  <button
                                    type="button"
                                    className="v5-text-button"
                                    onClick={() => onOpenConversation(request.conversationId!)}
                                  >
                                    {t(locale, '打开会话', 'Open conversation')}
                                  </button>
                                )}
                              </div>
                            )}
                            <div className="studio-settings-request-options">
                              {(request.options ?? []).map((option, index) => (
                                <button
                                  key={`${request.id}:${index}`}
                                  type="button"
                                  className="v5-outline-button v5-small"
                                  disabled={!!busy || !pending}
                                  onClick={() => answerRequest(profile.id, request, option)}
                                >
                                  {option}
                                </button>
                              ))}
                            </div>
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </div>
              )}
            </article>
          )
        })}
      </section>
    </>
  )

  return (
    <div
      className="v5-modal-backdrop studio-settings-backdrop"
      role="presentation"
      onKeyDown={(event) => { if (event.key === 'Escape') onClose() }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose() }}
    >
      <div
        className="v5-modal studio-settings-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t(locale, 'Studio 设置', 'Studio settings')}
        data-testid="studio-settings"
      >
        <div className="studio-settings-head">
          <div>
            <h2>{t(locale, 'Studio 设置', 'Studio settings')}</h2>
            <p className="v5-modal-text">
              {t(
                locale,
                '登记供应商与模型，配置 Agent 与 Bot 角色，并处理角色待办请求。',
                'Register providers and models, configure Agent and Bot profiles, and answer profile requests.',
              )}
            </p>
          </div>
          <div className="studio-settings-head-actions">
            <button
              type="button"
              className="v5-icon-button"
              aria-label={t(locale, '刷新目录', 'Refresh catalog')}
              title={t(locale, '刷新目录', 'Refresh catalog')}
              onClick={() => void reload()}
              disabled={loading}
            >
              <RefreshCw size={15} className={loading ? 'v5-spin' : undefined} />
            </button>
            <button
              type="button"
              className="v5-icon-button"
              aria-label={t(locale, '关闭 Studio 设置', 'Close Studio settings')}
              title={t(locale, '关闭', 'Close')}
              onClick={onClose}
              data-testid="studio-settings-close"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="studio-settings-tabs" role="tablist" aria-label={t(locale, 'Studio 设置分区', 'Studio settings sections')}>
          {(['providers', 'models', 'profiles'] as SettingsTab[]).map((section) => (
            <button
              key={section}
              type="button"
              role="tab"
              id={`studio-settings-tab-${section}`}
              aria-selected={tab === section}
              aria-controls={`studio-settings-panel-${section}`}
              className={`studio-settings-tab ${tab === section ? 'is-active' : ''}`}
              data-testid={`studio-settings-tab-${section}`}
              onClick={() => {
                setTab(section)
                setError('')
                setNotice('')
              }}
            >
              {section === 'providers'
                ? t(locale, `供应商 (${providers.length})`, `Providers (${providers.length})`)
                : section === 'models'
                  ? t(locale, `模型 (${models.length})`, `Models (${models.length})`)
                  : t(locale, `角色 (${profiles.length})`, `Profiles (${profiles.length})`)}
            </button>
          ))}
        </div>

        {loadError && (
          <div className="studio-settings-load-error">
            <div className="v5-inline-error" role="alert">{loadError}</div>
            <button type="button" className="v5-outline-button v5-small" onClick={() => void reload()} disabled={loading}>
              <RefreshCw size={13} /> {t(locale, '重试', 'Retry')}
            </button>
          </div>
        )}
        {error && <div className="v5-inline-error" role="alert">{error}</div>}
        {notice && <div className="v5-inline-ok" role="status">{notice}</div>}

        <div
          className="studio-settings-body"
          role="tabpanel"
          id={`studio-settings-panel-${tab}`}
          aria-labelledby={`studio-settings-tab-${tab}`}
        >
          {loading && providers.length === 0 && models.length === 0 && profiles.length === 0 ? (
            <div className="v5-muted-line" role="status">
              <LoaderCircle size={14} className="v5-spin" />
              {t(locale, '正在加载 Studio 目录…', 'Loading Studio catalog…')}
            </div>
          ) : tab === 'providers' ? (
            renderProvidersTab()
          ) : tab === 'models' ? (
            renderModelsTab()
          ) : (
            renderProfilesTab()
          )}
        </div>
      </div>
    </div>
  )
}
