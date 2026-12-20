import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, History, LockKeyhole, RotateCcw, X } from 'lucide-react'
import { getMissionReplay } from '../../api'
import { useLocale } from '../../LocaleContext'
import type { ConversationEntry, Locale, MessageType, MissionReplay, MissionStatus } from '../../types'
import { formatTimestamp, getMissionStatusLabel } from '../../utils'
import { plainMessageType, plainState } from './plainLanguage'
import { caseEventName, replayTicks, validReplay } from './replayModel'
import './mission-replay.css'

type Props = { missionId: string; start: number; updates: number; onExit: () => void }

function label(item: ConversationEntry, locale: Locale) {
  const names: Record<ConversationEntry['kind'], [string, string]> = {
    goal: ['目标', 'Goal'], mission: ['任务阶段', 'Phase'], message: ['消息', 'Message'], run: ['回合', 'Turn'],
    delivery: ['交付', 'Delivery'], artifact: ['产物', 'Artifact'], step: ['计划步骤', 'Step'], approval: ['审批', 'Approval'],
    output: ['公开回复', 'Response'], finalization: ['结果归档', 'Finalization'],
  }
  const chinese = locale === 'zh'
  if (item.kind === 'message' && item.state) {
    if (item.state === 'report') return chinese ? '协调员汇报' : 'Coordinator report'
    return caseEventName(item.state, locale) ?? plainMessageType(item.state as MessageType, locale)
  }
  if (item.kind === 'delivery') {
    if (item.state === 'accepted') return chinese ? '用户签收' : 'Signed off'
    if (item.state === 'rework') return chinese ? '退回返工' : 'Rework requested'
  }
  const name = names[item.kind][chinese ? 0 : 1]
  return item.state && ['mission', 'run', 'step'].includes(item.kind) ? `${name} · ${plainState(item.state, locale)}` : name
}

