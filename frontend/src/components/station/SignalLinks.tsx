import { useEffect, useState, type ReactNode } from 'react'
import { ArrowUpRight, ChevronDown, Download, FileCheck2, GitPullRequest, MessageCircleQuestion, Network, RefreshCw } from 'lucide-react'
import { artifactDownloadUrl, getCollaboration } from '../../api'
import { useLocale } from '../../LocaleContext'
import type { CockpitRun, CollaborationSnapshot, MissionMessage } from '../../types'
import { formatClock, formatTimestamp } from '../../utils'
import { deliveryNote, messageMediation, publicMessages, route } from '../warroom/conversation'
import { plainState } from '../warroom/plainLanguage'
import './signal-links.css'

interface SignalProps {
  run: CockpitRun
  onOpenMission: (missionId: string) => void
}

interface LinkProps {
  kind: 'question' | 'handoff' | 'dependency'
  source: string
  target: string
  title: string
  children: ReactNode
}

function LinkRecord({ kind, source, target, title, children }: LinkProps) {
  const { t: text } = useLocale()
  const labels = { question: text('提问', 'Question'), handoff: text('交接', 'Handoff'), dependency: text('前置', 'Prerequisite') }
  const Icon = { question: MessageCircleQuestion, handoff: FileCheck2, dependency: GitPullRequest }[kind]
  return <details className="signal-record" data-kind={kind}>
    <summary>
      <span className="signal-track"><strong>{source}</strong><i /><span><Icon size={14} />{labels[kind]}</span><i /><strong>{target}</strong><ChevronDown size={14} /></span>
      <span className="signal-title">{title}</span>
    </summary>
    <div className="signal-evidence">{children}</div>
  </details>
}

function original(message: MissionMessage) {
  return messageMediation(message)?.original || message.body
}

function Records({ run, snapshot }: { run: CockpitRun; snapshot: CollaborationSnapshot }) {
  const { t: text, locale } = useLocale()
  const threads = new Map(snapshot.threads.map(thread => [thread.id, thread]))
  const messages = publicMessages(snapshot)
  const steps = new Map(snapshot.steps.filter(step => step.planId === snapshot.plan?.id).map(step => [step.id, step]))
  const local = run.stepId && steps.get(run.stepId)
  const records: ReactNode[] = []
  const questionStates = {
    pending: text('待答复', 'Open'), resolved: text('已解决', 'Resolved'),
    escalated: text('已升级', 'Escalated'), superseded: text('已替代', 'Superseded'),
  }
  for (const question of messages) {
    if (!run.threadId || question.type !== 'question' || question.authorType !== 'agent' ||
      (question.threadId !== run.threadId && question.toThreadId !== run.threadId)) continue
    const { author, target } = route(question, threads, locale)
    const replies = messages.filter(message => message.type === 'answer' && message.parentId === question.id)
    records.push(<LinkRecord key={question.id} kind="question" source={author} target={target} title={question.topic || question.body}>
      <code>{question.id} · {formatTimestamp(question.createdAt, locale)}</code>
      <span>{questionStates[question.state]} · {question.requiresHuman ? text('需要人工处理', 'Human required') : text('仓库协作', 'Repository exchange')}</span>
      <p>{original(question)}</p>
      {replies.map(reply => <blockquote key={reply.id}><code>{reply.authorName} · {reply.id}</code><p>{original(reply)}</p></blockquote>)}
    </LinkRecord>)
  }
  for (const edge of snapshot.edges) {
    if (!edge.handoffArtifactId || (edge.fromThreadId !== run.threadId && edge.toThreadId !== run.threadId)) continue
    const note = messages.find(message => message.type === 'handoff' && message.artifactId === edge.handoffArtifactId &&
      message.threadId === edge.fromThreadId && message.toThreadId === edge.toThreadId)
    records.push(<LinkRecord key={edge.id} kind="handoff" source={edge.fromProjectCode} target={edge.toProjectCode} title={edge.handoffTitle || edge.handoffArtifactId}>
      <code>{edge.id} · {edge.handoffArtifactId}</code>
      {note && <p>{original(note)}</p>}
      <span>{note ? deliveryNote(note, snapshot.threads, locale) : text('未找到接收记录', 'Receipt unavailable')} · {text('交接不等于验收', 'Handoff is not sign-off')}</span>
      {edge.frozenAt && <time dateTime={edge.frozenAt}>{text('冻结时间', 'Frozen')} · {formatTimestamp(edge.frozenAt, locale)}</time>}
      <code>SHA-256 · {edge.handoffChecksum || text('未记录', 'Not recorded')}</code>
      <a href={artifactDownloadUrl(edge.handoffArtifactId)} download><Download size={14} />{text('下载交接文件', 'Download handoff')}</a>
    </LinkRecord>)
  }
  if (local && local.runId === run.id && local.projectId === run.projectId) {
    for (const downstream of steps.values()) {
      for (const upstreamId of downstream.dependsOn) {
        const upstream = steps.get(upstreamId)
        if (!upstream || (upstreamId !== local.id && downstream.id !== local.id)) continue
        records.push(<LinkRecord key={`${upstream.id}:${downstream.id}`} kind="dependency" source={upstream.projectCode} target={downstream.projectCode} title={`${upstream.title} → ${downstream.title}`}>
          <code>{snapshot.plan?.id} · v{snapshot.plan?.version}</code>
          {[upstream, downstream].map(step => <div key={step.id}><code>{step.id} · {plainState(step.state, locale)}</code><p>{step.title}</p></div>)}
          <span>{text('依据：下游步骤声明的前置条件，不代表正在等待。', 'Declared step dependency, not a live wait.')}</span>
        </LinkRecord>)
      }
    }
  }
  return <>
    <small>{text('线程和当前计划的记录，不归因于单次尝试。', 'Thread and current plan records, not attributed to one attempt.')}</small>
    {records.length ? <div className="signal-records">{records}</div> : <p>{text('当前快照中未找到相关链路。', 'No matching links in this snapshot.')}</p>}
    {snapshot.hasEarlierMessages && <small>{text('仅含最近消息和未决问题。', 'Recent messages and open questions only.')}</small>}
  </>
}

