/**
 * Body and query checks for the pilot routes. A refused body throws
 * `DaemonRouteError` before `fetch`. The facade builds the same shape and
 * reports a tool error when the caller's arguments are the problem.
 */
import { MESSAGE_MAX_CHARS } from '../lib/constants.js';
import { DaemonRouteError } from './errors.js';
import {
  AGENT_PATH,
  EVENT_ID,
  LIST_LIMIT,
  MISSION_ID,
  NAMED_AGENT,
  PROJECT_NAME,
  RESERVED_MISSION_IDS,
  TASK_TYPE,
  isGitRef,
} from './names.js';

/** Relative bound, Unix epoch, or a calendar date. No newline. */
export const TIME_BOUND = /^(?:[1-9][0-9]{0,4}[mhdw]|[0-9]{10,16}|[0-9]{4}-[0-9]{2}-[0-9]{2}(?:T[0-9]{2}:[0-9]{2}(?::[0-9]{2})?)?)$/;

/** 1..200, no leading zero. The daemon allows 2000; this host does not. */
export const SPAN_LIMIT = /^(?:[1-9]|[1-9][0-9]|1[0-9]{2}|200)$/;

export const PAYLOAD_FLAG = /^[01]$/;

export const SEARCH_Q = /^[^\r\n]{1,500}$/;

export const TODO_STATUS = /^(?:open|done|promoted|all)$/;

export const TODO_URGENCY = /^(?:critical|bug|minor|idea)$/;

export const TODO_PROGRESS = /^(?:todo|analyzed|partial|to_test|done)$/;

export const MEMORY_SCOPE = /^(?:agent|project|role|global)$/;

export const MEMORY_KIND = /^(?:pitfall|decision|preference)$/;

export const MEMORY_TIER = /^(?:normal|core)$/;

/** A role id: one letter, then up to 31 more. */
export const ROLE_ID = /^[a-z][a-z0-9-]{1,31}$/;

export const TRIGGER_SOURCE = /^(?:schedule|event)$/;

const EVENT_KIND = new Set([
  'mission_complete', 'task_done', 'task_blocked', 'agent_message', 'notification', 'todo_done', 'todo_resolved',
]);

const NOTIFY_TYPE = new Set(['report', 'alert']);

/** Bytes of a trigger test payload. Same ceiling as a pipeline `input`. */
const PAYLOAD_MAX_BYTES = 64 * 1024;

const HEADER_NAME = /^[A-Za-z0-9-]{1,40}$/;

const CRON_MAX = 200;

const TRIGGER_NAME_MAX = 120;

const ROUTINE_NAME_MAX = 200;

const TZ_MAX = 100;

/**
 * Query shapes for the pilot reads. Every key the route lists is here.
 * @type {Readonly<Record<string, Readonly<Record<string, RegExp>>>>}
 */
export const PILOT_QUERY = Object.freeze({
  search: Object.freeze({
    q: SEARCH_Q,
    limit: LIST_LIMIT,
    agent: AGENT_PATH,
    project: PROJECT_NAME,
    since: TIME_BOUND,
    until: TIME_BOUND,
  }),
  trace: Object.freeze({
    span_limit: SPAN_LIMIT,
    payload: PAYLOAD_FLAG,
  }),
  todos: Object.freeze({
    status: TODO_STATUS,
    project: PROJECT_NAME,
    urgency: TODO_URGENCY,
    progress: TODO_PROGRESS,
  }),
  memorySearch: Object.freeze({
    q: SEARCH_Q,
  }),
  memoryRules: Object.freeze({
    scope: MEMORY_SCOPE,
    project: PROJECT_NAME,
    agent: AGENT_PATH,
  }),
  triggers: Object.freeze({
    source: TRIGGER_SOURCE,
  }),
});

/**
 * @param {string} kind
 * @param {string} method
 * @param {string} path
 * @param {unknown} body
 */
export function assertPilotGuard(kind, method, path, body) {
  const fail = () => {
    throw new DaemonRouteError(method, path);
  };
  if (kind === 'fork') return assertFork(body, fail);
  if (kind === 'summarize') return assertSummarize(body, fail);
  if (kind === 'todo-create') return assertTodoCreate(body, fail);
  if (kind === 'todo-promote') return assertTodoPromote(body, fail);
  if (kind === 'memory-rule') return assertMemoryRule(body, fail);
  if (kind === 'notify') return assertNotify(body, fail);
  if (kind === 'trigger-create') return assertTriggerCreate(body, fail);
  if (kind === 'trigger-test') return assertTriggerTest(body, fail);
  if (kind === 'routine-create') return assertRoutineCreate(body, fail);
  if (kind === 'routine-update') return assertRoutineUpdate(body, fail);
  fail();
}

