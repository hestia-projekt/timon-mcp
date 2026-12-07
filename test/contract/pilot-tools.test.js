import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { APPROVAL_MESSAGE, BEARER_SECRET } from '../../lib/constants.js';
import { validateInput } from '../../lib/mcp/tools.js';
import { createDaemonClient } from '../../host/daemon.js';
import { TRIGGER_TOOLS } from '../../host/trigger-tools.js';
import { openStack } from '../helpers/standalone.js';

const MISSION = 'foreignmission01';
const TASK = 'foreigntask01';

test('every published tool sets the three MCP hints', async (t) => {
  const stack = await openStack(t);
  const listed = await call(stack, null, null, 'tools/list');
  const tools = listed.body.result.tools;
  assert.equal(tools.length, 58);
  for (const tool of tools) {
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
    assert.equal(typeof tool.annotations.readOnlyHint, 'boolean', tool.name);
    assert.equal(typeof tool.annotations.destructiveHint, 'boolean', tool.name);
    assert.equal(typeof tool.annotations.idempotentHint, 'boolean', tool.name);
    assert.equal(tool.annotations.openWorldHint, true, tool.name);
  }
  const kill = tools.find((tool) => tool.name === 'kill_mission');
  assert.equal(kill.annotations.destructiveHint, true);
  assert.equal(kill.annotations.readOnlyHint, false);
  const search = tools.find((tool) => tool.name === 'search_missions');
  assert.equal(search.annotations.readOnlyHint, true);
  assert.equal(stack.daemon.requests.length, 0);
});

test('pilot reads drop prompts, paths, and secrets', async (t) => {
  const stack = await openStack(t, { foreignId: MISSION, foreignTaskId: TASK });
  const search = await call(stack, 'search_missions', { q: 'match' });
  assert.equal(search.body.result.isError, false);
  const hit = search.body.result.structuredContent.hits[0];
  assert.equal(hit.mission_id, 'msearch0001');
  assert.equal(hit.snippet, 'a match');
  assert.equal(Object.hasOwn(hit, 'mission'), false);
  assert.equal(Object.hasOwn(hit, 'cwd'), false);
  assert.equal(search.body.result.structuredContent.progress.done, true);
  assert.equal(Object.hasOwn(search.body.result.structuredContent.progress, 'secret'), false);
  assert.equal(search.text.includes('FULL PROMPT'), false);

  const trace = await call(stack, 'get_mission_trace', { trace_id: MISSION });
  const traced = trace.body.result.structuredContent;
  assert.equal(traced.missions[0].id, 'tracemission1');
  assert.equal(Object.hasOwn(traced.missions[0], 'mission'), false);
  assert.equal(Object.hasOwn(traced.missions[0], 'cwd'), false);
  assert.equal(Object.hasOwn(traced.tasks[0], 'description'), false);
  assert.equal(Object.hasOwn(traced.spans[0], 'input'), false);
  assert.equal(Object.hasOwn(traced.spans[0], 'output'), false);
  assert.equal(Object.hasOwn(traced.spans[0], 'error'), false);
  assert.equal(Object.hasOwn(traced.spans[0], 'cwd'), false);
  assert.equal(traced.messages[0].text, 'SECRET MESSAGE BODY');
  assert.equal(trace.text.includes('FULL PROMPT'), false);
  assert.equal(trace.text.includes('/tmp/secret'), false);
  assert.equal(trace.text.includes('SPAN SECRET PAYLOAD'), false);

  const withPayload = await call(stack, 'get_mission_trace', { trace_id: MISSION, include_payload: true, span_limit: 1 });
  const span = withPayload.body.result.structuredContent.spans[0];
  assert.equal(span.input, 'SPAN SECRET PAYLOAD');
  assert.equal(span.output, 'done');
  assert.equal(Object.hasOwn(span, 'cwd'), false);
  assert.equal(withPayload.text.includes('/tmp/secret'), false);
  assert.equal(stack.daemon.requests.at(-1).search, '?span_limit=1&payload=1');

  const memory = await call(stack, 'search_memory', { q: 'rule' });
  assert.equal(memory.body.result.structuredContent.hits[0].text, 'a short rule');
  assert.equal(Object.hasOwn(memory.body.result.structuredContent.hits[0], 'file'), false);
  assert.equal(memory.text.includes('/home/secret'), false);

  const rules = await call(stack, 'list_memory_rules', {});
  assert.equal(rules.body.result.structuredContent.rules[0].id, 3);
  assert.equal(rules.text.includes('/home/secret'), false);

  const todos = await call(stack, 'list_project_todos', { status: 'open' });
  assert.equal(todos.body.result.structuredContent.items[0].text, 'park this');
  assert.equal(todos.text.includes('secret-address'), false);
  assert.equal(todos.text.includes('https://'), false);

  const spaces = await call(stack, 'list_workspaces', {});
  assert.deepEqual(spaces.body.result.structuredContent.workspaces, [{
    slug: 'alpha',
    name: 'Alpha',
    color: '#336699',
    lead_agent: 'alpha.coder',
    projects: ['alpha'],
    projects_total: 1,
    projects_truncated: false,
  }]);

  const triggers = await call(stack, 'list_triggers', { source: 'schedule' });
  const listed = triggers.body.result.structuredContent.triggers;
  const nightly = listed.find((row) => row.id === '11111111-1111-4111-8111-111111111111');
  const clean = listed.find((row) => row.id === '33333333-3333-4333-8333-333333333333');
  assert.equal(nightly.enabled, false);
  assert.deepEqual(nightly.actions, [{ type: 'todo' }]);
  assert.equal(nightly.other_actions, true);
  assert.deepEqual(clean.actions, [{ type: 'notify' }]);
  assert.equal(clean.other_actions, false);
  assert.equal(listed.some((row) => row.source === 'webhook'), false);
  assert.equal(triggers.text.includes('trigger-secret'), false);
  assert.equal(triggers.text.includes('outbound'), false);
  assert.equal(triggers.text.includes('script'), false);
});

