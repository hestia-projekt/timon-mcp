/**
 * Closed HTTP client for the local daemon.
 *
 * The daemon token is a super-administrator credential. This module is the
 * only place that may open a socket to the daemon, and only for the routes
 * below. Any other method, path, query key, or body field throws before
 * `fetch`. The token is read from disk on every call and is never written
 * into the journal, an error message, or a returned document.
 */
import { readFileSync } from 'node:fs';
import { MESSAGE_MAX_CHARS } from '../lib/constants.js';
import { ANSWER_NOTE_MAX, DENY_MESSAGE_MAX, UPDATED_INPUT_MAX_BYTES } from './answers.js';
import { DaemonBodyError, DaemonCallError, DaemonRouteError } from './errors.js';
import { CARD_ID } from './permissions.js';
import { assertPilotGuard, PILOT_QUERY } from './pilot-guard.js';
import {
  AUTOMATION_ID,
  DIRECT_FROM_AGENT,
  DIRECT_FROM_MISSION,
  EVENT_ID,
  LIST_LIMIT,
  PAGE_CURSOR,
  LIST_STATUS,
  MESSAGE_KIND_NAMES,
  AGENT_PATH,
  MISSION_ID,
  NAMED_AGENT,
  PROJECT_NAME,
  isAgentPath,
  RESERVED_AGENT_WORDS,
  RESERVED_MISSION_IDS,
  RESERVED_WORKFLOW_IDS,
  TASK_STATUS,
  isWorkReturnPayload,
} from './names.js';

/** Longest daemon body this client will parse, except `GET /api/tasks`. */
export const RESPONSE_MAX_BYTES = 1024 * 1024;

/**
 * `GET /api/tasks` returns every column of every row. Release 0.1.8 has no
 * limit, project, agent, type, or pagination on that route. Its own board
 * note records a 12 MB full-text answer for 2,571 tasks; the default view
 * cuts the long texts, and this client never sends `full`. 8 MiB covers that
 * preview with a margin. The read still stops at this cap.
 */
export const TASK_LIST_MAX_BYTES = 8 * 1024 * 1024;

/** Tool-facing text when `GET /api/tasks` crosses `TASK_LIST_MAX_BYTES`. */
export const TASK_LIST_TOO_LARGE = `too_large: GET /api/tasks exceeded ${TASK_LIST_MAX_BYTES / (1024 * 1024)} MiB. Release 0.1.8 has no limit, project, agent, type, or pagination. Pass status, or read one task with get_task.`;

/**
 * Pipelines, workflows, and routines. A workflow list carries every draft,
 * and a run list carries every `context`. Same ceiling as `GET /api/tasks`.
 *
 * Release 0.1.8 has no query that shrinks the eight list and get routes.
 * `limit` and `project` run after that body is in memory, and a get already
 * asks for one row. The watch reads one workflow run with
 * `GET /api/workflows/runs/:runId` and a fixed `spans_limit=1`. It does not
 * call `GET /api/workflows/runs`. The definition still rides on the one-run
 * body, so that read keeps the same ceiling.
 */
export const AUTOMATION_READ_MAX_BYTES = 8 * 1024 * 1024;

/**
 * `GET /api/permissions` returns every open card and this host sends no query,
 * so the body cannot be shrunk. Same 1 MiB cap as every route that is not a
 * task or automation list. Past it the tool says `too_large`, not unreachable.
 */
export const PERMISSIONS_TOO_LARGE = `too_large: GET /api/permissions exceeded ${RESPONSE_MAX_BYTES / (1024 * 1024)} MiB. Release 0.1.8 returns every pending card. This host sends no query, so it cannot shrink the body.`;

const PILOT_MIB = RESPONSE_MAX_BYTES / (1024 * 1024);

/** Tool-facing text when a pilot read crosses 1 MiB. The phrase names a knob when one exists. */
export const PILOT_TOO_LARGE = Object.freeze({
  search: `too_large: GET /api/missions/search exceeded ${PILOT_MIB} MiB. Pass a smaller limit.`,
  trace: `too_large: GET /api/trace/:id exceeded ${PILOT_MIB} MiB. Pass a smaller span_limit, or read one message with get_mission_message.`,
  todos: `too_large: GET /api/project-todo exceeded ${PILOT_MIB} MiB. Release 0.1.8 returns every idea. The host cannot shrink this response.`,
  memorySearch: `too_large: GET /api/memory/search exceeded ${PILOT_MIB} MiB. The host cannot shrink this response.`,
  memoryRules: `too_large: GET /api/memory/rules exceeded ${PILOT_MIB} MiB. Release 0.1.8 returns every rule. The host cannot shrink this response.`,
  triggers: `too_large: GET /api/triggers exceeded ${PILOT_MIB} MiB. Release 0.1.8 returns every trigger. The host cannot shrink this response.`,
  workspaces: `too_large: GET /api/workspaces exceeded ${PILOT_MIB} MiB. Release 0.1.8 returns every workspace. The host cannot shrink this response.`,
});

/**
 * Serialised size of a run's `input`. Same cap as `MAX_PIPELINE_INPUT_BYTES`
 * and `MAX_WORKFLOW_INPUT_BYTES` in release 0.1.8.
 */
export const RUN_INPUT_MAX_BYTES = 64 * 1024;

/**
 * One sentence per route. A missing route still refuses to suggest `limit`:
 * that parameter does not shrink the body the daemon already sent.
 * @type {Readonly<Record<string, string>>}
 */
