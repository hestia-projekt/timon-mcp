/**
 * Create and update a routine. The list and the read stay in
 * `host/automation-tools.js`. A created routine is stored switched off.
 * `enabled` true is refused. A person switches a routine on in the Triggers page.
 */
import { MESSAGE_MAX_CHARS } from '../lib/constants.js';
import { AGENT_NAME_MAX, AUTOMATION_ID, NAMED_AGENT, PROJECT_NAME, TASK_TYPE_NAMES } from './names.js';

const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false };
const IDEMPOTENT_WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true };

const routineId = { type: 'string', pattern: AUTOMATION_ID.source };
const namedAgent = { type: 'string', maxLength: AGENT_NAME_MAX, pattern: NAMED_AGENT.source };
const label = { type: 'string', minLength: 1, maxLength: 200 };
const cron = { type: 'string', minLength: 1, maxLength: 200 };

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

export const ROUTINE_WRITE_TOOLS = [
  {
    name: 'create_routine',
    annotations: WRITE,
    ...schema(
      'Creates a routine, stored switched off (needs_activation). name, agent_name (`_main` or `<project>.<role>`), prompt, and cron_expr are required. Optional task_type and project. enabled is not a parameter. The prompt is not returned. Does not count against the host spawn window.',
      {
        name: label,
        agent_name: namedAgent,
        prompt: { type: 'string', minLength: 1, maxLength: MESSAGE_MAX_CHARS },
        cron_expr: cron,
        task_type: { type: 'string', enum: [...TASK_TYPE_NAMES] },
        project: { type: 'string', pattern: PROJECT_NAME.source },
      },
      ['name', 'agent_name', 'prompt', 'cron_expr'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.pilot.createRoutine(args);
    },
  },
  {
    name: 'update_routine',
    annotations: IDEMPOTENT_WRITE,
    ...schema(
      'Updates one routine. At least one of name, agent_name, prompt, cron_expr, task_type, project, or enabled. enabled true is refused: a person switches a routine on in the Triggers page. enabled false switches it off. Changing agent_name, prompt, cron_expr, task_type, or project stores the routine switched off and returns needs_activation. A rename, or enabled false alone, leaves the switch as sent. Does not count against the host spawn window. The prompt is not returned.',
      {
        routine_id: routineId,
        name: label,
        agent_name: namedAgent,
        prompt: { type: 'string', minLength: 1, maxLength: MESSAGE_MAX_CHARS },
        cron_expr: cron,
        task_type: { type: 'string', enum: [...TASK_TYPE_NAMES] },
        project: { type: 'string', pattern: PROJECT_NAME.source },
        enabled: { type: 'boolean' },
      },
      ['routine_id'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.pilot.updateRoutine(args);
    },
  },
];
