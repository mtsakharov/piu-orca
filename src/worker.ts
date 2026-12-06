// The plugin's worker: the only part that talks to Piu. It answers the panel, keeps the status
// bar item current, tells the person when something starts to wait for them, and (when the
// setting is on) mirrors the status of Orca's agents onto a Piu board.
// A save restarts it and drops in-memory state, so what must survive lives in orca.storage.
import type { OrcaWorkerApi } from 'orca/worker'
import { call, PiuError } from './piu'
import type { Board, BoardDetail, Bot, Done, Run, Snapshot, Trigger, Waiting, Workflow } from './protocol'

const POLL_MS = 20_000
const FRESH_MS = 5_000
const WORKFLOWS_MS = 60_000
const SEEN = 'seenWaiting'
const CARDS = 'agentCards'
const ACTIVE = new Set(['running', 'awaitingSignal', 'awaitingInput', 'pending', 'paused', 'held'])

/** The three columns of the agents' board, in display order. */
const COLUMN = { working: 'Работает', waiting: 'Ждёт человека', done: 'Готово' } as const
type AgentState = 'working' | 'blocked' | 'waiting' | 'done'
const columnOf = (state: AgentState): string =>
  state === 'working' ? COLUMN.working : state === 'done' ? COLUMN.done : COLUMN.waiting

type AgentCard = { task: string; column: string; title: string }

const time = (value: unknown): number | null => {
  const at = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(at) ? at : null
}
const text = (error: unknown): string =>
  error instanceof PiuError ? error.message : String((error as Error)?.message ?? error)

/** One turn of a chat with an agent is stored as a workflow of its own; a person never starts those. */
const internal = (name: string): boolean => /^chat-turn-/.test(name)

