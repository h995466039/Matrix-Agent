import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import type { MissionIntent } from '../types'
import { filterMentionOptions, insertMention, matchMention } from './mentions'
import { useTabState } from './useTabState'

export type SendCommand = (text: string, target: string, newTask: boolean, intent: MissionIntent, managedKey?: string) => Promise<boolean>

interface ComposerOptions<T> {
  draftKey: string
  nodes: T[]
  isNewTaskMode: boolean
  busy: boolean
  onSubmitCommand: SendCommand
}

const emptyDrafts: Record<string, string> = {}

export function useCommandComposer<T extends { code: string }>({
  draftKey, nodes, isNewTaskMode, busy, onSubmitCommand,
}: ComposerOptions<T>) {
  const [targetCode, setTargetCode] = useTabState(`${draftKey}:recipient`, 'ALL')
  const [intent, setIntent] = useTabState<MissionIntent>(`${draftKey}:intent`, 'build')
  const [drafts, setDrafts] = useTabState(`${draftKey}:drafts`, emptyDrafts)
  const target = isNewTaskMode ? `create:${intent}` : `note:${targetCode}`
  const command = drafts[target] ?? ''
  const setCommand = (value: string) => setDrafts(current => {
    const next = { ...current }
    if (value) next[target] = value
    else delete next[target]
    return Object.keys(next).length ? next : emptyDrafts
  })
  const [sending, setSending] = useState(false)
  const [caretPos, setCaretPos] = useState(-1)
  const [mentionIndex, setMentionIndex] = useState(0)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const pendingCaret = useRef<number | null>(null)
  // Move the caret immediately after React commits the controlled value. A
  // later animation frame could otherwise reposition it after the next key.
  useLayoutEffect(() => {
    const caret = pendingCaret.current
    if (caret === null) return
    pendingCaret.current = null
    textareaRef.current?.focus()
    textareaRef.current?.setSelectionRange(caret, caret)
  })
  const mention = isNewTaskMode ? null : matchMention(command, caretPos)
  const mentionOptions = filterMentionOptions(nodes, mention?.query ?? null)
  const invalidTarget = targetCode !== 'ALL' && !nodes.some(node => node.code === targetCode)
  const canSend = !busy && !sending && !invalidTarget && !!command.trim()

  useEffect(() => {
    const ta = textareaRef.current
    if (!ta) return
    ta.style.height = 'auto'
    ta.style.height = `${Math.min(190, ta.scrollHeight)}px`
  }, [command])

  useEffect(() => {
    const handleKey = (event: globalThis.KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return
      if (document.querySelector('dialog[open], [role="dialog"], .wr-drawer')) return
      event.preventDefault()
      textareaRef.current?.focus()
    }
    document.addEventListener('keydown', handleKey)
    return () => document.removeEventListener('keydown', handleKey)
  }, [])

  const applyMention = (code: string) => {
    if (!mention) return
    const inserted = insertMention(command, caretPos, mention.start, code)
    const destination = `note:${code}`
    const restored = destination !== target && drafts[destination]
    if (!restored) setDrafts(current => {
      const next = { ...current }
      delete next[target]
      next[destination] = inserted.text
      return next
    })
    setTargetCode(code)
    const caret = restored ? restored.length : inserted.caret
    setCaretPos(caret)
    setMentionIndex(0)
    pendingCaret.current = caret
  }

  const submitCommand = async () => {
    if (!canSend) return
    setSending(true)
    try {
      if (!await onSubmitCommand(command.trim(), targetCode, isNewTaskMode, intent)) return
      setDrafts(current => {
        if (current[target] !== command) return current
        const next = { ...current }
        delete next[target]
        return Object.keys(next).length ? next : emptyDrafts
      })
      setCaretPos(-1)
    } finally {
      setSending(false)
    }
  }

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    void submitCommand()
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (mentionOptions.length > 0) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const delta = event.key === 'ArrowDown' ? 1 : -1
        setMentionIndex((index) => (index + delta + mentionOptions.length) % mentionOptions.length)
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        const option = mentionOptions[Math.min(mentionIndex, mentionOptions.length - 1)]
        if (option) applyMention(option.code)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setCaretPos(-1)
        return
      }
    }
    if (event.key === 'Enter' && !event.shiftKey && (!window.matchMedia('(pointer: coarse)').matches || event.ctrlKey || event.metaKey)) {
      event.preventDefault()
      void submitCommand()
    }
  }

  return {
    command, setCommand, targetCode, setTargetCode, intent, setIntent, sending, canSend,
    textareaRef, invalidTarget, setCaretPos, mentionIndex, setMentionIndex, mentionOptions,
    applyMention, handleFormSubmit, handleKeyDown,
  }
}
