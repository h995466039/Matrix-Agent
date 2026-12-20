import type { CollaborationSnapshot, Locale, ManagedSession } from '../../types'

export type LinkState = 'proposed' | 'confirmed' | 'conflict' | 'pending' | 'history'

export interface LinkFact {
  key: string
  from: string
  to: string
  symmetric?: boolean
  state: LinkState
  type: string
  source: string
  title: string
  detail: string
  time: string
  message?: boolean
}

export interface ProjectLink {
  key: string
  from: string
  to: string
  symmetric: boolean
  state: LinkState
  facts: LinkFact[]
}

const rank: Record<LinkState, number> = { conflict: 0, pending: 1, confirmed: 2, proposed: 3, history: 4 }

export function projectLinks(snapshot: CollaborationSnapshot, session: ManagedSession, locale: Locale) {
  const mission = snapshot.mission
  if (!mission.managed || mission.id !== session.missionId) return []
  const chinese = locale === 'zh'
  const participants = new Set(session.selectedProjects)
  const links = new Map<string, ProjectLink>()
  const finished = mission.phase === 'completed' || mission.phase === 'canceled'
  const add = (fact: LinkFact) => {
    const { from, to, symmetric = false } = fact
    if (!participants.has(from) || !participants.has(to) || from === to) return
    const key = JSON.stringify([from, to, symmetric])
    const link = links.get(key) ?? { key, from, to, symmetric, facts: [], state: fact.state }
    if (rank[fact.state] < rank[link.state]) link.state = fact.state
    link.facts.push(fact)
    links.set(key, link)
  }
  const labels = chinese ? { hierarchy: '包含', authority: '指挥', dependency: '依赖', interface: '接口关系' }
    : { hierarchy: 'Contains', authority: 'Directs', dependency: 'Depends on', interface: 'Interface' }
  const sources = chinese ? { analysis: '仓库分析', human: '用户确认', system: '系统记录' }
    : { analysis: 'Project analysis', human: 'User', system: 'System' }
  for (const relation of snapshot.relations) {
    if (relation.missionId !== mission.id) continue
    add({ key: relation.id, from: relation.fromProjectCode, to: relation.toProjectCode, symmetric: relation.type === 'interface',
      state: relation.state === 'stale' || finished ? 'history' : relation.state, type: labels[relation.type],
      source: sources[relation.source], title: relation.topic, detail: relation.detail, time: relation.updatedAt })
  }
  for (const contract of snapshot.interfaces) {
    if (contract.missionId !== mission.id) continue
    const stale = contract.state === 'deprecated' || (snapshot.plan && contract.planId !== snapshot.plan.id)
    add({ key: contract.id, from: contract.fromProjectCode, to: contract.toProjectCode, symmetric: true,
      state: stale || finished ? 'history' : contract.state === 'conflict' || contract.state === 'changed' ? 'conflict'
        : contract.state === 'proposed' ? 'proposed' : 'confirmed',
      type: chinese ? '接口契约' : 'Contract', source: `${contract.ownerProjectCode} · v${contract.version}`,
      title: contract.topic, detail: contract.contractContent || contract.proposal, time: contract.updatedAt })
  }
  for (const edge of snapshot.edges) {
    if (edge.missionId !== mission.id) continue
    add({ key: edge.id, from: edge.fromProjectCode, to: edge.toProjectCode,
      state: edge.state === 'completed' || finished ? 'history' : edge.state === 'blocked' ? 'conflict'
        : edge.state === 'waiting' ? 'pending' : 'confirmed', type: chinese ? '调度前置' : 'Precedes',
      source: chinese ? '调度记录' : 'Dispatch', title: edge.handoffTitle || (edge.gate === 'interface'
        ? chinese ? '依赖接口对齐' : 'Depends on contract alignment' : chinese ? '等待上游通过' : 'Requires upstream pass'),
      detail: edge.handoffArtifactId || '', time: edge.updatedAt })
  }
  const steps = new Map(snapshot.steps.map(step => [step.id, step]))
  for (const step of snapshot.steps) {
    if (step.missionId !== mission.id || step.planId !== snapshot.plan?.id) continue
    for (const id of step.dependsOn) {
      const dependency = steps.get(id)
      if (!dependency || dependency.planId !== step.planId || dependency.missionId !== mission.id) continue
      add({ key: `${step.id} / ${dependency.id}`, from: step.projectCode, to: dependency.projectCode,
        state: finished || step.state === 'done' || step.state === 'canceled' ? 'history'
          : snapshot.plan.state === 'aligned' ? 'confirmed' : 'proposed',
        type: chinese ? '依赖' : 'Depends on', source: `${chinese ? '执行计划' : 'Plan'} v${snapshot.plan.version}`,
        title: step.title, detail: `${chinese ? '前置步骤' : 'Requires'} · ${dependency.title}`, time: step.updatedAt })
    }
  }
  const represented = new Set<string>()
  for (const item of session.cases ?? []) {
    if (item.missionId !== mission.id) continue
    for (const event of item.events) {
      if (event.kind !== 'sent' && event.kind !== 'answered') continue
      const response = event.kind === 'answered'
      if (event.messageId) represented.add(event.messageId)
      add({ key: event.messageId || `${item.id} / ${event.seq}`, message: true,
        from: response ? item.targetProjectCode : item.requesterProjectCode,
        to: response ? item.requesterProjectCode : item.targetProjectCode,
        state: !response && item.state === 'sent' && !finished ? 'pending' : 'history',
        type: response ? chinese ? '答复' : 'Answer' : chinese ? '请求' : 'Request',
        source: item.id, title: event.body, detail: [item.reason, item.expectedResult].filter(Boolean).join(' · '), time: event.createdAt })
    }
  }
  const threads = new Map(snapshot.threads.filter(thread => thread.missionId === mission.id).map(thread => [thread.id, thread.projectCode]))
  for (const message of snapshot.messages) {
    if (message.missionId !== mission.id || message.authorType !== 'agent' || message.requiresHuman || message.type === 'escalation'
      || !message.threadId || represented.has(message.id) || (message.context as { origin?: string } | undefined)?.origin === 'proposal') continue
    const from = threads.get(message.threadId)
    const to = message.toProjectCode || (message.toThreadId && threads.get(message.toThreadId))
    if (!from || !to) continue
    const open = message.type === 'question' && message.state === 'pending' && !finished
    add({ key: message.id, from, to, state: open ? 'pending' : 'history', type: chinese ? '项目消息' : 'Message',
      title: message.topic || '', detail: message.body, time: message.createdAt, source: message.authorName, message: true })
  }
  for (const link of links.values()) link.facts = link.facts.toSorted((left, right) => rank[left.state] - rank[right.state] || right.time.localeCompare(left.time))
  return [...links.values()].toSorted((left, right) => rank[left.state] - rank[right.state])
}

