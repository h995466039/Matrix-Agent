import { useEffect, useState, type FormEvent } from 'react'
import { Loader2, Plus, Trash2 } from 'lucide-react'
import { studioErrorText } from '../apiCore'
import { workspaceBrowserApi } from '../browser/workspaceBrowserApi'
import type { WorkspaceBrowserProfile } from '../browser/workspaceBrowserModel'
import { useStudioActions } from '../store'
import { CfError, CfField, ModalDialog } from '../components/ui'
import {
  addWorkspaceMember,
  archiveWorkspace,
  createWorkspaceBrowser,
  createWorkspaceWorktree,
  deleteWorkspaceWorktree,
  removeWorkspaceMember,
  type WorkspaceBrowser,
  type WorkspaceDetail,
  type WorkspaceMember,
  type WorkspaceWorktree,
} from './fleetApi'

export interface ProjectOption {
  id: string
  code: string
  name: string
}

export function AddMemberDialog({
  workspace,
  projects,
  onClose,
  onDone,
}: {
  workspace: WorkspaceDetail
  projects: ProjectOption[]
  onClose: () => void
  onDone: (workspace: WorkspaceDetail) => void
}) {
  const existing = new Set(workspace.members.map((member) => member.projectId))
  const available = projects.filter((project) => !existing.has(project.id))
  const [projectId, setProjectId] = useState(available[0]?.id ?? '')
  const [worktree, setWorktree] = useState<'main' | 'new'>('new')
  const [baseRef, setBaseRef] = useState('')
  const [branchName, setBranchName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (event?: FormEvent) => {
    event?.preventDefault()
    if (busy) return
    if (!projectId) {
      setError('请选择要加入的仓库项目。')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const updated = await addWorkspaceMember(workspace.id, {
        projectId,
        worktree,
        ...(baseRef.trim() ? { baseRef: baseRef.trim() } : {}),
        ...(branchName.trim() ? { branchName: branchName.trim() } : {}),
      })
      onDone(updated)
    } catch (caught) {
      setError(studioErrorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalDialog
      title="添加仓库成员"
      subtitle={workspace.name}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button
            type="submit"
            form="cf-add-member-form"
            className="btn primary"
            disabled={busy || available.length === 0}
          >
            {busy ? (
              <Loader2 size={14} className="page-spin" aria-hidden="true" />
            ) : (
              <Plus size={14} aria-hidden="true" />
            )}
            {busy ? '添加中…' : '添加成员'}
          </button>
        </>
      }
    >
      <form id="cf-add-member-form" className="cf-form" onSubmit={(event) => void submit(event)}>
        {available.length === 0 ? (
          <p className="cf-muted">所有已注册项目都已在此工作区中。</p>
        ) : (
          <>
            <CfField label="仓库项目">
              <select
                className="cf-select"
                value={projectId}
                onChange={(event) => setProjectId(event.target.value)}
                disabled={busy}
              >
                {available.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name || project.code} · {project.code}
                  </option>
                ))}
              </select>
            </CfField>
            <CfField label="工作树方式">
              <select
                className="cf-select"
                value={worktree}
                onChange={(event) => setWorktree(event.target.value === 'new' ? 'new' : 'main')}
                disabled={busy}
              >
                <option value="new">新建独立受控工作树</option>
                <option value="main">使用项目主工作树</option>
              </select>
            </CfField>
            {worktree === 'new' ? (
              <div className="cf-form-grid">
                <CfField label="基线引用 baseRef（可选）">
                  <input
                    className="cf-input cf-mono"
                    value={baseRef}
                    onChange={(event) => setBaseRef(event.target.value)}
                    placeholder="main"
                    disabled={busy}
                  />
                </CfField>
                <CfField label="分支名（可选）">
                  <input
                    className="cf-input cf-mono"
                    value={branchName}
                    onChange={(event) => setBranchName(event.target.value)}
                    placeholder="matrix/workspace/member"
                    disabled={busy}
                  />
                </CfField>
              </div>
            ) : null}
          </>
        )}
        <CfError message={error} />
      </form>
    </ModalDialog>
  )
}

