// `orca plugin check` renders the panel once per scenario, each with the worker on a fresh host.
// `fresh` runs the real worker, so it shows Piu Desktop as it is on this computer, or offline.
import { defineCheck } from 'orca/testing'

const offline = {
  lang: 'en' as const,
  online: false,
  error: 'Piu Desktop is not running on this computer, or has not started its engine yet.',
  at: 0,
  mcp: { ready: true, port: 29317, shared: false },
  waiting: [],
  runs: [],
  workflows: [],
  boards: [],
  triggers: [],
  bots: []
}

export default defineCheck({
  fresh: {},
  offline: { requests: { 'piu.hello': { lang: 'en' }, 'piu.snapshot': offline } }
})
