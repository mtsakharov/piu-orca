import { afterEach, assert, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import * as main from '../src/worker'
import { fakeEngine, typical, type FakeEngine } from './fake-engine'

let engine: FakeEngine | null = null
let worker: TestWorker | null = null

afterEach(async () => {
  await worker?.deactivate()
  await engine?.close()
  worker = null
  engine = null
  delete process.env.PIU_DATA_DIR
})

process.env.PIU_ORCA_MCP_PORT = '0'

async function start(answers: Record<string, unknown> = typical, options: { language?: string; settings?: Record<string, any>; storage?: Record<string, any> } = {}) {
  engine = await fakeEngine({ ...answers }, { language: options.language })
  process.env.PIU_DATA_DIR = engine.dir
  worker = await mountWorker(main, { host: mockHost({ settings: options.settings, storage: options.storage }) })
  return { engine, worker }
}

test('a snapshot says what waits, what runs and what can be started, in the person’s words', async () => {
  const { worker } = await start()
  const snapshot = await worker.request('piu.snapshot', { fresh: true })
  assert.equal(snapshot.online, true)
  assert.equal(snapshot.lang, 'en')

  const [decision, blocked] = snapshot.waiting
  assert.equal(decision.title, 'Review the notes')
  assert.equal(decision.why, '“Release” stopped and waits for your decision.')
  assert.equal(decision.answer, 'decision')
  assert.equal(decision.signal, 'review')
  assert.equal(decision.seq, 7)
  assert.equal(decision.approveLabel, 'Ship it')
  assert.equal(blocked.answer, null)
  assert.equal(blocked.why, 'This agent cannot run: Degraded: LastRunFailed')

  // A chat turn is not a process a person ran.
  assert.deepEqual(
    snapshot.runs.map((run) => run.id),
    ['exec-1', 'exec-3']
  )
  assert.equal(snapshot.runs[0].stepTitle, 'Review the notes')
  assert.equal(snapshot.runs[0].active, true)
  // An agent's own loop and chat turns are not offered to start.
  assert.deepEqual(
    snapshot.workflows.map((flow) => flow.name),
    ['release']
  )
  assert.deepEqual(snapshot.workflows[0].inputs, [{ name: 'version', required: true, description: 'e.g. 1.2.0' }])
  assert.equal(snapshot.workflows[0].asks, true)
  assert.deepEqual(snapshot.boards, [{ name: 'launch', columns: [{ name: 'Todo', count: 2 }, { name: 'Done', count: 1 }], cards: 3 }])
  assert.deepEqual(snapshot.triggers, [{ name: 'nightly', watches: 'on schedule 0 3 * * *', starts: 'process “release”', broken: null }])
  assert.deepEqual(snapshot.bots, [{ name: 'dev', title: 'Developer', state: 'ready' }])
  assert.equal(snapshot.mcp.ready, true)
  assert.ok(snapshot.mcp.port)

  const bar = worker.host.callsOf('statusBar.update').at(-1) as any
  assert.equal(bar.text, 'Piu: 2 waiting')
  assert.equal(bar.tone, 'warning')
  assert.deepEqual(worker.refusals, [])
})

test('speaks the language chosen in Piu Desktop, unless the setting says otherwise', async () => {
  let { worker } = await start(typical, { language: 'ru' })
  let snapshot = await worker.request('piu.snapshot', { fresh: true })
  assert.equal(snapshot.lang, 'ru')
  assert.equal(snapshot.waiting[0].why, 'Процесс «Release» остановился и ждёт вашего решения.')
  await worker.deactivate()
  await engine!.close()
  ;({ worker } = await start(typical, { language: 'ru', settings: { language: 'en' } }))
  snapshot = await worker.request('piu.snapshot', { fresh: true })
  assert.equal(snapshot.lang, 'en')
})

test('notifies once for each new thing that waits', async () => {
  const { worker } = await start()
  await worker.request('piu.snapshot', { fresh: true })
  await worker.request('piu.snapshot', { fresh: true })
  const shown = worker.host.callsOf('notifications.show')
  assert.equal(shown.length, 1)
  assert.equal((shown[0] as any).title, 'Piu: 2 items wait for your answer')
})

test('answers a decision on the exact wait it was shown, without asking Piu again', async () => {
  const { worker, engine } = await start({ ...typical, hitl_respond: { ok: true } })
  const done = await worker.request('piu.respond', { executionId: 'exec-1', decision: 'approved', signal: 'review', seq: 7 })
  assert.deepEqual(done, { ok: true, error: null })
  const respond = engine.calls.find((c) => c.tool === 'hitl_respond')
  assert.deepEqual(respond?.args, { id: 'exec-1', decision: 'approved', signal: 'review', expectedSeq: 7 })
  assert.equal(engine.calls.some((c) => c.tool === 'hitl_get'), false)
})

test('says why Piu refused an answer', async () => {
  const { worker } = await start({
    ...typical,
    hitl_respond: () => {
      throw new Error('stale: the wait moved on (seq 8)')
    }
  })
  const done = await worker.request('piu.respond', { executionId: 'exec-1', decision: 'rejected', seq: 7 })
  assert.deepEqual(done, { ok: false, error: 'stale: the wait moved on (seq 8)' })
})

test('starts a process with what was typed, once per key', async () => {
  const { worker, engine } = await start({ ...typical, run: { id: 'exec-9' } })
  const done = await worker.request('piu.start', { workflow: 'release', inputs: { version: '1.3.0', note: '  ' }, key: 'k-1' })
  assert.deepEqual(done, { ok: true, error: null, id: 'exec-9' })
  assert.deepEqual(engine.calls.find((c) => c.tool === 'run')?.args, { workflow: 'release', inputs: { version: '1.3.0' }, idempotencyKey: 'k-1' })
})

test('without Piu Desktop the panel and the status bar say so', async () => {
  const { worker } = await start()
  process.env.PIU_DATA_DIR = '/nonexistent/piu'
  const snapshot = await worker.request('piu.snapshot', { fresh: true })
  assert.equal(snapshot.online, false)
  assert.match(snapshot.error ?? '', /Piu Desktop is not running/)
  const bar = worker.host.callsOf('statusBar.update').at(-1) as any
  assert.equal(bar.text, 'Piu: offline')
  assert.equal(bar.tone, 'danger')
})

test('mirrors an Orca agent onto its board when the setting is on, reusing the columns there', async () => {
  let created = 0
  const { worker, engine } = await start(
    {
      ...typical,
      board_list: { boards: [{ name: 'orca' }] },
      // A board an earlier version made in Russian.
      board_get: { columns: [{ name: 'Работает' }, { name: 'Ждёт человека' }, { name: 'Готово' }] },
      task_create: () => ({ id: `task_${++created}` }),
      task_move: { ok: true },
      task_comment: { ok: true }
    },
    { settings: { syncAgents: true } }
  )
  const event = { workspaceId: null, paneKey: 'tab-1:pane-1', title: '✳ Fix the login form', receivedAt: 1 }
  await worker.emit('agent.status.changed', { ...event, state: 'working' })
  await worker.emit('agent.status.changed', { ...event, state: 'waiting' })
  await worker.emit('agent.status.changed', { ...event, state: 'done', mainAgent: { state: 'done', outcome: 'failure', stateStartedAt: 2 } })
  // The handlers queue their work; wait until the chain has drained.
  for (let i = 0; i < 50 && engine.calls.filter((c) => c.tool === 'task_comment').length === 0; i++) await new Promise((r) => setTimeout(r, 20))

  assert.equal(engine.calls.some((c) => c.tool === 'apply' || c.tool === 'column_create'), false)
  const create = engine.calls.find((c) => c.tool === 'task_create')
  assert.equal(create?.args.title, 'Fix the login form')
  assert.equal(create?.args.column, 'Работает')
  assert.deepEqual(
    engine.calls.filter((c) => c.tool === 'task_move').map((c) => c.args.column),
    ['Ждёт человека', 'Готово']
  )
  assert.equal(engine.calls.find((c) => c.tool === 'task_comment')?.args.text, 'The agent finished: failure')
})

test('creates the agents’ board only when it does not exist, and never overwrites one', async () => {
  const { worker, engine } = await start(
    {
      ...typical,
      board_list: { boards: [] },
      apply: { ok: true },
      board_get: { columns: [] },
      column_create: { ok: true },
      task_create: { id: 'task_1' }
    },
    { settings: { syncAgents: true } }
  )
  await worker.emit('agent.status.changed', { workspaceId: null, paneKey: 'p', title: 'Agent', state: 'working', receivedAt: 1 })
  for (let i = 0; i < 50 && !engine.calls.some((c) => c.tool === 'task_create'); i++) await new Promise((r) => setTimeout(r, 20))
  assert.equal(engine.calls.find((c) => c.tool === 'apply')?.args.createOnly, true)
  assert.deepEqual(
    engine.calls.filter((c) => c.tool === 'column_create').map((c) => [c.args.column, c.args.after ?? null]),
    [
      ['Working', null],
      ['Needs a person', 'Working'],
      ['Done', 'Needs a person']
    ]
  )
})

test('does nothing with Orca agents while the setting is off', async () => {
  const { worker, engine } = await start()
  await worker.emit('agent.status.changed', { workspaceId: null, paneKey: 'p', title: 'Agent', state: 'working', receivedAt: 1 })
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(engine.calls.some((c) => c.tool.startsWith('task_')), false)
})
