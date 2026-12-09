import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply } from '../../lib/index.js';
import { APPROVAL_MESSAGE, BEARER_SECRET } from '../../lib/constants.js';
import { DOCTRINE_FILE_ENV, DOCTRINE_SUMMARY } from '../../lib/mcp/doctrine.js';
import { INSTRUCTIONS } from '../../lib/mcp/index.js';
import { assertHermesHandshake } from '../helpers/hermes-handshake.js';
import {
  createFakeCtx,
  PluginMissionError,
  PluginPolicyError,
  PluginTaskError,
  requestContext,
} from '../helpers/fake-ctx.js';

const PLUGIN = 'timon-mcp';
const BEARER = randomBytes(32).toString('base64url');
const PUBLIC = 'https://mcp.example';
const CHALLENGE = `Bearer resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource"`;

test('initialize negotiates a supported version and answers an unknown one with the latest', async (t) => {
  const ctx = await open(t);
  const current = await post(ctx, rpc('initialize', client('2025-06-18')));
  assert.equal(current.response.status, 200);
  assert.match(current.response.headers.get('content-type') || '', /application\/json/);
  assert.equal(current.json.result.protocolVersion, '2025-06-18');
  assert.equal(current.json.result.serverInfo.name, PLUGIN);
  assert.equal(current.json.result.instructions, INSTRUCTIONS);
  assert.equal(current.response.headers.get('mcp-session-id'), null);

  const previous = await post(ctx, rpc('initialize', client('2025-03-26')));
  assert.equal(previous.json.result.protocolVersion, '2025-03-26');

  const unknown = await post(ctx, rpc('initialize', client('1999-01-01')));
  assert.equal(unknown.response.status, 200);
  assert.equal(unknown.json.error, undefined);
  assert.equal(unknown.json.result.protocolVersion, '2025-06-18');

  const missing = await post(ctx, rpc('initialize', { capabilities: {}, clientInfo: { name: 't', version: '0' } }));
  assert.equal(missing.json.error.code, -32602);
});

test('Hermes initialize negotiates from the body and the header applies afterwards', async (t) => {
  const ctx = await open(t);
  await assertHermesHandshake(async (body, headers = {}) => {
    const sent = await post(ctx, body, headers);
    return { status: sent.response.status, json: sent.json };
  });

  const note = await post(ctx, { jsonrpc: '2.0', method: 'notifications/initialized' }, {
    'mcp-protocol-version': '2026-07-28',
  });
  assert.equal(note.response.status, 400);
  assert.equal(note.json.error.code, -32600);
});

test('an unsupported MCP-Protocol-Version header is rejected and a session id is optional', async (t) => {
  const ctx = await open(t);
  const rejected = await post(ctx, rpc('ping'), { 'mcp-protocol-version': '1999-01-01' });
  assert.equal(rejected.response.status, 400);
  assert.equal(rejected.json.error.code, -32600);

  const accepted = await post(ctx, rpc('ping'), { 'mcp-protocol-version': '2025-03-26', 'mcp-session-id': 'optional' });
  assert.equal(accepted.response.status, 200);
  assert.deepEqual(accepted.json.result, {});
  assert.equal(accepted.response.headers.get('mcp-session-id'), null);
});

