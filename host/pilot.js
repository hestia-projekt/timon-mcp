/**
 * Pilot calls that are not missions, tasks, roster, or automation.
 * Reads do not take a spawn slot. A call that creates work does.
 * Killing a mission takes a slot, the same as stopping one.
 * Deleting a task, parking an idea, writing a memory rule, posting a
 * notification, and creating a trigger or a routine do not: those two are
 * stored switched off. Updating a routine never takes a slot and cannot
 * switch one on.
 */
import { MESSAGE_MAX_CHARS } from '../lib/constants.js';
import { DaemonBodyError, DaemonCallError, DaemonRouteError, PluginMissionError, PluginTaskError } from './errors.js';
import { AUTOMATION_ID, EVENT_ID, MISSION_ID, PROJECT_NAME, isGitRef, isMissionId, isNamedAgent, shownAgent } from './names.js';
import { ROLE_ID, ROUTINE_BEHAVIOUR_KEYS, assertPilotGuard } from './pilot-guard.js';

const TEXT_MAX = MESSAGE_MAX_CHARS;
const SPAN_PAYLOAD_MAX = 2000;
const SNIPPET_MAX = 500;
const HIT_MAX = 100;
const TODO_LIST_MAX = 200;
const RULE_LIST_MAX = 200;
const TRACE_MISSIONS_MAX = 50;
const TRACE_TASKS_MAX = 100;
const TRACE_MESSAGES_MAX = 50;
const ACTION_LIST_MAX = 5;
const WORKSPACE_PROJECTS_MAX = 100;

/**
 * @param {object} deps
 * @param {{ request: Function }} deps.client
 * @param {{ take: Function }} deps.quota
 */