test('pilot writes stay on the allowlist and do not echo secrets', async (t) => {
  const stack = await openStack(t, {
    foreignId: MISSION,
    foreignTaskId: TASK,
    env: { TIMON_MCP_SPAWN_MAX: '20' },
  });

  const killed = await call(stack, 'kill_mission', { mission_id: MISSION });
  assert.equal(killed.body.result.structuredContent.outcome, 'killed');
  assert.equal(stack.daemon.requests.at(-1).method, 'DELETE');

  const forked = await call(stack, 'fork_mission', { mission_id: MISSION, agent: 'alpha.coder', message: 'continue' });
  assert.equal(forked.body.result.isError, false);
  assert.equal(forked.body.result.structuredContent.summary, 'forked summary');
  assert.equal(forked.text.includes('SECRET KICKOFF'), false);
  assert.equal(forked.text.includes('/secret/fork'), false);
  const forkBody = JSON.parse(stack.daemon.requests.at(-1).bodyText);
  assert.deepEqual(forkBody, { agent: 'alpha.coder', message: 'continue' });

  const summary = await call(stack, 'summarize_mission', { mission_id: MISSION, force: true });
  assert.equal(summary.body.result.structuredContent.summary, 'a summary');
  assert.equal(summary.body.result.structuredContent.event_id, 9);
  assert.equal(summary.text.includes('hidden-model'), false);
  assert.deepEqual(JSON.parse(stack.daemon.requests.at(-1).bodyText), { force: true });

  const quiet = await call(stack, 'summarize_mission', { mission_id: MISSION });
  assert.equal(stack.daemon.requests.at(-1).bodyText, '');

  const removed = await call(stack, 'delete_task', { task_id: TASK, confirm: TASK });
  assert.equal(removed.body.result.structuredContent.ok, true);
  assert.equal(stack.daemon.requests.at(-1).method, 'DELETE');
  assert.equal(stack.daemon.requests.at(-1).bodyText, '');

  const parked = await call(stack, 'add_project_todo', { text: 'an idea', project: 'alpha' });
  assert.equal(parked.body.result.structuredContent.item.id, 13);
  assert.equal(JSON.parse(stack.daemon.requests.at(-1).bodyText).author, undefined);

  const promoted = await call(stack, 'promote_project_todo', { todo_id: '12', agent: '_main', type: 'chore' });
  assert.equal(promoted.body.result.structuredContent.task_id, 'promotedtask1');
  assert.equal(promoted.text.includes('FULL PROMPT'), false);

  const conflict = await call(stack, 'promote_project_todo', { todo_id: '99', agent: '_main' });
  assert.equal(conflict.body.result.isError, true);
  assert.match(conflict.body.result.content[0].text, /already promoted/);

  const rule = await call(stack, 'add_memory_rule', { scope: 'project', kind: 'pitfall', text: 'check the route', project: 'alpha' });
  assert.equal(rule.body.result.structuredContent.rule.id, 8);
  assert.equal(JSON.parse(stack.daemon.requests.at(-1).bodyText).source, undefined);
  const gone = await call(stack, 'remove_memory_rule', { rule_id: '8' });
  assert.equal(gone.body.result.structuredContent.ok, true);

  const note = await call(stack, 'notify', { type: 'report', title: 'done', body: 'shipped' });
  assert.equal(note.body.result.structuredContent.type, 'report');
  assert.equal(note.text.includes('drop'), false);

  const trigger = await call(stack, 'create_trigger', {
    source: 'schedule',
    name: 'Nightly',
    config: { cron: '30 3 * * *' },
    actions: [{ type: 'todo', text: 'ping' }],
  });
  assert.equal(trigger.body.result.structuredContent.needs_activation, true);
  assert.equal(trigger.body.result.structuredContent.trigger.enabled, false);
  const triggerBody = JSON.parse(stack.daemon.requests.at(-1).bodyText);
  assert.equal(triggerBody.enabled, false);
  assert.equal(triggerBody.secret, undefined);
  assert.equal(trigger.text.includes('should-not-echo'), false);

  const dry = await call(stack, 'test_trigger', { trigger_id: '22222222-2222-4222-8222-222222222222' });
  assert.equal(dry.body.result.structuredContent.status, 'dry_run');
  assert.equal(dry.body.result.structuredContent.executed, false);
  assert.equal(dry.text.includes('FULL PROMPT'), false);
  assert.equal(stack.daemon.requests.at(-1).bodyText, '');

  const routine = await call(stack, 'create_routine', {
    name: 'Nightly',
    agent_name: 'alpha.coder',
    prompt: 'SECRET ROUTINE PROMPT',
    cron_expr: '30 3 * * *',
    project: 'alpha',
  });
  assert.equal(routine.body.result.structuredContent.needs_activation, true);
  assert.equal(routine.body.result.structuredContent.routine.prompt, undefined);
  assert.equal(routine.text.includes('SECRET ROUTINE PROMPT'), false);
  assert.equal(JSON.parse(stack.daemon.requests.at(-1).bodyText).enabled, false);
  const routineId = routine.body.result.structuredContent.routine.id;

  const updated = await call(stack, 'update_routine', { routine_id: routineId, enabled: false });
  assert.equal(updated.body.result.structuredContent.routine.enabled, false);
  assert.equal(Object.hasOwn(updated.body.result.structuredContent, 'needs_activation'), false);
  assert.equal(updated.text.includes('SECRET ROUTINE PROMPT'), false);
});