test('notifications get an empty 202, and GET or DELETE are refused', async (t) => {
  const ctx = await open(t);
  const note = await post(ctx, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(note.response.status, 202);
  assert.equal(note.text, '');

  const root = `${ctx.baseUrl}/api/plugins/${PLUGIN}/mcp`;
  const got = await fetch(root);
  assert.equal(got.status, 405);
  assert.match(got.headers.get('allow') || '', /POST/);
  assert.equal((await got.json()).error, 'method_not_allowed');

  const deleted = await fetch(root, { method: 'DELETE' });
  assert.equal(deleted.status, 405);

  const batch = await post(ctx, [rpc('ping'), rpc('ping', undefined, 2)]);
  assert.equal(batch.response.status, 400);
  assert.equal(batch.json.error.code, -32600);
});

test('a request without a token is rejected', async (t) => {
  const ctx = await open(t);
  const response = await fetch(`${ctx.baseUrl}/api/plugins/${PLUGIN}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(rpc('ping')),
  });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get('www-authenticate'), CHALLENGE);
  const body = await response.json();
  assert.deepEqual(body, { error: 'unauthorized', message: 'authentication required' });
});

test('tools/list returns exactly the plugin tools, each with a strict schema', async (t) => {
  const ctx = await open(t);
  const listed = await post(ctx, rpc('tools/list'));
  const names = listed.json.result.tools.map((tool) => tool.name);
  assert.deepEqual(names, [
    'ask_main', 'get_reply', 'wait', 'list_missions', 'list_tasks', 'create_task', 'fonctionnement',
    'get_updates', 'list_watches', 'unwatch', 'watch', 'set_alert', 'clear_alert', 'list_alerts', 'watch_until',
  ]);
  for (const tool of listed.json.result.tools) {
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(typeof tool.annotations.readOnlyHint, 'boolean');
    assert.equal(typeof tool.annotations.destructiveHint, 'boolean');
    assert.equal(typeof tool.annotations.idempotentHint, 'boolean');
  }
  assert.equal(ctx.state.calls.length, 0);
});

test('initialize carries the Timon doctrine summary that delegation needs', async (t) => {
  const ctx = await open(t);
  const { instructions } = (await post(ctx, rpc('initialize', client('2025-06-18')))).json.result;
  assert.equal(instructions.includes(DOCTRINE_SUMMARY), true);
  for (const phrase of [
    'workspace → projet → lot → session', '`_main`', '`.main`', '`.coder`', 'un seul Kanban',
    'permanent', 'éphémère', 'Réalisé', 'Action en cours', 'Plan', '`fonctionnement`',
  ]) {
    assert.equal(instructions.includes(phrase), true, phrase);
  }
  assert.equal(ctx.state.calls.length, 0);
});

test('fonctionnement returns the full doctrine file, or the summary when it is missing', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'timon-mcp-doctrine-'));
  const previous = process.env[DOCTRINE_FILE_ENV];
  t.after(() => {
    if (previous === undefined) delete process.env[DOCTRINE_FILE_ENV];
    else process.env[DOCTRINE_FILE_ENV] = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  const file = join(dir, 'doctrine.md');
  const text = `# Doctrine ${randomBytes(6).toString('hex')}\n\nUn Kanban par workspace.\n`;
  writeFileSync(file, text);
  process.env[DOCTRINE_FILE_ENV] = file;
  const ctx = await open(t);
  const full = await post(ctx, rpc('tools/call', { name: 'fonctionnement', arguments: {} }));
  assert.equal(full.json.result.isError, false);
  assert.deepEqual(full.json.result.structuredContent, { complete: true, summary: DOCTRINE_SUMMARY, doctrine: text });
  assert.equal(JSON.stringify(full.json).includes(dir), false);

  process.env[DOCTRINE_FILE_ENV] = join(dir, 'absent.md');
  const missing = payload((await post(ctx, rpc('tools/call', { name: 'fonctionnement', arguments: {} }))).json);
  assert.equal(missing.complete, false);
  assert.equal(missing.doctrine, null);
  assert.equal(missing.summary, DOCTRINE_SUMMARY);
  assert.equal(JSON.stringify(missing).includes(dir), false);

  const huge = join(dir, 'huge.md');
  writeFileSync(huge, Buffer.alloc(200_001, 0x61));
  process.env[DOCTRINE_FILE_ENV] = huge;
  const oversized = payload((await post(ctx, rpc('tools/call', { name: 'fonctionnement', arguments: {} }))).json);
  assert.equal(oversized.complete, false);
  assert.equal(oversized.doctrine, null);

  process.env[DOCTRINE_FILE_ENV] = dir;
  const directory = payload((await post(ctx, rpc('tools/call', { name: 'fonctionnement', arguments: {} }))).json);
  assert.equal(directory.complete, false);

  const refused = await post(ctx, rpc('tools/call', { name: 'fonctionnement', arguments: { path: file } }));
  assert.equal(refused.json.error.code, -32602);
  assert.equal(ctx.state.calls.length, 0);
});

test('an unknown tool is refused without calling a facade', async (t) => {
  const ctx = await open(t);
  const refused = await post(ctx, rpc('tools/call', { name: 'kill_mission', arguments: { mission_id: 'x' } }));
  assert.equal(refused.response.status, 200);
  assert.equal(refused.json.result.isError, true);
  assert.equal(refused.json.result.content[0].text, 'unknown tool');
  assert.equal(ctx.state.calls.length, 0);

  const extra = await post(ctx, rpc('tools/call', { name: 'ask_main', arguments: { message: 'bonjour', agent: 'other' } }));
  assert.equal(extra.json.error.code, -32602);
  assert.equal(ctx.state.calls.length, 0);
});

test('a foreign Origin is refused and the same host is accepted', async (t) => {
  const ctx = await open(t);
  const foreign = await post(ctx, rpc('ping'), { origin: 'http://evil.example' });
  assert.equal(foreign.response.status, 403);
  assert.equal(foreign.json.error, 'forbidden_origin');
  assert.equal(ctx.state.calls.length, 0);

  const port = new URL(ctx.baseUrl).port;
  const same = await post(ctx, rpc('ping'), { origin: `http://127.0.0.1:${port}` });
  assert.equal(same.response.status, 200);
});

test('ask_main spawns _main or <project>.main and never an arbitrary agent', async (t) => {
  const ctx = await open(t);
  const before = ctx.state.calls.length;
  const started = await post(ctx, rpc('tools/call', { name: 'ask_main', arguments: { message: 'bonjour' } }));
  const body = payload(started.json);
  assert.equal(body.agent, '_main');
  assert.equal(body.status, 'running');
  assert.equal(typeof body.mission_id, 'string');
  const spawned = callsSince(ctx, before).filter((call) => call.method === 'spawn');
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].args[0], { agent: '_main', mission: 'bonjour' });

  const project = await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: 'suite', project: 'facturation' },
  }));
  assert.equal(payload(project.json).agent, 'facturation.main');
  const second = ctx.state.calls.filter((call) => call.method === 'spawn').at(-1);
  assert.deepEqual(second.args[0], { agent: 'facturation.main', mission: 'suite' });

  const mark = ctx.state.calls.length;
  for (const projectName of ['Facturation', 'a.b', '_main', '../pilot']) {
    const refused = await post(ctx, rpc('tools/call', {
      name: 'ask_main',
      arguments: { message: 'non', project: projectName },
    }));
    assert.equal(refused.json.error.code, -32602, projectName);
  }
  assert.equal(ctx.state.calls.length, mark);
});

test('ask_main with mission_id sends, and turn or process errors stay tool errors', async (t) => {
  const ctx = await open(t);
  const started = payload((await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: 'bonjour' },
  }))).json);
  const before = ctx.state.calls.length;
  const sent = await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: 'suite', mission_id: started.mission_id },
  }));
  const body = payload(sent.json);
  assert.equal(body.mission_id, started.mission_id);
  assert.equal(body.agent, '_main');
  const during = callsSince(ctx, before);
  assert.equal(during.some((call) => call.method === 'spawn'), false);
  const send = during.find((call) => call.method === 'send');
  assert.deepEqual(send.args, [started.mission_id, 'suite']);

  ctx.missions.send = async () => {
    throw new PluginMissionError('turn_in_progress', 'a turn is in progress');
  };
  const busy = await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: 'encore', mission_id: started.mission_id },
  }));
  assert.equal(busy.response.status, 200);
  assert.equal(busy.json.result.isError, true);
  assert.match(busy.json.result.content[0].text, /turn is in progress/);

  ctx.missions.send = async () => {
    throw new PluginMissionError('not_running', 'no process');
  };
  const dead = await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: 'encore', mission_id: started.mission_id },
  }));
  assert.equal(dead.response.status, 200);
  assert.match(dead.json.result.content[0].text, /no running process/);
});

