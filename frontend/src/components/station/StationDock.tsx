import { Boxes, Inbox, LayoutDashboard, PackageCheck, UsersRound } from 'lucide-react'
import { useLocale } from '../../LocaleContext'
import type { StationPage } from '../../state/stationRoute'

export interface StationNavigation {
  page: StationPage
  pendingDecisionsCount: number
  onHome: () => void
  onOpenDecisions: () => void
  onBlueprint: () => void
  onTeam: () => void
  onDeliveries: () => void
}

export function StationDock(props: StationNavigation & { rail?: boolean }) {
  const { t: text } = useLocale()
  const items = [
    { key: 'now', name: props.rail ? text('工作台', 'Workspace') : text('总览', 'Now'), icon: LayoutDashboard, open: props.onHome },
    { key: 'inbox', name: text('待处理', 'Inbox'), icon: Inbox, open: props.onOpenDecisions },
    { key: 'blueprint', name: props.rail ? text('任务蓝图', 'Blueprints') : text('蓝图', 'Plan'), icon: Boxes, open: props.onBlueprint },
    { key: 'team', name: props.rail ? text('Agent 团队', 'Agent team') : text('团队', 'Team'), icon: UsersRound, open: props.onTeam },
    { key: 'deliveries', name: props.rail ? text('交付中心', 'Deliveries') : text('交付', 'Deliver'), icon: PackageCheck, open: props.onDeliveries },
  ]
  return <nav className={props.rail ? 'rail-links station-nav' : 'station-dock'} aria-label={text('指挥台导航', 'Station navigation')}>
    {items.map(({ key, name, icon: Icon, open }) => <button key={key} aria-current={props.page === key ? 'page' : undefined} onClick={open}>
      <Icon size={18} />{name}
      {key === 'inbox' && (props.rail || props.pendingDecisionsCount > 0) && <span className={props.pendingDecisionsCount ? 'has-items' : ''}>{props.pendingDecisionsCount}</span>}
    </button>)}
  </nav>
}
