import {
  AlertTriangle,
  ArrowRight,
  CircleHelp,
  Inbox,
  Megaphone,
  MessageSquare,
  Network,
  Waypoints,
} from 'lucide-react'
import { useId, useMemo } from 'react'
import type { CSSProperties } from 'react'
import { useLocale } from '../LocaleContext'
import type {
  CustomAgent,
  Mission,
  MissionEdge,
  MissionMessage,
  MissionRelation,
  MissionThread,
  Project,
  RelationType,
  Run,
} from '../types'

interface RepoRelationGraphProps {
  mission: Mission
  projects?: Project[]
  threads?: MissionThread[]
  runs?: Run[]
  relations?: MissionRelation[]
  edges?: MissionEdge[]
  messages?: MissionMessage[]
  agents?: CustomAgent[]
  onOpenRun?: (runId: string) => void
  compact?: boolean
  showHeader?: boolean
}

interface GraphNode {
  key: string
  code: string
  name: string
  nameEn: string
  project?: Project
  thread?: MissionThread
  run?: Run
  level: number
  x: number
  y: number
}

interface GraphEdge {
  id: string
  type: RelationType
  from: string
  to: string
  topic: string
  topics: string[]
  detail: string
  source: string
  confidence?: number
  state?: string
  count: number
}

interface MessageLink {
  id: string
  from: string
  to: string
  count: number
  pending: number
  latest: MissionMessage
  typeCounts: Record<string, number>
  path: string
  labelX: number
  labelY: number
}

interface MessageStats {
  sent: number
  received: number
  pending: number
  broadcasts: number
  humanRequests: number
}

const MESSAGE_LABEL: Record<MissionMessage['type'], [string, string]> = {
  handoff: ['交接', 'Handoff'],
  question: ['提问', 'Question'],
  answer: ['回答', 'Answer'],
  decision: ['裁决', 'Decision'],
  note: ['说明', 'Note'],
  escalation: ['升级', 'Escalation'],
}

const MESSAGE_TYPE_ORDER: MissionMessage['type'][] = [
  'handoff',
  'question',
  'answer',
  'decision',
  'note',
  'escalation',
]

const RELATION_LABEL: Record<RelationType, [string, string]> = {
  hierarchy: ['层级', 'Hierarchy'],
  authority: ['上下级', 'Authority'],
  dependency: ['依赖', 'Dependency'],
  interface: ['接口', 'Interface'],
}

const RELATION_ORDER: RelationType[] = [
  'hierarchy',
  'authority',
  'dependency',
  'interface',
]

const RUN_STATE_LABEL: Record<string, [string, string]> = {
  running: ['执行中', 'Running'],
  queued: ['排队中', 'Queued'],
  waiting: ['待验收', 'Review'],
  paused: ['已暂停', 'Paused'],
  blocked: ['受阻', 'Blocked'],
  failed: ['失败', 'Failed'],
  canceled: ['已取消', 'Canceled'],
  passed: ['通过', 'Passed'],
  completed: ['完成', 'Completed'],
}

