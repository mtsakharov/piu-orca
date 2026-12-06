import { request } from 'node:http'
import { afterEach, assert, test } from 'orca/testing'
import { engineBase } from '../src/piu'
import { startProxy, type Proxy } from '../src/proxy'
import { fakeEngine, type FakeEngine } from './fake-engine'

let engine: FakeEngine | null = null
let proxy: Proxy | null = null
const logs: string[] = []

afterEach(async () => {
  await proxy?.close()
  await engine?.close()
  proxy = null
  engine = null
  logs.length = 0
  delete process.env.PIU_DATA_DIR
})

async function start(answers: Record<string, unknown> = { ping: { pong: true } }) {
  engine = await fakeEngine(answers)
  process.env.PIU_DATA_DIR = engine.dir
  proxy = await startProxy({ port: 0, upstream: engineBase, log: (m) => logs.push(m) })
  assert.ok(proxy.port)
  return { engine, url: `http://127.0.0.1:${proxy.port}/mcp` }
}

const rpc = (id: number, method: string, params: unknown = {}) => JSON.stringify({ jsonrpc: '2.0', id, method, params })
const headers = (extra: Record<string, string> = {}) => ({
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  ...extra
})

test('passes a tool call to the engine and its answer back', async () => {
  const { url, engine } = await start()
  const res = await fetch(url, { method: 'POST', headers: headers(), body: rpc(1, 'tools/call', { name: 'ping', arguments: {} }) })
  assert.equal(res.status, 200)
  assert.match(await res.text(), /"pong":true/)
  assert.deepEqual(engine.calls, [{ tool: 'ping', args: {} }])
})

test('keeps the session the engine opened, and drops it once the engine has restarted', async () => {
  const { url, engine } = await start()
  engine.sessions = true
  const opened = await fetch(url, { method: 'POST', headers: headers(), body: rpc(1, 'initialize') })
  assert.equal(opened.headers.get('mcp-session-id'), 'session-1')
  await opened.text()

  // Piu Desktop restarted: the old session is unknown to the new engine.
  engine.sessionId = 'session-2'
  const res = await fetch(url, {
    method: 'POST',
    headers: headers({ 'mcp-session-id': 'session-1' }),
    body: rpc(2, 'tools/call', { name: 'ping', arguments: {} })
  })
  assert.equal(res.status, 200)
  assert.match(await res.text(), /"pong":true/)
  const sessions = engine.requests.map((r) => r.session)
  assert.deepEqual(sessions, [undefined, 'session-1', undefined])
})

test('answers every request with an error while Piu Desktop is not running', async () => {
  const { url } = await start()
  process.env.PIU_DATA_DIR = '/nonexistent/piu'
  const res = await fetch(url, { method: 'POST', headers: headers(), body: rpc(5, 'tools/list') })
  assert.equal(res.status, 200)
  const answer = await res.json()
  assert.equal(answer.id, 5)
  assert.match(answer.error.message, /Piu Desktop is not running/)
  const note = await fetch(url, { method: 'POST', headers: headers(), body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })
  assert.equal(note.status, 202)
})

test('refuses a browser page, and a request addressed to another host', async () => {
  const { url, engine } = await start()
  const fromPage = await fetch(url, { method: 'POST', headers: headers({ origin: 'https://example.com' }), body: rpc(1, 'tools/list') })
  assert.equal(fromPage.status, 403)

  // What a page that points its own domain at 127.0.0.1 sends: its own host name.
  const status = await new Promise<number>((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port: proxy!.port!, path: '/mcp', method: 'POST', headers: { ...headers(), host: `evil.example:${proxy!.port}` } },
      (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      }
    )
    req.on('error', reject)
    req.end(rpc(1, 'tools/list'))
  })
  assert.equal(status, 403)
  assert.equal(engine.requests.length, 0)
})

test('serves only /mcp', async () => {
  const { url } = await start()
  const other = await fetch(url.replace('/mcp', '/.well-known/oauth-authorization-server'))
  assert.equal(other.status, 404)
  const health = await fetch(url.replace('/mcp', '/piu-orca'))
  assert.deepEqual(await health.json(), { plugin: 'piu-orca' })
})

test('a second copy finds the port served by the first and shares it', async () => {
  await start()
  const second = await startProxy({ port: proxy!.port!, upstream: engineBase, log: (m) => logs.push(m) })
  assert.equal(second.shared, true)
  assert.equal(second.port, proxy!.port)
  assert.deepEqual(logs, [])
})
