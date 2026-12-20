import type { RelayDatabase } from '../db.js'
import type { MissionThread, OutboxMessage, Run } from '../types.js'
import { planAuthorization } from '../coordinator-runtime/authorization.js'
import { listInterfaces, listSteps } from '../collaboration/steps-store.js'
import { sha256 } from '../util.js'

export function normalizeQuestion(value: string) {
  return value.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ').replace(/[?!。！？，,;；.\s]+$/gu, '')
}

export function questionPolicy(db: RelayDatabase, run: Run, thread: MissionThread, target: MissionThread | undefined, message: OutboxMessage) {
  const authorization = planAuthorization(db, thread.missionId)
  const scope = authorization?.authorized ? authorization.digest : `unapproved:${authorization?.digest ?? run.turnKind}`
  const question = normalizeQuestion(message.body)
  const targetCode = target?.projectCode ?? message.to.trim().toUpperCase().slice(0, 100)
  const fingerprint = sha256(JSON.stringify([thread.projectId, targetCode, question]))
  const steps = authorization?.authorized ? listSteps(db, thread.missionId).filter(step => step.planId === authorization.planId) : []
  const own = steps.filter(step => step.projectId === thread.projectId && (!run.stepId || step.id === run.stepId))
  const other = steps.filter(step => step.projectId === target?.projectId)
  const relatedStepIds = new Set(own.map(step => step.id))
  const dependencies: string[] = []
  for (const source of own) {
    for (const peer of other) {
      if (!source.dependsOn.includes(peer.id) && !peer.dependsOn.includes(source.id)) continue
      dependencies.push(`step:${source.id}:${peer.id}`)
      relatedStepIds.add(peer.id)
    }
  }
  if (target && own.length && other.length) {
    const edges = db.prepare(`SELECT id FROM mission_edges WHERE mission_id = ? AND gate = 'upstream_passed'
      AND ((from_thread_id = ? AND to_thread_id = ?) OR (from_thread_id = ? AND to_thread_id = ?))`)
      .all(thread.missionId, thread.id, target.id, target.id, thread.id)
    dependencies.push(...edges.map(edge => `edge:${edge.id}`))
  }
  const hard = dependencies.length > 0
  const contracts = authorization?.authorized && target && own.length && other.length ? listInterfaces(db, thread.missionId)
    .filter(item => item.planId === authorization.planId && item.contractChecksum && ['aligned', 'frozen'].includes(item.state) &&
      ((item.fromProjectCode === thread.projectCode && item.toProjectCode === target.projectCode) ||
       (item.toProjectCode === thread.projectCode && item.fromProjectCode === target.projectCode))) : []
  dependencies.push(...contracts.map(contract => `interface:${contract.id}:v${contract.version}`))
  const reason = message.reason?.trim() || ''
  const expected = message.expectedResult?.trim() || ''
  const issue = !target || target.id === thread.id ? '接收项目缺失或不合法'
    : !authorization?.authorized || !own.length || !other.length ? '未获得双方当前计划的授权'
    : !dependencies.length ? '已授权计划中没有双方的依赖或接口'
    : !question || !reason || !expected ? '缺少具体问题、原因或期待结果'
    : undefined
  const memory = !issue ? db.prepare(`SELECT id, title, body FROM mission_memory WHERE mission_id = ?
    AND state = 'confirmed' AND kind IN ('fact','decision','constraint') AND (owner_project_code IS NULL OR owner_project_code = ?)
    AND length(trim(body)) > 0 ORDER BY updated_at DESC LIMIT 200`).all(thread.missionId, targetCode)
    .filter(entry => normalizeQuestion(String(entry.title)) === question) : []
  const matches = contracts.filter(contract => normalizeQuestion(contract.topic) === question && contract.contractContent?.trim())
  const knowledge = [
    ...memory.map(entry => ({ reference: `memory:${entry.id}`, body: String(entry.body) })),
    ...matches.map(contract => ({ reference: `interface:${contract.id}:v${contract.version}`, body: contract.contractContent! })),
  ]
  const conflict = new Set(knowledge.map(entry => entry.body.trim())).size > 1
  return { scope, fingerprint, targetCode, reason, expected, relatedStepIds: [...relatedStepIds], dependencyRefs: dependencies,
    blocking: hard || message.blocking === true, issue: issue || (conflict ? '已有依据不一致' : undefined),
    known: !issue && !conflict ? knowledge[0] : undefined }
}
