/* Operator API client for workspace-scoped browsers (SPEC §7.6).
 *
 * All JSON requests go through apiCore so envelope unwrapping, bearer token
 * lookup and Idempotency-Key conventions match Fleet / Agents / Collab.
 * Binary screenshot/live responses use authenticated fetch directly and handle
 * 204 (no frame yet) / 304 (frame unchanged) without treating them as errors. */

import {
  STUDIO_API_BASE,
  StudioApiError,
  apiRequest,
  apiWrite,
  getRelayToken,
  isRecord,
  listFrom,
  qs,
  unwrapEntity,
  type StudioApiFailure,
} from '../apiCore'
import {
  browserLivePath,
  browserScreenshotPath,
  liveRequestHeaders,
  normalizeActionOutcome,
  normalizeActivityList,
  normalizeAnnotation,
  normalizeBrowserView,
  normalizeDownloadList,
  normalizeProfile,
  normalizeProfileList,
  normalizeRecordsResult,
  normalizeRuntimeStatus,
  normalizeSnapshot,
  screenshotRequestHeaders,
  type WorkspaceBrowserActionOutcome,
  type WorkspaceBrowserActionPayload,
  type WorkspaceBrowserActivityEvent,
  type WorkspaceBrowserAnnotation,
  type WorkspaceBrowserDownload,
  type WorkspaceBrowserProfile,
  type WorkspaceBrowserProfileScope,
  type WorkspaceBrowserRecordsResult,
  type WorkspaceBrowserRuntimeStatus,
  type WorkspaceBrowserSnapshot,
  type WorkspaceBrowserView,
} from './workspaceBrowserModel'

const enc = encodeURIComponent

function browserBase(browserId: string): string {
  return `/studio/browsers/${enc(browserId)}`
}

function authHeaders(): Record<string, string> {
  const token = getRelayToken()
  return token ? { Authorization: `Bearer ${token}` } : {}
}

