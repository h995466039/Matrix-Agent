import { Activity, ArrowUpRight, ChevronDown } from 'lucide-react'
import { useState } from 'react'
import { useLocale } from '../../LocaleContext'
import type { Mission, ThreadHealth } from '../../types'
import { formatElapsed } from '../../utils'
import '../../styles/operations.css'

export function OperationsWatch({ rows, missions, onOpen }: {
  rows: ThreadHealth[]; missions: Mission[]; onOpen: (id: string) => void
}) {
  const { t } = useLocale()
  const [all, setAll] = useState(false)
  const [expanded, setExpanded] = useState(false)
  if (!rows.length) return null
  const byId = new Map(missions.map(m => [m.id, m]))
  const issues = rows.filter(row => row.signals.length)
  const visible = (all ? rows : issues).toSorted((a, b) => b.signals.length - a.signals.length || b.used / b.limit - a.used / a.limit)
  const signals = (row: ThreadHealth) => {
    const labels = {
      quiet: t(`${Math.floor(row.idleSeconds / 60)} 分钟无输出`, `${Math.floor(row.idleSeconds / 60)}m silent`),
      queue: t(`排队 ${Math.floor(row.queueSeconds / 60)} 分钟`, `Queued ${Math.floor(row.queueSeconds / 60)}m`),
      question: t(`等待答复 ${Math.floor(row.waitingSeconds / 60)} 分钟`, `Question open ${Math.floor(row.waitingSeconds / 60)}m`),
      repeat: t(`同一话题已问 ${row.repeatedQuestions} 次`, `Asked ${row.repeatedQuestions} times`),
      budget: row.used >= row.limit ? t('回合已用尽', 'No turns left') : t('回合即将用尽', 'Few turns left'),
    }
    return row.signals.map(key => labels[key]).join(' · ')
  }
  return <section className="ops-watch" aria-label={t('线程健康', 'Thread health')}>
    <header><Activity size={16} /><strong>{t('线程健康', 'Thread health')}</strong>
      <small data-warn={issues.length > 0}>{issues.length ? t(`${issues.length} 条提醒`, `${issues.length} alerts`) : t('暂无线程超限', 'Within thresholds')}</small>
      <button className="desk-link" aria-expanded={all} onClick={() => { setAll(!all); setExpanded(false) }}>
        {all ? t('只看异常', 'Alerts only') : t('全部预算', 'All budgets')}<ChevronDown size={14} /></button>
    </header>
    {visible.slice(0, expanded ? undefined : 4).map(row => {
      const m = byId.get(row.missionId)
      if (!m) return null
      return <button key={`${row.missionId}:${row.projectCode}`} className="ops-row" onClick={() => onOpen(row.missionId)}>
        <span className="line-title"><strong>{row.projectCode} · {t(m.name, m.nameEn || m.name)}</strong>
          <small data-warn={!!row.signals.length}>{signals(row) || t('正常', 'Normal')}</small></span>
        <span className="ops-usage"><span>{t('回合', 'Turns')} {row.used}/{row.limit}</span>
          <meter min={0} max={Math.max(1, row.limit)} value={row.used} aria-label={t('已用回合', 'Used turns')} /></span>
        <time title={t('累计回合耗时，并行时间分别计入', 'Cumulative turn duration, including overlapping turns')}>{formatElapsed(row.elapsedSeconds)}</time>
        <ArrowUpRight size={14} />
      </button>
    })}
    {visible.length > 4 && <button className="desk-link" onClick={() => setExpanded(!expanded)}>{expanded ? t('收起', 'Collapse') : t(`查看全部 ${visible.length} 条`, `Show all ${visible.length}`)}</button>}
  </section>
}
