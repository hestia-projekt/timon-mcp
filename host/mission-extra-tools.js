/**
 * Mission pilot tools that are not in `host/mission-tools.js`.
 * `lib/` does not list them. Inside the daemon the plugin still speaks only
 * to the pilot, and only about the missions it started.
 */
import { MESSAGE_MAX_CHARS } from '../lib/constants.js';
import { DOCTRINE_RULE } from '../lib/mcp/doctrine.js';
import { AGENT_NAME_MAX, AGENT_PATH, AGENT_READ_MAX, MISSION_ID, NAMED_AGENT, PROJECT_NAME } from './names.js';
import { SEARCH_Q, TIME_BOUND } from './pilot-guard.js';

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false };
const IDEMPOTENT_WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true };
const DESTROY = { readOnlyHint: false, destructiveHint: true, idempotentHint: true };

const missionId = { type: 'string', minLength: 1, maxLength: 200, pattern: MISSION_ID.source };
const namedAgent = { type: 'string', maxLength: AGENT_NAME_MAX, pattern: NAMED_AGENT.source };
const readAgent = { type: 'string', maxLength: AGENT_READ_MAX, pattern: AGENT_PATH.source };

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

export const MISSION_EXTRA_TOOLS = [
  {
    name: 'kill_mission',
    annotations: DESTROY,
    ...schema(
      'Stops one mission and finalizes it when the row is still running. Same daemon route as stop_mission, and it counts against the host spawn window the same way. The id is any mission, not only one this host started.',
      { mission_id: missionId },
      ['mission_id'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.pilot.kill(args.mission_id);
    },
  },
  {
    name: 'fork_mission',
    annotations: WRITE,
    ...schema(
      `Forks a mission onto an agent that already exists: \`_main\`, or \`<project>.<role>\`. Optional message is the continuation. Backend, model, and reasoning effort are not parameters. The summary is cut at 20,000 characters. Counts against the host spawn window. ${DOCTRINE_RULE}`,
      {
        mission_id: missionId,
        agent: namedAgent,
        message: { type: 'string', minLength: 1, maxLength: MESSAGE_MAX_CHARS },
      },
      ['mission_id', 'agent'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.pilot.fork(args);
    },
  },
  {
    name: 'summarize_mission',
    annotations: IDEMPOTENT_WRITE,
    ...schema(
      'Asks the daemon to summarize one mission. force true recomputes it. The summary is cut at 20,000 characters. Counts against the host spawn window. Backend and model are not parameters.',
      {
        mission_id: missionId,
        force: { type: 'boolean' },
      },
      ['mission_id'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.pilot.summarize(args);
    },
  },
  {
    name: 'search_missions',
    annotations: READ,
    ...schema(
      'Searches past missions. q is the text and may be omitted: an empty search returns no hits and the index progress. Optional project, agent (a display name, including `_eph-…`), since, until, and limit (1..100, 30 when omitted). since and until are a relative bound such as 10m, 2h, 3d, or 1w, a Unix epoch, or a date. The mission prompt is not returned. At most 100 hits are returned. total counts the hits accepted before that cap. truncated is true when some were left out. count is the daemon count when it sent one, otherwise the raw hit length, not total. A body past 1 MiB is too_large. Does not count against the window.',
      {
        q: { type: 'string', minLength: 1, maxLength: 500, pattern: SEARCH_Q.source },
        project: { type: 'string', pattern: PROJECT_NAME.source },
        agent: readAgent,
        since: { type: 'string', pattern: TIME_BOUND.source },
        until: { type: 'string', pattern: TIME_BOUND.source },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.pilot.search(args);
    },
  },
  {
    name: 'get_mission_trace',
    annotations: READ,
    ...schema(
      'Reads one causal trace. trace_id may be the trace id or a mission id. span_limit is 1..200 and 50 when omitted. include_payload defaults to false. When true, each span input, output, and error is cut at 2,000 characters. Agent message text is cut at 20,000 characters. The mission prompt, the task description, the working directory, and absolute paths are not returned. At most 50 missions, 100 tasks, and 50 messages are returned. missions_total, tasks_total, and messages_total count those accepted before that cap. missions_truncated, tasks_truncated, and messages_truncated are true when some were left out. Spans are cut at span_limit. spans_truncated is true when the daemon says so or the host left some out. spans_total is the daemon count, not the number returned. A body past 1 MiB is too_large and names span_limit. Does not count against the window.',
      {
        trace_id: missionId,
        span_limit: { type: 'integer', minimum: 1, maximum: 200 },
        include_payload: { type: 'boolean' },
      },
      ['trace_id'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.pilot.trace(args);
    },
  },
];
