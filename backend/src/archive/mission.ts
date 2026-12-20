import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { loadDeliveries } from '../collaboration/delivery.js'
import { getDispatchHold } from '../collaboration/dispatch-control.js'
import { listSteps } from '../collaboration/steps-store.js'
import { listCollaborationCases } from '../collaboration-broker/index.js'
import { redactPublicText } from '../conversation/public-text.js'
import { readEntries } from '../conversation/reader.js'
import type { RelayDatabase } from '../db.js'
import type { ConversationEntry } from '../types/conversation.js'
import { missionAssignment } from '../assignment-store.js'
import { buildAcceptanceRequirements } from '../delivery/requirements.js'
import { nowIso, sha256 } from '../util.js'

const device = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

function safeSegment(value: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{0,95}$/i.test(value) && !device.test(value)
}

async function directory(root: string, ...parts: string[]): Promise<string> {
  let current = root
  for (const part of parts) {
    if (!safeSegment(part)) throw new Error('无效的档案目录标识。')
    current = path.join(current, part)
    try {
      await fs.mkdir(current, { mode: 0o700 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const stat = await fs.lstat(current)
    if (stat.isSymbolicLink() || !stat.isDirectory() || path.relative(current, await fs.realpath(current))) {
      throw new Error('档案目录不是独立的本地目录。')
    }
  }
  return current
}

async function replaceFile(dir: string, name: string, content: string): Promise<void> {
  const destination = path.join(dir, name)
  const existing = await fs.lstat(destination).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (existing && (!existing.isFile() || existing.nlink !== 1)) throw new Error('档案目标不是普通文件。')
  const temporary = path.join(dir, `.${randomUUID()}.tmp`)
  const handle = await fs.open(temporary, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(content, 'utf8')
    } finally {
      await handle.close()
    }
    await fs.rename(temporary, destination)
  } catch (error) {
    await fs.unlink(temporary).catch(() => {})
    throw error
  }
}

const kinds: Record<ConversationEntry['kind'], string> = {
  goal: '目标', mission: '任务', message: '消息', run: '执行', output: '公开输出',
  artifact: '产物', finalization: '结果归档', delivery: '交付决定',
  approval: '审批', step: '计划步骤',
}

function formatEntry(entry: ConversationEntry): string {
  const fields = [
    `#${entry.seq}`, entry.createdAt, kinds[entry.kind], entry.state, entry.author,
    entry.projectCode, entry.toProjectCode && `→ ${entry.toProjectCode}`,
    entry.runId && `${entry.runId} / 尝试 ${entry.attempt ?? '未知'}`,
    entry.sourceId, entry.parentId && `回复 ${entry.parentId}`, entry.topic,
    entry.evidenceSeqs?.length && `依据 ${entry.evidenceSeqs.map(seq => `#${seq}`).join('、')}`,
  ]
  return `${fields.filter(Boolean).join(' · ')}\n${entry.body}${entry.originalBody ? `\n原文：${entry.originalBody}` : ''}`
}

function readSnapshot(db: RelayDatabase, missionId: string, highWater: number) {
  const mission = db.prepare(`SELECT mission.space_id AS spaceId, mission.name, mission.brief, mission.phase,
      mission.status, mission.intent, conversation.coverage, latest.created_at AS lastEntryAt
    FROM missions mission JOIN conversations conversation ON conversation.mission_id = mission.id
    JOIN conversation_entries latest ON latest.mission_id = mission.id AND latest.seq = conversation.high_water
    WHERE mission.id = ? AND conversation.high_water = ?`).get(missionId, highWater) as {
    spaceId: string | null; name: string; brief: string; phase: string; status: string; intent: string; coverage: string; lastEntryAt: string
  } | undefined
  if (!mission) throw new Error('任务不存在或会话水位已变化。')
  const steps = db.prepare(`SELECT project.code, step.title, step.state, step.acceptance_state AS acceptance
    FROM mission_steps step JOIN projects project ON project.id = step.project_id
    WHERE step.mission_id = ? AND step.plan_id = (SELECT id FROM mission_plans WHERE mission_id = ? ORDER BY version DESC LIMIT 1)
    ORDER BY step.order_index`).all(missionId, missionId) as Array<{
      code: string; title: string; state: string; acceptance: string
    }>
  const waiting = db.prepare(`SELECT type, id FROM mission_messages WHERE mission_id = ?
    AND state = 'pending' AND type IN ('question', 'escalation')
    UNION ALL SELECT 'approval', id FROM approvals WHERE mission_id = ? AND state = 'pending'`)
    .all(missionId, missionId) as Array<{ type: string; id: string }>
  const hold = getDispatchHold(db, missionId)
  const delivery = loadDeliveries(db, [missionId]).get(missionId)
  const plan = db.prepare(`SELECT * FROM mission_plans WHERE mission_id = ? ORDER BY version DESC LIMIT 1`)
    .get(missionId) as { id: string; version: number; summary: string; state: string } | undefined
  const stepRows = listSteps(db, missionId).filter(step => !plan || step.planId === plan.id)
  const proposal = missionAssignment(db, missionId)
  const requirements = buildAcceptanceRequirements(db, missionId, stepRows, proposal, mission.brief)
  const report = db.prepare(`SELECT entry.seq, entry.body, entry.created_at, entry.metadata FROM conversation_entries entry
    WHERE entry.mission_id = ? AND entry.kind = 'message' AND entry.actor = 'coordinator'
      AND json_extract(entry.metadata, '$.state') = 'report' ORDER BY entry.seq DESC LIMIT 1`)
    .get(missionId) as { seq: number; body: string; created_at: string; metadata: string } | undefined
  const decision = db.prepare(`SELECT decision, reason, evidence_json, created_at FROM mission_decisions
    WHERE mission_id = ? AND subject_type = 'delivery' AND source = 'human' AND decision IN ('accepted','rework')
    ORDER BY rowid DESC LIMIT 1`).get(missionId) as {
      decision: string; reason: string; evidence_json: string; created_at: string
    } | undefined
  let deliveryRevision: string | undefined
  if (decision) {
    try {
      deliveryRevision = JSON.parse(decision.evidence_json).deliveryRevision
    } catch { /* Older decisions did not record a revision. */ }
  }
  if (!deliveryRevision && report) {
    try {
      deliveryRevision = JSON.parse(report.metadata).deliveryRevision
    } catch { /* Older reports did not record a revision. */ }
  }
  const artifactRows = db.prepare(`SELECT id, kind, run_id AS runId,
    size_bytes AS sizeBytes, checksum_sha256 AS sha256, storage_path AS storagePath FROM artifacts
    WHERE run_id IN (SELECT id FROM runs WHERE mission_id = ?) AND mission_id = ?`)
    .all(missionId, missionId) as Array<{
      id: string; kind: string; runId: string; sizeBytes: number; sha256: string; storagePath: string
    }>
  const cases = listCollaborationCases(db, missionId)
  const managed = db.prepare(`SELECT job.kind, job.state, job.error FROM coordinator_sessions session
    LEFT JOIN coordinator_jobs job ON job.mission_id = session.mission_id AND job.state IN ('queued','running','failed')
    WHERE session.mission_id = ?`).get(missionId)
  return { mission, steps, waiting, hold, delivery, artifactRows, cases, managed, plan, stepRows, requirements,
    report, decision, deliveryRevision }
}

export async function writeMissionArchive(
  db: RelayDatabase, dataDir: string, missionId: string, highWater: number, authToken?: string,
): Promise<void> {
  const { mission, steps, waiting, hold, delivery, artifactRows, cases, managed, plan, stepRows, requirements,
    report, decision, deliveryRevision } = db.transaction(
    () => readSnapshot(db, missionId, highWater),
  )
  const generatedAt = nowIso()
  const redact = (text: string) => redactPublicText(text, authToken)
  const block = (text: string) => redact(text).split(/\r\n?|\n|\u2028|\u2029/).map(line => `    ${line}`).join('\n')
  const stamp = block([
    `任务 ${missionId} · ${mission.name}`,
    `截至记录 #${highWater} · 最后记录 ${mission.lastEntryAt} · 快照生成 ${generatedAt}`,
    mission.coverage === 'partial' ? '历史记录可能不完整，缺失部分未知。' : '',
  ].filter(Boolean).join('\n'))
  const document = (title: string, sections: string[]) => `# ${title}\n\n${stamp}\n\n${sections.join('\n\n')}\n`
  const projects = new Map<string, string[]>()
  const latestRuns = new Map<string, ConversationEntry>()
  const latestJobs = new Map<string, ConversationEntry>()
  const transcript: string[] = []
  const coordinator: string[] = []
  const decisions: string[] = []
  const deliveryEvents: string[] = []
  const files = new Map(artifactRows.map(row => [row.id, row]))
  const artifacts = []
  for await (const entry of readEntries(db, missionId, highWater, authToken)) {
    const text = block(formatEntry(entry))
    transcript.push(text)
    for (const code of new Set([entry.projectCode, entry.toProjectCode])) {
      if (!code || code === '*') continue
      if (!projects.has(code)) projects.set(code, [])
      projects.get(code)!.push(text)
    }
    if (managed && (entry.kind === 'goal' || entry.kind === 'delivery' || entry.actor === 'coordinator' ||
        ['authorize','decide','ask','retry','error','takeover','project_note','handback'].includes(entry.state ?? ''))) coordinator.push(text)
    if (entry.kind === 'approval' || (entry.kind === 'message' && ['decision','escalation','authorize','decide','takeover','handback'].includes(entry.state ?? ''))) {
      decisions.push(text)
    }
    if (entry.kind === 'delivery') {
      decisions.push(text)
      deliveryEvents.push(text)
    }
    if (entry.kind === 'run' && entry.runId) latestRuns.set(entry.runId, entry)
    if (entry.kind === 'finalization' && entry.runId) latestJobs.set(entry.runId, entry)
    if (entry.kind !== 'artifact' || !entry.sourceId) continue
    const row = files.get(entry.sourceId)
    const file = row && path.basename(row.storagePath)
    const relativePath = row && file && safeSegment(row.runId) && file.startsWith(`${row.id}-`) &&
      path.basename(path.dirname(row.storagePath)) === row.runId ? `${row.runId}/${file}` : undefined
    artifacts.push({
      id: entry.sourceId, name: redact(entry.body), runId: entry.runId, attempt: entry.attempt,
      projectCode: entry.projectCode, kind: row?.kind, sha256: row?.sha256, sizeBytes: row?.sizeBytes,
      relativePath: relativePath && redact(relativePath),
    })
  }
  const active = [...latestRuns.values()].filter(run => !['passed', 'failed', 'canceled', 'completed'].includes(run.state ?? ''))
  const unfinished = [...latestJobs.values()].filter(job => job.state !== 'completed')
  const execution = mission.status === 'canceled' ? '已取消，进程退出情况需单独核实'
    : mission.status === 'blocked' ? '受阻'
    : active.length || unfinished.length ? '尚有未结束回合或归档作业'
    : mission.status === 'completed' && mission.phase === 'completed' ? '执行已结束，不代表已通过验收'
    : '尚未确认结束'
  const acceptance = delivery ? { pending: '待签收', accepted: '已签收', reworking: '返工中' }[delivery.state]
    : mission.intent === 'build' ? '未确认可签收的交付' : '非开发任务'
  const pending = waiting.map(item => `${item.type} · ${item.id}`)
  if (hold) pending.unshift(`新执行已暂缓 · ${hold.reason}`)
  if (managed?.state) pending.unshift(`协调员 · ${managed.kind} · ${managed.state} · ${managed.error || '快照时尚未确认结果'}`)
  for (const item of cases) {
    if (item.state !== 'resolved') pending.push(`${item.blocking ? '阻断' : '协作'} · ${item.state} · ${item.requesterProjectCode} → ${item.targetProjectCode} · ${item.purpose}`)
  }
  const status = document('任务状态 · 离线快照', [
    '只反映上述序号前的已知事实。请核对其他文件的记录序号；序号不同表示同步尚未完成。',
    block(`执行：${execution}（${mission.phase} / ${mission.status}）\n未结束回合：${active.length} · 待完成结果归档：${unfinished.length}\n交付：${acceptance}\n产物：${artifacts.length} 项，详见 DELIVERY.md`),
    '## 目标', block(mission.brief || mission.name),
    ...(managed ? ['## 协调员最后一条主会话记录', coordinator.at(-1) ?? '未记录', '完整主会话见 COORDINATOR.md；请求、答复及落实情况见 COLLABORATION.md。'] : []),
    '## 计划步骤 · 执行 / 验收', block(steps.map(step => `${step.code} · ${step.state} / ${step.acceptance} · ${step.title}`).join('\n') || '暂无已记录步骤。'),
    '## 待处理与异常', block(pending.join('\n') || '未记录待答问题、升级或待审批事项。'),
    ...[...active, ...unfinished, ...[...latestRuns.values()].filter(run => run.state === 'failed')].map(entry => block(formatEntry(entry))),
    '## 下一步', block(delivery?.state === 'pending' ? '回到任务核对本轮证据后签收或退回。'
      : '查阅 CONVERSATION.md 和 DECISIONS.md；恢复连接后先核对最新状态，不要据离线快照重复执行。'),
  ])
  const base = await directory(await fs.realpath(dataDir), 'archives', 'spaces', mission.spaceId || 'unscoped', 'missions', missionId)
  const repoDir = await directory(base, 'projects')
  for (const [code, records] of projects) {
    const filename = safeSegment(code) && redact(code) === code ? code : `project-${sha256(code).slice(0, 12)}`
    await replaceFile(repoDir, `${filename}.md`, document('项目会话', [block(code), ...records]))
  }
  await replaceFile(base, 'CONVERSATION.md', document('公开会话与执行记录', transcript))
  if (managed) {
    await replaceFile(base, 'COORDINATOR.md', document('协调员主会话', coordinator))
    const history = cases.map(item => block([
      `${item.id} · ${item.requesterProjectCode} → ${item.targetProjectCode} · ${item.state} · ${item.blocking ? '阻断' : '非阻断'}`,
      `问题：${item.purpose}`, `原因：${item.reason || '未记录'}`, `预期：${item.expectedResult || '未记录'}`,
      `依据：${[...item.dependencyRefs, ...item.evidenceRefs].join('、') || '未记录'}`,
      ...item.events.map(event => [event.createdAt, event.kind, event.runId, event.messageId, event.body].filter(Boolean).join(' · ')),
      `落实：${item.resolution ?? '未确认'}`,
    ].join('\n')))
    await replaceFile(base, 'COLLABORATION.md', document('协作事项 · 请求、答复与落实', history.length ? history : ['暂无已记录事项。']))
  }
  await replaceFile(base, 'DECISIONS.md', document('升级与决策记录', decisions.length ? decisions : ['暂无公开决策记录。']))
  const requirementLines = requirements.map(item => block([
    `${item.id} · ${item.conclusion === 'passed' ? '通过' : item.conclusion === 'failed' ? '未通过' : item.conclusion === 'waived' ? '明确豁免' : '未验证'} · ${item.text}`,
    `工作包：${item.workPackageIds.join('、') || '未关联'} · 项目：${item.projectCodes.join('、') || '未关联'}`,
    `步骤：${item.stepIds.join('、') || '未拆分为步骤'} · 尝试：${item.runs.map(run => `${run.runId}/${run.attempt ?? '—'}`).join('、') || '无'}`,
    item.reason ? `说明：${item.reason}${item.waiver ? `（决定 ${item.waiver.decisionId}：${item.waiver.reason}）` : ''}` : '',
  ].filter(Boolean).join('\n')))
  await replaceFile(base, 'artifacts.json', JSON.stringify({ missionId, highWater, generatedAt,
    ...(deliveryRevision ? { deliveryRevision } : {}), artifacts }, null, 2) + '\n')
  await replaceFile(base, 'DELIVERY.md', document('交付与产物索引', [
    block(`交付状态：${acceptance}\n交付修订：${deliveryRevision ?? '尚未确认'}\n计划：${plan ? `v${plan.version} · ${plan.state}` : '暂无'}`),
    ...(report ? [block(`协调员交付报告 #${report.seq} · ${report.created_at}\n${redact(report.body)}`)] : ['尚未记录协调员交付报告。']),
    ...(decision ? [block(`最近人工决定：${decision.decision === 'accepted' ? '已签收' : '退回返工'} · ${decision.created_at}\n${redact(decision.reason)}`)] : []),
    ...deliveryEvents,
    '## 原始验收条件覆盖',
    ...(requirementLines.length ? requirementLines : ['原始需求未记录结构化验收条件；以下按执行步骤列出证据，不替代目标核对。']),
    '## 按步骤验收矩阵',
    ...stepRows.map(step => block(`${step.projectCode} · ${step.title}\n状态：${step.state} / ${step.acceptanceState} · 尝试：${step.runId ?? '无'}\n验收：${step.acceptance.join('；') || '未记录'}`)),
    '## 历次产物',
    '路径相对应用产物目录（默认数据目录下的 artifacts），校验和见 artifacts.json。已登记不表示文件仍存在、已验证或已签收。',
    ...artifacts.map(item => block(`${item.id} · ${item.projectCode ?? '未知项目'} · 尝试 ${item.attempt ?? '未知'} · ${item.kind ?? '未知类型'} · ${item.name}\n校验和：${item.sha256 ?? '未记录'}\n${item.relativePath ?? '路径未确认'}`)),
  ]))
  await replaceFile(base, 'STATUS.md', status)
}