export default function activate(orca: OrcaWorkerApi): void {
  let last: Snapshot | null = null
  let building: Promise<Snapshot> | null = null
  let workflows: { at: number; list: Workflow[] } | null = null
  /** workflow name -> step name -> the step's title, so a person reads titles and not node names. */
  const stepTitles = new Map<string, Map<string, string>>()
  const stepTitle = (workflow: string, step: string): string => stepTitles.get(workflow)?.get(step) || step

  async function setting<T>(key: string, fallback: T): Promise<T> {
    try {
      const value = await orca.settings.get(key)
      return value === undefined || value === null ? fallback : (value as T)
    } catch {
      return fallback
    }
  }

  async function readWorkflows(fresh: boolean): Promise<Workflow[]> {
    if (!fresh && workflows && Date.now() - workflows.at < WORKFLOWS_MS) return workflows.list
    const listed = await call<{ items?: { name: string }[] }>('list', { kind: 'Workflow' })
    const names = (listed.items ?? []).map((item) => item.name).filter((name) => !internal(name)).slice(0, 40)
    const list = await Promise.all(
      names.map(async (name): Promise<Workflow> => {
        try {
          const got = await call<{ title?: string; nodes?: any[]; inputs?: Record<string, { required?: boolean }> }>(
            'workflow_get',
            { name }
          )
          const nodes = got.nodes ?? []
          stepTitles.set(name, new Map(nodes.map((node) => [String(node.name), String(node.title || node.name)])))
          return {
            name,
            title: got.title || name,
            steps: nodes.map((node) => String(node.title || node.name)),
            asks: nodes.some((node) => node.kind === 'decision' || node.activity === 'hitl.approval'),
            inputs: Object.entries(got.inputs ?? {}).map(([input, spec]) => ({ name: input, required: Boolean(spec?.required) }))
          }
        } catch {
          return { name, title: name, steps: [], asks: false, inputs: [] }
        }
      })
    )
    list.sort((a, b) => a.title.localeCompare(b.title, 'ru'))
    workflows = { at: Date.now(), list }
    return list
  }

  /** A waiting item in the person's words: the process by its title, the step by its title. */
  function describe(item: any, flows: Workflow[]): { title: string; why: string } {
    const wait = item.wait
    if (item.kind === 'approval' && wait?.workflow) {
      const flow = flows.find((candidate) => candidate.name === wait.workflow)
      return {
        title: stepTitle(String(wait.workflow), String(wait.node ?? '')) || String(item.title ?? ''),
        why: `Процесс «${flow?.title ?? wait.workflow}» остановился и ждёт вашего решения.`
      }
    }
    return { title: String(item.title ?? ''), why: String(item.why ?? '') }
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

  async function build(fresh: boolean): Promise<Snapshot> {
    try {
      const [attention, runList, flowList, boardList, triggerList, botList] = await Promise.all([
        call<{ items?: any[] }>('attention'),
        part(() => call<{ executions?: any[] }>('executions_list', { limit: 30 }), { executions: [] }),
        part(() => readWorkflows(fresh), []),
        part(() => call<{ boards?: { name: string }[] }>('board_list'), { boards: [] }),
        part(() => call<{ triggers?: any[] }>('trigger_list'), { triggers: [] }),
        part(() => call<{ agents?: any[]; items?: any[] }>('agent_list'), { agents: [] })
      ])
      const waiting: Waiting[] = (attention.items ?? []).map((item) => ({
        key: String(item.key),
        kind: String(item.kind),
        ...describe(item, flowList),
        since: time(item.since),
        executionId: item.kind === 'approval' && item.wait?.executionId ? String(item.wait.executionId) : null,
        approveLabel: item.wait?.approveLabel || null,
        rejectLabel: item.wait?.rejectLabel || null
      }))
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
      const boards: Board[] = await Promise.all(
        (boardList.boards ?? []).slice(0, 12).map(async ({ name }) => {
          try {
            const board = await call<{ columns?: { name: string; count?: number }[] }>('board_get', { board: name, limit: 1 })
            const columns = (board.columns ?? []).map((c) => ({ name: c.name, count: c.count ?? 0 }))
            return { name, columns, cards: columns.reduce((sum, c) => sum + c.count, 0) }
          } catch {
            return { name, columns: [], cards: 0 }
          }
        })
      )
      const triggers: Trigger[] = (triggerList.triggers ?? []).map((t) => {
        const w = t.watches ?? {}
        const watches = w.cron
          ? `по расписанию ${w.cron}`
          : w.tracker
            ? `доска «${w.tracker}»${w.column ? `, колонка «${w.column}»` : ''}`
            : w.webhook
              ? 'входящий запрос'
              : String(w.event || t.type || 'событие')
        return {
          name: String(t.name),
          watches,
          starts: t.workflow ? `процесс «${t.workflow}»` : t.agent ? `агент «${t.agent}»` : 'ничего',
          broken: t.workflowMissing ? 'процесс не найден' : t.agentMissing ? 'агент не найден' : null
        }
      })
      const bots: Bot[] = (botList.agents ?? botList.items ?? []).map((bot) => ({
        name: String(bot.name),
        title: String(bot.title || bot.displayName || bot.name),
        state: String(bot.state || bot.status || '')
      }))
      return { online: true, error: null, at: Date.now(), waiting, runs, workflows: flowList, boards, triggers, bots }
    } catch (error) {
      return { online: false, error: text(error), at: Date.now(), waiting: [], runs: [], workflows: [], boards: [], triggers: [], bots: [] }
    }
  }

  async function refresh(fresh: boolean): Promise<Snapshot> {
    if (!fresh && last && Date.now() - last.at < FRESH_MS) return last
    building ??= build(fresh).finally(() => {
      building = null
    })
    const snapshot = await building
    last = snapshot
    await publish(snapshot)
    return snapshot
  }

  async function publish(snapshot: Snapshot): Promise<void> {
    orca.panels.post('piu.changed', snapshot)
    const count = snapshot.waiting.length
    const running = snapshot.runs.filter((run) => run.active).length
    try {
      await orca.host.call('statusBar.update', {
        id: 'piu',
        text: !snapshot.online ? 'Piu: нет связи' : count ? `Piu: ждёт ${count}` : running ? `Piu: идёт ${running}` : 'Piu',
        tone: !snapshot.online ? 'danger' : count ? 'warning' : running ? 'accent' : 'neutral',
        tooltip: !snapshot.online
          ? (snapshot.error ?? 'Piu is not reachable')
          : count
            ? snapshot.waiting.map((w) => w.title).slice(0, 5).join('\n')
            : running
              ? `Процессов в работе: ${running}`
              : 'Piu: ничего не ждёт вашего ответа'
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
          title: fresh.length === 1 ? 'Piu ждёт вашего ответа' : `Piu: ждут ответа ${fresh.length}`,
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
      void refresh(true)
      return { ok: true, error: null }
    } catch (error) {
      return { ok: false, error: text(error) }
    }
  }

  // --- the panel ------------------------------------------------------------------------

  orca.panels.handle('piu.snapshot', (input) => refresh(Boolean(input?.fresh)))

  orca.panels.handle('piu.respond', ({ executionId, decision, note }) =>
    act(async () => {
      const wait = await call<{ seq?: number }>('hitl_get', { id: executionId })
      await call('hitl_respond', {
        id: executionId,
        decision,
        ...(note ? { note } : {}),
        ...(typeof wait?.seq === 'number' ? { expectedSeq: wait.seq } : {})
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

  orca.panels.handle('piu.cancel', ({ id }) =>
    act(() => call('execution_cancel', { id, reason: 'Остановлено из Orca' }))
  )

  orca.panels.handle('piu.retry', ({ id, step }) =>
    act(() => call('execution_rewind', { id, node: step, note: 'Повтор из Orca' }))
  )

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

  orca.panels.handle('piu.card.move', ({ board, card, column }) =>
    act(() => call('task_move', { board, task: card, column }))
  )

  orca.commands.register('piu.refresh', async () => {
    const snapshot = await refresh(true)
    if (!snapshot.online) return `Piu: нет связи. ${snapshot.error ?? ''}`
    const running = snapshot.runs.filter((run) => run.active).length
    return `Piu: ждёт вас ${snapshot.waiting.length}, процессов в работе ${running}, досок ${snapshot.boards.length}`
  })

  // --- Orca agents -> a Piu board (off unless the setting is on) ---------------------------

  let boardReady: { name: string; ready: Promise<void> } | null = null
  function ensureBoard(name: string): Promise<void> {
    if (boardReady?.name === name) return boardReady.ready
    const ready = (async () => {
      await call('apply', { yaml: `kind: Tracker\nmetadata:\n  name: ${name}\n  namespace: default\ntype: board\n` })
      await call('column_create', { board: name, column: COLUMN.working })
      await call('column_create', { board: name, column: COLUMN.waiting, after: COLUMN.working })
      await call('column_create', { board: name, column: COLUMN.done, after: COLUMN.waiting })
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
        const cards = ((await orca.storage.get(CARDS)) ?? {}) as Record<string, AgentCard>
        const column = columnOf(event.state)
        const known = cards[`${board}/${event.key}`]
        if (known?.column === column) return
        await ensureBoard(board)
        if (known) {
          await call('task_move', { board, task: known.task, column })
          if (event.state === 'done' && event.outcome && event.outcome !== 'success') {
            await call('task_comment', { board, task: known.task, text: `Агент закончил: ${event.outcome}` })
          }
          cards[`${board}/${event.key}`] = { ...known, column }
        } else {
          const made = await call<{ id?: string }>('task_create', {
            board,
            title: event.title,
            description: `Агент в Orca. Карточку ведёт плагин Piu: она двигается сама, когда агент работает, ждёт человека или закончил.\n\nСеанс: ${event.key}`,
            column,
            labels: ['orca']
          })
          if (!made?.id) throw new Error('Piu created the card but returned no id')
          cards[`${board}/${event.key}`] = { task: made.id, column, title: event.title }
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
      mirror({ key, title: title || 'Агент Orca', state, outcome })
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
      const at = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
      mirror({ key, title: `Агент Orca, ${at}`, state: latest.state, outcome: latest.outcome })
    }, TITLE_WAIT_MS)
    untitled.set(key, { state, outcome, timer })
  })

  const timer = setInterval(() => void refresh(true), POLL_MS)
  ;(timer as { unref?: () => void }).unref?.()
  void refresh(true)
}
