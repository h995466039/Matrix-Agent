import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import {
  bindStudioConversationSpace,
  createStudioSpaceP1,
  forkStudioConversation,
  listStudioSpacesP1,
  p1ErrorMessage,
  type P1CreateSpaceBody,
  type P1ForkResult,
  type P1Projection,
  type P1ProjectionItem,
  type P1ProjectionMember,
  type P1SpaceMember,
  type P1StudioSpace,
} from './p1Api'
import {
  CheckField,
  ErrorNotice,
  Field,
  LoadingLine,
  OkNotice,
  Section,
  StateBadge,
  compactPreview,
  parsePositiveInt,
  shortHash,
  t,
  useWriteKey,
  type P1Locale,
} from './p1Ui'

const EXCHANGE_DIR_KEY = ['relay', 'studio', 'p1', 'exchangeParentDir'].join('.')
const EMPTY_MEMBERS: P1ProjectionMember[] = []
const EMPTY_ITEMS: P1ProjectionItem[] = []

const FORK_KINDS = new Set([
  'message',
  'activity',
  'plan',
  'change',
  'test',
  'collaboration',
  'decision',
  'delivery',
])
const FORK_DONE_STATES = new Set([
  'completed',
  'complete',
  'final',
  'done',
  'passed',
  'accepted',
  'resolved',
  'succeeded',
  'success',
])

function isForkableItem(item: P1ProjectionItem): boolean {
  if (!FORK_KINDS.has(item.kind)) return false
  const payload = item.payload ?? {}
  if (payload.private === true || payload.hidden === true || payload.visibility === 'private') return false
  const state = payload.state
  if (state !== undefined && state !== null) {
    if (typeof state !== 'string') return false
    return FORK_DONE_STATES.has(state.toLowerCase())
  }
  return true
}

function readStoredDir(): string {
  try {
    return window.localStorage.getItem(EXCHANGE_DIR_KEY) ?? ''
  } catch {
    return ''
  }
}

function storeDir(value: string): void {
  try {
    const trimmed = value.trim()
    if (trimmed) window.localStorage.setItem(EXCHANGE_DIR_KEY, trimmed)
  } catch {
    // Storage may be unavailable; the input still holds the value.
  }
}

interface MemberConfig {
  included: boolean
  kind: 'agent' | 'engine'
  id: string
  version: string
  treeMode: 'base' | 'space'
}

const DEFAULT_MEMBER: MemberConfig = {
  included: true,
  kind: 'agent',
  id: 'ag-qh',
  version: '1',
  treeMode: 'space',
}

interface SpacesTabProps {
  locale: P1Locale
  conversationId: string
  projection: P1Projection | null
  revision: number
  onChanged: () => Promise<void>
}

