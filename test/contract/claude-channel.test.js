import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LATEST_PROTOCOL_VERSION } from '../../lib/constants.js';
import { createChannel } from '../../host/claude-channel.js';
import { DOCTRINE_SUMMARY } from '../../lib/mcp/doctrine.js';

test('the Claude Code channel advertises the capability and speaks one notification per event', async () => {
  const channel = createChannel({
    async fetchUpdates() {
      return {
        events: [
          { spoken: 'la tâche suivie est terminée', data: { kind: 'task', status: 'DONE' } },
          { spoken: '', data: { kind: 'task', status: 'DONE' } },
          { spoken: 'une question attend une réponse', data: { kind: 'question', status: 'has space' } },
        ],
      };
    },
  });
  assert.deepEqual(channel.handle({ method: 'ping', id: 1 }), {});
  const init = channel.handle({ method: 'initialize' });
  assert.equal(init.protocolVersion, LATEST_PROTOCOL_VERSION);
  assert.deepEqual(init.capabilities.experimental['claude/channel'], {});
  assert.deepEqual(init.capabilities.tools, { listChanged: false });
  assert.equal(init.instructions.includes(DOCTRINE_SUMMARY), true);
  assert.deepEqual(channel.handle({ method: 'tools/list' }), { tools: [] });

  const notes = await channel.poll();
  assert.equal(notes.length, 2);
  assert.equal(notes[0].method, 'notifications/claude/channel');
  assert.equal(notes[0].params.content, 'la tâche suivie est terminée');
  assert.deepEqual(notes[0].params.meta, { kind: 'task', status: 'DONE' });
  assert.equal(notes[1].params.content, 'une question attend une réponse');
  assert.deepEqual(notes[1].params.meta, { kind: 'question' });
});
