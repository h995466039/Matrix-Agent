import fs from 'node:fs'
import path from 'node:path'
import type { RelayDatabase } from '../db.js'
import { parseJson } from '../util.js'
import { isStudioDemoCatalogEnabled } from './catalog.js'
import type { StudioReasoningEffort } from '../types/studio.js'
import type { ReplyAdapterAttachment, ReplyAdapterHistoryEntry } from './reply-adapter.js'
import { OPENCODE_GO_MODEL_ID, OPENCODE_GO_REASONING_OPTIONS } from './opencode-go-adapter.js'
import {
  DEFAULT_REASONING_OPTIONS,
  isReasoningEffortToken,
  sanitizeReasoningOptions,
} from './reasoning.js'
import {
  buildBodyWithInlineTextAttachments,
  isExecutableFilename,
  isTextAttachmentMime,
  MAX_INLINE_TEXT_ATTACHMENT_BYTES,
  MAX_INLINE_TEXT_TOTAL_BYTES,
  validateTextAttachmentContent,
  type InlineTextAttachment,
} from './attachments.js'
import type { GenerationRow, TurnRow } from './rows.js'

const VISION_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp']
const MAX_HISTORY_IMAGES_PER_TURN = 4
const MAX_HISTORY_IMAGES_TOTAL = 8
const HISTORY_IMAGE_TOKENS = 1024
const COMPLETED_ITEM_STATES = new Set([
  'completed',
  'complete',
  'final',
  'done',
  'passed',
  'accepted',
  'resolved',
  'succeeded',
  'success',
])

export class StudioGenerationFailure extends Error {
  readonly code: string
  readonly retryable: boolean

  constructor(code: string, message: string, retryable: boolean) {
    super(message)
    this.name = 'StudioGenerationFailure'
    this.code = code
    this.retryable = retryable
  }
}

export interface SnapshotModelDescriptor {
  id: string
  version?: number
  name?: string
  contextWindow?: number | null
  mimeTypes?: string[]
  maxBytes?: number
  reasoningOptions?: StudioReasoningEffort[]
}

export interface TurnTargetSnapshot {
  name?: string
  kind?: string
  id?: string
  version?: number
  harness?: string
  modelId?: string | null
  modelVersion?: number | null
  reasoningEffort?: StudioReasoningEffort | string | null
  reasoningOptions?: StudioReasoningEffort[]
  models?: SnapshotModelDescriptor[]
  body?: string
  attachmentIds?: string[]
  [key: string]: unknown
}

interface ModelRow {
  id: string
  version: number
  provider: string
  remote_model: string
  endpoint_ref: string
  limits_json: string
  enabled: number
}

interface StoredLimits {
  name?: unknown
  contextWindow?: unknown
  vision?: unknown
  reasoning?: unknown
  reasoningOptions?: unknown
  mimeTypes?: unknown
  maxBytes?: unknown
  [key: string]: unknown
}

interface RawItemRow {
  id: string
  seq: number | bigint
  kind: string
  source_type: string
  source_id: string | null
  source_key: string
  body: string | null
  payload_json: string
  item_revision: number | bigint
}

export interface GenerationModelInfo {
  id: string
  name: string
  version: number
  contextWindow: number | null
  mimeTypes: string[]
  maxBytes: number
  reasoningOptions: StudioReasoningEffort[]
  isFixture: boolean
}

export interface PreparedGenerationInput {
  model: GenerationModelInfo
  body: string
  history: ReplyAdapterHistoryEntry[]
  attachments: ReplyAdapterAttachment[]
  reasoningEffort: StudioReasoningEffort | null
}

interface HistoryCache {
  fixtureByModel: Map<string, boolean>
}

interface HistoryTurnRow {
  id: string
  cid: string
  route: string
  user_item_id: string
  target_snapshot_json: string
  context_json: string
}

interface PriorTurnRow extends HistoryTurnRow {
  user_seq: number | bigint | null
}

interface TurnGenerationRow {
  id: string
  cid: string
  turn_id: string
  item_id: string
  state: string
}

interface EligibleTurn {
  turn: HistoryTurnRow
  userRow: RawItemRow
  replyRow: RawItemRow
  userText: string
  replyText: string
}

interface AttachmentRow {
  id: string
  filename: string
  mime: string
  size_bytes: number
  storage_key: string
  state: string
  expires_at: string | null
}

interface AttachmentReadContext {
  baseDir: string
  realBaseDir: string
  now: string
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
}

