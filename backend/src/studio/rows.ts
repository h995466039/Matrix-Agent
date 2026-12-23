import type { StudioGeneration, StudioUsage } from '../types/studio.js'
import { parseJson } from '../util.js'

export interface GenerationRow {
  id: string
  cid: string
  turn_id: string
  item_id: string
  retry_of: string | null
  state: StudioGeneration['state']
  revision: number
  lease_owner: string | null
  lease_until: string | null
  lease_epoch: number
  provider_request_id: string | null
  usage_json: string | null
  error_json: string | null
  created_at: string
  started_at: string | null
  ended_at: string | null
}

export interface TurnRow {
  id: string
  cid: string
  client_id: string
  request_digest: string
  route: 'reply' | 'task'
  intent: string
  user_item_id: string
  input_id: string | null
  target_kind: string
  target_id: string
  target_version: number
  target_snapshot_json: string
  context_json: string
  refs_json: string
  receipt_json: string
  created_at: string
}

export const EMPTY_USAGE: StudioUsage = {
  inputTokens: null,
  outputTokens: null,
  cachedInputTokens: null,
  generationMs: null,
  contextWindow: null,
  source: 'unknown',
}

export function mapGenerationRow(row: GenerationRow): StudioGeneration {
  return {
    id: row.id,
    turnId: row.turn_id,
    itemId: row.item_id,
    retryOf: row.retry_of,
    revision: Number(row.revision),
    state: row.state,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    usage: parseJson<StudioUsage>(row.usage_json, { ...EMPTY_USAGE }),
    error: parseJson<StudioGeneration['error']>(row.error_json, null),
  }
}