const AUTOMATION_TOO_LARGE_NOTE = Object.freeze({
  'GET /api/pipelines': 'Release 0.1.8 returns every pipeline and has no query that shrinks this response. The host cannot reduce this response.',
  'GET /api/pipelines/:auto': 'This call already reads one pipeline. Release 0.1.8 has no query that shrinks it, so the host cannot reduce this response.',
  'GET /api/pipelines/runs/:auto': 'This call already reads one pipeline run. Release 0.1.8 has no query that shrinks it, so the host cannot reduce this response.',
  'GET /api/workflows': 'Release 0.1.8 returns every workflow and has no query that shrinks this response. The host cannot reduce this response.',
  'GET /api/workflows/:auto': 'This call already reads one workflow. Release 0.1.8 has no query that shrinks it, so the host cannot reduce this response.',
  'GET /api/workflows/:auto/runs': 'Release 0.1.8 returns every run of this workflow and has no query that shrinks this response. The host cannot reduce this response.',
  'GET /api/workflows/runs/:auto': 'This call already reads one workflow run and one span. Release 0.1.8 still returns the definition, so the host cannot reduce this response.',
  'GET /api/routines': 'Release 0.1.8 returns every routine and has no query that shrinks this response. The host cannot reduce this response.',
  'GET /api/routines/:auto': 'This call already reads one routine. Release 0.1.8 has no query that shrinks it, so the host cannot reduce this response.',
});

/**
 * @param {string} method
 * @param {string} path Route pattern, such as `/api/workflows/:auto`.
 */
export function automationTooLarge(method, path) {
  const mib = AUTOMATION_READ_MAX_BYTES / (1024 * 1024);
  const note = AUTOMATION_TOO_LARGE_NOTE[`${method} ${path}`]
    ?? 'Release 0.1.8 has no query that shrinks this response. The host cannot reduce this response.';
  return `too_large: ${method} ${path} exceeded ${mib} MiB. ${note}`;
}

const ID_SEGMENT = MISSION_ID.source.slice(1, -1);
const EVENT_SEGMENT = EVENT_ID.source.slice(1, -1);
const AGENT_SEGMENT = AGENT_PATH.source.slice(1, -1);
const AUTO_SEGMENT = AUTOMATION_ID.source.slice(1, -1);
const CARD_SEGMENT = CARD_ID.source.slice(1, -1);

/**
 * Couples the host is allowed to call. `:id` is one mission id.
 * `GET /api/missions/:id` asks `view=status` unless the caller passes
 * `tail` of `3`, `8` or `24`. The host tries `8`, then `24`, then `3`.
 * `view=raw` and any other query on one mission are refused.
 * The list's query keys are the only ones accepted, and only when passed as
 * `query`, never as a string glued to the path. `before` is a page token.
 */