test('facade calls from the route are outside the request store', async (t) => {
  const ctx = await open(t);
  const before = ctx.state.calls.length;
  await post(ctx, rpc('tools/call', { name: 'ask_main', arguments: { message: 'bonjour' } }));
  const during = callsSince(ctx, before);
  assert.ok(during.some((call) => call.facade === 'missions' && call.method === 'spawn'));
  for (const call of during) assert.equal(call.store, null);

  await requestContext.run({ scope: 'request' }, () => ctx.missions.list());
  assert.equal(ctx.state.calls.at(-1).store.scope, 'request');
});

test('spawn policy and kanban spawn_policy are readable tool errors, once', async (t) => {
  const ctx = await open(t);
  ctx.missions.spawn = async () => {
    throw new PluginPolicyError('timon-mcp', 'spawn', 'unsigned plugin');
  };
  const refused = await post(ctx, rpc('tools/call', { name: 'ask_main', arguments: { message: 'bonjour' } }));
  assert.equal(refused.response.status, 200);
  assert.equal(refused.json.result.isError, true);
  assert.equal(refused.json.result.content[0].text, APPROVAL_MESSAGE);
  assert.equal(ctx.state.calls.filter((call) => call.method === 'spawn').length, 1);
  assert.equal(ctx.state.logs.some((entry) => String(entry.message).startsWith('mcp: tool failed')), false);

  ctx.kanban.add = async () => {
    throw new PluginTaskError('forbidden', 'needs approval', 'spawn_policy');
  };
  const task = await post(ctx, rpc('tools/call', {
    name: 'create_task',
    arguments: { project: 'facturation', title: 'Relire', description: 'le devis' },
  }));
  assert.equal(task.response.status, 200);
  assert.equal(task.json.result.isError, true);
  assert.equal(task.json.result.content[0].text, APPROVAL_MESSAGE);
  assert.equal(ctx.state.calls.filter((call) => call.method === 'add').length, 1);
});

test('get_reply returns summary and state when the message body is not readable', async (t) => {
  const ctx = await open(t);
  const prompt = `prompt-${Date.now()}`;
  const started = payload((await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: prompt },
  }))).json);
  const mission = await ctx.missions.get(started.mission_id);
  mission.messages = [];
  mission.summary = 'résumé court';
  const reply = payload((await post(ctx, rpc('tools/call', {
    name: 'get_reply',
    arguments: { mission_id: started.mission_id },
  }))).json);
  assert.equal(reply.message, null);
  assert.equal(reply.summary, 'résumé court');
  assert.equal(reply.status, 'running');
  assert.equal(reply.mission_id, started.mission_id);
  assert.equal(JSON.stringify(reply).includes(prompt), false);

  mission.messages = [{ text: 'réponse du pilote' }];
  const withMessage = payload((await post(ctx, rpc('tools/call', {
    name: 'get_reply',
    arguments: { mission_id: started.mission_id },
  }))).json);
  assert.equal(withMessage.message, 'réponse du pilote');

  const missing = await post(ctx, rpc('tools/call', { name: 'get_reply', arguments: { mission_id: 'absent' } }));
  assert.equal(missing.response.status, 200);
  assert.equal(missing.json.result.isError, true);
  assert.match(missing.json.result.content[0].text, /not found/);
});

test('list_missions hides the prompt and list_tasks hides the description', async (t) => {
  const ctx = await open(t);
  const prompt = `secret-prompt-${Date.now()}`;
  await post(ctx, rpc('tools/call', { name: 'ask_main', arguments: { message: prompt } }));
  const missions = payload((await post(ctx, rpc('tools/call', {
    name: 'list_missions',
    arguments: { status: 'running', limit: 10 },
  }))).json);
  assert.equal(missions.missions.length, 1);
  assert.deepEqual(Object.keys(missions.missions[0]).sort(), ['agent_name', 'ended_at', 'id', 'started_at', 'status', 'title']);
  assert.equal(JSON.stringify(missions).includes(prompt), false);

  const brief = `secret-brief-${Date.now()}`;
  const created = payload((await post(ctx, rpc('tools/call', {
    name: 'create_task',
    arguments: { project: 'facturation', title: 'Relire', description: brief },
  }))).json);
  assert.equal(created.agent, 'facturation.main');
  assert.equal(created.type, 'chore');
  assert.equal(created.status, 'PENDING');
  const added = ctx.state.calls.filter((call) => call.method === 'add').at(-1);
  assert.deepEqual(added.args[0], {
    project: 'facturation',
    title: 'Relire',
    description: brief,
    agent: 'facturation.main',
    type: 'chore',
  });

  const refused = await post(ctx, rpc('tools/call', {
    name: 'create_task',
    arguments: { project: 'facturation', title: 'Relire', description: brief, model: 'sonnet', pipeline: 'full' },
  }));
  assert.equal(refused.json.error.code, -32602);
  assert.equal(ctx.state.calls.filter((call) => call.method === 'add').length, 1);

  const tasks = payload((await post(ctx, rpc('tools/call', {
    name: 'list_tasks',
    arguments: { project: 'facturation', status: 'PENDING' },
  }))).json);
  assert.equal(tasks.tasks.length, 1);
  assert.equal(tasks.tasks[0].id, created.id);
  assert.equal(Object.hasOwn(tasks.tasks[0], 'description'), false);
  assert.equal(JSON.stringify(tasks).includes(brief), false);
});

