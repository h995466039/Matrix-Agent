import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { plainMessage } from './plain-language.js'
import type { RelayDatabase } from '../db.js'
import type { MissionThread } from '../types.js'
import type { MissionPlanService } from './plans.js'
import { recordDirectionContext } from './direction-receipts.js'
import { messageTopic } from './shared.js'

const MAX_BYTES = 64 * 1024
const MAX_POSTS = 32
const MAX_INBOX = 120

interface Channel {
  runId: string
  thread: MissionThread
  peers: Map<string, MissionThread>
  directory: string
  out: string
  inboxFd: number
  sequence: number
  sent: number
  received: number
  reported: boolean
  key: string
}

/** Only intentional public notes are streamed. Never mirror stdout, tools, or
 * private reasoning. Each run gets fresh names, even when a worktree is reused.
 * The live inbox is an optional preview: only the normal turn context advances
 * the durable delivery cursor. Writing a file is not a read receipt. */
export class LiveChannel {
  private readonly channels = new Map<string, Channel>()
  private timer?: NodeJS.Timeout

  constructor(
    private readonly db: RelayDatabase,
    private readonly plans: Pick<MissionPlanService, 'createMessage'>,
    private readonly warn: (runId: string, detail: string) => void,
  ) {}

  start(runId: string, worktree: string, thread: MissionThread, roster: MissionThread[]) {
    this.finish(runId, false)
    const directory = path.join(worktree, '.relay')
    if (fs.realpathSync.native(directory) !== directory) throw new Error('Unexpected collaboration folder')
    const key = randomUUID()
    const out = `updates-${key}.jsonl`
    const inbox = `inbox-${key}.jsonl`
    const latest = this.db.prepare('SELECT MAX(seq) AS seq FROM mission_messages WHERE mission_id = ?')
      .get(thread.missionId) as { seq: number | null }
    fs.writeFileSync(path.join(directory, out), '', { flag: 'wx', mode: 0o600 })
    const inboxFd = fs.openSync(path.join(directory, inbox), 'wx', 0o600)
    this.channels.set(runId, {
      runId, thread, peers: new Map(roster.map(t => [t.projectCode.toUpperCase(), t])),
      directory, out, inboxFd, sequence: Number(latest.seq ?? 0), sent: 0, received: 0, reported: false, key,
    })
    if (!this.timer) {
      this.timer = setInterval(() => {
        for (const ch of this.channels.values()) {
          try {
            const row = this.db.prepare('SELECT state FROM runs WHERE id = ?').get(ch.runId)
            if (row?.state !== 'running') {
              this.finish(ch.runId, row?.state === 'waiting')
              continue
            }
            this.publish(ch, false)
            this.deliver(ch)
          } catch {
            this.report(ch, '公开消息通道暂不可用；仍可使用回合结束时的消息。')
          }
        }
      }, 650)
      this.timer.unref()
    }
    return { send: `.relay/${out}`, receive: `.relay/${inbox}` }
  }

  private report(ch: Channel, detail: string) {
    if (ch.reported) return
    ch.reported = true
    this.warn(ch.runId, detail)
  }

  private publish(ch: Channel, final: boolean) {
    if (ch.sent >= MAX_POSTS) return
    const file = path.join(ch.directory, ch.out)
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES || fs.realpathSync.native(file) !== file) {
      this.report(ch, '只接收本轮公开消息文件，最大 64 KiB。')
      return
    }
    if (!stat.size) return
    const fd = fs.openSync(file, 'r')
    const buffer = Buffer.alloc(stat.size)
    try {
      const opened = fs.fstatSync(fd)
      if (opened.ino !== stat.ino || opened.dev !== stat.dev || opened.nlink !== 1 || !opened.isFile()) return
      if (fs.readSync(fd, buffer, 0, stat.size, 0) !== stat.size) return
    } finally { fs.closeSync(fd) }
    const lines = buffer.toString('utf8').split('\n')
    if (!final) lines.pop() // an incomplete JSON line will be retried on the next tick
    for (; ch.sent < Math.min(lines.length, MAX_POSTS); ch.sent++) {
      const line = lines[ch.sent]!.trim()
      if (!line) continue
      let note: unknown
      try { note = JSON.parse(line) } catch { this.report(ch, '有一条公开进展格式错误，已忽略。'); continue }
      if (!note || typeof note !== 'object' || Array.isArray(note)) continue
      const { to, body, topic } = note as Record<string, unknown>
      const target = typeof to === 'string' ? ch.peers.get(to.toUpperCase()) : undefined
      const plain = typeof body === 'string' ? plainMessage(body) : undefined
      if (plain?.removedCode) this.report(ch, '公开进展里的代码或日志已删除，请只写结论和影响。')
      if (plain?.jargon.length) this.report(ch, `公开进展仍含技术词（${plain.jargon.join(', ')}），请换成日常说法。`)
      if ((to !== '*' && !target) || target?.id === ch.thread.id || !plain?.text ||
          plain.text.length > 480) {
        this.report(ch, '进展需要指定本任务内的其他仓库或 *，正文限 480 字。')
        continue
      }
      this.plans.createMessage({
        missionId: ch.thread.missionId, threadId: ch.thread.id, authorType: 'agent',
        authorName: `${ch.thread.harness} ${ch.thread.role}`, toThreadId: target?.id,
        type: 'note', topic: messageTopic(typeof topic === 'string' ? topic : undefined, plain.text), body: plain.text,
        requiresHuman: false, round: 0, sourceKey: `live:${ch.key}:${ch.sent}`,
        context: { origin: 'live', runId: ch.runId,
          ...(plain.removedCode || plain.jargon.length
            ? { style: { ...(plain.removedCode ? { removedCode: true } : {}), ...(plain.jargon.length ? { jargon: plain.jargon.slice(0, 8) } : {}) } }
            : {}) },
      })
    }
  }

  private deliver(ch: Channel) {
    if (ch.received >= MAX_INBOX) return
    const rows = this.db.prepare(`SELECT m.seq, m.id, m.type, m.author_type AS authorType, p.code AS sender,
      CASE WHEN m.source_key LIKE 'control:%' AND m.type = 'decision' AND m.author_type = 'human'
        THEN json_extract(m.context_json, '$.decisionId') END AS directionId,
      m.topic, m.body, m.created_at AS createdAt FROM mission_messages m
      LEFT JOIN mission_threads t ON t.id = m.thread_id LEFT JOIN projects p ON p.id = t.project_id
      WHERE m.mission_id = ? AND m.seq > ? AND (m.thread_id IS NULL OR m.thread_id <> ?)
      AND (m.to_thread_id = ? OR m.to_thread_id IS NULL) AND m.type <> 'escalation'
      ORDER BY m.seq LIMIT ?`).all(ch.thread.missionId, ch.sequence, ch.thread.id, ch.thread.id, MAX_INBOX - ch.received)
    for (const row of rows) {
      fs.writeSync(ch.inboxFd, `${JSON.stringify(row)}\n`)
      if (typeof row.directionId === 'string') {
        recordDirectionContext(this.db, ch.thread, ch.runId, [row.directionId], true)
      }
      ch.sequence = Number(row.seq)
      ch.received++
    }
  }

  finish(runId: string, flush: boolean) {
    const ch = this.channels.get(runId)
    if (!ch) return
    this.channels.delete(runId)
    try { if (flush) this.publish(ch, true) } catch { this.report(ch, '未能读取最后一批公开进展。') }
    finally { fs.closeSync(ch.inboxFd) }
    if (!this.channels.size) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  close() {
    for (const id of this.channels.keys()) this.finish(id, false)
  }
}
