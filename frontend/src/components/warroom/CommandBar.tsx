import { ArrowLeft, ArrowUp, ArrowUpRight, AtSign, ChevronDown, FolderGit2, Loader2, Pencil, Users } from 'lucide-react'
import { useLocale } from '../../LocaleContext'
import { useRef } from 'react'
import { pendingReceipt, type CommandReceipt } from '../../state/managedSession'
import { useTabState } from '../../state/useTabState'
import { useCommandComposer, type SendCommand } from '../../state/useCommandComposer'
import type { Space } from '../../types'
import { CommandChips, useTaskChoices } from './CommandChips'
import type { PositionedNode } from './orbitLayout'

interface Props {
  draftKey: string
  nodes: PositionedNode[]
  busy: boolean
  onSubmitCommand: SendCommand
  newIn?: Space
  onEditSpace?: (space: Space) => void
  onBack?: () => void
}

export function CommandBar({ newIn, onEditSpace, onBack, ...props }: Props) {
  const { t } = useLocale()
  const [managed, setManaged] = useTabState(`${props.draftKey}:managed`, false)
  const [receipt, setReceipt] = useTabState<CommandReceipt | undefined>(`${props.draftKey}:create-command`, undefined)
  const creatingTask = useRef(false)
  const coordinator = newIn?.coordinator
  const optedIn = managed && !!coordinator?.enabled
  const {
    command, setCommand, targetCode, setTargetCode, intent, setIntent, sending, canSend,
    textareaRef, invalidTarget, setCaretPos, mentionIndex, setMentionIndex, mentionOptions,
    applyMention, handleFormSubmit, handleKeyDown,
  } = useCommandComposer({ ...props, isNewTaskMode: !!newIn,
    onSubmitCommand: async (text, target, creating, taskIntent) => {
      if (!optedIn || !creating) return props.onSubmitCommand(text, target, creating, taskIntent)
      if (creatingTask.current) return false
      creatingTask.current = true
      try {
        const pending = pendingReceipt({ kind: 'create', text, intent: taskIntent }, receipt)
        setReceipt(pending)
        const accepted = await props.onSubmitCommand(text, target, creating, taskIntent, pending.key)
        if (accepted) {
          setReceipt(undefined)
          setManaged(false)
        }
        return accepted
      } finally {
        creatingTask.current = false
      }
    },
  })
  const choices = useTaskChoices()
  const choice = choices.find(option => option.value === intent) ?? choices[2]!
  const targetLabel = targetCode === 'ALL' ? t('全体仓库', 'Everyone') : `@${targetCode}`

  const mentionList = mentionOptions.length > 0 && <div id="task-mentions" className="task-mentions" role="listbox" aria-label={t('指派给仓库', 'Mention repository')}>
    {mentionOptions.map((node, index) => <button key={node.code} type="button" id={`task-mention-${index}`} role="option"
      aria-selected={index === mentionIndex} onMouseDown={e => e.preventDefault()} onClick={() => applyMention(node.code)} onMouseEnter={() => setMentionIndex(index)}>
      <AtSign size={14} /><strong>{node.code}</strong><span>{node.name}</span>
    </button>)}
  </div>

  if (!newIn) {
    return <div className="desk-dock"><form className="desk-composer" data-route={invalidTarget ? 'missing' : targetCode === 'ALL' ? 'all' : 'direct'}
      onSubmit={handleFormSubmit} aria-busy={sending}>
      <span key={targetCode} className="command-path" aria-hidden="true" />
      <textarea
        ref={textareaRef} rows={1} value={command} readOnly={sending}
        aria-label={t('发送消息', 'Message')}
        placeholder={targetCode === 'ALL' ? t('留言不会关闭问题，输入 @ 指定仓库…', 'Leave a note, not an answer. Use @ for a repo…') : t(`给 @${targetCode} 留言，不关闭问题…`, `Note to @${targetCode}, not a reply…`)}
        onChange={event => { setCommand(event.target.value); setCaretPos(event.target.selectionStart); setMentionIndex(0) }}
        onClick={event => setCaretPos(event.currentTarget.selectionStart)}
        onKeyUp={event => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) setCaretPos(event.currentTarget.selectionStart) }}
        onKeyDown={handleKeyDown}
        aria-autocomplete="list"
        aria-controls={mentionOptions.length ? 'task-mentions' : undefined}
        aria-activedescendant={mentionOptions.length ? `task-mention-${mentionIndex}` : undefined}
      />
      {mentionList}
      <div className="desk-compose-tools">
        <label className="task-audience">
          {targetCode === 'ALL' ? <Users size={15} /> : <FolderGit2 size={15} />}<span>{targetLabel}</span><ChevronDown size={13} />
          <select aria-label={t('选择接收方', 'Choose audience')} value={targetCode} disabled={sending} onChange={e => {
            setTargetCode(e.target.value); setCaretPos(-1); textareaRef.current?.focus()
          }}>
            <option value="ALL">{t('全体仓库', 'All repositories')}</option>
            {invalidTarget && <option disabled value={targetCode}>{t('请重新选择', 'Select again')}</option>}
            {props.nodes.map(n => <option value={n.code} key={n.code}>@{n.code} · {n.name}</option>)}
          </select>
        </label>
        <small className="note-delivery">{t('留言不关闭问题，不引导或启动回合', 'Notes do not answer questions, steer or start turns')}</small>
        <button type="submit" className="desk-primary" disabled={!canSend} aria-label={t('发送', 'Send')}>
          {t('发送', 'Send')}{sending ? <Loader2 size={17} className="spin" /> : <ArrowUp size={17} />}
        </button>
      </div>
    </form></div>
  }

  const consequence = optedIn
    ? t('先由协调员选择相关仓库并调查，计划经你确认后才会修改代码。', 'The coordinator selects repositories and investigates first; code changes wait for your plan authorization.')
    : intent === 'ask'
      ? t('直接回答问题，不读取或修改仓库代码。', 'Answers the question directly without reading or editing repository code.')
      : intent === 'research'
        ? t('只读分析仓库，不修改文件，也不启动开发执行。', 'Read-only repository analysis; no files are edited and no implementation starts.')
        : intent === 'build'
          ? t('先分析仓库并生成执行计划，确认授权前不会修改代码。', 'Analyzes repositories and prepares a plan; no code changes before you authorize it.')
          : intent === 'test'
            ? t('检查复现步骤与验证缺口，不会直接修改代码。', 'Reviews reproduction steps and verification gaps without directly editing code.')
            : intent === 'review'
              ? t('审查改动与跨项目风险，不会自动合并、推送或发布。', 'Reviews changes and cross-repository risks; nothing is merged, pushed or published automatically.')
              : t('梳理项目分工、依赖与协作顺序，不会直接修改代码。', 'Maps project roles, dependencies and coordination order without directly editing code.')
  const goalId = `${props.draftKey.replace(/[^a-zA-Z0-9_-]/g, '-')}-goal`
  return <div className="desk-scroll">
    <div className="desk-start desk-enter create-page">
      <button className="desk-quiet" onClick={onBack}><ArrowLeft size={15} />{t('返回', 'Back')}</button>
      <div className="compose-lead">
        <div><div className="desk-eyebrow">{newIn.code} · {t(newIn.name, newIn.nameEn || newIn.name)}</div>
          <h1>{t('新建任务', 'New task')}</h1>
          <p className="create-context">{t(`当前空间：${t(newIn.name, newIn.nameEn || newIn.name)} · 提交后立即开始处理`, `Space: ${t(newIn.name, newIn.nameEn || newIn.name)} · starts processing on submit`)}</p></div>
        <img src="/matrix-agent-mark.svg" width="82" height="82" alt="" />
      </div>
      <form className="create-form" onSubmit={handleFormSubmit} aria-busy={sending}>
        <section className="create-section create-goal">
          <label htmlFor={goalId} className="create-label"><span>01</span>{t('目标', 'Goal')}</label>
          <div className="create-goal-card">
            <textarea
              ref={textareaRef} id={goalId} rows={4} value={command} readOnly={sending}
              aria-label={t('任务描述', 'Task description')}
              placeholder={t('描述目标、限制条件和预期结果…', 'Describe your goal, constraints and expected outcome…')}
              onChange={event => { setCommand(event.target.value); setCaretPos(event.target.selectionStart); setMentionIndex(0) }}
              onKeyDown={handleKeyDown}
            />
            <div className="task-example">
              {!command.trim() && <button type="button" onClick={() => { setCommand(choice.example); textareaRef.current?.focus() }}>
                <span>{t('试试', 'Try')}</span>{choice.example}<ArrowUpRight size={14} />
              </button>}
              {!!command.trim() && <small>{t('示例点击只填入草稿，不会提交任务。', 'Examples only fill the draft; they never submit.')}</small>}
            </div>
          </div>
        </section>
        <section className="create-section">
          <div className="create-label"><span>02</span>{t('处理方式', 'How to handle it')}</div>
          <CommandChips choices={choices} intent={intent} onSelect={setIntent} />
          <p className="create-intent-hint">{choice.hint}</p>
        </section>
        {coordinator && <section className="create-section create-managed">
          <div className="create-label"><span>03</span>{t('协调员托管', 'Coordinator managed')}</div>
          <label className={`task-managed-option${!coordinator.enabled ? ' is-disabled' : ''}`}>
            <input type="checkbox" aria-label={t('协调员托管', 'Coordinator managed')} checked={optedIn}
              disabled={sending || !coordinator.enabled} onChange={event => setManaged(event.target.checked)} />
            <span><strong>{t('由协调员选择项目并确认计划', 'Coordinator selects projects and plan')}</strong>
              <code>{coordinator.harness} · {coordinator.harness === 'DSH' ? t('本机配置', 'Local profile') : coordinator.model || t('引擎默认模型', 'Default model')}</code>
              <small>{!coordinator.enabled ? t('此空间尚未启用协调员，当前只能发起普通任务。', 'This space has not enabled the coordinator; only regular tasks are available.')
                : t('由模型选择相关仓库并汇报结果。额外消耗引擎额度；计划必须经你明确授权后才能改代码。', 'The model selects repositories and reports results. This uses extra engine capacity; code changes require your explicit plan authorization.')}</small></span>
          </label>
          {!coordinator.enabled && <button type="button" className="desk-link create-managed__settings" onClick={() => onEditSpace?.(newIn)}>
            <Pencil size={13} />{t('前往空间设置启用协调员', 'Open space settings to enable coordinator')}
          </button>}
        </section>}
        <p className="create-consequence" role="note"><strong>{t('提交后：', 'After submit: ')}</strong>{consequence}</p>
        <div className="create-actions">
          <span className="compose-hint">{choice.hint}</span>
          <button type="submit" className="desk-primary create-submit" disabled={!canSend} aria-label={t('发起任务', 'Start task')}>
            {t('发起任务', 'Start task')}{sending ? <Loader2 size={17} className="spin" /> : <ArrowUp size={17} />}
          </button>
        </div>
      </form>
      <section className="task-roster">
        <header><h2>{optedIn ? t('候选仓库', 'Candidate repositories') : t('参与仓库', 'Repositories')}</h2><span className="desk-number">{props.nodes.length}</span>
          <span className="task-roster__mode">{optedIn ? t('由协调员选择候选范围', 'Coordinator chooses the candidate scope') : t('全部仓库参与本次任务', 'All repositories participate')}</span>
          <button type="button" className="desk-link" onClick={() => onEditSpace?.(newIn)}><Pencil size={13} />{t('编辑空间', 'Edit space')}</button>
        </header>
        {props.nodes.map((n, i) => <details className="task-member" key={n.code}>
          <summary>
            <span className="repo-icon" data-tint={i % 4}><FolderGit2 size={17} /></span>
            <strong>{n.name}</strong><code>{n.code}</code>
            <span className={`task-member__badge${optedIn ? ' is-candidate' : ' is-participant'}`}>{optedIn ? t('候选', 'Candidate') : t('参与', 'Participating')}</span>
            <span className="member-engine">{n.agent?.name ?? n.project?.allowedHarnesses.join(' / ')}</span>
          </summary>
          <dl className="task-member__detail">
            <dt>{t('引擎', 'Engines')}</dt><dd>{n.project?.allowedHarnesses.join(' / ') || t('按空间配置', 'Space default')}</dd>
            <dt>{t('角色', 'Role')}</dt><dd>{n.agent ? t(n.agent.role, n.agent.roleEn || n.agent.role) : t('未绑定智能体', 'No agent assigned')}</dd>
            <dt>{t('执行者', 'Agent')}</dt><dd>{n.agent?.name ?? t('使用空间默认智能体', 'Space default agent')}{n.agent?.harness ? ` · ${n.agent.harness}` : ''}</dd>
          </dl>
        </details>)}
      </section>
    </div>
  </div>
}
