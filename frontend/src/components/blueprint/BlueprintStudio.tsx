import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { CircleAlert, Layers3, Orbit, Plus, RefreshCw } from 'lucide-react'
import {
  ApiClientError, apiErrorMessage, confirmProposal, getBrief, getCollaborationSummary, getProposal,
  getSpaceBriefs, materializeProposal, saveBrief, saveProposal, type ProposalContent,
} from '../../api'
import { copyText } from '../../desktop'
import { useLocale } from '../../LocaleContext'
import { stationHash, type StationRoute } from '../../state/stationRoute'
import { useTabState } from '../../state/useTabState'
import type { Brief, BriefContent, CustomAgent, Mission, Project, Proposal, Space } from '../../types'
import { useConfirm } from '../ui/ConfirmDialog'
import { BriefForm, PackageForm } from './BlueprintForms'
import { BlueprintReview } from './BlueprintReview'
import { BriefProjection } from './BriefProjection'
import { briefContent, createPackage, proposalContent } from './model'
import './blueprint.css'

interface StudioProps {
  spaces: Space[]
  projects: Project[]
  missions: Mission[]
  agents: CustomAgent[]
  initialSpaceId?: string
  initialMissionId?: string
  route: StationRoute
  onNavigate: (route: StationRoute, replace?: boolean) => void
  onOpenMission: (id: string) => void
  onRefresh: () => Promise<void>
  onCreateSpace: () => void
  onQuickTask?: (spaceId: string) => void
}

interface Selection {
  brief: Brief
  proposal?: Proposal
  previous?: Proposal
}

interface LocalDraft {
  briefId?: string
  revision?: number
  proposalId?: string
  proposalRevision?: number
  goal?: BriefContent
  work?: ProposalContent
}

function matchesDraft(record: LocalDraft, target?: Pick<LocalDraft, 'briefId' | 'revision' | 'proposalId' | 'proposalRevision'>) {
  return record.briefId === target?.briefId && record.revision === target?.revision &&
    record.proposalId === target?.proposalId && record.proposalRevision === target?.proposalRevision
}

async function readSelection(brief: Brief, proposal?: Proposal): Promise<Selection> {
  const matching = proposal ?? (brief.proposalId ? (await getProposal(brief.proposalId)).proposal : undefined)
  if (!matching || matching.briefRevision !== brief.revision) return { brief }
  const previous = matching.baseProposalId ? (await getProposal(matching.baseProposalId)).proposal : undefined
  return { brief, proposal: matching, previous }
}

function selectionKey(route: StationRoute) {
  return JSON.stringify([route.mission, route.brief, route.briefRevision, route.proposalRevision, !route.proposalRevision && route.package])
}

async function resolveVersion(latest: Brief, route: StationRoute, linked?: Proposal) {
  const { briefRevision, proposalRevision } = route
  if (briefRevision && briefRevision > latest.revision) return
  if (proposalRevision && (!latest.proposalId || proposalRevision > (latest.proposalRevision ?? 0))) return
  const target = linked ?? (proposalRevision && latest.proposalId ? (await getProposal(latest.proposalId, proposalRevision)).proposal : undefined)
  if (target) {
    if (target.briefId !== latest.briefId || target.brief.spaceId !== latest.spaceId ||
      (briefRevision && target.briefRevision !== briefRevision) || (proposalRevision && target.revision !== proposalRevision)) return
    return readSelection(target.brief, target)
  }
  const brief = briefRevision && briefRevision !== latest.revision ? (await getBrief(latest.briefId, briefRevision)).brief : latest
  return readSelection(brief)
}

