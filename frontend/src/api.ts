import type {
  Approval,
  ArtifactItem,
  DiffFile,
  Harness,
  HarnessConfig,
  Mission,
  PlatformConfig,
  Project,
  Run,
  RunEvent,
  TickerEvent,
} from './types'

const API_BASE = (import.meta.env.VITE_API_BASE ?? '/api/v1').replace(/\/+$/, '')

interface ApiSuccess<T> {
  ok: true
  data: T
  serverTime: string
}

interface ApiFailure {
  ok: false
  error: {
    code: string
    message: string
    messageEn?: string
    details?: unknown
  }
  serverTime: string
}

export class ApiClientError extends Error {
  readonly status: number
  readonly code: string
  readonly messageEn?: string
  readonly details?: unknown

  constructor(status: number, failure: ApiFailure['error']) {
    super(failure.message)
    this.name = 'ApiClientError'
    this.status = status
    this.code = failure.code
    this.messageEn = failure.messageEn
    this.details = failure.details
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
  })

  const text = await response.text()
  let payload: ApiSuccess<T> | ApiFailure
  try {
    payload = JSON.parse(text) as ApiSuccess<T> | ApiFailure
  } catch {
    throw new ApiClientError(response.status, {
      code: 'INVALID_RESPONSE',
      message: `后端返回了非 JSON 响应（HTTP ${response.status}）。`,
      messageEn: `Backend returned a non-JSON response (HTTP ${response.status}).`,
    })
  }

  if (!payload.ok) {
    throw new ApiClientError(response.status, payload.error)
  }
  return payload.data
}

export interface BootstrapPayload {
  missions: Mission[]
  runs: Run[]
  approvals: Approval[]
  projects: Project[]
  config: PlatformConfig
  ticker: TickerEvent[]
}

export interface CreateMissionPayload {
  name: string
  owner: string
  projectIds: string[]
  brief: string
}

export interface DispatchRunPayload {
  projectId: string
  task: string
  harness: Harness
  branch?: string
  prompt: string
}

export interface RegisterProjectPayload {
  code: string
  name: string
  path: string
  allowedHarnesses: Harness[]
  worktreeRoot?: string
  autoCrossReview?: boolean
}

export interface ProbePayload {
  harnesses: HarnessConfig[]
  probedAt: string
}

export interface SingleProbePayload {
  harness: HarnessConfig
  probedAt: string
}

export function getBootstrap(): Promise<BootstrapPayload> {
  return request('/bootstrap')
}

