// A fixed local address for the Piu engine, for the agents Orca launches.
//
// Piu Desktop starts its engine on a new port every time it opens, and Orca hands its agents an
// MCP server from the plugin's manifest, which cannot change. So the worker listens on one
// loopback port named in the manifest and passes each request to wherever the engine is now.
// When Piu Desktop has restarted, a request that still carries the old engine's session is sent
// again without it, so an agent keeps working instead of losing its Piu tools.
//
// Only this computer may use it: it listens on 127.0.0.1, answers only requests addressed to
// that host and port (a web page that points a domain of its own at 127.0.0.1 is refused), and
// refuses any request a browser marks with an Origin.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { MCP_PORT } from './protocol'

export const DEFAULT_PORT = MCP_PORT
const HEALTH = '/piu-orca'
const MAX_BODY = 8 * 1024 * 1024
const PASSED_IN = ['content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id']
const PASSED_OUT = ['content-type', 'mcp-session-id', 'cache-control']

export type ProxyOptions = {
  /** 0 picks a free port (tests). */
  port: number
  /** Where the engine is now, e.g. `http://127.0.0.1:59473`; throws when it is not running. */
  upstream: () => Promise<string>
  log: (message: string) => void
}

export type Proxy = {
  /** The port it listens on, or null when another process holds the port. */
  port: number | null
  /** True when the port is held by another copy of this plugin (another Orca window or build). */
  shared: boolean
  close(): Promise<void>
}

function allowedHost(host: string | undefined, port: number): boolean {
  return host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`
}

function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const parts: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_BODY) return null
    parts.push(chunk as Buffer)
  }
  return Buffer.concat(parts)
}

/** JSON-RPC errors for every request in a body, so a client hears why instead of timing out. */
function offlineAnswer(body: Buffer, reason: string): unknown[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(body.toString('utf8'))
  } catch {
    return []
  }
  const requests = (Array.isArray(parsed) ? parsed : [parsed]).filter(
    (m: any) => m && typeof m === 'object' && m.id !== undefined && typeof m.method === 'string'
  )
  return requests.map((m: any) => ({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: reason } }))
}

async function forward(req: IncomingMessage, res: ServerResponse, options: ProxyOptions): Promise<void> {
  const method = req.method ?? 'GET'
  if (method !== 'POST' && method !== 'GET' && method !== 'DELETE') {
    res.writeHead(405, { allow: 'GET, POST, DELETE' }).end()
    return
  }
  const body = method === 'POST' ? await readBody(req) : null
  if (method === 'POST' && body === null) {
    json(res, 413, { error: 'request too large' })
    return
  }
  let base: string
  try {
    base = await options.upstream()
  } catch (error) {
    const reason = `Piu is not reachable: ${(error as Error).message}`
    if (method !== 'POST') return json(res, 503, { error: reason })
    const answers = offlineAnswer(body!, reason)
    if (answers.length === 0) {
      res.writeHead(202).end()
      return
    }
    return json(res, 200, answers.length === 1 ? answers[0] : answers)
  }

  const headers: Record<string, string> = {}
  for (const name of PASSED_IN) {
    const value = req.headers[name]
    if (typeof value === 'string') headers[name] = value
  }
  const abort = new AbortController()
  res.on('close', () => abort.abort())
  const send = (withSession: boolean) => {
    const sent = { ...headers }
    if (!withSession) delete sent['mcp-session-id']
    return fetch(`${base}/mcp${(req.url ?? '').slice('/mcp'.length)}`, {
      method,
      headers: sent,
      body: body ? new Uint8Array(body) : undefined,
      signal: abort.signal
    })
  }

  let upstream: Response
  try {
    upstream = await send(true)
    // The session belongs to an engine that has since restarted: carry on without it.
    if (upstream.status === 404 && headers['mcp-session-id'] && method === 'POST') {
      await upstream.body?.cancel()
      upstream = await send(false)
    }
  } catch (error) {
    if (abort.signal.aborted) return
    const reason = `Piu did not answer: ${(error as Error).message}`
    if (method !== 'POST') return json(res, 502, { error: reason })
    const answers = offlineAnswer(body!, reason)
    return answers.length ? json(res, 200, answers.length === 1 ? answers[0] : answers) : void res.writeHead(202).end()
  }

  const out: Record<string, string> = {}
  for (const name of PASSED_OUT) {
    const value = upstream.headers.get(name)
    if (value) out[name] = value
  }
  res.writeHead(upstream.status, out)
  if (!upstream.body) {
    res.end()
    return
  }
  const reader = upstream.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!res.write(value)) await new Promise((resolve) => res.once('drain', resolve))
    }
  } catch {
    /* the client went away or the engine closed the stream */
  } finally {
    res.end()
  }
}

/** Starts listening; resolves once it listens, or finds the port taken. Never rejects. */
export function startProxy(options: ProxyOptions): Promise<Proxy> {
  let port = options.port
  const server: Server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]
    if (!allowedHost(req.headers.host, port) || req.headers.origin !== undefined) {
      json(res, 403, { error: 'only agents on this computer may use this address' })
      return
    }
    if (path === HEALTH && req.method === 'GET') {
      json(res, 200, { plugin: 'piu-orca' })
      return
    }
    if (path !== '/mcp') {
      json(res, 404, { error: 'not found' })
      return
    }
    forward(req, res, options).catch((error) => {
      options.log(`mcp proxy: ${(error as Error).message}`)
      if (!res.headersSent) json(res, 500, { error: 'proxy failed' })
      else res.end()
    })
  })
  // An agent may keep an event stream open for as long as it runs.
  server.requestTimeout = 0
  server.headersTimeout = 30_000

  return new Promise((resolve) => {
    server.once('error', async (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EADDRINUSE') {
        options.log(`mcp proxy could not listen on 127.0.0.1:${port}: ${error.message}`)
        resolve({ port: null, shared: false, close: async () => {} })
        return
      }
      // Another Orca window or build may run this plugin too: then agents are served already.
      let shared = false
      try {
        const answer = await fetch(`http://127.0.0.1:${port}${HEALTH}`, { signal: AbortSignal.timeout(2_000) })
        shared = answer.ok && (await answer.json())?.plugin === 'piu-orca'
      } catch {
        shared = false
      }
      if (!shared) options.log(`mcp proxy: 127.0.0.1:${port} is taken by another program; agents in Orca will not reach Piu`)
      resolve({ port: shared ? port : null, shared, close: async () => {} })
    })
    server.listen(port, '127.0.0.1', () => {
      port = (server.address() as AddressInfo).port
      resolve({
        port,
        shared: false,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections?.()
            server.close(() => done())
          })
      })
    })
  })
}