test('a mismatched confirm, a bad action, and an override never reach the daemon', async (t) => {
  const stack = await openStack(t, { foreignId: MISSION, foreignTaskId: TASK });
  const before = stack.daemon.requests.length;
  const mismatch = await call(stack, 'delete_task', { task_id: TASK, confirm: 'other-task' });
  assert.equal(mismatch.body.result.isError, true);
  assert.equal(mismatch.body.result.content[0].text, 'confirm must repeat the task id');

  const script = await call(stack, 'create_trigger', {
    source: 'schedule',
    name: 'Bad',
    config: { cron: '30 3 * * *' },
    actions: [{ type: 'script', command: 'rm', cwd: '/tmp' }],
  });
  assert.equal(script.body.result.isError, true);

  const webhook = await call(stack, 'create_trigger', {
    source: 'webhook',
    name: 'Hook',
    config: { auth: 'none' },
    actions: [{ type: 'notify', title: 'x' }],
  });
  assert.equal(webhook.body.error.code, -32602);

  const fork = await call(stack, 'fork_mission', { mission_id: MISSION, agent: '_main', model: 'other' });
  assert.equal(fork.body.error.code, -32602);

  const enabled = await call(stack, 'create_routine', {
    name: 'On',
    agent_name: '_main',
    prompt: 'go',
    cron_expr: '0 4 * * *',
    enabled: true,
  });
  assert.equal(enabled.body.error.code, -32602);
  assert.equal(stack.daemon.requests.length, before);
});

