import type { Harness } from '../types.js'
import { redactPublicText } from './public-text.js'

type ProtocolRecord = Record<string, unknown>
type OutputState = 'partial' | 'final'
type OutputSink = (part: number, body: string, state: OutputState, group: number) => void

function record(value: unknown): ProtocolRecord | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as ProtocolRecord
}

function publicRole(value: ProtocolRecord | undefined): boolean {
  return value?.role === undefined || value.role === 'assistant'
}

function textContent(value: unknown): string {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value.flatMap(item => {
    const part = record(item)
    return part?.type === 'text' && publicRole(part) && typeof part.text === 'string' ? [part.text] : []
  }).join('\n')
}

function publicFragment(harness: Harness, event: ProtocolRecord) {
  const type = event.type ?? event.event
  const message = record(event.message)
  if (!publicRole(event) || !publicRole(message) || event.error || event.tool) return
  if (harness === 'PI') {
    if (type === 'message_update') {
      const update = record(event.assistantMessageEvent)
      if (update?.type !== 'text_delta' || typeof update.delta !== 'string' ||
          !publicRole(record(update.partial))) return
      return { text: update.delta, index: update.contentIndex, final: false }
    }
    if (type !== 'message_end' || message?.role !== 'assistant' || message.errorMessage ||
        (message.stopReason && message.stopReason !== 'stop')) return
    return { text: textContent(message.content), final: true }
  }

  const final = type === 'final' || (harness === 'OPENCODE' && (type === 'result' || type === 'done'))
  if (!final && type !== 'text') return
  const part = record(event.part) ?? record(event.data)
  if (part && (part.type !== 'text' || !publicRole(part) || part.ignored || part.synthetic)) return
  const reason = record(event.reason)
  const outcome = reason?.kind ?? reason?.status ?? event.reason
  if (final && (reason?.error || (outcome && !/^(completed?|success|succeeded|done|finished|end_turn|stop)$/i.test(String(outcome))))) return
  const text = textContent(part?.text ?? event.text ?? event.content) ||
    (message?.role === 'assistant' ? textContent(message.content ?? message.text) : '') ||
    (final && typeof event.message === 'string' ? event.message : '')
  return { text, final }
}

export class PublicOutputCapture {
  private pending = ''
  private sent = ''
  private group = 1
  private part = 0
  private messageId?: string
  private readonly seenPackets = new WeakSet<ProtocolRecord>()
  private readonly finalIds = new Set<string>()
  private index?: number
  private timer?: NodeJS.Timeout

  constructor(
    private readonly harness: Harness,
    private readonly sink: OutputSink,
    private readonly authToken: string,
    private readonly report: (error: unknown) => void,
  ) {}

  accept(event: ProtocolRecord): void {
    if (this.seenPackets.has(event)) return
    const fragment = publicFragment(this.harness, event)
    if (!fragment?.text) {
      if (this.harness === 'PI' && (event.type ?? event.event) === 'message_end' && this.pending) this.finish(false)
      return
    }
    const message = record(event.message)
    const part = record(event.part)
    const id = event.messageId ?? event.messageID ?? message?.id ?? part?.messageID ?? part?.messageId
    const packetId = event.eventId ?? event.eventID ?? event.id ?? id
    const finalId = fragment.final && (typeof packetId === 'string' || typeof packetId === 'number')
      ? String(packetId) : undefined
    if (finalId && this.finalIds.has(finalId)) return
    if (typeof id === 'string' && id) {
      if (this.messageId && this.messageId !== id) this.finish(true)
      this.messageId = id
    }
    if (fragment.final) {
      if (this.pending && !fragment.text.startsWith(this.pending) && !this.pending.endsWith(fragment.text)) {
        this.finish(false)
      }
      if (!this.pending.endsWith(fragment.text)) this.pending = fragment.text
      this.finish(true)
      if (finalId) this.finalIds.add(finalId)
      this.seenPackets.add(event)
      return
    }
    if (typeof fragment.index === 'number') {
      if (this.index !== undefined && this.index !== fragment.index) this.pending += '\n'
      this.index = fragment.index
    }
    this.pending += fragment.text
    this.seenPackets.add(event)
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined
        try {
          this.publish('partial')
        } catch (error) {
          this.report(error)
        }
      }, 750)
      this.timer.unref()
    }
  }

  finish(completed: boolean): void {
    clearTimeout(this.timer)
    this.timer = undefined
    this.publish(completed ? 'final' : 'partial')
    if (this.sent) this.group++
    this.pending = ''
    this.sent = ''
    this.index = undefined
    this.messageId = undefined
  }

  private publish(state: OutputState): void {
    if (!this.pending) return
    const safe = redactPublicText(this.pending, this.authToken, state === 'partial')
    const body = safe.startsWith(this.sent) ? safe.slice(this.sent.length) : safe
    if (!body.trim() && !(state === 'final' && this.sent)) return
    this.sink(this.part + 1, body, state, this.group)
    this.part++
    this.sent = safe
  }
}