export function NewWorktreeDialog({
  workspace,
  projects,
  onClose,
  onDone,
}: {
  workspace: WorkspaceDetail
  projects: ProjectOption[]
  onClose: () => void
  onDone: () => void
}) {
  const memberIds = new Set(workspace.members.map((member) => member.projectId))
  const candidates = projects.filter((project) => memberIds.has(project.id))
  const fallback = workspace.repos.map((repo) => ({
    id: repo.projectId,
    code: repo.projectCode,
    name: repo.projectName,
  }))
  const projectOptions = candidates.length > 0 ? candidates : fallback
  const [projectId, setProjectId] = useState(projectOptions[0]?.id ?? '')
  const [kind, setKind] = useState<'agent' | 'member'>('agent')
  const [displayName, setDisplayName] = useState('')
  const [baseRef, setBaseRef] = useState('')
  const [branchName, setBranchName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (event?: FormEvent) => {
    event?.preventDefault()
    if (busy) return
    if (!projectId) {
      setError('请选择仓库项目。')
      return
    }
    setBusy(true)
    setError(null)
    try {
      await createWorkspaceWorktree(workspace.id, {
        projectId,
        kind,
        ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
        ...(baseRef.trim() ? { baseRef: baseRef.trim() } : {}),
        ...(branchName.trim() ? { branchName: branchName.trim() } : {}),
      })
      onDone()
    } catch (caught) {
      setError(studioErrorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalDialog
      title="新建工作树"
      subtitle={workspace.name}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button
            type="submit"
            form="cf-new-worktree-form"
            className="btn primary"
            disabled={busy || projectOptions.length === 0}
          >
            {busy ? (
              <Loader2 size={14} className="page-spin" aria-hidden="true" />
            ) : (
              <Plus size={14} aria-hidden="true" />
            )}
            {busy ? '创建中…' : '创建工作树'}
          </button>
        </>
      }
    >
      <form id="cf-new-worktree-form" className="cf-form" onSubmit={(event) => void submit(event)}>
        {projectOptions.length === 0 ? (
          <p className="cf-muted">请先为工作区添加仓库成员。</p>
        ) : (
          <>
            <CfField label="仓库项目">
              <select
                className="cf-select"
                value={projectId}
                onChange={(event) => setProjectId(event.target.value)}
                disabled={busy}
              >
                {projectOptions.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name || project.code} · {project.code}
                  </option>
                ))}
              </select>
            </CfField>
            <div className="cf-form-grid">
              <CfField label="工作树类型">
                <select
                  className="cf-select"
                  value={kind}
                  onChange={(event) => setKind(event.target.value === 'member' ? 'member' : 'agent')}
                  disabled={busy}
                >
                  <option value="agent">Agent 独立工作树（agent）</option>
                  <option value="member">成员工作树（member）</option>
                </select>
              </CfField>
              <CfField label="显示名称（可选）">
                <input
                  className="cf-input"
                  value={displayName}
                  onChange={(event) => setDisplayName(event.target.value)}
                  placeholder="例如：支付回调修复"
                  disabled={busy}
                />
              </CfField>
              <CfField label="基线引用 baseRef（可选）">
                <input
                  className="cf-input cf-mono"
                  value={baseRef}
                  onChange={(event) => setBaseRef(event.target.value)}
                  placeholder="main"
                  disabled={busy}
                />
              </CfField>
              <CfField label="分支名（可选，留空自动生成）">
                <input
                  className="cf-input cf-mono"
                  value={branchName}
                  onChange={(event) => setBranchName(event.target.value)}
                  placeholder="matrix/agent/..."
                  disabled={busy}
                />
              </CfField>
            </div>
          </>
        )}
        <CfError message={error} />
      </form>
    </ModalDialog>
  )
}