function mimeArray(value: unknown): string[] {
  return stringArray(value).map((entry) => entry.trim().toLowerCase())
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function resolveGenerationModel(
  db: RelayDatabase,
  snapshot: TurnTargetSnapshot,
): GenerationModelInfo {
  const snapshotModelId =
    typeof snapshot.modelId === 'string' && snapshot.modelId.trim()
      ? snapshot.modelId.trim()
      : null
  const models = Array.isArray(snapshot.models) ? snapshot.models : []
  let modelId = snapshotModelId
  if (!modelId) {
    const first = models.find(
      (entry) => entry && typeof entry.id === 'string' && entry.id.trim().length > 0,
    )
    if (first) modelId = first.id.trim()
    else if (snapshot.kind === 'team') modelId = 'mdl-chat'
    else {
      throw new StudioGenerationFailure('MODEL_UNAVAILABLE', '当前轮次没有可用的模型。', false)
    }
  }
  const row = db
    .prepare(
      `SELECT id, version, provider, remote_model, endpoint_ref, limits_json, enabled
       FROM studio_models WHERE id = ? ORDER BY version DESC LIMIT 1`,
    )
    .get(modelId) as ModelRow | undefined
  if (row && Number(row.enabled) === 0) {
    throw new StudioGenerationFailure('MODEL_UNAVAILABLE', `模型 ${modelId} 已停用。`, false)
  }
  const descriptor = models.find((entry) => entry && entry.id === modelId)
  const limits = row ? parseJson<StoredLimits>(row.limits_json, {}) : {}
  const name =
    typeof descriptor?.name === 'string' && descriptor.name.trim()
      ? descriptor.name.trim()
      : typeof limits.name === 'string' && limits.name.trim()
        ? limits.name.trim()
        : modelId
  const version =
    typeof descriptor?.version === 'number' && Number.isFinite(descriptor.version)
      ? descriptor.version
      : typeof snapshot.modelVersion === 'number' && Number.isFinite(snapshot.modelVersion)
        ? snapshot.modelVersion
        : row
          ? Number(row.version)
          : 1
  const contextWindow =
    typeof descriptor?.contextWindow === 'number' && Number.isFinite(descriptor.contextWindow)
      ? descriptor.contextWindow
      : typeof limits.contextWindow === 'number' && Number.isFinite(limits.contextWindow)
        ? limits.contextWindow
        : null
  let mimeTypes = Array.isArray(descriptor?.mimeTypes)
    ? mimeArray(descriptor.mimeTypes)
    : Array.isArray(limits.mimeTypes)
      ? mimeArray(limits.mimeTypes)
      : limits.vision === true
        ? [...VISION_MIME_TYPES]
        : []
  let maxBytes =
    typeof descriptor?.maxBytes === 'number' && Number.isFinite(descriptor.maxBytes)
      ? descriptor.maxBytes
      : typeof limits.maxBytes === 'number' && Number.isFinite(limits.maxBytes)
        ? limits.maxBytes
        : 0
  const reasoningSupported =
    limits.reasoning === true ||
    (limits.reasoning === undefined && row?.provider === 'fixture')
  const descriptorOptions = Array.isArray(descriptor?.reasoningOptions)
    ? sanitizeReasoningOptions(descriptor.reasoningOptions)
    : null
  const snapshotOptions = Array.isArray(snapshot.reasoningOptions)
    ? sanitizeReasoningOptions(snapshot.reasoningOptions)
    : null
  const storedOptions = Array.isArray(limits.reasoningOptions)
    ? sanitizeReasoningOptions(limits.reasoningOptions)
    : null
  let reasoningOptions = descriptorOptions
    ? descriptorOptions
    : snapshotOptions
      ? snapshotOptions
      : storedOptions && storedOptions.length > 0
        ? storedOptions
        : reasoningSupported
          ? [...DEFAULT_REASONING_OPTIONS]
          : []
  let isFixture = row
    ? row.provider === 'fixture' || String(row.endpoint_ref ?? '').startsWith('fixture://')
    : modelId === 'mdl-chat' || modelId === 'mdl-vision'
  if (isFixture && !isStudioDemoCatalogEnabled()) {
    throw new StudioGenerationFailure('MODEL_UNAVAILABLE', '该会话的模型不可用，请选择其他模型。', false)
  }
  if (modelId === OPENCODE_GO_MODEL_ID) {
    // The fixed OpenCode Go model is always routed through the dedicated
    // text-only CLI adapter, regardless of broader catalog metadata.
    mimeTypes = []
    maxBytes = 0
    reasoningOptions = [...OPENCODE_GO_REASONING_OPTIONS]
    isFixture = false
  }
  return {
    id: modelId,
    name,
    version,
    contextWindow,
    mimeTypes,
    maxBytes,
    reasoningOptions,
    isFixture,
  }
}

export function prepareGenerationInput(args: {
  db: RelayDatabase
  generation: GenerationRow
  turn: TurnRow
  snapshot: TurnTargetSnapshot
  userItem: {
    body: string | null
    seq: number | bigint
    payload_json: string
  }
  model: GenerationModelInfo
  dataDir?: string
}): PreparedGenerationInput {
  const { db, generation, turn, snapshot, userItem, model } = args
  const body =
    typeof userItem.body === 'string'
      ? userItem.body
      : typeof snapshot.body === 'string'
        ? snapshot.body
        : ''
  const context = parseJson<Record<string, unknown>>(turn.context_json, {})
  const mode = typeof context.mode === 'string' ? context.mode : 'thread'
  const reasoningEffort = resolveReasoningEffort(snapshot, model)
  const attachmentContext = createAttachmentReadContext(db, args.dataDir)
  const loadedAttachments = loadAttachments(
    db,
    generation.cid,
    snapshot,
    userItem,
    model,
    attachmentContext,
  )
  // Inline text/code attachments for every model path are annotated into the
  // current user body only. They never enter history or adapter attachment
  // payloads, so later turns cannot re-send prior attachment data.
  const promptBody = buildBodyWithInlineTextAttachments(body, loadedAttachments.inlineText)
  const history = loadHistory({
    db,
    generation,
    turn,
    context,
    mode,
    userItem,
    model,
    body: promptBody,
    attachmentCount: loadedAttachments.adapter.length,
    attachmentContext,
  })
  return {
    model,
    body: promptBody,
    history,
    attachments: loadedAttachments.adapter,
    reasoningEffort,
  }
}

function resolveReasoningEffort(
  snapshot: TurnTargetSnapshot,
  model: GenerationModelInfo,
): StudioReasoningEffort | null {
  const raw = snapshot.reasoningEffort
  if (raw === undefined || raw === null || raw === '') return null
  if (raw === 'auto') return 'auto'
  if (!isReasoningEffortToken(raw)) {
    throw new StudioGenerationFailure('VALIDATION_ERROR', '推理强度不合法。', false)
  }
  if (!model.reasoningOptions.includes(raw)) {
    throw new StudioGenerationFailure(
      'CAPABILITY_UNSUPPORTED',
      `模型 ${model.name} 不支持推理强度 ${raw}。`,
      false,
    )
  }
  return raw
}

function uniqueAttachmentIds(sourceIds: unknown): string[] {
  if (!Array.isArray(sourceIds)) return []
  return Array.from(
    new Set(sourceIds.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)),
  )
}

