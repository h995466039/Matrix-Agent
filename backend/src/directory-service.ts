import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ApiError } from './errors.js'

export interface DirectoryRoot {
  name: string
  path: string
}

export interface DirectoryEntry {
  name: string
  path: string
  hasGit: boolean
  hidden: boolean
}

export interface DirectoryListing {
  path: string
  parent?: string
  home: string
  roots: DirectoryRoot[]
  entries: DirectoryEntry[]
  isGitRepo: boolean
  truncated: boolean
}

const MAX_ENTRIES = 300
const ROOTS_TTL_MS = 60_000

let rootsCache: { at: number; roots: DirectoryRoot[] } | null = null

function fallbackRoots(): DirectoryRoot[] {
  if (process.platform !== 'win32') {
    return [{ name: '/', path: '/' }]
  }
  const homeRoot = path.parse(os.homedir()).root
  const roots = new Set<string>()
  if (homeRoot) roots.add(homeRoot)
  roots.add('C:\\')
  return [...roots].map((root) => ({ name: root, path: root }))
}

function listWindowsRoots(): DirectoryRoot[] {
  try {
    const output = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Get-PSDrive -PSProvider FileSystem | ForEach-Object { $_.Root }',
      ],
      {
        encoding: 'utf8',
        timeout: 3_000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    )
    const roots = output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((root) => {
        try {
          return path.parse(root).root || root
        } catch {
          return root
        }
      })
      .filter(Boolean)
    const unique = new Map<string, DirectoryRoot>()
    for (const root of roots) {
      const key = process.platform === 'win32' ? root.toLowerCase() : root
      unique.set(key, { name: root, path: root })
    }
    if (unique.size > 0) return [...unique.values()]
  } catch {
    // Fall back to the home drive and C: when PowerShell is unavailable.
  }
  return fallbackRoots()
}

function listRoots(): DirectoryRoot[] {
  if (process.platform !== 'win32') return [{ name: '/', path: '/' }]
  const now = Date.now()
  if (rootsCache && now - rootsCache.at < ROOTS_TTL_MS) return rootsCache.roots
  const roots = listWindowsRoots()
  rootsCache = { at: now, roots }
  return roots
}

function normalizeTarget(value: string | undefined): string {
  const home = os.homedir()
  const trimmed = (value ?? '').trim()
  if (trimmed.length > 4_096) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      '目录路径过长。',
      'The directory path is too long.',
      { maxLength: 4_096 },
    )
  }
  if (!trimmed) return home
  if (trimmed === '~') return home
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(home, trimmed.slice(2))
  }
  // Windows drive letters are often entered as "D:"; path.resolve would keep
  // the process's current directory on that drive instead of its root.
  if (/^[A-Za-z]:$/.test(trimmed)) return `${trimmed}\\`
  return path.resolve(trimmed)
}

function entryHasGit(directory: string): boolean {
  try {
    return fs.existsSync(path.join(directory, '.git'))
  } catch {
    return false
  }
}

export function listDirectories(value?: string): DirectoryListing {
  const target = normalizeTarget(value)
  let stat: fs.Stats
  try {
    stat = fs.statSync(target)
  } catch {
    throw new ApiError(
      404,
      'RESOURCE_NOT_FOUND',
      `目录不存在：${target}`,
      `Directory was not found: ${target}`,
      { path: target },
    )
  }
  if (!stat.isDirectory()) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      `路径不是目录：${target}`,
      `The path is not a directory: ${target}`,
      { path: target },
    )
  }

  let resolved: string
  try {
    resolved = fs.realpathSync.native(target)
  } catch {
    throw new ApiError(
      403,
      'PATH_NOT_ALLOWED',
      `无法解析目录：${target}`,
      `Unable to resolve the directory: ${target}`,
      { path: target },
    )
  }

  let dirents: fs.Dirent[]
  try {
    dirents = fs.readdirSync(resolved, { withFileTypes: true })
  } catch {
    throw new ApiError(
      403,
      'PATH_NOT_ALLOWED',
      `没有权限读取目录：${resolved}`,
      `The directory cannot be read: ${resolved}`,
      { path: resolved },
    )
  }

  const directories = dirents
    .filter((item) => item.isDirectory() && !item.isSymbolicLink())
    .map((item) => ({
      name: item.name,
      path: path.join(resolved, item.name),
      hidden: item.name.startsWith('.'),
    }))
    .sort((left, right) => {
      if (left.hidden !== right.hidden) return left.hidden ? 1 : -1
      return left.name.localeCompare(right.name, undefined, {
        numeric: true,
        sensitivity: 'base',
      })
    })

  const truncated = directories.length > MAX_ENTRIES
  const entries: DirectoryEntry[] = directories.slice(0, MAX_ENTRIES).map((item) => ({
    ...item,
    hasGit: entryHasGit(item.path),
  }))

  const parentPath = path.dirname(resolved)
  const parent =
    parentPath === resolved || parentPath === '.' ? undefined : parentPath

  return {
    path: resolved,
    ...(parent ? { parent } : {}),
    home: os.homedir(),
    roots: listRoots(),
    entries,
    isGitRepo: entryHasGit(resolved),
    truncated,
  }
}