export function RemoveMemberDialog({
  workspace,
  member,
  onClose,
  onDone,
}: {
  workspace: WorkspaceDetail
  member: WorkspaceMember
  onClose: () => void
  onDone: (workspace: WorkspaceDetail) => void
}) {
  const [worktreeAction, setWorktreeAction] = useState<'keep' | 'remove'>('keep')
  const [force, setForce] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const memberWorktrees = workspace.worktrees.filter(
    (worktree) => worktree.projectId === member.projectId && !worktree.removedAt,
  )
  const submitLabel = busy
    ? '移除中…'
    : worktreeAction === 'remove'
      ? memberWorktrees.length > 0
        ? `${force ? '强制移除成员并删除' : '移除成员并删除'} ${memberWorktrees.length} 个工作树`
        : '移除成员'
      : '移除成员并保留工作树'

  const submit = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const updated = await removeWorkspaceMember(workspace.id, member.projectId, {
        worktreeAction,
        ...(worktreeAction === 'remove' && force ? { force: true } : {}),
        expectedVersion: workspace.version,
      })
      onDone(updated)
    } catch (caught) {
      setError(studioErrorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalDialog
      title="移除仓库成员"
      subtitle={`${workspace.name} · ${member.projectCode || member.projectId}`}
      size="narrow"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy} data-initial-focus>
            取消
          </button>
          <button
            type="button"
            className="btn cf-btn-danger"
            onClick={() => void submit()}
            disabled={busy}
            aria-label={submitLabel}
          >
            {busy ? (
              <Loader2 size={14} className="page-spin" aria-hidden="true" />
            ) : (
              <Trash2 size={14} aria-hidden="true" />
            )}
            {submitLabel}
          </button>
        </>
      }
    >
      <div className="cf-form">
        <p>
          将仓库 <b>{member.projectCode || member.projectId}</b> 从工作区中移除。成员关联的受控工作树如何处理？
        </p>
        <CfField label="工作树处理方式">
          <select
            className="cf-select"
            value={worktreeAction}
            onChange={(event) => {
              setWorktreeAction(event.target.value === 'remove' ? 'remove' : 'keep')
              // Force only applies to the exact deletion shown in this form.
              setForce(false)
            }}
            disabled={busy}
          >
            <option value="keep">保留工作树，仅移除成员</option>
            <option value="remove">同时删除受控工作树</option>
          </select>
        </CfField>
        {worktreeAction === 'remove' ? (
          <>
            {memberWorktrees.length > 0 ? (
              <ul className="cf-cleanup-confirm-list" aria-label="将删除的受控工作树">
                {memberWorktrees.map((worktree) => (
                  <li className="cf-cleanup-confirm-item" key={worktree.id}>
                    <b>{worktree.displayName || worktree.branch || worktree.id}</b>
                    <code>{worktree.path}</code>
                    <small>
                      分支 {worktree.branch || 'HEAD'} · 工作树 {worktree.id}
                    </small>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="cf-muted">当前成员没有可删除的受控工作树，将仅移除仓库成员。</p>
            )}
            <label className="cf-check">
              <input
                type="checkbox"
                checked={force}
                onChange={(event) => setForce(event.target.checked)}
                disabled={busy}
              />
              强制删除（忽略未提交改动与活动会话检查）
            </label>
            {force ? (
              <p className="cf-notice cf-notice--warn" role="status">
                本次提交将强制移除成员并删除上述 {memberWorktrees.length} 个工作树；未保存改动和活动会话不会再阻止操作。
              </p>
            ) : null}
          </>
        ) : null}
        <CfError message={error} />
      </div>
    </ModalDialog>
  )
}

export function DeleteWorktreeDialog({
  workspace,
  worktree,
  onClose,
  onDone,
}: {
  workspace: WorkspaceDetail
  worktree: WorkspaceWorktree
  onClose: () => void
  onDone: () => void
}) {
  const [force, setForce] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await deleteWorkspaceWorktree(workspace.id, worktree.id, { force })
      onDone()
    } catch (caught) {
      setError(studioErrorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalDialog
      title={`删除工作树「${worktree.displayName || worktree.branch || worktree.id}」`}
      subtitle={`${workspace.name} · ${worktree.projectId}`}
      size="narrow"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy} data-initial-focus>
            取消
          </button>
          <button
            type="button"
            className="btn cf-btn-danger"
            onClick={() => void submit()}
            disabled={busy}
            aria-label={force ? '强制删除工作树' : '删除工作树'}
          >
            {busy ? (
              <Loader2 size={14} className="page-spin" aria-hidden="true" />
            ) : (
              <Trash2 size={14} aria-hidden="true" />
            )}
            {busy ? '删除中…' : force ? '强制删除工作树' : '删除工作树'}
          </button>
        </>
      }
    >
      <div className="cf-form">
        <div className="cf-cleanup-confirm-item">
          <b>{worktree.displayName || worktree.branch || worktree.id}</b>
          <code>{worktree.path}</code>
          <small>
            仓库 {worktree.projectId} · 分支 {worktree.branch || 'HEAD'} · 工作树 {worktree.id}
          </small>
        </div>
        <p>
          将删除上述受控工作树。若该分支不同于项目分支，删除时还会尝试移除对应本地分支。
          默认会在存在未提交改动或活动会话时拒绝删除。
        </p>
        <label className="cf-check">
          <input
            type="checkbox"
            checked={force}
            onChange={(event) => setForce(event.target.checked)}
            disabled={busy}
          />
          强制删除（忽略未提交改动与活动会话检查）
        </label>
        {force ? (
          <p className="cf-notice cf-notice--warn" role="status">
            将强制删除目录并尝试移除对应本地分支；未保存改动和活动会话不会再阻止操作。
          </p>
        ) : null}
        <CfError message={error} />
      </div>
    </ModalDialog>
  )
}

