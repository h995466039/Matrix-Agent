import type { CaseEvent, CollaborationCase, CollaborationSnapshot, ManagedCommand, ManagedSession, Run, SpaceCommand, SpaceSession } from '../types'

export function caseSource(item: CollaborationCase, event: CaseEvent, turns: Run[]) {
  if (!event.runId || !event.attempt) return undefined
  return turns.find(turn => turn.missionId === item.missionId && turn.id === event.runId && turn.attempt === event.attempt
    && (turn.projectId === item.requesterProjectId || turn.projectId === item.targetProjectId))
}

export function sessionKey(session: ManagedSession | SpaceSession) {
  return 'missionId' in session ? session.missionId : `space:${session.spaceId}`
}

export function mergeManagedPage<Session extends ManagedSession | SpaceSession>(
  key: string,
  current: Session | undefined,
  page: Session,
  earlier = false,
): Session {
  if (sessionKey(page) !== key || (current && sessionKey(current) !== key)) throw new Error('Wrong coordinator session')
  if (current && page.highWater < current.highWater) throw new Error('Stale coordinator session')
  if (!current?.entries.length) return page
  const first = current.entries[0].seq
  const last = current.entries[current.entries.length - 1].seq
  if (earlier) {
    const previous = page.entries.filter(entry => entry.seq < first)
    if (!previous.length && page.hasMore) throw new Error('Coordinator cursor stalled')
    return { ...current, entries: [...previous, ...current.entries], hasMore: page.hasMore }
  }
  if (page.hasMore && page.entries[0]?.seq > last) return page
  const recent = page.entries.filter(entry => entry.seq > last)
  return {
    ...page,
    entries: recent.length ? [...current.entries, ...recent] : current.entries,
    hasMore: current.hasMore,
  }
}

export function canSendSpace(command: SpaceCommand, spaceId: string, session?: SpaceSession) {
  if (!session || session.spaceId !== spaceId || (session.job && session.job.state !== 'failed')) return false
  if (command.kind === 'retry') return session.job?.state === 'failed' && session.job.id === command.jobId
  return command.kind === 'ask' && !!command.text.trim() && command.text.length <= 4000
}

export function reviewedAuthorization(snapshot: CollaborationSnapshot | null, session?: ManagedSession) {
  const authorization = session?.authorization
  const plan = snapshot?.plan
  if (!authorization || !plan || !snapshot?.managedDigest || !snapshot.mission.managed || snapshot.mission.intent !== 'build'
    || snapshot.mission.id !== session.missionId || plan.missionId !== session.missionId
    || plan.id !== authorization.planId || plan.version !== authorization.planVersion || plan.state !== 'aligned'
    || snapshot.managedDigest !== authorization.digest) return undefined
  return authorization
}

export function canSendManaged(command: ManagedCommand, snapshot: CollaborationSnapshot | null, session?: ManagedSession) {
  if (!session || !snapshot || !snapshot.mission.managed || snapshot.mission.id !== session.missionId
    || snapshot.mission.status === 'canceled' || snapshot.mission.phase === 'canceled') return false
  if (command.kind === 'retry') return session.job?.state === 'failed' && session.job.id === command.jobId
  if (command.kind === 'takeover') {
    const takeover = session.takeovers?.find(item => item.projectId === command.projectId)
    return !!takeover && !takeover.active && takeover.revision === command.revision
  }
  if (command.kind === 'handback') {
    const takeover = session.takeovers?.find(item => item.projectId === command.projectId)
    return !!takeover?.active && takeover.active.token === command.token && takeover.revision === command.revision
  }
  if (command.kind === 'project_note') {
    const takeover = session.takeovers?.find(item => item.projectId === command.projectId)
    const text = command.text.trim()
    return !!takeover?.active && takeover.active.token === command.token && !!text && text.length <= 2000
  }
  if (session.job) return false
  if (command.kind === 'ask') {
    return !!command.text.trim() && command.text.length <= 4000 && !session.takeovers?.some(item => item.active)
  }
  if (command.kind === 'decide') {
    const request = session.decisions?.find(item => item.id === command.id)
    const text = command.text.trim()
    if (!request?.ready || !text || text.length > 2000) return false
    if (command.decision === 'reject') return true
    return request.budget === null ? command.decision === 'answer'
      : (request.budget === 'round' || request.budget === 'turn') && command.decision === 'approve'
  }
  const authorization = reviewedAuthorization(snapshot, session)
  const phase = snapshot.mission.phase
  return command.kind === 'authorize' && !session.decisions?.length && !!authorization &&
    !authorization.authorized && command.digest === authorization.digest
    && !snapshot.mission.dispatchHold && snapshot.mission.status !== 'completed'
    && (['planned', 'aligning'].includes(phase) || (!!authorization.renewal && ['implementing', 'reworking', 'verifying'].includes(phase)))
}

export interface CommandReceipt {
  payload: string
  key: string
}

export function pendingReceipt(command: ManagedCommand | { kind: 'create'; text: string; intent: string }, previous?: CommandReceipt): CommandReceipt {
  const payload = JSON.stringify(command)
  return previous?.payload === payload ? previous : { payload, key: crypto.randomUUID() }
}
