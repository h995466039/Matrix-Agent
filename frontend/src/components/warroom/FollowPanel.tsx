import { useEffect, useState } from 'react'
import { ArrowUpRight, LoaderCircle, Radio, Square, Route } from 'lucide-react'
import { getRun } from '../../api'
import { useLocale } from '../../LocaleContext'
import { matchesRun, type RunTarget } from '../../state/workspace'
import type { MissionMessage, Run } from '../../types'
import { formatClock, formatTimestamp } from '../../utils'
import { followKey, nextFollowAttempt, sameFollowAttempt, type FollowRun, type FollowTarget } from './followModel'
import { messageContext } from './conversation'
import { plainState } from './plainLanguage'
import { RunFinalizationBadge } from './RunFinalizationStatus'

interface Props {
  missionId: string
  target: FollowTarget
  runs: Run[]
  messages: MissionMessage[]
  stale: boolean
  onStop: () => void
  onSwitch: (run: FollowRun) => void
  onOpen: (target: FollowTarget) => void
}

function publicReply(messages: MissionMessage[], target: FollowTarget, allow: boolean) {
  if (!allow) return undefined
  return messages.filter(message =>
    messageContext(message).runId === target.runId &&
    message.body?.trim() && ['agent', 'coordinator', 'human'].includes(message.authorType),
  ).at(-1)
}

export function FollowPanel({ missionId, target, runs, messages, stale, onStop, onSwitch, onOpen }: Props) {
  const { t: translate, locale } = useLocale()
  const key = followKey(target)
  const live = runs.find(run => sameFollowAttempt(target, run))
  const newer = nextFollowAttempt(target, runs)
  const [detail, setDetail] = useState<{ key: string; run?: Run; failed?: boolean }>({ key })
  const run = live ?? (detail.key === key ? detail.run : undefined)
  const failed = detail.key === key && detail.failed
  useEffect(() => {
    let cancelled = false
    const expected: RunTarget = { id: target.runId, missionId, projectId: target.projectId, attempt: target.attempt }
    void getRun(target.runId).then(fresh => {
      if (cancelled) return
      if (!matchesRun(expected, fresh)) {
        // A newer attempt replaced this one on the run record. Keep the last
        // verified detail for this attempt and rely on the explicit switch prompt.
        setDetail(current => current.key === key && current.run ? current : { key, failed: true })
        return
      }
      setDetail({ key, run: fresh })
    }).catch(() => {
      if (!cancelled) setDetail(current => current.key === key && current.run ? current : { key, failed: true })
    })
    return () => { cancelled = true }
  }, [key, missionId, target.projectId, target.runId, target.attempt, live?.state, live?.finalization?.completedAt, live?.lastOutputAt])
  const reply = publicReply(messages, target, !newer)
  const status = run ? plainState(run.state, locale) : translate('等待核对', 'Checking')
  const frozenAt = run?.lastOutputAt ?? run?.startedAt
  return <section className="follow-panel" aria-label={translate(`正在跟随 ${target.projectCode} 第 ${target.attempt} 次`, `Following ${target.projectCode} attempt ${target.attempt}`)}
    data-project={target.projectCode} data-attempt={target.attempt} data-state={run?.state ?? 'unknown'}>
    <header className="follow-panel__head">
      <div className="follow-panel__kicker"><Radio size={15} /><span>{translate('正在跟随', 'Following')} {target.projectCode} · {translate(`第 ${target.attempt} 次`, `Attempt ${target.attempt}`)}</span></div>
      <button type="button" className="desk-outlined follow-panel__stop" onClick={onStop}><Square size={12} />{translate('停止跟随', 'Stop following')}</button>
    </header>
    <p className="follow-panel__hint">{translate('跟随只固定这个尝试，不启动新回合，也不发送执行命令。', 'Following only pins this attempt; it never starts or commands a turn.')}</p>
    {newer && <div className="follow-panel__newer" role="status">
      <span>{translate(`已开始第 ${newer.attempt ?? 1} 次`, `Attempt ${newer.attempt ?? 1} started`)}</span>
      <button type="button" className="desk-outlined" onClick={() => onSwitch(newer)}>{translate('切换查看', 'Switch view')}</button>
    </div>}
    {stale && <p className="follow-panel__stale" role="status">{translate('连接中断，已冻结跟随内容。', 'Disconnected; following content is frozen.')}
      {frozenAt ? ` · ${translate('上次确认于', 'Last confirmed')} ${formatClock(new Date(frozenAt))}` : ''}</p>}
    {!run && !failed && <p role="status"><LoaderCircle size={14} className="spin" /> {translate('正在读取本次尝试…', 'Reading this attempt…')}</p>}
    {failed && !run && <p role="alert">{translate('未找到本次尝试。可回到项目现场重新选择。', 'This attempt could not be verified. Choose it again from the project scene.')}</p>}
    {run && <>
      <dl className="follow-panel__facts">
        <dt>{translate('状态', 'State')}</dt><dd><strong>{status}</strong></dd>
        <dt>{translate('执行者', 'Executor')}</dt><dd>{run.agentName || run.harness} · {target.projectCode}</dd>
        <dt>{translate('回合', 'Turn')}</dt><dd><code>{target.runId} / {target.attempt}</code></dd>
        {run.startedAt && <><dt>{translate('开始', 'Started')}</dt><dd><time dateTime={run.startedAt}>{formatTimestamp(run.startedAt, locale)}</time></dd></>}
        {run.model && <><dt>{translate('本次配置', 'Run config')}</dt><dd><code>{run.harness} · {run.model}</code></dd></>}
      </dl>
      {run.finalization && run.finalization.state !== 'completed' && <RunFinalizationBadge run={run} />}
      <section className="follow-panel__reply" aria-label={translate('最近公开回复', 'Latest public reply')}>
        <h3><Route size={14} />{translate('本次公开进展', 'Public progress for this attempt')}</h3>
        {reply ? <><p>{reply.body}</p><time dateTime={reply.createdAt}>{formatTimestamp(reply.createdAt, locale)}</time></>
          : run.result?.summary?.trim() ? <p>{run.result.summary}</p>
          : <p>{run.state === 'running' || run.state === 'queued' ? translate('回合已启动，尚无公开回复。', 'The turn started and has no public reply yet.')
            : run.state === 'failed' ? translate('本次尝试失败，尚未保存公开回复。', 'This attempt failed before saving a public reply.')
            : translate('本次尝试已结束，尚无公开回复。', 'This attempt ended without a public reply.')}</p>}
      </section>
      <button type="button" className="desk-link follow-panel__open" onClick={() => onOpen(target)}>
        {translate('查看本次详情与产物', 'Open details and artifacts')}<ArrowUpRight size={14} />
      </button>
    </>}
  </section>
}
