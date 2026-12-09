import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Resolution walks every PATH entry and several executable extensions. The
// config is read on every run view and queue sweep, so memoize the result for
// the lifetime of the process (PATH does not change at runtime).
const resolvedCommands = new Map<string, string>()

/**
 * Resolve a bare harness command to an absolute executable. Node children
 * launched from a GUI do not always inherit the npm-global bin directory, so
 * searching the common install locations keeps PI/DSH/OpenCode discoverable.
 */
export function resolveHarnessCommand(configured: string): string {
  const configKey = configured.trim()
  if (!configKey) return configured
  const cached = resolvedCommands.get(configKey)
  if (cached) return cached
  const resolved = resolveHarnessCommandUncached(configKey)
  resolvedCommands.set(configKey, resolved)
  return resolved
}

export function clearResolvedCommandCache(): void {
  resolvedCommands.clear()
}

function resolveHarnessCommandUncached(configured: string): string {
  const command = configured
  if (path.isAbsolute(command) || /[\\/]/.test(command)) {
    return command
  }

  const extensions =
    process.platform === 'win32'
      ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
          .split(';')
          .map((entry) => entry.trim())
          .filter(Boolean)
      : ['']
  const directories = new Set<string>()
  for (const entry of (process.env.PATH ?? '').split(path.delimiter)) {
    if (entry.trim()) directories.add(path.resolve(entry.trim()))
  }
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir()
  if (home) {
    if (process.platform === 'win32') {
      directories.add(path.join(home, 'AppData', 'Roaming', 'npm'))
    } else {
      directories.add(path.join(home, '.local', 'bin'))
      directories.add(path.join(home, '.npm-global', 'bin'))
    }
  }
  if (process.env.APPDATA) {
    directories.add(path.join(process.env.APPDATA, 'npm'))
  }
  for (const directory of [
    '/usr/local/bin',
    '/opt/homebrew/bin',
    '/usr/bin',
    '/bin',
  ]) {
    directories.add(directory)
  }

  const names = process.platform === 'win32'
    ? extensions.flatMap((extension) => [`${command}${extension}`, `${command}${extension.toLowerCase()}`])
    : [command]
  for (const directory of directories) {
    for (const name of names) {
      const candidate = path.join(directory, name)
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate
        }
      } catch {
        // Keep searching.
      }
    }
  }
  return command
}