export const DAEMON_ROUTES = Object.freeze([
  Object.freeze({
    name: 'missions.spawn',
    method: 'POST',
    path: '/api/missions',
    body: Object.freeze(['agent', 'mission']),
  }),
  Object.freeze({
    name: 'missions.list',
    method: 'GET',
    path: '/api/missions',
    query: Object.freeze(['project', 'agent', 'status', 'limit', 'before']),
  }),
  Object.freeze({
    // Before `:id`. The word `search` would otherwise be a mission id.
    // `reservedMissionPath` lets this one GET through and still refuses
    // POST, DELETE, and `/api/missions/search/reindex`.
    name: 'missions.search',
    method: 'GET',
    path: '/api/missions/search',
    query: Object.freeze(['q', 'limit', 'agent', 'project', 'since', 'until']),
    queryShape: PILOT_QUERY.search,
    maxBytes: RESPONSE_MAX_BYTES,
    tooLarge: PILOT_TOO_LARGE.search,
  }),
  Object.freeze({
    name: 'missions.get',
    method: 'GET',
    path: '/api/missions/:id',
    // No `fixedQuery`: `missionGetQuery` forces `view=status`, or `tail`.
  }),
  Object.freeze({
    // Session steps for the three views. `kind` is `tool` or `turn`.
    // `before` is not sent: a span cursor can contain a dot, which this
    // client refuses. The first page of 100 tool spans is the one read.
    name: 'missions.spans',
    method: 'GET',
    path: '/api/missions/:id/spans',
    query: Object.freeze(['kind', 'limit']),
    queryShape: Object.freeze({
      kind: /^(?:tool|turn)$/,
      limit: LIST_LIMIT,
    }),
  }),
  Object.freeze({
    name: 'missions.span',
    method: 'GET',
    path: '/api/missions/:id/spans/:spanId',
  }),
  Object.freeze({
    name: 'missions.message',
    method: 'GET',
    path: '/api/missions/:id/messages/:eventId',
  }),
  Object.freeze({
    name: 'missions.send',
    method: 'POST',
    path: '/api/agents/:id/send',
    body: Object.freeze(['input']),
  }),
  Object.freeze({
    name: 'missions.steer',
    method: 'POST',
    path: '/api/missions/:id/steer',
    body: Object.freeze(['input']),
  }),
  Object.freeze({
    name: 'missions.interrupt',
    method: 'POST',
    path: '/api/missions/:id/interrupt',
  }),
  Object.freeze({
    name: 'missions.stop',
    method: 'DELETE',
    path: '/api/missions/:id',
  }),
  Object.freeze({
    name: 'missions.fork',
    method: 'POST',
    path: '/api/missions/:id/fork',
    guard: 'fork',
  }),
  Object.freeze({
    name: 'missions.summarize',
    method: 'POST',
    path: '/api/missions/:id/summarize',
    guard: 'summarize',
  }),
  Object.freeze({
    name: 'missions.stopScope',
    method: 'POST',
    path: '/api/stop',
    body: 'stop-scope',
  }),
  Object.freeze({
    name: 'tasks.add',
    method: 'POST',
    path: '/api/tasks',
    // Required keys, plus the optional ones. A missing required key is refused.
    // `backend`, `model`, `permission`, `fallback`, and the extra-* lists are not here.
    body: Object.freeze(['title', 'description', 'agent_name', 'type', 'project', 'priority', 'deps', 'base']),
    bodyRequired: Object.freeze(['title', 'description', 'agent_name', 'type', 'project']),
  }),
  Object.freeze({
    name: 'tasks.get',
    method: 'GET',
    path: '/api/tasks/:id',
  }),
  Object.freeze({
    name: 'tasks.list',
    method: 'GET',
    path: '/api/tasks',
    // Release 0.1.8 filters on `status` only. It has no limit, project, agent,
    // type, or pagination. `full` returns the uncut texts and is refused.
    // `done_limit` only windows DONE rows and still returns every other status,
    // so it is not a bound. Project, agent, and type stay in the host, after
    // this read. The read ceiling for this route is TASK_LIST_MAX_BYTES.
    query: Object.freeze(['status']),
    queryStatus: TASK_STATUS,
  }),
  Object.freeze({
    name: 'tasks.update',
    method: 'PUT',
    path: '/api/tasks/:id',
    // Move and edit. `done_comment` is stored by release 0.1.8 only when this
    // same request changes the status, so the host never sends it alone.
    // Delete is `tasks.delete`: no body and no `chain` query.
    body: Object.freeze([
      'title', 'description', 'agent_name', 'priority', 'deps', 'status', 'blocked_reason', 'done_comment',
    ]),
    bodyRequired: Object.freeze([]),
  }),
  Object.freeze({
    // No body. `chain` would delete more than this task and is not a query.
    name: 'tasks.delete',
    method: 'DELETE',
    path: '/api/tasks/:id',
  }),
  Object.freeze({
    name: 'projects.list',
    method: 'GET',
    path: '/api/projects',
  }),
  Object.freeze({
    name: 'workspaces.list',
    method: 'GET',
    path: '/api/workspaces',
    maxBytes: RESPONSE_MAX_BYTES,
    tooLarge: PILOT_TOO_LARGE.workspaces,
  }),
  Object.freeze({
    name: 'agents.list',
    method: 'GET',
    path: '/api/agents',
  }),
  Object.freeze({
    // `:name` is a path-safe display name, including `_eph-…`.
    // `active`, `spawn`, `ephemeral`, and `main` are their own daemon routes
    // and never match this pattern. `.` and `..` do not either.
    name: 'agents.get',
    method: 'GET',
    path: '/api/agents/:name',
  }),
  Object.freeze({
    name: 'messages.send',
    method: 'POST',
    path: '/api/messages',
    // `from_mission` and `from_agent` are present, and their values are fixed
    // by `assertDirectMessage`. A caller-supplied value is refused here.
    body: Object.freeze(['to_agent', 'payload', 'kind', 'from_mission', 'from_agent']),
  }),
  Object.freeze({
    name: 'pipelines.list',
    method: 'GET',
    path: '/api/pipelines',
    maxBytes: AUTOMATION_READ_MAX_BYTES,
  }),
  Object.freeze({
    name: 'pipelines.get',
    method: 'GET',
    path: '/api/pipelines/:auto',
    maxBytes: AUTOMATION_READ_MAX_BYTES,
  }),
  Object.freeze({
    // Longer than `:auto`, so `runs` is this route and not a pipeline id.
    name: 'pipelines.runStatus',
    method: 'GET',
    path: '/api/pipelines/runs/:auto',
    maxBytes: AUTOMATION_READ_MAX_BYTES,
  }),
  Object.freeze({
    name: 'pipelines.run',
    method: 'POST',
    path: '/api/pipelines/:auto/run',
    // Exactly `{ input }`. `draft`, backend, model, and permission are not keys.
    body: Object.freeze(['input']),
  }),
  Object.freeze({
    name: 'workflows.list',
    method: 'GET',
    path: '/api/workflows',
    maxBytes: AUTOMATION_READ_MAX_BYTES,
  }),
  Object.freeze({
    name: 'workflows.get',
    method: 'GET',
    path: '/api/workflows/:auto',
    maxBytes: AUTOMATION_READ_MAX_BYTES,
  }),
  Object.freeze({
    name: 'workflows.runs',
    method: 'GET',
    path: '/api/workflows/:auto/runs',
    maxBytes: AUTOMATION_READ_MAX_BYTES,
  }),
  Object.freeze({
    // `workflow_status` in release 0.1.8. One span: the definition still
    // travels with the run, and a larger page is not a smaller body.
    name: 'workflows.runStatus',
    method: 'GET',
    path: '/api/workflows/runs/:auto',
    fixedQuery: 'spans_limit=1',
    maxBytes: AUTOMATION_READ_MAX_BYTES,
  }),
  Object.freeze({
    name: 'workflows.run',
    method: 'POST',
    path: '/api/workflows/:auto/run',
    // Exactly `{ input }`. `draft` would run the unpublished graph and is refused.
    body: Object.freeze(['input']),
  }),
  Object.freeze({
    name: 'routines.list',
    method: 'GET',
    path: '/api/routines',
    maxBytes: AUTOMATION_READ_MAX_BYTES,
  }),
  Object.freeze({
    name: 'routines.get',
    method: 'GET',
    path: '/api/routines/:auto',
    maxBytes: AUTOMATION_READ_MAX_BYTES,
  }),
  Object.freeze({
    // Stored switched off. `enabled: true` is refused: the daemon token would honor it.
    name: 'routines.create',
    method: 'POST',
    path: '/api/routines',
    guard: 'routine-create',
  }),
  Object.freeze({
    // `enabled: true` is refused. A change to what the routine does must
    // arrive with `enabled: false`: the daemon token would otherwise leave
    // an already enabled routine running the new body.
    name: 'routines.update',
    method: 'PUT',
    path: '/api/routines/:auto',
    guard: 'routine-update',
  }),
  Object.freeze({
    // Release 0.1.8 accepts `mission_id`. This host does not send it: the
    // poller diffs the whole list, and `list_pending` filters after the read.
    name: 'permissions.list',
    method: 'GET',
    path: '/api/permissions',
    maxBytes: RESPONSE_MAX_BYTES,
    tooLarge: PERMISSIONS_TOO_LARGE,
  }),
  Object.freeze({
    // Narrower than the release route. `scope`, `paste`, and any key other
    // than `behavior`, `message`, and `updatedInput` are refused before fetch.
    // `updatedInput` is `{ answers, note? }` or `{ plan }`, never both.
    name: 'permissions.resolve',
    method: 'POST',
    path: '/api/permissions/:card/resolve',
    body: 'permission-resolve',
  }),
  Object.freeze({
    // Account id of the daemon token. The host keeps `user.id` and drops the
    // rest. The address in this payload is never logged or returned.
    name: 'auth.me',
    method: 'GET',
    path: '/api/auth/me',
  }),
  Object.freeze({
    name: 'traces.get',
    method: 'GET',
    path: '/api/trace/:id',
    query: Object.freeze(['span_limit', 'payload']),
    queryShape: PILOT_QUERY.trace,
    maxBytes: RESPONSE_MAX_BYTES,
    tooLarge: PILOT_TOO_LARGE.trace,
  }),
  Object.freeze({
    name: 'todos.list',
    method: 'GET',
    path: '/api/project-todo',
    query: Object.freeze(['status', 'project', 'urgency', 'progress']),
    queryShape: PILOT_QUERY.todos,
    maxBytes: RESPONSE_MAX_BYTES,
    tooLarge: PILOT_TOO_LARGE.todos,
  }),
  Object.freeze({
    name: 'todos.add',
    method: 'POST',
    path: '/api/project-todo',
    guard: 'todo-create',
  }),
  Object.freeze({
    name: 'todos.promote',
    method: 'POST',
    path: '/api/project-todo/:todo/promote',
    guard: 'todo-promote',
  }),
  Object.freeze({
    name: 'memory.search',
    method: 'GET',
    path: '/api/memory/search',
    query: Object.freeze(['q']),
    queryShape: PILOT_QUERY.memorySearch,
    maxBytes: RESPONSE_MAX_BYTES,
    tooLarge: PILOT_TOO_LARGE.memorySearch,
  }),
  Object.freeze({
    name: 'memory.rules',
    method: 'GET',
    path: '/api/memory/rules',
    query: Object.freeze(['scope', 'project', 'agent']),
    queryShape: PILOT_QUERY.memoryRules,
    maxBytes: RESPONSE_MAX_BYTES,
    tooLarge: PILOT_TOO_LARGE.memoryRules,
  }),
  Object.freeze({
    name: 'memory.addRule',
    method: 'POST',
    path: '/api/memory/rules',
    guard: 'memory-rule',
  }),
  Object.freeze({
    name: 'memory.removeRule',
    method: 'DELETE',
    path: '/api/memory/rules/:rule',
  }),
  Object.freeze({
    name: 'notifications.add',
    method: 'POST',
    path: '/api/notifications',
    guard: 'notify',
  }),
  Object.freeze({
    name: 'triggers.list',
    method: 'GET',
    path: '/api/triggers',
    query: Object.freeze(['source']),
    queryShape: PILOT_QUERY.triggers,
    maxBytes: RESPONSE_MAX_BYTES,
    tooLarge: PILOT_TOO_LARGE.triggers,
  }),
  Object.freeze({
    // Stored switched off. A webhook source would mint a secret and is refused.
    name: 'triggers.create',
    method: 'POST',
    path: '/api/triggers',
    guard: 'trigger-create',
  }),
  Object.freeze({
    name: 'triggers.test',
    method: 'POST',
    path: '/api/triggers/:auto/test',
    guard: 'trigger-test',
  }),
].map((route) => Object.freeze({ ...route, re: compileRoute(route.path) })));

