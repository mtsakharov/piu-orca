#!/usr/bin/env node
// stdio <-> HTTP bridge to the Piu Desktop local engine's /mcp.
// Piu Desktop picks a free port every time it starts its engine and records it
// in local-runtime.json; this bridge reads that file on every request, so an
// MCP client keeps working across restarts of the app.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const dataDir = process.env.PIU_DATA_DIR || join(homedir(), 'Library', 'Application Support', 'Piu Electron');
const runtimeFile = join(dataDir, 'local-runtime.json');
let session = { base: '', id: '' };
let protocol = '';

function base() {
  const { http } = JSON.parse(readFileSync(runtimeFile, 'utf8'));
  if (!http) throw new Error('no http address in local-runtime.json');
  return `http://${http}`;
}
const out = (message) => process.stdout.write(JSON.stringify(message) + '\n');

async function post(message, retry = true) {
  const url = base();
  if (session.base !== url) session = { base: url, id: '' };
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (session.id) headers['mcp-session-id'] = session.id;
  if (protocol && message.method !== 'initialize') headers['mcp-protocol-version'] = protocol;
  const response = await fetch(`${url}/mcp`, { method: 'POST', headers, body: JSON.stringify(message) });
  if (response.status === 404 && session.id && retry) { session.id = ''; return post(message, false); }
  const id = response.headers.get('mcp-session-id');
  if (id) session.id = id;
  const text = await response.text();
  if (!text.trim()) {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return;
  }
  const messages = [];
  if (/text\/event-stream/i.test(response.headers.get('content-type') || '')) {
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
      if (data) { try { messages.push(JSON.parse(data)); } catch { /* comment or partial frame */ } }
    }
  } else {
    try { messages.push(JSON.parse(text)); } catch { throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`); }
  }
  for (const m of messages) {
    if (message.method === 'initialize' && m.result?.protocolVersion) protocol = m.result.protocolVersion;
    out(m);
  }
}

const pending = new Set();
const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const job = post(message).catch((error) => {
    if (message && message.id !== undefined && message.method) {
      out({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: `Piu on this computer is not reachable (is Piu Desktop running?): ${error.message}` } });
    }
  }).finally(() => pending.delete(job));
  pending.add(job);
});
// No process.exit: the process ends by itself once stdout has drained.
lines.on('close', () => { Promise.allSettled([...pending]); });
