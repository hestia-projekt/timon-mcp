import assert from 'node:assert/strict';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { sha256Hex } from '../../lib/auth/crypto.js';
import { BEARER_SECRET } from '../../lib/constants.js';
import { deliverWatch, resolveTelegramConfig } from '../../lib/mcp/watch-deliver.js';
import { apply } from '../../lib/index.js';
import { CARD_CAP, DETAIL_CAP, LIST_CAP, PROJECT_CAP, WORKFLOW_READ_FAILURES, createWatchEngine, noteLaunchFromResult, resolveSubscriber } from '../../lib/mcp/watch.js';
import { DIRECT_PASS_CAP } from '../../host/watch.js';
import { AUTOMATION_READ_MAX_BYTES, TASK_LIST_MAX_BYTES } from '../../host/daemon.js';
import { publishedHostTools } from '../../host/mission-tools.js';
import { startStandalone } from '../../host/standalone.js';
import { publishedPluginTools } from '../../lib/mcp/index.js';
import { createFakeCtx } from '../helpers/fake-ctx.js';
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

test('a launch still registers a watch when the follow-up read fails', async (t) => {
  const stack = await openStack(t);
  const read = stack.host.ctx.missions.get.bind(stack.host.ctx.missions);
  stack.host.ctx.missions.get = async () => {
    throw new Error('read failed');
  };
  t.after(() => {
    stack.host.ctx.missions.get = read;
  });
  const asked = await call(stack, 'ask_main', { message: 'réponds OK et termine' });
  assert.equal(asked.body.result.isError, false);
  const missionId = asked.body.result.structuredContent.mission_id;
  assert.equal(typeof missionId, 'string');
  assert.equal(missionId.length > 0, true);
  const listed = await call(stack, 'list_watches', {});
  const watches = listed.body.result.structuredContent.watches;
  assert.equal(watches.some((row) => row.kind === 'mission' && row.id === missionId), true);

  stack.host.ctx.missions.get = read;
  const detail = stack.host.ctx.missions.detail.bind(stack.host.ctx.missions);
  stack.host.ctx.missions.detail = async () => {
    throw new Error('read failed');
  };
  t.after(() => {
    stack.host.ctx.missions.detail = detail;
  });
  const launched = await call(stack, 'launch_mission', { agent: 'alpha.coder', message: 'ship it' });
  assert.equal(launched.body.result.isError, false);
  const second = launched.body.result.structuredContent.mission_id;
  assert.equal(typeof second, 'string');
  assert.equal(second === missionId, false);
  const again = await call(stack, 'list_watches', {});
  assert.equal(again.body.result.structuredContent.watches.some((row) => row.kind === 'mission' && row.id === second), true);

  const bearer = 'daemon-launch-read';
  const opened = await createFakeCtx({ secrets: { [BEARER_SECRET]: bearer } });
  t.after(() => opened.close());
  apply(opened.ctx);
  opened.ctx.missions.get = async () => {
    throw new Error('read failed');
  };
  const daemonAsked = await daemonCall(opened, 'ask_main', { message: 'bonjour' }, bearer);
  assert.equal(daemonAsked.body.result.isError, false);
  const daemonId = daemonAsked.body.result.structuredContent.mission_id;
  const daemonListed = await daemonCall(opened, 'list_watches', {}, bearer);
  assert.equal(daemonListed.body.result.structuredContent.watches.some((row) => row.kind === 'mission' && row.id === daemonId), true);
});

test('a mission that finishes before the watch is recorded still reaches the inbox', async (t) => {
  const bearer = 'daemon-finish-before-watch';
  const opened = await createFakeCtx({ secrets: { [BEARER_SECRET]: bearer } });
  t.after(() => opened.close());
  apply(opened.ctx);
  const realGet = opened.ctx.missions.get.bind(opened.ctx.missions);
  opened.ctx.missions.get = async (id) => {
    const row = await realGet(id);
    if (row && row.status === 'running') {
      row.status = 'completed';
      opened.state.emit('mission_complete', { mission_id: id, status: 'completed' });
    }
    return row;
  };
  const during = await daemonCall(opened, 'ask_main', { message: 'bonjour' }, bearer);
  assert.equal(during.body.result.isError, false);
  const duringId = during.body.result.structuredContent.mission_id;
  assert.equal(during.body.result.updates.events.length, 1);
  assert.equal(during.body.result.updates.events[0].data.id, duringId);
  assert.equal(during.body.result.updates.events[0].data.status, 'completed');
  assert.equal(during.body.result.updates.events[0].spoken, 'la mission suivie est terminée');
  const duringQuiet = await daemonCall(opened, 'get_updates', {}, bearer);
  assert.deepEqual(duringQuiet.body.result.structuredContent.events, []);

  opened.ctx.missions.get = realGet;
  const realSpawn = opened.ctx.missions.spawn.bind(opened.ctx.missions);
  opened.ctx.missions.spawn = async (input) => {
    const id = await realSpawn(input);
    const row = opened.state.missions.get(id);
    row.status = 'completed';
    opened.state.emit('mission_complete', { mission_id: id, status: 'completed' });
    return id;
  };
  const already = await daemonCall(opened, 'ask_main', { message: 'encore' }, bearer);
  assert.equal(already.body.result.isError, false);
  const alreadyId = already.body.result.structuredContent.mission_id;
  assert.equal(alreadyId === duringId, false);
  assert.equal(already.body.result.updates.events.length, 1);
  assert.equal(already.body.result.updates.events[0].data.id, alreadyId);
  assert.equal(already.body.result.updates.events[0].spoken, 'la mission suivie est terminée');
  const again = await daemonCall(opened, 'get_updates', {}, bearer);
  assert.deepEqual(again.body.result.structuredContent.events, []);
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

test('since_cursor keeps a skipped unread event delivered', async (t) => {
  const stack = await openStack(t);
  const older = await call(stack, 'add_task', {
    project: 'alpha',
    title: 'Skip the older one',
    agent: 'alpha.coder',
    type: 'chore',
  });
  const newer = await call(stack, 'add_task', {
    project: 'alpha',
    title: 'Keep the newer one',
    agent: 'alpha.coder',
    type: 'chore',
  });
  const olderId = older.body.result.structuredContent.id;
  const newerId = newer.body.result.structuredContent.id;
  await daemonSend(stack, 'PUT', `/api/tasks/${olderId}`, { status: 'DONE' });
  await daemonSend(stack, 'PUT', `/api/tasks/${newerId}`, { status: 'BLOCKED', blocked_reason: 'eyes' });
  await stack.host.pollWatch();

  const pending = stack.host.ctx.sql.prepare(
    'SELECT seq, subscriber, spoken, payload FROM mcp_watch_events WHERE delivered_at IS NULL ORDER BY seq ASC',
  ).all();
  assert.equal(pending.length, 2);
  const ids = pending.map((row) => JSON.parse(row.payload).id).sort();
  assert.deepEqual(ids, [olderId, newerId].sort());
  const subscriber = pending[0].subscriber;
  assert.equal(pending[1].subscriber, subscriber);
  const floor = Number(pending[0].seq);
  const keptRow = JSON.parse(pending[1].payload);

  const partial = await call(stack, 'get_updates', { since_cursor: floor });
  const kept = partial.body.result.structuredContent.events;
  assert.equal(kept.length, 1);
  assert.equal(kept[0].spoken, pending[1].spoken);
  assert.equal(kept[0].data.id, keptRow.id);
  assert.equal(kept[0].seq, Number(pending[1].seq));
  assert.ok(partial.body.result.structuredContent.cursor >= kept[0].seq);

  const skippedRow = stack.host.ctx.sql.prepare(
    'SELECT delivered_at FROM mcp_watch_events WHERE seq = ?',
  ).get(floor);
  assert.notEqual(skippedRow.delivered_at, null);
  const quiet = await call(stack, 'list_watches', {});
  assert.equal(quiet.body.result.content[0].text.startsWith('Entre-temps :'), false);
  assert.equal(quiet.body.result.structuredContent.updates, undefined);

  const ahead = await call(stack, 'add_task', {
    project: 'alpha',
    title: 'Ahead of the cursor',
    agent: 'alpha.coder',
    type: 'chore',
  });
  const aheadId = ahead.body.result.structuredContent.id;
  await daemonSend(stack, 'PUT', `/api/tasks/${aheadId}`, { status: 'FAILED' });
  await stack.host.pollWatch();
  const unread = stack.host.ctx.sql.prepare(
    'SELECT seq FROM mcp_watch_events WHERE subscriber = ? AND delivered_at IS NULL',
  ).all(subscriber);
  assert.equal(unread.length, 1);
  const past = Number(unread[0].seq) + 10;
  const jumped = await call(stack, 'get_updates', { since_cursor: past });
  assert.deepEqual(jumped.body.result.structuredContent.events, []);
  assert.equal(jumped.body.result.structuredContent.cursor, past);
  const stored = stack.host.ctx.sql.prepare(
    'SELECT cursor FROM mcp_watch_cursor WHERE subscriber = ?',
  ).get(subscriber);
  assert.equal(Number(stored.cursor), past);
  const replay = await call(stack, 'list_watches', {});
  assert.equal(replay.body.result.content[0].text.startsWith('Entre-temps :'), false);
  assert.equal(replay.body.result.structuredContent.updates, undefined);
  const drained = await call(stack, 'get_updates', {});
  assert.deepEqual(drained.body.result.structuredContent.events, []);

  const after = await call(stack, 'add_task', {
    project: 'alpha',
    title: 'After the skip',
    agent: 'alpha.coder',
    type: 'chore',
  });
  const afterId = after.body.result.structuredContent.id;
  await daemonSend(stack, 'PUT', `/api/tasks/${afterId}`, { status: 'DONE' });
  await stack.host.pollWatch();
  const followed = await call(stack, 'list_watches', {});
  const lead = leadOf(followed.body.result.content[0].text);
  assert.match(lead, /^Entre-temps : la tâche After the skip est terminée\.$/);
  assert.equal(lead.includes('Ahead of the cursor'), false);
  assert.equal(lead.includes('Skip the older one'), false);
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

test('forty slow direct reads stay inside the pass budget and finish next pass', async (t) => {
  const stack = await openStack(t);
  /** @type {string[]} */
  const ids = [];
  for (let i = 0; i < 40; i += 1) {
    const created = await daemonSend(stack, 'POST', '/api/tasks', {
      title: `Held ${i}`,
      project: 'alpha',
      agent_name: 'alpha.coder',
      type: 'chore',
    });
    ids.push(created.task.id);
    const watched = await call(stack, 'watch', { task_id: created.task.id });
    assert.equal(watched.body.result.isError, false);
  }

  const budget = 1200;
  const wave = 200;
  let now = 0;
  /** @type {{ id: string, resolve: (row: unknown) => void }[]} */
  const pendingReads = [];
  /** @type {{ resolve: () => void }[]} */
  const sleeps = [];
  let open = 0;
  let maxOpen = 0;
  const realRead = stack.host.ctx.kanban.read.bind(stack.host.ctx.kanban);
  stack.host.ctx.watchDirectBudgetMs = budget;
  stack.host.ctx.watchDirectNow = () => now;
  stack.host.ctx.watchDirectSleep = () => new Promise((resolve) => {
    sleeps.push({ resolve });
  });
  stack.host.ctx.kanban.read = (id) => {
    open += 1;
    if (open > maxOpen) maxOpen = open;
    return new Promise((resolve) => {
      pendingReads.push({ id, resolve });
    }).then((row) => {
      open -= 1;
      return row;
    });
  };

  const seenTargets = () => stack.host.ctx.sql.prepare(
    "SELECT target FROM mcp_watch_seen WHERE target_kind = 'task'",
  ).all().map((row) => row.target);

  const settle = () => new Promise((resolve) => { setImmediate(resolve); });

  async function takeWave() {
    for (let i = 0; i < 20 && pendingReads.length < 4; i += 1) await settle();
    assert.equal(pendingReads.length, 4);
    const batch = pendingReads.splice(0, 4);
    /** @type {unknown[]} */
    const rows = [];
    for (const item of batch) rows.push(await realRead(item.id));
    return { batch, rows };
  }

  function finishWave(batch, rows) {
    now += wave;
    for (let i = 0; i < batch.length; i += 1) batch[i].resolve(rows[i]);
  }

  const poll1 = stack.host.pollWatch();
  for (let i = 0; i < 4; i += 1) {
    const taken = await takeWave();
    finishWave(taken.batch, taken.rows);
    await settle();
  }
  const hung = await takeWave();
  now = budget;
  assert.ok(sleeps.length > 0);
  sleeps[sleeps.length - 1].resolve();
  const outcome = await Promise.race([
    poll1.then(() => 'done'),
    new Promise((resolve) => { setTimeout(() => resolve('blocked'), 1000); }),
  ]);
  assert.equal(outcome, 'done');
  await poll1;
  const beforeLate = new Set(seenTargets());
  assert.equal(beforeLate.size, 16);
  for (let i = 0; i < hung.batch.length; i += 1) hung.batch[i].resolve(hung.rows[i]);
  await settle();
  const first = new Set(seenTargets());
  assert.equal(first.size, 16);
  for (const item of hung.batch) assert.equal(first.has(item.id), false);
  assert.equal(maxOpen, 4);

  const quiet = await call(stack, 'get_updates', {});
  assert.deepEqual(quiet.body.result.structuredContent.events, []);

  now = 0;
  sleeps.length = 0;
  const poll2 = stack.host.pollWatch();
  for (let i = 0; i < 6; i += 1) {
    const taken = await takeWave();
    finishWave(taken.batch, taken.rows);
    await settle();
  }
  const outcome2 = await Promise.race([
    poll2.then(() => 'done'),
    new Promise((resolve) => { setTimeout(() => resolve('blocked'), 1000); }),
  ]);
  assert.equal(outcome2, 'done');
  await poll2;
  const second = seenTargets();
  assert.equal(new Set(second).size, 40);
  for (const id of ids) assert.equal(second.includes(id), true);
  for (const item of hung.batch) assert.equal(second.includes(item.id), true);
  const stillQuiet = await call(stack, 'get_updates', {});
  assert.deepEqual(stillQuiet.body.result.structuredContent.events, []);

  delete stack.host.ctx.watchDirectBudgetMs;
  delete stack.host.ctx.watchDirectNow;
  delete stack.host.ctx.watchDirectSleep;
  stack.host.ctx.kanban.read = realRead;
  for (const id of ids) {
    await daemonSend(stack, 'PUT', `/api/tasks/${id}`, { status: 'DONE' });
  }
  await stack.host.pollWatch();
  const updates = await call(stack, 'get_updates', {});
  const events = updates.body.result.structuredContent.events;
  const eventIds = events.map((event) => event.data.id);
  assert.equal(eventIds.length, 40);
  assert.equal(new Set(eventIds).size, 40);
  for (const id of ids) assert.equal(eventIds.includes(id), true);
  assert.equal(events.every((event) => event.data.status === 'DONE'), true);

  await stack.host.pollWatch();
  const again = await call(stack, 'get_updates', {});
  assert.deepEqual(again.body.result.structuredContent.events, []);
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

test('a slow webhook does not block the next poll', async (t) => {
  const receiver = await startHoldingReceiver();
  t.after(() => {
    receiver.release();
    return receiver.close();
  });
  const stack = await openStack(t, {
    sleep: async () => {},
    env: webhookEnv(receiver.url),
  });
  const sub = await staticSubscriber(stack, 'hold');
  putTask(stack, 'holda00001', 'alpha', 'PENDING', { title: 'First' });
  putTask(stack, 'holdb00001', 'alpha', 'PENDING', { title: 'Second' });
  stack.host.ctx.watchEngine.note(sub, {
    kind: 'project',
    target: 'alpha',
    label: '',
    project: null,
  }, { on: ['done'], channel: 'webhook' });
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 0);
  assert.equal(drain(stack, sub).length, 0);

  stack.daemon.tasks.get('holda00001').status = 'DONE';
  const first = stack.host.pollWatch();
  await receiver.untilRequested();
  stack.daemon.tasks.get('holdb00001').status = 'DONE';
  const second = await Promise.race([
    stack.host.pollWatch().then(() => 'done'),
    new Promise((resolve) => { setTimeout(() => resolve('blocked'), 1000); }),
  ]);
  assert.equal(second, 'done');
  const ids = drain(stack, sub).map((event) => event.data.id);
  assert.deepEqual(ids, ['holda00001', 'holdb00001']);

  const stillHeld = await Promise.race([
    first.then(() => 'done'),
    new Promise((resolve) => { setTimeout(() => resolve('held'), 50); }),
  ]);
  assert.equal(stillHeld, 'held');
  receiver.release();
  await first;
  assert.equal(receiver.requests.length, 2);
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

test('a second block is a new event, and a restart does not repeat it', async (t) => {
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const stack = await openStack(t, {
    sleep: async () => {},
    env: webhookEnv(receiver.url),
  });
  const created = await call(stack, 'add_task', {
    project: 'alpha',
    title: 'Hold twice',
    agent: 'alpha.coder',
    type: 'chore',
    alert: { on: ['blocked'], channel: 'webhook' },
  });
  const taskId = created.body.result.structuredContent.id;
  await daemonSend(stack, 'PUT', `/api/tasks/${taskId}`, { status: 'BLOCKED', blocked_reason: 'first' });
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 1);
  assert.equal(header(receiver.requests[0].headers, 'webhook-id'), `task_blocked_${taskId}_1`);
  const delivered = await call(stack, 'get_updates', {});
  assert.equal(delivered.body.result.structuredContent.events.length, 1);

  const first = await reopen(t, stack, { env: webhookEnv(receiver.url) });
  await first.pollWatch();
  assert.equal(receiver.requests.length, 1);
  const quiet = await call(hostOf(stack, first), 'get_updates', {});
  assert.deepEqual(quiet.body.result.structuredContent.events, []);

  await daemonSend(stack, 'PUT', `/api/tasks/${taskId}`, { status: 'IN_PROGRESS' });
  await first.pollWatch();
  assert.equal(receiver.requests.length, 1);
  await daemonSend(stack, 'PUT', `/api/tasks/${taskId}`, { status: 'BLOCKED', blocked_reason: 'second' });
  await first.pollWatch();
  assert.equal(receiver.requests.length, 2);
  assert.equal(header(receiver.requests[1].headers, 'webhook-id'), `task_blocked_${taskId}_2`);
  const second = await call(hostOf(stack, first), 'get_updates', {});
  assert.equal(second.body.result.structuredContent.events.length, 1);
  assert.equal(second.body.result.structuredContent.events[0].data.summary, 'second');

  await first.close();
  const again = await reopen(t, stack, { env: webhookEnv(receiver.url) });
  await again.pollWatch();
  assert.equal(receiver.requests.length, 2);
  const after = await call(hostOf(stack, again), 'get_updates', {});
  assert.deepEqual(after.body.result.structuredContent.events, []);
  const watches = await call(hostOf(stack, again), 'list_watches', {});
  assert.equal(watches.body.result.structuredContent.watches.some((row) => row.id === taskId), true);
});

test('a resumed mission completion is a second event', async (t) => {
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const stack = await openStack(t, {
    sleep: async () => {},
    env: webhookEnv(receiver.url),
  });
  const watched = await call(stack, 'watch', {
    mission_id: 'ephmission01',
    alert: { on: ['done'], channel: 'webhook' },
  });
  assert.equal(watched.body.result.isError, false);
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 0);

  stack.daemon.missions.get('ephmission01').status = 'completed';
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 1);
  assert.equal(header(receiver.requests[0].headers, 'webhook-id'), 'mission_completed_ephmission01_1');
  assert.equal(JSON.parse(receiver.requests[0].body).watch.summary, null);

  stack.daemon.missions.get('ephmission01').status = 'running';
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 1);
  stack.daemon.missions.get('ephmission01').status = 'completed';
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 2);
  assert.equal(header(receiver.requests[1].headers, 'webhook-id'), 'mission_completed_ephmission01_2');
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 2);
  const watches = await call(stack, 'list_watches', {});
  assert.equal(watches.body.result.structuredContent.watches.some((row) => row.kind === 'mission' && row.id === 'ephmission01'), true);
});

test('a project alert does not replay tasks that were already done', async (t) => {
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const stack = await openStack(t, {
    sleep: async () => {},
    env: webhookEnv(receiver.url),
  });
  seedTasks(stack, 'alpha', 120, 'DONE');
  const set = await call(stack, 'set_alert', {
    project: 'alpha',
    on: ['done'],
    channel: 'webhook',
  });
  assert.equal(set.body.result.isError, false);
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 0);
  const inbox = await call(stack, 'get_updates', {});
  assert.deepEqual(inbox.body.result.structuredContent.events, []);

  const created = await daemonSend(stack, 'POST', '/api/tasks', {
    title: 'After the alert',
    project: 'alpha',
    agent_name: 'alpha.coder',
    type: 'chore',
  });
  const taskId = created.task.id;
  await daemonSend(stack, 'PUT', `/api/tasks/${taskId}`, { status: 'DONE' });
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 1);
  assert.equal(JSON.parse(receiver.requests[0].body).watch.id, taskId);
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 1);
});

