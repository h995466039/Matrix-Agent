import { useLocale } from '../../LocaleContext'
import type { BriefContent } from '../../types'
import { cleanList } from './model'

export function BriefProjection({ value }: { value: BriefContent }) {
  const { t: translate } = useLocale()
  const layers = [
    { key: 'goal', label: translate('目标字数', 'Goal chars'), count: Array.from(value.goal.trim()).length },
    { key: 'constraints', label: translate('约束', 'Constraints'), count: cleanList(value.constraints).length },
    { key: 'exclusions', label: translate('排除项', 'Exclusions'), count: cleanList(value.exclusions).length },
    { key: 'acceptance', label: translate('验收条件', 'Criteria'), count: cleanList(value.acceptance).length },
    { key: 'openQuestions', label: translate('待决问题', 'Questions'), count: cleanList(value.openQuestions).length },
  ]
  return <div className="bp-sheet" role="group" aria-label={translate('需求分层', 'Brief layers')}>
    <svg aria-hidden="true" viewBox="0 0 130 200" preserveAspectRatio="none">
      <path className="bp-guide" d="M8 20V180M54 2V198M100 20V180" strokeDasharray="2 4" />
      {layers.map(({ key, count }, index) => <g key={key} transform={`translate(54 ${20 + index * 40})`}>
        <g data-layer={key} data-filled={count > 0}>
          <path className="bp-slab" d="M-46 -2L-5 -18H5L46 -2V2L5 18H-5L-46 2Z" />
          <path d="M-46 5L-5 19H5L46 5M-30 0L0 -12L30 0L0 12ZM-8 0H8M0 -4V4" strokeOpacity=".55" />
          <path d="M46 0H69" strokeDasharray="2 3" /><circle cx="70" r="2" fill="currentColor" />
        </g>
      </g>)}
    </svg>
    <ol>{layers.map(({ key, label, count }) => <li key={key} data-layer={key} data-filled={count > 0}>
      {label}<code>{count}</code>
    </li>)}</ol>
  </div>
}