export function createPilotFacade(deps) {
  const { client, quota } = deps;

  return {
    /**
     * @param {unknown} missionId
     */
    async kill(missionId) {
      const id = requireMission(missionId);
      take(quota);
      const result = await call(() => client.request('DELETE', `/api/missions/${id}`), PluginMissionError);
      if (result.status !== 200) throw httpError(PluginMissionError, result.status, result.json, 'mission');
      const outcome = result.json && typeof result.json === 'object' ? result.json.outcome : null;
      return { ok: true, outcome: outcome === 'killed' || outcome === 'closed' ? outcome : 'killed' };
    },

    /**
     * @param {Record<string, unknown>} args
     */
    async fork(args) {
      const id = requireMission(args.mission_id);
      if (!isNamedAgent(args.agent)) throw new PluginMissionError('invalid', 'agent is invalid');
      const body = { agent: args.agent };
      if (args.message !== undefined) {
        if (!isText(args.message, 1, TEXT_MAX)) throw new PluginMissionError('invalid', 'message is invalid');
        body.message = args.message;
      }
      take(quota);
      const result = await call(() => client.request('POST', `/api/missions/${id}/fork`, body), PluginMissionError);
      if (result.status !== 200 && result.status !== 201) throw httpError(PluginMissionError, result.status, result.json, 'mission');
      return projectFork(result.json);
    },

    /**
     * @param {Record<string, unknown>} args
     */
    async summarize(args) {
      const id = requireMission(args.mission_id);
      if (args.force !== undefined && args.force !== true && args.force !== false) {
        throw new PluginMissionError('invalid', 'force is invalid');
      }
      const body = args.force === true ? { force: true } : undefined;
      take(quota);
      const result = await call(() => client.request('POST', `/api/missions/${id}/summarize`, body), PluginMissionError);
      if (result.status !== 200) throw httpError(PluginMissionError, result.status, result.json, 'mission');
      return projectSummary(result.json);
    },

    /**
     * @param {Record<string, unknown>} args
     */
    async search(args) {
      const query = {};
      if (args.q !== undefined) query.q = String(args.q);
      if (args.agent !== undefined) query.agent = String(args.agent);
      if (args.project !== undefined) query.project = String(args.project);
      if (args.since !== undefined) query.since = String(args.since);
      if (args.until !== undefined) query.until = String(args.until);
      query.limit = String(args.limit === undefined ? 30 : args.limit);
      const result = await call(() => client.request('GET', '/api/missions/search', undefined, query), PluginMissionError);
      if (result.status !== 200) throw httpError(PluginMissionError, result.status, result.json, 'search');
      return projectSearch(result.json);
    },

    /**
     * @param {Record<string, unknown>} args
     */
    async trace(args) {
      const id = requireMission(args.trace_id);
      const limit = args.span_limit === undefined ? 50 : args.span_limit;
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        throw new PluginMissionError('invalid', 'span_limit is invalid');
      }
      if (args.include_payload !== undefined && typeof args.include_payload !== 'boolean') {
        throw new PluginMissionError('invalid', 'include_payload is invalid');
      }
      const include = args.include_payload === true;
      const query = { span_limit: String(limit), payload: include ? '1' : '0' };
      const result = await call(() => client.request('GET', `/api/trace/${id}`, undefined, query), PluginMissionError);
      if (result.status !== 200) throw httpError(PluginMissionError, result.status, result.json, 'trace');
      return projectTrace(result.json, { include, limit });
    },

    /**
     * @param {Record<string, unknown>} args
     */
    async deleteTask(args) {
      const id = requireMission(args.task_id, PluginTaskError);
      if (args.confirm !== id) throw new PluginTaskError('invalid', 'confirm must repeat the task id');
      const result = await call(() => client.request('DELETE', `/api/tasks/${id}`), PluginTaskError);
      if (result.status !== 200) throw httpError(PluginTaskError, result.status, result.json, 'task');
      return { ok: true, task_id: id };
    },

    /**
     * @param {Record<string, unknown>} args
     */
    async listTodos(args) {
      const query = {};
      if (args.status !== undefined) query.status = String(args.status);
      if (args.project !== undefined) query.project = String(args.project);
      if (args.urgency !== undefined) query.urgency = String(args.urgency);
      if (args.progress !== undefined) query.progress = String(args.progress);
      const result = await call(
        () => client.request('GET', '/api/project-todo', undefined, Object.keys(query).length ? query : undefined),
        PluginMissionError,
      );
      if (result.status !== 200) throw httpError(PluginMissionError, result.status, result.json, 'todo');
      return projectTodos(result.json);
    },

    /**
     * @param {Record<string, unknown>} args
     */
    async addTodo(args) {
      if (!isText(args.text, 1, TEXT_MAX)) throw new PluginMissionError('invalid', 'text is invalid');
      const body = { text: args.text };
      copyOptional(body, args, ['project', 'notes', 'urgency', 'progress']);
      const result = await call(() => client.request('POST', '/api/project-todo', body), PluginMissionError);
      if (result.status !== 200 && result.status !== 201) throw httpError(PluginMissionError, result.status, result.json, 'todo');
      const item = projectTodo(result.json && result.json.item);
      if (!item) throw new PluginMissionError('failed', 'daemon response was refused');
      return { item };
    },

    /**
     * @param {Record<string, unknown>} args
     */
    async promoteTodo(args) {
      const id = requireRuleId(args.todo_id);
      if (!isNamedAgent(args.agent)) throw new PluginMissionError('invalid', 'agent is invalid');
      const body = { agent_name: args.agent };
      if (args.type !== undefined) body.type = args.type;
      if (args.base !== undefined) {
        if (!isGitRef(args.base)) throw new PluginMissionError('invalid', 'base is invalid');
        body.base = args.base;
      }
      if (args.priority !== undefined) {
        if (!Number.isInteger(args.priority)) throw new PluginMissionError('invalid', 'priority is invalid');
        body.priority = args.priority;
      }
      if (args.project !== undefined) body.project = args.project;
      take(quota);
      const result = await call(() => client.request('POST', `/api/project-todo/${id}/promote`, body), PluginMissionError);
      if (result.status !== 200 && result.status !== 201) throw httpError(PluginMissionError, result.status, result.json, 'todo');
      return projectPromotion(result.json);
    },

    /**
     * @param {Record<string, unknown>} args
     */
    async searchMemory(args) {
      if (typeof args.q !== 'string' || !args.q) throw new PluginMissionError('invalid', 'q is invalid');
      const result = await call(() => client.request('GET', '/api/memory/search', undefined, { q: args.q }), PluginMissionError);
      if (result.status !== 200) throw httpError(PluginMissionError, result.status, result.json, 'memory');
      return projectMemorySearch(result.json);
    },

    /**
     * @param {Record<string, unknown>} args
     */
    async listRules(args) {
      const query = {};
      if (args.scope !== undefined) query.scope = String(args.scope);
      if (args.project !== undefined) query.project = String(args.project);
      if (args.agent !== undefined) query.agent = String(args.agent);
      const result = await call(
        () => client.request('GET', '/api/memory/rules', undefined, Object.keys(query).length ? query : undefined),
        PluginMissionError,
      );
      if (result.status !== 200) throw httpError(PluginMissionError, result.status, result.json, 'rule');
      return projectRules(result.json);
    },

    /**
     * @param {Record<string, unknown>} args
     */
    async addRule(args) {
      const body = memoryBody(args);
      const result = await call(() => client.request('POST', '/api/memory/rules', body), PluginMissionError);
      if (result.status !== 200 && result.status !== 201) throw httpError(PluginMissionError, result.status, result.json, 'rule');
      const rule = projectRule(result.json && (result.json.rule || result.json));
      if (!rule) throw new PluginMissionError('failed', 'daemon response was refused');
      return { rule };
    },

    /**
     * @param {unknown} ruleId
     */
    async removeRule(ruleId) {
      const id = requireRuleId(ruleId);
      const result = await call(() => client.request('DELETE', `/api/memory/rules/${id}`), PluginMissionError);
      if (result.status !== 200) throw httpError(PluginMissionError, result.status, result.json, 'rule');
      return { ok: true, id };
    },

    /**
     * @param {Record<string, unknown>} args
     */
    async notify(args) {
      if (args.type !== 'report' && args.type !== 'alert') throw new PluginMissionError('invalid', 'type is invalid');
      if (!isText(args.title, 1, 500)) throw new PluginMissionError('invalid', 'title is invalid');
      if (args.urgent !== undefined && typeof args.urgent !== 'boolean') {
        throw new PluginMissionError('invalid', 'urgent is invalid');
      }
      const body = { type: args.type, title: args.title };
      if (args.body !== undefined) body.body = args.body;
      if (args.urgent !== undefined) body.urgent = args.urgent;
      if (args.task_id !== undefined) body.task_id = args.task_id;
      if (args.mission_id !== undefined) body.mission_id = args.mission_id;
      const result = await call(() => client.request('POST', '/api/notifications', body), PluginMissionError);
      if (result.status !== 200 && result.status !== 201) throw httpError(PluginMissionError, result.status, result.json, 'notification');
      const note = result.json && result.json.notification;
      const id = note && (typeof note.id === 'string' || typeof note.id === 'number') ? String(note.id) : null;
      return { ok: true, id: id && id.length <= 200 ? id : null, type: args.type };
    },

    /**
     * @param {Record<string, unknown>} args
     */
    async listTriggers(args) {
      const query = args.source !== undefined ? { source: String(args.source) } : undefined;
      const result = await call(() => client.request('GET', '/api/triggers', undefined, query), PluginMissionError);
      if (result.status !== 200) throw httpError(PluginMissionError, result.status, result.json, 'trigger');
      const rows = result.json && Array.isArray(result.json.triggers) ? result.json.triggers : [];
      return { triggers: rows.map(projectTrigger).filter(Boolean) };
    },

    /**
     * @param {Record<string, unknown>} args
     */
    async createTrigger(args) {
      const actions = requireActions(args.actions);
      const body = {
        source: args.source,
        name: args.name,
        enabled: false,
        config: args.config,
        actions,
      };
      const result = await call(() => client.request('POST', '/api/triggers', body), PluginMissionError);
      if (result.status !== 200 && result.status !== 201) throw httpError(PluginMissionError, result.status, result.json, 'trigger');
      const trigger = projectTrigger(result.json && (result.json.trigger || result.json));
      if (!trigger) throw new PluginMissionError('failed', 'daemon response was refused');
      return { trigger, needs_activation: true };
    },

    /**
     * @param {Record<string, unknown>} args
     */
    async testTrigger(args) {
      const id = requireAutomation(args.trigger_id);
      if (args.execute !== undefined && typeof args.execute !== 'boolean') {
        throw new PluginMissionError('invalid', 'execute is invalid');
      }
      /** @type {Record<string, unknown> | undefined} */
      let body;
      if (args.payload !== undefined || args.headers !== undefined || args.execute === true) {
        body = {};
        if (args.payload !== undefined) body.payload = args.payload;
        if (args.headers !== undefined) body.headers = args.headers;
        if (args.execute === true) body.execute = true;
      }
      // Same body the daemon client refuses. Checked here so a payload past
      // 64 KiB or a forbidden header never reads the list and never takes a slot.
      refuseTriggerTestBody(id, body);
      // The slot is taken only after the list proves the trigger is one this
      // host is willing to run. A dry run does not read the list.
      if (args.execute === true) {
        const row = await loadTriggerRow(client, id);
        if (!row) throw new PluginMissionError('missing', 'trigger not found');
        if (!triggerRunnable(row)) {
          throw new PluginMissionError('invalid', 'only a schedule or event trigger whose every action is todo, task, or notify can be run');
        }
        take(quota);
      }
      const result = await call(() => client.request('POST', `/api/triggers/${id}/test`, body), PluginMissionError);
      if (result.status !== 200) throw httpError(PluginMissionError, result.status, result.json, 'trigger');
      return projectTriggerTest(result.json);
    },

    /**
     * @param {Record<string, unknown>} args
     */
    async createRoutine(args) {
      const body = {
        name: args.name,
        agent_name: args.agent_name,
        prompt: args.prompt,
        cron_expr: args.cron_expr,
        enabled: false,
      };
      if (args.task_type !== undefined) body.task_type = args.task_type;
      if (args.project !== undefined) body.project = args.project;
      const result = await call(() => client.request('POST', '/api/routines', body), PluginMissionError);
      if (result.status !== 200 && result.status !== 201) throw httpError(PluginMissionError, result.status, result.json, 'routine');
      const routine = projectRoutine(result.json && result.json.routine);
      if (!routine) throw new PluginMissionError('failed', 'daemon response was refused');
      return { routine, needs_activation: true };
    },

    /**
     * @param {Record<string, unknown>} args
     */
    async updateRoutine(args) {
      const id = requireAutomation(args.routine_id);
      if (args.enabled === true) {
        throw new PluginMissionError('invalid', 'a person switches a routine on in the Triggers page');
      }
      if (args.enabled !== undefined && args.enabled !== false) {
        throw new PluginMissionError('invalid', 'enabled is invalid');
      }
      const body = {};
      for (const key of ['name', 'agent_name', 'prompt', 'cron_expr', 'task_type', 'project', 'enabled']) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      const behaviour = ROUTINE_BEHAVIOUR_KEYS.some((key) => args[key] !== undefined);
      if (behaviour) body.enabled = false;
      if (Object.keys(body).length === 0) throw new PluginMissionError('invalid', 'routine update is empty');
      const result = await call(() => client.request('PUT', `/api/routines/${id}`, body), PluginMissionError);
      if (result.status !== 200) throw httpError(PluginMissionError, result.status, result.json, 'routine');
      const routine = projectRoutine(result.json && (result.json.routine || result.json));
      if (!routine) throw new PluginMissionError('failed', 'daemon response was refused');
      return behaviour ? { routine, needs_activation: true } : { routine };
    },

    async listWorkspaces() {
      const result = await call(() => client.request('GET', '/api/workspaces'), PluginMissionError);
      if (result.status !== 200) throw httpError(PluginMissionError, result.status, result.json, 'workspace');
      const rows = result.json && Array.isArray(result.json.workspaces) ? result.json.workspaces : [];
      return { workspaces: rows.map(projectWorkspace).filter(Boolean) };
    },
  };
}

