import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Loader2, Plus, Workflow } from 'lucide-react'
import { studioErrorText } from '../apiCore'
import { CfError, CfField, CfPill, ModalDialog } from '../components/ui'
import { runtimeModelIds, runtimeStatus } from '../agents/agentModel'
import { agentStore, useAgentStore } from '../agents/agentStore'
import { collabStore } from './collabStore'
import type { CollabRunCreateResult } from './collabApi'

export interface CollabWorkspaceOption {
  id: string
  name: string
}

interface Props {
  workspaceOptions: CollabWorkspaceOption[]
  onClose: () => void
  onCreated: (result: CollabRunCreateResult) => void
}

export default function CreateRunDialog({ workspaceOptions, onClose, onCreated }: Props) {
  const agentState = useAgentStore((state) => state)
  const [spaceId, setSpaceId] = useState(workspaceOptions[0]?.id ?? '')
  const [title, setTitle] = useState('')
  const [goal, setGoal] = useState('')
  const [withCoordinator, setWithCoordinator] = useState(false)
  const [agentId, setAgentId] = useState('')
  const [mode, setMode] = useState<'chat' | 'terminal'>('chat')
  const [model, setModel] = useState('')
  const [effort, setEffort] = useState<'' | 'low' | 'medium' | 'high'>('high')
  const [profileId, setProfileId] = useState('')
  const [worktreeMode, setWorktreeMode] = useState<'new' | 'dedicated' | 'reuse'>('new')
  const [coordinatorTitle, setCoordinatorTitle] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!agentState.runtimesLoaded) {
      void agentStore.loadRuntimes().catch(() => undefined)
    }
  }, [agentState.runtimesLoaded])

  useEffect(() => {
    if (!spaceId && workspaceOptions.length > 0) setSpaceId(workspaceOptions[0]!.id)
  }, [spaceId, workspaceOptions])

  useEffect(() => {
    if (agentId) return
    const installed = agentState.runtimes.find((runtime) => runtime.installed && runtime.enabled)
    const fallback = installed ?? agentState.runtimes[0]
    if (fallback) setAgentId(fallback.agentId)
  }, [agentId, agentState.runtimes])

  const selectedRuntime = useMemo(
    () => agentState.runtimes.find((runtime) => runtime.agentId === agentId) ?? null,
    [agentState.runtimes, agentId],
  )
  const status = selectedRuntime ? runtimeStatus(selectedRuntime) : null

  useEffect(() => {
    if (!agentId) return
    setProfileId('')
    setModel(selectedRuntime?.defaultModel ?? '')
    void agentStore.loadProfiles(agentId)
    // Only reset defaults when selecting another runtime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId])

  const profiles = agentState.profiles.filter((profile) => profile.agentId === agentId)
  const models = runtimeModelIds(selectedRuntime)
  const coordinatorReady = Boolean(selectedRuntime?.installed && selectedRuntime?.enabled)
  const canSubmit = !busy && Boolean(spaceId) && Boolean(title.trim()) && (!withCoordinator || coordinatorReady)

  const submit = async (event?: FormEvent) => {
    event?.preventDefault()
    if (busy) return
    if (!spaceId) {
      setError('请选择工作区（spaceId）。')
      return
    }
    if (!title.trim()) {
      setError('请输入 Run 标题。')
      return
    }
    if (withCoordinator && !coordinatorReady) {
      setError('所选 Coordinator Agent 未安装或已停用，无法启动。')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const result = await collabStore.createRun({
        spaceId,
        title: title.trim(),
        ...(goal.trim() ? { goal: goal.trim() } : {}),
        ...(withCoordinator
          ? {
              coordinator: {
                agentId,
                mode,
                ...(model.trim() ? { model: model.trim() } : {}),
                ...(effort ? { effort } : {}),
                ...(profileId ? { profileId } : {}),
                worktreeMode,
                ...(coordinatorTitle.trim() ? { title: coordinatorTitle.trim() } : {}),
              },
            }
          : {}),
      })
      onCreated(result)
    } catch (caught) {
      setError(studioErrorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalDialog
      title="新建协作 Run"
      subtitle="在已有工作区内创建多 Agent 协作运行；协调者可选，任务/消息/派发可随时由操作员与 Agent 有机调整。"
      size="wide"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="submit" form="cf-create-run-form" className="btn primary" disabled={!canSubmit}>
            {busy ? (
              <Loader2 size={14} className="page-spin" aria-hidden="true" />
            ) : (
              <Plus size={14} aria-hidden="true" />
            )}
            {busy ? '创建中…' : withCoordinator ? '创建 Run 并启动 Coordinator' : '创建 Run'}
          </button>
        </>
      }
    >
      <form id="cf-create-run-form" className="cf-form" onSubmit={(event) => void submit(event)}>
        <div className="cf-form-grid">
          <CfField label="工作区（spaceId）" hint="必须先有工作区（可在 Fleet 页新建）。">
            <select
              className="cf-select"
              value={spaceId}
              onChange={(event) => setSpaceId(event.target.value)}
              disabled={busy || workspaceOptions.length === 0}
            >
              {workspaceOptions.length === 0 ? <option value="">（暂无工作区）</option> : null}
              {workspaceOptions.map((workspace) => (
                <option key={workspace.id} value={workspace.id}>
                  {workspace.name} · {workspace.id}
                </option>
              ))}
            </select>
          </CfField>
          <CfField label="Run 标题">
            <input
              className="cf-input"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="例如：支付链路多 Agent 联调"
              maxLength={160}
              disabled={busy}
            />
          </CfField>
        </div>
        <CfField label="目标（goal，可选）">
          <textarea
            className="cf-textarea"
            value={goal}
            onChange={(event) => setGoal(event.target.value)}
            rows={3}
            placeholder="描述这次协作要达成的目标、范围与约束…"
            disabled={busy}
          />
        </CfField>

        <fieldset className="cf-fieldset">
          <legend>协调者（Coordinator，可选）</legend>
          <label className="cf-check">
            <input
              type="checkbox"
              checked={withCoordinator}
              onChange={(event) => setWithCoordinator(event.target.checked)}
              disabled={busy}
            />
            创建 Run 时同时启动一个新的 Coordinator Agent 会话（绑定此 Run，注入协作环境变量与系统提示）
          </label>
          {withCoordinator ? (
            <div className="cf-coordinator-box">
              <div className="cf-form-grid">
                <CfField label="Coordinator Agent">
                  <select
                    className="cf-select"
                    value={agentId}
                    onChange={(event) => setAgentId(event.target.value)}
                    disabled={busy || agentState.runtimesLoading}
                  >
                    {agentState.runtimes.length === 0 ? (
                      <option value="">（暂无探测结果）</option>
                    ) : null}
                    {agentState.runtimes.map((runtime) => (
                      <option key={runtime.agentId} value={runtime.agentId}>
                        {runtime.displayName} · {runtime.agentId}
                        {runtime.installed ? (runtime.enabled ? '' : '（已停用）') : '（未安装）'}
                      </option>
                    ))}
                  </select>
                </CfField>
                <CfField label="运行形态">
                  <select
                    className="cf-select"
                    value={mode}
                    onChange={(event) => setMode(event.target.value === 'terminal' ? 'terminal' : 'chat')}
                    disabled={busy}
                  >
                    <option value="chat">Chat</option>
                    <option value="terminal">终端（PTY）</option>
                  </select>
                </CfField>
                <CfField label="Profile（可选）">
                  <select
                    className="cf-select"
                    value={profileId}
                    onChange={(event) => setProfileId(event.target.value)}
                    disabled={busy}
                  >
                    <option value="">默认环境</option>
                    {profiles.map((profile) => (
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
                    list="cf-run-models"
                    value={model}
                    onChange={(event) => setModel(event.target.value)}
                    placeholder={selectedRuntime?.defaultModel || '留空使用默认模型'}
                    disabled={busy}
                  />
                  <datalist id="cf-run-models">
                    {models.map((item) => (
                      <option key={item} value={item} />
                    ))}
                  </datalist>
                </CfField>
                <CfField label="推理强度（effort）">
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
                <CfField label="工作树模式">
                  <select
                    className="cf-select"
                    value={worktreeMode}
                    onChange={(event) =>
                      setWorktreeMode(
                        event.target.value === 'dedicated'
                          ? 'dedicated'
                          : event.target.value === 'reuse'
                            ? 'reuse'
                            : 'new',
                      )
                    }
                    disabled={busy}
                  >
                    <option value="new">new · 为协调者新建独立工作树</option>
                    <option value="dedicated">dedicated · 独立工作树</option>
                    <option value="reuse">reuse · 复用成员工作树</option>
                  </select>
                </CfField>
                <CfField
                  label={'协调者标题（可选，默认 "Coordinator: 标题"）'}
                  className="cf-span-2"
                >
                  <input
                    className="cf-input"
                    value={coordinatorTitle}
                    onChange={(event) => setCoordinatorTitle(event.target.value)}
                    placeholder="Coordinator"
                    disabled={busy}
                  />
                </CfField>
              </div>
              {selectedRuntime ? (
                <div className="cf-row-wrap">
                  <CfPill tone={status?.available ? 'ok' : 'warn'}>
                    {status?.label}
                  </CfPill>
                  <small className="cf-muted">
                    将使用 {selectedRuntime.displayName} 启动协调者；若创建失败，后端会回滚 Run。
                  </small>
                </div>
              ) : null}
              {selectedRuntime && !coordinatorReady ? (
                <p className="cf-notice cf-notice--warn">
                  {selectedRuntime.remediation || '该 Agent 运行时当前不可用。'}
                </p>
              ) : null}
            </div>
          ) : (
            <p className="cf-muted">
              不启动协调者时，Run 仍然可以创建任务、派发与由操作员直接在消息时间线中协调。
            </p>
          )}
        </fieldset>

        {agentState.runtimesError ? (
          <CfError message={`加载 Agent 目录失败：${agentState.runtimesError}`} />
        ) : null}
        {!withCoordinator || !selectedRuntime ? (
          <p className="cf-muted">
            <Workflow size={12} aria-hidden="true" /> 默认策略（最多 4 个并发派发、消息跳数/频率限制等）由后端应用，可稍后通过 API 调整。
          </p>
        ) : null}
        <CfError message={error} />
      </form>
    </ModalDialog>
  )
}
