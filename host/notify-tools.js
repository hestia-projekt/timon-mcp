/**
 * One notification. Report or alert only. Mounted with the other host tools.
 */
import { MISSION_ID } from './names.js';

const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false };

const id = { type: 'string', minLength: 1, maxLength: 200, pattern: MISSION_ID.source };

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

export const NOTIFY_TOOLS = [
  {
    name: 'notify',
    annotations: WRITE,
    ...schema(
      'Posts a report or an alert to the notification centre. title is required. Optional body, urgent, task_id, and mission_id. action_required is not a type. Does not count against the host spawn window. A disabled module answers that notifications are disabled.',
      {
        type: { type: 'string', enum: ['report', 'alert'] },
        title: { type: 'string', minLength: 1, maxLength: 500 },
        body: { type: 'string', minLength: 1, maxLength: 5000 },
        urgent: { type: 'boolean' },
        task_id: id,
        mission_id: id,
      },
      ['type', 'title'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.pilot.notify(args);
    },
  },
];
