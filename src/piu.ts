// The Piu engine on this computer, reached over its /mcp (Streamable HTTP).
// Piu Desktop starts the engine on a free port each time it opens and writes the address to
// local-runtime.json in its data folder, so the address is read again for every call: Piu
// Desktop may restart, on another port, while Orca keeps running.
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

type Env = Record<string, string | undefined>

/** Piu Desktop's data folder: Electron's userData for the app it names "Piu Electron". */
export function dataDir(env: Env = process.env, platform: string = process.platform, home: string = homedir()): string {
  if (env.PIU_DATA_DIR) return env.PIU_DATA_DIR
  // Piu Desktop's own switch for a separate profile, when Orca runs with it set too.
  if (env.PIU_ELECTRON_USER_DATA && isAbsolute(env.PIU_ELECTRON_USER_DATA)) return env.PIU_ELECTRON_USER_DATA
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Piu Electron')
  if (platform === 'win32') return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Piu Electron')
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'Piu Electron')
}

export class PiuError extends Error {
  constructor(
    message: string,
    /** `offline`: the engine did not answer; `tool`: it answered that the call failed. */
    readonly reason: 'offline' | 'tool'
  ) {
    super(message)
  }
}

const NOT_STARTED = 'Piu Desktop is not running on this computer, or has not started its engine yet.'

/** The engine's base address, `http://127.0.0.1:<port>`, as Piu Desktop recorded it last. */
export async function engineBase(): Promise<string> {
  let http = ''
  try {
    http = String(JSON.parse(await readFile(join(dataDir(), 'local-runtime.json'), 'utf8')).http ?? '')
  } catch {
    throw new PiuError(NOT_STARTED, 'offline')
  }
  // Only a loopback address: the file names the engine on this computer and nothing else.
  if (!/^(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/.test(http)) throw new PiuError(NOT_STARTED, 'offline')
  return `http://${http}`
}

/** The language the person chose in Piu Desktop, when it says. */
export async function piuLanguage(): Promise<'ru' | 'en' | null> {
  try {
    const value = JSON.parse(await readFile(join(dataDir(), 'language.json'), 'utf8')).language
    return value === 'ru' || value === 'en' ? value : null
  } catch {
    return null
  }
}

/** The JSON-RPC messages in a response body: plain JSON, or the `data:` lines of an event stream. */
export function messagesOf(body: string, contentType: string | null): any[] {
  if (/text\/event-stream/i.test(contentType || '')) {
    const found: any[] = []
    for (const event of body.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n')
      if (!data) continue
      try {
        found.push(JSON.parse(data))
      } catch {
        /* a comment or a partial frame */
      }
    }
    return found
  }
  try {
    return [JSON.parse(body)]
  } catch {
    return []
  }
}

let nextId = 1

/** Calls one tool and returns its structured content (or its text parsed as JSON, or the text). */
export async function call<T = unknown>(tool: string, args: Record<string, unknown> = {}): Promise<T> {
  const url = `${await engineBase()}/mcp`
  const id = nextId++
  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: tool, arguments: args } }),
      signal: AbortSignal.timeout(20_000)
    })
  } catch (error) {
    throw new PiuError(`Piu on this computer did not answer: ${(error as Error).message}`, 'offline')
  }
  const body = await response.text()
  const message = messagesOf(body, response.headers.get('content-type')).find((m) => m?.id === id)
  if (!message) throw new PiuError(`Piu answered HTTP ${response.status} with no result.`, 'offline')
  if (message.error) throw new PiuError(String(message.error.message ?? 'the call failed'), 'tool')
  const result = message.result ?? {}
  const said = (Array.isArray(result.content) ? result.content : [])
    .filter((part: any) => part?.type === 'text' && typeof part.text === 'string')
    .map((part: any) => part.text)
    .join('\n')
  if (result.isError) throw new PiuError(said || 'the call failed', 'tool')
  if (result.structuredContent !== undefined) return result.structuredContent as T
  try {
    return JSON.parse(said) as T
  } catch {
    return said as T
  }
}
