import { useLayoutEffect, useRef, useState } from 'react'
import { ArrowDown, RotateCcw, Send } from 'lucide-react'
import { apiErrorMessage } from '../../api'
import { useLocale } from '../../LocaleContext'
import { useTabState } from '../../state/useTabState'
import type { ConversationEntry, ManagedSession, SpaceCommand } from '../../types'
import { plainState } from './plainLanguage'
import { applyMention, mentionQuery, mentionSuggestions, referencedProjects, removeProjectReference } from './relayModel'

interface ReadingAnchor {
  seq: number
  offset: number
}

function readAnchor(key: string): ReadingAnchor | undefined {
  try {
    const saved = sessionStorage.getItem(key)
    if (!saved) return
    const value = JSON.parse(saved) as ReadingAnchor
    if (Number.isSafeInteger(value.seq) && value.seq > 0 && Number.isFinite(value.offset)) return value
  } catch {
    return undefined
  }
}

export function useTimelineViewport(key: string, entries?: ConversationEntry[], revision?: string) {
  const anchorKey = `relay:v1:${key}:coordinator-position`
  const [initial] = useState(() => readAnchor(anchorKey))
  const restore = useRef(initial)
  const [reading, setReading] = useState(false)
  const viewport = useRef<HTMLDivElement>(null)
  const previous = useRef<{ first: number; offset: number }>(null)
  useLayoutEffect(() => {
    const list = viewport.current
    if (!list || !list.clientHeight) return
    const prior = previous.current
    const first = list.querySelector<HTMLElement>('.pm-entry')
    if (restore.current && first) {
      const saved = restore.current
      restore.current = undefined
      const anchor = list.querySelector<HTMLElement>(`.pm-entry[data-seq="${saved.seq}"]`)
      list.scrollTop = anchor ? anchor.offsetTop + saved.offset : list.scrollHeight
      setReading(list.scrollHeight - list.clientHeight - list.scrollTop > 32)
    } else if (prior && first && Number(first.dataset.seq) < prior.first) {
      const anchor = list.querySelector<HTMLElement>(`.pm-entry[data-seq="${prior.first}"]`)
      if (anchor) list.scrollTop += anchor.offsetTop - prior.offset
    } else if (!reading) list.scrollTop = list.scrollHeight
    previous.current = first ? { first: Number(first.dataset.seq), offset: first.offsetTop } : null
  }, [entries, reading, revision])
  const onScroll = () => {
    const list = viewport.current
    if (!list?.clientHeight || restore.current) return
    const browsing = list.scrollHeight - list.clientHeight - list.scrollTop > 32
    setReading(browsing)
    try {
      if (!browsing) return sessionStorage.removeItem(anchorKey)
      const items = list.querySelectorAll<HTMLElement>('.pm-entry')
      const anchor = Array.from(items).findLast(entry => entry.offsetTop <= list.scrollTop) ?? items[0]
      if (anchor) sessionStorage.setItem(anchorKey, JSON.stringify({ seq: Number(anchor.dataset.seq), offset: list.scrollTop - anchor.offsetTop }))
    } catch {
      return
    }
  }
  return { viewport, reading, onScroll, latest: () => setReading(false) }
}

interface DockProps {
  draftKey: string
  space?: boolean
  busy: boolean
  readOnly?: string
  sending: boolean
  error?: unknown
  job?: ManagedSession['job']
  reading: boolean
  onLatest: () => void
  canSend: (command: SpaceCommand) => boolean
  onSend: (command: SpaceCommand) => Promise<boolean>
  selectedProjects?: string[]
}