const RUNNABLE_ACTION = new Set(['todo', 'task', 'notify']);

/**
 * The list, not the projection: a webhook source and a script action are
 * still on the row, and `list_triggers` hides both.
 * @param {{ request: Function }} client
 * @param {string} id
 */
async function loadTriggerRow(client, id) {
  const result = await call(() => client.request('GET', '/api/triggers'), PluginMissionError);
  if (result.status !== 200) throw httpError(PluginMissionError, result.status, result.json, 'trigger');
  const rows = result.json && Array.isArray(result.json.triggers) ? result.json.triggers : [];
  for (const row of rows) {
    if (row && typeof row === 'object' && /** @type {{ id?: unknown }} */ (row).id === id) return row;
  }
  return null;
}

/**
 * @param {unknown} row
 */
function triggerRunnable(row) {
  if (!row || typeof row !== 'object') return false;
  const source = /** @type {{ source?: unknown, actions?: unknown }} */ (row).source;
  if (source !== 'schedule' && source !== 'event') return false;
  const actions = /** @type {{ actions?: unknown }} */ (row).actions;
  if (!Array.isArray(actions)) return false;
  return actions.every((action) => action && typeof action === 'object' && RUNNABLE_ACTION.has(action.type));
}

/**
 * The daemon client applies this guard inside `request`, after `take`.
 * A refusal there would already have spent the slot.
 * @param {string} id
 * @param {Record<string, unknown> | undefined} body
 */
