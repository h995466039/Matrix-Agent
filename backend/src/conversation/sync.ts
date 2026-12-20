import { writeMissionArchive } from '../archive/mission.js'
import type { RelayDatabase } from '../db.js'
import type { RuntimeEnvironment } from '../env.js'
import type { EventBus } from '../events.js'
import { nowIso } from '../util.js'

export function startConversationSync(
  db: RelayDatabase,
  env: Pick<RuntimeEnvironment, 'dataDir' | 'authToken'>,
  events: EventBus,
  logger: { warn: (obj: unknown, message: string) => void },
) {
  const pendingNotifications = db.prepare(`SELECT mission_id, high_water FROM conversations
    WHERE high_water > notified_seq ORDER BY high_water LIMIT 100`)
  const notified = db.prepare(`UPDATE conversations SET notified_seq = ? WHERE mission_id = ?`)
  const pendingArchives = db.prepare(`SELECT mission_id, target_seq, failures FROM archive_checkpoints
    WHERE target_seq > through_seq AND (retry_at IS NULL OR retry_at <= ?) ORDER BY target_seq LIMIT 8`)
  const archived = db.prepare(`UPDATE archive_checkpoints SET through_seq = ?, synced_at = ?,
    failures = 0, retry_at = NULL WHERE mission_id = ?`)
  const failed = db.prepare(`UPDATE archive_checkpoints SET failures = failures + 1, retry_at = ? WHERE mission_id = ?`)

  function notify(missionId: string, highWater: number) {
    events.emitTransient('conversation.updated', { missionId, highWater }, { missionId })
  }

  function publish() {
    const changed = pendingNotifications.all()
    if (!changed.length) return
    for (const row of changed) notify(String(row.mission_id), Number(row.high_water))
    db.transaction(() => {
      for (const row of changed) notified.run(row.high_water!, row.mission_id!)
    })
  }

  async function archiveBatch() {
    const pending = pendingArchives.all(nowIso())
    await Promise.all(pending.map(async row => {
      const missionId = String(row.mission_id)
      const highWater = Number(row.target_seq)
      try {
        await writeMissionArchive(db, env.dataDir, missionId, highWater, env.authToken)
        archived.run(highWater, nowIso(), missionId)
      } catch (error) {
        const delay = Math.min(60_000, 1000 * 2 ** Number(row.failures))
        failed.run(new Date(Date.now() + delay).toISOString(), missionId)
        logger.warn({ missionId, highWater, delay, err: error }, 'Offline archive delayed, will retry')
      }
      notify(missionId, highWater)
    }))
    return pending.length
  }

  let writing: Promise<void> | undefined
  let nextArchive = 0
  const timer = setInterval(() => {
    try {
      publish()
      if (!writing && Date.now() >= nextArchive) {
        nextArchive = Date.now() + 1000
        writing = archiveBatch().then(count => {
          if (count === 8) nextArchive = 0
        }).catch(error => logger.warn({ err: error }, 'Conversation archive checkpoint failed'))
          .finally(() => { writing = undefined })
      }
    } catch (error) {
      logger.warn({ err: error }, 'Conversation notification delayed')
    }
  }, 250)
  timer.unref()

  return async () => {
    clearInterval(timer)
    await writing
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && await archiveBatch() === 8) continue
  }
}
