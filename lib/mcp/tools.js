import {
  APPROVAL_MESSAGE,
  MESSAGE_MAX_CHARS,
  PILOT_AGENT,
  PROJECT_PATTERN,
  WAIT_DEFAULT_S,
  WAIT_MAX_S,
} from '../constants.js';
import { assistantTextFromEvents, boundMessage } from './assistant-text.js';
import { DOCTRINE_RULE, readDoctrine } from './doctrine.js';
import { noteTranscriptFailure } from './note.js';
import { forgetWatched, rememberLaunched, rememberSent, watchedText, watchedTurnDone, watchedTurnState } from './turn-watch.js';
import { WATCH_TOOLS } from './watch-tools.js';
import { ALERT_PROPERTY, assertAlertConfigured, noteLaunchFromResult, parseAlert } from './watch.js';

const PROJECT = new RegExp(PROJECT_PATTERN);

/**
 * Read tools. ChatGPT treats a tool with no `readOnlyHint` as a write and
 * asks for confirmation. `openWorldHint` stays true: every tool talks to Timon.
 */
export const READ_ONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
});

/**
 * @param {{ destructive?: boolean, idempotent?: boolean }} [options]
 */
export function writeAnnotations(options = {}) {
  return {
    readOnlyHint: false,
    destructiveHint: options.destructive === true,
    idempotentHint: options.idempotent === true,
    openWorldHint: true,
  };
}

/**
 * Closed tool list. A name that is not here is refused before any facade call.
 * `inputSchema` is strict: `additionalProperties` is false on every tool.
 * The first sentence of each description says when to use the tool.
 * `description` is what the daemon publishes, and it names only these six
 * tools. `hostDescription`, when set, replaces it on the host list, which
 * also contains the tools that sentence names.
 */
