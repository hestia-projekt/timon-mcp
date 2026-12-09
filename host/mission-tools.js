/**
 * Mission tools for the standalone host. They are mounted on `POST /mcp`
 * ahead of the plugin tools. `lib/` does not list them: inside the
 * daemon the plugin still speaks only to the pilot.
 *
 * Every call is checked against the closed daemon list before the network.
 * A missing plugin bearer is left to the plugin handler, which answers 401.
 */
import { timingSafeEqual } from 'node:crypto';
import { presentedBearer } from '../lib/auth/body.js';
import { sha256Hex } from '../lib/auth/crypto.js';
import { authenticate } from '../lib/auth/index.js';
import { BEARER_SECRET, MESSAGE_MAX_CHARS } from '../lib/constants.js';
import {
  INTERNAL_ERROR,
  INVALID_PARAMS,
  classifyMessage,
  protocolHeaderRejected,
  rpcError,
  rpcResult,
} from '../lib/mcp/jsonrpc.js';
import { acceptsJson, foreignOrigin, header } from '../lib/mcp/origin.js';
import { publishedTool } from '../lib/mcp/annotations.js';
import { DOCTRINE_RULE } from '../lib/mcp/doctrine.js';
import { noteInternalFailure } from '../lib/mcp/note.js';
import {
  READ_ONLY_ANNOTATIONS,
  TOOLS,
  explainToolError,
  toolError,
  validateInput,
  writeAnnotations,
} from '../lib/mcp/tools.js';
import { assertAlertConfigured, noteLaunchFromResult, parseAlert, resolveSubscriber, withUpdates } from '../lib/mcp/watch.js';
import { installLaunchAlerts } from './watch-tools.js';
import { AUTOMATION_TOOLS } from './automation-tools.js';
import { PILOT_TOOLS } from './pilot-tools.js';
import { ROSTER_TOOLS } from './agent-tools.js';
import { KANBAN_TOOLS } from './kanban-tools.js';
import { DECISION_TOOLS } from './decision-tools.js';
import { PENDING_TOOLS } from './pending-tools.js';
import { REPORT_TOOLS } from './report-tools.js';
import { VIEW_TOOLS } from './view-tools.js';
import { AGENT_NAME_MAX, AGENT_PATH, AGENT_READ_MAX, MISSION_ID, NAMED_AGENT, PROJECT_NAME } from './names.js';

const STATUS_ENUM = ['running', 'completed', 'failed', 'terminated'];

/**
 * @param {string} description
 * @param {Record<string, object>} properties
 * @param {string[]} [required]
 */
function schema(description, properties, required) {
  return {
    description,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties,
      ...(required ? { required } : {}),
    },
  };
}

const missionId = { type: 'string', minLength: 1, maxLength: 200, pattern: MISSION_ID.source };
const namedAgent = { type: 'string', maxLength: AGENT_NAME_MAX, pattern: NAMED_AGENT.source };
const readAgent = { type: 'string', maxLength: AGENT_READ_MAX, pattern: AGENT_PATH.source };
const message = { type: 'string', minLength: 1, maxLength: MESSAGE_MAX_CHARS };