test('wait returns immediately when the mission is finished and bounds a running one', async (t) => {
  const ctx = await open(t);
  const started = payload((await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: 'bonjour' },
  }))).json);
  const mission = await ctx.missions.get(started.mission_id);
  mission.status = 'completed';
  mission.summary = 'fait';
  const fastStart = Date.now();
  const fast = payload((await post(ctx, rpc('tools/call', {
    name: 'wait',
    arguments: { mission_id: started.mission_id, timeout_s: 5 },
  }))).json);
  assert.equal(fast.done, true);
  assert.equal(fast.summary, 'fait');
  assert.ok(Date.now() - fastStart < 1000);

  mission.status = 'running';
  const slowStart = Date.now();
  const slow = payload((await post(ctx, rpc('tools/call', {
    name: 'wait',
    arguments: { mission_id: started.mission_id, timeout_s: 0.2 },
  }))).json);
  const elapsed = Date.now() - slowStart;
  assert.equal(slow.done, false);
  assert.equal(slow.status, 'running');
  assert.ok(elapsed >= 150, `elapsed ${elapsed}`);
  assert.ok(elapsed < 1500, `elapsed ${elapsed}`);
});

test('wait is done from daemon events when the mission row has no turn flags', async (t) => {
  const ctx = await open(t);
  const prompt = `prompt-${Date.now()}`;
  const started = payload((await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: prompt },
  }))).json);
  const mission = ctx.state.missions.get(started.mission_id);
  mission.status = 'running';
  mission.messages = [];
  delete mission.turn_complete;
  delete mission.turn_active;
  delete mission.liveness;
  delete mission.events;
  assert.equal(mission.turn_complete, undefined);
  assert.equal(mission.events, undefined);
  emitChat(ctx, started.mission_id);
  ctx.state.emit('turn_complete', { missionId: started.mission_id, outcome: 'completed' });
  const start = Date.now();
  const body = payload((await post(ctx, rpc('tools/call', {
    name: 'wait',
    arguments: { mission_id: started.mission_id, timeout_s: 5 },
  }))).json);
  assert.equal(body.done, true);
  assert.equal(body.status, 'running');
  assert.equal(body.message, 'pong');
  assert.equal(JSON.stringify(body).includes(prompt), false);
  assert.equal(JSON.stringify(body).includes('NEWER PROMPT'), false);
  assert.equal(JSON.stringify(body).includes('HIDDEN THOUGHT'), false);
  assert.equal(JSON.stringify(body).includes('TOOL OUTPUT'), false);
  assert.equal(JSON.stringify(body).includes('older answer'), false);
  assert.ok(Date.now() - start < 1000);

  mission.turn_active = true;
  const still = payload((await post(ctx, rpc('tools/call', {
    name: 'wait',
    arguments: { mission_id: started.mission_id, timeout_s: 0.2 },
  }))).json);
  assert.equal(still.done, false);
  assert.equal(still.message, 'pong');
});

test('wait is done from host turn flags without a transcript on the row', async (t) => {
  const ctx = await open(t);
  const started = payload((await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: 'bonjour' },
  }))).json);
  const mission = ctx.state.missions.get(started.mission_id);
  mission.status = 'running';
  mission.turn_complete = true;
  mission.turn_active = false;
  mission.liveness = 'idle';
  mission.messages = [{ text: 'pong' }];
  delete mission.events;
  const byFlag = payload((await post(ctx, rpc('tools/call', {
    name: 'wait',
    arguments: { mission_id: started.mission_id, timeout_s: 5 },
  }))).json);
  assert.equal(byFlag.done, true);
  assert.equal(byFlag.message, 'pong');

  mission.turn_complete = false;
  mission.liveness = 'turn_done';
  const byLiveness = payload((await post(ctx, rpc('tools/call', {
    name: 'wait',
    arguments: { mission_id: started.mission_id, timeout_s: 5 },
  }))).json);
  assert.equal(byLiveness.done, true);
  assert.equal(byLiveness.message, 'pong');
});

test('wait keeps polling a finished turn until the assistant text appears', async (t) => {
  const ctx = await open(t);
  const started = payload((await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: 'bonjour' },
  }))).json);
  const mission = ctx.state.missions.get(started.mission_id);
  mission.status = 'running';
  mission.turn_complete = true;
  mission.turn_active = false;
  mission.messages = [];
  let reads = 0;
  ctx.missions.assistantText = async () => {
    reads += 1;
    return reads === 1 ? null : 'pong';
  };
  const body = payload((await post(ctx, rpc('tools/call', {
    name: 'wait',
    arguments: { mission_id: started.mission_id, timeout_s: 5 },
  }))).json);
  assert.equal(body.done, true);
  assert.equal(body.status, 'running');
  assert.equal(body.message, 'pong');
  assert.ok(reads >= 2);

  reads = 0;
  mission.status = 'completed';
  ctx.missions.assistantText = async () => {
    reads += 1;
    return null;
  };
  const fastStart = Date.now();
  const fast = payload((await post(ctx, rpc('tools/call', {
    name: 'wait',
    arguments: { mission_id: started.mission_id, timeout_s: 5 },
  }))).json);
  assert.equal(fast.done, true);
  assert.equal(fast.message, null);
  assert.equal(reads, 1);
  assert.ok(Date.now() - fastStart < 1000);
});

test('get_reply returns the assistant text from daemon events and not the prompt', async (t) => {
  const ctx = await open(t);
  const prompt = `prompt-${Date.now()}`;
  const started = payload((await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: prompt },
  }))).json);
  const mission = ctx.state.missions.get(started.mission_id);
  mission.messages = [];
  delete mission.events;
  let tails = 0;
  ctx.missions.assistantText = async () => {
    tails += 1;
    return 'from-the-host';
  };
  ctx.state.emit('event', {
    missionId: 'someone-else',
    type: 'assistant',
    payload: { message: { content: [{ type: 'text', text: 'SECRET OTHER' }] } },
  });
  emitChat(ctx, started.mission_id);
  const reply = payload((await post(ctx, rpc('tools/call', {
    name: 'get_reply',
    arguments: { mission_id: started.mission_id },
  }))).json);
  assert.equal(reply.message, 'pong');
  assert.equal(tails, 0);
  assert.equal(JSON.stringify(reply).includes(prompt), false);
  assert.equal(JSON.stringify(reply).includes('NEWER PROMPT'), false);
  assert.equal(JSON.stringify(reply).includes('SECRET OTHER'), false);
  assert.equal(ctx.state.logs.some((entry) => String(entry.message).includes(prompt)), false);
});

