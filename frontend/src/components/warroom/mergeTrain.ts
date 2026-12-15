import type {
  CollaborationSnapshot,
  EdgeState,
  InterfaceState,
  MissionStep,
  Run,
} from '../../types'

export type MergeCarStatus = 'ready' | 'review' | 'running' | 'blocked' | 'idle'

export type MergeBlockerType =
  | 'dependency'
  | 'contract'
  | 'review'
  | 'running'
  | 'failed'
  | 'pending'

export interface MergeBlocker {
  type: MergeBlockerType
  label: string
}

export interface MergeFile {
  path: string
  additions: number
  deletions: number
  status: string
  otherRepos: string[]
}

export interface MergeInterfaceRef {
  id: string
  topic: string
  peerCode: string
  role: 'producer' | 'consumer'
  state: InterfaceState
}

export interface MergeCar {
  repoCode: string
  repoName: string
  order: number
  status: MergeCarStatus
  stepId?: string
  stepTitle?: string
  stepState?: MissionStep['state']
  acceptanceState?: MissionStep['acceptanceState']
  branch?: string
  commit?: string
  runId?: string
  files: MergeFile[]
  insertions: number
  deletions: number
  testsPassed: number
  testsFailed: number
  testsSkipped: number
  interfaces: MergeInterfaceRef[]
  blockers: MergeBlocker[]
}

export interface MergeTrain {
  cars: MergeCar[]
  ready: number
  review: number
  running: number
  blocked: number
  idle: number
  conflicts: number
  contractGates: number
}

const isAccepted = (step: MissionStep | undefined) =>
  Boolean(step && (step.acceptanceState === 'accepted' || step.acceptanceState === 'waived'))

const stepStateStatus = (step: MissionStep | undefined): MergeCarStatus => {
  if (!step) return 'idle'
  if (step.state === 'done') return isAccepted(step) ? 'ready' : 'review'
  if (step.state === 'review') return 'review'
  if (step.state === 'running' || step.state === 'ready') return 'running'
  if (step.state === 'blocked' || step.state === 'failed') return 'blocked'
  return 'idle'
}

const edgeBlocks = (state: EdgeState) => state === 'blocked' || state === 'waiting'

/**
 * Builds a read-only merge train from the current collaboration snapshot.
 * Nothing is persisted: the train is recomputed from the mission graph and runs.
 */
