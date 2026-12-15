// Compatibility entry for npm run test:console. Never connect to a running user session.
import { runAcceptance } from '../ui/run-all.mjs'

await runAcceptance('console')