test('get_reply reads the host tail when the daemon sent no transcript event', async (t) => {
  const ctx = await open(t);
  const prompt = `prompt-${Date.now()}`;
  const started = payload((await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: prompt },
  }))).json);
  const mission = ctx.state.missions.get(started.mission_id);
  mission.messages = [];
  delete mission.events;
  ctx.missions.assistantText = async () => `${'é'.repeat(20_001)}`;
  const bounded = payload((await post(ctx, rpc('tools/call', {
    name: 'get_reply',
    arguments: { mission_id: started.mission_id },
  }))).json);
  assert.equal(bounded.message.length, 20_000);
  assert.equal(bounded.message.includes(prompt), false);

  ctx.missions.assistantText = async () => {
    const err = new Error(`${prompt} /secret/tail`);
    err.name = 'DaemonCallError';
    throw err;
  };
  const second = payload((await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: prompt },
  }))).json);
  const missed = payload((await post(ctx, rpc('tools/call', {
    name: 'get_reply',
    arguments: { mission_id: second.mission_id },
  }))).json);
  assert.equal(missed.message, null);
  const transcript = ctx.state.logs.filter((entry) => String(entry.message).startsWith('mcp: transcript'));
  assert.deepEqual(transcript.map((entry) => entry.message), ['mcp: transcript read failed (DaemonCallError)']);
  assert.equal(ctx.state.logs.some((entry) => String(entry.message).includes(prompt)), false);
  assert.equal(ctx.state.logs.some((entry) => String(entry.message).includes('/secret')), false);
});

test('ask_main does not retry a free-account refusal inside the request', async (t) => {
  const ctx = await open(t);
  const prompt = 'réponds pong, ne lance rien';
  ctx.missions.spawn = async () => {
    const err = new Error(`${prompt} /secret/owner`);
    err.name = 'LicenseCapabilityError';
    err.code = 'free_account_restricted';
    throw err;
  };
  const before = ctx.state.calls.length;
  const sent = await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: prompt, project: 'timon-mcp' },
  }));
  assert.equal(sent.json.error, undefined);
  assert.equal(sent.json.result.isError, true);
  assert.equal(sent.json.result.content[0].text, 'The daemon refused this mission for the plugin account.');
  const spawns = callsSince(ctx, before).filter((call) => call.method === 'spawn');
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].store, null);
  assert.equal(callsSince(ctx, before).some((call) => call.store && call.store.scope === 'request'), false);
  assert.equal(JSON.stringify(sent.json).includes('/secret'), false);
  assert.equal(ctx.state.logs.some((entry) => String(entry.message).includes(prompt)), false);
  assert.deepEqual(
    ctx.state.logs.filter((entry) => String(entry.message).startsWith('mcp:')).map((entry) => entry.message),
    ['mcp: free account refused (LicenseCapabilityError)'],
  );
  assert.equal(ctx.state.missions.size, 0);
});

test('a free-account refusal does not create a null-owner mission', async (t) => {
  const ctx = await open(t);
  const created = [];
  ctx.missions.spawn = async () => {
    const store = requestContext.getStore();
    if (store == null) {
      const err = new Error('licence');
      err.name = 'LicenseCapabilityError';
      err.code = 'free_account_restricted';
      throw err;
    }
    const mission = { id: 'null-owner', owner: null, status: 'running', messages: [] };
    created.push(mission);
    ctx.state.missions.set(mission.id, mission);
    return mission.id;
  };
  const sent = await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: 'réponds pong, ne lance rien' },
  }));
  assert.equal(sent.json.result.isError, true);
  assert.equal(sent.json.result.content[0].text, 'The daemon refused this mission for the plugin account.');
  assert.equal(created.length, 0);
  assert.equal(ctx.state.missions.size, 0);
  assert.equal([...ctx.state.missions.values()].some((row) => row.owner == null && row.id), false);
});

test('ask_main sends on the pump and does not call send from the anonymous request', async (t) => {
  const ctx = await open(t);
  const started = payload((await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: 'bonjour' },
  }))).json);
  ctx.missions.send = async () => {
    if (requestContext.getStore() != null) {
      throw new PluginMissionError('forbidden', 'an authenticated caller is required');
    }
    return { resumed: false };
  };
  const before = ctx.state.calls.length;
  const follow = await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: 'suite', mission_id: started.mission_id },
  }));
  assert.equal(follow.json.error, undefined);
  assert.equal(follow.json.result.isError, false);
  const sends = callsSince(ctx, before).filter((call) => call.method === 'send');
  assert.equal(sends.length, 1);
  assert.equal(sends[0].store, null);

  ctx.missions.send = async () => {
    if (requestContext.getStore() == null) {
      throw new PluginMissionError('not_found', 'mission not found');
    }
    throw new PluginMissionError('forbidden', 'an authenticated caller is required');
  };
  const mark = ctx.state.calls.length;
  const hidden = await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: 'suite', mission_id: 'not-ours' },
  }));
  assert.equal(hidden.json.result.isError, true);
  assert.match(hidden.json.result.content[0].text, /not found/);
  const hiddenSends = callsSince(ctx, mark).filter((call) => call.method === 'send');
  assert.equal(hiddenSends.length, 1);
  assert.equal(hiddenSends[0].store, null);
});