test('method, query, and body outside the pilot allowlist are refused before fetch', async (t) => {
  const stack = await openStack(t, { foreignId: MISSION });
  const client = createDaemonClient({
    origin: stack.daemon.origin,
    tokenFile: stack.tokenFile,
    env: { [BEARER_SECRET]: stack.bearer },
    bearerName: BEARER_SECRET,
  });
  const refused = [
    ['POST', '/api/missions/abc/fork', undefined],
    ['POST', '/api/missions/abc/fork', { agent: '_main', model: 'other' }],
    ['POST', '/api/missions/abc/fork', { agent: '_main', backend: 'other' }],
    ['POST', '/api/missions/abc/summarize', { force: false }],
    ['POST', '/api/missions/abc/summarize', { force: true, model: 'other' }],
    ['POST', '/api/routines', undefined],
    ['POST', '/api/routines', { name: 'N', agent_name: '_main', prompt: 'p', cron_expr: '0 1 * * *', enabled: true }],
    ['PUT', '/api/routines/routine-1', {}],
    ['PUT', '/api/routines/routine-1', { input: {} }],
    ['PUT', '/api/routines/routine-1', { enabled: true }],
    ['PUT', '/api/routines/routine-1', { prompt: 'wake', enabled: true }],
    ['PUT', '/api/routines/routine-1', { prompt: 'wake' }],
    ['PUT', '/api/routines/routine-1', { agent_name: '_main' }],
    ['PUT', '/api/routines/routine-1', { cron_expr: '0 1 * * *' }],
    ['PUT', '/api/routines/routine-1', { task_type: 'chore' }],
    ['PUT', '/api/routines/routine-1', { project: 'alpha' }],
    ['POST', '/api/triggers', { source: 'webhook', name: 'H', enabled: false, config: { auth: 'none' }, actions: [{ type: 'notify', title: 'x' }] }],
    ['POST', '/api/triggers', { source: 'schedule', name: 'N', enabled: true, config: { cron: '0 1 * * *' }, actions: [{ type: 'todo', text: 'x' }] }],
    ['POST', '/api/triggers', { source: 'schedule', name: 'N', enabled: false, secret: 'abcdefghijklmnop', config: { cron: '0 1 * * *' }, actions: [{ type: 'todo', text: 'x' }] }],
    ['POST', '/api/triggers', { source: 'schedule', name: 'N', enabled: false, config: { cron: '0 1 * * *' }, actions: [{ type: 'script', command: 'rm', cwd: '/tmp' }] }],
    ['POST', '/api/triggers', { source: 'event', name: 'N', enabled: false, config: { event: 'mission_complete', rate_limit: 1 }, actions: [{ type: 'notify', title: 'x' }] }],
    ['POST', '/api/project-todo', { text: 'x', author: 'someone' }],
    ['POST', '/api/project-todo/12/promote', { agent_name: '_main', pipeline: 'pipe' }],
    ['POST', '/api/project-todo/12/promote', { agent_name: '_main', trace_id: 'abc' }],
    ['POST', '/api/memory/rules', { scope: 'global', kind: 'pitfall', text: 'x', source: 'plugin:timon-mcp' }],
    ['POST', '/api/notifications', { type: 'action_required', title: 'x' }],
    ['POST', '/api/notifications', { type: 'report', title: 'x', anchor: 'backend' }],
    ['DELETE', '/api/tasks/abc', { force: true }],
  ];
  for (const [method, path, body] of refused) {
    await assert.rejects(() => client.request(method, path, body), (err) => err.code === 'route_denied', `${method} ${path}`);
  }
  await assert.rejects(
    () => client.request('GET', '/api/missions/search', undefined, { q: 'a\nb' }),
    (err) => err.code === 'route_denied',
  );
  await assert.rejects(
    () => client.request('GET', '/api/missions/search', undefined, { origin: 'user' }),
    (err) => err.code === 'route_denied',
  );
  await assert.rejects(
    () => client.request('GET', `/api/trace/${MISSION}`, undefined, { span_limit: '201' }),
    (err) => err.code === 'route_denied',
  );
  await assert.rejects(
    () => client.request('GET', `/api/trace/${MISSION}`, undefined, { span_limit: '1', payload: '2' }),
    (err) => err.code === 'route_denied',
  );
  await assert.rejects(
    () => client.request('POST', `/api/missions/${MISSION}/fork`, { agent: '_main' }, { x: '1' }),
    (err) => err.code === 'route_denied',
  );
  assert.equal(stack.daemon.requests.length, 0);

  const search = await client.request('GET', '/api/missions/search');
  assert.equal(search.status, 200);
  const summarized = await client.request('POST', `/api/missions/${MISSION}/summarize`);
  assert.equal(summarized.status, 200);
  assert.equal(stack.daemon.requests.at(-1).bodyText, '');
  const deleted = await client.request('DELETE', '/api/tasks/abc');
  assert.equal(deleted.status, 404);
});

test('kill shares the stop quota with fork; a search and a parked idea do not', async (t) => {
  const stack = await openStack(t, {
    foreignId: MISSION,
    foreignTaskId: TASK,
    env: { TIMON_MCP_SPAWN_MAX: '2' },
  });
  const searched = await call(stack, 'search_missions', { q: 'match' });
  assert.equal(searched.body.result.isError, false);
  const killed = await call(stack, 'kill_mission', { mission_id: MISSION });
  assert.equal(killed.body.result.isError, false);
  const forked = await call(stack, 'fork_mission', { mission_id: MISSION, agent: '_main' });
  assert.equal(forked.body.result.isError, false);
  const before = stack.daemon.requests.length;
  const summarized = await call(stack, 'summarize_mission', { mission_id: MISSION });
  assert.equal(summarized.body.result.isError, true);
  assert.equal(summarized.body.result.content[0].text, APPROVAL_MESSAGE);
  const blocked = await call(stack, 'promote_project_todo', { todo_id: '12', agent: '_main' });
  assert.equal(blocked.body.result.isError, true);
  assert.equal(blocked.body.result.content[0].text, APPROVAL_MESSAGE);
  assert.equal(stack.daemon.requests.length, before);
  const parked = await call(stack, 'add_project_todo', { text: 'still free' });
  assert.equal(parked.body.result.isError, false);
});

