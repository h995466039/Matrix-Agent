// The old HP demo required a particular checkout and a live server. Keep the
// test:e2e:demo command, now backed by the shared three-repository delivery test.
import { runAcceptance } from '../../tests/ui/run-all.mjs'

await runAcceptance('demo')
