import assert from 'node:assert/strict';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BEARER_SECRET } from '../../lib/constants.js';
import { resolveTelegramConfig } from '../../lib/mcp/watch-deliver.js';
import { startStandalone } from '../../host/standalone.js';
import { openStack } from '../helpers/standalone.js';

const SECRET_DESCRIPTION = 'SECRET DESCRIPTION';
const SECRET_COMMENT = 'SECRET COMMENT';
const SECRET_QUESTION = 'SECRET QUESTION TEXT';
const PR_URL = 'https://github.com/hestia-projekt/timon-mcp/pull/10';
const HOOK_SECRET = 'watch-secret-value';

test('a launch on the standalone host registers a watch for that caller', async (t) => {
  const stack = await openStack(t);
  const asked = await call(stack, 'ask_main', { message: 'réponds OK et termine' });
  assert.equal(asked.body.result.isError, false);
  const missionId = asked.body.result.structuredContent.mission_id;

  const created = await call(stack, 'add_task', {
    project: 'alpha',
    title: 'Ship the board',
    description: SECRET_DESCRIPTION,
    agent: 'alpha.coder',
    type: 'chore',
  });
  assert.equal(created.body.result.isError, false);
  const taskId = created.body.result.structuredContent.id;

  const listed = await call(stack, 'list_watches', {});
  assert.equal(listed.body.result.isError, false);
  const watches = listed.body.result.structuredContent.watches;
  assert.equal(watches.some((row) => row.kind === 'mission' && row.id === missionId && row.alert === null), true);
  assert.equal(watches.some((row) => row.kind === 'task' && row.id === taskId && row.alert === null), true);
  assert.equal(listed.text.includes(SECRET_DESCRIPTION), false);
});

test('DONE and BLOCKED are spoken once, and the next call carries them once', async (t) => {
  const stack = await openStack(t);
  const created = await call(stack, 'add_task', {
    project: 'alpha',
    title: 'Ship the board',
    description: SECRET_DESCRIPTION,
    agent: 'alpha.coder',
    type: 'chore',
  });
  const taskId = created.body.result.structuredContent.id;
  await daemonSend(stack, 'PUT', `/api/tasks/${taskId}`, {
    status: 'DONE',
    done_comment: `${SECRET_COMMENT} ${PR_URL}`,
  });
  await stack.host.pollWatch();

  const first = await call(stack, 'list_watches', {});
  const lead = leadOf(first.body.result.content[0].text);
  assert.match(lead, /^Entre-temps : la tâche Ship the board est terminée, PR prête à relire\.$/);
  assert.equal(lead.includes(taskId), false);
  assert.equal(first.text.includes(SECRET_DESCRIPTION), false);
  assert.equal(first.text.includes(SECRET_COMMENT), false);
  const carried = first.body.result.structuredContent.updates.events;
  assert.equal(carried.length, 2);
  assert.equal(carried[0].spoken.includes(taskId), false);
  assert.equal(carried[0].data.summary, null);
  assert.equal(carried[0].data.pr_url, PR_URL);
  assert.equal(carried[1].spoken, 'PR prête à relire.');
  assert.equal(carried[1].data.summary, null);
  assert.equal(JSON.stringify(carried).includes(SECRET_DESCRIPTION), false);
  assert.equal(JSON.stringify(carried).includes(SECRET_COMMENT), false);
  assert.equal(carried[0].actions.some((action) => action.tool === 'get_task' && action.arguments.task_id === taskId), true);

  const second = await call(stack, 'list_watches', {});
  assert.equal(second.body.result.content[0].text.startsWith('Entre-temps :'), false);
  assert.equal(second.body.result.structuredContent.updates, undefined);

  const blocked = await call(stack, 'add_task', {
    project: 'alpha',
    title: 'Hold the board',
    description: SECRET_DESCRIPTION,
    agent: 'alpha.coder',
    type: 'chore',
  });
  const blockedId = blocked.body.result.structuredContent.id;
  await daemonSend(stack, 'PUT', `/api/tasks/${blockedId}`, {
    status: 'BLOCKED',
    blocked_reason: 'needs eyes',
  });
  await stack.host.pollWatch();
  const updates = await call(stack, 'get_updates', {});
  const events = updates.body.result.structuredContent.events;
  assert.equal(events.length, 1);
  assert.equal(events[0].spoken, 'la tâche Hold the board est bloquée');
  assert.equal(events[0].data.summary, 'needs eyes');
  assert.equal(events[0].data.status, 'BLOCKED');
  assert.equal(JSON.stringify(events).includes(SECRET_DESCRIPTION), false);
  assert.equal(updates.text.startsWith('Entre-temps :'), false);

  const again = await call(stack, 'get_updates', {});
  assert.deepEqual(again.body.result.structuredContent.events, []);
});