export const MISSION_TOOLS = [
  {
    name: 'list_all_missions',
    annotations: READ_ONLY_ANNOTATIONS,
    ...schema(
      'Lists every mission on this Timon, including missions this plugin did not start. Use `list_missions` for only those this plugin started. Filters: project, agent (a display name, including an ephemeral `_eph-…`; `.`, `..`, and the route words active, spawn, ephemeral, and main are refused), and status (running, completed, failed, terminated). The prompt is not returned.',
      {
        project: { type: 'string', pattern: PROJECT_NAME.source },
        agent: readAgent,
        status: { type: 'string', enum: STATUS_ENUM },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    async run(ctx, args) {
      const missions = await ctx.missions.listAll(args);
      return { missions };
    },
  },
  {
    name: 'get_mission_state',
    annotations: READ_ONLY_ANNOTATIONS,
    ...schema(
      'Reads the state of any one mission: status, liveness, turn, parent, and task. No assistant text. Use `get_reply` or `wait` for the last assistant text of a mission this plugin started. The prompt, the transcript, overrides, the owner, and the working directory are not returned.',
      { mission_id: missionId },
      ['mission_id'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.missions.detail(args.mission_id);
    },
  },
  {
    name: 'get_mission_message',
    annotations: READ_ONLY_ANNOTATIONS,
    ...schema(
      'Reads one message of any mission by event id. The text is cut at 20,000 characters. This is not the last reply: use `get_reply` or `wait` for that, and it is not the whole transcript.',
      {
        mission_id: missionId,
        event_id: { type: 'integer', minimum: 1, maximum: 999_999_999_999_999 },
      },
      ['mission_id', 'event_id'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.missions.message(args.mission_id, args.event_id);
    },
  },
  {
    name: 'send_mission',
    annotations: writeAnnotations(),
    ...schema(
      'Sends a follow-up on any mission id, including one this plugin did not start. Use `ask_main` with `mission_id` for a follow-up on the pilot mission you just started, and `steer_mission` when that turn is still running. The call counts against the host spawn window. No override is accepted.',
      { mission_id: missionId, message },
      ['mission_id', 'message'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    async run(ctx, args) {
      const sent = await ctx.missions.sendTo(args.mission_id, args.message);
      return { mission_id: args.mission_id, resumed: sent.resumed === true };
    },
  },
  {
    name: 'steer_mission',
    annotations: writeAnnotations(),
    ...schema(
      'Redirects the turn that is already running. Use `send_mission` when the turn is finished and you want a new one. The call counts against the host spawn window. No override is accepted.',
      { mission_id: missionId, message },
      ['mission_id', 'message'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    async run(ctx, args) {
      const steered = await ctx.missions.steer(args.mission_id, args.message);
      return { mission_id: args.mission_id, ok: true, method: steered.method };
    },
  },
  {
    name: 'interrupt_mission',
    annotations: writeAnnotations({ idempotent: true }),
    ...schema(
      'Interrupts the current turn and does not end the mission. Use `stop_mission` to end it. Does not count against the host spawn window.',
      { mission_id: missionId },
      ['mission_id'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    async run(ctx, args) {
      const outcome = await ctx.missions.interrupt(args.mission_id);
      return { mission_id: args.mission_id, ...outcome };
    },
  },
  {
    name: 'stop_mission',
    annotations: writeAnnotations({ destructive: true, idempotent: true }),
    ...schema(
      'Stops one mission. Use `interrupt_mission` to pause the turn without ending the mission, and `stop_scope` to stop every mission of one agent or one project. The call counts against the host spawn window.',
      { mission_id: missionId },
      ['mission_id'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    async run(ctx, args) {
      const stopped = await ctx.missions.stop(args.mission_id);
      return { mission_id: args.mission_id, ok: true, outcome: stopped.outcome };
    },
  },
  {
    name: 'stop_scope',
    annotations: writeAnnotations({ destructive: true, idempotent: true }),
    ...schema(
      'Stops every mission of one agent (a display name, including an ephemeral `_eph-…`) or one project. Use `stop_mission` for a single mission id. Pass exactly one of agent or project. `.`, `..`, and the route words active, spawn, ephemeral, and main are refused. The call counts against the host spawn window.',
      {
        agent: readAgent,
        project: { type: 'string', pattern: PROJECT_NAME.source },
      },
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.missions.stopScope(args);
    },
  },
  {
    name: 'launch_mission',
    annotations: writeAnnotations(),
    ...schema(
      `Starts a mission on an agent that already exists: \`_main\`, or \`<project>.<role>\`, including a role other than main. Use \`ask_main\` when the target is the pilot and you want the reply through \`get_reply\` and \`wait\`. The host does not create the agent. Backend, model, skills, MCP servers, and permission are not parameters. The call counts against the host spawn window. ${DOCTRINE_RULE}`,
      { agent: namedAgent, message },
      ['agent', 'message'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    async run(ctx, args) {
      const missionId = await ctx.missions.spawn({ agent: args.agent, mission: args.message });
      // A failed read must still return the id, so the watch is recorded
      // and the caller can follow the mission that is already running.
      let status = 'running';
      try {
        const mission = await ctx.missions.detail(missionId);
        if (mission && typeof mission.status === 'string' && mission.status) status = mission.status;
      } catch {
        /* the spawn already succeeded */
      }
      return {
        mission_id: missionId,
        agent: args.agent,
        status,
      };
    },
  },
];

const HOST_TOOLS = MISSION_TOOLS.concat(
  KANBAN_TOOLS,
  ROSTER_TOOLS,
  AUTOMATION_TOOLS,
  PENDING_TOOLS,
  DECISION_TOOLS,
  REPORT_TOOLS,
  PILOT_TOOLS,
  VIEW_TOOLS,
);
installLaunchAlerts(HOST_TOOLS);
const HOST_BY_NAME = new Map(HOST_TOOLS.map((tool) => [tool.name, tool]));

/**
 * @param {{ all: Function }} router
 * @param {object} ctx
 */
export function mountMissionTools(router, ctx) {
  router.all('/mcp', (req, res, next) => handle(req, res, next, ctx));
}

/**
 * @param {object} req
 * @param {object} res
 * @param {Function} next
 * @param {object} ctx
 */
async function handle(req, res, next, ctx) {
  const target = hostTarget(req);
  if (!target) {
    next();
    return;
  }
  let auth;
  try {
    auth = await authenticate(req, ctx);
  } catch {
    next();
    return;
  }
  if (!auth || auth.ok === false) {
    next();
    return;
  }
  // Body was classified by `hostTarget` above. `initialize` is not a host
  // target and falls through; the plugin applies the same header rule.
  if (foreignOrigin(req) || protocolHeaderRejected(header(req, 'mcp-protocol-version'), target.message.method) || !acceptsJson(req)) {
    next();
    return;
  }
  try {
    if (target.kind === 'list') {
      res.status(200).json(rpcResult(target.message.id, { tools: publishedHostTools() }));
      return;
    }
    const validated = validateInput(target.tool.inputSchema, target.arguments);
    if (!validated.ok) {
      res.status(200).json(rpcError(target.message.id, INVALID_PARAMS, validated.message));
      return;
    }
    let alert = null;
    if (Object.prototype.hasOwnProperty.call(validated.value, 'alert')) {
      alert = parseAlert(validated.value.alert);
    }
    if (alert) assertAlertConfigured(ctx, alert);
    const args = { ...validated.value };
    delete args.alert;
    const caller = target.tool.needsCaller ? await resolveCaller(req, ctx) : undefined;
    const subscriber = await resolveSubscriber(req, ctx);
    const data = await target.tool.run(ctx, args, caller);
    try {
      noteLaunchFromResult(ctx, subscriber, target.tool.name, data, alert);
    } catch {
      if (ctx.log && typeof ctx.log.warn === 'function') ctx.log.warn('watch note failed');
    }
    const result = withUpdates(ctx, subscriber, toolSuccess(data), target.tool.name);
    res.status(200).json(rpcResult(target.message.id, result));
  } catch (err) {
    if (res.headersSent) return;
    if (err && (err.name === 'WatchInputError' || err.name === 'ViewInputError')) {
      res.status(200).json(rpcError(target.message.id, INVALID_PARAMS, err.message));
      return;
    }
    const message = explainToolError(err);
    if (message) {
      const subscriber = await resolveSubscriber(req, ctx);
      const result = withUpdates(ctx, subscriber, toolError(message), target.tool.name);
      res.status(200).json(rpcResult(target.message.id, result));
      return;
    }
    noteInternalFailure(ctx, err);
    res.status(200).json(rpcError(target.message.id, INTERNAL_ERROR, 'internal error'));
  }
}

/**
 * @param {object} req
 */
function hostTarget(req) {
  if (!req || req.method !== 'POST') return null;
  const message = classifyMessage(req.body);
  if (message.kind !== 'request') return null;
  if (message.method === 'tools/list') return { kind: 'list', message };
  if (message.method !== 'tools/call') return null;
  const params = message.params && typeof message.params === 'object'
    ? /** @type {Record<string, unknown>} */ (message.params)
    : null;
  const name = params && typeof params.name === 'string' ? params.name : '';
  const tool = HOST_BY_NAME.get(name);
  if (!tool) return null;
  return { kind: 'call', message, tool, arguments: params ? params.arguments : undefined };
}

/**
 * The OAuth subject already stored for this bearer, or the static bearer.
 * The token itself is not returned. A subject that is not a digest is ignored.
 * @param {object} req
 * @param {object} ctx
 * @returns {Promise<{ kind: 'static' } | { kind: 'oauth', subject: string } | { kind: 'none' }>}
 */
async function resolveCaller(req, ctx) {
  const presented = presentedBearer(req);
  if (!presented.present || !presented.token) return { kind: 'none' };
  let staticToken;
  try {
    staticToken = await ctx.secrets.get(BEARER_SECRET);
  } catch {
    staticToken = undefined;
  }
  if (typeof staticToken === 'string' && sameSecret(staticToken, presented.token)) {
    return { kind: 'static' };
  }
  let row;
  try {
    row = ctx.sql.prepare(
      `SELECT subject FROM oauth_tokens
       WHERE token_hash = ? AND kind = 'access' AND revoked_at IS NULL`,
    ).get(sha256Hex(presented.token));
  } catch {
    return { kind: 'none' };
  }
  const subject = row && typeof row.subject === 'string' ? row.subject : '';
  if (!/^[0-9a-f]{64}$/.test(subject)) return { kind: 'none' };
  return { kind: 'oauth', subject };
}

/**
 * @param {string} left
 * @param {string} right
 */
function sameSecret(left, right) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Tools the standalone host publishes. The six plugin tools use
 * `hostDescription` when they have one, so a pointer to a host tool is said
 * only on this list.
 */
export function publishedHostTools() {
  return TOOLS.map((tool) => publishedTool({
    ...tool,
    description: tool.hostDescription || tool.description,
  })).concat(HOST_TOOLS.map((tool) => publishedTool(tool)));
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
