import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Bot, Loader2, Play, RefreshCw } from 'lucide-react'
import { studioErrorText } from '../apiCore'
import { useStudio, useStudioActions } from '../store'
import { CfError, CfField, CfLoading, CfPill, ModalDialog } from '../components/ui'
import { listWorkspaces, getWorkspace } from '../fleet/fleetApi'
import {
  agentCapabilitySummary,
  runtimeModelIds,
  runtimeStatus,
  runtimeSupportsChatMode,
  type AgentSession,
} from './agentModel'
import { agentStore, useAgentStore } from './agentStore'

interface Props {
  initialAgentId?: string
  onClose: () => void
  onLaunched: (session: AgentSession) => void
}

interface WorkspaceOption {
  id: string
  name: string
}

interface ProjectOption {
  id: string
  code: string
  name: string
}

export default function AgentLaunchDialog({ initialAgentId, onClose, onLaunched }: Props) {
  const actions = useStudioActions()
  const store = useAgentStore((state) => state)
  const studioProjects = useStudio((state) => state.projects)
  const studioSpaces = useStudio((state) => state.spaces)

  const [workspaceOptions, setWorkspaceOptions] = useState<WorkspaceOption[]>([])
  const [workspaceProjects, setWorkspaceProjects] = useState<ProjectOption[] | null>(null)
  const [agentId, setAgentId] = useState(initialAgentId ?? '')
  const [profileId, setProfileId] = useState('')
  const [spaceId, setSpaceId] = useState('')
  const [projectId, setProjectId] = useState('')
  const [dedicatedWorktree, setDedicatedWorktree] = useState(true)
  const [worktreePath, setWorktreePath] = useState('')
  const [branch, setBranch] = useState('')
  const [baseRef, setBaseRef] = useState('')
  const [mode, setMode] = useState<'chat' | 'terminal'>('chat')
  const [model, setModel] = useState('')
  const [effort, setEffort] = useState<'' | 'low' | 'medium' | 'high'>('')
  const [title, setTitle] = useState('')
  const [prompt, setPrompt] = useState('')
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [targetError, setTargetError] = useState<string | null>(null)
  const [worktreeError, setWorktreeError] = useState<string | null>(null)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const agentSelectRef = useRef<HTMLSelectElement>(null)
  const projectSelectRef = useRef<HTMLSelectElement>(null)
  const worktreePathRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    let cancelled = false
    if (!store.runtimesLoaded) {
      void agentStore.loadRuntimes().catch(() => undefined)
    }
    void listWorkspaces(false)
      .then((items) => {
        if (cancelled) return
        const fromApi = items.map((item) => ({ id: item.id, name: item.name }))
        const map = new Map(fromApi.map((item) => [item.id, item]))
        for (const space of studioSpaces) {
          if (!map.has(space.id)) map.set(space.id, { id: space.id, name: space.name })
        }
        setWorkspaceOptions([...map.values()])
      })
      .catch(() => {
        if (cancelled) return
        setWorkspaceOptions(studioSpaces.map((space) => ({ id: space.id, name: space.name })))
      })
    return () => {
      cancelled = true
    }
  }, [store.runtimesLoaded, studioSpaces])

  useEffect(() => {
    if (agentId) return
    const installed = store.runtimes.find((runtime) => runtime.installed && runtime.enabled)
    const fallback = installed ?? store.runtimes[0]
    if (fallback) setAgentId(fallback.agentId)
  }, [agentId, store.runtimes])

  const selectedRuntime = useMemo(
    () => store.runtimes.find((runtime) => runtime.agentId === agentId) ?? null,
    [store.runtimes, agentId],
  )

  useEffect(() => {
    if (!agentId) return
    setProfileId('')
    setModel(selectedRuntime?.defaultModel ?? '')
    void agentStore.loadProfiles(agentId)
    // Only reset defaults when the selected runtime changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId])

  useEffect(() => {
    if (!spaceId) {
      setWorkspaceProjects(null)
      return
    }
    let cancelled = false
    void getWorkspace(spaceId)
      .then((workspace) => {
        if (cancelled) return
        const repos: ProjectOption[] =
          workspace.repos.length > 0
            ? workspace.repos.map((repo) => ({
                id: repo.projectId,
                code: repo.projectCode || repo.projectId,
                name: repo.projectName || repo.projectCode || repo.projectId,
              }))
            : workspace.members.map((member) => ({
                id: member.projectId,
                code: member.projectCode || member.projectId,
                name: member.projectName || member.projectCode || member.projectId,
              }))
        setWorkspaceProjects(repos)
        setProjectId((current) =>
          current && repos.some((repo) => repo.id === current) ? current : repos[0]?.id ?? current,
        )
      })
      .catch(() => {
        if (!cancelled) setWorkspaceProjects(null)
      })
    return () => {
      cancelled = true
    }
  }, [spaceId])

  const projectOptions: ProjectOption[] = useMemo(() => {
    if (workspaceProjects && workspaceProjects.length > 0) return workspaceProjects
    return studioProjects.map((project) => ({
      id: project.id,
      code: project.code,
      name: project.name,
    }))
  }, [workspaceProjects, studioProjects])

  const runtimeProfiles = store.profiles.filter((profile) => profile.agentId === agentId)
  const status = selectedRuntime ? runtimeStatus(selectedRuntime) : null
  const models = runtimeModelIds(selectedRuntime)
  const modeSupported = selectedRuntime ? runtimeSupportsChatMode(selectedRuntime, mode) : true
  const canSubmit =
    !busy &&
    Boolean(selectedRuntime) &&
    Boolean(selectedRuntime?.installed) &&
    Boolean(selectedRuntime?.enabled) &&
    modeSupported
  const effortText = effort === 'low' ? '低' : effort === 'medium' ? '中' : effort === 'high' ? '高' : ''
  const selectedProfile = runtimeProfiles.find((profile) => profile.id === profileId)
  const trimmedModel = model.trim()
  const trimmedTitle = title.trim()
  const advancedSummary = [
    selectedProfile?.label ?? '',
    trimmedModel && trimmedModel !== (selectedRuntime?.defaultModel ?? '') ? trimmedModel : '',
    effortText,
    trimmedTitle,
  ]
    .filter(Boolean)
    .join('、')

  const submit = async (event?: FormEvent) => {
    event?.preventDefault()
    if (busy) return
    setTargetError(null)
    setWorktreeError(null)
    setSubmitError(null)
    if (!selectedRuntime) {
      setSubmitError('请选择 Agent 运行时。')
      agentSelectRef.current?.focus()
      return
    }
    if (!status?.available) {
      setSubmitError(status?.detail || '所选 Agent 当前不可用，请先安装/启用后重新探测。')
      agentSelectRef.current?.focus()
      return
    }
    if (!spaceId && !projectId) {
      setTargetError('至少需要选择工作区或项目之一。')
      projectSelectRef.current?.focus()
      return
    }
    if (spaceId && dedicatedWorktree && !projectId) {
      setTargetError('在当前工作区创建独立工作树前，请先选择项目。')
      projectSelectRef.current?.focus()
      return
    }
    if (!dedicatedWorktree && spaceId && worktreePath.trim() && !/^([a-zA-Z]:[\\/]|\/)/.test(worktreePath.trim())) {
      setWorktreeError('工作树路径必须是绝对路径。')
      worktreePathRef.current?.focus()
      return
    }
    setBusy(true)
    setSubmitError(null)
    try {
      const session = await agentStore.launch({
        agentId,
        mode,
        ...(spaceId ? { spaceId } : {}),
        ...(projectId ? { projectId } : {}),
        ...(profileId ? { profileId } : {}),
        ...(model.trim() ? { model: model.trim() } : {}),
        ...(effort ? { effort } : {}),
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
        ...(spaceId
          ? dedicatedWorktree
            ? {
                dedicatedWorktree: true,
                worktreeMode: 'new' as const,
                ...(branch.trim() ? { branch: branch.trim() } : {}),
                ...(baseRef.trim() ? { baseRef: baseRef.trim() } : {}),
              }
            : {
                dedicatedWorktree: false,
                worktreeMode: 'reuse' as const,
                ...(worktreePath.trim() ? { worktreePath: worktreePath.trim() } : {}),
              }
          : worktreePath.trim()
            ? { worktreePath: worktreePath.trim() }
            : {}),
      })
      actions.showToast(
        'Agent 会话已启动',
        `${session.agentId} · ${session.id}${session.worktreePath ? ' · 已绑定工作树' : ''}`,
        'ok',
      )
      onLaunched(session)
      onClose()
    } catch (caught) {
      setSubmitError(studioErrorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalDialog
      title="启动 Agent 会话"
      subtitle="选择本机已探测的 Agent CLI、工作区/项目与运行形态；默认建议每个 Agent 使用独立工作树。"
      size="wide"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button
            type="submit"
            form="cf-agent-launch-form"
            className="btn primary"
            disabled={!canSubmit}
          >
            {busy ? (
              <Loader2 size={14} className="page-spin" aria-hidden="true" />
            ) : (
              <Play size={14} aria-hidden="true" />
            )}
            {busy ? '启动中…' : '启动会话'}
          </button>
        </>
      }
    >
      <form
        id="cf-agent-launch-form"
        className="cf-form"
        noValidate
        onSubmit={(event) => void submit(event)}
      >
        <div className="cf-form-grid">
          <CfField label="Agent 运行时" htmlFor="cf-agent-launch-runtime">
            <select
              id="cf-agent-launch-runtime"
              ref={agentSelectRef}
              className="cf-select"
              value={agentId}
              onChange={(event) => {
                setAgentId(event.target.value)
                setTargetError(null)
                setWorktreeError(null)
                setSubmitError(null)
              }}
              disabled={busy || store.runtimesLoading}
            >
              {store.runtimes.length === 0 ? <option value="">（暂无探测结果）</option> : null}
              {store.runtimes.map((runtime) => (
                <option key={runtime.agentId} value={runtime.agentId}>
                  {runtime.displayName} · {runtime.agentId}
                  {runtime.installed ? (runtime.enabled ? '' : '（已停用）') : '（未安装）'}
                </option>
              ))}
            </select>
          </CfField>
          <CfField label="运行形态" htmlFor="cf-agent-launch-mode">
            <select
              id="cf-agent-launch-mode"
              className="cf-select"
              value={mode}
              onChange={(event) => {
                setMode(event.target.value === 'terminal' ? 'terminal' : 'chat')
                setTargetError(null)
                setWorktreeError(null)
                setSubmitError(null)
              }}
              disabled={busy}
            >
              <option value="chat">Chat（结构化或 PTY-backed 聊天）</option>
              <option value="terminal" disabled={!modeSupported}>
                终端（xterm 全功能 PTY）
              </option>
            </select>
          </CfField>
        </div>

        {!selectedRuntime && store.runtimesLoading ? <CfLoading label="正在探测本机 Agent…" /> : null}
        {selectedRuntime ? (
          <div className={`cf-runtime-summary ${status?.available ? '' : 'is-unavailable'}`}>
            <div className="cf-row-wrap">
              <Bot size={15} aria-hidden="true" />
              <b>{selectedRuntime.displayName}</b>
              <CfPill tone={status?.available ? 'ok' : 'warn'}>{status?.label}</CfPill>
              <CfPill tone="muted">{selectedRuntime.source}</CfPill>
              {selectedRuntime.version ? (
                <small className="cf-mono cf-muted">v{selectedRuntime.version}</small>
              ) : null}
              <button
                type="button"
                className="btn cf-btn-sm"
                onClick={() =>
                  void agentStore.loadRuntimes({ refresh: true }).catch(() => undefined)
                }
                disabled={store.runtimesLoading}
              >
                <RefreshCw
                  size={12}
                  className={store.runtimesLoading ? 'page-spin' : undefined}
                  aria-hidden="true"
                />
                重新探测
              </button>
            </div>
            <div className="cf-row-wrap">
              {agentCapabilitySummary(selectedRuntime).map((capability) => (
                <CfPill key={capability} tone="info">
                  {capability}
                </CfPill>
              ))}
              {selectedRuntime.executablePath ? (
                <small className="cf-mono cf-muted cf-break">
                  {selectedRuntime.executablePath}
                </small>
              ) : null}
            </div>
            {status && !status.available ? (
              <p className="cf-notice cf-notice--warn">安装/修复提示：{status.detail}</p>
            ) : null}
            {selectedRuntime.error && status?.available ? (
              <p className="cf-notice cf-notice--warn">探测信息：{selectedRuntime.error}</p>
            ) : null}
          </div>
        ) : null}

        {store.runtimesError ? <CfError message={`加载 Agent 目录失败：${store.runtimesError}`} /> : null}

        <div className="cf-form-grid">
          <CfField
            label="工作区（可选）"
            htmlFor="cf-agent-launch-space"
            hint="选择工作区后，可为该 Agent 创建独立工作树。"
          >
            <select
              id="cf-agent-launch-space"
              className="cf-select"
              value={spaceId}
              onChange={(event) => {
                const next = event.target.value
                setSpaceId(next)
                setProjectId('')
                setTargetError(null)
                setWorktreeError(null)
                setSubmitError(null)
              }}
              disabled={busy}
            >
              <option value="">不使用工作区</option>
              {workspaceOptions.map((workspace) => (
                <option key={workspace.id} value={workspace.id}>
                  {workspace.name} · {workspace.id}
                </option>
              ))}
            </select>
          </CfField>
          <CfField
            label="项目（可选）"
            htmlFor="cf-agent-launch-project"
            hint="与工作区至少选择一项；在工作区中创建独立工作树时需选择项目。"
            error={targetError}
            errorId="cf-agent-launch-project-error"
          >
            <select
              id="cf-agent-launch-project"
              ref={projectSelectRef}
              className="cf-select"
              value={projectId}
              onChange={(event) => {
                setProjectId(event.target.value)
                setTargetError(null)
                setWorktreeError(null)
                setSubmitError(null)
              }}
              disabled={busy}
              aria-invalid={Boolean(targetError)}
              aria-describedby="cf-agent-launch-project-error"
            >
              <option value="">请选择项目</option>
              {projectOptions.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name || project.code} · {project.code}
                </option>
              ))}
            </select>
          </CfField>
        </div>

        {spaceId ? (
          <div className="cf-form-grid">
            <div className="cf-field cf-span-2">
              <label className="cf-check">
                <input
                  type="checkbox"
                  checked={dedicatedWorktree}
                  onChange={(event) => {
                    setDedicatedWorktree(event.target.checked)
                    setTargetError(null)
                    setWorktreeError(null)
                    setSubmitError(null)
                  }}
                  disabled={busy}
                />
                为该 Agent 创建独立工作树（推荐；多个 Agent 共用工作树可能冲突）
              </label>
            </div>
            {dedicatedWorktree ? (
              <>
                <CfField label="新分支名（可选，留空自动生成）">
                  <input
                    className="cf-input cf-mono"
                    value={branch}
                    onChange={(event) => setBranch(event.target.value)}
                    placeholder="matrix/agent/..."
                    disabled={busy}
                  />
                </CfField>
                <CfField label="起始分支或提交（可选）">
                  <input
                    className="cf-input cf-mono"
                    value={baseRef}
                    onChange={(event) => setBaseRef(event.target.value)}
                    placeholder="main"
                    disabled={busy}
                  />
                </CfField>
              </>
            ) : (
              <CfField
                label="复用已有的工作树路径（可选，绝对路径）"
                hint="需位于项目根目录或工作区的工作树内，否则路径不会被允许。"
                className="cf-span-2"
                htmlFor="cf-agent-launch-worktree-path"
                error={worktreeError ?? undefined}
                errorId="cf-agent-launch-worktree-path-error"
              >
                <input
                  id="cf-agent-launch-worktree-path"
                  ref={worktreePathRef}
                  className="cf-input cf-mono"
                  value={worktreePath}
                  onChange={(event) => {
                    setWorktreePath(event.target.value)
                    setWorktreeError(null)
                    setSubmitError(null)
                  }}
                  placeholder="留空使用工作区成员默认工作树/项目根目录"
                  disabled={busy}
                  aria-invalid={Boolean(worktreeError)}
                  aria-describedby={
                    worktreeError ? 'cf-agent-launch-worktree-path-error' : undefined
                  }
                />
              </CfField>
            )}
          </div>
        ) : (
          <CfField
            label="工作树路径（可选，绝对路径）"
            hint="未选择工作区时，留空将使用项目根目录或其工作树。"
            htmlFor="cf-agent-launch-worktree-path"
            error={worktreeError ?? undefined}
            errorId="cf-agent-launch-worktree-path-error"
          >
            <input
              id="cf-agent-launch-worktree-path"
              ref={worktreePathRef}
              className="cf-input cf-mono"
              value={worktreePath}
              onChange={(event) => {
                setWorktreePath(event.target.value)
                setWorktreeError(null)
                setSubmitError(null)
              }}
              placeholder="/abs/path/to/repo"
              disabled={busy}
              aria-invalid={Boolean(worktreeError)}
              aria-describedby={
                worktreeError ? 'cf-agent-launch-worktree-path-error' : undefined
              }
            />
          </CfField>
        )}

        <CfField
          label="初始 Prompt（可选）"
          hint="启动后自动发送给 Agent；重启会话时不会自动重放此 prompt。"
        >
          <textarea
            className="cf-textarea"
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            rows={3}
            placeholder="描述希望 Agent 完成的任务…"
            disabled={busy}
          />
        </CfField>

        <details
          className="cf-advanced-settings"
          onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
        >
          <summary>
            高级选项 · 模型、推理强度与标题
            {!advancedOpen && advancedSummary ? (
              <span className="cf-muted"> · {advancedSummary}</span>
            ) : null}
          </summary>
          <div className="cf-advanced-body">
            <div className="cf-form-grid">
              <CfField label="配置档案（可选）">
                <select
                  className="cf-select"
                  value={profileId}
                  onChange={(event) => setProfileId(event.target.value)}
                  disabled={busy || store.profilesLoading}
                >
                  <option value="">不使用配置档案（默认环境）</option>
                  {runtimeProfiles.map((profile) => (
                    <option key={profile.id} value={profile.id}>
                      {profile.label}
                      {profile.isDefault ? '（默认）' : ''}
                    </option>
                  ))}
                </select>
              </CfField>
              <CfField label="模型（可选，可手动输入）">
                <input
                  className="cf-input cf-mono"
                  list="cf-agent-launch-models"
                  value={model}
                  onChange={(event) => setModel(event.target.value)}
                  placeholder={selectedRuntime?.defaultModel || '留空使用默认模型'}
                  disabled={busy}
                />
                <datalist id="cf-agent-launch-models">
                  {models.map((item) => (
                    <option key={item} value={item} />
                  ))}
                </datalist>
              </CfField>
              <CfField label="推理强度">
                <select
                  className="cf-select"
                  value={effort}
                  onChange={(event) =>
                    setEffort(event.target.value as '' | 'low' | 'medium' | 'high')
                  }
                  disabled={busy}
                >
                  <option value="">默认</option>
                  <option value="low">低</option>
                  <option value="medium">中</option>
                  <option value="high">高</option>
                </select>
              </CfField>
              <CfField label="会话标题（可选）">
                <input
                  className="cf-input"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder="例如：修复支付回调"
                  maxLength={200}
                  disabled={busy}
                />
              </CfField>
            </div>
          </div>
        </details>
        <div className="cf-form-feedback">
          <CfError message={submitError} />
        </div>
      </form>
    </ModalDialog>
  )
}