test('a direct watch is read when the board list is past the cap', async (t) => {
  const stack = await openStack(t);
  for (let i = 0; i < 100; i += 1) {
    await daemonSend(stack, 'POST', '/api/tasks', {
      title: `Filler ${i}`,
      description: 'filler',
      agent_name: 'alpha.coder',
      type: 'chore',
      project: 'alpha',
    });
  }
  const created = await call(stack, 'add_task', {
    project: 'alpha',
    title: 'Past the cap',
    agent: 'alpha.coder',
    type: 'chore',
  });
  assert.equal(created.body.result.isError, false);
  const taskId = created.body.result.structuredContent.id;
  await daemonSend(stack, 'PUT', `/api/tasks/${taskId}`, { status: 'DONE' });
  await stack.host.pollWatch();
  const updates = await call(stack, 'get_updates', {});
  const events = updates.body.result.structuredContent.events;
  assert.equal(events.length, 1);
  assert.equal(events[0].spoken, 'la tâche Past the cap est terminée');
  assert.equal(events[0].data.status, 'DONE');
  assert.equal(events[0].data.id, taskId);
});

test('one subscriber does not receive another subscriber events', async (t) => {
  const stack = await openStack(t);
  const created = await call(stack, 'add_task', {
    project: 'alpha',
    title: 'Ship the board',
    agent: 'alpha.coder',
    type: 'chore',
  }, { 'mcp-session-id': 'alice' });
  const taskId = created.body.result.structuredContent.id;
  await daemonSend(stack, 'PUT', `/api/tasks/${taskId}`, { status: 'DONE' });
  await stack.host.pollWatch();

  const bob = await call(stack, 'get_updates', {}, { 'mcp-session-id': 'bob' });
  assert.deepEqual(bob.body.result.structuredContent.events, []);
  const bobWatches = await call(stack, 'list_watches', {}, { 'mcp-session-id': 'bob' });
  assert.deepEqual(bobWatches.body.result.structuredContent.watches, []);

  const alice = await call(stack, 'get_updates', {}, { 'mcp-session-id': 'alice' });
  assert.equal(alice.body.result.structuredContent.events.length, 1);
  assert.equal(alice.body.result.structuredContent.events[0].data.id, taskId);
});

test('an alert emits one signed webhook, and a restart does not emit it again', async (t) => {
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const stack = await openStack(t, {
    sleep: async () => {},
    env: webhookEnv(receiver.url),
  });
  const created = await call(stack, 'add_task', {
    project: 'alpha',
    title: 'Ship the board',
    description: SECRET_DESCRIPTION,
    agent: 'alpha.coder',
    type: 'chore',
    alert: { on: ['done'], channel: 'webhook' },
  });
  const taskId = created.body.result.structuredContent.id;
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 0);

  await daemonSend(stack, 'PUT', `/api/tasks/${taskId}`, {
    status: 'DONE',
    done_comment: SECRET_COMMENT,
  });
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 1);
  const body = JSON.parse(receiver.requests[0].body);
  assert.equal(body.event, 'task_done');
  assert.equal(body.watch.id, taskId);
  assert.equal(body.watch.summary, null);
  assert.equal(Object.hasOwn(body.watch, 'pr_url'), false);
  assert.equal(receiver.requests[0].body.includes(SECRET_DESCRIPTION), false);
  assert.equal(receiver.requests[0].body.includes(SECRET_COMMENT), false);
  assert.equal(receiver.requests[0].body.includes(HOOK_SECRET), false);
  verifySignature(receiver.requests[0], HOOK_SECRET);
  assert.equal(header(receiver.requests[0].headers, 'webhook-id'), `task_done_${taskId}_1`);

  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 1);

  await stack.host.close();
  const again = await startStandalone({
    port: 0,
    daemonUrl: stack.daemon.origin,
    tokenFile: stack.tokenFile,
    dbFile: stack.dbFile,
    env: { [BEARER_SECRET]: stack.bearer, ...webhookEnv(receiver.url) },
    journal: [],
    logs: [],
    pendingPoll: false,
    watchPoll: false,
    sleep: async () => {},
  });
  try {
    await again.pollWatch();
    assert.equal(receiver.requests.length, 1);
  } finally {
    await again.close();
  }
});

