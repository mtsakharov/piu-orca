// No build step: Orca strips the types and compiles the JSX when the panel loads.
import {
  atom,
  Badge,
  Button,
  Callout,
  Collapsible,
  EmptyState,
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
import type { BoardDetail, Done, Run, Snapshot, Waiting } from './protocol'

const snapshot = atom<Snapshot | null>(null)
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
const RUN_WORD: Record<string, string> = {
  completed: 'готово',
  failed: 'ошибка',
  running: 'идёт',
  cancelled: 'остановлен',
  awaitingInput: 'ждёт ответа',
  awaitingSignal: 'ждёт вашего решения',
  pending: 'в очереди',
  paused: 'на паузе',
  held: 'остановлен до решения'
}
const KIND_WORD: Record<string, string> = {
  approval: 'решение',
  hold: 'остановлен',
  signal: 'сигнал',
  changeset: 'изменение',
  secret_request: 'нужен ключ',
  agent_blocked: 'агент стоит',
  budget: 'бюджет'
}

const message = (error: unknown): string => String((error as Error)?.message ?? error)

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
      set(failure, answer.error ?? 'Piu не принял запрос')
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
    () => plugin.request('piu.respond', { executionId: item.executionId ?? '', decision }),
    decision === 'approved' ? 'Одобрено, процесс идёт дальше.' : 'Отклонено.'
  )