function parseOptionalNumber(value: string | null): number | null {
  if (value === null || value.trim() === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

export interface WorkspaceBrowserScreenshot {
  blob: Blob
  revision: number | null
}

export interface WorkspaceBrowserLiveFrame {
  kind: 'frame'
  blob: Blob
  sequence: number
  revision: number | null
  etag: string | null
  tabId: string | null
  capturedAt: string | null
}

export interface WorkspaceBrowserLiveUnchanged {
  kind: 'unchanged'
  sequence: number | null
  revision: number | null
  etag: string | null
}

export interface WorkspaceBrowserLiveEmpty {
  kind: 'empty'
  sequence: number | null
  revision: number | null
}

export type WorkspaceBrowserLiveResult =
  | WorkspaceBrowserLiveFrame
  | WorkspaceBrowserLiveUnchanged
  | WorkspaceBrowserLiveEmpty

async function binaryFailure(response: Response): Promise<StudioApiError> {
  let failure: StudioApiFailure = {}
  try {
    const text = await response.text()
    if (text) {
      try {
        const parsed = JSON.parse(text) as { error?: StudioApiFailure; message?: string }
        if (parsed?.error) failure = parsed.error
        else if (typeof parsed?.message === 'string') failure = { message: parsed.message }
        else failure = { message: text.slice(0, 300) }
      } catch {
        failure = { message: text.slice(0, 300) }
      }
    }
  } catch {
    // body unreadable
  }
  if (!failure.code && !failure.message && !failure.messageEn) {
    const detail = `HTTP ${response.status} ${response.statusText}`.trim()
    failure = {
      code: `HTTP_${response.status}`,
      message: `请求失败（${detail}）。`,
      messageEn: `Request failed (${detail}).`,
    }
  }
  return new StudioApiError(response.status, failure)
}

async function binaryFetch(path: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(`${STUDIO_API_BASE}${path}`, {
      cache: 'no-store',
      ...init,
      headers: {
        ...authHeaders(),
        ...(init.headers as Record<string, string> | undefined),
      },
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    throw new StudioApiError(0, {
      code: 'NETWORK_ERROR',
      message: `无法连接本机控制面：${error instanceof Error ? error.message : String(error)}`,
      messageEn: 'Unable to reach the local control plane.',
    })
  }
}

export interface WorkspaceBrowserProfileListQuery {
  workspaceId?: string
  projectId?: string
  scope?: WorkspaceBrowserProfileScope
  scopeId?: string
}

export interface CreateWorkspaceBrowserProfileInput {
  name: string
  scope: WorkspaceBrowserProfileScope
  scopeId?: string
  persistent?: boolean
}

export interface CreateWorkspaceBrowserAnnotationInput {
  body: string
  url?: string
  selectedRef?: string
}

export interface WorkspaceBrowserSnapshotQuery {
  tabId?: string
  depth?: number
  maxNodes?: number
}

export interface WorkspaceBrowserRecordsQuery {
  after?: number
  kind?: 'all' | 'console' | 'network'
  limit?: number
}

export const workspaceBrowserApi = {
  async getRuntimeStatus(): Promise<WorkspaceBrowserRuntimeStatus> {
    const data = await apiRequest<unknown>('/studio/browser-runtime')
    return normalizeRuntimeStatus(unwrapEntity(data, 'runtime'))
  },

  async probeRuntime(): Promise<WorkspaceBrowserRuntimeStatus> {
    const data = await apiWrite<unknown>('POST', '/studio/browser-runtime/probe', {})
    return normalizeRuntimeStatus(unwrapEntity(data, 'runtime'))
  },

  async get(browserId: string): Promise<WorkspaceBrowserView> {
    const data = await apiRequest<unknown>(browserBase(browserId))
    return normalizeBrowserView(unwrapEntity(data, 'browser'))
  },

  async action(
    browserId: string,
    body: WorkspaceBrowserActionPayload,
  ): Promise<WorkspaceBrowserActionOutcome> {
    const data = await apiWrite<unknown>('POST', `${browserBase(browserId)}/actions`, body)
    return normalizeActionOutcome(data)
  },

  async close(
    browserId: string,
    options: { keepProfile?: boolean } = {},
  ): Promise<{ browser: WorkspaceBrowserView; closed: boolean }> {
    const query =
      options.keepProfile === undefined ? '' : qs({ keepProfile: options.keepProfile ? '1' : '0' })
    const data = await apiWrite<unknown>('DELETE', `${browserBase(browserId)}${query}`)
    const rec = isRecord(data) ? data : {}
    return {
      browser: normalizeBrowserView(unwrapEntity(data, 'browser')),
      closed: rec.closed !== false,
    }
  },

  async clearProfile(browserId: string): Promise<{ cleared: boolean }> {
    const data = await apiWrite<unknown>('DELETE', `${browserBase(browserId)}/profile`)
    const rec = isRecord(data) ? data : {}
    return { cleared: rec.cleared !== false }
  },

  async snapshot(
    browserId: string,
    query: WorkspaceBrowserSnapshotQuery = {},
  ): Promise<WorkspaceBrowserSnapshot> {
    const data = await apiRequest<unknown>(
      `${browserBase(browserId)}/snapshot${qs({
        tabId: query.tabId,
        depth: query.depth,
        maxNodes: query.maxNodes,
      })}`,
    )
    return normalizeSnapshot(data)
  },

  async records(
    browserId: string,
    query: WorkspaceBrowserRecordsQuery = {},
  ): Promise<WorkspaceBrowserRecordsResult> {
    const data = await apiRequest<unknown>(
      `${browserBase(browserId)}/records${qs({
        after: query.after,
        kind: query.kind,
        limit: query.limit,
      })}`,
    )
    return normalizeRecordsResult(data)
  },

  async listDownloads(browserId: string): Promise<WorkspaceBrowserDownload[]> {
    const data = await apiRequest<unknown>(`${browserBase(browserId)}/downloads`)
    return normalizeDownloadList(listFrom<unknown>(data))
  },

  async listAnnotations(browserId: string, tabId: string): Promise<WorkspaceBrowserAnnotation[]> {
    const data = await apiRequest<unknown>(
      `${browserBase(browserId)}/tabs/${enc(tabId)}/annotations`,
    )
    return listFrom<unknown>(data).map(normalizeAnnotation).filter((item) => item.id.length > 0)
  },

  async createAnnotation(
    browserId: string,
    tabId: string,
    input: CreateWorkspaceBrowserAnnotationInput,
  ): Promise<WorkspaceBrowserAnnotation> {
    const body: Record<string, unknown> = { body: input.body }
    if (input.url) body.url = input.url
    if (input.selectedRef) body.selectedRef = input.selectedRef
    const data = await apiWrite<unknown>(
      'POST',
      `${browserBase(browserId)}/tabs/${enc(tabId)}/annotations`,
      body,
    )
    return normalizeAnnotation(unwrapEntity(data, 'annotation'))
  },

  async deleteAnnotation(browserId: string, annotationId: string): Promise<void> {
    await apiWrite<unknown>(
      'DELETE',
      `${browserBase(browserId)}/annotations/${enc(annotationId)}`,
    )
  },

  async listProfiles(query: WorkspaceBrowserProfileListQuery = {}): Promise<WorkspaceBrowserProfile[]> {
    const data = await apiRequest<unknown>(
      `/studio/browser-profiles${qs({
        workspaceId: query.workspaceId,
        projectId: query.projectId,
        scope: query.scope,
        scopeId: query.scopeId,
      })}`,
    )
    return normalizeProfileList(listFrom<unknown>(data))
  },

  async createProfile(input: CreateWorkspaceBrowserProfileInput): Promise<WorkspaceBrowserProfile> {
    const body: Record<string, unknown> = { name: input.name, scope: input.scope }
    if (input.scopeId) body.scopeId = input.scopeId
    if (input.persistent !== undefined) body.persistent = input.persistent
    const data = await apiWrite<unknown>('POST', '/studio/browser-profiles', body)
    return normalizeProfile(unwrapEntity(data, 'profile'))
  },

  async deleteProfile(profileId: string): Promise<void> {
    await apiWrite<unknown>('DELETE', `/studio/browser-profiles/${enc(profileId)}`)
  },

  async cloneProfile(profileId: string, input: { name?: string } = {}): Promise<WorkspaceBrowserProfile> {
    const body = input.name?.trim() ? { name: input.name.trim() } : {}
    const data = await apiWrite<unknown>(
      'POST',
      `/studio/browser-profiles/${enc(profileId)}/clone`,
      body,
    )
    return normalizeProfile(unwrapEntity(data, 'profile'))
  },

  async activity(
    browserId: string,
    options: { limit?: number } = {},
  ): Promise<WorkspaceBrowserActivityEvent[]> {
    const data = await apiRequest<unknown>(
      `/studio/events${qs({
        browserId,
        types:
          'studio.browser.session,studio.browser.tab,studio.browser.annotation,studio.browser.download',
        limit: options.limit ?? 20,
      })}`,
    )
    return normalizeActivityList(data)
  },

  async screenshot(browserId: string, signal?: AbortSignal): Promise<WorkspaceBrowserScreenshot> {
    const response = await binaryFetch(browserScreenshotPath(browserId), {
      method: 'GET',
      signal,
      headers: screenshotRequestHeaders(getRelayToken()),
    })
    if (!response.ok) throw await binaryFailure(response)
    const revision = parseOptionalNumber(response.headers.get('x-browser-revision'))
    return { blob: await response.blob(), revision }
  },

  async live(
    browserId: string,
    options: { since?: number; etag?: string | null; signal?: AbortSignal } = {},
  ): Promise<WorkspaceBrowserLiveResult> {
    const since = options.since !== undefined && options.since > 0 ? options.since : undefined
    const response = await binaryFetch(browserLivePath(browserId, { since }), {
      method: 'GET',
      signal: options.signal,
      headers: liveRequestHeaders({ etag: options.etag, token: getRelayToken() }),
    })
    if (response.status === 304) {
      return {
        kind: 'unchanged',
        sequence: parseOptionalNumber(response.headers.get('x-browser-frame-sequence')),
        revision: parseOptionalNumber(response.headers.get('x-browser-revision')),
        etag: response.headers.get('etag'),
      }
    }
    if (response.status === 204) {
      return {
        kind: 'empty',
        sequence: parseOptionalNumber(response.headers.get('x-browser-frame-sequence')),
        revision: parseOptionalNumber(response.headers.get('x-browser-revision')),
      }
    }
    if (!response.ok) throw await binaryFailure(response)
    const sequence = parseOptionalNumber(response.headers.get('x-browser-frame-sequence'))
    if (sequence === null) {
      throw new StudioApiError(response.status, {
        code: 'INVALID_RESPONSE',
        message: '实时画面响应缺少帧序号。',
        messageEn: 'The live frame response is missing a frame sequence.',
      })
    }
    const blob = await response.blob()
    const revision = parseOptionalNumber(response.headers.get('x-browser-revision'))
    if (blob.size === 0) {
      return { kind: 'empty', sequence, revision }
    }
    return {
      kind: 'frame',
      blob,
      sequence,
      revision,
      etag: response.headers.get('etag'),
      tabId: response.headers.get('x-browser-frame-tab'),
      capturedAt: response.headers.get('x-browser-frame-timestamp'),
    }
  },
}

export default workspaceBrowserApi
