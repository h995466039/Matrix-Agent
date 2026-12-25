import { useMemo, useState, type FormEvent } from 'react'
import { FolderGit2, Loader2, Plus } from 'lucide-react'
import { useStudio, useStudioActions } from '../store'
import { studioErrorText } from '../apiCore'
import { createWorkspace, type WorkspaceDetail, type WorkspaceRepoInput } from './fleetApi'
import { CfError, CfField, ModalDialog } from '../components/ui'

interface RepoDraft {
  selected: boolean
  worktree: 'main' | 'new'
  baseRef: string
  branchName: string
}

interface Props {
  onClose: () => void
  onCreated: (workspace: WorkspaceDetail) => void
}

export default function CreateWorkspaceDialog({ onClose, onCreated }: Props) {
  const projects = useStudio((state) => state.projects)
  const actions = useStudioActions()
  const [name, setName] = useState('')
  const [exchangeParentDir, setExchangeParentDir] = useState('')
  const [drafts, setDrafts] = useState<Record<string, RepoDraft>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const selectedRepos = useMemo(
    () =>
      projects
        .filter((project) => drafts[project.id]?.selected)
        .map<WorkspaceRepoInput>((project) => {
          const draft = drafts[project.id]!
          return {
            projectId: project.id,
            worktree: draft.worktree,
            ...(draft.worktree === 'new' && draft.baseRef.trim()
              ? { baseRef: draft.baseRef.trim() }
              : {}),
            ...(draft.worktree === 'new' && draft.branchName.trim()
              ? { branchName: draft.branchName.trim() }
              : {}),
          }
        }),
    [projects, drafts],
  )

  const updateDraft = (projectId: string, patch: Partial<RepoDraft>) => {
    setDrafts((current) => {
      const existing: RepoDraft = current[projectId] ?? {
        selected: false,
        worktree: 'main',
        baseRef: '',
        branchName: '',
      }
      return { ...current, [projectId]: { ...existing, ...patch } }
    })
  }

  const toggleProject = (projectId: string, checked: boolean) => {
    updateDraft(projectId, { selected: checked })
  }

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    setError(null)
    if (!name.trim()) {
      setError('请输入工作区名称。')
      return
    }
    if (selectedRepos.length === 0) {
      setError('请至少选择一个仓库项目。')
      return
    }
    setBusy(true)
    try {
      const workspace = await createWorkspace({
        name: name.trim(),
        repos: selectedRepos,
        ...(exchangeParentDir.trim() ? { exchangeParentDir: exchangeParentDir.trim() } : {}),
      })
      actions.showToast('工作区已创建', `${workspace.name} · ${workspace.id}`, 'ok')
      onCreated(workspace)
    } catch (caught) {
      setError(studioErrorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalDialog
      title="新建工作区"
      subtitle="一个工作区可包含多个仓库，并为每个仓库绑定主工作树或新建独立受控工作树。"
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
            form="cf-create-workspace-form"
            className="btn primary"
            disabled={busy || projects.length === 0}
          >
            {busy ? (
              <Loader2 size={14} className="page-spin" aria-hidden="true" />
            ) : (
              <Plus size={14} aria-hidden="true" />
            )}
            {busy ? '创建中…' : '创建工作区'}
          </button>
        </>
      }
    >
      <form id="cf-create-workspace-form" className="cf-form" onSubmit={(event) => void onSubmit(event)}>
        <CfField label="工作区名称">
          <input
            className="cf-input"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="例如：支付重构"
            maxLength={120}
            disabled={busy}
          />
        </CfField>
        <CfField
          label="交换目录父目录（可选）"
          hint="留空时由后端在 dataDir 下生成默认安全交换目录。"
        >
          <input
            className="cf-input cf-mono"
            value={exchangeParentDir}
            onChange={(event) => setExchangeParentDir(event.target.value)}
            placeholder="例如：F:\\MatrixExchange"
            disabled={busy}
          />
        </CfField>
        <fieldset className="cf-fieldset">
          <legend>仓库成员</legend>
          {projects.length === 0 ? (
            <p className="cf-muted">还没有可用的仓库项目，请先通过左上角“添加项目”注册项目。</p>
          ) : (
            <div className="cf-repo-picker">
              {projects.map((project) => {
                const draft = drafts[project.id] ?? {
                  selected: false,
                  worktree: 'main' as const,
                  baseRef: '',
                  branchName: '',
                }
                return (
                  <div
                    key={project.id}
                    className={`cf-repo-option ${draft.selected ? 'is-selected' : ''}`}
                  >
                    <label className="cf-check">
                      <input
                        type="checkbox"
                        checked={draft.selected}
                        onChange={(event) => toggleProject(project.id, event.target.checked)}
                        disabled={busy}
                      />
                      <FolderGit2 size={15} aria-hidden="true" />
                      <span className="cf-repo-option-name">
                        <b>{project.name || project.code}</b>
                        <small>
                          {project.code} · {project.path}
                        </small>
                      </span>
                    </label>
                    {draft.selected ? (
                      <div className="cf-repo-option-fields">
                        <label className="cf-inline-field">
                          <span>工作树</span>
                          <select
                            className="cf-select"
                            value={draft.worktree}
                            onChange={(event) =>
                              updateDraft(project.id, {
                                worktree: event.target.value === 'new' ? 'new' : 'main',
                              })
                            }
                            disabled={busy}
                          >
                            <option value="main">主工作树（项目根目录）</option>
                            <option value="new">新建独立工作树</option>
                          </select>
                        </label>
                        {draft.worktree === 'new' ? (
                          <>
                            <label className="cf-inline-field">
                              <span>基线引用 baseRef</span>
                              <input
                                className="cf-input cf-mono"
                                value={draft.baseRef}
                                onChange={(event) =>
                                  updateDraft(project.id, { baseRef: event.target.value })
                                }
                                placeholder={project.branch || 'HEAD'}
                                disabled={busy}
                              />
                            </label>
                            <label className="cf-inline-field">
                              <span>分支名（可选）</span>
                              <input
                                className="cf-input cf-mono"
                                value={draft.branchName}
                                onChange={(event) =>
                                  updateDraft(project.id, { branchName: event.target.value })
                                }
                                placeholder="matrix/workspace/..."
                                disabled={busy}
                              />
                            </label>
                          </>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          )}
        </fieldset>
        <CfError message={error} />
      </form>
    </ModalDialog>
  )
}
