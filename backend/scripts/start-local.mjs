import os from 'node:os'
import path from 'node:path'

if (!process.env.RELAY_WORKTREES_ROOT) {
  process.env.RELAY_WORKTREES_ROOT = path.join(os.homedir(), '.relay-worktrees')
}

await import('../dist/server.js')