function refuseTriggerTestBody(id, body) {
  if (body === undefined) return;
  try {
    assertPilotGuard('trigger-test', 'POST', `/api/triggers/${id}/test`, body);
  } catch (err) {
    if (err instanceof DaemonRouteError) {
      throw new PluginMissionError('route_denied', 'daemon route is not allowed');
    }
    throw err;
  }
}

/**
 * The slot stays taken if the daemon call fails.
 * @param {{ take?: Function }} quota
 */
function take(quota) {
  if (!quota || typeof quota.take !== 'function') throw new Error('spawn quota is required');
  quota.take();
}

/**
 * @param {() => Promise<{ status: number, json: unknown }>} run
 * @param {new (code: string, message: string) => Error} ErrorClass
 */
async function call(run, ErrorClass) {
  try {
    return await run();
  } catch (err) {
    if (err instanceof ErrorClass) throw err;
    if (err instanceof DaemonBodyError) throw new ErrorClass('too_large', err.message);
    if (err instanceof DaemonCallError) throw new ErrorClass('unreachable', 'daemon is unreachable');
    if (err instanceof DaemonRouteError) throw new ErrorClass('route_denied', 'daemon route is not allowed');
    throw new ErrorClass('failed', 'call refused');
  }
}

/**
 * @param {new (code: string, message: string) => Error} ErrorClass
 * @param {number} status
 * @param {unknown} json
 * @param {string} noun
 */
function httpError(ErrorClass, status, json, noun) {
  if (status === 404) {
    if (ErrorClass === PluginTaskError) throw new PluginTaskError('not_found', 'Task not found.');
    if (noun === 'mission') throw new PluginMissionError('not_found', 'Mission not found.');
    throw new PluginMissionError('missing', `${noun} not found`);
  }
  if (status === 409) throw new ErrorClass('conflict', safeText(json) || 'conflict');
  if (status === 400) throw new ErrorClass('invalid', safeText(json) || 'invalid');
  if (status === 403) throw new ErrorClass('forbidden', 'call refused');
  if (status === 503) throw new ErrorClass('unavailable', 'notifications module disabled');
  throw new ErrorClass('failed', 'call refused');
}

/**
 * A daemon error string, only when it cannot carry a path or a secret.
 * @param {unknown} json
 */
function safeText(json) {
  if (!json || typeof json !== 'object') return '';
  const error = /** @type {{ error?: unknown }} */ (json).error;
  if (typeof error !== 'string' || error.length < 1 || error.length > 300) return '';
  if (/[\u0000-\u001f]/.test(error)) return '';
  if (error.includes('/') || error.includes('\\')) return '';
  if (/secret|token|bearer|password/i.test(error)) return '';
  return error;
}

