// Compatibility entry for npm run test:warroom. CI runs these cases once via test:acceptance.
import { runAcceptance } from '../tests/ui/run-all.mjs'

await runAcceptance('warroom')