/**
 * @param {string} path
 */
function compileRoute(path) {
  const body = path.split('/').map((segment) => {
    if (segment === ':id') return ID_SEGMENT;
    if (segment === ':spanId') return '[A-Za-z0-9_.:-]{1,200}';
    if (segment === ':eventId') return EVENT_SEGMENT;
    if (segment === ':name') return AGENT_SEGMENT;
    if (segment === ':auto') return AUTO_SEGMENT;
    if (segment === ':card') return CARD_SEGMENT;
    if (segment === ':todo' || segment === ':rule') return EVENT_SEGMENT;
    if (segment.startsWith(':') && segment.length > 1) return '[^/]+';
    return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }).join('/');
  return new RegExp(`^${body}$`);
}

/**
 * Loopback only. A token must not leave the machine because of a setting.
 * @param {string} raw
 */
export function resolveDaemonOrigin(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('daemon URL is invalid');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol !== 'http:' || (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1')) {
    throw new Error('daemon URL must be http on the loopback');
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    throw new Error('daemon URL is invalid');
  }
  return url.origin;
}

/**
 * @param {string} method
 * @param {string} path
 * @returns {{ name: string, method: string, path: string } | null}
 */
export function matchDaemonRoute(method, path) {
  if (typeof method !== 'string' || typeof path !== 'string') return null;
  if (!path.startsWith('/') || path.includes('?') || path.includes('#') || path.includes('\\') || path.includes('..')) {
    return null;
  }
  let decoded;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return null;
  }
  if (decoded !== path) return null;
  const upper = method.toUpperCase();
  if (reservedMissionPath(path, upper) || reservedAgentPath(path) || reservedWorkflowPath(path) || reservedTriggerPath(path)) return null;
  return DAEMON_ROUTES.find((route) => route.method === upper && route.re.test(path)) ?? null;
}