function Trace({ run, onOpenMission }: SignalProps) {
  const { t: text } = useLocale()
  const [request, setRequest] = useState(0)
  const [result, setResult] = useState<{ snapshot: CollaborationSnapshot; at: Date } | 'failed' | 'expired'>()
  useEffect(() => {
    let canceled = false
    let expiry: number | undefined
    const timer = window.setTimeout(async () => {
      try {
        const snapshot = await getCollaboration(run.missionId)
        if (canceled) return
        const turn = snapshot.turns.find(candidate => candidate.id === run.id)
        if (snapshot.mission.id !== run.missionId || turn?.attempt !== run.attempt || turn.projectId !== run.projectId ||
          turn.threadId !== run.threadId || turn.stepId !== run.stepId || turn.state !== run.state) return setResult('expired')
        setResult({ snapshot, at: new Date() })
        expiry = window.setTimeout(() => setResult('expired'), 30_000)
      } catch {
        if (!canceled) setResult('failed')
      }
    }, 150)
    return () => { canceled = true; window.clearTimeout(timer); window.clearTimeout(expiry) }
  }, [run.missionId, run.id, run.attempt, run.projectId, run.threadId, run.stepId, run.state, request])
  return <div className="signal-trace">
    {!result ? <p role="status">{text('核对链路中…', 'Checking links…')}</p>
      : result === 'expired' ? <p role="status">{text('记录已过期或无法核对本次尝试。', 'Snapshot expired or attempt cannot be verified.')}</p>
      : result === 'failed' ? <p role="status">{text('链路同步失败。', 'Could not load links.')}</p>
      : <Records snapshot={result.snapshot} run={run} />}
    <footer>
      <button disabled={!result} onClick={() => { setResult(undefined); setRequest(previous => previous + 1) }}><RefreshCw size={13} />{text('刷新', 'Refresh')} {typeof result === 'object' && formatClock(result.at)}</button>
      <button onClick={() => onOpenMission(run.missionId)}>{text('进入任务', 'Open task')}<ArrowUpRight size={14} /></button>
    </footer>
  </div>
}

export function SignalLinks(props: SignalProps) {
  const { run } = props
  const { t: text } = useLocale()
  const [expanded, setExpanded] = useState(false)
  if (!run.threadId && !run.stepId) return null
  return <section className="signal-links">
    <button aria-expanded={expanded} onClick={() => setExpanded(previous => !previous)}>
      <Network size={16} />{text('协作链路', 'Collaboration links')}<code>{run.projectCode}</code><ChevronDown size={15} />
    </button>
    {expanded && <Trace key={`${run.missionId}:${run.id}:${run.attempt}:${run.state}:${run.threadId}:${run.stepId}`} {...props} />}
  </section>
}
