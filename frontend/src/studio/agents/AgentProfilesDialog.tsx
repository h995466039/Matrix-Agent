import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react'
import {
  Bot,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  UserCog,
  X,
} from 'lucide-react'
import { studioErrorText } from '../apiCore'
import { CfEmpty, CfError, CfField, CfLoading, CfPill, ModalDialog } from '../components/ui'
import {
  createAgentProfile,
  deleteAgentProfile,
  listAgentProfiles,
  updateAgentProfile,
  type AgentProfilePatch,
} from './agentApi'
import type { AgentProfile } from './agentModel'
import { agentStore, useAgentStore } from './agentStore'
import {
  AGENT_PROFILE_ENV_REFS_MAX,
  AGENT_PROFILE_LABEL_MAX,
  agentProfileCredentialSummary,
  agentProfileFilterOptions,
  agentProfileHomeSummary,
  groupAgentProfiles,
  parseAgentEnvRefsInput,
  validateAgentProfileForm,
} from './agentProfileModel'
import './agentProfiles.css'

interface ProfileFormState {
  mode: 'create' | 'edit'
  id: string | null
  agentId: string
  label: string
  homeMode: 'default' | 'isolated'
  homePath: string
  envRefsText: string
  credentialRef: string
  isDefault: boolean
  wasDefault: boolean
}

