import { useState, type FormEvent, type KeyboardEvent, type RefObject } from 'react'
import type { MissionIntent } from '../types'
import { filterMentionOptions, insertMention, matchMention } from './mentions'

interface ComposerOptions<T extends { code: string }> {
  nodes: T[]
  textareaRef: RefObject<HTMLTextAreaElement | null>
  isNewTaskMode: boolean
  composeNewTaskMode: boolean
  onSetComposeNewTaskMode: (next: boolean) => void
  onSubmitCommand: (
    text: string,
    targetCode: string,
    asNewTask: boolean,
    intent: MissionIntent,
  ) => Promise<void>
}

/**
 * Command composer domain: draft text, audience target, intent, send state,
 * caret tracking and the @mention interaction (arrows/tab/escape/enter).
 * The form markup and the textarea ref stay with the canvas.
 */
export function useCommandComposer<T extends { code: string }>({
  nodes,
  textareaRef,
  isNewTaskMode,
  composeNewTaskMode,
  onSetComposeNewTaskMode,
  onSubmitCommand,
}: ComposerOptions<T>) {
  const [command, setCommand] = useState('')
  const [targetCode, setTargetCode] = useState('ALL')
  const [newTaskIntent, setNewTaskIntent] = useState<MissionIntent>('build')
  const [sending, setSending] = useState(false)
  const [caretPos, setCaretPos] = useState(0)
  const [mentionIndex, setMentionIndex] = useState(0)

  const mention = matchMention(command, caretPos)
  const mentionOptions = filterMentionOptions(nodes, mention?.query ?? null)

  const applyMention = (code: string) => {
    if (!mention) return
    const inserted = insertMention(command, caretPos, mention.start, code)
    setCommand(inserted.text)
    setTargetCode(code)
    setCaretPos(inserted.caret)
    setMentionIndex(0)
    requestAnimationFrame(() => {
      const element = textareaRef.current
      if (!element) return
      element.focus()
      element.setSelectionRange(inserted.caret, inserted.caret)
    })
  }

  const submitCommand = async () => {
    const clean = command.trim()
    if (!clean || sending) return
    setSending(true)
    try {
      await onSubmitCommand(clean, targetCode, isNewTaskMode, newTaskIntent)
      setCommand('')
      if (composeNewTaskMode) onSetComposeNewTaskMode(false)
    } finally {
      setSending(false)
    }
  }

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    void submitCommand()
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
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
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      void submitCommand()
    }
  }

  return {
    command,
    setCommand,
    targetCode,
    setTargetCode,
    newTaskIntent,
    setNewTaskIntent,
    sending,
    caretPos,
    setCaretPos,
    mentionIndex,
    setMentionIndex,
    mentionOptions,
    applyMention,
    submitCommand,
    handleFormSubmit,
    handleKeyDown,
  }
}