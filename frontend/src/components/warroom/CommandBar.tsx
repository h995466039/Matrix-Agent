import { ArrowUp, AtSign, ChevronDown, Loader2, Sparkles, Users } from 'lucide-react'
import type { Dispatch, RefObject, SetStateAction } from 'react'
import { useLocale } from '../../LocaleContext'
import type { Space } from '../../types'
import { agentPortrait } from '../AgentBadge'
import type { PositionedNode } from './orbitLayout'

interface CommandBarProps {
  command: string
  setCommand: (value: string) => void
  setCaretPos: Dispatch<SetStateAction<number>>
  setMentionIndex: Dispatch<SetStateAction<number>>
  sending: boolean
  targetCode: string
  setTargetCode: (code: string) => void
  mentionIndex: number
  mentionOptions: PositionedNode[]
  applyMention: (code: string) => void
  handleFormSubmit: (event: React.FormEvent<HTMLFormElement>) => void
  handleKeyDown: (event: React.KeyboardEvent<HTMLTextAreaElement>) => void
  audienceOpen: boolean
  setAudienceOpen: Dispatch<SetStateAction<boolean>>
  nodes: PositionedNode[]
  isNewTaskMode: boolean
  compactLayout: boolean
  space: Space | undefined
  textareaRef: RefObject<HTMLTextAreaElement | null>
}

/**
 * The command bar markup: audience picker, textarea, @mention list and send
 * button. All behaviour comes from useCommandComposer + useAudiencePicker; this
 * component only renders and forwards events.
 */
export function CommandBar({
  command,
  setCommand,
  setCaretPos,
  setMentionIndex,
  sending,
  targetCode,
  setTargetCode,
  mentionIndex,
  mentionOptions,
  applyMention,
  handleFormSubmit,
  handleKeyDown,
  audienceOpen,
  setAudienceOpen,
  nodes,
  isNewTaskMode,
  compactLayout,
  space,
  textareaRef,
}: CommandBarProps) {
  const { t } = useLocale()

  return (
    <form className="wr-command-bar" onSubmit={handleFormSubmit}>
      {!isNewTaskMode && nodes.length > 0 ? (
        <div className="wr-audience">
          <button
            type="button"
            className={`wr-audience__trigger ${audienceOpen ? 'is-open' : ''}`}
            onClick={() => setAudienceOpen((open) => !open)}
            aria-haspopup="listbox"
            aria-expanded={audienceOpen}
            aria-label={t('选择接收方', 'Choose audience')}
          >
            {targetCode === 'ALL' ? <Users size={13} /> : <AtSign size={13} />}
            <span>{targetCode === 'ALL' ? t('全体', 'All') : `@${targetCode}`}</span>
            <ChevronDown size={12} />
          </button>
          {audienceOpen ? (
            <div className="wr-audience__menu" role="listbox">
              <button
                type="button"
                role="option"
                aria-selected={targetCode === 'ALL'}
                className={`wr-audience__option ${targetCode === 'ALL' ? 'is-active' : ''}`}
                onClick={() => {
                  setTargetCode('ALL')
                  setAudienceOpen(false)
                  textareaRef.current?.focus()
                }}
              >
                <span className="wr-audience__mark is-all">
                  <Users size={13} />
                </span>
                <span className="wr-audience__copy">
                  <strong>{t('全体仓库', 'Everyone')}</strong>
                  <span>{t('广播给所有 Agent', 'Broadcast to all agents')}</span>
                </span>
              </button>
              {nodes.map((node) => {
                const portrait = agentPortrait(node.agent?.id)
                return (
                  <button
                    key={node.code}
                    type="button"
                    role="option"
                    aria-selected={targetCode === node.code}
                    className={`wr-audience__option ${
                      targetCode === node.code ? 'is-active' : ''
                    }`}
                    onClick={() => {
                      setTargetCode(node.code)
                      setAudienceOpen(false)
                      textareaRef.current?.focus()
                    }}
                  >
                    <span
                      className={`wr-audience__mark ${
                        node.agent ? `is-${node.agent.accent}` : 'is-all'
                      }`}
                    >
                      {portrait ? <img src={portrait} alt="" /> : node.code.slice(0, 2)}
                    </span>
                    <span className="wr-audience__copy">
                      <strong className="mono">@{node.code}</strong>
                      <span>{node.statusLabel}</span>
                    </span>
                    <span className={`wr-dot wr-dot--${node.tone}`} aria-hidden="true" />
                  </button>
                )
              })}
            </div>
          ) : null}
        </div>
      ) : (
        <span className="pill pill--cyan wr-command-new" style={{ flexShrink: 0 }}>
          <Sparkles size={11} />
          {t('新需求', 'New')}
        </span>
      )}

      <textarea
        ref={textareaRef}
        rows={1}
        className="wr-command-textarea"
        value={command}
        onChange={(event) => {
          setCommand(event.target.value)
          setCaretPos(event.target.selectionStart ?? event.target.value.length)
          setMentionIndex(0)
        }}
        onKeyUp={(event) =>
          setCaretPos(event.currentTarget.selectionStart ?? event.currentTarget.value.length)
        }
        onClick={(event) =>
          setCaretPos(event.currentTarget.selectionStart ?? event.currentTarget.value.length)
        }
        onKeyDown={handleKeyDown}
        placeholder={
          isNewTaskMode
            ? compactLayout
              ? t('描述新需求…', 'Describe a requirement…')
              : t(
                  `在「${space?.name ?? ''}」描述新需求（Enter 发送，Shift+Enter 换行）…`,
                  `Describe a requirement in ${space?.nameEn || space?.name || ''}…`,
                )
            : targetCode === 'ALL'
              ? compactLayout
                ? t('说句话，或用 @ 指派仓库…', 'Message the room or @ a repo…')
                : t(
                    '跟大家说句话，@ 某个仓库可单独指派（Enter 发送）…',
                    'Send guidance or broadcast, @ a repo to target it…',
                  )
              : t(`直接告诉 @${targetCode} 怎么调整…`, `Guide @${targetCode} directly…`)
        }
        disabled={sending}
        aria-autocomplete="list"
        aria-expanded={mentionOptions.length > 0}
      />

      {mentionOptions.length > 0 ? (
        <div className="wr-mention" role="listbox">
          <div className="wr-mention__hint mono-label">{t('指派给仓库', 'Mention a repo')}</div>
          {mentionOptions.map((node, index) => {
            const portrait = agentPortrait(node.agent?.id)
            return (
              <button
                key={node.code}
                type="button"
                role="option"
                aria-selected={index === mentionIndex}
                className={`wr-mention__option ${index === mentionIndex ? 'is-active' : ''}`}
                onMouseDown={(event) => {
                  event.preventDefault()
                  applyMention(node.code)
                }}
                onMouseEnter={() => setMentionIndex(index)}
              >
                <span
                  className={`wr-audience__mark ${node.agent ? `is-${node.agent.accent}` : 'is-all'}`}
                >
                  {portrait ? <img src={portrait} alt="" /> : node.code.slice(0, 2)}
                </span>
                <strong className="mono">@{node.code}</strong>
                <span className="wr-mention__state">{node.statusLabel}</span>
                <span className={`wr-dot wr-dot--${node.tone}`} aria-hidden="true" />
              </button>
            )
          })}
        </div>
      ) : null}

      <button
        type="submit"
        className={`wr-send-btn ${command.trim() ? 'is-ready' : ''}`}
        disabled={sending || !command.trim()}
        aria-label={t('发送', 'Send')}
      >
        {sending ? <Loader2 size={15} className="spin" /> : <ArrowUp size={16} />}
      </button>
    </form>
  )
}