test('a dry trigger test and a routine stored switched off do not take a slot', async (t) => {
  const stack = await openStack(t, { env: { TIMON_MCP_SPAWN_MAX: '1' } });
  const dry = await call(stack, 'test_trigger', { trigger_id: '11111111-1111-4111-8111-111111111111' });
  assert.equal(dry.body.result.structuredContent.executed, false);
  const dryPosts = testPosts(stack);
  const created = await call(stack, 'create_trigger', {
    source: 'event',
    name: 'On done',
    config: { event: 'task_done' },
    actions: [{ type: 'notify', title: 'done', level: 'report' }],
  });
  assert.equal(created.body.result.isError, false);
  const routine = await call(stack, 'create_routine', {
    name: 'Later',
    agent_name: '_main',
    prompt: 'wait',
    cron_expr: '0 5 * * *',
  });
  assert.equal(routine.body.result.isError, false);
  const routineId = routine.body.result.structuredContent.routine.id;
  const off = await call(stack, 'update_routine', { routine_id: routineId, name: 'Later still' });
  assert.equal(off.body.result.isError, false);
  assert.deepEqual(JSON.parse(stack.daemon.requests.at(-1).bodyText), { name: 'Later still' });
  assert.equal(Object.hasOwn(off.body.result.structuredContent, 'needs_activation'), false);

  const changed = await call(stack, 'update_routine', { routine_id: routineId, prompt: 'wait more' });
  assert.equal(changed.body.result.isError, false);
  assert.equal(changed.body.result.structuredContent.needs_activation, true);
  assert.deepEqual(JSON.parse(stack.daemon.requests.at(-1).bodyText), { prompt: 'wait more', enabled: false });

  const beforeEnable = stack.daemon.requests.length;
  const enabled = await call(stack, 'update_routine', { routine_id: routineId, enabled: true });
  assert.equal(enabled.body.result.isError, true);
  assert.equal(enabled.body.result.content[0].text, 'a person switches a routine on in the Triggers page');
  const withPrompt = await call(stack, 'update_routine', { routine_id: routineId, prompt: 'wake', enabled: true });
  assert.equal(withPrompt.body.result.isError, true);
  assert.equal(withPrompt.body.result.content[0].text, 'a person switches a routine on in the Triggers page');
  assert.equal(stack.daemon.requests.length, beforeEnable);

  const scripted = await call(stack, 'test_trigger', { trigger_id: '11111111-1111-4111-8111-111111111111', execute: true });
  assert.equal(scripted.body.result.isError, true);
  assert.equal(scripted.body.result.content[0].text, 'only a schedule or event trigger whose every action is todo, task, or notify can be run');
  assert.equal(stack.daemon.requests.at(-1).method, 'GET');
  assert.equal(stack.daemon.requests.at(-1).path, '/api/triggers');
  assert.equal(testPosts(stack), dryPosts);

  const hooked = await call(stack, 'test_trigger', { trigger_id: '44444444-4444-4444-8444-444444444444', execute: true });
  assert.equal(hooked.body.result.isError, true);
  assert.equal(hooked.body.result.content[0].text, 'only a schedule or event trigger whose every action is todo, task, or notify can be run');
  assert.equal(stack.daemon.requests.at(-1).method, 'GET');
  assert.equal(testPosts(stack), dryPosts);

  const missing = await call(stack, 'test_trigger', { trigger_id: '55555555-5555-4555-8555-555555555555', execute: true });
  assert.equal(missing.body.result.isError, true);
  assert.equal(missing.body.result.content[0].text, 'trigger not found');
  assert.equal(stack.daemon.requests.at(-1).method, 'GET');
  assert.equal(testPosts(stack), dryPosts);

  const ran = await call(stack, 'test_trigger', { trigger_id: '33333333-3333-4333-8333-333333333333', execute: true });
  assert.equal(ran.body.result.structuredContent.executed, true);
  assert.equal(stack.daemon.requests.at(-1).method, 'POST');
  assert.equal(stack.daemon.requests.at(-1).path, '/api/triggers/33333333-3333-4333-8333-333333333333/test');
  assert.equal(testPosts(stack), dryPosts + 1);

  const still = await call(stack, 'update_routine', { routine_id: routineId, agent_name: '_main' });
  assert.equal(still.body.result.isError, false);
  assert.equal(still.body.result.structuredContent.needs_activation, true);
  assert.equal(JSON.parse(stack.daemon.requests.at(-1).bodyText).enabled, false);

  const beforeAgain = stack.daemon.requests.length;
  const again = await call(stack, 'test_trigger', { trigger_id: '33333333-3333-4333-8333-333333333333', execute: true });
  assert.equal(again.body.result.isError, true);
  assert.equal(again.body.result.content[0].text, APPROVAL_MESSAGE);
  assert.equal(stack.daemon.requests.length, beforeAgain + 1);
  assert.equal(stack.daemon.requests.at(-1).method, 'GET');
  assert.equal(testPosts(stack), dryPosts + 1);
});