/**
 * @param {unknown} body
 * @param {() => void} fail
 */
function assertFork(body, fail) {
  const record = requiredRecord(body, fail);
  const keys = Object.keys(record);
  if (keys.length < 1 || keys.length > 2) fail();
  if (!keys.includes('agent')) fail();
  for (const key of keys) {
    if (key !== 'agent' && key !== 'message') fail();
  }
  if (!NAMED_AGENT.test(record.agent)) fail();
  if (Object.prototype.hasOwnProperty.call(record, 'message') && !isText(record.message, 1, MESSAGE_MAX_CHARS)) fail();
}

/**
 * Absent, or exactly `{ force: true }`. `{ force: false }` is not sent.
 * @param {unknown} body
 * @param {() => void} fail
 */
function assertSummarize(body, fail) {
  if (body === undefined) return;
  const record = requiredRecord(body, fail);
  const keys = Object.keys(record);
  if (keys.length !== 1 || keys[0] !== 'force' || record.force !== true) fail();
}

/**
 * @param {unknown} body
 * @param {() => void} fail
 */
function assertTodoCreate(body, fail) {
  const record = requiredRecord(body, fail);
  onlyKeys(record, ['text', 'project', 'notes', 'urgency', 'progress'], fail);
  if (!isText(record.text, 1, MESSAGE_MAX_CHARS)) fail();
  if (has(record, 'project') && !PROJECT_NAME.test(record.project)) fail();
  if (has(record, 'notes') && !isText(record.notes, 1, MESSAGE_MAX_CHARS)) fail();
  if (has(record, 'urgency') && !TODO_URGENCY.test(record.urgency)) fail();
  if (has(record, 'progress') && !TODO_PROGRESS.test(record.progress)) fail();
}

/**
 * @param {unknown} body
 * @param {() => void} fail
 */
function assertTodoPromote(body, fail) {
  const record = requiredRecord(body, fail);
  onlyKeys(record, ['agent_name', 'type', 'base', 'priority', 'project'], fail);
  if (!NAMED_AGENT.test(record.agent_name)) fail();
  if (has(record, 'type') && !TASK_TYPE.test(record.type)) fail();
  if (has(record, 'base') && !isGitRef(record.base)) fail();
  if (has(record, 'priority') && !isInt(record.priority, -1000, 1000)) fail();
  if (has(record, 'project') && !PROJECT_NAME.test(record.project)) fail();
}

/**
 * @param {unknown} body
 * @param {() => void} fail
 */
function assertMemoryRule(body, fail) {
  const record = requiredRecord(body, fail);
  onlyKeys(record, ['scope', 'kind', 'text', 'tier', 'project', 'agent', 'role'], fail);
  if (!MEMORY_SCOPE.test(record.scope)) fail();
  if (!MEMORY_KIND.test(record.kind)) fail();
  if (!isText(record.text, 1, MESSAGE_MAX_CHARS)) fail();
  if (has(record, 'tier') && !MEMORY_TIER.test(record.tier)) fail();
  const scope = record.scope;
  if (scope === 'agent') {
    if (!AGENT_PATH.test(record.agent)) fail();
    if (has(record, 'project') || has(record, 'role')) fail();
  } else if (scope === 'project') {
    if (!PROJECT_NAME.test(record.project)) fail();
    if (has(record, 'agent') || has(record, 'role')) fail();
  } else if (scope === 'role') {
    if (typeof record.role !== 'string' || !ROLE_ID.test(record.role)) fail();
    if (has(record, 'agent') || has(record, 'project')) fail();
  } else if (has(record, 'agent') || has(record, 'project') || has(record, 'role')) {
    fail();
  }
}

/**
 * @param {unknown} body
 * @param {() => void} fail
 */
function assertNotify(body, fail) {
  const record = requiredRecord(body, fail);
  onlyKeys(record, ['type', 'title', 'body', 'urgent', 'task_id', 'mission_id'], fail);
  if (!NOTIFY_TYPE.has(record.type)) fail();
  if (!isText(record.title, 1, 500)) fail();
  if (has(record, 'body') && !isText(record.body, 1, 5000)) fail();
  if (has(record, 'urgent') && typeof record.urgent !== 'boolean') fail();
  if (has(record, 'task_id') && !isId(record.task_id)) fail();
  if (has(record, 'mission_id') && !isId(record.mission_id)) fail();
}