export function ArchiveWorkspaceDialog({
  workspace,
  nameConflict = false,
  onClose,
  onDone,
}: {
  workspace: WorkspaceDetail
  nameConflict?: boolean
  onClose: () => void
  onDone: (workspace: WorkspaceDetail) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const updated = await archiveWorkspace(workspace.id, workspace.version)
      onDone(updated)
    } catch (caught) {
      setError(studioErrorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalDialog
      title="归档工作区"
      subtitle={`${workspace.name} · ${workspace.id} · ${workspace.repos.length} 个仓库 · ${workspace.worktrees.filter((worktree) => !worktree.removedAt).length} 个工作树`}
      size="narrow"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy} data-initial-focus>
            取消
          </button>
          <button
            type="button"
            className="btn cf-btn-danger"
            onClick={() => void submit()}
            disabled={busy}
          >
            {busy ? <Loader2 size={14} className="page-spin" aria-hidden="true" /> : null}
            {busy ? '归档中…' : '归档工作区'}
          </button>
        </>
      }
    >
      <div className="cf-form">
        {nameConflict ? (
          <div className="cf-notice cf-notice--warn cf-archive-identity" role="status">
            <strong>存在多个同名工作区</strong>
            <p>
              本次归档目标为 <code>{workspace.id}</code>，交换目录{' '}
              <code className="cf-break">{workspace.exchangeDir || '—'}</code>。
            </p>
          </div>
        ) : null}
        <p>
          归档工作区“{workspace.name}”（<code>{workspace.id}</code>）不会自动删除任何工作树或会话；归档后默认从工作区列表中隐藏，可勾选“包含已归档”重新查看。
        </p>
        <CfError message={error} />
      </div>
    </ModalDialog>
  )
}