/**
 * `GET /api/missions/latest` and `POST /api/missions/search` are real daemon
 * routes this host does not call. `GET /api/missions/search` is the one
 * exception: it is `missions.search`, and it is listed before `:id`.
 * @param {string} path
 * @param {string} method
 */
function reservedMissionPath(path, method) {
  const parts = path.split('/');
  if (parts[1] !== 'api' || parts[2] !== 'missions') return false;
  if (!RESERVED_MISSION_IDS.has(parts[3])) return false;
  if (method === 'GET' && path === '/api/missions/search') return false;
  return true;
}

/**
 * `proposals` and `hooks` are their own trigger routes. They are not a trigger id.
 * @param {string} path
 */
function reservedTriggerPath(path) {
  const parts = path.split('/');
  if (parts[1] !== 'api' || parts[2] !== 'triggers') return false;
  return parts[3] === 'proposals' || parts[3] === 'hooks';
}

/**
 * `GET /api/agents/active` and the write routes under `spawn`, `ephemeral`,
 * and `main` are real daemon routes. The `:name` pattern must not carry
 * those words.
 * @param {string} path
 */
function reservedAgentPath(path) {
  const parts = path.split('/');
  if (parts[1] !== 'api' || parts[2] !== 'agents' || parts.length !== 4) return false;
  return RESERVED_AGENT_WORDS.has(parts[3]);
}

/**
 * `GET /api/workflows/runs`, `GET /api/workflows/node-types`, and
 * `POST /api/workflows/import/…` are real daemon routes. `:auto` must not
 * carry those words. `hooks` is the retired token URL and is refused the
 * same way. `GET /api/workflows/runs/:runId` is `workflows.runStatus` and
 * is the one exception: the watch reads that run by id.
 * @param {string} path
 */
function reservedWorkflowPath(path) {
  const parts = path.split('/');
  if (parts[1] !== 'api' || parts[2] !== 'workflows') return false;
  if (parts[3] === 'runs' && parts.length === 5 && AUTOMATION_ID.test(parts[4])) return false;
  return RESERVED_WORKFLOW_IDS.has(parts[3]);
}

/**
 * @param {object} options
 * @param {string} options.origin Loopback origin, no path.
 * @param {string} options.tokenFile Read on every call.
 * @param {NodeJS.ProcessEnv} options.env Bearer source. Never logged.
 * @param {string} options.bearerName Environment name of the static bearer.
 * @param {Array<{ method: string, path: string, status: number }> | null} [options.journal]
 */