test('a project alert sees a new task past a long board of another project', async (t) => {
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const stack = await openStack(t, {
    sleep: async () => {},
    env: webhookEnv(receiver.url),
  });
  seedTasks(stack, 'beta', 120, 'PENDING');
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
  await daemonSend(stack, 'PUT', `/api/tasks/${taskId}`, { status: 'DONE' });
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 1);
  const body = JSON.parse(receiver.requests[0].body);
  assert.equal(body.event, 'task_done');
  assert.equal(body.watch.id, taskId);
  assert.equal(body.watch.project, 'alpha');
  assert.equal(receiver.requests[0].body.includes(SECRET_DESCRIPTION), false);
});

test('a workspace alert sees a new task past 150 tasks already done', async (t) => {
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const stack = await openStack(t, {
    sleep: async () => {},
    env: webhookEnv(receiver.url),
  });
  seedTasks(stack, 'alpha', 150, 'DONE');
  const set = await call(stack, 'set_alert', {
    workspace: 'desk',
    on: ['done'],
    channel: 'webhook',
  });
  assert.equal(set.body.result.isError, false);
  await stack.host.pollWatch();
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 0);
  const quiet = await call(stack, 'get_updates', {});
  assert.deepEqual(quiet.body.result.structuredContent.events, []);
  const seen = stack.host.ctx.sql.prepare(`
    SELECT DISTINCT s.project AS project
    FROM mcp_watch_seen s
    JOIN mcp_watches w ON w.id = s.watch_id
    WHERE w.kind = 'workspace' AND s.target_kind = 'task' AND s.status = 'DONE'
  `).all();
  assert.deepEqual(seen.map((row) => row.project), ['alpha']);

  const created = await daemonSend(stack, 'POST', '/api/tasks', {
    title: 'Outside MCP',
    project: 'alpha',
    agent_name: 'alpha.coder',
    type: 'chore',
  });
  const taskId = created.task.id;
  await daemonSend(stack, 'PUT', `/api/tasks/${taskId}`, { status: 'DONE' });
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 1);
  const body = JSON.parse(receiver.requests[0].body);
  assert.equal(body.event, 'task_done');
  assert.equal(body.watch.id, taskId);
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 1);
});

test('a project alert sees a new done task past 120 pending tasks', async (t) => {
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const stack = await openStack(t, {
    sleep: async () => {},
    env: webhookEnv(receiver.url),
  });
  seedTasks(stack, 'alpha', 120, 'PENDING');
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
    project: 'alpha',
    agent_name: 'alpha.coder',
    type: 'chore',
  });
  const taskId = created.task.id;
  await daemonSend(stack, 'PUT', `/api/tasks/${taskId}`, { status: 'DONE' });
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 1);
  const body = JSON.parse(receiver.requests[0].body);
  assert.equal(body.event, 'task_done');
  assert.equal(body.watch.id, taskId);
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 1);
});

test('a task that leaves DONE is seen when it is done again', async (t) => {
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const stack = await openStack(t, {
    sleep: async () => {},
    env: webhookEnv(receiver.url),
  });
  seedTasks(stack, 'alpha', 5, 'DONE');
  const set = await call(stack, 'set_alert', {
    project: 'alpha',
    on: ['done'],
    channel: 'webhook',
  });
  assert.equal(set.body.result.isError, false);
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 0);

  const created = await daemonSend(stack, 'POST', '/api/tasks', {
    title: 'Reopened',
    project: 'alpha',
    agent_name: 'alpha.coder',
    type: 'chore',
  });
  const taskId = created.task.id;
  await daemonSend(stack, 'PUT', `/api/tasks/${taskId}`, { status: 'DONE' });
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 1);
  await daemonSend(stack, 'PUT', `/api/tasks/${taskId}`, { status: 'PENDING' });
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 1);
  await daemonSend(stack, 'PUT', `/api/tasks/${taskId}`, { status: 'DONE' });
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 2);
  assert.equal(JSON.parse(receiver.requests[1].body).event, 'task_done');
  assert.equal(JSON.parse(receiver.requests[1].body).watch.id, taskId);
  assert.equal(header(receiver.requests[1].headers, 'webhook-id'), `task_done_${taskId}_2`);
});

test('a second project alert does not replay history when the first unwatches', async (t) => {
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const stack = await openStack(t, {
    sleep: async () => {},
    env: webhookEnv(receiver.url),
  });
  seedTasks(stack, 'alpha', 5, 'DONE');
  const alice = { 'mcp-session-id': 'alice' };
  const bob = { 'mcp-session-id': 'bob' };
  const first = await call(stack, 'set_alert', {
    project: 'alpha',
    on: ['done'],
    channel: 'webhook',
  }, alice);
  assert.equal(first.body.result.isError, false);
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 0);
  const aliceInbox = await call(stack, 'get_updates', {}, alice);
  assert.deepEqual(aliceInbox.body.result.structuredContent.events, []);

  const second = await call(stack, 'set_alert', {
    project: 'alpha',
    on: ['done'],
    channel: 'webhook',
  }, bob);
  assert.equal(second.body.result.isError, false);
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 0);
  const bobInbox = await call(stack, 'get_updates', {}, bob);
  assert.deepEqual(bobInbox.body.result.structuredContent.events, []);

  const removed = await call(stack, 'unwatch', { project: 'alpha' }, alice);
  assert.equal(removed.body.result.structuredContent.removed, true);
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 0);
  const after = await call(stack, 'get_updates', {}, bob);
  assert.deepEqual(after.body.result.structuredContent.events, []);
  const left = await call(stack, 'list_watches', {}, bob);
  assert.equal(left.body.result.structuredContent.watches.some((row) => row.kind === 'project' && row.id === 'alpha'), true);
});