export function BlueprintStudio(props: StudioProps) {
  const { t: translate } = useLocale()
  const initialMission = props.missions.find(mission => mission.id === props.initialMissionId)
  const [lastSpace, setLastSpace] = useTabState('blueprint:last-space', '')
  const spaceId = initialMission?.spaceId ?? props.initialSpaceId ?? lastSpace
  const space = props.spaces.find(candidate => candidate.id === spaceId) ?? props.spaces[0]
  return <div className="bp-studio">
    {space ? <SpaceStudio {...props} space={space} key={space.id}
      onSwitch={next => { setLastSpace(next); props.onNavigate({ page: 'blueprint', space: next }) }} />
      : <div className="bp-empty"><Orbit size={34} /><h1>{translate('任务蓝图', 'Task blueprint')}</h1>
        <p>{translate('先创建协作空间，才能按仓库规划交付物。', 'Create a space to plan deliverables across repositories.')}</p>
        <button className="bp-btn bp-primary" onClick={props.onCreateSpace}><Plus size={15} />{translate('创建协作空间', 'Create space')}</button>
      </div>}
  </div>
}

function SpaceStudio({ space, spaces, agents, projects, missions, route, onNavigate, onSwitch, onQuickTask, onOpenMission, onRefresh }:
  StudioProps & { space: Space; onSwitch: (id: string) => void }) {
  const { t: translate, locale } = useLocale()
  const confirm = useConfirm()
  const [items, setItems] = useState<Brief[]>([])
  const [view, setView] = useState<Selection>()
  const [draft, setDraft] = useState<BriefContent>()
  const [packages, setPackages] = useState<ProposalContent>()
  const [conflict, setConflict] = useState<Selection>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [offline, setOffline] = useState(false)
  const [records, setRecords] = useTabState<LocalDraft[]>(`blueprint:drafts:${space.id}`, [])
  const panel = useRef<HTMLFieldSetElement>(null)
  const sequence = useRef(0)
  const localSelection = useRef<string>(undefined)
  const activeRoute = useRef(route)
  const targetKey = selectionKey(route)
  const retry = useRef<{ intent: string; key: string } | null>(null)
  const roster = projects.filter(project => space.projectIds.includes(project.id))
  const brief = view?.brief
  const proposal = view?.proposal
  const linkedMission = missions.find(mission => mission.id === proposal?.missionId)
  const latest = items.find(item => item.briefId === brief?.briefId)
  const historical = !!brief && (brief.revision !== latest?.revision || proposal?.current === false)
  const missingPackage = !!route.package && !proposal?.workPackages.some(item => item.packageId === route.package)
  const missingTarget = !busy && ((!view && !draft) || missingPackage)
  const pinned = !!(route.briefRevision || route.proposalRevision || route.package)
  const savedDraft = records.find(record => matchesDraft(record, brief))
  const dirty = !!packages || (!!draft && JSON.stringify(draft) !== JSON.stringify(briefContent(brief)))
  const expired = records.filter(record => record.briefId && record.briefId === brief?.briefId && !matchesDraft(record, latest))
  const forget = (target?: Brief | LocalDraft) => setRecords(current => current.filter(record => !matchesDraft(record, target)))
  const persist = (target: Brief | undefined, content: Pick<LocalDraft, 'goal' | 'work'>) => {
    const next: LocalDraft = { briefId: target?.briefId, revision: target?.revision, proposalId: target?.proposalId,
      proposalRevision: target?.proposalRevision, ...content }
    setRecords(current => [next, ...current.filter(record => !matchesDraft(record, target))])
  }
  const top = () => panel.current?.parentElement?.scrollTo({ top: 0 })
  const currentRoute = (briefId?: string): StationRoute => ({ page: 'blueprint', space: space.id, brief: briefId })
  const writeSelection = (target: StationRoute, replace = true) => {
    localSelection.current = selectionKey(target)
    onNavigate({ ...target, inbox: activeRoute.current.inbox }, replace)
  }

  const run = async (operation: (token: number) => Promise<void>) => {
    const token = ++sequence.current
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await operation(token)
      if (sequence.current === token) retry.current = null
    } catch (reason) {
      if (sequence.current !== token) return
      setError(apiErrorMessage(reason, locale))
      if (reason instanceof ApiClientError && reason.status === 409 && brief) {
        try {
          const fresh = await readSelection((await getBrief(brief.briefId)).brief)
          if (sequence.current === token) setConflict(fresh)
        } catch { setOffline(true) }
      }
    } finally {
      if (sequence.current === token) { setBusy(false); top() }
    }
  }

  const keyFor = (...parts: unknown[]) => {
    const intent = JSON.stringify(parts)
    if (retry.current?.intent !== intent) retry.current = { intent, key: crypto.randomUUID() }
    return retry.current.key
  }
  const show = (selection?: Selection) => {
    setView(selection)
    setDraft(selection ? undefined : briefContent())
    setPackages(undefined)
    setConflict(undefined)
    setOffline(false)
    setNotice('')
    setError('')
  }
  const restore = (selection?: Selection) => {
    const saved = records.find(record => matchesDraft(record, selection?.brief))
    if (!saved || selection?.proposal?.current === false) return
    setDraft(saved.goal)
    setPackages(saved.work)
    setNotice(translate('已恢复本标签页的未保存草稿。', 'Restored unsaved changes from this tab.'))
  }
  const reload = (resume = true) => run(async token => {
    const [list, snapshot] = await Promise.all([getSpaceBriefs(space.id), route.mission ? getCollaborationSummary(route.mission) : undefined])
    if (token !== sequence.current) return
    setItems(list.items)
    const linked = snapshot?.assignment
    if (route.mission && !linked) {
      setNotice(translate('该任务没有蓝图，沿用原有计划确认流程。', 'This task has no blueprint and uses the original plan workflow.'))
      return
    }
    const recent = resume && !route.mission && !route.brief ? records[0] : undefined
    const requested = route.brief ?? linked?.briefId ?? (recent && (recent.briefId ?? 'new'))
    const target = requested ? list.items.find(item => item.briefId === requested) : list.items[0]
    if (route.space && route.space !== space.id) return
    if (!target && (pinned || linked || (requested && requested !== 'new'))) return
    const selection = target ? await resolveVersion(target, route, linked) : undefined
    if (token !== sequence.current) return
    if (target && !selection) return
    show(selection)
    if (resume && !pinned && (!target || selection?.brief.revision === target.revision)) restore(selection)
    const next: StationRoute = { ...currentRoute(selection?.brief.briefId ?? 'new'), mission: route.mission }
    if (pinned) {
      next.briefRevision = selection?.brief.revision
      next.proposalRevision = selection?.proposal?.revision
      next.package = activeRoute.current.package
    }
    if (selectionKey(next) !== targetKey || !route.space) writeSelection(next)
  })
  useLayoutEffect(() => { activeRoute.current = route }, [route])
  useLayoutEffect(() => () => { sequence.current++ }, [])
  useLayoutEffect(() => {
    if (localSelection.current === targetKey) return
    localSelection.current = undefined
    setView(undefined)
    setDraft(undefined)
    setPackages(undefined)
    setConflict(undefined)
    setOffline(false)
    retry.current = null
    void reload()
  }, [targetKey])

  useEffect(() => {
    if (busy || historical || draft || packages || conflict || !proposal?.missionId || proposal.startedAt) return
    const token = sequence.current
    let active = true
    const update = async () => {
      if (document.hidden) return
      try {
        const { proposal: refreshed } = await getProposal(proposal.proposalId)
        if (!active || token !== sequence.current) return
        setOffline(false)
        setView(current => current && { ...current, proposal: refreshed })
      } catch { if (active && token === sequence.current) setOffline(true) }
    }
    const timer = window.setInterval(() => void update(), proposal.planId ? 12_000 : 3_000)
    return () => { active = false; window.clearInterval(timer) }
  }, [busy, historical, draft, packages, conflict, proposal?.proposalId, proposal?.missionId, proposal?.planId, proposal?.startedAt])

  const leave = async (callback: () => void) => {
    if (dirty && !await confirm({ title: translate('放弃未保存的草稿？', 'Discard unsaved edits?'),
      body: translate('已保存的版本仍可查阅。', 'Saved versions remain available.'), cancelLabel: translate('继续编辑', 'Keep editing'),
      confirmLabel: translate('放弃草稿', 'Discard draft'), danger: true })) return
    retry.current = null
    if (draft || packages) forget(brief)
    callback()
    top()
  }
  const upsert = (item: Brief) => setItems(current => [item, ...current.filter(entry => entry.briefId !== item.briefId)])
  const editPackages = (target: Brief, source?: Proposal) => {
    setDraft(undefined)
    const next = source ? proposalContent(source) : {
      contracts: [], rationale: '', workPackages: roster.slice(0, 64).map(project => createPackage(target, project, translate)),
    }
    setPackages(next)
    persist(target, { work: next })
    top()
  }
  const saveGoal = (propose: boolean) => run(async token => {
    if (conflict || historical) return
    const content = briefContent(draft)
    const result = await saveBrief(space.id, content, keyFor('brief', space.id, brief?.briefId, brief?.revision, content), brief)
    if (sequence.current !== token) return
    forget(brief)
    upsert(result.brief)
    show({ brief: result.brief })
    writeSelection(currentRoute(result.brief.briefId))
    if (propose) editPackages(result.brief)
    setNotice(translate('需求已保存，未创建任务。', 'Brief saved. No task created.'))
  })
  const saveWork = () => run(async token => {
    if (!packages || !brief || conflict || historical) return
    const content = proposalContent(packages)
    const invalid = content.workPackages.find(item => !item.title || !item.role || !item.deliverables.length || !item.acceptance.length)
    if (invalid) throw new Error(translate(`请补全「${invalid.title || invalid.packageId}」的标题、角色、交回物和验收条件。`, `Complete title, role, deliverables and acceptance for “${invalid.title || invalid.packageId}”.`))
    const result = await saveProposal(brief, content, keyFor('proposal', brief.briefId, brief.revision, brief.proposalId, content))
    if (sequence.current !== token) return
    forget(brief)
    const saved = { ...brief, proposalId: result.proposal.proposalId, proposalRevision: result.proposal.revision }
    upsert(saved)
    show({ brief: saved, proposal: result.proposal, previous: proposal })
    setNotice(translate('分工已保存。确认前请核对责任、前置与交回物。', 'Proposal saved. Review responsibility, prerequisites and deliverables before confirming.'))
  })
  const authorize = () => run(async token => {
    if (!proposal || !view || historical || offline || conflict) return
    const { proposal: updated } = await confirmProposal(proposal, keyFor('confirm', proposal.proposalId, proposal.assignmentDigest, proposal.planId, proposal.planVersion))
    if (sequence.current !== token) return
    setView({ ...view, proposal: updated })
    setNotice(translate('分工已确认，未启动实施。', 'Assignment confirmed. Implementation has not started.'))
    if (updated.missionId) await onRefresh()
  })
  const analyze = () => run(async token => {
    if (!proposal || !view || historical || offline || conflict) return
    const { proposal: updated } = await materializeProposal(proposal, keyFor('materialize', proposal.proposalId, proposal.confirmation?.confirmationId))
    if (sequence.current !== token) return
    setView({ ...view, proposal: updated })
    setNotice(translate('任务已生成。分析结果将在这里同步，实施需单独启动。', 'Task created. Analysis will appear here. Implementation requires a separate action.'))
    await onRefresh()
  })
  const history = (revision: number, kind: 'brief' | 'proposal') => {
    if (!brief) return
    onNavigate({ ...currentRoute(brief.briefId), [kind === 'brief' ? 'briefRevision' : 'proposalRevision']: revision })
  }
  const current = () => {
    const next = currentRoute(brief?.briefId)
    if (selectionKey(next) === targetKey) void reload(false)
    else onNavigate(next)
  }
  const versionRoute = (packageId?: string): StationRoute => ({
    ...currentRoute(brief?.briefId), briefRevision: brief?.revision, proposalRevision: proposal?.revision, package: packageId,
  })
  const copyVersion = async () => {
    const link = new URL(location.pathname, location.href)
    link.hash = stationHash(versionRoute(route.package ?? proposal?.workPackages[0]?.packageId))
    const token = sequence.current
    try {
      await copyText(link.href)
      if (sequence.current === token) setNotice(translate('已复制该版本的链接。', 'Version link copied.'))
    } catch {
      if (sequence.current === token) setNotice(translate('无法复制链接，请重试。', 'Unable to copy the link. Try again.'))
    }
  }
  const edit = (action: () => void) => {
    if (pinned || route.mission) writeSelection(currentRoute(brief?.briefId), false)
    if (savedDraft) restore(view)
    else action()
  }
  const existing = items.find(item => item.briefId === route.brief)
  return <fieldset className="bp-shell bp-stack" ref={panel} disabled={busy} aria-busy={busy}>
    <header className="bp-line bp-header">
      <h1><Orbit size={23} />{translate('任务蓝图', 'Task blueprint')}</h1>
      <div className="bp-line bp-switches">
        <select aria-label={translate('蓝图空间', 'Blueprint space')} value={space.id} onChange={event => onSwitch(event.target.value)}>
          {spaces.map(entry => <option key={entry.id} value={entry.id}>{translate(entry.name, entry.nameEn || entry.name)}</option>)}
        </select>
        <select aria-label={translate('切换需求', 'Select brief')} value={brief?.briefId ?? ''} onChange={event => onNavigate(currentRoute(event.target.value))}>
          {!brief && <option disabled value="">{missingTarget ? translate('选择需求', 'Choose a brief') : translate('新建需求', 'New brief')}</option>}
          {items.map(entry => <option key={entry.briefId} value={entry.briefId}>{entry.goal.slice(0, 80)}</option>)}
        </select>
        <button className="bp-btn" title={translate('重新同步', 'Refresh')} aria-label={translate('重新同步', 'Refresh')} onClick={() => void reload()}><RefreshCw size={16} /></button>
        <button className="bp-btn" disabled={!brief && !missingTarget} onClick={() => onNavigate(currentRoute('new'))}><Plus size={15} />{translate('新建需求', 'New brief')}</button>
      </div>
    </header>
    {busy && <div className="bp-message" role="status">{translate('正在同步蓝图…', 'Syncing blueprint…')}</div>}
    {notice && <div className="bp-message" role="status">{notice}</div>}
    {missingTarget && <section className="bp-panel bp-stack" role="alert">
      <h2>{translate('无法打开蓝图链接', 'Blueprint link unavailable')}</h2>
      <p>{missingPackage && view ? translate('这个版本没有指定的工作包。', 'The selected package is not in this version.')
        : translate('请核对空间、需求和分工版本，或重新同步。', 'Check the space, brief and proposal versions or refresh.')}</p>
      <div className="bp-line">
        {missingPackage && view ? <button className="bp-btn" onClick={() => onNavigate(versionRoute())}>{translate('返回该版本', 'Back to this version')}</button>
          : <button className="bp-btn" onClick={() => onNavigate(currentRoute(existing?.briefId))}>{existing ? translate('返回当前版本', 'Back to current version') : translate('返回空间蓝图', 'Back to space blueprints')}</button>}
      </div>
    </section>}
    {!historical && !missingTarget && expired.map(record => <section className="bp-panel bp-stack" key={`${record.revision}:${record.proposalId}`}>
      <div className="bp-line">
        <strong>{translate('旧版草稿 · 只读，未自动应用', 'Outdated draft · Read only, not applied')} · v{record.revision} / v{record.proposalRevision ?? '—'}</strong>
        <button className="bp-btn bp-danger" onClick={() => forget(record)}>{translate('丢弃旧版草稿', 'Discard outdated draft')}</button>
      </div>
      <details className="bp-diff"><summary>{translate('查看旧版草稿', 'View outdated draft')}</summary>
        <p>{JSON.stringify(record.goal ?? record.work, null, 2)}</p></details>
    </section>)}
    {(error || offline) && <div className="bp-message bp-error" role="alert"><CircleAlert size={16} />{error || translate('无法同步计划。重新同步后再确认。', 'Plan sync failed. Refresh before confirming.')}</div>}
    {conflict && <section className="bp-panel bp-stack bp-conflict">
      <h2>{translate('版本冲突 · 草稿已保留', 'Version conflict · Draft retained')}</h2>
      <p>{translate('服务器当前版本', 'Current server version')} · v{conflict.brief.revision} · {conflict.brief.goal}</p>
      <p>{conflict.proposal?.workPackages.map(item => item.title).join(' · ')}</p>
      <div className="bp-line">
        <button className="bp-btn" onClick={() => void leave(current)}>{translate('读取最新版本', 'Load latest')}</button>
        {(draft || packages) && <button className="bp-btn" onClick={() => {
          forget(brief)
          persist(conflict.brief, { goal: draft, work: packages })
          setView(conflict); upsert(conflict.brief); setConflict(undefined); retry.current = null
        }}>
          {translate('保留草稿，基于新版继续编辑', 'Keep edits on the latest version')}</button>}
      </div>
    </section>}
    {!historical && !missingTarget && pinned && savedDraft && <div className="bp-message" role="status">
      {translate('此版本有未保存草稿，查看链接不会覆盖它。', 'Unsaved edits for this version are preserved.')}
      <button className="bp-btn" onClick={current}>{translate('继续编辑草稿', 'Resume draft')}</button>
    </div>}
    {missingTarget ? null : draft ? <div className="bp-columns">
      <BriefForm value={draft} base={brief} onChange={value => { setDraft(value); persist(brief, { goal: value }) }} onSave={saveGoal}
        onCancel={brief || dirty ? () => void leave(() => show(view)) : undefined}
        onQuickTask={onQuickTask && !brief ? () => void leave(() => onQuickTask(space.id)) : undefined} />
      <aside className="bp-panel bp-stack bp-roster">
        <h2><Layers3 size={17} />{translate('协作范围', 'Workspace scope')}</h2>
        <strong>{translate(space.name, space.nameEn || space.name)}</strong>
        <BriefProjection value={draft} />
        <p>{translate('保存需求和拟分工不会触发分析。快速建任务将转到现有任务入口。', 'Saving a brief or proposal never starts analysis. Quick task opens the standard task composer.')}</p>
        {roster.map(project => <div key={project.id} className="bp-line"><code>{project.code}</code><small>{project.allowedHarnesses.join(' / ')}</small></div>)}
      </aside>
    </div> : packages && brief ? <PackageForm brief={brief} projects={roster} agents={agents} draft={packages} onChange={value => { setPackages(value); persist(brief, { work: value }) }}
      onCancel={() => void leave(() => show(view))} onSave={saveWork} />
      : view && latest && <BlueprintReview {...view} latest={latest} projects={roster} agents={agents} mission={linkedMission}
        historical={historical} disabled={offline || !!conflict} onCurrent={current} onHistory={history} onOpenMission={onOpenMission}
        selected={route.package} onSelect={id => { setNotice(''); writeSelection(versionRoute(id), false) }} onCopyVersion={copyVersion}
        onEditBrief={() => edit(() => setDraft(briefContent(view.brief)))} onDraft={() => edit(() => editPackages(view.brief, proposal))}
        onConfirm={authorize} onAnalyze={analyze} />}
  </fieldset>
}
