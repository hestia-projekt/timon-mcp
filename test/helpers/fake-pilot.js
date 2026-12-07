/**
 * Daemon doubles for the pilot routes. Existing routes stay in `fake-daemon.js`.
 * Responses include fields the host must drop: prompts, absolute paths, secrets.
 */
import { randomUUID } from 'node:crypto';

/**
 * @param {string} method
 * @param {URL} url
 * @param {string} bodyText
 * @param {import('node:http').ServerResponse} res
 * @param {{ tasks: Map<string, Record<string, unknown>>, routines: Map<string, Record<string, unknown>>, missions: Map<string, Record<string, unknown>> }} store
 * @returns {boolean}
 */
export function servePilot(method, url, bodyText, res, store) {
  const path = url.pathname;
  if (method === 'GET' && path === '/api/missions/search') {
    const q = url.searchParams.get('q') || '';
    if (!q) {
      send(res, 200, { q: '', count: 0, hits: [], progress: { cursor: 1, maxEventId: 1, fragments: 0, done: true } });
      return true;
    }
    send(res, 200, {
      q,
      count: 1,
      hits: [{
        mission_id: 'msearch0001',
        role: 'assistant',
        ts: 10,
        event_id: 4,
        agent_name: 'alpha.coder',
        status: 'completed',
        started_at: 1,
        task_id: 'tasksearch01',
        task_title: 'Search',
        snippet: 'a match',
        mission: 'FULL PROMPT SECRET',
        cwd: '/secret/path',
      }],
      progress: { cursor: 2, maxEventId: 2, fragments: 1, done: true, secret: 'drop-me' },
    });
    return true;
  }

  const fork = path.match(/^\/api\/missions\/([^/]+)\/fork$/);
  if (method === 'POST' && fork) {
    if (!store.missions.has(fork[1])) {
      send(res, 404, { error: 'mission not found' });
      return true;
    }
    const body = parse(bodyText);
    const id = randomUUID();
    store.missions.set(id, { id, agent_name: body.agent, status: 'running', mission: 'FORK PROMPT' });
    send(res, 200, {
      missionId: id,
      summary: 'forked summary',
      cached: false,
      kickoff: 'SECRET KICKOFF',
      cwd: '/secret/fork',
      overrides: { model: 'hidden' },
    });
    return true;
  }

  const summarize = path.match(/^\/api\/missions\/([^/]+)\/summarize$/);
  if (method === 'POST' && summarize) {
    if (!store.missions.has(summarize[1])) {
      send(res, 404, { error: 'mission not found' });
      return true;
    }
    send(res, 200, { summary: 'a summary', cached: false, eventId: 9, summarizedBy: 'hidden-model' });
    return true;
  }

  const task = path.match(/^\/api\/tasks\/([^/]+)$/);
  if (method === 'DELETE' && task) {
    if (!store.tasks.has(task[1])) {
      send(res, 404, { error: 'task not found' });
      return true;
    }
    store.tasks.delete(task[1]);
    send(res, 200, { ok: true });
    return true;
  }

  if (method === 'GET' && path === '/api/workspaces') {
    send(res, 200, {
      workspaces: [
        { slug: 'alpha', name: 'Alpha', color: '#336699', lead_agent: 'alpha.coder', projects: ['alpha', '/secret/proj'] },
        { slug: '/secret', name: '/secret/name', color: 'red', lead_agent: '../secret', projects: ['alpha'] },
      ],
    });
    return true;
  }

  if (method === 'GET' && /^\/api\/trace\/[^/]+$/.test(path)) {
    send(res, 200, {
      trace_id: path.split('/').pop(),
      missions: [{
        id: 'tracemission1',
        status: 'completed',
        agent_name: 'alpha.coder',
        mission: 'FULL PROMPT',
        summary: 'secret summary',
        cwd: '/tmp/secret',
        source_meta: { token: 'x' },
        started_at: 1,
      }],
      tasks: [{ id: 'tracetask0001', title: 'T', status: 'DONE', description: 'SECRET DESC', worktree_path: '/tmp/wt', project: 'alpha' }],
      agent_messages: [{ id: 3, role: 'assistant', payload: 'SECRET MESSAGE BODY', ts: 2 }],
      spans: [{
        id: 'span-1',
        kind: 'tool',
        name: 'tool',
        status: 'ok',
        started_at: 5,
        input: 'SPAN SECRET PAYLOAD',
        output: 'done',
        error: null,
        cwd: '/tmp/secret',
      }],
      spans_total: 4,
      spans_truncated: true,
      aggregates: { missions: 1, tokens: 3, secret: 'no' },
    });
    return true;
  }

  if (method === 'GET' && path === '/api/project-todo') {
    send(res, 200, {
      open: 1,
      items: [{
        id: 12,
        text: 'park this',
        project: 'alpha',
        notes: 'a note',
        urgency: 'idea',
        progress: 'todo',
        status: 'open',
        author: 'secret-address@example.test',
        links: ['https://secret.example/x'],
      }],
    });
    return true;
  }
  if (method === 'POST' && path === '/api/project-todo') {
    const body = parse(bodyText);
    send(res, 201, { item: { id: 13, text: body.text, project: body.project ?? null, notes: body.notes ?? null, status: 'open', author: 'hidden' } });
    return true;
  }
  const promote = path.match(/^\/api\/project-todo\/([^/]+)\/promote$/);
  if (method === 'POST' && promote) {
    if (promote[1] === '99') {
      send(res, 409, { error: 'idea #99 already promoted — task foreigntask01' });
      return true;
    }
    send(res, 201, {
      task: { id: 'promotedtask1', title: 'From idea', status: 'PENDING', description: 'FULL PROMPT', cwd: '/secret' },
      item: { id: Number(promote[1]), text: 'park this', status: 'promoted', task_id: 'promotedtask1' },
    });
    return true;
  }

  if (method === 'GET' && path === '/api/memory/search') {
    send(res, 200, {
      q: url.searchParams.get('q') || '',
      count: 1,
      truncated: false,
      hits: [{ scope: 'project', id: 3, file: '/home/secret/pieges.md', kind: 'pitfall', text: 'a short rule' }],
    });
    return true;
  }
  if (method === 'GET' && path === '/api/memory/rules') {
    send(res, 200, {
      rules: [{ id: 3, scope: 'project', kind: 'pitfall', tier: 'normal', text: 'a short rule', project: 'alpha', source: 'manual', file: '/home/secret/pieges.md' }],
    });
    return true;
  }
  if (method === 'POST' && path === '/api/memory/rules') {
    const body = parse(bodyText);
    send(res, 201, { ok: true, rule: { id: 8, ...body, source: 'manual' } });
    return true;
  }
  const rule = path.match(/^\/api\/memory\/rules\/([^/]+)$/);
  if (method === 'DELETE' && rule) {
    send(res, 200, { ok: true, deleted: { id: Number(rule[1]), text: 'gone' } });
    return true;
  }

  if (method === 'POST' && path === '/api/notifications') {
    const body = parse(bodyText);
    send(res, 201, { notification: { id: 'note-1', type: body.type, title: body.title, body: body.body, secret: 'drop' } });
    return true;
  }

  if (method === 'GET' && path === '/api/triggers') {
    send(res, 200, {
      triggers: [{
        id: '11111111-1111-4111-8111-111111111111',
        name: 'Nightly',
        source: 'schedule',
        enabled: 0,
        secret: 'trigger-secret',
        outbound_secret: 'outbound',
        actions: [{ type: 'todo', text: 'ping' }, { type: 'script', command: 'rm' }],
      }, {
        id: '33333333-3333-4333-8333-333333333333',
        name: 'Clean',
        source: 'schedule',
        enabled: 0,
        actions: [{ type: 'notify', title: 'ok' }],
      }, {
        id: '44444444-4444-4444-8444-444444444444',
        name: 'Hook',
        source: 'webhook',
        enabled: 0,
        slug: 'hook',
        secret: 'trigger-secret',
        actions: [{ type: 'notify', title: 'x' }],
      }],
    });
    return true;
  }
  if (method === 'POST' && path === '/api/triggers') {
    const body = parse(bodyText);
    send(res, 201, {
      trigger: {
        id: '22222222-2222-4222-8222-222222222222',
        name: body.name,
        source: body.source,
        enabled: body.enabled === false ? 0 : 1,
        secret: 'should-not-echo',
        actions: body.actions,
      },
    });
    return true;
  }
  const test = path.match(/^\/api\/triggers\/([^/]+)\/test$/);
  if (method === 'POST' && test) {
    const body = parse(bodyText);
    const executed = body.execute === true;
    send(res, 200, {
      status: executed ? 'received' : 'dry_run',
      outcomes: [{ ok: true, secret: 'drop', detail: 'FULL PROMPT' }],
    });
    return true;
  }

  if (method === 'POST' && path === '/api/routines') {
    const body = parse(bodyText);
    const id = randomUUID();
    const row = {
      id,
      name: body.name,
      agent_name: body.agent_name,
      prompt: body.prompt,
      task_type: body.task_type ?? null,
      cron_expr: body.cron_expr,
      enabled: body.enabled === false ? 0 : 1,
      project: body.project ?? null,
      owner_user_id: 'hidden-owner',
    };
    store.routines.set(id, row);
    send(res, 201, { routine: row });
    return true;
  }
  const routine = path.match(/^\/api\/routines\/([^/]+)$/);
  if (method === 'PUT' && routine) {
    const current = store.routines.get(routine[1]);
    if (!current) {
      send(res, 404, { error: 'routine not found' });
      return true;
    }
    const body = parse(bodyText);
    const next = { ...current, ...body, prompt: body.prompt ?? current.prompt };
    if (typeof body.enabled === 'boolean') next.enabled = body.enabled ? 1 : 0;
    store.routines.set(routine[1], next);
    send(res, 200, { routine: next });
    return true;
  }

  return false;
}

/**
 * @param {string} text
 */
function parse(text) {
  if (!text) return {};
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 */
function send(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}