function findAttachmentRow(
  db: RelayDatabase,
  attachmentId: string,
  conversationId: string,
): AttachmentRow | undefined {
  return db
    .prepare(
      `SELECT id, filename, mime, size_bytes, storage_key, state, expires_at
       FROM attachments WHERE id = ? AND work_conversation_id = ?`,
    )
    .get(attachmentId, conversationId) as AttachmentRow | undefined
}

function createAttachmentReadContext(
  db: RelayDatabase,
  dataDir?: string,
): AttachmentReadContext {
  const baseDir = resolveDataDir(db, dataDir)
  let realBaseDir = baseDir
  try {
    realBaseDir = fs.realpathSync(baseDir)
  } catch {
    // Keep the resolved path; the read below reports missing files.
  }
  return { baseDir, realBaseDir, now: new Date().toISOString() }
}

function readSafeAttachmentBytes(
  context: AttachmentReadContext,
  attachmentId: string,
  storageKey: string,
): Buffer {
  // Only relative keys under dataDir/attachments (created by the attachment
  // service) are readable. Arbitrary absolute or traversal paths are refused.
  const normalizedKey = storageKey.replaceAll('\\', '/')
  if (
    !normalizedKey ||
    path.isAbsolute(storageKey) ||
    !normalizedKey.startsWith('attachments/') ||
    normalizedKey.split('/').some((part) => !part || part === '..' || part === '.')
  ) {
    throw new StudioGenerationFailure('ATTACHMENT_INVALID', `附件 ${attachmentId} 存储位置无效。`, false)
  }
  const fullPath = path.resolve(context.baseDir, storageKey)
  const relative = path.relative(context.baseDir, fullPath)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new StudioGenerationFailure('ATTACHMENT_INVALID', `附件 ${attachmentId} 存储位置无效。`, false)
  }
  let realFile: string
  try {
    realFile = fs.realpathSync(fullPath)
  } catch {
    throw new StudioGenerationFailure('ATTACHMENT_INVALID', `附件 ${attachmentId} 内容不可读取。`, false)
  }
  const realRelative = path.relative(context.realBaseDir, realFile)
  if (!realRelative || realRelative.startsWith('..') || path.isAbsolute(realRelative)) {
    throw new StudioGenerationFailure('ATTACHMENT_INVALID', `附件 ${attachmentId} 存储位置无效。`, false)
  }
  try {
    return fs.readFileSync(realFile)
  } catch {
    throw new StudioGenerationFailure('ATTACHMENT_INVALID', `附件 ${attachmentId} 内容不可读取。`, false)
  }
}

function isVisionCapableModel(model: GenerationModelInfo): boolean {
  return Array.isArray(model.mimeTypes)
    ? model.mimeTypes.some(
        (mime) => typeof mime === 'string' && mime.trim().toLowerCase().startsWith('image/'),
      )
    : false
}

function historyAttachmentIds(
  userRow: RawItemRow,
  turnSnapshot: Record<string, unknown>,
): string[] {
  const payload = parseJson<Record<string, unknown>>(userRow.payload_json, {})
  const fromPayload = Array.isArray(payload.attachmentIds)
    ? uniqueAttachmentIds(payload.attachmentIds)
    : []
  if (fromPayload.length > 0) return fromPayload
  return Array.isArray(turnSnapshot.attachmentIds)
    ? uniqueAttachmentIds(turnSnapshot.attachmentIds)
    : []
}

