import type { RelayDatabase } from '../db.js'
import type { RuntimeEnvironment } from '../env.js'
import type { StudioEventStore } from '../studio/events.js'
import { nowIso } from '../util.js'
import { DecisionError, drivers, type Batch, type BatchResult } from './adapter.js'
import { credentials, normalizeProfile, resolveBinding, type Config, type Profile } from './config.js'
import { LayaRuntime } from './laya-runtime.js'
import { CollabAdvisor } from './collab-advisor.js'
import { assessQuality, qualityBatch, type StepReviewInput } from './task-quality.js'
import {
  probeBatch,
  reviewBatch,
  reviewFinding,
  routeAdvice,
  routeBatches,
  type ReviewInput,
  type RouteInput,
  type RouteAdvice,
} from './policy.js'
import { DecisionStore, digest, type DecisionResult, type DecisionStatus } from './store.js'

export type { RouteAdvice } from './policy.js'

type DecisionInput = RouteInput | ReviewInput | StepReviewInput

const verified = (batch: BatchResult) => batch.identity === 'matched' || batch.identity === 'routed'

function issue(batch: BatchResult) {
  if (batch.identity === 'mismatch') return 'model_mismatch'
  if (batch.identity === 'unverified') return 'identity_unverified'
  return Object.values(batch.issues)[0] ?? null
}

function identity(results: BatchResult[]): DecisionResult {
  const first = results[0]
  if (!first) return {}
  const mixed = results.some((r) => r.identity !== first.identity || r.resolvedModel !== first.resolvedModel)
  return {
    identity: mixed ? 'mixed' : first.identity,
    resolvedModel: mixed ? null : first.resolvedModel,
    reportedModel: results.every((r) => r.reportedModel === first.reportedModel) ? first.reportedModel : null,
  }
}

export class SystemOneService {
  readonly store: DecisionStore
  readonly collab: CollabAdvisor
  private readonly runtime: LayaRuntime
  private readonly background = new Map<string, Promise<void>>()
  private readonly pending = new Set<Promise<unknown>>()
  private readonly active = new Map<string, number>()
  private cancellation = new AbortController()
  private closing = false

  constructor(
    private db: RelayDatabase,
    private env: RuntimeEnvironment,
    private events: StudioEventStore,
    private source: NodeJS.ProcessEnv,
  ) {
    this.store = new DecisionStore(db)
    this.runtime = new LayaRuntime(env.dataDir, source)
    this.collab = new CollabAdvisor(db, events, this, env.authToken)
  }

  runtimeState() {
    const { state, detail } = this.runtime.status()
    return { status: state, reason: detail, rssBytes: this.runtime.residentBytes() }
  }

  private connection(profile: Profile) {
    const { location, credentialState } = credentials(profile, this.source)
    return { location, credentialState }
  }

  settings(scopeKey: string | null = null) {
    const settings = this.store.settings()
    const spaces = this.store.spaces()
    const unavailable = scopeKey !== null && !spaces.some((space) => space.scopeKey === scopeKey)
    const { profile, ...effective } = resolveBinding(settings, scopeKey)
    return {
      ...settings,
      runtime: this.runtimeState(),
      spaces,
      effective: unavailable
        ? { scopeKey, source: 'unresolved', mode: 'off', profileId: null, reason: 'scope_conflict' }
        : { ...effective, profileId: profile?.id ?? null, reason: effective.mode === 'off' ? 'disabled' : null },
      drivers: Object.keys(drivers).map((id) => ({
        id,
        presets: ['laya', 'jev', 'compatible'],
        questionKinds: ['choice', 'score', 'binary'],
      })),
      diagnostics: Object.fromEntries(
        settings.profiles.map((p) => [p.id, { ...this.connection(p), lastProbe: this.store.lastProbe(p) }]),
      ),
    }
  }

  save(config: Config, expectedVersion: number) {
    const next = this.store.save(config, expectedVersion, this.env.port)
    this.cancellation.abort()
    this.cancellation = new AbortController()
    const managed = new Set(next.profiles.filter((p) => p.managed).map((p) => p.id))
    const bindings = [next.defaultBinding, ...next.overrides]
    if (!next.enabled || !bindings.some((b) => b.mode !== 'off' && b.profileId && managed.has(b.profileId))) {
      void this.runtime.close().catch(() => {})
    }
    this.events.emit('studio.system_one.settings', { version: next.version })
    return this.settings()
  }