function truncate(value: string, limit: number) {
  const flat = value.replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, Math.max(1, limit - 1))}…` : flat
}

function messageHeadline(message: MissionMessage, limit = 96) {
  return truncate(message.topic || message.body, limit)
}

function messageLinkTitle(
  link: MessageLink,
  t: (zh: string, en: string) => string,
) {
  const latest = link.latest
  const type = MESSAGE_LABEL[latest.type] ?? [latest.type, latest.type]
  const headline = messageHeadline(latest, 180)
  const pending =
    link.pending > 0
      ? t(`\n待答复提问：${link.pending} 条`, `\nPending questions: ${link.pending}`)
      : ''
  return t(
    `Agent 消息 ${link.count} 条：${link.from} → ${link.to}\n最新${type[0]}：${headline}${pending}`,
    `Agent messages ${link.count}: ${link.from} → ${link.to}\nLatest ${type[1]}: ${headline}${pending}`,
  )
}

function chooseRun(projectRuns: Run[]) {
  const active = projectRuns.find((run) =>
    ['running', 'queued', 'waiting', 'paused', 'blocked'].includes(run.state),
  )
  return active ?? projectRuns[projectRuns.length - 1]
}

function relationKey(type: RelationType, from: string, to: string, topic: string) {
  return `${type}:${from.toUpperCase()}:${to.toUpperCase()}:${topic.trim().toLowerCase()}`
}

export function RepoRelationGraph({
  mission,
  projects = [],
  threads = [],
  runs = [],
  relations,
  edges,
  messages = [],
  agents = [],
  onOpenRun,
  compact = false,
  showHeader = true,
}: RepoRelationGraphProps) {
  const { locale, t } = useLocale()
  const markerPrefix = useId().replace(/:/g, '')
  const titleId = `relation-graph-${markerPrefix}`

  const graph = useMemo(() => {
    const threadByCode = new Map(
      threads.map((thread) => [thread.projectCode.toUpperCase(), thread]),
    )
    const projectByCode = new Map(
      projects.map((project) => [project.code.toUpperCase(), project]),
    )
    const projectById = new Map(projects.map((project) => [project.id, project]))
    const codes = new Set<string>()

    for (const projectId of mission.projectIds) {
      const project = projectById.get(projectId)
      const thread = threads.find((item) => item.projectId === projectId)
      const code = project?.code ?? thread?.projectCode
      if (code) codes.add(code.toUpperCase())
    }
    for (const thread of threads) codes.add(thread.projectCode.toUpperCase())
    for (const relation of relations ?? []) {
      codes.add(relation.fromProjectCode.toUpperCase())
      codes.add(relation.toProjectCode.toUpperCase())
    }

    const nodeBase = [...codes]
      .filter(Boolean)
      .map((code) => {
        const project = projectByCode.get(code)
        const thread = threadByCode.get(code)
        const projectRuns = runs
          .filter(
            (run) =>
              run.missionId === mission.id &&
              (run.projectId === project?.id ||
                run.projectId === thread?.projectId ||
                run.projectCode.toUpperCase() === code),
          )
          .sort((left, right) => left.startedAt.localeCompare(right.startedAt))
        return {
          key: code,
          code,
          name: project?.name ?? thread?.projectName ?? code,
          nameEn: project?.nameEn ?? thread?.projectName ?? code,
          project,
          thread,
          run: chooseRun(projectRuns),
        }
      })
      .sort((left, right) => left.code.localeCompare(right.code))

    const graphEdges: GraphEdge[] = []
    const edgeByKey = new Map<string, GraphEdge>()
    const pushEdge = (edge: Omit<GraphEdge, 'topics' | 'count'>) => {
      const key = relationKey(edge.type, edge.from, edge.to, '')
      const existing = edgeByKey.get(key)
      if (existing) {
        existing.count += 1
        if (edge.topic && !existing.topics.includes(edge.topic)) {
          existing.topics.push(edge.topic)
        }
        if (!existing.detail && edge.detail) existing.detail = edge.detail
        return
      }
      const next: GraphEdge = {
        ...edge,
        topics: edge.topic ? [edge.topic] : [],
        count: 1,
      }
      edgeByKey.set(key, next)
      graphEdges.push(next)
    }

    for (const relation of relations ?? mission.relations ?? []) {
      pushEdge({
        id: relation.id,
        type: relation.type,
        from: relation.fromProjectCode.toUpperCase(),
        to: relation.toProjectCode.toUpperCase(),
        topic: relation.topic,
        detail: relation.detail,
        source: relation.source,
        confidence: relation.confidence,
        state: relation.state,
      })
    }

    for (const edge of edges ?? mission.edges ?? []) {
      pushEdge({
        id: edge.id,
        type: edge.gate === 'interface' ? 'interface' : 'dependency',
        from: edge.fromProjectCode.toUpperCase(),
        to: edge.toProjectCode.toUpperCase(),
        topic: edge.handoffTitle ?? '',
        detail: edge.handoffChecksum ? `handoff ${edge.handoffChecksum.slice(0, 12)}…` : '',
        source: 'system',
        state: edge.state,
      })
    }

    // Legacy missions only expose projected dependencies; keep their graph.
    if (!edges?.length && !mission.edges?.length) {
      for (const dependency of mission.dependencies ?? []) {
        pushEdge({
          id: dependency.id,
          type: 'dependency',
          from: dependency.from.toUpperCase(),
          to: dependency.to.toUpperCase(),
          topic: '',
          detail: dependency.detail,
          source: 'system',
          state: dependency.state,
        })
      }
    }

    const validEdges = graphEdges.filter(
      (edge) =>
        edge.from !== edge.to &&
        nodeBase.some((node) => node.code === edge.from) &&
        nodeBase.some((node) => node.code === edge.to),
    )

    // Hierarchy and authority define vertical levels. Dependencies and
    // interfaces are drawn on top without changing the layering.
    const level = new Map(nodeBase.map((node) => [node.code, 0]))
    const indegree = new Map(nodeBase.map((node) => [node.code, 0]))
    const children = new Map<string, string[]>()
    for (const edge of validEdges) {
      if (edge.type !== 'hierarchy' && edge.type !== 'authority') continue
      children.set(edge.from, [...(children.get(edge.from) ?? []), edge.to])
      indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1)
    }
    const queue: string[] = nodeBase
      .filter((node) => (indegree.get(node.code) ?? 0) === 0)
      .map((node) => node.code)
    const visited = new Set<string>()
    while (queue.length) {
      const code = queue.shift()!
      if (visited.has(code)) continue
      visited.add(code)
      for (const child of children.get(code) ?? []) {
        level.set(child, Math.max(level.get(child) ?? 0, (level.get(code) ?? 0) + 1))
        const next = (indegree.get(child) ?? 1) - 1
        indegree.set(child, next)
        if (next <= 0) queue.push(child)
      }
    }
    for (const node of nodeBase) {
      if (!visited.has(node.code)) level.set(node.code, 0)
    }

    const maxLevel = nodeBase.reduce(
      (max, node) => Math.max(max, level.get(node.code) ?? 0),
      0,
    )
    const hasHierarchy = validEdges.some(
      (edge) => edge.type === 'hierarchy' || edge.type === 'authority',
    )
    const gridColumns =
      nodeBase.length <= 3 ? nodeBase.length : Math.min(4, Math.ceil(Math.sqrt(nodeBase.length)))
    const gridRows = Math.max(1, Math.ceil(nodeBase.length / Math.max(1, gridColumns)))

    const nodes: GraphNode[] = nodeBase.map((node, index) => {
      if (!hasHierarchy) {
        const row = Math.floor(index / gridColumns)
        const column = index % gridColumns
        return {
          ...node,
          level: row,
          x: ((column + 1) / (gridColumns + 1)) * 100,
          y: gridRows === 1 ? 50 : 14 + (row / Math.max(1, gridRows - 1)) * 72,
        }
      }
      const levelNodes = nodeBase.filter(
        (candidate) => (level.get(candidate.code) ?? 0) === (level.get(node.code) ?? 0),
      )
      const position = levelNodes.findIndex((candidate) => candidate.code === node.code)
      return {
        ...node,
        level: level.get(node.code) ?? 0,
        x: ((position + 1) / (levelNodes.length + 1)) * 100,
        y: maxLevel === 0 ? 50 : 12 + ((level.get(node.code) ?? 0) / maxLevel) * 74,
      }
    })

    const nodeByCode = new Map(nodes.map((node) => [node.code, node]))
    const pairCounts = new Map<string, number>()
    for (const edge of validEdges) {
      const key = `${edge.from}|${edge.to}`
      pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1)
    }
    const pairSeen = new Map<string, number>()
    const positionedEdges = validEdges
      .map((edge) => {
        const from = nodeByCode.get(edge.from)
        const to = nodeByCode.get(edge.to)
        if (!from || !to) return undefined
        const midX = (from.x + to.x) / 2
        const midY = (from.y + to.y) / 2
        const dx = to.x - from.x
        const dy = to.y - from.y
        const length = Math.hypot(dx, dy) || 1
        const pairKey = `${edge.from}|${edge.to}`
        const seen = pairSeen.get(pairKey) ?? 0
        pairSeen.set(pairKey, seen + 1)
        const count = pairCounts.get(pairKey) ?? 1
        const lane = seen - (count - 1) / 2
        const offset = lane * 8
        const curve = 4 + lane * 5
        return {
          ...edge,
          from,
          to,
          path: `M ${from.x} ${from.y} Q ${midX} ${midY + curve} ${to.x} ${to.y}`,
          labelX: midX + (-dy / length) * offset,
          labelY: midY + (dx / length) * offset,
        }
      })
      .filter((edge): edge is NonNullable<typeof edge> => Boolean(edge))

    // Agent-to-agent messages are a second, dashed layer on top of the
    // structural DAG. Human and system messages are omitted here because this
    // layer answers one question: which repositories are talking to each other?
    const threadCodeByRef = new Map<string, string>()
    for (const thread of threads) {
      const code = thread.projectCode.toUpperCase()
      threadCodeByRef.set(thread.id, code)
      threadCodeByRef.set(thread.id.toLowerCase(), code)
      threadCodeByRef.set(code, code)
    }
    const codeForRef = (value: string | undefined) =>
      value
        ? threadCodeByRef.get(value) ?? threadCodeByRef.get(value.toUpperCase())
        : undefined

    const messageStats = new Map<string, MessageStats>(
      nodes.map((node) => [
        node.code,
        { sent: 0, received: 0, pending: 0, broadcasts: 0, humanRequests: 0 },
      ]),
    )
    const messageByPair = new Map<
      string,
      Omit<MessageLink, 'path' | 'labelX' | 'labelY'>
    >()
    for (const message of messages) {
      if (message.authorType !== 'agent') continue
      const from = codeForRef(message.threadId)
      if (!from) continue
      const fromStats = messageStats.get(from)
      if (!fromStats) continue

      const targetCode =
        message.toProjectCode?.toUpperCase() ?? codeForRef(message.toThreadId)
      if (targetCode && targetCode !== from) {
        const targetStats = messageStats.get(targetCode)
        if (!targetStats) continue
        fromStats.sent += 1
        targetStats.received += 1
        const pending =
          message.type === 'question' && message.state === 'pending' ? 1 : 0
        if (pending) targetStats.pending += 1

        const key = `${from}|${targetCode}`
        const existing = messageByPair.get(key)
        if (existing) {
          existing.count += 1
          existing.pending += pending
          existing.typeCounts[message.type] =
            (existing.typeCounts[message.type] ?? 0) + 1
          if (Number(message.seq) >= Number(existing.latest.seq)) {
            existing.latest = message
          }
        } else {
          messageByPair.set(key, {
            id: key,
            from,
            to: targetCode,
            count: 1,
            pending,
            latest: message,
            typeCounts: { [message.type]: 1 },
          })
        }
        continue
      }

      // A note addressed to the author's own thread is private reasoning, not
      // inter-repository communication. Leave it out of the DAG layer.
      if (targetCode === from && !message.requiresHuman && message.type !== 'escalation') {
        continue
      }
      fromStats.sent += 1
      if (message.requiresHuman || message.type === 'escalation') {
        fromStats.humanRequests += 1
      } else {
        fromStats.broadcasts += 1
      }
    }

    const pairDirections = new Map<string, number>()
    for (const link of messageByPair.values()) {
      const key =
        link.from < link.to
          ? `${link.from}|${link.to}`
          : `${link.to}|${link.from}`
      pairDirections.set(key, (pairDirections.get(key) ?? 0) + 1)
    }
    const messageLinks = [...messageByPair.values()]
      .map((link) => {
        const from = nodeByCode.get(link.from)
        const to = nodeByCode.get(link.to)
        if (!from || !to) return undefined
        const midX = (from.x + to.x) / 2
        const midY = (from.y + to.y) / 2
        const pairKey =
          link.from < link.to
            ? `${link.from}|${link.to}`
            : `${link.to}|${link.from}`
        const bidirectional = (pairDirections.get(pairKey) ?? 0) > 1
        const sameRow = Math.abs(from.y - to.y) < 4
        const span = Math.abs(to.x - from.x)
        // A link that jumps over a third repository is routed above (or below)
        // the row. A label at the midpoint would otherwise sit on that node.
        const longHop = sameRow && span > 30
        const goesAbove = link.from < link.to
        let controlY = midY
        let labelY = midY
        if (sameRow) {
          if (longHop) {
            controlY = bidirectional && !goesAbove ? 110 : -10
            labelY = controlY === -10 ? 20 : 80
          } else {
            controlY = midY + (bidirectional ? (goesAbove ? -28 : 28) : -28)
            labelY = midY + (controlY - midY) / 2
          }
        } else {
          controlY = midY + (bidirectional ? (goesAbove ? -28 : 28) : -28)
          labelY = midY + (controlY - midY) / 2
        }
        return {
          ...link,
          path: `M ${from.x} ${from.y} Q ${midX} ${controlY} ${to.x} ${to.y}`,
          labelX: midX,
          labelY,
        }
      })
      .filter((link): link is MessageLink => Boolean(link))

    const messageTotal = [...messageStats.values()].reduce(
      (sum, stats) => sum + stats.sent,
      0,
    )
    const pendingTotal = [...messageStats.values()].reduce(
      (sum, stats) => sum + stats.pending,
      0,
    )
    const broadcastTotal = [...messageStats.values()].reduce(
      (sum, stats) => sum + stats.broadcasts,
      0,
    )
    const humanRequestTotal = [...messageStats.values()].reduce(
      (sum, stats) => sum + stats.humanRequests,
      0,
    )
    const directedTotal = messageLinks.reduce(
      (sum, link) => sum + link.count,
      0,
    )

    const counts = RELATION_ORDER.map((type) => ({
      type,
      count: positionedEdges
        .filter((edge) => edge.type === type)
        .reduce((total, edge) => total + edge.count, 0),
    })).filter((item) => item.count > 0)

    const levelCount = hasHierarchy ? maxLevel + 1 : gridRows
    return {
      nodes,
      positionedEdges,
      counts,
      messageLinks,
      messageStats,
      messageTotal,
      pendingTotal,
      broadcastTotal,
      humanRequestTotal,
      directedTotal,
      maxLevel,
      levelCount,
    }
  }, [edges, messages, mission, projects, relations, runs, threads])

  const height = Math.max(
    compact ? 280 : 340,
    graph.levelCount * (compact ? 138 : 172),
  )

  return (
    <section className="relation-graph" aria-labelledby={titleId}>
      {showHeader ? (
        <header className="relation-graph__head">
          <div>
            <span className="mono-label">{t('协作关系 DAG', 'Collaboration DAG')}</span>
            <h3 id={titleId}>
              <Waypoints size={15} aria-hidden="true" />
              {t('仓库层级、依赖与 Agent 通信', 'Hierarchy, dependencies & agent messages')}
            </h3>
            <p>
              {t(
                '这些关系由仓库在执行任务的分析回合中识别；虚线是 Agent 之间的消息往来，数字为条数。编辑关系只影响拓扑展示，不改变写锁与调度。',
                'Relationships are discovered during repository analysis. Dashed lines are agent-to-agent messages; numbers are message counts. Editing relationships changes topology only, not writer locks or scheduling.',
              )}
            </p>
          </div>
          <div className="relation-graph__counts" aria-label={t('关系与消息数量', 'Relation and message counts')}>
            {graph.counts.length ? (
              graph.counts.map((item) => (
                <span
                  key={item.type}
                  className={`relation-chip relation-chip--${item.type}`}
                >
                  {t(RELATION_LABEL[item.type][0], RELATION_LABEL[item.type][1])}
                  <strong>{item.count}</strong>
                </span>
              ))
            ) : (
              <span className="relation-chip relation-chip--empty">
                <Network size={12} aria-hidden="true" />
                {t('等待分析识别关系', 'Waiting for analysis')}
              </span>
            )}
            {graph.messageTotal ? (
              <span
                className={`relation-chip relation-chip--messages ${
                  graph.pendingTotal ? 'is-pending' : ''
                }`}
                title={t(
                  `Agent 之间共 ${graph.messageTotal} 条消息：${graph.directedTotal} 条直连，${graph.broadcastTotal} 条广播${
                    graph.humanRequestTotal ? `，${graph.humanRequestTotal} 条请求人工` : ''
                  }。虚线连接到接收方。`,
                  `${graph.messageTotal} agent messages: ${graph.directedTotal} direct, ${graph.broadcastTotal} broadcast${
                    graph.humanRequestTotal
                      ? `, ${graph.humanRequestTotal} for a human`
                      : ''
                  }. Dashed lines point to the receiver.`,
                )}
              >
                <MessageSquare size={12} aria-hidden="true" />
                {t('Agent 消息', 'Agent messages')}
                <strong>{graph.messageTotal}</strong>
                {graph.pendingTotal ? (
                  <span className="relation-chip__pending">
                    <CircleHelp size={10} aria-hidden="true" />
                    {graph.pendingTotal}
                  </span>
                ) : null}
              </span>
            ) : null}
          </div>
        </header>
      ) : (
        <span id={titleId} className="sr-only">
          {t('仓库关系 DAG', 'Repository relationship DAG')}
        </span>
      )}

      {graph.nodes.length === 0 ? (
        <div className="relation-graph__empty">
          <Network size={20} aria-hidden="true" />
          <strong>{t('还没有可绘制的仓库', 'No repositories to chart yet')}</strong>
          <p>
            {t(
              '创建任务并启动仓库分析后，仓库关系会逐步出现在这里。',
              'Start repository analysis; discovered relationships will appear here.',
            )}
          </p>
        </div>
      ) : (
        <div
          className="relation-graph__canvas"
          style={{ height, '--relation-height': `${height}px` } as CSSProperties}
        >
          <svg
            className="relation-graph__links"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            role="group"
            aria-label={t('仓库关系连线', 'Repository relationship links')}
          >
            <defs>
              {RELATION_ORDER.map((type) => (
                <marker
                  key={type}
                  id={`${markerPrefix}-${type}`}
                  viewBox="0 0 10 10"
                  refX="9"
                  refY="5"
                  markerWidth="5"
                  markerHeight="5"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 0 L 10 5 L 0 10 z" className={`relation-arrow--${type}`} />
                </marker>
              ))}
            </defs>
            {graph.positionedEdges.map((edge) => (
              <g
                key={edge.id}
                className={`relation-link relation-link--${edge.type}`}
                aria-label={t(
                  `${RELATION_LABEL[edge.type][0]}：${edge.from.code} → ${edge.to.code}${
                    edge.topic ? `，${edge.topic}` : ''
                  }`,
                  `${RELATION_LABEL[edge.type][1]}: ${edge.from.code} → ${edge.to.code}${
                    edge.topic ? `, ${edge.topic}` : ''
                  }`,
                )}
              >
                <title>
                  {t(
                    `${RELATION_LABEL[edge.type][0]}：${edge.from.code} → ${edge.to.code}${
                      edge.topics.length ? `\n主题：${edge.topics.join('、')}` : ''
                    }${edge.detail ? `\n依据：${edge.detail}` : ''}`,
                    `${RELATION_LABEL[edge.type][1]}: ${edge.from.code} → ${edge.to.code}${
                      edge.topics.length ? `\nTopics: ${edge.topics.join(', ')}` : ''
                    }${edge.detail ? `\nEvidence: ${edge.detail}` : ''}`,
                  )}
                </title>
                <path
                  d={edge.path}
                  className="relation-link__line"
                  markerEnd={`url(#${markerPrefix}-${edge.type})`}
                  vectorEffect="non-scaling-stroke"
                />
              </g>
            ))}
          </svg>

          {graph.messageLinks.length ? (
            <svg
              className="relation-graph__links relation-graph__message-links"
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
              role="group"
              aria-label={t('Agent 消息连线', 'Agent message links')}
            >
              <defs>
                {MESSAGE_TYPE_ORDER.map((type) => (
                  <marker
                    key={`message-${type}`}
                    id={`${markerPrefix}-message-${type}`}
                    viewBox="0 0 10 10"
                    refX="9"
                    refY="5"
                    markerWidth="5"
                    markerHeight="5"
                    orient="auto-start-reverse"
                  >
                    <path
                      d="M 0 0 L 10 5 L 0 10 z"
                      className={`relation-message-arrow--${type}`}
                    />
                  </marker>
                ))}
              </defs>
              {graph.messageLinks.map((link) => (
                <g
                  key={`message-link-${link.id}`}
                  className={`relation-message-link relation-message-link--${link.latest.type} ${
                    link.pending ? 'is-pending' : ''
                  }`}
                  aria-label={messageLinkTitle(link, t)}
                >
                  <title>{messageLinkTitle(link, t)}</title>
                  <path
                    d={link.path}
                    className="relation-message-link__line"
                    markerEnd={`url(#${markerPrefix}-message-${link.latest.type})`}
                    vectorEffect="non-scaling-stroke"
                  />
                </g>
              ))}
            </svg>
          ) : null}

          {graph.positionedEdges.map((edge) => (
            <span
              key={`label-${edge.id}`}
              className={`relation-edge-label relation-edge-label--${edge.type}`}
              style={{
                left: `${edge.labelX}%`,
                top: `${edge.labelY}%`,
              }}
              title={edge.detail || edge.topic}
            >
              <span>{t(RELATION_LABEL[edge.type][0], RELATION_LABEL[edge.type][1])}</span>
              {edge.topic ? (
                <em>
                  {truncate(edge.topic, 16)}
                  {edge.count > 1 ? ` ×${edge.count}` : ''}
                </em>
              ) : edge.count > 1 ? (
                <em>×{edge.count}</em>
              ) : null}
            </span>
          ))}

          {graph.messageLinks.map((link) => {
            const type = MESSAGE_LABEL[link.latest.type] ?? [
              link.latest.type,
              link.latest.type,
            ]
            return (
              <span
                key={`message-label-${link.id}`}
                className={`relation-message-badge relation-message-badge--${link.latest.type} ${
                  link.pending ? 'is-pending' : ''
                }`}
                style={{
                  left: `${link.labelX}%`,
                  top: `${link.labelY}%`,
                }}
                title={messageLinkTitle(link, t)}
                aria-label={t(
                  `${link.from} 到 ${link.to}：${type[0]} ${link.count} 条`,
                  `${link.from} to ${link.to}: ${link.count} ${type[1]}`,
                )}
                data-testid="relation-message-badge"
              >
                <MessageSquare size={10} aria-hidden="true" />
                <strong>{link.count}</strong>
                {link.pending ? (
                  <CircleHelp size={10} aria-hidden="true" className="is-pending" />
                ) : null}
              </span>
            )
          })}

          {graph.nodes.map((node) => {
            const run = node.run
            const state = run?.state ?? node.thread?.state ?? 'idle'
            const stateLabel = RUN_STATE_LABEL[state]
            const agent = agents.find((candidate) => candidate.id === node.thread?.agentId)
            const outgoing = graph.positionedEdges.filter((edge) => edge.from.code === node.code)
            const incoming = graph.positionedEdges.filter((edge) => edge.to.code === node.code)
            const messageStats = graph.messageStats.get(node.code)
            const active = run && ['running', 'queued', 'waiting', 'paused', 'blocked'].includes(run.state)
            return (
              <article
                key={node.key}
                className={`relation-node ${active ? 'is-live' : ''} ${
                  run?.state === 'failed' ? 'is-failed' : ''
                } ${run ? '' : 'is-idle'}`}
                style={{ left: `${node.x}%`, top: `${node.y}%` }}
                role={run && onOpenRun ? 'button' : undefined}
                tabIndex={run && onOpenRun ? 0 : undefined}
                aria-label={t(
                  `${node.code} ${node.name}，${stateLabel ? t(stateLabel[0], stateLabel[1]) : state}，${
                    outgoing.length
                  } 条出边，${incoming.length} 条入边${
                    messageStats
                      ? `，发送 ${messageStats.sent} 条消息，接收 ${messageStats.received} 条消息${
                          messageStats.pending
                            ? `，${messageStats.pending} 条提问待答复`
                            : ''
                        }`
                      : ''
                  }${run ? `。打开 ${run.id}` : ''}`,
                  `${node.code} ${node.nameEn}, ${stateLabel ? stateLabel[1] : state}, ${
                    outgoing.length
                  } outgoing and ${incoming.length} incoming relations${
                    messageStats
                      ? `, ${messageStats.sent} messages sent and ${messageStats.received} received${
                          messageStats.pending
                            ? `, ${messageStats.pending} pending questions`
                            : ''
                        }`
                      : ''
                  }${run ? `. Open ${run.id}` : ''}`,
                )}
                onClick={run && onOpenRun ? () => onOpenRun(run.id) : undefined}
                onKeyDown={
                  run && onOpenRun
                    ? (event) => {
                        if (event.key !== 'Enter' && event.key !== ' ') return
                        event.preventDefault()
                        onOpenRun(run.id)
                      }
                    : undefined
                }
              >
                <header className="relation-node__head">
                  <span className="relation-node__code mono">{node.code}</span>
                  <span className={`relation-node__state is-${state}`}>
                    {run?.state === 'failed' ? <AlertTriangle size={10} /> : <span aria-hidden="true" />}
                    {stateLabel ? t(stateLabel[0], stateLabel[1]) : state}
                  </span>
                </header>
                <strong className="relation-node__name">
                  {locale === 'zh' ? node.name : node.nameEn}
                </strong>
                <span className="relation-node__meta mono">
                  {agent
                    ? `${locale === 'zh' ? agent.name : agent.nameEn || agent.name}`
                    : node.thread?.harness ?? node.project?.allowedHarnesses[0] ?? '—'}
                  {run ? ` · ${run.id}` : ''}
                </span>
                {messageStats &&
                (messageStats.sent ||
                  messageStats.received ||
                  messageStats.broadcasts ||
                  messageStats.humanRequests ||
                  messageStats.pending) ? (
                  <div className="relation-node__messages">
                    {messageStats.sent ? (
                      <span
                        title={t(
                          `已发送 ${messageStats.sent} 条消息`,
                          `${messageStats.sent} messages sent`,
                        )}
                      >
                        <MessageSquare size={10} aria-hidden="true" />
                        {t(`发 ${messageStats.sent}`, `sent ${messageStats.sent}`)}
                      </span>
                    ) : null}
                    {messageStats.received ? (
                      <span
                        title={t(
                          `已接收 ${messageStats.received} 条消息`,
                          `${messageStats.received} messages received`,
                        )}
                      >
                        <Inbox size={10} aria-hidden="true" />
                        {t(`收 ${messageStats.received}`, `recv ${messageStats.received}`)}
                      </span>
                    ) : null}
                    {messageStats.broadcasts ? (
                      <span
                        title={t(
                          `广播 ${messageStats.broadcasts} 条`,
                          `${messageStats.broadcasts} broadcasts`,
                        )}
                      >
                        <Megaphone size={10} aria-hidden="true" />
                        {t(
                          `广播 ${messageStats.broadcasts}`,
                          `bcast ${messageStats.broadcasts}`,
                        )}
                      </span>
                    ) : null}
                    {messageStats.humanRequests ? (
                      <span
                        className="is-human"
                        title={t(
                          `请求人工处理 ${messageStats.humanRequests} 次`,
                          `${messageStats.humanRequests} requests for a human`,
                        )}
                      >
                        <CircleHelp size={10} aria-hidden="true" />
                        {t(
                          `人工 ${messageStats.humanRequests}`,
                          `human ${messageStats.humanRequests}`,
                        )}
                      </span>
                    ) : null}
                    {messageStats.pending ? (
                      <span
                        className="is-pending"
                        title={t(
                          `${messageStats.pending} 条提问待答复`,
                          `${messageStats.pending} questions waiting for a reply`,
                        )}
                      >
                        <CircleHelp size={10} aria-hidden="true" />
                        {t(
                          `待答 ${messageStats.pending}`,
                          `pending ${messageStats.pending}`,
                        )}
                      </span>
                    ) : null}
                  </div>
                ) : null}
                <footer className="relation-node__footer">
                  <span>
                    <ArrowRight size={11} aria-hidden="true" />
                    {outgoing.length}
                  </span>
                  <span>
                    <ArrowRight size={11} aria-hidden="true" className="is-inbound" />
                    {incoming.length}
                  </span>
                  {run ? <span className="relation-node__open">{t('运行', 'Run')}</span> : null}
                </footer>
              </article>
            )
          })}
        </div>
      )}

      {graph.messageTotal ? (
        <div className="relation-message-ledger">
          <div className="relation-message-ledger__head">
            <MessageSquare size={12} aria-hidden="true" />
            <span>{t('Agent 消息往来', 'Agent message links')}</span>
            <em>
              {t(
                `直连 ${graph.directedTotal} · 广播 ${graph.broadcastTotal}${
                  graph.humanRequestTotal ? ` · 人工 ${graph.humanRequestTotal}` : ''
                }${graph.pendingTotal ? ` · 待答 ${graph.pendingTotal}` : ''}`,
                `direct ${graph.directedTotal} · broadcast ${graph.broadcastTotal}${
                  graph.humanRequestTotal ? ` · human ${graph.humanRequestTotal}` : ''
                }${graph.pendingTotal ? ` · pending ${graph.pendingTotal}` : ''}`,
              )}
            </em>
          </div>
          {graph.messageLinks.length ? (
            <ul>
              {graph.messageLinks.map((link) => {
                const type = MESSAGE_LABEL[link.latest.type] ?? [
                  link.latest.type,
                  link.latest.type,
                ]
                return (
                  <li
                    key={`message-ledger-${link.id}`}
                    className={`relation-message-ledger__item relation-message-ledger__item--${link.latest.type} ${
                      link.pending ? 'is-pending' : ''
                    }`}
                    title={messageLinkTitle(link, t)}
                  >
                    <span className="relation-message-ledger__route">
                      <strong>{link.from}</strong>
                      <ArrowRight size={10} aria-hidden="true" />
                      <strong>{link.to}</strong>
                    </span>
                    <span className="relation-message-ledger__type">
                      {t(type[0], type[1])}
                    </span>
                    <span className="relation-message-ledger__count">×{link.count}</span>
                    <span className="relation-message-ledger__topic">
                      {messageHeadline(link.latest, 80)}
                    </span>
                    {link.pending ? (
                      <CircleHelp size={10} aria-hidden="true" className="is-pending" />
                    ) : null}
                  </li>
                )
              })}
            </ul>
          ) : (
            <p className="relation-message-ledger__empty">
              {t(
                '目前只有广播或请求人工的消息，没有仓库之间的定向消息。',
                'Only broadcasts or human requests so far; no directed agent-to-agent messages.',
              )}
            </p>
          )}
        </div>
      ) : null}

      <footer className="relation-graph__legend">
        {RELATION_ORDER.map((type) => (
          <span key={type} className={`relation-legend relation-legend--${type}`}>
            <span className="relation-legend__line" aria-hidden="true" />
            {t(RELATION_LABEL[type][0], RELATION_LABEL[type][1])}
          </span>
        ))}
        {graph.messageTotal ? (
          <span className="relation-legend relation-legend--message">
            <span className="relation-legend__line" aria-hidden="true" />
            {t('Agent 消息', 'Agent messages')}
          </span>
        ) : null}
        <span className="relation-graph__hint">
          {t(
            '关系来自分析回合输出；虚线为 Agent 消息往来，人工可补充或删除关系。',
            'Relationships come from analysis turns; dashed lines are agent messages. Humans can add or remove relations.',
          )}
        </span>
      </footer>
    </section>
  )
}
