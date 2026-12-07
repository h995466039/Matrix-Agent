import { AlertTriangle, ArrowUpRight } from 'lucide-react'
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useLocale } from '../LocaleContext'
import type {
  DependencyState,
  Mission,
  MissionDependency,
  Project,
  Run,
  RunState,
} from '../types'
import { getStepProgressCounts } from '../utils'
import { HarnessTag } from './HarnessTag'

interface RailMapProps {
  mission: Mission
  runs: Run[]
  liveRunId: string
  onOpenRun: (runId: string) => void
  projects?: Project[]
}

interface RailPosition {
  x: number
  y: number
}

interface RailNodeModel {
  key: string
  projectCode: string
  projectName: string
  projectNameEn: string
  run?: Run
  position: RailPosition
}

interface RailLinkModel {
  dependency: MissionDependency
  from: RailNodeModel
  to: RailNodeModel
  path: string
  targetRun?: Run
  breakPoint: RailPosition
  breakKind: 'failed' | 'blocked' | null
}

const activeStates = new Set<RunState>([
  'running',
  'paused',
  'waiting',
  'blocked',
  'queued',
])
const dependencyStates: DependencyState[] = ['frozen', 'active', 'waiting', 'blocked', 'completed']

function layoutPositions(count: number): RailPosition[] {
  if (count <= 1) return [{ x: 50, y: 50 }]
  if (count === 2) {
    return [
      { x: 28, y: 38 },
      { x: 72, y: 62 },
    ]
  }
  if (count === 3) {
    return [
      { x: 24, y: 30 },
      { x: 76, y: 42 },
      { x: 50, y: 73 },
    ]
  }
  if (count === 4) {
    return [
      { x: 28, y: 27 },
      { x: 72, y: 38 },
      { x: 28, y: 67 },
      { x: 72, y: 78 },
    ]
  }
  if (count === 5) {
    return [
      { x: 24, y: 24 },
      { x: 76, y: 31 },
      { x: 50, y: 52 },
      { x: 24, y: 76 },
      { x: 76, y: 82 },
    ]
  }
  if (count === 6) {
    return [
      { x: 26, y: 23 },
      { x: 74, y: 29 },
      { x: 26, y: 50 },
      { x: 74, y: 56 },
      { x: 26, y: 77 },
      { x: 74, y: 83 },
    ]
  }

  const rows = Math.ceil(count / 2)
  return Array.from({ length: count }, (_, index) => {
    const row = Math.floor(index / 2)
    const column = index % 2
    const step = rows > 1 ? 72 / (rows - 1) : 0
    return {
      x: column === 0 ? 26 : 74,
      y: 14 + row * step + (column === 0 ? 0 : 4),
    }
  })
}

function chooseRun(projectRuns: Run[]) {
  return (
    projectRuns.find((run) => run.state === 'running') ??
    projectRuns.find((run) => activeStates.has(run.state)) ??
    projectRuns[projectRuns.length - 1]
  )
}

function connectionPath(from: RailPosition, to: RailPosition, index: number) {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const vertical = Math.abs(dy) > Math.abs(dx) * 1.15
  const sway = (index % 2 === 0 ? 1 : -1) * Math.min(12, 4 + index * 1.5)

  if (vertical) {
    const controlY = from.y + dy * 0.5
    return `M ${from.x} ${from.y} C ${from.x + sway} ${controlY}, ${
      to.x - sway
    } ${controlY}, ${to.x} ${to.y}`
  }

  const firstControlX = from.x + dx * 0.38 + sway
  const secondControlX = from.x + dx * 0.64 - sway
  const firstControlY = from.y + dy * 0.16 - sway * 0.45
  const secondControlY = from.y + dy * 0.84 + sway * 0.45

  return `M ${from.x} ${from.y} C ${firstControlX} ${firstControlY}, ${secondControlX} ${secondControlY}, ${to.x} ${to.y}`
}

function activateOnKey<T extends Element>(
  event: ReactKeyboardEvent<T>,
  action: () => void,
) {
  if (event.key !== 'Enter' && event.key !== ' ') return
  event.preventDefault()
  action()
}

