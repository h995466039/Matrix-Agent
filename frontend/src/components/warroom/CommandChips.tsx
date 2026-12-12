import { AlertTriangle, Plus, Rewind, Sparkles } from 'lucide-react'
import type { RefObject } from 'react'
import { useLocale } from '../../LocaleContext'
import type { MissionIntent } from '../../types'

interface CommandChipsProps {
  missionActive: boolean
  composeNewTaskMode: boolean
  isNewTaskMode: boolean
  replayable: boolean
  activePhase: string | undefined
  newTaskIntent: MissionIntent
  command: string
  attentionCount: number
  textareaRef: RefObject<HTMLTextAreaElement | null>
  onSetComposeNewTaskMode: (next: boolean) => void
  onStartReplay: () => void
  onSetNewTaskIntent: (intent: MissionIntent) => void
  onSetCommand: (command: string) => void
  onOpenDecisions: () => void
}

/**
 * Quick-action row above the command bar: new task / replay, the intent
 * selector, starter prompts and the pending-decision warning. Presentational -
 * the composer state lives with the caller.
 */
export function CommandChips({
  missionActive,
  composeNewTaskMode,
  isNewTaskMode,
  replayable,
  activePhase,
  newTaskIntent,
  command,
  attentionCount,
  textareaRef,
  onSetComposeNewTaskMode,
  onStartReplay,
  onSetNewTaskIntent,
  onSetCommand,
  onOpenDecisions,
}: CommandChipsProps) {
  const { t } = useLocale()

  return (
    <div className="wr-command-chips">
      {missionActive && !composeNewTaskMode ? (
        <button type="button" className="wr-quick-chip" onClick={() => onSetComposeNewTaskMode(true)}>
          <Plus size={12} />
          {t('发新需求', 'New task')}
        </button>
      ) : missionActive && composeNewTaskMode ? (
        <button
          type="button"
          className="wr-quick-chip wr-quick-chip--accent"
          onClick={() => onSetComposeNewTaskMode(false)}
        >
          <Sparkles size={12} />
          {t('正在发起新需求 · 点此回到当前任务', 'New task mode · Back to current')}
        </button>
      ) : null}

      {missionActive && !composeNewTaskMode && replayable && activePhase !== 'completed' ? (
        <button type="button" className="wr-quick-chip" onClick={onStartReplay}>
          <Rewind size={12} />
          {t('回放这次协作', 'Replay collaboration')}
        </button>
      ) : null}

      {isNewTaskMode ? (
        <div className="wr-intent-chips">
          <span className="mono-label">{t('任务意图', 'Intent')}</span>
          {(
            [
              ['ask', t('问答', 'Ask'), t('只回复，不读代码', 'Reply only; no code scan')],
              ['research', t('调研', 'Research'), t('只读代码，不改文件', 'Read-only investigation')],
              ['build', t('开发', 'Build'), t('分析、实现、验证', 'Analyze, implement, verify')],
              ['test', t('测试', 'Test'), t('复现与验证', 'Reproduce and verify')],
              ['review', t('审查', 'Review'), t('检查改动与风险', 'Review changes and risk')],
            ] as Array<[MissionIntent, string, string]>
          ).map(([value, label, hint]) => (
            <button
              key={value}
              type="button"
              className={`wr-intent-chip ${newTaskIntent === value ? 'is-active' : ''}`}
              onClick={() => onSetNewTaskIntent(value)}
              title={hint}
            >
              <strong>{label}</strong>
              <small>{hint}</small>
            </button>
          ))}
        </div>
      ) : null}

      {isNewTaskMode && !command.trim() ? (
        <>
          {[
            t('前后端联调新增接口并补齐单测', 'Add API endpoint and frontend integration with tests'),
            t('跨仓库排查并修复当前链路报错', 'Trace and fix cross-repo error'),
            t('重构核心模块并补充边界测试', 'Refactor core module and add edge-case tests'),
          ].map((tpl) => (
            <button
              key={tpl}
              type="button"
              className="wr-quick-chip"
              onClick={() => {
                onSetCommand(tpl)
                textareaRef.current?.focus()
              }}
            >
              <Sparkles size={11} />
              {tpl}
            </button>
          ))}
        </>
      ) : null}

      {!isNewTaskMode && activePhase === 'completed' ? (
        <>
          {[
            t('请补充更多边界测试用例', 'Add more edge-case tests'),
            t(
              '再检查一遍各仓库接口兼容与报错处理',
              'Double-check interface compatibility and error handling',
            ),
          ].map((followUp) => (
            <button
              key={followUp}
              type="button"
              className="wr-quick-chip"
              onClick={() => {
                onSetCommand(followUp)
                textareaRef.current?.focus()
              }}
            >
              {followUp}
            </button>
          ))}
        </>
      ) : null}

      {attentionCount > 0 && !composeNewTaskMode ? (
        <button
          type="button"
          className="wr-quick-chip wr-quick-chip--warn"
          onClick={onOpenDecisions}
        >
          <AlertTriangle size={12} />
          {t(`${attentionCount} 件事等你拍板 · 点此处理`, `${attentionCount} decisions waiting`)}
        </button>
      ) : null}
    </div>
  )
}