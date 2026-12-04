import { ArrowUpRight } from 'lucide-react'
import type { KeyboardEvent } from 'react'
import type { Run } from '../types'
import { useLocale } from '../LocaleContext'
import { formatElapsed, getStepProgressCounts } from '../utils'
import { HarnessTag } from './HarnessTag'
import { StatusPill } from './StatusPill'

interface RunsTableProps {
  runs: Run[]
  onOpenRun: (runId: string) => void
  emptyMessage?: string
}

export function RunsTable({ runs, onOpenRun, emptyMessage }: RunsTableProps) {
  const { locale, copy, t } = useLocale()
  const openRow = (runId: string) => onOpenRun(runId)

  const resolvedEmptyMessage = emptyMessage ?? copy.emptyStates.runs.description

  const handleKeyDown = (event: KeyboardEvent<HTMLTableRowElement>, runId: string) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      openRow(runId)
    }
  }

  if (runs.length === 0) {
    return (
      <div className="empty-state run-table-empty">
        <span className="mono-label">{t('无匹配信号', 'No matching signal')}</span>
        <strong>{copy.emptyStates.runs.title}</strong>
        <p>{resolvedEmptyMessage}</p>
      </div>
    )
  }

  return (
    <div className="run-table-scroll">
      <table className="run-table">
        <caption className="sr-only">
          {t(
            '运行节点列表，显示仓库、任务、引擎、步骤进度、状态、耗时与最新证据事件。',
            'Runs with project, task, harness, step progress, state, elapsed time, and latest evidence event.',
          )}
        </caption>
        <thead>
          <tr>
            <th scope="col">{copy.runs.columns.run}</th>
            <th scope="col">{copy.runs.columns.project}</th>
            <th scope="col">{copy.runs.columns.task}</th>
            <th scope="col">{copy.runs.columns.harness}</th>
            <th scope="col">{copy.runs.columns.progress}</th>
            <th scope="col">{copy.runs.columns.state}</th>
            <th scope="col">{copy.runs.columns.elapsed}</th>
            <th scope="col">{copy.runs.columns.lastEvent}</th>
            <th scope="col">
              <span className="sr-only">{copy.actions.openDrawer}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {runs.map((run) => {
            const progress = getStepProgressCounts(run.steps)
            const task = locale === 'zh' ? run.task : run.taskEn || run.task
            const mission =
              locale === 'zh' ? run.missionName : run.missionNameEn || run.missionName
            const lastEvent =
              locale === 'zh' ? run.lastEvent : run.lastEventEn || run.lastEvent
            const activeStep =
              locale === 'zh' ? progress.activeLabel : progress.activeLabelEn

            return (
              <tr
                key={run.id}
                tabIndex={0}
                onClick={() => openRow(run.id)}
                onKeyDown={(event) => handleKeyDown(event, run.id)}
                aria-label={t(
                  `打开运行节点 ${run.id}，${task}，${copy.states.run[run.state]}`,
                  `Open run ${run.id}, ${task}, ${copy.states.run[run.state]}`,
                )}
              >
                <td className="run-table__run">
                  <strong className="mono">{run.id}</strong>
                  <span className="run-table__subline mono">{run.branch}</span>
                </td>
                <td className="run-table__project">
                  <span className="run-project-code">{run.projectCode}</span>
                </td>
                <td className="run-table__task">
                  <span className="run-table__task-stack">
                    <strong>{task}</strong>
                    <span className="run-table__subline">{mission}</span>
                  </span>
                </td>
                <td>
                  <HarnessTag harness={run.harness} />
                </td>
                <td className="run-table__progress">
                  <span className="run-progress-value">
                    <strong>{progress.done}</strong>
                    <span>/</span>
                    <span>{progress.total}</span>
                  </span>
                  <span className="run-mini-steps" aria-hidden="true">
                    {run.steps.map((step) => (
                      <span
                        className={`run-mini-steps__segment is-${step.state}`}
                        key={step.id}
                      />
                    ))}
                  </span>
                  <span className="run-progress-focus">
                    {activeStep ??
                      (progress.done === progress.total
                        ? t('全部步骤完成', 'All steps complete')
                        : t('等待下一步', 'Waiting for next step'))}
                  </span>
                </td>
                <td>
                  <StatusPill state={run.state} compact />
                </td>
                <td>
                  <span className="mono">{formatElapsed(run.elapsedSeconds)}</span>
                </td>
                <td className="run-table__last-event">
                  <span>{lastEvent}</span>
                </td>
                <td className="run-table__open">
                  <ArrowUpRight size={15} aria-hidden="true" />
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