test('a repeated free-account refusal is a fixed tool error', async (t) => {
  const ctx = await open(t);
  const prompt = `restricted-${Date.now()}`;
  ctx.missions.spawn = async () => {
    const err = new Error(prompt);
    err.name = 'LicenseCapabilityError';
    err.code = 'free_account_restricted';
    throw err;
  };
  const refused = await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: prompt },
  }));
  assert.equal(refused.json.error, undefined);
  assert.equal(refused.json.result.isError, true);
  assert.equal(refused.json.result.content[0].text, 'The daemon refused this mission for the plugin account.');
  assert.equal(JSON.stringify(refused.json).includes(prompt), false);
  assert.deepEqual(
    ctx.state.logs.filter((entry) => String(entry.message).startsWith('mcp:')).map((entry) => entry.message),
    ['mcp: free account refused (LicenseCapabilityError)'],
  );
});

test('an unexpected tool failure is a fixed journal line', async (t) => {
  const ctx = await open(t);
  const prompt = `boom-${Date.now()}`;
  ctx.missions.spawn = async () => {
    const err = new Error(`${prompt} /home/secret`);
    err.name = 'Boom';
    throw err;
  };
  const sent = await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: prompt },
  }));
  assert.equal(sent.json.error.code, -32603);
  assert.equal(sent.json.error.message, 'internal error');
  assert.equal(JSON.stringify(sent.json).includes(prompt), false);
  assert.deepEqual(
    ctx.state.logs.filter((entry) => String(entry.message).startsWith('mcp:')).map((entry) => entry.message),
    ['mcp: tool failed (Boom)'],
  );
});

test('wait completes when turn_complete fires', async (t) => {
  const ctx = await open(t);
  const started = payload((await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: 'bonjour' },
  }))).json);
  const pending = post(ctx, rpc('tools/call', {
    name: 'wait',
    arguments: { mission_id: started.mission_id, timeout_s: 5 },
  }));
  const start = Date.now();
  await until(() => ctx.state.listeners.some((entry) => entry.kind === 'turn_complete'));
  const mission = ctx.state.missions.get(started.mission_id);
  delete mission.turn_complete;
  delete mission.events;
  ctx.state.emit('event', {
    missionId: started.mission_id,
    type: 'assistant',
    payload: { message: { content: [{ type: 'text', text: 'pong' }] } },
  });
  ctx.state.emit('turn_complete', { missionId: started.mission_id, outcome: 'completed' });
  const body = payload((await pending).json);
  assert.equal(body.done, true);
  assert.equal(body.message, 'pong');
  assert.equal(mission.turn_complete, undefined);
  assert.ok(Date.now() - start < 2000);
});

test('mission_complete drops that mission from the daemon buffer', async (t) => {
  const ctx = await open(t);
  const prompt = `prompt-${Date.now()}`;
  const started = payload((await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: prompt },
  }))).json);
  const other = payload((await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: 'autre' },
  }))).json);
  for (const id of [started.mission_id, other.mission_id]) {
    const mission = ctx.state.missions.get(id);
    mission.status = 'running';
    mission.messages = [];
    delete mission.events;
    delete mission.turn_complete;
    delete mission.liveness;
  }
  ctx.missions.assistantText = async () => null;
  emitChat(ctx, started.mission_id);
  emitChat(ctx, other.mission_id);
  const live = payload((await post(ctx, rpc('tools/call', {
    name: 'get_reply',
    arguments: { mission_id: started.mission_id },
  }))).json);
  assert.equal(live.message, 'pong');

  ctx.state.emit('mission_complete', {
    missionId: started.mission_id,
    status: 'terminated',
    exitCode: 0,
    reason: prompt,
  });
  emitChat(ctx, started.mission_id);
  const gone = payload((await post(ctx, rpc('tools/call', {
    name: 'get_reply',
    arguments: { mission_id: started.mission_id },
  }))).json);
  assert.equal(gone.message, null);
  const kept = payload((await post(ctx, rpc('tools/call', {
    name: 'get_reply',
    arguments: { mission_id: other.mission_id },
  }))).json);
  assert.equal(kept.message, 'pong');
  assert.equal(ctx.state.logs.some((entry) => String(entry.message).includes(prompt)), false);

  const ended = ctx.state.missions.get(other.mission_id);
  ended.status = 'completed';
  const once = payload((await post(ctx, rpc('tools/call', {
    name: 'get_reply',
    arguments: { mission_id: other.mission_id },
  }))).json);
  assert.equal(once.message, 'pong');
  emitChat(ctx, other.mission_id);
  const twice = payload((await post(ctx, rpc('tools/call', {
    name: 'get_reply',
    arguments: { mission_id: other.mission_id },
  }))).json);
  assert.equal(twice.message, null);
});

test('ask_main after mission_complete watches the next turn', async (t) => {
  const ctx = await open(t);
  const prompt = `prompt-${Date.now()}`;
  const started = payload((await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: prompt },
  }))).json);
  const mission = ctx.state.missions.get(started.mission_id);
  daemonRow(mission);
  ctx.missions.assistantText = async () => null;

  emitTurn(ctx, started.mission_id, 'pong');
  const first = payload((await post(ctx, rpc('tools/call', {
    name: 'get_reply',
    arguments: { mission_id: started.mission_id },
  }))).json);
  assert.equal(first.message, 'pong');
  const firstWait = payload((await post(ctx, rpc('tools/call', {
    name: 'wait',
    arguments: { mission_id: started.mission_id, timeout_s: 5 },
  }))).json);
  assert.equal(firstWait.done, true);
  assert.equal(firstWait.message, 'pong');

  ctx.state.emit('mission_complete', {
    missionId: started.mission_id,
    status: 'terminated',
    exitCode: 0,
  });
  emitTurn(ctx, started.mission_id, 'dropped');
  const gone = payload((await post(ctx, rpc('tools/call', {
    name: 'get_reply',
    arguments: { mission_id: started.mission_id },
  }))).json);
  assert.equal(gone.message, null);
  const idle = payload((await post(ctx, rpc('tools/call', {
    name: 'wait',
    arguments: { mission_id: started.mission_id, timeout_s: 0 },
  }))).json);
  assert.equal(idle.done, false);
  assert.equal(idle.message, null);

  const follow = `suite-${Date.now()}`;
  const sent = payload((await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: follow, mission_id: started.mission_id },
  }))).json);
  assert.equal(sent.mission_id, started.mission_id);
  daemonRow(mission);

  emitTurn(ctx, started.mission_id, 'second');
  const second = payload((await post(ctx, rpc('tools/call', {
    name: 'get_reply',
    arguments: { mission_id: started.mission_id },
  }))).json);
  assert.equal(second.message, 'second');
  assert.equal(JSON.stringify(second).includes(prompt), false);
  assert.equal(JSON.stringify(second).includes(follow), false);
  assert.equal(JSON.stringify(second).includes('dropped'), false);
  assert.equal(ctx.state.logs.some((entry) => String(entry.message).includes(prompt)), false);
  assert.equal(ctx.state.logs.some((entry) => String(entry.message).includes(follow)), false);

  const start = Date.now();
  const waited = payload((await post(ctx, rpc('tools/call', {
    name: 'wait',
    arguments: { mission_id: started.mission_id, timeout_s: 5 },
  }))).json);
  assert.equal(waited.done, true);
  assert.equal(waited.message, 'second');
  assert.ok(Date.now() - start < 1000);
});

