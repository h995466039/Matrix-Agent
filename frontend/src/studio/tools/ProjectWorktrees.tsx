import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Copy, FolderGit2, GitBranch, GitBranchPlus, LoaderCircle, MessageSquarePlus, RefreshCw, Terminal, Trash2 } from 'lucide-react'
import { copyText } from '../../desktop'
import { copyDraftAttachments } from '../attachments'
import { useStudio, useStudioActions, useStudioStore } from '../store'
import { isDraftKey } from '../types'
import {
  createProjectWorktree,
  deleteProjectWorktree,
  listProjectWorktrees,
  requestOpenTerminalForWorktree,
  startWorktreeConversation,
  type StudioWorktreeItem,
  type StudioWorktreeList,
} from './gitWorktreesApi'
import { Notice, Pill, toolError, useToolToast } from './shared'

export function useWorktreeListing(projectId: string, conversationId?: string) {
  const [data, setData] = useState<StudioWorktreeList | null>(null)
  const [error, setError] = useState<string | null>(null)
  const sequence = useRef(0)
  const reload = useCallback(async () => {
    const current = ++sequence.current
    try {
      const result = await listProjectWorktrees(projectId, conversationId)
      if (current !== sequence.current) return
      setData(result)
      setError(null)
    } catch (err) {
      if (current !== sequence.current) return
      setData(null)
      setError(toolError(err))
    }
  }, [projectId, conversationId])
  return { data, error, reload }
}

export function DraftWorktrees({ projectId, projectPicker }: { projectId: string; projectPicker: ReactNode }) {
  const [busy, setBusy] = useState<string | null>(null)
  const listing = useWorktreeListing(projectId)
  const { reload } = listing
  const refresh = useCallback(async () => {
    if (!projectId) return
    setBusy('refresh')
    await reload()
    setBusy(null)
  }, [projectId, reload])

  useEffect(() => { void refresh() }, [refresh])

  if (!projectId) {
    return (
      <div className="mt mt-hint">
        <div className="mt-empty" role="status">
          <span className="mt-empty__icon"><FolderGit2 size={20} aria-hidden="true" /></span>
          <strong>选择要开发的项目</strong>
          <span>先在输入框选择项目，就能从这里新建工作树或打开关联会话。</span>
        </div>
      </div>
    )
  }
  return (
    <div className="mt mt-git" aria-label="Git 工作台">
      <div className="mt-bar">
        {projectPicker}
        <span className="mt-grow" />
        <button type="button" className="mt-icon-btn" onClick={() => void refresh()}
          disabled={!!busy} aria-label="刷新工作树" title="刷新工作树">
          <RefreshCw size={14} className={busy === 'refresh' ? 'mt-spin' : undefined} aria-hidden="true" />
        </button>
      </div>
      <div className="mt-scroll">
        <ProjectWorktrees projectId={projectId} listing={listing} busy={busy} setBusy={setBusy} onRefresh={refresh} />
      </div>
    </div>
  )
}

interface ProjectWorktreesProps {
  projectId: string
  conversationId?: string
  locationId?: string
  listing: ReturnType<typeof useWorktreeListing>
  busy: string | null
  setBusy: (action: string | null) => void
  onRefresh: () => Promise<void>
  dirty?: boolean
}