export function createDaemonClient(options) {
  const origin = options.origin;
  const tokenFile = options.tokenFile;
  const env = options.env;
  const bearerName = options.bearerName;
  const journal = options.journal ?? null;
  /** Last token read. Used only to redact. Never interpolated into a log line. */
  let held = '';

  function needles() {
    /** @type {string[]} */
    const list = [];
    if (held.length >= 8) list.push(held);
    const bearer = env[bearerName];
    if (typeof bearer === 'string' && bearer.length >= 8) list.push(bearer);
    return list;
  }

  /**
   * @param {unknown} value
   * @returns {unknown}
   */
  function scrub(value) {
    return scrubValue(value, needles());
  }

  function readDaemonToken() {
    let text;
    try {
      text = readFileSync(tokenFile, 'utf8');
    } catch {
      held = '';
      throw new Error('daemon token is unreadable');
    }
    const value = text.replace(/\r?\n$/, '');
    if (!value || /[\r\n]/.test(value)) {
      held = '';
      throw new Error('daemon token is unreadable');
    }
    held = value;
    return value;
  }

  return {
    scrub,
    /**
     * @param {string} method
     * @param {string} path Path only. A query string is refused.
     * @param {unknown} [body]
     * @param {Record<string, string>} [query] Allowlisted keys only. Refused on a route that has none.
     * @returns {Promise<{ status: number, json: unknown }>}
     */
    async request(method, path, body, query) {
      const route = matchDaemonRoute(method, path);
      if (!route) throw new DaemonRouteError(method, String(path));
      const search = queryString(route, method, path, query);
      assertBody(route, method, path, body);
      const token = readDaemonToken();
      const headers = {
        accept: 'application/json',
        authorization: `Bearer ${token}`,
      };
      /** @type {string | undefined} */
      let payload;
      if (body !== undefined) {
        headers['content-type'] = 'application/json';
        payload = JSON.stringify(body);
      }
      /** @type {Response} */
      let response;
      try {
        response = await fetch(`${origin}${path}${search}`, {
          method: route.method,
          headers,
          body: payload,
          redirect: 'manual',
          signal: AbortSignal.timeout(20_000),
        });
      } catch (err) {
        // No response. A refused name or connection never left. A timeout or
        // a socket closed after the write may already have landed.
        throw new DaemonCallError(requestMayHaveLeft(err));
      }
      // `manual` can surface a 3xx, or an opaque redirect with status 0.
      // That is a response, and it is not a success of the mutator.
      if (response.status === 0 || (response.status >= 300 && response.status < 400)) {
        try { await response.body?.cancel(); } catch { /* the status is enough */ }
        throw new DaemonCallError(false);
      }
      let text = '';
      try {
        const cap = readCap(route);
        // A tail that does not fit is a body error, so the facade can try a
        // shorter page. A timeout or an unreachable daemon stays
        // `DaemonCallError` and must not be cached as an oversized tail.
        const overflow = route.name === 'missions.get' && isPlain(query) && typeof query.tail === 'string'
          ? new DaemonBodyError()
          : cap.overflow;
        text = await readCappedText(response, cap.bytes, overflow);
      } catch (err) {
        if (err instanceof DaemonBodyError) throw err;
        // The status is already known. A success whose body then fails may
        // have landed. Any other status is a known refusal.
        if (response.status >= 200 && response.status < 300) throw withSent(err);
        if (err instanceof DaemonCallError) throw err;
        throw new DaemonCallError(false);
      }
      let json = null;
      if (text) {
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
      }
      json = scrub(json);
      if (journal) journal.push({ method: route.method, path, status: response.status });
      return { status: response.status, json };
    },
  };
}

/**
 * Status poll, or one short chat tail. Anything else, including no view and
 * no tail, would download the transcript. An omitted query is the status poll.
 * @param {string} method
 * @param {string} path
 * @param {unknown} query
 */
function missionGetQuery(method, path, query) {
  if (query === undefined) return '?view=status';
  if (!isPlain(query)) throw new DaemonRouteError(method, path);
  const keys = Object.keys(query);
  if (keys.length === 1 && keys[0] === 'view' && query.view === 'status') return '?view=status';
  if (keys.length === 1 && keys[0] === 'tail' && (query.tail === '3' || query.tail === '8' || query.tail === '24')) {
    return `?tail=${query.tail}`;
  }
  throw new DaemonRouteError(method, path);
}

/**
 * @param {{ fixedQuery?: string, query?: readonly string[], name?: string }} route
 * @param {string} method
 * @param {string} path
 * @param {unknown} query
 * @returns {string}
 */