test('a passive launch sends nothing, set_alert pushes once, and clear_alert stops it', async (t) => {
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const stack = await openStack(t, {
    sleep: async () => {},
    env: webhookEnv(receiver.url),
  });
  const quiet = await call(stack, 'add_task', {
    project: 'alpha',
    title: 'Quiet task',
    agent: 'alpha.coder',
    type: 'chore',
  });
  const quietId = quiet.body.result.structuredContent.id;
  await daemonSend(stack, 'PUT', `/api/tasks/${quietId}`, { status: 'DONE' });
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 0);
  const inbox = await call(stack, 'get_updates', {});
  assert.equal(inbox.body.result.structuredContent.events.length, 1);

  const armed = await call(stack, 'add_task', {
    project: 'alpha',
    title: 'Armed task',
    agent: 'alpha.coder',
    type: 'chore',
  });
  const armedId = armed.body.result.structuredContent.id;
  const set = await call(stack, 'set_alert', {
    task_id: armedId,
    on: ['done', 'blocked'],
    channel: 'webhook',
  });
  assert.equal(set.body.result.isError, false);
  assert.deepEqual(set.body.result.structuredContent.alert, {
    on: ['done', 'blocked'],
    channel: 'webhook',
  });
  await daemonSend(stack, 'PUT', `/api/tasks/${armedId}`, { status: 'DONE' });
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 1);
  assert.equal(JSON.parse(receiver.requests[0].body).watch.id, armedId);

  const later = await call(stack, 'add_task', {
    project: 'alpha',
    title: 'Cleared task',
    agent: 'alpha.coder',
    type: 'chore',
    alert: { on: ['done'], channel: 'webhook' },
  });
  const laterId = later.body.result.structuredContent.id;
  const cleared = await call(stack, 'clear_alert', { task_id: laterId });
  assert.equal(cleared.body.result.structuredContent.cleared, true);
  const alerts = await call(stack, 'list_alerts', {});
  assert.equal(alerts.body.result.structuredContent.alerts.some((row) => row.id === laterId), false);
  const watches = await call(stack, 'list_watches', {});
  assert.equal(watches.body.result.structuredContent.watches.some((row) => row.id === laterId && row.alert === null), true);
  await daemonSend(stack, 'PUT', `/api/tasks/${laterId}`, { status: 'DONE' });
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 1);
});

test('a project alert captures a task that MCP did not launch', async (t) => {
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const stack = await openStack(t, {
    sleep: async () => {},
    env: webhookEnv(receiver.url),
  });
  const set = await call(stack, 'set_alert', {
    project: 'alpha',
    on: ['done'],
    channel: 'webhook',
  });
  assert.equal(set.body.result.isError, false);
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 0);

  const created = await daemonSend(stack, 'POST', '/api/tasks', {
    title: 'Outside MCP',
    description: SECRET_DESCRIPTION,
    project: 'alpha',
    agent_name: 'alpha.coder',
    type: 'chore',
  });
  const taskId = created.task.id;
  await daemonSend(stack, 'PUT', `/api/tasks/${taskId}`, {
    status: 'DONE',
    done_comment: SECRET_COMMENT,
  });
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 1);
  const body = JSON.parse(receiver.requests[0].body);
  assert.equal(body.event, 'task_done');
  assert.equal(body.watch.id, taskId);
  assert.equal(body.watch.project, 'alpha');
  assert.equal(body.watch.summary, null);
  assert.equal(receiver.requests[0].body.includes(SECRET_DESCRIPTION), false);
  assert.equal(receiver.requests[0].body.includes(SECRET_COMMENT), false);
});