  preview(conversationId?: string) {
    const scope = conversationId ? this.store.scope(conversationId) : { key: null }
    const settings = this.store.settings()
    const { profile, mode } = resolveBinding(settings, scope?.key ?? null)
    if (!scope || !profile) return { enabled: false, mode: 'off', profile: null, runtime: null, decisions: [] }
    const { name, preset, managed, model } = profile
    const decisions = conversationId && mode === 'assist' ? this.store.preview(conversationId, settings.version) : []
    return {
      enabled: true,
      mode,
      profile: { name, preset, managed, model, ...this.connection(profile) },
      runtime: managed ? this.runtimeState() : null,
      decisions: decisions.filter((d) => d.mode === 'assist'),
    }
  }

  captureScope(conversationId: string, goalInputId: string) {
    this.store.captureScope(conversationId, goalInputId)
  }

  recordSelection(id: string, selectedIds: string[], excludedIds: string[]) {
    this.store.recordSelection(id, selectedIds, excludedIds)
  }

  private reason(error: unknown, signal: AbortSignal, profile: Profile) {
    if (signal.aborted) return signal.reason?.name === 'TimeoutError' ? 'timeout' : 'stale'
    if (error instanceof DecisionError) return error.reason
    return (profile.managed && this.runtime.status().detail) || 'unavailable'
  }

  private async evaluate(profile: Profile, batch: Batch, signal: AbortSignal) {
    const connection = this.connection(profile)
    const active = this.active.get(profile.id) ?? 0
    if (active >= (connection.location === 'loopback' ? 1 : 4)) throw new DecisionError('rate_limited')
    this.active.set(profile.id, active + 1)
    try {
      const adapter = drivers[profile.driver](profile, {
        env: this.source,
        port: this.env.port,
        runtime: this.runtime,
      })
      return await adapter.evaluate(batch, signal)
    } finally {
      const remaining = this.active.get(profile.id)! - 1
      if (remaining) this.active.set(profile.id, remaining)
      else this.active.delete(profile.id)
    }
  }

  async probe(candidate: Profile, version: number, key: string) {
    this.store.checkVersion(version)
    const profile = normalizeProfile(candidate, this.env.port)
    const callKey = digest(['probe', key])
    const previous = this.store.reserve(callKey, null, profile, [profile, version])
    if (previous) return previous
    const start = Date.now()
    const signal = AbortSignal.any([this.cancellation.signal, AbortSignal.timeout(profile.managed ? 45000 : 15000)])
    let batch: BatchResult | undefined
    let reason: string | null = null
    try {
      batch = await this.evaluate(profile, probeBatch, signal)
      signal.throwIfAborted()
      reason = issue(batch)
    } catch (error) {
      reason = this.reason(error, signal, profile)
    }
    const kinds = Object.fromEntries(
      Object.keys(probeBatch.questions).map((id) => [
        id,
        batch?.answers[id] ? 'ok' : batch?.issues[id] === 'invalid_response' ? 'invalid' : 'unknown',
      ]),
    )
    const valid = batch && Object.keys(batch.answers).length
    const status = !valid || signal.aborted ? 'failed' : reason ? 'partial' : 'ready'
    const result = {
      status,
      reason,
      kinds,
      requestedModel: profile.model,
      reportedModel: batch?.reportedModel ?? null,
      resolvedModel: batch?.resolvedModel ?? null,
      identity: batch?.identity ?? null,
      checkedAt: nowIso(),
      elapsedMs: Date.now() - start,
    }
    this.store.finishCall(callKey, result, status === 'failed')
    return result
  }