/**
 * `enabled` must be false. The daemon token is a super-administrator, so an
 * omitted flag would store the trigger already switched on.
 * @param {unknown} body
 * @param {() => void} fail
 */
function assertTriggerCreate(body, fail) {
  const record = requiredRecord(body, fail);
  onlyKeys(record, ['source', 'name', 'enabled', 'config', 'actions'], fail);
  if (!TRIGGER_SOURCE.test(record.source)) fail();
  if (!isLabel(record.name, 1, TRIGGER_NAME_MAX)) fail();
  if (record.enabled !== false) fail();
  if (!isPlain(record.config)) fail();
  if (record.source === 'schedule') {
    onlyKeys(record.config, ['cron', 'tz'], fail);
    if (!isCron(record.config.cron)) fail();
    if (has(record.config, 'tz') && !isTz(record.config.tz)) fail();
  } else {
    const keys = Object.keys(record.config);
    if (keys.length !== 1 || keys[0] !== 'event' || !EVENT_KIND.has(record.config.event)) fail();
  }
  if (!Array.isArray(record.actions) || record.actions.length < 1 || record.actions.length > 5) fail();
  for (const action of record.actions) assertAction(action, fail);
}

/**
 * Absent (a dry run), or payload, headers, and execute.
 * @param {unknown} body
 * @param {() => void} fail
 */
function assertTriggerTest(body, fail) {
  if (body === undefined) return;
  const record = requiredRecord(body, fail);
  onlyKeys(record, ['payload', 'headers', 'execute'], fail);
  if (Object.keys(record).length === 0) fail();
  if (has(record, 'execute') && typeof record.execute !== 'boolean') fail();
  if (has(record, 'payload')) assertPayload(record.payload, fail);
  if (has(record, 'headers')) assertHeaders(record.headers, fail);
}

/**
 * @param {unknown} body
 * @param {() => void} fail
 */
function assertRoutineCreate(body, fail) {
  const record = requiredRecord(body, fail);
  onlyKeys(record, ['name', 'agent_name', 'prompt', 'cron_expr', 'task_type', 'project', 'enabled'], fail);
  if (!isLabel(record.name, 1, ROUTINE_NAME_MAX)) fail();
  if (!NAMED_AGENT.test(record.agent_name)) fail();
  if (!isText(record.prompt, 1, MESSAGE_MAX_CHARS)) fail();
  if (!isCron(record.cron_expr)) fail();
  if (has(record, 'task_type') && !TASK_TYPE.test(record.task_type)) fail();
  if (has(record, 'project') && !PROJECT_NAME.test(record.project)) fail();
  if (record.enabled !== false) fail();
}

/**
 * Fields that change what an enabled routine does on each tick. A rename is
 * not one of them. The daemon token is a super-administrator, so this guard
 * applies the agent rule the daemon would: `enabled` true is refused, and a
 * behaviour change must arrive with `enabled` false.
 */
export const ROUTINE_BEHAVIOUR_KEYS = Object.freeze([
  'agent_name', 'prompt', 'cron_expr', 'task_type', 'project',
]);

/**
 * At least one field. `enabled` true is refused before fetch.
 * @param {unknown} body
 * @param {() => void} fail
 */
function assertRoutineUpdate(body, fail) {
  const record = requiredRecord(body, fail);
  onlyKeys(record, ['name', 'agent_name', 'prompt', 'cron_expr', 'task_type', 'project', 'enabled'], fail);
  if (has(record, 'name') && !isLabel(record.name, 1, ROUTINE_NAME_MAX)) fail();
  if (has(record, 'agent_name') && !NAMED_AGENT.test(record.agent_name)) fail();
  if (has(record, 'prompt') && !isText(record.prompt, 1, MESSAGE_MAX_CHARS)) fail();
  if (has(record, 'cron_expr') && !isCron(record.cron_expr)) fail();
  if (has(record, 'task_type') && !TASK_TYPE.test(record.task_type)) fail();
  if (has(record, 'project') && !PROJECT_NAME.test(record.project)) fail();
  if (has(record, 'enabled') && record.enabled !== false) fail();
  if (ROUTINE_BEHAVIOUR_KEYS.some((key) => has(record, key)) && record.enabled !== false) fail();
}

/**
 * @param {unknown} action
 * @param {() => void} fail
 */