function loadHistoryImagesForTurn(args: {
  db: RelayDatabase
  conversationId: string
  userRow: RawItemRow
  turnSnapshot: Record<string, unknown>
  model: GenerationModelInfo
  attachmentContext: AttachmentReadContext
  limit: number
}): ReplyAdapterAttachment[] {
  const { db, conversationId, userRow, turnSnapshot, model, attachmentContext } = args
  if (args.limit <= 0 || !isVisionCapableModel(model)) return []
  const ids = historyAttachmentIds(userRow, turnSnapshot)
  if (ids.length === 0) return []
  const acceptedMimes = new Set(
    model.mimeTypes.map((mime) => mime.trim().toLowerCase()).filter((mime) => mime.length > 0),
  )
  const images: ReplyAdapterAttachment[] = []
  for (const attachmentId of ids) {
    if (images.length >= args.limit) break
    const row = findAttachmentRow(db, attachmentId, conversationId)
    if (!row) continue
    if (row.state !== 'attached' && row.state !== 'ready') continue
    if (row.expires_at && row.expires_at < attachmentContext.now) continue
    const mime = typeof row.mime === 'string' ? row.mime.trim().toLowerCase() : ''
    if (!mime.startsWith('image/') || !acceptedMimes.has(mime)) continue
    if (model.maxBytes > 0 && Number(row.size_bytes) > model.maxBytes) continue
    let bytes: Buffer
    try {
      bytes = readSafeAttachmentBytes(
        attachmentContext,
        attachmentId,
        typeof row.storage_key === 'string' ? row.storage_key : '',
      )
    } catch {
      // Historical images are best-effort: missing, unreadable or unsafe old
      // files are skipped without failing the new generation or leaking paths.
      continue
    }
    if (bytes.length === 0) continue
    if (model.maxBytes > 0 && bytes.length > model.maxBytes) continue
    images.push({
      id: row.id,
      mime,
      ...(row.filename ? { filename: row.filename } : {}),
      bytes: new Uint8Array(bytes),
    })
  }
  return images
}

function loadAttachments(
  db: RelayDatabase,
  conversationId: string,
  snapshot: TurnTargetSnapshot,
  userItem: { payload_json: string },
  model: GenerationModelInfo,
  attachmentContext: AttachmentReadContext,
): { adapter: ReplyAdapterAttachment[]; inlineText: InlineTextAttachment[] } {
  const payload = parseJson<Record<string, unknown>>(userItem.payload_json, {})
  const sourceIds = Array.isArray(snapshot.attachmentIds)
    ? snapshot.attachmentIds
    : Array.isArray(payload.attachmentIds)
      ? payload.attachmentIds
      : []
  const ids = uniqueAttachmentIds(sourceIds)
  if (ids.length === 0) return { adapter: [], inlineText: [] }
  const textOnlyGo = model.id === OPENCODE_GO_MODEL_ID
  const adapter: ReplyAdapterAttachment[] = []
  const inlineText: InlineTextAttachment[] = []
  let totalInlineBytes = 0

  const loadInlineText = (
    row: AttachmentRow,
    attachmentId: string,
    mime: string,
    filename: string,
  ): void => {
    if (isExecutableFilename(filename)) {
      throw new StudioGenerationFailure(
        'ATTACHMENT_INVALID',
        `附件 ${filename} 是可执行文件，不能发送给文本模型。`,
        false,
      )
    }
    if (Number(row.size_bytes) > MAX_INLINE_TEXT_ATTACHMENT_BYTES) {
      throw new StudioGenerationFailure(
        'CAPABILITY_UNSUPPORTED',
        `文本附件 ${filename} 超过单文件 ${MAX_INLINE_TEXT_ATTACHMENT_BYTES} 字节上限。`,
        false,
      )
    }
    const bytes = readSafeAttachmentBytes(
      attachmentContext,
      attachmentId,
      typeof row.storage_key === 'string' ? row.storage_key : '',
    )
    if (bytes.length === 0) {
      throw new StudioGenerationFailure('ATTACHMENT_INVALID', `附件 ${attachmentId} 内容为空。`, false)
    }
    if (bytes.length > MAX_INLINE_TEXT_ATTACHMENT_BYTES) {
      throw new StudioGenerationFailure(
        'CAPABILITY_UNSUPPORTED',
        `文本附件 ${filename} 超过单文件 ${MAX_INLINE_TEXT_ATTACHMENT_BYTES} 字节上限。`,
        false,
      )
    }
    totalInlineBytes += bytes.length
    if (totalInlineBytes > MAX_INLINE_TEXT_TOTAL_BYTES) {
      throw new StudioGenerationFailure(
        'CAPABILITY_UNSUPPORTED',
        `文本附件总大小超过 ${MAX_INLINE_TEXT_TOTAL_BYTES} 字节上限。`,
        false,
      )
    }
    const checked = validateTextAttachmentContent(new Uint8Array(bytes))
    if (!checked.ok || typeof checked.text !== 'string') {
      throw new StudioGenerationFailure(
        'ATTACHMENT_INVALID',
        `附件 ${filename} 不能作为文本发送：${checked.reason ?? '内容不是有效文本。'}`,
        false,
      )
    }
    inlineText.push({
      id: row.id,
      filename,
      mime,
      sizeBytes: bytes.length,
      text: checked.text,
    })
  }

  for (const attachmentId of ids) {
    const row = findAttachmentRow(db, attachmentId, conversationId)
    if (!row) {
      throw new StudioGenerationFailure('ATTACHMENT_INVALID', `附件 ${attachmentId} 不存在或不属于当前会话。`, false)
    }
    if (row.state !== 'attached' && row.state !== 'ready') {
      throw new StudioGenerationFailure('ATTACHMENT_INVALID', `附件 ${attachmentId} 尚未就绪或已失效。`, false)
    }
    if (row.expires_at && row.expires_at < attachmentContext.now) {
      throw new StudioGenerationFailure('ATTACHMENT_INVALID', `附件 ${attachmentId} 已过期。`, false)
    }
    const mime = typeof row.mime === 'string' ? row.mime.trim().toLowerCase() : ''
    const filename = typeof row.filename === 'string' && row.filename.trim() ? row.filename.trim() : 'attachment.txt'

    if (textOnlyGo) {
      if (mime.startsWith('image/')) {
        throw new StudioGenerationFailure(
          'CAPABILITY_UNSUPPORTED',
          `当前模型仅支持纯文本对话，不支持图片附件 ${filename}。`,
          false,
        )
      }
      if (!isTextAttachmentMime(mime)) {
        throw new StudioGenerationFailure(
          'CAPABILITY_UNSUPPORTED',
          `当前模型仅支持小型纯文本/代码附件，不支持 ${mime || 'unknown'} 附件 ${filename}。`,
          false,
        )
      }
      loadInlineText(row, attachmentId, mime, filename)
      continue
    }

    if (mime.startsWith('image/')) {
      if (model.mimeTypes.length === 0 || !model.mimeTypes.includes(mime)) {
        throw new StudioGenerationFailure(
          'CAPABILITY_UNSUPPORTED',
          `模型 ${model.name} 不支持 ${mime} 图片输入。`,
          false,
        )
      }
      if (model.maxBytes > 0 && Number(row.size_bytes) > model.maxBytes) {
        throw new StudioGenerationFailure(
          'CAPABILITY_UNSUPPORTED',
          `图片附件超过模型允许的大小上限。`,
          false,
        )
      }
      const bytes = readSafeAttachmentBytes(
        attachmentContext,
        attachmentId,
        typeof row.storage_key === 'string' ? row.storage_key : '',
      )
      if (bytes.length === 0) {
        throw new StudioGenerationFailure('ATTACHMENT_INVALID', `附件 ${attachmentId} 内容为空。`, false)
      }
      if (model.maxBytes > 0 && bytes.length > model.maxBytes) {
        throw new StudioGenerationFailure('CAPABILITY_UNSUPPORTED', '图片附件超过模型允许的大小上限。', false)
      }
      adapter.push({
        id: row.id,
        mime,
        ...(row.filename ? { filename: row.filename } : {}),
        bytes: new Uint8Array(bytes),
      })
      continue
    }

    if (isTextAttachmentMime(mime)) {
      loadInlineText(row, attachmentId, mime, filename)
      continue
    }

    throw new StudioGenerationFailure(
      'CAPABILITY_UNSUPPORTED',
      `当前模型不支持 ${mime || 'unknown'} 附件；仅支持受支持的文本/代码附件或图片附件。`,
      false,
    )
  }
  return { adapter, inlineText }
}