function queryString(route, method, path, query) {
  if (route.name === 'missions.get') return missionGetQuery(method, path, query);
  if (route.fixedQuery) {
    if (query !== undefined) throw new DaemonRouteError(method, path);
    return `?${route.fixedQuery}`;
  }
  if (query === undefined) return '';
  if (!isPlain(query)) throw new DaemonRouteError(method, path);
  const allowed = Array.isArray(route.query) ? route.query : [];
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(query)) {
    if (!allowedSet.has(key)) throw new DaemonRouteError(method, path);
  }
  const params = new URLSearchParams();
  for (const key of allowed) {
    if (query[key] === undefined) continue;
    if (!queryValueOk(route, key, query[key])) throw new DaemonRouteError(method, path);
    params.append(key, query[key]);
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

/**
 * @param {{ queryStatus?: RegExp }} route
 * @param {string} key
 * @param {unknown} value
 */
function queryValueOk(route, key, value) {
  if (typeof value !== 'string' || value !== value.trim()) return false;
  if (route.queryShape && route.queryShape[key]) return route.queryShape[key].test(value);
  if (key === 'project') return PROJECT_NAME.test(value);
  if (key === 'agent') return isAgentPath(value);
  if (key === 'status') return (route.queryStatus ?? LIST_STATUS).test(value);
  if (key === 'limit') return LIST_LIMIT.test(value);
  if (key === 'before') return PAGE_CURSOR.test(value);
  return false;
}

/**
 * @param {{ body?: readonly string[] | string, bodyRequired?: readonly string[] }} route
 * @param {string} method
 * @param {string} path
 * @param {unknown} body
 */
function assertBody(route, method, path, body) {
  if (typeof route.guard === 'string') {
    assertPilotGuard(route.guard, method, path, body);
    return;
  }
  if (route.body == null) {
    if (body !== undefined) throw new DaemonRouteError(method, path);
    return;
  }
  if (route.body === 'stop-scope') {
    assertStopBody(method, path, body);
    return;
  }
  if (route.body === 'permission-resolve') {
    assertPermissionBody(method, path, body);
    return;
  }
  if (!isPlain(body) || !Array.isArray(route.body)) throw new DaemonRouteError(method, path);
  const allowed = new Set(route.body);
  const keys = Object.keys(body);
  if (Array.isArray(route.bodyRequired)) {
    // A subset. Every required key is present, and at least one key is sent.
    if (keys.length === 0) throw new DaemonRouteError(method, path);
    for (const key of keys) {
      if (!allowed.has(key)) throw new DaemonRouteError(method, path);
    }
    for (const key of route.bodyRequired) {
      if (!Object.prototype.hasOwnProperty.call(body, key)) throw new DaemonRouteError(method, path);
    }
    return;
  }
  if (keys.length !== allowed.size) throw new DaemonRouteError(method, path);
  for (const key of keys) {
    if (!allowed.has(key)) throw new DaemonRouteError(method, path);
  }
  if (route.name === 'messages.send') assertDirectMessage(method, path, body);
  if (route.name === 'pipelines.run' || route.name === 'workflows.run') {
    assertRunInput(method, path, body);
  }
}

/**
 * The run body is exactly `{ input }`, and `input` is a JSON object of at
 * most `RUN_INPUT_MAX_BYTES`. An array, a string, or a larger object is refused.
 * @param {string} method
 * @param {string} path
 * @param {Record<string, unknown>} body
 */
const RUN_OVERRIDE = new Set([
  'model',
  'backend',
  'extraSkills',
  'extraMcp',
  'allow',
  'model_override',
  'backend_override',
  'extra_skills',
  'extra_mcp_servers',
  'extra_allowed_tools',
  'permission_mode',
  'permissionMode',
  'draft',
]);

function assertRunInput(method, path, body) {
  if (!isPlain(body.input)) throw new DaemonRouteError(method, path);
  for (const key of Object.keys(body.input)) {
    const lower = key.toLowerCase();
    if (RUN_OVERRIDE.has(key) || key.includes('override') || key.includes('Override') || lower.includes('fallback')) {
      throw new DaemonRouteError(method, path);
    }
  }
  let size;
  try {
    size = Buffer.byteLength(JSON.stringify(body.input));
  } catch {
    throw new DaemonRouteError(method, path);
  }
  if (size > RUN_INPUT_MAX_BYTES) throw new DaemonRouteError(method, path);
}

/**
 * @param {{ name?: string, method?: string, path?: string, maxBytes?: number }} route
 * @returns {{ bytes: number, overflow: Error }}
 */
function readCap(route) {
  if (route.name === 'tasks.list') {
    return { bytes: TASK_LIST_MAX_BYTES, overflow: new DaemonBodyError() };
  }
  if (typeof route.tooLarge === 'string') {
    return {
      bytes: typeof route.maxBytes === 'number' ? route.maxBytes : RESPONSE_MAX_BYTES,
      overflow: new DaemonBodyError(route.tooLarge),
    };
  }
  if (typeof route.maxBytes === 'number') {
    return {
      bytes: route.maxBytes,
      overflow: new DaemonBodyError(automationTooLarge(route.method, route.path)),
    };
  }
  return { bytes: RESPONSE_MAX_BYTES, overflow: new DaemonCallError() };
}

/**
 * Exact direct-message body. `from_mission` and `from_agent` are the host's
 * constants. Any other value, including one supplied by the caller, is refused.
 * A work-return payload is refused: release 0.1.8 would wake the recipient.
 * @param {string} method
 * @param {string} path
 * @param {Record<string, unknown>} body
 */
function assertDirectMessage(method, path, body) {
  if (body.from_mission !== DIRECT_FROM_MISSION || body.from_agent !== DIRECT_FROM_AGENT) {
    throw new DaemonRouteError(method, path);
  }
  if (typeof body.to_agent !== 'string' || !NAMED_AGENT.test(body.to_agent)) {
    throw new DaemonRouteError(method, path);
  }
  if (typeof body.kind !== 'string' || !MESSAGE_KIND_NAMES.includes(body.kind)) {
    throw new DaemonRouteError(method, path);
  }
  if (typeof body.payload !== 'string' || body.payload.length < 1 || body.payload.length > MESSAGE_MAX_CHARS) {
    throw new DaemonRouteError(method, path);
  }
  if (isWorkReturnPayload(body.payload)) throw new DaemonRouteError(method, path);
}

/**
 * Resolve body. An approval is `{ behavior: "allow" }` or
 * `{ behavior: "deny", message? }`. A question adds `updatedInput` of
 * `{ answers, note? }` or `{ plan }`. `scope`, `paste`, and every other key
 * are refused before fetch.
 * @param {string} method
 * @param {string} path
 * @param {unknown} body
 */
function assertPermissionBody(method, path, body) {
  if (!isPlain(body)) throw new DaemonRouteError(method, path);
  if (body.behavior !== 'allow' && body.behavior !== 'deny') throw new DaemonRouteError(method, path);
  const keys = Object.keys(body);
  for (const key of keys) {
    if (key !== 'behavior' && key !== 'message' && key !== 'updatedInput') {
      throw new DaemonRouteError(method, path);
    }
  }
  if (body.behavior === 'deny') {
    if (Object.prototype.hasOwnProperty.call(body, 'updatedInput')) throw new DaemonRouteError(method, path);
    if (!Object.prototype.hasOwnProperty.call(body, 'message')) {
      if (keys.length !== 1) throw new DaemonRouteError(method, path);
      return;
    }
    if (keys.length !== 2) throw new DaemonRouteError(method, path);
    if (typeof body.message !== 'string' || body.message.length < 1 || body.message.length > DENY_MESSAGE_MAX) {
      throw new DaemonRouteError(method, path);
    }
    if (body.message.includes('\u0000')) throw new DaemonRouteError(method, path);
    return;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'message')) throw new DaemonRouteError(method, path);
  if (!Object.prototype.hasOwnProperty.call(body, 'updatedInput')) {
    if (keys.length !== 1) throw new DaemonRouteError(method, path);
    return;
  }
  if (keys.length !== 2) throw new DaemonRouteError(method, path);
  assertUpdatedInput(method, path, body.updatedInput);
}

