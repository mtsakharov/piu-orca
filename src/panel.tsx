// No build step: Orca strips the types and compiles the JSX when the panel loads.
import {
  atom,
  Badge,
  Button,
  Callout,
  Collapsible,
  EmptyState,
  env,
  Heading,
  IconButton,
  Input,
  List,
  ListItem,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  update,
  type PanelContext
} from 'orca'
import { pickLang, strings, type Lang } from './i18n'
import { MCP_PORT, type BoardDetail, type Done, type Run, type Snapshot, type Waiting } from './protocol'

const snapshot = atom<Snapshot | null>(null)
/** Until the worker answers, the language Orca shows. */
const lang = atom<Lang>('en')
const tab = atom('tab', 'waiting', { persist: 'plugin' })
/** What is being done right now ("respond:<key>", "start", "card"…), so its control cannot be pressed twice. */
const busy = atom<string | null>(null)
const failure = atom<string | null>(null)
const notice = atom<string | null>(null)

/** The process chosen to start, and what the person typed into its inputs. */
const chosen = atom('workflow', '', { persist: 'plugin' })
const inputs = atom<Record<string, string>>({})

const boardName = atom('board', '', { persist: 'plugin' })
const board = atom<BoardDetail | null>(null)
const boardError = atom<string | null>(null)
const newCard = atom('')
/** The card picked to move, and where to. */
const picked = atom<string | null>(null)
const target = atom('')

const RUN_TONE = { completed: 'success', failed: 'danger', running: 'accent', awaitingInput: 'warning', awaitingSignal: 'warning' } as const

const message = (error: unknown): string => String((error as Error)?.message ?? error)
const t = () => strings(read(snapshot)?.lang ?? read(lang))

async function load(fresh: boolean): Promise<void> {
  try {
    set(snapshot, await plugin.request('piu.snapshot', { fresh }))
  } catch (error) {
    set(failure, message(error))
  }
}

/** Runs one change: marks it busy, shows why it failed, says what happened when it worked. */
async function run(what: string, change: () => Promise<Done>, done: string): Promise<boolean> {
  if (read(busy)) return false
  set(busy, what)
  set(failure, null)
  set(notice, null)
  try {
    const answer = await change()
    if (!answer.ok) {
      set(failure, answer.error ?? t().piuRefused)
      return false
    }
    set(notice, done)
    return true
  } catch (error) {
    set(failure, message(error))
    return false
  } finally {
    set(busy, null)
  }
}

const respond = (item: Waiting, decision: 'approved' | 'rejected') =>
  run(
    `respond:${item.key}`,
    () =>
      plugin.request('piu.respond', {
        executionId: item.executionId ?? '',
        decision,
        ...(item.signal ? { signal: item.signal } : {}),
        ...(item.seq !== null ? { seq: item.seq } : {})
      }),
    decision === 'approved' ? t().approved : t().rejected
  )