function assertAction(action, fail) {
  if (!isPlain(action) || typeof action.type !== 'string') fail();
  if (action.type === 'todo') {
    onlyKeys(action, ['type', 'text', 'notes', 'project', 'urgency'], fail);
    if (!isText(action.text, 1, 1000)) fail();
    if (has(action, 'notes') && !isText(action.notes, 1, MESSAGE_MAX_CHARS)) fail();
    if (has(action, 'project') && !PROJECT_NAME.test(action.project)) fail();
    if (has(action, 'urgency') && !TODO_URGENCY.test(action.urgency)) fail();
    return;
  }
  if (action.type === 'task') {
    onlyKeys(action, ['type', 'agent', 'prompt', 'title', 'task_type', 'project', 'priority', 'raw', 'silent_return'], fail);
    if (!NAMED_AGENT.test(action.agent)) fail();
    if (!isText(action.prompt, 1, MESSAGE_MAX_CHARS)) fail();
    if (has(action, 'title') && !isText(action.title, 1, 1000)) fail();
    if (has(action, 'task_type') && !TASK_TYPE.test(action.task_type)) fail();
    if (has(action, 'project') && !PROJECT_NAME.test(action.project)) fail();
    if (has(action, 'priority') && !isInt(action.priority, 1, 5)) fail();
    if (has(action, 'raw') && typeof action.raw !== 'boolean') fail();
    if (has(action, 'silent_return') && typeof action.silent_return !== 'boolean') fail();
    return;
  }
  if (action.type === 'notify') {
    onlyKeys(action, ['type', 'title', 'body', 'level', 'urgent'], fail);
    if (!isText(action.title, 1, 1000)) fail();
    if (has(action, 'body') && !isText(action.body, 1, 5000)) fail();
    if (has(action, 'level') && !NOTIFY_TYPE.has(action.level)) fail();
    if (has(action, 'urgent') && typeof action.urgent !== 'boolean') fail();
    return;
  }
  fail();
}

/**
 * @param {unknown} value
 * @param {() => void} fail
 */
function assertPayload(value, fail) {
  if (!isPlain(value)) fail();
  let size;
  try {
    size = Buffer.byteLength(JSON.stringify(value));
  } catch {
    fail();
    return;
  }
  if (size > PAYLOAD_MAX_BYTES) fail();
}

/**
 * @param {unknown} value
 * @param {() => void} fail
 */
function assertHeaders(value, fail) {
  if (!isPlain(value)) fail();
  const keys = Object.keys(value);
  if (keys.length < 1 || keys.length > 20) fail();
  for (const key of keys) {
    if (!HEADER_NAME.test(key)) fail();
    if (/authorization|cookie|secret|token/i.test(key)) fail();
    const header = value[key];
    if (typeof header !== 'string' || header.length < 1 || header.length > 500) fail();
    if (header !== header.trim() || /[\u0000-\u001f]/.test(header)) fail();
  }
}

/**
 * @param {unknown} value
 * @param {() => void} fail
 * @returns {Record<string, unknown>}
 */
function requiredRecord(value, fail) {
  if (!isPlain(value)) {
    fail();
    return {};
  }
  return value;
}

/**
 * @param {Record<string, unknown>} record
 * @param {string[]} allowed
 * @param {() => void} fail
 */
function onlyKeys(record, allowed, fail) {
  const set = new Set(allowed);
  const keys = Object.keys(record);
  if (keys.length === 0) fail();
  for (const key of keys) {
    if (!set.has(key) || key === '__proto__' || key === 'constructor' || key === 'prototype') fail();
  }
}

/**
 * @param {Record<string, unknown>} record
 * @param {string} key
 */
function has(record, key) {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/**
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 */
function isText(value, min, max) {
  return typeof value === 'string'
    && value.length >= min
    && value.length <= max
    && value === value.trim()
    && !value.includes('\u0000');
}

/**
 * A short label. No newline and no `..`.
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 */
function isLabel(value, min, max) {
  return isText(value, min, max) && !value.includes('\n') && !value.includes('\r') && !value.includes('..') && !value.startsWith('/');
}

/**
 * @param {unknown} value
 */
function isCron(value) {
  return isLabel(value, 1, CRON_MAX);
}

/**
 * @param {unknown} value
 */
function isTz(value) {
  return typeof value === 'string'
    && value.length >= 1
    && value.length <= TZ_MAX
    && value === value.trim()
    && !value.includes('..')
    && /^[A-Za-z0-9_+/.-]+$/.test(value);
}

/**
 * @param {unknown} value
 */
function isId(value) {
  return typeof value === 'string' && MISSION_ID.test(value) && !RESERVED_MISSION_IDS.has(value);
}

/**
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 */
function isInt(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlain(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export const RULE_ID = EVENT_ID;
