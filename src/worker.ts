// The plugin's worker: the only part that talks to Piu. It answers the panel, keeps the status bar
// item current, tells the person when something starts to wait for them, gives the agents Orca
// launches a fixed address for Piu's tools (src/proxy.ts) and, when the setting is on, mirrors the
// status of Orca's agents onto a Piu board.
// A save restarts it and drops in-memory state, so what must survive lives in orca.storage.
import type { OrcaWorkerApi } from 'orca/worker'
import { pickLang, strings, type Lang, type Strings } from './i18n'
import { call, engineBase, PiuError, piuLanguage } from './piu'
import type { Board, BoardDetail, Bot, Done, McpStatus, Run, Snapshot, Trigger, Waiting, Workflow } from './protocol'
import { DEFAULT_PORT, startProxy, type Proxy } from './proxy'

const POLL_MS = 20_000
const FRESH_MS = 5_000
/** Workflows, boards, triggers and agents change rarely: read them at most this often. */
const SLOW_MS = 60_000
const SEEN = 'seenWaiting'
const CARDS = 'agentCards'
const COLUMNS = 'agentBoardColumns'
const LOCALE = 'orcaLocale'
const ACTIVE = new Set(['running', 'awaitingSignal', 'awaitingInput', 'pending', 'paused', 'held'])

type AgentState = 'working' | 'blocked' | 'waiting' | 'done'
type Role = 'working' | 'waiting' | 'done'
const roleOf = (state: AgentState): Role => (state === 'working' ? 'working' : state === 'done' ? 'done' : 'waiting')
type AgentCard = { task: string; column: string; title: string }

const time = (value: unknown): number | null => {
  const at = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(at) ? at : null
}
const text = (error: unknown): string =>
  error instanceof PiuError ? error.message : String((error as Error)?.message ?? error)

/** One turn of a chat with an agent is stored as a workflow of its own; a person never starts those. */
const internal = (name: string): boolean => /^chat-turn-/.test(name)

let proxy: Proxy | null = null
let poller: ReturnType<typeof setInterval> | null = null