export function ProjectWorktrees({
  projectId, conversationId, locationId, listing, busy, setBusy, onRefresh, dirty,
}: ProjectWorktreesProps) {
  const store = useStudioStore()
  const actions = useStudioActions()
  const toast = useToolToast()
  const worktrees = listing.data?.items ?? []
  const baseTree = worktrees.find((item) => item.id === (listing.data?.conversationWorktreeId ?? 'main'))
  const defaultBase = baseTree?.branch || baseTree?.head?.slice(0, 8) || 'HEAD'
  const worktreesRoot = listing.data?.worktreeRoot
  const worktreesError = listing.error
  const busyNow = busy !== null
  const [actionError, setActionError] = useState<string | null>(null)
  const [createdId, setCreatedId] = useState<string | null>(null)
  const createdRow = useRef<HTMLLIElement>(null)
  const card = useRef<HTMLElement>(null)
  const focusRequested = useStudio((state) => state.benchSection === 'worktrees')
  const [wtBranch, setWtBranch] = useState('')
  const [wtBase, setWtBase] = useState('')
  const [wtName, setWtName] = useState('')
  const [wtDelete, setWtDelete] = useState<{ item: StudioWorktreeItem; force: boolean } | null>(
    null,
  )

  useEffect(() => {
    if (!focusRequested || !card.current) return
    card.current.scrollIntoView({ block: 'start', inline: 'nearest' })
    card.current.focus({ preventScroll: true })
    actions.setBenchTab('git')
  }, [focusRequested, actions])

  useEffect(() => {
    if (!createdId || busyNow || !createdRow.current) return
    createdRow.current.scrollIntoView({ block: 'nearest' })
    createdRow.current.querySelector<HTMLButtonElement>('.mt-wt-start')?.focus({ preventScroll: true })
    setCreatedId(null)
  }, [createdId, busyNow, listing.data])

  const openSession = async (id: string) => {
    const opening = actions.openConversation(id)
    if (window.matchMedia('(max-width: 1023px)').matches) actions.toggleBench(false)
    await opening
    window.requestAnimationFrame(() => {
      const { activeTab, page } = store.getState()
      if (activeTab === id && page === 'conversation' && document.activeElement === document.body) {
        document.getElementById('message')?.focus({ preventScroll: true })
      }
    })
  }

  const startSession = async (item: StudioWorktreeItem) => {
    if (busyNow || !item.canStartConversation || !item.branch || !item.head) return
    const { activeTab, drafts } = store.getState()
    const draft = activeTab && isDraftKey(activeTab) ? drafts[activeTab] : undefined
    setBusy('worktree-start')
    setActionError(null)
    setWtDelete(null)
    try {
      const { conversation } = await startWorktreeConversation(projectId, item.id, {
        expectedBranch: item.branch,
        expectedHead: item.head,
        initialPermission: draft?.initialPermission,
      })
      void actions.refreshConversations()
      if (!card.current || store.getState().activeTab !== activeTab) {
        toast.success('已创建工作树会话', item.branch)
        return
      }
      // Keep the original draft intact if the user switches back to the main checkout.
      if (draft && activeTab && draft === store.getState().drafts[activeTab] &&
          draft.projectIds.length === 1 && draft.projectIds[0] === projectId) {
        const { body, targetKey, modelId, reasoningEffort, route, intent, contextMode, skillBindings } = draft
        actions.updateDraft(conversation.id, {
          body, targetKey, modelId, reasoningEffort, route, intent, contextMode, skillBindings,
          attachments: copyDraftAttachments(draft.attachments),
          projectIds: [projectId],
        })
      }
      await openSession(conversation.id)
    } catch (err) {
      setActionError('开始会话失败：' + toolError(err))
      toast.error('开始会话失败', err)
      await onRefresh()
    } finally {
      setBusy(null)
    }
  }

  const submitWorktree = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!projectId || busy) return
    const branch = wtBranch.trim()
    const name = wtName.trim()
    const base = wtBase.trim()
    if (!branch) {
      toast.warn('请填写分支名称', '例如 feature/checkout；本地工作树会在新分支上创建。')
      return
    }
    if (name && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
      toast.warn('工作树名称无效', '名称只能包含字母、数字、点、下划线或连字符，且不能以符号开头。')
      return
    }
    setBusy('worktree-create')
    setActionError(null)
    setWtDelete(null)
    try {
      const res = await createProjectWorktree(projectId, {
        branch,
        ...(name ? { name } : {}),
        ...(base ? { base } : {}),
        conversationId,
        expectedLocationId: locationId,
      })
      const summary = `已创建本地工作树 ${res.worktree.branch ?? res.worktree.id}`
      toast.success(summary, res.worktree.path)
      setWtBranch('')
      setWtBase('')
      setWtName('')
      setCreatedId(res.worktree.id)
      await onRefresh()
    } catch (err) {
      setActionError(`创建本地工作树失败：${toolError(err)}`)
      toast.error('创建本地工作树失败', err)
    } finally {
      setBusy(null)
    }
  }

  const confirmDeleteWorktree = async () => {
    if (!projectId || !wtDelete || busy) return
    const item = wtDelete.item
    if (!item.head) {
      setWtDelete(null)
      toast.warn('无法删除本地工作树', '工作树缺少 HEAD，无法校验 expectedHead。')
      return
    }
    setBusy(`worktree-delete:${item.id}`)
    setActionError(null)
    try {
      const res = await deleteProjectWorktree(projectId, item.id, {
        expectedHead: item.head,
        confirm: true,
        ...(wtDelete.force ? { force: true } : {}),
      })
      toast.success('已删除本地工作树', item.branch ?? res.path)
      setWtDelete(null)
      await onRefresh()
    } catch (err) {
      setWtDelete(null)
      setActionError(`删除本地工作树失败：${toolError(err)}`)
      toast.error('删除本地工作树失败', err)
      await onRefresh()
    } finally {
      setBusy(null)
    }
  }

  const copyWorktreePath = async (item: StudioWorktreeItem) => {
    try {
      await copyText(item.path)
      toast.success('已复制工作树路径', item.path)
    } catch {
      toast.error('复制路径失败', '当前环境无法写入剪贴板，请手动选择路径复制。')
    }
  }

  const openTerminalForWorktree = (item: StudioWorktreeItem) => {
    if (!conversationId) return
    requestOpenTerminalForWorktree({
      conversationId,
      projectId,
      worktreeId: item.id,
    })
    actions.setBenchTab('terminal')
  }

  return (
    <section ref={card} className="mt-card mt-wt-card" aria-label="本地工作树" tabIndex={-1}>
      <div className="mt-card__head">
        <h4 className="mt-title">
          <FolderGit2 size={14} aria-hidden="true" /> 本地工作树
        </h4>
        <Pill tone="neutral">{worktrees.length} 个</Pill>
        <span className="mt-grow" />
        {busy?.startsWith('worktree') ? (
          <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
        ) : null}
      </div>
      {actionError ? (
        <Notice tone="error">
          <div className="mt-action-error">{actionError}</div>
        </Notice>
      ) : null}
      {worktreesError ? <Notice tone="error">{worktreesError}</Notice> : null}
      {worktrees.length === 0 && !worktreesError ? (
        <p className="mt-muted mt-small">
          {busy === 'refresh' ? '正在读取工作树…' : '尚未读取本地工作树。'}
        </p>
      ) : null}
      {worktrees.length > 0 ? (
        <ul className="mt-wt-list" aria-label="本地工作树列表">
          {worktrees.map((item) => (
            <li
              key={item.id}
              ref={item.id === createdId ? createdRow : undefined}
              className="mt-wt-row"
              data-dirty={item.dirty ? 'true' : undefined}
              data-main={item.isMain ? 'true' : undefined}
            >
              <div className="mt-wt-row__head">
                <GitBranch size={13} aria-hidden="true" />
                <Pill tone={item.branch ? 'blue' : 'neutral'}>
                  {item.branch ?? (item.detached ? 'detached HEAD' : 'HEAD')}
                </Pill>
                {item.id === listing.data?.conversationWorktreeId ? <Pill tone="accent">当前会话</Pill> : null}
                <Pill tone={item.isMain ? 'accent' : item.managed ? 'ok' : 'warn'}>
                  {item.isMain ? '主工作树' : item.managed ? '受控' : '未受控'}
                </Pill>
                <Pill tone={item.dirty ? 'warn' : 'ok'}>
                  {item.dirty ? '有未提交' : '干净'}
                </Pill>
                {item.inUse ? <Pill tone="neutral">使用中</Pill> : null}
                {item.locked ? <Pill tone="warn">已锁定</Pill> : null}
                <span className="mt-grow" />
                <span className="mt-meta-text">
                  HEAD{' '}
                  <code className="mt-code" title={item.head ?? ''}>
                    {item.head ? item.head.slice(0, 7) : '—'}
                  </code>
                </span>
              </div>
              <div className="mt-wt-path">
                <code className="mt-code" title={item.path}>
                  {item.path}
                </code>
              </div>
              <div className="mt-wt-actions">
                {item.linkedConversationId && item.id !== listing.data?.conversationWorktreeId ? (
                  <button type="button" className="mt-mini mt-wt-start" disabled={busyNow}
                    onClick={() => { if (item.linkedConversationId) void openSession(item.linkedConversationId) }}>
                    打开关联会话
                  </button>
                ) : null}
                {item.canStartConversation ? (
                  <button type="button" className="mt-mini mt-wt-start" disabled={busyNow}
                    title="在此分支创建独立会话，编辑器与终端都会使用此目录"
                    onClick={() => void startSession(item)}>
                    <MessageSquarePlus size={13} aria-hidden="true" />
                    在此树开始会话
                  </button>
                ) : null}
                <button
                  type="button"
                  className="mt-mini"
                  onClick={() => void copyWorktreePath(item)}
                  disabled={busyNow}
                  title="复制工作树绝对路径"
                >
                  <Copy size={11} aria-hidden="true" />
                  复制路径
                </button>
                {conversationId ? (
                  <button
                    type="button"
                    className="mt-mini"
                    onClick={() => openTerminalForWorktree(item)}
                    disabled={busyNow || (!item.isMain && !item.managed) || !item.exists}
                    title="在终端中打开此工作树"
                  >
                    <Terminal size={11} aria-hidden="true" />
                    打开终端
                  </button>
                ) : null}
                {conversationId && !item.isMain ? (
                  <button
                    type="button"
                    className="mt-mini mt-mini--danger"
                    onClick={() => setWtDelete({ item, force: false })}
                    disabled={busyNow || !item.canDelete || !item.head}
                    title={
                      !item.canDelete
                        ? item.deleteBlockedReason ?? '不能删除该工作树'
                        : item.dirty
                          ? '工作树有未提交改动，需二次确认并显式选择强制删除'
                          : '删除受控 linked worktree（保留分支）'
                    }
                    aria-label={`删除工作树 ${item.branch ?? item.id}`}
                  >
                    <Trash2 size={11} aria-hidden="true" />
                    删除
                  </button>
                ) : null}
              </div>
              {item.deleteBlockedReason && !item.isMain && !item.linkedConversationId ? (
                <small className="mt-muted mt-wt-blocked">{item.deleteBlockedReason}</small>
              ) : null}
              {wtDelete?.item.id === item.id ? (
                <div className="mt-confirm" role="group" aria-label="确认删除本地工作树">
                  <div className="mt-confirm__head">
                    <strong>确认删除工作树 {item.branch ?? item.id}？</strong>
                    <Pill tone="warn">需确认</Pill>
                  </div>
                  <p className="mt-confirm__text">
                    将执行 <code>git worktree remove</code> 删除 <code>{item.path}</code>；
                    分支 <code>{item.branch ?? '（detached）'}</code> 会保留。
                    {item.dirty
                      ? ' 强制删除会永久丢弃这棵工作树的未提交改动。'
                      : ''}
                  </p>
                  {item.dirty ? (
                    <label className="mt-wt-force">
                      <input
                        type="checkbox"
                        checked={wtDelete.force}
                        onChange={(event) =>
                          setWtDelete((current) =>
                            current
                              ? { ...current, force: event.target.checked }
                              : current,
                          )
                        }
                        disabled={busyNow}
                      />
                      <span>我确认丢弃未提交的改动并强制删除</span>
                    </label>
                  ) : null}
                  <div className="mt-confirm__actions">
                    <button
                      type="button"
                      className="mt-btn"
                      onClick={() => setWtDelete(null)}
                      disabled={busyNow}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="mt-btn mt-btn-danger"
                      onClick={() => void confirmDeleteWorktree()}
                      disabled={busyNow}
                    >
                      {busy === `worktree-delete:${item.id}` ? (
                        <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                      ) : (
                        <Trash2 size={14} aria-hidden="true" />
                      )}
                      确认删除
                    </button>
                  </div>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      <details className="mt-new-tree" open={!dirty || Boolean(wtBranch || wtBase || wtName)}>
        <summary>新建工作树</summary>
        <form className="mt-form mt-form--compact mt-wt-form" onSubmit={(event) => void submitWorktree(event)}>
          <label className="mt-field">
            <span>新分支名称</span>
            <input
              className="mt-input"
              value={wtBranch}
              onChange={(event) => setWtBranch(event.target.value)}
              placeholder="feature/checkout"
              aria-label="工作树新分支名称"
              maxLength={120}
              disabled={busyNow}
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <label className="mt-field">
            <span>基准分支或提交（可选）</span>
            <input
              className="mt-input"
              value={wtBase}
              onChange={(event) => setWtBase(event.target.value)}
              placeholder={'默认 ' + defaultBase}
              title={'留空时使用 ' + defaultBase + ' 的最新提交'}
              aria-label="工作树基准 base"
              maxLength={128}
              disabled={busyNow}
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <label className="mt-field">
            <span>目录名称（可选）</span>
            <input
              className="mt-input"
              value={wtName}
              onChange={(event) => setWtName(event.target.value)}
              placeholder="checkout-wt"
              aria-label="工作树名称"
              maxLength={48}
              disabled={busyNow}
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <div className="mt-form__actions mt-wt-form__actions">
            <button
              type="submit"
              className="mt-btn mt-primary"
              disabled={busyNow || wtBranch.trim().length === 0}
            >
              {busy === 'worktree-create' ? (
                <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
              ) : (
                <GitBranchPlus size={14} aria-hidden="true" />
              )}
              创建本地工作树
            </button>
          </div>
        </form>
        {worktreesRoot ? <small className="mt-muted">工作树目录 · {worktreesRoot}</small> : null}
      </details>
    </section>
  )
}
