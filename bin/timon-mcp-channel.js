/**
 * stdio MCP channel for Claude Code. Importing this file does not connect.
 *
 * The bearer is TIMON_MCP_BEARER_TOKEN. The server is TIMON_MCP_CHANNEL_URL
 * (default http://127.0.0.1:3098/api/plugins/timon-mcp/mcp). Set
 * TIMON_MCP_CHANNEL_SESSION only when the chat client sent that same
 * Mcp-Session-Id. A different session does not see the other subscriber.
 * The token is not written to stdout or stderr.
 */
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import { BEARER_SECRET, PLUGIN_ID } from '../lib/constants.js';
import { createChannel } from '../host/claude-channel.js';

if (isDirectRun()) {
  const bearer = process.env[BEARER_SECRET];
  const base = process.env.TIMON_MCP_CHANNEL_URL || `http://127.0.0.1:3098/api/plugins/${PLUGIN_ID}/mcp`;
  const session = process.env.TIMON_MCP_CHANNEL_SESSION || '';
  if (typeof bearer !== 'string' || bearer.length < 16) {
    process.stderr.write('timon-mcp channel: bearer is missing\n');
    process.exit(1);
  }
  const channel = createChannel({
    fetchUpdates() {
      return fetchUpdates(base, bearer, session);
    },
  });
  const input = createInterface({ input: process.stdin });
  input.on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object' || typeof message.method !== 'string') return;
    const result = channel.handle(message);
    if (result && Object.prototype.hasOwnProperty.call(message, 'id')) {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`);
    }
  });
  const timer = setInterval(() => {
    channel.poll().then((notes) => {
      for (const note of notes) process.stdout.write(`${JSON.stringify(note)}\n`);
    }).catch(() => {
      process.stderr.write('timon-mcp channel: follow-up read failed\n');
    });
  }, 5_000);
  if (typeof timer.unref === 'function') timer.unref();
}

/**
 * @param {string} url
 * @param {string} bearer
 * @param {string} session
 */
async function fetchUpdates(url, bearer, session) {
  /** @type {Record<string, string>} */
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json',
    authorization: `Bearer ${bearer}`,
  };
  if (session) headers['mcp-session-id'] = session;
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_updates', arguments: {} },
    }),
    redirect: 'manual',
    signal: AbortSignal.timeout(20_000),
  });
  const payload = await response.json();
  const text = payload && payload.result && payload.result.content && payload.result.content[0]
    ? payload.result.content[0].text
    : '';
  if (typeof text !== 'string' || !text) return { events: [] };
  const body = text.startsWith('Entre-temps :') ? text.slice(text.indexOf('\n') + 1) : text;
  const parsed = JSON.parse(body);
  return parsed && typeof parsed === 'object' ? parsed : { events: [] };
}

/**
 * @returns {boolean}
 */
function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}