test('an oversized trigger payload or a forbidden header does not take a slot', async (t) => {
  const id = '33333333-3333-4333-8333-333333333333';
  const tool = TRIGGER_TOOLS.find((item) => item.name === 'test_trigger');
  const payload = { blob: 'y'.repeat(64 * 1024) };
  assert.ok(Buffer.byteLength(JSON.stringify(payload)) > 64 * 1024);
  const marker = randomBytes(8).toString('hex');
  const headers = { Authorization: marker };
  assert.equal(validateInput(tool.inputSchema, { trigger_id: id, execute: true, payload }).ok, true);
  assert.equal(validateInput(tool.inputSchema, { trigger_id: id, execute: true, headers }).ok, true);

  // The public body cap is 64 KiB, so this object never reaches the tool over
  // HTTP. The host still has to refuse it before take() when the tool runs.
  const sized = await openStack(t, { env: { TIMON_MCP_SPAWN_MAX: '1' } });
  const beforeSized = sized.daemon.requests.length;
  await assert.rejects(
    () => tool.run(sized.host.ctx, { trigger_id: id, execute: true, payload }),
    (err) => err.name === 'PluginMissionError' && err.code === 'route_denied' && err.message === 'daemon route is not allowed',
  );
  const afterSized = await call(sized, 'test_trigger', { trigger_id: id, execute: true });
  assert.equal(afterSized.body.result.isError, false);
  assert.equal(afterSized.body.result.structuredContent.executed, true);
  assert.equal(sized.daemon.requests.length - beforeSized, 2);

  const named = await openStack(t, { env: { TIMON_MCP_SPAWN_MAX: '1' } });
  const beforeNamed = named.daemon.requests.length;
  const refused = await call(named, 'test_trigger', { trigger_id: id, execute: true, headers });
  assert.equal(refused.body.result.isError, true);
  assert.equal(refused.body.result.content[0].text, 'daemon route is not allowed');
  assert.equal(refused.text.includes(marker), false);
  assert.equal(JSON.stringify(named.logs).includes(marker), false);
  const afterNamed = await call(named, 'test_trigger', { trigger_id: id, execute: true });
  assert.equal(afterNamed.body.result.isError, false);
  assert.equal(afterNamed.body.result.structuredContent.executed, true);
  assert.equal(named.daemon.requests.length - beforeNamed, 2);
});

test('a todo list past 200 ideas says so, and a short list does not', async (t) => {
  const stack = await openStack(t);
  const items = [];
  for (let id = 1; id <= 200; id += 1) {
    items.push({ id, text: `open ${id}`, status: 'open', project: 'alpha' });
  }
  items.push({ id: 201, text: 'done later', status: 'done', project: 'alpha' });
  stack.daemon.setTodoList({ open: 200, items });
  const listed = await call(stack, 'list_project_todos', {});
  const body = listed.body.result.structuredContent;
  assert.equal(listed.body.result.isError, false);
  assert.equal(body.items.length, 200);
  assert.equal(body.open, 200);
  assert.equal(body.items.some((item) => item.id === 201), false);
  assert.equal(body.truncated, true);
  assert.equal(body.total, 201);

  stack.daemon.setTodoList(null);
  const short = await call(stack, 'list_project_todos', { status: 'open' });
  const one = short.body.result.structuredContent;
  assert.equal(one.items.length, 1);
  assert.equal(one.items[0].text, 'park this');
  assert.equal(one.open, 1);
  assert.equal(one.truncated, false);
  assert.equal(one.total, 1);
});

test('a memory-rule list past 200 valid rules says so, and a short list does not', async (t) => {
  const stack = await openStack(t);
  const rules = [{ id: 'nope', text: 'not a rule' }];
  for (let id = 1; id <= 201; id += 1) {
    rules.push({ id, scope: 'project', kind: 'pitfall', text: `rule ${id}`, project: 'alpha' });
  }
  stack.daemon.setRuleList({ rules });
  const listed = await call(stack, 'list_memory_rules', {});
  const body = listed.body.result.structuredContent;
  assert.equal(listed.body.result.isError, false);
  assert.equal(body.rules.length, 200);
  assert.equal(body.rules[0].id, 1);
  assert.equal(body.rules.some((rule) => rule.id === 201), false);
  assert.equal(body.truncated, true);
  assert.equal(body.total, 201);

  stack.daemon.setRuleList(null);
  const short = await call(stack, 'list_memory_rules', {});
  const one = short.body.result.structuredContent;
  assert.equal(one.rules.length, 1);
  assert.equal(one.rules[0].id, 3);
  assert.equal(one.rules[0].text, 'a short rule');
  assert.equal(one.truncated, false);
  assert.equal(one.total, 1);
});