test('a project alert does not announce a pull request that was already open', async (t) => {
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const stack = await openStack(t, {
    sleep: async () => {},
    env: webhookEnv(receiver.url),
  });
  const created = await daemonSend(stack, 'POST', '/api/tasks', {
    title: 'Already reviewed',
    project: 'alpha',
    agent_name: 'alpha.coder',
    type: 'chore',
  });
  const taskId = created.task.id;
  await daemonSend(stack, 'PUT', `/api/tasks/${taskId}`, {
    status: 'BLOCKED',
    blocked_reason: 'hold',
    done_comment: `see ${PR_URL}`,
  });
  const set = await call(stack, 'set_alert', {
    project: 'alpha',
    on: ['pr_ready'],
    channel: 'webhook',
  });
  assert.equal(set.body.result.isError, false);
  await stack.host.pollWatch();
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 0);
  const quiet = await call(stack, 'get_updates', {});
  assert.deepEqual(quiet.body.result.structuredContent.events, []);

  stack.daemon.tasks.get(taskId).done_comment = 'see https://github.com/hestia-projekt/timon-mcp/pull/11';
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 1);
  const body = JSON.parse(receiver.requests[0].body);
  assert.equal(body.event, 'pr_ready');
  assert.equal(body.watch.id, taskId);
  const inbox = await call(stack, 'get_updates', {});
  assert.equal(inbox.body.result.structuredContent.events.length, 1);
  assert.equal(inbox.body.result.structuredContent.events[0].spoken, 'PR prête à relire.');
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 1);
});

test('a pass reads the task board once and each watched project once', async (t) => {
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const stack = await openStack(t, {
    sleep: async () => {},
    env: webhookEnv(receiver.url),
  });
  const alpha = await call(stack, 'set_alert', { project: 'alpha', on: ['done'], channel: 'webhook' });
  const beta = await call(stack, 'set_alert', { project: 'beta', on: ['done'], channel: 'webhook' });
  assert.equal(alpha.body.result.isError, false);
  assert.equal(beta.body.result.isError, false);
  const reads = (path) => stack.daemon.requests.filter((row) => row.method === 'GET' && row.path === path).length;
  const missionQueries = () => stack.daemon.requests
    .filter((row) => row.method === 'GET' && row.path === '/api/missions')
    .map((row) => row.search);
  const tasksBefore = reads('/api/tasks');
  const missionsBefore = missionQueries();
  await stack.host.pollWatch();
  assert.equal(reads('/api/tasks') - tasksBefore, 1);
  assert.deepEqual(missionQueries().slice(missionsBefore.length).sort(), [
    '?project=alpha&limit=100',
    '?project=beta&limit=100',
  ]);
  await stack.host.pollWatch();
  assert.equal(reads('/api/tasks') - tasksBefore, 2);
  assert.deepEqual(missionQueries().slice(missionsBefore.length).sort(), [
    '?project=alpha&limit=100',
    '?project=alpha&limit=100',
    '?project=beta&limit=100',
    '?project=beta&limit=100',
  ]);
});

test('a task board that is too large is logged and does not record the watch', async (t) => {
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const stack = await openStack(t, {
    sleep: async () => {},
    env: webhookEnv(receiver.url),
  });
  seedTasks(stack, 'alpha', 1, 'DONE');
  const set = await call(stack, 'set_alert', {
    project: 'alpha',
    on: ['done'],
    channel: 'webhook',
  });
  assert.equal(set.body.result.isError, false);
  stack.daemon.setTaskList({
    tasks: [{ id: 'huge', description: 'x'.repeat(TASK_LIST_MAX_BYTES) }],
  });
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 0);
  assert.ok(stack.logs.some((row) => row.message === 'watch board too_large'));
  assert.equal(JSON.stringify(stack.logs).includes('xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'), false);
  stack.daemon.setTaskList(null);
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 0);

  const created = await daemonSend(stack, 'POST', '/api/tasks', {
    title: 'After the ceiling',
    project: 'alpha',
    agent_name: 'alpha.coder',
    type: 'chore',
  });
  await daemonSend(stack, 'PUT', `/api/tasks/${created.task.id}`, { status: 'DONE' });
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 1);
  assert.equal(JSON.parse(receiver.requests[0].body).watch.id, created.task.id);
});

test('a direct watch of an unchanged terminal target is removed after 7 days', async (t) => {
  const week = 7 * 24 * 60 * 60 * 1000;
  let now = 1_700_000_000_000;
  const stack = await openStack(t, { now: () => now });
  const mission = await call(stack, 'watch', { mission_id: 'ephmission01' });
  assert.equal(mission.body.result.isError, false);
  stack.daemon.missions.get('ephmission01').status = 'completed';
  const blocked = await call(stack, 'add_task', {
    project: 'alpha',
    title: 'Held',
    agent: 'alpha.coder',
    type: 'chore',
  });
  const blockedId = blocked.body.result.structuredContent.id;
  const pending = await call(stack, 'add_task', {
    project: 'alpha',
    title: 'Still open',
    agent: 'alpha.coder',
    type: 'chore',
  });
  const pendingId = pending.body.result.structuredContent.id;
  await daemonSend(stack, 'PUT', `/api/tasks/${blockedId}`, { status: 'BLOCKED', blocked_reason: 'wait' });
  await stack.host.pollWatch();
  const ids = async () => {
    const listed = await call(stack, 'list_watches', {});
    return listed.body.result.structuredContent.watches.map((row) => row.id);
  };
  assert.ok((await ids()).includes('ephmission01'));
  assert.ok((await ids()).includes(blockedId));
  assert.ok((await ids()).includes(pendingId));

  now += week - 1;
  await stack.host.pollWatch();
  assert.ok((await ids()).includes('ephmission01'));
  assert.ok((await ids()).includes(blockedId));

  now += 1;
  await stack.host.pollWatch();
  const left = await ids();
  assert.equal(left.includes('ephmission01'), false);
  assert.equal(left.includes(blockedId), false);
  assert.ok(left.includes(pendingId));
  const seen = stack.host.ctx.sql.prepare(
    'SELECT COUNT(*) AS n FROM mcp_watch_seen WHERE target IN (?, ?)',
  ).get('ephmission01', blockedId);
  assert.equal(Number(seen.n), 0);
});

test('a finished direct watch is not read again', async (t) => {
  const stack = await openStack(t);
  const created = await call(stack, 'add_task', {
    project: 'alpha',
    title: 'Ship once',
    agent: 'alpha.coder',
    type: 'chore',
  });
  const taskId = created.body.result.structuredContent.id;
  const keeper = await call(stack, 'add_task', {
    project: 'alpha',
    title: 'Still open',
    agent: 'alpha.coder',
    type: 'chore',
  });
  assert.equal(keeper.body.result.isError, false);
  await daemonSend(stack, 'PUT', `/api/tasks/${taskId}`, { status: 'DONE' });
  await stack.host.pollWatch();
  const updates = await call(stack, 'get_updates', {});
  assert.equal(updates.body.result.structuredContent.events.length, 1);
  assert.equal(updates.body.result.structuredContent.events[0].data.id, taskId);
  const listed = await call(stack, 'list_watches', {});
  const watches = listed.body.result.structuredContent.watches;
  assert.equal(watches.some((row) => row.id === taskId), false);
  assert.equal(watches.some((row) => row.id === keeper.body.result.structuredContent.id), true);

  const reads = () => stack.daemon.requests.filter((row) => row.method === 'GET' && row.path === `/api/tasks/${taskId}`).length;
  const before = reads();
  await stack.host.pollWatch();
  assert.equal(reads(), before);
});

test('an alert on a channel that is not configured is refused before the launch', async (t) => {
  const stack = await openStack(t);
  const before = stack.daemon.requests.filter((row) => row.method === 'POST' && row.path === '/api/tasks').length;
  const launched = await call(stack, 'add_task', {
    project: 'alpha',
    title: 'No bot',
    agent: 'alpha.coder',
    type: 'chore',
    alert: true,
  });
  assert.equal(launched.body.error.code, -32602);
  assert.equal(launched.body.error.message, 'channel is not configured');
  const after = stack.daemon.requests.filter((row) => row.method === 'POST' && row.path === '/api/tasks').length;
  assert.equal(after, before);

  const hooked = await call(stack, 'set_alert', {
    project: 'alpha',
    on: ['done'],
    channel: 'webhook',
  });
  assert.equal(hooked.body.error.code, -32602);
  assert.equal(hooked.body.error.message, 'channel is not configured');
  const watched = await call(stack, 'watch', {
    task_id: 'ephtask0001',
    alert: { on: ['done'], channel: 'telegram' },
  });
  assert.equal(watched.body.error.message, 'channel is not configured');
  const listed = await call(stack, 'list_watches', {});
  assert.deepEqual(listed.body.result.structuredContent.watches, []);
});

test('tools/list shows the alert shape', async (t) => {
  const stack = await openStack(t);
  const listed = await listTools(stack);
  const tools = new Map(listed.body.result.tools.map((tool) => [tool.name, tool]));
  for (const name of ['add_task', 'create_task', 'ask_main', 'watch']) {
    const alert = tools.get(name).inputSchema.properties.alert;
    assert.equal(alert.oneOf[0].const, true);
    assert.deepEqual(alert.oneOf[1].properties.on.items.enum, ['done', 'blocked', 'failed', 'question', 'pr_ready']);
    assert.equal(alert.oneOf[1].additionalProperties, false);
    assert.ok(alert.oneOf[1].properties.channel.enum.includes('telegram'));
    assert.ok(alert.oneOf[1].properties.channel.enum.includes('webhook'));
  }
  const set = tools.get('set_alert').inputSchema.properties;
  assert.deepEqual(set.on.items.enum, ['done', 'blocked', 'failed', 'question', 'pr_ready']);
  assert.ok(set.channel.enum.includes('telegram'));
  assert.ok(set.channel.enum.includes('webhook'));
  assert.ok(set.channel.enum.includes('email'));
  assert.ok(set.channel.enum.includes('ntfy'));
});

test('the same session id does not join two authenticated callers', async (t) => {
  const stack = await openStack(t);
  const subjectA = 'a'.repeat(64);
  const subjectB = 'b'.repeat(64);
  const tokenA = 'oauth-token-a-value';
  const tokenB = 'oauth-token-b-value';
  const insert = stack.host.ctx.sql.prepare(`
    INSERT INTO oauth_tokens (token_hash, kind, client_id, resource, subject, family_id, expires_at, revoked_at, created_at)
    VALUES (?, 'access', 'client', 'https://example.test', ?, 'family', ?, NULL, ?)
  `);
  const now = Date.now();
  insert.run(sha256Hex(tokenA), subjectA, now + 60_000, now);
  insert.run(sha256Hex(tokenB), subjectB, now + 60_000, now);
  const subA = await resolveSubscriber(bearerReq(tokenA, 'shared'), stack.host.ctx);
  const subB = await resolveSubscriber(bearerReq(tokenB, 'shared'), stack.host.ctx);
  assert.equal(subA, `session:oauth:${subjectA}:shared`);
  assert.equal(subB, `session:oauth:${subjectB}:shared`);
  assert.notEqual(subA, subB);
  assert.equal(await resolveSubscriber({ headers: { 'mcp-session-id': 'shared' } }, stack.host.ctx), null);
  const staticSub = await resolveSubscriber(bearerReq(stack.bearer, 'alice'), stack.host.ctx);
  assert.equal(staticSub, 'session:token:static:alice');
  assert.equal(staticSub.includes(stack.bearer), false);

  const created = await daemonSend(stack, 'POST', '/api/tasks', {
    title: 'Shared header',
    project: 'alpha',
    agent_name: 'alpha.coder',
    type: 'chore',
  });
  const taskId = created.task.id;
  stack.host.ctx.watchEngine.note(subA, { kind: 'task', target: taskId, label: 'A', project: 'alpha' }, null);
  stack.host.ctx.watchEngine.note(subB, { kind: 'task', target: taskId, label: 'B', project: 'alpha' }, null);
  await daemonSend(stack, 'PUT', `/api/tasks/${taskId}`, { status: 'DONE' });
  await stack.host.pollWatch();
  const gotA = stack.host.ctx.watchEngine.take(subA, {});
  const gotB = stack.host.ctx.watchEngine.take(subB, {});
  assert.equal(gotA.events.length, 1);
  assert.equal(gotB.events.length, 1);
  assert.equal(gotA.events[0].data.id, taskId);
  assert.equal(gotB.events[0].data.id, taskId);
});

test('telegram sends the spoken sentence, retries once, and does not log the token', async (t) => {
  const token = '1234567890:AAHtelegramToken';
  const warnings = [];
  const limited = [];
  await deliverWatch({
    watchTelegram: { token, chatId: '4242' },
    watchFetch: async (_url, init) => {
      limited.push(init.body);
      return { status: 200 };
    },
    watchSleep: async () => {},
    log: { warn(message) { warnings.push(message); } },
  }, {
    event: 'task_done',
    id: 'task-1',
    spoken: 'z'.repeat(600),
    channels: ['telegram'],
    occurrence: 1,
    document: { event: 'task_done', watch: { summary: SECRET_DESCRIPTION } },
  });
  const sent = JSON.parse(limited[0]);
  assert.equal(sent.chat_id, '4242');
  assert.equal(sent.text.length, 500);
  assert.equal(Object.keys(sent).length, 2);
  assert.equal(limited[0].includes(token), false);
  assert.equal(limited[0].includes(SECRET_DESCRIPTION), false);

  const refused = [];
  await deliverWatch({
    watchTelegram: { token, chatId: '4242' },
    watchFetch: async () => {
      refused.push(1);
      return { status: 400 };
    },
    watchSleep: async () => {},
    log: { warn(message) { warnings.push(message); } },
  }, {
    event: 'task_done',
    id: 'task-1',
    spoken: `down ${token}`,
    channels: ['telegram'],
    document: { event: 'task_done', watch: {} },
  });
  assert.equal(refused.length, 1);
  assert.deepEqual(warnings, ['watch telegram failed']);
  assert.equal(warnings.some((line) => line.includes(token)), false);

  /** @type {string[]} */
  const bodies = [];
  let fails = 1;
  const stack = await openStack(t, {
    sleep: async () => {},
    fetch: async (_url, init) => {
      bodies.push(init.body);
      if (fails > 0) {
        fails -= 1;
        throw new Error('transient');
      }
      return { status: 200 };
    },
    env: {
      TIMON_MCP_TELEGRAM_BOT_TOKEN: token,
      TIMON_MCP_TELEGRAM_CHAT_ID: '4242',
    },
  });
  const created = await call(stack, 'add_task', {
    project: 'alpha',
    title: 'Ping the bot',
    description: SECRET_DESCRIPTION,
    agent: 'alpha.coder',
    type: 'chore',
    alert: true,
  });
  assert.equal(created.body.result.isError, false);
  const taskId = created.body.result.structuredContent.id;
  await daemonSend(stack, 'PUT', `/api/tasks/${taskId}`, { status: 'DONE' });
  await stack.host.pollWatch();
  assert.equal(bodies.length, 2);
  const payload = JSON.parse(bodies[1]);
  assert.equal(payload.chat_id, '4242');
  assert.equal(payload.text, 'la tâche Ping the bot est terminée');
  assert.equal(bodies.some((body) => body.includes(token) || body.includes(SECRET_DESCRIPTION)), false);
  assert.equal(JSON.stringify(stack.logs).includes(token), false);
  assert.equal(JSON.stringify(stack.journal).includes(token), false);

  const again = await reopen(t, stack, {
    fetch: async () => {
      bodies.push('restart');
      return { status: 200 };
    },
    env: {
      TIMON_MCP_TELEGRAM_BOT_TOKEN: token,
      TIMON_MCP_TELEGRAM_CHAT_ID: '4242',
    },
  });
  await again.pollWatch();
  assert.equal(bodies.some((body) => body === 'restart'), false);
});