export const TOOLS = [
  {
    name: 'ask_main',
    annotations: writeAnnotations(),
    description: `Mandates the pilot: \`_main\`, or \`<project>.main\` when \`project\` is set. Without \`mission_id\`, starts a mission. With \`mission_id\`, sends a follow-up on that pilot mission. The message is at most 20,000 characters. No other agent name, and no backend, model, or permission override. ${DOCTRINE_RULE}`,
    hostDescription: `Mandates the pilot: \`_main\`, or \`<project>.main\` when \`project\` is set. Use \`launch_mission\` for any other existing role, and \`send_agent\` for an inbox message that is not a mission. Without \`mission_id\`, starts a mission. With \`mission_id\`, sends a follow-up on that pilot mission. The message is at most 20,000 characters. No other agent name, and no backend, model, or permission override. ${DOCTRINE_RULE}`,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        message: { type: 'string', minLength: 1, maxLength: MESSAGE_MAX_CHARS },
        project: { type: 'string', pattern: PROJECT_PATTERN },
        mission_id: { type: 'string', minLength: 1, maxLength: 200 },
        alert: ALERT_PROPERTY,
      },
      required: ['message'],
    },
    run: askMain,
  },
  {
    name: 'get_reply',
    annotations: READ_ONLY_ANNOTATIONS,
    description: 'Reads the assistant text of the last turn of a mission this plugin started, at most 20,000 characters, and the mission state. The prompt is not returned. Use `wait` to block until that turn finishes.',
    hostDescription: 'Reads the assistant text of the last turn of a mission this plugin started, at most 20,000 characters, and the mission state. The prompt is not returned. Use `wait` to block until that turn finishes. Use `get_mission_state` for any mission, without the text, and `get_mission_message` for one event by id.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mission_id: { type: 'string', minLength: 1, maxLength: 200 },
      },
      required: ['mission_id'],
    },
    run: getReply,
  },
  {
    name: 'wait',
    annotations: READ_ONLY_ANNOTATIONS,
    description: 'Blocks until the turn of a mission this plugin started is finished, 25 seconds by default and 50 at most, then returns the same shape as `get_reply` plus `done`. Use `get_reply` for one read with no wait. `done` is true when `turn_complete` is set and the turn is not active, when `liveness` is `turn_done` and the turn is not active, or when the status is terminal.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mission_id: { type: 'string', minLength: 1, maxLength: 200 },
        timeout_s: { type: 'number', minimum: 0, maximum: WAIT_MAX_S },
      },
      required: ['mission_id'],
    },
    run: waitForTurn,
  },
  {
    name: 'list_missions',
    annotations: READ_ONLY_ANNOTATIONS,
    description: 'Lists only the missions this plugin started. Returned fields: id, agent_name, status, title, started_at, ended_at. The prompt is not returned.',
    hostDescription: 'Lists only the missions this plugin started. Use `list_all_missions` for every mission on this Timon. Returned fields: id, agent_name, status, title, started_at, ended_at. The prompt is not returned.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { type: 'string', pattern: '^[a-z0-9_-]{1,40}$' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
    run: listMissions,
  },
  {
    name: 'list_tasks',
    annotations: READ_ONLY_ANNOTATIONS,
    description: 'Lists only the tasks this plugin created. Read only. The description is not returned.',
    hostDescription: 'Lists only the tasks this plugin created. Use `list_all_tasks` for every task, and `get_task` to read one task with its description. Read only. The description is not returned.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        project: { type: 'string', pattern: PROJECT_PATTERN },
        status: { type: 'string', enum: ['PENDING', 'IN_PROGRESS', 'DONE', 'BLOCKED'] },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
    run: listTasks,
  },
  {
    name: 'create_task',
    annotations: writeAnnotations(),
    description: `Creates one chore assigned to the orchestrator \`<project>.main\`, for the pilot to split. Backend, model, pipeline, and permission are not parameters. The call counts against the operator's spawn approval and quota. ${DOCTRINE_RULE}`,
    hostDescription: `Creates one chore assigned to the orchestrator \`<project>.main\`, for the pilot to split. Use \`add_task\` when the type is not chore or the agent is not \`<project>.main\`. Backend, model, pipeline, and permission are not parameters. The call counts against the operator's spawn approval and quota. ${DOCTRINE_RULE}`,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        project: { type: 'string', pattern: PROJECT_PATTERN },
        title: { type: 'string', minLength: 1, maxLength: 500 },
        description: { type: 'string', maxLength: MESSAGE_MAX_CHARS },
        alert: ALERT_PROPERTY,
      },
      required: ['project', 'title', 'description'],
    },
    run: createTask,
  },
  {
    name: 'fonctionnement',
    annotations: READ_ONLY_ANNOTATIONS,
    description: 'Returns how Timon works, before delegating or reporting: workspaces, projects (permanent or ephemeral), lots and sessions, one Kanban per workspace, who mandates whom, and the three report views (Réalisé, Action en cours, Plan). `summary` is the text the server sends in `initialize`; `doctrine` is the full text, or null with `complete: false` when this server cannot read it. No argument. Read only.',
    hostDescription: 'Returns how Timon works, before delegating or reporting: workspaces, projects (permanent or ephemeral), lots and sessions, one Kanban per workspace, who mandates whom, and the three report views (Réalisé, Action en cours, Plan). `summary` is the text the server sends in `initialize`; `doctrine` is the full text, or null with `complete: false` when this server cannot read it. On this host, call `realise`, `en_cours`, and `plan` for those three views. No argument. Read only. Inside the daemon those three tools are absent.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    run: async () => readDoctrine(),
  },
].concat(WATCH_TOOLS);

const TOOL_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));

/**
 * @param {string} name
 */
export function findTool(name) {
  return TOOL_BY_NAME.get(name);
}

/**
 * @param {object} schema
 * @param {unknown} value
 * @returns {{ ok: true, value: Record<string, unknown> } | { ok: false, message: string }}
 */
