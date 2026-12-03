import fs from 'node:fs'
import path from 'node:path'
import { ApiError } from './errors.js'
import {
  assertAbsolute,
  canonicalizeExisting,
  canonicalizePotentialPath,
  isInside,
} from './util.js'

export function validateAndCreateWorktreeRoot(
  rootValue: string,
  allowedRoots: string[],
  sourceRepo?: string,
): string {
  const absolute = assertAbsolute(rootValue, 'worktreeRoot')
  const canonicalCandidate = canonicalizePotentialPath(absolute)
  const canonicalAllowed = allowedRoots.map((entry) => canonicalizePotentialPath(entry))
  if (!canonicalAllowed.some((allowed) => isInside(allowed, canonicalCandidate))) {
    throw new ApiError(
      400,
      'PATH_NOT_ALLOWED',
      'worktreeRoot 不在允许的根目录白名单内。',
      'worktreeRoot is outside RELAY_ALLOWED_WORKTREE_ROOTS.',
      { worktreeRoot: canonicalCandidate, allowedRoots: canonicalAllowed },
    )
  }
  if (sourceRepo) {
    const source = canonicalizeExisting(sourceRepo)
    if (isInside(source, canonicalCandidate)) {
      throw new ApiError(
        400,
        'PATH_NOT_ALLOWED',
        'worktreeRoot 不能位于源仓库内部。',
        'worktreeRoot cannot be placed inside the source repository.',
        { worktreeRoot: canonicalCandidate, sourceRepo: source },
      )
    }
  }

  fs.mkdirSync(canonicalCandidate, { recursive: true, mode: 0o700 })
  const real = canonicalizeExisting(canonicalCandidate)
  if (!canonicalAllowed.some((allowed) => isInside(allowed, real))) {
    throw new ApiError(
      400,
      'PATH_NOT_ALLOWED',
      'worktreeRoot 通过符号链接逃逸出允许目录。',
      'worktreeRoot escapes its allowed root through a symbolic link.',
      { worktreeRoot: real, allowedRoots: canonicalAllowed },
    )
  }
  if (sourceRepo && isInside(canonicalizeExisting(sourceRepo), real)) {
    throw new ApiError(
      400,
      'PATH_NOT_ALLOWED',
      'worktreeRoot 不能位于源仓库内部。',
      'worktreeRoot cannot be placed inside the source repository.',
      { worktreeRoot: real },
    )
  }
  return real
}

export function assertRealPathInside(parent: string, candidate: string): string {
  const realParent = canonicalizeExisting(parent)
  const realCandidate = canonicalizeExisting(candidate)
  if (!isInside(realParent, realCandidate)) {
    throw new ApiError(
      403,
      'PATH_NOT_ALLOWED',
      '路径通过符号链接逃逸出允许目录。',
      'The resolved path escapes its allowed root.',
      { parent: realParent, candidate: realCandidate },
    )
  }
  return realCandidate
}

export function assertDirectPathNotSymlink(pathValue: string): void {
  const stat = fs.lstatSync(pathValue)
  if (stat.isSymbolicLink()) {
    throw new ApiError(
      400,
      'PATH_NOT_ALLOWED',
      '项目路径不能是符号链接。',
      'The project path must not be a symbolic link.',
      { path: pathValue },
    )
  }
}
