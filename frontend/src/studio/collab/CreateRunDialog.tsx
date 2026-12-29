import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { ExternalLink, Loader2, Plus } from 'lucide-react'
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
  onOpenWorkspaces: () => void
  onCreated: (result: CollabRunCreateResult) => void
}

interface RunDraft {
  spaceId: string
  title: string
  goal: string
  withCoordinator: boolean
  agentId: string
  mode: 'chat' | 'terminal'
  model: string
  effort: '' | 'low' | 'medium' | 'high'
  profileId: string
  worktreeMode: 'new' | 'dedicated' | 'reuse'
  coordinatorTitle: string
}

const DRAFT_KEY = 'matrix.studio.collab.createDraft.v1'

function readDraft(): Partial<RunDraft> {
  try {
    const raw = JSON.parse(sessionStorage.getItem(DRAFT_KEY) ?? '{}') as Record<string, unknown>
    const text = (key: keyof RunDraft) =>
      typeof raw[key] === 'string' ? (raw[key] as string) : undefined
    return {
      spaceId: text('spaceId'),
      title: text('title'),
      goal: text('goal'),
      withCoordinator:
        typeof raw.withCoordinator === 'boolean' ? raw.withCoordinator : undefined,
      agentId: text('agentId'),
      mode: raw.mode === 'terminal' ? 'terminal' : raw.mode === 'chat' ? 'chat' : undefined,
      model: text('model'),
      effort:
        raw.effort === '' ||
        raw.effort === 'low' ||
        raw.effort === 'medium' ||
        raw.effort === 'high'
          ? raw.effort
          : undefined,
      profileId: text('profileId'),
      worktreeMode:
        raw.worktreeMode === 'new' ||
        raw.worktreeMode === 'dedicated' ||
        raw.worktreeMode === 'reuse'
          ? raw.worktreeMode
          : undefined,
      coordinatorTitle: text('coordinatorTitle'),
    }
  } catch {
    return {}
  }
}

