import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { ApiError } from './errors.js'

const ID_ALPHABET = '0123456789ABCDEFGHJKLMNPQRSTUVWXYZ'

export function makeId(prefix: string): string {
  const bytes = randomBytes(6)
  let value = ''
  for (const byte of bytes) value += ID_ALPHABET[byte % ID_ALPHABET.length]
  return `${prefix}-${value}`
}

export function nowIso(): string {
  return new Date().toISOString()
}

export function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

export function parseJson<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

export function clampInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(parsed)))
}

export function isInside(parent: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate))
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

export function assertContained(
  parent: string,
  candidate: string,
  message = 'Path escapes its allowed root.',
): string {
  const resolvedParent = path.resolve(parent)
  const resolvedCandidate = path.resolve(candidate)
  if (!isInside(resolvedParent, resolvedCandidate)) {
    throw new ApiError(403, 'PATH_NOT_ALLOWED', '路径不在允许的根目录内。', message, {
      parent: resolvedParent,
      candidate: resolvedCandidate,
    })
  }
  return resolvedCandidate
}

export function canonicalizeExisting(pathValue: string): string {
  return fs.realpathSync.native(path.resolve(pathValue))
}

/**
 * Resolve all existing symlink components while allowing the leaf and a few
 * descendants to not exist yet.
 */
export function canonicalizePotentialPath(pathValue: string): string {
  const absolute = path.resolve(pathValue)
  const remainder: string[] = []
  let cursor = absolute
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor)
    if (parent === cursor) break
    remainder.unshift(path.basename(cursor))
    cursor = parent
  }
  const realBase = fs.realpathSync.native(cursor)
  return path.resolve(realBase, ...remainder)
}

export function assertAbsolute(pathValue: string, field: string): string {
  if (!path.isAbsolute(pathValue)) {
    throw new ApiError(400, 'VALIDATION_ERROR', `${field} 必须是绝对路径。`, `${field} must be an absolute path.`, {
      field,
    })
  }
  return path.normalize(pathValue)
}

export function safeFileName(input: string, fallback = 'artifact.txt'): string {
  const base = path.basename(input).replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, '_').trim()
  const normalized = base.replace(/[. ]+$/g, '')
  return (normalized || fallback).slice(0, 180)
}

export function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  return `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`
}

export function truncateText(value: string, maxChars = 4000): string {
  return value.length <= maxChars ? value : `${value.slice(0, maxChars)}\n…[truncated]`
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function asBoolean(value: unknown): boolean {
  return value === true || value === 1 || value === '1'
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