test('an invalid alert does not create the task, and a reserved channel is refused', async (t) => {
  const stack = await openStack(t);
  const before = stack.daemon.requests.filter((row) => row.method === 'POST' && row.path === '/api/tasks').length;
  const bad = await call(stack, 'add_task', {
    project: 'alpha',
    title: 'Nope',
    agent: 'alpha.coder',
    type: 'chore',
    alert: { on: ['nope'] },
  });
  assert.equal(bad.body.error.code, -32602);
  assert.match(bad.body.error.message, /alert\.on is invalid/);
  const after = stack.daemon.requests.filter((row) => row.method === 'POST' && row.path === '/api/tasks').length;
  assert.equal(after, before);

  const flag = await call(stack, 'add_task', {
    project: 'alpha',
    title: 'Nope',
    agent: 'alpha.coder',
    type: 'chore',
    alert: false,
  });
  assert.equal(flag.body.error.code, -32602);
  const email = await call(stack, 'set_alert', {
    project: 'alpha',
    on: ['done'],
    channel: 'email',
  });
  assert.equal(email.body.error.code, -32602);
  assert.equal(email.body.error.message, 'channel is not available yet');
  const watches = await call(stack, 'list_watches', {});
  assert.deepEqual(watches.body.result.structuredContent.watches, []);
});

test('a question event does not copy the question text', async (t) => {
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const stack = await openStack(t, {
    sleep: async () => {},
    env: webhookEnv(receiver.url),
  });
  const missionId = 'mquestion01';
  const cardId = '11111111-1111-4111-8111-111111111111';
  stack.daemon.permissions.set(cardId, {
    id: cardId,
    mission_id: missionId,
    agent: 'alpha.coder',
    tool_name: 'ask_user',
    created_at: 1000,
    input: { questions: [{ question: SECRET_QUESTION }] },
  });
  const watched = await call(stack, 'watch', {
    mission_id: missionId,
    alert: { on: ['question'], channel: 'webhook' },
  });
  assert.equal(watched.body.result.isError, false);
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 1);
  assert.equal(receiver.requests[0].body.includes(SECRET_QUESTION), false);
  const body = JSON.parse(receiver.requests[0].body);
  assert.equal(body.event, 'question');
  assert.equal(body.watch.summary, null);
  const updates = await call(stack, 'get_updates', {});
  const event = updates.body.result.structuredContent.events[0];
  assert.equal(event.spoken, 'une question attend une réponse');
  assert.equal(event.data.summary, null);
  assert.equal(JSON.stringify(event).includes(SECRET_QUESTION), false);
  assert.equal(event.actions.some((action) => action.tool === 'list_pending'), true);
});

test('watch_until returns the next event and otherwise times out', async (t) => {
  const stack = await openStack(t);
  const empty = await call(stack, 'watch_until', { timeout_s: 0 });
  assert.equal(empty.body.result.isError, false);
  assert.equal(empty.body.result.structuredContent.timed_out, true);
  assert.deepEqual(empty.body.result.structuredContent.events, []);
  assert.equal(empty.text.startsWith('Entre-temps :'), false);

  const created = await call(stack, 'add_task', {
    project: 'alpha',
    title: 'Ship the board',
    agent: 'alpha.coder',
    type: 'chore',
  });
  const taskId = created.body.result.structuredContent.id;
  await daemonSend(stack, 'PUT', `/api/tasks/${taskId}`, { status: 'DONE' });
  const waited = await call(stack, 'watch_until', { timeout_s: 1 });
  assert.equal(waited.body.result.structuredContent.timed_out, false);
  assert.equal(waited.body.result.structuredContent.events.length, 1);
  assert.equal(waited.body.result.structuredContent.events[0].data.id, taskId);
  assert.equal(waited.text.startsWith('Entre-temps :'), false);

  const late = await call(stack, 'watch_until', { timeout_s: 0 });
  assert.equal(late.body.result.structuredContent.timed_out, true);
  assert.deepEqual(late.body.result.structuredContent.events, []);

  const over = await call(stack, 'watch_until', { timeout_s: 51 });
  assert.equal(over.body.error.code, -32602);
});