test('a project past the page cap is baselined and a later completion emits once', async (t) => {
  const stack = await openStack(t);
  const sub = await staticSubscriber(stack, 'proj');
  const cap = PROJECT_CAP;
  const last = cap;
  for (let i = 0; i <= cap; i += 1) {
    const slug = `p${String(i).padStart(2, '0')}`;
    seedTasks(stack, slug, 1, 'DONE');
    stack.host.ctx.watchEngine.note(sub, { kind: 'project', target: slug, label: '', project: null }, null);
  }
  const lastSlug = `p${String(last).padStart(2, '0')}`;
  const historical = `${lastSlug}old0000`;
  await stack.host.pollWatch();
  assert.equal(baselinedFlag(stack, 'project', lastSlug), 0);
  assert.equal(baselinedFlag(stack, 'project', 'p00'), 1);
  await stack.host.pollWatch();
  assert.equal(baselinedFlag(stack, 'project', lastSlug), 1);
  assert.equal(drain(stack, sub).some((event) => event.data.id === historical), false);

  const fresh = `${lastSlug}fresh`;
  stack.daemon.tasks.set(fresh, {
    id: fresh,
    title: 'After the ring',
    description: '',
    status: 'DONE',
    agent_name: `${lastSlug}.coder`,
    project: lastSlug,
    type: 'chore',
    priority: 1,
    deps: '[]',
    base_branch: null,
    blocked_reason: null,
    done_comment: null,
    created_at: 900,
    updated_at: 900,
  });
  const bound = Math.ceil((cap + 1) / cap);
  /** @type {object[]} */
  const found = [];
  for (let i = 0; i < bound; i += 1) {
    await stack.host.pollWatch();
    found.push(...drain(stack, sub).filter((event) => event.data.id === fresh));
  }
  assert.equal(found.length, 1);
  assert.equal(found[0].data.status, 'DONE');
  await stack.host.pollWatch();
  assert.equal(drain(stack, sub).filter((event) => event.data.id === fresh).length, 0);
});

test('a workspace past the page cap baselines only after every member is read', async (t) => {
  const stack = await openStack(t);
  const sub = await staticSubscriber(stack, 'desk');
  const cap = PROJECT_CAP;
  const last = `p${String(cap).padStart(2, '0')}`;
  for (let i = 0; i <= cap; i += 1) {
    const slug = `p${String(i).padStart(2, '0')}`;
    const row = {
      slug,
      name: slug,
      color: '#112233',
      icon: '/api/uploads/project.png',
      workspace: 'rot',
      cwd: `/secret/${slug}`,
      speech: 'SECRET SPEECH',
      kind: 'code',
      status: 'active',
      last_activity: 10,
      grepai_watch: true,
    };
    stack.daemon.projects.set(slug, row);
    seedTasks(stack, slug, 1, 'DONE');
  }
  stack.host.ctx.watchEngine.note(sub, { kind: 'workspace', target: 'rot', label: '', project: null }, null);
  await stack.host.pollWatch();
  assert.equal(baselinedFlag(stack, 'workspace', 'rot'), 0);
  await stack.host.pollWatch();
  assert.equal(baselinedFlag(stack, 'workspace', 'rot'), 1);
  const historical = `${last}old0000`;
  assert.equal(drain(stack, sub).some((event) => event.data.id === historical), false);

  const fresh = `${last}fresh`;
  stack.daemon.tasks.set(fresh, {
    id: fresh,
    title: 'After the ring',
    description: '',
    status: 'DONE',
    agent_name: `${last}.coder`,
    project: last,
    type: 'chore',
    priority: 1,
    deps: '[]',
    base_branch: null,
    blocked_reason: null,
    done_comment: null,
    created_at: 900,
    updated_at: 900,
  });
  const bound = Math.ceil((cap + 1) / cap);
  /** @type {object[]} */
  const found = [];
  for (let i = 0; i < bound; i += 1) {
    await stack.host.pollWatch();
    found.push(...drain(stack, sub).filter((event) => event.data.id === fresh));
  }
  assert.equal(found.length, 1);
  await stack.host.pollWatch();
  assert.equal(drain(stack, sub).filter((event) => event.data.id === fresh).length, 0);
});

test('a mission page past the list cap baselines, then a later completion emits once', async (t) => {
  const stack = await openStack(t);
  const sub = await staticSubscriber(stack, 'page');
  const cap = LIST_CAP;
  /** @type {string[]} */
  const ids = [];
  for (let i = 0; i <= cap; i += 1) {
    const id = `m${String(i).padStart(4, '0')}`;
    ids.push(id);
    const row = stack.daemon.missions.get('ephmission01');
    const copy = { ...row, id, agent_name: 'alpha.coder', status: 'running', title: id };
    stack.daemon.missions.set(id, copy);
  }
  stack.host.ctx.watchEngine.note(sub, { kind: 'project', target: 'alpha', label: '', project: null }, null);
  await stack.host.pollWatch();
  assert.equal(baselinedFlag(stack, 'project', 'alpha'), 0);
  const firstQueries = stack.daemon.requests
    .filter((row) => row.method === 'GET' && row.path === '/api/missions')
    .map((row) => row.search);
  assert.equal(firstQueries.includes('?project=alpha&limit=100'), true);
  assert.equal(firstQueries.some((query) => query.includes('before=')), false);
  await stack.host.pollWatch();
  assert.equal(baselinedFlag(stack, 'project', 'alpha'), 1);
  const last = ids[ids.length - 1];
  const second = stack.daemon.requests
    .filter((row) => row.method === 'GET' && row.path === '/api/missions')
    .map((row) => row.search);
  assert.ok(second.some((query) => query === `?project=alpha&limit=100&before=${ids[cap - 1]}`));
  assert.equal(drain(stack, sub).length, 0);

  stack.daemon.missions.get(last).status = 'completed';
  const bound = Math.ceil((cap + 1) / cap);
  /** @type {object[]} */
  const found = [];
  for (let i = 0; i < bound; i += 1) {
    await stack.host.pollWatch();
    found.push(...drain(stack, sub).filter((event) => event.data.id === last));
  }
  assert.equal(found.length, 1);
  assert.equal(found[0].data.status, 'completed');
  await stack.host.pollWatch();
  assert.equal(drain(stack, sub).filter((event) => event.data.id === last).length, 0);
});

test('a direct mission past the read cap emits on the next pass', async (t) => {
  const stack = await openStack(t);
  const sub = await staticSubscriber(stack, 'dmis');
  const cap = DIRECT_PASS_CAP;
  /** @type {string[]} */
  const ids = [];
  for (let i = 0; i <= cap; i += 1) {
    const id = `d${String(i).padStart(4, '0')}`;
    ids.push(id);
    const row = stack.daemon.missions.get('ephmission01');
    stack.daemon.missions.set(id, { ...row, id, agent_name: 'beta.coder', status: 'completed', title: id });
    stack.host.ctx.watchEngine.note(sub, { kind: 'mission', target: id, label: '', project: null }, null);
  }
  const oldest = ids[0];
  const bound = Math.ceil((cap + 1) / cap);
  /** @type {object[]} */
  const events = [];
  for (let i = 0; i < bound; i += 1) {
    await stack.host.pollWatch();
    events.push(...drain(stack, sub));
  }
  const last = events.filter((event) => event.data.id === oldest);
  assert.equal(last.length, 1);
  assert.equal(last[0].spoken, 'la mission d0000 est terminée');
  await stack.host.pollWatch();
  assert.equal(drain(stack, sub).filter((event) => event.data.id === oldest).length, 0);
});

test('a direct task past the read cap, including a pipeline step, emits on the next pass', async (t) => {
  const stack = await openStack(t);
  const sub = await staticSubscriber(stack, 'dtask');
  const cap = DIRECT_PASS_CAP;
  /** @type {string[]} */
  const ids = [];
  for (let i = 0; i <= cap; i += 1) {
    const id = `t${String(i).padStart(4, '0')}`;
    ids.push(id);
    stack.daemon.tasks.set(id, {
      id,
      title: `Step ${i}`,
      description: '',
      status: 'DONE',
      agent_name: 'alpha.coder',
      project: 'alpha',
      type: 'chore',
      priority: 1,
      deps: '[]',
      base_branch: null,
      blocked_reason: null,
      done_comment: null,
      created_at: i,
      updated_at: i,
    });
    stack.host.ctx.watchEngine.note(sub, {
      kind: 'task',
      target: id,
      label: 'étape du pipeline',
      project: 'alpha',
    }, null);
  }
  const oldest = ids[0];
  const bound = Math.ceil((cap + 1) / cap);
  /** @type {object[]} */
  const events = [];
  for (let i = 0; i < bound; i += 1) {
    await stack.host.pollWatch();
    events.push(...drain(stack, sub));
  }
  const last = events.filter((event) => event.data.id === oldest);
  assert.equal(last.length, 1);
  assert.equal(last[0].data.status, 'DONE');
  await stack.host.pollWatch();
  assert.equal(drain(stack, sub).filter((event) => event.data.id === oldest).length, 0);
});

test('a pull request already open stays quiet, including one past the detail cap', async (t) => {
  const stack = await openStack(t);
  const sub = await staticSubscriber(stack, 'prhist');
  const cap = DETAIL_CAP;
  /** @type {string[]} */
  const ids = [];
  for (let i = 0; i <= cap; i += 1) {
    const id = `h${String(i).padStart(4, '0')}`;
    ids.push(id);
    stack.daemon.tasks.set(id, {
      id,
      title: `Old ${i}`,
      description: '',
      status: 'DONE',
      agent_name: 'alpha.coder',
      project: 'alpha',
      type: 'chore',
      priority: 1,
      deps: '[]',
      base_branch: null,
      blocked_reason: null,
      done_comment: `see ${PR_URL}`,
      created_at: i,
      updated_at: i,
    });
  }
  stack.host.ctx.watchEngine.note(sub, { kind: 'project', target: 'alpha', label: '', project: null }, null);
  const bound = Math.ceil((cap + 1) / cap);
  for (let i = 0; i < bound; i += 1) await stack.host.pollWatch();
  const events = drain(stack, sub);
  assert.equal(events.length, 0);
  const last = ids[ids.length - 1];
  const seen = stack.host.ctx.sql.prepare(
    `SELECT status FROM mcp_watch_seen WHERE target_kind = 'pr' AND target = ?`,
  ).get(last);
  assert.equal(seen.status, PR_URL);
  await stack.host.pollWatch();
  assert.equal(drain(stack, sub).length, 0);
});

test('a pull request opened after the baseline emits once, including past the detail cap', async (t) => {
  const stack = await openStack(t);
  const sub = await staticSubscriber(stack, 'prlive');
  const cap = DETAIL_CAP;
  /** @type {string[]} */
  const ids = [];
  for (let i = 0; i <= cap; i += 1) {
    const id = `r${String(i).padStart(4, '0')}`;
    ids.push(id);
    stack.daemon.tasks.set(id, {
      id,
      title: `Live ${i}`,
      description: '',
      status: 'PENDING',
      agent_name: 'alpha.coder',
      project: 'alpha',
      type: 'chore',
      priority: 1,
      deps: '[]',
      base_branch: null,
      blocked_reason: null,
      done_comment: null,
      created_at: i,
      updated_at: i,
    });
  }
  stack.host.ctx.watchEngine.note(sub, { kind: 'project', target: 'alpha', label: '', project: null }, null);
  await stack.host.pollWatch();
  assert.equal(baselinedFlag(stack, 'project', 'alpha'), 1);
  assert.equal(drain(stack, sub).length, 0);
  for (const id of ids) {
    const row = stack.daemon.tasks.get(id);
    row.status = 'DONE';
    row.done_comment = `see ${PR_URL}`;
  }
  await stack.host.pollWatch();
  const first = drain(stack, sub).filter((event) => event.spoken === 'PR prête à relire.');
  const firstIds = first.map((event) => event.data.id).sort();
  assert.deepEqual(firstIds, ids.slice(0, cap));
  await stack.host.pollWatch();
  const second = drain(stack, sub).filter((event) => event.spoken === 'PR prête à relire.');
  assert.deepEqual(second.map((event) => event.data.id), [ids[cap]]);
  await stack.host.pollWatch();
  assert.equal(drain(stack, sub).filter((event) => event.spoken === 'PR prête à relire.').length, 0);
});