test('a live ask_main clears the previous turn before the next event', async (t) => {
  const ctx = await open(t);
  const prompt = `prompt-${Date.now()}`;
  const started = payload((await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: prompt },
  }))).json);
  const mission = ctx.state.missions.get(started.mission_id);
  daemonRow(mission);
  ctx.missions.assistantText = async () => null;
  emitTurn(ctx, started.mission_id, 'pong');
  const first = payload((await post(ctx, rpc('tools/call', {
    name: 'get_reply',
    arguments: { mission_id: started.mission_id },
  }))).json);
  assert.equal(first.message, 'pong');

  const prior = ctx.missions.send;
  let refusal = 'turn_in_progress';
  ctx.missions.send = async (missionId, text) => {
    if (refusal) throw new PluginMissionError(refusal, 'refused');
    return prior(missionId, text);
  };
  for (const code of ['turn_in_progress', 'not_found', 'forbidden']) {
    refusal = code;
    const refused = await post(ctx, rpc('tools/call', {
      name: 'ask_main',
      arguments: { message: 'encore', mission_id: started.mission_id },
    }));
    assert.equal(refused.json.result.isError, true);
    const kept = payload((await post(ctx, rpc('tools/call', {
      name: 'get_reply',
      arguments: { mission_id: started.mission_id },
    }))).json);
    assert.equal(kept.message, 'pong', code);
  }

  refusal = '';
  const follow = `suite-${Date.now()}`;
  const sent = payload((await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: follow, mission_id: started.mission_id },
  }))).json);
  assert.equal(sent.mission_id, started.mission_id);
  daemonRow(mission);
  assert.equal(mission.events, undefined);
  assert.equal(mission.turn_complete, undefined);

  const start = Date.now();
  const waited = payload((await post(ctx, rpc('tools/call', {
    name: 'wait',
    arguments: { mission_id: started.mission_id, timeout_s: 0.2 },
  }))).json);
  const elapsed = Date.now() - start;
  assert.equal(waited.done, false);
  assert.equal(waited.message, null);
  assert.ok(elapsed >= 150, `elapsed ${elapsed}`);
  assert.ok(elapsed < 1500, `elapsed ${elapsed}`);
  assert.equal(JSON.stringify(waited).includes('pong'), false);
  assert.equal(JSON.stringify(waited).includes(prompt), false);
  assert.equal(JSON.stringify(waited).includes(follow), false);
});

test('get_reply does not reuse an earlier turn when the latest turn is unanswered', async (t) => {
  const ctx = await open(t);
  const started = payload((await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: 'bonjour' },
  }))).json);
  const mission = ctx.state.missions.get(started.mission_id);
  daemonRow(mission);
  mission.events = [
    {
      type: 'user',
      payload: { message: { content: [{ type: 'text', text: 'OLDER PROMPT' }] } },
    },
    {
      type: 'assistant',
      payload: { message: { content: [{ type: 'text', text: 'older answer' }] } },
    },
    {
      type: 'user',
      payload: { message: { content: [{ type: 'text', text: 'NEWER PROMPT' }] } },
    },
  ];
  ctx.missions.assistantText = async () => null;
  const reply = payload((await post(ctx, rpc('tools/call', {
    name: 'get_reply',
    arguments: { mission_id: started.mission_id },
  }))).json);
  assert.equal(reply.message, null);
  assert.equal(JSON.stringify(reply).includes('older answer'), false);
  assert.equal(JSON.stringify(reply).includes('OLDER PROMPT'), false);
  assert.equal(JSON.stringify(reply).includes('NEWER PROMPT'), false);

  mission.turn_complete = true;
  mission.turn_active = false;
  const start = Date.now();
  const waited = payload((await post(ctx, rpc('tools/call', {
    name: 'wait',
    arguments: { mission_id: started.mission_id, timeout_s: 0.25 },
  }))).json);
  assert.equal(JSON.stringify(waited).includes('older answer'), false);
  assert.equal(waited.message, null);
  assert.ok(Date.now() - start >= 150, 'wait stopped on the earlier turn');

  mission.events = [
    {
      type: 'assistant',
      payload: { message: { content: [{ type: 'text', text: 'still here' }] } },
    },
  ];
  delete mission.turn_complete;
  const scrolled = payload((await post(ctx, rpc('tools/call', {
    name: 'get_reply',
    arguments: { mission_id: started.mission_id },
  }))).json);
  assert.equal(scrolled.message, 'still here');
});