export function buildMergeTrain(snapshot: CollaborationSnapshot, runs: Run[]): MergeTrain {
  const missionRuns = runs.filter(
    (run) => !run.missionId || run.missionId === snapshot.mission.id,
  )
  const codes = new Set<string>()
  for (const thread of snapshot.threads) {
    if (thread.projectCode) codes.add(thread.projectCode.toUpperCase())
  }
  for (const step of snapshot.steps) {
    if (step.projectCode) codes.add(step.projectCode.toUpperCase())
  }
  for (const run of missionRuns) {
    if (run.projectCode) codes.add(run.projectCode.toUpperCase())
  }
  for (const iface of snapshot.interfaces) {
    if (iface.fromProjectCode) codes.add(iface.fromProjectCode.toUpperCase())
    if (iface.toProjectCode) codes.add(iface.toProjectCode.toUpperCase())
  }

  const latestRunByCode = new Map<string, Run>()
  for (const run of missionRuns) {
    const code = run.projectCode.toUpperCase()
    if (!latestRunByCode.has(code)) latestRunByCode.set(code, run)
  }
  for (const run of missionRuns) {
    const code = run.projectCode.toUpperCase()
    if (run.evidence.diffFiles.length === 0) continue
    const current = latestRunByCode.get(code)
    if (!current || current.evidence.diffFiles.length === 0) {
      latestRunByCode.set(code, run)
      continue
    }
    if (run.startedAt > current.startedAt) latestRunByCode.set(code, run)
  }

  const fileOwners = new Map<string, Set<string>>()
  for (const [code, run] of latestRunByCode) {
    for (const file of run.evidence.diffFiles) {
      const owners = fileOwners.get(file.path) ?? new Set<string>()
      owners.add(code)
      fileOwners.set(file.path, owners)
    }
  }

  const stepsByCode = new Map<string, MissionStep[]>()
  for (const step of snapshot.steps) {
    const code = step.projectCode.toUpperCase()
    const list = stepsByCode.get(code) ?? []
    list.push(step)
    stepsByCode.set(code, list)
  }
  const stepById = new Map(snapshot.steps.map((step) => [step.id, step]))

  const codesOrdered = [...codes].toSorted((left, right) => {
    const leftStep = stepsByCode.get(left)?.[0]
    const rightStep = stepsByCode.get(right)?.[0]
    return (leftStep?.orderIndex ?? 999) - (rightStep?.orderIndex ?? 999) || left.localeCompare(right)
  })

  const interfaceByCode = new Map<string, MergeInterfaceRef[]>()
  for (const iface of snapshot.interfaces) {
    const from = iface.fromProjectCode.toUpperCase()
    const to = iface.toProjectCode.toUpperCase()
    const owner = iface.ownerProjectCode.toUpperCase()
    const push = (code: string, role: 'producer' | 'consumer', peerCode: string) => {
      const list = interfaceByCode.get(code) ?? []
      list.push({ id: iface.id, topic: iface.topic, peerCode, role, state: iface.state })
      interfaceByCode.set(code, list)
    }
    if (from === to) {
      if (codes.has(from)) push(from, 'producer', to)
    } else {
      if (codes.has(from)) push(from, owner === to ? 'consumer' : 'producer', to)
      if (codes.has(to)) push(to, owner === from ? 'consumer' : 'producer', from)
    }
  }

  const cars: MergeCar[] = codesOrdered.map((code) => {
    const steps = (stepsByCode.get(code) ?? []).toSorted(
      (left, right) => right.orderIndex - left.orderIndex,
    )
    const step = steps[0]
    const thread = snapshot.threads.find(
      (candidate) => candidate.projectCode.toUpperCase() === code,
    )
    const latest = latestRunByCode.get(code)
    const run =
      (step?.runId ? missionRuns.find((candidate) => candidate.id === step.runId) : undefined) ??
      latest
    const diffFiles = (run ?? latest)?.evidence.diffFiles ?? []
    const interfaces = interfaceByCode.get(code) ?? []
    const blockers: MergeBlocker[] = []

    for (const dependencyId of step?.dependsOn ?? []) {
      const dependency = stepById.get(dependencyId)
      if (!dependency) continue
      if (dependency.state !== 'done' || !isAccepted(dependency)) {
        blockers.push({
          type: 'dependency',
          label: dependency.projectCode.toUpperCase(),
        })
      }
    }
    for (const edge of snapshot.edges) {
      if (edge.toProjectCode.toUpperCase() !== code) continue
      if (!edgeBlocks(edge.state)) continue
      const label = edge.fromProjectCode.toUpperCase()
      if (!blockers.some((blocker) => blocker.type === 'dependency' && blocker.label === label)) {
        blockers.push({ type: 'dependency', label })
      }
    }
    for (const iface of interfaces) {
      if (iface.state === 'conflict' || iface.state === 'changed') {
        blockers.push({ type: 'contract', label: iface.topic })
      }
    }
    if (step?.state === 'failed') {
      blockers.push({ type: 'failed', label: step.title })
    }

    const files: MergeFile[] = diffFiles
      .map((file) => {
        const owners = fileOwners.get(file.path)
        const otherRepos: string[] = owners
          ? [...owners].filter((owner) => owner !== code).toSorted()
          : []
        return {
          path: file.path,
          additions: file.additions,
          deletions: file.deletions,
          status: file.status,
          otherRepos,
        }
      })
      .toSorted((left, right) => {
        const leftConflict = left.otherRepos.length > 0 ? 1 : 0
        const rightConflict = right.otherRepos.length > 0 ? 1 : 0
        return rightConflict - leftConflict || left.path.localeCompare(right.path)
      })

    const hasConflict = files.some((file) => file.otherRepos.length > 0)
    let status = stepStateStatus(step)
    if (!step && files.length > 0) status = 'review'
    if (hasConflict && files.length > 0) status = 'blocked'
    if (blockers.some((blocker) => blocker.type === 'contract' || blocker.type === 'dependency')) {
      if (status === 'ready' || status === 'review') status = 'blocked'
    }

    return {
      repoCode: code,
      repoName: thread?.projectName ?? code,
      order: 0,
      status,
      stepId: step?.id,
      stepTitle: step?.title,
      stepState: step?.state,
      acceptanceState: step?.acceptanceState,
      branch: run?.branch ?? thread?.branch,
      commit: run?.evidence.commit.sha,
      runId: run?.id,
      files,
      insertions: run?.evidence.insertions ?? 0,
      deletions: run?.evidence.deletions ?? 0,
      testsPassed: run?.evidence.testsPassed ?? 0,
      testsFailed: run?.evidence.testsFailed ?? 0,
      testsSkipped: run?.evidence.testsSkipped ?? 0,
      interfaces,
      blockers,
    }
  })

  cars.sort((left, right) => {
    const leftStep = left.stepId ? stepById.get(left.stepId) : undefined
    const rightStep = right.stepId ? stepById.get(right.stepId) : undefined
    return (
      (leftStep?.orderIndex ?? 999) - (rightStep?.orderIndex ?? 999) ||
      left.repoCode.localeCompare(right.repoCode)
    )
  })
  cars.forEach((car, index) => {
    car.order = index + 1
  })

  return {
    cars,
    ready: cars.filter((car) => car.status === 'ready').length,
    review: cars.filter((car) => car.status === 'review').length,
    running: cars.filter((car) => car.status === 'running').length,
    blocked: cars.filter((car) => car.status === 'blocked').length,
    idle: cars.filter((car) => car.status === 'idle').length,
    conflicts: new Set(cars.flatMap(car => car.files.filter(file => file.otherRepos.length).map(file => file.path))).size,
    contractGates: cars.reduce(
      (sum, car) =>
        sum +
        car.interfaces.filter(
          (iface) => iface.state === 'conflict' || iface.state === 'changed',
        ).length,
      0,
    ),
  }
}
