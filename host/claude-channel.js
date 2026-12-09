/**
 * Claude Code channel adapter. Claude Code accepts a server push only from a
 * local stdio MCP server, and only as a research-preview channel. This HTTP
 * server cannot be that process. The adapter speaks the channel notification
 * and reads follow-up events from `get_updates`.
 *
 * Custom channels need `claude --dangerously-load-development-channels server:<name>`
 * and an interactive confirmation. They require a claude.ai or Console login.
 */
import { LATEST_PROTOCOL_VERSION, PLUGIN_ID } from '../lib/constants.js';
import { DOCTRINE_SUMMARY } from '../lib/mcp/doctrine.js';

const META_KEY = /^[A-Za-z0-9_]+$/;

/**
 * @param {object} [options]
 * @param {() => Promise<{ events?: object[] }>} [options.fetchUpdates]
 */
export function createChannel(options = {}) {
  const fetchUpdates = typeof options.fetchUpdates === 'function'
    ? options.fetchUpdates
    : async () => ({ events: [] });

  return {
    /**
     * @param {Record<string, unknown>} message
     */
    handle(message) {
      const method = typeof message.method === 'string' ? message.method : '';
      if (method === 'ping') return {};
      if (method === 'initialize') {
        return {
          protocolVersion: LATEST_PROTOCOL_VERSION,
          capabilities: {
            experimental: { 'claude/channel': {} },
            tools: { listChanged: false },
          },
          serverInfo: { name: `${PLUGIN_ID}-channel`, version: '0.1.0' },
          instructions: `This channel reports follow-up events. It does not launch work.\n\n${DOCTRINE_SUMMARY}`,
        };
      }
      if (method === 'tools/list') return { tools: [] };
      if (method === 'tools/call') {
        return {
          content: [{ type: 'text', text: 'This channel only reports follow-up events.' }],
          isError: false,
        };
      }
      return null;
    },
    /**
     * One notification per unread event. The text is the spoken sentence.
     * @returns {Promise<object[]>}
     */
    async poll() {
      const batch = await fetchUpdates();
      const events = batch && Array.isArray(batch.events) ? batch.events : [];
      /** @type {object[]} */
      const notes = [];
      for (const event of events) {
        if (!event || typeof event.spoken !== 'string' || !event.spoken) continue;
        const data = event.data && typeof event.data === 'object' ? event.data : {};
        /** @type {Record<string, string>} */
        const meta = {};
        if (typeof data.kind === 'string' && META_KEY.test(data.kind)) meta.kind = data.kind;
        if (typeof data.status === 'string' && META_KEY.test(data.status)) meta.status = data.status;
        notes.push({
          jsonrpc: '2.0',
          method: 'notifications/claude/channel',
          params: { content: event.spoken, meta },
        });
      }
      return notes;
    },
  };
}
