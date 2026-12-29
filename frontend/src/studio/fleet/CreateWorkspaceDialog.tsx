import { useMemo, useRef, useState, type FormEvent } from 'react'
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

export interface WorkspaceNameCandidate {
  id: string
  name: string
  exchangeDir: string
  memberCount: number
  worktreeCount: number
}

interface Props {
  onClose: () => void
  onCreated: (workspace: WorkspaceDetail) => void
  existing?: WorkspaceNameCandidate[]
  onOpenExisting?: (workspaceId: string) => void
}

export default function CreateWorkspaceDialog({
  onClose,
  onCreated,
  existing,
  onOpenExisting,
}: Props) {
  const projects = useStudio((state) => state.projects)
  const actions = useStudioActions()
  const [name, setName] = useState('')
  const [exchangeParentDir, setExchangeParentDir] = useState('')
  const [drafts, setDrafts] = useState<Record<string, RepoDraft>>({})
  const [busy, setBusy] = useState(false)
  const [nameError, setNameError] = useState<string | null>(null)
  const [repoError, setRepoError] = useState<string | null>(null)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const nameInputRef = useRef<HTMLInputElement>(null)
  const repoFieldsetRef = useRef<HTMLFieldSetElement>(null)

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

  const sameName = useMemo(() => {
    const query = name.trim()
    if (!query || !existing?.length) return []
    return existing.filter((item) => item.name.trim() === query)
  }, [existing, name])

  const updateDraft = (projectId: string, patch: Partial<RepoDraft>) => {
    if (submitError) setSubmitError(null)
    setDrafts((current) => {
      const currentDraft: RepoDraft = current[projectId] ?? {
        selected: false,
        worktree: 'main',
        baseRef: '',
        branchName: '',
      }
      return { ...current, [projectId]: { ...currentDraft, ...patch } }
    })
  }

  const toggleProject = (projectId: string, checked: boolean) => {
    updateDraft(projectId, { selected: checked })
    if (checked && repoError) setRepoError(null)
  }

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    const nextNameError = name.trim() ? null : '请输入工作区名称。'
    const nextRepoError = selectedRepos.length > 0 ? null : '请至少选择一个仓库项目。'
    setNameError(nextNameError)
    setRepoError(nextRepoError)
    setSubmitError(null)
    if (nextNameError) {
      nameInputRef.current?.focus()
      return
    }
    if (nextRepoError) {
      repoFieldsetRef.current?.focus()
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
      setSubmitError(studioErrorText(caught))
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
      <form
        id="cf-create-workspace-form"
        className="cf-form"
        noValidate
        onSubmit={(event) => void onSubmit(event)}
      >
        <CfField
          label={
            <>
              工作区名称
              <span className="cf-field-required">必填</span>
            </>
          }
          htmlFor="cf-create-workspace-name"
          error={nameError}
          errorId="cf-create-workspace-name-error"
        >
          <input
            id="cf-create-workspace-name"
            ref={nameInputRef}
            className="cf-input"
            value={name}
            onChange={(event) => {
              const next = event.target.value
              setName(next)
              if (nameError && next.trim()) setNameError(null)
              if (submitError) setSubmitError(null)
            }}
            placeholder="例如：支付重构"
            maxLength={120}
            disabled={busy}
            aria-invalid={Boolean(nameError)}
            aria-describedby="cf-create-workspace-name-error"
          />
        </CfField>
        {sameName.length > 0 ? (
          <div className="cf-same-name-hint" role="status">
            <div className="cf-same-name-hint__head">
              <strong>已存在 {sameName.length} 个同名工作区</strong>
              <span>可以打开已有工作区，或继续创建并依靠编号与交换目录区分。</span>
            </div>
            <ul className="cf-same-name-list">
              {sameName.map((item) => (
                <li key={item.id} className="cf-same-name-item">
                  <span className="cf-same-name-item__main">
                    <code>{item.id}</code>
                    <small>
                      {item.memberCount} 仓库 · {item.worktreeCount} 工作树
                    </small>
                    <code className="cf-break" title={item.exchangeDir}>
                      {item.exchangeDir}
                    </code>
                  </span>
                  {onOpenExisting ? (
                    <button
                      type="button"
                      className="btn cf-btn-sm"
                      onClick={() => onOpenExisting(item.id)}
                      disabled={busy}
                    >
                      打开已有
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <CfField
          label="交换目录父目录（可选）"
          hint="留空时由后端在 dataDir 下生成默认安全交换目录。"
        >
          <input
            className="cf-input cf-mono"
            value={exchangeParentDir}
            onChange={(event) => {
              setExchangeParentDir(event.target.value)
              if (submitError) setSubmitError(null)
            }}
            placeholder="例如：F:\\MatrixExchange"
            disabled={busy}
          />
        </CfField>
        <fieldset
          ref={repoFieldsetRef}
          className="cf-fieldset"
          tabIndex={-1}
          aria-invalid={Boolean(repoError)}
          aria-describedby="cf-create-workspace-repos-error"
        >
          <legend>
            仓库成员
            <span className="cf-field-required">必填</span>
            <span className="cf-field-count" aria-live="polite">
              已选 {selectedRepos.length} / {projects.length}
            </span>
          </legend>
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
                        aria-describedby={
                          repoError ? 'cf-create-workspace-repos-error' : undefined
                        }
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
          <small
            id="cf-create-workspace-repos-error"
            className={`cf-field-error${repoError ? ' is-visible' : ''}`}
            aria-live="polite"
            aria-atomic="true"
            role={repoError ? 'alert' : undefined}
          >
            {repoError || '\u00a0'}
          </small>
        </fieldset>
        <div className="cf-form-feedback">
          <CfError message={submitError} />
        </div>
      </form>
    </ModalDialog>
  )
}