async function start(): Promise<void> {
  const workflow = read(chosen)
  if (!workflow) return
  const state = read(snapshot)
  const spec = state?.workflows.find((flow) => flow.name === workflow)
  const values = read(inputs)
  const missing = (spec?.inputs ?? []).filter((input) => input.required && !(values[input.name] ?? '').trim())
  if (missing.length) {
    set(failure, `Заполните: ${missing.map((input) => input.name).join(', ')}`)
    return
  }
  // One key per press: a retry of the same request must not start a second run.
  const key = `orca-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  const ok = await run('start', () => plugin.request('piu.start', { workflow, inputs: values, key }), `Процесс «${spec?.title ?? workflow}» запущен.`)
  if (ok) set(inputs, {})
}

const cancel = (item: Run) =>
  run(`cancel:${item.id}`, () => plugin.request('piu.cancel', { id: item.id }), 'Процесс остановлен.')

const retry = (item: Run) =>
  run(
    `retry:${item.id}`,
    () => plugin.request('piu.retry', { id: item.id, step: item.step ?? '' }),
    `Процесс запущен снова с шага «${item.stepTitle ?? item.step}».`
  )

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
  const ok = await run('card', () => plugin.request('piu.card.create', { board: name, column: first, title }), 'Карточка добавлена.')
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
  const ok = await run('move', () => plugin.request('piu.card.move', { board: name, card, column }), `Карточка перенесена в «${column}».`)
  if (ok) {
    set(picked, null)
    await openBoard(name)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('piu.changed', (next) => {
      set(snapshot, next)
      // A board's cards may have moved because a process ran: read the open board again.
      const name = read(boardName)
      if (name && !read(busy)) void openBoard(name)
    })
  )
  void load(false).then(() => {
    const name = read(boardName)
    if (name) void openBoard(name)
  })
}

function WaitingTab({ state }: { state: Snapshot }) {
  const doing = read(busy)
  if (state.waiting.length === 0) {
    return <EmptyState icon="check" title="Ничего не ждёт вашего ответа" description="Когда процесс дойдёт до шага с решением, он появится здесь и в строке состояния." />
  }
  return (
    <Stack gap="md">
      {state.waiting.map((item) => (
        <Stack gap="xs">
          <Row gap="xs" align="center">
            <Badge tone="warning">{KIND_WORD[item.kind] ?? item.kind}</Badge>
            <Text weight="medium">{item.title}</Text>
          </Row>
          <Text muted size="xs">
            {item.why}
            {item.since !== null && ' · '}
            {item.since !== null && <RelativeTime at={item.since} />}
          </Text>
          {item.executionId ? (
            <Row gap="xs">
              <Button size="sm" icon="check" disabled={doing !== null} onPress={() => respond(item, 'approved')}>
                {item.approveLabel ?? 'Одобрить'}
              </Button>
              <Button size="sm" variant="outline" tone="danger" disabled={doing !== null} onPress={() => respond(item, 'rejected')}>
                {item.rejectLabel ?? 'Отклонить'}
              </Button>
            </Row>
          ) : (
            <Text muted size="xs">Отвечается в Piu Desktop.</Text>
          )}
        </Stack>
      ))}
    </Stack>
  )
}

function RunRow({ item }: { item: Run }) {
  const doing = read(busy)
  return (
    <Stack gap="xs">
      <Row gap="xs" align="center">
        <Badge tone={RUN_TONE[item.status as keyof typeof RUN_TONE] ?? 'neutral'}>{RUN_WORD[item.status] ?? item.status}</Badge>
        <Text weight="medium" truncate>{item.title}</Text>
      </Row>
      <Text muted size="xs">
        {item.stepTitle ? `шаг «${item.stepTitle}»` : 'шаг не указан'}
        {item.startedAt !== null && ' · '}
        {item.startedAt !== null && <RelativeTime at={item.startedAt} />}
      </Text>
      {item.error && <Text tone="danger" size="xs">{item.error}</Text>}
      {item.active && (
        <Row>
          <Button size="sm" variant="outline" icon="stop" disabled={doing !== null} onPress={() => cancel(item)}>
            Остановить
          </Button>
        </Row>
      )}
      {item.status === 'failed' && item.step && (
        <Row>
          <Button size="sm" variant="outline" icon="refresh" disabled={doing !== null} onPress={() => retry(item)}>
            Повторить с этого шага
          </Button>
        </Row>
      )}
    </Stack>
  )
}

function ProcessesTab({ state }: { state: Snapshot }) {
  const doing = read(busy)
  const name = read(chosen)
  const values = read(inputs)
  const spec = state.workflows.find((flow) => flow.name === name)
  const active = state.runs.filter((item) => item.active)
  const finished = state.runs.filter((item) => !item.active)
  return (
    <Stack gap="md">
      <Collapsible title={`Идут сейчас: ${active.length}`} defaultOpen>
        {active.length === 0 ? (
          <Text muted size="sm">Сейчас ни один процесс не идёт.</Text>
        ) : (
          <Stack gap="md">{active.map((item) => <RunRow item={item} />)}</Stack>
        )}
      </Collapsible>

      <Collapsible title="Запустить процесс" defaultOpen>
        {state.workflows.length === 0 ? (
          <Text muted size="sm">Процессов пока нет. Попросите агента: «создай в Piu процесс…».</Text>
        ) : (
          <Stack gap="sm">
            <Select
              label="Процесс"
              labelHidden
              placeholder="Выберите процесс"
              value={spec ? name : ''}
              options={state.workflows.map((flow) => ({ value: flow.name, label: flow.title }))}
              onChange={(value) => {
                set(chosen, value)
                set(inputs, {})
              }}
            />
            {spec && (
              <Text muted size="xs">
                {spec.steps.length ? `Шаги: ${spec.steps.join(' → ')}` : 'Шаги не описаны.'}
                {spec.asks ? ' Остановится и спросит вас.' : ''}
              </Text>
            )}
            {spec?.inputs.map((input) => (
              <Input
                label={input.required ? `${input.name} (обязательно)` : input.name}
                value={values[input.name] ?? ''}
                onChange={(value) => update(inputs, (previous) => ({ ...previous, [input.name]: value }))}
              />
            ))}
            <Row>
              <Button icon="play" disabled={!spec || doing !== null} onPress={start}>
                Запустить
              </Button>
            </Row>
          </Stack>
        )}
      </Collapsible>

      <Collapsible title={`Недавние: ${finished.length}`} defaultOpen>
        {finished.length === 0 ? (
          <Text muted size="sm">Завершённых запусков ещё нет.</Text>
        ) : (
          <Stack gap="md">{finished.map((item) => <RunRow item={item} />)}</Stack>
        )}
      </Collapsible>
    </Stack>
  )
}

function BoardsTab({ state }: { state: Snapshot }) {
  const doing = read(busy)
  const name = read(boardName)
  const detail = read(board)
  const problem = read(boardError)
  const card = read(picked)
  const to = read(target)
  if (state.boards.length === 0) {
    return <EmptyState icon="layers" title="Досок нет" description="Попросите агента: «создай доску в Piu»." />
  }
  const known = state.boards.some((item) => item.name === name)
  return (
    <Stack gap="md">
      <Select
        label="Доска"
        labelHidden
        placeholder="Выберите доску"
        value={known ? name : ''}
        options={state.boards.map((item) => ({ value: item.name, label: `${item.name} · ${item.cards}` }))}
        onChange={(value) => void openBoard(value)}
      />
      {problem && <Callout tone="danger" title="Доска не открылась">{problem}</Callout>}
      {known && detail && detail.name === name && (
        <Stack gap="sm">
          <Row gap="xs" align="end">
            <Input
              label="Новая карточка"
              labelHidden
              placeholder={`Новая карточка в «${detail.columns[0]?.name ?? ''}»`}
              value={read(newCard)}
              onChange={(value) => set(newCard, value)}
              onSubmit={addCard}
            />
            <IconButton icon="add" label="Добавить карточку" disabled={doing !== null || !read(newCard).trim()} onPress={addCard} />
          </Row>
          {card && (
            <Row gap="xs" align="end">
              <Select
                label="Куда перенести"
                labelHidden
                placeholder="Куда перенести"
                value={to}
                options={detail.columns.map((column) => ({ value: column.name, label: column.name }))}
                onChange={(value) => set(target, value)}
              />
              <Button size="sm" disabled={doing !== null || !to} onPress={moveCard}>Перенести</Button>
              <Button size="sm" variant="ghost" onPress={() => set(picked, null)}>Отмена</Button>
            </Row>
          )}
          {detail.columns.map((column) => (
            <Collapsible title={`${column.name}: ${column.count}`} defaultOpen={column.count > 0}>
              {column.cards.length === 0 ? (
                <Text muted size="sm">Пусто.</Text>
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
          <Text muted size="xs">Нажмите на карточку, чтобы перенести её в другую колонку.</Text>
        </Stack>
      )}
    </Stack>
  )
}

function AutoTab({ state }: { state: Snapshot }) {
  return (
    <Stack gap="md">
      <Collapsible title={`Запускается само: ${state.triggers.length}`} defaultOpen>
        {state.triggers.length === 0 ? (
          <Text muted size="sm">
            Пока ничего не запускается само. Попросите агента: «в Piu: когда карточка попадает в колонку X, запускай процесс Y».
          </Text>
        ) : (
          <List label="Что запускается само">
            {state.triggers.map((item) => (
              <ListItem
                icon="zap"
                title={item.name}
                description={`${item.watches} → ${item.starts}${item.broken ? ` · не работает: ${item.broken}` : ''}`}
              />
            ))}
          </List>
        )}
      </Collapsible>
      <Collapsible title={`Агенты Piu: ${state.bots.length}`} defaultOpen>
        {state.bots.length === 0 ? (
          <Text muted size="sm">Постоянных агентов в Piu нет.</Text>
        ) : (
          <List label="Агенты Piu">
            {state.bots.map((item) => (
              <ListItem icon="bot" title={item.title} description={item.state || undefined} />
            ))}
          </List>
        )}
      </Collapsible>
    </Stack>
  )
}

export default function Panel() {
  const state = read(snapshot)
  const problem = read(failure)
  const said = read(notice)

  if (!state) {
    return (
      <Stack gap="md">
        <Heading>Piu</Heading>
        {problem ? <Callout tone="danger" title="Плагин не ответил">{problem}</Callout> : <Spinner label="Спрашиваю Piu" />}
      </Stack>
    )
  }

  const running = state.runs.filter((item) => item.active).length
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading>Piu</Heading>
        <Row gap="xs" align="center">
          <Badge tone={state.online ? 'success' : 'danger'}>{state.online ? 'на связи' : 'нет связи'}</Badge>
          <IconButton icon="refresh" label="Обновить" variant="ghost" size="sm" onPress={() => load(true)} />
        </Row>
      </Row>

      {problem && <Callout tone="danger" title="Не получилось">{problem}</Callout>}
      {said && !problem && <Callout tone="success">{said}</Callout>}

      {!state.online ? (
        <Callout tone="danger" title="Piu на этом компьютере не отвечает">
          {state.error ?? 'Запустите Piu Desktop.'}
        </Callout>
      ) : (
        <Tabs label="Разделы Piu" value={read(tab)} onChange={(value) => set(tab, value)}>
          <Tab value="waiting" label={`Ждёт вас ${state.waiting.length}`}>
            <WaitingTab state={state} />
          </Tab>
          <Tab value="processes" label={running ? `Процессы ${running}` : 'Процессы'}>
            <ProcessesTab state={state} />
          </Tab>
          <Tab value="boards" label="Доски">
            <BoardsTab state={state} />
          </Tab>
          <Tab value="auto" label="Само">
            <AutoTab state={state} />
          </Tab>
        </Tabs>
      )}
    </Stack>
  )
}
