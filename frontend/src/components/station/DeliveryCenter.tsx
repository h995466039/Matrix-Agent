import { ArrowLeft, ArrowUpRight, ChevronRight, PackageCheck, PackageOpen, RotateCcw } from 'lucide-react'
import { useLocale } from '../../LocaleContext'
import type { StationRoute } from '../../state/stationRoute'
import type { CockpitRun, CollaborationSnapshot, Mission } from '../../types'
import { formatTimestamp } from '../../utils'
import { DeliveryReview, type ExecuteAction } from '../warroom/MissionProgress'
import { DeliveryTrace } from './DeliveryTrace'
import './station-optics.css'

interface DeliveryCenterProps {
  missions: Mission[]
  route: StationRoute
  snapshot: CollaborationSnapshot | null
  execute: ExecuteAction
  busy: boolean
  onOpenMission: (id: string) => void
  onNavigate: (route: StationRoute) => void
  onOpenRun: (run: Pick<CockpitRun, 'id' | 'attempt' | 'missionId' | 'projectId' | 'projectCode'>) => void
}

export function DeliveryCenter({ missions, route, snapshot, execute, busy, onOpenMission, onNavigate, onOpenRun }: DeliveryCenterProps) {
  const { t: text, locale } = useLocale()
  const groups = [
    { state: 'pending', title: text('待签收', 'Pending'), icon: PackageOpen },
    { state: 'reworking', title: text('返工中', 'Reworking'), icon: RotateCcw },
    { state: 'accepted', title: text('已签收', 'Accepted'), icon: PackageCheck },
  ]
  const deliveries = missions.filter(mission => mission.deliveryState && (!route.space || mission.spaceId === route.space))
  const current = missions.find(mission => mission.id === route.mission)
  const evidence = snapshot?.deliveryEvidence
  const mismatch = route.deliveryRevision && snapshot && (snapshot.steps.length > 0 || !snapshot.delivery) && route.deliveryRevision !== evidence?.revision
  const select = (mission: string) => onNavigate({ page: 'deliveries', space: route.space, mission })
  return <div className="desk-scroll station-scroll optic-station"><section className="station-page desk-enter">
    <header className="station-title"><div><small>03 / HANDOFF</small><h1>{text('交付中心', 'Deliveries')}</h1></div>
      {current && <button className="desk-outlined delivery-back" onClick={() => onNavigate({ page: 'deliveries', space: route.space })}>
        <ArrowLeft size={16} />{text('交付列表', 'Delivery list')}</button>}
      {route.space && <button className="desk-outlined" onClick={() => onNavigate({ page: 'deliveries' })}>{text('查看全部空间', 'All spaces')}</button>}
    </header>
    <div className="station-layout delivery-layout" data-detail={!!current}>
      <div className="station-picker" role="group" aria-label={text('交付列表', 'Delivery list')}>{groups.map(group => {
        const items = deliveries.filter(mission => mission.deliveryState === group.state)
        const Icon = group.icon
        return <section key={group.state} data-status={group.state}><h2>{group.title} · {items.length}</h2>
          {items.map(mission => <button key={mission.id} aria-pressed={mission.id === route.mission} onClick={() => select(mission.id)}>
            <Icon size={18} /><span className="line-title"><strong>{text(mission.name, mission.nameEn || mission.name)}</strong>
              <small>{mission.code} · {formatTimestamp(mission.updated, locale)}</small></span><ChevronRight size={14} />
          </button>)}
        </section>
      })}</div>
      <div className="station-detail" key={current?.id}>
        {current ? <>
          <header className="station-sub"><h2>{text(current.name, current.nameEn || current.name)}</h2>
            <button className="desk-link" onClick={() => onOpenMission(current.id)}>{text('查看任务', 'Open task')}<ArrowUpRight size={15} /></button></header>
          {mismatch ? <div className="station-blank" role="alert">
            <h2>{text('链接中的证据修订已失效', 'This evidence revision is no longer available')}</h2>
            <code>{route.deliveryRevision}</code>
            <p>{text('请重新核对当前交付后再作决定。', 'Review the latest delivery before making a decision.')}</p>
            <button className="desk-outlined" onClick={() => select(current.id)}>{text('查看当前交付', 'Review current delivery')}</button>
          </div> : snapshot?.delivery && snapshot.steps.length > 0 ? <>
            <DeliveryReview key={`${current.id}:${snapshot.delivery.state}`} snapshot={snapshot}
              busy={busy} execute={execute} onPlan={() => onOpenMission(current.id)} />
            {evidence && <DeliveryTrace key={evidence.revision} route={route} snapshot={snapshot} evidence={evidence}
              onNavigate={onNavigate} onOpenRun={onOpenRun} />}
          </>
            : <p role="status">{!snapshot || snapshot.delivery ? text('正在核对交付证据…', 'Loading evidence…') : text('本任务没有可签收的交付。', 'No delivery available for this task.')}</p>}
        </> : <div className="station-blank"><PackageOpen size={32} /><h2>{deliveries.length ? text('选择交付，核对证据', 'Select a delivery to review') : text('当前范围暂无交付', 'No deliveries in this scope')}</h2>
          <p>{text('签收只记录决定，不合并或推送分支。', 'Sign-off records a decision. It never merges or pushes a branch.')}</p></div>}
      </div>
    </div>
  </section></div>
}