  // A first installation can continue after the original task has moved on.
  // Once installed, give cold process startup its own deadline.
  private async prepareModel(profile: Profile, cancel: AbortSignal) {
    if (!profile.managed || this.runtime.status().state === 'ready') return
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(30_000)])
    const starting = this.runtime.ensureReady(signal)
    if (this.runtime.status().state === 'installing') {
      void starting.catch(() => {})
      throw new DecisionError('installing')
    }
    try {
      await starting
    } catch (error) {
      if (signal.aborted) throw new DecisionError(cancel.aborted ? 'stale' : 'timeout')
      throw error
    }
  }

  // Concurrent task completions share a single local slot. Queue optional
  // assessments per profile without holding up dispatch or other profiles.
  private enqueue<T>(profile: Profile, assess: () => Promise<T>) {
    const previous = this.background.get(profile.id) ?? Promise.resolve()
    const work = previous.then(assess)
    const settled = work.then(() => {}, () => {})
    this.background.set(profile.id, settled)
    void settled.then(() => {
      if (this.background.get(profile.id) === settled) this.background.delete(profile.id)
    })
    return work
  }

  assess(
    profile: Profile,
    batch: Batch,
    current: () => boolean,
    finish: (result: BatchResult | null, reason: string | null) => void,
  ) {
    const cancel = this.cancellation.signal
    void this.enqueue(profile, async () => {
      let signal = cancel
      let result: BatchResult | null = null
      let reason: string | null = null
      try {
        if (cancel.aborted || !current()) throw new DecisionError('stale')
        await this.prepareModel(profile, cancel)
        if (cancel.aborted || !current()) throw new DecisionError('stale')
        signal = AbortSignal.any([cancel, AbortSignal.timeout(profile.timeoutMs)])
        const response = await this.evaluate(profile, batch, signal)
        signal.throwIfAborted()
        reason = issue(response)
        if (verified(response)) result = response
      } catch (error) {
        reason = this.reason(error, signal, profile)
      }
      if (cancel.aborted || reason === 'stale' || !current()) finish(null, 'stale')
      else finish(result, reason)
    })
  }

  async route(input: RouteInput): Promise<{ decisionId: string; advice: RouteAdvice | null } | null> {
    return this.decide(input, 'route', [input.stateId, input.goal, input.requestedAction, input.projects], () =>
      routeBatches(input, this.env.authToken),
    )
  }

  async reviewEvidence(input: ReviewInput): Promise<void> {
    if (!input.criteria.length) return
    await this.decide(
      input,
      'evidence_review',
      [input.deliveryId, input.revision, input.evidenceDigest, input.criteria],
      () => input.criteria.map((c) => (c.evidence.length ? reviewBatch(input, c, this.env.authToken) : null)),
    )
  }

  async reviewStep(input: StepReviewInput): Promise<void> {
    await this.decide(input, 'step_review', [input.task, input.report, input.fact], () => [
      input.fact ? null : qualityBatch(input.task, input.report, this.env.authToken),
    ])
  }

  private observationCurrent(input: RouteInput) {
    return !!this.db
      .prepare(
        `SELECT 1 FROM conversation_coordinator_jobs j
      JOIN conversation_coordinator_states s ON s.id = j.state_id
      JOIN work_conversations c ON c.id = j.work_conversation_id
      JOIN user_input_queue u ON u.id = s.goal_input_id
      WHERE j.id=? AND j.generation=? AND j.state IN ('running','completed') AND j.state_id=?
        AND s.goal_input_id=? AND u.body=s.goal_body AND u.state='applied' AND s.state!='canceled'
        AND c.id=? AND c.state NOT IN ('archived','canceled') AND c.active_mission_id=j.mission_id`,
      )
      .get(input.jobId, input.generation, input.stateId, input.goalInputId, input.conversationId)
  }

  private async decide(
    input: DecisionInput,
    stage: 'route' | 'evidence_review' | 'step_review',
    semantic: unknown,
    build: () => (Batch | null)[],
  ) {
    const settings = this.store.settings()
    if (this.closing || !settings.enabled) return null
    const scope = this.store.currentScope(input.conversationId, input.goalInputId)
    if (!scope) return null
    const { profile, mode } = resolveBinding(settings, scope.key)
    if (!profile || mode === 'off' || !input.isCurrent()) return null
    const snapshot = {
      mode,
      scopeKey: scope.key,
      preset: profile.preset,
      driver: profile.driver,
      requestedModel: profile.model,
      location: this.connection(profile).location,
      baseUrlDigest: digest(profile.baseUrl),
      profileDigest: digest(profile),
      questionsVersion: stage === 'step_review' ? 'quality-v1' : 'questions-v1',
      policyVersion: 'policy-v1',
      ...('deliveryId' in input ? { deliveryId: input.deliveryId, revision: input.revision } : {}),
      ...('stepId' in input ? {
        planId: input.planId, planVersion: input.planVersion, stepId: input.stepId, attemptId: input.attemptId,
      } : {}),
    }
    const key = digest([
      input.conversationId,
      input.goalInputId,
      scope.digest,
      settings.version,
      snapshot,
      stage,
      semantic,
    ])
    const { id, existing } = this.store.start(input, stage, key, settings.version, profile, snapshot)
    if (existing) {
      const reusable = mode === 'assist' && ['completed', 'partial'].includes(existing.status)
      return { decisionId: id, advice: reusable ? existing.advice : null }
    }
    const current = () =>
      !this.closing &&
      this.store.settings().version === settings.version &&
      this.store.currentScope(input.conversationId, input.goalInputId)?.digest === scope.digest &&
      (mode === 'observe' && 'jobId' in input ? this.observationCurrent(input) : input.isCurrent())
    const signals = [this.cancellation.signal]
    if ('signal' in input && input.signal && mode === 'assist') signals.push(input.signal)
    const cancel = AbortSignal.any(signals)
    const event = { id, conversationId: input.conversationId, stage }
    this.events.emit('studio.system_one.decision', { ...event, status: 'pending' })
    const run = () => this.run(event, input, profile, build, current, cancel)
    const work = stage === 'route' ? run() : this.enqueue(profile, run)
    this.pending.add(work)
    const tracked = work.finally(() => this.pending.delete(work))
    if (mode === 'observe') {
      void tracked.catch(() => {})
      return { decisionId: id, advice: null }
    }
    const advice = await tracked
    return { decisionId: id, advice: advice && current() ? advice : null }
  }

  private async run(
    event: { id: string; conversationId: string; stage: string },
    input: DecisionInput,
    profile: Profile,
    build: () => (Batch | null)[],
    current: () => boolean,
    cancel: AbortSignal,
  ) {
    const started = Date.now()
    const results: BatchResult[] = []
    const findings = 'criteria' in input ? input.criteria.map((c) => reviewFinding(c)) : undefined
    let reason: string | null = null
    let signal = cancel
    const { id } = event
    try {
      if (cancel.aborted || !current()) throw new DecisionError('stale')
      const batches = build()
      if (batches.some(Boolean)) await this.prepareModel(profile, cancel)
      signal = AbortSignal.any([cancel, AbortSignal.timeout(profile.timeoutMs)])
      for (const [index, batch] of batches.entries()) {
        if (!batch) continue
        signal.throwIfAborted()
        if (!current()) throw new DecisionError('stale')
        const key = digest([id, index])
        this.store.reserve(key, id, profile, batch)
        let result: BatchResult
        try {
          result = await this.evaluate(profile, batch, signal)
          signal.throwIfAborted()
          if (!current()) throw new DecisionError('stale')
          const questionMap = Object.fromEntries(
            Object.keys(batch.questions).map((questionId) => {
              if ('stepId' in input) return [questionId, { stepId: input.stepId, attemptId: input.attemptId }]
              if ('criteria' in input) {
                const { stepId, criterionIndex } = input.criteria[index]!
                return [questionId, { stepId, criterionIndex }]
              }
              const position = /^(?:need|role)_([0-9]+)$/.exec(questionId)?.[1]
              return [questionId, position ? input.projects[Number(position)]?.id : null]
            }),
          )
          this.store.finishCall(key, { index, questionMap, ...result }, false)
        } catch (error) {
          this.store.finishCall(key, { index, reason: this.reason(error, signal, profile) }, true)
          throw error
        }
        results.push(result)
        reason ??= issue(result)
        if (findings && 'criteria' in input && verified(result)) {
          findings[index] = reviewFinding(input.criteria[index]!, result.answers.finding)
        }
      }
    } catch (error) {
      reason = this.reason(error, signal, profile)
    }
    if (cancel.aborted || !current()) reason = 'stale'
    const result: DecisionResult = identity(results)
    if (findings) result.findings = findings
    else if ('stepId' in input) result.quality = assessQuality(results.find(verified) ?? null, input)
    else if ('projects' in input && reason !== 'stale') {
      if (result.identity === 'mixed') reason = 'ambiguous'
      else {
        const answers: BatchResult['answers'] = {}
        for (const result of results.filter(verified)) Object.assign(answers, result.answers)
        result.advice = routeAdvice(input, answers)
        if (!result.advice) reason ??= 'ambiguous'
      }
    }
    const status: DecisionStatus =
      reason === 'stale'
        ? 'stale'
        : !reason
          ? 'completed'
          : result.advice || results.some((r) => verified(r) && Object.keys(r.answers).length)
            ? 'partial'
            : 'fallback'
    const saved = this.store.complete(id, status, reason, status === 'stale' ? {} : result, Date.now() - started)
    if (!saved) return null
    this.events.emit('studio.system_one.decision', { ...event, status })
    return result.advice ?? null
  }

  async close() {
    if (this.closing) return
    this.closing = true
    this.collab.close()
    this.cancellation.abort()
    await Promise.allSettled([...this.pending, ...this.background.values(), this.runtime.close()])
  }
}