test('wait does not finish a new turn from an earlier turn_complete', async (t) => {
  const ctx = await open(t);
  const started = payload((await post(ctx, rpc('tools/call', {
    name: 'ask_main',
    arguments: { message: 'bonjour' },
  }))).json);
  const mission = ctx.state.missions.get(started.mission_id);
  daemonRow(mission);
  ctx.missions.assistantText = async () => null;

  let release = () => {};
  const hold = new Promise((resolve) => { release = resolve; });
  let reads = 0;
  const priorGet = ctx.missions.get.bind(ctx.missions);
  ctx.missions.get = async (id) => {
    reads += 1;
    if (reads > 1) await hold;
    return priorGet(id);
  };

  const pending = post(ctx, rpc('tools/call', {
    name: 'wait',
    arguments: { mission_id: started.mission_id, timeout_s: 0.4 },
  }));
  const turnListeners = () => ctx.state.listeners.filter((entry) => entry.kind === 'turn_complete').length;
  const already = turnListeners();
  await until(() => turnListeners() > already);
  emitTurn(ctx, started.mission_id, 'pong');
  ctx.state.emit('event', {
    missionId: started.mission_id,
    type: 'user',
    payload: { message: { content: [{ type: 'text', text: 'suite' }] } },
  });
  ctx.state.emit('event', {
    missionId: started.mission_id,
    type: 'assistant',
    payload: { message: { content: [{ type: 'text', text: 'partial' }] } },
  });
  release();
  const body = payload((await pending).json);
  assert.equal(body.done, false);
  assert.equal(body.message, 'partial');
  assert.equal(JSON.stringify(body).includes('pong'), false);
  assert.equal(JSON.stringify(body).includes('suite'), false);
});

/**
 * The daemon row has no chat and no turn flags. The fake `send` pushes the
 * prompt into `messages`; that is not the row.
 * @param {object} mission
 */
function daemonRow(mission) {
  mission.status = 'running';
  mission.messages = [];
  delete mission.events;
  delete mission.turn_complete;
  delete mission.turn_active;
  delete mission.liveness;
  delete mission.last_message;
}

/**
 * One turn on the bus: a user row, an assistant row, then `turn_complete`.
 * @param {{ state: { emit: Function } }} ctx
 * @param {string} missionId
 * @param {string} text
 */
function emitTurn(ctx, missionId, text) {
  ctx.state.emit('event', {
    missionId,
    type: 'user',
    payload: { message: { content: [{ type: 'text', text: 'user turn' }] } },
  });
  ctx.state.emit('event', {
    missionId,
    type: 'assistant',
    payload: { message: { content: [{ type: 'text', text }] } },
  });
  ctx.state.emit('turn_complete', { missionId, outcome: 'completed' });
}

/**
 * Delivers one transcript the way the daemon does: `type` and `payload` on
 * the event, never as fields of the mission row.
 * @param {{ state: { emit: Function } }} ctx
 * @param {string} missionId
 */
function emitChat(ctx, missionId) {
  for (const row of chatEvents()) {
    ctx.state.emit('event', { missionId, type: row.type, payload: row.payload });
  }
}

/**
 * Last turn's assistant text is `pong`. The tool result does not open a turn.
 */
function chatEvents() {
  return [
    {
      type: 'user',
      payload: { message: { content: [{ type: 'text', text: 'OLDER PROMPT' }] } },
    },
    {
      type: 'assistant',
      payload: { message: { content: [{ type: 'text', text: 'older answer' }] } },
    },
    {
      type: 'user',
      payload: { message: { content: [{ type: 'tool_result', content: 'TOOL OUTPUT' }] } },
    },
    {
      type: 'user',
      payload: { message: { content: [{ type: 'text', text: 'NEWER PROMPT' }] } },
    },
    {
      type: 'assistant',
      payload: {
        message: {
          content: [
            { type: 'thinking', thinking: 'HIDDEN THOUGHT' },
            { type: 'text', text: 'pong' },
          ],
        },
      },
    },
  ];
}

/**
 * @param {import('node:test').TestContext} t
 */
async function open(t) {
  const opened = await createFakeCtx({
    id: PLUGIN,
    secrets: { [BEARER_SECRET]: BEARER },
    settings: {
      public_url: PUBLIC,
      issuer: PUBLIC,
      resource: `${PUBLIC}/mcp`,
    },
  });
  t.after(() => opened.close());
  apply(opened.ctx);
  return Object.assign(opened, {
    missions: opened.ctx.missions,
    kanban: opened.ctx.kanban,
  });
}

/**
 * @param {{ baseUrl: string }} ctx
 * @param {object | unknown[]} body
 * @param {Record<string, string>} [headers]
 */
async function post(ctx, body, headers = {}) {
  const extra = { ...headers };
  let authorization = `Bearer ${BEARER}`;
  if (Object.prototype.hasOwnProperty.call(extra, 'authorization')) {
    authorization = extra.authorization;
    delete extra.authorization;
  }
  const sent = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...extra,
  };
  if (authorization) sent.authorization = authorization;
  const response = await fetch(`${ctx.baseUrl}/api/plugins/${PLUGIN}/mcp`, {
    method: 'POST',
    headers: sent,
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  if (text) json = JSON.parse(text);
  return { response, text, json };
}

/**
 * @param {string} method
 * @param {object} [params]
 * @param {number} [id]
 */
function rpc(method, params, id = 1) {
  const message = { jsonrpc: '2.0', id, method };
  if (params !== undefined) message.params = params;
  return message;
}

/**
 * @param {string} protocolVersion
 */
function client(protocolVersion) {
  return { protocolVersion, capabilities: {}, clientInfo: { name: 'contract', version: '0' } };
}

/**
 * @param {object} json
 */
function payload(json) {
  assert.equal(json.result.isError, false);
  let text = json.result.content[0].text;
  if (typeof text === 'string' && text.startsWith('Entre-temps :')) {
    const split = text.indexOf('\n');
    text = split >= 0 ? text.slice(split + 1) : text;
  }
  return JSON.parse(text);
}

/**
 * @param {{ state: { calls: object[] } }} ctx
 * @param {number} before
 */
function callsSince(ctx, before) {
  return ctx.state.calls.slice(before);
}

/**
 * @param {() => boolean} predicate
 */
async function until(predicate) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > 1000) throw new Error('timed out waiting for the listener');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
