import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'server.js')
if (!existsSync(entry)) {
  console.error(
    '[relay] backend build is missing. Run `npm run build`, or start from the repository root with `npm start`.',
  )
  process.exit(1)
}

if (!process.env.RELAY_WORKTREES_ROOT) {
  process.env.RELAY_WORKTREES_ROOT = path.join(os.homedir(), '.relay-worktrees')
}

await import(pathToFileURL(entry).href)
