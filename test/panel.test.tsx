import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panelModule from '../src/panel'
import type { Snapshot } from '../src/protocol'

let panel: TestPanel | undefined
afterEach(() => panel?.unmount())

/** Whether the panel draws this text anywhere: as a child, a title or a label. */
const shows = (text: string): boolean => JSON.stringify(panel!.tree()).includes(JSON.stringify(text))

const snapshot = (over: Partial<Snapshot> = {}): Snapshot => ({
  lang: 'en',
  online: true,
  error: null,
  at: 1,
  mcp: { ready: true, port: 29317, shared: false },
  waiting: [
    {
      key: 'wait:exec-1/review',
      kind: 'approval',
      title: 'Review the notes',
      why: '“Release” stopped and waits for your decision.',
      since: null,
      answer: 'decision',
      executionId: 'exec-1',
      signal: 'review',
      seq: 7,
      approveLabel: 'Ship it',
      rejectLabel: null
    }
  ],
  runs: [
    {
      id: 'exec-3',
      title: 'Release 1.1',
      workflow: 'release',
      status: 'failed',
      active: false,
      step: 'build',
      stepTitle: 'Build',
      startedAt: null,
      error: 'build broke'
    }
  ],
  workflows: [{ name: 'release', title: 'Release', steps: ['Build', 'Review the notes'], asks: true, inputs: [{ name: 'version', required: true, description: null }] }],
  boards: [],
  triggers: [],
  bots: [],
  ...over
})

function host(state: Snapshot, answers: Record<string, unknown> = {}) {
  const asked: { name: string; input: unknown }[] = []
  const record =
    (name: string, answer: unknown) =>
    (input: unknown) => {
      asked.push({ name, input })
      return answer
    }
  return {
    asked,
    host: mockHost({
      requests: {
        'piu.hello': { lang: state.lang },
        'piu.snapshot': state,
        'piu.respond': record('piu.respond', { ok: true, error: null }),
        'piu.retry': record('piu.retry', { ok: true, error: null }),
        'piu.start': record('piu.start', { ok: true, error: null, id: 'exec-9' }),
        ...answers
      } as any
    })
  }
}

test('approves a decision with the label the process gave it', async () => {
  const { host: h, asked } = host(snapshot())
  panel = await mount(panelModule, { host: h })
  assert.ok(shows('Review the notes'))
  await panel.press({ role: 'button', text: 'Ship it' })
  assert.deepEqual(asked, [{ name: 'piu.respond', input: { executionId: 'exec-1', decision: 'approved', signal: 'review', seq: 7 } }])
  assert.ok(shows('Approved: the process goes on.'))
  // Titled in the panel's language, not with Orca's default English title.
  assert.ok(shows('Done'))
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})

test('retries a failed run from the step it stopped on', async () => {
  const { host: h, asked } = host(snapshot())
  panel = await mount(panelModule, { host: h })
  await panel.select({ label: 'Piu sections' }, 'processes')
  await panel.press({ role: 'button', text: 'Retry from this step' })
  assert.deepEqual(asked, [{ name: 'piu.retry', input: { id: 'exec-3', step: 'build' } }])
})

test('will not start a process until its required inputs are filled', async () => {
  const { host: h, asked } = host(snapshot())
  panel = await mount(panelModule, { host: h })
  await panel.select({ label: 'Piu sections' }, 'processes')
  await panel.select({ label: 'Process' }, 'release')
  await panel.press({ role: 'button', text: 'Start' })
  assert.ok(shows('Fill in: version'))
  assert.deepEqual(asked, [])
  await panel.type({ label: 'version (required)' }, '1.3.0')
  await panel.press({ role: 'button', text: 'Start' })
  assert.equal(asked.length, 1)
  assert.deepEqual((asked[0] as { input: any }).input.inputs, { version: '1.3.0' })
})

test('speaks Russian when the worker says so', async () => {
  const { host: h } = host(snapshot({ lang: 'ru', waiting: [] }))
  panel = await mount(panelModule, { host: h })
  assert.ok(shows('Ничего не ждёт вашего ответа'))
})

test('says what to do when Piu Desktop is not running', async () => {
  const { host: h } = host(snapshot({ online: false, error: 'Piu Desktop is not running on this computer.', waiting: [], runs: [], workflows: [] }))
  panel = await mount(panelModule, { host: h })
  assert.ok(shows('Piu on this computer does not answer'))
  assert.match(JSON.stringify(panel.tree()), /Open Piu Desktop/)
})