function resolveDataDir(db: RelayDatabase, explicit?: string): string {
  if (typeof explicit === 'string' && explicit.trim()) return path.resolve(explicit)
  if (db.filename && db.filename !== ':memory:') {
    return path.dirname(path.resolve(db.filename))
  }
  if (process.env.RELAY_DATA_DIR && process.env.RELAY_DATA_DIR.trim()) {
    return path.resolve(process.env.RELAY_DATA_DIR)
  }
  return path.resolve(process.cwd(), 'data')
}

function loadHistory(args: {
  db: RelayDatabase
  generation: GenerationRow
  turn: TurnRow
  context: Record<string, unknown>
  mode: string
  userItem: { seq: number | bigint }
  model: GenerationModelInfo
  body: string
  attachmentCount: number
  attachmentContext: AttachmentReadContext
}): ReplyAdapterHistoryEntry[] {
  const { db, generation, turn, context, mode, userItem, model, body, attachmentCount, attachmentContext } =
    args
  const cache: HistoryCache = { fixtureByModel: new Map() }
  const currentSeq = Number(userItem.seq)
  if (mode === 'fresh') return []
  if (mode === 'anchor') {
    const anchored = loadAnchorHistory({
      db,
      generation,
      context,
      userItemSeq: currentSeq,
      cache,
      model,
      attachmentContext,
    })
    return trimHistory(anchored, model, body, attachmentCount)
  }
  if (mode !== 'thread' && mode !== 'latest') {
    throw new StudioGenerationFailure('VALIDATION_ERROR', `不支持的上下文模式 ${mode}。`, false)
  }
  const priorTurns = db
    .prepare(
      `SELECT t.id, t.cid, t.route, t.user_item_id, t.target_snapshot_json, t.context_json,
              i.seq AS user_seq
       FROM studio_turns t
       LEFT JOIN work_conversation_items i
         ON i.id = t.user_item_id AND i.work_conversation_id = t.cid
       WHERE t.cid = ? AND t.rowid < (SELECT rowid FROM studio_turns WHERE id = ?)
       ORDER BY t.rowid ASC`,
    )
    .all(generation.cid, turn.id) as unknown as PriorTurnRow[]
  let minSeq = 0
  for (let index = priorTurns.length - 1; index >= 0; index -= 1) {
    const prior = priorTurns[index]
    if (!prior) continue
    const priorContext = parseJson<Record<string, unknown>>(prior.context_json, {})
    if (priorContext.mode === 'fresh') {
      if (prior.user_seq !== null && prior.user_seq !== undefined) {
        minSeq = Number(prior.user_seq)
      }
      break
    }
  }
  const candidates: Array<{ seq: number; prior: PriorTurnRow }> = []
  for (const prior of priorTurns) {
    if (prior.route !== 'reply') continue
    if (prior.user_seq === null || prior.user_seq === undefined) continue
    const seq = Number(prior.user_seq)
    if (!Number.isFinite(seq) || seq < minSeq || seq >= currentSeq) continue
    candidates.push({ seq, prior })
  }
  candidates.sort((left, right) => left.seq - right.seq)
  const vision = isVisionCapableModel(model)
  let remainingHistoryImages = MAX_HISTORY_IMAGES_TOTAL
  const timeline: Array<{ seq: number; entries: ReplyAdapterHistoryEntry[] }> = []
  // Walk newest to oldest so the global history image cap keeps the most recent
  // usable images while the text history retains all eligible prior turns.
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const candidate = candidates[index]
    if (!candidate) continue
    const eligible = loadEligibleTurn(db, candidate.prior, cache, {
      allowEmptyUserText: vision,
    })
    if (!eligible) continue
    const turnSnapshot = parseJson<Record<string, unknown>>(
      candidate.prior.target_snapshot_json,
      {},
    )
    const images =
      vision && remainingHistoryImages > 0
        ? loadHistoryImagesForTurn({
            db,
            conversationId: generation.cid,
            userRow: eligible.userRow,
            turnSnapshot,
            model,
            attachmentContext,
            limit: Math.min(MAX_HISTORY_IMAGES_PER_TURN, remainingHistoryImages),
          })
        : []
    remainingHistoryImages -= images.length
    if (!eligible.userText && images.length === 0) continue
    timeline.push({
      seq: candidate.seq,
      entries: [
        {
          role: 'user',
          text: eligible.userText,
          ...(images.length > 0 ? { attachments: images } : {}),
        },
        { role: 'assistant', text: eligible.replyText },
      ],
    })
  }
  timeline.sort((left, right) => left.seq - right.seq)
  const entries = timeline.slice(-500).flatMap((entry) => entry.entries)
  return trimHistory(entries, model, body, attachmentCount)
}