export function projectPositions(codes: string[]) {
  if (codes.length < 2 || codes.length > 6) return []
  return codes.map((code, index) => {
    const start = codes.length === 2 ? Math.PI : codes.length === 4 ? -Math.PI * .75 : -Math.PI * .5
    const angle = start + 2 * Math.PI * index / codes.length
    const horizontal = codes.length === 4 ? 147 : 111
    const vertical = codes.length === 4 ? 82 : 73
    return { code, left: 162 + Math.cos(angle) * horizontal, top: codes.length === 2 ? 61 : 100 + Math.sin(angle) * vertical }
  })
}

export function linkPath(points: ReturnType<typeof projectPositions>, link: ProjectLink, parallel: boolean) {
  const start = points.find(point => point.code === link.from)
  const end = points.find(point => point.code === link.to)
  if (!start || !end) return ''
  const width = end.left - start.left
  const height = end.top - start.top
  const distance = Math.hypot(width, height)
  const padding = Math.min(43 / Math.abs(width), 20 / Math.abs(height))
  const bend = parallel && !link.symmetric ? Math.min(50, distance * .25) : 0
  const middleLeft = (start.left + end.left) / 2 - height * bend / distance
  const middleTop = (start.top + end.top) / 2 + width * bend / distance
  return `M${start.left + width * padding} ${start.top + height * padding} Q${middleLeft} ${middleTop} ${end.left - width * padding} ${end.top - height * padding}`
}