/**
 * @param {string} method
 * @param {string} path
 * @param {unknown} value
 */
function assertUpdatedInput(method, path, value) {
  if (!isPlain(value)) throw new DaemonRouteError(method, path);
  const keys = Object.keys(value);
  const answers = Object.prototype.hasOwnProperty.call(value, 'answers');
  const plan = Object.prototype.hasOwnProperty.call(value, 'plan');
  const note = Object.prototype.hasOwnProperty.call(value, 'note');
  if (answers === plan) throw new DaemonRouteError(method, path);
  if (plan && note) throw new DaemonRouteError(method, path);
  for (const key of keys) {
    if (key !== 'answers' && key !== 'plan' && key !== 'note') throw new DaemonRouteError(method, path);
  }
  if (answers && !isPlain(value.answers)) throw new DaemonRouteError(method, path);
  if (plan && !isPlain(value.plan)) throw new DaemonRouteError(method, path);
  if (note) {
    if (typeof value.note !== 'string' || value.note.length < 1 || value.note.length > ANSWER_NOTE_MAX) {
      throw new DaemonRouteError(method, path);
    }
  }
  let size;
  try {
    size = Buffer.byteLength(JSON.stringify(value));
  } catch {
    throw new DaemonRouteError(method, path);
  }
  if (size > UPDATED_INPUT_MAX_BYTES) throw new DaemonRouteError(method, path);
}

/**
 * Exactly `{ agent }` or `{ project }`. Anything else, including both, is refused.
 * @param {string} method
 * @param {string} path
 * @param {unknown} body
 */
function assertStopBody(method, path, body) {
  if (!isPlain(body)) throw new DaemonRouteError(method, path);
  const keys = Object.keys(body);
  if (keys.length !== 1 || (keys[0] !== 'agent' && keys[0] !== 'project')) {
    throw new DaemonRouteError(method, path);
  }
  const value = body[keys[0]];
  if (keys[0] === 'agent' && !isAgentPath(value)) throw new DaemonRouteError(method, path);
  if (keys[0] === 'project' && !PROJECT_NAME.test(value)) throw new DaemonRouteError(method, path);
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlain(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Connection never established. The request did not leave. */
const NOT_SENT_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
]);

/**
 * True when `fetch` failed after the request may have been written.
 * A refused connection or an unknown host is false.
 * @param {unknown} err
 */
function requestMayHaveLeft(err) {
  return !causeCodes(err).some((code) => NOT_SENT_CODES.has(code));
}

/**
 * @param {unknown} err
 * @returns {string[]}
 */
function causeCodes(err) {
  /** @type {string[]} */
  const codes = [];
  const seen = new Set();
  /**
   * @param {unknown} value
   * @param {number} depth
   */
  const walk = (value, depth) => {
    if (!value || typeof value !== 'object' || depth > 6 || seen.has(value)) return;
    seen.add(value);
    const code = /** @type {{ code?: unknown }} */ (value).code;
    if (typeof code === 'string' && code) codes.push(code);
    if (/** @type {{ cause?: unknown }} */ (value).cause) walk(/** @type {{ cause?: unknown }} */ (value).cause, depth + 1);
    const errors = /** @type {{ errors?: unknown }} */ (value).errors;
    if (Array.isArray(errors)) {
      for (const item of errors) walk(item, depth + 1);
    }
  };
  walk(err, 0);
  return codes;
}

/**
 * The response status is a success and the body then failed. The mutator
 * may already have landed.
 * @param {unknown} err
 */
function withSent(err) {
  if (err instanceof DaemonCallError) {
    err.sent = true;
    return err;
  }
  return new DaemonCallError(true);
}

/**
 * Stops after one byte past the cap so a large daemon body is not buffered.
 * The overflowing chunk is not kept, and the bytes are not parsed.
 * @param {Response} response
 * @param {number} maxBytes
 * @param {Error} overflow Thrown when the body crosses `maxBytes`.
 * @returns {Promise<string>}
 */
async function readCappedText(response, maxBytes, overflow) {
  const reader = response.body?.getReader();
  if (!reader) return '';
  /** @type {Uint8Array[]} */
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const step = await reader.read();
      if (step.done) break;
      size += step.value.byteLength;
      if (size > maxBytes) {
        try { await reader.cancel(); } catch { /* the cap is the result */ }
        throw overflow;
      }
      chunks.push(step.value);
    }
  } catch (err) {
    try { await reader.cancel(); } catch { /* already closed */ }
    if (err instanceof DaemonCallError || err instanceof DaemonBodyError) throw err;
    throw new DaemonCallError();
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
}

/**
 * @param {unknown} value
 * @param {string[]} needles
 * @returns {unknown}
 */
export function scrubValue(value, needles) {
  if (typeof value === 'string') {
    let out = value;
    for (const needle of needles) {
      if (needle.length >= 8 && out.includes(needle)) out = out.split(needle).join('[redacted]');
    }
    return out;
  }
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, needles));
  if (value && typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = scrubValue(item, needles);
    return out;
  }
  return value;
}