function loadAnchorHistory(args: {
  db: RelayDatabase
  generation: GenerationRow
  context: Record<string, unknown>
  userItemSeq: number
  cache: HistoryCache
  model: GenerationModelInfo
  attachmentContext: AttachmentReadContext
}): ReplyAdapterHistoryEntry[] {
  const { db, generation, context, userItemSeq, cache, model, attachmentContext } = args
  const vision = isVisionCapableModel(model)
  const itemId = context.itemId
  const itemRevision = context.itemRevision
  if (typeof itemId !== 'string' || !itemId.trim() || typeof itemRevision !== 'number') {
    throw new StudioGenerationFailure('VALIDATION_ERROR', 'anchor 上下文必须包含 itemId 和 itemRevision。', false)
  }
  const row = db
    .prepare(
      `SELECT id, seq, kind, source_type, source_id, source_key, body, payload_json, item_revision
       FROM work_conversation_items WHERE id = ? AND work_conversation_id = ?`,
    )
    .get(itemId, generation.cid) as RawItemRow | undefined
  if (!row || Number(row.seq) >= userItemSeq) {
    throw new StudioGenerationFailure('ANCHOR_NOT_FOUND', '找不到当前会话中可引用的历史记录。', false)
  }
  if (Number(row.item_revision) !== itemRevision) {
    throw new StudioGenerationFailure('ANCHOR_STALE', '被引用的历史记录版本已变化，请重新选择。', false)
  }
  if (!isPublicItem(row)) {
    throw new StudioGenerationFailure('CONTEXT_UNAVAILABLE', '被引用的历史记录不是已完成公开内容。', false)
  }
  if (row.source_type === 'studio_reply') {
    const turn = findTurnForReplyRow(db, row, generation.cid)
    if (!turn || turn.route !== 'reply' || isFixtureTurn(db, turn, cache)) {
      throw new StudioGenerationFailure('CONTEXT_UNAVAILABLE', '该记录无法作为对话上下文，请选择其他消息。', false)
    }
    if (!row.source_id) {
      throw new StudioGenerationFailure('CONTEXT_UNAVAILABLE', '被引用的回复缺少生成记录。', false)
    }
    const replyGeneration = db
      .prepare(
        `SELECT id, cid, turn_id, item_id, state FROM studio_generations
         WHERE id = ? AND cid = ?`,
      )
      .get(row.source_id, generation.cid) as TurnGenerationRow | undefined
    if (!replyGeneration || replyGeneration.state !== 'completed' || replyGeneration.turn_id !== turn.id) {
      throw new StudioGenerationFailure('CONTEXT_UNAVAILABLE', '被引用的回复不是已完成的公开记录。', false)
    }
    if (!isCompletedReplyRow(row) || isDemoReplyRow(db, row, cache)) {
      throw new StudioGenerationFailure('CONTEXT_UNAVAILABLE', '只能引用已完成的模型回复。', false)
    }
    const userRow = getItemById(db, turn.user_item_id, generation.cid)
    const replyText = bodyTextOf(row)
    if (
      !userRow ||
      userRow.source_type !== 'studio_user' ||
      !isPublicItem(userRow) ||
      isDemoItemPayload(userRow) ||
      !replyText
    ) {
      throw new StudioGenerationFailure('CONTEXT_UNAVAILABLE', '被引用的记录上下文不完整或不可发送。', false)
    }
    const userText = bodyTextOf(userRow)
    const turnSnapshot = parseJson<Record<string, unknown>>(turn.target_snapshot_json, {})
    const images = vision
      ? loadHistoryImagesForTurn({
          db,
          conversationId: generation.cid,
          userRow,
          turnSnapshot,
          model,
          attachmentContext,
          limit: MAX_HISTORY_IMAGES_PER_TURN,
        })
      : []
    if (!userText && images.length === 0) {
      throw new StudioGenerationFailure('CONTEXT_UNAVAILABLE', '被引用的记录上下文不完整或不可发送。', false)
    }
    return [
      {
        role: 'user',
        text: userText,
        ...(images.length > 0 ? { attachments: images } : {}),
      },
      { role: 'assistant', text: replyText },
    ]
  }
  if (row.source_type === 'studio_user') {
    const turn = findTurnByUserItem(db, generation.cid, row.id)
    if (!turn || turn.route !== 'reply' || isFixtureTurn(db, turn, cache)) {
      throw new StudioGenerationFailure('CONTEXT_UNAVAILABLE', '该记录无法作为对话上下文，请选择其他消息。', false)
    }
    const eligible = loadEligibleTurn(db, turn, cache, { allowEmptyUserText: vision })
    if (!eligible || eligible.userRow.id !== row.id) {
      throw new StudioGenerationFailure('CONTEXT_UNAVAILABLE', '被引用的提问还没有可用的模型回复。', false)
    }
    const turnSnapshot = parseJson<Record<string, unknown>>(turn.target_snapshot_json, {})
    const images = vision
      ? loadHistoryImagesForTurn({
          db,
          conversationId: generation.cid,
          userRow: eligible.userRow,
          turnSnapshot,
          model,
          attachmentContext,
          limit: MAX_HISTORY_IMAGES_PER_TURN,
        })
      : []
    if (!eligible.userText && images.length === 0) {
      throw new StudioGenerationFailure('CONTEXT_UNAVAILABLE', '被引用的提问还没有可用的模型回复。', false)
    }
    return [
      {
        role: 'user',
        text: eligible.userText,
        ...(images.length > 0 ? { attachments: images } : {}),
      },
    ]
  }
  throw new StudioGenerationFailure('CONTEXT_UNAVAILABLE', '被引用的历史记录不是可发送的对话内容。', false)
}

