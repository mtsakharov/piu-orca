// A stand-in for Piu Desktop's engine: answers /mcp tool calls from a table, records them, and
// writes the local-runtime.json Piu Desktop would write, so the plugin finds it the real way.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export type ToolAnswer = unknown | ((args: Record<string, any>) => unknown)

export type FakeEngine = {
  base: string
  dir: string
  calls: { tool: string; args: Record<string, any> }[]
  /** Every request as it arrived: method, path and the MCP headers. */
  requests: { method: string; session: string | undefined; body: any }[]
  /** When on, `initialize` opens a session and a request naming any other session gets 404. */
  sessions: boolean
  sessionId: string
  answers: Record<string, ToolAnswer>
  close(): Promise<void>
}

async function body(req: IncomingMessage): Promise<string> {
  let text = ''
  for await (const chunk of req) text += chunk
  return text
}

export async function fakeEngine(answers: Record<string, ToolAnswer> = {}, options: { language?: string } = {}): Promise<FakeEngine> {
  const dir = mkdtempSync(join(tmpdir(), 'piu-orca-'))
  const engine: FakeEngine = {
    base: '',
    dir,
    calls: [],
    requests: [],
    sessions: false,
    sessionId: 'session-1',
    answers,
    close: async () => {}
  }
  const server: Server = createServer(async (req, res) => {
    const text = req.method === 'POST' ? await body(req) : ''
    const message = text ? JSON.parse(text) : null
    const session = req.headers['mcp-session-id'] as string | undefined
    engine.requests.push({ method: req.method ?? '', session, body: message })
    if (req.method === 'GET') {
      res.writeHead(405).end()
      return
    }
    if (engine.sessions && session && session !== engine.sessionId) {
      res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"session not found"}')
      return
    }
    if (message?.method === 'initialize') {
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      if (engine.sessions) headers['mcp-session-id'] = engine.sessionId
      res.writeHead(200, headers)
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake' } } }))
      return
    }
    if (message?.method !== 'tools/call') {
      res.writeHead(202).end()
      return
    }
    const { name, arguments: args = {} } = message.params
    engine.calls.push({ tool: name, args })
    let result: any
    if (!(name in engine.answers)) {
      result = { isError: true, content: [{ type: 'text', text: `unknown tool ${name}` }] }
    } else {
      try {
        const answer = engine.answers[name]
        const value = typeof answer === 'function' ? (answer as (a: any) => unknown)(args) : answer
        result = { content: [{ type: 'text', text: 'ok' }], structuredContent: value }
      } catch (error) {
        result = { isError: true, content: [{ type: 'text', text: (error as Error).message }] }
      }
    }
    // The real engine answers as an event stream when the client accepts one.
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n\n`)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  engine.base = `http://127.0.0.1:${port}`
  writeFileSync(join(dir, 'local-runtime.json'), JSON.stringify({ pid: 1, http: `127.0.0.1:${port}` }))
  if (options.language) writeFileSync(join(dir, 'language.json'), JSON.stringify({ language: options.language }))
  engine.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => {
        rmSync(dir, { recursive: true, force: true })
        resolve()
      })
    })
  return engine
}

/** What a typical Piu answers: one decision waiting, one running process, a board, an agent. */
export const typical = {
  attention: {
    items: [
      {
        kind: 'approval',
        key: 'wait:exec-1/review',
        title: 'Review',
        why: 'the run waits for a decision at review',
        since: '2026-12-06T10:00:00Z',
        wait: {
          executionId: 'exec-1',
          workflow: 'release',
          workflowTitle: 'Release',
          node: 'review',
          nodeTitle: 'Review the notes',
          signal: 'review',
          seq: 7,
          activity: 'hitl.approval',
          approveLabel: 'Ship it'
        }
      },
      {
        kind: 'agent_blocked',
        key: 'agent_blocked:default/dev',
        title: 'Developer',
        why: 'this bot cannot run',
        agent: { name: 'dev', conditions: ['Degraded: LastRunFailed'] }
      }
    ]
  },
  executions_list: {
    executions: [
      { id: 'exec-1', workflow: 'release', title: 'Release 1.2', status: 'awaitingSignal', currentNode: 'review', startedAt: '2026-12-06T09:00:00Z' },
      { id: 'exec-2', workflow: 'chat-turn-abc', title: 'chat', status: 'completed' },
      { id: 'exec-3', workflow: 'release', title: 'Release 1.1', status: 'failed', currentNode: 'build', errorMsg: 'build broke' }
    ]
  },
  list: {
    items: [
      { kind: 'Workflow', name: 'release', generation: 1 },
      { kind: 'Workflow', name: 'agent-dev', generation: 1 },
      { kind: 'Workflow', name: 'chat-turn-abc', generation: 1 }
    ]
  },
  workflow_get: (args: Record<string, any>) => ({
    name: args.name,
    title: args.name === 'release' ? 'Release' : args.name,
    inputs: { version: { type: 'string', required: true, description: 'e.g. 1.2.0' } },
    nodes: [
      { name: 'build', title: 'Build', activity: 'agent.runTurn', kind: 'engine' },
      { name: 'review', title: 'Review the notes', activity: 'hitl.approval', kind: 'decision' }
    ]
  }),
  board_list: { boards: [{ name: 'launch', type: 'board' }] },
  board_get: (args: Record<string, any>) => ({
    board: args.board,
    columns: [
      { name: 'Todo', count: 2, cards: [{ id: 'task_1', identifier: 'T-1', title: 'Write notes', updatedAt: '2026-12-06T08:00:00Z' }] },
      { name: 'Done', count: 1, cards: [] }
    ]
  }),
  trigger_list: { triggers: [{ name: 'nightly', watches: { cron: '0 3 * * *' }, workflow: 'release' }] },
  agent_list: { agents: [{ name: 'dev', title: 'Developer', paused: false, ready: 'True', conditions: [] }] }
}