export async function createMission(payload: CreateMissionPayload): Promise<Mission> {
  const data = await request<{ mission: Mission }>('/missions', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
  return data.mission
}

export async function updateMission(
  missionId: string,
  patch: Pick<Mission, 'dependencies' | 'gates'>,
): Promise<Mission> {
  const data = await request<{ mission: Mission }>(
    `/missions/${encodeURIComponent(missionId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(patch),
    },
  )
  return data.mission
}

export async function dispatchRun(
  missionId: string,
  payload: DispatchRunPayload,
): Promise<{ run: Run; lockAcquired: boolean }> {
  return request(`/missions/${encodeURIComponent(missionId)}/runs`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export function getRun(runId: string): Promise<Run> {
  return request<{ run: Run }>(`/runs/${encodeURIComponent(runId)}`).then(
    (data) => data.run,
  )
}

export interface RunLogPage {
  lines: string[]
  nextOffset: number
}

export interface RunDiffPayload {
  filesTouched: number
  insertions: number
  deletions: number
  diffFiles: DiffFile[]
}

export function getRunLogs(
  runId: string,
  offset = 0,
  limit = 2000,
): Promise<RunLogPage> {
  const params = new URLSearchParams({
    offset: String(offset),
    limit: String(limit),
  })
  return request(
    `/runs/${encodeURIComponent(runId)}/logs?${params.toString()}`,
  )
}

export function getRunDiff(runId: string): Promise<RunDiffPayload> {
  return request(`/runs/${encodeURIComponent(runId)}/diff`)
}

export function guideRun(runId: string, message: string): Promise<{ run: Run; event: RunEvent }> {
  return request(`/runs/${encodeURIComponent(runId)}/guide`, {
    method: 'POST',
    body: JSON.stringify({ message }),
  })
}

export function pauseRun(runId: string, reason?: string): Promise<{ run: Run; event: RunEvent }> {
  return request(`/runs/${encodeURIComponent(runId)}/pause`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  })
}

export function resumeRun(runId: string): Promise<{ run: Run; event: RunEvent }> {
  return request(`/runs/${encodeURIComponent(runId)}/resume`, {
    method: 'POST',
    body: JSON.stringify({}),
  })
}

export function cancelRun(runId: string, reason?: string): Promise<unknown> {
  return request(`/runs/${encodeURIComponent(runId)}/cancel`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  })
}

export function retryRun(runId: string): Promise<unknown> {
  return request(`/runs/${encodeURIComponent(runId)}/retry`, {
    method: 'POST',
    body: JSON.stringify({ preserveHistory: true }),
  })
}

export function reassignRun(
  runId: string,
  harness: Harness,
  generateCapsule = true,
): Promise<unknown> {
  return request(`/runs/${encodeURIComponent(runId)}/reassign`, {
    method: 'POST',
    body: JSON.stringify({ harness, generateCapsule }),
  })
}

export function acceptEvidence(runId: string, note?: string): Promise<unknown> {
  return request(`/runs/${encodeURIComponent(runId)}/accept-evidence`, {
    method: 'POST',
    body: JSON.stringify({ note }),
  })
}

export function createCapsule(runId: string): Promise<ArtifactItem> {
  return request<{ artifact: ArtifactItem }>(
    `/runs/${encodeURIComponent(runId)}/capsule`,
    { method: 'POST', body: JSON.stringify({}) },
  ).then((data) => data.artifact)
}

export async function decideApproval(
  approvalId: string,
  decision: 'approved' | 'rejected',
  note?: string,
): Promise<unknown> {
  return request(`/approvals/${encodeURIComponent(approvalId)}/decide`, {
    method: 'POST',
    body: JSON.stringify({ decision, note }),
  })
}

export async function registerProject(payload: RegisterProjectPayload): Promise<Project> {
  const data = await request<{ project: Project }>('/projects', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
  return data.project
}

export async function updateProject(
  projectId: string,
  patch: Partial<Pick<Project, 'allowedHarnesses' | 'autoCrossReview' | 'worktreeRoot'>>,
): Promise<Project> {
  const data = await request<{ project: Project }>(
    `/projects/${encodeURIComponent(projectId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(patch),
    },
  )
  return data.project
}

export interface UnlockProjectResult {
  project: Project
  approvalCreated?: Approval
}

export function unlockProject(
  projectId: string,
  options: { force?: boolean; reason?: string } = {},
): Promise<UnlockProjectResult> {
  return request<UnlockProjectResult>(
    `/projects/${encodeURIComponent(projectId)}/unlock`,
    {
      method: 'POST',
      body: JSON.stringify(options),
    },
  )
}

export async function saveConfig(config: PlatformConfig): Promise<PlatformConfig> {
  const data = await request<{ config: PlatformConfig }>('/config', {
    method: 'PUT',
    body: JSON.stringify({ config }),
  })
  return data.config
}

export async function resetConfig(): Promise<PlatformConfig> {
  const data = await request<{ config: PlatformConfig }>('/config/reset', {
    method: 'POST',
    body: JSON.stringify({}),
  })
  return data.config
}

export function probeHarnesses(harness?: Harness): Promise<ProbePayload | SingleProbePayload> {
  const path = harness
    ? `/harnesses/${encodeURIComponent(harness)}/probe`
    : '/harnesses/probe'
  return request(path, { method: 'POST', body: JSON.stringify({}) })
}

export async function downloadArtifact(artifactId: string): Promise<Blob> {
  const response = await fetch(
    `${API_BASE}/artifacts/${encodeURIComponent(artifactId)}/download`,
  )
  if (!response.ok) {
    let failure: ApiFailure['error'] | undefined
    try {
      const body = (await response.json()) as ApiFailure
      failure = body.error
    } catch {
      // Fall through to a generic download error.
    }
    throw new ApiClientError(
      response.status,
      failure ?? {
        code: 'DOWNLOAD_FAILED',
        message: `产物下载失败（HTTP ${response.status}）。`,
        messageEn: `Artifact download failed (HTTP ${response.status}).`,
      },
    )
  }
  return response.blob()
}

export function artifactDownloadUrl(artifactId: string): string {
  return `${API_BASE}/artifacts/${encodeURIComponent(artifactId)}/download`
}

export interface EventSubscriptionHandlers {
  onEvent?: (type: string, data: unknown) => void
  onError?: (error: Event) => void
  onOpen?: () => void
}

const STREAM_EVENTS = [
  'run.updated',
  'run.step.updated',
  'run.event.appended',
  'run.log.chunk',
  'run.diff.updated',
  'artifact.created',
  'approval.created',
  'approval.decided',
  'project.lock.changed',
  'harness.probed',
  'ticker.emitted',
]

export function subscribeToEvents(
  handlers: EventSubscriptionHandlers,
  scope: { missionId?: string; runId?: string } = {},
): () => void {
  const params = new URLSearchParams()
  if (scope.missionId) params.set('missionId', scope.missionId)
  if (scope.runId) params.set('runId', scope.runId)
  const suffix = params.size > 0 ? `?${params.toString()}` : ''
  const source = new EventSource(`${API_BASE}/events/stream${suffix}`)

  source.onopen = () => handlers.onOpen?.()
  source.onerror = (error) => handlers.onError?.(error)

  for (const type of STREAM_EVENTS) {
    source.addEventListener(type, (event) => {
      let payload: unknown = event
      try {
        payload = JSON.parse((event as MessageEvent<string>).data)
      } catch {
        payload = (event as MessageEvent<string>).data
      }
      handlers.onEvent?.(type, payload)
    })
  }

  return () => source.close()
}

export function apiErrorMessage(error: unknown, locale: 'zh' | 'en'): string {
  if (error instanceof ApiClientError) {
    return locale === 'en' ? error.messageEn ?? error.message : error.message
  }
  if (error instanceof Error) return error.message
  return locale === 'en' ? 'Unexpected request failure.' : '请求失败，请稍后重试。'
}
