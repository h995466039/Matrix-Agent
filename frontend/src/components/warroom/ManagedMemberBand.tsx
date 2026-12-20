import { useMemo, useState } from 'react'
import { Search, Users } from 'lucide-react'
import { useLocale } from '../../LocaleContext'
import type { MissionStep, Run } from '../../types'
import { memberBand, memberStatus } from './followModel'

interface Props {
  codes: string[]
  runs: Run[]
  steps: MissionStep[]
  takeovers: Array<{ projectCode: string; active?: unknown }>
  selectedCode?: string
  onSelect: (code: string) => void
}

export function ManagedMemberBand({ codes, runs, steps, takeovers, selectedCode, onSelect }: Props) {
  const { t: translate, locale } = useLocale()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const { visible, hidden } = memberBand(codes, 5)
  const normalized = useMemo(() => {
    const all = [...visible, ...hidden]
    const term = query.trim().toLowerCase()
    return open ? all.filter(code => !term || code.toLowerCase().includes(term)) : []
  }, [open, query, visible, hidden])
  if (!visible.length) return null

  const renderMember = (code: string) => {
    const projectRuns = runs.filter(run => run.projectCode.toUpperCase() === code)
      .toSorted((left, right) => right.startedAt.localeCompare(left.startedAt))
    const turn = projectRuns.find(run => run.state === 'running') ?? projectRuns.find(run => run.state === 'queued') ?? projectRuns[0]
    const projectSteps = steps.filter(step => step.projectCode.toUpperCase() === code)
    const status = memberStatus({
      locale,
      takeover: takeovers.some(item => item.projectCode.toUpperCase() === code && !!item.active),
      turn,
      stepCount: projectSteps.length,
      acceptedSteps: projectSteps.filter(step => step.acceptanceState === 'accepted').length,
    })
    return <button key={code} type="button" className="pm-member-band__item" data-state={status.tone}
      aria-pressed={selectedCode?.toUpperCase() === code} aria-label={translate(`${code}，${status.label}，查看项目详情`, `${code}, ${status.label}, open project details`)}
      onClick={() => onSelect(code)}>
      <i aria-hidden="true" /><strong>{code}</strong><span>{status.label}</span>
    </button>
  }

  return <div className="pm-member-band" role="group" aria-label={translate('成员带', 'Member band')}>
    <Users size={15} aria-hidden="true" />
    <div className="pm-member-band__items">{visible.map(renderMember)}</div>
    {!!hidden.length && <div className="pm-member-band__overflow">
      <button type="button" className="pm-member-band__more-toggle" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        +{hidden.length} {translate('更多成员', 'more')}
      </button>
      {open && <div className="pm-member-band__more" role="dialog" aria-label={translate('全部成员', 'All members')}
        onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setOpen(false) } }}>
        <label><Search size={14} aria-hidden="true" /><input value={query} onChange={event => setQuery(event.target.value)}
          placeholder={translate('搜索成员项目…', 'Search members…')} aria-label={translate('搜索成员项目', 'Search member projects')} /></label>
        <div className="pm-member-band__list">{normalized.map(renderMember)}{!normalized.length && <p>{translate('没有匹配的项目。', 'No matching projects.')}</p>}</div>
      </div>}
    </div>}
  </div>
}