export function validateInput(schema, value) {
  const input = value === undefined ? {} : value;
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, message: 'arguments must be an object' };
  }
  const record = /** @type {Record<string, unknown>} */ (input);
  const properties = schema.properties ?? {};
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(record)) {
      if (!Object.prototype.hasOwnProperty.call(properties, key)) {
        return { ok: false, message: `unexpected property \`${key}\`` };
      }
    }
  }
  for (const key of schema.required ?? []) {
    if (record[key] === undefined) return { ok: false, message: `\`${key}\` is required` };
  }
  for (const [key, spec] of Object.entries(properties)) {
    if (record[key] === undefined) continue;
    const problem = checkProperty(key, spec, record[key]);
    if (problem) return { ok: false, message: problem };
  }
  return { ok: true, value: record };
}

/**
 * @param {object} ctx
 * @param {string} name
 * @param {Record<string, unknown>} args Validated arguments.
 * @param {string | null} [subscriber] Follow-up subscriber. Never a secret.
 */
export async function runTool(ctx, name, args, subscriber = null) {
  const tool = TOOL_BY_NAME.get(name);
  if (!tool) return toolError('unknown tool');
  let alert = null;
  if (args && Object.prototype.hasOwnProperty.call(args, 'alert')) {
    alert = parseAlert(args.alert);
  }
  if (alert) assertAlertConfigured(ctx, alert);
  try {
    const data = await tool.run(ctx, args, subscriber);
    if (subscriber) {
      try {
        noteLaunchFromResult(ctx, subscriber, name, data, alert);
      } catch {
        if (ctx.log && typeof ctx.log.warn === 'function') ctx.log.warn('watch note failed');
      }
    }
    return toolSuccess(data);
  } catch (err) {
    if (err && err.name === 'WatchInputError') throw err;
    const message = explainToolError(err);
    if (message) return toolError(message);
    throw err;
  }
}

/**
 * One refusal is final. Callers must not loop on this result.
 * @param {unknown} err
 * @returns {string | null}
 */
export function explainToolError(err) {
  if (!err || typeof err !== 'object') return null;
  const error = /** @type {{ name?: string, code?: string, reason?: string, message?: string }} */ (err);
  if (error.name === 'PluginPolicyError' || error.reason === 'spawn_policy') {
    return APPROVAL_MESSAGE;
  }
  if (error.code === 'turn_in_progress') {
    return 'A turn is in progress. Wait for it to finish before sending another message.';
  }
  if (error.code === 'not_running') {
    return 'The mission has no running process and cannot be resumed.';
  }
  if (error.name === 'PluginMissionError' && error.code === 'not_found') return 'Mission not found.';
  if (error.name === 'PluginTaskError' && error.code === 'not_found') return 'Task not found.';
  if (error.name === 'PluginPermissionError') return 'Missing permission for this call.';
  if (error.name === 'PluginMissionError' || error.name === 'PluginTaskError') {
    return error.message || 'call refused';
  }
  return null;
}

/**
 * @param {unknown} data
 */
function toolSuccess(data) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: data,
    isError: false,
  };
}

/**
 * @param {string} message
 */