test('a pull request added after a terminal baseline emits once', async (t) => {
  const stack = await openStack(t);
  const sub = await staticSubscriber(stack, 'prlater');
  const taskId = 'prlater001';
  putTask(stack, taskId, 'alpha', 'DONE', { title: 'Ship later', done_comment: null });
  stack.host.ctx.watchEngine.note(sub, { kind: 'project', target: 'alpha', label: '', project: null }, null);
  await stack.host.pollWatch();
  assert.equal(baselinedFlag(stack, 'project', 'alpha'), 1);
  assert.equal(drain(stack, sub).length, 0);
  const held = prSeen(stack.host, taskId);
  assert.equal(held && held.status, 'none');

  stack.daemon.tasks.get(taskId).done_comment = `see ${PR_URL}`;
  await stack.host.pollWatch();
  const ready = drain(stack, sub);
  assert.equal(ready.length, 1);
  assert.equal(ready[0].spoken, 'PR prête à relire.');
  assert.equal(ready[0].data.id, taskId);
  assert.equal(ready[0].data.pr_url, PR_URL);
  await stack.host.pollWatch();
  assert.equal(drain(stack, sub).length, 0);
});

test('a pull request added before the first detail read emits once', async (t) => {
  const stack = await openStack(t);
  const sub = await staticSubscriber(stack, 'prlate');
  const cap = DETAIL_CAP;
  /** @type {string[]} */
  const ids = [];
  for (let i = 0; i <= cap; i += 1) {
    const id = `p${String(i).padStart(4, '0')}`;
    ids.push(id);
    putTask(stack, id, 'alpha', 'DONE', { title: `Late ${i}`, created_at: i, done_comment: null });
  }
  stack.host.ctx.watchEngine.note(sub, { kind: 'project', target: 'alpha', label: '', project: null }, null);
  await stack.host.pollWatch();
  assert.equal(baselinedFlag(stack, 'project', 'alpha'), 1);
  assert.equal(drain(stack, sub).length, 0);
  const last = ids[ids.length - 1];
  const held = prSeen(stack.host, last);
  assert.equal(String(held && held.status).startsWith('open:'), true);

  const row = stack.daemon.tasks.get(last);
  row.done_comment = `see ${PR_URL}`;
  row.updated_at = 9000;
  /** @type {object[]} */
  const ready = [];
  for (let i = 0; i < 3 && ready.length === 0; i += 1) {
    await stack.host.pollWatch();
    ready.push(...drain(stack, sub).filter((event) => event.spoken === 'PR prête à relire.'));
  }
  assert.deepEqual(ready.map((event) => event.data.id), [last]);
  assert.equal(ready[0].data.pr_url, PR_URL);
  await stack.host.pollWatch();
  assert.equal(drain(stack, sub).filter((event) => event.spoken === 'PR prête à relire.').length, 0);
});

test('a workflow run past the detail cap emits on the next pass', async (t) => {
  const stack = await openStack(t);
  const sub = await staticSubscriber(stack, 'wfrun');
  const cap = DETAIL_CAP;
  /** @type {string[]} */
  const ids = [];
  for (let i = 0; i <= cap; i += 1) {
    const id = `run-rot-${String(i).padStart(2, '0')}`;
    ids.push(id);
    stack.daemon.workflowRuns.set(id, {
      id,
      workflow_id: 'wf-1',
      version: 1,
      status: 'completed',
      trigger: '{}',
      input: '{}',
      context: '{}',
      error: null,
      started_at: i,
      ended_at: i + 1,
      owner_user_id: 'hidden-owner',
    });
    stack.host.ctx.watchEngine.note(sub, { kind: 'workflow_run', target: id, label: 'wf-1', project: null }, null);
  }
  const bound = Math.ceil((cap + 1) / cap);
  /** @type {object[]} */
  const events = [];
  for (let i = 0; i < bound; i += 1) {
    await stack.host.pollWatch();
    events.push(...drain(stack, sub));
  }
  const lastId = ids[ids.length - 1];
  const last = events.filter((event) => event.data.id === lastId);
  assert.equal(last.length, 1);
  assert.equal(last[0].spoken, 'le workflow est terminé');
  const reads = stack.daemon.requests.filter((row) => row.path.includes('/workflows/'));
  assert.ok(reads.length >= cap + 1);
  assert.equal(reads.every((row) => /^\/api\/workflows\/runs\/run-rot-\d+$/.test(row.path) && row.search === '?spans_limit=1'), true);
  await stack.host.pollWatch();
  assert.equal(drain(stack, sub).filter((event) => event.data.id === lastId).length, 0);
});

test('a task without a project field follows its agent after the baseline', async (t) => {
  const stack = await openStack(t);
  const sub = await staticSubscriber(stack, 'agentproj');
  const taskId = 'agentproj01';
  stack.daemon.tasks.set(taskId, {
    id: taskId,
    title: 'No project column',
    description: '',
    status: 'PENDING',
    agent_name: 'alpha.main',
    type: 'chore',
    priority: 1,
    deps: '[]',
    base_branch: null,
    blocked_reason: null,
    done_comment: null,
    created_at: 100,
    updated_at: 100,
  });
  stack.host.ctx.watchEngine.note(sub, { kind: 'project', target: 'alpha', label: '', project: null }, null);
  await stack.host.pollWatch();
  assert.equal(baselinedFlag(stack, 'project', 'alpha'), 1);
  assert.equal(drain(stack, sub).length, 0);

  stack.daemon.tasks.get(taskId).status = 'DONE';
  await stack.host.pollWatch();
  const done = drain(stack, sub);
  assert.equal(done.length, 1);
  assert.equal(done[0].spoken, 'la tâche No project column est terminée');
  assert.equal(done[0].data.id, taskId);
  assert.equal(done[0].data.project, 'alpha');
  await stack.host.pollWatch();
  assert.equal(drain(stack, sub).length, 0);
});

test('a workflow run that cannot be read is retried, then announced once', async (t) => {
  const stack = await openStack(t);
  const sub = await staticSubscriber(stack, 'wffail');
  const hugeId = 'run-huge-1';
  const errorId = 'run-err-1';
  for (const id of [hugeId, errorId]) {
    stack.daemon.workflowRuns.set(id, {
      id,
      workflow_id: 'wf-1',
      version: 1,
      status: 'completed',
      trigger: '{}',
      input: '{}',
      context: '{"note":"SECRET WORKFLOW CONTEXT"}',
      error: null,
      started_at: 1,
      ended_at: 2,
      owner_user_id: 'hidden-owner',
    });
    stack.host.ctx.watchEngine.note(sub, { kind: 'workflow_run', target: id, label: 'wf-1', project: null }, null);
  }
  const huge = { run: { id: hugeId, context: 'x'.repeat(AUTOMATION_READ_MAX_BYTES) } };
  stack.daemon.setWorkflowRunFault(hugeId, { status: 200, body: huge });
  stack.daemon.setWorkflowRunFault(errorId, { status: 500, body: { error: 'failed' } });

  /** @type {object[]} */
  const lost = [];
  for (let i = 0; i < WORKFLOW_READ_FAILURES; i += 1) {
    const before = stack.daemon.requests.length;
    await stack.host.pollWatch();
    const batch = drain(stack, sub);
    lost.push(...batch);
    const added = stack.daemon.requests.slice(before);
    assert.equal(added.some((row) => row.path === `/api/workflows/runs/${hugeId}` && row.search === '?spans_limit=1'), true);
    assert.equal(added.some((row) => row.path === `/api/workflows/runs/${errorId}`), true);
    assert.equal(added.some((row) => /\/api\/workflows\/[^/]+\/runs$/.test(row.path)), false);
  }
  assert.equal(lost.filter((event) => event.spoken === 'suivi indisponible').length, 2);
  assert.deepEqual(lost.map((event) => event.data.id).sort(), [errorId, hugeId]);
  assert.equal(JSON.stringify(lost).includes('SECRET WORKFLOW CONTEXT'), false);

  await stack.host.pollWatch();
  assert.equal(drain(stack, sub).filter((event) => event.spoken === 'suivi indisponible').length, 0);
  assert.equal(
    stack.daemon.requests.filter((row) => row.path === `/api/workflows/runs/${hugeId}`).length,
    WORKFLOW_READ_FAILURES + 1,
  );

  stack.daemon.setWorkflowRunFault(hugeId, null);
  stack.daemon.setWorkflowRunFault(errorId, null);
  await stack.host.pollWatch();
  const done = drain(stack, sub);
  assert.equal(done.length, 2);
  assert.equal(done.every((event) => event.spoken === 'le workflow est terminé'), true);
  assert.deepEqual(done.map((event) => event.data.id).sort(), [errorId, hugeId]);
  assert.equal(JSON.stringify(done).includes('SECRET WORKFLOW DRAFT'), false);
  assert.equal(JSON.stringify(done).includes('SECRET WORKFLOW CONTEXT'), false);
  await stack.host.pollWatch();
  assert.equal(drain(stack, sub).length, 0);
});

test('a direct watch on a covered project receives task_done then pr_ready once', async (t) => {
  const stack = await openStack(t);
  const alice = await staticSubscriber(stack, 'alice');
  const bob = await staticSubscriber(stack, 'bob');
  seedTasks(stack, 'alpha', 150, 'DONE');
  const taskId = 'alphadone01';
  putTask(stack, taskId, 'alpha', 'PENDING', { title: 'Ship the review' });
  stack.host.ctx.watchEngine.note(alice, { kind: 'project', target: 'alpha', label: '', project: null }, null);
  stack.host.ctx.watchEngine.note(bob, { kind: 'task', target: taskId, label: '', project: 'alpha' }, null);
  await stack.host.pollWatch();
  assert.equal(drain(stack, bob).length, 0);

  const row = stack.daemon.tasks.get(taskId);
  row.status = 'DONE';
  row.done_comment = `see ${PR_URL}`;
  /** @type {object[]} */
  const events = [];
  for (let i = 0; i < 10; i += 1) {
    await stack.host.pollWatch();
    events.push(...drain(stack, bob));
  }
  const done = events.filter((event) => event.spoken === 'la tâche Ship the review est terminée');
  const ready = events.filter((event) => event.spoken === 'PR prête à relire.');
  assert.equal(done.length, 1);
  assert.equal(ready.length, 1);
  assert.equal(done[0].data.id, taskId);
  assert.equal(done[0].data.pr_url, PR_URL);
  assert.equal(ready[0].data.id, taskId);
  assert.equal(ready[0].data.pr_url, PR_URL);
  assert.ok(events.indexOf(done[0]) < events.indexOf(ready[0]));
});

test('twelve direct watches receive pr_ready and blocked detail reads go quiet', async (t) => {
  const stack = await openStack(t);
  const alice = await staticSubscriber(stack, 'alice');
  const bob = await staticSubscriber(stack, 'bob');
  for (let i = 0; i < 60; i += 1) {
    putTask(stack, `blk${String(i).padStart(4, '0')}`, 'alpha', 'BLOCKED', {
      title: `Blocked ${i}`,
      blocked_reason: 'wait',
    });
  }
  /** @type {string[]} */
  const ids = [];
  for (let i = 0; i < 12; i += 1) {
    const id = `dir${String(i).padStart(4, '0')}`;
    ids.push(id);
    putTask(stack, id, 'alpha', 'PENDING', { title: `Direct ${i}` });
    stack.host.ctx.watchEngine.note(bob, { kind: 'task', target: id, label: '', project: 'alpha' }, null);
  }
  stack.host.ctx.watchEngine.note(alice, { kind: 'project', target: 'alpha', label: '', project: null }, null);

  let quiet = false;
  for (let i = 0; i < 8; i += 1) {
    const before = detailReads(stack);
    await stack.host.pollWatch();
    drain(stack, alice);
    drain(stack, bob);
    if (detailReads(stack) === before) {
      quiet = true;
      break;
    }
  }
  assert.equal(quiet, true);

  /** @type {object[]} */
  const ready = [];
  for (const id of ids) {
    const row = stack.daemon.tasks.get(id);
    row.status = 'DONE';
    row.done_comment = `see ${PR_URL}`;
    await stack.host.pollWatch();
    ready.push(...drain(stack, bob).filter((event) => event.spoken === 'PR prête à relire.'));
  }
  assert.deepEqual(ready.map((event) => event.data.id), ids);
  const after = detailReads(stack);
  await stack.host.pollWatch();
  assert.equal(detailReads(stack), after);
  assert.equal(drain(stack, bob).filter((event) => event.spoken === 'PR prête à relire.').length, 0);
});

test('a pr_ready alert from create_task is sent beside a passive project watch', async (t) => {
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const stack = await openStack(t, {
    sleep: async () => {},
    env: webhookEnv(receiver.url),
  });
  const sub = await staticSubscriber(stack, 'same');
  stack.host.ctx.watchEngine.note(sub, { kind: 'project', target: 'alpha', label: '', project: null }, null);
  const created = await call(stack, 'create_task', {
    project: 'alpha',
    title: 'Review the pull request',
    description: 'réponds OK et termine',
    alert: { on: ['pr_ready'], channel: 'webhook' },
  }, { 'mcp-session-id': 'same' });
  assert.equal(created.body.result.isError, false);
  const born = created.body.result.structuredContent.id;
  assert.equal(typeof born, 'string');
  // The board sorts by id. Pin this task after the blocked rows so a detail
  // window that ignores direct watches cannot reach it on the next pass.
  const taskId = 'zdirect01';
  const stored = stack.daemon.tasks.get(born);
  assert.ok(stored);
  stack.daemon.tasks.delete(born);
  stored.id = taskId;
  stack.daemon.tasks.set(taskId, stored);
  stack.host.ctx.sql.prepare(
    'UPDATE mcp_watches SET target = ? WHERE subscriber = ? AND kind = ? AND target = ?',
  ).run(taskId, sub, 'task', born);
  for (let i = 0; i < 60; i += 1) {
    putTask(stack, `b${String(i).padStart(4, '0')}`, 'alpha', 'BLOCKED', {
      title: `Hold ${i}`,
      blocked_reason: 'wait',
    });
  }
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 0);

  await daemonSend(stack, 'PUT', `/api/tasks/${taskId}`, {
    status: 'DONE',
    done_comment: `see ${PR_URL}`,
  });
  await stack.host.pollWatch();
  assert.equal(receiver.requests.length, 1);
  const body = JSON.parse(receiver.requests[0].body);
  assert.equal(body.event, 'pr_ready');
  assert.equal(body.watch.id, taskId);
});