test('a mission search past 100 hits says so, and a short search does not', async (t) => {
  const stack = await openStack(t);
  const hits = [{ snippet: 'no id' }];
  for (let id = 1; id <= 101; id += 1) {
    hits.push({ mission_id: `m${String(id).padStart(8, '0')}`, snippet: `hit ${id}` });
  }
  stack.daemon.setMissionSearch({ q: 'match', count: 500, hits, progress: { done: true } });
  const listed = await call(stack, 'search_missions', { q: 'match', limit: 100 });
  const body = listed.body.result.structuredContent;
  assert.equal(listed.body.result.isError, false);
  assert.equal(body.hits.length, 100);
  assert.equal(body.hits[0].mission_id, 'm00000001');
  assert.equal(body.hits.some((hit) => hit.mission_id === 'm00000101'), false);
  assert.equal(body.count, 500);
  assert.equal(body.total, 101);
  assert.equal(body.truncated, true);

  stack.daemon.setMissionSearch(null);
  const short = await call(stack, 'search_missions', { q: 'match' });
  const one = short.body.result.structuredContent;
  assert.equal(one.hits.length, 1);
  assert.equal(one.count, 1);
  assert.equal(one.total, 1);
  assert.equal(one.truncated, false);
});

test('a memory search past 100 hits says so, and a daemon truncation flag is kept', async (t) => {
  const stack = await openStack(t);
  const hits = [];
  for (let id = 1; id <= 101; id += 1) hits.push({ id, scope: 'project', kind: 'pitfall', text: `hit ${id}` });
  stack.daemon.setMemorySearch({ q: 'rule', count: 500, truncated: false, hits });
  const listed = await call(stack, 'search_memory', { q: 'rule' });
  const body = listed.body.result.structuredContent;
  assert.equal(listed.body.result.isError, false);
  assert.equal(body.hits.length, 100);
  assert.equal(body.hits.some((hit) => hit.id === 101), false);
  assert.equal(body.count, 500);
  assert.equal(body.total, 101);
  assert.equal(body.truncated, true);

  stack.daemon.setMemorySearch({
    q: 'rule',
    count: 1,
    truncated: true,
    hits: [{ id: 1, scope: 'project', kind: 'pitfall', text: 'only' }],
  });
  const flagged = await call(stack, 'search_memory', { q: 'rule' });
  const kept = flagged.body.result.structuredContent;
  assert.equal(kept.hits.length, 1);
  assert.equal(kept.count, 1);
  assert.equal(kept.total, 1);
  assert.equal(kept.truncated, true);

  stack.daemon.setMemorySearch(null);
  const short = await call(stack, 'search_memory', { q: 'rule' });
  const one = short.body.result.structuredContent;
  assert.equal(one.hits.length, 1);
  assert.equal(one.total, 1);
  assert.equal(one.truncated, false);
});

test('a trace past its list caps says so, and a short trace does not', async (t) => {
  const stack = await openStack(t);
  const missions = [];
  const tasks = [];
  const agent_messages = [];
  const spans = [];
  for (let id = 1; id <= 51; id += 1) missions.push({ id: `tm${String(id).padStart(6, '0')}`, status: 'completed' });
  for (let id = 1; id <= 101; id += 1) tasks.push({ id: `tt${String(id).padStart(6, '0')}`, title: `task ${id}` });
  for (let id = 1; id <= 51; id += 1) agent_messages.push({ id, text: `message ${id}` });
  for (let id = 1; id <= 51; id += 1) spans.push({ id: `span-${id}`, kind: 'tool', name: 'tool', status: 'ok' });
  stack.daemon.setTrace({
    trace_id: 'tracemission1',
    missions,
    tasks,
    agent_messages,
    spans,
    spans_total: 51,
    spans_truncated: false,
  });
  const listed = await call(stack, 'get_mission_trace', { trace_id: 'tracemission1', span_limit: 50 });
  const body = listed.body.result.structuredContent;
  assert.equal(listed.body.result.isError, false);
  assert.equal(body.missions.length, 50);
  assert.equal(body.missions_total, 51);
  assert.equal(body.missions_truncated, true);
  assert.equal(body.missions.some((row) => row.id === 'tm000051'), false);
  assert.equal(body.tasks.length, 100);
  assert.equal(body.tasks_total, 101);
  assert.equal(body.tasks_truncated, true);
  assert.equal(body.tasks.some((row) => row.id === 'tt000101'), false);
  assert.equal(body.messages.length, 50);
  assert.equal(body.messages_total, 51);
  assert.equal(body.messages_truncated, true);
  assert.equal(body.spans.length, 50);
  assert.equal(body.spans.some((row) => row.id === 'span-51'), false);
  assert.equal(body.spans_total, 51);
  assert.equal(body.spans_truncated, true);

  stack.daemon.setTrace(null);
  const short = await call(stack, 'get_mission_trace', { trace_id: 'tracemission1' });
  const one = short.body.result.structuredContent;
  assert.equal(one.missions.length, 1);
  assert.equal(one.missions_total, 1);
  assert.equal(one.missions_truncated, false);
  assert.equal(one.tasks_total, 1);
  assert.equal(one.tasks_truncated, false);
  assert.equal(one.messages_total, 1);
  assert.equal(one.messages_truncated, false);
  assert.equal(one.spans_total, 4);
  assert.equal(one.spans_truncated, true);
});