export function toolError(message) {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

/**
 * @param {unknown} project
 * @returns {string}
 */
function pilotOf(project) {
  if (project === undefined) return PILOT_AGENT;
  if (typeof project !== 'string' || !PROJECT.test(project)) {
    throw Object.assign(new Error('project is invalid'), { name: 'PluginMissionError', code: 'invalid' });
  }
  return `${project}.main`;
}

/**
 * Spawn carries only the agent and the mission text. Overrides (`model`,
 * `backend`, `extraSkills`, `extraMcp`, `allow`) would raise `override_denied`
 * and are never sent.
 * @param {object} ctx
 * @param {Record<string, unknown>} args
 */
async function askMain(ctx, args, subscriber = null) {
  const message = /** @type {string} */ (args.message);
  if (typeof args.mission_id === 'string') {
    await ctx.missions.send(args.mission_id, message);
    // Only after send returns. A refusal must not register or clear the turn.
    rememberSent(ctx, args.mission_id);
    return spawnedView(ctx, args.mission_id, null);
  }
  const agent = pilotOf(args.project);
  const missionId = await ctx.missions.spawn({ agent, mission: message });
  rememberLaunched(ctx, missionId);
  // Before the status read. Daemon mode does not poll, so a completion
  // during that read is lost unless the watch row already exists.
  const alert = Object.prototype.hasOwnProperty.call(args, 'alert') ? parseAlert(args.alert) : null;
  noteLaunchFromResult(ctx, subscriber, 'ask_main', {
    mission_id: missionId,
    agent,
    status: 'running',
  }, alert);
  return spawnedView(ctx, missionId, agent);
}

/**
 * The spawn or the send already returned. A failed status read must not
 * throw that id away: the caller keeps it and learns the read failed.
 * @param {object} ctx
 * @param {string} missionId
 * @param {string | null} agent Agent already known, or null after a follow-up.
 */
async function spawnedView(ctx, missionId, agent) {
  try {
    const mission = await ctx.missions.get(missionId);
    if (agent) {
      return {
        mission_id: missionId,
        agent,
        status: mission?.status ?? 'running',
      };
    }
    return {
      mission_id: missionId,
      agent: mission?.agent_name ?? null,
      status: mission?.status ?? null,
    };
  } catch {
    return {
      mission_id: missionId,
      agent,
      status: null,
      status_unread: true,
    };
  }
}

/**
 * State from `ctx.missions.get`, plus the assistant text of the last turn.
 * The text comes from fields already on the mission, from `events` when the
 * row included them, from the watch filled in `apply()`, or from
 * `ctx.missions.assistantText` when the host can read a chat tail. The
 * prompt is never copied.
 * @param {object} ctx
 * @param {Record<string, unknown>} args
 */
async function getReply(ctx, args) {
  const mission = await readMission(ctx, /** @type {string} */ (args.mission_id));
  return replyOf(ctx, mission);
}

/**
 * Polls until the turn is over or the timeout. A terminal status returns at
 * once. A finished turn whose assistant text is still missing keeps polling
 * until that text appears or the timeout: the `turn_complete` event can land
 * before the assistant row. The text and the turn flag come from the watch
 * started in `apply()`, or from fields the host copied onto the row.
 * @param {object} ctx
 * @param {Record<string, unknown>} args
 */
async function waitForTurn(ctx, args) {
  const missionId = /** @type {string} */ (args.mission_id);
  const timeoutS = args.timeout_s === undefined ? WAIT_DEFAULT_S : /** @type {number} */ (args.timeout_s);
  const timeoutMs = Math.min(WAIT_MAX_S, Math.max(0, timeoutS)) * 1000;
  let signaled = false;
  /** Text copied before `mission_complete` drops the buffer. */
  let seen = null;
  /**
   * A follow-up send or a new user event clears the watched turn. The
   * `turn_complete` that finished the previous turn must not finish this one.
   * A mission that is not in the buffer keeps the in-request signal.
   */
  function dropStaleSignal() {
    if (signaled && watchedTurnState(ctx, missionId) === 'open') {
      signaled = false;
      seen = null;
    }
  }
  let unsubscribe = () => {};
  if (typeof ctx.events?.on === 'function') {
    try {
      const off = ctx.events.on('turn_complete', (event) => {
        if (!event || typeof event !== 'object') return;
        const id = event.missionId ?? event.mission_id;
        if (id !== missionId) return;
        signaled = true;
        const text = watchedText(ctx, missionId);
        if (text) seen = text;
      });
      if (typeof off === 'function') unsubscribe = off;
    } catch {
      // The host stub throws, and a daemon without the permission throws.
      // Polling still sees the row flags and the buffer filled in apply().
      unsubscribe = () => {};
    }
  }
  try {
    let last = await readMission(ctx, missionId);
    const deadline = Date.now() + timeoutMs;
    const pollMs = Math.min(500, Math.max(20, Math.floor(timeoutMs / 8) || 20));
    while (true) {
      dropStaleSignal();
      if (signaled) {
        try {
          last = await readMission(ctx, missionId);
        } catch {
          // The event already ended the wait. Keep the last row that loaded.
        }
        dropStaleSignal();
      }
      const finished = signaled || turnFinished(ctx, last);
      if (finished) {
        const reply = await replyOf(ctx, last);
        dropStaleSignal();
        if (signaled || turnFinished(ctx, last)) {
          if (!reply.message && seen) reply.message = seen;
          if (reply.message || TERMINAL.has(last?.status) || Date.now() >= deadline) {
            return { ...reply, done: true };
          }
        }
      } else if (Date.now() >= deadline) {
        break;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await delay(Math.min(pollMs, remaining));
      if (!signaled) last = await readMission(ctx, missionId);
    }
    dropStaleSignal();
    const reply = await finishWait(ctx, last, signaled || turnFinished(ctx, last));
    if (!reply.message && seen) reply.message = seen;
    return reply;
  } finally {
    try { unsubscribe(); } catch { /* the listener is already gone */ }
  }
}

/**
 * @param {object} ctx
 * @param {Record<string, unknown>} args
 */
async function listMissions(ctx, args) {
  /** @type {Record<string, unknown>} */
  const opts = {};
  if (args.status !== undefined) opts.status = args.status;
  if (args.limit !== undefined) opts.limit = args.limit;
  const rows = await ctx.missions.list(opts);
  const list = Array.isArray(rows) ? rows : [];
  return {
    missions: list.map((row) => ({
      id: row?.id ?? null,
      agent_name: row?.agent_name ?? null,
      status: row?.status ?? null,
      title: row?.title ?? null,
      started_at: row?.started_at ?? null,
      ended_at: row?.ended_at ?? null,
    })),
  };
}

/**
 * @param {object} ctx
 * @param {Record<string, unknown>} args
 */
async function listTasks(ctx, args) {
  /** @type {Record<string, unknown>} */
  const opts = {};
  if (args.project !== undefined) opts.project = args.project;
  if (args.status !== undefined) opts.status = args.status;
  if (args.limit !== undefined) opts.limit = args.limit;
  const rows = await ctx.kanban.list(opts);
  const list = Array.isArray(rows) ? rows : [];
  return {
    tasks: list.map((row) => ({
      id: row?.id ?? null,
      title: row?.title ?? null,
      status: row?.status ?? null,
      agent: row?.agent_name ?? row?.agent ?? null,
      project: row?.project ?? null,
      type: row?.type ?? null,
      created_at: row?.created_at ?? null,
      updated_at: row?.updated_at ?? null,
    })),
  };
}

/**
 * The task is a chore for `<project>.main`. Backend, model, pipeline and
 * permission are not forwarded. Creating a task that will run counts as a
 * spawn: a policy refusal becomes a tool error, with no retry here.
 * @param {object} ctx
 * @param {Record<string, unknown>} args
 */
async function createTask(ctx, args) {
  const project = /** @type {string} */ (args.project);
  const agent = pilotOf(project);
  const task = await ctx.kanban.add({
    project,
    title: args.title,
    description: args.description,
    agent,
    type: 'chore',
  });
  return {
    id: task?.id ?? null,
    title: task?.title ?? args.title,
    project,
    agent,
    status: task?.status ?? 'PENDING',
    type: 'chore',
  };
}

/**
 * @param {object} ctx
 * @param {string} missionId
 */
async function readMission(ctx, missionId) {
  const mission = await ctx.missions.get(missionId);
  if (!mission) {
    throw Object.assign(new Error('Mission not found.'), { name: 'PluginMissionError', code: 'not_found' });
  }
  return mission;
}

/**
 * @param {object} ctx
 * @param {object} mission
 * @param {boolean} done
 */
async function finishWait(ctx, mission, done) {
  return { ...(await replyOf(ctx, mission)), done };
}

/**
 * @param {object} ctx
 * @param {object} mission
 */
async function replyOf(ctx, mission) {
  try {
    const reply = shapeReply(mission);
    if (reply.message) return reply;
    const fromEvents = Array.isArray(mission.events) ? assistantTextFromEvents(mission.events) : null;
    if (fromEvents) {
      reply.message = fromEvents;
      return reply;
    }
    const watched = watchedText(ctx, mission.id);
    if (watched) {
      reply.message = watched;
      return reply;
    }
    const read = ctx.missions && ctx.missions.assistantText;
    if (typeof read !== 'function') return reply;
    try {
      const text = await read.call(ctx.missions, mission.id);
      const bounded = boundMessage(text);
      if (bounded) reply.message = bounded;
    } catch (err) {
      noteTranscriptFailure(ctx, err);
    }
    return reply;
  } finally {
    // The reply already holds its own string. Drop the buffer once the
    // process is over so a finished mission does not stay in memory.
    if (TERMINAL.has(mission?.status)) forgetWatched(ctx, mission?.id);
  }
}

/**
 * @param {object} mission
 */
function shapeReply(mission) {
  return {
    mission_id: mission.id,
    agent: mission.agent_name ?? null,
    status: mission.status ?? null,
    title: mission.title ?? null,
    summary: typeof mission.summary === 'string' ? mission.summary : null,
    message: boundMessage(lastAgentMessage(mission)),
    started_at: mission.started_at ?? null,
    ended_at: mission.ended_at ?? null,
  };
}

/**
 * A message already stored on the mission. The prompt (`mission`) is never
 * that message. Chat events are read separately.
 * @param {object} mission
 * @returns {string | null}
 */
function lastAgentMessage(mission) {
  if (!mission || typeof mission !== 'object') return null;
  if (typeof mission.last_message === 'string' && mission.last_message.trim()) {
    return mission.last_message;
  }
  const list = mission.messages;
  if (!Array.isArray(list) || list.length === 0) return null;
  const last = list[list.length - 1];
  if (typeof last === 'string' && last.trim()) return last;
  if (!last || typeof last !== 'object') return null;
  for (const key of ['text', 'content', 'body']) {
    if (typeof last[key] === 'string' && last[key].trim()) return last[key];
  }
  return null;
}

const TERMINAL = new Set(['completed', 'failed', 'terminated', 'cancelled']);

/**
 * The turn is over when the status is terminal, when the watch saw
 * `turn_complete` and the turn is not still active, when the row says
 * `turn_complete` and the turn is not still active, or when `liveness` is
 * `turn_done` and the turn is not still active. A persistent process stays
 * `running` between turns: that status alone is not the end. The daemon row
 * has none of those fields. The watch does.
 * @param {object} ctx
 * @param {object} mission
 */
function turnFinished(ctx, mission) {
  if (TERMINAL.has(mission?.status)) return true;
  const turnActive = mission?.turn_active === true;
  if (mission?.turn_complete === true && !turnActive) return true;
  if (mission?.liveness === 'turn_done' && !turnActive) return true;
  if (!turnActive && watchedTurnDone(ctx, mission?.id)) return true;
  return false;
}

/**
 * @param {number} ms
 */
function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * @param {string} key
 * @param {object} spec
 * @param {unknown} value
 * @returns {string | null}
 */
function checkProperty(key, spec, value) {
  if (spec.enum && !spec.enum.includes(value)) {
    return `\`${key}\` is not an accepted value`;
  }
  if (spec.type === 'string') {
    if (typeof value !== 'string') return `\`${key}\` must be a string`;
    if (spec.minLength != null && value.length < spec.minLength) {
      return `\`${key}\` is too short`;
    }
    if (spec.maxLength != null && value.length > spec.maxLength) {
      return `\`${key}\` is too long`;
    }
    if (spec.pattern && !new RegExp(spec.pattern).test(value)) {
      return `\`${key}\` does not match ${spec.pattern}`;
    }
    return null;
  }
  if (spec.type === 'integer') {
    if (!Number.isInteger(value)) return `\`${key}\` must be an integer`;
    return checkRange(key, spec, value);
  }
  if (spec.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return `\`${key}\` must be a finite number`;
    return checkRange(key, spec, value);
  }
  return null;
}

/**
 * @param {string} key
 * @param {{ minimum?: number, maximum?: number }} spec
 * @param {number} value
 */
function checkRange(key, spec, value) {
  if (spec.minimum != null && value < spec.minimum) return `\`${key}\` is below ${spec.minimum}`;
  if (spec.maximum != null && value > spec.maximum) return `\`${key}\` is above ${spec.maximum}`;
  return null;
}