export default function CreateRunDialog({
  workspaceOptions,
  onClose,
  onOpenWorkspaces,
  onCreated,
}: Props) {
  const agentState = useAgentStore((state) => state)
  const initialDraft = useMemo(readDraft, [])
  const [spaceId, setSpaceId] = useState(
    initialDraft.spaceId ?? workspaceOptions[0]?.id ?? '',
  )
  const [title, setTitle] = useState(initialDraft.title ?? '')
  const [goal, setGoal] = useState(initialDraft.goal ?? '')
  const [withCoordinator, setWithCoordinator] = useState(
    initialDraft.withCoordinator ?? false,
  )
  const [agentId, setAgentId] = useState(initialDraft.agentId ?? '')
  const [mode, setMode] = useState<'chat' | 'terminal'>(initialDraft.mode ?? 'chat')
  const [model, setModel] = useState(initialDraft.model ?? '')
  const [effort, setEffort] = useState<'' | 'low' | 'medium' | 'high'>(
    initialDraft.effort ?? 'high',
  )
  const [profileId, setProfileId] = useState(initialDraft.profileId ?? '')
  const [worktreeMode, setWorktreeMode] = useState<'new' | 'dedicated' | 'reuse'>(
    initialDraft.worktreeMode ?? 'new',
  )
  const [coordinatorTitle, setCoordinatorTitle] = useState(
    initialDraft.coordinatorTitle ?? '',
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!agentState.runtimesLoaded) {
      void agentStore.loadRuntimes().catch(() => undefined)
    }
  }, [agentState.runtimesLoaded])

  useEffect(() => {
    if (
      workspaceOptions.length > 0 &&
      !workspaceOptions.some((workspace) => workspace.id === spaceId)
    ) {
      setSpaceId(workspaceOptions[0]!.id)
    }
  }, [spaceId, workspaceOptions])

  useEffect(() => {
    if (agentState.runtimesLoading || !agentState.runtimesLoaded) return
    if (agentId && agentState.runtimes.some((runtime) => runtime.agentId === agentId)) return
    const installed = agentState.runtimes.find((runtime) => runtime.installed && runtime.enabled)
    const fallback = installed ?? agentState.runtimes[0]
    setAgentId(fallback?.agentId ?? '')
  }, [
    agentId,
    agentState.runtimes,
    agentState.runtimesLoaded,
    agentState.runtimesLoading,
  ])

  const selectedRuntime = useMemo(
    () => agentState.runtimes.find((runtime) => runtime.agentId === agentId) ?? null,
    [agentState.runtimes, agentId],
  )
  const status = selectedRuntime ? runtimeStatus(selectedRuntime) : null

  useEffect(() => {
    if (!agentId) return
    if (agentId !== initialDraft.agentId || !initialDraft.model) {
      setProfileId(initialDraft.agentId ? '' : profileId)
      setModel(selectedRuntime?.defaultModel ?? '')
    }
    void agentStore.loadProfiles(agentId)
    // Only reset defaults when selecting another runtime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId])

  const profiles = agentState.profiles.filter((profile) => profile.agentId === agentId)
  const models = runtimeModelIds(selectedRuntime)
  const availableRuntimes = agentState.runtimes.filter(
    (runtime) => runtime.installed && runtime.enabled,
  )
  const coordinatorReady = Boolean(selectedRuntime?.installed && selectedRuntime?.enabled)
  const hasSelectedWorkspace = workspaceOptions.some(
    (workspace) => workspace.id === spaceId,
  )
  const canSubmit =
    !busy &&
    hasSelectedWorkspace &&
    Boolean(title.trim()) &&
    (!withCoordinator || coordinatorReady)
  const draft: RunDraft = {
    spaceId,
    title,
    goal,
    withCoordinator,
    agentId,
    mode,
    model,
    effort,
    profileId,
    worktreeMode,
    coordinatorTitle,
  }

  const persistDraft = () => {
    try {
      sessionStorage.setItem(DRAFT_KEY, JSON.stringify(draft))
    } catch {
      // Session storage can be unavailable in hardened webviews; navigation still works.
    }
  }

  const closeAndKeepDraft = () => {
    persistDraft()
    onClose()
  }

  const openWorkspaces = () => {
    persistDraft()
    onClose()
    onOpenWorkspaces()
  }

  const submit = async (event?: FormEvent) => {
    event?.preventDefault()
    if (busy) return
    if (!spaceId || !hasSelectedWorkspace) {
      setError('请选择可用的工作区。')
      return
    }
    if (!title.trim()) {
      setError('请输入协作 Run 标题。')
      return
    }
    if (withCoordinator && !coordinatorReady) {
      setError('所选协调者运行时当前不可用，请更换运行时或暂不启动协调者。')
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
      try {
        sessionStorage.removeItem(DRAFT_KEY)
      } catch {
        // Draft cleanup is best-effort.
      }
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
      subtitle="在已有工作区内创建多 Agent 协作运行。协调者可选，之后仍可调整任务、消息和派发。"
      size="wide"
      onClose={closeAndKeepDraft}
      busy={busy}
      footer={
        <>
          <button type="button" className="btn" onClick={closeAndKeepDraft} disabled={busy}>
            取消
          </button>
          <button type="submit" form="cf-create-run-form" className="btn primary" disabled={!canSubmit}>
            {busy ? (
              <Loader2 size={14} className="page-spin" aria-hidden="true" />
            ) : (
              <Plus size={14} aria-hidden="true" />
            )}
            {busy ? '创建中…' : withCoordinator ? '创建并启动协调者' : '创建 Run'}
          </button>
        </>
      }
    >
      <form id="cf-create-run-form" className="cf-form" onSubmit={(event) => void submit(event)}>
        <div className="cf-form-grid">
          <CfField
            label="工作区"
            hint={
              workspaceOptions.length > 0
                ? '协作 Run 会在所选工作区内创建任务和派发。'
                : undefined
            }
          >
            <select
              className="cf-select"
              value={spaceId}
              onChange={(event) => {
                setSpaceId(event.target.value)
                if (error) setError(null)
              }}
              disabled={busy || workspaceOptions.length === 0}
            >
              {workspaceOptions.length === 0 ? <option value="">暂无工作区</option> : null}
              {workspaceOptions.map((workspace) => (
                <option key={workspace.id} value={workspace.id}>
                  {workspace.name}
                </option>
              ))}
            </select>
          </CfField>
          <CfField label="协作 Run 标题">
            <input
              data-initial-focus
              className="cf-input"
              value={title}
              onChange={(event) => {
                setTitle(event.target.value)
                if (error) setError(null)
              }}
              placeholder="例如：支付链路多 Agent 联调"
              maxLength={160}
              disabled={busy}
            />
          </CfField>
        </div>
        {workspaceOptions.length === 0 ? (
          <div className="cf-workspace-empty" role="status">
            <div className="stack">
              <b>还没有工作区</b>
              <span>先在“工作区”创建并绑定代码仓库，再回来继续本次协作 Run。</span>
            </div>
            <button type="button" className="btn" onClick={openWorkspaces}>
              前往工作区
              <ExternalLink size={13} aria-hidden="true" />
            </button>
          </div>
        ) : null}
        <CfField label="协作目标（可选）">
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
          <legend>协调者（可选）</legend>
          <label className="cf-check">
            <input
              type="checkbox"
              checked={withCoordinator}
              onChange={(event) => setWithCoordinator(event.target.checked)}
              disabled={busy}
            />
            创建 Run 时同时启动协调者，帮助拆分任务、跟进 Worker 并汇总进展
          </label>
          {withCoordinator ? (
            <div className="cf-coordinator-box">
              <div className="cf-form-grid">
                <CfField label="协调者 Agent">
                  <select
                    className="cf-select"
                    value={agentId}
                    onChange={(event) => {
                      setAgentId(event.target.value)
                      if (error) setError(null)
                    }}
                    disabled={busy || agentState.runtimesLoading}
                  >
                    {agentState.runtimes.length === 0 ? (
                      <option value="">暂无可用运行时</option>
                    ) : null}
                    {agentState.runtimes.map((runtime) => (
                      <option key={runtime.agentId} value={runtime.agentId}>
                        {runtime.displayName} · {runtime.agentId}
                        {runtime.installed ? (runtime.enabled ? '' : '（已停用）') : '（未安装）'}
                      </option>
                    ))}
                  </select>
                </CfField>
                <CfField label="启动方式">
                  <select
                    className="cf-select"
                    value={mode}
                    onChange={(event) => setMode(event.target.value === 'terminal' ? 'terminal' : 'chat')}
                    disabled={busy}
                  >
                    <option value="chat">对话</option>
                    <option value="terminal">终端</option>
                  </select>
                </CfField>
              </div>
              {agentState.runtimesLoading && !selectedRuntime ? (
                <p className="cf-runtime-status">
                  <Loader2 size={13} className="page-spin" aria-hidden="true" />
                  正在检查本机可用的 Agent 运行时…
                </p>
              ) : selectedRuntime && coordinatorReady ? (
                <div className="cf-runtime-status is-ready">
                  <CfPill tone={status?.available ? 'ok' : 'warn'}>
                    {status?.label}
                  </CfPill>
                  <small>{status?.detail}</small>
                  <small>协调者会使用 {selectedRuntime.displayName} 启动。</small>
                </div>
              ) : selectedRuntime ? (
                <div className="cf-runtime-status is-unavailable" role="status">
                  <p>
                    <b>{selectedRuntime.displayName} 当前不可用：</b>
                    {status?.detail || selectedRuntime.remediation || '未检测到可用的运行环境。'}
                  </p>
                  <div className="cf-row-wrap">
                    {availableRuntimes.length > 0 ? (
                      <button
                        type="button"
                        className="btn cf-btn-sm"
                        onClick={() => setAgentId(availableRuntimes[0]!.agentId)}
                      >
                        改用 {availableRuntimes[0]!.displayName}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="btn cf-btn-sm"
                      onClick={() => setWithCoordinator(false)}
                    >
                      暂不启动协调者
                    </button>
                  </div>
                </div>
              ) : (
                <div className="cf-runtime-status is-unavailable" role="status">
                  <p>未找到可用的协调者运行时。你仍可先创建 Run，再手动安排任务和派发。</p>
                  <button
                    type="button"
                    className="btn cf-btn-sm"
                    onClick={() => setWithCoordinator(false)}
                  >
                    暂不启动协调者
                  </button>
                </div>
              )}
              <details className="cf-advanced-settings">
                <summary>高级启动设置</summary>
                <div className="cf-advanced-body">
                  <div className="cf-form-grid">
                    <CfField label="运行配置（可选）">
                      <select
                        className="cf-select"
                        value={profileId}
                        onChange={(event) => setProfileId(event.target.value)}
                        disabled={busy}
                      >
                        <option value="">默认配置</option>
                        {profiles.map((profile) => (
                          <option key={profile.id} value={profile.id}>
                            {profile.label}
                            {profile.isDefault ? '（默认）' : ''}
                          </option>
                        ))}
                      </select>
                    </CfField>
                    <CfField label="模型（可选）">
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
                    <CfField label="工作树">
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
                        <option value="new">新建独立工作树</option>
                        <option value="dedicated">使用专用工作树</option>
                        <option value="reuse">复用成员工作树</option>
                      </select>
                    </CfField>
                    <CfField label="协调者名称（可选）" className="cf-span-2">
                      <input
                        className="cf-input"
                        value={coordinatorTitle}
                        onChange={(event) => setCoordinatorTitle(event.target.value)}
                        placeholder="默认使用“协调者 · Run 标题”"
                        disabled={busy}
                      />
                    </CfField>
                  </div>
                </div>
              </details>
            </div>
          ) : (
            <p className="cf-muted">
              不启动协调者时，仍可创建任务、派发 Worker，并在消息时间线中直接协作。
            </p>
          )}
        </fieldset>

        {withCoordinator && agentState.runtimesError ? (
          <CfError message={`无法检查本机 Agent 运行时：${agentState.runtimesError}`} />
        ) : null}
        <details className="cf-advanced-settings cf-policy-settings">
          <summary>协作限制说明</summary>
          <p className="cf-muted">
            默认会限制同时进行的派发数量、消息跳数与发送频率；未单独设置时，由服务端统一策略管理，无需在此填写。
          </p>
        </details>
        <div className="cf-form-feedback cf-create-feedback" aria-live="polite">
          <CfError message={error} />
        </div>
      </form>
    </ModalDialog>
  )
}