test('telegram config refuses a half pair and does not echo the token', async () => {
  const token = '1234567890abcdefSECRET';
  assert.equal(resolveTelegramConfig({}), null);
  assert.throws(
    () => resolveTelegramConfig({ TIMON_MCP_TELEGRAM_BOT_TOKEN: token }),
    (err) => err.message === 'telegram alert config is incomplete' && !String(err.message).includes(token),
  );
  assert.throws(
    () => resolveTelegramConfig({
      TIMON_MCP_TELEGRAM_BOT_TOKEN: token,
      TIMON_MCP_TELEGRAM_CHAT_ID: 'not-a-chat',
    }),
    (err) => err.message === 'telegram alert config is invalid' && !String(err.message).includes(token),
  );
  const dir = mkdtempSync(join(tmpdir(), 'timon-mcp-watch-'));
  try {
    await assert.rejects(
      () => startStandalone({
        port: 0,
        daemonUrl: 'http://127.0.0.1:9',
        tokenFile: join(dir, 'token'),
        dbFile: join(dir, 'state.db'),
        env: { TIMON_MCP_TELEGRAM_BOT_TOKEN: token },
      }),
      (err) => err instanceof Error && err.message === 'telegram alert config is incomplete' && !err.message.includes(token),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the static bearer is one subscriber when no session is sent', async (t) => {
  const stack = await openStack(t);
  writeFileSync(stack.tokenFile, `${stack.token}\n`);
  const created = await call(stack, 'create_task', {
    project: 'alpha',
    title: 'Plugin chore',
    description: 'réponds OK et termine',
  });
  assert.equal(created.body.result.isError, false);
  const taskId = created.body.result.structuredContent.id;
  const listed = await call(stack, 'list_watches', {});
  assert.equal(listed.body.result.structuredContent.watches.some((row) => row.kind === 'task' && row.id === taskId), true);
});

/**
 * @param {string} url
 */
function webhookEnv(url) {
  return {
    TIMON_MCP_PENDING_WEBHOOK_URL: url,
    TIMON_MCP_PENDING_WEBHOOK_SECRET: HOOK_SECRET,
  };
}

/**
 * @param {string} text
 */
function leadOf(text) {
  const split = text.indexOf('\n');
  return split >= 0 ? text.slice(0, split) : text;
}

/**
 * @param {Awaited<ReturnType<typeof openStack>>} stack
 * @param {string} name
 * @param {Record<string, unknown>} args
 * @param {Record<string, string>} [extra]
 */
async function call(stack, name, args, extra = {}) {
  const response = await fetch(`${stack.host.baseUrl}/api/plugins/timon-mcp/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${stack.bearer}`,
      'content-type': 'application/json',
      accept: 'application/json',
      ...extra,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const text = await response.text();
  return { httpStatus: response.status, text, body: JSON.parse(text) };
}

/**
 * @param {Awaited<ReturnType<typeof openStack>>} stack
 * @param {string} method
 * @param {string} path
 * @param {Record<string, unknown>} body
 */
async function daemonSend(stack, method, path, body) {
  const response = await fetch(`${stack.daemon.origin}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${stack.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const json = await response.json();
  assert.equal(response.status === 200 || response.status === 201, true, `${method} ${path} ${response.status}`);
  return json;
}

/**
 * @param {Record<string, string | string[] | undefined>} headers
 * @param {string} name
 */
function header(headers, name) {
  const value = headers[name];
  return typeof value === 'string' ? value : '';
}

/**
 * @param {{ headers: Record<string, string | string[] | undefined>, body: string }} request
 * @param {string} secret
 */
function verifySignature(request, secret) {
  const timestamp = header(request.headers, 'x-timon-timestamp');
  const signature = header(request.headers, 'x-timon-signature');
  assert.match(timestamp, /^[0-9]{10,16}$/);
  const expected = createHmac('sha256', secret).update(`${timestamp}.${request.body}`).digest('hex');
  const presented = signature.startsWith('v1=') ? signature.slice(3) : '';
  const left = Buffer.from(expected);
  const right = Buffer.from(presented);
  assert.equal(left.length, right.length);
  assert.equal(timingSafeEqual(left, right), true);
  const id = header(request.headers, 'webhook-id');
  const seconds = header(request.headers, 'webhook-timestamp');
  const standard = header(request.headers, 'webhook-signature');
  assert.equal(seconds, String(Math.floor(Number(timestamp) / 1000)));
  const key = Buffer.from(secret, 'utf8');
  const standardExpected = createHmac('sha256', key).update(`${id}.${seconds}.${request.body}`).digest('base64');
  const got = standard.startsWith('v1,') ? standard.slice(3) : '';
  assert.equal(timingSafeEqual(Buffer.from(standardExpected), Buffer.from(got)), true);
}

async function startReceiver() {
  /** @type {Array<{ url: string, body: string, headers: import('node:http').IncomingHttpHeaders }>} */
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({
      url: req.url || '',
      body: Buffer.concat(chunks).toString('utf8'),
      headers: req.headers,
    });
    res.writeHead(204);
    res.end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const bound = server.address();
  if (!bound || typeof bound === 'string') throw new Error('receiver failed to bind');
  return {
    url: `http://127.0.0.1:${bound.port}/hooks/watch`,
    requests,
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      });
    },
  };
}
