import { FileCheck2 } from 'lucide-react'
import { useLocale } from '../../LocaleContext'
import type { CollaborationSnapshot } from '../../types'
import { ManagedDeliverySummary, useManagedReport } from './ManagedDeliverySummary'
import { DeliveryReview, type ExecuteAction } from './MissionProgress'

export function ManagedDeliveryView({ snapshot, busy, execute, onPlan }: {
  snapshot: CollaborationSnapshot
  busy: boolean
  execute: ExecuteAction
  onPlan: () => void
}) {
  const { t: translate } = useLocale()
  const report = useManagedReport(snapshot)
  const delivery = snapshot.delivery?.state
  const stateLabel = delivery === 'accepted' ? translate('已签收', 'Signed off')
    : delivery === 'reworking' ? translate('返工中', 'Rework in progress')
      : delivery === 'pending' ? translate('待核对与签收', 'Review and sign off')
        : translate('尚未进入交付', 'Not ready for delivery')
  return <section className="delivery-view" aria-label={translate('任务交付', 'Task delivery')} aria-busy={busy}>
    <header className="delivery-view__head">
      <div>
        <div className="delivery-view__kicker"><FileCheck2 size={15} />{translate('目标级交付', 'Goal delivery')}</div>
        <h2>{translate(snapshot.mission.name, snapshot.mission.nameEn || snapshot.mission.name)}</h2>
        <p>{translate('原始验收条件 → 工作包 / 项目 → 步骤 → 尝试 → 检查与产物', 'Acceptance criteria → packages / projects → steps → attempts → checks and artifacts')}</p>
      </div>
      <span className="delivery-view__state" data-state={delivery ?? 'none'}>{stateLabel}</span>
    </header>
    {snapshot.delivery
      ? <DeliveryReview snapshot={snapshot} busy={busy} execute={execute} onPlan={onPlan} />
      : <div className="delivery-view__empty">
        {report.current ? <ManagedDeliverySummary {...report} /> : null}
        <p>{translate('任务尚未结束或尚无本次交付修订。先回到主对话核对计划、验证与协调员报告；签收动作只会在服务端允许时出现。', 'This task has no current delivery revision yet. Review the plan, verification and coordinator report in the conversation; sign-off appears only when the server allows it.')}</p>
        <button type="button" className="desk-link" onClick={onPlan}>{translate('返回主对话核对', 'Back to conversation')}</button>
      </div>}
  </section>
}