export function NewBrowserDialog({
  workspace,
  onClose,
  onCreated,
}: {
  workspace: WorkspaceDetail
  onClose: () => void
  onCreated: (browser: WorkspaceBrowser) => void
}) {
  const actions = useStudioActions()
  const [url, setUrl] = useState('about:blank')
  const [projectId, setProjectId] = useState(workspace.repos[0]?.projectId ?? '')
  const [allowLocalPreview, setAllowLocalPreview] = useState(false)
  const [profileChoice, setProfileChoice] = useState('')
  const [profiles, setProfiles] = useState<WorkspaceBrowserProfile[]>([])
  const [profilesLoading, setProfilesLoading] = useState(true)
  const [profilesError, setProfilesError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setProfilesLoading(true)
    setProfilesError(null)
    setProfiles([])
    setProfileChoice('')
    workspaceBrowserApi
      .listProfiles({ workspaceId: workspace.id, ...(projectId ? { projectId } : {}) })
      .then((items) => {
        if (cancelled) return
        setProfiles(items)
        setProfilesError(null)
      })
      .catch((caught) => {
        if (cancelled) return
        setProfiles([])
        setProfilesError(studioErrorText(caught))
      })
      .finally(() => {
        if (!cancelled) setProfilesLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [workspace.id, projectId])

  const submit = async (event?: FormEvent) => {
    event?.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const selectedProfile = profiles.find((profile) => profile.id === profileChoice) ?? null
      const profileOptions = selectedProfile
        ? { profileMode: 'persistent' as const, profileId: selectedProfile.id, keepProfileOnClose: true }
        : profileChoice === '__workspace_persistent__'
          ? { profileMode: 'persistent' as const, profileScope: 'workspace' as const, keepProfileOnClose: true }
          : {}
      const browser = await createWorkspaceBrowser(workspace.id, {
        url: url.trim() || 'about:blank',
        ...(projectId ? { projectId } : {}),
        ...(allowLocalPreview ? { allowLocalPreview: true } : {}),
        ...profileOptions,
      })
      actions.showToast('浏览器会话已创建', browser.browserId, 'ok')
      onCreated(browser)
    } catch (caught) {
      setError(studioErrorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalDialog
      title="新建工作区浏览器"
      subtitle={workspace.name}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button
            type="submit"
            form="cf-new-browser-form"
            className="btn primary"
            disabled={busy}
          >
            {busy ? (
              <Loader2 size={14} className="page-spin" aria-hidden="true" />
            ) : (
              <Plus size={14} aria-hidden="true" />
            )}
            {busy ? '创建中…' : '创建浏览器'}
          </button>
        </>
      }
    >
      <form id="cf-new-browser-form" className="cf-form" onSubmit={(event) => void submit(event)}>
        <CfField
          label="初始地址"
          hint="仅允许 http/https/about:blank；控制面端口与私网地址默认被阻止。"
        >
          <input
            className="cf-input cf-mono"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            placeholder="https://example.com 或 http://127.0.0.1:5173"
            disabled={busy}
          />
        </CfField>
        {workspace.repos.length > 0 ? (
          <CfField label="绑定仓库（可选）">
            <select
              className="cf-select"
              value={projectId}
              onChange={(event) => setProjectId(event.target.value)}
              disabled={busy}
            >
              <option value="">不绑定仓库</option>
              {workspace.repos.map((repo) => (
                <option key={repo.projectId} value={repo.projectId}>
                  {repo.projectCode || repo.projectId}
                </option>
              ))}
            </select>
          </CfField>
        ) : null}
        <CfField
          label="Profile"
          hint={
            profilesError
              ? `Profile 列表加载失败：${profilesError}`
              : '默认使用临时 Profile（关闭即清理）；也可复用工作区持久目录或命名 Profile。'
          }
        >
          <select
            className="cf-select"
            value={profileChoice}
            onChange={(event) => setProfileChoice(event.target.value)}
              disabled={busy || profilesLoading}
          >
              <option value="">
                {profilesLoading ? '正在读取 Profile…' : '临时 Profile（关闭即清理）'}
              </option>
            <option value="__workspace_persistent__">工作区持久 Profile（复用工作区目录）</option>
            {profiles.map((profile) => (
              <option key={profile.id} value={profile.id}>
                {profile.name} · {profile.scope}
                {profile.scopeId ? ` · ${profile.scopeId}` : ''}
              </option>
            ))}
          </select>
        </CfField>
        {profilesLoading ? (
          <small className="cf-muted">正在加载命名 Profile…</small>
        ) : null}
        <label className="cf-check">
          <input
            type="checkbox"
            checked={allowLocalPreview}
            onChange={(event) => setAllowLocalPreview(event.target.checked)}
            disabled={busy}
          />
          允许本地预览地址（仅精确 origin，allowLocalPreview）
        </label>
        <CfError message={error} />
      </form>
    </ModalDialog>
  )
}
