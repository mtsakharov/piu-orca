// The Piu engine of this computer, called over its /mcp (Streamable HTTP).
// Piu Desktop starts the engine on a free port each time and records it in
// local-runtime.json, so the address is read again for every call.
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const dataDir =
  process.env.PIU_DATA_DIR || join(homedir(), 'Library', 'Application Support', 'Piu Electron')

export class PiuError extends Error {
  constructor(
    message: string,
    /** `offline`: the engine did not answer; `tool`: it answered that the call failed. */
    readonly reason: 'offline' | 'tool'
  ) {
    super(message)
  }
}

async function endpoint(): Promise<string> {
  let http = ''
  try {
    http = JSON.parse(await readFile(join(dataDir, 'local-runtime.json'), 'utf8')).http ?? ''
  } catch {
    throw new PiuError('Piu Desktop has not started its engine on this computer.', 'offline')
  }
  if (!http) throw new PiuError('Piu Desktop has not started its engine on this computer.', 'offline')
  return `http://${http}/mcp`
}

let nextId = 1

/** Calls one tool and returns its structured content (or its text parsed as JSON, or the text). */
export async function call<T = unknown>(tool: string, args: Record<string, unknown> = {}): Promise<T> {
  const url = await endpoint()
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
    throw new PiuError(`Piu on this computer is not reachable: ${(error as Error).message}`, 'offline')
  }
  const text = await response.text()
  let message: any = null
  if (/text\/event-stream/i.test(response.headers.get('content-type') || '')) {
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n')
      if (!data) continue
      try {
        const parsed = JSON.parse(data)
        if (parsed && parsed.id === id) message = parsed
      } catch {
        /* a comment or a partial frame */
      }
    }
  } else {
    try {
      message = JSON.parse(text)
    } catch {
      /* handled below */
    }
  }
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
