import { CheckCircle2, Copy, Download, Plus, Rewind, ShieldCheck } from 'lucide-react'
import { useLocale } from '../../LocaleContext'
import { copyText } from '../../desktop'
import type { MissionPlan } from '../../types'

interface BannerNode {
  code: string
  run?: { branch?: string | null } | null
}

interface CanvasBannersProps {
  missionActive: boolean
  replaying: boolean
  plan: Pick<MissionPlan, 'summary'> | null
  canApprovePlan: boolean
  hasCoordinatorActions: boolean
  busy: boolean
  activePhase: string | undefined
  nodes: BannerNode[]
  totalFiles: number
  totalIns: number
  totalDel: number
  totalPassed: number
  replayable: boolean
  onPrimaryAction: () => void
  onNotify: (message: string) => void
  onExportBrief: () => void
  onStartReplay: () => void
  onComposeNewTask: () => void
}

/**
 * The two floating banners above the canvas: "plan ready" while a plan can be
 * approved, and the delivery summary once the mission completed. Kept out of
 * WarRoomCanvas so layout and gesture code no longer carry completion copy.
 */
export function CanvasBanners({
  missionActive,
  replaying,
  plan,
  canApprovePlan,
  hasCoordinatorActions,
  busy,
  activePhase,
  nodes,
  totalFiles,
  totalIns,
  totalDel,
  totalPassed,
  replayable,
  onPrimaryAction,
  onNotify,
  onExportBrief,
  onStartReplay,
  onComposeNewTask,
}: CanvasBannersProps) {
  const { t } = useLocale()

  const showPlanBanner =
    missionActive && !replaying && canApprovePlan && plan !== null && !hasCoordinatorActions
  const showDoneBanner =
    missionActive && !replaying && activePhase === 'completed' && !hasCoordinatorActions

  return (
    <>
      {showPlanBanner ? (
        <div className="wr-float-banner">
          <div className="wr-float-banner__copy">
            <strong>{t('方案已生成，确认后将同时通知各仓库开工', 'Plan ready to start')}</strong>
            <p>{plan?.summary}</p>
          </div>
          <button
            type="button"
            className="button button--primary button--sm"
            disabled={busy}
            onClick={onPrimaryAction}
          >
            <ShieldCheck size={14} />
            {t('确认并立即开工', 'Approve & start')}
          </button>
        </div>
      ) : null}

      {showDoneBanner ? (
        <div className="wr-float-banner is-done">
          <div className="wr-float-banner__copy">
            <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <CheckCircle2 size={15} style={{ color: 'var(--accent-emerald)' }} />
              {t('需求已交付完成', 'Mission delivered')}
            </strong>
            <p>
              {[
                t(`共涉及 ${nodes.length} 个仓库`, `${nodes.length} repos`),
                t(
                  `修改 ${totalFiles} 个文件 (+${totalIns}/-${totalDel})`,
                  `${totalFiles} files (+${totalIns}/-${totalDel})`,
                ),
                totalPassed > 0
                  ? t(`通过 ${totalPassed} 项测试`, `${totalPassed} tests passed`)
                  : t('未解析到测试摘要', 'no test summary parsed'),
                t('点击任意节点可看代码差异', 'click any node for the diff'),
              ].join(' · ')}
            </p>
          </div>
          <div style={{ display: 'flex', gap: 6, flexShrink: 0, flexWrap: 'wrap' }}>
            {nodes.some((node) => node.run?.branch) ? (
              <button
                type="button"
                className="button button--ghost button--sm"
                onClick={() => {
                  const branches = nodes
                    .map((node) => (node.run?.branch ? `${node.code}: ${node.run.branch}` : ''))
                    .filter(Boolean)
                    .join('\n')
                  void copyText(branches).then(() => onNotify(t('分支名已复制', 'Branches copied')))
                }}
              >
                <Copy size={12} />
                {t('复制分支', 'Copy branches')}
              </button>
            ) : null}
            <button
              type="button"
              className="button button--ghost button--sm"
              onClick={onExportBrief}
            >
              <Download size={12} />
              {t('导出简报', 'Export MD')}
            </button>
            {replayable ? (
              <button
                type="button"
                className="button button--secondary button--sm"
                onClick={onStartReplay}
              >
                <Rewind size={12} />
                {t('回放协作', 'Replay')}
              </button>
            ) : null}
            <button
              type="button"
              className="button button--secondary button--sm"
              onClick={onComposeNewTask}
            >
              <Plus size={13} />
              {t('发起新需求', 'New task')}
            </button>
          </div>
        </div>
      ) : null}
    </>
  )
}
