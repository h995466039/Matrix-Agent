import type { RelayDatabase } from '../db.js'
import type { ThreadHealth } from '../types.js'

/** Include all non-terminal threads, not just turns on the first bootstrap page.
 * Aggregate messages separately so a question cannot multiply run counts. */
export function threadHealth(db: RelayDatabase): ThreadHealth[] {
  const rows = db.prepare(`WITH active AS (
    SELECT t.id, t.mission_id, p.code, t.turn_budget + 2 * t.round_grants AS allowance
    FROM mission_threads t JOIN missions m ON m.id=t.mission_id JOIN projects p ON p.id=t.project_id
    WHERE m.phase NOT IN ('completed','canceled') AND m.status NOT IN ('completed','canceled')
  ), usage AS (
    SELECT r.thread_id, COUNT(*) AS used,
      SUM(CASE WHEN r.state='running' THEN MAX(0,unixepoch()-unixepoch(r.started_at))
        WHEN r.state='queued' THEN 0 ELSE r.elapsed_seconds END) AS seconds,
      MAX(CASE WHEN r.state='running' THEN unixepoch()-unixepoch(COALESCE(NULLIF(r.last_output_at,''),r.started_at)) ELSE 0 END) AS idle,
      MAX(CASE WHEN r.state='queued' AND COALESCE(r.turn_state,'') <> 'pending_dependency' THEN unixepoch()-unixepoch(r.created_at) ELSE 0 END) AS queued
    FROM runs r JOIN active a ON a.id=r.thread_id GROUP BY r.thread_id
  ), topics AS (
    SELECT q.thread_id, COUNT(*) AS repetitions,
      MAX(CASE WHEN q.state='pending' THEN unixepoch()-unixepoch(q.created_at) ELSE 0 END) AS waiting,
      SUM(q.state='pending') AS open
    FROM mission_messages q JOIN active a ON a.id=q.thread_id
    WHERE q.type='question' AND q.author_type='agent' GROUP BY q.thread_id,COALESCE(NULLIF(q.topic,''),q.body)
  ), questions AS (
    SELECT thread_id, MAX(waiting) AS waiting,MAX(CASE WHEN open>0 THEN repetitions ELSE 0 END) AS repetitions
    FROM topics GROUP BY thread_id
  )
  SELECT a.mission_id AS missionId,a.code AS projectCode,a.allowance AS 'limit',COALESCE(u.used,0) AS used,
    MAX(0,COALESCE(u.seconds,0)) AS elapsedSeconds,MAX(0,COALESCE(u.idle,0)) AS idleSeconds,
    MAX(0,COALESCE(u.queued,0)) AS queueSeconds,MAX(0,COALESCE(q.waiting,0)) AS waitingSeconds,
    COALESCE(q.repetitions,0) AS repeatedQuestions
  FROM active a LEFT JOIN usage u ON u.thread_id=a.id LEFT JOIN questions q ON q.thread_id=a.id
  ORDER BY a.mission_id,a.code`).all() as unknown as Omit<ThreadHealth, 'signals'>[]
  return rows.map(row => {
    const signals: ThreadHealth['signals'] = []
    if (row.idleSeconds >= 120) signals.push('quiet')
    if (row.queueSeconds >= 300) signals.push('queue')
    if (row.waitingSeconds >= 600) signals.push('question')
    if (row.repeatedQuestions >= 3) signals.push('repeat')
    if (row.used >= Math.ceil(row.limit * .8)) signals.push('budget')
    return { ...row, signals }
  })
}