export function MissionReplayPanel({ missionId, start, updates, onExit }: Props) {
  const { t: translate, locale } = useLocale()
  const [stack, setStack] = useState([start])
  const [snapshot, setSnapshot] = useState<MissionReplay>()
  const [retry, setRetry] = useState(0)
  const [failed, setFailed] = useState(false)
  const [previewSeq, setPreviewSeq] = useState<number>()
  const exit = useRef<HTMLButtonElement>(null)
  const at = stack[stack.length - 1]!
  const data = snapshot?.at === at && snapshot.missionId === missionId ? snapshot : undefined
  const ticks = useMemo(() => replayTicks(data, at), [data, at])
  const preview = previewSeq !== undefined ? ticks.find(tick => tick.seq === previewSeq) : undefined
  const tickIndex = previewSeq !== undefined ? ticks.findIndex(tick => tick.seq === previewSeq) : ticks.findIndex(tick => tick.seq === at)
  useEffect(() => { exit.current?.focus() }, [])
  useEffect(() => { setPreviewSeq(undefined) }, [at, missionId])
  useEffect(() => {
    const controller = new AbortController()
    void getMissionReplay(missionId, at, controller.signal).then(result => {
      if (controller.signal.aborted) return
      if (!validReplay(result, missionId, at)) throw new Error('Inconsistent historical snapshot')
      setSnapshot(result)
    }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [missionId, at, retry])
  const jump = (seq: number) => {
    if (seq >= at) return
    setFailed(false)
    setPreviewSeq(undefined)
    setStack(previous => [...previous, seq])
  }
  const commitPreview = () => {
    if (previewSeq !== undefined && previewSeq < at) jump(previewSeq)
  }
  const previewIndex = tickIndex >= 0 ? tickIndex : Math.max(0, ticks.length - 1)
  const record = (item: ConversationEntry) => <button key={item.seq} className="replay-source" disabled={item.seq === at}
    onClick={() => jump(item.seq)}>
    <span>#{item.seq} · {label(item, locale)} {item.projectCode}{item.toProjectCode && ` → ${item.toProjectCode}`}</span>
    {item.runId && <small>{item.runId}{item.attempt ? ` / ${item.attempt}` : ''}</small>}
    {item.topic && <small>{item.topic}</small>}
    {item.body && <p>{item.kind === 'mission' ? getMissionStatusLabel(item.body as MissionStatus, locale) || item.body : item.body}</p>}
  </button>
  const tick = preview ?? ticks[previewIndex]
  return <section className="mission-journal replay-panel" aria-label={translate('历史回放', 'History replay')}
    onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); onExit() } }}>
    <header className="journal-head">
      <div className="replay-toolbar">
        <History size={20} /><strong>{translate('历史回放', 'History replay')} · #{preview?.seq ?? at}</strong>
        <span><LockKeyhole size={14} />{translate('历史 · 只读', 'History · Read only')}</span>
        <button type="button" className="desk-link" onClick={onExit}><RotateCcw size={14} />{translate('回到现在', 'Back to now')}</button>
        <button ref={exit} type="button" className="desk-link" onClick={onExit}><X size={16} />{translate('退出回放', 'Exit replay')}</button>
      </div>
      <div className="replay-toolbar">
        <button type="button" disabled={!data?.previous} onClick={() => data?.previous && jump(data.previous)}><ChevronLeft size={16} />{translate('上一条', 'Previous')}</button>
        <button type="button" disabled={stack.length <= 1} onClick={() => { setFailed(false); setStack(path => path.slice(0, -1)) }}>{translate('前进', 'Forward')}<ChevronRight size={16} /></button>
        {data && <time dateTime={data.anchor.createdAt}>{formatTimestamp(data.anchor.createdAt, locale)}</time>}
        {updates > 0 && <span>{translate(`现场新增 ${updates} 条`, `${updates} new live records`)}</span>}
      </div>
      {!!ticks.length && <div className="replay-strip">
        <label>
          <span className="sr-only">{translate('记录带：拖动只预览，松手或按回车才请求历史视图', 'Record strip: dragging previews locally; release or press Enter to load')}</span>
          <input type="range" min={0} max={Math.max(0, ticks.length - 1)} step={1} value={previewIndex}
            aria-label={translate('记录带刻度', 'Record strip')} aria-valuetext={tick ? `#${tick.seq} · ${label(tick, locale)}${tick.projectCode ? ` · ${tick.projectCode}` : ''}` : undefined}
            onChange={event => { const next = ticks[event.currentTarget.valueAsNumber]; if (next) setPreviewSeq(next.seq) }}
            onPointerUp={commitPreview}
            onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); commitPreview() } }} />
        </label>
        <div className="replay-strip__readout" role="status">
          {tick ? <>
            <strong>#{tick.seq}</strong>
            <span>{label(tick, locale)}{tick.projectCode ? ` · ${tick.projectCode}` : ''}</span>
            <time dateTime={tick.createdAt}>{formatTimestamp(tick.createdAt, locale)}</time>
          </> : <span>{translate('正在核对覆盖区间…', 'Checking covered range…')}</span>}
          {previewSeq !== undefined && previewSeq < at && <button type="button" className="desk-outlined" onClick={commitPreview}>{translate('回放至此', 'Replay to here')}</button>}
        </div>
      </div>}
      {data && <div className="replay-coverage"><span>{translate('已加载覆盖', 'Loaded coverage')} #{ticks[0]?.seq ?? at} – #{ticks.at(-1)?.seq ?? at}</span>
        <small>{translate('拖动刻度只预览；松手或回车才切换历史视图。', 'Dragging previews; release or Enter loads that history view.')}</small></div>}
    </header>
    <div className="journal-scroll desk-scroll" key={at}>
      {failed ? <div role="alert">{translate('未能核对这条历史记录。', 'Could not verify this record.')}
        <button className="desk-link" onClick={() => { setFailed(false); setRetry(count => count + 1) }}>{translate('重试', 'Retry')}</button>
      </div> : !data ? <p role="status">{translate('正在读取历史记录…', 'Reading history…')}</p> : <>
        {(data.coverage === 'partial' || data.limited) && <p className="journal-notice">{translate('仅展示能核实的部分历史；较早的项目或往来可能未收录。', 'Partial history. Older projects or exchanges may be missing.')}</p>}
        <div className="replay-anchor">{record(data.anchor)}</div>
        <h2>{translate('当时的任务', 'Mission at this point')}</h2>
        {data.goal && record(data.goal)}
        {data.phase ? record(data.phase) : <p>{translate('尚无任务阶段记录', 'No phase recorded yet')}</p>}
        {data.report && record(data.report)}
        <h2>{translate('各项目最后记录的回合', 'Last recorded turn per project')}</h2>
        {data.projects.length ? <div className="replay-turns">{data.projects.map(record)}</div> : <p>{translate('尚无项目回合记录', 'No recorded turns')}</p>}
        <h2>{translate('当时已知的协作往来', 'Known exchanges at this point')}</h2>
        {data.relations.map(relation => <article className="replay-relation" key={relation.id}>
          {relation.records.map(record)}
        </article>)}
        {!data.relations.length && <p>{translate('尚无有据可查的跨项目往来', 'No recorded exchanges')}</p>}
        <h2>{translate('最近的人工交付决定', 'Last human delivery decision')}</h2>
        {data.delivery ? record(data.delivery) : <p>{translate('尚无签收或退回记录', 'No recorded sign-off or rework request')}</p>}
        {data.timeline.length > 0 && <><h2>{translate('跳至较早记录', 'Jump to an earlier record')}</h2>
          <nav className="replay-timeline">{data.timeline.map(record)}</nav></>}
      </>}
    </div>
  </section>
}