function loadEligibleTurn(
  db: RelayDatabase,
  turn: HistoryTurnRow,
  cache: HistoryCache,
  options: { allowEmptyUserText?: boolean } = {},
): EligibleTurn | null {
  if (turn.route !== 'reply') return null
  if (isFixtureTurn(db, turn, cache)) return null
  const generation = latestGenerationForTurn(db, turn)
  if (!generation || generation.state !== 'completed') return null
  const userRow = getItemById(db, turn.user_item_id, turn.cid)
  if (
    !userRow ||
    userRow.source_type !== 'studio_user' ||
    !isPublicItem(userRow) ||
    isDemoItemPayload(userRow)
  ) {
    return null
  }
  const userText = bodyTextOf(userRow)
  if (!userText && !options.allowEmptyUserText) return null
  const replyRow = getItemById(db, generation.item_id, turn.cid)
  if (
    !replyRow ||
    replyRow.source_type !== 'studio_reply' ||
    !isPublicItem(replyRow) ||
    !isCompletedReplyRow(replyRow) ||
    isDemoReplyRow(db, replyRow, cache)
  ) {
    return null
  }
  const replyText = bodyTextOf(replyRow)
  if (!replyText) return null
  return { turn, userRow, replyRow, userText, replyText }
}

function latestGenerationForTurn(
  db: RelayDatabase,
  turn: HistoryTurnRow,
): TurnGenerationRow | undefined {
  return db
    .prepare(
      `SELECT id, cid, turn_id, item_id, state FROM studio_generations
       WHERE cid = ? AND turn_id = ?
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(turn.cid, turn.id) as TurnGenerationRow | undefined
}

function getItemById(
  db: RelayDatabase,
  itemId: string,
  conversationId: string,
): RawItemRow | undefined {
  return db
    .prepare(
      `SELECT id, seq, kind, source_type, source_id, source_key, body, payload_json, item_revision
       FROM work_conversation_items WHERE id = ? AND work_conversation_id = ?`,
    )
    .get(itemId, conversationId) as RawItemRow | undefined
}

function findTurnById(
  db: RelayDatabase,
  conversationId: string,
  turnId: string,
): HistoryTurnRow | undefined {
  return db
    .prepare(
      `SELECT id, cid, route, user_item_id, target_snapshot_json, context_json
       FROM studio_turns WHERE id = ? AND cid = ?`,
    )
    .get(turnId, conversationId) as HistoryTurnRow | undefined
}

function findTurnByUserItem(
  db: RelayDatabase,
  conversationId: string,
  userItemId: string,
): HistoryTurnRow | undefined {
  return db
    .prepare(
      `SELECT id, cid, route, user_item_id, target_snapshot_json, context_json
       FROM studio_turns WHERE cid = ? AND user_item_id = ?
       ORDER BY rowid DESC LIMIT 1`,
    )
    .get(conversationId, userItemId) as HistoryTurnRow | undefined
}

function findTurnForReplyRow(
  db: RelayDatabase,
  row: RawItemRow,
  conversationId: string,
): HistoryTurnRow | undefined {
  const payload = parseJson<Record<string, unknown>>(row.payload_json, {})
  if (typeof payload.turnId === 'string' && payload.turnId.trim()) {
    const byPayload = findTurnById(db, conversationId, payload.turnId.trim())
    if (byPayload) return byPayload
  }
  if (row.source_id) {
    return db
      .prepare(
        `SELECT t.id, t.cid, t.route, t.user_item_id, t.target_snapshot_json, t.context_json
         FROM studio_generations g JOIN studio_turns t ON t.id = g.turn_id
         WHERE g.id = ? AND g.cid = ?`,
      )
      .get(row.source_id, conversationId) as HistoryTurnRow | undefined
  }
  return undefined
}

function isPublicItem(row: RawItemRow): boolean {
  const payload = parseJson<Record<string, unknown>>(row.payload_json, {})
  if (payload.private === true || payload.hidden === true || payload.visibility === 'private') {
    return false
  }
  return true
}

function isDemoItemPayload(row: RawItemRow): boolean {
  const payload = parseJson<Record<string, unknown>>(row.payload_json, {})
  return payload.demo === true || payload.fixture === true
}

function isCompletedReplyRow(row: RawItemRow): boolean {
  const payload = parseJson<Record<string, unknown>>(row.payload_json, {})
  const state = typeof payload.state === 'string' ? payload.state.toLowerCase() : ''
  return COMPLETED_ITEM_STATES.has(state)
}

function bodyTextOf(row: RawItemRow): string {
  const text = typeof row.body === 'string' ? row.body : ''
  return text.trim() ? text : ''
}

function snapshotTargetModelId(snapshot: Record<string, unknown>): string | null {
  if (typeof snapshot.modelId === 'string' && snapshot.modelId.trim()) {
    return snapshot.modelId.trim()
  }
  const models = Array.isArray(snapshot.models) ? snapshot.models : []
  for (const entry of models) {
    if (isRecord(entry) && typeof entry.id === 'string' && entry.id.trim()) {
      return entry.id.trim()
    }
  }
  if (snapshot.kind === 'team') return 'mdl-chat'
  return null
}

function isFixtureModelId(
  db: RelayDatabase,
  modelId: string,
  cache: HistoryCache,
): boolean {
  if (!cache.fixtureByModel.has(modelId)) {
    const row = db
      .prepare(
        `SELECT provider, endpoint_ref FROM studio_models
         WHERE id = ? ORDER BY version DESC LIMIT 1`,
      )
      .get(modelId) as { provider: string; endpoint_ref: string } | undefined
    const fixture = row
      ? row.provider === 'fixture' || String(row.endpoint_ref ?? '').startsWith('fixture://')
      : modelId === 'mdl-chat' || modelId === 'mdl-vision'
    cache.fixtureByModel.set(modelId, fixture)
  }
  return cache.fixtureByModel.get(modelId) === true
}

function isFixtureTurn(
  db: RelayDatabase,
  turn: HistoryTurnRow,
  cache: HistoryCache,
): boolean {
  const snapshot = parseJson<Record<string, unknown>>(turn.target_snapshot_json, {})
  if (snapshot.demo === true || snapshot.fixture === true) return true
  const modelId = snapshotTargetModelId(snapshot)
  if (!modelId) return true
  return isFixtureModelId(db, modelId, cache)
}

function isDemoReplyRow(
  db: RelayDatabase,
  row: RawItemRow,
  cache: HistoryCache,
): boolean {
  if (isDemoItemPayload(row)) return true
  const payload = parseJson<Record<string, unknown>>(row.payload_json, {})
  const modelId =
    typeof payload.modelId === 'string' && payload.modelId.trim()
      ? payload.modelId.trim()
      : null
  if (modelId && isFixtureModelId(db, modelId, cache)) return true
  return false
}

function trimHistory(
  entries: ReplyAdapterHistoryEntry[],
  model: GenerationModelInfo,
  currentBody: string,
  attachmentCount: number,
): ReplyAdapterHistoryEntry[] {
  const window = model.contextWindow
  if (!window || window <= 0) return entries
  const budget = Math.max(0, window - 1024)
  const currentTokens = estimateTokens(currentBody) + attachmentCount * 85
  let start = 0
  const remainingTokens = () =>
    entries.slice(start).reduce((total, entry) => total + historyEntryTokens(entry), 0)
  while (start < entries.length && currentTokens + remainingTokens() > budget) {
    start += 1
  }
  while (start < entries.length && entries[start]?.role !== 'user') {
    start += 1
  }
  return entries.slice(start)
}

function historyEntryTokens(entry: ReplyAdapterHistoryEntry): number {
  const images = Array.isArray(entry.attachments) ? entry.attachments.length : 0
  return estimateTokens(entry.text) + 4 + images * HISTORY_IMAGE_TOKENS
}

function estimateTokens(text: string): number {
  if (!text) return 0
  return Math.ceil(text.length / 4)
}