export function RailMap({
  mission,
  runs,
  liveRunId,
  onOpenRun,
  projects = [],
}: RailMapProps) {
  const { locale, copy, t } = useLocale()
  const missionRuns = runs.filter((run) => run.missionId === mission.id)
  const projectById = new Map(projects.map((project) => [project.id, project]))
  const missionProjects = mission.projectIds.map((projectId) => {
    const project = projectById.get(projectId)
    return {
      key: projectId,
      code: project?.code ?? projectId.slice(0, 4).toUpperCase(),
      name: project?.name ?? projectId,
      nameEn: project?.nameEn ?? projectId,
    }
  })
  const positions = layoutPositions(missionProjects.length)
  const nodes: RailNodeModel[] = missionProjects.map((project, index) => {
    const projectRuns = missionRuns.filter((run) => run.projectId === project.key)
    return {
      key: project.key,
      projectCode: project.code,
      projectName: project.name,
      projectNameEn: project.nameEn,
      run: chooseRun(projectRuns),
      position: positions[index],
    }
  })
  const nodeByCode = new Map(nodes.map((node) => [node.projectCode, node]))
  const links: RailLinkModel[] = mission.dependencies.flatMap((dependency, index) => {
    const from = nodeByCode.get(dependency.from)
    const to = nodeByCode.get(dependency.to)
    if (!from || !to || from.key === to.key) return []

    const sourceFailed = from.run?.state === 'failed'
    const targetFailed = to.run?.state === 'failed'
    const failed = sourceFailed || targetFailed
    return [
      {
        dependency,
        from,
        to,
        path: connectionPath(from.position, to.position, index),
        targetRun: sourceFailed ? from.run : targetFailed ? to.run : to.run ?? from.run,
        breakPoint: {
          x:
            from.position.x +
            (to.position.x - from.position.x) * (failed ? 0.52 : 0.72),
          y:
            from.position.y +
            (to.position.y - from.position.y) * (failed ? 0.52 : 0.72),
        },
        breakKind: failed
          ? 'failed'
          : dependency.state === 'blocked'
            ? 'blocked'
            : null,
      },
    ]
  })
  const failedNodes = nodes.filter((node) => node.run?.state === 'failed')
  const hasRunningNode = nodes.some((node) => node.run?.state === 'running')
  const hasActiveLink = links.some(
    (link) => link.dependency.state === 'active' || link.dependency.state === 'blocked',
  )
  const hasSignal = hasRunningNode || hasActiveLink

  if (missionProjects.length === 0) {
    return (
      <section className="rail-panel" aria-labelledby="rail-map-title">
        <header className="panel-heading rail-header">
          <div>
            <span className="panel-kicker">{mission.code}</span>
            <h2 id="rail-map-title">{copy.overview.railMapTitle}</h2>
          </div>
        </header>
        <div className="empty-state">
          <strong>{t('尚未配置目标仓库', 'No target projects configured')}</strong>
          <p>
            {t(
              '为协作任务添加仓库后，跨仓轨道拓扑会在此展开。',
              'Add repositories to this mission to chart its cross-repo rail topology.',
            )}
          </p>
        </div>
      </section>
    )
  }

  return (
    <section className="rail-panel" aria-labelledby="rail-map-title">
      <header className="panel-heading rail-header">
        <div className="rail-heading-copy">
          <span className="panel-kicker">
            {copy.pages.overview.kicker} / {mission.code}
          </span>
          <h2 id="rail-map-title">{copy.overview.railMapTitle}</h2>
          <p>
            {t(
              '仓库是节点，契约依赖是轨道。信号只沿当前活跃路径推进。',
              'Projects are nodes and contract dependencies are rails. Signal follows only the active path.',
            )}
          </p>
        </div>
        <div
          className={`rail-signal-state ${hasSignal ? 'is-live' : ''}`}
          aria-label={t('轨道信号状态', 'Rail signal status')}
        >
          <span className="rail-waveform" aria-hidden="true">
            {Array.from({ length: 9 }, (_, index) => (
              <span key={index} style={{ '--bar': index } as CSSProperties} />
            ))}
          </span>
          <span>{hasSignal ? t('链路活跃', 'Signal active') : t('链路待机', 'Signal idle')}</span>
        </div>
      </header>

      {failedNodes.length > 0 ? (
        <div className="rail-failure-banner" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>
            {t(
              `失败断链：${failedNodes
                .map((node) => node.projectCode)
                .join('、')} 执行失败，相关依赖连线已标记断开。`,
              `Failed links: ${failedNodes
                .map((node) => node.projectCode)
                .join(', ')} failed; dependent rails are marked broken.`,
            )}
          </span>
        </div>
      ) : null}

      {missionRuns.length === 0 ? (
        <div className="rail-pending-note" role="status">
          <span className="live-dot" aria-hidden="true" />
          <span>
            {t(
              '该任务尚无关联运行节点；仓库已就位，等待首次调度。',
              'No linked runs yet. Repositories are staged and waiting for first dispatch.',
            )}
          </span>
        </div>
      ) : null}

      <div className="rail-map-canvas">
        <svg
          className="rail-links-svg"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          role="group"
          aria-label={t('跨仓依赖连线', 'Cross-repo dependency links')}
        >
          {links.map((link, index) => {
            const state = link.dependency.state
            const targetLabel = link.targetRun
              ? t(
                  `打开 ${link.targetRun.id} · ${link.targetRun.task}`,
                  `Open ${link.targetRun.id} · ${link.targetRun.taskEn}`,
                )
              : undefined
            const brokenLabel =
              link.breakKind === 'failed'
                ? t('失败断链', 'Broken by failure')
                : link.breakKind === 'blocked'
                  ? t('依赖阻塞', 'Blocked dependency')
                  : ''
            const label = t(
              `${link.dependency.label}，${copy.states.dependency[state]}${
                brokenLabel ? `，${brokenLabel}` : ''
              }`,
              `${link.dependency.labelEn}, ${copy.states.dependency[state]}${
                brokenLabel ? `, ${brokenLabel}` : ''
              }`,
            )

            return (
              <g
                className={`rail-link-group rail-link-group--${state} ${
                  link.breakKind
                    ? `rail-link-group--${link.breakKind}`
                    : ''
                }`}
                key={link.dependency.id}
                role={link.targetRun ? 'button' : undefined}
                tabIndex={link.targetRun ? 0 : undefined}
                aria-label={link.targetRun ? `${label} · ${targetLabel}` : label}
                onClick={
                  link.targetRun ? () => onOpenRun(link.targetRun!.id) : undefined
                }
                onKeyDown={
                  link.targetRun
                    ? (event) =>
                        activateOnKey(event, () => onOpenRun(link.targetRun!.id))
                    : undefined
                }
              >
                <path
                  className={`rail-link rail-link--${state} ${
                    link.breakKind ? `rail-link--${link.breakKind}` : ''
                  }`}
                  d={link.path}
                  pathLength="100"
                  style={{ '--link-index': index } as CSSProperties}
                />
                <path
                  className={`rail-link-flow rail-link-flow--${state} ${
                    link.breakKind === 'failed'
                      ? 'rail-link-flow--failed'
                      : ''
                  }`}
                  d={link.path}
                  pathLength="100"
                />
                {link.breakKind ? (
                  <g
                    className={`rail-link-break-marker rail-link-break-marker--${link.breakKind}`}
                  >
                    <circle
                      className="rail-link-break-halo"
                      cx={link.breakPoint.x}
                      cy={link.breakPoint.y}
                      r={link.breakKind === 'failed' ? '4' : '2.8'}
                    />
                    {link.breakKind === 'failed' ? (
                      <>
                        <circle
                          className="rail-link-break-core"
                          cx={link.breakPoint.x}
                          cy={link.breakPoint.y}
                          r="2.1"
                        />
                        <path
                          className="rail-link-break-x"
                          d={`M ${link.breakPoint.x} ${
                            link.breakPoint.y - 1.15
                          } L ${link.breakPoint.x} ${
                            link.breakPoint.y + 0.35
                          }`}
                        />
                        <circle
                          className="rail-link-break-dot"
                          cx={link.breakPoint.x}
                          cy={link.breakPoint.y + 1.2}
                          r="0.38"
                        />
                      </>
                    ) : (
                      <circle
                        className="rail-link-break"
                        cx={link.breakPoint.x}
                        cy={link.breakPoint.y}
                        r="1.25"
                      />
                    )}
                  </g>
                ) : null}
                <path className="rail-link-hit" d={link.path} />
              </g>
            )
          })}
        </svg>

        {nodes.map((node, index) => {
          const run = node.run
          const state: RunState = run?.state ?? 'queued'
          const progress = run
            ? getStepProgressCounts(run.steps)
            : { done: 0, total: 0, activeLabel: null, activeLabelEn: null, blockedCount: 0, failedCount: 0 }
          const projectName = locale === 'zh' ? node.projectName : node.projectNameEn
          const task = run ? (locale === 'zh' ? run.task : run.taskEn) : null
          const statusLabel = copy.states.run[state]
          const activeStep = progress.activeLabel
            ? locale === 'zh'
              ? progress.activeLabel
              : progress.activeLabelEn
            : null

          return (
            <article
              className={`rail-node-card rail-node-card--${state} ${
                run?.id === liveRunId ? 'is-live' : ''
              } ${run ? '' : 'is-empty'}`}
              style={
                {
                  left: `${node.position.x}%`,
                  top: `${node.position.y}%`,
                  '--node-index': index,
                } as CSSProperties
              }
              key={node.key}
              role={run ? 'button' : undefined}
              tabIndex={run ? 0 : undefined}
              aria-label={
                run
                  ? t(
                      `${node.projectCode} ${projectName}，${task}，${statusLabel}，步骤 ${progress.done}/${progress.total}${
                        run.state === 'failed' && run.result.summary
                          ? `，失败原因：${run.result.summary}`
                          : ''
                      }。打开 ${run.id}。`,
                      `${node.projectCode} ${projectName}, ${task}, ${statusLabel}, step ${progress.done} of ${progress.total}${
                        run.state === 'failed' && run.result.summary
                          ? `, failure: ${run.result.summary}`
                          : ''
                      }. Open ${run.id}.`,
                    )
                  : t(
                      `${node.projectCode} ${projectName}，暂无运行节点，${copy.overview.pendingStart}。`,
                      `${node.projectCode} ${projectName}, no run attached, ${copy.overview.pendingStart}.`,
                    )
              }
              onClick={run ? () => onOpenRun(run.id) : undefined}
              onKeyDown={
                run
                  ? (event) => activateOnKey(event, () => onOpenRun(run.id))
                  : undefined
              }
            >
              <div className="rail-node-topline">
                <span className="rail-node-code">{node.projectCode}</span>
                <span
                  className={`rail-node-signal ${
                    state === 'failed' ? 'is-failed' : ''
                  }`}
                  aria-hidden="true"
                >
                  {state === 'failed' ? (
                    <AlertTriangle size={11} />
                  ) : (
                    <span className={`rail-node-dot rail-node-dot--${state}`} />
                  )}
                  {statusLabel}
                </span>
              </div>
              <div className="rail-node-name-row">
                <h3>{projectName}</h3>
                {run ? (
                  <HarnessTag harness={run.harness} />
                ) : (
                  <span className="rail-node-idle-chip">{t('待启动', 'Pending')}</span>
                )}
              </div>
              <p className={`rail-node-task ${run ? '' : 'is-muted'}`}>
                {task ??
                  t('尚无运行，等待写锁与前置条件。', 'No run yet; waiting on lock and prerequisites.')}
              </p>
              <div className="rail-node-meta">
                <span className="mono">{run?.id ?? '—'}</span>
                <span className="rail-node-progress-copy">
                  {run
                    ? t(
                        `步骤 ${progress.done}/${progress.total}`,
                        `${progress.done}/${progress.total} steps`,
                      )
                    : copy.overview.pendingStart}
                </span>
              </div>
              <div
                className="rail-node-progress"
                role="progressbar"
                aria-label={copy.overview.stepProgressSummary}
                aria-valuemin={0}
                aria-valuemax={Math.max(progress.total, 1)}
                aria-valuenow={progress.done}
              >
                {run && run.steps.length > 0 ? (
                  run.steps.slice(0, 10).map((step) => (
                    <span
                      className={`rail-step-tick rail-step-tick--${step.state}`}
                      key={step.id}
                    />
                  ))
                ) : (
                  <span className="rail-step-tick rail-step-tick--pending" />
                )}
              </div>
              <div
                className={`rail-node-active ${
                  run?.state === 'failed' ? 'is-failed' : ''
                }`}
                data-tooltip={
                  run?.state === 'failed' ? run.result.summary : undefined
                }
              >
                {run?.state === 'failed' ? (
                  <AlertTriangle size={12} aria-hidden="true" />
                ) : null}
                <span>
                  {run?.state === 'failed' && run.result.summary
                    ? run.result.summary
                    : activeStep ??
                      (progress.total > 0 && progress.done === progress.total
                        ? copy.overview.allStepsDone
                        : copy.overview.pendingStart)}
                </span>
                {run ? <ArrowUpRight size={13} aria-hidden="true" /> : null}
              </div>
            </article>
          )
        })}
      </div>

      <footer className="rail-footer">
        <div className="rail-legend" aria-label={t('连线状态图例', 'Link state legend')}>
          {dependencyStates.map((state) => (
            <span className={`rail-legend-item rail-legend-item--${state}`} key={state}>
              <span className="rail-legend-line" aria-hidden="true" />
              {copy.states.dependency[state]}
            </span>
          ))}
          <span className="rail-legend-item rail-legend-item--failed">
            <span className="rail-legend-line" aria-hidden="true" />
            {t('失败断链', 'Failed link')}
          </span>
        </div>
        <div className="rail-map-meta mono">
          {t(
            `${nodes.length} 个仓库 · ${missionRuns.length} 个运行节点 · ${links.length} 条依赖`,
            `${nodes.length} projects · ${missionRuns.length} runs · ${links.length} dependencies`,
          )}
        </div>
      </footer>
      <p className="rail-evidence-note">{copy.overview.evidenceFirstNote}</p>
    </section>
  )
}