export function CoordinatorDock({ draftKey, space, busy, readOnly, sending, error, job, reading, onLatest, canSend, onSend, selectedProjects = [] }: DockProps) {
  const { t: translate, locale } = useLocale()
  const [draft, setDraft] = useTabState(draftKey, '')
  const [caret, setCaret] = useState(0)
  const [suggestIndex, setSuggestIndex] = useState(0)
  const [dismissed, setDismissed] = useState('')
  const area = useRef<HTMLTextAreaElement>(null)
  const ask = { kind: 'ask' as const, text: draft.trim() }
  const canAsk = !busy && canSend(ask)
  const found = mentionQuery(draft, caret)
  const mentionKey = found ? `${found.start}:${found.query}` : ''
  const suggestions = found && dismissed !== mentionKey && !space ? mentionSuggestions(selectedProjects, found.query) : []
  const references = referencedProjects(draft, selectedProjects)
  const chooseMention = (code: string) => {
    if (!found) return
    const applied = applyMention(draft, caret, code)
    setDraft(applied.text)
    setCaret(applied.caret)
    setSuggestIndex(0)
    setDismissed('')
    requestAnimationFrame(() => {
      const node = area.current
      if (!node) return
      node.focus()
      node.setSelectionRange(applied.caret, applied.caret)
    })
  }
  const updateCaret = (event: { currentTarget: HTMLTextAreaElement }) => {
    setCaret(event.currentTarget.selectionStart ?? event.currentTarget.value.length)
  }
  const submit = async (command: SpaceCommand) => {
    if (busy || readOnly || !canSend(command)) return
    if (await onSend(command)) {
      if (command.kind === 'ask') setDraft(current => current.trim() === command.text ? '' : current)
      onLatest()
    }
  }
  const activity = job?.kind === 'route' ? translate('选择项目', 'Selecting projects')
    : job?.kind === 'ask' ? space ? translate('跨任务问答', 'Space question') : translate('回答追问', 'Answering question')
    : translate('汇总进展', 'Preparing report')
  return <div className="pm-dock">
    <div className="pm-status" role="status" data-state={job?.state}>
      {job && <span>{activity} · {job.state === 'running' ? translate('协调员运行中', 'Coordinator running') : plainState(job.state, locale)}</span>}
      {!readOnly && job?.state === 'failed' && <button className="desk-outlined" disabled={busy} onClick={() => void submit({ kind: 'retry', jobId: job.id })}>
        <RotateCcw size={14} />{space ? translate('重试空间协调员', 'Retry space coordinator') : translate('重试协调员', 'Retry coordinator')}</button>}
      {reading && <button className="desk-link" onClick={onLatest}><ArrowDown size={15} />{translate('回到最新', 'Latest')}</button>}
    </div>
    {job?.error && <p role="alert">{job.error}</p>}
    {!!error && <p role="alert">{apiErrorMessage(error, locale)}</p>}
    {readOnly ? <p>{readOnly}</p> : <form onSubmit={event => {
      event.preventDefault()
      if (canAsk) void submit(ask)
    }}>
      {!!suggestions.length && <div className="pm-mentions" role="listbox" aria-label={translate('引用本次参与项目', 'Reference a selected project')}>
        {suggestions.map((code, index) => <button type="button" key={code} role="option" aria-selected={index === suggestIndex}
          className={index === suggestIndex ? 'is-active' : undefined} onMouseDown={event => event.preventDefault()}
          onClick={() => chooseMention(code)}>@{code}</button>)}
      </div>}
      <textarea ref={area} value={draft} maxLength={4000} rows={2} readOnly={sending}
        onChange={event => { setDraft(event.target.value); updateCaret(event); setSuggestIndex(0); setDismissed('') }}
        onClick={updateCaret} onKeyUp={updateCaret}
        aria-label={space ? translate('向空间协调员提问', 'Ask the space coordinator') : translate('向协调员提问', 'Ask the coordinator')}
        placeholder={space ? translate('询问本空间有哪些任务、进展或交付…', 'Ask about tasks, progress or deliveries in this space…')
          : translate('问进度、依据或交付情况…', 'Ask about progress, sources or delivery…')}
        onKeyDown={event => {
          if (!event.nativeEvent.isComposing && event.keyCode !== 229 && suggestions.length) {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              setSuggestIndex(index => (index + (event.key === 'ArrowDown' ? 1 : suggestions.length - 1)) % suggestions.length)
              return
            }
            if (event.key === 'Escape') {
              event.preventDefault()
              setDismissed(mentionKey)
              return
            }
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              chooseMention(suggestions[Math.min(suggestIndex, suggestions.length - 1)]!)
              return
            }
          }
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return
          event.preventDefault()
          if (canAsk) void submit(ask)
        }} />
      {!!references.length && <div className="pm-references" aria-label={translate('已引用项目', 'Referenced projects')}>
        {references.map(code => <span key={code} className="pm-reference">{translate('引用', 'References')} {code}
          <button type="button" aria-label={translate(`移除对 ${code} 的引用`, `Remove ${code} reference`)} disabled={sending}
            onClick={() => { setDraft(removeProjectReference(draft, code)); setCaret(draft.length) }}>×</button>
        </span>)}
      </div>}
      <footer><small>{space ? translate('只读查询，不派发任务', 'Read-only · No dispatch') : translate('追问不会授权开工', 'Questions never authorize work')}{!space && selectedProjects.length > 0 ? translate(' · @ 仅引用本次入选项目', ' · @ references selected projects only') : ''} · {draft.length}/4000</small>
        <button className="desk-primary" disabled={!canAsk} type="submit"><Send size={15} />{space ? translate('发送给空间协调员', 'Send to space coordinator') : translate('发送给协调员', 'Send to coordinator')}</button>
      </footer>
    </form>}
  </div>
}
