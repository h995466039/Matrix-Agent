import { apiRequest, apiWrite, qs } from './apiCore'
import type { TaskReview } from '../../../backend/src/types/collab-assistance'
import type { HostResources } from '../../../backend/src/types/host-resources'

export type Preset = 'laya' | 'jev' | 'compatible'
export type Mode = 'off' | 'observe' | 'assist'
export type Binding = { mode: 'off' } | { mode: 'observe' | 'assist'; profileId: string }
export type Override = Binding & { scopeKey: string }
export interface SystemOneProfile {
  id: string
  name: string
  driver: 'systemone-http-v1'
  preset: Preset
  managed: boolean
  baseUrl: string
  model: string | null
  credentialSlot: string | null
  timeoutMs: number
}

export interface SystemOneConfig {
  enabled: boolean
  profiles: SystemOneProfile[]
  defaultBinding: Binding
  overrides: Override[]
}

interface RuntimeState {
  status: 'idle' | 'installing' | 'starting' | 'ready' | 'failed'
  reason: string | null
  rssBytes: number | null
}

export type ResourceSnapshot = HostResources & { laya: RuntimeState }

export function getHostResources(signal: AbortSignal) {
  return apiRequest<ResourceSnapshot>('/studio/resources', { signal })
}

export const systemOneReasons: Record<string, string> = {
  install_disabled: '自动安装已关闭，请先准备本机模型。',
  unsupported_platform: '当前平台需要自行部署 Laya。',
  bootstrap_failed: '本机运行环境初始化失败。',
  dependency_failed: '依赖安装失败，请检查网络和可用空间。',
  model_failed: '模型下载或校验失败。',
  runtime_exited: '进程已退出。',
  startup_timeout: '启动超时。',
  startup_failed: '服务启动失败。',
  timeout: '请求超时。',
  unavailable: '服务不可用，请检查地址和进程。',
  rate_limited: '服务繁忙，请稍后重试。',
  unauthorized: '鉴权失败。',
  invalid_response: '服务响应格式不符合协议。',
  unsupported: '服务未支持全部题型。',
  model_mismatch: '响应模型与配置不一致。',
  identity_unverified: '无法核实实际模型。',
  credential_missing: '未找到服务凭据或绑定地址。',
  url_mismatch: '凭据绑定的地址不一致。',
  truncated: '输入被截断。',
  abstained: '模型选择了弃答。',
  ambiguous: '未获得足够明确的建议。',
  stale: '任务或设置已更新。',
  installing: '正在安装本机模型。',
  unknown: '上次操作未完成。',
}

export interface ProbeResult {
  status: 'ready' | 'partial' | 'failed'
  requestedModel: string | null
  reportedModel: string | null
  resolvedModel: string | null
  reason: string | null
  elapsedMs: number
  checkedAt: string
  kinds: Record<'choice' | 'score' | 'binary', 'ok' | 'invalid' | 'unsupported' | 'unknown'>
}

interface Connection {
  location: 'loopback' | 'remote'
  credentialState: 'ready' | 'unneeded' | 'missing' | 'url_mismatch'
}

export interface SystemOneSettings extends SystemOneConfig {
  version: number
  diagnostics: Record<string, Connection & { lastProbe: ProbeResult | null }>
  spaces: { scopeKey: string; name: string }[]
  runtime: RuntimeState
}

export interface SystemOneDecision {
  id: string
  goalInputId: string
  deliveryId?: string
  revision?: string | number
  stage: 'route' | 'step_review' | 'evidence_review'
  planId?: string
  planVersion?: number
  stepId?: string
  attemptId?: string
  quality?: Pick<TaskReview, 'finding' | 'checks'>
  mode: 'observe' | 'assist'
  status: 'pending' | 'completed' | 'partial' | 'fallback' | 'stale' | 'unknown'
  reason: string | null
  requestedModel: string | null
  resolvedModel: string | null
  preset: Preset
  advice: {
    intent?: string
    template?: string
    risk?: boolean
    projects: Array<{ projectId: string; role: 'inspect' | 'implement_candidate' | 'verify'; probability: number }>
  } | null
  selectedIds: string[]
  excludedIds: string[]
  findings?: Array<{
    stepId: string
    criterionIndex: number
    finding: 'missing' | 'indirect' | 'conflict' | 'direct' | 'unknown'
  }>
  createdAt: string
  elapsedMs: number | null
}

export interface SystemOnePreview {
  enabled: boolean
  mode: Mode
  profile: (Pick<SystemOneProfile, 'name' | 'preset' | 'model' | 'managed'> & Connection) | null
  runtime: RuntimeState | null
  decisions: SystemOneDecision[]
}

const settingsPath = '/studio/settings/system-one'

export function getSystemOnePreview(conversationId: string, signal?: AbortSignal) {
  return apiRequest<SystemOnePreview>('/studio/system-one/preview' + qs({ conversationId }), { signal })
}

export function getSystemOneSettings(signal?: AbortSignal) {
  return apiRequest<SystemOneSettings>(settingsPath, { signal })
}

export function getProfileDecisions(profileId: string, signal?: AbortSignal) {
  return apiRequest<{ items: SystemOneDecision[] }>(
    '/studio/system-one/decisions' + qs({ profileId, stage: 'route', limit: 5 }),
    { signal },
  )
}

export function probeSystemOne(profile: SystemOneProfile, expectedVersion: number) {
  return apiWrite<ProbeResult>('POST', settingsPath + '/test', { expectedVersion, profile })
}

export async function saveSystemOne(config: SystemOneConfig, expectedVersion: number) {
  const saved = await apiWrite<SystemOneSettings>('PUT', settingsPath, { ...config, expectedVersion })
  window.dispatchEvent(new Event('studio:system-one-changed'))
  return saved
}