test('a project watch created during a pass does not emit history', async (t) => {
  const stack = await openStack(t);
  const alice = await staticSubscriber(stack, 'alice');
  const bob = await staticSubscriber(stack, 'bob');
  const count = PROJECT_CAP + 1;
  for (let i = 0; i < count; i += 1) {
    const slug = `p${String(i).padStart(2, '0')}`;
    seedTasks(stack, slug, 1, 'DONE');
    stack.host.ctx.watchEngine.note(alice, { kind: 'project', target: slug, label: '', project: null }, null);
  }
  const source = stack.host.ctx.watchSource.bind(stack.host.ctx);
  let calls = 0;
  stack.host.ctx.watchSource = async (hint) => {
    calls += 1;
    if (calls === 3) {
      stack.host.ctx.watchEngine.note(bob, { kind: 'project', target: 'p47', label: '', project: null }, null);
    }
    return source(hint);
  };
  await stack.host.pollWatch();
  await stack.host.pollWatch();
  await stack.host.pollWatch();
  assert.equal(calls, 3);
  /** @type {object[]} */
  const events = [];
  for (let i = 0; i < 6; i += 1) {
    await stack.host.pollWatch();
    events.push(...drain(stack, bob));
  }
  assert.deepEqual(events, []);
  assert.equal(watchBaseline(stack, bob, 'project', 'p47'), 1);
  assert.ok(seenTask(stack, bob, 'p47old0000'));
  assert.equal(drain(stack, alice).some((event) => event.data.id === 'p47old0000'), false);
});

test('a workspace watch created during a pass does not emit history', async (t) => {
  const stack = await openStack(t);
  const alice = await staticSubscriber(stack, 'alice');
  const bob = await staticSubscriber(stack, 'bob');
  const count = PROJECT_CAP + 1;
  for (let i = 0; i < count; i += 1) {
    const slug = `p${String(i).padStart(2, '0')}`;
    stack.daemon.projects.set(slug, {
      slug,
      name: slug,
      color: '#112233',
      icon: '/api/uploads/project.png',
      workspace: 'rot',
      cwd: `/secret/${slug}`,
      speech: 'SECRET SPEECH',
      kind: 'code',
      status: 'active',
      last_activity: 10,
      grepai_watch: true,
    });
    seedTasks(stack, slug, 1, 'DONE');
  }
  stack.host.ctx.watchEngine.note(alice, { kind: 'workspace', target: 'rot', label: '', project: null }, null);
  const source = stack.host.ctx.watchSource.bind(stack.host.ctx);
  let calls = 0;
  stack.host.ctx.watchSource = async (hint) => {
    calls += 1;
    if (calls === 3) {
      stack.host.ctx.watchEngine.note(bob, { kind: 'workspace', target: 'rot', label: '', project: null }, null);
    }
    return source(hint);
  };
  await stack.host.pollWatch();
  await stack.host.pollWatch();
  await stack.host.pollWatch();
  assert.equal(calls, 3);
  /** @type {object[]} */
  const events = [];
  for (let i = 0; i < 6; i += 1) {
    await stack.host.pollWatch();
    events.push(...drain(stack, bob));
  }
  assert.deepEqual(events, []);
  assert.equal(watchBaseline(stack, bob, 'workspace', 'rot'), 1);
  assert.ok(seenTask(stack, bob, 'p47old0000'));
});

test('fifty slow mission pages stay inside the pass budget and resume unread projects', async (t) => {
  const stack = await openStack(t);
  const sub = await staticSubscriber(stack, 'slow');
  for (let i = 0; i < 50; i += 1) {
    const slug = `p${String(i).padStart(2, '0')}`;
    stack.daemon.projects.set(slug, {
      slug,
      name: slug,
      color: '#112233',
      icon: '/api/uploads/project.png',
      workspace: 'slow',
      cwd: `/secret/${slug}`,
      speech: 'SECRET SPEECH',
      kind: 'code',
      status: 'active',
      last_activity: 10,
      grepai_watch: true,
    });
  }
  stack.host.ctx.watchEngine.note(sub, { kind: 'workspace', target: 'slow', label: '', project: null }, null);

  const budget = 1200;
  const wave = 200;
  let now = 0;
  /** @type {{ project: string, resolve: (page: unknown) => void }[]} */
  const pendingReads = [];
  /** @type {{ resolve: () => void }[]} */
  const sleeps = [];
  let open = 0;
  let maxOpen = 0;
  stack.host.ctx.watchDirectBudgetMs = budget;
  stack.host.ctx.watchDirectNow = () => now;
  stack.host.ctx.watchDirectSleep = () => new Promise((resolve) => {
    sleeps.push({ resolve });
  });
  stack.host.ctx.missions.listPage = (opts) => {
    open += 1;
    if (open > maxOpen) maxOpen = open;
    return new Promise((resolve) => {
      pendingReads.push({
        project: typeof opts.project === 'string' ? opts.project : '',
        resolve,
      });
    }).then((page) => {
      open -= 1;
      return page;
    });
  };
  const settle = () => new Promise((resolve) => { setImmediate(resolve); });
  const blank = { rows: [], has_more: false, next_before: '' };
  async function takeWave() {
    for (let i = 0; i < 40 && pendingReads.length < 4; i += 1) await settle();
    assert.equal(pendingReads.length, 4);
    return pendingReads.splice(0, 4);
  }
  function finishWave(batch) {
    now += wave;
    for (const item of batch) item.resolve(blank);
  }

  const poll1 = stack.host.pollWatch();
  /** @type {string[]} */
  const finished = [];
  for (let i = 0; i < 4; i += 1) {
    const batch = await takeWave();
    for (const item of batch) finished.push(item.project);
    finishWave(batch);
    await settle();
  }
  const hung = await takeWave();
  const hungNames = hung.map((item) => item.project);
  now = budget;
  assert.ok(sleeps.length > 0);
  sleeps[sleeps.length - 1].resolve();
  const outcome = await Promise.race([
    poll1.then(() => 'done'),
    new Promise((resolve) => { setTimeout(() => resolve('blocked'), 1000); }),
  ]);
  assert.equal(outcome, 'done');
  await poll1;
  assert.equal(finished.length, 16);
  assert.equal(maxOpen, 4);
  assert.equal(baselinedFlag(stack, 'workspace', 'slow'), 0);
  for (const item of hung) item.resolve(blank);
  await settle();
  assert.equal(pendingReads.length, 0);

  now = 0;
  sleeps.length = 0;
  const poll2 = stack.host.pollWatch();
  const resumed = await takeWave();
  assert.deepEqual(resumed.map((item) => item.project), hungNames);
  for (const name of hungNames) assert.equal(finished.includes(name), false);
  now = budget;
  assert.ok(sleeps.length > 0);
  sleeps[sleeps.length - 1].resolve();
  const outcome2 = await Promise.race([
    poll2.then(() => 'done'),
    new Promise((resolve) => { setTimeout(() => resolve('blocked'), 1000); }),
  ]);
  assert.equal(outcome2, 'done');
  await poll2;
  for (const item of resumed) item.resolve(blank);
  assert.equal(maxOpen, 4);
});