export default function AgentProfilesDialog({ onClose }: { onClose: () => void }) {
  const store = useAgentStore((state) => state)
  const [profiles, setProfiles] = useState<AgentProfile[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [filterAgentId, setFilterAgentId] = useState('')
  const [form, setForm] = useState<ProfileFormState | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const [formBusy, setFormBusy] = useState(false)
  const [rowBusy, setRowBusy] = useState<string | null>(null)
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const profilesRef = useRef<AgentProfile[]>([])
  const formRef = useRef<HTMLElement | null>(null)

  const applyProfiles = useCallback((items: AgentProfile[]) => {
    profilesRef.current = items
    setProfiles(items)
    agentStore.setProfiles(items)
  }, [])

  const refreshProfiles = useCallback(
    async (quiet = false): Promise<AgentProfile[] | null> => {
      if (!quiet) {
        setLoading(true)
        setLoadError(null)
      }
      try {
        const items = await listAgentProfiles()
        if (!mountedRef.current) return null
        applyProfiles(items)
        setLoadError(null)
        return items
      } catch (caught) {
        if (mountedRef.current) setLoadError(studioErrorText(caught))
        return null
      } finally {
        if (mountedRef.current && !quiet) setLoading(false)
      }
    },
    [applyProfiles],
  )

  useEffect(() => {
    mountedRef.current = true
    void refreshProfiles(false)
    if (!agentStore.getState().runtimesLoaded) {
      void agentStore.loadRuntimes().catch(() => undefined)
    }
    return () => {
      mountedRef.current = false
    }
  }, [refreshProfiles])

  const filterOptions = useMemo(
    () => agentProfileFilterOptions(profiles, store.runtimes),
    [profiles, store.runtimes],
  )
  useEffect(() => {
    if (filterAgentId && !filterOptions.some((option) => option.agentId === filterAgentId)) {
      setFilterAgentId('')
    }
  }, [filterAgentId, filterOptions])

  const groups = useMemo(
    () => groupAgentProfiles(profiles, store.runtimes, filterAgentId),
    [profiles, store.runtimes, filterAgentId],
  )
  const filteredCount = useMemo(
    () => groups.reduce((total, group) => total + group.profiles.length, 0),
    [groups],
  )

  const agentOptions = useMemo(() => {
    const installed: Array<{ agentId: string; label: string }> = []
    const others: Array<{ agentId: string; label: string }> = []
    const seen = new Set<string>()
    for (const runtime of store.runtimes) {
      if (!runtime.agentId || seen.has(runtime.agentId)) continue
      seen.add(runtime.agentId)
      const suffix = runtime.installed
        ? runtime.enabled
          ? '（已安装）'
          : '（已安装 · 已停用）'
        : '（未安装）'
      const entry = {
        agentId: runtime.agentId,
        label: `${runtime.displayName || runtime.agentId} · ${runtime.agentId}${suffix}`,
      }
      if (runtime.installed) installed.push(entry)
      else others.push(entry)
    }
    const orphanIds = [
      ...new Set(
        profiles
          .map((profile) => profile.agentId)
          .filter((agentId) => Boolean(agentId) && !seen.has(agentId)),
      ),
    ].toSorted((left, right) => left.localeCompare(right))
    for (const agentId of orphanIds) {
      others.push({ agentId, label: `${agentId}（仅已有 Profile）` })
    }
    return { installed, others }
  }, [store.runtimes, profiles])

  const canCreate = agentOptions.installed.length + agentOptions.others.length > 0

  useEffect(() => {
    if (!form) return
    const timer = window.setTimeout(() => {
      formRef.current?.scrollIntoView?.({ block: 'nearest' })
    }, 30)
    return () => window.clearTimeout(timer)
  }, [form?.mode, form?.id])

  const openCreate = () => {
    if (!canCreate) return
    const preferred =
      filterAgentId ||
      agentOptions.installed[0]?.agentId ||
      agentOptions.others[0]?.agentId ||
      ''
    setActionError(null)
    setNotice(null)
    setDeleteConfirmId(null)
    setFormError(null)
    setForm({
      mode: 'create',
      id: null,
      agentId: preferred,
      label: '',
      homeMode: 'default',
      homePath: '',
      envRefsText: '',
      credentialRef: '',
      isDefault: false,
      wasDefault: false,
    })
  }

  const openEdit = (profile: AgentProfile) => {
    setActionError(null)
    setNotice(null)
    setDeleteConfirmId(null)
    setFormError(null)
    setForm({
      mode: 'edit',
      id: profile.id,
      agentId: profile.agentId,
      label: profile.label,
      homeMode: profile.homeMode === 'isolated' ? 'isolated' : 'default',
      homePath: profile.homePath ?? '',
      envRefsText: profile.envRefs.join(', '),
      credentialRef: profile.credentialRef ?? '',
      isDefault: profile.isDefault,
      wasDefault: profile.isDefault,
    })
  }

  const patchForm = (patch: Partial<ProfileFormState>) => {
    setForm((current) => (current ? { ...current, ...patch } : current))
  }

  const submitForm = async (event?: FormEvent) => {
    event?.preventDefault()
    if (!form || formBusy) return
    const validation = validateAgentProfileForm({
      agentId: form.agentId,
      label: form.label,
      homeMode: form.homeMode,
      homePath: form.homePath,
      envRefsText: form.envRefsText,
      credentialRef: form.credentialRef,
    })
    if (validation) {
      setFormError(validation)
      return
    }
    const parsedEnv = parseAgentEnvRefsInput(form.envRefsText)
    const label = form.label.trim()
    const homePath = form.homePath.trim()
    const credentialRef = form.credentialRef.trim()
    setFormBusy(true)
    setFormError(null)
    setActionError(null)
    setNotice(null)
    try {
      if (form.mode === 'create') {
        const created = await createAgentProfile({
          agentId: form.agentId,
          label,
          homeMode: form.homeMode,
          ...(homePath ? { homePath } : {}),
          ...(parsedEnv.refs.length > 0 ? { envRefs: parsedEnv.refs } : {}),
          ...(credentialRef ? { credentialRef } : {}),
          ...(form.isDefault ? { isDefault: true } : {}),
        })
        if (!mountedRef.current) return
        const next = profilesRef.current
          .map((profile) =>
            created.isDefault && profile.agentId === created.agentId
              ? { ...profile, isDefault: false }
              : profile,
          )
          .filter((profile) => profile.id !== created.id)
        applyProfiles([...next, created])
        setForm(null)
        setNotice(`已创建 Profile「${created.label}」${created.isDefault ? '（默认）' : ''}。`)
      } else if (form.id) {
        const patch: AgentProfilePatch = {
          label,
          homeMode: form.homeMode,
          homePath,
          envRefs: parsedEnv.refs,
          credentialRef,
          ...(form.isDefault && !form.wasDefault ? { isDefault: true } : {}),
        }
        const updated = await updateAgentProfile(form.id, patch)
        if (!mountedRef.current) return
        const next = profilesRef.current.map((profile) => {
          if (profile.id === updated.id) return updated
          if (updated.isDefault && profile.agentId === updated.agentId) {
            return { ...profile, isDefault: false }
          }
          return profile
        })
        applyProfiles(next)
        setForm(null)
        setNotice(`已保存 Profile「${updated.label}」。`)
      }
      void refreshProfiles(true)
    } catch (caught) {
      if (mountedRef.current) setFormError(studioErrorText(caught))
    } finally {
      if (mountedRef.current) setFormBusy(false)
    }
  }

  const handleSetDefault = async (profile: AgentProfile) => {
    if (rowBusy) return
    setRowBusy(profile.id)
    setActionError(null)
    setNotice(null)
    try {
      const updated = await updateAgentProfile(profile.id, { isDefault: true })
      if (!mountedRef.current) return
      const next = profilesRef.current.map((item) => {
        if (item.id === updated.id) return updated
        if (item.agentId === updated.agentId) return { ...item, isDefault: false }
        return item
      })
      applyProfiles(next)
      setNotice(`已将「${updated.label}」设为 ${updated.agentId} 的默认 Profile。`)
      void refreshProfiles(true)
    } catch (caught) {
      if (mountedRef.current) setActionError(studioErrorText(caught))
    } finally {
      if (mountedRef.current) setRowBusy(null)
    }
  }

  const handleDelete = async (profile: AgentProfile) => {
    if (rowBusy) return
    setRowBusy(profile.id)
    setActionError(null)
    setNotice(null)
    try {
      await deleteAgentProfile(profile.id)
      if (!mountedRef.current) return
      applyProfiles(profilesRef.current.filter((item) => item.id !== profile.id))
      setDeleteConfirmId(null)
      if (form?.id === profile.id) setForm(null)
      setNotice(`已删除 Profile「${profile.label}」。`)
      void refreshProfiles(true)
    } catch (caught) {
      if (mountedRef.current) {
        // Default-profile protection and validation failures surface bilingually (HTTP 409/400).
        setActionError(studioErrorText(caught))
        setDeleteConfirmId(null)
      }
    } finally {
      if (mountedRef.current) setRowBusy(null)
    }
  }

  return (
    <ModalDialog
      title="Agent 配置档案"
      subtitle="管理各 Agent 运行时的 Profile：主目录模式与路径、环境变量引用、凭据引用与默认项。"
      size="wide"
      className="cf-agent-profiles-dialog"
      onClose={onClose}
      busy={formBusy}
      footer={
        <button type="button" className="btn" onClick={onClose} disabled={formBusy}>
          关闭
        </button>
      }
    >
      <div className="ap-dialog" data-page="agent-profiles">
        <div className="ap-toolbar">
          <div className="ap-toolbar-left">
            <label className="cf-filter">
              <span>运行时</span>
              <select
                className="cf-select"
                value={filterAgentId}
                onChange={(event) => setFilterAgentId(event.target.value)}
                aria-label="按 Agent 运行时筛选 Profile"
                disabled={loading && profiles.length === 0}
              >
                <option value="">全部运行时</option>
                {filterOptions.map((option) => (
                  <option key={option.agentId} value={option.agentId}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <CfPill tone="muted">共 {profiles.length} 个 Profile</CfPill>
            {filterAgentId ? <CfPill tone="info">筛选后 {filteredCount} 个</CfPill> : null}
          </div>
          <div className="cf-row-wrap ap-toolbar-actions">
            <button
              type="button"
              className="btn cf-btn-sm"
              onClick={() => void refreshProfiles(false)}
              disabled={loading}
            >
              <RefreshCw
                size={13}
                className={loading ? 'page-spin' : undefined}
                aria-hidden="true"
              />
              刷新
            </button>
            <button
              type="button"
              className="btn cf-btn-sm primary"
              onClick={openCreate}
              disabled={loading || !canCreate}
              title={
                canCreate
                  ? '创建新的 Agent Profile'
                  : '暂无可用 Agent 运行时，请先在 Agents 页面重新探测'
              }
            >
              <Plus size={13} aria-hidden="true" />
              新建 Profile
            </button>
          </div>
        </div>

        {actionError ? <CfError message={actionError} /> : null}
        {notice ? (
          <p className="cf-notice ap-notice" role="status">
            {notice}
          </p>
        ) : null}
        {loadError ? (
          <div className="ap-alert-row" role="alert">
            <CfError message={`加载 Profile 失败：${loadError}`} />
            <button
              type="button"
              className="btn cf-btn-sm"
              onClick={() => void refreshProfiles(false)}
              disabled={loading}
            >
              重试
            </button>
          </div>
        ) : null}

        {form ? (
          <section
            ref={formRef}
            className="ap-form-card"
            aria-label={form.mode === 'create' ? '新建 Profile' : '编辑 Profile'}
          >
            <div className="ap-form-head">
              <div className="ap-form-title">
                <b>{form.mode === 'create' ? '新建 Profile' : `编辑 Profile · ${form.label || form.id || ''}`}</b>
                <small className="cf-muted">
                  {form.mode === 'create'
                    ? 'Profile 仅保存主目录配置与引用标识，不读取或保存明文密钥。'
                    : '修改后对之后启动的会话生效；不会改写历史会话配置。'}
                </small>
              </div>
              <button
                type="button"
                className="icon"
                aria-label="关闭 Profile 表单"
                title="关闭表单"
                onClick={() => {
                  setForm(null)
                  setFormError(null)
                }}
                disabled={formBusy}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
            <form className="cf-form" onSubmit={(event) => void submitForm(event)} noValidate>
              <div className="cf-form-grid">
                <CfField
                  label="Agent 运行时（agentId）"
                  hint={
                    form.mode === 'edit'
                      ? 'Profile 所属运行时创建后不可更改。'
                      : '列出全部已探测运行时（含未安装）；已安装的运行时排在前面。'
                  }
                >
                  {form.mode === 'edit' ? (
                    <input
                      className="cf-input cf-mono"
                      value={form.agentId}
                      readOnly
                      disabled
                      aria-label="Agent 运行时"
                    />
                  ) : (
                    <select
                      className="cf-select"
                      value={form.agentId}
                      onChange={(event) => patchForm({ agentId: event.target.value })}
                      disabled={formBusy}
                      aria-label="Agent 运行时"
                    >
                      {!canCreate ? <option value="">（暂无可用运行时）</option> : null}
                      {agentOptions.installed.length > 0 ? (
                        <optgroup label="已安装运行时">
                          {agentOptions.installed.map((option) => (
                            <option key={option.agentId} value={option.agentId}>
                              {option.label}
                            </option>
                          ))}
                        </optgroup>
                      ) : null}
                      {agentOptions.others.length > 0 ? (
                        <optgroup label="其他运行时（未安装 / 仅已有 Profile）">
                          {agentOptions.others.map((option) => (
                            <option key={option.agentId} value={option.agentId}>
                              {option.label}
                            </option>
                          ))}
                        </optgroup>
                      ) : null}
                    </select>
                  )}
                </CfField>
                <CfField
                  label="显示名称（label）"
                  hint={`1–${AGENT_PROFILE_LABEL_MAX} 个字符；同一个 Agent 下不能重名。`}
                >
                  <input
                    className="cf-input"
                    value={form.label}
                    onChange={(event) => patchForm({ label: event.target.value })}
                    placeholder="例如：工作区隔离 / Codex 登录态"
                    maxLength={AGENT_PROFILE_LABEL_MAX}
                    disabled={formBusy}
                  />
                </CfField>
                <CfField label="主目录模式（homeMode）">
                  <select
                    className="cf-select"
                    value={form.homeMode}
                    onChange={(event) =>
                      patchForm({ homeMode: event.target.value === 'isolated' ? 'isolated' : 'default' })
                    }
                    disabled={formBusy}
                  >
                    <option value="default">默认主目录（default）</option>
                    <option value="isolated">隔离主目录（isolated）</option>
                  </select>
                </CfField>
                <CfField
                  label={`主目录路径（homePath${form.homeMode === 'isolated' ? '，必填' : '，可选'}）`}
                  hint="必须是绝对路径（如 /abs/path 或 C:\\path）；isolated 模式下必填，default 模式留空则使用 Agent 默认目录。"
                >
                  <input
                    className="cf-input cf-mono"
                    value={form.homePath}
                    onChange={(event) => patchForm({ homePath: event.target.value })}
                    placeholder={form.homeMode === 'isolated' ? '/abs/path/to/agent-home' : '留空使用默认目录'}
                    disabled={formBusy}
                    spellCheck={false}
                  />
                </CfField>
                <CfField
                  label={`环境变量引用（envRefs，逗号分隔，最多 ${AGENT_PROFILE_ENV_REFS_MAX} 个）`}
                  hint="仅填写环境变量名；RELAY_ / MATRIX_ / MCP_ 前缀及 NODE_OPTIONS 等保留名称会被拒绝。只保存引用名，不读取或保存变量值。"
                >
                  <input
                    className="cf-input cf-mono"
                    value={form.envRefsText}
                    onChange={(event) => patchForm({ envRefsText: event.target.value })}
                    placeholder="OPENAI_API_KEY, ANTHROPIC_API_KEY"
                    disabled={formBusy}
                    spellCheck={false}
                  />
                </CfField>
                <CfField
                  label="凭据引用（credentialRef，可选）"
                  hint="只保存引用标识（如 env:OPENAI_API_KEY、keychain:codex），禁止填写明文密钥；不会读取或保存密钥值。"
                >
                  <input
                    className="cf-input cf-mono"
                    value={form.credentialRef}
                    onChange={(event) => patchForm({ credentialRef: event.target.value })}
                    placeholder="env:OPENAI_API_KEY 或 keychain:codex"
                    disabled={formBusy}
                    spellCheck={false}
                  />
                </CfField>
              </div>
              <label className="cf-check">
                <input
                  type="checkbox"
                  checked={form.isDefault}
                  onChange={(event) => patchForm({ isDefault: event.target.checked })}
                  disabled={formBusy || (form.mode === 'edit' && form.wasDefault)}
                />
                设为该 Agent 的默认 Profile
              </label>
              {form.mode === 'edit' && form.wasDefault ? (
                <p className="cf-muted ap-hint">
                  默认 Profile 不能直接取消默认；请将另一个 Profile 设为默认后再操作。
                </p>
              ) : null}
              {form.mode === 'create' && !form.isDefault ? (
                <p className="cf-muted ap-hint">
                  如果该 Agent 还没有任何 Profile，服务端会自动将新建的 Profile 设为默认。
                </p>
              ) : null}
              <CfError message={formError} />
              <div className="cf-row-wrap ap-form-actions">
                <button type="submit" className="btn primary" disabled={formBusy || !form.agentId}>
                  {formBusy ? (
                    <Loader2 size={14} className="page-spin" aria-hidden="true" />
                  ) : (
                    <Plus size={14} aria-hidden="true" />
                  )}
                  {formBusy ? '保存中…' : form.mode === 'create' ? '创建 Profile' : '保存修改'}
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setForm(null)
                    setFormError(null)
                  }}
                  disabled={formBusy}
                >
                  取消
                </button>
              </div>
            </form>
          </section>
        ) : null}

        {loading && profiles.length === 0 ? <CfLoading label="加载 Agent Profile…" /> : null}

        {!loading && groups.length === 0 ? (
          <CfEmpty
            icon={<UserCog size={26} aria-hidden="true" />}
            title={filterAgentId ? '该运行时暂无 Profile' : '还没有 Profile'}
            description={
              filterAgentId
                ? '切换运行时筛选，或为当前运行时新建一个 Profile。'
                : 'Profile 用于保存 Agent 的主目录模式、环境变量引用与凭据引用；不保存明文密钥。创建后可在启动 Agent 时选择。'
            }
            action={
              filterAgentId ? (
                <button
                  type="button"
                  className="btn"
                  onClick={() => setFilterAgentId('')}
                >
                  清除筛选
                </button>
              ) : (
                <button
                  type="button"
                  className="btn primary"
                  onClick={openCreate}
                  disabled={!canCreate}
                >
                  <Plus size={14} aria-hidden="true" />
                  新建 Profile
                </button>
              )
            }
          />
        ) : null}

        {groups.map((group) => (
          <section
            key={group.agentId}
            className="ap-group"
            aria-label={`${group.displayName} Profile`}
          >
            <header className="ap-group-head">
              <div className="cf-row-wrap">
                <span className="cf-avatar" aria-hidden="true">
                  <Bot size={14} />
                </span>
                <b>{group.displayName}</b>
                <span className="cf-mono cf-muted">{group.agentId}</span>
              </div>
              <CfPill tone="muted">{group.profiles.length} 个</CfPill>
            </header>
            <div className="ap-list">
              {group.profiles.map((profile) => {
                const credential = agentProfileCredentialSummary(profile)
                const homeSummary = agentProfileHomeSummary(profile)
                const rowBusyNow = rowBusy === profile.id
                const confirmingDelete = deleteConfirmId === profile.id
                return (
                  <article
                    key={profile.id}
                    className={`ap-card ${profile.isDefault ? 'is-default' : ''}`}
                  >
                    <div className="ap-card-main">
                      <div className="cf-row-wrap">
                        <b className="ap-label">{profile.label}</b>
                        {profile.isDefault ? <CfPill tone="ok">默认</CfPill> : null}
                        <CfPill tone={profile.homeMode === 'isolated' ? 'info' : 'muted'}>
                          {profile.homeMode === 'isolated' ? '隔离主目录' : '默认主目录'}
                        </CfPill>
                        <CfPill tone={credential.configured ? 'info' : 'muted'}>
                          {credential.label}
                        </CfPill>
                      </div>
                      <div className="ap-kv">
                        <span>运行时</span>
                        <code className="cf-break">{profile.agentId}</code>
                        <span>Profile ID</span>
                        <code className="cf-break">{profile.id}</code>
                        <span>主目录</span>
                        <code className="cf-break">{homeSummary}</code>
                        <span>环境变量引用</span>
                        {profile.envRefs.length > 0 ? (
                          <div className="ap-chips">
                            {profile.envRefs.map((ref) => (
                              <code key={ref} className="ap-chip">
                                {ref}
                              </code>
                            ))}
                          </div>
                        ) : (
                          <span className="cf-muted">未引用环境变量</span>
                        )}
                        <span>凭据引用</span>
                        {profile.credentialRef ? (
                          <code className="cf-break">{profile.credentialRef}</code>
                        ) : (
                          <span className="cf-muted">未配置凭据引用</span>
                        )}
                      </div>
                    </div>
                    <div className="cf-row-wrap ap-card-actions">
                      {!profile.isDefault ? (
                        <button
                          type="button"
                          className="btn cf-btn-sm"
                          onClick={() => void handleSetDefault(profile)}
                          disabled={rowBusy !== null || formBusy || form !== null}
                          title="将该 Profile 设为所属 Agent 的默认 Profile"
                        >
                          设为默认
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="btn cf-btn-sm"
                        onClick={() => openEdit(profile)}
                        disabled={rowBusy !== null || formBusy}
                      >
                        <Pencil size={12} aria-hidden="true" />
                        编辑
                      </button>
                      {confirmingDelete ? (
                        <>
                          <button
                            type="button"
                            className="btn cf-btn-sm cf-btn-danger"
                            onClick={() => void handleDelete(profile)}
                            disabled={rowBusyNow || formBusy || form !== null}
                          >
                            {rowBusyNow ? (
                              <Loader2 size={12} className="page-spin" aria-hidden="true" />
                            ) : (
                              <Trash2 size={12} aria-hidden="true" />
                            )}
                            确认删除
                          </button>
                          <button
                            type="button"
                            className="btn cf-btn-sm"
                            onClick={() => setDeleteConfirmId(null)}
                            disabled={rowBusyNow}
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="btn cf-btn-sm cf-btn-danger-outline"
                          onClick={() => {
                            setDeleteConfirmId(profile.id)
                            setActionError(null)
                            setNotice(null)
                          }}
                          disabled={rowBusy !== null || formBusy || form !== null}
                          title={
                            profile.isDefault
                              ? '默认 Profile 删除会被服务端拒绝（409），请先将其他 Profile 设为默认'
                              : '删除该 Profile'
                          }
                        >
                          <Trash2 size={12} aria-hidden="true" />
                          删除
                        </button>
                      )}
                    </div>
                    {confirmingDelete ? (
                      <div className="ap-delete-confirm">
                        <p className="ap-hint">
                          确认删除 Profile「{profile.label}」？该操作不可撤销。
                          {profile.isDefault
                            ? ' 这是默认 Profile，服务端会以 409 拒绝删除；请先将另一个 Profile 设为默认。'
                            : ''}
                        </p>
                      </div>
                    ) : null}
                  </article>
                )
              })}
            </div>
          </section>
        ))}
      </div>
    </ModalDialog>
  )
}