async function start(): Promise<void> {
  const workflow = read(chosen)
  if (!workflow) return
  const state = read(snapshot)
  const spec = state?.workflows.find((flow) => flow.name === workflow)
  const values = read(inputs)
  const missing = (spec?.inputs ?? []).filter((input) => input.required && !(values[input.name] ?? '').trim())
  if (missing.length) {
    set(failure, t().fillIn(missing.map((input) => input.name).join(', ')))
    return
  }
  // One key per press: a retry of the same request must not start a second run.
  const key = `orca-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  const ok = await run('start', () => plugin.request('piu.start', { workflow, inputs: values, key }), t().started(spec?.title ?? workflow))
  if (ok) set(inputs, {})
}

const cancel = (item: Run) => run(`cancel:${item.id}`, () => plugin.request('piu.cancel', { id: item.id }), t().stopped)

const retry = (item: Run) =>
  run(`retry:${item.id}`, () => plugin.request('piu.retry', { id: item.id, step: item.step ?? '' }), t().retried(item.stepTitle ?? item.step ?? ''))

async function openBoard(name: string): Promise<void> {
  set(boardName, name)
  set(picked, null)
  if (!name) {
    set(board, null)
    return
  }
  try {
    const answer = await plugin.request('piu.board', { board: name })
    set(board, answer.board)
    set(boardError, answer.error)
  } catch (error) {
    set(boardError, message(error))
  }
}

async function addCard(): Promise<void> {
  const title = read(newCard).trim()
  const name = read(boardName)
  const first = read(board)?.columns[0]?.name ?? ''
  if (!title || !name) return
  const ok = await run('card', () => plugin.request('piu.card.create', { board: name, column: first, title }), t().cardAdded)
  if (ok) {
    set(newCard, '')
    await openBoard(name)
  }
}

async function moveCard(): Promise<void> {
  const card = read(picked)
  const column = read(target)
  const name = read(boardName)
  if (!card || !column || !name) return
  const ok = await run('move', () => plugin.request('piu.card.move', { board: name, card, column }), t().moved(column))
  if (ok) {
    set(picked, null)
    await openBoard(name)
  }
}

export function setup(ctx: PanelContext): void {
  set(lang, pickLang('auto', null, env.locale))
  ctx.subscriptions.push(
    plugin.on('piu.changed', (next) => {
      set(snapshot, next)
      // A board's cards may have moved because a process ran: read the open board again.
      const name = read(boardName)
      if (name && !read(busy)) void openBoard(name)
    })
  )
  void plugin
    .request('piu.hello', { locale: env.locale })
    .then((answer) => set(lang, answer.lang))
    .catch(() => {})
  void load(false).then(() => {
    const name = read(boardName)
    if (name) void openBoard(name)
  })
}

function WaitingTab({ state }: { state: Snapshot }) {
  const s = strings(state.lang)
  const doing = read(busy)
  if (state.waiting.length === 0) {
    return <EmptyState icon="check" title={s.nothingWaits} description={s.nothingWaitsHint} />
  }
  return (
    <Stack gap="md">
      {state.waiting.map((item) => (
        <Stack gap="xs">
          <Row gap="xs" align="center">
            <Badge tone="warning">{s.kind[item.kind] ?? item.kind}</Badge>
            <Text weight="medium">{item.title}</Text>
          </Row>
          <Text muted size="xs">
            {item.why}
            {item.since !== null && ' · '}
            {item.since !== null && <RelativeTime at={item.since} />}
          </Text>
          {item.answer && item.executionId ? (
            <Row gap="xs">
              <Button size="sm" icon="check" disabled={doing !== null} onPress={() => respond(item, 'approved')}>
                {item.answer === 'hold' ? s.runAgain : (item.approveLabel ?? s.approve)}
              </Button>
              <Button size="sm" variant="outline" tone="danger" disabled={doing !== null} onPress={() => respond(item, 'rejected')}>
                {item.answer === 'hold' ? s.leaveIt : (item.rejectLabel ?? s.reject)}
              </Button>
            </Row>
          ) : (
            <Text muted size="xs">{s.answeredInPiu}</Text>
          )}
        </Stack>
      ))}
    </Stack>
  )
}

function RunRow({ item, lang: language }: { item: Run; lang: Lang }) {
  const s = strings(language)
  const doing = read(busy)
  return (
    <Stack gap="xs">
      <Row gap="xs" align="center">
        <Badge tone={RUN_TONE[item.status as keyof typeof RUN_TONE] ?? 'neutral'}>{s.run[item.status] ?? item.status}</Badge>
        <Text weight="medium" truncate>
          {item.title}
        </Text>
      </Row>
      <Text muted size="xs">
        {item.stepTitle ? s.step(item.stepTitle) : s.noStep}
        {item.startedAt !== null && ' · '}
        {item.startedAt !== null && <RelativeTime at={item.startedAt} />}
      </Text>
      {item.error && (
        <Text tone="danger" size="xs">
          {item.error}
        </Text>
      )}
      {item.active && (
        <Row>
          <Button size="sm" variant="outline" icon="stop" disabled={doing !== null} onPress={() => cancel(item)}>
            {s.stop}
          </Button>
        </Row>
      )}
      {item.status === 'failed' && item.step && (
        <Row>
          <Button size="sm" variant="outline" icon="refresh" disabled={doing !== null} onPress={() => retry(item)}>
            {s.retryFromStep}
          </Button>
        </Row>
      )}
    </Stack>
  )
}

function ProcessesTab({ state }: { state: Snapshot }) {
  const s = strings(state.lang)
  const doing = read(busy)
  const name = read(chosen)
  const values = read(inputs)
  const spec = state.workflows.find((flow) => flow.name === name)
  const active = state.runs.filter((item) => item.active)
  const finished = state.runs.filter((item) => !item.active)
  return (
    <Stack gap="md">
      <Collapsible title={s.runningNow(active.length)} defaultOpen>
        {active.length === 0 ? (
          <Text muted size="sm">
            {s.noneRunning}
          </Text>
        ) : (
          <Stack gap="md">
            {active.map((item) => (
              <RunRow item={item} lang={state.lang} />
            ))}
          </Stack>
        )}
      </Collapsible>

      <Collapsible title={s.startProcess} defaultOpen>
        {state.workflows.length === 0 ? (
          <Text muted size="sm">
            {s.noProcesses}
          </Text>
        ) : (
          <Stack gap="sm">
            <Select
              label={s.process}
              labelHidden
              placeholder={s.chooseProcess}
              value={spec ? name : ''}
              options={state.workflows.map((flow) => ({ value: flow.name, label: flow.title }))}
              onChange={(value) => {
                set(chosen, value)
                set(inputs, {})
              }}
            />
            {spec && (
              <Text muted size="xs">
                {spec.steps.length ? s.steps(spec.steps.join(' → ')) : s.noSteps}
                {spec.asks ? s.asksYou : ''}
              </Text>
            )}
            {spec?.inputs.map((input) => (
              <Input
                label={input.required ? s.required(input.name) : input.name}
                placeholder={input.description ?? undefined}
                value={values[input.name] ?? ''}
                onChange={(value) => update(inputs, (previous) => ({ ...previous, [input.name]: value }))}
              />
            ))}
            <Row>
              <Button icon="play" disabled={!spec || doing !== null} onPress={start}>
                {s.start}
              </Button>
            </Row>
          </Stack>
        )}
      </Collapsible>

      <Collapsible title={s.recent(finished.length)} defaultOpen>
        {finished.length === 0 ? (
          <Text muted size="sm">
            {s.noRecent}
          </Text>
        ) : (
          <Stack gap="md">
            {finished.map((item) => (
              <RunRow item={item} lang={state.lang} />
            ))}
          </Stack>
        )}
      </Collapsible>
    </Stack>
  )
}

function BoardsTab({ state }: { state: Snapshot }) {
  const s = strings(state.lang)
  const doing = read(busy)
  const name = read(boardName)
  const detail = read(board)
  const problem = read(boardError)
  const card = read(picked)
  const to = read(target)
  if (state.boards.length === 0) {
    return <EmptyState icon="layers" title={s.noBoards} description={s.noBoardsHint} />
  }
  const known = state.boards.some((item) => item.name === name)
  return (
    <Stack gap="md">
      <Select
        label={s.board}
        labelHidden
        placeholder={s.chooseBoard}
        value={known ? name : ''}
        options={state.boards.map((item) => ({ value: item.name, label: `${item.name} · ${item.cards}` }))}
        onChange={(value) => void openBoard(value)}
      />
      {problem && (
        <Callout tone="danger" title={s.boardFailed}>
          {problem}
        </Callout>
      )}
      {known && detail && detail.name === name && (
        <Stack gap="sm">
          <Row gap="xs" align="end">
            <Input
              label={s.newCard}
              labelHidden
              placeholder={s.newCardIn(detail.columns[0]?.name ?? '')}
              value={read(newCard)}
              onChange={(value) => set(newCard, value)}
              onSubmit={addCard}
            />
            <IconButton icon="add" label={s.addCard} disabled={doing !== null || !read(newCard).trim()} onPress={addCard} />
          </Row>
          {card && (
            <Row gap="xs" align="end">
              <Select
                label={s.moveTo}
                labelHidden
                placeholder={s.moveTo}
                value={to}
                options={detail.columns.map((column) => ({ value: column.name, label: column.name }))}
                onChange={(value) => set(target, value)}
              />
              <Button size="sm" disabled={doing !== null || !to} onPress={moveCard}>
                {s.move}
              </Button>
              <Button size="sm" variant="ghost" onPress={() => set(picked, null)}>
                {s.cancel}
              </Button>
            </Row>
          )}
          {detail.columns.map((column) => (
            <Collapsible title={`${column.name}: ${column.count}`} defaultOpen={column.count > 0}>
              {column.cards.length === 0 ? (
                <Text muted size="sm">
                  {s.empty}
                </Text>
              ) : (
                <List label={column.name}>
                  {column.cards.map((item) => (
                    <ListItem
                      title={item.title}
                      description={item.identifier ?? undefined}
                      current={card === item.id}
                      onPress={() => {
                        set(picked, card === item.id ? null : item.id)
                        set(target, '')
                      }}
                    />
                  ))}
                </List>
              )}
            </Collapsible>
          ))}
          <Text muted size="xs">
            {s.pressToMove}
          </Text>
        </Stack>
      )}
    </Stack>
  )
}

function AutoTab({ state }: { state: Snapshot }) {
  const s = strings(state.lang)
  const port = state.mcp.port
  return (
    <Stack gap="md">
      <Collapsible title={s.triggers(state.triggers.length)} defaultOpen>
        {state.triggers.length === 0 ? (
          <Text muted size="sm">
            {s.noTriggers}
          </Text>
        ) : (
          <List label={s.triggersList}>
            {state.triggers.map((item) => (
              <ListItem icon="zap" title={item.name} description={`${item.watches} → ${item.starts}${item.broken ? s.broken(item.broken) : ''}`} />
            ))}
          </List>
        )}
      </Collapsible>
      <Collapsible title={s.bots(state.bots.length)} defaultOpen>
        {state.bots.length === 0 ? (
          <Text muted size="sm">
            {s.noBots}
          </Text>
        ) : (
          <List label={s.botsList}>
            {state.bots.map((item) => (
              <ListItem icon="bot" title={item.title} description={item.state || undefined} />
            ))}
          </List>
        )}
      </Collapsible>
      {state.mcp.ready && (
        <Collapsible title={s.mcpTitle} defaultOpen={port === null}>
          <Text muted={port !== null} tone={port === null ? 'danger' : undefined} size="sm">
            {port === null ? s.mcpOff(MCP_PORT) : state.mcp.shared ? s.mcpShared : s.mcpOn(port)}
          </Text>
        </Collapsible>
      )}
    </Stack>
  )
}

export default function Panel() {
  const state = read(snapshot)
  const problem = read(failure)
  const said = read(notice)
  const s = t()

  if (!state) {
    return (
      <Stack gap="md">
        <Heading>{s.heading}</Heading>
        {problem ? (
          <Callout tone="danger" title={s.pluginSilent}>
            {problem}
          </Callout>
        ) : (
          <Spinner label={s.asking} />
        )}
      </Stack>
    )
  }

  const running = state.runs.filter((item) => item.active).length
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading>{s.heading}</Heading>
        <Row gap="xs" align="center">
          <Badge tone={state.online ? 'success' : 'danger'}>{state.online ? s.online : s.offline}</Badge>
          <IconButton icon="refresh" label={s.refresh} variant="ghost" size="sm" onPress={() => load(true)} />
        </Row>
      </Row>

      {problem && (
        <Callout tone="danger" title={s.failed}>
          {problem}
        </Callout>
      )}
      {said && !problem && (
        <Callout tone="success" title={s.done}>
          {said}
        </Callout>
      )}

      {!state.online ? (
        <Callout tone="danger" title={s.piuOfflineTitle}>
          {state.error ? `${state.error} ${s.piuOfflineHint}` : s.piuOfflineHint}
        </Callout>
      ) : (
        <Tabs label={s.sections} value={read(tab)} onChange={(value) => set(tab, value)}>
          <Tab value="waiting" label={s.tabWaiting(state.waiting.length)}>
            <WaitingTab state={state} />
          </Tab>
          <Tab value="processes" label={s.tabProcesses(running)}>
            <ProcessesTab state={state} />
          </Tab>
          <Tab value="boards" label={s.tabBoards}>
            <BoardsTab state={state} />
          </Tab>
          <Tab value="auto" label={s.tabAuto}>
            <AutoTab state={state} />
          </Tab>
        </Tabs>
      )}
    </Stack>
  )
}