test('watch_until returns within timeout_s while a pass is still reading', async (t) => {
  const stack = await openStack(t);
  const sub = await resolveSubscriber({
    headers: { authorization: `Bearer ${stack.bearer}` },
  }, stack.host.ctx);
  assert.equal(typeof sub, 'string');
  stack.host.ctx.watchEngine.note(sub, { kind: 'project', target: 'alpha', label: '', project: null }, null);
  /** @type {(page: unknown) => void} */
  let releasePage = () => {};
  let applied = false;
  let started = 0;
  const gate = new Promise((resolve) => {
    releasePage = resolve;
  });
  t.after(() => releasePage({ rows: [], has_more: false, next_before: '' }));
  stack.host.ctx.missions.listPage = () => {
    started += 1;
    return gate.then((page) => {
      applied = true;
      return page;
    });
  };
  const startedAt = Date.now();
  const waited = await call(stack, 'watch_until', { timeout_s: 5 });
  const elapsed = Date.now() - startedAt;
  assert.equal(waited.body.result.isError, false);
  assert.equal(waited.body.result.structuredContent.timed_out, true);
  assert.deepEqual(waited.body.result.structuredContent.events, []);
  assert.equal(started, 1);
  assert.equal(applied, false);
  assert.ok(elapsed >= 4500 && elapsed < 9000, `elapsed ${elapsed}`);
  releasePage({ rows: [], has_more: false, next_before: '' });
  for (let i = 0; i < 50 && !applied; i += 1) {
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
  assert.equal(applied, true);
});

test('a pull request seen while a task is open is announced once when it finishes', async (t) => {
  const stack = await openStack(t);
  const sub = await staticSubscriber(stack, 'prwait');
  const taskId = 'prpending1';
  putTask(stack, taskId, 'alpha', 'IN_PROGRESS', { title: 'Open review' });
  showPr(stack.host, taskId);
  stack.host.ctx.watchEngine.note(sub, { kind: 'project', target: 'alpha', label: '', project: null }, null);
  await stack.host.pollWatch();
  assert.deepEqual(prReady(stack.host, sub), []);
  assert.equal(prSeen(stack.host, taskId), undefined);

  const mid = await reopen(t, stack);
  showPr(mid, taskId);
  await mid.pollWatch();
  assert.deepEqual(prReady(mid, sub), []);
  assert.equal(prSeen(mid, taskId), undefined);

  stack.daemon.tasks.get(taskId).status = 'DONE';
  await mid.pollWatch();
  const ready = prReady(mid, sub);
  assert.equal(ready.length, 1);
  assert.equal(ready[0].data.id, taskId);
  assert.equal(ready[0].data.pr_url, PR_URL);

  const again = await reopen(t, stack);
  showPr(again, taskId);
  await again.pollWatch();
  assert.deepEqual(prReady(again, sub), []);
  await again.pollWatch();
  assert.deepEqual(prReady(again, sub), []);
});

test('the daemon refuses a project or workspace alert and hides one that would never fire', async (t) => {
  const bearer = 'daemon-watch-bearer';
  const opened = await createFakeCtx({ secrets: { [BEARER_SECRET]: bearer } });
  t.after(() => opened.close());
  opened.ctx.watchWebhook = { url: 'https://example.test/hook', secret: 'hook-secret' };
  apply(opened.ctx);
  const refused = "les alertes de projet ou d'espace ne sont disponibles que sur l'hôte autonome";
  const project = await daemonCall(opened, 'set_alert', { project: 'alpha', on: ['done'], channel: 'webhook' }, bearer);
  assert.equal(project.body.error.code, -32602);
  assert.equal(project.body.error.message, refused);
  const workspace = await daemonCall(opened, 'set_alert', { workspace: 'desk', on: ['done'], channel: 'webhook' }, bearer);
  assert.equal(workspace.body.error.code, -32602);
  assert.equal(workspace.body.error.message, refused);
  const empty = await daemonCall(opened, 'list_watches', {}, bearer);
  assert.deepEqual(empty.body.result.structuredContent.watches, []);

  const task = await daemonCall(opened, 'set_alert', { task_id: 'taskalive01', on: ['done'], channel: 'webhook' }, bearer);
  assert.equal(task.body.result.isError, false);
  assert.equal(task.body.result.structuredContent.kind, 'task');
  const insert = opened.ctx.sql.prepare(`
    INSERT INTO mcp_watches (subscriber, kind, target, label, project, alert_on, alert_channel, created_at, baselined)
    VALUES ('token:static', ?, ?, '', ?, 'done', 'webhook', 1, 0)
  `);
  insert.run('project', 'alpha', 'alpha');
  insert.run('workspace', 'desk', null);
  const watches = await daemonCall(opened, 'list_watches', {}, bearer);
  const listed = watches.body.result.structuredContent.watches;
  assert.equal(listed.some((row) => row.kind === 'project' || row.kind === 'workspace'), false);
  assert.equal(listed.some((row) => row.kind === 'task' && row.id === 'taskalive01'), true);
  const alerts = await daemonCall(opened, 'list_alerts', {}, bearer);
  const pushed = alerts.body.result.structuredContent.alerts;
  assert.equal(pushed.some((row) => row.kind === 'project' || row.kind === 'workspace'), false);
  assert.equal(pushed.some((row) => row.kind === 'task' && row.id === 'taskalive01'), true);
});

test('a pass re-reads the watch after a slow daemon read', async (t) => {
  const removed = await openRacingWatch(t, null);
  removed.stack.host.ctx.watchEngine.unwatch(removed.sub, 'project', 'alpha');
  removed.hold.release();
  await removed.poll;
  assert.equal(removed.receiver.requests.length, 0);
  assert.deepEqual(drain(removed.stack, removed.sub), []);
  assert.equal(emitRows(removed.stack).some((row) => String(row.dedup_key).includes('raceopen01')), false);

  const cleared = await openRacingWatch(t, { on: ['done'], channel: 'webhook' });
  cleared.stack.host.ctx.watchEngine.clearAlert(cleared.sub, 'project', 'alpha');
  cleared.hold.release();
  await cleared.poll;
  assert.equal(cleared.receiver.requests.length, 0);
  const quiet = drain(cleared.stack, cleared.sub).filter((event) => event.data.id === 'raceopen01');
  assert.equal(quiet.length, 1);
  assert.equal(quiet[0].data.status, 'DONE');
  assert.equal(emitRows(cleared.stack).find((row) => String(row.dedup_key).includes('raceopen01'))?.push, 'none');

  const armed = await openRacingWatch(t, null);
  armed.stack.host.ctx.watchEngine.setAlert(
    armed.sub,
    { kind: 'project', target: 'alpha', label: '', project: 'alpha' },
    { on: ['done'], channel: 'webhook' },
  );
  armed.hold.release();
  await armed.poll;
  assert.equal(armed.receiver.requests.length, 1);
  assert.equal(JSON.parse(armed.receiver.requests[0].body).watch.id, 'raceopen01');
  const pushed = drain(armed.stack, armed.sub).filter((event) => event.data.id === 'raceopen01');
  assert.equal(pushed.length, 1);
  assert.equal(emitRows(armed.stack).find((row) => String(row.dedup_key).includes('raceopen01'))?.push, 'webhook');
});

test('an external project watch suggests no unusable action, and a launch keeps its read', async (t) => {
  const host = await openStack(t);
  const hostTools = new Set(publishedHostTools().map((tool) => tool.name));
  const sub = await staticSubscriber(host, 'acts');
  const session = { 'mcp-session-id': 'acts' };
  putTask(host, 'exttask0001', 'alpha', 'IN_PROGRESS', { title: 'External task' });
  const sample = host.daemon.missions.get('ephmission01');
  host.daemon.missions.set('extmiss0001', {
    ...sample,
    id: 'extmiss0001',
    agent_name: 'alpha.coder',
    status: 'running',
    title: 'External mission',
  });
  host.host.ctx.watchEngine.note(sub, { kind: 'project', target: 'alpha', label: '', project: 'alpha' }, null);
  await host.host.pollWatch();
  assert.deepEqual(drain(host, sub), []);

  host.daemon.tasks.get('exttask0001').status = 'DONE';
  host.daemon.missions.get('extmiss0001').status = 'completed';
  const asked = await call(host, 'ask_main', { project: 'alpha', message: 'réponds OK et termine' }, session);
  assert.equal(asked.body.result.isError, false);
  const missionId = asked.body.result.structuredContent.mission_id;
  host.daemon.missions.get(missionId).status = 'completed';
  const created = await call(host, 'add_task', {
    project: 'alpha',
    title: 'Launched task',
    agent: 'alpha.coder',
    type: 'chore',
  }, session);
  assert.equal(created.body.result.isError, false);
  const taskId = created.body.result.structuredContent.id;
  await daemonSend(host, 'PUT', `/api/tasks/${taskId}`, { status: 'DONE' });
  await host.host.pollWatch();

  assert.equal(host.host.ctx.sql.prepare('SELECT id FROM host_tasks WHERE id = ?').get('exttask0001'), undefined);
  assert.equal(host.host.ctx.sql.prepare('SELECT id FROM host_missions WHERE id = ?').get('extmiss0001'), undefined);
  assert.equal(host.host.ctx.sql.prepare('SELECT id FROM host_missions WHERE id = ?').get(missionId).id, missionId);
  const events = drain(host, sub);
  const extTask = events.find((event) => event.data.id === 'exttask0001' && event.data.kind === 'task');
  const extMission = events.find((event) => event.data.id === 'extmiss0001');
  const ownTask = events.find((event) => event.data.id === taskId && event.data.kind === 'task');
  const ownMission = events.find((event) => event.data.id === missionId);
  assert.ok(extTask);
  assert.ok(extMission);
  assert.ok(ownTask);
  assert.ok(ownMission);
  assert.equal(extTask.actions.some((action) => action.tool === 'get_task' && action.arguments.task_id === 'exttask0001'), true);
  assert.equal(extTask.actions.some((action) => action.tool === 'get_reply'), false);
  assert.equal(extMission.actions.some((action) => action.tool === 'get_mission_state' && action.arguments.mission_id === 'extmiss0001'), true);
  assert.equal(extMission.actions.some((action) => action.tool === 'get_reply'), false);
  assert.equal(ownTask.actions.some((action) => action.tool === 'get_task' && action.arguments.task_id === taskId), true);
  assert.equal(ownMission.actions.some((action) => action.tool === 'get_reply' && action.arguments.mission_id === missionId), true);
  assert.equal(ownMission.actions.some((action) => action.tool === 'get_mission_state'), false);
  for (const event of events) {
    for (const action of event.actions) assert.equal(hostTools.has(action.tool), true, action.tool);
  }

  const opened = await createFakeCtx();
  t.after(() => opened.close());
  const ctx = opened.ctx;
  /** @type {Map<string, object>} */
  const tasks = new Map();
  /** @type {Map<string, object>} */
  const missions = new Map();
  ctx.watchSource = async () => ({
    tasks: [...tasks.values()],
    missions: [...missions.values()],
  });
  const engine = createWatchEngine(ctx);
  ctx.watchEngine = engine;
  const pluginTools = new Set(publishedPluginTools().map((tool) => tool.name));
  const reader = 'token:static';
  noteLaunchFromResult(ctx, reader, 'ask_main', { mission_id: 'mylaunch01' }, null);
  noteLaunchFromResult(ctx, reader, 'create_task', { id: 'tasklaunch1', title: 'Launched' }, null);
  tasks.set('tasklaunch1', { id: 'tasklaunch1', title: 'Launched', status: 'DONE', project: 'alpha', done_comment: '' });
  missions.set('mylaunch01', { id: 'mylaunch01', title: 'Launched', status: 'completed', project: 'alpha', agent_name: 'alpha.coder' });
  tasks.set('exttask0001', { id: 'exttask0001', title: 'External', status: 'IN_PROGRESS', project: 'alpha', done_comment: '' });
  missions.set('extmiss0001', { id: 'extmiss0001', title: 'External', status: 'running', project: 'alpha', agent_name: 'alpha.coder' });
  engine.note(reader, { kind: 'project', target: 'alpha', label: '', project: 'alpha' }, null);
  await engine.poll();
  const launched = engine.take(reader, {}).events;
  const launchedTask = launched.find((event) => event.data.id === 'tasklaunch1');
  const launchedMission = launched.find((event) => event.data.id === 'mylaunch01');
  assert.ok(launchedTask);
  assert.ok(launchedMission);
  assert.equal(launched.some((event) => event.data.id === 'exttask0001' || event.data.id === 'extmiss0001'), false);
  assert.equal(launchedTask.actions.some((action) => action.tool === 'get_task'), false);
  assert.equal(launchedTask.actions.some((action) => action.tool === 'get_updates'), true);
  assert.equal(launchedMission.actions.some((action) => action.tool === 'get_reply' && action.arguments.mission_id === 'mylaunch01'), true);
  assert.equal(launchedMission.actions.some((action) => action.tool === 'get_mission_state'), false);
  tasks.get('exttask0001').status = 'DONE';
  missions.get('extmiss0001').status = 'completed';
  await engine.poll();
  const external = engine.take(reader, {}).events;
  const libTask = external.find((event) => event.data.id === 'exttask0001');
  const libMission = external.find((event) => event.data.id === 'extmiss0001');
  assert.ok(libTask);
  assert.ok(libMission);
  assert.deepEqual(libTask.actions.map((action) => action.tool), ['get_updates']);
  assert.deepEqual(libMission.actions.map((action) => action.tool), ['get_updates']);
  for (const event of [...launched, ...external]) {
    for (const action of event.actions) assert.equal(pluginTools.has(action.tool), true, action.tool);
  }
});

for (const mode of ['host', 'lib']) {
  test(`a project that joins a watched workspace is baselined before it alerts (${mode})`, async (t) => {
    const driver = await openWatchDriver(t, mode);
    const [sub] = await driver.subscribers();
    driver.note(sub, 'workspace', 'late');
    await driver.poll();
    driver.addProject('gamma', 'late');
    driver.putTask('gammadone1', 'gamma', 'DONE');
    driver.putTask('gammalive1', 'gamma', 'IN_PROGRESS');
    driver.putMission('gammamis01', 'gamma', 'completed');
    await driver.poll();
    assert.deepEqual(driver.drain(sub), []);
    driver.setTaskStatus('gammalive1', 'DONE');
    await driver.poll();
    const events = driver.drain(sub);
    assert.equal(events.length, 1);
    assert.equal(events[0].data.id, 'gammalive1');
    assert.equal(events[0].data.status, 'DONE');
  });

  test(`a watch added on the last mission page emits no stale mission (${mode})`, async (t) => {
    const driver = await openWatchDriver(t, mode);
    const [first, second] = await driver.subscribers();
    driver.addProject('alpha', 'desk');
    for (let i = 0; i <= LIST_CAP; i += 1) {
      driver.putMission(`m${String(i).padStart(4, '0')}`, 'alpha', 'completed');
    }
    driver.note(first, 'project', 'alpha');
    await driver.poll();
    const opened = driver.missionQueries();
    assert.equal(opened.some((query) => query.includes('project=alpha') && !query.includes('before=')), true);
    assert.equal(opened.some((query) => query.includes('before=')), false);
    driver.note(second, 'workspace', 'desk');
    for (let i = 0; i < 4; i += 1) {
      await driver.poll();
      assert.deepEqual(driver.drain(first), []);
      assert.deepEqual(driver.drain(second), []);
    }
    assert.equal(driver.missionQueries().some((query) => query.includes('before=')), true);
    driver.putTask('alphanew01', 'alpha', 'DONE');
    await driver.poll();
    for (const sub of [first, second]) {
      const events = driver.drain(sub);
      assert.equal(events.length, 1);
      assert.equal(events[0].data.id, 'alphanew01');
      assert.equal(events[0].data.status, 'DONE');
    }
  });

  test(`a project that leaves a watched workspace is baselined again on return (${mode})`, async (t) => {
    const driver = await openWatchDriver(t, mode);
    const [sub] = await driver.subscribers();
    driver.addProject('gamma', 'late');
    driver.putTask('gammalive1', 'gamma', 'IN_PROGRESS');
    driver.putMission('gammamis01', 'gamma', 'running');
    driver.note(sub, 'workspace', 'late');
    await driver.poll();
    assert.deepEqual(driver.drain(sub), []);

    driver.addProject('gamma', 'away');
    driver.setTaskStatus('gammalive1', 'DONE');
    driver.setMissionStatus('gammamis01', 'completed');
    driver.putTask('gammadone2', 'gamma', 'DONE');
    await driver.poll();
    assert.deepEqual(driver.drain(sub), []);

    driver.addProject('gamma', 'late');
    await driver.poll();
    assert.deepEqual(driver.drain(sub), []);
    await driver.poll();
    assert.deepEqual(driver.drain(sub), []);

    driver.putTask('gammanew01', 'gamma', 'DONE');
    await driver.poll();
    const events = driver.drain(sub);
    assert.equal(events.length, 1);
    assert.equal(events[0].data.id, 'gammanew01');
    assert.equal(events[0].data.status, 'DONE');
  });
}

test('a question card past the page cap emits on the next pass', async (t) => {
  const stack = await openStack(t);
  const sub = await staticSubscriber(stack, 'cards');
  const cap = CARD_CAP;
  const missionId = 'mcardsrot1';
  /** @type {string[]} */
  const ids = [];
  for (let i = 0; i <= cap; i += 1) {
    const id = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
    ids.push(id);
    stack.daemon.permissions.set(id, {
      id,
      mission_id: missionId,
      agent: 'alpha.coder',
      tool_name: 'ask_user',
      created_at: i + 1,
      input: { questions: [{ question: 'Ship it?' }] },
    });
  }
  stack.host.ctx.watchEngine.note(sub, { kind: 'mission', target: missionId, label: '', project: null }, null);
  await stack.host.pollWatch();
  const first = drain(stack, sub);
  assert.equal(first.length, cap);
  assert.equal(first.some((event) => event.data.id === ids[cap]), false);
  await stack.host.pollWatch();
  const second = drain(stack, sub);
  assert.deepEqual(second.map((event) => event.data.id), [ids[cap]]);
  assert.equal(second[0].spoken, 'une question attend une réponse');
  await stack.host.pollWatch();
  assert.equal(drain(stack, sub).length, 0);
});

/**
 * @param {{ baseUrl: string }} opened
 * @param {string} name
 * @param {Record<string, unknown>} args
 * @param {string} bearer
 */
async function daemonCall(opened, name, args, bearer) {
  const response = await fetch(`${opened.baseUrl}/api/plugins/timon-mcp/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${bearer}`,
      'content-type': 'application/json',
      accept: 'application/json',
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
 * Host mode polls through the standalone snapshot. Lib mode polls the same
 * engine with a page cursor of its own, so a watch added on the last page
 * cannot reuse that cursor for its baseline.
 * @param {import('node:test').TestContext} t
 * @param {'host' | 'lib'} mode
 */
async function openWatchDriver(t, mode) {
  if (mode === 'host') {
    const stack = await openStack(t);
    return {
      async subscribers() {
        return [await staticSubscriber(stack, 'join'), await staticSubscriber(stack, 'late')];
      },
      note(subscriber, kind, target) {
        stack.host.ctx.watchEngine.note(subscriber, {
          kind,
          target,
          label: '',
          project: kind === 'project' ? target : null,
        }, null);
      },
      poll() {
        return stack.host.pollWatch();
      },
      drain(subscriber) {
        return drain(stack, subscriber);
      },
      addProject(slug, workspace) {
        stack.daemon.projects.set(slug, {
          slug,
          name: slug,
          color: '#112233',
          icon: '/api/uploads/project.png',
          workspace,
          cwd: `/secret/${slug}`,
          speech: 'SECRET SPEECH',
          kind: 'code',
          status: 'active',
          last_activity: 10,
          grepai_watch: true,
        });
      },
      putTask(id, project, status) {
        putTask(stack, id, project, status);
      },
      setTaskStatus(id, status) {
        const row = stack.daemon.tasks.get(id);
        if (!row) throw new Error(`missing task ${id}`);
        row.status = status;
      },
      setMissionStatus(id, status) {
        const row = stack.daemon.missions.get(id);
        if (!row) throw new Error(`missing mission ${id}`);
        row.status = status;
      },
      putMission(id, project, status) {
        const row = stack.daemon.missions.get('ephmission01');
        stack.daemon.missions.set(id, {
          ...row,
          id,
          agent_name: `${project}.coder`,
          status,
          title: id,
        });
      },
      missionQueries() {
        return stack.daemon.requests
          .filter((row) => row.method === 'GET' && row.path === '/api/missions')
          .map((row) => row.search);
      },
    };
  }

  const opened = await createFakeCtx();
  t.after(() => opened.close());
  /** @type {Map<string, string>} */
  const projects = new Map();
  /** @type {Map<string, { id: string, title: string, status: string, project: string, done_comment: string }>} */
  const tasks = new Map();
  /** @type {{ id: string, title: string, status: string, project: string, agent_name: string }[]} */
  const missions = [];
  /** @type {Map<string, string>} */
  const cursor = new Map();
  /** @type {string[]} */
  const queries = [];
  const ctx = opened.ctx;
  ctx.watchMissionPending = (project) => cursor.has(project);
  ctx.watchProjects = async () => [...projects.entries()].map(([slug, workspace]) => ({ slug, workspace }));
  ctx.watchSource = async (hint) => {
    const slugs = Array.isArray(hint.projects) ? hint.projects.filter((slug) => typeof slug === 'string') : [];
    /** @type {object[]} */
    const taskRows = [];
    for (const task of tasks.values()) {
      if (slugs.includes(task.project)) taskRows.push(task);
    }
    /** @type {object[]} */
    const missionRows = [];
    /** @type {string[]} */
    const started = [];
    /** @type {string[]} */
    const closed = [];
    /** @type {string[]} */
    const open = [];
    if (hint.missions) {
      for (const project of slugs) {
        const before = cursor.get(project) || '';
        let rows = missions.filter((row) => row.project === project);
        if (before) {
          const at = rows.findIndex((row) => row.id === before);
          rows = at >= 0 ? rows.slice(at + 1) : [];
        }
        const page = rows.slice(0, LIST_CAP);
        const hasMore = rows.length > LIST_CAP;
        missionRows.push(...page);
        queries.push(`?project=${project}&limit=${LIST_CAP}${before ? `&before=${before}` : ''}`);
        if (!before) started.push(project);
        if (hasMore && page.length > 0) {
          cursor.set(project, page[page.length - 1].id);
          open.push(project);
        } else {
          cursor.delete(project);
          closed.push(project);
        }
      }
    }
    return {
      tasks: taskRows,
      missions: missionRows,
      missionStarted: started,
      missionClosed: closed,
      missionOpen: open,
    };
  };
  const engine = createWatchEngine(ctx);
  return {
    async subscribers() {
      return ['token:static', `oauth:${'ab'.repeat(32)}`];
    },
    note(subscriber, kind, target) {
      engine.note(subscriber, {
        kind,
        target,
        label: '',
        project: kind === 'project' ? target : null,
      }, null);
    },
    poll() {
      return engine.poll();
    },
    drain(subscriber) {
      return engine.take(subscriber, {}).events;
    },
    addProject(slug, workspace) {
      projects.set(slug, workspace);
    },
    putTask(id, project, status) {
      tasks.set(id, { id, title: id, status, project, done_comment: '' });
    },
    setTaskStatus(id, status) {
      const row = tasks.get(id);
      if (!row) throw new Error(`missing task ${id}`);
      row.status = status;
    },
    setMissionStatus(id, status) {
      const row = missions.find((item) => item.id === id);
      if (!row) throw new Error(`missing mission ${id}`);
      row.status = status;
    },
    putMission(id, project, status) {
      missions.push({ id, title: id, status, project, agent_name: `${project}.coder` });
    },
    missionQueries() {
      return queries;
    },
  };
}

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
 * @param {import('node:test').TestContext} t
 * @param {Awaited<ReturnType<typeof openStack>>} stack
 * @param {{ env?: Record<string, string>, fetch?: typeof fetch }} extra
 */
async function reopen(t, stack, extra = {}) {
  await stack.host.close();
  const again = await startStandalone({
    port: 0,
    daemonUrl: stack.daemon.origin,
    tokenFile: stack.tokenFile,
    dbFile: stack.dbFile,
    env: { [BEARER_SECRET]: stack.bearer, ...(extra.env ?? {}) },
    journal: [],
    logs: [],
    pendingPoll: false,
    watchPoll: false,
    sleep: async () => {},
    fetch: extra.fetch,
  });
  t.after(() => again.close());
  return again;
}

/**
 * @param {Awaited<ReturnType<typeof openStack>>} stack
 * @param {{ baseUrl: string }} host
 */
function hostOf(stack, host) {
  return { host, bearer: stack.bearer };
}

/**
 * @param {string} token
 * @param {string} session
 */
function bearerReq(token, session) {
  return {
    headers: {
      authorization: `Bearer ${token}`,
      'mcp-session-id': session,
    },
  };
}

/**
 * @param {Awaited<ReturnType<typeof openStack>>} stack
 * @param {string} project
 * @param {number} count
 * @param {string} status
 */
/**
 * @param {Awaited<ReturnType<typeof openStack>>} stack
 * @param {string} session
 */
async function staticSubscriber(stack, session) {
  const sub = await resolveSubscriber(bearerReq(stack.bearer, session), stack.host.ctx);
  if (!sub) throw new Error('no subscriber');
  return sub;
}

/**
 * @param {Awaited<ReturnType<typeof openStack>>} stack
 * @param {string} sub
 */
function drain(stack, sub) {
  return stack.host.ctx.watchEngine.take(sub, {}).events;
}

/**
 * @param {Awaited<ReturnType<typeof openStack>>} stack
 * @param {string} kind
 * @param {string} target
 */
function baselinedFlag(stack, kind, target) {
  const row = stack.host.ctx.sql.prepare(
    'SELECT baselined FROM mcp_watches WHERE kind = ? AND target = ?',
  ).get(kind, target);
  return row ? Number(row.baselined) : null;
}

/**
 * @param {Awaited<ReturnType<typeof openStack>>} stack
 * @param {string} subscriber
 * @param {string} kind
 * @param {string} target
 */
function watchBaseline(stack, subscriber, kind, target) {
  const row = stack.host.ctx.sql.prepare(
    'SELECT baselined FROM mcp_watches WHERE subscriber = ? AND kind = ? AND target = ?',
  ).get(subscriber, kind, target);
  return row ? Number(row.baselined) : null;
}

/**
 * @param {Awaited<ReturnType<typeof openStack>>} stack
 * @param {string} subscriber
 * @param {string} taskId
 */
function seenTask(stack, subscriber, taskId) {
  return stack.host.ctx.sql.prepare(`
    SELECT s.target AS target
    FROM mcp_watch_seen s
    JOIN mcp_watches w ON w.id = s.watch_id
    WHERE w.subscriber = ? AND s.target_kind = 'task' AND s.target = ?
  `).get(subscriber, taskId);
}

/**
 * @param {Awaited<ReturnType<typeof openStack>>} stack
 */
/**
 * @param {{ ctx: { kanban: { listBoard: () => Promise<unknown[]> } } }} host
 * @param {string} taskId
 */
function showPr(host, taskId) {
  const board = host.ctx.kanban.listBoard.bind(host.ctx.kanban);
  host.ctx.kanban.listBoard = async () => {
    const rows = await board();
    if (!Array.isArray(rows)) return [];
    for (const row of rows) {
      if (row && typeof row === 'object' && row.id === taskId) {
        /** @type {{ links?: { url: string }[] }} */ (row).links = [{ url: PR_URL }];
      }
    }
    return rows;
  };
}

/**
 * @param {{ ctx: { watchEngine: { take: (sub: string, opts: object) => { events: object[] } } } }} host
 * @param {string} sub
 */
function prReady(host, sub) {
  return host.ctx.watchEngine.take(sub, {}).events.filter((event) => event.spoken === 'PR prête à relire.');
}

/**
 * @param {{ ctx: { sql: { prepare: (sql: string) => { get: (...args: unknown[]) => { status?: string } | undefined } } } }} host
 * @param {string} taskId
 */
function prSeen(host, taskId) {
  return host.ctx.sql.prepare(
    `SELECT status FROM mcp_watch_seen WHERE target_kind = 'pr' AND target = ?`,
  ).get(taskId);
}

function detailReads(stack) {
  return stack.daemon.requests.filter((row) => row.method === 'GET' && /^\/api\/tasks\/[^/]+$/.test(row.path)).length;
}

/**
 * @param {Awaited<ReturnType<typeof openStack>>} stack
 * @param {string} id
 * @param {string} project
 * @param {string} status
 * @param {{ title?: string, blocked_reason?: string | null, done_comment?: string | null, created_at?: number }} [extra]
 */
function putTask(stack, id, project, status, extra = {}) {
  const stamp = extra.created_at ?? 100;
  stack.daemon.tasks.set(id, {
    id,
    title: extra.title || id,
    description: '',
    status,
    agent_name: `${project}.coder`,
    project,
    type: 'chore',
    priority: 1,
    deps: '[]',
    base_branch: null,
    blocked_reason: extra.blocked_reason ?? null,
    done_comment: extra.done_comment ?? null,
    created_at: stamp,
    updated_at: stamp,
  });
}

function seedTasks(stack, project, count, status) {
  for (let i = 0; i < count; i += 1) {
    const id = `${project}old${String(i).padStart(4, '0')}`;
    stack.daemon.tasks.set(id, {
      id,
      title: `Old ${i}`,
      description: '',
      status,
      agent_name: `${project}.coder`,
      project,
      type: 'chore',
      priority: 1,
      deps: '[]',
      base_branch: null,
      blocked_reason: null,
      done_comment: null,
      created_at: 100 + i,
      updated_at: 100 + i,
    });
  }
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
async function listTools(stack) {
  const response = await fetch(`${stack.host.baseUrl}/api/plugins/timon-mcp/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${stack.bearer}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  const text = await response.text();
  return { httpStatus: response.status, text, body: JSON.parse(text) };
}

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

/**
 * @param {import('node:test').TestContext} t
 * @param {{ on: string[], channel: string } | null} alert
 */
async function openRacingWatch(t, alert) {
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const stack = await openStack(t, {
    sleep: async () => {},
    env: webhookEnv(receiver.url),
  });
  const sub = await staticSubscriber(stack, 'race');
  putTask(stack, 'raceopen01', 'alpha', 'IN_PROGRESS', { title: 'Race' });
  stack.host.ctx.watchEngine.note(sub, {
    kind: 'project',
    target: 'alpha',
    label: '',
    project: 'alpha',
  }, alert);
  await stack.host.pollWatch();
  assert.deepEqual(drain(stack, sub), []);
  stack.daemon.tasks.get('raceopen01').status = 'DONE';
  const hold = holdNextRead(stack);
  t.after(() => hold.release());
  const poll = stack.host.pollWatch();
  await hold.untilHeld();
  return { stack, sub, receiver, hold, poll };
}

/**
 * @param {Awaited<ReturnType<typeof openStack>>} stack
 */
function holdNextRead(stack) {
  /** @type {(value?: unknown) => void} */
  let open = () => {};
  const gate = new Promise((resolve) => { open = resolve; });
  const source = stack.host.ctx.watchSource.bind(stack.host.ctx);
  let held = false;
  let released = false;
  stack.host.ctx.watchSource = async (hint) => {
    if (!held) {
      held = true;
      await gate;
    }
    return source(hint);
  };
  return {
    release() {
      if (released) return;
      released = true;
      open();
    },
    async untilHeld() {
      for (let i = 0; i < 100 && !held; i += 1) {
        await new Promise((resolve) => { setTimeout(resolve, 10); });
      }
      if (!held) throw new Error('the daemon read did not start');
    },
  };
}

/**
 * @param {Awaited<ReturnType<typeof openStack>>} stack
 */
function emitRows(stack) {
  return stack.host.ctx.sql.prepare('SELECT dedup_key, push FROM mcp_watch_emit').all();
}

async function startHoldingReceiver() {
  /** @type {Array<{ url: string, body: string, headers: import('node:http').IncomingHttpHeaders }>} */
  const requests = [];
  let opened = false;
  let released = false;
  /** @type {(value?: unknown) => void} */
  let open = () => {};
  const gate = new Promise((resolve) => { open = resolve; });
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({
      url: req.url || '',
      body: Buffer.concat(chunks).toString('utf8'),
      headers: req.headers,
    });
    if (!opened) {
      opened = true;
      await gate;
    }
    if (!res.writableEnded) {
      res.writeHead(204);
      res.end();
    }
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
    release() {
      if (released) return;
      released = true;
      open();
    },
    async untilRequested() {
      for (let i = 0; i < 100 && requests.length < 1; i += 1) {
        await new Promise((resolve) => { setTimeout(resolve, 10); });
      }
      if (requests.length < 1) throw new Error('the webhook did not start');
    },
    close() {
      if (!released) {
        released = true;
        open();
      }
      return new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      });
    },
  };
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