export function SpacesTab({ locale, conversationId, projection, revision, onChanged }: SpacesTabProps) {
  const uid = useId()
  const targetListId = `${uid}-targets`
  const members = projection?.members ?? EMPTY_MEMBERS
  const items = projection?.items ?? EMPTY_ITEMS
  const conversationSpaceId = projection?.conversation.spaceId ?? null

  // Space list.
  const [spaces, setSpaces] = useState<P1StudioSpace[]>([])
  const [spacesLoading, setSpacesLoading] = useState(true)
  const [spacesError, setSpacesError] = useState('')

  const loadSpaces = useCallback(async () => {
    setSpacesLoading(true)
    setSpacesError('')
    try {
      const data = await listStudioSpacesP1()
      setSpaces(data.items)
    } catch (caught) {
      setSpacesError(p1ErrorMessage(caught, locale))
    } finally {
      setSpacesLoading(false)
    }
  }, [locale])

  useEffect(() => {
    void loadSpaces()
  }, [loadSpaces])

  // Bind / unbind.
  const [bindBusy, setBindBusy] = useState('')
  const [bindError, setBindError] = useState('')
  const [bindOk, setBindOk] = useState('')
  const bindKey = useWriteKey()

  async function bindSpace(space: P1StudioSpace | null) {
    const body = {
      expectedConversationRevision: revision,
      space: space ? { id: space.id, version: space.version } : null,
    }
    setBindBusy(space ? `bind:${space.id}` : 'unbind')
    setBindError('')
    setBindOk('')
    try {
      const result = await bindStudioConversationSpace(
        conversationId,
        body,
        bindKey.keyFor(JSON.stringify([conversationId, body])),
      )
      bindKey.reset()
      const nextRevision = result.conversation.revision
      setBindOk(
        space
          ? t(
              locale,
              `已绑定空间 ${space.id}（v${space.version}），会话修订 ${nextRevision}，成员 ${result.members.length} 个。`,
              `Bound space ${space.id} (v${space.version}); conversation revision ${nextRevision}, ${result.members.length} members.`,
            )
          : t(locale, `已退出空间绑定，会话修订 ${nextRevision}。`, `Space binding cleared; conversation revision ${nextRevision}.`),
      )
      await onChanged()
    } catch (caught) {
      setBindError(p1ErrorMessage(caught, locale))
    } finally {
      setBindBusy('')
    }
  }

  // Create space form.
  const [name, setName] = useState('')
  const [exchangeParentDir, setExchangeParentDir] = useState(readStoredDir)
  const [memberConfigs, setMemberConfigs] = useState<Record<string, MemberConfig>>({})
  const [createBusy, setCreateBusy] = useState(false)
  const [createError, setCreateError] = useState('')
  const [createOk, setCreateOk] = useState('')
  const createKey = useWriteKey()

  useEffect(() => {
    const firstSpace = spaces[0]
    if (!firstSpace) return
    setExchangeParentDir(prev => (prev.trim() === '' ? firstSpace.exchangeParentDir : prev))
  }, [spaces])

  const configFor = (projectId: string): MemberConfig => memberConfigs[projectId] ?? DEFAULT_MEMBER
  const updateMember = (projectId: string, patch: Partial<MemberConfig>) => {
    setMemberConfigs(prev => ({
      ...prev,
      [projectId]: { ...(prev[projectId] ?? DEFAULT_MEMBER), ...patch },
    }))
  }

  async function submitCreate() {
    const nameValue = name.trim()
    const dirValue = exchangeParentDir.trim()
    if (!nameValue || !dirValue) {
      setCreateError(t(locale, '名称和 exchangeParentDir 均为必填。', 'name and exchangeParentDir are required.'))
      return
    }
    const chosen = members.filter(member => configFor(member.projectId).included)
    if (chosen.length === 0) {
      setCreateError(t(locale, '至少选择一个会话成员项目。', 'Select at least one conversation project member.'))
      return
    }
    const built: P1SpaceMember[] = []
    for (const member of chosen) {
      const config = configFor(member.projectId)
      const targetId = config.id.trim()
      const version = parsePositiveInt(config.version)
      if (!targetId || version === null) {
        const label = member.projectCode || member.projectId
        setCreateError(
          t(
            locale,
            `成员 ${label} 的 target id 或 version 无效。`,
            `Member ${label} has an invalid target id or version.`,
          ),
        )
        return
      }
      built.push({
        projectId: member.projectId,
        target: { kind: config.kind, id: targetId, version },
        treeMode: config.treeMode,
      })
    }
    const body: P1CreateSpaceBody = { name: nameValue, exchangeParentDir: dirValue, members: built }
    setCreateBusy(true)
    setCreateError('')
    setCreateOk('')
    try {
      const result = await createStudioSpaceP1(body, createKey.keyFor(JSON.stringify(body)))
      createKey.reset()
      const item = result.item
      setSpaces(prev => [item, ...prev.filter(space => space.id !== item.id)])
      storeDir(dirValue)
      setCreateOk(
        t(
          locale,
          `已创建空间 ${item.id}（v${item.version}），交换目录 ${item.exchangeDir}。`,
          `Space ${item.id} created (v${item.version}); exchange dir ${item.exchangeDir}.`,
        ),
      )
      setName('')
    } catch (caught) {
      setCreateError(p1ErrorMessage(caught, locale))
    } finally {
      setCreateBusy(false)
    }
  }

  // Fork form.
  const forkCandidates = useMemo(
    () => items.filter(isForkableItem).slice(-8).toReversed(),
    [items],
  )
  const [throughSeq, setThroughSeq] = useState('')
  const [forkTitle, setForkTitle] = useState('')
  const [forkBusy, setForkBusy] = useState(false)
  const [forkError, setForkError] = useState('')
  const [forkOk, setForkOk] = useState('')
  const [forkResult, setForkResult] = useState<P1ForkResult | null>(null)
  const forkKey = useWriteKey()

  useEffect(() => {
    const last = forkCandidates[0]
    if (!last) return
    setThroughSeq(prev => (prev.trim() === '' ? String(last.seq) : prev))
  }, [forkCandidates])

  async function submitFork() {
    const seq = parsePositiveInt(throughSeq)
    if (seq === null) {
      setForkError(t(locale, 'throughSeq 必须是正整数。', 'throughSeq must be a positive integer.'))
      return
    }
    const titleValue = forkTitle.trim()
    const body = {
      expectedConversationRevision: revision,
      throughSeq: seq,
      ...(titleValue ? { title: titleValue } : {}),
    }
    setForkBusy(true)
    setForkError('')
    setForkOk('')
    setForkResult(null)
    try {
      const result = await forkStudioConversation(
        conversationId,
        body,
        forkKey.keyFor(JSON.stringify([conversationId, body])),
      )
      forkKey.reset()
      setForkResult(result)
      setForkOk(
        t(
          locale,
          `已派生会话 ${result.conversation.id}（截至 seq ${result.throughSeq}）。`,
          `Forked conversation ${result.conversation.id} (through seq ${result.throughSeq}).`,
        ),
      )
      await onChanged()
    } catch (caught) {
      setForkError(p1ErrorMessage(caught, locale))
    } finally {
      setForkBusy(false)
    }
  }

  return (
    <div className="studio-p1-stack">
      <Section
        title={t(locale, '协作空间', 'Collaboration spaces')}
        subtitle={t(
          locale,
          '绑定空间会把空间成员中的缺失项目整批加入当前会话；退出传 space:null。',
          'Binding adds any missing space projects to this conversation; exiting sends space:null.',
        )}
        actions={
          <button type="button" className="studio-p1-btn" onClick={() => void loadSpaces()} disabled={spacesLoading}>
            {spacesLoading ? t(locale, '刷新中…', 'Refreshing…') : t(locale, '刷新列表', 'Refresh list')}
          </button>
        }
      >
        <div className="studio-p1-binding-bar">
          <div className="studio-p1-kv">
            <span className="studio-p1-field-label">{t(locale, '当前绑定', 'Current binding')}</span>
            <span className="studio-p1-mono">{conversationSpaceId ?? t(locale, '未绑定', 'none')}</span>
            <span className="studio-p1-hint">expectedConversationRevision = {revision}</span>
          </div>
          <button
            type="button"
            className="studio-p1-btn"
            onClick={() => void bindSpace(null)}
            disabled={bindBusy !== '' || conversationSpaceId === null}
          >
            {bindBusy === 'unbind' ? t(locale, '退出中…', 'Clearing…') : t(locale, '退出空间绑定 (space:null)', 'Exit space (space:null)')}
          </button>
        </div>
        <ErrorNotice message={bindError} />
        <OkNotice message={bindOk} />
        <ErrorNotice message={spacesError} />

        {spacesLoading && spaces.length === 0 ? (
          <LoadingLine>{t(locale, '空间列表加载中…', 'Loading spaces…')}</LoadingLine>
        ) : spaces.length === 0 ? (
          <p className="studio-p1-empty">{t(locale, '暂无 Studio 空间。', 'No Studio spaces yet.')}</p>
        ) : (
          <ul className="studio-p1-list studio-p1-list--scroll" aria-label={t(locale, 'Studio 空间列表', 'Studio space list')}>
            {spaces.map(space => {
              const isBound = conversationSpaceId === space.id
              const busy = bindBusy === `bind:${space.id}`
              return (
                <li key={space.id} className={`studio-p1-card${isBound ? ' is-selected' : ''}`}>
                  <div className="studio-p1-card-head">
                    <span>
                      <strong>{space.name}</strong>{' '}
                      <span className="studio-p1-mono studio-p1-meta">
                        {space.id} · v{space.version}
                      </span>
                    </span>
                    <span className="studio-p1-actions">
                      {isBound ? <StateBadge state={t(locale, '已绑定', 'bound')} /> : null}
                      <button
                        type="button"
                        className="studio-p1-btn studio-p1-btn--primary"
                        onClick={() => void bindSpace(space)}
                        disabled={bindBusy !== ''}
                      >
                        {busy ? t(locale, '绑定中…', 'Binding…') : t(locale, '绑定到当前会话', 'Bind to conversation')}
                      </button>
                    </span>
                  </div>
                  <div className="studio-p1-kv">
                    <span>parent {space.exchangeParentDir}</span>
                    <span>exchange {space.exchangeDir}</span>
                  </div>
                  <div className="studio-p1-kv">
                    {space.members.length === 0 ? (
                      <span className="studio-p1-hint">{t(locale, '无成员', 'no members')}</span>
                    ) : (
                      space.members.map(member => (
                        <span key={member.projectId} className="studio-p1-chip studio-p1-mono">
                          {member.projectId} → {member.target.kind}:{member.target.id}@{member.target.version} ·{' '}
                          {member.treeMode}
                        </span>
                      ))
                    )}
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </Section>

      <Section
        title={t(locale, '新建空间', 'Create space')}
        subtitle={t(
          locale,
          'exchangeParentDir 必须是本机独立的绝对目录，不能与仓库或工作树重叠。',
          'exchangeParentDir must be a dedicated absolute local directory without repo/worktree overlap.',
        )}
      >
        <div className="studio-p1-grid">
          <Field label={t(locale, '名称 name', 'Name')}>
            <input value={name} onChange={event => setName(event.target.value)} placeholder={t(locale, '空间名称', 'Space name')} />
          </Field>
          <Field
            label="exchangeParentDir"
            className="studio-p1-field--wide"
            hint={t(locale, '会记住上次成功使用的目录（仅保存在本机浏览器）。', 'Remembers the last successful directory in this browser.')}
          >
            <input
              value={exchangeParentDir}
              onChange={event => setExchangeParentDir(event.target.value)}
              placeholder={t(locale, '例如 D:\\matrix-studio-exchange', 'e.g. /tmp/matrix-studio-exchange')}
            />
          </Field>
        </div>

        <h4 className="studio-p1-subhead">{t(locale, '成员（来自会话成员项目）', 'Members (from conversation projects)')}</h4>
        {members.length === 0 ? (
          <p className="studio-p1-empty">{t(locale, '会话投影尚未加载成员。', 'Conversation members are not loaded yet.')}</p>
        ) : (
          <ul className="studio-p1-list">
            {members.map(member => {
              const config = configFor(member.projectId)
              return (
                <li key={member.projectId} className="studio-p1-card">
                  <CheckField
                    label={`${member.projectCode} · ${member.projectName} (${member.projectId})`}
                    checked={config.included}
                    onChange={checked => updateMember(member.projectId, { included: checked })}
                  />
                  {config.included ? (
                    <div className="studio-p1-member-grid">
                      <Field label="target.kind">
                        <select
                          value={config.kind}
                          onChange={event =>
                            updateMember(member.projectId, {
                              kind: event.target.value === 'engine' ? 'engine' : 'agent',
                            })
                          }
                        >
                          <option value="agent">agent</option>
                          <option value="engine">engine</option>
                        </select>
                      </Field>
                      <Field label="target.id">
                        <input
                          list={targetListId}
                          value={config.id}
                          onChange={event => updateMember(member.projectId, { id: event.target.value })}
                        />
                      </Field>
                      <Field label="target.version">
                        <input
                          type="number"
                          min={1}
                          value={config.version}
                          onChange={event => updateMember(member.projectId, { version: event.target.value })}
                        />
                      </Field>
                      <Field label="treeMode">
                        <select
                          value={config.treeMode}
                          onChange={event =>
                            updateMember(member.projectId, {
                              treeMode: event.target.value === 'base' ? 'base' : 'space',
                            })
                          }
                        >
                          <option value="space">space</option>
                          <option value="base">base</option>
                        </select>
                      </Field>
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ul>
        )}
        <datalist id={targetListId}>
          <option value="ag-qh">agent · 青禾</option>
          <option value="eng-pi">engine · Pi</option>
        </datalist>

        <div className="studio-p1-actions">
          <button
            type="button"
            className="studio-p1-btn studio-p1-btn--primary"
            onClick={() => void submitCreate()}
            disabled={createBusy}
          >
            {createBusy ? t(locale, '创建中…', 'Creating…') : t(locale, '创建空间', 'Create space')}
          </button>
        </div>
        <ErrorNotice message={createError} />
        <OkNotice message={createOk} />
      </Section>

      <Section
        title={t(locale, '派生会话（Fork）', 'Fork conversation')}
        subtitle={t(
          locale,
          '仅当前可见且已完成的历史条目可按 throughSeq 截断派生；新会话为独立分支。',
          'Derives from visible completed public items up to throughSeq; the fork is an independent branch.',
        )}
      >
        <div className="studio-p1-grid">
          <Field
            label="throughSeq"
            hint={t(
              locale,
              `当前时间线最大序号 ${projection?.itemHighWater ?? '—'}。`,
              `Current timeline high-water mark: ${projection?.itemHighWater ?? '—'}.`,
            )}
          >
            <input
              type="number"
              min={1}
              value={throughSeq}
              onChange={event => setThroughSeq(event.target.value)}
            />
          </Field>
          <Field label={t(locale, '标题 title（可选）', 'Title (optional)')}>
            <input
              value={forkTitle}
              onChange={event => setForkTitle(event.target.value)}
              placeholder={t(locale, '默认：原标题 · fork', 'Default: original title · fork')}
            />
          </Field>
        </div>

        {forkCandidates.length === 0 ? (
          <p className="studio-p1-empty">
            {t(locale, '当前投影没有可派生的已完成公开条目。', 'No visible completed public items to fork from in this projection.')}
          </p>
        ) : (
          <ul className="studio-p1-list" aria-label={t(locale, '可派生条目', 'Forkable items')}>
            {forkCandidates.map(item => (
              <li key={item.seq}>
                <button
                  type="button"
                  className={`studio-p1-row-btn${throughSeq === String(item.seq) ? ' is-selected' : ''}`}
                  onClick={() => setThroughSeq(String(item.seq))}
                >
                  <span className="studio-p1-mono">
                    #{item.seq} · {item.kind}
                  </span>
                  <span className="studio-p1-meta">{compactPreview(item.body, 90) || t(locale, '（无正文）', '(no body)')}</span>
                </button>
              </li>
            ))}
          </ul>
        )}

        <div className="studio-p1-actions">
          <button
            type="button"
            className="studio-p1-btn studio-p1-btn--primary"
            onClick={() => void submitFork()}
            disabled={forkBusy}
          >
            {forkBusy ? t(locale, '派生中…', 'Forking…') : t(locale, '派生会话', 'Fork conversation')}
          </button>
          <span className="studio-p1-hint">expectedConversationRevision = {revision}</span>
        </div>
        <ErrorNotice message={forkError} />
        <OkNotice message={forkOk} />
        {forkResult ? (
          <div className="studio-p1-viewer">
            <div className="studio-p1-kv">
              <span className="studio-p1-mono">{forkResult.conversation.id}</span>
              <span>{forkResult.conversation.title ?? forkResult.conversation.titleEn ?? ''}</span>
              <span>parent {forkResult.parentId}</span>
              <span>throughSeq {forkResult.throughSeq}</span>
            </div>
            {forkResult.worktrees.length === 0 ? (
              <p className="studio-p1-empty">{t(locale, '没有需要复制的工作树。', 'No worktrees were cloned.')}</p>
            ) : (
              <ul className="studio-p1-list">
                {forkResult.worktrees.map(tree => (
                  <li key={`${tree.projectId}-${tree.memberId}`} className="studio-p1-card">
                    <div className="studio-p1-kv">
                      <span className="studio-p1-mono">{tree.projectId}</span>
                      <span>{tree.branch ?? '—'}</span>
                      <span>
                        {shortHash(tree.baseCommit)} → {shortHash(tree.headCommit)}
                      </span>
                    </div>
                    <div className="studio-p1-kv">
                      <span className="studio-p1-mono">{tree.worktreePath}</span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null}
      </Section>
    </div>
  )
}
