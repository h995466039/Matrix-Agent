import { ArrowLeft, ArrowUp, ArrowUpRight, AtSign, ChevronDown, FolderGit2, Loader2, Pencil, Users } from 'lucide-react'
import { useLocale } from '../../LocaleContext'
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
  const {
    command, setCommand, targetCode, setTargetCode, intent, setIntent, sending, canSend,
    textareaRef, invalidTarget, setCaretPos, mentionIndex, setMentionIndex, mentionOptions,
    applyMention, handleFormSubmit, handleKeyDown,
  } = useCommandComposer({ ...props, isNewTaskMode: !!newIn })
  const choices = useTaskChoices()
  const choice = choices.find(option => option.value === intent) ?? choices[2]!
  const targetLabel = targetCode === 'ALL' ? t('全体仓库', 'Everyone') : `@${targetCode}`
  const form = <form className="desk-composer" data-route={newIn ? 'create' : invalidTarget ? 'missing' : targetCode === 'ALL' ? 'all' : 'direct'}
    onSubmit={handleFormSubmit} aria-busy={sending}>
    <span key={newIn ? intent : targetCode} className="command-path" aria-hidden="true" />
    <textarea
      ref={textareaRef} rows={newIn ? 4 : 1} value={command} readOnly={sending}
      aria-label={newIn ? t('任务描述', 'Task description') : t('发送消息', 'Message')}
      placeholder={newIn ? t('描述目标、限制条件和预期结果…', 'Describe your goal, constraints and expected outcome…')
        : targetCode === 'ALL' ? t('留言不会关闭问题，输入 @ 指定仓库…', 'Leave a note, not an answer. Use @ for a repo…') : t(`给 @${targetCode} 留言，不关闭问题…`, `Note to @${targetCode}, not a reply…`)}
      onChange={event => { setCommand(event.target.value); setCaretPos(event.target.selectionStart); setMentionIndex(0) }}
      onClick={event => setCaretPos(event.currentTarget.selectionStart)}
      onKeyUp={event => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) setCaretPos(event.currentTarget.selectionStart) }}
      onKeyDown={handleKeyDown}
      aria-autocomplete={newIn ? undefined : 'list'}
      aria-controls={mentionOptions.length ? 'task-mentions' : undefined}
      aria-activedescendant={mentionOptions.length ? `task-mention-${mentionIndex}` : undefined}
    />
    {mentionOptions.length > 0 && <div id="task-mentions" className="task-mentions" role="listbox" aria-label={t('指派给仓库', 'Mention repository')}>
      {mentionOptions.map((node, index) => <button key={node.code} type="button" id={`task-mention-${index}`} role="option"
        aria-selected={index === mentionIndex} onMouseDown={e => e.preventDefault()} onClick={() => applyMention(node.code)} onMouseEnter={() => setMentionIndex(index)}>
        <AtSign size={14} /><strong>{node.code}</strong><span>{node.name}</span>
      </button>)}
    </div>}
    <div className="desk-compose-tools">
      {newIn ? <span className="compose-hint">{choice.hint}</span> : <label className="task-audience">
        {targetCode === 'ALL' ? <Users size={15} /> : <FolderGit2 size={15} />}<span>{targetLabel}</span><ChevronDown size={13} />
        <select aria-label={t('选择接收方', 'Choose audience')} value={targetCode} disabled={sending} onChange={e => {
          setTargetCode(e.target.value); setCaretPos(-1); textareaRef.current?.focus()
        }}>
          <option value="ALL">{t('全体仓库', 'All repositories')}</option>
          {invalidTarget && <option disabled value={targetCode}>{t('请重新选择', 'Select again')}</option>}
          {props.nodes.map(n => <option value={n.code} key={n.code}>@{n.code} · {n.name}</option>)}
        </select>
      </label>}
      {!newIn && <small className="note-delivery">{t('留言不关闭问题，不引导或启动回合', 'Notes do not answer questions, steer or start turns')}</small>}
      <button type="submit" className="desk-primary" disabled={!canSend} aria-label={newIn ? t('发起任务', 'Start task') : t('发送', 'Send')}>
        {newIn && t('发起任务', 'Start task')}{sending ? <Loader2 size={17} className="spin" /> : <ArrowUp size={17} />}
      </button>
    </div>
  </form>

  if (!newIn) return <div className="desk-dock">{form}</div>
  return <div className="desk-scroll">
    <div className="desk-start desk-enter">
      <button className="desk-quiet" onClick={onBack}><ArrowLeft size={15} />{t('返回', 'Back')}</button>
      <div className="compose-lead">
        <div><div className="desk-eyebrow">{newIn.code} · {t(newIn.name, newIn.nameEn || newIn.name)}</div>
          <h1>{t('新建任务', 'New task')}</h1></div>
        <img src="/art/relay-core.webp" width="114" height="114" alt="" />
      </div>
      <CommandChips choices={choices} intent={intent} onSelect={setIntent} />
      {form}
      <div className="task-example">
        {!command.trim() && <button onClick={() => { setCommand(choice.example); textareaRef.current?.focus() }}>
          <span>{t('试试', 'Try')}</span>{choice.example}<ArrowUpRight size={14} />
        </button>}
      </div>
      <section className="task-roster">
        <header><h2>{t('参与仓库', 'Repositories')}</h2><span className="desk-number">{props.nodes.length}</span>
          <button className="desk-link" onClick={() => onEditSpace?.(newIn)}><Pencil size={13} />{t('编辑空间', 'Edit space')}</button>
        </header>
        {props.nodes.map((n, i) => <div className="task-member" key={n.code}>
          <span className="repo-icon" data-tint={i % 4}><FolderGit2 size={17} /></span>
          <strong>{n.name}</strong><code>{n.code}</code><span className="member-engine">{n.agent?.name ?? n.project?.allowedHarnesses.join(' / ')}</span>
        </div>)}
      </section>
    </div>
  </div>
}