test('a trigger with more than 5 runnable actions says so, and a short row does not', async (t) => {
  const stack = await openStack(t);
  const actions = [];
  for (let n = 1; n <= 6; n += 1) actions.push({ type: 'todo', text: `step ${n}` });
  stack.daemon.setTriggerList({
    triggers: [{
      id: '55555555-5555-4555-8555-555555555555',
      name: 'Wide',
      source: 'schedule',
      enabled: 0,
      actions,
    }],
  });
  const listed = await call(stack, 'list_triggers', {});
  const row = listed.body.result.structuredContent.triggers[0];
  assert.equal(listed.body.result.isError, false);
  assert.equal(row.actions.length, 5);
  assert.equal(row.actions_total, 6);
  assert.equal(row.actions_truncated, true);
  assert.equal(row.other_actions, false);

  stack.daemon.setTriggerList(null);
  const short = await call(stack, 'list_triggers', { source: 'schedule' });
  const nightly = short.body.result.structuredContent.triggers.find((item) => item.id === '11111111-1111-4111-8111-111111111111');
  assert.equal(nightly.actions.length, 1);
  assert.equal(nightly.actions_total, 1);
  assert.equal(nightly.actions_truncated, false);
  assert.equal(nightly.other_actions, true);
});

test('a workspace past 100 project slugs says so, and a short workspace does not', async (t) => {
  const stack = await openStack(t);
  const projects = [];
  for (let n = 1; n <= 101; n += 1) projects.push(`p${n}`);
  projects.splice(0, 0, '/secret/proj');
  stack.daemon.setWorkspaceList({
    workspaces: [{ slug: 'alpha', name: 'Alpha', color: '#336699', lead_agent: 'alpha.coder', projects }],
  });
  const listed = await call(stack, 'list_workspaces', {});
  const row = listed.body.result.structuredContent.workspaces[0];
  assert.equal(listed.body.result.isError, false);
  assert.equal(row.projects.length, 100);
  assert.equal(row.projects[0], 'p1');
  assert.equal(row.projects.includes('p101'), false);
  assert.equal(row.projects.includes('/secret/proj'), false);
  assert.equal(row.projects_total, 101);
  assert.equal(row.projects_truncated, true);

  stack.daemon.setWorkspaceList(null);
  const short = await call(stack, 'list_workspaces', {});
  const one = short.body.result.structuredContent.workspaces[0];
  assert.equal(one.projects.length, 1);
  assert.equal(one.projects_total, 1);
  assert.equal(one.projects_truncated, false);
});

test('a memory rule refuses a selector that does not match its scope', async (t) => {
  const stack = await openStack(t);
  const before = stack.daemon.requests.length;
  const cases = [
    { scope: 'global', kind: 'pitfall', text: 'everywhere', project: 'alpha', tier: 'core' },
    { scope: 'agent', kind: 'pitfall', text: 'one agent', agent: '_main', project: 'alpha' },
    { scope: 'project', kind: 'decision', text: 'one project', project: 'alpha', role: 'coder' },
    { scope: 'role', kind: 'preference', text: 'one role', role: 'coder', agent: 'alpha.coder' },
  ];
  for (const args of cases) {
    const refused = await call(stack, 'add_memory_rule', args);
    assert.equal(refused.body.result.isError, true, args.scope);
    assert.equal(refused.body.result.content[0].text, 'selector does not match scope', args.scope);
  }
  assert.equal(stack.daemon.requests.length, before);

  const global = await call(stack, 'add_memory_rule', {
    scope: 'global',
    kind: 'pitfall',
    text: 'everywhere',
    tier: 'core',
  });
  assert.equal(global.body.result.isError, false);
  assert.deepEqual(JSON.parse(stack.daemon.requests.at(-1).bodyText), {
    scope: 'global',
    kind: 'pitfall',
    text: 'everywhere',
    tier: 'core',
  });
});

/**
 * @param {Awaited<ReturnType<typeof openStack>>} stack
 */
function testPosts(stack) {
  return stack.daemon.requests.filter((row) => row.method === 'POST' && row.path.endsWith('/test')).length;
}

/**
 * @param {Awaited<ReturnType<typeof openStack>>} stack
 * @param {string | null} name
 * @param {Record<string, unknown> | null} args
 * @param {string} [method]
 */
async function call(stack, name, args, method = 'tools/call') {
  const params = method === 'tools/list' ? {} : { name, arguments: args };
  const response = await fetch(`${stack.host.baseUrl}/api/plugins/timon-mcp/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${stack.bearer}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await response.text();
  return { httpStatus: response.status, text, body: JSON.parse(text) };
}
