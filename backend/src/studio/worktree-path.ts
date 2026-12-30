import fs from 'node:fs'
import path from 'node:path'
import { sha256 } from '../util.js'

export function normalizeComparable(value: string): string {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function sameWorktreePath(left: string, right: string): boolean {
  return normalizeComparable(left) === normalizeComparable(right)
}

export function canonicalizeLenient(value: string): string {
  try {
    return fs.realpathSync.native(path.resolve(value))
  } catch {
    return path.resolve(value)
  }
}

/**
 * Stable identifier for a linked worktree. `main` is reserved for the project
 * root worktree; linked ids are derived from the canonical path so the
 * terminal runtime can verify a submitted worktree id against the real
 * `git worktree list`.
 */
export function worktreeIdForPath(pathValue: string): string {
  const canonical = canonicalizeLenient(pathValue)
  return `wt-${sha256(normalizeComparable(canonical)).slice(0, 16)}`
}