export default function activate(orca: OrcaWorkerApi): void {
  let last: Snapshot | null = null
  let building: Promise<Snapshot> | null = null
  let slow: { at: number; workflows: Workflow[]; boards: Board[]; triggers: Trigger[]; bots: Bot[] } | null = null
  /** Workflow details by name, kept while the workflow's generation stays the same. */
  const flowCache = new Map<string, { generation: unknown; flow: Workflow; steps: Map<string, string> }>()
  const stepTitle = (workflow: string, step: string): string => flowCache.get(workflow)?.steps.get(step) || step
  let mcp: McpStatus = { ready: false, port: null, shared: false }

  async function setting<T>(key: string, fallback: T): Promise<T> {
    try {
      const value = await orca.settings.get(key)
      return value === undefined || value === null ? fallback : (value as T)
    } catch {
      return fallback
    }
  }

  async function language(): Promise<Lang> {
    const chosen = await setting<string>('language', 'auto')
    const piu = chosen === 'auto' ? await piuLanguage() : null
    let locale: string | null = null
    try {
      locale = ((await orca.storage.get(LOCALE)) as string | null) ?? null
    } catch {
      locale = null
    }
    return pickLang(chosen, piu, locale)
  }

  // --- reading Piu --------------------------------------------------------------------------

  async function readWorkflows(agents: Set<string>): Promise<Workflow[]> {
    const listed = await call<{ items?: { name: string; generation?: unknown }[] }>('list', { kind: 'Workflow' })
    const items = (listed.items ?? [])
      // An agent's own loop is started by messaging the agent, not from a list of processes.
      .filter((item) => !internal(item.name) && !agents.has(item.name))
      .slice(0, 60)
    const flows = await Promise.all(
      items.map(async ({ name, generation }): Promise<Workflow> => {
        const cached = flowCache.get(name)
        if (cached && cached.generation === generation && generation !== undefined) return cached.flow
        try {
          const got = await call<{
            title?: string
            nodes?: any[]
            inputs?: Record<string, { required?: boolean; description?: string }>
          }>('workflow_get', { name })
          const nodes = got.nodes ?? []
          const flow: Workflow = {
            name,
            title: got.title || name,
            steps: nodes.map((node) => String(node.title || node.name)),
            asks: nodes.some((node) => node.kind === 'decision' || node.activity === 'hitl.approval'),
            inputs: Object.entries(got.inputs ?? {}).map(([input, spec]) => ({
              name: input,
              required: Boolean(spec?.required),
              description: spec?.description ? String(spec.description) : null
            }))
          }
          flowCache.set(name, {
            generation,
            flow,
            steps: new Map(nodes.map((node) => [String(node.name), String(node.title || node.name)]))
          })
          return flow
        } catch {
          return { name, title: name, steps: [], asks: false, inputs: [] }
        }
      })
    )
    for (const name of [...flowCache.keys()]) if (!items.some((item) => item.name === name)) flowCache.delete(name)
    return flows.sort((a, b) => a.title.localeCompare(b.title))
  }

  /** A source that fails leaves its part empty instead of taking the whole panel down. */
  async function part<T>(read: () => Promise<T>, empty: T): Promise<T> {
    try {
      return await read()
    } catch (error) {
      if (error instanceof PiuError && error.reason === 'offline') throw error
      orca.log(`read failed: ${text(error)}`)
      return empty
    }
  }

  async function readSlow(t: Strings, full: boolean): Promise<NonNullable<typeof slow>> {
    if (!full && slow && Date.now() - slow.at < SLOW_MS) return slow
    const [botList, boardList, triggerList] = await Promise.all([
      part(() => call<{ agents?: any[] }>('agent_list', { limit: 100 }), { agents: [] }),
      part(() => call<{ boards?: { name: string }[] }>('board_list', { limit: 50 }), { boards: [] }),
      part(() => call<{ triggers?: any[] }>('trigger_list', { limit: 100 }), { triggers: [] })
    ])
    const bots: Bot[] = (botList.agents ?? []).map((bot) => ({
      name: String(bot.name),
      title: String(bot.title || bot.name),
      state: bot.paused
        ? t.agentPaused
        : Array.isArray(bot.conditions) && bot.conditions.length
          ? String(bot.conditions[0])
          : String(bot.ready) === 'True'
            ? t.agentReady
            : ''
    }))
    const workflows = await part(() => readWorkflows(new Set(bots.map((bot) => `agent-${bot.name}`))), [])
    const boards: Board[] = await Promise.all(
      (boardList.boards ?? []).slice(0, 20).map(async ({ name }) => {
        try {
          const board = await call<{ columns?: { name: string; count?: number }[] }>('board_get', { board: name, limit: 1 })
          const columns = (board.columns ?? []).map((c) => ({ name: String(c.name), count: c.count ?? 0 }))
          return { name, columns, cards: columns.reduce((sum, c) => sum + c.count, 0) }
        } catch {
          return { name, columns: [], cards: 0 }
        }
      })
    )
    const triggers: Trigger[] = (triggerList.triggers ?? []).map((trigger) => {
      const w = trigger.watches ?? {}
      const watches = w.cron
        ? t.onSchedule(String(w.cron))
        : w.tracker
          ? t.boardColumn(String(w.tracker), w.column ? String(w.column) : null)
          : w.webhook
            ? t.webhook
            : String(w.event || trigger.type || t.someEvent)
      return {
        name: String(trigger.name),
        watches,
        starts: trigger.workflow
          ? t.startsFlow(String(trigger.workflow))
          : trigger.agent
            ? t.startsAgent(String(trigger.agent))
            : t.startsNothing,
        broken: trigger.workflowMissing ? t.flowMissing : trigger.agentMissing ? t.agentMissing : null
      }
    })
    slow = { at: Date.now(), workflows, boards, triggers, bots }
    return slow
  }

  /** What waits, in the person's words, with what the panel needs to answer it. */
  function waitingOf(item: any, t: Strings): Waiting {
    const wait = item.wait ?? null
    const flow = String(wait?.workflowTitle || wait?.workflow || '')
    let title = String(item.title ?? '')
    let why = String(item.why ?? '')
    let answer: Waiting['answer'] = null
    if (wait && (item.kind === 'approval' || item.kind === 'hold')) {
      const step = String(wait.nodeTitle || stepTitle(String(wait.workflow ?? ''), String(wait.node ?? '')))
      title = String(wait.title || step || title)
      if (item.kind === 'hold') {
        why = wait.question ? String(wait.question) : t.holdWhy
        answer = 'hold'
      } else {
        why = wait.answerableBy === 'owner' ? t.ownerWhy(flow) : t.approvalWhy(flow)
        answer = 'decision'
      }
    } else if (wait && item.kind === 'signal') {
      why = t.signalWhy(String(wait.signal ?? ''))
    } else if (item.kind === 'agent_blocked' && Array.isArray(item.agent?.conditions) && item.agent.conditions.length) {
      why = t.blockedWhy(String(item.agent.conditions[0]))
    }
    return {
      key: String(item.key),
      kind: String(item.kind),
      title,
      why,
      since: time(item.since),
      answer,
      executionId: wait?.executionId ? String(wait.executionId) : null,
      signal: wait?.signal ? String(wait.signal) : null,
      seq: typeof wait?.seq === 'number' ? wait.seq : null,
      approveLabel: wait?.approveLabel ? String(wait.approveLabel) : null,
      rejectLabel: wait?.rejectLabel ? String(wait.rejectLabel) : null
    }
  }

  /** `full` reads everything again; `poll` reads what waits and what runs, and the rest when it is due. */
  type Mode = 'cached' | 'poll' | 'full'

  async function build(full: boolean): Promise<Snapshot> {
    const lang = await language()
    const t = strings(lang)
    const empty = { waiting: [], runs: [], workflows: [], boards: [], triggers: [], bots: [] }
    try {
      await engineBase()
      const [attention, runList, rest] = await Promise.all([
        call<{ items?: any[] }>('attention'),
        part(() => call<{ executions?: any[] }>('executions_list', { limit: 30 }), { executions: [] }),
        readSlow(t, full)
      ])
      const waiting = (attention.items ?? []).map((item) => waitingOf(item, t))
      const runs: Run[] = (runList.executions ?? [])
        .filter((run) => !internal(String(run.workflow ?? '')))
        .slice(0, 12)
        .map((run) => ({
          id: String(run.id),
          title: String(run.title || run.workflowTitle || run.workflow || run.id),
          workflow: String(run.workflow ?? ''),
          status: String(run.status ?? ''),
          active: ACTIVE.has(String(run.status ?? '')),
          step: run.currentNode ? String(run.currentNode) : null,
          stepTitle: run.currentNode ? stepTitle(String(run.workflow ?? ''), String(run.currentNode)) : null,
          startedAt: time(run.startedAt),
          error: run.errorMsg ? String(run.errorMsg).slice(0, 300) : null
        }))
      const { workflows, boards, triggers, bots } = rest
      return { lang, online: true, error: null, at: Date.now(), mcp, waiting, runs, workflows, boards, triggers, bots }
    } catch (error) {
      return { lang, online: false, error: text(error), at: Date.now(), mcp, ...empty }
    }
  }

  async function refresh(mode: Mode): Promise<Snapshot> {
    if (mode === 'cached' && last && Date.now() - last.at < FRESH_MS) return last
    if (mode === 'full') slow = null
    // Callers that arrive while a read is under way share it, and it is published once.
    building ??= build(mode === 'full')
      .then(async (snapshot) => {
        last = snapshot
        await publish(snapshot)
        return snapshot
      })
      .finally(() => {
        building = null
      })
    return building
  }

  async function publish(snapshot: Snapshot): Promise<void> {
    const t = strings(snapshot.lang)
    orca.panels.post('piu.changed', snapshot)
    const count = snapshot.waiting.length
    const running = snapshot.runs.filter((run) => run.active).length
    try {
      await orca.host.call('statusBar.update', {
        id: 'piu',
        text: !snapshot.online ? t.statusOffline : count ? t.statusWaiting(count) : running ? t.statusRunning(running) : 'Piu',
        tone: !snapshot.online ? 'danger' : count ? 'warning' : running ? 'accent' : 'neutral',
        tooltip: !snapshot.online
          ? (snapshot.error ?? t.tipOffline)
          : count
            ? snapshot.waiting.map((w) => w.title).slice(0, 5).join('\n')
            : running
              ? t.tipRunning(running)
              : t.tipIdle
      })
    } catch (error) {
      orca.log(`statusBar.update: ${text(error)}`)
    }
    if (!snapshot.online) return
    // Notify once per item that started to wait.
    const seen = new Set(((await orca.storage.get(SEEN)) ?? []) as string[])
    const keys = snapshot.waiting.map((w) => w.key)
    const fresh = snapshot.waiting.filter((w) => !seen.has(w.key))
    if (fresh.length && (await setting('notify', true))) {
      try {
        await orca.host.call('notifications.show', {
          title: fresh.length === 1 ? t.notifyOne : t.notifyMany(fresh.length),
          body: fresh.map((w) => w.title).slice(0, 3).join('\n')
        })
      } catch (error) {
        orca.log(`notifications.show: ${text(error)}`)
      }
    }
    if (fresh.length || seen.size !== keys.length) await orca.storage.set(SEEN, keys)
  }

  /** Runs a change, then reads Piu again so every open panel shows the result. */
  async function act(change: () => Promise<unknown>): Promise<Done> {
    try {
      await change()
      void refresh('full')
      return { ok: true, error: null }
    } catch (error) {
      return { ok: false, error: text(error) }
    }
  }

  // --- the panel ----------------------------------------------------------------------------

  orca.panels.handle('piu.hello', async ({ locale }) => {
    if (typeof locale === 'string' && locale && (await orca.storage.get(LOCALE)) !== locale) {
      await orca.storage.set(LOCALE, locale)
      if (last) void refresh('poll')
    }
    return { lang: await language() }
  })

  orca.panels.handle('piu.snapshot', (input) => refresh(input?.fresh ? 'full' : 'cached'))

  orca.panels.handle('piu.respond', ({ executionId, decision, signal, seq }) =>
    act(async () => {
      let expectedSeq = seq
      let named = signal
      if (typeof expectedSeq !== 'number') {
        const wait = await call<{ seq?: number; signal?: string }>('hitl_get', { id: executionId, ...(named ? { signal: named } : {}) })
        expectedSeq = typeof wait?.seq === 'number' ? wait.seq : undefined
        named ??= wait?.signal
      }
      await call('hitl_respond', {
        id: executionId,
        decision,
        ...(named ? { signal: named } : {}),
        ...(typeof expectedSeq === 'number' ? { expectedSeq } : {})
      })
    })
  )

  orca.panels.handle('piu.start', async ({ workflow, inputs, key }) => {
    let id: string | null = null
    const done = await act(async () => {
      const filled = Object.fromEntries(Object.entries(inputs).filter(([, value]) => value.trim() !== ''))
      const started = await call<any>('run', { workflow, inputs: filled, idempotencyKey: key })
      id = started?.id ?? started?.execution?.id ?? started?.executionId ?? null
    })
    return { ...done, id }
  })

  orca.panels.handle('piu.cancel', async ({ id }) => {
    const t = strings(await language())
    return act(() => call('execution_cancel', { id, reason: t.cancelledFromOrca }))
  })

  orca.panels.handle('piu.retry', async ({ id, step }) => {
    const t = strings(await language())
    return act(() => call('execution_rewind', { id, node: step, note: t.retriedFromOrca }))
  })

  orca.panels.handle('piu.board', async ({ board }) => {
    try {
      const got = await call<{ columns?: any[] }>('board_get', { board, limit: 30 })
      const detail: BoardDetail = {
        name: board,
        columns: (got.columns ?? []).map((column) => ({
          name: String(column.name),
          count: column.count ?? 0,
          cards: (column.cards ?? []).map((card: any) => ({
            id: String(card.id),
            identifier: card.identifier ? String(card.identifier) : null,
            title: String(card.title ?? ''),
            updatedAt: time(card.updatedAt)
          }))
        }))
      }
      return { board: detail, error: null }
    } catch (error) {
      return { board: null, error: text(error) }
    }
  })

  orca.panels.handle('piu.card.create', ({ board, column, title }) =>
    act(() => call('task_create', { board, title, ...(column ? { column } : {}) }))
  )

  orca.panels.handle('piu.card.move', ({ board, card, column }) => act(() => call('task_move', { board, task: card, column })))

  orca.commands.register('piu.refresh', async () => {
    const snapshot = await refresh('full')
    const t = strings(snapshot.lang)
    if (!snapshot.online) return t.commandOffline(snapshot.error ?? '')
    const running = snapshot.runs.filter((run) => run.active).length
    return t.commandSummary(snapshot.waiting.length, running, snapshot.boards.length)
  })

  // --- Orca agents -> a Piu board (off unless the setting is on) ----------------------------

  type Columns = Record<Role, string>
  let boardReady: { name: string; ready: Promise<Columns> } | null = null

  /** The board and its three columns, created once; columns a person renamed or that an earlier
   *  version made in the other language are reused, never duplicated. */
  function ensureBoard(name: string): Promise<Columns> {
    if (boardReady?.name === name) return boardReady.ready
    const ready = (async (): Promise<Columns> => {
      const stored = ((await orca.storage.get(COLUMNS)) ?? {}) as Record<string, Columns>
      const boards = await call<{ boards?: { name: string }[] }>('board_list', { limit: 200 })
      if (!(boards.boards ?? []).some((board) => board.name === name)) {
        // createOnly: never overwrite a tracker that exists under this name.
        await call('apply', { yaml: `kind: Tracker\nmetadata:\n  name: ${name}\n  namespace: default\ntype: board\n`, createOnly: true })
      }
      const existing = new Set(
        ((await call<{ columns?: { name: string }[] }>('board_get', { board: name, limit: 1 })).columns ?? []).map((c) => String(c.name))
      )
      const t = strings(await language())
      const en = strings('en')
      const ru = strings('ru')
      const columns = {} as Columns
      let after: string | null = null
      for (const [role, key] of [
        ['working', 'colWorking'],
        ['waiting', 'colWaiting'],
        ['done', 'colDone']
      ] as const) {
        const known = [stored[name]?.[role], t[key], en[key], ru[key]].find((c) => c && existing.has(c))
        const column = known ?? t[key]
        if (!known) {
          await call('column_create', { board: name, column, ...(after ? { after } : {}) })
          existing.add(column)
        }
        columns[role] = column
        after = column
      }
      await orca.storage.set(COLUMNS, { ...stored, [name]: columns })
      return columns
    })()
    boardReady = { name, ready }
    ready.catch(() => {
      boardReady = null
    })
    return ready
  }

  // One agent's changes are applied in the order they arrive, and writes of the card map never interleave.
  let chain: Promise<void> = Promise.resolve()
  function mirror(event: { key: string; title: string; state: AgentState; outcome?: string }): void {
    chain = chain
      .then(async () => {
        if (!(await setting('syncAgents', false))) return
        const board = (await setting('board', 'orca')).trim() || 'orca'
        if (!/^[a-z0-9][a-z0-9-]{1,49}$/.test(board)) throw new Error(`"${board}" is not a board name Piu accepts`)
        const columns = await ensureBoard(board)
        const t = strings(await language())
        const cards = ((await orca.storage.get(CARDS)) ?? {}) as Record<string, AgentCard>
        const column = columns[roleOf(event.state)]
        const id = `${board}/${event.key}`
        const known = cards[id]
        if (known?.column === column) return
        if (known) {
          await call('task_move', { board, task: known.task, column })
          if (event.state === 'done' && event.outcome && event.outcome !== 'success') {
            await call('task_comment', { board, task: known.task, text: t.agentFinished(event.outcome) })
          }
          cards[id] = { ...known, column }
        } else {
          const made = await call<{ id?: string }>('task_create', {
            board,
            title: event.title,
            description: t.cardDescription(event.key),
            column,
            labels: ['orca']
          })
          if (!made?.id) throw new Error('Piu created the card but returned no id')
          cards[id] = { task: made.id, column, title: event.title }
        }
        // Keep the map bounded: the oldest entries go first.
        const keys = Object.keys(cards)
        for (const key of keys.slice(0, Math.max(0, keys.length - 300))) delete cards[key]
        await orca.storage.set(CARDS, cards)
      })
      .catch((error) => orca.log(`agent mirror: ${text(error)}`))
  }

  // An agent's first events often carry no title yet, and Piu has no call that renames a card,
  // so a card is created only once the agent has a title, or after a short wait without one.
  const TITLE_WAIT_MS = 20_000
  const untitled = new Map<string, { state: AgentState; outcome?: string; timer: ReturnType<typeof setTimeout> }>()
  const started = new Set<string>()

  orca.events.on('agent.status.changed', (payload) => {
    // The pane is the stable name: the session id only appears once the agent has reported it.
    const key = payload.paneKey
    if (!key) return
    // Agents decorate their terminal title with a status glyph; a card title is plain words.
    const title = (payload.title ?? '').replace(/^[^\p{L}\p{N}]+/u, '').trim().slice(0, 200)
    const state = (payload.mainAgent?.state ?? payload.state) as AgentState
    const outcome = payload.mainAgent?.outcome
    const held = untitled.get(key)
    if (title || started.has(key)) {
      if (held) clearTimeout(held.timer)
      untitled.delete(key)
      started.add(key)
      void language().then((lang) => mirror({ key, title: title || strings(lang).untitledAgent, state, outcome }))
      return
    }
    if (held) {
      held.state = state
      held.outcome = outcome
      return
    }
    const timer = setTimeout(() => {
      const latest = untitled.get(key)
      untitled.delete(key)
      if (!latest) return
      started.add(key)
      void language().then((lang) => {
        const at = new Date().toLocaleTimeString(lang === 'ru' ? 'ru-RU' : 'en-GB', { hour: '2-digit', minute: '2-digit' })
        mirror({ key, title: strings(lang).untitledAgentAt(at), state: latest.state, outcome: latest.outcome })
      })
    }, TITLE_WAIT_MS)
    ;(timer as { unref?: () => void }).unref?.()
    untitled.set(key, { state, outcome, timer })
  })

  // --- start --------------------------------------------------------------------------------

  const port = Number(process.env.PIU_ORCA_MCP_PORT ?? DEFAULT_PORT)
  void startProxy({ port: Number.isInteger(port) && port >= 0 ? port : DEFAULT_PORT, upstream: engineBase, log: (m) => orca.log(m) }).then(
    (started) => {
      proxy = started
      mcp = { ready: true, port: started.port, shared: started.shared }
      if (last) void refresh('poll')
    }
  )

  poller = setInterval(() => void refresh('poll'), POLL_MS)
  ;(poller as { unref?: () => void }).unref?.()
  void refresh('full')
}

/** Orca awaits it before it stops the worker: free the port for the next one. */
export async function deactivate(): Promise<void> {
  if (poller) clearInterval(poller)
  poller = null
  await proxy?.close()
  proxy = null
}