/**
 * @param {unknown} value
 * @param {new (code: string, message: string) => Error} [ErrorClass]
 */
function requireMission(value, ErrorClass = PluginMissionError) {
  if (!isMissionId(value)) throw new ErrorClass('invalid', 'id is invalid');
  return value;
}

/**
 * @param {unknown} value
 */
function requireRuleId(value) {
  if (typeof value !== 'string' && typeof value !== 'number') throw new PluginMissionError('invalid', 'id is invalid');
  const text = String(value);
  if (!EVENT_ID.test(text)) throw new PluginMissionError('invalid', 'id is invalid');
  return text;
}

/**
 * @param {unknown} value
 */
function requireAutomation(value) {
  if (typeof value !== 'string' || !AUTOMATION_ID.test(value) || value.includes('..')) {
    throw new PluginMissionError('invalid', 'id is invalid');
  }
  if (value === 'proposals' || value === 'hooks' || value === 'runs') {
    throw new PluginMissionError('invalid', 'id is invalid');
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 */
function isText(value, min, max) {
  return typeof value === 'string' && value.length >= min && value.length <= max && value === value.trim() && !value.includes('\u0000');
}

/**
 * @param {Record<string, unknown>} body
 * @param {Record<string, unknown>} args
 * @param {string[]} keys
 */
function copyOptional(body, args, keys) {
  for (const key of keys) {
    if (args[key] !== undefined) body[key] = args[key];
  }
}

/**
 * @param {Record<string, unknown>} args
 */
function memoryBody(args) {
  if (typeof args.scope !== 'string' || typeof args.kind !== 'string' || !isText(args.text, 1, TEXT_MAX)) {
    throw new PluginMissionError('invalid', 'rule is invalid');
  }
  /** @type {Record<string, unknown>} */
  const body = { scope: args.scope, kind: args.kind, text: args.text };
  if (args.tier !== undefined) body.tier = args.tier;
  if (args.scope === 'agent') {
    if (args.project !== undefined || args.role !== undefined) {
      throw new PluginMissionError('invalid', 'selector does not match scope');
    }
    if (typeof args.agent !== 'string') throw new PluginMissionError('invalid', 'agent is invalid');
    body.agent = args.agent;
  } else if (args.scope === 'project') {
    if (args.agent !== undefined || args.role !== undefined) {
      throw new PluginMissionError('invalid', 'selector does not match scope');
    }
    if (typeof args.project !== 'string' || !PROJECT_NAME.test(args.project)) {
      throw new PluginMissionError('invalid', 'project is invalid');
    }
    body.project = args.project;
  } else if (args.scope === 'role') {
    if (args.agent !== undefined || args.project !== undefined) {
      throw new PluginMissionError('invalid', 'selector does not match scope');
    }
    if (typeof args.role !== 'string' || !ROLE_ID.test(args.role)) throw new PluginMissionError('invalid', 'role is invalid');
    body.role = args.role;
  } else if (args.agent !== undefined || args.project !== undefined || args.role !== undefined) {
    throw new PluginMissionError('invalid', 'selector does not match scope');
  }
  return body;
}

/**
 * @param {unknown} value
 */
function requireActions(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > ACTION_LIST_MAX) {
    throw new PluginMissionError('invalid', 'action is invalid');
  }
  for (const action of value) {
    if (!action || typeof action !== 'object' || Array.isArray(action)) {
      throw new PluginMissionError('invalid', 'action is invalid');
    }
    const type = /** @type {{ type?: unknown }} */ (action).type;
    if (type !== 'todo' && type !== 'task' && type !== 'notify') {
      throw new PluginMissionError('invalid', 'action is invalid');
    }
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {number} max
 */
function cut(value, max) {
  if (typeof value !== 'string') return null;
  if (value.includes('\u0000')) return null;
  return value.length > max ? value.slice(0, max) : value;
}

/**
 * @param {unknown} value
 */
function stamp(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * @param {unknown} value
 */
function flag(value) {
  return value === true || value === 1;
}

/**
 * Rows a projection accepted, then the cap.
 * `total` counts those rows before the cap.
 * `truncated` is true when some were left out.
 * @param {unknown[]} accepted
 * @param {number} max
 */
function boundAccepted(accepted, max) {
  return {
    items: accepted.slice(0, max),
    total: accepted.length,
    truncated: accepted.length > max,
  };
}

/**
 * @param {unknown} json
 */
function projectFork(json) {
  const row = json && typeof json === 'object' ? /** @type {Record<string, unknown>} */ (json) : {};
  const missionId = typeof row.missionId === 'string' ? row.missionId : row.mission_id;
  if (!isMissionId(missionId)) throw new PluginMissionError('failed', 'daemon response was refused');
  return {
    mission_id: missionId,
    summary: cut(row.summary, TEXT_MAX),
    cached: row.cached === true,
  };
}

/**
 * @param {unknown} json
 */
function projectSummary(json) {
  const row = json && typeof json === 'object' ? /** @type {Record<string, unknown>} */ (json) : {};
  const eventId = row.eventId ?? row.event_id;
  return {
    summary: cut(row.summary, TEXT_MAX),
    cached: row.cached === true,
    event_id: typeof eventId === 'number' && EVENT_ID.test(String(eventId)) ? eventId : null,
  };
}

/**
 * @param {unknown} json
 */
function projectSearch(json) {
  const row = json && typeof json === 'object' ? /** @type {Record<string, unknown>} */ (json) : {};
  const hits = Array.isArray(row.hits) ? row.hits : [];
  const bounded = boundAccepted(hits.map(projectHit).filter(Boolean), HIT_MAX);
  return {
    q: cut(row.q, 500) ?? '',
    count: Number.isInteger(row.count) ? row.count : hits.length,
    hits: bounded.items,
    total: bounded.total,
    truncated: bounded.truncated,
    progress: projectProgress(row.progress),
  };
}

/**
 * @param {unknown} value
 */
function projectHit(value) {
  if (!value || typeof value !== 'object') return null;
  const row = /** @type {Record<string, unknown>} */ (value);
  if (!isMissionId(row.mission_id)) return null;
  return {
    mission_id: row.mission_id,
    role: cut(row.role, 40),
    ts: stamp(row.ts),
    event_id: typeof row.event_id === 'number' && EVENT_ID.test(String(row.event_id)) ? row.event_id : null,
    agent_name: shownAgent(row.agent_name),
    status: cut(row.status, 40),
    started_at: stamp(row.started_at),
    task_id: isMissionId(row.task_id) ? row.task_id : null,
    task_title: cut(row.task_title, 500),
    snippet: cut(row.snippet, SNIPPET_MAX),
  };
}

/**
 * @param {unknown} value
 */
function projectProgress(value) {
  if (!value || typeof value !== 'object') return { cursor: null, max_event_id: null, fragments: null, done: false };
  const row = /** @type {Record<string, unknown>} */ (value);
  return {
    cursor: stamp(row.cursor),
    max_event_id: stamp(row.maxEventId),
    fragments: stamp(row.fragments),
    done: row.done === true,
  };
}

/**
 * @param {unknown} json
 * @param {{ include: boolean, limit: number }} opts
 */
function projectTrace(json, opts) {
  const row = json && typeof json === 'object' ? /** @type {Record<string, unknown>} */ (json) : {};
  const missions = Array.isArray(row.missions) ? row.missions : [];
  const tasks = Array.isArray(row.tasks) ? row.tasks : [];
  const messages = Array.isArray(row.agent_messages) ? row.agent_messages : [];
  const spans = Array.isArray(row.spans) ? row.spans : [];
  const missionBound = boundAccepted(missions.map(projectTraceMission).filter(Boolean), TRACE_MISSIONS_MAX);
  const taskBound = boundAccepted(tasks.map(projectTraceTask).filter(Boolean), TRACE_TASKS_MAX);
  const messageBound = boundAccepted(messages.map(projectTraceMessage).filter(Boolean), TRACE_MESSAGES_MAX);
  const spanBound = boundAccepted(spans.map((span) => projectSpan(span, opts.include)).filter(Boolean), opts.limit);
  return {
    trace_id: isMissionId(row.trace_id) ? row.trace_id : null,
    missions: missionBound.items,
    missions_total: missionBound.total,
    missions_truncated: missionBound.truncated,
    tasks: taskBound.items,
    tasks_total: taskBound.total,
    tasks_truncated: taskBound.truncated,
    messages: messageBound.items,
    messages_total: messageBound.total,
    messages_truncated: messageBound.truncated,
    spans: spanBound.items,
    spans_total: stamp(row.spans_total),
    spans_truncated: row.spans_truncated === true || spanBound.truncated,
    aggregates: projectAggregates(row.aggregates),
  };
}

/**
 * @param {unknown} value
 */
function projectTraceMission(value) {
  if (!value || typeof value !== 'object') return null;
  const row = /** @type {Record<string, unknown>} */ (value);
  if (!isMissionId(row.id)) return null;
  return {
    id: row.id,
    status: cut(row.status, 40),
    agent_name: shownAgent(row.agent_name),
    started_at: stamp(row.started_at),
    ended_at: stamp(row.ended_at),
    parent_mission_id: isMissionId(row.parent_mission_id) ? row.parent_mission_id : null,
    task_id: isMissionId(row.task_id) ? row.task_id : null,
  };
}

/**
 * @param {unknown} value
 */
function projectTraceTask(value) {
  if (!value || typeof value !== 'object') return null;
  const row = /** @type {Record<string, unknown>} */ (value);
  if (!isMissionId(row.id)) return null;
  return {
    id: row.id,
    title: cut(row.title, 500),
    status: cut(row.status, 40),
    agent_name: shownAgent(row.agent_name ?? row.agent),
    project: typeof row.project === 'string' && PROJECT_NAME.test(row.project) ? row.project : null,
    type: cut(row.type, 40),
  };
}

/**
 * @param {unknown} value
 */
function projectTraceMessage(value) {
  if (!value || typeof value !== 'object') return null;
  const row = /** @type {Record<string, unknown>} */ (value);
  const text = typeof row.payload === 'string' ? row.payload : (typeof row.text === 'string' ? row.text : null);
  const id = typeof row.id === 'number' ? row.id : (typeof row.id === 'string' ? row.id : null);
  return {
    id: typeof id === 'number' && EVENT_ID.test(String(id)) ? id : (isMissionId(id) ? id : null),
    kind: cut(row.kind ?? row.role, 40),
    from_agent: shownAgent(row.from_agent),
    to_agent: shownAgent(row.to_agent),
    ts: stamp(row.ts ?? row.created_at),
    text: cut(text, TEXT_MAX),
  };
}

/**
 * @param {unknown} value
 * @param {boolean} include
 */
function projectSpan(value, include) {
  if (!value || typeof value !== 'object') return null;
  const row = /** @type {Record<string, unknown>} */ (value);
  const id = typeof row.id === 'string' || typeof row.id === 'number' ? String(row.id) : '';
  if (!id || id.length > 200 || id.includes('..') || id.includes('/')) return null;
  /** @type {Record<string, unknown>} */
  const span = {
    id,
    kind: cut(row.kind, 40),
    name: cut(row.name ?? row.type, 120),
    status: cut(row.status, 40),
    started_at: stamp(row.started_at ?? row.start),
  };
  // Release 0.1.8 stores the wide columns as `input`, `output`, and `error`.
  // `payload=0` omits them. A stray copy is still dropped unless the caller asked.
  if (include) {
    span.input = cut(row.input, SPAN_PAYLOAD_MAX);
    span.output = cut(row.output, SPAN_PAYLOAD_MAX);
    span.error = cut(row.error, SPAN_PAYLOAD_MAX);
  }
  return span;
}

/**
 * @param {unknown} value
 */
function projectAggregates(value) {
  if (!value || typeof value !== 'object') return {};
  /** @type {Record<string, number>} */
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (!/^[a-z_]{1,40}$/.test(key)) continue;
    if (typeof item === 'number' && Number.isFinite(item)) out[key] = item;
  }
  return out;
}

/**
 * @param {unknown} json
 */
function projectTodos(json) {
  const row = json && typeof json === 'object' ? /** @type {Record<string, unknown>} */ (json) : {};
  const items = Array.isArray(row.items) ? row.items : [];
  const bounded = boundAccepted(items.map(projectTodo).filter(Boolean), TODO_LIST_MAX);
  return {
    items: bounded.items,
    open: stamp(row.open),
    total: bounded.total,
    truncated: bounded.truncated,
  };
}

/**
 * @param {unknown} value
 */
function projectTodo(value) {
  if (!value || typeof value !== 'object') return null;
  const row = /** @type {Record<string, unknown>} */ (value);
  const id = typeof row.id === 'number' ? row.id : Number(row.id);
  if (!Number.isInteger(id) || id < 1 || !EVENT_ID.test(String(id))) return null;
  return {
    id,
    text: cut(row.text, TEXT_MAX),
    project: typeof row.project === 'string' && PROJECT_NAME.test(row.project) ? row.project : null,
    notes: cut(row.notes, TEXT_MAX),
    urgency: cut(row.urgency, 20),
    progress: cut(row.progress, 20),
    status: cut(row.status, 20),
    task_id: isMissionId(row.task_id) ? row.task_id : null,
  };
}

/**
 * @param {unknown} json
 */
function projectPromotion(json) {
  const row = json && typeof json === 'object' ? /** @type {Record<string, unknown>} */ (json) : {};
  const task = row.task && typeof row.task === 'object' ? /** @type {Record<string, unknown>} */ (row.task) : {};
  const item = projectTodo(row.item);
  return {
    task_id: isMissionId(task.id) ? task.id : null,
    title: cut(task.title, 500),
    status: cut(task.status, 40),
    item,
  };
}

/**
 * @param {unknown} json
 */
function projectMemorySearch(json) {
  const row = json && typeof json === 'object' ? /** @type {Record<string, unknown>} */ (json) : {};
  const hits = Array.isArray(row.hits) ? row.hits : [];
  const bounded = boundAccepted(hits.map(projectMemoryHit).filter(Boolean), HIT_MAX);
  return {
    q: cut(row.q, 500) ?? '',
    count: Number.isInteger(row.count) ? row.count : hits.length,
    total: bounded.total,
    truncated: row.truncated === true || bounded.truncated,
    hits: bounded.items,
  };
}

/**
 * @param {unknown} value
 */
function projectMemoryHit(value) {
  if (!value || typeof value !== 'object') return null;
  const row = /** @type {Record<string, unknown>} */ (value);
  const id = typeof row.id === 'number' ? row.id : null;
  /** @type {Record<string, unknown>} */
  const hit = {
    scope: cut(row.scope, 20),
    id,
    kind: cut(row.kind, 20),
    text: cut(row.text, 240),
  };
  if (typeof row.file === 'string' && isRelativeFile(row.file)) hit.file = row.file;
  return hit;
}

/**
 * @param {string} value
 */
function isRelativeFile(value) {
  if (value.length < 1 || value.length > 200) return false;
  if (value.startsWith('/') || value.includes('..') || value.includes('\\')) return false;
  return /^[A-Za-z0-9._/-]+$/.test(value);
}

/**
 * @param {unknown} json
 */
function projectRules(json) {
  const row = json && typeof json === 'object' ? /** @type {Record<string, unknown>} */ (json) : {};
  const rules = Array.isArray(row.rules) ? row.rules : [];
  const bounded = boundAccepted(rules.map(projectRule).filter(Boolean), RULE_LIST_MAX);
  return {
    rules: bounded.items,
    total: bounded.total,
    truncated: bounded.truncated,
  };
}

/**
 * @param {unknown} value
 */
function projectRule(value) {
  if (!value || typeof value !== 'object') return null;
  const row = /** @type {Record<string, unknown>} */ (value);
  const id = typeof row.id === 'number' ? row.id : Number(row.id);
  if (!Number.isInteger(id) || !EVENT_ID.test(String(id))) return null;
  return {
    id,
    scope: cut(row.scope, 20),
    kind: cut(row.kind, 20),
    tier: cut(row.tier, 20),
    text: cut(row.text, TEXT_MAX),
    agent: shownAgent(row.agent),
    project: typeof row.project === 'string' && PROJECT_NAME.test(row.project) ? row.project : null,
    role: typeof row.role === 'string' && ROLE_ID.test(row.role) ? row.role : null,
  };
}

/**
 * @param {unknown} value
 */
function projectTrigger(value) {
  if (!value || typeof value !== 'object') return null;
  const row = /** @type {Record<string, unknown>} */ (value);
  const id = typeof row.id === 'string' ? row.id : '';
  if (!AUTOMATION_ID.test(id) || id.includes('..')) return null;
  const source = row.source === 'schedule' || row.source === 'event' ? row.source : null;
  if (!source) return null;
  const actions = Array.isArray(row.actions) ? row.actions : null;
  const bounded = projectActionTypes(actions);
  return {
    id,
    name: cut(row.name, 120),
    source,
    enabled: flag(row.enabled),
    actions: bounded.actions,
    actions_total: bounded.total,
    actions_truncated: bounded.truncated,
    other_actions: actions === null || actions.some((action) => !runnableAction(action)),
  };
}

/**
 * @param {unknown} action
 */
function runnableAction(action) {
  return Boolean(action) && typeof action === 'object' && RUNNABLE_ACTION.has(/** @type {{ type?: unknown }} */ (action).type);
}

/**
 * @param {unknown} value
 */
function projectActionTypes(value) {
  if (!Array.isArray(value)) return { actions: [], total: 0, truncated: false };
  const bounded = boundAccepted(value.filter(runnableAction), ACTION_LIST_MAX);
  return {
    actions: bounded.items.map((action) => ({ type: /** @type {{ type: string }} */ (action).type })),
    total: bounded.total,
    truncated: bounded.truncated,
  };
}

/**
 * @param {unknown} json
 */
function projectTriggerTest(json) {
  const row = json && typeof json === 'object' ? /** @type {Record<string, unknown>} */ (json) : {};
  const status = typeof row.status === 'string' ? row.status : '';
  const safe = status === 'dry_run' || status === 'ignored' || status === 'received' || status === 'error' ? status : 'dry_run';
  return { status: safe, executed: safe === 'received' || safe === 'error' };
}

/**
 * No prompt and no owner. Same fields as the routine read.
 * @param {unknown} value
 */
function projectRoutine(value) {
  if (!value || typeof value !== 'object') return null;
  const row = /** @type {Record<string, unknown>} */ (value);
  const id = typeof row.id === 'string' ? row.id : '';
  if (!AUTOMATION_ID.test(id) || id.includes('..')) return null;
  return {
    id,
    name: cut(row.name, 200),
    agent_name: shownAgent(row.agent_name),
    task_type: cut(row.task_type, 20),
    cron_expr: cut(row.cron_expr, 200),
    enabled: flag(row.enabled),
    project: typeof row.project === 'string' && PROJECT_NAME.test(row.project) ? row.project : null,
    last_run_at: stamp(row.last_run_at),
    next_run_at: stamp(row.next_run_at),
  };
}

const WORKSPACE_SLUG = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/**
 * @param {unknown} value
 */
function projectWorkspace(value) {
  if (!value || typeof value !== 'object') return null;
  const row = /** @type {Record<string, unknown>} */ (value);
  if (typeof row.slug !== 'string' || !WORKSPACE_SLUG.test(row.slug)) return null;
  const name = typeof row.name === 'string' && !row.name.startsWith('/') && !row.name.includes('..') && row.name.length <= 80
    ? row.name
    : null;
  const projects = Array.isArray(row.projects)
    ? row.projects.filter((item) => typeof item === 'string' && PROJECT_NAME.test(item))
    : [];
  const bounded = boundAccepted(projects, WORKSPACE_PROJECTS_MAX);
  return {
    slug: row.slug,
    name,
    color: typeof row.color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(row.color) ? row.color : null,
    lead_agent: shownAgent(row.lead_agent),
    projects: bounded.items,
    projects_total: bounded.total,
    projects_truncated: bounded.truncated,
  };
}
